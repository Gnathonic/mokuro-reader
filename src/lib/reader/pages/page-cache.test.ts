import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ dropStreamText: vi.fn(async () => {}) }));
vi.mock('#lib/catalog/stream-store.js', () => ({ dropStreamText: h.dropStreamText }));

import { db } from '#lib/catalog/db.js';
import { miscSettings } from '#lib/settings/misc.js';
import { FakeLocks, fakeCacheStorage, jpeg, pageFile } from './__fixtures__/fakes';
import { openSources, type OpenSource } from './open-sources';
import { PageCache } from './page-cache';

const MB = 2 ** 20;
const GB = 2 ** 30;
const DAY = 24 * 60 * 60 * 1000;
const A = 'webdav:a';

let storage: ReturnType<typeof fakeCacheStorage>;
let locks: FakeLocks;
let estimate: { usage: number; quota: number } | null;
let cache: PageCache;
const estimated = vi.fn();

/** Another tab: the same storage, nothing shared in memory. */
const newTab = () => {
  const tab = new PageCache();
  tabs.push(tab);
  return tab;
};
const tabs: PageCache[] = [];

beforeEach(async () => {
  localStorage.clear();
  h.dropStreamText.mockReset().mockResolvedValue(undefined);
  estimated.mockClear();
  storage = fakeCacheStorage();
  locks = new FakeLocks();
  estimate = { usage: 10 * GB, quota: 100 * GB };
  vi.stubGlobal('caches', storage);
  vi.stubGlobal('navigator', {
    onLine: true,
    locks,
    storage: {
      estimate: async () => {
        estimated();
        return estimate ?? {};
      }
    }
  });
  miscSettings.update((s) => ({ ...s, streamCacheMB: 'auto' }));
  openSources.clear();
  await Promise.all([db.page_cache.clear(), db.page_locations.clear(), db.page_folders.clear()]);
  cache = newTab();
});

