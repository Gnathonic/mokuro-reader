import 'fake-indexeddb/auto';
import { get, writable } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VolumeMetadata } from '#lib/types/index.js';
import type { CloudCache } from '#lib/util/sync/cloud-cache-interface.js';
import {
  PageAccessError,
  type CloudFileMetadata,
  type PageAccess,
  type PageFile,
  type PageFolder,
  type SyncProvider
} from '#lib/util/sync/provider-interface.js';

const h = vi.hoisted(() => ({
  queueVolume: vi.fn(),
  persist: vi.fn(async () => true),
  resumeSession: vi.fn(async (_type: string) => {}),
  listAndSync: vi.fn(async (_provider: unknown) => {})
}));
vi.mock('#lib/util/sync/init-providers.js', () => ({
  resumeSession: h.resumeSession,
  listAndSync: h.listAndSync
}));
vi.mock('#lib/util/download-queue.js', () => ({ queueVolume: h.queueVolume }));
vi.mock('#lib/util/upload.js', () => ({ requestPersistentStorage: h.persist }));
vi.mock('#lib/util/sync/unified-sync-service.js', () => ({
  unifiedSyncService: { isSyncing: { subscribe: vi.fn() }, syncProvider: vi.fn() }
}));

import { miscSettings } from '#lib/settings/misc.js';
import { currentView, nav } from '#lib/util/hash-router.js';
import { cacheManager } from '#lib/util/sync/cache-manager.js';
import { CoalescedCacheStore } from '#lib/util/sync/coalesced-cache-store.js';
import { groupPageFolders } from '#lib/util/sync/page-folders.js';
import { reconnectProvider } from '#lib/util/sync/library-access.js';
import { providerManager } from '#lib/util/sync/provider-manager.js';
import { generateDeterministicUUID } from '#lib/util/series-extraction.js';
import { db } from './db';
import { sha256Hex } from './mokuro-hash';
import { ensureStreamOpen, openVolume, streamOpening } from './open-volume';
import { LAST_SCOPE_KEY } from './stream-scope';

const SCOPE = 'webdav:a';
const PATH = 'Series/Vol 1';
const PATH_UUID = generateDeterministicUUID(PATH);

let mtime = '2026-01-01T00:00:00Z';
const file = (path: string, size = 10): CloudFileMetadata => ({
  provider: 'webdav',
  fileId: `/${path}`,
  path,
  modifiedTime: mtime,
  size
});
const folder = (path = PATH, extra: Partial<PageFolder> = {}): PageFolder => ({
  provider: 'webdav',
  path,
  folderId: `/${path}/`,
  ...extra
});
const page = (name: string): PageFile => ({ id: name, name, size: 5 });

const mokuro = (volume_uuid: string, text = 'あいう') =>
  new Blob([
    JSON.stringify({
      version: '0.2.0',
      title: 'Series',
      title_uuid: 'series-of-mokuro',
      volume: 'Vol 1',
      volume_uuid,
      pages: [
        {
          version: '0.2.0',
          img_width: 10,
          img_height: 20,
          img_path: '1.jpg',
          blocks: [{ box: [0, 0, 1, 1], vertical: true, font_size: 1, lines: [text] }]
        }
      ]
    })
  ]);

let listing: CoalescedCacheStore<CloudFileMetadata[]>;
const fetching = writable(false);
let signedIn = true;
const listPages = vi.fn<PageAccess['listPages']>();
const downloadFile = vi.fn<(file: CloudFileMetadata) => Promise<Blob>>();
const provider = {
  type: 'webdav',
  name: 'WebDAV',
  isAuthenticated: () => signedIn,
  getStatus: () => ({
    isAuthenticated: signedIn,
    hasStoredCredentials: true,
    needsAttention: false,
    accountScope: SCOPE
  }),
  logout: async () => {
    signedIn = false;
  },
  downloadFile,
  pages: { concurrency: 1, listPages, readPage: vi.fn(), reconnect: vi.fn() }
} as unknown as SyncProvider;

