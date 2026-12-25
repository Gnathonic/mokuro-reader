import { afterEach, describe, expect, it, vi } from 'vitest';

/** Scratch directories by name; each refuses to go as often as its number says. */
function browserWith(directories: Record<string, number>, held: string[] = []) {
  const root = {
    keys: async function* () {
      yield* Object.keys(directories);
    },
    removeEntry: async (name: string) => {
      if (directories[name]-- > 0) throw new DOMException('in use', 'NoModificationAllowedError');
      delete directories[name];
    }
  };
  vi.stubGlobal('navigator', {
    storage: { getDirectory: async () => ({ getDirectoryHandle: async () => root }) },
    locks: {
      request: async (name: string, _: object, run: (lock: object | null) => unknown) =>
        run(held.some((it) => name.endsWith(it)) ? null : {})
    }
  });
  return () => Object.keys(directories);
}

describe('what an import left behind when its tab was closed', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('goes at the next start, but for what another tab still works with', async () => {
    const left = browserWith({ old: 0, other: 0 }, ['other']);
    const { sweepScratchFiles } = await import('./archive-scratch');
    await sweepScratchFiles();
    expect(left()).toEqual(['other']);
  });

  it('goes a little later when the browser has not let go of it yet', async () => {
    vi.useFakeTimers();
    const left = browserWith({ busy: 1, old: 0, stuck: 9 });
    const { sweepScratchFiles } = await import('./archive-scratch');
    const swept = sweepScratchFiles();
    await vi.advanceTimersByTimeAsync(1000);
    expect(left()).toEqual(['busy', 'stuck']);
    await vi.runAllTimersAsync();
    await swept;
    expect(left()).toEqual(['stuck']);
  });
});

describe('writing a scratch file', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  /** A file whose handle answers each write as `answers` says, then with all of it. */
  async function writerAnswering(...answers: number[]) {
    const wrote: [bytes: number[], at: number][] = [];
    const handle = {
      truncate: () => {},
      flush: () => {},
      close: () => {},
      write: (bytes: Uint8Array, { at }: { at: number }) => {
        wrote.push([[...bytes], at]);
        return answers.shift() ?? bytes.byteLength;
      }
    };
    const directory = {
      getDirectoryHandle: async () => directory,
      getFileHandle: async () => ({ createSyncAccessHandle: async () => handle })
    };
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => directory } });
    const { createScratchWriter } = await import('./archive-scratch');
    return { wrote, out: await (await createScratchWriter('d', 4)).create('f') };
  }

  it('finishes a short write', async () => {
    const { wrote, out } = await writerAnswering(3);
    out.write(new Uint8Array([1, 2, 3, 4]), 10);
    expect(wrote).toEqual([
      [[1, 2, 3, 4], 10],
      [[4], 13]
    ]);
  });

  it.each([
    ['its error code as an unsigned number, as Chrome does', 4294967288],
    ['nothing written', 0]
  ])('fails for want of room when a full disk answers with %s', async (_, answer) => {
    const { out } = await writerAnswering(answer);
    expect(() => out.write(new Uint8Array(4), 0)).toThrow(
      expect.objectContaining({ name: 'QuotaExceededError' })
    );
    const { out: later } = await writerAnswering(1, answer);
    expect(() => later.write(new Uint8Array(4), 0)).toThrow(
      expect.objectContaining({ name: 'QuotaExceededError' })
    );
  });
});
