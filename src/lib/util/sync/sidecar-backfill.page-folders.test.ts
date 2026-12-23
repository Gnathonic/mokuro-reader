/**
 * The sidecar backfill in a library with page folders: it fills the gaps of
 * archives as ever, writes nothing beside a page folder alone, and replaces no
 * sidecar that a page folder uses.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SyncProvider } from './provider-interface';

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
vi.mock('#lib/metadata/series-backfill.js', () => ({
  hasWritableNonServerProvider: () => true,
  backfillSeriesEntries: vi.fn(async () => {}),
  backfillNewlyLinkedSeries: vi.fn(async () => {})
}));
vi.mock('#lib/util/download-queue.js', async () => {
  const { writable } = await import('svelte/store');
  return { downloadQueue: writable([]) };
});

import { db } from '#lib/catalog/db.js';
import { cacheManager } from './cache-manager';
import { webdavCache } from './providers/webdav/webdav-cache';
import {
  _drainForTests,
  _resetSidecarBackfillForTests,
  queueSidecarBackfillForVolume,
  sweepInstalledVolumesForSidecarBackfill
} from './sidecar-backfill';
import { MemoryCloud } from './__fixtures__/memory-cloud';

async function connect(cloud: MemoryCloud): Promise<MemoryCloud> {
  webdavCache.clear();
  active.provider = cloud.provider();
  cacheManager.registerCache('webdav', webdavCache);
  cacheManager.setActiveProvider('webdav');
  await cacheManager.fetchAll();
  cloud.calls = [];
  return cloud;
}

async function install(volume_title: string) {
  await db.volumes.put({
    volume_uuid: volume_title,
    volume_title,
    series_uuid: 's',
    series_title: 'S',
    mokuro_version: '0.2.0',
    page_count: 1,
    character_count: 1,
    page_char_counts: [1],
    thumbnail: new File(['x'], 'cover.webp', { type: 'image/webp' })
  });
  await db.volume_ocr.put({
    volume_uuid: volume_title,
    pages: [{ version: '0.2.0', img_width: 1, img_height: 1, blocks: [], img_path: '001.jpg' }]
  });
}

beforeEach(() => {
  _resetSidecarBackfillForTests();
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

const KEPT = ['S/Vol 2', 'S/Vol 3', 'S/Vol 3.jpg', 'S/Vol 1.5', 'S/Vol 1.5.mokuro'];
const LIBRARY = [
  'S/Vol 1.cbz',
  'S/Vol 1.5.mokuro',
  'S/Vol 1.5/001.jpg',
  'S/Vol 2/001.jpg',
  'S/Vol 3.cbz',
  'S/Vol 3.jpg',
  'S/Vol 3/001.jpg'
];
const VOLUMES = ['Vol 1', 'Vol 1.5', 'Vol 2', 'Vol 3'];

it.each([
  ['a listing', () => sweepInstalledVolumesForSidecarBackfill()],
  ['a download', async () => VOLUMES.forEach(queueSidecarBackfillForVolume)]
])('after %s: the missing files of archives, and nothing else', async (_name, trigger) => {
  const cloud = await connect(new MemoryCloud(LIBRARY));
  for (const volume of VOLUMES) await install(volume);
  await cloud.keeps(KEPT, async () => {
    await trigger();
    await _drainForTests();
  });
  // Vol 3 has a cover, as a .jpg: a .webp would hide it from the page folder.
  expect(cloud.calls.sort()).toEqual([
    'upload S/Vol 1.mokuro',
    'upload S/Vol 1.webp',
    'upload S/Vol 3.mokuro'
  ]);
});
