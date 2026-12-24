/**
 * A delete whose files do not all go (`docs/agents/cloud-sync.md`, "A delete"): the
 * archive stays until nothing else of its volume is left, for by the archive the next
 * try finds the rest. On a real listing cache and a cloud in memory.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudFileMetadata, SyncProvider } from './provider-interface';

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
vi.mock('#lib/metadata/series-file-sync.js', () => ({
  scheduleSeriesFileWrite: vi.fn(),
  reconcileMissingMetadataFiles: vi.fn(async () => {}),
  markListingFresh: vi.fn()
}));
vi.mock('#lib/metadata/catalog-file-sync.js', () => ({ scheduleCatalogFileWrite: vi.fn() }));

import { db } from '#lib/catalog/db.js';
import { deleteErrorMessage } from '#lib/util/page-folder-controls.js';
import { cacheManager } from './cache-manager';
import { ProviderError } from './provider-interface';
import { webdavCache } from './providers/webdav/webdav-cache';
import { unifiedCloudManager as manager } from './unified-cloud-manager';
import { MemoryCloud } from './__fixtures__/memory-cloud';

const UUID = 'aaaaaaaa-0000-4000-8000-000000000001';
const LAYER = 'S/Vol 1.gcv.mokuro';
const VOL_1 = ['S/Vol 1.cbz', 'S/Vol 1.mokuro', 'S/Vol 1.webp', LAYER];
const OTHER = ['S/Vol 2.cbz', 'S/Vol 2.mokuro', 'S/Vol 2.gcv.mokuro'];
/** A page folder: with it the series loses its archives one by one. */
const FOLDER = ['S/Vol 9/001.jpg', 'S/Vol 9.mokuro'];

const locked = () => new ProviderError('423 Locked', 'webdav', 'DELETE_FAILED', false, true);
const denied = () => new ProviderError('refused', 'webdav', 'PERMISSION_DENIED');
const missing = () => new ProviderError('File not found', 'webdav', 'NOT_FOUND');

let cloud: MemoryCloud;
/** What the store answers to a delete of these files, instead of doing it. */
let answers: Record<string, () => Error>;

/** Connect a store that keeps its series folders, and list it once. */
async function connect(paths: string[]) {
  cloud = new MemoryCloud(paths);
  const provider = cloud.provider();
  const remove = provider.deleteFile.bind(provider);
  provider.deleteFile = async (file: CloudFileMetadata) => {
    if (answers[file.path]) {
      cloud.calls.push(`refused ${file.path}`);
      throw answers[file.path]();
    }
    return remove(file);
  };
  provider.deleteSeriesFolder = async () => {
    throw new ProviderError('no', 'webdav', 'FOLDER_DELETE_REFUSED');
  };
  active.provider = provider;
  cacheManager.registerCache('webdav', webdavCache);
  cacheManager.setActiveProvider('webdav');
  await cacheManager.fetchAll();
  cloud.calls = [];
}

/** mokuro-bunko over WebDAV: an archive takes its sidecars with it, but not `spares`. */
async function connectBunko(paths: string[], ...spares: string[]) {
  await connect(paths);
  cloud.status = { serverCompilesMetadata: true, editLayerSync: 'push' };
  const provider = active.provider!;
  const remove = provider.deleteFile.bind(provider);
  provider.deleteFile = async (file: CloudFileMetadata) => {
    await remove(file);
    if (!file.path.endsWith('.cbz')) return;
    const stem = file.path.slice(0, -3);
    for (const path of cloud.paths()) {
      if (path.startsWith(stem) && !spares.includes(path)) cloud.remove(path);
    }
  };
}

/** A volume of this device, with synced layer rows that vouch for `layers`. */
async function install(volume_title: string, volume_uuid: string, ...layers: string[]) {
  const at = '2026-01-01T00:00:00.000Z';
  await db.volumes.put({
    volume_uuid,
    volume_title,
    series_uuid: 's',
    series_title: 'S',
    mokuro_version: '0.2.0',
    page_count: 1,
    character_count: 1,
    page_char_counts: [1]
  });
  for (const layer_id of layers) {
    await db.volume_ocr_layers.put({
      volume_uuid,
      layer_id,
      name: layer_id,
      kind: 'ocr',
      created_at: at,
      updated_at: at,
      cloud: { provider: 'webdav', synced_at: at }
    } as never);
  }
}

const deleteVolume = () => manager.deleteManagedVolume('S', 'Vol 1', UUID);
/** What the user reads when `run` fails. */
const said = (run: () => Promise<unknown>) =>
  run().then(
    () => 'no error',
    (error) => deleteErrorMessage(error, 'Failed to delete')
  );

