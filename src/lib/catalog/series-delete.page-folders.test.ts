/**
 * What the series "Remove manga" flow says and does when the cloud holds page
 * folders of the series, through the real manager against a cloud in memory.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncProvider } from '#lib/util/sync/provider-interface.js';
import type { VolumeMetadata } from '#lib/types/index.js';

const active = vi.hoisted(() => ({
  provider: null as SyncProvider | null,
  status: null as { set(value: unknown): void } | null
}));
const promptConfirmation = vi.hoisted(() => vi.fn());
const showSnackbar = vi.hoisted(() => vi.fn());

vi.mock('#lib/util/modals.js', () => ({ promptConfirmation }));
vi.mock('#lib/util/snackbar.js', () => ({ showSnackbar }));
vi.mock('#lib/import/index.js', () => ({
  removeVolumeFiles: vi.fn(async () => {}),
  deleteVolumeCompletely: vi.fn(async () => {})
}));
vi.mock('#lib/settings/index.js', () => ({ deleteVolume: vi.fn() }));
vi.mock('#lib/util/sync/provider-manager.js', async () => {
  const { writable } = await import('svelte/store');
  const status = writable<unknown>({});
  active.status = status;
  return {
    providerManager: {
      getActiveProvider: () => active.provider,
      updateStatus: () => {},
      status
    }
  };
});
vi.mock('#lib/util/sync/providers/webdav/webdav-provider.js', () => ({
  webdavProvider: new Proxy({}, { get: (_target, key) => Reflect.get(active.provider ?? {}, key) })
}));
vi.mock('#lib/util/sync/unified-sync-service.js', () => ({
  unifiedSyncService: { isSyncing: { subscribe: vi.fn() }, syncProvider: vi.fn() }
}));
vi.mock('#lib/metadata/series-file-sync.js', () => ({
  scheduleSeriesFileWrite: vi.fn(),
  reconcileMissingMetadataFiles: vi.fn(async () => {}),
  markListingFresh: vi.fn()
}));
vi.mock('#lib/metadata/catalog-file-sync.js', () => ({ scheduleCatalogFileWrite: vi.fn() }));

import '#lib/util/sync/provider-manager.js';
import { cacheManager } from '#lib/util/sync/cache-manager.js';
import { webdavCache } from '#lib/util/sync/providers/webdav/webdav-cache.js';
import { MemoryCloud } from '#lib/util/sync/__fixtures__/memory-cloud.js';
import { deleteSeriesFromCloudByTitle, promptSeriesRemoval } from './series-delete';

const FOLDER_FILES = ['S/Vol 2.mokuro', 'S/Vol 2.webp', 'S/Vol 2/001.jpg', 'S/series.json'];
const LIBRARY = ['S/Vol 1.cbz', 'S/Vol 1.mokuro', ...FOLDER_FILES];

async function connect(cloud: MemoryCloud): Promise<MemoryCloud> {
  webdavCache.clear();
  active.provider = cloud.provider();
  active.status!.set({
    hasAnyAuthenticated: true,
    currentProviderType: 'webdav',
    providers: { webdav: active.provider.getStatus() }
  });
  cacheManager.registerCache('webdav', webdavCache);
  cacheManager.setActiveProvider('webdav');
  await cacheManager.fetchAll();
  cloud.calls = [];
  return cloud;
}

const volume = (n: number) =>
  ({
    volume_uuid: `v${n}`,
    series_uuid: 's',
    series_title: 'S',
    volume_title: `Vol ${n}`
  }) as VolumeMetadata;

/** The dialog that was raised: its question, and the label of the cloud box. */
const dialog = () => {
  const [question, confirm, , , cloudBox] = promptConfirmation.mock.calls.at(-1)!;
  return { question, confirm, cloudBox: cloudBox?.label };
};

beforeEach(() => {
  promptConfirmation.mockClear();
  showSnackbar.mockClear();
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});
afterEach(() => {
  cacheManager.clearAll();
  active.provider = null;
  vi.restoreAllMocks();
});

