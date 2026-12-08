/**
 * The in-browser OCR engine (#153): bunko's own PP-OCR page reader and line
 * layout, compiled to WebAssembly (`browser-ocr/bunko-web`, prebuilt in
 * mokuro-bunko), with the two models run by onnxruntime-web. Everything
 * between the models is bunko's code, so a page reads as bunko's server
 * reads it (byte-identical page JSON in Chrome).
 *
 * Messages: `init` → `ready` (or `error`), then `page` → `page` (or `error`),
 * with `download` progress while the models load. One page at a time.
 */
import { forwardWorkerCspViolations } from '#lib/security/csp-violations.js';
import * as ort from 'onnxruntime-web/webgpu';
import initBunkoWeb, { PageReader } from '#lib/browser-ocr/bunko-web/bunko_web.js';
import ctcStepsUrl from '#lib/browser-ocr/bunko-web/ctc-steps.onnx?url';
import { PPOCR_FILES, loadModelFile, opfsModelStore } from '#lib/browser-ocr/models.js';
import type { BrowserOcrBackend, WorkerReply, WorkerRequest } from '#lib/browser-ocr/protocol.js';

// A violation here fires on this worker, where the page's buffer cannot see it.
forwardWorkerCspViolations();

// The app is not cross-origin isolated (Drive's sign-in popup), so WASM runs
// one thread; asking for more only warns.
ort.env.wasm.numThreads = 1;
ort.env.logLevel = 'error';

let reader: PageReader | null = null;

const post = (reply: WorkerReply) => self.postMessage(reply);

async function session(
  bytes: Uint8Array,
  backend: BrowserOcrBackend,
  extra: ort.InferenceSession.SessionOptions = {}
): Promise<ort.InferenceSession> {
  return ort.InferenceSession.create(bytes, {
    executionProviders: [backend],
    graphOptimizationLevel: 'all',
    // Node placement notes ("some nodes were not assigned…") are not errors.
    logSeverityLevel: 3,
    ...extra
  });
}

async function init(backend: BrowserOcrBackend): Promise<void> {
  if (backend === 'webgpu') {
    const adapter = await (
      navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }
    ).gpu?.requestAdapter();
    if (!adapter) throw new Error('WebGPU has no adapter here');
    if ((adapter as { info?: { isFallbackAdapter?: boolean } }).info?.isFallbackAdapter) {
      throw new Error('WebGPU only offers a software adapter here');
    }
  }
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
  const det = await session(bytes.get('detector')!, backend);
  // Under WebGPU the recognizer's [n, T, classes] probabilities stay on the
  // GPU and only the reduced steps come back (`ctc-steps.onnx`).
  const rec = await session(
    bytes.get('recognizer')!,
    backend,
    backend === 'webgpu' ? { preferredOutputLocation: 'gpu-buffer' } : {}
  );
  const steps = await session(
    new Uint8Array(await (await fetch(ctcStepsUrl)).arrayBuffer()),
    backend
  );
  const dictionary = new TextDecoder().decode(bytes.get('dictionary')!);

  const runDetector = async (dims: number[], data: Float32Array) => {
    const out = await det.run({ [det.inputNames[0]]: new ort.Tensor('float32', data, dims) });
    const map = out[det.outputNames[0]];
    try {
      return { dims: [...map.dims], data: (await map.getData()) as Float32Array };
    } finally {
      map.dispose();
    }
  };
  const runRecognizer = async (dims: number[], data: Float32Array) => {
    const out = await rec.run({ [rec.inputNames[0]]: new ort.Tensor('float32', data, dims) });
    const probs = out[rec.outputNames[0]];
    let reduced: ort.InferenceSession.OnnxValueMapType;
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
  const bitmap = await createImageBitmap(file, {
    colorSpaceConversion: 'none',
    premultiplyAlpha: 'none'
  });
  const { width, height } = bitmap;
  const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('No 2D canvas in this worker');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const rgba = ctx.getImageData(0, 0, width, height, { colorSpace: 'srgb' }).data;
  const bgr = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    bgr[j] = rgba[i + 2];
    bgr[j + 1] = rgba[i + 1];
    bgr[j + 2] = rgba[i];
  }
  return { bgr, width, height };
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.type === 'init') {
      await init(msg.backend);
      post({ type: 'ready', backend: msg.backend });
    } else if (msg.type === 'page') {
      if (!reader) throw new Error('The engine is not loaded');
      const { bgr, width, height } = await pageBgr(msg.file);
      const json = JSON.parse(await reader.read_page(bgr, width, height)) as {
        page: Record<string, unknown>;
      };
      post({ type: 'page', id: msg.id, page: json.page });
    }
  } catch (error) {
    post({
      type: 'error',
      id: msg.type === 'page' ? msg.id : undefined,
      message: error instanceof Error ? error.message : String(error)
    });
  }
};