function library(files: CloudFileMetadata[], folders: PageFolder[] = [folder()]) {
  const bySeries = new Map<string, CloudFileMetadata[]>();
  for (const f of files) {
    const series = f.path.split('/')[0];
    bySeries.set(series, [...(bySeries.get(series) ?? []), f]);
  }
  listing.set(bySeries, groupPageFolders(folders));
}

const row = (overrides: Partial<VolumeMetadata> = {}): VolumeMetadata => ({
  volume_uuid: 'held',
  series_uuid: 's',
  series_title: 'Series',
  volume_title: 'Vol 1',
  mokuro_version: '',
  page_count: 1,
  character_count: 0,
  page_char_counts: [0],
  metadata_only: true,
  ...overrides
});
const go = (uuid: string, signal = new AbortController().signal) => {
  nav.toReader('Series', uuid);
  return ensureStreamOpen(uuid, signal);
};
const routed = () => {
  const view = get(currentView);
  return view.type === 'reader' ? view.volumeId : view.type;
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
}

beforeEach(async () => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (const mock of [h.queueVolume, h.persist, h.resumeSession, listPages, downloadFile]) {
    mock.mockReset();
  }
  listPages.mockResolvedValue([page('1.jpg'), page('2.jpg')]);
  downloadFile.mockImplementation(async () => mokuro('from-mokuro'));
  mtime = '2026-01-01T00:00:00Z';
  await Promise.all(db.tables.map((table) => table.clear()));
  miscSettings.update((settings) => ({ ...settings, streamOpenMode: 'open' }));
  signedIn = true;
  fetching.set(false);
  listing = new CoalescedCacheStore();
  cacheManager.registerCache('webdav', {
    store: listing,
    listing,
    isFetchingState: fetching,
    clear: () => listing.clear(),
    isLoaded: () => listing.hasListing(),
    isFetching: () => get(fetching),
    getBySeries: (series: string) => listing.read().get(series) ?? []
  } as unknown as CloudCache<CloudFileMetadata>);
  providerManager.registerProvider(provider);
  await providerManager.setCurrentProvider(provider);
});

afterEach(async () => {
  await providerManager.logout();
  vi.useRealTimers();
});

