import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Writable } from 'svelte/store';

const h = vi.hoisted(() => ({
  provider: null as unknown,
  status: null as unknown,
  dropStreamText: vi.fn(async (_scope: string, _paths: string[]) => {})
}));
vi.mock('#lib/util/sync/provider-manager.js', async () => {
  const { writable } = await import('svelte/store');
  h.status = writable({});
  return { providerManager: { getActiveProvider: () => h.provider, status: h.status } };
});
vi.mock('#lib/util/sync/cache-manager.js', async () => {
  const { writable } = await import('svelte/store');
  return { cacheManager: { library: writable({}), hasListing: () => false } };
});
vi.mock('#lib/catalog/stream-store.js', () => ({ dropStreamText: h.dropStreamText }));

import { db } from '#lib/catalog/db.js';
import { miscSettings } from '#lib/settings/misc.js';
import { FakeLocks, fakeCacheStorage, jpeg, pageFile } from './__fixtures__/fakes';
import {
  cachedPages,
  dropAllStreamedPages,
  dropStreamedPages,
  freeStreamedPages,
  purgeStreams,
  startPageUpkeep
} from './index';
import { pageCache } from './page-cache';
import { dropOtherAccounts } from './purge';

const A = 'webdav:a';
const B = 'webdav:b';
const DAY = 24 * 60 * 60 * 1000;
const storage = fakeCacheStorage();
const signIn = (accountScope: string | null) => {
  h.provider = accountScope && { type: 'webdav', getStatus: () => ({ accountScope }) };
  (h.status as Writable<object>).set({});
};
const idle = async () => {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** A volume with one kept page. */
async function keep(scope: string, path: string) {
  await pageCache.open(scope, path);
  await pageCache.put(scope, path, pageFile(1), new File([jpeg()], '001.jpg'));
  await pageCache.flush();
  await db.page_locations.put({
    account_scope: scope,
    path,
    folder_id: '',
    provider: 'webdav',
    listed_at: Date.now(),
    pages: [pageFile(1)]
  });
}

beforeEach(async () => {
  localStorage.clear();
  signIn(null);
  vi.stubGlobal('caches', storage);
  vi.stubGlobal('navigator', {
    onLine: true,
    locks: new FakeLocks(),
    storage: { estimate: async () => ({ usage: 0, quota: 2 ** 40 }) }
  });
  h.dropStreamText.mockReset().mockResolvedValue(undefined);
  await Promise.all([db.page_cache.clear(), db.page_locations.clear(), db.page_folders.clear()]);
  storage.pages().entries.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('cachedPages', () => {
  it('counts the pages kept for the active account, and follows changes', async () => {
    await keep(A, 'S/1');
    await keep(B, 'S/2');
    signIn(A);
    const seen: unknown[] = [];
    const stop = cachedPages.subscribe((counts) => seen.push(Object.fromEntries(counts)));
    await vi.waitFor(() => expect(seen.at(-1)).toEqual({ 'S/1': { pages: 1, bytes: 100 } }));

    // An opened volume without pages is no news.
    const before = seen.length;
    await pageCache.open(A, 'S/3');
    await idle();
    expect(seen).toHaveLength(before);

    signIn(B);
    await vi.waitFor(() => expect(seen.at(-1)).toEqual({ 'S/2': { pages: 1, bytes: 100 } }));
    // Offline, before anything connects: the account of the last time.
    localStorage.setItem('stream_last_scope', A);
    signIn(null);
    await vi.waitFor(() => expect(seen.at(-1)).toEqual({ 'S/1': { pages: 1, bytes: 100 } }));
    localStorage.clear();
    signIn(null);
    await vi.waitFor(() => expect(seen.at(-1)).toEqual({}));
    stop();
  });
});

describe('a sign-in to another account without a sign-out', () => {
  const kept = async () => (await db.page_locations.toArray()).map((row) => row.account_scope);

  it('ends what the account before it kept, and only once it is known who signed in', async () => {
    await keep(A, 'S/1');
    await keep(B, 'S/2');
    await db.page_folders.put({
      account_scope: 'webdav:c',
      path: 'S/3',
      verdict: 'pages'
    } as never);
    localStorage.setItem('stream_last_scope', A);
    signIn(null);
    const stop = dropOtherAccounts();
    await idle();
    // An expired session, or a start without a connection, is no other account.
    expect(await kept()).toEqual([A, B]);

    signIn(B);
    await vi.waitFor(async () => expect(await kept()).toEqual([B]));
    await vi.waitFor(async () => expect(await db.page_folders.count()).toBe(0));
    expect(h.dropStreamText).toHaveBeenCalledWith(A, ['S/1']);
    expect((await db.page_cache.toArray()).map(({ path }) => path)).toEqual(['S/2']);
    expect(storage.pages().entries.size).toBe(1);
    // Else a purge cut short would be forgiven at the next start.
    expect(localStorage.getItem('stream_last_scope')).toBeNull();
    stop();
  });

  it('leaves the account that is signed in alone, however often it connects', async () => {
    await keep(A, 'S/1');
    localStorage.setItem('stream_last_scope', A);
    signIn(A);
    const stop = dropOtherAccounts();
    signIn(null);
    signIn(A);
    await idle();
    expect(await kept()).toEqual([A]);
    expect(localStorage.getItem('stream_last_scope')).toBe(A);
    expect(h.dropStreamText).not.toHaveBeenCalled();
    stop();
  });
});

describe('what ends kept pages', () => {
  it('dropStreamedPages: one volume, its row, its locations and its bytes', async () => {
    await keep(A, 'S/1');
    await keep(A, 'S/2');
    await dropStreamedPages(A, 'S/1');
    expect((await db.page_cache.toArray()).map(({ path }) => path)).toEqual(['S/2']);
    expect((await db.page_locations.toArray()).map(({ path }) => path)).toEqual(['S/2']);
    expect(storage.pages().entries.size).toBe(1);
  });

  it('dropAllStreamedPages: everything of every account, unsaved pages too', async () => {
    await keep(A, 'S/1');
    await keep(B, 'S/2');
    await pageCache.put(B, 'S/2', pageFile(2), new File([jpeg()], '002.jpg'));
    await dropAllStreamedPages();
    expect(await db.page_cache.count()).toBe(0);
    expect(await db.page_locations.count()).toBe(0);
    expect(storage.pages().entries.size).toBe(0);
  });

  it('freeStreamedPages: the bytes of all accounts, but not what opens a volume', async () => {
    await keep(A, 'S/1');
    await keep(B, 'S/2');
    expect(await freeStreamedPages()).toBe(200);
    expect(storage.pages().entries.size).toBe(0);
    expect(await db.page_locations.count()).toBe(2);
  });

  it('a sign-out that failed half-way is finished later, and hides no page of others', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await keep(A, 'S/1');
    await keep(B, 'S/2');
    h.dropStreamText.mockRejectedValueOnce(new Error('the database is closing'));
    await purgeStreams([A]);
    expect((await db.page_cache.toArray()).map(({ path }) => path)).toEqual(['S/2']);
    // Still there: it says whose text has to go.
    expect(await db.page_locations.get([A, 'S/1'])).toBeDefined();
    expect(localStorage.getItem('stream_purge_owed')).toBe(JSON.stringify([A]));

    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] });
    startPageUpkeep();
    startPageUpkeep();
    await vi.advanceTimersByTimeAsync(10_000);
    await idle();
    expect(h.dropStreamText.mock.calls).toEqual([
      [A, ['S/1']],
      [A, ['S/1']]
    ]);
    expect(await db.page_locations.get([A, 'S/1'])).toBeUndefined();
    expect(localStorage.getItem('stream_purge_owed')).toBeNull();
    expect(await db.page_locations.count()).toBe(1);

    // Back in that account meanwhile: its pages are its own again.
    localStorage.setItem('stream_purge_owed', JSON.stringify([B]));
    localStorage.setItem('stream_last_scope', B);
    await vi.advanceTimersByTimeAsync(DAY);
    await idle();
    expect(await db.page_locations.get([B, 'S/2'])).toBeDefined();
    expect(localStorage.getItem('stream_purge_owed')).toBeNull();

    // Less space allowed counts at once.
    expect(storage.pages().entries.size).toBe(1);
    miscSettings.update((settings) => ({ ...settings, streamCacheMB: 'off' }));
    await idle();
    expect(storage.pages().entries.size).toBe(0);
  });
});
