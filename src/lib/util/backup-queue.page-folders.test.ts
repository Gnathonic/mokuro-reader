/**
 * The archive backup in a library that holds page folders, on a cloud in memory
 * with the real listing cache and cloud manager: which sidecars it may send, what
 * "Back up series" leaves out, and what the end of a run lists.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncProvider } from '#lib/util/sync/provider-interface.js';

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
const metadata = vi.hoisted(() => ({ markListingFresh: vi.fn(), flush: vi.fn(async () => {}) }));
vi.mock('#lib/metadata/series-file-sync.js', () => ({
  scheduleSeriesFileWrite: vi.fn(),
  cancelScheduledSeriesFileWrite: vi.fn(),
  reconcileMissingMetadataFiles: vi.fn(async () => {}),
  markListingFresh: metadata.markListingFresh
}));
vi.mock('#lib/metadata/catalog-file-sync.js', () => ({
  scheduleCatalogFileWrite: vi.fn(),
  flushCatalogFileWrites: metadata.flush
}));
const pool = vi.hoisted(() => ({ tasks: [] as Array<Record<string, any>> }));
vi.mock('#lib/util/file-processing-pool.js', () => ({
  getFileProcessingPool: async () => ({
    addTask: (task: Record<string, any>) => pool.tasks.push(task),
    maxConcurrentWorkers: 4
  }),
  incrementPoolUsers: vi.fn(),
  decrementPoolUsers: vi.fn(),
  cancelPoolTasks: () => 0
}));
vi.mock('#lib/util/compress-volume.js', async (original) => ({
  ...(await original<object>()),
  generateVolumeSidecarsFromDb: async () => ({
    mokuro: { filename: 'x.mokuro', blob: new Blob(['{"old":1}']) },
    thumbnail: { filename: 'x.webp', blob: new Blob(['cover']) },
    layers: [{ layerId: 'gcv', filename: 'x.gcv.mokuro', blob: new Blob(['{}']) }]
  })
}));
const ui = vi.hoisted(() => ({
  addProgress: vi.fn(),
  updateProgress: vi.fn(),
  removeProgress: vi.fn(),
  notify: vi.fn(),
  notifyError: vi.fn()
}));
vi.mock('#lib/util/backup-ui.js', () => ({ getBackupUiBridge: () => ui }));

import type { VolumeMetadata } from '#lib/types/index.js';
import { MemoryCloud } from '#lib/util/sync/__fixtures__/memory-cloud.js';
import { cacheManager } from '#lib/util/sync/cache-manager.js';
import { webdavCache } from '#lib/util/sync/providers/webdav/webdav-cache.js';
import { unifiedCloudManager } from '#lib/util/sync/unified-cloud-manager.js';
import {
  cancelBackupsForProvider,
  finishBackupRun,
  noteSeriesNeedingIndexWrite,
  queueSeriesVolumesForBackup,
  queueVolumeForBackup
} from './backup-queue';

const volume = (volume_title: string, row: Partial<VolumeMetadata> = {}): VolumeMetadata => ({
  volume_uuid: `uuid-${volume_title}`,
  volume_title,
  series_uuid: 'series',
  series_title: 'S',
  mokuro_version: '0.2.0',
  page_count: 1,
  character_count: 0,
  page_char_counts: [],
  ...row
});

async function connect(cloud: MemoryCloud, supportsWorkerUpload = true): Promise<void> {
  webdavCache.clear();
  active.provider = {
    ...cloud.provider(),
    supportsWorkerUpload,
    uploadConcurrencyLimit: 2
  } as SyncProvider;
  cacheManager.registerCache(cloud.type, webdavCache);
  cacheManager.setActiveProvider(cloud.type);
  await cacheManager.fetchAll();
  cloud.calls = [];
}

/** Queue one volume and let the pool ask for its worker message. */
async function workerMessage(title: string): Promise<Record<string, unknown>> {
  queueVolumeForBackup(volume(title));
  await vi.waitFor(() => expect(pool.tasks).toHaveLength(1));
  return pool.tasks[0].prepareData();
}