afterEach(async () => {
  for (const tab of tabs.splice(0)) await tab.flush();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const file = (n: number, size = 100, mark = 0) =>
  new File([jpeg(size, mark)], pageFile(n).name, { type: 'image/jpeg' });
/** A page that claims `mb` megabytes: budgets count what the listing says. */
const big = (n: number, mb: number) => pageFile(n, { size: mb * MB });

async function fill(path: string, count: number, mb: number, openedAt: number, scope = A) {
  const pages: Record<string, { key: string; size: number; cached_at: number }> = {};
  for (let n = 1; n <= count; n++) {
    const key = `/__streamed-pages/${openedAt.toString(36)}-${path.replace('/', '_')}${n}`;
    storage.pages().entries.set(key, jpeg());
    pages[pageFile(n).name] = { key, size: mb * MB, cached_at: openedAt };
  }
  await db.page_cache.put({
    account_scope: scope,
    path,
    bytes: count * mb * MB,
    last_opened_at: openedAt,
    pages
  });
}
const bytesOf = async (path: string, scope = A) =>
  (await db.page_cache.get([scope, path]))?.bytes ?? null;

/** An open volume of this tab, its lock held as the source holds it. */
function openHere(path: string, order: string[] = [], scope = A): OpenSource {
  const source: OpenSource = {
    scope,
    path,
    evictable: () => order,
    relist: vi.fn(),
    dispose: vi.fn()
  };
  openSources.add(source);
  return source;
}

describe('keeping a page', () => {
  it('gives the bytes back, typed by what they are, and survives a reload', async () => {
    await cache.open(A, 'S/V');
    expect(await cache.put(A, 'S/V', pageFile(1), file(1))).toBe(true);
    await cache.flush();

    const later = newTab();
    await later.open(A, 'S/V');
    expect(later.has(A, 'S/V', pageFile(1))).toBe(true);
    const back = await later.read(A, 'S/V', pageFile(1));
    expect(back).toMatchObject({ name: '001.jpg', type: 'image/jpeg', size: 100 });
    expect(await bytesOf('S/V')).toBe(100);
    expect(await later.read(A, 'S/V', pageFile(2))).toBeNull();
  });

  it('keeps nothing about account, volume or page in the key', async () => {
    await cache.open(A, 'S/V');
    await cache.put(A, 'S/V', pageFile(1), file(1));
    const [key] = storage.pages().entries.keys();
    expect(key).toMatch(/^\/__streamed-pages\/[0-9a-z]+-[0-9a-z]+$/);
  });

  it('answers from memory while the page is still being written', async () => {
    await cache.open(A, 'S/V');
    const one = file(1);
    const written = cache.put(A, 'S/V', pageFile(1), one);
    expect(cache.has(A, 'S/V', pageFile(1))).toBe(true);
    expect(await cache.read(A, 'S/V', pageFile(1))).toBe(one);
    await written;
  });

  it('writes the rows in batches, and at once when the page is hidden', async () => {
    await cache.open(A, 'S/V');
    const put = vi.spyOn(db.page_cache, 'put');
    for (let n = 1; n <= 5; n++) await cache.put(A, 'S/V', pageFile(n), file(n));
    expect(put).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('pagehide'));
    await vi.waitFor(async () => expect(await bytesOf('S/V')).toBe(500));
    expect(put).toHaveBeenCalledTimes(1);
  });

  describe('when the tab goes before the row is written', () => {
    /** What a reload leaves: nothing the tab starts at `pagehide` gets done. */
    async function reload(tab: PageCache) {
      const flush = vi.spyOn(tab, 'flush').mockResolvedValue();
      window.dispatchEvent(new Event('pagehide'));
      flush.mockRestore();
      tabs.splice(tabs.indexOf(tab), 1);
      return newTab();
    }

    it('its pages are there at the next open', async () => {
      await cache.open(A, 'S/V');
      await cache.put(A, 'S/V', pageFile(1), file(1));
      await cache.flush();
      await cache.put(A, 'S/V', pageFile(2), file(2));
      const later = await reload(cache);
      expect(await bytesOf('S/V')).toBe(100);
      await later.beginInstall(A, 'S/V');
      expect(later.has(A, 'S/V', pageFile(1))).toBe(true);
      expect(await later.read(A, 'S/V', pageFile(2))).toMatchObject({ size: 100 });
      expect(await bytesOf('S/V')).toBe(200);
      expect(localStorage.getItem('streamed_pages_left')).toBeNull();
    });

    it('a page fetched again meanwhile keeps its newer copy', async () => {
      await cache.open(A, 'S/V');
      const old = await db.page_cache.get([A, 'S/V']);
      await cache.put(A, 'S/V', pageFile(1), file(1));
      const other = newTab();
      await other.open(A, 'S/V');
      vi.spyOn(Date, 'now').mockReturnValue(old!.last_opened_at + 60_000);
      await other.put(A, 'S/V', pageFile(1), file(1, 100, 1));
      await other.flush();
      const newer = (await db.page_cache.get([A, 'S/V']))!.pages['001.jpg'].key;
      const later = await reload(cache);
      await later.open(A, 'S/V');
      expect((await db.page_cache.get([A, 'S/V']))!.pages['001.jpg'].key).toBe(newer);
    });

    it('a volume or account dropped since does not come back, and its bytes go', async () => {
      await cache.open(A, 'S/V');
      await cache.open('webdav:b', 'S/V');
      await cache.put(A, 'S/V', pageFile(1), file(1));
      await cache.put('webdav:b', 'S/V', pageFile(1), file(1));
      const later = await reload(cache);
      await later.dropAll(A);
      expect(storage.pages().entries.size).toBe(1);
      await later.drop('webdav:b', 'S/V');
      expect(storage.pages().entries.size).toBe(0);
      expect(localStorage.getItem('streamed_pages_left')).toBeNull();
      await later.open(A, 'S/V');
      expect(later.has(A, 'S/V', pageFile(1))).toBe(false);
    });
  });

  it('merges the pages of two tabs', async () => {
    const other = newTab();
    await Promise.all([cache.open(A, 'S/V'), other.open(A, 'S/V')]);
    await cache.put(A, 'S/V', pageFile(1), file(1));
    await other.put(A, 'S/V', pageFile(2), file(2));
    await other.put(A, 'S/V', pageFile(1), file(1));
    await cache.flush();
    await other.flush();
    const row = await db.page_cache.get([A, 'S/V']);
    expect(Object.keys(row!.pages).sort()).toEqual(['001.jpg', '002.jpg']);
    expect(row!.bytes).toBe(200);
    // The page both tabs wrote is stored once.
    expect(storage.pages().entries.size).toBe(2);
    // The first tab's entry is gone: a miss, not an error.
    expect(await cache.read(A, 'S/V', pageFile(1))).toBeNull();
  });

  it('treats an entry the browser removed as a page that is not here', async () => {
    await cache.open(A, 'S/V');
    await cache.put(A, 'S/V', pageFile(1), file(1));
    storage.pages().entries.clear();
    expect(await cache.read(A, 'S/V', pageFile(1))).toBeNull();
    expect(cache.has(A, 'S/V', pageFile(1))).toBe(false);
  });

  it('is off without Cache Storage, when it refuses, and for Local Folder', async () => {
    await cache.open('filesystem:mokuro-reader', 'S/V');
    expect(cache.usable('filesystem:mokuro-reader')).toBe(false);
    expect(await cache.put('filesystem:mokuro-reader', 'S/V', pageFile(1), file(1))).toBe(false);

    storage.open.mockRejectedValue(new DOMException('private window', 'SecurityError'));
    const refused = newTab();
    await refused.open(A, 'S/V');
    expect(refused.usable(A)).toBe(false);

    vi.stubGlobal('caches', undefined);
    const none = newTab();
    await none.open(A, 'S/V');
    expect(none.usable(A)).toBe(false);
    expect(await none.put(A, 'S/V', pageFile(1), file(1))).toBe(false);
  });
});

describe('whether a kept page still holds', () => {
  const keep = async (page: ReturnType<typeof pageFile>) => {
    await cache.open(A, 'S/V');
    await cache.put(A, 'S/V', page, file(1));
  };

  it('compares the revision when both sides have one, whatever the date says', async () => {
    await keep(pageFile(1, { revision: 'r1' }));
    const later = { modifiedTime: '2026-05-05T00:00:00Z' };
    expect(cache.has(A, 'S/V', pageFile(1, { revision: 'r1', ...later }))).toBe(true);
    expect(cache.has(A, 'S/V', pageFile(1, { revision: 'r2' }))).toBe(false);
  });

  it('else size and date: a replaced page of the same size is found by its date', async () => {
    await keep(pageFile(1));
    expect(cache.has(A, 'S/V', pageFile(1, { modifiedTime: 'Thu, 01 Jan 2026 00:00:00 GMT' }))) //
      .toBe(true);
    expect(cache.has(A, 'S/V', pageFile(1, { modifiedTime: '2026-01-02T00:00:00Z' }))).toBe(false);
    expect(cache.has(A, 'S/V', pageFile(1, { size: 101 }))).toBe(false);
  });

  it('drops what a new listing no longer has, bytes included', async () => {
    await cache.open(A, 'S/V');
    for (const n of [1, 2, 3]) await cache.put(A, 'S/V', pageFile(n), file(n));
    const listed = [pageFile(1), pageFile(2, { modifiedTime: '2026-02-02T00:00:00Z' })];
    await cache.flush();
    await cache.keepOnly(A, 'S/V', listed);
    expect(Object.keys((await db.page_cache.get([A, 'S/V']))!.pages)).toEqual(['001.jpg']);
    expect(storage.pages().entries.size).toBe(1);

    const put = vi.spyOn(db.page_cache, 'put');
    await cache.keepOnly(A, 'S/V', listed);
    expect(put).not.toHaveBeenCalled();
  });
});

describe('the budget', () => {
  const opened = Date.now() - 5 * DAY;

  it('is a tenth of what is free, between 200 MB and 2 GB; what it holds counts as free', async () => {
    const budgetWith = async (free: number) => {
      estimate = { usage: 100 * GB - free, quota: 100 * GB };
      return newTab().budget();
    };
    estimate = { usage: 0, quota: 1000 * GB };
    expect(await newTab().budget()).toBe(2 * GB);
    estimate = { usage: 50 * GB, quota: 60 * GB };
    expect(await newTab().budget()).toBe(1 * GB);
    await fill('S/Old', 2, 512, opened);
    expect(await newTab().budget()).toBeCloseTo(1.1 * GB, -1);
    await db.page_cache.clear();
    expect(await budgetWith(1.5 * GB)).toBe(200 * MB);
    estimate = null;
    expect(await newTab().budget()).toBe(200 * MB);
  });

  it('gives way by whole volumes, the longest unopened first', async () => {
    miscSettings.update((s) => ({ ...s, streamCacheMB: 500 }));
    await fill('S/Newer', 2, 100, opened + DAY);
    await fill('S/Oldest', 2, 100, opened);
    await cache.open(A, 'S/V');
    await cache.put(A, 'S/V', big(1, 90), file(1));
    expect(await bytesOf('S/Oldest')).toBe(200 * MB);
    await cache.put(A, 'S/V', big(2, 90), file(2));
    expect(await bytesOf('S/Oldest')).toBe(0);
    expect(await bytesOf('S/Newer')).toBe(200 * MB);
    // Its row stays: it says when the volume was opened, for the expiry of its text.
    expect((await db.page_cache.get([A, 'S/Oldest']))!.last_opened_at).toBe(opened);
    expect([...storage.pages().entries.keys()].filter((k) => k.includes('Oldest'))).toEqual([]);
  });

  it('never takes a volume open in another tab, nor an install, which it does not count', async () => {
    miscSettings.update((s) => ({ ...s, streamCacheMB: 500 }));
    await fill('S/Open', 3, 100, opened);
    await fill('S/Installing', 9, 100, opened + 1);
    await db.page_cache.update([A, 'S/Installing'], { installing_at: Date.now() - 1000 });
    await fill('S/Abandoned', 1, 100, opened + 2);
    await db.page_cache.update([A, 'S/Abandoned'], { installing_at: Date.now() - 2 * DAY });
    const release = newTab().hold(A, 'S/Open');
    await cache.open(A, 'S/V');
    await cache.put(A, 'S/V', big(1, 90), file(1));
    expect(await bytesOf('S/Abandoned')).toBe(100 * MB); // 490 of 500: it fits
    await cache.put(A, 'S/V', big(2, 90), file(2));
    expect(await bytesOf('S/Abandoned')).toBe(0);
    expect(await bytesOf('S/Open')).toBe(300 * MB);
    expect(await bytesOf('S/Installing')).toBe(900 * MB);
    release();
  });

  it('takes far pages of the open volume when nothing else is left', async () => {
    miscSettings.update((s) => ({ ...s, streamCacheMB: 500 }));
    await cache.open(A, 'S/V');
    openHere('S/V', ['001.jpg', '002.jpg']);
    const release = cache.hold(A, 'S/V');
    for (let n = 1; n <= 5; n++) await cache.put(A, 'S/V', big(n, 90), file(n));
    expect(await cache.put(A, 'S/V', big(6, 90), file(6))).toBe(true);
    await cache.flush();
    expect(Object.keys((await db.page_cache.get([A, 'S/V']))!.pages)).toEqual([
      '002.jpg',
      '003.jpg',
      '004.jpg',
      '005.jpg',
      '006.jpg'
    ]);
    release();
  });

  it('writes nothing with "Do not keep pages", but an install still resumes from it', async () => {
    miscSettings.update((s) => ({ ...s, streamCacheMB: 'off' }));
    await cache.open(A, 'S/V');
    expect(cache.usable(A)).toBe(false);
    expect(await cache.put(A, 'S/V', pageFile(1), file(1))).toBe(false);
    expect(await cache.beginInstall(A, 'S/V')).toBe(true);
    expect(await cache.put(A, 'S/V', pageFile(1), file(1), { install: true })).toBe(true);
  });
});

describe('when the device is nearly full', () => {
  it('writes nothing more and frees other volumes, from 85 % on', async () => {
    estimate = { usage: 86 * GB, quota: 100 * GB };
    await fill('S/Old', 2, 100, Date.now() - DAY);
    await cache.open(A, 'S/V');
    expect(await cache.put(A, 'S/V', pageFile(1), file(1))).toBe(false);
    expect(cache.usable(A)).toBe(false);
    expect(await bytesOf('S/Old')).toBe(0);
  });

  it('also when that was known before the first page came, and keeps pages again once it is not', async () => {
    estimate = { usage: 86 * GB, quota: 100 * GB };
    await fill('S/Old', 2, 100, Date.now() - DAY);
    await cache.open(A, 'S/V');
    await vi.waitFor(() => expect(cache.usable(A)).toBe(false));
    expect(await cache.put(A, 'S/V', pageFile(1), file(1))).toBe(false);
    expect(await bytesOf('S/Old')).toBe(0);

    estimate = { usage: 50 * GB, quota: 100 * GB };
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);
    expect(await cache.put(A, 'S/V', pageFile(2), file(2))).toBe(true);
    expect(cache.usable(A)).toBe(true);
  });

  it('and below 1 GB free, but not for an install that passed its own check', async () => {
    estimate = { usage: 4.2 * GB, quota: 5 * GB };
    await cache.open(A, 'S/V');
    expect(await cache.put(A, 'S/V', pageFile(1), file(1))).toBe(false);
    await cache.beginInstall(A, 'S/V');
    expect(await cache.put(A, 'S/V', pageFile(1), file(1), { install: true })).toBe(true);
  });

  it('asks for the estimate at most once a minute', async () => {
    await cache.open(A, 'S/V');
    for (let n = 1; n <= 5; n++) await cache.put(A, 'S/V', pageFile(n), file(n));
    expect(estimated).toHaveBeenCalledTimes(1);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);
    await cache.put(A, 'S/V', pageFile(6), file(6));
    expect(estimated).toHaveBeenCalledTimes(2);
  });

  it('halves itself on a refused write and keeps pages in memory for the session', async () => {
    await fill('S/Oldest', 1, 100, Date.now() - 3 * DAY);
    await fill('S/Old', 1, 100, Date.now() - 2 * DAY);
    await cache.open(A, 'S/V');
    storage.pages().putError = new DOMException('full', 'QuotaExceededError');
    expect(await cache.put(A, 'S/V', pageFile(1), file(1))).toBe(false);
    expect(await bytesOf('S/Oldest')).toBe(0);
    expect(await bytesOf('S/Old')).toBe(100 * MB);
    expect(cache.usable(A)).toBe(false);
    storage.pages().putError = null;
    expect(await cache.put(A, 'S/V', pageFile(1), file(1))).toBe(false);
  });

  it('works without an estimate, where only a refused write stops it', async () => {
    estimate = null;
    await cache.open(A, 'S/V');
    expect(await cache.put(A, 'S/V', pageFile(1), file(1))).toBe(true);
  });

  it('tells an install that the device is full', async () => {
    await cache.beginInstall(A, 'S/V');
    storage.pages().putError = new DOMException('full', 'QuotaExceededError');
    await expect(cache.put(A, 'S/V', pageFile(1), file(1), { install: true }))
      .rejects //
      .toMatchObject({ name: 'QuotaExceededError' });
  });
});

