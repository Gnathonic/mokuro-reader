/**
 * The app's handle on the in-browser OCR worker pool, with #153's backend
 * ladder: WebGPU first, then onnxruntime's single-thread WASM (the app is
 * never cross-origin isolated).
 *
 * Worker #0 boots first (downloading and verifying models into OPFS once), and
 * once ready, additional pool workers boot in parallel in the background from
 * OPFS so the first page starts immediately while throughput scales across
 * cores (and overlaps CPU decode + layout with WebGPU inference).
 *
 * A WebGPU inference failure or 60 s watchdog timeout transitions the pool to
 * WASM and retries any interrupted pages. An image decode error (`decode`)
 * belongs to that page alone and never downgrades WebGPU. Stopping the engine
 * terminates all workers immediately without triggering a WASM fallback.
 */
import type { BrowserOcrBackend, WorkerErrorCode, WorkerReply, WorkerRequest } from './protocol';

/** How long one WebGPU page may take before the engine gives up on WebGPU. */
const WEBGPU_PAGE_WATCHDOG_MS = 60_000;

export interface EngineEvents {
  onDownload?: (loaded: number, total: number) => void;
  /** The engine moved to another backend (always WebGPU → WASM). */
  onBackend?: (backend: BrowserOcrBackend, reason?: string) => void;
  /** Active worker count changed (e.g. background pool workers finished booting). */
  onWorkers?: (count: number) => void;
}

/** Creates a worker; tests pass a fake. */
export type WorkerFactory = () => Worker;

const defaultFactory: WorkerFactory = () =>
  new Worker(new URL('../workers/browser-ocr-worker.ts', import.meta.url), { type: 'module' });

/** Failure decoding a single page's image — never triggers WebGPU → WASM fallback. */
export class PageDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PageDecodeError';
  }
}

class EngineStoppedError extends Error {
  constructor() {
    super('The OCR engine stopped');
    this.name = 'EngineStoppedError';
  }
}

class FallbackInterruptedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FallbackInterruptedError';
  }
}

