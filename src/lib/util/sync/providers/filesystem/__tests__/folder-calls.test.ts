import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FolderCalls, worksCallsOffOneByOne } from '../folder-calls';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());
const after = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** Calls that end when the test says so, and the order they began in. */
function folder() {
  const calls = new FolderCalls();
  const begun: string[] = [];
  const ends = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  const work = (name: string) => () => {
    begun.push(name);
    return new Promise<void>((resolve, reject) => ends.set(name, { resolve, reject }));
  };
  return {
    calls,
    begun,
    urgent: (name: string) => calls.urgent(work(name)),
    background: (name: string) => calls.background(work(name)),
    async end(name: string) {
      ends.get(name)!.resolve();
      await after(0);
    },
    async fail(name: string) {
      ends.get(name)!.reject(new Error(name));
      await after(0);
    }
  };
}

describe('FolderCalls', () => {
  it('runs the background one call after another, in order', async () => {
    const { begun, background, end } = folder();
    for (const name of ['a', 'b', 'c']) void background(name);
    await after(0);
    expect(begun).toEqual(['a']);
    await end('a');
    expect(begun).toEqual(['a', 'b']);
    await end('b');
    expect(begun).toEqual(['a', 'b', 'c']);
  });

  it('starts urgent work at once, and nothing else until 150 ms after the last of it', async () => {
    const { begun, urgent, background, end } = folder();
    void background('a');
    void background('b');
    await after(0);
    void urgent('page');
    void urgent('next page');
    await after(0);
    expect(begun).toEqual(['a', 'page', 'next page']);
    await end('a');
    await end('page');
    await after(500);
    await end('next page');
    await after(149);
    expect(begun).toHaveLength(3);
    await after(1);
    expect(begun.at(-1)).toBe('b');
  });

  it('gives the background its share of a folder that is never quiet', async () => {
    const { calls, begun } = folder();
    let copying = true;
    const each = (ms: number) => () => new Promise<void>((done) => setTimeout(done, ms));
    const upload = async () => {
      while (copying) await calls.urgent(each(40));
    };
    void upload();
    const listed: number[] = [];
    const start = performance.now();
    const listing = async () => {
      for (let i = 0; i < 100; i++) {
        await calls.background(each(100));
        listed.push(performance.now() - start);
      }
    };
    void listing();
    await after(1999);
    expect(listed).toEqual([]);
    await after(20_000 - 1999);
    // Every other two seconds: about half of what it would do alone.
    expect(listed.length).toBeGreaterThan(80);
    expect(listed.length).toBeLessThan(120);
    copying = false;
    await after(0);
    expect(begun).toEqual([]);
  });

  it('is not stopped by urgent work that never ends', async () => {
    const { begun, urgent, background, end } = folder();
    void urgent('hangs');
    void background('a');
    await after(2000);
    expect(begun).toEqual(['hangs', 'a']);
    await end('a');
  });

  it('gives the place back after an error, and passes the error on', async () => {
    const { begun, urgent, background, fail } = folder();
    const refused = expect(background('a')).rejects.toThrow('a');
    const alsoRefused = expect(background('b')).rejects.toThrow('b');
    await after(0);
    await fail('a');
    await refused;
    expect(begun).toEqual(['a', 'b']);
    const gone = expect(urgent('page')).rejects.toThrow('page');
    await after(0);
    await fail('page');
    await gone;
    void background('c');
    await fail('b');
    await alsoRefused;
    await after(150);
    expect(begun.at(-1)).toBe('c');
  });

  it('counts urgent work within urgent work as one', async () => {
    const { calls, begun, background } = folder();
    let end!: () => void;
    const outer = calls.urgent(async () => {
      await calls.urgent(async () => {});
      await new Promise<void>((resolve) => (end = resolve));
    });
    void background('a').catch(() => {});
    await after(500);
    expect(begun).toEqual([]);
    end();
    await outer;
    await after(150);
    expect(begun).toEqual(['a']);
  });
});

describe('worksCallsOffOneByOne', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it.each([
    ['a phone', 'Mozilla/5.0 (Linux; Android 10; K) Chrome/145.0.0.0 Mobile', 5, true],
    [
      'a tablet that asks for desktop sites',
      'Mozilla/5.0 (X11; Linux x86_64) Chrome/145',
      10,
      true
    ],
    ['a Linux desktop', 'Mozilla/5.0 (X11; Linux x86_64) Chrome/145', 0, false],
    ['a Windows tablet', 'Mozilla/5.0 (Windows NT 10.0; Win64) Chrome/145', 10, false],
    ['a Mac', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/145', 0, false]
  ])('%s', (_what, userAgent, maxTouchPoints, expected) => {
    vi.stubGlobal('navigator', { userAgent, maxTouchPoints });
    expect(worksCallsOffOneByOne()).toBe(expected);
  });
});