describe('expiry and the sweep', () => {
  const longAgo = Date.now() - 31 * DAY;

  it('drops pages, locations and text 30 days after the volume was last opened', async () => {
    await fill('S/Old', 1, 1, longAgo);
    await fill('S/New', 1, 1, Date.now() - 29 * DAY);
    const locations = { account_scope: A, folder_id: 'f', provider: 'webdav' as const, pages: [] };
    await db.page_locations.bulkPut([
      { ...locations, path: 'S/Old', listed_at: longAgo },
      { ...locations, path: 'S/New', listed_at: longAgo }
    ]);
    await cache.sweep();
    expect(await db.page_cache.toCollection().primaryKeys()).toEqual([[A, 'S/New']]);
    expect(await db.page_locations.toCollection().primaryKeys()).toEqual([[A, 'S/New']]);
    expect(h.dropStreamText.mock.calls).toEqual([[A, ['S/Old']]]);
    expect(storage.pages().entries.size).toBe(1);
  });

  it('keeps an expired volume that is open in a tab, and everything while offline', async () => {
    await fill('S/Old', 1, 1, longAgo);
    const release = newTab().hold(A, 'S/Old');
    await cache.sweep();
    expect(await bytesOf('S/Old')).toBe(MB);
    release();
    await Promise.resolve();
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    await cache.sweep();
    expect(await bytesOf('S/Old')).toBe(MB);
    expect(h.dropStreamText).not.toHaveBeenCalled();
  });

  it('comes back to a volume whose text could not be dropped', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await fill('S/Old', 1, 1, longAgo);
    h.dropStreamText.mockRejectedValueOnce(new Error('blocked'));
    await cache.sweep();
    expect(await db.page_cache.count()).toBe(1);
    await cache.sweep();
    expect(await db.page_cache.count()).toBe(0);
  });

  it('removes bytes no row names once they are an hour old, at most once a day', async () => {
    await fill('S/V', 1, 1, Date.now());
    const entries = storage.pages().entries;
    const orphan = (age: number) => `/__streamed-pages/${(Date.now() - age).toString(36)}-x`;
    const old = orphan(2 * 60 * 60 * 1000);
    const young = orphan(60_000);
    entries.set(old, jpeg());
    entries.set(young, jpeg());
    await cache.sweep();
    expect(entries.has(old)).toBe(false);
    expect(entries.has(young)).toBe(true);
    expect(entries.size).toBe(2);
    entries.set(old, jpeg());
    await cache.sweep();
    expect(entries.has(old)).toBe(true);
  });

  it('touches no storage in a library that never streamed', async () => {
    await cache.sweep();
    expect(storage.open).not.toHaveBeenCalled();
    expect(estimated).not.toHaveBeenCalled();
  });
});