interface PendingPage {
  resolve: (page: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

interface WorkerSlot {
  worker: Worker;
  backend: BrowserOcrBackend;
  busy: boolean;
  alive: boolean;
  pending: Map<number, PendingPage>;
}

/**
 * Detect iPhone / iPad (including iPadOS Safari, which reports a macOS desktop
 * User-Agent with `platform === 'MacIntel'` and `maxTouchPoints > 1`).
 */
export function isAppleMobile(
  nav:
    | { userAgent?: string; platform?: string; maxTouchPoints?: number }
    | undefined = typeof navigator !== 'undefined' ? navigator : undefined
): boolean {
  if (!nav) return false;
  const ua = nav.userAgent ?? '';
  if (/iPad|iPhone|iPod/i.test(ua)) return true;
  return nav.platform === 'MacIntel' && (nav.maxTouchPoints ?? 0) > 1;
}

/** Detect phones and tablets (Android, iPhone, iPadOS). */
export function isMobileOrTablet(
  nav:
    | { userAgent?: string; platform?: string; maxTouchPoints?: number }
    | undefined = typeof navigator !== 'undefined' ? navigator : undefined
): boolean {
  if (!nav) return false;
  if (isAppleMobile(nav)) return true;
  return /Android|Mobile|Tablet/i.test(nav.userAgent ?? '');
}

/**
 * Choose worker pool size based on backend and host hardware.
 * - iOS / iPadOS Safari has a tight per-tab WebContent Jetsam memory limit and
 *   never exposes `deviceMemory`: always stick to 1 worker.
 * - Android mobile/tablets cap conservatively (1 worker at <= 4 GB RAM, at most
 *   2 WASM / 1 WebGPU on high-RAM flagships).
 * - Desktop WASM scales up to 6 workers; desktop WebGPU uses 2 workers so CPU
 *   image decoding & Rust layout overlap with GPU inference.
 */
export function defaultConcurrency(
  backend: BrowserOcrBackend,
  hardwareConcurrency: number = typeof navigator !== 'undefined'
    ? navigator.hardwareConcurrency || 4
    : 4,
  deviceMemory: number | undefined = typeof navigator !== 'undefined'
    ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
    : undefined,
  mobile: boolean = isMobileOrTablet(),
  appleMobile: boolean = isAppleMobile()
): number {
  if (appleMobile) return 1;
  const cores = Math.max(1, Math.floor(hardwareConcurrency || 4));
  if (mobile) {
    if (backend === 'webgpu') return 1;
    if (deviceMemory === undefined || deviceMemory <= 4) return 1;
    return Math.min(2, Math.max(1, Math.floor(cores / 2)));
  }
  if (backend === 'webgpu') {
    if (cores >= 6 && (deviceMemory === undefined || deviceMemory >= 8)) return 2;
    return 1;
  }
  if (deviceMemory !== undefined && deviceMemory <= 2) return 1;
  const maxByMem = deviceMemory !== undefined && deviceMemory <= 4 ? 2 : 6;
  return Math.min(maxByMem, Math.max(1, Math.floor(cores / 2)));
}

export interface PoolTask {
  index: number;
  file: Blob;
}

export interface PoolHooks {
  onStart?: (index: number) => void;
  onPage: (index: number, page: Record<string, unknown>) => Promise<void> | void;
  onError: (index: number, error: Error) => Promise<void> | void;
}

export class BrowserOcrEngine {
  private slots: WorkerSlot[] = [];
  private bootingWorkers = new Set<Worker>();
  private backend: BrowserOcrBackend | null = null;
  private stopped = false;
  // The WebGPU runtime also allocates shared WASM memory, even with one thread.
  // Detect iPad desktop mode here, where navigator.maxTouchPoints is available.
  private readonly unsharedWasm = isAppleMobile();
  private generation = 0;
  private nextId = 1;
  private maxWorkersHint = Infinity;
  private fallbackPromise: Promise<void> | null = null;
  private slotWaiters = new Set<() => void>();

  constructor(
    private readonly events: EngineEvents = {},
    private readonly createWorker: WorkerFactory = defaultFactory,
    private readonly hasWebGpu: () => boolean = () =>
      typeof navigator !== 'undefined' && 'gpu' in navigator,
    private readonly concurrency?: number,
    private readonly lowMemory: boolean = isMobileOrTablet() ||
      (typeof navigator !== 'undefined' &&
        ((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? Infinity) <= 4)
  ) {}

  get currentBackend(): BrowserOcrBackend | null {
    return this.backend;
  }

  get activeWorkers(): number {
    return this.slots.length;
  }

  /** Ask a running engine to scale up its worker pool (e.g. when more volumes join). */
  requestWorkers(maxWorkers: number): void {
    const next = Math.max(1, maxWorkers);
    if (next <= this.maxWorkersHint) return;
    this.maxWorkersHint = next;
    if (this.backend && !this.stopped && !this.fallbackPromise) {
      this.scalePool(this.backend, this.generation);
    }
  }

  /** Wake idle pool dispatchers after new work is queued dynamically. */
  wakePool(): void {
    this.notifySlotAvailable();
  }

  /**
   * Loads the models (downloading them the first time) on the best backend that
   * works. Resolves as soon as worker #0 is ready; any additional pool workers
   * boot in parallel in the background and join as they become ready.
   */
  async start(maxWorkers?: number): Promise<BrowserOcrBackend> {
    if (maxWorkers !== undefined) {
      this.maxWorkersHint = Math.max(1, maxWorkers);
    }
    if (this.backend && this.slots.length > 0 && !this.stopped) return this.backend;
    this.stopped = false;
    const gen = ++this.generation;
    this.terminateAll(new EngineStoppedError());

    let chosen: BrowserOcrBackend = 'wasm';
    if (!this.unsharedWasm && this.hasWebGpu()) {
      try {
        const slot = await this.bootWorker('webgpu', true, gen);
        if (this.stopped || gen !== this.generation) {
          slot.worker.terminate();
          throw new EngineStoppedError();
        }
        this.slots.push(slot);
        chosen = 'webgpu';
      } catch (error) {
        if (this.stopped || error instanceof EngineStoppedError) throw error;
        this.events.onBackend?.('wasm', errorMessage(error));
      }
    }
    if (this.slots.length === 0) {
      const slot = await this.bootWorker('wasm', true, gen);
      if (this.stopped || gen !== this.generation) {
        slot.worker.terminate();
        throw new EngineStoppedError();
      }
      this.slots.push(slot);
      chosen = 'wasm';
    }
    this.backend = chosen;
    this.events.onWorkers?.(this.slots.length);
    this.scalePool(chosen, gen);
    return chosen;
  }

  /** One page's OCR: a mokuro page dict without `img_path`. */
  async readPage(file: Blob): Promise<Record<string, unknown>> {
    if (this.stopped) throw new EngineStoppedError();
    if (!this.backend || this.slots.length === 0) {
      await this.start(1);
    }
    for (;;) {
      if (this.stopped) throw new EngineStoppedError();
      if (this.fallbackPromise) {
        await this.fallbackPromise;
        continue;
      }
      const slot = this.tryAcquireSlot() ?? (await this.acquireSlot());
      if (!slot) {
        if (this.stopped) throw new EngineStoppedError();
        if (this.fallbackPromise) {
          await this.fallbackPromise;
          continue;
        }
        // All WASM slots died: reboot cleanly instead of hanging.
        await this.start();
        continue;
      }
      try {
        const promise = this.sendToSlot(slot, file);
        if (slot.backend === 'webgpu') {
          return await withWatchdog(promise, WEBGPU_PAGE_WATCHDOG_MS);
        }
        return await promise;
      } catch (error) {
        if (this.stopped || error instanceof EngineStoppedError) {
          throw new EngineStoppedError();
        }
        if (error instanceof PageDecodeError) {
          throw error;
        }
        if (slot.backend === 'webgpu') {
          const reason =
            error instanceof FallbackInterruptedError ? error.message : errorMessage(error);
          await this.fallbackToWasm(reason);
          continue;
        }
        throw error;
      } finally {
        slot.busy = false;
        this.notifySlotAvailable();
      }
    }
  }

  /**
   * Drives a dynamic work queue across all pool workers. `pickNext()` is called
   * right as each worker becomes free, so changing page priority takes effect
   * on the very next page pickup.
   */
  async runPool(
    pickNext: () => PoolTask | null,
    hooks: PoolHooks,
    maxWorkers?: number
  ): Promise<void> {
    await this.start(maxWorkers);
    const retries: PoolTask[] = [];
    let inFlight = 0;
    let settled = false;

    const takeTask = (): PoolTask | null => {
      if (retries.length > 0) return retries.shift()!;
      return pickNext();
    };

    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      };

      const dispatch = () => {
        if (settled) return;
        if (this.stopped) {
          if (inFlight === 0) finish();
          return;
        }
        if (this.fallbackPromise) return;

        for (const slot of this.slots) {
          if (!slot.alive || slot.busy) continue;
          const task = takeTask();
          if (!task) break;
          slot.busy = true;
          inFlight++;
          hooks.onStart?.(task.index);
          void runOnSlot(slot, task);
        }

        if (inFlight === 0 && retries.length === 0) {
          // Only finish if no fallback is in flight and nothing left to pick.
          const peek = pickNext();
          if (!peek) {
            finish();
            return;
          }
          retries.unshift(peek);
          // All workers died mid-WASM run? Reboot one so the queue never stalls.
          if (this.slots.length === 0 && !this.stopped) {
            void this.start().then(
              () => dispatch(),
              (err) => finish(err instanceof Error ? err : new Error(String(err)))
            );
          } else {
            // Wait for a slot to become available.
            this.slotWaiters.add(dispatch);
          }
          return;
        }

        // Wake whenever a background worker joins or a slot frees up.
        this.slotWaiters.add(dispatch);
      };

      const runOnSlot = async (slot: WorkerSlot, task: PoolTask) => {
        try {
          const promise = this.sendToSlot(slot, task.file);
          const page =
            slot.backend === 'webgpu'
              ? await withWatchdog(promise, WEBGPU_PAGE_WATCHDOG_MS)
              : await promise;
          if (!this.stopped) {
            await hooks.onPage(task.index, page);
          }
        } catch (error) {
          if (this.stopped || error instanceof EngineStoppedError) {
            // Cancelled — drop silently.
          } else if (error instanceof PageDecodeError) {
            await hooks.onError(task.index, error);
          } else if (slot.backend === 'webgpu') {
            retries.unshift(task);
            try {
              await this.fallbackToWasm(errorMessage(error));
            } catch (fallbackErr) {
              if (!this.stopped && !(fallbackErr instanceof EngineStoppedError)) {
                finish(fallbackErr instanceof Error ? fallbackErr : new Error(String(fallbackErr)));
              }
            }
          } else {
            await hooks.onError(
              task.index,
              error instanceof Error ? error : new Error(String(error))
            );
          }
        } finally {
          slot.busy = false;
          inFlight--;
          this.notifySlotAvailable();
          if (!settled) dispatch();
        }
      };

      dispatch();
    });
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    this.fallbackPromise = null;
    this.terminateAll(new EngineStoppedError());
    this.backend = null;
    this.events.onWorkers?.(0);
    this.notifySlotAvailable();
  }