describe('a first open', () => {
  it('lists the folder, reads the .mokuro, and moves the route to the uuid it names', async () => {
    library([file('Series/Vol 1.mokuro')]);
    expect(await go(PATH_UUID)).toEqual({ uuid: 'from-mokuro' });
    expect(routed()).toBe('from-mokuro');
    expect(get(streamOpening)).toBeNull();
    expect(await db.volumes.get('from-mokuro')).toMatchObject({
      metadata_only: true,
      series_title: 'Series',
      volume_title: 'Vol 1',
      series_uuid: 'series-of-mokuro',
      mokuro_version: '0.2.0',
      page_count: 1,
      character_count: 3,
      page_char_counts: [3],
      mokuro_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      mokuro_sha256_cloud: { provider: 'webdav', size: 10 },
      stream: { account_scope: SCOPE, provider: 'webdav', path: PATH }
    });
    expect((await db.page_locations.get([SCOPE, PATH]))?.pages).toHaveLength(2);
  });

  it('opens raw scans under the uuid of their path, and keeps it when their text arrives', async () => {
    library([]);
    expect(await go(PATH_UUID)).toEqual({ uuid: PATH_UUID });
    expect(await db.volumes.get(PATH_UUID)).toMatchObject({ mokuro_version: '', page_count: 2 });
    expect(downloadFile).not.toHaveBeenCalled();

    library([file('Series/Vol 1.mokuro')]);
    expect(await go(PATH_UUID)).toEqual({ uuid: PATH_UUID });
    expect(await db.volumes.get(PATH_UUID)).toMatchObject({
      mokuro_version: '0.2.0',
      character_count: 3
    });
    expect(await db.volumes.count()).toBe(1);
  });

  it('prefers the plain .mokuro, and its own over a layer of a neighbour', async () => {
    library(
      [
        file('Series/Vol 1.mokuro.gz'),
        file('Series/Vol 1.5.mokuro'),
        file('Series/Vol 1.hayai.mokuro'),
        file('Series/Vol 1.mokuro')
      ],
      [folder(), folder('Series/Vol 1.5')]
    );
    await go(PATH_UUID);
    expect(downloadFile.mock.calls.map(([f]) => f.path)).toEqual(['Series/Vol 1.mokuro']);
    downloadFile.mockClear();
    await go(generateDeterministicUUID('Series/Vol 1.5'));
    expect(downloadFile.mock.calls.map(([f]) => f.path)).toEqual(['Series/Vol 1.5.mokuro']);
  });

  it('prefers the .mokuro beside it to one in another folder of the same name', async () => {
    const at = (parentId: string, path: string) => ({
      ...file(path),
      fileId: `${parentId}:${path}`,
      parentId
    });
    const own = at('own', 'Series/Vol 1.mokuro.gz');
    mtime = '2026-02-02T00:00:00Z';
    const other = at('other', 'Series/Vol 1.mokuro');
    library([other, own], [folder(PATH, { parentId: 'own' })]);
    await go(PATH_UUID).catch(() => {});
    expect(downloadFile.mock.calls.map(([f]) => f.fileId)).toEqual([own.fileId]);
  });

  it('never opens as image-only when the listed .mokuro cannot be read', async () => {
    library([file('Series/Vol 1.mokuro')]);
    downloadFile.mockResolvedValueOnce(new Blob(['<html>']));
    await expect(go(PATH_UUID)).rejects.toThrow();
    expect(get(streamOpening)).toMatchObject({ uuid: PATH_UUID, state: 'failed' });
    expect(await db.volumes.count()).toBe(0);
    // Try again.
    expect(await go(PATH_UUID)).toEqual({ uuid: 'from-mokuro' });
    expect(get(streamOpening)).toBeNull();
  });

  it('says so when the server does not answer', async () => {
    library([]);
    listPages.mockRejectedValue(new PageAccessError('no', 'webdav', 'no-answer'));
    await expect(go(PATH_UUID)).rejects.toThrow(/^Cannot reach WebDAV\./);
    expect(get(streamOpening)?.error).toBe(
      'Cannot reach WebDAV. Open this volume once while connected, or download it for offline reading.'
    );
  });

  it('asks for names alone, and waits for a disk that is slow but still at work', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    library([]);
    const pages = deferred<PageFile[]>();
    listPages.mockReturnValue(pages.promise);
    const opened = go(PATH_UUID);
    await vi.waitFor(() => expect(listPages).toHaveBeenCalled());
    const { namesOnly, onBytes } = listPages.mock.calls[0][1]!;
    expect(namesOnly).toBe(true);
    for (let minutes = 0; minutes < 5; minutes++) {
      await vi.advanceTimersByTimeAsync(59_000);
      onBytes!();
    }
    vi.useRealTimers();
    pages.resolve([{ id: '1.jpg', name: '1.jpg', size: 0 }]);
    expect(await opened).toEqual({ uuid: PATH_UUID });
  });

  it('reads the .mokuro once, and its hash is that of the file', async () => {
    library([file('Series/Vol 1.mokuro')]);
    const stored = mokuro('from-mokuro');
    const hash = await sha256Hex(stored);
    let reads = 0;
    // As a file of Local Folder: whatever is made of it reads the disk again.
    for (const how of ['arrayBuffer', 'text', 'stream', 'slice'] as const) {
      const read = stored[how].bind(stored) as (...args: unknown[]) => unknown;
      Object.assign(stored, { [how]: (...args: unknown[]) => (reads++, read(...args)) });
    }
    downloadFile.mockResolvedValue(stored);
    await go(PATH_UUID);
    expect((await db.volumes.get('from-mokuro'))?.mokuro_sha256).toBe(hash);
    expect(reads).toBe(1);
  });

  it('gives up on a server that went silent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    library([file('Series/Vol 1.mokuro')]);
    downloadFile.mockReturnValue(new Promise(() => {}));
    const opened = go(PATH_UUID);
    const failed = expect(opened).rejects.toThrow(/^Cannot reach/);
    await vi.waitFor(() => expect(downloadFile).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(20_000);
    await failed;
  });

  it('waits for the first listing of the session', async () => {
    fetching.set(true);
    const opened = go(PATH_UUID);
    await vi.waitFor(() => expect(get(streamOpening)?.state).toBe('connecting'));
    library([]);
    expect(await opened).toEqual({ uuid: PATH_UUID });
  });

  it('signs in first when the server was away at the start, and does not wait for a listing without that', async () => {
    signedIn = false;
    const away = Object.assign(provider, { sessionPending: true });
    try {
      h.resumeSession.mockResolvedValue(undefined);
      await expect(go(PATH_UUID)).rejects.toThrow(/^Cannot reach WebDAV/);
      h.resumeSession.mockImplementation(async () => {
        away.sessionPending = false;
        signedIn = true;
        setTimeout(() => library([]));
      });
      expect(await go(PATH_UUID)).toEqual({ uuid: PATH_UUID });
      expect(h.resumeSession.mock.calls).toEqual([['webdav'], ['webdav']]);
    } finally {
      delete (provider as { sessionPending?: boolean }).sessionPending;
    }
  });

  it('fails when that listing does, but leaves an archive to the screen it has', async () => {
    await db.volumes.put(row());
    fetching.set(true);
    const unknown = go(PATH_UUID);
    const archive = ensureStreamOpen('held', new AbortController().signal);
    const failed = expect(unknown).rejects.toThrow(/^Cannot reach WebDAV/);
    await new Promise((done) => setTimeout(done, 20));
    fetching.set(false);
    await failed;
    expect(await archive).toBe('not-streamable');
  });

  it('says at once that an archive is not here, and opens it all the same if the listing has a folder', async () => {
    await db.volumes.put(row());
    fetching.set(true);
    const notHere = vi.fn();
    const opened = ensureStreamOpen('held', new AbortController().signal, notHere);
    await vi.waitFor(() => expect(notHere).toHaveBeenCalledOnce());
    library([]);
    expect(await opened).toEqual({ uuid: 'held' });
    expect(notHere).toHaveBeenCalledOnce();
  });

  it('says nothing of the kind of a stream, nor of a uuid nobody knows', async () => {
    const stream = { account_scope: 'webdav:other', provider: 'webdav' as const, path: PATH };
    await db.volumes.put(row({ stream }));
    fetching.set(true);
    const notHere = vi.fn();
    const opened = ['held', PATH_UUID].map((uuid) =>
      ensureStreamOpen(uuid, new AbortController().signal, notHere)
    );
    await new Promise((done) => setTimeout(done, 20));
    library([]);
    await Promise.all(opened);
    expect(notHere).not.toHaveBeenCalled();
  });
});

