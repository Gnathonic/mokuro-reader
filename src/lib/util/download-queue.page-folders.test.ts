import 'fake-indexeddb/auto';
import { get, writable } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VolumeMetadata } from '#lib/types/index.js';
import type { CloudCache } from '#lib/util/sync/cloud-cache-interface.js';
import {
  type PageAccess,
  PageAccessError,
  type CloudFileMetadata,
  type PageAccessFailure,
  type PageFile,
  type PageFolder,
  type ProviderType,
  type SyncProvider
} from '#lib/util/sync/provider-interface.js';

/**
 * A volume installed from its page folder, with the real import, database, page
 * cache and page limiter. The cloud, the worker pool and what follows an install
 * are fakes.
 */
const h = vi.hoisted(() => ({
  addTask: vi.fn(),
  scheduleSeriesFileWrite: vi.fn(),
  backfill: vi.fn(),
  pullLayers: vi.fn(async () => 0),
  snackbar: vi.fn(),
  faithful: true
}));
vi.mock('./upload', () => ({ requestPersistentStorage: vi.fn(async () => true) }));
vi.mock('./snackbar', () => ({ showSnackbar: h.snackbar }));
vi.mock('./file-processing-pool', () => ({
  getFileProcessingPool: vi.fn(async () => ({ addTask: h.addTask })),
  incrementPoolUsers: vi.fn(),
  decrementPoolUsers: vi.fn()
}));
vi.mock('./sync/providers/google-drive/api-client', () => ({ driveApiClient: {} }));
vi.mock('./sync/sidecar-backfill', () => ({
  queueSidecarBackfillForVolume: h.backfill,
  queueSidecarBackfillFromImport: h.backfill
}));
vi.mock('#lib/metadata/series-backfill.js', () => ({ hasWritableNonServerProvider: () => true }));
vi.mock('#lib/metadata/series-file-sync.js', () => ({
  scheduleSeriesFileWrite: h.scheduleSeriesFileWrite
}));
vi.mock('#lib/metadata/layer-sync.js', () => ({ pullLayersForVolume: h.pullLayers }));
vi.mock('#lib/util/sync/unified-sync-service.js', () => ({
  unifiedSyncService: { isSyncing: { subscribe: vi.fn() }, syncProvider: vi.fn() }
}));
vi.mock('#lib/catalog/thumbnails.js', () => ({
  warmThumbnailer: vi.fn(),
  generateThumbnail: vi.fn(async () => ({
    file: new File(['made'], 'made.webp', { type: 'image/webp' }),
    width: 1,
    height: 1
  }))
}));
vi.mock('#lib/import/archive-reader.js', async (original) => ({
  ...(await original<object>()),
  storesBlobsFaithfully: async () => h.faithful
}));

import { db } from '#lib/catalog/db.js';
import { goneWhen } from '#lib/import/__tests__/helpers/failing-file.js';
import { removeVolumeFiles, saveVolume } from '#lib/import/database.js';
import { fakeCacheStorage, FakeLocks, jpeg, png } from '#lib/reader/pages/__fixtures__/fakes.js';
import { pageCache } from '#lib/reader/pages/page-cache.js';
import { RETRY_WAITS_MS } from '#lib/reader/pages/page-fetch.js';
import { _resetLimitersForTests } from '#lib/reader/pages/page-limiter.js';
import { downloadProcessId, downloadQueue, processVolumeData } from './download-queue';
import { downloadPageFolder } from './page-folder-download';
import { progressTrackerStore } from './progress-tracker';
import { generateDeterministicUUID } from './series-extraction';
import { cacheManager } from './sync/cache-manager';
import { CoalescedCacheStore } from './sync/coalesced-cache-store';
import { groupPageFolders } from './sync/page-folders';
import { providerManager } from './sync/provider-manager';
import { PathDisk } from './sync/providers/filesystem/__tests__/path-disk';
import { FilesystemProvider } from './sync/providers/filesystem/filesystem-provider';

RETRY_WAITS_MS.fill(0);
const GB = 2 ** 30;
const PATH = 'Series/Vol 1';
const storage = fakeCacheStorage();

const folder = (path = PATH, provider: ProviderType = 'webdav'): PageFolder => ({
  provider,
  path,
  folderId: `/${path}/`
});
const page = (name: string, extra: Partial<PageFile> = {}): PageFile => ({
  id: name,
  name,
  size: 100,
  modifiedTime: '2026-01-01T00:00:00Z',
  ...extra
});
const file = (path: string, size = 10): CloudFileMetadata => ({
  provider: 'webdav',
  fileId: `/${path}`,
  path,
  modifiedTime: '2026-01-01T00:00:00Z',
  size
});
const mokuro = (volume_uuid: string, images: string[]) =>
  new Blob([
    JSON.stringify({
      version: '0.2.0',
      title: 'Title of the file',
      title_uuid: 'series-of-mokuro',
      volume: 'Volume of the file',
      volume_uuid,
      pages: images.map((img_path) => ({
        version: '0.2.0',
        img_width: 10,
        img_height: 20,
        img_path,
        blocks: [{ box: [0, 0, 1, 1], vertical: true, font_size: 1, lines: ['あいう'] }]
      }))
    })
  ]);