  private targetConcurrency(backend: BrowserOcrBackend): number {
    // Each worker has its own model sessions. A saved desktop preference
    // for more workers would multiply the peak memory on iOS.
    if (this.unsharedWasm) return 1;
    const desired = this.concurrency ?? defaultConcurrency(backend);
    return Math.max(1, Math.min(desired, this.maxWorkersHint));
  }

  private scalePool(backend: BrowserOcrBackend, gen: number): void {
    const target = this.targetConcurrency(backend);
    for (let i = this.slots.length; i < target; i++) {
      void this.bootWorker(backend, false, gen).then(
        (slot) => {
          if (this.stopped || gen !== this.generation) {
            slot.worker.terminate();
            return;
          }
          this.slots.push(slot);
          this.events.onWorkers?.(this.slots.length);
          this.notifySlotAvailable();
        },
        () => {
          // A secondary worker failing (e.g. tight memory) leaves existing workers running.
        }
      );
    }
  }

  private fallbackToWasm(reason: string): Promise<void> {
    if (this.fallbackPromise) return this.fallbackPromise;
    const gen = ++this.generation;
    const run = (async () => {
      this.terminateAll(new FallbackInterruptedError(reason));
      this.backend = null;
      this.events.onWorkers?.(0);
      if (this.stopped) throw new EngineStoppedError();
      this.events.onBackend?.('wasm', reason);
      const slot = await this.bootWorker('wasm', false, gen);
      if (this.stopped || gen !== this.generation) {
        slot.worker.terminate();
        throw new EngineStoppedError();
      }
      this.slots.push(slot);
      this.backend = 'wasm';
      this.events.onWorkers?.(this.slots.length);
      this.scalePool('wasm', gen);
    })();
    const p = run.finally(() => {
      if (this.fallbackPromise === p) this.fallbackPromise = null;
      this.notifySlotAvailable();
    });
    this.fallbackPromise = p;
    return p;
  }

