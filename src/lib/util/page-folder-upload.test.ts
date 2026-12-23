/**
 * Backing up a volume as a page folder, on a cloud in memory with the real
 * listing cache and cloud manager: what is sent, in which order, and above all
 * what is never sent again.
 */
import 'fake-indexeddb/auto';
import { get } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageFile, PageFolder, SyncProvider } from '#lib/util/sync/provider-interface.js';

const active = vi.hoisted(() => ({ provider: null as SyncProvider | null }));
vi.mock('#lib/util/sync/provider-manager.js', async () => {
  const { writable } = await import('svelte/store');
  return {
    providerManager: {
      getActiveProvider: () => active.provider,
      updateStatus: () => {},
      status: writable({ hasAnyAuthenticated: true, currentProviderType: null, providers: {} })
    }
  };
});
vi.mock('#lib/util/sync/providers/webdav/webdav-provider.js', () => ({
  webdavProvider: new Proxy({}, { get: (_target, key) => Reflect.get(active.provider ?? {}, key) })
}));
vi.mock('#lib/util/sync/unified-sync-service.js', () => ({
  unifiedSyncService: { isSyncing: { subscribe: vi.fn() }, syncProvider: vi.fn() }
}));
const writes = vi.hoisted(() => ({ series: vi.fn(), catalog: vi.fn() }));
vi.mock('#lib/metadata/series-file-sync.js', () => ({
  scheduleSeriesFileWrite: writes.series,
  reconcileMissingMetadataFiles: vi.fn(async () => {}),
  markListingFresh: vi.fn()
}));
vi.mock('#lib/metadata/catalog-file-sync.js', () => ({
  scheduleCatalogFileWrite: writes.catalog
}));
const driveUpload = vi.hoisted(() => vi.fn());
vi.mock('#lib/util/sync/core/providers/google-drive-core.js', () => ({
  googleDriveCore: { uploadFile: driveUpload }
}));
const sidecars = vi.hoisted(() => ({ generate: vi.fn() }));
vi.mock('#lib/util/compress-volume.js', async (original) => ({
  ...(await original<object>()),
  generateVolumeSidecarsFromDb: sidecars.generate
}));
const record = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('#lib/catalog/mokuro-upload-record.js', async (original) => ({
  ...(await original<object>()),
  recordUploadedPrimarySidecarBlob: record
}));
const ui = vi.hoisted(() => ({
  addProgress: vi.fn(),
  updateProgress: vi.fn(),
  removeProgress: vi.fn(),
  notify: vi.fn(),
  notifyError: vi.fn()
}));
vi.mock('#lib/util/backup-ui.js', () => ({ getBackupUiBridge: () => ui }));

import { db } from '#lib/catalog/db.js';
import type { VolumeMetadata } from '#lib/types/index.js';
import { MemoryCloud } from '#lib/util/sync/__fixtures__/memory-cloud.js';
import { cacheManager } from '#lib/util/sync/cache-manager.js';
import { webdavCache } from '#lib/util/sync/providers/webdav/webdav-cache.js';
import { PageAccessError, ProviderError } from '#lib/util/sync/provider-interface.js';
import {
  cancelProviderUploads,
  cancelUploadsAtSignOut
} from '#lib/util/sync/upload-cancellation.js';
import {
  isBackedUpAsPages,
  pageFolderBackups,
  pageFolderBackupSettled,
  queuePageFolderBackup,
  uploadMissingSidecars
} from './page-folder-upload';

const UUID = 'aaaaaaaa-0000-4000-8000-000000000001';
const JPEG = [0xff, 0xd8, 0xff];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** What {@link MemoryCloud} stores of `bytes`: a listed size equal to the file's. */
const bodyOf = (length: number) => 'x'.repeat(length);

function page(name: string, bytes = JPEG, length = 12): File {
  const data = new Uint8Array(length).fill(120);
  data.set(bytes);
  return new File([data], name.split('/').pop()!);
}

function pagesNamed(...names: string[]): Record<string, File> {
  return Object.fromEntries(names.map((name) => [name, page(name)]));
}