describe('dropping', () => {
  it('takes one volume away, and a page that arrives later does not bring it back', async () => {
    await cache.open(A, 'S/V');
    await cache.put(A, 'S/V', pageFile(1), file(1));
    await cache.drop(A, 'S/V');
    expect(await db.page_cache.count()).toBe(0);
    expect(await cache.put(A, 'S/V', pageFile(2), file(2))).toBe(false);
    expect(storage.pages().entries.size).toBe(0);
  });

  it('also when another tab dropped it', async () => {
    await cache.open(A, 'S/V');
    await newTab().drop(A, 'S/V');
    await cache.put(A, 'S/V', pageFile(1), file(1));
    await cache.flush();
    expect(await db.page_cache.count()).toBe(0);
    expect(storage.pages().entries.size).toBe(0);
  });

  it('takes one account away and leaves the others', async () => {
    await fill('S/V', 1, 1, Date.now());
    await fill('S/V', 1, 1, Date.now(), 'webdav:ab');
    await cache.dropAll(A);
    expect(await db.page_cache.toCollection().primaryKeys()).toEqual([['webdav:ab', 'S/V']]);
  });

  it('frees everything but a running install, and keeps pages again afterwards', async () => {
    await fill('S/A', 2, 1, Date.now());
    await fill('S/B', 1, 1, Date.now(), 'webdav:b');
    await fill('S/Running', 1, 1, Date.now());
    await db.page_cache.update([A, 'S/Running'], { installing_at: Date.now() - 1000 });
    await fill('S/GivenUp', 1, 1, Date.now());
    await db.page_cache.update([A, 'S/GivenUp'], { installing_at: Date.now() - DAY / 2 });
    await cache.open(A, 'S/A');
    expect(await cache.free()).toBe(4 * MB);
    expect(await bytesOf('S/Running')).toBe(MB);
    expect(storage.pages().entries.size).toBe(1);
    expect(cache.has(A, 'S/A', pageFile(1))).toBe(false);
    expect(await cache.put(A, 'S/A', pageFile(1), file(1))).toBe(true);
  });
});