  private terminateAll(reason: Error): void {
    for (const worker of this.bootingWorkers) {
      worker.terminate();
    }
    this.bootingWorkers.clear();
    for (const slot of this.slots) {
      slot.alive = false;
      slot.worker.terminate();
      for (const { reject } of slot.pending.values()) reject(reason);
      slot.pending.clear();
    }
    this.slots = [];
  }

  private tryAcquireSlot(): WorkerSlot | null {
    if (this.stopped || this.fallbackPromise) return null;
    const free = this.slots.find((s) => s.alive && !s.busy);
    if (!free) return null;
    free.busy = true;
    return free;
  }

  private async acquireSlot(): Promise<WorkerSlot | null> {
    for (;;) {
      if (this.stopped || this.fallbackPromise) return null;
      const free = this.tryAcquireSlot();
      if (free) return free;
      if (this.slots.length === 0) return null;
      await new Promise<void>((resolve) => {
        this.slotWaiters.add(resolve);
      });
    }
  }

  private notifySlotAvailable(): void {
    if (this.slotWaiters.size === 0) return;
    const waiters = [...this.slotWaiters];
    this.slotWaiters.clear();
    for (const wake of waiters) wake();
  }

  private bootWorker(backend: BrowserOcrBackend, prune: boolean, gen: number): Promise<WorkerSlot> {
    const worker = this.createWorker();
    this.bootingWorkers.add(worker);
    const slot: WorkerSlot = {
      worker,
      backend,
      busy: false,
      alive: true,
      pending: new Map()
    };
    return new Promise<WorkerSlot>((resolve, reject) => {
      let ready = false;
      const failInit = (error: Error) => {
        this.bootingWorkers.delete(worker);
        slot.alive = false;
        worker.terminate();
        reject(error);
      };
      worker.onmessage = (event: MessageEvent<WorkerReply>) => {
        const msg = event.data;
        if (msg.type === 'download') {
          if (gen === this.generation && !this.stopped) {
            this.events.onDownload?.(msg.loaded, msg.total);
          }
        } else if (msg.type === 'ready') {
          ready = true;
          this.bootingWorkers.delete(worker);
          resolve(slot);
        } else if (msg.type === 'page') {
          slot.pending.get(msg.id)?.resolve(msg.page);
          slot.pending.delete(msg.id);
        } else if (msg.type === 'error') {
          if (msg.id === undefined) {
            const err = new Error(msg.message);
            if (!ready) failInit(err);
            else this.dropSlot(slot, err);
          } else {
            const err = makePageError(msg.message, msg.code);
            slot.pending.get(msg.id)?.reject(err);
            slot.pending.delete(msg.id);
          }
        }
      };
      worker.onerror = (event) => {
        const err = new Error(event.message || 'The OCR worker crashed');
        if (!ready) failInit(err);
        else this.dropSlot(slot, err);
      };
      worker.postMessage({
        type: 'init',
        backend,
        prune,
        lowMemory: this.lowMemory,
        unsharedWasm: this.unsharedWasm
      } satisfies WorkerRequest);
    });
  }

  private dropSlot(slot: WorkerSlot, error: Error): void {
    slot.alive = false;
    slot.worker.terminate();
    const idx = this.slots.indexOf(slot);
    if (idx >= 0) {
      this.slots.splice(idx, 1);
      this.events.onWorkers?.(this.slots.length);
    }
    if (this.slots.length === 0 && !this.fallbackPromise) {
      this.backend = null;
    }
    for (const { reject } of slot.pending.values()) reject(error);
    slot.pending.clear();
    this.notifySlotAvailable();
  }

  private sendToSlot(slot: WorkerSlot, file: Blob): Promise<Record<string, unknown>> {
    if (!slot.alive) return Promise.reject(new Error('The OCR worker is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      slot.pending.set(id, { resolve, reject });
      slot.worker.postMessage({ type: 'page', id, file } satisfies WorkerRequest);
    });
  }
}

function makePageError(message: string, code?: WorkerErrorCode): Error {
  return code === 'decode' ? new PageDecodeError(message) : new Error(message);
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
