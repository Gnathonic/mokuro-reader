/**
 * The app's handle on the in-browser OCR worker, with #153's backend ladder:
 * WebGPU first, then onnxruntime's single-thread WASM (the app is never
 * cross-origin isolated). A WebGPU page that rejects, or outlives its
 * watchdog (a lost device can hang a run), restarts the worker on WASM and
 * reads the same page again. A WASM page that fails is that page's failure.
 */
import type { BrowserOcrBackend, WorkerReply, WorkerRequest } from './protocol';

/** How long one WebGPU page may take before the engine gives up on WebGPU. */
const WEBGPU_PAGE_WATCHDOG_MS = 60_000;

export interface EngineEvents {
  onDownload?: (loaded: number, total: number) => void;
  /** The engine moved to another backend (always WebGPU → WASM). */
  onBackend?: (backend: BrowserOcrBackend, reason?: string) => void;
}

/** Creates the worker; tests pass a fake. */
export type WorkerFactory = () => Worker;

const defaultFactory: WorkerFactory = () =>
  new Worker(new URL('../workers/browser-ocr-worker.ts', import.meta.url), { type: 'module' });

export class BrowserOcrEngine {
  private worker: Worker | null = null;
  private backend: BrowserOcrBackend | null = null;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (page: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();

  constructor(
    private readonly events: EngineEvents = {},
    private readonly createWorker: WorkerFactory = defaultFactory,
    private readonly hasWebGpu: () => boolean = () =>
      typeof navigator !== 'undefined' && 'gpu' in navigator
  ) {}

  get currentBackend(): BrowserOcrBackend | null {
    return this.backend;
  }

  /** Loads the models (downloading them the first time) on the best backend that works. */
  async start(): Promise<BrowserOcrBackend> {
    if (this.backend) return this.backend;
    if (this.hasWebGpu()) {
      try {
        await this.boot('webgpu');
        return 'webgpu';
      } catch (error) {
        this.events.onBackend?.('wasm', errorMessage(error));
      }
    }
    await this.boot('wasm');
    return 'wasm';
  }

  /** One page's OCR: a mokuro page dict without `img_path`. */
  async readPage(file: Blob): Promise<Record<string, unknown>> {
    await this.start();
    if (this.backend !== 'webgpu') return this.send(file);
    try {
      return await withWatchdog(this.send(file), WEBGPU_PAGE_WATCHDOG_MS);
    } catch (error) {
      this.events.onBackend?.('wasm', errorMessage(error));
      this.stop();
      await this.boot('wasm');
      return this.send(file);
    }
  }

  stop(): void {
    this.worker?.terminate();
    this.worker = null;
    this.backend = null;
    for (const { reject } of this.pending.values()) reject(new Error('The OCR engine stopped'));
    this.pending.clear();
  }

  private boot(backend: BrowserOcrBackend): Promise<void> {
    this.stop();
    const worker = this.createWorker();
    this.worker = worker;
    return new Promise<void>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<WorkerReply>) => {
        const msg = event.data;
        if (msg.type === 'download') this.events.onDownload?.(msg.loaded, msg.total);
        else if (msg.type === 'ready') {
          this.backend = backend;
          resolve();
        } else if (msg.type === 'page') {
          this.pending.get(msg.id)?.resolve(msg.page);
          this.pending.delete(msg.id);
        } else if (msg.type === 'error') {
          if (msg.id === undefined) {
            if (this.worker === worker) this.stop();
            reject(new Error(msg.message));
          } else {
            this.pending.get(msg.id)?.reject(new Error(msg.message));
            this.pending.delete(msg.id);
          }
        }
      };
      worker.onerror = (event) => {
        const error = new Error(event.message || 'The OCR worker crashed');
        reject(error);
        for (const { reject: fail } of this.pending.values()) fail(error);
        this.pending.clear();
      };
      worker.postMessage({ type: 'init', backend } satisfies WorkerRequest);
    });
  }

  private send(file: Blob): Promise<Record<string, unknown>> {
    const worker = this.worker;
    if (!worker) return Promise.reject(new Error('The OCR engine is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ type: 'page', id, file } satisfies WorkerRequest);
    });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withWatchdog<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No answer in ${ms / 1000} s`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}
