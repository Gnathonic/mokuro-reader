import { describe, expect, it, vi } from 'vitest';
import { BrowserOcrEngine } from './engine';
import type { BrowserOcrBackend, WorkerReply, WorkerRequest } from './protocol';

/** A worker that answers like the real one, by script. */
class FakeWorker {
  onmessage: ((event: MessageEvent<WorkerReply>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  backend: BrowserOcrBackend | null = null;
  terminated = false;
  constructor(
    private readonly script: {
      init?: (backend: BrowserOcrBackend) => string | null;
      page?: (backend: BrowserOcrBackend) => 'ok' | 'fail' | 'hang';
    }
  ) {}
  postMessage(msg: WorkerRequest) {
    const reply = (r: WorkerReply) =>
      queueMicrotask(() => this.onmessage?.({ data: r } as MessageEvent<WorkerReply>));
    if (msg.type === 'init') {
      const failure = this.script.init?.(msg.backend) ?? null;
      if (failure) reply({ type: 'error', message: failure });
      else {
        this.backend = msg.backend;
        reply({ type: 'download', loaded: 10, total: 10 });
        reply({ type: 'ready', backend: msg.backend });
      }
    } else {
      const how = this.script.page?.(this.backend!) ?? 'ok';
      if (how === 'ok') reply({ type: 'page', id: msg.id, page: { by: this.backend } });
      if (how === 'fail') reply({ type: 'error', id: msg.id, message: 'device lost' });
    }
  }
  terminate() {
    this.terminated = true;
  }
}

function engineWith(script: ConstructorParameters<typeof FakeWorker>[0], webgpu = true) {
  const workers: FakeWorker[] = [];
  const onBackend = vi.fn();
  const onDownload = vi.fn();
  const engine = new BrowserOcrEngine(
    { onBackend, onDownload },
    () => {
      const w = new FakeWorker(script);
      workers.push(w);
      return w as unknown as Worker;
    },
    () => webgpu
  );
  return { engine, workers, onBackend, onDownload };
}

const page = new Blob(['x']);

describe('BrowserOcrEngine: the backend ladder', () => {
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
});