describe('Local Folder after a reload, which takes its permission away', () => {
  let allowed = false;
  const folderProvider = {
    ...provider,
    type: 'filesystem',
    name: 'Local Folder',
    isAuthenticated: () => allowed,
    getStatus: () => ({
      isAuthenticated: allowed,
      hasStoredCredentials: true,
      needsAttention: !allowed,
      folderName: 'Manga',
      accountScope: allowed ? 'filesystem:Manga' : undefined
    }),
    reauthenticate: async () => void (allowed = true)
  } as unknown as SyncProvider;

  beforeEach(async () => {
    allowed = false;
    await providerManager.logout();
    localStorage.setItem('active_cloud_provider', 'filesystem');
    listing = new CoalescedCacheStore();
    cacheManager.registerCache('filesystem', {
      store: listing,
      listing,
      isFetchingState: fetching,
      clear: () => listing.clear(),
      isLoaded: () => listing.hasListing(),
      isFetching: () => get(fetching),
      getBySeries: (series: string) => listing.read().get(series) ?? []
    } as unknown as CloudCache<CloudFileMetadata>);
    providerManager.registerProvider(folderProvider);
    h.listAndSync.mockReset();
  });

  it('says what is missing, in words that fit a folder', async () => {
    await expect(go(PATH_UUID)).rejects.toThrow(
      'Chrome needs your permission again to read the folder “Manga”.'
    );
  });

  it('opens once the user allowed it: the listing the start left out begins', async () => {
    h.listAndSync.mockImplementation(async () =>
      library([], [{ ...folder(), provider: 'filesystem' }])
    );
    await go(PATH_UUID).catch(() => {});
    await reconnectProvider(folderProvider);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const opened = go(PATH_UUID);
    const outcome = opened.catch((error: Error) => error.message);
    for (let i = 0; i < 60; i++) await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    expect(await outcome).toEqual({ uuid: PATH_UUID });
    expect(h.listAndSync).toHaveBeenCalledTimes(1);
  });
});

