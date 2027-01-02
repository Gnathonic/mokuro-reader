/**
 * The in-browser OCR engine (#153): bunko's own PP-OCR page reader and line
 * layout, compiled to WebAssembly (`browser-ocr/bunko-web`, published by
 * mokuro-bunko, vendored by scripts/vendor-bunko-web.mjs), with the two
 * models run by onnxruntime-web. Everything between the models is bunko's
 * code, so a page reads as bunko's server reads it (byte-identical page JSON
 * in Chrome).
 *
 * Messages: `init` → `ready` (or `error`), then `page` → `page` (or `error`),
 * with `download` progress while the models load. One page at a time per worker.
 */
import { forwardWorkerCspViolations } from '#lib/security/csp-violations.js';
import type * as Ort from 'onnxruntime-web/webgpu';
// ORT 1.18 packages the single-threaded binary without a subpath export.
import singleWasmUrl from '../../../node_modules/onnxruntime-web-single/dist/ort-wasm-simd.wasm?url';
import initBunkoWeb, { PageReader } from '#lib/browser-ocr/bunko-web/bunko_web.js';
import ctcStepsUrl from '#lib/browser-ocr/bunko-web/ctc-steps.onnx?url';
import { PPOCR_FILES, loadModelFile, opfsModelStore } from '#lib/browser-ocr/models.js';
import type {
  BrowserOcrBackend,
  WorkerErrorCode,
  WorkerReply,
  WorkerRequest
} from '#lib/browser-ocr/protocol.js';

// A violation here fires on this worker, where the page's buffer cannot see it.
forwardWorkerCspViolations();

let reader: PageReader | null = null;
let lowMemoryMode = false;

// Reused OffscreenCanvas handle. In low-memory mode (iOS/iPadOS/mobile) its
// dimensions are collapsed to 1×1 right after `getImageData` so the IOSurface
// backing store is returned to the OS before ONNX inference starts.
let scratchCanvas: OffscreenCanvas | null = null;
let scratchCtx: OffscreenCanvasRenderingContext2D | null = null;
let scratchBgr: Uint8Array | null = null;

const post = (reply: WorkerReply) => self.postMessage(reply);

class DecodeError extends Error {
  readonly code: WorkerErrorCode = 'decode';
}

async function session(
  ort: Pick<typeof Ort, 'InferenceSession'>,
  bytes: Uint8Array,
  backend: BrowserOcrBackend,
  lowMemory: boolean,
  extra: Ort.InferenceSession.SessionOptions = {}
): Promise<Ort.InferenceSession> {
  return ort.InferenceSession.create(bytes, {
    executionProviders: [backend],
    graphOptimizationLevel: 'all',
    // Node placement notes ("some nodes were not assigned…") are not errors.
    logSeverityLevel: 3,
    // On iOS/iPadOS and tight-RAM mobile devices, unbounded memory arenas across
    // variable-width manga text batches can push Safari past its Jetsam cap.
    ...(lowMemory ? { enableCpuMemArena: false, enableMemPattern: false } : {}),
    ...extra
  });
}

async function loadRuntime(unsharedWasm: boolean) {
  if (unsharedWasm) {
    // numThreads=1 still reserves up to 4 GiB of shared memory in the
    // threaded build. iOS WebKit can reject this or terminate the page.
    const ort = await import('onnxruntime-web-single/wasm');
    ort.env.wasm.wasmPaths = {
      'ort-wasm-simd.wasm': new URL(singleWasmUrl, self.location.href).href
    };
    return ort;
  }
  return import('onnxruntime-web/webgpu');
}