beforeEach(() => {
  for (const method of ['log', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  vi.clearAllMocks();
});

afterEach(async () => {
  cancelBackupsForProvider('webdav');
  pool.tasks.length = 0;
  vi.restoreAllMocks();
  cacheManager.clearAll();
  active.provider = null;
});

describe('"Backup to cloud" beside a page folder', () => {
  const FOLDER = ['S/Vol 1/001.jpg', 'S/Vol 1.mokuro', 'S/Vol 1.jpg'];

  it.each([true, false])(
    'sends no sidecar that is listed (worker upload: %s)',
    async (supportsWorkerUpload) => {
      const cloud = new MemoryCloud(FOLDER);
      await connect(cloud, supportsWorkerUpload);
      const message = await cloud.keeps(FOLDER, () => workerMessage('Vol 1'));
      expect(message.includeSidecars).toBe(false);
      expect(cloud.writes()).toEqual([]);
    }
  );

  it('sends the one that is not listed itself, and no layer', async () => {
    const cloud = new MemoryCloud(['S/Vol 1/001.jpg', 'S/Vol 1.jpg']);
    await connect(cloud);
    const message = await workerMessage('Vol 1');
    expect(message.includeSidecars).toBe(false);
    expect(cloud.writes()).toEqual(['upload S/Vol 1.mokuro']);
  });

  it('sends it to the account it began in, or not at all', async () => {
    const cloud = new MemoryCloud(['S/Vol 1/001.jpg']);
    cloud.status.accountScope = 'webdav:one';
    await connect(cloud);
    const { uploadFile } = active.provider!;
    active.provider!.uploadFile = (path, blob) => {
      cloud.status.accountScope = 'webdav:two';
      return uploadFile(path, blob);
    };
    await expect(workerMessage('Vol 1')).rejects.toThrow('no longer signed in');
    expect(cloud.writes()).toEqual(['upload S/Vol 1.webp']);
  });

  it('sees a page folder that came after the last listing', async () => {
    const cloud = new MemoryCloud(['S/Vol 9/001.jpg']);
    await connect(cloud);
    for (const path of FOLDER) cloud.put(path);
    const message = await cloud.keeps(FOLDER, () => workerMessage('Vol 1'));
    expect(message.includeSidecars).toBe(false);
  });

  it('does not write the text of "Vol 1.5" as a layer of "Vol 1"', async () => {
    const cloud = new MemoryCloud(['S/Vol 1.5/001.jpg', 'S/Vol 1.5.mokuro']);
    await connect(cloud);
    const message = await workerMessage('Vol 1');
    expect(message.includeSidecars).toBe(false);
    expect(cloud.writes()).toEqual(['upload S/Vol 1.webp', 'upload S/Vol 1.mokuro']);
  });

  it('sends nothing when the folder cannot be listed', async () => {
    const cloud = new MemoryCloud(FOLDER);
    await connect(cloud);
    cloud.offline = true;
    await expect(workerMessage('Vol 1')).rejects.toThrow('Nothing was uploaded');
    expect(cloud.writes()).toEqual([]);
  });

  it('lists a library that was never listed before it sends a sidecar', async () => {
    const cloud = new MemoryCloud(FOLDER);
    await connect(cloud);
    webdavCache.clear();
    const message = await cloud.keeps(FOLDER, () => workerMessage('Vol 1'));
    expect(message.includeSidecars).toBe(false);
    expect(cloud.writes()).toEqual([]);

    pool.tasks.length = 0;
    cancelBackupsForProvider('webdav');
    webdavCache.clear();
    cloud.offline = true;
    await expect(workerMessage('Vol 1')).rejects.toThrow('Nothing was uploaded');
  });

  it('leaves the other volumes of the series to the worker, and lists it once', async () => {
    const cloud = new MemoryCloud([...FOLDER, 'S/Vol 2.mokuro']);
    await connect(cloud);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + 31_000);
    expect((await workerMessage('Vol 2')).includeSidecars).toBe(true);
    expect(cloud.calls).toEqual(['listRoot', 'listSeriesFolder S']);
  });

  describe('in a library listed without page folders', () => {
    /** A listing is as old as the moment it was asked for. */
    const later = (ms: number) => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => now + ms);
    };

    it('asks nothing while that listing is new', async () => {
      const cloud = new MemoryCloud(['S/Vol 1.mokuro', 'S/Vol 2.cbz']);
      await connect(cloud);
      expect((await workerMessage('Vol 1')).includeSidecars).toBe(true);
      expect(cloud.calls).toEqual([]);
    });

    it('then asks for the series, once for all its volumes', async () => {
      const cloud = new MemoryCloud(['S/Vol 1.mokuro', 'S/Vol 2.cbz']);
      await connect(cloud);
      later(31_000);
      expect((await workerMessage('Vol 1')).includeSidecars).toBe(true);
      expect((await pool.tasks[0].prepareData()).includeSidecars).toBe(true);
      expect(cloud.calls).toEqual(['listSeriesFolder S']);
    });

    it('sees the first page folder, made on another device meanwhile', async () => {
      const cloud = new MemoryCloud(['T/Vol 1.cbz']);
      await connect(cloud);
      later(31_000);
      for (const path of FOLDER) cloud.put(path);
      const message = await cloud.keeps(FOLDER, () => workerMessage('Vol 1'));
      expect(message.includeSidecars).toBe(false);
      expect(cloud.writes()).toEqual([]);
    });

    it('sends nothing when the series cannot be listed', async () => {
      const cloud = new MemoryCloud(['S/Vol 2.cbz']);
      await connect(cloud);
      later(31_000);
      cloud.offline = true;
      await expect(workerMessage('Vol 1')).rejects.toThrow('Nothing was uploaded');
    });
  });
});

