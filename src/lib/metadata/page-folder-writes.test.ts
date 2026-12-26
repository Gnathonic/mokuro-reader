/**
 * What `series.json` and `catalog.json` cost and when they are written in a
 * library that holds page folders: the real manager, writers, heal and
 * backfill, against a cloud in memory that writes down every request.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncProvider } from '#lib/util/sync/provider-interface.js';

const active = vi.hoisted(() => ({
  provider: null as SyncProvider | null,
  status: null as { set(value: unknown): void } | null
}));

vi.mock('$app/env', () => ({ browser: true }));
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

import { db } from '#lib/catalog/db.js';
import { cacheManager } from '#lib/util/sync/cache-manager.js';
import { webdavCache } from '#lib/util/sync/providers/webdav/webdav-cache.js';
import { unifiedCloudManager as manager } from '#lib/util/sync/unified-cloud-manager.js';
import { MemoryCloud } from '#lib/util/sync/__fixtures__/memory-cloud.js';
import {
  _resetListingRefreshForTests,
  _resetWriteSlotsForTests,
  cancelScheduledSeriesFileWrite,
  ensureFreshCloudListing,
  flushSeriesFileWrites,
  scheduleSeriesFileWrite,
  seriesFileWritesPending,
  settleSeriesFileWrites
} from './series-file-sync';
import {
  catalogFileWritePending,
  scheduleCatalogFileWrite,
  settleCatalogFileWrites
} from './catalog-file-sync';
import { backfillSeriesEntries } from './series-backfill';
import { getSeriesIndex } from './series-index';
import type { CatalogFile } from './catalog-file';
import type { SeriesFile, SeriesFileVolume } from './series-file';
import { updateSeriesMetadata } from './store';

const uuid = (n: number) => `aaaaaaaa-0000-4000-8000-00000000000${n}`;

const mokuro = (volume: string, n: number) =>
  JSON.stringify({
    version: '0.2.0',
    title: 'S',
    title_uuid: 'bbbbbbbb-0000-4000-8000-000000000001',
    volume,
    volume_uuid: uuid(n),
    pages: [{ version: '0.2.0', img_width: 1, img_height: 1, blocks: [], img_path: '001.jpg' }]
  });

const entry = (volume_title: string, n: number): SeriesFileVolume => ({
  volume_uuid: uuid(n),
  volume_title,
  mokuro_version: '0.2.0',
  page_count: 1,
  character_count: 5
});

/** S: an archive and a page folder. P: page folders only. A: archives only. */
const MIXED = {
  'S/Vol 1.cbz': '',
  'S/Vol 1.mokuro': mokuro('Vol 1', 1),
  'S/Vol 2.mokuro': mokuro('Vol 2', 2),
  'S/Vol 2/001.jpg': '',
  'P/Vol 1.mokuro': mokuro('Vol 1', 3),
  'P/Vol 1/001.jpg': '',
  'A/Vol 1.cbz': '',
  'A/Vol 1.mokuro': mokuro('Vol 1', 4)
};
const ARCHIVES_ONLY = Object.fromEntries(
  Object.entries(MIXED).filter(([path]) => /^(S\/Vol 1|A\/)/.test(path))
);

async function connect(cloud: MemoryCloud): Promise<MemoryCloud> {
  webdavCache.clear();
  active.provider = cloud.provider();
  active.status!.set({
    hasAnyAuthenticated: true,
    needsAttention: false,
    currentProviderType: cloud.type,
    providers: { [cloud.type]: active.provider.getStatus() }
  });
  cacheManager.registerCache(cloud.type, webdavCache);
  cacheManager.setActiveProvider(cloud.type);
  await cacheManager.fetchAll();
  cloud.calls = [];
  return cloud;
}

async function install(series: string, volume: string, n: number) {
  await db.volumes.put({
    volume_uuid: uuid(n),
    volume_title: volume,
    series_uuid: `series:${series}`,
    series_title: series,
    mokuro_version: '0.2.0',
    page_count: 1,
    character_count: 5,
    page_char_counts: [5]
  });
}

/** Everything a listing or an edit queued has run. */
async function settle() {
  do {
    await manager.whenListingWorkSettled();
    await settleSeriesFileWrites();
    await settleCatalogFileWrites();
  } while (manager.listingWorkPending() || seriesFileWritesPending() || catalogFileWritePending());
}

/** A whole listing, and all it leads to: indexes, reconcile, heal, writes. */
async function sync() {
  await manager.fetchAllCloudVolumes();
  await manager.whenListingWorkSettled();
  // The pass the listing started for a series, or, had it none, one now.
  await Promise.all(['S', 'P', 'A'].map(backfillSeriesEntries));
  await settle();
}