async function init({
  backend,
  prune,
  lowMemory = false,
  unsharedWasm = false
}: Extract<WorkerRequest, { type: 'init' }>): Promise<void> {
  lowMemoryMode = lowMemory;
  if (backend === 'webgpu') {
    const adapter = await (
      navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }
    ).gpu?.requestAdapter();
    if (!adapter) throw new Error('WebGPU has no adapter here');
    const a = adapter as {
      info?: { isFallbackAdapter?: boolean };
      isFallbackAdapter?: boolean;
    };
    if (a.info?.isFallbackAdapter || a.isFallbackAdapter) {
      throw new Error('WebGPU only offers a software adapter here');
    }
  }
  const ort = await loadRuntime(unsharedWasm);
  // The app is not cross-origin isolated (Drive's sign-in popup), so WASM runs
  // one thread per worker; asking for more only warns. Multi-core throughput
  // comes from the engine's worker pool.
  ort.env.wasm.numThreads = 1;
  ort.env.logLevel = 'error';
  const ctcRes = await fetch(ctcStepsUrl);
  if (!ctcRes.ok) {
    throw new Error(`Couldn't load ctc-steps.onnx (HTTP ${ctcRes.status})`);
  }
  const ctcBytes = new Uint8Array(await ctcRes.arrayBuffer());

  // Initialize the runtime with the tiny CTC graph before loading either
  // large model so their download buffers don't overlap WASM compilation.
  const steps = await session(ort, ctcBytes, backend, lowMemory);
  await initBunkoWeb();
  const store = await opfsModelStore();
  const total = PPOCR_FILES.reduce((sum, f) => sum + f.size, 0);
  const loaded = new Map<string, number>();
  const bytes = new Map<string, Uint8Array>();
  await Promise.all(
    PPOCR_FILES.map(async (file) => {
      bytes.set(
        file.role,
        await loadModelFile(file, store, fetch, (n) => {
          loaded.set(file.role, n);
          post({
            type: 'download',
            loaded: [...loaded.values()].reduce((a, b) => a + b, 0),
            total
          });
        })
      );
    })
  );
  if (prune && store?.prune) {
    await store.prune(new Set(PPOCR_FILES.map((f) => f.sha256))).catch(() => {});
  }
  // Release each raw model buffer right after its session is created so the
  // ~23 MB download buffers do not sit beside the initialized ONNX sessions.
  const detBytes = bytes.get('detector')!;
  bytes.delete('detector');
  const det = await session(ort, detBytes, backend, lowMemory);

  const recBytes = bytes.get('recognizer')!;
  bytes.delete('recognizer');
  // Under WebGPU the recognizer's [n, T, classes] probabilities stay on the
  // GPU and only the reduced steps come back (`ctc-steps.onnx`).
  const rec = await session(
    ort,
    recBytes,
    backend,
    lowMemory,
    backend === 'webgpu' ? { preferredOutputLocation: 'gpu-buffer' } : {}
  );

  const dictionary = new TextDecoder().decode(bytes.get('dictionary')!);
  bytes.clear();

  const runDetector = async (dims: number[], data: Float32Array) => {
    const input = new ort.Tensor('float32', data, dims);
    let out: Ort.InferenceSession.OnnxValueMapType;
    try {
      out = await det.run({ [det.inputNames[0]]: input });
    } finally {
      input.dispose();
    }
    const map = out[det.outputNames[0]];
    try {
      return { dims: [...map.dims], data: (await map.getData()) as Float32Array };
    } finally {
      map.dispose();
    }
  };
  const runRecognizer = async (dims: number[], data: Float32Array) => {
    const input = new ort.Tensor('float32', data, dims);
    let out: Ort.InferenceSession.OnnxValueMapType;
    try {
      out = await rec.run({ [rec.inputNames[0]]: input });
    } finally {
      input.dispose();
    }
    const probs = out[rec.outputNames[0]];
    let reduced: Ort.InferenceSession.OnnxValueMapType;
    try {
      reduced = await steps.run({ probs });
    } finally {
      probs.dispose();
    }
    try {
      const [cls, conf, blank] = await Promise.all(
        ['cls', 'conf', 'blank'].map((name) => reduced[name].getData())
      );
      const [n, t] = reduced.cls.dims;
      return { dims: [n, t, reader!.classes], cls, conf, blank };
    } finally {
      for (const name of ['cls', 'conf', 'blank']) reduced[name].dispose();
    }
  };
  reader = new PageReader(runDetector, runRecognizer, dictionary);
}

