import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BrowserOcrEngine, poolLimits, type PoolTask } from './engine';
import { findGpuAdapter } from './gpu-adapter';
import { PoolTuner, type PoolTunerOptions } from './tuner';
import {
  SPEED_TABLE_MAX_AGE_MS,
  SPEED_TABLE_STORAGE_KEY,
  WEBGPU_BLOCK_MS,
  clearSpeedTable,
  decidePool,
  describeSpeedTable,
  loadSpeedTable,
  newSpeedTable,
  pageWork,
  recordPage,
  saveSpeedTable,
  workerSteps
} from './tuning';
import type { BrowserOcrBackend, WorkerReply, WorkerRequest } from './protocol';

/** Seconds a page takes on one worker while `active` workers of its backend run. */
type Speed = (active: number) => number;

interface Device {
  webgpu: Speed;
  wasm: Speed;
  gpuBreaksOnPage?: number;
  gpuBreaksWith?: number;
  /** The worker itself crashes instead of reporting an error. */
  gpuCrashes?: boolean;
  /** Memory for this many workers only. */
  mostWorkers?: number;
  /** No worker started after this many loads. */
  bootsOnly?: number;
  firstWorkerDies?: boolean;
  gpuHasNoAdapter?: boolean;
}

/** A pool of fake workers on a virtual clock: pages end in the order real ones would. */
class FakeDevice {
  now = 0;
  events: { at: number; run: () => void }[] = [];
  workers: FakeWorker[] = [];
  gpuPages = 0;
  mostBackendsAtOnce = 0;
  constructor(readonly device: Device) {}
  alive(backend?: BrowserOcrBackend) {
    return this.workers.filter(
      (w) => !w.terminated && w.backend && (!backend || w.backend === backend)
    );
  }
  busy(backend: BrowserOcrBackend) {
    return this.alive(backend).filter((w) => w.busy).length;
  }
  after(ms: number, run: () => void) {
    this.events.push({ at: this.now + ms, run });
  }
  /** Runs events in time order until `done` settles. */
  async drive(done: Promise<unknown>) {
    let settled = false;
    void done.then(
      () => (settled = true),
      () => (settled = true)
    );
    for (let idle = 0; !settled && idle < 200;) {
      for (let i = 0; i < 20; i++) await Promise.resolve();
      if (settled) break;
      this.events.sort((a, b) => a.at - b.at);
      const next = this.events.shift();
      if (!next) {
        idle++;
        await new Promise((r) => setTimeout(r, 0));
        continue;
      }
      idle = 0;
      this.now = next.at;
      next.run();
    }
    return done;
  }
}

