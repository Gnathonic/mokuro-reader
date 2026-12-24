/**
 * Two volumes of one fold (`Vol 1` and `vol 1`) keep their files apart when this
 * device writes one of them: a new cover, a layer, a publish, a backup. The
 * Local Folder provider and its cache, the manager, the database, layer sync and
 * the backup queue are the real ones; the store is a fake directory tree.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';

vi.mock('$app/env', () => ({ browser: true }));
vi.mock('#lib/catalog/db.js', async () => {
  const { CatalogDexieV3 } =
    await vi.importActual<typeof import('#lib/catalog/db-v3.js')>('#lib/catalog/db-v3.js');
  return { db: new CatalogDexieV3('mokuro_v3_look_alike_test') };
});
vi.mock('#lib/util/sync/provider-manager.js', async () => {
  const { filesystemProvider } =
    await import('#lib/util/sync/providers/filesystem/filesystem-provider.js');
  return {
    providerManager: { getActiveProvider: () => filesystemProvider, updateStatus: vi.fn() }
  };
});
vi.mock('#lib/util/sync/cache-manager.js', async () => {
  const { filesystemCache } =
    await import('#lib/util/sync/providers/filesystem/filesystem-cache.js');
  return {
    cacheManager: {
      fetchAll: () => filesystemCache.fetch(),
      get: (path: string) => filesystemCache.get(path),
      getBySeries: (series: string) => filesystemCache.getBySeries(series),
      getAllFiles: () => filesystemCache.getAllFiles(),
      getCache: () => filesystemCache,
      revision: () => filesystemCache.revision(),
      registerCache: vi.fn(),
      allFiles: { subscribe: vi.fn() },
      isFetchingState: { subscribe: vi.fn() }
    }
  };
});
vi.mock('#lib/util/sync/unified-sync-service.js', () => ({
  unifiedSyncService: { isSyncing: { subscribe: vi.fn() }, syncProvider: vi.fn() }
}));
vi.mock('#lib/metadata/series-file-sync.js', () => ({
  reconcileMissingMetadataFiles: vi.fn(async () => {}),
  markListingFresh: vi.fn(),
  scheduleSeriesFileWrite: vi.fn(),
  cancelScheduledSeriesFileWrite: vi.fn(async () => {}),
  writeSeriesFile: vi.fn(async () => {})
}));
vi.mock('#lib/metadata/catalog-file-sync.js', () => ({
  scheduleCatalogFileWrite: vi.fn(),
  flushCatalogFileWrites: vi.fn(async () => {})
}));
vi.mock('#lib/metadata/series-index-sync.js', () => ({ refreshSeriesIndexes: vi.fn() }));
vi.mock('#lib/metadata/catalog-index-sync.js', () => ({ refreshCatalogIndex: vi.fn() }));
vi.mock('#lib/metadata/hole-patch.js', () => ({ resolveSyncedProgress: vi.fn() }));
vi.mock('#lib/util/sync/sidecar-backfill.js', () => ({
  sweepInstalledVolumesForSidecarBackfill: vi.fn(),
  noteOcrEdited: vi.fn()
}));
vi.mock('#lib/util/sync/cloud-spelling-adoption.js', () => ({
  adoptCloudSeriesSpellings: vi.fn(async () => [])
}));
vi.mock('#lib/catalog/server-ocr-queue.js', () => ({
  watchUploadedVolume: vi.fn(async () => {}),
  watchCloudUpload: vi.fn(async () => {})
}));
vi.mock('#lib/browser-ocr/migrate.js', () => ({ migrateLegacyBrowserOcr: vi.fn(async () => {}) }));
vi.mock('#lib/catalog/thumbnails.js', () => ({
  convertToWebP: async (file: File) => file,
  generateThumbnail: async (file: File) => ({ file, width: 10, height: 10 })
}));
vi.mock('#lib/catalog/thumbnail-cache.js', () => ({ thumbnailCache: { invalidate: vi.fn() } }));

const bridge = vi.hoisted(() => ({
  addProgress: vi.fn(),
  updateProgress: vi.fn(),
  removeProgress: vi.fn(),
  notify: vi.fn(),
  notifyError: vi.fn()
}));
vi.mock('#lib/util/backup-ui.js', () => ({ getBackupUiBridge: () => bridge }));
/** What happens while the worker compresses. */
const meanwhile = vi.hoisted(() => ({ run: async () => {} }));
/** The pool: the worker's answer for a compress-only task, one task after the other. */
vi.mock('#lib/util/file-processing-pool.js', () => {
  let last = Promise.resolve();
  return {
    getFileProcessingPool: async () => ({
      maxConcurrentWorkers: 4,
      addTask: (task: {
        id: string;
        prepareData(): Promise<{ volumeTitle: string }>;
        onComplete(data: unknown, release: () => void): Promise<void>;
      }) => {
        last = last.then(async () => {
          const { volumeTitle } = await task.prepareData();
          await meanwhile.run();
          await task.onComplete(
            {
              type: 'complete',
              data: new TextEncoder().encode(`archive of ${task.id}`),
              sidecars: {
                thumbnail: {
                  filename: `${volumeTitle}.webp`,
                  blob: new Blob([`cover of ${task.id}`])
                }
              }
            },
            () => {}
          );
        });
      }
    }),
    incrementPoolUsers: vi.fn(),
    decrementPoolUsers: vi.fn(),
    cancelPoolTasks: () => 0
  };
});