describe('a volume that was opened before', () => {
  const opened = async () => {
    library([file('Series/Vol 1.mokuro')]);
    await go(PATH_UUID);
    listPages.mockClear();
    downloadFile.mockClear();
  };

  it('opens at once, without a request', async () => {
    await opened();
    expect(await go('from-mokuro')).toEqual({ uuid: 'from-mokuro' });
    expect(listPages).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it('opens before any listing, for the account last seen', async () => {
    await opened();
    localStorage.setItem(LAST_SCOPE_KEY, SCOPE);
    listing.clear();
    expect(await go('from-mokuro')).toEqual({ uuid: 'from-mokuro' });
  });

  it('is found again under the uuid its path gave it', async () => {
    await opened();
    expect(await go(PATH_UUID)).toEqual({ uuid: 'from-mokuro' });
    expect(routed()).toBe('from-mokuro');
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it('reads newer text first, and the known text when that fails', async () => {
    await opened();
    mtime = '2026-02-02T00:00:00Z';
    library([file('Series/Vol 1.mokuro')]);
    downloadFile.mockRejectedValueOnce(new Error('offline'));
    expect(await go('from-mokuro')).toEqual({ uuid: 'from-mokuro' });
    expect((await db.volumes.get('from-mokuro'))?.character_count).toBe(3);

    downloadFile.mockResolvedValueOnce(mokuro('changed', 'あいうえお'));
    expect(await go('from-mokuro')).toEqual({ uuid: 'from-mokuro' });
    expect((await db.volumes.get('from-mokuro'))?.character_count).toBe(5);
    downloadFile.mockClear();
    await go('from-mokuro');
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it('keeps its text when the .mokuro is not listed any more', async () => {
    await opened();
    library([]);
    await db.page_locations.clear();
    expect(await go('from-mokuro')).toEqual({ uuid: 'from-mokuro' });
    expect(await db.volumes.get('from-mokuro')).toMatchObject({ mokuro_version: '0.2.0' });
    expect(await db.volume_ocr.get('from-mokuro')).toBeDefined();
  });

  it('keeps the counts an OCR layer gave an image-only volume', async () => {
    library([]);
    listPages.mockResolvedValue([page('1.jpg')]);
    await db.volumes.put(row({ character_count: 9, page_char_counts: [9] }));
    await go('held');
    expect(await db.volumes.get('held')).toMatchObject({
      character_count: 9,
      page_char_counts: [9]
    });
  });
});

describe('what is not a stream', () => {
  it('an installed volume, an archive, an unknown uuid, and nobody signed in', async () => {
    library([file('Series/Vol 2.cbz')], []);
    await db.volumes.bulkPut([
      row({ volume_uuid: 'installed', metadata_only: undefined }),
      row({ volume_uuid: 'archive', volume_title: 'Vol 2' })
    ]);
    expect(await go('installed')).toEqual({ uuid: 'installed', installed: true });
    expect(await go('archive')).toBe('not-streamable');
    expect(await go('nobody')).toBe('not-streamable');
    await providerManager.logout();
    expect(await go('nobody')).toBe('not-streamable');
    expect(listPages).not.toHaveBeenCalled();
  });

  it('a folder that turns out to hold archives leaves the listing', async () => {
    library([]);
    listPages.mockRejectedValue(new PageAccessError('x', 'webdav', 'nested'));
    expect(await go(PATH_UUID)).toBe('not-streamable');
    expect(cacheManager.getPageFolder(PATH)).toBeNull();
    expect((await db.page_folders.get([SCOPE, PATH]))?.verdict).toBe('nested');
  });

  describe('an empty folder beside its archive', () => {
    const volume = () =>
      row({
        volume_uuid: PATH_UUID,
        isPlaceholder: true,
        metadata_only: undefined,
        cloudProvider: 'webdav',
        cloudFileId: '/Series/Vol 1.cbz',
        cloudPath: 'Series/Vol 1.cbz',
        cloudPageFolder: folder()
      });
    beforeEach(() => {
      library([file('Series/Vol 1.cbz')]);
      listPages.mockResolvedValue([]);
    });

    it('is the archive: a pick downloads it', async () => {
      openVolume(volume());
      expect(await ensureStreamOpen(PATH_UUID, new AbortController().signal)).toBe(
        'not-streamable'
      );
      expect(h.queueVolume).toHaveBeenCalledTimes(1);
      expect(await db.volumes.count()).toBe(0);
    });

    it('is not downloaded for a link, nor for turning a page', async () => {
      expect(await go(PATH_UUID)).toBe('not-streamable');
      openVolume(volume(), { atEdge: true });
      expect(await ensureStreamOpen(PATH_UUID, new AbortController().signal)).toBe(
        'not-streamable'
      );
      expect(h.queueVolume).not.toHaveBeenCalled();
    });

    it('is not downloaded for a link to what was picked before and left', async () => {
      const pages = deferred<PageFile[]>();
      listPages.mockReturnValueOnce(pages.promise);
      openVolume(volume());
      const control = new AbortController();
      const left = expect(ensureStreamOpen(PATH_UUID, control.signal)).rejects.toBeDefined();
      await vi.waitFor(() => expect(listPages).toHaveBeenCalled());
      nav.toCatalog();
      control.abort();
      await left;
      expect(await go(PATH_UUID)).toBe('not-streamable');
      expect(h.queueVolume).not.toHaveBeenCalled();
    });

    it('opens when there is no archive: an upload has just begun', async () => {
      library([]);
      expect(await go(PATH_UUID)).toEqual({ uuid: PATH_UUID });
    });
  });
});

describe('leaving', () => {
  it('writes nothing, moves nothing and shows nothing after an abort', async () => {
    library([file('Series/Vol 1.mokuro')]);
    const pages = deferred<PageFile[]>();
    listPages.mockReturnValue(pages.promise);
    const control = new AbortController();
    const opened = go(PATH_UUID, control.signal);
    const ended = expect(opened).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(listPages).toHaveBeenCalled());
    nav.toReader('Series', 'elsewhere');
    control.abort();
    await ended;
    pages.resolve([page('1.jpg')]);
    await new Promise((done) => setTimeout(done, 20));
    expect(await db.volumes.count()).toBe(0);
    expect(await db.page_locations.count()).toBe(0);
    expect(routed()).toBe('elsewhere');
    expect(get(streamOpening)).toBeNull();
  });

  it('shares one run, which ends with the last who wants it', async () => {
    library([]);
    const pages = deferred<PageFile[]>();
    listPages.mockReturnValue(pages.promise);
    const [a, b] = [new AbortController(), new AbortController()];
    const first = go(PATH_UUID, a.signal);
    const second = ensureStreamOpen(PATH_UUID, b.signal);
    const left = expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(listPages).toHaveBeenCalled());
    a.abort();
    await left;
    pages.resolve([page('1.jpg')]);
    expect(await second).toEqual({ uuid: PATH_UUID });
    expect(listPages).toHaveBeenCalledTimes(1);
  });

  it('shows the open that was asked for last', async () => {
    library([], [folder(), folder('Series/Vol 2')]);
    const slow = deferred<PageFile[]>();
    listPages.mockImplementation((f) =>
      f.path === PATH ? slow.promise : Promise.reject(new PageAccessError('x', 'webdav', 'server'))
    );
    const first = go(PATH_UUID);
    const other = generateDeterministicUUID('Series/Vol 2');
    await expect(go(other)).rejects.toThrow('WebDAV could not open this volume.');
    expect(get(streamOpening)).toMatchObject({ uuid: other, state: 'failed' });
    const again = go(PATH_UUID);
    expect(get(streamOpening)).toEqual({ uuid: PATH_UUID, state: 'opening' });
    slow.resolve([page('1.jpg')]);
    expect(await again).toEqual(await first);
    expect(get(streamOpening)).toBeNull();
  });

  it('picking A, going back and picking B ends in B', async () => {
    library([], [folder(), folder('Series/Vol 2')]);
    const slow = deferred<PageFile[]>();
    listPages.mockImplementation((f) =>
      f.path === PATH ? slow.promise : Promise.resolve([page('1.jpg')])
    );
    const a = new AbortController();
    const first = expect(go(PATH_UUID, a.signal)).rejects.toBeDefined();
    await vi.waitFor(() => expect(listPages).toHaveBeenCalled());
    a.abort();
    const uuid = generateDeterministicUUID('Series/Vol 2');
    expect(await go(uuid)).toEqual({ uuid });
    slow.resolve([]);
    await first;
    expect(routed()).toBe(uuid);
    expect((await db.volumes.toArray()).map((v) => v.volume_uuid)).toEqual([uuid]);
  });
});

describe('a sign-out during the open', () => {
  it('leaves nothing of the account behind', async () => {
    library([file('Series/Vol 1.mokuro')]);
    const pages = deferred<PageFile[]>();
    listPages.mockReturnValue(pages.promise);
    const failed = expect(go(PATH_UUID)).rejects.toThrow('Sign in to WebDAV to open this volume.');
    await vi.waitFor(() => expect(listPages).toHaveBeenCalled());
    await providerManager.logout();
    pages.resolve([page('1.jpg')]);
    await failed;
    expect(await db.volumes.count()).toBe(0);
    expect(await db.volume_ocr.count()).toBe(0);
    expect(await db.page_locations.count()).toBe(0);
  });
});

describe('an install that lands during the open', () => {
  it('is what opens', async () => {
    library([file('Series/Vol 1.mokuro')]);
    const text = deferred<Blob>();
    downloadFile.mockReturnValue(text.promise);
    const opened = go(PATH_UUID);
    await vi.waitFor(() => expect(downloadFile).toHaveBeenCalled());
    const installed = row({ volume_uuid: 'installed', metadata_only: undefined });
    await db.volumes.put(installed);
    text.resolve(mokuro('from-mokuro'));
    expect(await opened).toEqual({ uuid: 'installed', installed: true });
    expect(routed()).toBe('installed');
    expect(await db.volumes.toArray()).toEqual([installed]);
    expect(await db.volume_ocr.count()).toBe(0);
  });
});

describe('openVolume', () => {
  const streamed = () => row({ cloudPageFolder: folder(), cloudProvider: 'webdav' });
  const archive = () => row({ cloudFileId: 'x', cloudProvider: 'webdav' });

  it('opens what is here or streams, and asks to keep storage only for a stream', () => {
    nav.toCatalog();
    openVolume(row({ metadata_only: undefined }));
    expect(routed()).toBe('held');
    expect(h.persist).not.toHaveBeenCalled();
    nav.toCatalog();
    openVolume(streamed());
    expect(routed()).toBe('held');
    expect(h.persist).toHaveBeenCalledTimes(1);
    expect(h.queueVolume).not.toHaveBeenCalled();
  });

  it('downloads an archive, and a stream when the user prefers that', () => {
    nav.toCatalog();
    openVolume(archive());
    miscSettings.update((settings) => ({ ...settings, streamOpenMode: 'download' }));
    openVolume(streamed());
    expect(h.queueVolume).toHaveBeenCalledTimes(2);
    expect(routed()).toBe('catalog');
  });

  it('never downloads at an edge: the series page instead', () => {
    nav.toReader('Series', 'before');
    openVolume(archive(), { atEdge: true });
    expect(get(currentView)).toEqual({ type: 'series', seriesId: 'Series' });
    miscSettings.update((settings) => ({ ...settings, streamOpenMode: 'download' }));
    openVolume(streamed(), { atEdge: true });
    expect(routed()).toBe('series');
    expect(h.queueVolume).not.toHaveBeenCalled();
  });
});
