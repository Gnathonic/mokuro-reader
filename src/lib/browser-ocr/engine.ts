/**
 * The app's handle on the in-browser OCR worker pool (#153).
 *
 * Which backend reads the pages, and with how many workers, is a `PoolPlan`.
 * With a `PoolTuner` ("Auto") the plan follows what this device measured on
 * its own pages (`tuning.ts`): both backends first read side by side, then the
 * better one is scaled up while that pays. Without a tuner the plan is fixed:
 * WebGPU if it loads, else onnxruntime's single-thread WASM (the app is never
 * cross-origin isolated).
 *
 * Worker #0 boots first (downloading and verifying models into OPFS once), and
 * once ready, the other workers boot in parallel in the background from OPFS
 * so the first page starts immediately.
 *
 * A WebGPU inference failure or 60 s watchdog timeout transitions the pool to
 * WASM and retries any interrupted pages. An image decode error (`decode`)
 * belongs to that page alone and never downgrades WebGPU. Stopping the engine
 * terminates all workers immediately without triggering a WASM fallback.
 */
import type { BrowserOcrBackend, WorkerErrorCode, WorkerReply, WorkerRequest } from './protocol';
import type { PoolDecision, PoolLimits, PoolPlan } from './tuning';
import type { PoolTuner } from './tuner';

/** How long one WebGPU page may take before the engine gives up on WebGPU. */
const WEBGPU_PAGE_WATCHDOG_MS = 60_000;
/** No worker needs this long to warm up: a first page that does is just slow. */
const LONGEST_WARM_UP_MS = 20_000;

export interface EngineEvents {
  onDownload?: (loaded: number, total: number) => void;
  /** The engine moved to another backend: WebGPU failed, or measuring chose. */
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

/** Another worker reads this page instead: this one was too slow with it. */
class PageTakenOverError extends Error {}

class FallbackInterruptedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FallbackInterruptedError';
  }
}

interface PendingPage {
  resolve: (reply: PageReply) => void;
  reject: (error: Error) => void;
}

interface WorkerSlot {
  worker: Worker;
  backend: BrowserOcrBackend;
  busy: boolean;
  alive: boolean;
  /** Pages read so far; the first one also warms the worker up. */
  pagesRead: number;
  pending: Map<number, PendingPage>;
}

/** A page taken from a slow worker: it ran `ms` there without an end. */
interface TakenOver {
  backend: BrowserOcrBackend;
  workers: number;
  ms: number;
}

/** Time as the engine sees it; tests pass a virtual one. */
export interface EngineClock {
  now(): number;
  /** Runs `run` after `ms`; returns how to cancel that. */
  after(ms: number, run: () => void): () => void;
}

const realClock: EngineClock = {
  now: () => performance.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  }
};

