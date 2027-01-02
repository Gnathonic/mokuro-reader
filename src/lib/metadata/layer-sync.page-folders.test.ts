/**
 * OCR layers beside page folders, on a real listing cache and a cloud in
 * memory: who may take them, and that none is pushed for a page folder alone
 * or ever deleted from under one.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncProvider } from '#lib/util/sync/provider-interface.js';
import type { Page, VolumeMetadata } from '#lib/types/index.js';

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
vi.mock('#lib/util/sync/sidecar-backfill.js', () => ({ noteOcrEdited: vi.fn() }));

import { db } from '#lib/catalog/db.js';
import { getLayerWithPages, putLayerWithPages } from '#lib/catalog/layer-store.js';
import { cacheManager } from '#lib/util/sync/cache-manager.js';
import { webdavCache } from '#lib/util/sync/providers/webdav/webdav-cache.js';
import { MemoryCloud } from '#lib/util/sync/__fixtures__/memory-cloud.js';
import {
  deleteCloudLayerFile,
  listingFromCache,
  publishCuratedLayer,
  pullLayersForVolume,
  syncLayersFromListing
} from './layer-sync';

const SCOPE = 'webdav:example.test:reader';
const page = (text: string): Page => ({
  version: '0.2.1',
  img_width: 100,
  img_height: 100,
  img_path: '001.jpg',
  blocks: [{ box: [0, 0, 10, 10], vertical: true, font_size: 10, lines: [text] }]
});
const mokuro = (text: string) =>
  JSON.stringify({
    version: '0.2.1',
    title: 'S',
    title_uuid: 's1',
    volume: 'Vol',
    volume_uuid: 'v',
    pages: [{ ...page(text), cumulativeChars: 2 }],
    chars: 2
  });

/** Vol 1: archive. Vol 2: archive and page folder. Vol 3: page folder alone. */
const LIBRARY = {
  'S/Vol 1.cbz': '',
  'S/Vol 1.mokuro': mokuro('一'),
  'S/Vol 1.gcv.mokuro': mokuro('一一'),
  'S/Vol 2.cbz': '',
  'S/Vol 2.mokuro': mokuro('二'),
  'S/Vol 2.gcv.mokuro': mokuro('二二'),
  'S/Vol 2/001.jpg': '',
  'S/Vol 3.mokuro': mokuro('三'),
  'S/Vol 3.gcv.mokuro': mokuro('三三'),
  'S/Vol 3/001.jpg': ''
};

async function connect(cloud: MemoryCloud): Promise<MemoryCloud> {
  webdavCache.clear();
  cloud.status = { accountScope: SCOPE, ...cloud.status };
  active.provider = cloud.provider();
  cacheManager.registerCache('webdav', webdavCache);
  cacheManager.setActiveProvider('webdav');
  await cacheManager.fetchAll();
  cloud.calls = [];
  return cloud;
}

/** Vol `n` of S on this device: installed, or a row whose pages are in the cloud. */
async function seed(n: number, row: Partial<VolumeMetadata> = {}) {
  const volume_uuid = `v${n}`;
  await db.volumes.put({
    volume_uuid,
    series_uuid: 's1',
    series_title: 'S',
    volume_title: `Vol ${n}`,
    mokuro_version: '0.2.1',
    page_count: 1,
    character_count: 2,
    page_char_counts: [2],
    ...row
  });
  await db.volume_ocr.put({ volume_uuid, pages: [page('あい')] });
}
const streamed = (n: number): Partial<VolumeMetadata> => ({
  metadata_only: true,
  stream: { account_scope: SCOPE, provider: 'webdav', path: `S/Vol ${n}` }
});

const putLayer = (n: number, layer_id: string, text = 'なお') =>
  putLayerWithPages(db, {
    volume_uuid: `v${n}`,
    layer_id,
    name: layer_id,
    kind: 'edit',
    created_at: '2026-12-01T09:00:00.000Z',
    updated_at: '2026-12-01T09:00:00.000Z',
    pages: [page(text)]
  });
const sync = () => syncLayersFromListing(listingFromCache('webdav'), 'webdav');
const textOf = async (n: number, id: string) =>
  (await getLayerWithPages(db, `v${n}`, id))?.pages[0].blocks[0].lines[0];