const read = <T>(cloud: MemoryCloud, path: string): T | undefined => {
  const file = cloud.files.get(path);
  return file ? (JSON.parse(file.body) as T) : undefined;
};
const titles = (cloud: MemoryCloud, series: string) =>
  read<SeriesFile>(cloud, `${series}/series.json`)?.volumes.map((v) => v.volume_title);
const catalogTitles = (cloud: MemoryCloud) =>
  read<CatalogFile>(cloud, 'catalog.json')?.series.map((s) => s.series_title);

beforeEach(() => {
  for (const level of ['log', 'debug', 'warn'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  _resetListingRefreshForTests();
  _resetWriteSlotsForTests();
});

afterEach(async () => {
  await settle();
  cacheManager.clearAll();
  active.provider = null;
  await Promise.all(db.tables.map((table) => table.clear()));
  vi.restoreAllMocks();
});

describe('one fact edit, both files', () => {
  async function edit(series: string) {
    await updateSeriesMetadata(series, { tag: 'edited' });
    scheduleSeriesFileWrite(series);
    scheduleCatalogFileWrite();
    await flushSeriesFileWrites();
    await settleCatalogFileWrites();
  }

  it('lists the root and that series, not the library', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    await install('S', 'Vol 1', 1);
    await edit('S');
    expect(cloud.listings()).toEqual(['listRoot', 'listSeriesFolder S']);
    expect(cloud.writes()).toEqual(['upload S/series.json', 'upload catalog.json']);
  });

  it('shares those answers between the edits of a burst', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    await edit('S');
    await edit('P');
    await edit('S');
    expect(cloud.listings()).toEqual(['listRoot', 'listSeriesFolder S', 'listSeriesFolder P']);
  });

  it('writes neither file when the listing cannot be refreshed', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    cloud.offline = true;
    await edit('S');
    expect(cloud.writes()).toEqual([]);
  });

  it('gives up on a listing that never answers', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    active.provider!.listRoot = () => new Promise(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const fresh = ensureFreshCloudListing(['S']);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(await fresh).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(cloud.writes()).toEqual([]);
  });

  it('lists an archive-only library as before', async () => {
    const cloud = await connect(new MemoryCloud(ARCHIVES_ONLY));
    await install('S', 'Vol 1', 1);
    await edit('S');
    expect(cloud.listings()).toEqual(['listLibrary']);
    expect(cloud.writes()).toEqual(['upload S/series.json', 'upload catalog.json']);
  });

  it('lists the root and that series of a Local Folder, archives only or not', async () => {
    const cloud = await connect(new MemoryCloud(ARCHIVES_ONLY, 'filesystem', 'Local Folder'));
    await install('S', 'Vol 1', 1);
    // Another device's since the last listing: the file is written for both volumes.
    cloud.put('S/Vol 2.cbz');
    await edit('S');
    expect(cloud.listings()).toEqual(['listRoot', 'listSeriesFolder S']);
    expect(cloud.writes()).toEqual(['upload S/series.json', 'upload catalog.json']);
    expect(manager.getCloudVolumesBySeries('S').map(({ path }) => path)).toContain('S/Vol 2.cbz');
  });
});

describe('series.json and page folders', () => {
  it('keeps and fills the entries of page-folder volumes when it is written', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    await install('S', 'Vol 1', 1);
    await install('S', 'Vol 2', 2);
    scheduleSeriesFileWrite('S');
    await flushSeriesFileWrites();
    expect(titles(cloud, 'S')).toEqual(['Vol 1', 'Vol 2']);
  });

  it('is written with the counts of a page folder that came along', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    await updateSeriesMetadata('S', { tag: 'edited' });
    scheduleSeriesFileWrite('S', {
      cloudMeasuredVolumes: [entry('Vol 1', 1), entry('Vol 2', 2)],
      fromCloudListing: true
    });
    await flushSeriesFileWrites();
    expect(cloud.listings()).toEqual([]);
    expect(titles(cloud, 'S')).toEqual(['Vol 1', 'Vol 2']);
  });

  it('is not healed for a page folder this device knows better', async () => {
    const unmeasured = { ...entry('Vol 2', 2), mokuro_version: '', page_count: 0 };
    const file = {
      version: 1,
      series_title: 'S',
      updated_at: '2026-01-01T00:00:00.000Z',
      volumes: [entry('Vol 1', 1), { ...unmeasured, character_count: 0 }]
    };
    const cloud = await connect(
      new MemoryCloud({ ...ARCHIVES_ONLY, ...MIXED, 'S/series.json': JSON.stringify(file) })
    );
    await install('S', 'Vol 2', 2);
    await sync();
    expect(cloud.writes().filter((call) => call.includes('S/'))).toEqual([]);
    // The same entry of an archive is healed.
    cloud.put('S/Vol 2.cbz');
    await sync();
    expect(cloud.writes().filter((call) => call.includes('S/'))).toEqual(['upload S/series.json']);
  });

  it('gives a series of page folders alone its entries before anything was opened', async () => {
    const published = {
      version: 1,
      series_title: 'P',
      updated_at: '2026-01-01T00:00:00.000Z',
      volumes: [entry('Vol 1', 3)]
    };
    await connect(new MemoryCloud({ ...MIXED, 'P/series.json': JSON.stringify(published) }));
    await sync();
    expect((await getSeriesIndex('p'))?.file.volumes.map((v) => v.volume_uuid)).toEqual([uuid(3)]);
  });
});