import type { VolumeMetadata } from '#lib/types/index.js';
import { db } from '#lib/catalog/db.js';
import { clearAllLayers, putLayerWithPages } from '#lib/catalog/layer-store.js';
import { publishCuratedLayer, syncLayersFromListing } from '#lib/metadata/layer-sync.js';
import {
  backupQueue,
  backupQueueSettled,
  queueSeriesVolumesForBackup,
  queueVolumeForBackup
} from '#lib/util/backup-queue.js';
import { updateVolumeCover } from '#lib/util/volume-editor.js';
import { filesystemCache } from './providers/filesystem/filesystem-cache';
import { filesystemProvider } from './providers/filesystem/filesystem-provider';
import { FakeDirHandle, readTree, seedFile } from './providers/filesystem/__tests__/fake-directory';

/** Two archives of one fold, `v`'s and `w`'s; every sidecar listed is `w`'s. */
const TWO = {
  'S/Vol 1.cbz': 'archive of v',
  'S/vol 1.cbz': 'archive of w',
  'S/vol 1.mokuro': '{"volume_uuid":"w"}'
};

let root: FakeDirHandle;
async function folder(files: Record<string, string>, caseInsensitive = false): Promise<void> {
  root = new FakeDirHandle('', caseInsensitive);
  for (const [path, content] of Object.entries(files)) await seedFile(root, path, content);
  (filesystemProvider as unknown as { rootHandle: unknown }).rootHandle = root;
  filesystemCache.clear();
  await filesystemCache.fetch();
}

const page = (text: string) => ({
  version: '0.2.1',
  img_width: 100,
  img_height: 100,
  img_path: 'p.png',
  blocks: [
    {
      box: [0, 0, 10, 10] as [number, number, number, number],
      vertical: true,
      font_size: 10,
      lines: [text]
    }
  ]
});

async function row(volume_uuid: string, volume_title: string, series_title = 'S') {
  const volume = {
    volume_uuid,
    series_uuid: series_title,
    series_title,
    volume_title,
    mokuro_version: '0.2.1',
    page_count: 1,
    character_count: 2,
    page_char_counts: [2]
  } as VolumeMetadata;
  await db.volumes.put(volume);
  await db.volume_ocr.put({ volume_uuid, pages: [page('あい')] });
  return volume;
}

async function layer(volume_uuid: string, layer_id: 'edit' | 'gcv') {
  await putLayerWithPages(db, {
    volume_uuid,
    layer_id,
    name: layer_id,
    kind: layer_id === 'edit' ? 'edit' : 'ocr',
    ...(layer_id === 'edit' ? {} : { engine: layer_id }),
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    pages: [page('うえ')]
  });
}

beforeEach(async () => {
  meanwhile.run = async () => {};
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.clearAllMocks();
  localStorage.clear();
  await Promise.all([db.volumes.clear(), db.volume_ocr.clear(), clearAllLayers(db)]);
});

describe('a file of `Vol 1` beside the archive `vol 1`', () => {
  it('a new cover is its own, never the other volume’s', async () => {
    await folder({ ...TWO, 'S/vol 1.webp': 'cover of w' });
    await row('v', 'Vol 1');
    await updateVolumeCover('v', new File(['cover of v'], 'x.webp', { type: 'image/webp' }));
    expect(await readTree(root)).toEqual({
      ...TWO,
      'S/vol 1.webp': 'cover of w',
      'S/Vol 1.webp': 'cover of v'
    });
    // And the listing says so at once.
    expect(filesystemCache.getAllFiles().map((f) => f.path)).toContain('S/Vol 1.webp');
    // A second one replaces the first.
    await updateVolumeCover('v', new File(['newer cover of v'], 'x.webp', { type: 'image/webp' }));
    expect(await readTree(root)).toMatchObject({
      'S/vol 1.webp': 'cover of w',
      'S/Vol 1.webp': 'newer cover of v'
    });
  });

  it.each(['edit', 'gcv'] as const)('a pushed `%s` layer is its own', async (id) => {
    const files = { ...TWO, [`S/vol 1.${id}.mokuro`]: `${id} of w` };
    await folder(files);
    await row('v', 'Vol 1');
    await layer('v', id);
    await syncLayersFromListing(new Map([['S', filesystemCache.getBySeries('S')]]), 'filesystem');
    const after = await readTree(root);
    expect(after).toMatchObject(files);
    expect(JSON.parse(after[`S/Vol 1.${id}.mokuro`])).toMatchObject({ volume_uuid: 'v' });
  });

  it('a published layer is its own', async () => {
    const files = { ...TWO, 'S/vol 1.curated.mokuro': 'curated of w' };
    await folder(files);
    await row('v', 'Vol 1');
    await layer('v', 'edit');
    vi.spyOn(filesystemProvider, 'getStatus').mockReturnValue({
      ...filesystemProvider.getStatus(),
      curatedPublish: 'all'
    });
    expect(await publishCuratedLayer('v')).toBe('published');
    const after = await readTree(root);
    expect(after).toMatchObject(files);
    expect(JSON.parse(after['S/Vol 1.curated.mokuro'])).toMatchObject({ volume_uuid: 'v' });
  });

  it('with one archive there, the listed spelling is still written over', async () => {
    await folder({ 'S/vol 1.cbz': 'archive of v', 'S/VOL 1.webp': 'old cover of v' });
    await row('v', 'Vol 1');
    await updateVolumeCover('v', new File(['cover of v'], 'x.webp', { type: 'image/webp' }));
    expect(await readTree(root)).toEqual({
      'S/vol 1.cbz': 'archive of v',
      'S/VOL 1.webp': 'cover of v'
    });
  });
});