beforeEach(() => {
  localStorage.clear();
  for (const level of ['log', 'debug', 'warn'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

afterEach(async () => {
  cacheManager.clearAll();
  active.provider = null;
  await Promise.all(db.tables.map((table) => table.clear()));
  vi.restoreAllMocks();
});

describe('layers taken from beside a page folder', () => {
  it('reach the volume once it is installed, with the name of the folder as stem', async () => {
    await connect(new MemoryCloud(LIBRARY));
    await seed(3);
    expect(await pullLayersForVolume('v3', 'webdav')).toBe(1);
    expect(await textOf(3, 'gcv')).toBe('三三');
  });

  it('reach every installed volume of a listing, each its own', async () => {
    const cloud = await connect(new MemoryCloud(LIBRARY));
    for (const n of [1, 2, 3]) await seed(n);
    await sync();
    expect(await Promise.all([1, 2, 3].map((n) => textOf(n, 'gcv')))).toEqual([
      '一一',
      '二二',
      '三三'
    ]);
    expect(cloud.writes()).toEqual([]);
  });

  it('are left alone while the volume is only streamed', async () => {
    const cloud = await connect(new MemoryCloud(LIBRARY));
    await seed(2, streamed(2));
    await seed(3, streamed(3));
    await sync();
    expect(await pullLayersForVolume('v2', 'webdav')).toBe(0);
    expect(await pullLayersForVolume('v3', 'webdav')).toBe(0);
    expect(cloud.calls).toEqual([]);
  });

  it('are left alone when only a row of an index stands for the volume', async () => {
    const cloud = await connect(new MemoryCloud(LIBRARY));
    await seed(3, { metadata_only: true });
    await sync();
    expect(cloud.calls).toEqual([]);
  });

  it('reads the text of the page folder Vol 1.5 as no layer of Vol 1', async () => {
    const cloud = await connect(
      new MemoryCloud({ ...LIBRARY, 'S/Vol 1.5.mokuro': mokuro('五'), 'S/Vol 1.5/001.jpg': '' })
    );
    await seed(1);
    await sync();
    expect(cloud.calls).toEqual(['download S/Vol 1.gcv.mokuro']);
  });
});

describe('layers of this device beside a page folder', () => {
  it('are pushed for an archive, and never for a page folder alone', async () => {
    const cloud = await connect(new MemoryCloud(LIBRARY));
    for (const n of [1, 2, 3]) {
      await seed(n);
      await putLayer(n, 'fix');
    }
    await sync();
    expect(cloud.writes().sort()).toEqual([
      'upload S/Vol 1.fix.mokuro',
      'upload S/Vol 2.fix.mokuro'
    ]);
  });

  it('never land on the text of a page folder', async () => {
    const cloud = await connect(
      new MemoryCloud({ ...LIBRARY, 'S/Vol 1.5.mokuro': mokuro('五'), 'S/Vol 1.5/001.jpg': '' })
    );
    await seed(1);
    await putLayer(1, '5');
    await cloud.keeps(['S/Vol 1.5', 'S/Vol 1.5.mokuro'], sync);
    expect(cloud.writes()).toEqual([]);
  });

  it('are not published for a page folder alone', async () => {
    const cloud = new MemoryCloud(LIBRARY);
    cloud.status = { curatedPublish: 'all' };
    await connect(cloud);
    for (const n of [2, 3]) {
      await seed(n);
      await putLayer(n, 'edit');
    }
    expect(await publishCuratedLayer('v3')).toBe('failed');
    expect(await publishCuratedLayer('v2')).toBe('published');
    expect(cloud.writes()).toEqual(['upload S/Vol 2.curated.mokuro']);
  });
});

describe('a layer deleted on this device', () => {
  it('stays in the cloud when a page folder uses it, and does not come back', async () => {
    const cloud = await connect(new MemoryCloud(LIBRARY));
    for (const n of [2, 3]) {
      await seed(n);
      expect(await pullLayersForVolume(`v${n}`, 'webdav')).toBe(1);
      const layer = `S/Vol ${n}.gcv.mokuro`;
      await cloud.keeps([layer, `S/Vol ${n}`], async () => {
        expect(await deleteCloudLayerFile(`v${n}`, 'gcv')).toBe('kept-shared');
        await db.volume_ocr_layers.clear();
        await sync();
      });
      expect(await getLayerWithPages(db, `v${n}`, 'gcv')).toBeUndefined();
      expect(cloud.calls).toEqual([]);
    }
  });

  it.each([
    ['with a layer', { 's/Vol 2.cbz': '', 's/Vol 2.other.mokuro': mokuro('他') }],
    ['without one', { 's/Vol 2.cbz': '' }]
  ])('nor when a folder of the same name, %s, does not list it', async (_what, twin) => {
    for (const library of [
      { ...LIBRARY, ...twin },
      { ...twin, ...LIBRARY }
    ]) {
      const cloud = await connect(new MemoryCloud(library));
      await seed(2);
      await pullLayersForVolume('v2', 'webdav');
      expect(await textOf(2, 'gcv')).toBe('二二');
      expect(await deleteCloudLayerFile('v2', 'gcv')).toBe('kept-shared');
      await db.volume_ocr_layers.clear();
      await sync();
      await sync();
      expect(await getLayerWithPages(db, 'v2', 'gcv')).toBeUndefined();

      // Gone from every folder: nothing is left to come back, and the note goes.
      cloud.remove('S/Vol 2.gcv.mokuro');
      await cacheManager.fetchAll();
      await sync();
      expect(localStorage.getItem('layer-sync:pending-deletes')).toBeNull();
      await db.volume_ocr_layers.clear();
    }
  });

  it('leaves the cloud as before when its volume is an archive alone', async () => {
    const cloud = await connect(new MemoryCloud(LIBRARY));
    await seed(1);
    await pullLayersForVolume('v1', 'webdav');
    expect(await deleteCloudLayerFile('v1', 'gcv')).toBe('gone');
    expect(cloud.writes()).toEqual(['delete S/Vol 1.gcv.mokuro']);
  });

  it('is not tidied away as the .gz of a layer that a page folder uses', async () => {
    const cloud = await connect(
      new MemoryCloud({ ...LIBRARY, 'S/Vol 2.fix.mokuro.gz': mokuro('古') })
    );
    await seed(2);
    await putLayer(2, 'fix');
    await cloud.keeps(['S/Vol 2.fix.mokuro.gz', 'S/Vol 2'], async () => {
      await sync();
      await sync();
    });
  });
});
