/** Messages between the app and `workers/browser-ocr-worker.ts`. */

/** onnxruntime-web execution providers the engine uses, best first. */
export type BrowserOcrBackend = 'webgpu' | 'wasm';

/**
 * Classifies per-page errors: a `decode` error belongs to that image alone
 * (corrupt/unsupported file) and must not downgrade WebGPU to WASM.
 */
export type WorkerErrorCode = 'decode' | 'inference';

export type WorkerRequest =
  | {
      type: 'init';
      backend: BrowserOcrBackend;
      prune?: boolean;
      lowMemory?: boolean;
      unsharedWasm?: boolean;
    }
  | { type: 'page'; id: number; file: Blob };

export type WorkerReply =
  | { type: 'ready'; backend: BrowserOcrBackend }
  | { type: 'download'; loaded: number; total: number }
  /** A mokuro page dict without `img_path` (bunko's `layout_page_dict`). */
  | {
      type: 'page';
      id: number;
      page: Record<string, unknown>;
      /** What the page took in the worker (ms) and how hard it was (`pageWork`). */
      ms?: number;
      work?: number;
    }
  | { type: 'error'; id?: number; code?: WorkerErrorCode; message: string };
