/**
 * How "Auto" picks the OCR backend and the number of workers: by measuring this
 * device, on the pages it has to read anyway.
 *
 * No property of a browser says whether its GPU beats its CPU at this job. A
 * page is about 30 recognizer calls, most of them tiny, and on WebGPU each one
 * costs a round trip whatever its size, so a slow integrated GPU loses to a
 * fast CPU while a discrete GPU wins several times over (and only with
 * several workers, since one alone mostly waits). So the engine tries a few
 * set-ups on real pages, keeps what it measured per device, and settles.
 *
 * Everything here is pure except `loadSpeedTable` / `saveSpeedTable` /
 * `clearSpeedTable`. `engine.ts` runs the plans and reports the samples.
 */
import type { BrowserOcrBackend } from './protocol';

/** How many workers of each backend read pages at the same time. */
export type PoolPlan = Record<BrowserOcrBackend, number>;

/** The most workers each backend may use here (0 = backend unavailable). */
export type PoolLimits = Record<BrowserOcrBackend, number>;

/** What `workers` parallel workers of one backend did, summed over pages. */
export interface SpeedSample {
  work: number;
  /** Summed per-page time (not wall time: the pages overlap). */
  ms: number;
  pages: number;
}

export interface SpeedTable {
  /** Browser, cores and GPU this was measured on (`speedTableKey`). */
  key: string;
  /** When measuring started (epoch ms). */
  at: number;
  rates: Record<BrowserOcrBackend, Record<number, SpeedSample>>;
  /** WebGPU failed on a page here: left alone until this time (epoch ms). */
  webgpuBlockedUntil?: number;
  /** More WebGPU workers than this broke it here (video memory). */
  webgpuMost?: number;
}

/** Bump when the pipeline's speed changes enough to make old numbers wrong. */
export const SPEED_TABLE_VERSION = 1;
export const SPEED_TABLE_STORAGE_KEY = 'mokuro-reader:browser-ocr-speed';
/** A driver update or a new cooler is invisible to the key, so nothing lasts for ever. */
export const SPEED_TABLE_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;
/** A WebGPU failure costs up to a minute of watchdog: not once per run. */
export const WEBGPU_BLOCK_MS = 24 * 60 * 60 * 1000;

/** Pages a set-up needs before its speed counts (and at least one per worker). */
const MIN_PAGES = 3;
/** Older pages fade out, so a table follows a device that got slower or faster. */
const MAX_PAGES = 60;
/** k workers do at most about k^0.85 times the work of one. */
const SCALING = 0.85;
/** More workers, or leaving WebGPU, must be worth at least this much. */
const WORTHWHILE = 1.1;
/**
 * A CPU worker's first page takes at most about this many times as long as its
 * later ones. (No such limit for WebGPU: its first page compiles the shaders.)
 */
const CPU_WARM_UP = 2;

const BACKENDS: readonly BrowserOcrBackend[] = ['webgpu', 'wasm'];

/**
 * How hard a page was: recognizer pixels (width × lines at height 48) plus the
 * detector's share. On one device the time per unit is the same within a few
 * percent for a CPU worker, so different pages compare fairly.
 */
export function pageWork(recognizerWidth: number, detectorPixels: number): number {
  return recognizerWidth + detectorPixels / 450;
}

export function speedTableKey(parts: {
  userAgent: string;
  cores: number;
  /** null: none; undefined: the browser has not answered yet. */
  gpu: string | null | undefined;
}): string {
  const gpu = parts.gpu === undefined ? UNKNOWN_GPU : (parts.gpu ?? 'no-gpu');
  return [SPEED_TABLE_VERSION, parts.cores, gpu, parts.userAgent].join('|');
}

const UNKNOWN_GPU = '?';

