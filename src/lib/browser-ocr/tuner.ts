/**
 * The engine's side of "Auto": this device's speed table, kept in localStorage,
 * and the decisions taken from it (`tuning.ts`).
 */
import { findGpuAdapter } from './gpu-adapter';
import type { BrowserOcrBackend } from './protocol';
import {
  WEBGPU_BLOCK_MS,
  decidePool,
  loadSpeedTable,
  newSpeedTable,
  recordFirstCpuPage,
  recordPage,
  saveSpeedTable,
  speedTableClears,
  speedTableKey,
  throughput,
  type PoolDecision,
  type PoolLimits,
  type PoolPlan,
  type SpeedTable
} from './tuning';

/** The GPU as far as the browser names it; null: it offers none; undefined: no answer yet. */
export async function describeGpu(): Promise<string | null | undefined> {
  try {
    // A wedged GPU process must not hold up OCR: the worker finds out itself.
    const adapter = await Promise.race([
      findGpuAdapter(),
      new Promise<undefined>((resolve) => setTimeout(resolve, 4000))
    ]);
    if (!adapter) return adapter;
    const names = ['vendor', 'architecture', 'device', 'description'].map(
      (k) => adapter.info?.[k] ?? ''
    );
    return names.join(' ').trim() || 'unnamed';
  } catch {
    return null;
  }
}

export interface PoolTunerOptions {
  limits: PoolLimits;
  /** Worker count fixed in the settings: only the backend is chosen. */
  fixedWorkers?: number;
  /** Backend fixed in the settings: only the worker count is chosen. */
  only?: BrowserOcrBackend;
  oneBackendAtATime?: boolean;
  gpu?: () => Promise<string | null | undefined>;
  now?: () => number;
}

export class PoolTuner {
  private table: SpeedTable = newSpeedTable('', 0);
  private limits: PoolLimits;
  private readonly now: () => number;
  private clears = speedTableClears();

  constructor(private readonly options: PoolTunerOptions) {
    // A number set by hand is the user's call; it is lowered only when workers fail.
    const free = { webgpu: Infinity, wasm: Infinity };
    this.limits = options.fixedWorkers ? free : { ...options.limits };
    this.now = options.now ?? Date.now;
  }

  /** Reads what is known about this device. Call before the first `decide`. */
  async load(): Promise<void> {
    const gpu = await (this.options.gpu ?? describeGpu)();
    if (gpu === null) this.limits.webgpu = 0;
    this.table = loadSpeedTable(
      speedTableKey({
        userAgent: globalThis.navigator?.userAgent ?? '',
        cores: globalThis.navigator?.hardwareConcurrency ?? 0,
        gpu
      }),
      this.now()
    );
  }

  decide(pagesLeft: number, running?: PoolPlan): PoolDecision {
    const { only } = this.options;
    const limits = { ...this.limits };
    limits.webgpu = Math.min(limits.webgpu, this.table.webgpuMost ?? Infinity);
    if (only === 'webgpu') {
      // Asked for by name: tried on every run, and CPU only once it failed.
      if (limits.webgpu > 0) limits.wasm = 0;
    } else if (only === 'wasm' || (this.table.webgpuBlockedUntil ?? 0) > this.now()) {
      limits.webgpu = 0;
    }
    return decidePool(this.table, limits, {
      fixedWorkers: this.options.fixedWorkers,
      oneBackendAtATime: this.options.oneBackendAtATime,
      pagesLeft,
      running
    });
  }

  record(backend: BrowserOcrBackend, workers: number, work: number, ms: number): void {
    this.startOverIfCleared();
    recordPage(this.table, backend, workers, work, ms);
    saveSpeedTable(this.table);
  }

  /** A worker's first page, warm-up included: only a hopeless CPU is judged by it. */
  recordFirst(backend: BrowserOcrBackend, workers: number, work: number, ms: number): void {
    if (backend !== 'wasm' || !(work > 0) || !(ms > 0)) return;
    this.startOverIfCleared();
    const most = this.options.fixedWorkers ? workers : this.limits.wasm;
    recordFirstCpuPage(this.table, workers, most, work, ms);
    saveSpeedTable(this.table);
  }

  private startOverIfCleared(): void {
    if (this.clears === speedTableClears()) return;
    this.clears = speedTableClears();
    this.table = newSpeedTable(this.table.key, this.now());
  }

  /** More workers than this could not be started here. */
  cap(backend: BrowserOcrBackend, workers: number): void {
    this.limits[backend] = Math.min(this.limits[backend], workers);
  }

  /** WebGPU did not load, or broke on a page while `workers` of them ran. */
  webGpuFailed(workers?: number): void {
    this.limits.webgpu = 0;
    if (workers === undefined) return;
    this.startOverIfCleared();
    const { webgpu } = this.table.rates;
    const good = Object.keys(webgpu)
      .map(Number)
      .filter((k) => k < workers && throughput(this.table, 'webgpu', k) !== null);
    if (good.length > 0) {
      // Fewer worked: most likely video memory (about 300 MB per worker).
      this.table.webgpuMost = Math.max(...good);
      for (const k of Object.keys(webgpu).map(Number)) {
        if (k > this.table.webgpuMost) delete webgpu[k];
      }
    } else {
      this.table.webgpuBlockedUntil = this.now() + WEBGPU_BLOCK_MS;
      this.table.rates.webgpu = {};
    }
    saveSpeedTable(this.table);
  }
}