const THREE = pagesNamed('001.jpg', '002.jpg', '003.jpg');

/** An installed volume. IndexedDB in Node cannot hold a File, so the files come from here. */
async function install(
  files: Record<string, File>,
  row: Partial<VolumeMetadata> = {}
): Promise<VolumeMetadata> {
  const volume: VolumeMetadata = {
    volume_uuid: UUID,
    volume_title: 'Vol 1',
    series_uuid: 'series',
    series_title: 'S',
    mokuro_version: '0.2.0',
    page_count: Object.keys(files).length,
    character_count: 0,
    page_char_counts: [],
    ...row
  };
  await db.volumes.put(volume);
  const held = installed.get(volume.volume_uuid);
  if (!held) installed.set(volume.volume_uuid, files);
  return volume;
}
const installed = new Map<string, Record<string, File>>();

/** The provider of `cloud`, able to list pages; `before` may fail an upload. */
function connectable(
  cloud: MemoryCloud,
  before: (path: string) => void | Promise<void> = () => {}
) {
  const base = cloud.provider();
  const provider = {
    ...base,
    uploadFile: async (path: string, blob: Blob) => {
      await before(path);
      return base.uploadFile(path, blob);
    },
    pages: {
      concurrency: 4,
      readPage: vi.fn(),
      reconnect: vi.fn(),
      listPages: async ({ path }: PageFolder): Promise<PageFile[]> => {
        return [...cloud.files.values()]
          .filter((file) => file.path.startsWith(`${path}/`))
          .map((file) => ({
            name: file.path.slice(path.length + 1),
            id: file.id,
            size: file.body.length
          }));
      }
    }
  } as SyncProvider;
  return provider;
}

async function connect(cloud: MemoryCloud, provider = connectable(cloud)): Promise<SyncProvider> {
  webdavCache.clear();
  active.provider = provider;
  cacheManager.registerCache(cloud.type, webdavCache);
  cacheManager.setActiveProvider(cloud.type);
  await cacheManager.fetchAll();
  cloud.calls = [];
  return provider;
}

const uploads = (cloud: MemoryCloud) =>
  cloud.calls.filter((c) => c.startsWith('upload ')).map((c) => c.slice('upload '.length));

async function backUp(...volumes: VolumeMetadata[]): Promise<void> {
  queuePageFolderBackup(volumes);
  await pageFolderBackupSettled();
}

