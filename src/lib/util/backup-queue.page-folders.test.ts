/**
 * The archive backup in a library that holds page folders, on a cloud in memory
 * with the real listing cache and cloud manager: which sidecars it may send, what
 * "Back up series" leaves out, and what the end of a run lists.
 */
import 'fake-indexeddb/auto';
import { get } from 'svelte/store';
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

import { db } from '#lib/catalog/db.js';
import type { VolumeMetadata } from '#lib/types/index.js';
import { MemoryCloud } from '#lib/util/sync/__fixtures__/memory-cloud.js';
import { cacheManager } from '#lib/util/sync/cache-manager.js';
import { webdavCache } from '#lib/util/sync/providers/webdav/webdav-cache.js';
import { unifiedCloudManager } from '#lib/util/sync/unified-cloud-manager.js';
import { noteUpload } from '#lib/util/sync/unfinished-uploads.js';
import {
  cancelBackupsForProvider,
  finishBackupRun,
  isVolumeInBackupQueue,
  noteSeriesNeedingIndexWrite,
  queueSeriesVolumesForBackup,
  queueVolumeForBackup
} from './backup-queue';
import { recordUploadFailure, resetUploadFailuresForTest, uploadFailures } from './upload-failures';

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
  resetUploadFailuresForTest();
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

  // MEGA lists from its tree, which a tab that slept has to load again.
  it.each([[['S/Vol 9/001.jpg']], [['S/Vol 9.cbz']]])(
    'sees one that the tree in hand lacks (known: %j)',
    async (known) => {
      const cloud = new MemoryCloud(known);
      await connect(cloud);
      active.provider!.confirmListings = async () => {
        for (const path of FOLDER) cloud.put(path);
      };
      const message = await workerMessage('Vol 1');
      expect(message.includeSidecars).toBe(false);
      expect(cloud.writes()).toEqual([]);
    }
  );

  it('does not write the text of "Vol 1.5" as a layer of "Vol 1"', async () => {
    const cloud = new MemoryCloud(['S/Vol 1.5/001.jpg', 'S/Vol 1.5.mokuro']);
    await connect(cloud);
    const message = await workerMessage('Vol 1');
    expect(message.includeSidecars).toBe(false);
    expect(cloud.writes()).toEqual(['upload S/Vol 1.webp', 'upload S/Vol 1.mokuro']);
  });

  /** This device has pages 1, 2 and 4 of 5. */
  describe('a volume with missing pages', () => {
    const PAGES = ['001.jpg', '002.jpg', '003.jpg', '004.jpg', '005.jpg'];
    const pagesOf = (...names: string[]) => names.map((name) => `S/Vol 1/${name}`);
    const BESIDE = ['S/Vol 1.mokuro', 'S/Vol 1.jpg'];
    const row = volume('Vol 1', {
      page_count: 5,
      missing_pages: 2,
      missing_page_paths: ['003.jpg', '005.jpg']
    });

    beforeEach(async () => {
      await db.volumes.put(row);
      await db.volume_ocr.put({
        volume_uuid: row.volume_uuid,
        pages: PAGES.map((img_path) => ({ img_path, blocks: [] }))
      } as never);
      // Installed is one with files; a File cannot be stored here, and none is read.
      await db.volume_files.put({ volume_uuid: row.volume_uuid, files: {} } as never);
    });
    afterEach(() => Promise.all(db.tables.map((table) => table.clear())));

    const press = async () => {
      queueVolumeForBackup(row);
      await vi.waitFor(() => expect(pool.tasks).toHaveLength(1));
      const [task] = pool.tasks;
      const error: Error | null = await task.prepareData().then(
        () => null,
        (e: Error) => e
      );
      if (error) await task.onError({ error: error.message });
      return error;
    };

    describe.each([true, false])('worker upload: %s', (supportsWorkerUpload) => {
      it.each([
        ['every page of the volume', PAGES],
        ['those this device has', ['001.jpg', '002.jpg', '004.jpg']]
      ])('is not sent beside %s, that another device sent since', async (_what, names) => {
        const cloud = new MemoryCloud(['S/Vol 9/001.jpg']);
        await connect(cloud, supportsWorkerUpload);
        const there = [...pagesOf(...names), ...BESIDE];
        for (const path of there) cloud.put(path);
        await cloud.keeps(there, async () => expect(await press()).not.toBeNull());
        expect(cloud.writes()).toEqual([]);
        expect(ui.notify).toHaveBeenCalledWith('Not uploaded: Vol 1 is already backed up');
        expect(ui.notifyError).not.toHaveBeenCalled();
        expect(get(uploadFailures)).toEqual({});
        expect(isVolumeInBackupQueue('uuid-Vol 1')).toBe(false);
      });

      it('sends whole pages the text they lack, and is not needed then', async () => {
        const cloud = new MemoryCloud([...pagesOf(...PAGES), 'S/Vol 1.jpg']);
        await connect(cloud, supportsWorkerUpload);
        expect(await press()).not.toBeNull();
        expect(cloud.writes()).toEqual(['upload S/Vol 1.mokuro']);
      });

      // Another device stopped in the middle, and only that one knows.
      it.each([
        ['without the text', ['S/Vol 1.jpg']],
        ['with the text', BESIDE]
      ])('is sent beside a page folder that lacks a page it has, %s', async (_what, beside) => {
        await connect(
          new MemoryCloud([...pagesOf('001.jpg', '002.jpg'), ...beside]),
          supportsWorkerUpload
        );
        expect(await press()).toBeNull();
        expect(ui.notify).not.toHaveBeenCalled();
      });

      it('is sent beside pages whose upload this device did not finish', async () => {
        await connect(new MemoryCloud([...pagesOf(...PAGES), ...BESIDE]), supportsWorkerUpload);
        noteUpload(active.provider!, 'S/Vol 1', true);
        expect(await press()).toBeNull();
        noteUpload(active.provider!, 'S/Vol 1', false);
      });
    });

    it('is shown as backed up after the run, when its archive came after the last look', async () => {
      const cloud = new MemoryCloud(['S/Vol 9/001.jpg']);
      await connect(cloud);
      // The answer that the sidecar check uses again.
      await unifiedCloudManager.refreshListingFor(['S']);
      cloud.put('S/Vol 1.cbz');
      expect(await press()).not.toBeNull();
      await vi.waitFor(() => expect(unifiedCloudManager.existsInCloud('S', 'Vol 1')).toBe(true));
      expect(cloud.writes()).toEqual([]);
    });
  });

  const NOW_S = "The series is 'S' in WebDAV now. Nothing was uploaded. Back it up again.";
  const BACKED_UP =
    "The series is 'S' in WebDAV now, and this volume is backed up there. Nothing was uploaded.";
  const UNRELATED = ['T/Vol 9/001.jpg'];
  const OF_VOL_5 = ['S/Vol 5/001.jpg', 'S/Vol 5.mokuro', 'S/Vol 5.jpg'];
  const waitSeconds = (seconds: number) => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + seconds * 1000);
  };
  /** A press on Backup for volumes of the series `s`: their tasks in the pool. */
  const press = async (...titles: string[]) => {
    const before = pool.tasks.length;
    for (const title of titles) {
      expect(queueVolumeForBackup(volume(title, { series_title: 's' }))).toBe('added');
    }
    await vi.waitFor(() => expect(pool.tasks).toHaveLength(before + titles.length));
    return pool.tasks.slice(before);
  };
  /** Volumes of the series `s` in the queue, and every listing so far too old. */
  const queueOfOtherCase = async (...titles: string[]) => {
    waitSeconds(31);
    await press(...(titles.length > 0 ? titles : ['Vol 1']));
  };
  /** The pool runs one task to its end: the worker sends the files, or `onComplete` does. */
  const runTask = async (task: Record<string, any>) => {
    let message: Record<string, any>;
    try {
      message = await task.prepareData();
    } catch (error) {
      await task.onError({ error: (error as Error).message });
      throw error;
    }
    const { seriesTitle, volumeTitle, includeSidecars } = message;
    const mokuro = {
      filename: `${volumeTitle}.mokuro`,
      blob: new Blob(['text of this device'])
    };
    if (active.provider!.supportsWorkerUpload) {
      const send = (name: string, blob: Blob) =>
        active.provider!.uploadFile(`${seriesTitle}/${name}`, blob);
      if (includeSidecars) await send(mokuro.filename, mokuro.blob);
      const sent = await send(`${volumeTitle}.cbz`, new Blob(['archive']));
      await task.onComplete({ ...sent, size: 7 }, () => {});
    } else {
      const sidecars = includeSidecars ? { mokuro } : undefined;
      await task.onComplete({ data: new ArrayBuffer(7), sidecars }, () => {});
    }
    return message;
  };
  /** Refused, and no failure is left: the app offers no backup of a volume that has one. */
  const expectBackedUp = async (cloud: MemoryCloud, paths: string[]) => {
    recordUploadFailure({
      volume_uuid: 'uuid-Vol 1',
      volume_title: 'Vol 1',
      series_title: 's',
      provider: 'webdav',
      reason: 'an earlier one'
    });
    await cloud.keeps(paths, () => expect(runTask(pool.tasks[0])).rejects.toThrow(BACKED_UP));
    expect(cloud.writes()).toEqual([]);
    expect(unifiedCloudManager.existsInCloud('s', 'Vol 1')).toBe(true);
    expect(get(uploadFailures)).toEqual({});
    expect(ui.notifyError).not.toHaveBeenCalled();
    expect(ui.notify).toHaveBeenCalledWith(`Skipped Vol 1: t${BACKED_UP.slice(1)}`);
    expect(ui.removeProgress).toHaveBeenCalledWith('backup-uuid-Vol 1');
    expect(isVolumeInBackupQueue('uuid-Vol 1')).toBe(false);
  };
  const foldersInList = () =>
    [...new Set(webdavCache.getAllFiles().map(({ path }) => path.split('/')[0]))].sort();

  /** Another device made the series since this one listed, in another case. */
  describe.each([
    ['spells it as it is asked', true],
    ['spells it as it is', false]
  ])('in a store that ignores case, and %s', (_how, echoes) => {
    /** Volumes of `s`, queued before `paths` were made in a library of `known`. */
    const queuedBefore = async (
      paths: string[],
      known: string[],
      { titles = [], workerUpload = true }: { titles?: string[]; workerUpload?: boolean } = {}
    ) => {
      const cloud = new MemoryCloud(known);
      await connect(cloud, workerUpload);
      const provider = active.provider!;
      const upload = provider.uploadFile;
      provider.uploadFile = async (path, ...rest) => ({
        ...(await upload(path.replace(/^s\//, 'S/'), ...rest)),
        fileId: path
      });
      const list = provider.listSeriesFolder!;
      provider.listSeriesFolder = async (series) => {
        const listing = await list(series === 's' ? 'S' : series);
        if (series !== 's' || !echoes) return listing;
        const asked = <T extends { path: string }>(entries: T[]) =>
          entries.map((entry) => ({ ...entry, path: `s${entry.path.slice(1)}` }));
        return {
          ...listing,
          files: asked(listing.files),
          pageFolders: asked(listing.pageFolders)
        };
      };
      await queueOfOtherCase(...titles);
      for (const path of paths) cloud.put(path);
      return cloud;
    };

    describe.each([[[]], [UNRELATED]])('known: %j', (known) => {
      it.each([true, false])(
        'sends nothing to s/, and to S/ at the next press (worker upload: %s)',
        async (workerUpload) => {
          const cloud = await queuedBefore(FOLDER, known, { workerUpload });
          await cloud.keeps(FOLDER, () => expect(runTask(pool.tasks[0])).rejects.toThrow(NOW_S));
          expect(cloud.writes()).toEqual([]);
          expect(ui.notifyError).toHaveBeenCalledWith(`Upload failed: Vol 1 — ${NOW_S}`);

          const message = await cloud.keeps(FOLDER, async () => runTask((await press('Vol 1'))[0]));
          expect(message).toMatchObject({ includeSidecars: false, seriesTitle: 'S' });
          expect(cloud.writes()).toEqual(['upload S/Vol 1.cbz']);
        }
      );

      // To this store the second is the same file.
      it.each(['S/Vol 1.cbz', 'S/VOL 1.cbz'])('sends nothing over %s', async (archive) => {
        const paths = [...FOLDER, archive];
        const cloud = await queuedBefore(paths, known);
        await expectBackedUp(cloud, paths);
      });

      // Their receipts name a folder `s`, which the store does not have.
      describe.each([
        ['the worker', true],
        ['the main thread', false]
      ])('beside other volumes of the run, sent by %s', (_who, workerUpload) => {
        const titles = ['Vol 1', 'Vol 5', 'Vol 7', 'Vol 8'];

        it.each([1, 40])('goes to S/ at the next press, %i s after the first', async (s) => {
          const cloud = await queuedBefore(OF_VOL_5, known, { titles, workerUpload });
          await cloud.keeps(OF_VOL_5, async () => {
            const [first, fifth, seventh] = pool.tasks;
            expect(await runTask(first)).toMatchObject({ includeSidecars: true, seriesTitle: 's' });
            waitSeconds(s);
            await expect(runTask(fifth)).rejects.toThrow(NOW_S);
            // One that was under way already. The run goes on after it.
            await runTask(seventh);
            const [again] = await press('Vol 5');
            expect(await runTask(again)).toMatchObject({
              includeSidecars: false,
              seriesTitle: 'S'
            });
          });
          expect(cloud.writes()).toEqual([
            'upload S/Vol 1.mokuro',
            'upload S/Vol 1.cbz',
            'upload S/Vol 7.mokuro',
            'upload S/Vol 7.cbz',
            'upload S/Vol 5.cbz'
          ]);
          expect(foldersInList()).toEqual(['S']);
        });

        it('nor does a receipt from before S/ was known keep it from there', async () => {
          const cloud = await queuedBefore([], known, { titles, workerUpload });
          await runTask(pool.tasks[0]);
          expect(foldersInList()).toEqual(['s']);
          for (const path of OF_VOL_5) cloud.put(path);
          waitSeconds(40);
          await cloud.keeps(OF_VOL_5, async () => {
            await expect(runTask(pool.tasks[1])).rejects.toThrow(NOW_S);
            const [again] = await press('Vol 5');
            expect(await runTask(again)).toMatchObject({
              includeSidecars: false,
              seriesTitle: 'S'
            });
          });
        });
      });

      it('nor is misled by a receipt that comes while it asks', async () => {
        const cloud = await queuedBefore(FOLDER, known);
        const { listRoot } = active.provider!;
        active.provider!.listRoot = async () => {
          const root = await listRoot!();
          const path = 's/Vol 2.cbz';
          webdavCache.add(path, {
            provider: 'webdav',
            fileId: path,
            path,
            modifiedTime: new Date().toISOString(),
            modifiedTimeProvisional: true,
            size: 7
          });
          return root;
        };
        await cloud.keeps(FOLDER, () => expect(pool.tasks[0].prepareData()).rejects.toThrow(NOW_S));
        expect(cloud.writes()).toEqual([]);
      });
    });

    it.each([
      ['uploads', true],
      ['uploads', false],
      ['lists the series', true],
      ['lists the series', false]
    ])(
      'puts no receipt into the list of the next account, signed in while it %s (worker upload: %s)',
      async (when, workerUpload) => {
        const cloud = await queuedBefore(OF_VOL_5, UNRELATED, { titles: ['Vol 1'], workerUpload });
        const provider = active.provider!;
        const { listLibrary, listRoot, uploadFile } = provider;
        /** The first listing of the next account lands when that of the old one is over. */
        let land = () => {};
        let landed: Promise<unknown> = Promise.resolve();
        const signIn = async () => {
          cancelBackupsForProvider('webdav');
          cacheManager.clearAll();
          cloud.files.clear();
          cloud.put('T/Vol 8.cbz');
          const isTime = new Promise<void>((resolve) => (land = resolve));
          provider.listLibrary = () => isTime.then(() => listLibrary!());
          landed = webdavCache.fetch();
        };
        let sent = false;
        provider.uploadFile = async (path, ...rest) => {
          const receipt = await uploadFile(path, ...rest);
          sent = path.endsWith('.cbz');
          if (sent && when === 'uploads') await signIn();
          return receipt;
        };
        provider.listRoot = async () => {
          const root = await listRoot!();
          if (sent && when === 'lists the series') {
            sent = false;
            await signIn();
          }
          return root;
        };
        // So that the page folder in S/ is known when the archive is there.
        await unifiedCloudManager.refreshListingFor(['S']);
        await runTask(pool.tasks[0]);
        land();
        await landed;
        expect(webdavCache.getAllFiles().map(({ path }) => path)).toEqual(['T/Vol 8.cbz']);
      }
    );

    it('keeps the receipt of an archive when the series cannot be listed', async () => {
      const cloud = await queuedBefore(FOLDER, UNRELATED, { titles: ['Vol 2', 'Vol 1'] });
      const message = await pool.tasks[0].prepareData();
      expect(message).toMatchObject({ includeSidecars: true, seriesTitle: 's' });
      cloud.offline = true;
      await pool.tasks[0].onComplete({ fileId: 's/Vol 2.cbz', size: 7 }, () => {});
      expect(unifiedCloudManager.existsInCloud('s', 'Vol 2')).toBe(true);
    });

    it('sends nothing when the root alone cannot be asked', async () => {
      const cloud = await queuedBefore(FOLDER, UNRELATED);
      const { listRoot } = active.provider!;
      let asked = 0;
      active.provider!.listRoot = async () => {
        if (++asked === 2) throw new Error('timeout');
        return listRoot!();
      };
      await cloud.keeps(FOLDER, () =>
        expect(pool.tasks[0].prepareData()).rejects.toThrow('Could not check the folder in WebDAV')
      );
      expect(cloud.writes()).toEqual([]);
    });

    it('sends nothing when it cannot ask which folder there is', async () => {
      const cloud = await queuedBefore(FOLDER, UNRELATED, { titles: ['Vol 2', 'Vol 1'] });
      await pool.tasks[0].prepareData();
      cloud.offline = true;
      await cloud.keeps(FOLDER, () =>
        expect(pool.tasks[1].prepareData()).rejects.toThrow('Could not check the folder in WebDAV')
      );
      expect(cloud.writes()).toEqual([]);
    });
  });

  describe('in a store that respects case', () => {
    it.each([true, false])(
      'keeps s/ for every volume where S/ is another folder (worker upload: %s)',
      async (supportsWorkerUpload) => {
        const cloud = new MemoryCloud(UNRELATED);
        await connect(cloud, supportsWorkerUpload);
        await queueOfOtherCase('Vol 1', 'Vol 5');
        const other = [...OF_VOL_5, 'S/Vol 5.cbz'];
        for (const path of other) cloud.put(path);
        await cloud.keeps(other, async () => {
          for (const task of pool.tasks) {
            expect(await runTask(task)).toMatchObject({ includeSidecars: true, seriesTitle: 's' });
          }
        });
        expect(cloud.writes()).toEqual([
          'upload s/Vol 1.mokuro',
          'upload s/Vol 1.cbz',
          'upload s/Vol 5.mokuro',
          'upload s/Vol 5.cbz'
        ]);
        expect(foldersInList()).toEqual(['S', 's']);
      }
    );

    it.each([true, false])(
      'sends nothing where there is only S/, and to S/ at the next press (worker upload: %s)',
      async (supportsWorkerUpload) => {
        const cloud = new MemoryCloud(UNRELATED);
        await connect(cloud, supportsWorkerUpload);
        await queueOfOtherCase('Vol 1', 'Vol 5');
        for (const path of FOLDER) cloud.put(path);
        await cloud.keeps(FOLDER, () => expect(runTask(pool.tasks[0])).rejects.toThrow(NOW_S));
        expect(cloud.writes()).toEqual([]);
        const message = await cloud.keeps(FOLDER, async () => runTask((await press('Vol 1'))[0]));
        expect(message).toMatchObject({ includeSidecars: false, seriesTitle: 'S' });
        expect(cloud.writes()).toEqual(['upload S/Vol 1.cbz']);
      }
    );

    it('sends nothing where there is only S/ with an archive of the volume', async () => {
      const cloud = new MemoryCloud(UNRELATED);
      await connect(cloud);
      await queueOfOtherCase();
      const paths = [...FOLDER, 'S/Vol 1.cbz'];
      for (const path of paths) cloud.put(path);
      await expectBackedUp(cloud, paths);
    });

    it.each([['S/Vol 1.cbz'], ['S/Vol 1.cbz', 'S/Vol 2/001.jpg']])(
      'sends that of s/ to s/ beside %s: no page folder shares its names',
      async (...paths) => {
        const cloud = new MemoryCloud(UNRELATED);
        await connect(cloud);
        await queueOfOtherCase();
        for (const path of paths) cloud.put(path);
        expect(await pool.tasks[0].prepareData()).toMatchObject({
          includeSidecars: true,
          seriesTitle: 's'
        });
      }
    );
  });

  it('sends nothing to s/ when the series is back in S/ before it was listed', async () => {
    const cloud = new MemoryCloud(UNRELATED);
    await connect(cloud);
    await queueOfOtherCase();
    for (const path of FOLDER) cloud.put(path);
    const { listRoot } = active.provider!;
    let asked = 0;
    active.provider!.listRoot = async () => {
      if (++asked === 2) cloud.move('S', 's');
      const root = await listRoot!();
      if (asked === 2) cloud.move('s', 'S');
      return root;
    };
    await expect(pool.tasks[0].prepareData()).rejects.toThrow(NOW_S);
    expect(asked).toBe(3);
  });

  describe('when S/ is gone since the last listing', () => {
    /** `Vol 1` of `s`, under a list that still has the page folder in `S/`. */
    const listedBefore = async () => {
      const cloud = new MemoryCloud(UNRELATED);
      await connect(cloud);
      await queueOfOtherCase('Vol 2', 'Vol 1');
      for (const path of FOLDER) cloud.put(path);
      await pool.tasks[0].prepareData();
      expect(webdavCache.listing.getPageFolders('S')).toHaveLength(1);
      return cloud;
    };

    it('keeps the text and cover of the page folder, which is in s/ now', async () => {
      const cloud = await listedBefore();
      cloud.move('S', 's');
      const kept = FOLDER.map((path) => `s${path.slice(1)}`);
      const message = await cloud.keeps(kept, () => pool.tasks[1].prepareData());
      expect(message).toMatchObject({ includeSidecars: false, seriesTitle: 's' });
      expect(cloud.writes()).toEqual([]);
    });

    it.each([[[]], [['s/Vol 3.cbz']]])('sends all of it to s/, beside %j', async (paths) => {
      const cloud = await listedBefore();
      for (const path of FOLDER) cloud.remove(path);
      for (const path of paths) cloud.put(path);
      expect(await pool.tasks[1].prepareData()).toMatchObject({
        includeSidecars: true,
        seriesTitle: 's'
      });
    });
  });

  describe('when another library is opened while the root is asked', () => {
    // The first is the listing before it, the last the one after. A page folder without
    // cover and text would get them from here, and a library without it from the worker.
    describe.each([
      [1, ['s/Vol 1/001.jpg']],
      [1, UNRELATED],
      [2, ['s/Vol 1/001.jpg']],
      [2, UNRELATED],
      [3, ['s/Vol 1/001.jpg']],
      [3, UNRELATED]
    ])('for the time no. %i, and holds %j', (nth, next) => {
      it.each([
        ['another account', 'webdav:two', { signedOut: true, listed: false }],
        ['another account, listed by then', 'webdav:two', { signedOut: true, listed: true }],
        ['another account, without a sign-out', 'webdav:two', { signedOut: false, listed: true }],
        ['the same account', 'webdav:one', { signedOut: true, listed: false }],
        ['the same account, listed by then', 'webdav:one', { signedOut: true, listed: true }]
      ])('sends nothing to %s', async (_whom, account, { signedOut, listed }) => {
        const cloud = new MemoryCloud(UNRELATED);
        cloud.status.accountScope = 'webdav:one';
        await connect(cloud);
        await queueOfOtherCase();
        for (const path of FOLDER) cloud.put(path);
        const { listRoot } = active.provider!;
        let asked = 0;
        active.provider!.listRoot = async () => {
          const root = await listRoot!();
          if (++asked === nth) {
            if (signedOut) cacheManager.clearAll();
            cloud.status.accountScope = account;
            cloud.files.clear();
            for (const path of next) cloud.put(path, 'of the next');
            if (listed) await webdavCache.fetch();
          }
          return root;
        };
        await expect(pool.tasks[0].prepareData()).rejects.toThrow(
          /no longer signed in to WebDAV|Could not check the folder/
        );
        expect(asked).toBeGreaterThanOrEqual(nth);
        expect(cloud.writes()).toEqual([]);
      });
    });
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

    it('sends nothing when the session changed while it asked', async () => {
      const cloud = new MemoryCloud(['S/Vol 2.cbz']);
      await connect(cloud);
      later(31_000);
      const { listSeriesFolder } = active.provider!;
      active.provider!.listSeriesFolder = async (series) => {
        const listing = await listSeriesFolder!(series);
        cacheManager.clearAll();
        return listing;
      };
      await expect(workerMessage('Vol 1')).rejects.toThrow('Could not check the folder');
      expect(cloud.writes()).toEqual([]);
    });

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