interface PageReply {
  page: Record<string, unknown>;
  ms?: number;
  work?: number;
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

/**
 * How far "Auto" may scale each backend. Measuring decides whether more workers
 * help; this only keeps the pool within the device's memory (about 270 MB per
 * CPU worker, 210 MB plus GPU memory per WebGPU worker) and leaves half of the
 * hardware threads to the reader.
 */
export function poolLimits(
  hardwareConcurrency: number = typeof navigator !== 'undefined'
    ? navigator.hardwareConcurrency || 4
    : 4,
  deviceMemory: number | undefined = typeof navigator !== 'undefined'
    ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
    : undefined,
  mobile: boolean = isMobileOrTablet(),
  appleMobile: boolean = isAppleMobile()
): PoolLimits {
  if (mobile || appleMobile) {
    return {
      webgpu: defaultConcurrency('webgpu', hardwareConcurrency, deviceMemory, mobile, appleMobile),
      wasm: defaultConcurrency('wasm', hardwareConcurrency, deviceMemory, mobile, appleMobile)
    };
  }
  const half = Math.max(1, Math.floor((hardwareConcurrency || 4) / 2));
  // Browsers report at most 8 GB or nothing on many machines: treat both as 8.
  const memory = deviceMemory ?? 8;
  const byMemory = memory <= 2 ? 1 : memory <= 4 ? 2 : memory < 16 ? 6 : 12;
  return { webgpu: Math.min(half, byMemory, 4), wasm: Math.min(half, byMemory) };
}

/** Phones, tablets and computers with 4 GB or less. */
export function isLowMemoryDevice(): boolean {
  if (isMobileOrTablet()) return true;
  if (typeof navigator === 'undefined') return false;
  return ((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? Infinity) <= 4;
}

export interface PoolTask {
  index: number;
  file: Blob;
}

export interface PoolHooks {
  onStart?: (index: number) => void;
  onPage: (index: number, page: Record<string, unknown>) => Promise<void> | void;
  onError: (index: number, error: Error) => Promise<void> | void;
  /** Pages still waiting, so "Auto" starts no trial it cannot finish. */
  pagesLeft?: () => number;
}

export class BrowserOcrEngine {
  private slots: WorkerSlot[] = [];
  private bootingWorkers = new Map<Worker, (reason: Error) => void>();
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
  /** Workers per backend that may take pages; the others idle or are gone. */
  private plan: PoolPlan = { webgpu: 0, wasm: 0 };
  /** Bumped whenever the backend's working workers change: a page counts as a
   * speed sample only when they stayed the same while it was read. */
  private epoch: PoolPlan = { webgpu: 0, wasm: 0 };
  private booting: PoolPlan = { webgpu: 0, wasm: 0 };
  /** The queue ran dry: the last pages have the machine to themselves. */
  private draining = false;
  private webGpuBroken = false;
  private cancelLoad: ((reason: Error) => void) | null = null;
  /** Without a tuner: how many workers could be started here at most. */
  private ceiling: PoolPlan = { webgpu: Infinity, wasm: Infinity };
  private pagesLeft: (() => number) | null = null;
  /** How long the last page took on each backend, 0 before the first one. */
  private pageMs: PoolPlan = { webgpu: 0, wasm: 0 };

  constructor(
    private readonly events: EngineEvents = {},
    private readonly createWorker: WorkerFactory = defaultFactory,
    private readonly hasWebGpu: () => boolean = () =>
      typeof navigator !== 'undefined' && 'gpu' in navigator,
    private readonly concurrency?: number,
    private readonly lowMemory: boolean = isLowMemoryDevice(),
    private readonly tuner?: PoolTuner,
    private readonly clock: EngineClock = realClock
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
    this.followPlan();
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

    if (this.tuner) {
      // No worker exists yet that `stop` could end, and a GPU may answer late.
      await Promise.race([
        this.tuner.load(),
        new Promise<never>((_, reject) => (this.cancelLoad = reject))
      ]).finally(() => (this.cancelLoad = null));
      if (this.stopped || gen !== this.generation) throw new EngineStoppedError();
    }
    let decision = this.decide();
    if (decision.plan.webgpu > 0) {
      try {
        await this.bootFirst('webgpu', gen);
      } catch (error) {
        if (this.stopped || error instanceof EngineStoppedError) throw error;
        this.events.onBackend?.('wasm', errorMessage(error));
        this.tuner?.webGpuFailed();
        this.webGpuBroken = true;
        decision = this.decide();
      }
    }
    if (this.slots.length === 0) await this.bootFirst('wasm', gen);
    this.backend = this.slots[0].backend;
    this.plan = decision.plan;
    this.events.onWorkers?.(this.slots.length);
    this.followPlan();
    return this.backend;
  }

  private async bootFirst(backend: BrowserOcrBackend, gen: number): Promise<void> {
    const slot = await this.bootWorker(backend, true);
    if (this.stopped || gen !== this.generation) {
      slot.worker.terminate();
      throw new EngineStoppedError();
    }
    this.slots.push(slot);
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
        return await this.readOnSlot(slot, file);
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
          await this.fallbackToWasm(reason, slot);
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
    this.pagesLeft = hooks.pagesLeft ?? null;
    this.draining = false;
    await this.start(maxWorkers);
    // A pool that is still warm from the last run follows today's queue.
    this.followPlan();
    const retries: PoolTask[] = [];
    const reading = new Map<WorkerSlot, { task: PoolTask; since: number }>();
    const takenOver = new Map<PoolTask, TakenOver>();
    let cancelTimer: (() => void) | null = null;
    let inFlight = 0;
    let settled = false;
    let restarting = false;

    const takeTask = (): PoolTask | null => {
      if (retries.length > 0) return retries.shift()!;
      const task = pickNext();
      this.draining = task === null;
      return task;
    };

    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        cancelTimer?.();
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

        for (const slot of this.workingSlots()) {
          if (slot.busy) continue;
          const task = takeTask();
          if (!task) break;
          slot.busy = true;
          inFlight++;
          reading.set(slot, { task, since: this.clock.now() });
          hooks.onStart?.(task.index);
          void runOnSlot(slot, task);
        }
        takeOverSlowPage();

        if (inFlight === 0) {
          // Only finish if no fallback is in flight and nothing left to pick.
          const waiting = takeTask();
          if (!waiting) {
            finish();
            return;
          }
          retries.unshift(waiting);
          // All workers died? Reboot one so the queue never stalls.
          if (this.slots.length === 0 && this.bootingWorkers.size === 0) {
            if (restarting) return;
            restarting = true;
            void this.start().then(
              () => {
                restarting = false;
                dispatch();
              },
              (err) => finish(err instanceof Error ? err : new Error(String(err)))
            );
            return;
          }
        }

        // Wake whenever a background worker joins or a slot frees up.
        this.slotWaiters.add(dispatch);
      };

      // The queue is empty and workers of one backend idle while the other one
      // still reads: a hopeless GPU can hold the last page for a minute.
      const takeOverSlowPage = () => {
        cancelTimer?.();
        cancelTimer = null;
        if (!this.draining || retries.length > 0) return;
        const idle = this.workingSlots().find((s) => !s.busy && this.pageMs[s.backend] > 0);
        if (!idle) return;
        const patience = 2 * this.pageMs[idle.backend];
        let wait = Infinity;
        for (const [slot, { task, since }] of reading) {
          if (slot.backend === idle.backend || !slot.alive) continue;
          const ms = this.clock.now() - since;
          if (ms < patience) {
            wait = Math.min(wait, patience - ms);
            continue;
          }
          // The first page includes the warm-up and says little about the speed.
          if (slot.pagesRead > 0 || ms > LONGEST_WARM_UP_MS) {
            takenOver.set(task, { backend: slot.backend, workers: this.plan[slot.backend], ms });
          }
          this.retire(slot, new PageTakenOverError());
          if (this.backend === slot.backend && this.ready(slot.backend).length === 0) {
            this.backend = idle.backend;
            this.events.onBackend?.(idle.backend, 'faster on this device');
          }
          return;
        }
        if (wait < Infinity) cancelTimer = this.clock.after(wait, dispatch);
      };

      const runOnSlot = async (slot: WorkerSlot, task: PoolTask) => {
        let read = false;
        try {
          const page = await this.readOnSlot(slot, task.file, takenOver.get(task));
          read = true;
          if (!this.stopped) {
            await hooks.onPage(task.index, page);
          }
        } catch (error) {
          if (this.stopped || error instanceof EngineStoppedError) {
            // Cancelled — drop silently.
          } else if (error instanceof PageTakenOverError) {
            retries.unshift(task);
          } else if (error instanceof PageDecodeError) {
            await hooks.onError(task.index, error);
          } else if (slot.backend === 'webgpu' && !read) {
            // (A page that could not be saved says nothing about the GPU.)
            retries.unshift(task);
            try {
              await this.fallbackToWasm(errorMessage(error), slot);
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
          reading.delete(slot);
          inFlight--;
          this.followPlan();
          this.notifySlotAvailable();
          if (!settled) dispatch();
        }
      };

      dispatch();
    });
  }

  stop(): void {
    this.stopped = true;
    this.cancelLoad?.(new EngineStoppedError());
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
    return Math.max(1, Math.min(desired, this.maxWorkersHint, this.ceiling[backend]));
  }

  /** What the pool should look like now: measured with a tuner, else fixed. */
  private decide(): PoolDecision {
    const webgpu = !this.webGpuBroken && !this.unsharedWasm && this.hasWebGpu();
    if (this.tuner) {
      if (!webgpu) this.tuner.cap('webgpu', 0);
      const left = Math.max(1, this.pagesLeft?.() ?? this.maxWorkersHint);
      const { plan, settled } = this.tuner.decide(left, this.plan);
      const atMost = (n: number) => Math.min(n, Math.max(1, this.maxWorkersHint));
      return { plan: { webgpu: atMost(plan.webgpu), wasm: atMost(plan.wasm) }, settled };
    }
    const backend = this.backend ?? (webgpu ? 'webgpu' : 'wasm');
    return {
      plan: { webgpu: 0, wasm: 0, [backend]: this.targetConcurrency(backend) },
      settled: true
    };
  }

  private ready(backend: BrowserOcrBackend): WorkerSlot[] {
    return this.slots.filter((s) => s.alive && s.backend === backend);
  }

  /** The workers that take pages: the plan's, or whoever is there until those are up. */
  private workingSlots(): WorkerSlot[] {
    const planned = [
      ...this.ready('webgpu').slice(0, this.plan.webgpu),
      ...this.ready('wasm').slice(0, this.plan.wasm)
    ];
    return planned.length > 0 ? planned : this.slots.filter((s) => s.alive);
  }

  /** Bring the pool to the current plan: start what is missing, drop what is over. */
  private followPlan(): void {
    if (!this.backend || this.stopped || this.fallbackPromise) return;
    const { plan, settled } = this.decide();
    for (const backend of ['webgpu', 'wasm'] as const) {
      if (plan[backend] !== this.plan[backend]) this.epoch[backend]++;
    }
    this.plan = plan;

    // Workers outside the plan stay warm while measuring goes on, except where
    // memory is short: there the old ones leave before the new ones start.
    const replaced = this.slots.some((s) => s.alive && plan[s.backend] > 0);
    if (this.lowMemory || (settled && replaced)) {
      const working = this.workingSlots();
      for (const slot of [...this.slots]) {
        const planned = plan[slot.backend] > 0 && working.includes(slot);
        if (!planned && !slot.busy) this.retire(slot);
      }
      if (this.lowMemory && this.slots.some((s) => plan[s.backend] === 0)) return;
    }

    for (const backend of ['webgpu', 'wasm'] as const) {
      const missing = Math.min(
        plan[backend] - this.ready(backend).length - this.booting[backend],
        // Near the end of the queue a new worker would have nothing to read.
        this.pagesLeft?.() ?? Infinity
      );
      for (let i = 0; i < missing; i++) void this.bootExtra(backend, this.generation);
    }

    const lead = plan[this.backend] > 0 ? this.backend : plan.webgpu > 0 ? 'webgpu' : 'wasm';
    if (lead !== this.backend && this.ready(lead).length > 0) {
      this.backend = lead;
      this.events.onBackend?.(lead, settled ? 'faster on this device' : 'still comparing');
    }
  }

  private async bootExtra(backend: BrowserOcrBackend, gen: number): Promise<void> {
    this.booting[backend]++;
    let slot: WorkerSlot | null = null;
    try {
      slot = await this.bootWorker(backend, false);
    } catch {
      // A further worker failing (e.g. tight memory) leaves the others running.
    } finally {
      this.booting[backend]--;
    }
    if (this.stopped || gen !== this.generation) {
      slot?.worker.terminate();
      return;
    }
    if (slot) {
      this.slots.push(slot);
      this.epoch[backend]++;
      // The workers before it may all have died while it was loading.
      if (!this.fallbackPromise) this.backend ??= backend;
      this.events.onWorkers?.(this.slots.length);
      this.followPlan();
    } else {
      // Not tried again after every page.
      const running = this.ready(backend).length + this.booting[backend];
      this.ceiling[backend] = running;
      if (backend === 'webgpu' && running === 0) this.tuner?.webGpuFailed();
      else this.tuner?.cap(backend, running);
      if (this.slots.length === 0 && this.bootingWorkers.size === 0 && !this.fallbackPromise) {
        // Nothing runs any more. Whoever waits calls `start`, which tries what is
        // left and reports a failure instead of booting for ever.
        this.backend = null;
      }
      this.followPlan();
    }
    this.notifySlotAvailable();
  }

  private retire(slot: WorkerSlot, reason: Error = new EngineStoppedError()): void {
    slot.alive = false;
    slot.worker.terminate();
    for (const { reject } of slot.pending.values()) reject(reason);
    slot.pending.clear();
    this.slots = this.slots.filter((s) => s !== slot);
    this.epoch[slot.backend]++;
    this.events.onWorkers?.(this.slots.length);
  }

  /** One page on one worker, and what it says about this device's speed. */
  private async readOnSlot(
    slot: WorkerSlot,
    file: Blob,
    takenOver?: TakenOver
  ): Promise<Record<string, unknown>> {
    const { backend } = slot;
    const { draining } = this;
    const epoch = this.epoch[backend];
    const since = this.clock.now();
    const promise = this.sendToSlot(slot, file);
    const { page, ms, work } =
      backend === 'webgpu' ? await withWatchdog(promise, WEBGPU_PAGE_WATCHDOG_MS) : await promise;
    const warm = slot.pagesRead++ > 0;
    this.pageMs[backend] = this.clock.now() - since;
    if (!this.tuner) return page;
    // Now its work is known. The slow worker needed even longer than this.
    if (takenOver && work !== undefined) {
      this.tuner.record(takenOver.backend, takenOver.workers, work, takenOver.ms);
    }
    const workers = this.plan[backend];
    const working = this.workingSlots();
    // A worker left over from the last plan competes until its page is done.
    if (!working.includes(slot)) this.epoch[backend]++;
    const steady =
      epoch === this.epoch[backend] &&
      this.ready(backend).length >= workers &&
      this.ready(backend).every((s) => !s.busy || working.includes(s));
    if (steady && !draining && workers > 0 && ms !== undefined && work !== undefined) {
      if (warm) this.tuner.record(backend, workers, work, ms);
      else this.tuner.recordFirst(backend, workers, work, ms);
    }
    return page;
  }

  private fallbackToWasm(reason: string, failed: WorkerSlot): Promise<void> {
    if (this.fallbackPromise) return this.fallbackPromise;
    // A page of an already ended WebGPU worker reports late: only its page is left to do.
    if (this.webGpuBroken) return Promise.resolve();
    const gen = ++this.generation;
    const run = (async () => {
      this.webGpuBroken = true;
      // A worker that crashed is out of the pool already, but it was one of them.
      const crashed = failed.alive ? 0 : 1;
      this.tuner?.webGpuFailed(this.ready('webgpu').length + this.booting.webgpu + crashed);
      // CPU workers that already run (Auto measures both) keep their pages.
      this.terminateAll(new FallbackInterruptedError(reason), 'webgpu');
      this.backend = null;
      this.events.onWorkers?.(this.slots.length);
      if (this.stopped) throw new EngineStoppedError();
      this.events.onBackend?.('wasm', reason);
      if (this.slots.length === 0) {
        const slot = await this.bootWorker('wasm', false);
        if (this.stopped || gen !== this.generation) {
          slot.worker.terminate();
          throw new EngineStoppedError();
        }
        this.slots.push(slot);
      }
      this.backend = 'wasm';
      this.epoch.wasm++;
      this.events.onWorkers?.(this.slots.length);
    })();
    const p = run.finally(() => {
      if (this.fallbackPromise === p) this.fallbackPromise = null;
      this.followPlan();
      this.notifySlotAvailable();
    });
    this.fallbackPromise = p;
    return p;
  }

  /** Ends every booting worker, and the running ones (of one backend only, if named). */
  private terminateAll(reason: Error, only?: BrowserOcrBackend): void {
    const booting = [...this.bootingWorkers.values()];
    this.bootingWorkers.clear();
    for (const fail of booting) fail(reason);
    const ended = this.slots.filter((s) => !only || s.backend === only);
    this.slots = this.slots.filter((s) => !ended.includes(s));
    for (const slot of ended) {
      slot.alive = false;
      slot.worker.terminate();
      for (const { reject } of slot.pending.values()) reject(reason);
      slot.pending.clear();
    }
  }

  private tryAcquireSlot(): WorkerSlot | null {
    if (this.stopped || this.fallbackPromise) return null;
    const free = this.workingSlots().find((s) => !s.busy);
    if (!free) return null;
    free.busy = true;
    return free;
  }

  private async acquireSlot(): Promise<WorkerSlot | null> {
    for (;;) {
      if (this.stopped || this.fallbackPromise) return null;
      const free = this.tryAcquireSlot();
      if (free) return free;
      if (this.slots.length === 0 && this.bootingWorkers.size === 0) return null;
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

  private bootWorker(backend: BrowserOcrBackend, prune: boolean): Promise<WorkerSlot> {
    const gen = this.generation;
    const worker = this.createWorker();
    const slot: WorkerSlot = {
      worker,
      backend,
      busy: false,
      alive: true,
      pagesRead: 0,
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
      this.bootingWorkers.set(worker, failInit);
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
          slot.pending.get(msg.id)?.resolve(msg);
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
      this.epoch[slot.backend]++;
      this.events.onWorkers?.(this.slots.length);
    }
    if (this.slots.length === 0 && !this.fallbackPromise) {
      this.backend = null;
    }
    for (const { reject } of slot.pending.values()) reject(error);
    slot.pending.clear();
    this.notifySlotAvailable();
  }

  private sendToSlot(slot: WorkerSlot, file: Blob): Promise<PageReply> {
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