beforeEach(() => {
  for (const method of ['log', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  vi.spyOn(db.volume_files, 'get').mockImplementation((async (uuid: string) => {
    const files = installed.get(uuid);
    return files && { volume_uuid: uuid, files };
  }) as never);
  vi.clearAllMocks();
  sidecars.generate.mockResolvedValue({
    mokuro: { filename: 'Vol 1.mokuro', blob: new Blob(['{"text":1}']) },
    thumbnail: { filename: 'Vol 1.webp', blob: new Blob(['cover']) },
    layers: [{ layerId: 'gcv', filename: 'Vol 1.gcv.mokuro', blob: new Blob(['{}']) }]
  });
});

afterEach(async () => {
  await pageFolderBackupSettled();
  vi.useRealTimers();
  vi.restoreAllMocks();
  cacheManager.clearAll();
  active.provider = null;
  installed.clear();
  localStorage.clear();
  await Promise.all(db.tables.map((table) => table.clear()));
});

describe('a first upload', () => {
  it('sends the pages, then the cover, then the .mokuro, and no layer', async () => {
    const cloud = new MemoryCloud([]);
    await connect(cloud);
    await backUp(await install(THREE));

    expect(uploads(cloud)).toEqual([
      'S/Vol 1/001.jpg',
      'S/Vol 1/002.jpg',
      'S/Vol 1/003.jpg',
      'S/Vol 1.webp',
      'S/Vol 1.mokuro'
    ]);
    expect(ui.notify).toHaveBeenLastCalledWith('Backed up Vol 1 as a page folder');
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('sends the first page alone, then never more than three at once', async () => {
    const cloud = new MemoryCloud([]);
    const files = pagesNamed(...Array.from({ length: 12 }, (_, i) => `${i + 1}.jpg`));
    let running = 0;
    const together: Record<string, number> = {};
    const provider = connectable(cloud, async (path) => {
      together[path] = ++running;
      await new Promise((resolve) => setTimeout(resolve, 2));
      running--;
    });
    await connect(cloud, provider);
    await backUp(await install(files));

    expect(together['S/Vol 1/1.jpg']).toBe(1);
    expect(uploads(cloud)[0]).toBe('S/Vol 1/1.jpg');
    expect(Math.max(...Object.values(together))).toBe(3);
    expect(uploads(cloud)).toHaveLength(14);
  });

  it('makes every subfolder with one page alone', async () => {
    const cloud = new MemoryCloud([]);
    const names = ['ch1/1.jpg', 'ch1/2.jpg', 'ch2/1.jpg', 'ch2/2.jpg'];
    const inFlight = new Set<string>();
    const provider = connectable(cloud, async (path) => {
      const folder = path.slice(0, path.lastIndexOf('/'));
      const exists = cloud.paths().some((held) => held.startsWith(`${folder}/`));
      if (!exists) expect(inFlight.size, path).toBe(0);
      inFlight.add(path);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight.delete(path);
    });
    await connect(cloud, provider);
    await backUp(await install(pagesNamed(...names.map((name) => `Wrapper/${name}`))));

    expect(cloud.paths()).toEqual(
      [...names.map((name) => `S/Vol 1/${name}`), 'S/Vol 1.mokuro', 'S/Vol 1.webp'].sort()
    );
    expect(ui.notifyError).not.toHaveBeenCalled();
  });

  it('types a page by its bytes, not by its name', async () => {
    const cloud = new MemoryCloud([]);
    const provider = connectable(cloud);
    const types: string[] = [];
    const { uploadFile } = provider;
    provider.uploadFile = (path, blob) => {
      types.push(`${path} ${(blob as Blob).type}`);
      return uploadFile(path, blob);
    };
    await connect(cloud, provider);
    await backUp(await install({ '001.jpg': page('001.jpg', PNG), '002.png': page('002.png') }));
    expect(types.slice(0, 2)).toEqual(['S/Vol 1/001.jpg image/png', 'S/Vol 1/002.png image/jpeg']);
  });

  it('leaves out the pages this device does not have', async () => {
    const cloud = new MemoryCloud([]);
    await connect(cloud);
    await backUp(await install(THREE, { missing_page_paths: ['002.jpg'] }));
    expect(uploads(cloud).slice(0, 2)).toEqual(['S/Vol 1/001.jpg', 'S/Vol 1/003.jpg']);
    expect(cloud.files.has('S/Vol 1/002.jpg')).toBe(false);
  });

  it('puts no page among the files of the listing, and lists the folder', async () => {
    const cloud = new MemoryCloud([]);
    await connect(cloud);
    const volume = await install(THREE);
    await backUp(volume);

    expect(
      cacheManager
        .getAllFiles()
        .map((file) => file.path)
        .sort()
    ).toEqual(['S/Vol 1.mokuro', 'S/Vol 1.webp']);
    expect(cacheManager.getPageFolder('S/Vol 1')).not.toBeNull();
    expect(isBackedUpAsPages(volume)).toBe(true);
    expect(writes.series).not.toHaveBeenCalled();
    expect(writes.catalog).not.toHaveBeenCalled();
  });

  it('refreshes the listing once for a run of several volumes', async () => {
    const cloud = new MemoryCloud(['S/Vol 0/1.jpg']);
    await connect(cloud);
    const other = 'aaaaaaaa-0000-4000-8000-000000000002';
    const first = await install(THREE);
    const second = await install(THREE, {
      volume_uuid: other,
      volume_title: 'Vol 2',
      mokuro_version: ''
    });
    sidecars.generate.mockResolvedValue({});
    await backUp(second, first);
    expect(uploads(cloud).map((path) => path.split('/')[1])).toEqual([
      ...Array(3).fill('Vol 1'),
      ...Array(3).fill('Vol 2')
    ]);
    expect(cloud.calls.filter((call) => call === 'listRoot')).toHaveLength(1);
    expect(cloud.calls).not.toContain('listLibrary');
  });

  it('uses the names the cloud has for the series and the archive', async () => {
    const cloud = new MemoryCloud(['one piece/VOL 1.cbz', 'one piece/VOL 1.mokuro']);
    await connect(cloud);
    await backUp(await install(THREE, { series_title: 'One Piece' }));
    expect(uploads(cloud)).toEqual([
      'one piece/VOL 1/001.jpg',
      'one piece/VOL 1/002.jpg',
      'one piece/VOL 1/003.jpg',
      'one piece/VOL 1.webp'
    ]);
  });
});

describe('what is there is never sent again', () => {
  it('resumes with only the missing pages', async () => {
    const cloud = new MemoryCloud({
      'S/Vol 1/001.jpg': bodyOf(12),
      'S/Vol 1/003.jpg': bodyOf(12)
    });
    await connect(cloud);
    const volume = await install(THREE);
    await cloud.keeps(['S/Vol 1/001.jpg', 'S/Vol 1/003.jpg'], () => backUp(volume));
    expect(uploads(cloud)).toEqual(['S/Vol 1/002.jpg', 'S/Vol 1.webp', 'S/Vol 1.mokuro']);
  });

  it('sends nothing when all of it is there', async () => {
    const cloud = new MemoryCloud([]);
    await connect(cloud);
    const volume = await install(THREE);
    await backUp(volume);
    cloud.calls = [];
    await backUp(volume);
    expect(cloud.writes()).toEqual([]);
  });

  it.each([
    ['S/Vol 1.jpg', 'S/Vol 1.mokuro'],
    ['S/Vol 1.webp', 'S/Vol 1.mokuro.gz'],
    ['S/vol 1.jpeg', 'S/VOL 1.mokuro']
  ])('keeps a listed cover %s and text %s, and the archive', async (cover, text) => {
    const cloud = new MemoryCloud(['S/Vol 1.cbz', cover, text]);
    await connect(cloud);
    const volume = await install(THREE);
    await cloud.keeps(['S/Vol 1.cbz', cover, text], () => backUp(volume));
    expect(uploads(cloud)).toEqual(['S/Vol 1/001.jpg', 'S/Vol 1/002.jpg', 'S/Vol 1/003.jpg']);
    expect(record).not.toHaveBeenCalled();
  });

  it('keeps a text and a cover that another device sent during the upload', async () => {
    const cloud = new MemoryCloud([]);
    const provider = connectable(cloud, (path) => {
      if (!path.endsWith('003.jpg')) return;
      cloud.put('S/Vol 1.mokuro', 'theirs');
      cloud.put('S/Vol 1.jpg', 'theirs');
    });
    await connect(cloud, provider);
    await backUp(await install(THREE));
    expect(uploads(cloud)).toHaveLength(3);
    expect(cloud.files.get('S/Vol 1.mokuro')!.body).toBe('theirs');
  });

  it('changes nothing when a page of the same name has other bytes', async () => {
    const cloud = new MemoryCloud({ 'S/Vol 1/001.jpg': bodyOf(12), 'S/Vol 1/002.jpg': bodyOf(9) });
    await connect(cloud);
    const volume = await install(THREE);
    await cloud.keeps(['S/Vol 1'], () => backUp(volume));
    expect(uploads(cloud)).toEqual([]);
    expect(ui.notifyError).toHaveBeenCalledWith(
      expect.stringContaining("'S/Vol 1/002.jpg' in WebDAV is not the page this device has")
    );
  });

  it('does not mix its pages into another scan', async () => {
    const cloud = new MemoryCloud({ 'S/Vol 1/p001.jpg': bodyOf(12) });
    await connect(cloud);
    const volume = await install(THREE);
    await cloud.keeps(['S/Vol 1'], () => backUp(volume));
    expect(uploads(cloud)).toEqual([]);
    expect(ui.notifyError).toHaveBeenCalledWith(expect.stringContaining('another copy'));
  });

  it('knows a page this device lacks but the cloud has', async () => {
    const cloud = new MemoryCloud({ 'S/Vol 1/002.jpg': bodyOf(9) });
    await connect(cloud);
    await backUp(await install(THREE, { missing_page_paths: ['002.jpg'] }));
    expect(uploads(cloud).slice(0, 2)).toEqual(['S/Vol 1/001.jpg', 'S/Vol 1/003.jpg']);
    expect(ui.notifyError).not.toHaveBeenCalled();
  });

  it('follows the subfolders a page folder was made with', async () => {
    const cloud = new MemoryCloud({ 'S/Vol 1/ch1/001.jpg': bodyOf(12) });
    await connect(cloud);
    await backUp(await install(pagesNamed('ch1/001.jpg', 'ch2/002.jpg')));
    expect(uploads(cloud)[0]).toBe('S/Vol 1/ch2/002.jpg');
    expect(ui.notifyError).not.toHaveBeenCalled();
  });

  it('sends nothing into a folder of archives', async () => {
    const cloud = new MemoryCloud(['S/Vol 1/Vol 1a.cbz', 'S/Vol 1/001.jpg']);
    await connect(cloud);
    await backUp(await install(THREE));
    expect(uploads(cloud)).toEqual([]);
    expect(ui.notifyError).toHaveBeenCalledWith(expect.stringContaining('holds other files'));
  });

  it('takes the word of a page listing that meets an archive', async () => {
    const cloud = new MemoryCloud({ 'S/Vol 1/001.jpg': bodyOf(12) });
    const provider = connectable(cloud);
    provider.pages!.listPages = async () => {
      throw new PageAccessError('archives', 'webdav', 'nested');
    };
    await connect(cloud, provider);
    await backUp(await install(THREE));
    expect(uploads(cloud)).toEqual([]);
    expect(ui.notifyError).toHaveBeenCalledWith(expect.stringContaining('holds other files'));
  });

  it('fills the empty file a cut-off write left on a disk, and only there', async () => {
    for (const type of ['filesystem', 'webdav'] as const) {
      const cloud = new MemoryCloud({ 'S/Vol 1/001.jpg': '', 'S/Vol 1/002.jpg': bodyOf(12) }, type);
      await connect(cloud);
      const volume = await install(THREE);
      ui.notifyError.mockClear();
      await backUp(volume);
      expect(uploads(cloud).includes('S/Vol 1/001.jpg')).toBe(type === 'filesystem');
      expect(ui.notifyError).toHaveBeenCalledTimes(type === 'filesystem' ? 0 : 1);
    }
  });

  it.each(['.hidden', 'a/b', '_ocr'])('refuses the title %s', async (volume_title) => {
    const cloud = new MemoryCloud([]);
    await connect(cloud);
    await backUp(await install(THREE, { volume_title }));
    expect(uploads(cloud)).toEqual([]);
    expect(ui.notifyError).toHaveBeenCalledWith(expect.stringContaining('cannot be called'));
  });
});

describe('failures', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));

  async function backUpWithTime(volume: VolumeMetadata): Promise<void> {
    queuePageFolderBackup([volume]);
    let settled = false;
    void pageFolderBackupSettled().then(() => (settled = true));
    while (!settled) {
      await vi.advanceTimersByTimeAsync(1000);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  it('lists again before a retry, so a page whose answer was lost is not sent twice', async () => {
    const cloud = new MemoryCloud([]);
    const provider = connectable(cloud);
    const { uploadFile } = provider;
    let lost = false;
    provider.uploadFile = async (path, blob) => {
      const sent = await uploadFile(path, blob);
      if (!path.endsWith('002.jpg') || lost) return sent;
      lost = true;
      throw new ProviderError('connection lost', 'webdav', 'UPLOAD_FAILED', false, true);
    };
    await connect(cloud, provider);
    await backUpWithTime(await install(THREE));
    expect(lost).toBe(true);
    expect(uploads(cloud).sort()).toEqual([...new Set(uploads(cloud))].sort());
    expect(uploads(cloud)).toHaveLength(5);
    expect(ui.notifyError).not.toHaveBeenCalled();
  });

  it('gives up on a page that never goes, after the others went, and without the .mokuro', async () => {
    const cloud = new MemoryCloud([]);
    let tries = 0;
    const provider = connectable(cloud, (path) => {
      if (!path.endsWith('002.jpg')) return;
      tries++;
      throw new ProviderError('server error', 'webdav', 'UPLOAD_FAILED', false, true);
    });
    await connect(cloud, provider);
    const volume = await install(THREE);
    await backUpWithTime(volume);
    expect(cloud.paths()).toEqual(['S/Vol 1/001.jpg', 'S/Vol 1/003.jpg']);
    expect(tries).toBeLessThanOrEqual(5);
    expect(ui.notifyError).toHaveBeenCalledWith('Page folder of Vol 1 not finished: server error');
    expect(isBackedUpAsPages(volume)).toBe(false);
  });

  it('is not backed up while pages are missing, whatever else is listed', async () => {
    // The archive brought the `.mokuro`; an image-only volume never has one.
    for (const [listed, mokuro_version] of [
      [['S/Vol 1.cbz', 'S/Vol 1.mokuro', 'S/Vol 1.webp'], '0.2.0'],
      [[], '']
    ] as const) {
      const cloud = new MemoryCloud([...listed]);
      let broken = true;
      const provider = connectable(cloud, (path) => {
        if (broken && path.endsWith('002.jpg')) {
          throw new ProviderError('server error', 'webdav', 'UPLOAD_FAILED', false, true);
        }
      });
      await connect(cloud, provider);
      const volume = await install(THREE, { mokuro_version });
      await backUpWithTime(volume);
      expect(cacheManager.getPageFolder('S/Vol 1')).not.toBeNull();
      expect(isBackedUpAsPages(volume)).toBe(false);

      broken = false;
      await backUpWithTime(volume);
      expect(isBackedUpAsPages(volume)).toBe(true);
      expect(uploads(cloud).filter((path) => path.endsWith('.jpg'))).toHaveLength(3);
    }
  });

  it('stops at once when the account is full', async () => {
    const cloud = new MemoryCloud([]);
    const tried: string[] = [];
    const provider = connectable(cloud, (path) => {
      tried.push(path);
      throw new ProviderError('WebDAV storage is full', 'webdav', 'QUOTA_EXCEEDED');
    });
    await connect(cloud, provider);
    await backUpWithTime(await install(THREE));
    expect(tried).toHaveLength(1);
    expect(ui.notifyError).toHaveBeenCalledWith(expect.stringContaining('storage is full'));
  });

  it('sends nothing when the folder cannot be listed', async () => {
    const cloud = new MemoryCloud(['S/Vol 1.mokuro']);
    await connect(cloud);
    cloud.offline = true;
    await backUpWithTime(await install(THREE));
    expect(uploads(cloud)).toEqual([]);
    expect(ui.notifyError).toHaveBeenCalledTimes(1);
  });

  it('a sign-out stops the upload without an error, and lists nothing after it', async () => {
    const cloud = new MemoryCloud([]);
    const provider = connectable(cloud, async (path) => {
      if (!path.endsWith('001.jpg')) return;
      await cancelProviderUploads('webdav');
      active.provider = null;
    });
    await connect(cloud, provider);
    await backUpWithTime(await install(THREE));
    expect(uploads(cloud)).toEqual(['S/Vol 1/001.jpg']);
    expect(cloud.calls).not.toContain('listRoot');
    expect(ui.notifyError).not.toHaveBeenCalled();
    expect(get(pageFolderBackups).size).toBe(0);
  });

  it('a sign-out waits for what is under way, and nothing follows that', async () => {
    const cloud = new MemoryCloud([]);
    let signedOut: Promise<void> | undefined;
    let isOut = false;
    const provider = connectable(cloud, async (path) => {
      if (!path.endsWith('.webp')) return;
      signedOut = cancelUploadsAtSignOut('webdav').then(() => {
        isOut = true;
        // The next account: the same provider, in the same tab.
        cloud.status.accountScope = 'webdav:two';
      });
      await new Promise((resolve) => setTimeout(resolve, 3000));
      expect(isOut).toBe(false);
    });
    cloud.status.accountScope = 'webdav:one';
    await connect(cloud, provider);
    await backUpWithTime(await install(THREE));
    await signedOut;
    expect(uploads(cloud).slice(3)).toEqual(['S/Vol 1.webp']);
    expect(record).not.toHaveBeenCalled();
    expect(cloud.calls).not.toContain('listRoot');
  });

  it('but not for longer than ten seconds', async () => {
    const cloud = new MemoryCloud([]);
    const sending = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    await connect(
      cloud,
      connectable(cloud, () => (sending.resolve(), answer.promise))
    );
    queuePageFolderBackup([await install(THREE)]);
    await sending.promise;
    const out = vi.fn();
    void cancelUploadsAtSignOut('webdav').then(out);
    try {
      await vi.advanceTimersByTimeAsync(9_900);
      expect(out).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(out).toHaveBeenCalledOnce();
    } finally {
      answer.resolve();
    }
  });

  it('sends neither cover nor text into another account', async () => {
    for (const last of ['003.jpg', '.webp']) {
      const cloud = new MemoryCloud([]);
      cloud.status.accountScope = 'webdav:one';
      const provider = connectable(cloud, (path) => {
        if (path.endsWith(last)) cloud.status.accountScope = 'webdav:two';
      });
      await connect(cloud, provider);
      await backUpWithTime(await install(THREE));
      expect(uploads(cloud).at(-1), last).toMatch(new RegExp(`${last}$`));
    }
    expect(record).not.toHaveBeenCalled();
  });

  it('does not go on in another account', async () => {
    const cloud = new MemoryCloud([]);
    cloud.status.accountScope = 'webdav:one';
    const provider = connectable(cloud, (path) => {
      if (path.endsWith('001.jpg')) cloud.status.accountScope = 'webdav:two';
    });
    await connect(cloud, provider);
    await backUpWithTime(await install(THREE));
    expect(uploads(cloud)).toEqual(['S/Vol 1/001.jpg']);
    expect(ui.notifyError).toHaveBeenCalledWith(expect.stringContaining('no longer signed in'));
  });

  it('does not go on while it is not known whose account it is', async () => {
    const cloud = new MemoryCloud([]);
    cloud.status.accountScope = 'webdav:one';
    const provider = connectable(cloud, (path) => {
      if (path.endsWith('001.jpg')) cloud.status.accountScope = undefined;
    });
    await connect(cloud, provider);
    await backUpWithTime(await install(THREE));
    expect(uploads(cloud)).toEqual(['S/Vol 1/001.jpg']);
    expect(ui.notifyError).toHaveBeenCalledWith(expect.stringContaining('no longer signed in'));
  });

  it('learns the account before it sends, when it was not known at the click', async () => {
    const cloud = new MemoryCloud([]);
    const provider = connectable(cloud, (path) => {
      if (path.endsWith('001.jpg')) cloud.status.accountScope = 'webdav:two';
    });
    await connect(cloud, provider);
    // As Google Drive: nobody knows whose account it is before a listing.
    webdavCache.clear();
    const list = provider.listLibrary!;
    provider.listLibrary = async (options) => {
      cloud.status.accountScope = 'webdav:one';
      return list(options);
    };
    await backUpWithTime(await install(THREE));
    expect(uploads(cloud)).toEqual(['S/Vol 1/001.jpg']);
    expect(ui.notifyError).toHaveBeenCalledWith(expect.stringContaining('no longer signed in'));
  });

  it('is unfinished in the account it went to, not in another with the same titles', async () => {
    const one = new MemoryCloud([]);
    one.status.accountScope = 'webdav:one';
    await connect(
      one,
      connectable(one, (path) => {
        if (path.endsWith('002.jpg')) throw new ProviderError('no', 'webdav', 'PERMISSION_DENIED');
      })
    );
    const volume = await install(THREE, { mokuro_version: '' });
    await backUpWithTime(volume);
    expect(isBackedUpAsPages(volume)).toBe(false);

    const two = new MemoryCloud(['S/Vol 1/001.jpg', 'S/Vol 1/002.jpg', 'S/Vol 1/003.jpg']);
    two.status.accountScope = 'webdav:two';
    await connect(two);
    expect(isBackedUpAsPages(volume)).toBe(true);
    await connect(one);
    expect(isBackedUpAsPages(volume)).toBe(false);
  });
});

describe('Google Drive', () => {
  it('sends pages into the prepared folder, without uploadFile', async () => {
    const cloud = new MemoryCloud([], 'google-drive', 'Google Drive');
    const provider = connectable(cloud);
    const prepareUploadTarget = vi.fn(async (path: string) => ({ seriesFolderId: `id:${path}` }));
    Object.assign(provider, {
      prepareUploadTarget,
      getWorkerUploadCredentials: async () => ({ accessToken: 'token' })
    });
    driveUpload.mockImplementation(async (args: Record<string, unknown>) => {
      cloud.put(`${args.seriesTitle as string}/${args.filename as string}`, bodyOf(12));
      return { fileId: 'x' };
    });
    await connect(cloud, provider);
    await backUp(await install({ '001.jpg': page('001.jpg', PNG), ...pagesNamed('002.jpg') }));

    expect(driveUpload).toHaveBeenCalledTimes(2);
    expect(driveUpload.mock.calls[0][0]).toMatchObject({
      filename: '001.jpg',
      mimeType: 'image/png',
      credentials: { accessToken: 'token', seriesFolderId: 'id:S/Vol 1' }
    });
    expect(driveUpload.mock.calls[0][0].existingFileId).toBeUndefined();
    expect(uploads(cloud)).toEqual(['S/Vol 1.webp', 'S/Vol 1.mokuro']);
  });
});

describe('queueing', () => {
  it('leaves out volumes that are not installed or queued already', async () => {
    const cloud = new MemoryCloud([]);
    await connect(cloud);
    const volume = await install(THREE);
    queuePageFolderBackup([volume, { ...volume, volume_uuid: 'other', metadata_only: true }]);
    queuePageFolderBackup([volume]);
    expect([...get(pageFolderBackups)]).toEqual([UUID]);
    await pageFolderBackupSettled();
    expect(uploads(cloud)).toHaveLength(5);
  });

  it.each([{ canAddFiles: false }, { isReadOnly: true }])('refuses with %o', async (status) => {
    const cloud = new MemoryCloud([]);
    cloud.status = status;
    await connect(cloud);
    await backUp(await install(THREE));
    expect(cloud.calls).toEqual([]);
    expect(ui.notify).toHaveBeenCalledTimes(1);
  });
});

describe('isBackedUpAsPages', () => {
  it('wants the text of a volume that has one', async () => {
    const cloud = new MemoryCloud(['S/Vol 1/001.jpg', 'S/Vol 2/001.jpg', 'S/Vol 2.mokuro.gz']);
    await connect(cloud);
    const volume = (volume_title: string, mokuro_version: string) => ({
      series_title: 's',
      volume_title,
      mokuro_version
    });
    expect(isBackedUpAsPages(volume('Vol 1', '0.2.0'))).toBe(false);
    expect(isBackedUpAsPages(volume('Vol 1', ''))).toBe(true);
    expect(isBackedUpAsPages(volume('vol 2', '0.2.0'))).toBe(true);
    expect(isBackedUpAsPages(volume('Vol 3', ''))).toBe(false);
  });
});

describe('uploadMissingSidecars', () => {
  it('does not take the text of a page folder for a layer it may replace, or the reverse', async () => {
    const cloud = new MemoryCloud(['S/Vol 1/001.jpg', 'S/Vol 1.mokuro', 'S/Vol 1.gcv.mokuro']);
    const provider = await connect(cloud);
    const listing = await provider.listSeriesFolder!('S');
    await cloud.keeps(['S/Vol 1', 'S/Vol 1.mokuro', 'S/Vol 1.gcv.mokuro'], () =>
      uploadMissingSidecars(
        provider,
        { volumeUuid: UUID, series: 'S', stem: 'Vol 1.gcv' },
        listing,
        () => {}
      )
    );
    expect(uploads(cloud)).toEqual(['S/Vol 1.gcv.webp']);
  });
});