let listing: CoalescedCacheStore<CloudFileMetadata[]>;
let scope = 'webdav:a';
/** What the provider's requests answer: a page's bytes by name, a file's by path. */
let bytes: Record<string, Blob | PageAccessFailure>;
let estimate: { usage: number; quota: number };
const listPages = vi.fn<(folder: PageFolder) => Promise<PageFile[]>>();
const readPage = vi.fn<PageAccess['readPage']>();
const downloadFile = vi.fn<(file: CloudFileMetadata) => Promise<Blob>>();

/** `oneByOne`: as Local Folder is on Android. */
function providerOf(type: ProviderType, oneByOne?: boolean): SyncProvider {
  return {
    type,
    name: type,
    supportsWorkerDownload: false,
    downloadConcurrencyLimit: 1,
    isAuthenticated: () => true,
    getStatus: () => ({
      isAuthenticated: true,
      hasStoredCredentials: true,
      needsAttention: false,
      accountScope: scope
    }),
    logout: async () => {},
    downloadFile,
    pages: { concurrency: 2, oneByOne, listPages, readPage, reconnect: vi.fn() }
  } as unknown as SyncProvider;
}
const webdav = providerOf('webdav');
const filesystem = providerOf('filesystem', true);

function answer(key: string): Blob {
  const found = bytes[key];
  if (found instanceof Blob) return found;
  throw new PageAccessError('no', 'webdav', found ?? 'gone');
}

function library(files: CloudFileMetadata[], folders: PageFolder[] = [folder()]) {
  const bySeries = new Map<string, CloudFileMetadata[]>();
  for (const f of files) {
    const series = f.path.split('/')[0];
    bySeries.set(series, [...(bySeries.get(series) ?? []), f]);
  }
  listing.set(bySeries, groupPageFolders(folders));
}

const volume = (overrides: Partial<VolumeMetadata> = {}): VolumeMetadata => ({
  volume_uuid: generateDeterministicUUID(PATH),
  series_uuid: 's',
  series_title: 'Series',
  volume_title: 'Vol 1',
  mokuro_version: 'unknown',
  page_count: 0,
  character_count: 0,
  page_char_counts: [],
  isPlaceholder: true,
  cloudProvider: 'webdav',
  cloudPageFolder: folder(),
  ...overrides
});
const row = (overrides: Partial<VolumeMetadata> = {}): VolumeMetadata => ({
  ...volume({ isPlaceholder: undefined, cloudPageFolder: undefined, metadata_only: true }),
  ...overrides
});
const STREAM = { account_scope: 'webdav:a', provider: 'webdav' as const, path: PATH };

async function download(...volumes: VolumeMetadata[]) {
  downloadQueue.queueSeriesVolumes(volumes);
  await idle();
}
const idle = () =>
  vi.waitFor(() => expect(get(downloadQueue)).toEqual([]), { timeout: 4000, interval: 5 });
const read = () => readPage.mock.calls.map(([, { name }]) => name);
const installed = async () => (await db.volume_files.toCollection().primaryKeys()) as string[];
const messages = () => h.snackbar.mock.calls.map(([message]) => message);

async function use(provider: SyncProvider) {
  cacheManager.registerCache(provider.type, {
    store: listing,
    listing,
    isFetchingState: writable(false),
    clear: () => listing.clear(),
    isLoaded: () => listing.hasListing(),
    isFetching: () => false,
    getBySeries: (series: string) => listing.read().get(series) ?? [],
    getAllFiles: () => [...listing.read().values()].flat()
  } as unknown as CloudCache<CloudFileMetadata>);
  providerManager.registerProvider(provider);
  await providerManager.setCurrentProvider(provider);
}

beforeEach(async () => {
  localStorage.clear();
  vi.clearAllMocks();
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  h.faithful = true;
  scope = 'webdav:a';
  estimate = { usage: 10 * GB, quota: 100 * GB };
  vi.stubGlobal('caches', storage);
  vi.stubGlobal('navigator', {
    onLine: true,
    userAgent: 'test',
    locks: new FakeLocks(),
    storage: { estimate: async () => estimate }
  });
  _resetLimitersForTests();
  progressTrackerStore.clearAll();
  await pageCache.dropAll();
  await Promise.all(db.tables.map((table) => table.clear()));
  bytes = {
    '1.jpg': jpeg(100, 1),
    '2.jpg': jpeg(100, 2),
    '3.jpg': jpeg(100, 3),
    'Series/Vol 1.mokuro': mokuro('from-mokuro', ['1.jpg', '2.jpg', '3.jpg'])
  };
  listPages.mockReset().mockResolvedValue([page('1.jpg'), page('2.jpg'), page('3.jpg')]);
  readPage.mockReset().mockImplementation(async (_, { id }) => answer(id));
  downloadFile.mockReset().mockImplementation(async ({ path }) => answer(path));
  listing = new CoalescedCacheStore();
  await use(webdav);
  library([file('Series/Vol 1.mokuro')]);
});

