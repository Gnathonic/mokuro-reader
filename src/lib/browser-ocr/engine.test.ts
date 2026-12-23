import { describe, expect, it, vi } from 'vitest';
import {
  BrowserOcrEngine,
  PageDecodeError,
  defaultConcurrency,
  isAppleMobile,
  isMobileOrTablet
} from './engine';
import type { BrowserOcrBackend, WorkerReply, WorkerRequest } from './protocol';

/** A worker that answers like the real one, by script. */
class FakeWorker {
  onmessage: ((event: MessageEvent<WorkerReply>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  backend: BrowserOcrBackend | null = null;
  terminated = false;
  pagesHandled = 0;
  constructor(
    private readonly script: {
      init?: (backend: BrowserOcrBackend) => string | null;
      page?: (
        backend: BrowserOcrBackend,
        file: Blob
      ) => 'ok' | 'fail' | 'decode-fail' | 'hang' | 'crash';
    }
  ) {}
  postMessage(msg: WorkerRequest) {
    const reply = (r: WorkerReply) =>
      queueMicrotask(() => {
        if (!this.terminated) this.onmessage?.({ data: r } as MessageEvent<WorkerReply>);
      });
    if (msg.type === 'init') {
      const failure = this.script.init?.(msg.backend) ?? null;
      if (failure) reply({ type: 'error', message: failure });
      else {
        this.backend = msg.backend;
        if (msg.prune) reply({ type: 'download', loaded: 10, total: 10 });
        reply({ type: 'ready', backend: msg.backend });
      }
    } else {
      this.pagesHandled++;
      const how = this.script.page?.(this.backend!, msg.file) ?? 'ok';
      if (how === 'ok') reply({ type: 'page', id: msg.id, page: { by: this.backend } });
      if (how === 'fail')
        reply({ type: 'error', id: msg.id, code: 'inference', message: 'device lost' });
      if (how === 'decode-fail')
        reply({ type: 'error', id: msg.id, code: 'decode', message: 'corrupt image' });
      if (how === 'crash') {
        queueMicrotask(() => {
          if (!this.terminated) this.onerror?.({ message: 'OOM crash' } as unknown as ErrorEvent);
        });
      }
    }
  }
  terminate() {
    this.terminated = true;
  }
}

function engineWith(
  script: ConstructorParameters<typeof FakeWorker>[0],
  webgpu = true,
  concurrency = 1
) {
  const workers: FakeWorker[] = [];
  const onBackend = vi.fn();
  const onDownload = vi.fn();
  const onWorkers = vi.fn();
  const engine = new BrowserOcrEngine(
    { onBackend, onDownload, onWorkers },
    () => {
      const w = new FakeWorker(script);
      workers.push(w);
      return w as unknown as Worker;
    },
    () => webgpu,
    concurrency
  );
  return { engine, workers, onBackend, onDownload, onWorkers };
}

const page = new Blob(['x']);

describe('BrowserOcrEngine: the backend ladder', () => {
  it('requests unshared WASM on an iPad even when WebGPU is exposed', async () => {
    vi.stubGlobal('navigator', { platform: 'MacIntel', maxTouchPoints: 5, gpu: {} });
    try {
      const worker = new FakeWorker({});
      const init = vi.spyOn(worker, 'postMessage');
      const engine = new BrowserOcrEngine({}, () => worker as unknown as Worker, undefined, 4);
      expect(await engine.start()).toBe('wasm');
      expect(init).toHaveBeenCalledExactlyOnceWith({
        type: 'init',
        backend: 'wasm',
        prune: true,
        lowMemory: true,
        unsharedWasm: true
      });
      engine.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('runs on WebGPU where it loads', async () => {
    const { engine, onDownload } = engineWith({});
    expect(await engine.start()).toBe('webgpu');
    expect(await engine.readPage(page)).toEqual({ by: 'webgpu' });
    expect(onDownload).toHaveBeenCalledWith(10, 10);
  });

  it('starts on WASM where WebGPU is absent or fails to load', async () => {
    expect(await engineWith({}, false).engine.start()).toBe('wasm');
    const { engine, onBackend } = engineWith({
      init: (b) => (b === 'webgpu' ? 'WebGPU has no adapter here' : null)
    });
    expect(await engine.start()).toBe('wasm');
    expect(onBackend).toHaveBeenCalledWith('wasm', 'WebGPU has no adapter here');
  });

  it('re-reads a page that failed on WebGPU on WASM, and stays there', async () => {
    const { engine, workers, onBackend } = engineWith({
      page: (b) => (b === 'webgpu' ? 'fail' : 'ok')
    });
    expect(await engine.readPage(page)).toEqual({ by: 'wasm' });
    expect(onBackend).toHaveBeenCalledWith('wasm', 'device lost');
    expect(workers[0].terminated).toBe(true);
    expect(engine.currentBackend).toBe('wasm');
    expect(await engine.readPage(page)).toEqual({ by: 'wasm' });
    expect(workers).toHaveLength(2);
  });

  it('does not downgrade WebGPU to WASM on a corrupt image decode error', async () => {
    let calls = 0;
    const { engine, workers, onBackend } = engineWith({
      page: () => (++calls === 1 ? 'decode-fail' : 'ok')
    });
    await expect(engine.readPage(page)).rejects.toBeInstanceOf(PageDecodeError);
    expect(onBackend).not.toHaveBeenCalled();
    expect(engine.currentBackend).toBe('webgpu');
    expect(workers).toHaveLength(1);
    expect(workers[0].terminated).toBe(false);
    expect(await engine.readPage(page)).toEqual({ by: 'webgpu' });
  });

  it('does not reboot onto WASM when stopped mid-WebGPU page', async () => {
    const { engine, workers, onBackend } = engineWith({
      page: () => 'hang'
    });
    await engine.start();
    const pending = engine.readPage(page);
    await Promise.resolve();
    engine.stop();
    await expect(pending).rejects.toThrow(/stopped/i);
    expect(onBackend).not.toHaveBeenCalled();
    expect(workers).toHaveLength(1);
  });

  it('recovers after a WASM worker crashes instead of hanging subsequent pages', async () => {
    let calls = 0;
    const { engine, workers } = engineWith({ page: () => (++calls === 1 ? 'crash' : 'ok') }, false);
    await expect(engine.readPage(page)).rejects.toThrow('OOM crash');
    expect(workers[0].terminated).toBe(true);
    expect(await engine.readPage(page)).toEqual({ by: 'wasm' });
    expect(workers).toHaveLength(2);
  });

  it('gives up on a WebGPU page that never answers', async () => {
    vi.useFakeTimers();
    try {
      const { engine } = engineWith({ page: (b) => (b === 'webgpu' ? 'hang' : 'ok') });
      await engine.start();
      const read = engine.readPage(page);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await read).toEqual({ by: 'wasm' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a WASM page failure is that page’s', async () => {
    const { engine } = engineWith({ page: () => 'fail' }, false);
    await expect(engine.readPage(page)).rejects.toThrow('device lost');
  });

  it('scales out across a worker pool and runs pages in parallel', async () => {
    const { engine, workers } = engineWith({}, false, 4);
    const queue = [0, 1, 2, 3, 4, 5].map((index) => ({ index, file: page }));
    const results: number[] = [];
    await engine.runPool(
      () => queue.shift() ?? null,
      {
        onPage: (idx) => {
          results.push(idx);
        },
        onError: () => {}
      },
      6
    );
    expect(results.sort()).toEqual([0, 1, 2, 3, 4, 5]);
    expect(workers.length).toBe(4);
    // Multiple workers actually participated
    expect(workers.filter((w) => w.pagesHandled > 0).length).toBeGreaterThan(1);
    engine.stop();
  });

  it('sizes default concurrency conservatively by backend, cores, memory, and mobile/iPadOS', () => {
    // Desktop
    expect(defaultConcurrency('wasm', 16, 16, false, false)).toBe(6);
    expect(defaultConcurrency('wasm', 8, 4, false, false)).toBe(2);
    expect(defaultConcurrency('wasm', 8, 2, false, false)).toBe(1);
    expect(defaultConcurrency('webgpu', 16, 16, false, false)).toBe(2);
    expect(defaultConcurrency('webgpu', 4, 4, false, false)).toBe(1);
    // iPadOS / iOS (even with 6 cores and undefined deviceMemory): always 1 worker
    expect(defaultConcurrency('wasm', 6, undefined, true, true)).toBe(1);
    expect(defaultConcurrency('webgpu', 6, undefined, true, true)).toBe(1);
    // Android tablets/phones: 1 at <= 4 GB (Tab S3), up to 2 WASM / 1 WebGPU at >= 8 GB (Fold 5)
    expect(defaultConcurrency('wasm', 4, 4, true, false)).toBe(1);
    expect(defaultConcurrency('wasm', 8, 8, true, false)).toBe(2);
    expect(defaultConcurrency('webgpu', 8, 8, true, false)).toBe(1);
  });

  it('detects iPadOS desktop-mode Safari and Android mobile reliably', () => {
    expect(
      isAppleMobile({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 5
      })
    ).toBe(true);
    expect(
      isAppleMobile({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 0
      })
    ).toBe(false);
    expect(
      isMobileOrTablet({
        userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-F946U) AppleWebKit/537.36'
      })
    ).toBe(true);
  });
});
