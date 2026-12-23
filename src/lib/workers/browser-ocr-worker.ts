/**
 * The in-browser OCR engine (#153): bunko's own PP-OCR page reader and line
 * layout, compiled to WebAssembly (`browser-ocr/bunko-web`, prebuilt in
 * mokuro-bunko), with the two models run by onnxruntime-web. Everything
 * between the models is bunko's code, so a page reads as bunko's server
 * reads it (byte-identical page JSON in Chrome).
 *
 * Messages: `init` → `ready` (or `error`), then `page` → `page` (or `error`),
 * with `download` progress while the models load. One page at a time per worker.
 */
import { forwardWorkerCspViolations } from '#lib/security/csp-violations.js';
import type * as Ort from 'onnxruntime-web/webgpu';
// ORT 1.18 packages the single-threaded binary without a subpath export.
import singleWasmUrl from '../../../node_modules/onnxruntime-web-single/dist/ort-wasm-simd.wasm?url';
import initBunkoWeb, { PageReader } from '#lib/browser-ocr/bunko-web/bunko_web.js';
import { CTC_STEPS, unpackCtcSteps, withCtcSteps } from '#lib/browser-ocr/ctc-fragment.js';
import { PPOCR_FILES, loadModelFile, opfsModelStore } from '#lib/browser-ocr/models.js';
import { pageWork } from '#lib/browser-ocr/tuning.js';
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
// How hard the current page is (`pageWork`); a worker reads one page at a time.
let recognizerWidth = 0;
let detectorPixels = 0;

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
  lowMemory: boolean
): Promise<Ort.InferenceSession> {
  return ort.InferenceSession.create(bytes, {
    // The default GPU buffer cache keeps every buffer of every input shape: about
    // 550 MB of video memory per worker instead of 300, and no faster.
    executionProviders: [
      backend === 'webgpu' ? { name: 'webgpu', storageBufferCacheMode: 'lazyRelease' } : backend
    ],
    graphOptimizationLevel: 'all',
    // Node placement notes ("some nodes were not assigned…") are not errors.
    logSeverityLevel: 3,
    // On iOS/iPadOS and tight-RAM mobile devices, unbounded memory arenas across
    // variable-width manga text batches can push Safari past its Jetsam cap.
    ...(lowMemory ? { enableCpuMemArena: false, enableMemPattern: false } : {})
  });
}

async function loadRuntime(backend: BrowserOcrBackend, unsharedWasm: boolean) {
  if (unsharedWasm) {
    // numThreads=1 still reserves up to 4 GiB of shared memory in the
    // threaded build. iOS WebKit can reject this or terminate the page.
    const ort = await import('onnxruntime-web-single/wasm');
    ort.env.wasm.wasmPaths = {
      'ort-wasm-simd.wasm': new URL(singleWasmUrl, self.location.href).href
    };
    return ort;
  }
  // The WebGPU build is twice the size (asyncify plus the GPU code). A CPU
  // worker on it starts 3-4 times slower and takes far more memory.
  return backend === 'webgpu' ? import('onnxruntime-web/webgpu') : import('onnxruntime-web/wasm');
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
  const ort = await loadRuntime(backend, unsharedWasm);
  // The app is not cross-origin isolated (Drive's sign-in popup), so WASM runs
  // one thread per worker; asking for more only warns. Multi-core throughput
  // comes from the engine's worker pool.
  ort.env.wasm.numThreads = 1;
  ort.env.logLevel = 'error';
  await initBunkoWeb();
  const store = await opfsModelStore();
  const total = PPOCR_FILES.reduce((sum, f) => sum + f.size, 0);
  const loaded = new Map<string, number>();
  const load = (role: (typeof PPOCR_FILES)[number]['role']) =>
    loadModelFile(
      PPOCR_FILES.find((f) => f.role === role)!,
      store,
      fetch,
      (n) => {
        loaded.set(role, n);
        post({
          type: 'download',
          loaded: [...loaded.values()].reduce((a, b) => a + b, 0),
          total
        });
      }
    );
  const dictionary = new TextDecoder().decode(await load('dictionary'));
  // The small detector comes first: creating its session compiles the runtime,
  // whose memory peak must not overlap the 21 MB recognizer (iOS). Neither
  // file is kept beside its initialized session.
  const det = await session(ort, await load('detector'), backend, lowMemory);
  // The recognizer reduces its own `[n, T, classes]` probabilities, so neither
  // backend ever copies them out.
  const rec = await session(ort, withCtcSteps(await load('recognizer')), backend, lowMemory);
  if (prune && store?.prune) {
    await store.prune(new Set(PPOCR_FILES.map((f) => f.sha256))).catch(() => {});
  }

  const runDetector = async (dims: number[], data: Float32Array) => {
    detectorPixels += dims[2] * dims[3];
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
    recognizerWidth += dims[0] * dims[3];
    const input = new ort.Tensor('float32', data, dims);
    let out: Ort.InferenceSession.OnnxValueMapType;
    try {
      out = await rec.run({ [rec.inputNames[0]]: input }, [CTC_STEPS]);
    } finally {
      input.dispose();
    }
    const steps = out[CTC_STEPS];
    try {
      const [n, t] = steps.dims;
      const reduced = unpackCtcSteps((await steps.getData()) as Float32Array);
      return { dims: [n, t, reader!.classes], ...reduced };
    } finally {
      steps.dispose();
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
      recognizerWidth = 0;
      detectorPixels = 0;
      const started = performance.now();
      const json = JSON.parse(await readPageFile(reader, msg.file)) as {
        page: Record<string, unknown>;
      };
      post({
        type: 'page',
        id: msg.id,
        page: json.page,
        ms: performance.now() - started,
        work: pageWork(recognizerWidth, detectorPixels)
      });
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
