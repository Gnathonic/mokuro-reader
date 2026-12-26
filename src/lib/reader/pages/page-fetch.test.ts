import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  put: vi.fn(async (..._args: unknown[]) => true)
}));
vi.mock('./page-cache', () => ({ pageCache: { put: h.put } }));

import { PageAccessError, type PageAccess } from '#lib/util/sync/provider-interface.js';
import { folderOf, jpeg, pageFile } from './__fixtures__/fakes';
import { NotAnImageError, abortFetches, fetchPage, withStallTimer } from './page-fetch';
import { _resetLimitersForTests, type PageLevel } from './page-limiter';

type Reason = ConstructorParameters<typeof PageAccessError>[2];
const refusal = (reason: Reason, retryAfter?: number) =>
  new PageAccessError(reason, 'webdav', reason, retryAfter);

let answers: (Blob | Error | 'silent')[];
const readPage = vi.fn<PageAccess['readPage']>();
const access = { concurrency: 3, readPage } as unknown as PageAccess;

beforeEach(() => {
  vi.useFakeTimers();
  _resetLimitersForTests();
  h.put.mockClear();
  h.put.mockResolvedValue(true);
  answers = [];
  readPage.mockReset().mockImplementation(async (_folder, _page, opts) => {
    const answer = answers.length > 1 ? answers.shift()! : answers[0];
    if (answer === 'silent') {
      return new Promise((_, reject) =>
        opts?.signal?.addEventListener('abort', () => reject(opts.signal!.reason))
      );
    }
    if (answer instanceof Error) throw answer;
    return answer;
  });
});
afterEach(() => {
  abortFetches('webdav:a');
  vi.useRealTimers();
});

const start = (
  n = 1,
  { level = 'visible' as PageLevel, retry = true, page = pageFile(n) } = {}
) => {
  const fetching = fetchPage(
    { scope: 'webdav:a', folder: folderOf(), page, access },
    { level, rank: n },
    { retry }
  );
  const seen: { file?: File; error?: unknown } = {};
  fetching.file.then(
    (file) => (seen.file = file),
    (error) => (seen.error = error)
  );
  return Object.assign(seen, { fetching });
};
const after = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('one page', () => {
  it('is requested once for two callers, who get the same File', async () => {
    answers = [jpeg()];
    const a = start(1, { level: 'ahead' });
    const b = start(1);
    await after(0);
    expect(readPage).toHaveBeenCalledTimes(1);
    expect(a.file).toBeInstanceOf(File);
    expect(b.file).toBe(a.file);
    expect(a.file).toMatchObject({ name: '001.jpg', type: 'image/jpeg' });
  });

  it('is another request once the page was replaced', async () => {
    answers = [jpeg()];
    start(1);
    start(1, { page: pageFile(1, { revision: 'new' }) });
    await after(0);
    expect(readPage).toHaveBeenCalledTimes(2);
  });

  it('is given to the caller first and kept afterwards', async () => {
    let written!: (kept: boolean) => void;
    h.put.mockImplementation(() => new Promise<boolean>((resolve) => (written = resolve)));
    answers = [jpeg()];
    const a = start(1);
    await after(0);
    expect(a.file).toBeDefined();
    expect(h.put).toHaveBeenCalledWith('webdav:a', 'S/V', pageFile(1), a.file, { install: false });
    written(true);
    await expect(a.fetching.kept).resolves.toBe(true);
  });

  it('is shown but not kept when its length is not the listed one', async () => {
    answers = [jpeg(90)];
    const a = start(1);
    await after(0);
    expect(a.file?.size).toBe(90);
    expect(h.put).not.toHaveBeenCalled();
    await expect(a.fetching.kept).resolves.toBe(false);
  });

  it('goes on while one caller still wants it, and stops with the last', async () => {
    answers = ['silent'];
    const a = start(1);
    const b = start(1);
    await after(0);
    const { signal } = readPage.mock.calls[0][2]!;
    a.fetching.abort();
    expect(signal!.aborted).toBe(false);
    b.fetching.abort();
    expect(signal!.aborted).toBe(true);
    await after(0);
    expect(b.error).toMatchObject({ name: 'AbortError' });
    answers = [jpeg()];
    const c = start(1);
    await after(0);
    expect(c.file).toBeDefined();
  });

  it('leaves the line when nobody wants it, but not once it runs', async () => {
    answers = ['silent'];
    const running = start(1, { level: 'ahead' });
    start(2, { level: 'ahead' });
    const waiting = start(3, { level: 'ahead' });
    await after(0);
    expect(running.fetching.dropUnlessRunning()).toBe(false);
    expect(waiting.fetching.dropUnlessRunning()).toBe(true);
    await after(0);
    expect(waiting.error).toMatchObject({ name: 'AbortError' });
    expect(readPage).toHaveBeenCalledTimes(2);
  });

  it('takes the place of its most urgent caller', async () => {
    answers = ['silent'];
    start(1, { level: 'install' });
    start(2, { level: 'install' });
    start(3, { level: 'install' });
    await after(0);
    expect(readPage).toHaveBeenCalledTimes(2);
    start(3, { level: 'visible' });
    await after(0);
    expect(readPage.mock.calls.map(([, page]) => page.name)).toEqual([
      '001.jpg',
      '002.jpg',
      '003.jpg'
    ]);
  });
});