beforeEach(async () => {
  for (const level of ['log', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  answers = {};
  await install('Vol 1', UUID, 'gcv');
});

afterEach(async () => {
  cacheManager.clearAll();
  webdavCache.clear();
  active.provider = null;
  localStorage.clear();
  await Promise.all(db.tables.map((table) => table.clear()));
  vi.restoreAllMocks();
});

describe('a volume with a sidecar that will not go', () => {
  it.each(VOL_1.slice(1))('%s: the archive stays, and the next try takes both', async (path) => {
    await connect([...VOL_1, ...OTHER]);
    answers[path] = locked;
    const name = path.slice(2);
    expect(await said(deleteVolume)).toBe(
      `'${name}' could not be deleted in WebDAV, so the archive stays there too. ` +
        `Try again, or delete the volume in WebDAV itself.`
    );
    expect(cloud.paths()).toEqual(expect.arrayContaining(['S/Vol 1.cbz', path]));
    expect(manager.existsInCloud('S', 'Vol 1')).toBe(true);

    answers = {};
    await deleteVolume();
    expect(cloud.paths()).toEqual([...OTHER].sort());
  });

  it('loses its main last: that tells whose the files are at the next try', async () => {
    // Renamed here to another case, which its store ignores, beside a volume that folds alike.
    await install('VOL 1', UUID, 'gcv');
    await install('vol 1', 'other');
    await connect(VOL_1);
    cloud.put('S/Vol 1.mokuro', JSON.stringify({ volume_uuid: UUID, pages: [] }));
    await cacheManager.fetchAll();
    answers[LAYER] = locked;
    const run = () => manager.deleteManagedVolume('S', 'VOL 1', UUID);
    await expect(run()).rejects.toThrow(/archive stays/);
    expect(cloud.paths()).toContain('S/Vol 1.mokuro');

    answers = {};
    expect(await run()).toBeGreaterThan(0);
    expect(cloud.paths()).toEqual([]);
  });

  it('says so when it is the archive that will not go', async () => {
    await connect(VOL_1);
    answers['S/Vol 1.cbz'] = locked;
    expect(await said(deleteVolume)).toBe(
      `'Vol 1.cbz' could not be deleted in WebDAV. Try again, or delete it in WebDAV itself.`
    );
    answers = {};
    await deleteVolume();
    expect(cloud.paths()).toEqual([]);
  });

  it('takes a permanent refusal of another store for what it is', async () => {
    await connect(VOL_1);
    answers[LAYER] = denied;
    expect(await said(deleteVolume)).toMatch(
      /^'Vol 1\.gcv\.mokuro' .* the archive stays there too/
    );
    expect(cloud.paths()).toContain('S/Vol 1.cbz');
  });

  it('is none when the sidecar is gone already', async () => {
    await connect(VOL_1);
    cloud.remove(LAYER);
    answers[LAYER] = missing;
    await deleteVolume();
    expect(cloud.paths()).toEqual([]);
    expect(manager.getCloudVolumesBySeries('S')).toEqual([]);
  });

  it('without an archive: the rest is still found', async () => {
    await connect(VOL_1.slice(1));
    answers[LAYER] = locked;
    expect(await said(deleteVolume)).toBe(
      `'Vol 1.gcv.mokuro' could not be deleted in WebDAV. Try again, or delete it in WebDAV itself.`
    );
    answers = {};
    await deleteVolume();
    expect(cloud.paths()).toEqual([]);
  });

  it('two archives of one name: both stay', async () => {
    await connect([...VOL_1, 'S/Vol 1.CBZ']);
    answers[LAYER] = locked;
    await expect(deleteVolume()).rejects.toThrow(/archive stays/);
    expect(cloud.paths()).toEqual(expect.arrayContaining(['S/Vol 1.CBZ', 'S/Vol 1.cbz', LAYER]));
    answers = {};
    await deleteVolume();
    expect(cloud.paths()).toEqual([]);
  });

  it('beside a page folder: that is not touched', async () => {
    await connect([...VOL_1, ...FOLDER]);
    answers[LAYER] = locked;
    await cloud.keeps(FOLDER, () => said(deleteVolume));
    answers = {};
    await cloud.keeps(FOLDER, deleteVolume);
    expect(cloud.paths()).toEqual([...FOLDER].sort());
  });
});

describe('a sidecar that a mokuro-bunko refuses this account', () => {
  it('does not hold the archive, which takes it along', async () => {
    await connectBunko([...VOL_1, ...OTHER]);
    answers[LAYER] = denied;
    await expect(deleteVolume()).resolves.toBe(4);
    expect(cloud.paths()).toEqual([...OTHER].sort());
    expect(manager.getCloudVolumesBySeries('S').map(({ path }) => path)).not.toContain(LAYER);
  });

  it('is named when the server leaves it', async () => {
    await connectBunko(VOL_1, LAYER);
    answers[LAYER] = denied;
    expect(await said(deleteVolume)).toBe(
      `The archive was deleted in WebDAV, but 'Vol 1.gcv.mokuro' is still there. ` +
        `Delete it in WebDAV itself.`
    );
    expect(cloud.paths()).toEqual([LAYER]);
  });

  it('holds the archive while it is only busy', async () => {
    await connectBunko(VOL_1);
    answers[LAYER] = locked;
    await expect(deleteVolume()).rejects.toThrow(/archive stays/);
    expect(cloud.paths()).toContain('S/Vol 1.cbz');
  });

  it('the archive refused too: it stays, and the user reads that', async () => {
    await connectBunko(VOL_1);
    for (const path of VOL_1) answers[path] = denied;
    expect(await said(deleteVolume)).toMatch(/^'Vol 1\.cbz' could not be deleted in WebDAV\./);
    expect(cloud.paths()).toEqual([...VOL_1].sort());
  });

  it('a marker of a Bunko that works on a plain server changes nothing', async () => {
    await connect(VOL_1);
    cloud.status = { serverCompilesMetadata: true };
    answers[LAYER] = denied;
    await expect(deleteVolume()).rejects.toThrow(/archive stays/);
    expect(cloud.paths()).toContain('S/Vol 1.cbz');
  });

  it.each([
    ['whose folder it refuses', []],
    ['beside a page folder', FOLDER]
  ])('does not hold it in the delete of a series %s', async (_what, beside) => {
    await connectBunko([...VOL_1, ...OTHER, ...beside]);
    answers[LAYER] = denied;
    expect(await manager.deleteSeriesFolder('S')).toMatchObject({ succeeded: 2, failed: 0 });
    expect(cloud.paths()).toEqual([...beside].sort());
  });
});

describe.each([
  ['whose folder the store keeps', []],
  ['beside a page folder', FOLDER]
])('a series %s, and a sidecar that will not go', (_what, beside) => {
  it.each(['S/Vol 1.mokuro', 'S/Vol 1.webp', LAYER, 'S/vol 1.mokuro'])(
    '%s: its volume is counted once and stays, the others go, and the next try takes it',
    async (path) => {
      const files = path === 'S/vol 1.mokuro' ? ['S/Vol 1.cbz', path] : VOL_1;
      await connect([...files, ...OTHER, ...beside]);
      answers[path] = locked;
      expect(await manager.deleteSeriesFolder('S')).toMatchObject({ succeeded: 1, failed: 1 });
      expect(cloud.paths()).toEqual(expect.arrayContaining(['S/Vol 1.cbz', path]));
      expect(cloud.paths()).not.toContain('S/Vol 2.cbz');
      expect(manager.existsInCloud('S', 'Vol 1')).toBe(true);

      answers = {};
      expect(await manager.deleteSeriesFolder('S')).toMatchObject({ succeeded: 1, failed: 0 });
      expect(cloud.paths()).toEqual([...beside].sort());
    }
  );

  it('that is gone already: no failure', async () => {
    await connect([...VOL_1, ...beside]);
    answers[LAYER] = missing;
    expect(await manager.deleteSeriesFolder('S')).toMatchObject({ succeeded: 1, failed: 0 });
    expect(cloud.paths()).not.toContain('S/Vol 1.cbz');
  });

  it('two archives of one name: both stay, and both are counted', async () => {
    await connect([...VOL_1, 'S/Vol 1.CBZ', ...beside]);
    answers[LAYER] = locked;
    expect(await manager.deleteSeriesFolder('S')).toMatchObject({ succeeded: 0, failed: 2 });
    answers = {};
    expect(await manager.deleteSeriesFolder('S')).toMatchObject({ succeeded: 2, failed: 0 });
    expect(cloud.paths()).toEqual([...beside].sort());
  });

  it('of an archive in a subfolder: that one stays too', async () => {
    const LOWER = ['S/Extras/a.cbz', 'S/Extras/a.mokuro', 'S/Extras/a.gcv.mokuro'];
    await connect([...LOWER, ...OTHER, ...beside]);
    answers['S/Extras/a.gcv.mokuro'] = locked;
    expect(await manager.deleteSeriesFolder('S')).toMatchObject({ succeeded: 1, failed: 1 });
    expect(cloud.paths()).toContain('S/Extras/a.cbz');
    answers = {};
    await manager.deleteSeriesFolder('S');
    expect(cloud.paths()).toEqual([...beside].sort());
  });

  it('a sign-in to another account stops it at once', async () => {
    await connect([...VOL_1, ...OTHER, ...beside]);
    cloud.status = { accountScope: 'webdav:https://one.example.com' };
    answers[LAYER] = () => {
      cloud.status = { accountScope: 'webdav:https://two.example.com' };
      return locked();
    };
    await expect(manager.deleteSeriesFolder('S')).rejects.toThrow(/no longer signed in/);
    expect(cloud.writes()).toEqual([`refused ${LAYER}`]);
  });
});