describe('beside a client that knows archives only', () => {
  /** What an app without page folders publishes: its prune knows `.cbz` titles only. */
  function oldClientWrites(cloud: MemoryCloud) {
    const archives = cloud.paths().filter((path) => path.endsWith('.cbz'));
    for (const path of cloud.paths().filter((p) => p.endsWith('/series.json'))) {
      const file = read<SeriesFile>(cloud, path)!;
      const folder = path.split('/')[0];
      const volumes = file.volumes.filter((v) =>
        archives.includes(`${folder}/${v.volume_title}.cbz`)
      );
      if (volumes.length === file.volumes.length) continue;
      cloud.put(path, JSON.stringify({ ...file, volumes }));
    }
    const catalog = read<CatalogFile>(cloud, 'catalog.json');
    if (!catalog) return;
    const series = catalog.series.filter((s) =>
      archives.some((path) => path.startsWith(`${s.series_title}/`))
    );
    if (series.length === catalog.series.length) return;
    cloud.put('catalog.json', JSON.stringify({ ...catalog, series }));
  }

  it('does not write what the other prunes back, for ever', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    await install('S', 'Vol 1', 1);
    await install('S', 'Vol 2', 2);
    await install('P', 'Vol 1', 3);
    for (const series of ['S', 'P', 'A']) {
      await updateSeriesMetadata(series, { tag: 'edited' });
      scheduleSeriesFileWrite(series);
    }
    scheduleCatalogFileWrite();
    await settle();
    // The archive of A, which this device never had, is measured from the cloud.
    await sync();
    expect(titles(cloud, 'A')).toEqual(['Vol 1']);
    expect(titles(cloud, 'S')).toEqual(['Vol 1', 'Vol 2']);
    expect(titles(cloud, 'P')).toEqual(['Vol 1']);
    expect(catalogTitles(cloud)).toEqual(['A', 'P', 'S']);

    for (let round = 0; round < 3; round++) {
      oldClientWrites(cloud);
      cloud.calls = [];
      await sync();
      expect(cloud.writes(), `round ${round}`).toEqual([]);
    }
    expect(titles(cloud, 'S')).toEqual(['Vol 1']);
    expect(catalogTitles(cloud)).toEqual(['A', 'S']);
  });

  it('still sends facts the catalog has an older copy of', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    await updateSeriesMetadata('P', { tag: 'first' });
    scheduleSeriesFileWrite('P');
    scheduleCatalogFileWrite();
    await settle();
    // An edit whose own write was dropped.
    await updateSeriesMetadata('P', { tag: 'second' });
    await cancelScheduledSeriesFileWrite('P');
    cloud.calls = [];
    // A new stamp: the listing shows the file as changed, so it is read again.
    cloud.put('catalog.json', cloud.files.get('catalog.json')!.body);
    await sync();
    expect(cloud.writes()).toEqual(['upload P/series.json', 'upload catalog.json']);
    expect(read<SeriesFile>(cloud, 'P/series.json')).toMatchObject({ tag: 'second' });
  });

  it('heals an entry of an archive as before', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    await install('S', 'Vol 1', 1);
    await install('S', 'Vol 2', 2);
    await updateSeriesMetadata('S', { tag: 'edited' });
    scheduleSeriesFileWrite('S');
    await settle();
    const file = read<SeriesFile>(cloud, 'S/series.json')!;
    cloud.put('S/series.json', JSON.stringify({ ...file, volumes: [] }));
    cloud.calls = [];
    await sync();
    expect(cloud.writes()).toContain('upload S/series.json');
    expect(titles(cloud, 'S')).toEqual(['Vol 1', 'Vol 2']);
  });
});
