import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env', () => ({ browser: true }));
vi.mock('../../cache-manager', () => ({
  cacheManager: { clearAll: vi.fn(), registerCache: vi.fn() }
}));

// REAL provider and REAL megajs over a fake MEGA (mega-fake-server.ts).
import { LIVE_TREE_MAX_AGE_MS, LIVE_TREE_MIN_NODES, megaProvider } from './mega-provider';
import { megaCache } from './mega-cache';
import { CLIENT_SID, FakeMegaServer, type OtherDevice } from './mega-fake-server';
import { PAGE_FOLDER_VECTORS } from '../../__fixtures__/page-folder-vectors';
import type { PageFolder } from '../../provider-interface';
import { isCbzFile, isRootConfigFile, isSidecarFile } from '../../syncable-file';
import { isHistoryFileName, isHistoryFilePath } from '#lib/reading-history/paths.js';

let server: FakeMegaServer;
let other: OtherDevice;
const provider = megaProvider as any;

beforeEach(async () => {
  localStorage.clear();
  megaCache.clear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  server = new FakeMegaServer().install();
  other = await server.otherDevice();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await megaProvider.logout();
  server.uninstall();
});

async function signIn() {
  localStorage.setItem('mega_session', JSON.stringify(server.sessionBlob()));
  await megaProvider.restorePersistedSession();
  await server.flush();
}

async function library(files: string[], emptyFolders: string[] = []) {
  for (const file of files) await other.put(`mokuro-reader/${file}`);
  for (const folder of emptyFolders) {
    const [series, volume] = folder.split('/');
    const root = other.node('mokuro-reader');
    const held = root.children?.find((c: any) => c.name === series);
    const parent = held?.nodeId ?? (await other.mkdir(root, series));
    await other.mkdir(parent, volume);
  }
  await signIn();
}

/** Full tree loads of the session under test. */
const loads = () =>
  server.requests.filter(({ sid, body }) => sid === CLIENT_SID && body.a === 'f' && !body.n).length;
const loadsDuring = async (work: () => Promise<unknown>) => {
  const before = loads();
  await work();
  return loads() - before;
};
/** Nodes outside the library, as in an account with much else in it. */
const fillAccount = () => {
  for (let i = 0; i <= LIVE_TREE_MIN_NODES; i++) {
    provider.storage.files[`FILL${i}`] = { name: 'x', nodeId: `FILL${i}` };
  }
};
const pathsOf = (items: { path: string }[]) => items.map(({ path }) => path).sort();

/** The listing as it was before there were page folders. */
function plainListing() {
  const nodes = Object.values(provider.storage.files) as any[];
  const listed: { fileId: string; path: string; size: number }[] = [];
  for (const file of nodes) {
    const name = file.name || '';
    const known = isCbzFile(name) || isSidecarFile(name) || isRootConfigFile(name);
    if (file.directory || !(known || isHistoryFileName(name)) || !provider.isLiveNode(file)) {
      continue;
    }
    const parts = [name];
    let above = file.parent;
    for (; above && !(above.name === 'mokuro-reader' && above.directory); above = above.parent) {
      if (above.name) parts.unshift(above.name);
    }
    const path = parts.join('/');
    if (!above || (!known && !isHistoryFilePath(path))) continue;
    listed.push({ fileId: file.nodeId, path, size: file.size || 0 });
  }
  return listed;
}
const brief = (files: { fileId: string; path: string; size: number }[]) =>
  files.map(({ fileId, path, size }) => ({ fileId, path, size }));