// The second archive went over the first, and both read "Backed up".
describe('two volumes of one name backed up together', () => {
  it.each([
    ['`Vol 1` and `VOL 1`', false, ['S', 'Vol 1'], ['S', 'VOL 1'], {}, 'S/Vol 1'],
    ['`Vol 1` and `VOL 1`', true, ['S', 'Vol 1'], ['S', 'VOL 1'], {}, 'S/Vol 1'],
    ['`Straße 1` and `Strasse 1`', true, ['S', 'Straße 1'], ['S', 'Strasse 1'], {}, 'S/Straße 1'],
    [
      'in `S` and in `s`, no folder there yet',
      false,
      ['S', 'Vol 1'],
      ['s', 'Vol 1'],
      {},
      'S/Vol 1'
    ],
    [
      'beside a cover of a third spelling',
      false,
      ['S', 'Vol 1'],
      ['S', 'VOL 1'],
      { 'S/vol 1.webp': 'a loose cover' },
      'S/vol 1'
    ]
  ])(
    '%s (case-insensitive: %s): the first is, the second is refused',
    async (_name, caseInsensitive, first, second, files, at) => {
      await folder(files, caseInsensitive);
      const v = await row('v', first[1], first[0]);
      const w = await row('w', second[1], second[0]);
      expect(queueVolumeForBackup(v, filesystemProvider)).toBe('added');
      expect(queueVolumeForBackup(w, filesystemProvider)).toBe('refused');
      await backupQueueSettled();
      const { 'S/series.json': _index, ...volumes } = await readTree(root);
      expect(volumes).toEqual({
        [`${at}.cbz`]: 'archive of v',
        [`${at}.webp`]: 'cover of v'
      });
      expect(backupQueue.isVolumeInBackupQueue('w')).toBe(false);
      const notices = bridge.notify.mock.calls.map(([text]) => String(text));
      expect(notices.filter((text) => text.startsWith('Backed up'))).toHaveLength(1);
      expect(notices.filter((text) => text.includes('almost the same name'))).toHaveLength(1);
      expect(bridge.notifyError).not.toHaveBeenCalled();
    }
  );

  it.each(['S/vol 1.cbz', 's/VOL 1.cbz'])(
    '`%s`, listed only since it was queued, is not written over',
    async (path) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await folder({});
      meanwhile.run = async () => {
        await seedFile(root, path, 'archive of another device');
        await filesystemCache.fetch();
      };
      expect(queueVolumeForBackup(await row('v', 'Vol 1'), filesystemProvider)).toBe('added');
      await backupQueueSettled();
      expect(await readTree(root)).toEqual({ [path]: 'archive of another device' });
      expect(bridge.notifyError).toHaveBeenCalledWith(
        `Upload failed: Vol 1 — '${path}' is there now, under almost the same name. Rename one of them first`
      );
    }
  );

  it.each(['S/Vol 2.cbz', 's/Vol 2.cbz', 'S/vol 1.webp'])(
    'but `%s`, listed since, is no reason to stop',
    async (path) => {
      await folder({});
      meanwhile.run = async () => {
        await seedFile(root, path, 'of another device');
        await filesystemCache.fetch();
      };
      queueVolumeForBackup(await row('v', 'Vol 1'), filesystemProvider);
      await backupQueueSettled();
      expect(await readTree(root)).toMatchObject({
        [`${path[0]}/Vol 1.cbz`]: 'archive of v'
      });
      expect(bridge.notifyError).not.toHaveBeenCalled();
    }
  );

  it('two folders of one fold, both listed, are two places: both are backed up', async () => {
    await folder({ 'S/Vol 2.cbz': 'two', 's/Vol 2.cbz': 'two of s' });
    const rows = [await row('v', 'Vol 1', 'S'), await row('w', 'Vol 1', 's')];
    queueSeriesVolumesForBackup(rows, filesystemProvider);
    await backupQueueSettled();
    expect(await readTree(root)).toMatchObject({
      'S/Vol 1.cbz': 'archive of v',
      's/Vol 1.cbz': 'archive of w'
    });
  });
});