class FakeWorker {
  onmessage: ((event: MessageEvent<WorkerReply>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  backend: BrowserOcrBackend | null = null;
  terminated = false;
  busy = false;
  pages = 0;
  constructor(private readonly pool: FakeDevice) {}
  private reply(data: WorkerReply) {
    if (!this.terminated) this.onmessage?.({ data } as MessageEvent<WorkerReply>);
  }
  postMessage(msg: WorkerRequest) {
    const { pool } = this;
    if (msg.type === 'init') {
      this.backend = msg.backend;
      pool.mostBackendsAtOnce = Math.max(
        pool.mostBackendsAtOnce,
        new Set(pool.alive().map((w) => w.backend)).size
      );
      const tooMany =
        pool.alive().length > (pool.device.mostWorkers ?? Infinity) ||
        pool.workers.length > (pool.device.bootsOnly ?? Infinity);
      pool.after(tooMany ? 2500 : 300, () =>
        tooMany
          ? this.reply({ type: 'error', message: 'out of memory' })
          : this.reply(
              msg.backend === 'webgpu' && pool.device.gpuHasNoAdapter
                ? { type: 'error', message: 'WebGPU has no adapter here' }
                : { type: 'ready', backend: msg.backend }
            )
      );
      return;
    }
    const backend = this.backend!;
    this.busy = true;
    // Pages differ in difficulty by a factor of 3, as real ones do.
    const difficulty = 0.5 + ((msg.file.size * 7) % 11) / 10;
    // The first page of a worker is slow (shaders, JIT) and must not count.
    const warmUp = this.pages++ === 0 ? 2 : 1;
    pool.after(1, () => {
      const ms = pool.device[backend](pool.busy(backend)) * 1000 * difficulty;
      pool.after(ms * warmUp, () => {
        this.busy = false;
        if (pool.device.firstWorkerDies && this === pool.workers[0]) {
          if (!this.terminated) this.onerror?.({ message: 'crashed' } as ErrorEvent);
          return;
        }
        const { gpuBreaksOnPage, gpuBreaksWith = Infinity } = pool.device;
        if (
          backend === 'webgpu' &&
          (++pool.gpuPages === gpuBreaksOnPage || pool.alive('webgpu').length >= gpuBreaksWith)
        ) {
          if (pool.device.gpuCrashes) {
            if (!this.terminated) this.onerror?.({ message: 'crashed' } as ErrorEvent);
            return;
          }
          this.reply({ type: 'error', id: msg.id, code: 'inference', message: 'device lost' });
          return;
        }
        this.reply({
          type: 'page',
          id: msg.id,
          page: { by: backend },
          ms: ms * warmUp,
          work: 5000 * difficulty
        });
      });
    });
  }
  terminate() {
    this.terminated = true;
  }
}

async function readVolume(
  device: Device,
  pages: number,
  options: Partial<PoolTunerOptions> & {
    lowMemory?: boolean;
    fixed?: number;
    saveFailsOn?: number;
  } = {}
) {
  const pool = new FakeDevice(device);
  const tuner = new PoolTuner({
    limits: { webgpu: 4, wasm: 12 },
    gpu: async () => 'test gpu',
    fixedWorkers: options.fixed,
    oneBackendAtATime: options.lowMemory,
    ...options
  });
  const backends: BrowserOcrBackend[] = [];
  const engine = new BrowserOcrEngine(
    { onBackend: (b) => backends.push(b) },
    () => {
      const w = new FakeWorker(pool);
      pool.workers.push(w);
      return w as unknown as Worker;
    },
    () => true,
    options.fixed,
    options.lowMemory ?? false,
    tuner,
    {
      now: () => pool.now,
      after: (ms, run) => {
        let on = true;
        pool.after(ms, () => on && run());
        return () => void (on = false);
      }
    }
  );
  const queue: PoolTask[] = Array.from({ length: pages }, (_, index) => ({
    index,
    file: new Blob(['x'.repeat(index + 1)])
  }));
  const read: number[] = [];
  const failed: number[] = [];
  await pool.drive(
    engine.runPool(
      () => queue.shift() ?? null,
      {
        onPage: (i) => {
          if (i === options.saveFailsOn) throw new Error('storage full');
          read.push(i);
        },
        onError: (i) => void failed.push(i),
        pagesLeft: () => queue.length
      },
      pages
    )
  );
  const result = {
    pool,
    read: read.sort((a, b) => a - b),
    failed,
    backend: engine.currentBackend,
    working: { webgpu: pool.alive('webgpu').length, wasm: pool.alive('wasm').length },
    backends,
    seconds: pool.now / 1000
  };
  engine.stop();
  return result;
}

const all = (n: number) => Array.from({ length: n }, (_, i) => i);
/** Workers share one GPU: more than `width` at once only wait for each other. */
const shared =
  (seconds: number, width: number): Speed =>
  (n) =>
    seconds * Math.max(1, n / width);
const cpu =
  (seconds: number): Speed =>
  (n) =>
    seconds * n ** 0.15;

const weakGpu: Device = { webgpu: shared(6, 1), wasm: cpu(3) };
const strongGpu: Device = { webgpu: shared(0.8, 4), wasm: cpu(3) };

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe('Auto, on a device it meets for the first time', () => {
  it('ends on the CPU, with many workers, where the GPU is slow', async () => {
    const run = await readVolume(weakGpu, 120);
    expect(run.read).toEqual(all(120));
    expect(run.backend).toBe('wasm');
    expect(run.working).toEqual({ webgpu: 0, wasm: 12 });
    expect(run.backends).toEqual(['wasm']);
    // The slow GPU read only what it took to find out.
    expect(run.pool.gpuPages).toBeLessThanOrEqual(6);
  });

  it('ends on WebGPU with several workers where the GPU is fast', async () => {
    const run = await readVolume(strongGpu, 120);
    expect(run.read).toEqual(all(120));
    expect(run.backend).toBe('webgpu');
    expect(run.working).toEqual({ webgpu: 4, wasm: 0 });
  });

  it('stops adding GPU workers once they only wait for each other', async () => {
    const run = await readVolume({ webgpu: shared(0.3, 1), wasm: cpu(8) }, 200);
    expect(run.working).toEqual({ webgpu: 1, wasm: 0 });
  });

  it('is faster than the old fixed ladder on both kinds of device', async () => {
    // What shipped before: WebGPU wherever it loads, two workers.
    const pages = 120;
    for (const device of [weakGpu, strongGpu]) {
      localStorage.clear();
      const old = (pages / 2) * device.webgpu(2);
      expect((await readVolume(device, pages)).seconds).toBeLessThan(old);
    }
  });

  it('measures on across short volumes, and reads one page without a second runtime', async () => {
    const one = await readVolume(weakGpu, 1);
    expect(one.pool.workers).toHaveLength(1);
    for (let i = 0; i < 6; i++) expect((await readVolume(weakGpu, 12)).read).toEqual(all(12));
    expect(describeSpeedTable()?.backend).toBe('wasm');
    // Too short for the slow GPU to be measured: it does not hold up the end.
    expect((await readVolume(weakGpu, 12)).pool.gpuPages).toBe(0);
    expect((await readVolume(weakGpu, 200)).working).toEqual({ webgpu: 0, wasm: 12 });
  });
});

describe('Auto, on a device it knows', () => {
  it('starts the winner at once and never boots the other backend', async () => {
    await readVolume(weakGpu, 120);
    const again = await readVolume(weakGpu, 40);
    expect(again.pool.workers.every((w) => w.backend === 'wasm')).toBe(true);
    expect(again.pool.workers).toHaveLength(12);
  });

  it('measures again for another GPU, after two months, and when asked', async () => {
    await readVolume(weakGpu, 120);
    const other = await readVolume(strongGpu, 120, { gpu: async () => 'another gpu' });
    expect(other.backend).toBe('webgpu');
    const old = await readVolume(weakGpu, 60, {
      gpu: async () => 'another gpu',
      now: () => Date.now() + SPEED_TABLE_MAX_AGE_MS + 1
    });
    expect(old.backend).toBe('wasm');
    clearSpeedTable();
    expect(describeSpeedTable()).toBeNull();
    expect((await readVolume(strongGpu, 120)).backend).toBe('webgpu');
  });

  it('survives unreadable storage', () => {
    localStorage.setItem(SPEED_TABLE_STORAGE_KEY, '{"key":"k","rates":');
    expect(loadSpeedTable('k', 5)).toEqual(newSpeedTable('k', 5));
    expect(describeSpeedTable()).toBeNull();
    localStorage.setItem(SPEED_TABLE_STORAGE_KEY, '{"key":"k","at":1,"rates":{"webgpu":null}}');
    expect(loadSpeedTable('k', 5)).toEqual(newSpeedTable('k', 5));
    expect(describeSpeedTable()).toBeNull();
  });
});

describe('failures', () => {
  it('a GPU that breaks with more workers keeps the number that worked', async () => {
    // A CPU that even 12 workers do not lift above 2 GPU workers.
    const device: Device = { ...strongGpu, wasm: cpu(6), gpuBreaksWith: 4 };
    const run = await readVolume(device, 100);
    expect(run.read).toEqual(all(100));
    expect(run.failed).toEqual([]);
    const next = await readVolume(device, 60);
    expect(next.backend).toBe('webgpu');
    expect(next.working).toEqual({ webgpu: 2, wasm: 0 });
  });

  it('counts the crashed worker when it learns how many are too many', async () => {
    const device: Device = { ...strongGpu, wasm: cpu(9), gpuBreaksWith: 2, gpuCrashes: true };
    const run = await readVolume(device, 60);
    expect(run.read).toEqual(all(60));
    const table = JSON.parse(localStorage.getItem(SPEED_TABLE_STORAGE_KEY)!);
    expect(table.webgpuMost).toBe(1);
    expect(table.webgpuBlockedUntil).toBeUndefined();
  });

  it('a GPU that breaks loses no page, keeps the CPU workers, and is left alone for a day', async () => {
    const run = await readVolume({ ...strongGpu, gpuBreaksOnPage: 3 }, 60);
    expect(run.read).toEqual(all(60));
    expect(run.failed).toEqual([]);
    expect(run.backend).toBe('wasm');
    expect((await readVolume(strongGpu, 20)).pool.gpuPages).toBe(0);
    const later = await readVolume(strongGpu, 60, { now: () => Date.now() + WEBGPU_BLOCK_MS + 1 });
    expect(later.pool.gpuPages).toBeGreaterThan(0);
  });

  it('a GPU that does not load leaves the CPU, without blocking the next run', async () => {
    const run = await readVolume({ ...strongGpu, gpuHasNoAdapter: true }, 40);
    expect(run.read).toEqual(all(40));
    expect(run.backend).toBe('wasm');
    expect((await readVolume(strongGpu, 60)).pool.gpuPages).toBeGreaterThan(0);
  });

  it('a stop while the GPU is still being asked ends the start', async () => {
    const tuner = new PoolTuner({
      limits: { webgpu: 4, wasm: 4 },
      gpu: () => new Promise(() => {})
    });
    const engine = new BrowserOcrEngine({}, undefined, () => true, undefined, false, tuner);
    const start = engine.start();
    engine.stop();
    await expect(start).rejects.toThrow(/stopped/i);
  });

  it('a worker that cannot start is not started again and again', async () => {
    for (const fixed of [undefined, 6]) {
      localStorage.clear();
      const run = await readVolume({ ...weakGpu, mostWorkers: 4 }, 80, { fixed, only: 'wasm' });
      expect(run.read).toEqual(all(80));
      expect(run.working.wasm).toBeLessThanOrEqual(4);
      expect(run.pool.workers.length).toBeLessThan(20);
    }
  });

  it('ends with an error when no runtime starts any more, instead of trying for ever', async () => {
    const device: Device = { ...weakGpu, bootsOnly: 1 };
    const options = { lowMemory: true, limits: { webgpu: 1, wasm: 2 } };
    await expect(readVolume(device, 40, options)).rejects.toThrow(/out of memory/);
  });

  it('a page that cannot be saved does not count against the GPU', async () => {
    const run = await readVolume(strongGpu, 60, { saveFailsOn: 20 });
    expect(run.failed).toEqual([20]);
    expect(run.backend).toBe('webgpu');
    expect(localStorage.getItem(SPEED_TABLE_STORAGE_KEY)).not.toMatch(/webgpu(Blocked|Most)/);
  });

  it('goes on when the only worker dies while the others fail to start', async () => {
    const run = await readVolume({ ...weakGpu, firstWorkerDies: true, mostWorkers: 1 }, 10, {
      fixed: 4,
      only: 'wasm'
    });
    expect(run.read.length + run.failed.length).toBe(10);
    expect(run.failed).toHaveLength(1);
  });

  it('a stop while the first worker loads ends the start', async () => {
    const pool = new FakeDevice(strongGpu);
    const engine = new BrowserOcrEngine(
      {},
      () => new FakeWorker(pool) as unknown as Worker,
      () => true,
      1
    );
    const start = engine.start();
    engine.stop();
    await expect(start).rejects.toThrow(/stopped/i);
  });
});

describe('the last pages', () => {
  it('short volumes find the GPU too when only the CPU is known', async () => {
    await readVolume(strongGpu, 60, { only: 'wasm' });
    let backend: BrowserOcrBackend | null = null;
    for (let i = 0; i < 4; i++) backend = (await readVolume(strongGpu, 30)).backend;
    expect(backend).toBe('webgpu');
  });

  it('are not held up by a hopeless GPU', async () => {
    const hopeless: Device = { webgpu: shared(50, 1), wasm: cpu(3) };
    const run = await readVolume(hopeless, 24);
    expect(run.read).toEqual(all(24));
    expect(run.failed).toEqual([]);
    expect(run.backend).toBe('wasm');
    const cpuOnly = await readVolume(hopeless, 24, { only: 'wasm' });
    expect(run.seconds).toBeLessThan(cpuOnly.seconds + 30);
  });

  it('teach how slow such a GPU is at least', async () => {
    const hopeless: Device = { webgpu: shared(50, 1), wasm: cpu(3) };
    for (let i = 0; i < 6; i++) await readVolume(hopeless, 200);
    const run = await readVolume(hopeless, 200);
    expect(run.pool.workers.every((w) => w.backend === 'wasm')).toBe(true);
  });
});

describe('memory and settings', () => {
  it('never loads both runtimes at once where memory is short', async () => {
    const run = await readVolume(weakGpu, 40, {
      lowMemory: true,
      limits: { webgpu: 1, wasm: 2 }
    });
    expect(run.read).toEqual(all(40));
    expect(run.pool.mostBackendsAtOnce).toBe(1);
    expect(run.working).toEqual({ webgpu: 0, wasm: 2 });
  });

  it('one page is enough to rule out a CPU that is many times slower than the GPU', async () => {
    const limits = { webgpu: 1, wasm: 1 };
    const cpuPages = (run: { pool: FakeDevice }) =>
      run.pool.workers.filter((w) => w.backend === 'wasm').reduce((n, w) => n + w.pages, 0);
    // A Quest 2: 5 s a page on its GPU, 20 s on its CPU.
    const headset: Device = { webgpu: shared(5, 1), wasm: cpu(20) };
    const run = await readVolume(headset, 40, { lowMemory: true, limits });
    expect(run.read).toEqual(all(40));
    expect(run.backend).toBe('webgpu');
    expect(cpuPages(run)).toBe(1);
    expect((await readVolume(headset, 40, { lowMemory: true, limits })).pool.workers).toHaveLength(
      1
    );

    // So close that the warm-up may explain it: measured properly, and the CPU wins.
    localStorage.clear();
    const close: Device = { webgpu: shared(5, 1), wasm: cpu(4) };
    const other = await readVolume(close, 40, { lowMemory: true, limits });
    expect(other.backend).toBe('wasm');
  });

  it('a backend chosen by hand is kept; only its worker count is measured', async () => {
    const gpu = await readVolume(weakGpu, 60, { only: 'webgpu' });
    expect(gpu.pool.workers.every((w) => w.backend === 'webgpu')).toBe(true);
    // Half the limit at once, and not more: this GPU is busy with one worker.
    expect(gpu.working).toEqual({ webgpu: 2, wasm: 0 });
    const cpuOnly = await readVolume(strongGpu, 60, { only: 'wasm' });
    expect(cpuOnly.pool.workers.every((w) => w.backend === 'wasm')).toBe(true);
  });

  it('a computer without a GPU starts with several workers and is not compared again', async () => {
    const first = await readVolume({ ...weakGpu, gpuHasNoAdapter: true }, 60, {
      gpu: async () => null
    });
    expect(first.pool.workers.filter((w) => w.backend === 'wasm').length).toBe(12);
    expect(first.working).toEqual({ webgpu: 0, wasm: 12 });
    // Six at the start, not one: the first pages already come side by side.
    const six = decidePool(newSpeedTable('', 0), { webgpu: 0, wasm: 12 });
    expect(six.plan).toEqual({ webgpu: 0, wasm: 6 });
  });

  it('WebGPU chosen by hand still falls back to the CPU when it breaks', async () => {
    const run = await readVolume({ ...strongGpu, gpuBreaksOnPage: 3 }, 30, { only: 'webgpu' });
    expect(run.read).toEqual(all(30));
    expect(run.backend).toBe('wasm');
  });

  it('a worker count chosen by hand is kept on whichever backend wins', async () => {
    const run = await readVolume(weakGpu, 60, { fixed: 3 });
    expect(run.backend).toBe('wasm');
    expect(run.working).toEqual({ webgpu: 0, wasm: 3 });
  });

  it('limits the pool by memory and cores', () => {
    expect(poolLimits(32, 32, false, false)).toEqual({ webgpu: 4, wasm: 12 });
    expect(poolLimits(16, 8, false, false)).toEqual({ webgpu: 4, wasm: 6 });
    expect(poolLimits(8, undefined, false, false)).toEqual({ webgpu: 4, wasm: 4 });
    expect(poolLimits(8, 4, false, false)).toEqual({ webgpu: 2, wasm: 2 });
    expect(poolLimits(2, 2, false, false)).toEqual({ webgpu: 1, wasm: 1 });
    expect(poolLimits(8, 8, true, false)).toEqual({ webgpu: 1, wasm: 2 });
    expect(poolLimits(6, undefined, true, true)).toEqual({ webgpu: 1, wasm: 1 });
  });
});

describe('a GPU that answers late', () => {
  it('is asked again before "no GPU" is believed', async () => {
    const gpu = { info: { vendor: 'x' } };
    const answers = [null, gpu];
    expect(await findGpuAdapter({ requestAdapter: async () => answers.shift() ?? null })).toBe(gpu);
    let asked = 0;
    const none = { requestAdapter: async () => (asked++, null) };
    expect(await findGpuAdapter(none)).toBeNull();
    expect(asked).toBe(3);
    expect(await findGpuAdapter(undefined)).toBeNull();
  });

  it('keeps what was measured, whichever run did not learn its name', async () => {
    await readVolume(strongGpu, 120);
    const late = await readVolume(strongGpu, 60, { gpu: async () => undefined });
    expect(late.pool.workers.every((w) => w.backend === 'webgpu')).toBe(true);

    clearSpeedTable();
    await readVolume(strongGpu, 120, { gpu: async () => undefined });
    const named = await readVolume(strongGpu, 60);
    expect(named.pool.workers.every((w) => w.backend === 'webgpu')).toBe(true);
    // Now it has a name: another GPU is measured afresh.
    const other = await readVolume(strongGpu, 60, { gpu: async () => 'another gpu' });
    expect(other.pool.workers.some((w) => w.backend === 'wasm')).toBe(true);
  });
});

describe('decidePool', () => {
  const measured = (rates: Partial<Record<BrowserOcrBackend, Record<number, number>>>) => {
    const t = newSpeedTable('k', 0);
    for (const [b, r] of Object.entries(rates))
      for (const [k, rate] of Object.entries(r))
        for (let i = 0; i < 12; i++)
          recordPage(t, b as BrowserOcrBackend, +k, 1000, (1000 * +k) / rate);
    return t;
  };

  it('keeps WebGPU on a tie, and the smaller of two equally fast pools', () => {
    const t = measured({ webgpu: { 1: 1, 2: 1.9, 4: 2 }, wasm: { 1: 0.5, 6: 1.95, 12: 2.05 } });
    expect(decidePool(t, { webgpu: 4, wasm: 12 })).toEqual({
      plan: { webgpu: 2, wasm: 0 },
      settled: true
    });
  });

  it('compares no backend again that was measured with any number of workers', () => {
    const known = measured({ webgpu: { 1: 1, 2: 1, 4: 1 }, wasm: { 6: 3, 12: 5 } });
    expect(decidePool(known, { webgpu: 4, wasm: 12 })).toEqual({
      plan: { webgpu: 0, wasm: 12 },
      settled: true
    });
  });

  it('starts no trial the queue is too short for', () => {
    const limits = { webgpu: 1, wasm: 12 };
    const cpuMayWin = measured({ webgpu: { 1: 1 }, wasm: { 1: 0.5 } });
    expect(decidePool(cpuMayWin, limits, { pagesLeft: 11 }).plan).toEqual({ webgpu: 1, wasm: 0 });
    expect(decidePool(cpuMayWin, limits, { pagesLeft: 12 }).plan).toEqual({ webgpu: 0, wasm: 6 });
    // Under way, it goes on while it uses the queue up.
    const running = { webgpu: 0, wasm: 6 };
    expect(decidePool(cpuMayWin, limits, { pagesLeft: 2, running }).plan).toEqual(running);
  });

  it('tries one, half and all of the allowed workers', () => {
    expect(workerSteps(0)).toEqual([]);
    expect(workerSteps(1)).toEqual([1]);
    expect(workerSteps(2)).toEqual([1, 2]);
    expect(workerSteps(12)).toEqual([1, 6, 12]);
  });

  it('counts a blank page as work too', () => {
    expect(pageWork(0, 1120 * 800)).toBeGreaterThan(1000);
  });

  it('round-trips through storage', () => {
    const t = measured({ webgpu: { 1: 1 } });
    saveSpeedTable(t);
    expect(loadSpeedTable('k', 10)).toEqual(t);
  });
});