describe('listLibrary', () => {
  it.each(PAGE_FOLDER_VECTORS)('$name', async ({ files, emptyFolders, pages }) => {
    await library(files, emptyFolders);
    const listing = await megaProvider.listLibrary();
    expect(pathsOf(listing.pageFolders)).toEqual([...pages].sort());
    const isPage = (path: string) =>
      pages.some((p) => path.startsWith(`${p}/`)) && /\.(jpg|png|avif)$/.test(path);
    expect(brief(listing.files)).toEqual(plainListing().filter(({ path }) => !isPage(path)));
    expect(brief(await megaProvider.listCloudVolumes())).toEqual(plainListing());
  });

  it('a library of archives: the listing as ever, deleted and foreign nodes left out', async () => {
    const files = ['volume-data.json', 'S/v.cbz', 'S/v.mokuro', 'S/v.webp', 'S/Box/a.cbz'];
    await library([...files, 'S/Box/a.jpg', 'S/stray/device.json', 'S/old.cbz']);
    await other.put('Elsewhere/S/v.cbz');
    await other.delete(other.node('mokuro-reader/S/old.cbz').nodeId);
    await server.flush();
    const listing = await megaProvider.listLibrary();
    expect(listing.pageFolders).toEqual([]);
    expect(pathsOf(listing.files)).toEqual([...files, 'S/Box/a.jpg'].sort());
    expect(brief(listing.files)).toEqual(plainListing());
    expect(listing.files).toEqual(await megaProvider.listCloudVolumes());
  });

  it('judges twins of one path by their own files', async () => {
    await library(['S/V/1.jpg']);
    const twin = await other.mkdir(other.node('mokuro-reader/S'), 'V');
    const box = await other.mkdir(other.node('mokuro-reader/S'), 'V');
    await other.upload(box, 'a.cbz');
    await other.upload(box, 'a.jpg');
    await server.flush();
    const listing = await megaProvider.listLibrary();
    // The empty twin has no .mokuro beside it, so it is nothing at all.
    expect(listing.pageFolders.map(({ folderId }) => folderId)).toEqual([
      other.node('mokuro-reader/S/V').nodeId
    ]);
    expect(pathsOf(listing.files)).toEqual(['S/V/a.cbz', 'S/V/a.jpg']);

    await other.put('mokuro-reader/S/V.mokuro');
    await server.flush();
    const { pageFolders } = await megaProvider.listLibrary();
    expect(pageFolders).toHaveLength(2);
    expect(pageFolders.find(({ folderId }) => folderId === twin)).toMatchObject({ empty: true });
  });

  it('loads the tree on every listing of an ordinary account', async () => {
    await library(['S/V/1.jpg']);
    expect(await loadsDuring(() => megaProvider.listLibrary())).toBe(1);
    expect(await loadsDuring(() => megaProvider.listLibrary({ reuseTree: true }))).toBe(0);
  });

  it('a large account with page folders answers from the followed tree', async () => {
    await library(['S/V/1.jpg']);
    fillAccount();
    await other.put('mokuro-reader/S/W/1.jpg');
    await server.flush();
    let seen: PageFolder[] = [];
    const list = async (opts = {}) => {
      fillAccount();
      return loadsDuring(async () => {
        seen = (await megaProvider.listLibrary(opts)).pageFolders;
      });
    };
    expect(await list()).toBe(0);
    expect(pathsOf(seen)).toEqual(['S/V', 'S/W']);
    expect(await list({ lookAgain: true })).toBe(1);

    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + LIVE_TREE_MAX_AGE_MS + 1000);
    expect(await list()).toBe(1);
    clock.mockRestore();
    provider.stopServerChanges();
    provider.stopServerChanges = null;
    expect(await list()).toBe(1);
  });

  it('a large account without page folders is loaded as ever', async () => {
    await library(['S/v.cbz']);
    fillAccount();
    expect(await loadsDuring(() => megaProvider.listLibrary())).toBe(1);
  });
});

describe('a page that arrives', () => {
  it('refreshes no listing once its folder is listed with a page; any other file does', async () => {
    await library(['S/V/1.jpg'], ['S/New']);
    await megaProvider.listLibrary();
    await server.flush();
    /** Did `change` ask for the debounced refresh of the cache? */
    const refreshes = async (change: () => Promise<unknown>) => {
      clearTimeout(provider.cacheRefreshTimer);
      provider.cacheRefreshTimer = null;
      await change();
      await server.flush();
      const asked = provider.cacheRefreshTimer !== null;
      clearTimeout(provider.cacheRefreshTimer);
      provider.cacheRefreshTimer = null;
      return asked;
    };

    expect(await refreshes(() => other.put('mokuro-reader/S/V/2.jpg'))).toBe(false);
    expect(provider.storage.files[other.node('mokuro-reader/S/V/2.jpg').nodeId]).toBeDefined();
    expect(await refreshes(() => other.put('mokuro-reader/S/New/1.jpg'))).toBe(true);
    expect(await refreshes(() => other.put('mokuro-reader/S/V.mokuro'))).toBe(true);
    const page = other.node('mokuro-reader/S/V/2.jpg').nodeId;
    expect(await refreshes(() => other.delete(page))).toBe(true);
  });
});