/**
 * Interleaved BGR bytes of a page, decoded as bunko's Pillow does: no colour
 * conversion, no premultiplied alpha (default options shift OCR on ICC-tagged
 * pages, #153).
 */
async function pageBgr(file: Blob): Promise<{ bgr: Uint8Array; width: number; height: number }> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, {
      colorSpaceConversion: 'none',
      premultiplyAlpha: 'none'
    });
  } catch (error) {
    throw new DecodeError(error instanceof Error ? error.message : String(error));
  }
  const { width, height } = bitmap;
  let rgba: Uint8ClampedArray;
  try {
    if (!scratchCanvas || !scratchCtx) {
      scratchCanvas = new OffscreenCanvas(width, height);
      scratchCtx = scratchCanvas.getContext('2d', { willReadFrequently: true });
      if (!scratchCtx) throw new DecodeError('No 2D canvas in this worker');
    } else if (scratchCanvas.width !== width || scratchCanvas.height !== height) {
      scratchCanvas.width = width;
      scratchCanvas.height = height;
    }
    scratchCtx.drawImage(bitmap, 0, 0);
    rgba = scratchCtx.getImageData(0, 0, width, height, { colorSpace: 'srgb' }).data;
  } catch (error) {
    if (error instanceof DecodeError) throw error;
    throw new DecodeError(error instanceof Error ? error.message : String(error));
  } finally {
    bitmap.close();
    // Collapse the canvas IOSurface on mobile/iPadOS so its backing store does
    // not overlap with ONNX activation memory during inference.
    if (lowMemoryMode && scratchCanvas) {
      scratchCanvas.width = 1;
      scratchCanvas.height = 1;
    }
  }
  const needed = width * height * 3;
  let bgr: Uint8Array;
  if (lowMemoryMode) {
    // Allocate transiently so `bgr` can be collected right after wasm-bindgen
    // copies it into WASM linear memory, before ONNX inference starts.
    bgr = new Uint8Array(needed);
  } else {
    if (!scratchBgr || scratchBgr.byteLength !== needed) {
      scratchBgr = new Uint8Array(needed);
    }
    bgr = scratchBgr;
  }
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    bgr[j] = rgba[i + 2];
    bgr[j + 1] = rgba[i + 1];
    bgr[j + 2] = rgba[i];
  }
  return { bgr, width, height };
}

/**
 * Decode a page and kick off `reader.read_page` so the temporary `bgr` buffer
 * drops out of scope before the returned inference promise settles.
 */
async function readPageFile(activeReader: PageReader, file: Blob): Promise<string> {
  const { bgr, width, height } = await pageBgr(file);
  // `read_page` copies `bgr` synchronously into WASM linear memory before returning its Promise.
  return activeReader.read_page(bgr, width, height) as Promise<string>;
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.type === 'init') {
      await init(msg);
      post({ type: 'ready', backend: msg.backend });
    } else if (msg.type === 'page') {
      if (!reader) throw new Error('The engine is not loaded');
      const json = JSON.parse(await readPageFile(reader, msg.file)) as {
        page: Record<string, unknown>;
      };
      post({ type: 'page', id: msg.id, page: json.page });
    }
  } catch (error) {
    const code: WorkerErrorCode | undefined =
      msg.type === 'page' ? (error instanceof DecodeError ? 'decode' : 'inference') : undefined;
    post({
      type: 'error',
      id: msg.type === 'page' ? msg.id : undefined,
      ...(code ? { code } : {}),
      message: error instanceof Error ? error.message : String(error)
    });
  }
};
