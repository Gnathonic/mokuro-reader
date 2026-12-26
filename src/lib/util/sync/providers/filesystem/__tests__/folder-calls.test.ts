import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BEFORE_FIRST_PAGE_MS,
  FolderCalls,
  ROOT_PATIENCE_MS,
  worksCallsOffOneByOne
} from '../folder-calls';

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
    page: (name: string) => calls.page(work(name)),
    background: (name: string, patienceMs?: number) => calls.background(work(name), patienceMs),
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

  it('waits for the first page of a volume, however long the device takes to come to it', async () => {
    const { calls, begun, background, urgent, end } = folder();
    void urgent('text');
    void background('a');
    await after(4000);
    await calls.names(async () => {});
    // The text, the positions: a slow phone is past the five seconds before it has them.
    await after(2500);
    await end('text');
    await after(2500);
    expect(begun).toEqual(['text']);
    await calls.page(async () => {});
    await after(150);
    expect(begun).toEqual(['text', 'a']);
  });

  it('goes on without a first page that never comes, at once when the folder cannot be read', async () => {
    const { calls, begun, background, end } = folder();
    await calls.names(async () => {});
    void background('a');
    await after(BEFORE_FIRST_PAGE_MS - 1);
    expect(begun).toEqual([]);
    await after(1);
    expect(begun).toEqual(['a']);
    await end('a');
    await calls.names(() => Promise.reject(new Error('gone'))).catch(() => {});
    void background('b');
    await after(150);
    expect(begun).toEqual(['a', 'b']);
  });

  it('starts nothing in the middle of a page, though it is its turn', async () => {
    const { begun, urgent, page, background, end } = folder();
    void urgent('backup');
    for (const name of ['a', 'b', 'c', 'd']) void background(name);
    await after(5000);
    expect(begun).toEqual(['backup', 'a']);
    void page('1');
    await end('a');
    // On a slow phone its bytes alone take longer than the turn.
    await after(8000);
    expect(begun).toEqual(['backup', 'a', '1']);
    await end('1');
    expect(begun.at(-1)).toBe('b');
  });

  it('gets one call after each page of many, also where the next one has begun by then', async () => {
    const { begun, page, background, end } = folder();
    for (const name of ['a', 'b', 'c', 'd']) void background(name);
    await after(0);
    await end('a');
    void page('1');
    await end('b');
    await after(5000);
    void page('2');
    await end('1');
    void page('3');
    await end('c');
    await after(1000);
    expect(begun).toEqual(['a', 'b', '1', '2', 'c', '3']);
    await end('2');
    expect(begun.at(-1)).toBe('d');
  });

  it('comes to its end while pages are read without a break', async () => {
    const { calls } = folder();
    const each = (ms: number) => () => new Promise<void>((done) => setTimeout(done, ms));
    let installing = true;
    // Two at a time: one that takes over a second gives its place to the next.
    const install = async () => {
      while (installing) await calls.page(each(1500));
    };
    void install();
    setTimeout(install, 700);
    let listed = 0;
    const listing = async () => {
      for (; listed < 100; listed++) await calls.background(each(300));
    };
    void listing();
    await after(60_000);
    expect(listed).toBeGreaterThan(20);
    installing = false;
  });

  it('waits longer with a call that takes long itself, for whoever opens a volume', async () => {
    const { begun, urgent, background, end } = folder();
    void urgent('series');
    void background('root', ROOT_PATIENCE_MS);
    void background('a');
    await after(ROOT_PATIENCE_MS - 1);
    expect(begun).toEqual(['series']);
    await after(1);
    expect(begun).toEqual(['series', 'root']);
    await end('root');
    expect(begun.at(-1)).toBe('a');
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
    await after(4999);
    expect(listed).toEqual([]);
    await after(20_000 - 4999);
    // Every other five seconds: about half of what it would do alone.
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
    await after(5000);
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

  const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/145';
  it.each([
    ['a phone', 'Mozilla/5.0 (Linux; Android 10; K) Chrome/145.0.0.0 Mobile', 5, 'coarse', true],
    ['a phone with a mouse', 'Mozilla/5.0 (Linux; Android 10; K) Chrome/145', 5, 'fine', true],
    ['a tablet that asks for desktop sites', LINUX, 10, 'coarse', true],
    ['a Linux desktop', LINUX, 0, 'fine', false],
    ['a Linux laptop with a touch screen', LINUX, 10, 'fine', false],
    ['a Windows tablet', 'Mozilla/5.0 (Windows NT 10.0; Win64) Chrome/145', 10, 'coarse', false],
    ['a Mac', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/145', 0, 'fine', false]
  ])('%s', (_what, userAgent, maxTouchPoints, pointer, expected) => {
    vi.stubGlobal('navigator', { userAgent, maxTouchPoints });
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === `(pointer: ${pointer})`
    }));
    expect(worksCallsOffOneByOne()).toBe(expected);
  });
});