describe('listSeriesFolder and listRoot', () => {
  it('answer from the followed tree', async () => {
    await library([
      'volume-data.json',
      'S/V/1.jpg',
      'S/w.cbz',
      'S/Box/a.cbz',
      'S/Notes/a.txt',
      'T/v.cbz'
    ]);
    const asked = loadsDuring(async () => {
      const listing = await megaProvider.listSeriesFolder('S');
      expect(pathsOf(listing.files)).toEqual(['S/Box/a.cbz', 'S/w.cbz']);
      expect(pathsOf(listing.pageFolders)).toEqual(['S/V']);
      expect(listing.otherFolders).toEqual(['Notes']);
      const nothing = { files: [], pageFolders: [], otherFolders: [] };
      expect(await megaProvider.listSeriesFolder('Nope')).toEqual(nothing);
      const root = await megaProvider.listRoot();
      expect(pathsOf(root.files)).toEqual(['volume-data.json']);
      expect(root.folders.sort()).toEqual(['S', 'T']);
    });
    expect(await asked).toBe(0);
  });

  it('a title with a slash is a deeper folder', async () => {
    await library(['A/B/1.jpg', 'A/B/2.jpg', 'A/B/more/x.txt', 'A/B/v.cbz']);
    const listing = await megaProvider.listSeriesFolder('A/B');
    expect(pathsOf(listing.files)).toEqual(['A/B/1.jpg', 'A/B/2.jpg', 'A/B/v.cbz']);
    expect(listing.otherFolders).toEqual(['more']);
  });

  it('load once after a rename that got no answer: megajs has written the new name already', async () => {
    await library(['S/a.cbz', 'T/v.cbz']);
    await megaCache.fetch();
    const real = provider.storage.api.request;
    vi.spyOn(provider.storage.api, 'request').mockImplementation((...args: unknown[]) => {
      const [body, answer] = args as [{ a: string }, (error: Error) => void];
      if (body.a === 'a') setTimeout(() => answer(new TypeError('Failed to fetch')));
      else return real.apply(provider.storage.api, args);
    });
    const file = megaCache.get('S/a.cbz')!;
    for (const rename of [
      () => megaProvider.renameFile(file, 'S/b.cbz'),
      () => megaProvider.renameFolder('S', 'U')
    ]) {
      await expect(rename()).rejects.toThrow('Failed to fetch');
      expect(
        await loadsDuring(async () => {
          expect(pathsOf((await megaProvider.listSeriesFolder('S')).files)).toEqual(['S/a.cbz']);
          expect((await megaProvider.listRoot()).folders.sort()).toEqual(['S', 'T']);
        })
      ).toBe(1);
    }
  });

  it('load once when nothing follows the server, and reject when that load fails', async () => {
    await library(['S/v.cbz']);
    provider.stopServerChanges();
    provider.stopServerChanges = null;
    expect(await loadsDuring(() => megaProvider.listSeriesFolder('S'))).toBe(1);
    expect(await loadsDuring(() => megaProvider.listSeriesFolder('S'))).toBe(0);

    provider.stopServerChanges();
    provider.stopServerChanges = null;
    vi.spyOn(provider, 'reinitialize').mockResolvedValue(undefined); // it swallows a failed load
    await expect(megaProvider.listSeriesFolder('S')).rejects.toMatchObject({ code: 'STALE_TREE' });
    await expect(megaProvider.listRoot()).rejects.toMatchObject({ code: 'STALE_TREE' });
  });
});