afterEach(async () => {
  await pageCache.flush();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The row shows some of the pages only: not those that come right after one another. */
function everyPageShows() {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => (now += 1000));
}

describe('installing a page folder', () => {
  it('saves every page with the text beside the folder, under the titles of the folder', async () => {
    await download(volume());

    expect(messages()).toEqual([]);
    const saved = (await db.volumes.get('from-mokuro'))!;
    expect(saved).toMatchObject({
      series_title: 'Series',
      volume_title: 'Vol 1',
      series_uuid: 'series-of-mokuro',
      mokuro_version: '0.2.0',
      page_count: 3,
      character_count: 9,
      mokuro_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      mokuro_sha256_cloud: { provider: 'webdav', size: 10 }
    });
    expect(saved.metadata_only).toBeUndefined();
    const { files } = (await db.volume_files.get('from-mokuro'))!;
    expect(Object.keys(files!)).toEqual(['1.jpg', '2.jpg', '3.jpg']);
    const last = new Uint8Array(await files!['2.jpg'].arrayBuffer());
    expect(last[99]).toBe(2);
    expect(files!['2.jpg'].type).toBe('image/jpeg');
    expect(h.addTask).not.toHaveBeenCalled();
  });

  it('writes nothing to the cloud, and pulls the layers that lie beside the folder', async () => {
    await download(volume());
    expect(h.pullLayers).toHaveBeenCalledWith('from-mokuro', 'webdav');
    expect(h.scheduleSeriesFileWrite).not.toHaveBeenCalled();
    expect(h.backfill).not.toHaveBeenCalled();
  });

  it('keeps no streamed page once the volume is saved, also of a volume never opened', async () => {
    await download(volume());
    expect(await db.page_cache.count()).toBe(0);
    expect(storage.pages().entries.size).toBe(0);
  });

  it('counts pages in the row of the progress tracker', async () => {
    everyPageShows();
    const seen: string[] = [];
    const stop = progressTrackerStore.subscribe(({ processes }) => {
      const mine = processes.find(({ id }) => id === downloadProcessId(volume()));
      if (mine?.status && seen.at(-1) !== mine.status) seen.push(mine.status);
    });
    await download(volume());
    stop();
    expect(downloadProcessId(volume())).toBe(`download-${volume().volume_uuid}`);
    expect(seen).toEqual([
      'Starting download...',
      'Downloading... 1 of 3 pages',
      'Downloading... 2 of 3 pages',
      'Downloading... 3 of 3 pages',
      'Saving...',
      'Download complete'
    ]);
  });

  it('installs raw scans under the uuid their card has', async () => {
    library([]);
    await download(volume({ volume_uuid: 'shown' }));
    expect(await db.volumes.get('shown')).toMatchObject({ mokuro_version: '', page_count: 3 });
  });

  it('takes a .jpg beside the folder for the cover, never a page for it', async () => {
    library([file('Series/Vol 1.jpg'), file('Series/Vol 1.mokuro')]);
    listPages.mockResolvedValue([page('1.jpg'), page('Vol 1.webp', { id: '2.jpg' })]);
    bytes['Series/Vol 1.jpg'] = png(7, 9);
    bytes['Series/Vol 1.mokuro'] = mokuro('m', ['1.jpg', 'Vol 1.webp']);
    await download(volume());
    expect((await db.volumes.get('m'))?.thumbnail).toMatchObject({ type: 'image/png', size: 64 });
    const { files } = (await db.volume_files.get('m'))!;
    expect(Object.keys(files!)).toEqual(['1.jpg', 'Vol 1.webp']);
  });

  it('pairs images and pages as the reader does while it streams', async () => {
    // Another type, and names that differ only by folder: by bare names the
    // import would show ch2 under the text of ch1.
    listPages.mockResolvedValue([
      page('ch1/1.webp', { id: '1.jpg' }),
      page('ch2/1.webp', { id: '2.jpg' })
    ]);
    bytes['Series/Vol 1.mokuro'] = mokuro('m', ['ch1/1.jpg', 'ch2/1.jpg']);
    await download(volume());
    const { files } = (await db.volume_files.get('m'))!;
    const pages = (await db.volume_ocr.get('m'))!.pages;
    const marks = pages.map(async ({ img_path }) =>
      new Uint8Array(await files![img_path].arrayBuffer()).at(-1)
    );
    expect(await Promise.all(marks)).toEqual([1, 2]);
  });

  it('is not misled by an image that belongs to no page', async () => {
    listPages.mockResolvedValue([
      page('1.webp', { id: '1.jpg' }),
      page('2.webp', { id: '2.jpg' }),
      page('extras/1.png', { id: '3.jpg' })
    ]);
    bytes['Series/Vol 1.mokuro'] = mokuro('m', ['1.jpg', '2.jpg']);
    await download(volume());
    const { files } = (await db.volume_files.get('m'))!;
    const [first] = (await db.volume_ocr.get('m'))!.pages;
    expect(new Uint8Array(await files![first.img_path].arrayBuffer()).at(-1)).toBe(1);
  });

  it('gives an image of another type its own extension', async () => {
    listPages.mockResolvedValue([page('1.webp', { id: '1.jpg' })]);
    bytes['Series/Vol 1.mokuro'] = mokuro('m', ['Vol 1/1.jpg']);
    await download(volume());
    expect(Object.keys((await db.volume_files.get('m'))!.files!)).toEqual(['Vol 1/1.webp']);
    expect((await db.volume_ocr.get('m'))!.pages[0].img_path).toBe('Vol 1/1.webp');
  });
});

describe('a download that does not finish', () => {
  it('installs nothing when a page is missing, and then asks for that page alone', async () => {
    const good = bytes['2.jpg'];
    bytes['2.jpg'] = 'refused';
    await download(volume());
    expect(await installed()).toEqual([]);
    expect(await db.volumes.count()).toBe(0);
    expect(messages()).toEqual([
      'Download failed: Vol 1 — 1 page could not be downloaded. Download again to continue.'
    ]);
    expect(storage.pages().entries.size).toBe(2);

    // A reload: only what is written down is known.
    await pageCache.flush();
    const memory = pageCache as unknown as Record<'volumes' | 'installs', Map<string, unknown>>;
    memory.volumes.clear();
    memory.installs.clear();
    readPage.mockClear();
    bytes['2.jpg'] = good;
    await download(volume());
    expect(read()).toEqual(['2.jpg']);
    expect(await installed()).toEqual(['from-mokuro']);
  });

  it('uses pages that were read while streaming, but not one replaced since', async () => {
    await db.volumes.put(row({ volume_uuid: 'streamed', stream: STREAM }));
    await pageCache.open(scope, PATH);
    const put = (p: PageFile) =>
      pageCache.put(scope, PATH, p, new File([jpeg()], p.name, { type: 'image/jpeg' }));
    await put(page('1.jpg'));
    await put(page('2.jpg', { modifiedTime: '2025-01-01T00:00:00Z' }));
    await download(volume());
    expect(read().sort()).toEqual(['2.jpg', '3.jpg']);
    expect(await installed()).toEqual(['streamed']);
  });

  it('keeps the pages when the save fails', async () => {
    vi.spyOn(db.volume_files, 'add').mockRejectedValue(
      new DOMException('full', 'QuotaExceededError')
    );
    await download(volume());
    expect(await db.volumes.count()).toBe(0);
    expect(messages()).toEqual([
      'Download failed: Vol 1 — Not enough space on this device, so the volume was not added.'
    ]);
    expect(storage.pages().entries.size).toBe(3);
    await pageCache.flush();
    expect(Object.keys((await db.page_cache.get([scope, PATH]))!.pages)).toHaveLength(3);
  });

  it('stops at once when the server is gone, and after a few refusals in a row', async () => {
    const names = Array.from({ length: 40 }, (_, i) => `p${i}.jpg`);
    listPages.mockResolvedValue(names.map((name) => page(name)));
    library([]);
    for (const name of names) bytes[name] = 'no-answer';
    await download(volume());
    expect(new Set(read()).size).toBeLessThanOrEqual(2);
    expect(messages()).toEqual([
      'Download failed: Vol 1 — Cannot reach WebDAV. Download again to continue.'
    ]);

    readPage.mockClear();
    h.snackbar.mockClear();
    for (const name of names) bytes[name] = 'refused';
    await download(volume());
    expect(new Set(read()).size).toBeLessThanOrEqual(6);
    expect(messages()).toEqual([
      'Download failed: Vol 1 — 40 pages could not be downloaded. Download again to continue.'
    ]);
  });

  it('stops when another account is signed in meanwhile', async () => {
    readPage.mockImplementation(async (_, { id }) => {
      scope = 'webdav:b';
      return answer(id);
    });
    await download(volume());
    expect(await installed()).toEqual([]);
    expect(messages()).toEqual([
      'Download failed: Vol 1 — Sign in to WebDAV, then download again to continue.'
    ]);
  });

  it('says so when a page is no image', async () => {
    bytes['3.jpg'] = new Blob(['<html>'.padEnd(100)]);
    await download(volume());
    expect(await installed()).toEqual([]);
    expect(messages()).toEqual([
      'Download failed: Vol 1 — 1 page is not a picture the reader can show.'
    ]);
  });

  it('installs no page that arrived cut short', async () => {
    bytes['3.jpg'] = jpeg(60, 3);
    await download(volume());
    expect(await installed()).toEqual([]);
    expect(messages()).toEqual([
      'Download failed: Vol 1 — 1 page could not be downloaded. Download again to continue.'
    ]);
    expect(storage.pages().entries.size).toBe(2);
  });

  it('asks for no page of a folder that is not complete yet', async () => {
    listPages.mockResolvedValue([page('1.jpg'), page('3.jpg')]);
    await download(volume());
    listPages.mockResolvedValue([]);
    await download(volume());
    expect(readPage).not.toHaveBeenCalled();
    expect(messages()).toEqual([
      'Download failed: Vol 1 — 1 page is not in WebDAV yet.',
      'Download failed: Vol 1 — The pages of this volume are not in WebDAV yet.'
    ]);
  });

  it('never installs without a text that is listed and cannot be read', async () => {
    for (const broken of [new Blob(['no json']), 'server' as const]) {
      bytes['Series/Vol 1.mokuro'] = broken;
      await download(volume());
    }
    expect(await installed()).toEqual([]);
    expect(messages()).toEqual([
      'Download failed: Vol 1 — The text of this volume could not be read.',
      'Download failed: Vol 1 — The text of this volume could not be read.'
    ]);
  });

  it('refuses without room for the pages twice, those kept already counted once', async () => {
    const mb = 2 ** 20;
    listPages.mockResolvedValue(['1.jpg', '2.jpg', '3.jpg'].map((n) => page(n, { size: 10 * mb })));
    const free = (space: number) => (estimate = { usage: 100 * GB - space, quota: 100 * GB });
    free(123 * mb);
    await download(volume());
    expect(readPage).not.toHaveBeenCalled();
    expect(messages()).toEqual([
      'Download failed: Vol 1 — Not enough space on this device, so the volume was not added.'
    ]);

    // Under 1 GB free nothing is kept while reading; an install that fits is.
    free(125 * mb);
    listPages.mockResolvedValue(['1.jpg', '2.jpg', '3.jpg'].map((n) => page(n)));
    const kept = vi.spyOn(storage.pages(), 'put');
    await download(volume());
    expect(kept).toHaveBeenCalledTimes(3);
    expect(await installed()).toEqual(['from-mokuro']);
  });
});

describe('the uuid of the volume', () => {
  it('stays the one it was streamed under, installed from the folder', async () => {
    await db.volumes.put(row({ volume_uuid: 'streamed', stream: STREAM }));
    // Queued from the card it had before it was opened.
    await download(volume());
    expect(await db.volumes.toCollection().primaryKeys()).toEqual(['streamed']);
    const saved = (await db.volumes.get('streamed'))!;
    expect([saved.stream, saved.metadata_only, saved.page_count]).toEqual([
      undefined,
      undefined,
      3
    ]);
    expect((await db.volume_ocr.get('streamed'))!.pages).toHaveLength(3);
  });

  it('stays the one it was streamed under, installed from its archive', async () => {
    const entries = async () => [
      { filename: '1.jpg', data: await jpeg().arrayBuffer() },
      { filename: 'Vol 1.mokuro', data: await mokuro('from-mokuro', ['1.jpg']).arrayBuffer() }
    ];
    const archived = { cloudFileId: 'f', cloudPath: `${PATH}.cbz` };
    await db.volumes.put(row({ volume_uuid: 'streamed', stream: STREAM }));
    await processVolumeData(await entries(), volume(archived), 5);
    expect(await installed()).toEqual(['streamed']);

    // The folder is gone since; the row still says it was read here.
    await db.volumes.put(row({ volume_uuid: 'streamed', stream: STREAM }));
    await db.volume_files.clear();
    const alone = row({ volume_uuid: 'streamed', ...archived });
    await processVolumeData(await entries(), alone, 5);
    expect(await installed()).toEqual(['streamed']);
  });

  it('of an archive without a page folder is the one of its .mokuro, as ever', async () => {
    await db.volumes.put(row({ volume_uuid: 'removed' }));
    const entries = [
      { filename: '1.jpg', data: await jpeg().arrayBuffer() },
      { filename: 'Vol 1.mokuro', data: await mokuro('from-mokuro', ['1.jpg']).arrayBuffer() }
    ];
    const archived = row({ volume_uuid: 'removed', cloudFileId: 'f', cloudPath: `${PATH}.cbz` });
    await processVolumeData(entries, archived, 5);
    expect(await installed()).toEqual(['from-mokuro']);
  });

  it('survives removing the volume from the device and downloading it again', async () => {
    await db.volumes.put(row({ volume_uuid: 'streamed', stream: STREAM }));
    await download(volume());
    await removeVolumeFiles('streamed');
    const removed = (await db.volumes.get('streamed'))!;
    await download({ ...removed, cloudProvider: 'webdav', cloudPageFolder: folder() });
    expect(await installed()).toEqual(['streamed']);
    expect(await db.volumes.count()).toBe(1);
  });

  it('is never one that another volume has', async () => {
    const other = row({
      volume_uuid: 'from-mokuro',
      series_title: 'Other',
      volume_title: 'Another',
      metadata_only: true
    });
    await db.volumes.put(other);
    await download(volume());
    expect(await db.volumes.get('from-mokuro')).toEqual(other);
    expect(await installed()).toEqual([generateDeterministicUUID(PATH)]);
  });
});

describe('what an install leaves alone', () => {
  it('a volume that was installed by another way meanwhile', async () => {
    readPage.mockImplementationOnce(async (_, { id }) => {
      await saveVolume({
        metadata: { volumeUuid: 'imported', series: 'Series', volume: 'Vol 1', seriesUuid: 's' },
        ocrData: { volume_uuid: 'imported', pages: [] },
        fileData: { volume_uuid: 'imported', files: {} }
      } as unknown as Parameters<typeof saveVolume>[0]);
      return answer(id);
    });
    await download(volume());
    const { mokuro_version } = (await db.volumes.get('imported'))!;
    expect([await installed(), mokuro_version]).toEqual([['imported'], '']);
    expect(await db.page_cache.count()).toBe(0);
  });

  it('the text a stream has, when no .mokuro is listed any more', async () => {
    library([]);
    await db.volumes.put(
      row({ volume_uuid: 'streamed', stream: STREAM, mokuro_version: '0.2.0', page_count: 3 })
    );
    const { pages } = JSON.parse(await (bytes['Series/Vol 1.mokuro'] as Blob).text());
    await db.volume_ocr.put({ volume_uuid: 'streamed', pages });
    await download(volume());
    expect(await db.volumes.get('streamed')).toMatchObject({
      mokuro_version: '0.2.0',
      character_count: 9
    });
    expect((await db.volume_ocr.get('streamed'))!.pages[0].blocks).toHaveLength(1);
  });
});

describe('the text of another account', () => {
  it('is not installed with the pages of this one', async () => {
    library([]);
    const stream = { ...STREAM, account_scope: 'webdav:b' };
    await db.volumes.put(row({ volume_uuid: 'streamed', stream, mokuro_version: '0.2.0' }));
    const { pages } = JSON.parse(await mokuro('b', ['other.jpg']).text());
    await db.volume_ocr.put({ volume_uuid: 'streamed', pages });
    await download(volume());
    expect(messages()).toEqual([]);
    expect(await db.volumes.get('streamed')).toMatchObject({ mokuro_version: '', page_count: 3 });
  });
});

describe('Local Folder', () => {
  beforeEach(async () => {
    scope = 'filesystem:Manga';
    await use(filesystem);
    library([], [folder(PATH, 'filesystem')]);
  });
  const local = () =>
    volume({ cloudProvider: 'filesystem', cloudPageFolder: folder(PATH, 'filesystem') });

  /** A file of the folder that notes how it is read: each time costs Android an open. */
  const reads: string[] = [];
  function picked(name: string, content: Blob): File {
    const from = new File([content], name);
    for (const how of ['arrayBuffer', 'text', 'stream', 'slice'] as const) {
      const real = from[how].bind(from) as (...args: unknown[]) => unknown;
      Object.assign(from, {
        [how]: (...args: unknown[]) => (reads.push(`${name} ${how}`), real(...args))
      });
    }
    return from;
  }
  beforeEach(() => {
    reads.length = 0;
    readPage.mockImplementation(async (_, { id }, opts) => {
      const from = picked(id, answer(id));
      return opts?.whole ? new File([await from.arrayBuffer()], id) : from;
    });
    downloadFile.mockImplementation(async ({ path }) => picked(path, answer(path)));
  });

  it('reads every file once, whole, and asks for nothing but names before', async () => {
    library([file('Series/Vol 1.mokuro'), file('Series/Vol 1.webp')], [folder(PATH, 'filesystem')]);
    bytes['Series/Vol 1.webp'] = png(7, 9);
    const kept = vi.spyOn(storage.pages(), 'put');
    await download(local());
    expect(messages()).toEqual([]);
    expect(await installed()).toEqual(['from-mokuro']);
    expect(reads.sort()).toEqual([
      '1.jpg arrayBuffer',
      '2.jpg arrayBuffer',
      '3.jpg arrayBuffer',
      'Series/Vol 1.mokuro arrayBuffer',
      'Series/Vol 1.webp arrayBuffer'
    ]);
    expect(listPages).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ namesOnly: true })
    );
    expect(kept).not.toHaveBeenCalled();
  });

  it('copies no page where calls run side by side: the save copies the file itself', async () => {
    const desktop = providerOf('filesystem');
    await use(desktop);
    const { volume: got } = await downloadPageFolder(desktop, local(), () => {});
    expect(got.imageFiles.size).toBe(3);
    // The first bytes of each, which say that it is an image.
    expect(reads.sort()).toEqual(['1.jpg slice', '2.jpg slice', '3.jpg slice']);
  });

  it('says that a page is gone, not that the device is full, when it fails the save', async () => {
    await use(providerOf('filesystem'));
    let gone = false;
    const second = goneWhen(() => gone, jpeg(100, 2), '2.jpg', 'image/jpeg');
    readPage.mockImplementation(async (_, { id }) => (id === '2.jpg' ? second : answer(id)));
    const add = vi.spyOn(db.volume_files, 'add').mockImplementationOnce((() => {
      gone = true;
      return Promise.reject(new DOMException('Failed to write blobs (IOError)', 'DataError'));
    }) as never);
    await download(local());
    expect(add).toHaveBeenCalledTimes(1);
    add.mockRestore();
    expect(messages()).toEqual([
      'Download failed: Vol 1 — Could not read all pages, so the volume was not added. Try again.'
    ]);
    expect(await installed()).toEqual([]);
  });

  /** Once the pages are handed to the save, `change` happens; the save itself goes well. */
  function whileSaved(change: () => void) {
    const add = db.volume_files.add.bind(db.volume_files);
    vi.spyOn(db.volume_files, 'add').mockImplementation(((...args: Parameters<typeof add>) => {
      change();
      return add(...args);
    }) as never);
  }

  it.each([
    ['window', true],
    ['private window, which stores copies of the pages', false]
  ])('takes the save back when a page was written anew during it (%s)', async (_, faithful) => {
    h.faithful = faithful;
    await use(providerOf('filesystem'));
    let anew = false;
    const second = goneWhen(() => anew, jpeg(100, 2), '2.jpg', 'image/jpeg');
    readPage.mockImplementation(async (_, { id }) => (id === '2.jpg' ? second : answer(id)));
    whileSaved(() => (anew = true));
    await download(local());
    expect(anew).toBe(true);
    expect(messages()).toEqual([
      'Download failed: Vol 1 — Could not read all pages, so the volume was not added. Try again.'
    ]);
    for (const table of [db.volumes, db.volume_ocr, db.volume_files]) {
      expect(await table.count()).toBe(0);
    }
    expect(h.pullLayers).not.toHaveBeenCalled();

    // The row that history hangs on, with the cover and the text a stream has.
    anew = false;
    const stream = { account_scope: scope, provider: 'filesystem' as const, path: PATH };
    const cover = new File(['cover'], 'cover.webp', { type: 'image/webp' });
    await db.volumes.put(row({ volume_uuid: 'streamed', stream, thumbnail: cover, page_count: 7 }));
    await db.volume_ocr.put({ volume_uuid: 'streamed', pages: [] });
    const before = [await db.volumes.toArray(), await db.volume_ocr.toArray()];
    await download(local());
    expect(messages()).toHaveLength(2);
    expect([await db.volumes.toArray(), await db.volume_ocr.toArray()]).toEqual(before);
    expect(await db.volume_files.count()).toBe(0);
  });

  it('looks at no page of a cloud again: a sign-out may have taken what was kept of it', async () => {
    await use(webdav);
    library([]);
    let gone = false;
    const first = goneWhen(() => gone, jpeg(100, 1), '1.jpg', 'image/jpeg');
    readPage.mockImplementation(async (_, { id }) => (id === '1.jpg' ? first : answer(id)));
    vi.spyOn(pageCache, 'beginInstall').mockResolvedValue(false);
    whileSaved(() => (gone = true));
    await download(volume());
    expect(messages()).toEqual([]);
    expect(await installed()).toHaveLength(1);
  });

  it('reads no page again to learn that the device is full', async () => {
    await use(providerOf('filesystem'));
    let asked = 0;
    const counted = () => (asked++, false);
    readPage.mockImplementation(async (_, { id }) =>
      goneWhen(counted, answer(id), id, 'image/jpeg')
    );
    let before = 0;
    vi.spyOn(db.volume_files, 'add').mockImplementationOnce((() => {
      before = asked;
      return Promise.reject(new DOMException('full', 'QuotaExceededError'));
    }) as never);
    await download(local());
    expect(messages()).toEqual([
      'Download failed: Vol 1 — Not enough space on this device, so the volume was not added.'
    ]);
    expect(before).toBeGreaterThan(0);
    expect(asked).toBe(before);
  });

  it('holds no more copies than a small device has room for', async () => {
    // Two at a time here, so two have begun before the first one is counted.
    const { volume: got } = await downloadPageFolder(filesystem, local(), () => {}, 100);
    expect(reads.filter((read) => read.endsWith('arrayBuffer')).length).toBe(2);
    expect([...got.imageFiles.values()].map(({ size }) => size)).toEqual([100, 100, 100]);
  });

  // A private window needs a copy of each: its database stores a reference to the file.
  it.each([
    [false, undefined, 3],
    [false, 0, 0],
    [true, undefined, 3],
    [true, 0, 3]
  ])(
    'a phone (private: %s) with room for %s bytes copies %s of 3 pages',
    async (own, room, copies) => {
      h.faithful = !own;
      vi.stubGlobal('navigator', {
        userAgent: 'Mozilla/5.0 (Linux; Android 16)',
        maxTouchPoints: 5
      });
      const phone = new FilesystemProvider();
      const pages = ['1.jpg', '2.jpg', '3.jpg'];
      const disk = new PathDisk([]);
      for (const name of pages)
        disk.put(`${PATH}/${name}`, new Uint8Array(await answer(name).arrayBuffer()));
      Object.assign(phone, { rootHandle: disk.root(), hasStoredHandle: true });
      await use(phone);
      const whole = vi.spyOn(Blob.prototype, 'arrayBuffer');
      const { volume: got } = await downloadPageFolder(phone, local(), () => {}, room);
      // Not the reads of a header, which are slices.
      expect(whole.mock.contexts.filter((blob) => blob instanceof File)).toHaveLength(copies);
      expect([...got.imageFiles.keys()]).toHaveLength(pages.length);
    }
  );

  it('copies the rest as well where the browser would store a reference to the file', async () => {
    const whole = vi.spyOn(Blob.prototype, 'arrayBuffer');
    // Not the reads of a header, which are slices.
    const copied = () => whole.mock.contexts.filter((blob) => blob instanceof File);
    readPage.mockImplementation(async (_, { id }) => answer(id));
    await downloadPageFolder(filesystem, local(), () => {}, 0);
    expect(copied()).toHaveLength(0);
    h.faithful = false;
    await downloadPageFolder(filesystem, local(), () => {}, 0);
    expect(copied()).toHaveLength(3);
  });

  it('says that it reads, not that it downloads', async () => {
    everyPageShows();
    const seen = new Set<string | undefined>();
    const stop = progressTrackerStore.subscribe(({ processes }) => {
      seen.add(processes.find(({ id }) => id === downloadProcessId(local()))?.status);
    });
    await download(local());
    stop();
    expect(seen).toContain('Reading... 2 of 3 pages');
  });
});