/** A GPU that answered too late to be named is taken for the one known here. */
function sameDevice(a: string, b: string): boolean {
  if (a === b) return true;
  const [x, y] = [a.split('|'), b.split('|')];
  if (x[2] !== UNKNOWN_GPU && y[2] !== UNKNOWN_GPU) return false;
  x[2] = y[2] = '';
  return x.join('|') === y.join('|');
}

export function newSpeedTable(key: string, now: number): SpeedTable {
  return { key, at: now, rates: { webgpu: {}, wasm: {} } };
}

export function recordPage(
  table: SpeedTable,
  backend: BrowserOcrBackend,
  workers: number,
  work: number,
  ms: number
): void {
  if (!(work > 0) || !(ms > 0)) return;
  const was = table.rates[backend][workers] ?? { work: 0, ms: 0, pages: 0 };
  const keep = was.pages >= MAX_PAGES ? 0.5 : 1;
  table.rates[backend][workers] = {
    work: was.work * keep + work,
    ms: was.ms * keep + ms,
    pages: was.pages * keep + 1
  };
}

/** Work per ms of `workers` parallel workers, or null while there are too few pages. */
export function throughput(
  table: SpeedTable,
  backend: BrowserOcrBackend,
  workers: number
): number | null {
  const s = table.rates[backend][workers];
  if (!s || s.pages < Math.max(MIN_PAGES, workers)) return null;
  return (workers * s.work) / s.ms;
}

/**
 * The first page of a CPU worker does not count, except where it settles the
 * question: the CPU would lose to the measured GPU even without the warm-up and
 * with all its workers. On a headset that saves two pages of 20 s each.
 */
export function recordFirstCpuPage(
  table: SpeedTable,
  workers: number,
  mostWorkers: number,
  work: number,
  ms: number
): void {
  if (table.rates.wasm[workers]) return;
  const gpu = Object.keys(table.rates.webgpu).map((k) => throughput(table, 'webgpu', Number(k)));
  const atBest =
    CPU_WARM_UP * ((workers * work) / ms) * Math.max(1, mostWorkers / workers) ** SCALING;
  if (!(atBest * WORTHWHILE < Math.max(0, ...gpu.map((rate) => rate ?? 0)))) return;
  for (let i = 0; i < Math.max(MIN_PAGES, workers); i++) {
    recordPage(table, 'wasm', workers, work, ms);
  }
}

/** Worker counts tried for a backend, smallest first. */
export function workerSteps(limit: number): number[] {
  if (limit <= 0) return [];
  return [...new Set([1, Math.ceil(limit / 2), limit])].sort((a, b) => a - b);
}

interface Best {
  workers: number;
  rate: number;
}

/** The backend's fastest measured set-up; fewer workers win when nearly as fast. */
function bestMeasured(table: SpeedTable, backend: BrowserOcrBackend, steps: number[]): Best | null {
  let best: Best | null = null;
  for (const workers of steps) {
    const rate = throughput(table, backend, workers);
    if (rate !== null && (!best || rate > best.rate * WORTHWHILE)) best = { workers, rate };
  }
  return best;
}

/** On a tie WebGPU stays: it leaves the CPU to the reader. */
function fasterBackend(webgpu: Best | null, wasm: Best | null): BrowserOcrBackend | null {
  if (webgpu && !(wasm && wasm.rate > webgpu.rate * WORTHWHILE)) return 'webgpu';
  return wasm ? 'wasm' : null;
}

/** The next larger set-up worth a try, with the speed it could reach at best. */
function nextStep(table: SpeedTable, backend: BrowserOcrBackend, steps: number[]): Best | null {
  const measured = (k: number) => throughput(table, backend, k) !== null;
  // Counts below the first measured one were skipped on purpose.
  const first = steps.findIndex(measured);
  if (first < 0) return { workers: steps[0], rate: Infinity };
  steps = steps.slice(first);
  const i = steps.findIndex((k) => !measured(k));
  if (i < 0) return null;
  const last = throughput(table, backend, steps[i - 1])!;
  // The previous step brought little: more of the same brings less.
  if (i >= 2 && last < throughput(table, backend, steps[i - 2])! * WORTHWHILE) return null;
  // Judged by where the steps lead: one GPU worker may lose to twelve CPU
  // workers, and two as well, while four win.
  const most = steps[steps.length - 1];
  return { workers: steps[i], rate: last * (most / steps[i - 1]) ** SCALING };
}