describe('pages', () => {
  const only = async () => (await megaProvider.listLibrary()).pageFolders[0];

  it('are listed from the tree, subfolders too, and read decrypted', async () => {
    await library(['S/V/10.jpg', 'S/V/ch2/1.jpg', 'S/V/x.txt']);
    // Several pieces: megajs fetches 128 KiB first and more after that.
    const long = 'page two '.repeat(40_000);
    // megajs has the key of a long upload only a tick after its last byte, and
    // the fake server answers within that tick.
    const { api } = other.storage;
    const send = api.fetch;
    api.fetch = async (...args: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return send.apply(api, args);
    };
    await other.put('mokuro-reader/S/V/2.jpg', long);
    await server.flush();
    const folder = await only();
    let pages: Awaited<ReturnType<typeof megaProvider.pages.listPages>> = [];
    expect(
      await loadsDuring(async () => {
        pages = await megaProvider.pages.listPages(folder);
      })
    ).toBe(0);
    expect(pages.map(({ name }) => name)).toEqual(['2.jpg', '10.jpg', 'ch2/1.jpg']);
    const handle = other.node('mokuro-reader/S/V/2.jpg').nodeId;
    expect(pages[0]).toMatchObject({ id: handle, revision: handle, size: long.length });
    expect(pages[0].width).toBeUndefined();

    const onBytes = vi.fn();
    const blob = await megaProvider.pages.readPage(folder, pages[0], { onBytes });
    expect(await blob.text()).toBe(long);
    expect(onBytes.mock.calls.length).toBeGreaterThan(1);
  });

  it('refuse a folder of archives, and tell what is gone', async () => {
    await library(['S/V/1.jpg', 'S/W/1.jpg']);
    const { pageFolders } = await megaProvider.listLibrary();
    const [v, w] = ['S/V', 'S/W'].map((p) => pageFolders.find(({ path }) => path === p)!);
    const [page] = await megaProvider.pages.listPages(w);
    await other.put('mokuro-reader/S/V/a.cbz');
    await other.delete(other.node('mokuro-reader/S/W').nodeId);
    await server.flush();
    await expect(megaProvider.pages.listPages(v)).rejects.toMatchObject({ reason: 'nested' });
    await expect(megaProvider.pages.listPages(w)).rejects.toMatchObject({ reason: 'gone' });
    await expect(megaProvider.pages.readPage(w, page)).rejects.toMatchObject({ reason: 'gone' });
  });

  /** Let the answer for the bytes of a page be `answer`. */
  const bytesAnswer = (answer: (init: RequestInit) => Promise<unknown>) => {
    const real = provider.storage.api.fetch;
    const asked = vi.fn();
    provider.storage.api.fetch = (url: string, init: RequestInit) => {
      if (!url.includes('/dl/')) return real.call(provider.storage.api, url, init);
      asked(init);
      return answer(init);
    };
    return asked;
  };
  const refusal =
    (status: number, headers = {}) =>
    async () =>
      new Response(null, { status, headers });

  it('fail at once, with the reason: retries are the caller’s', async () => {
    await library(['S/V/1.jpg']);
    const folder = await only();
    const [page] = await megaProvider.pages.listPages(folder);
    const read = () => megaProvider.pages.readPage(folder, page);

    const asked = bytesAnswer(refusal(509, { 'x-mega-time-left': '20' }));
    await expect(read()).rejects.toMatchObject({ reason: 'rate-limit', retryAfterMs: 20_000 });
    expect(asked).toHaveBeenCalledTimes(1);
    bytesAnswer(refusal(500));
    await expect(read()).rejects.toMatchObject({ reason: 'server' });
    bytesAnswer(() => Promise.reject(new TypeError('Failed to fetch')));
    await expect(read()).rejects.toMatchObject({ reason: 'no-answer' });
  });

  it('an aborted page ends its request', async () => {
    await library(['S/V/1.jpg']);
    const folder = await only();
    const [page] = await megaProvider.pages.listPages(folder);
    const control = new AbortController();
    const asked = bytesAnswer(() => new Promise(() => {}));
    const reading = megaProvider.pages.readPage(folder, page, { signal: control.signal });
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    expect(asked.mock.calls[0][0]).toMatchObject({ cache: 'no-store', signal: control.signal });
    control.abort();
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      megaProvider.pages.readPage(folder, page, { signal: control.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('ask for a sign-in after a logout, also one in the middle of a page', async () => {
    await library(['S/V/1.jpg']);
    const folder = await only();
    const [page] = await megaProvider.pages.listPages(folder);
    const asked = bytesAnswer(() => new Promise(() => {}));
    const reading = megaProvider.pages.readPage(folder, page);
    reading.catch(() => {});
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    await megaProvider.logout();
    await expect(reading).rejects.toMatchObject({ reason: 'sign-in' });
    await expect(megaProvider.pages.listPages(folder)).rejects.toMatchObject({
      reason: 'sign-in'
    });
  });
});