describe('the queue', () => {
  const second = 'Series/Vol 2';
  const both = () => [
    volume(),
    volume({
      volume_uuid: 'v2',
      volume_title: 'Vol 2',
      cloudPageFolder: folder(second)
    })
  ];

  it('installs the archive when a volume has both', async () => {
    downloadQueue.queueVolume(volume({ cloudFileId: 'f', cloudPath: `${PATH}.cbz` }));
    await vi.waitFor(() => expect(h.addTask).toHaveBeenCalledTimes(1));
    expect(get(downloadQueue)).toMatchObject([{ source: 'archive', cloudFileId: 'f' }]);
    expect(downloadProcessId(get(downloadQueue)[0].volumeMetadata)).toBe('download-f');
    expect(listPages).not.toHaveBeenCalled();
    h.addTask.mock.calls[0][0].onError({ error: 'end of this test' });
    await idle();
  });

  it('runs one page folder at a time, in volume order, and archives beside it', async () => {
    library([], [folder(), folder(second)]);
    let finish!: () => void;
    listPages.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve([page('1.jpg')])))
    );
    const archive = volume({
      volume_uuid: 'v3',
      volume_title: 'Vol 3',
      cloudPageFolder: undefined,
      cloudFileId: 'f3',
      cloudPath: 'Series/Vol 3.cbz'
    });
    downloadQueue.queueSeriesVolumes([archive, ...both().reverse()]);
    await vi.waitFor(() => expect(h.addTask).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(listPages).toHaveBeenCalledTimes(1));
    expect(get(downloadQueue).map(({ volumeTitle, status }) => [volumeTitle, status])).toEqual([
      ['Vol 1', 'downloading'],
      ['Vol 2', 'queued'],
      ['Vol 3', 'downloading']
    ]);
    finish();
    h.addTask.mock.calls[0][0].onError({ error: 'end of this test' });
    await idle();
    expect(listPages.mock.calls.map(([{ path }]) => path)).toEqual([PATH, second]);
    expect((await installed()).sort()).toEqual([volume().volume_uuid, 'v2'].sort());
  });

  it('goes on with the next page folder after one that failed', async () => {
    library([], [folder(), folder(second)]);
    listPages.mockRejectedValueOnce(new PageAccessError('no', 'webdav', 'gone'));
    await download(...both());
    expect(messages()).toEqual(['Download failed: Vol 1 — This volume is no longer in WebDAV.']);
    expect(await installed()).toEqual(['v2']);
  });

  it('holds a page folder once, also under the uuid its opening gave it', async () => {
    downloadQueue.queueVolume(volume());
    downloadQueue.queueVolume({
      ...row({ volume_uuid: 'streamed', stream: STREAM }),
      cloudPageFolder: folder()
    });
    expect(get(downloadQueue)).toHaveLength(1);
    await idle();
  });

  it('takes a folder that holds archives out of the listing', async () => {
    listPages.mockRejectedValue(new PageAccessError('no', 'webdav', 'nested'));
    await download(volume());
    expect(messages()).toEqual(['Download failed: Vol 1 — This folder holds archives, not pages.']);
    expect(cacheManager.getPageFolder(PATH)).toBeNull();
    expect(await db.page_folders.get([scope, PATH])).toMatchObject({ verdict: 'nested' });
  });
});