export interface PlanOptions {
  /** Fixed worker count from the settings: only the backend is chosen. */
  fixedWorkers?: number;
  /** Phones: never keep both runtimes in memory at once. */
  oneBackendAtATime?: boolean;
  /** Pages left; a backend is not started for a trial that could not finish. */
  pagesLeft?: number;
  /** What runs now: a trial under way goes on although its own pages use up the queue. */
  running?: PoolPlan;
}

export interface PoolDecision {
  plan: PoolPlan;
  /** Nothing left to try: workers outside `plan` can go. */
  settled: boolean;
}

/** What the pool should run now, given what is known about this device. */
export function decidePool(
  table: SpeedTable,
  limits: PoolLimits,
  { fixedWorkers, oneBackendAtATime = false, pagesLeft = Infinity, running }: PlanOptions = {}
): PoolDecision {
  const usable = BACKENDS.filter((b) => limits[b] > 0);
  const stepsOf = (limit: number) =>
    fixedWorkers && limit > 0 ? [Math.min(fixedWorkers, limit)] : workerSteps(limit);
  const steps = { webgpu: stepsOf(limits.webgpu), wasm: stepsOf(limits.wasm) };
  // One worker is where two backends are compared. With nothing to compare it
  // would only slow the first volume down.
  if (usable.length === 1 && steps[usable[0]].length > 1) steps[usable[0]].shift();
  const only = (backend: BrowserOcrBackend, workers: number, settled: boolean): PoolDecision => ({
    plan: { webgpu: 0, wasm: 0, [backend]: workers },
    settled
  });

  const best = Object.fromEntries(
    BACKENDS.map((b) => [b, bestMeasured(table, b, steps[b])])
  ) as Record<BrowserOcrBackend, Best | null>;
  const winner = fasterBackend(best.webgpu, best.wasm);

  if (usable.length === 0) return only('wasm', 1, true);
  if (usable.length === 1 && steps[usable[0]].length === 1) {
    return only(usable[0], steps[usable[0]][0], true);
  }

  /** One page each to warm up, then enough to measure. */
  const canTry = (backend: BrowserOcrBackend, workers: number) =>
    (running?.[backend] ?? 0) > 0 || pagesLeft >= workers + Math.max(MIN_PAGES, workers);
  /** What a measured backend does while the other one is still being measured. */
  const known = (backend: BrowserOcrBackend): number =>
    nextStep(table, backend, steps[backend])?.workers ?? best[backend]!.workers;
  const unknown = usable.filter((b) => best[b] === null);
  if (unknown.length > 0) {
    // First meeting: both backends read pages side by side, so nothing is read
    // twice and a hopeless one never holds up the volume alone.
    if (usable.length === 2 && !oneBackendAtATime && !fixedWorkers) {
      const plan: PoolPlan = {
        webgpu: unknown.includes('webgpu') ? 1 : known('webgpu'),
        wasm: unknown.includes('wasm') ? 1 : known('wasm')
      };
      // Samples add up over short volumes, and a page that takes too long at the
      // end is taken over: only a handful of pages is not worth loading a runtime.
      const enough = pagesLeft >= plan.webgpu + plan.wasm + MIN_PAGES;
      if (enough || unknown.every((b) => (running?.[b] ?? 0) > 0)) return { plan, settled: false };
    } else if (!winner || canTry(unknown[0], steps[unknown[0]][0])) {
      return only(unknown[0], steps[unknown[0]][0], false);
    }
    return winner
      ? only(winner, known(winner), false)
      : only(unknown[0], steps[unknown[0]][0], false);
  }

  const lead = best[winner!]!;
  const trials = usable
    .map((backend) => ({ backend, next: nextStep(table, backend, steps[backend]) }))
    .filter(
      (t): t is { backend: BrowserOcrBackend; next: Best } =>
        t.next !== null && t.next.rate > lead.rate * WORTHWHILE
    )
    .sort((a, b) => b.next.rate - a.next.rate);
  if (trials.length === 0) return only(winner!, lead.workers, true);
  // More workers for the winner cost nothing even on a short queue.
  const trial = trials.find((t) => t.backend === winner || canTry(t.backend, t.next.workers));
  if (trial) return only(trial.backend, trial.next.workers, false);
  return only(winner!, lead.workers, false);
}