describe('when it fails', () => {
  it('tries three more times without an answer, after 0.5, 2 and 6 seconds', async () => {
    answers = [refusal('no-answer')];
    const a = start(1);
    for (const [wait, calls] of [
      [0, 1],
      [499, 1],
      [1, 2],
      [1999, 2],
      [1, 3],
      [5999, 3]
    ]) {
      await after(wait);
      expect(readPage).toHaveBeenCalledTimes(calls);
    }
    expect(a.error).toBeUndefined();
    await after(1);
    expect(readPage).toHaveBeenCalledTimes(4);
    expect(a.error).toMatchObject({ reason: 'no-answer' });
  });

  it('aborts a page that sends nothing for 20 seconds, and tries again', async () => {
    answers = ['silent', jpeg()];
    const a = start(1);
    await after(19_999);
    expect(readPage.mock.calls[0][2]!.signal!.aborted).toBe(false);
    await after(1);
    expect(readPage.mock.calls[0][2]!.signal!.aborted).toBe(true);
    await after(500);
    expect(a.file).toBeDefined();
  });

  it('gives a slow page all the time it needs while bytes arrive', async () => {
    answers = ['silent'];
    start(1);
    await after(0);
    const { onBytes, signal } = readPage.mock.calls[0][2]!;
    for (let i = 0; i < 6; i++) {
      await after(15_000);
      onBytes!();
    }
    expect(signal!.aborted).toBe(false);
    await after(20_000);
    expect(signal!.aborted).toBe(true);
  });

  it('gives up on a provider that ignores the abort, too', async () => {
    readPage.mockImplementation(() => new Promise(() => {}));
    const a = start(1, { retry: false });
    await after(20_000);
    expect(a.error).toMatchObject({ reason: 'no-answer' });
  });

  it('waits as long as the server says, at most 30 seconds', async () => {
    answers = [refusal('server', 9000), refusal('server', 90_000), jpeg()];
    const a = start(1);
    await after(8999);
    expect(readPage).toHaveBeenCalledTimes(1);
    await after(1);
    expect(readPage).toHaveBeenCalledTimes(2);
    await after(29_999);
    expect(readPage).toHaveBeenCalledTimes(2);
    await after(1);
    expect(a.file).toBeDefined();
  });

  it('gives its slot to another page while it waits', async () => {
    answers = [refusal('no-answer'), 'silent'];
    start(1, { level: 'ahead' });
    start(2, { level: 'ahead' });
    start(3, { level: 'ahead' });
    await after(0);
    expect(readPage.mock.calls.map(([, page]) => page.name)).toContain('003.jpg');
  });

  it('holds back everything but visible pages after a 429', async () => {
    answers = [refusal('rate-limit', 5000), 'silent'];
    start(1);
    await after(0);
    start(2, { level: 'ahead' });
    start(3, { level: 'install' });
    start(4, { level: 'visible' });
    await after(4999);
    expect(readPage.mock.calls.map(([, page]) => page.name)).toEqual(['001.jpg', '004.jpg']);
    await after(1);
    expect(readPage).toHaveBeenCalledTimes(4);
  });

  it.each(['sign-in', 'refused', 'gone'] as const)('does not repeat a %s', async (reason) => {
    answers = [refusal(reason)];
    const a = start(1);
    await after(60_000);
    expect(readPage).toHaveBeenCalledTimes(1);
    expect(a.error).toMatchObject({ reason });
  });

  it('refuses what is no image, and never keeps it', async () => {
    answers = [new Blob(['<html>'.padEnd(100)])];
    const a = start(1);
    await after(60_000);
    expect(readPage).toHaveBeenCalledTimes(1);
    expect(a.error).toBeInstanceOf(NotAnImageError);
    expect(h.put).not.toHaveBeenCalled();
  });

  it('takes a short answer that is no image for one that broke off', async () => {
    answers = [new Blob([new Uint8Array(2)]), jpeg()];
    const a = start(1);
    await after(500);
    expect(a.file).toBeDefined();
  });

  it('reads once more what is no image when nobody told its size: it may be half written', async () => {
    const page = { ...pageFile(1), size: 0 };
    answers = [new Blob([]), jpeg()];
    const a = start(1, { page });
    await after(500);
    expect(a.file).toBeDefined();

    answers = [new Blob(['no image'])];
    readPage.mockClear();
    const b = start(1, { page });
    await after(500);
    expect(b.error).toBeInstanceOf(NotAnImageError);
    expect(readPage).toHaveBeenCalledTimes(2);
  });

  it('tries once only when asked to probe', async () => {
    answers = [refusal('no-answer')];
    const a = start(1, { retry: false });
    await after(0);
    expect(a.error).toMatchObject({ reason: 'no-answer' });
  });
});

describe('abortFetches', () => {
  it('ends every request of an account', async () => {
    answers = ['silent'];
    const a = start(1);
    const b = start(2);
    await after(0);
    abortFetches('webdav:b');
    expect(readPage.mock.calls[0][2]!.signal!.aborted).toBe(false);
    abortFetches('webdav:a');
    await after(0);
    expect(a.error).toMatchObject({ name: 'AbortError' });
    expect(b.error).toMatchObject({ name: 'AbortError' });
  });
});

describe('withStallTimer', () => {
  it('passes the caller’s abort on and leaves no timer behind', async () => {
    const control = new AbortController();
    const work = withStallTimer('mega', control.signal, 1000, () => new Promise(() => {}));
    const seen = work.catch((error) => error);
    control.abort();
    expect(await seen).toMatchObject({ name: 'AbortError' });
    expect(vi.getTimerCount()).toBe(0);
  });
});