describe('"Back up series"', () => {
  it('leaves out volumes that are there as page folders, with their text', async () => {
    const cloud = new MemoryCloud([
      'S/Vol 1/001.jpg',
      'S/Vol 1.mokuro',
      'S/Vol 2/001.jpg',
      'S/Vol 3/001.jpg'
    ]);
    await connect(cloud);
    const result = queueSeriesVolumesForBackup(
      [volume('Vol 1'), volume('Vol 2'), volume('Vol 3', { mokuro_version: '' }), volume('Vol 4')],
      active.provider!
    );
    expect(result).toEqual({ queued: 2, alreadyQueued: 0, closed: 0 });
    expect(ui.notify).toHaveBeenCalledWith('Added 2 volumes to backup queue (2 already backed up)');
  });

  it('says so when that is all of them', async () => {
    const cloud = new MemoryCloud(['S/Vol 1/001.jpg', 'S/Vol 1.mokuro']);
    await connect(cloud);
    expect(queueSeriesVolumesForBackup([volume('Vol 1')], active.provider!).queued).toBe(0);
    expect(ui.notify).toHaveBeenCalledWith('All volumes already backed up');
  });
});

describe('the end of a run', () => {
  beforeEach(() => {
    vi.spyOn(unifiedCloudManager, 'writeSeriesFile').mockResolvedValue('written' as never);
    vi.spyOn(unifiedCloudManager, 'refreshSeriesIndexesInBackground').mockReturnValue(undefined);
  });

  it('lists the root and its series, not the library', async () => {
    const cloud = new MemoryCloud(['S/Vol 1/001.jpg', 'S/Vol 1.mokuro', 'T/Vol 1.cbz']);
    await connect(cloud);
    noteSeriesNeedingIndexWrite('S');
    await finishBackupRun();
    expect(cloud.listings()).toEqual(['listRoot', 'listSeriesFolder S']);
    expect(metadata.markListingFresh).not.toHaveBeenCalled();
    expect(unifiedCloudManager.writeSeriesFile).toHaveBeenCalledWith('S');
    expect(metadata.flush).toHaveBeenCalledTimes(1);
  });

  it('writes nothing from a stale listing, and pays it at the next run', async () => {
    const cloud = new MemoryCloud(['S/Vol 1/001.jpg', 'S/Vol 1.mokuro']);
    await connect(cloud);
    noteSeriesNeedingIndexWrite('S');
    cloud.offline = true;
    await finishBackupRun();
    expect(unifiedCloudManager.writeSeriesFile).not.toHaveBeenCalled();
    expect(metadata.flush).not.toHaveBeenCalled();
    cloud.offline = false;
    await finishBackupRun();
    expect(unifiedCloudManager.writeSeriesFile).toHaveBeenCalledWith('S');
  });

  it('lists a library of archives whole, as ever', async () => {
    const cloud = new MemoryCloud(['S/Vol 1.cbz']);
    await connect(cloud);
    noteSeriesNeedingIndexWrite('S');
    await finishBackupRun();
    expect(cloud.listings()).toEqual(['listLibrary']);
    expect(metadata.markListingFresh).toHaveBeenCalled();
  });
});