/** The stored table for this device, or a new one (other device, too old, unreadable). */
export function loadSpeedTable(
  key: string,
  now: number = Date.now(),
  storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage
): SpeedTable {
  try {
    const t = JSON.parse(storage?.getItem(SPEED_TABLE_STORAGE_KEY) ?? 'null') as SpeedTable | null;
    if (
      t &&
      typeof t.key === 'string' &&
      sameDevice(t.key, key) &&
      typeof t.at === 'number' &&
      t.at <= now &&
      now - t.at < SPEED_TABLE_MAX_AGE_MS &&
      typeof t.rates?.webgpu === 'object' &&
      typeof t.rates?.wasm === 'object'
    ) {
      if (t.key.split('|')[2] === UNKNOWN_GPU) t.key = key;
      return t;
    }
  } catch {
    // Unreadable or blocked storage: measure again.
  }
  return newSpeedTable(key, now);
}

export function saveSpeedTable(
  table: SpeedTable,
  storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage
): void {
  try {
    storage?.setItem(SPEED_TABLE_STORAGE_KEY, JSON.stringify(table));
  } catch {
    // Full or blocked storage only costs measuring again next time.
  }
}

/** What Auto has found out here so far within these settings, for the settings page. */
export function describeSpeedTable(
  settings: { only?: BrowserOcrBackend; fixedWorkers?: number } = {},
  storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage
): { backend: BrowserOcrBackend; workers: number } | null {
  let table: SpeedTable | null = null;
  try {
    table = JSON.parse(storage?.getItem(SPEED_TABLE_STORAGE_KEY) ?? 'null') as SpeedTable | null;
  } catch {
    return null;
  }
  const rates = table?.rates;
  if (!table || !rates?.webgpu || !rates.wasm) return null;
  const best = (b: BrowserOcrBackend) => {
    if (settings.only && settings.only !== b) return null;
    const counts = Object.keys(rates[b])
      .map(Number)
      .filter((n) => !settings.fixedWorkers || n === settings.fixedWorkers);
    return bestMeasured(table, b, counts);
  };
  const webgpu = best('webgpu');
  const wasm = best('wasm');
  const backend = fasterBackend(webgpu, wasm);
  if (!backend) return null;
  return { backend, workers: (backend === 'webgpu' ? webgpu : wasm)!.workers };
}

let clears = 0;
// The same button in another tab: this event reaches only the other tabs.
globalThis.addEventListener?.('storage', (event: Event) => {
  const { key, newValue } = event as StorageEvent;
  if (key === null || (key === SPEED_TABLE_STORAGE_KEY && newValue === null)) clears++;
});
/** Changes when the table was cleared, so a run in progress starts over too. */
export function speedTableClears(): number {
  return clears;
}

/** Forget what was measured, so it is measured again. */
export function clearSpeedTable(
  storage: Pick<Storage, 'removeItem'> | undefined = globalThis.localStorage
): void {
  clears++;
  try {
    storage?.removeItem(SPEED_TABLE_STORAGE_KEY);
  } catch {
    // Nothing stored where storage is blocked.
  }
}