describe('removing a series that has page folders in the cloud', () => {
  it('says how many stay, and deletes only what is an archive', async () => {
    const cloud = await connect(new MemoryCloud([...LIBRARY, 'S/Vol 3.mokuro', 'S/Vol 3/001.jpg']));
    await promptSeriesRemoval([volume(1), volume(2)]);
    expect(dialog().question).toBe(
      'Remove this manga from this device? Stats, progress and covers are kept. ' +
        '2 volumes stored as page folders stay in WebDAV. Delete those there.'
    );
    expect(dialog().cloudBox).toBe('Also delete from WebDAV?');

    await cloud.keeps(FOLDER_FILES, () => dialog().confirm(false, true));
    expect(cloud.writes()).toEqual(['delete S/Vol 1.mokuro', 'delete S/Vol 1.cbz']);
    expect(showSnackbar).toHaveBeenLastCalledWith(
      'Deleted 1 volume(s) from WebDAV. 2 volumes stored as page folders stay in WebDAV. Delete those there.'
    );
  });

  it('offers no cloud delete when there is nothing but page folders', async () => {
    const cloud = await connect(new MemoryCloud(FOLDER_FILES));
    await promptSeriesRemoval([volume(2)]);
    expect(dialog().cloudBox).toBeUndefined();
    expect(dialog().question).toBe(
      'Remove this manga from this device? Stats, progress and covers are kept.'
    );
    // The series page's own menu item asks for the delete all the same.
    await cloud.keeps(FOLDER_FILES, () => deleteSeriesFromCloudByTitle('S', [volume(2)]));
    expect(cloud.writes()).toEqual([]);
    expect(showSnackbar).toHaveBeenLastCalledWith(
      '1 volume stored as a page folder stays in WebDAV. Delete it there.'
    );
  });

  it('deletes nothing when the folder cannot be checked, and says so', async () => {
    const cloud = await connect(new MemoryCloud(LIBRARY));
    cloud.offline = true;
    await cloud.keeps(LIBRARY, () => deleteSeriesFromCloudByTitle('S', [volume(1)]));
    expect(cloud.writes()).toEqual([]);
    expect(showSnackbar.mock.calls).toEqual([
      ['Could not check the folder in WebDAV. Nothing was deleted there.']
    ]);
  });

  it('deletes nothing when a volume is not there any more, says so, and then goes on', async () => {
    const cloud = await connect(new MemoryCloud([...LIBRARY, 'S/Vol 5.cbz']));
    cloud.remove('S/Vol 5.cbz');
    await cloud.keeps(cloud.paths(), () => deleteSeriesFromCloudByTitle('S', [volume(1)]));
    expect(showSnackbar.mock.calls).toEqual([
      [expect.stringMatching(/^'Vol 5' has changed in WebDAV .* Nothing was deleted there\./)]
    ]);
    await deleteSeriesFromCloudByTitle('S', [volume(1)]);
    expect(cloud.paths().filter((path) => path.endsWith('.cbz'))).toEqual([]);
  });

  describe('where a subfolder may hold other files', () => {
    const NOTES = ['S/Notes/readme.txt'];
    const STAYS = 'The series folder stays in WebDAV: a subfolder may hold other files.';

    it('says that the folder stays', async () => {
      const cloud = await connect(new MemoryCloud(['S/Vol 1.cbz', 'S/Vol 1.mokuro', ...NOTES]));
      await cloud.keeps(NOTES, () => deleteSeriesFromCloudByTitle('S', [volume(1)]));
      expect(cloud.writes()).toEqual(['delete S/Vol 1.mokuro', 'delete S/Vol 1.cbz']);
      expect(showSnackbar.mock.calls).toEqual([[`Deleted 1 volume(s) from WebDAV. ${STAYS}`]]);
    });

    it('says so after the page folders that stay', async () => {
      const cloud = await connect(new MemoryCloud([...LIBRARY, ...NOTES]));
      await cloud.keeps([...FOLDER_FILES, ...NOTES], () =>
        deleteSeriesFromCloudByTitle('S', [volume(1)])
      );
      expect(showSnackbar.mock.calls).toEqual([
        [
          'Deleted 1 volume(s) from WebDAV. ' +
            `1 volume stored as a page folder stays in WebDAV. Delete it there. ${STAYS}`
        ]
      ]);
    });

    it('says only that when there was no archive', async () => {
      const cloud = await connect(new MemoryCloud(['S/Vol 1.webp', ...NOTES]));
      await cloud.keeps(['S/Vol 1.webp', ...NOTES], () =>
        deleteSeriesFromCloudByTitle('S', [volume(1)])
      );
      expect(showSnackbar.mock.calls).toEqual([[STAYS]]);
    });
  });

  it('says nothing of page folders where there are none', async () => {
    const cloud = await connect(new MemoryCloud(['S/Vol 1.cbz', 'S/Vol 1.mokuro']));
    await promptSeriesRemoval([volume(1)]);
    expect(dialog().question).toBe(
      'Remove this manga from this device? Stats, progress and covers are kept.'
    );
    await dialog().confirm(false, true);
    expect(cloud.writes()).toEqual(['deleteSeriesFolder S']);
    expect(showSnackbar).toHaveBeenLastCalledWith('Deleted 1 volume(s) from WebDAV');
  });
});
