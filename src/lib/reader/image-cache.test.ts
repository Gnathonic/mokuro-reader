import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Page } from '#lib/types/index.js';
import { ImageCache } from './image-cache';
import { BLOB_URL_GRACE_MS } from './blob-urls';
import { LocalPageSource } from './pages/local-source';

const page = (img_path: string, text = ''): Page =>
  ({
    version: '0.2.1',
    img_width: 10,
    img_height: 10,
    img_path,
    blocks: text ? [{ lines: [text] }] : []
  }) as unknown as Page;

const filesFor = (names: string[]) =>
  Object.fromEntries(names.map((n) => [n, new File([n], n, { type: 'image/png' })]));

describe('ImageCache.updateCache', () => {
  let created = 0;
  let revoked = 0;
  beforeEach(() => {
    vi.useFakeTimers();
    created = 0;
    revoked = 0;
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: () => `blob:${++created}`,
      revokeObjectURL: () => {
        revoked++;
      }
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const names = ['1.png', '2.png', '3.png', '4.png'];

  it('keeps every cached image when only the pages change (an OCR layer swap)', () => {
    const cache = new ImageCache();
    const files = filesFor(names);
    cache.updateCache(
      new LocalPageSource(
        files,
        names.map((n) => page(n))
      ),
      0
    );
    const first = created;
    expect(first).toBeGreaterThan(0);

    cache.updateCache(
      new LocalPageSource(
        files,
        names.map((n) => page(n, 'other layer'))
      ),
      0
    );
    expect(created).toBe(first);
    expect(revoked).toBe(0);
  });

  it('reloads the images whose files changed', () => {
    const cache = new ImageCache();
    const files = filesFor(names);
    cache.updateCache(
      new LocalPageSource(
        files,
        names.map((n) => page(n))
      ),
      0
    );
    const first = created;

    cache.updateCache(
      new LocalPageSource(
        filesFor(names),
        names.map((n) => page(n))
      ),
      0
    );
    vi.advanceTimersByTime(BLOB_URL_GRACE_MS);
    expect(revoked).toBe(first);
    expect(created).toBe(first * 2);
  });
});

describe('ImageCache after a failed load', () => {
  /** Every `new Image()` the cache makes, settled by the test. */
  class FakeImage {
    static made: FakeImage[] = [];
    src = '';
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() {
      FakeImage.made.push(this);
    }
    decode() {
      return Promise.resolve();
    }
  }
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  const unhandled = vi.fn();

  let seq = 0;
  beforeEach(() => {
    FakeImage.made = [];
    seq = 0;
    unhandled.mockReset();
    process.on('unhandledRejection', unhandled);
    vi.stubGlobal('Image', FakeImage);
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: () => `blob:${++seq}`,
      revokeObjectURL: () => {}
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    process.off('unhandledRejection', unhandled);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('answers null, and loads the page again on the next request', async () => {
    const cache = new ImageCache();
    const files = filesFor(['1.png']);
    const pages = [page('1.png')];
    cache.updateCache(new LocalPageSource(files, pages), 0);
    const waiting = cache.getImage(0);
    FakeImage.made[0].onerror!();
    await expect(waiting).resolves.toBeNull();
    expect(cache.getImageSync(0)).toBeNull();
    // Nothing asked again: the failure alone must not start a load.
    await settle();
    expect(FakeImage.made).toHaveLength(1);

    cache.updateCache(new LocalPageSource(files, pages), 0);
    expect(FakeImage.made).toHaveLength(2);
    const retried = cache.getImage(0);
    FakeImage.made[1].onload!();
    await expect(retried).resolves.toBe(FakeImage.made[1].src);
    expect(cache.getImageSync(0)).toBe(FakeImage.made[1].src);
  });

  it('retries once per request while the page keeps failing, with no unhandled rejection', async () => {
    const cache = new ImageCache();
    const files = filesFor(['1.png']);
    const pages = [page('1.png')];
    for (let request = 1; request <= 3; request++) {
      cache.updateCache(new LocalPageSource(files, pages), 0);
      expect(FakeImage.made).toHaveLength(request);
      void cache.getImage(0);
      FakeImage.made[request - 1].onerror!();
      await settle();
    }
    // One with no preload behind it: getImage starts the load itself.
    void cache.getImage(0);
    FakeImage.made[3].onerror!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(FakeImage.made).toHaveLength(4);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('a load that outlives its entry neither drops nor marks ready the one that replaced it', async () => {
    const cache = new ImageCache();
    const pages = [page('1.png')];
    cache.updateCache(new LocalPageSource(filesFor(['1.png']), pages), 0);
    cache.updateCache(new LocalPageSource(filesFor(['1.png']), pages), 0); // new Files: entry replaced
    cache.updateCache(new LocalPageSource(filesFor(['1.png']), pages), 0);
    expect(FakeImage.made).toHaveLength(3);
    FakeImage.made[0].onerror!();
    FakeImage.made[1].onload!();
    await settle();
    expect(cache.getStats()).toMatchObject({ cached: [0], decoded: [] });
    FakeImage.made[2].onload!();
    await settle();
    expect(cache.getImageSync(0)).toBe(FakeImage.made[2].src);
  });
});
