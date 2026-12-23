/**
 * Every row of section 7 of the streaming design that the cloud manager
 * answers for, on a real listing cache and a cloud in memory. `cloud.keeps`
 * is the point of most of them: no provider call names the page folder, a page
 * of it, a sidecar it uses, or a folder it lies in.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudCache } from './cloud-cache-interface';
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
vi.mock('#lib/util/sync/providers/filesystem/filesystem-provider.js', () => ({
  filesystemProvider: new Proxy(
    {},
    { get: (_target, key) => Reflect.get(active.provider ?? {}, key) }
  )
}));
vi.mock('#lib/util/sync/unified-sync-service.js', () => ({
  unifiedSyncService: { isSyncing: { subscribe: vi.fn() }, syncProvider: vi.fn() }
}));
const scheduleSeriesFileWrite = vi.fn();
const scheduleCatalogFileWrite = vi.fn();
vi.mock('#lib/metadata/series-file-sync.js', () => ({
  scheduleSeriesFileWrite: (title: string) => scheduleSeriesFileWrite(title),
  reconcileMissingMetadataFiles: vi.fn(async () => {}),
  markListingFresh: vi.fn()
}));
vi.mock('#lib/metadata/catalog-file-sync.js', () => ({
  scheduleCatalogFileWrite: () => scheduleCatalogFileWrite()
}));

import { db } from '#lib/catalog/db.js';
import { getSeriesIndex, putSeriesIndex } from '#lib/metadata/series-index.js';
import { normalizeSeriesKey } from '#lib/metadata/series-key.js';
import { buildSeriesFile, stringifySeriesFile } from '#lib/metadata/series-file.js';
import { cacheManager } from './cache-manager';
import { ProviderError } from './provider-interface';
import { filesystemCache } from './providers/filesystem/filesystem-cache';
import { webdavCache } from './providers/webdav/webdav-cache';
import { unifiedCloudManager as manager } from './unified-cloud-manager';
import { noteUpload } from './unfinished-uploads';
import { MemoryCloud } from './__fixtures__/memory-cloud';

/** Connect `cloud` and list it once, as a session start does. */
async function connect(
  cloud: MemoryCloud,
  provider = cloud.provider(),
  cache: CloudCache<CloudFileMetadata> = webdavCache
) {
  webdavCache.clear();
  active.provider = provider;
  cacheManager.registerCache(cloud.type, cache);
  cacheManager.setActiveProvider(cloud.type);
  await cacheManager.fetchAll();
  cloud.calls = [];
  return cloud;
}

/** Google Drive's cache as the manager sees it: a change feed that is one request. */
function driveCache(cloud: () => MemoryCloud): CloudCache<CloudFileMetadata> {
  const feed = {
    changeFeedUsable: () => true,
    refreshFromChanges: async () => {
      const log = cloud().calls;
      log.push('feed');
      cloud().calls = [];
      await webdavCache.fetch();
      cloud().calls = log;
      return 'applied' as const;
    }
  };
  return new Proxy(webdavCache as CloudCache<CloudFileMetadata>, {
    get: (target, key) => {
      if (key in feed) return Reflect.get(feed, key);
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

const PAGES = ['S/Vol 2/001.jpg', 'S/Vol 2/002.jpg'];
/** A `.mokuro` with these pages. */
const textOf = (...pages: string[]) =>
  JSON.stringify({
    version: '0.2.0',
    title: 'S',
    title_uuid: 's',
    volume: 'V',
    volume_uuid: 'v',
    pages: pages.map((img_path) => ({ img_path, blocks: [] }))
  });
/** Vol 1: archive. Vol 2: archive and page folder. Vol 3: page folder. */
const MIXED = [
  'S/Vol 1.cbz',
  'S/Vol 1.mokuro',
  'S/Vol 1.webp',
  'S/Vol 2.cbz',
  'S/Vol 2.mokuro',
  'S/Vol 2.webp',
  'S/Vol 2.gcv.mokuro',
  ...PAGES,
  'S/Vol 3.mokuro',
  'S/Vol 3.jpg',
  'S/Vol 3/001.webp',
  'S/series.json',
  'T/Vol 1.cbz',
  'T/Vol 1.mokuro'
];
/** {@link MIXED}, with a text for Vol 2 that names `pages`. */
function mixed(...pages: string[]): MemoryCloud {
  const cloud = new MemoryCloud(MIXED);
  cloud.put('S/Vol 2.mokuro', textOf(...(pages.length > 0 ? pages : ['001.jpg', '002.jpg'])));
  return cloud;
}
const VOL_2 = ['S/Vol 2', 'S/Vol 2.mokuro', 'S/Vol 2.webp', 'S/Vol 2.gcv.mokuro'];
const VOL_3 = ['S/Vol 3', 'S/Vol 3.mokuro', 'S/Vol 3.jpg'];
const ARCHIVES = ['S/Vol 1.cbz', 'S/Vol 1.mokuro', 'S/Vol 1.webp', 'S/series.json', 'T/Vol 1.cbz'];

const UUID = 'aaaaaaaa-0000-4000-8000-000000000001';

/** An installed volume, with OCR a rename can rebuild its `.mokuro` from. */
async function install(series: string, volume: string, uuid = UUID) {
  await db.volumes.put({
    volume_uuid: uuid,
    volume_title: volume,
    series_uuid: `series:${series}`,
    series_title: series,
    mokuro_version: '0.2.0',
    page_count: 1,
    character_count: 1,
    page_char_counts: [1]
  });
  await db.volume_ocr.put({
    volume_uuid: uuid,
    pages: [{ version: '0.2.0', img_width: 1, img_height: 1, blocks: [], img_path: '001.jpg' }]
  });
}

/** A synced layer row that vouches for the listed file at `path`. */
async function vouchFor(path: string, layer_id: string, uuid = UUID) {
  const { size } = manager.getAllCloudVolumes().find((file) => file.path === path)!;
  const at = '2026-01-01T00:00:00.000Z';
  await db.volume_ocr_layers.put({
    volume_uuid: uuid,
    layer_id,
    name: layer_id,
    kind: 'engine',
    created_at: at,
    updated_at: at,
    cloud: { provider: 'webdav', size, synced_at: at }
  } as never);
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  scheduleSeriesFileWrite.mockClear();
  scheduleCatalogFileWrite.mockClear();
});

afterEach(async () => {
  cacheManager.clearAll();
  active.provider = null;
  localStorage.clear();
  await Promise.all(db.tables.map((table) => table.clear()));
  vi.restoreAllMocks();
});

describe('what the cloud holds of a volume', () => {
  it('answers the archive, the page folder, both or neither', async () => {
    await connect(new MemoryCloud(MIXED));
    const copyOf = (volume_title: string, series_title = 'S') => {
      const { archive, pageFolder } = manager.cloudCopyOf({ series_title, volume_title });
      return [archive?.path, pageFolder?.path];
    };
    expect(copyOf('Vol 1')).toEqual(['S/Vol 1.cbz', undefined]);
    expect(copyOf('Vol 2')).toEqual(['S/Vol 2.cbz', 'S/Vol 2']);
    expect(copyOf('Vol 3')).toEqual([undefined, 'S/Vol 3']);
    expect(copyOf('vol  3', 's')).toEqual([undefined, 'S/Vol 3']);
    expect(copyOf('Vol 4')).toEqual([undefined, undefined]);
    expect(manager.cloudCopyOf({ series_title: 'S', volume_title: 'Vol 4' })).toEqual({});
    // "Is it backed up" still means the archive.
    expect(manager.existsInCloud('S', 'Vol 3')).toBe(false);
  });

  it('finds a series that is nothing but images', async () => {
    await connect(new MemoryCloud(['Saga/Saga 01/001.jpg']));
    expect(manager.resolveCloudFolderTitle('saga')).toBe('Saga');
    expect(
      manager.cloudCopyOf({ series_title: 'saga', volume_title: 'saga 01' }).pageFolder?.path
    ).toBe('Saga/Saga 01');
  });

  it('looks again at every folder when the user asked', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    const provider = active.provider!;
    const listLibrary = vi.spyOn(provider, 'listLibrary' as never);
    await manager.fetchAllCloudVolumes({ refreshIndexes: false, lookAgain: true });
    expect(listLibrary).toHaveBeenCalledWith({ lookAgain: true });
    expect(cloud.listings()).toEqual(['listLibrary']);
  });
});

describe('deleting a volume from the cloud', () => {
  it('archive only: the archive and its sidecars go, as ever', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    await cloud.keeps([...VOL_2, ...VOL_3, 'S/Vol 2.cbz', 'S/series.json'], () =>
      manager.deleteManagedVolume('S', 'Vol 1')
    );
    expect(cloud.writes()).toEqual([
      'delete S/Vol 1.mokuro',
      'delete S/Vol 1.webp',
      'delete S/Vol 1.cbz'
    ]);
    expect(cloud.listings()).toEqual(['listSeriesFolder S']);
  });

  it('archive and folder: only the archive goes', async () => {
    const cloud = await connect(mixed());
    await cloud.keeps([...VOL_2, 'S/series.json'], () => manager.deleteManagedVolume('S', 'Vol 2'));
    expect(cloud.writes()).toEqual(['delete S/Vol 2.cbz']);
    expect(manager.cloudCopyOf({ series_title: 'S', volume_title: 'Vol 2' }).archive).toBe(
      undefined
    );
  });

  it('keeps series.json when the last archive goes and a page folder stays', async () => {
    const cloud = await connect(
      new MemoryCloud({
        'S/Vol 2.cbz': '',
        'S/Vol 2.mokuro': textOf('001.jpg', '002.jpg'),
        ...Object.fromEntries(PAGES.map((path) => [path, ''])),
        'S/series.json': ''
      })
    );
    await cloud.keeps(['S/Vol 2', 'S/Vol 2.mokuro', 'S/series.json'], () =>
      manager.deleteManagedVolume('S', 'Vol 2')
    );
    expect(cloud.writes()).toEqual(['delete S/Vol 2.cbz']);
    expect(scheduleSeriesFileWrite).toHaveBeenCalledWith('S');
  });

  it('archive and folder on a Bunko over WebDAV: refused, its server would take the text', async () => {
    const cloud = new MemoryCloud(MIXED);
    cloud.status = { serverCompilesMetadata: true };
    await connect(cloud);
    await cloud.keeps([...VOL_2, 'S/Vol 2.cbz'], () =>
      expect(manager.deleteManagedVolume('S', 'Vol 2')).rejects.toMatchObject({
        code: 'PAGE_FOLDER',
        message:
          'This server would delete the text of the page folder too. Delete the archive on the server.'
      })
    );
    // Its placeholder deletes the one file it names, through the other door.
    const archive = manager.getCloudFile('S', 'Vol 2')!;
    await cloud.keeps([...VOL_2, 'S/Vol 2.cbz'], () =>
      expect(manager.deleteFile({ ...archive, path: 'S/Vol 2' })).rejects.toMatchObject({
        code: 'PAGE_FOLDER'
      })
    );
  });

  it('folder only: refused', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    await cloud.keeps(VOL_3, () =>
      expect(manager.deleteManagedVolume('S', 'Vol 3')).rejects.toMatchObject({
        code: 'PAGE_FOLDER',
        message: 'This volume is a page folder. Delete it in WebDAV itself.'
      })
    );
    expect(cloud.writes()).toEqual([]);
  });

  it('obeys a page folder that only the fresh listing shows', async () => {
    const cloud = await connect(new MemoryCloud(ARCHIVES));
    cloud.put('S/Vol 1.mokuro', textOf('001.jpg'));
    cloud.put('S/Vol 1/001.jpg');
    await cloud.keeps(['S/Vol 1', 'S/Vol 1.mokuro', 'S/Vol 1.webp', 'S/series.json'], () =>
      manager.deleteManagedVolume('S', 'Vol 1')
    );
    expect(cloud.writes()).toEqual(['delete S/Vol 1.cbz']);
  });

  it('deletes nothing when the folder cannot be checked', async () => {
    const cloud = await connect(new MemoryCloud(ARCHIVES));
    cloud.offline = true;
    await cloud.keeps(ARCHIVES, () =>
      expect(manager.deleteManagedVolume('S', 'Vol 1')).rejects.toMatchObject({
        code: 'LISTING_FAILED',
        message: 'Could not check the folder in WebDAV. Nothing was deleted.'
      })
    );
    expect(cloud.writes()).toEqual([]);
  });

  it('asks nothing for a volume the cloud does not hold', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    await manager.deleteManagedVolume('S', 'Vol 9');
    expect(cloud.calls).toEqual([]);
  });

  it('never reads the text of the folder "Vol 1.5" as layer 5 of "Vol 1"', async () => {
    const cloud = new MemoryCloud([
      'S/Vol 1.cbz',
      'S/Vol 1.mokuro',
      'S/Vol 1.5.mokuro',
      'S/Vol 1.5/001.jpg'
    ]);
    await connect(cloud);
    const text = manager.getCloudVolumesBySeries('S').find((f) => f.path === 'S/Vol 1.5.mokuro')!;
    await install('S', 'Vol 1');
    // A layer row `5` that vouches for the file: a device that once read it so.
    await db.volume_ocr_layers.put({
      volume_uuid: UUID,
      layer_id: '5',
      name: '5',
      kind: 'engine',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
      cloud: { provider: 'webdav', size: text.size, synced_at: '2026-01-01T00:00:00.000Z' }
    } as never);
    await cloud.keeps(['S/Vol 1.5', 'S/Vol 1.5.mokuro'], () =>
      manager.deleteManagedVolume('S', 'Vol 1')
    );
    expect(cloud.writes()).toEqual(['delete S/Vol 1.mokuro', 'delete S/Vol 1.cbz']);
  });

  it('a provider without a listing of one series deletes as before', async () => {
    const cloud = new MemoryCloud(ARCHIVES);
    await connect(cloud, cloud.provider('listSeriesFolder'));
    await manager.deleteManagedVolume('S', 'Vol 1');
    expect(cloud.listings()).toEqual([]);
    expect(cloud.paths()).toEqual(['T/Vol 1.cbz']);
  });
});

describe('a delete or rename beside a name that only folds alike', () => {
  /** What the user named, and what another device made. A backend can hold both. */
  const TWINS = [
    ['case', 'Vol 1', 'vol 1'],
    ['spaces', 'Vol 1', 'Vol  1'],
    ['unicode form', '\u30ac 1', '\u30ab\u3099 1'],
    ['unicode form, the other way', '\u30ab\u3099 1', '\u30ac 1']
  ];
  const EXTENSIONS = ['.cbz', '.mokuro', '.webp', '.gcv.mokuro'];
  const filesOf = (base: string) => EXTENSIONS.map((extension) => base + extension);

  describe.each(TWINS)('%s', (_what, named, twin) => {
    it('never takes the volume of the other folder, when the named one is gone', async () => {
      const mine = filesOf(`${named}/V`);
      const theirs = [...filesOf(`${twin}/V`), `${twin}/series.json`];
      const cloud = await connect(new MemoryCloud([...mine, ...theirs]));
      await install(named, 'V');
      await vouchFor(`${named}/V.gcv.mokuro`, 'gcv');
      mine.forEach((path) => cloud.remove(path));
      await cloud.keeps(theirs, () => manager.deleteManagedVolume(named, 'V', UUID));
      expect(cloud.writes()).toEqual([]);
    });

    it('never takes the other volume of its folder, when the named one is gone', async () => {
      const mine = filesOf(`S/${named}`);
      const theirs = [...filesOf(`S/${twin}`), 'S/series.json'];
      const cloud = await connect(new MemoryCloud([...mine, ...theirs]));
      await install('S', named);
      await vouchFor(`S/${named}.gcv.mokuro`, 'gcv');
      mine.forEach((path) => cloud.remove(path));
      await cloud.keeps(theirs, () => manager.deleteManagedVolume('S', named, UUID));
      expect(cloud.writes()).toEqual([]);
    });

    it('takes what is left of the named volume, and no layer of the other', async () => {
      const theirs = [...filesOf(`S/${twin}`), 'S/series.json'];
      const cloud = await connect(new MemoryCloud([...filesOf(`S/${named}`), ...theirs]));
      await install('S', named);
      await vouchFor(`S/${named}.gcv.mokuro`, 'gcv');
      cloud.remove(`S/${named}.cbz`);
      cloud.remove(`S/${named}.gcv.mokuro`);
      await cloud.keeps(theirs, () => manager.deleteManagedVolume('S', named, UUID));
      expect(cloud.writes()).toEqual([`delete S/${named}.mokuro`, `delete S/${named}.webp`]);
    });

    it('never takes the series.json of the other folder with the last volume of its own', async () => {
      const cloud = await connect(new MemoryCloud([`${named}/V.cbz`, `${twin}/series.json`]));
      await cloud.keeps([`${twin}/series.json`], () => manager.deleteManagedVolume(named, 'V'));
      expect(cloud.writes()).toEqual([`delete ${named}/V.cbz`]);
    });

    it('nor when a rename moved the last one', async () => {
      const cloud = await connect(new MemoryCloud([`${named}/V.cbz`, `${twin}/series.json`]));
      await install(named, 'V');
      await cloud.keeps([`${twin}/series.json`], () =>
        manager.renameSeries(named, 'New', [{ volumeUuid: UUID, volumeTitle: 'V' }])
      );
      expect(cloud.writes()).toContain(`rename ${named}/V.cbz -> New/V.cbz`);
    });

    it('a rename never takes the volume of the other folder, when the named one is gone', async () => {
      const mine = filesOf(`${named}/V`);
      const theirs = [...filesOf(`${twin}/V`), `${twin}/series.json`];
      const cloud = await connect(new MemoryCloud([...mine, ...theirs]));
      await install(named, 'V');
      mine.forEach((path) => cloud.remove(path));
      await cloud.keeps(theirs, async () => {
        expect(await manager.renameVolume(named, 'V', 'New', 'V', UUID)).toBe(0);
      });
      expect(cloud.writes()).toEqual([]);
    });

    it('nor the other volume of its folder', async () => {
      const mine = filesOf(`S/${named}`);
      const theirs = [...filesOf(`S/${twin}`), 'S/series.json'];
      const cloud = await connect(new MemoryCloud([...mine, ...theirs]));
      await install('S', named);
      mine.forEach((path) => cloud.remove(path));
      await cloud.keeps(theirs, async () => {
        expect(await manager.renameVolume('S', named, 'S', 'New', UUID)).toBe(0);
      });
      expect(cloud.writes()).toEqual([]);
    });

    it('nor does one of the series, once the named folder is empty', async () => {
      const theirs = filesOf(`${twin}/W`);
      const cloud = await connect(new MemoryCloud([`${named}/V.cbz`, ...theirs]));
      const second = UUID.replace(/1$/, '2');
      await install(named, 'V');
      await install(named, 'W', second);
      await cloud.keeps(theirs, async () => {
        const volumes = [
          { volumeUuid: UUID, volumeTitle: 'V' },
          { volumeUuid: second, volumeTitle: 'W' }
        ];
        const result = await manager.renameSeries(named, 'New', volumes);
        expect(result.renamedVolumeUuids).toEqual([UUID, second]);
      });
      expect(cloud.writes().filter((call) => call.startsWith('rename '))).toEqual([
        `rename ${named}/V.cbz -> New/V.cbz`
      ]);
    });
  });

  it('means one spelling, also where the title on this device is a third one', async () => {
    const cloud = await connect(
      new MemoryCloud(['One Piece/V.cbz', 'ONE PIECE/V.cbz', 'S/Vol 1.cbz', 'S/VOL 1.cbz'])
    );
    const meant = [manager.getCloudFile('one piece', 'V'), manager.getCloudFile('S', 'vol 1')];
    meant.forEach((file) => cloud.remove(file!.path));
    await cloud.keeps(cloud.paths(), async () => {
      await manager.deleteManagedVolume('one piece', 'V');
      await manager.deleteManagedVolume('S', 'vol 1');
    });
    expect(cloud.writes()).toEqual([]);
  });

  it('a rename means the spelling the user was shown', async () => {
    const cloud = await connect(new MemoryCloud(['One Piece/V.cbz', 'ONE PIECE/V.cbz']));
    cloud.remove(manager.getCloudFile('one piece', 'V')!.path);
    await cloud.keeps(cloud.paths(), () => manager.renameVolume('one piece', 'V', 'New', 'V'));
    expect(cloud.writes()).toEqual([]);
  });

  it('still finds a volume that only this device spells otherwise', async () => {
    const cloud = await connect(new MemoryCloud([...filesOf('S/Vol 1'), 'S/series.json']));
    await install('s', 'vol  1');
    await vouchFor('S/Vol 1.gcv.mokuro', 'gcv');
    await manager.deleteManagedVolume('s', 'vol  1', UUID);
    expect(cloud.paths()).toEqual([]);
  });
});

describe('a delete or rename, and another account by the time the list has come', () => {
  const OLD = ['Old/Vol 1.cbz', 'Old/Vol 1.mokuro', 'Old/Vol 2.cbz'];
  /** The other library has the same names, and with WebDAV and Local Folder they are the ids. */
  const other = () => new MemoryCloud(OLD, 'filesystem', 'Local Folder');
  const refused = {
    code: 'LISTING_FAILED',
    message: 'Could not check the folder in WebDAV. Nothing was deleted.'
  };
  const DELETES = {
    'the series': () => manager.deleteSeriesFolder('Old'),
    'a volume': () => manager.deleteManagedVolume('Old', 'Vol 1'),
    'the file of a placeholder': () => manager.deleteFile(manager.getCloudFile('Old', 'Vol 1')!)
  };
  type Switch = (cloud: MemoryCloud, theirs: MemoryCloud) => Promise<unknown> | void;
  const SWITCHES: Record<string, Switch> = {
    'another provider': (_cloud, theirs) => {
      // Its cache: a listing store of its own, as every provider has.
      active.provider = theirs.provider();
      cacheManager.registerCache('filesystem', filesystemCache);
      cacheManager.setActiveProvider('filesystem');
      return cacheManager.fetchAll();
    },
    'the same provider, another server': (cloud) => {
      cloud.status = { ...cloud.status, accountScope: 'webdav:https://two.example.com' };
    },
    'signed out, and in again to a place of the same name': async () => {
      webdavCache.clear();
      await webdavCache.fetch();
    },
    'signed out': () => {
      active.provider = null;
    }
  };

  /** `run`, with `meanwhile` while the request `member` of the provider is under way. */
  async function during(
    member:
      | 'listLibrary'
      | 'listSeriesFolder'
      | 'deleteFile'
      | 'deleteSeriesFolder'
      | 'renameFile'
      | 'renameFolder',
    cloud: MemoryCloud,
    meanwhile: () => unknown
  ) {
    const provider = cloud.provider();
    await connect(cloud, provider);
    const ask = (provider[member] as (...args: unknown[]) => Promise<unknown>).bind(provider);
    let switched = false;
    Object.assign(provider, {
      [member]: async (...args: unknown[]) => {
        const answer = await ask(...args);
        if (!switched) {
          switched = true;
          await meanwhile();
        }
        return answer;
      }
    });
  }

  for (const [what, run] of Object.entries(DELETES)) {
    it.each(Object.entries(SWITCHES))(`${what}: %s: nothing goes`, async (_how, change) => {
      const cloud = new MemoryCloud(OLD);
      const theirs = other();
      // Bunko: the one server on which a single file is preceded by a listing.
      cloud.status = {
        accountScope: 'webdav:https://one.example.com',
        serverCompilesMetadata: true
      };
      await during('listSeriesFolder', cloud, () => change(cloud, theirs));
      await cloud.keeps(OLD, () => expect(run()).rejects.toMatchObject(refused));
      expect([...cloud.writes(), ...theirs.writes()]).toEqual([]);
    });
  }

  it('stops between two files', async () => {
    for (const beside of [[], ['Old/Pages/1.jpg']]) {
      for (const run of [DELETES['the series'], DELETES['a volume']]) {
        const cloud = new MemoryCloud([...OLD, ...beside]);
        cloud.status = { accountScope: 'webdav:https://one.example.com' };
        await during('deleteFile', cloud, () =>
          SWITCHES['the same provider, another server'](cloud, cloud)
        );
        // A server that refuses the folder has its files deleted one by one.
        active.provider!.deleteSeriesFolder = async () => {
          throw new ProviderError('no', 'webdav', 'FOLDER_DELETE_REFUSED');
        };
        await run().then(
          (result) => expect(result).toMatchObject({ succeeded: expect.any(Number) }),
          (error) => expect(String(error)).toMatch(/no longer signed in/)
        );
        expect(cloud.writes()).toHaveLength(1);
      }
    }
  });

  it.each([
    ['the library', 'listLibrary', []],
    ['the series', 'listSeriesFolder', ['Z/Pages/1.jpg']]
  ] as const)('a rename, after listing %s: nothing moves', async (_what, member, held) => {
    const cloud = new MemoryCloud([...OLD, ...held]);
    cloud.status = { accountScope: 'webdav:https://one.example.com' };
    await during(member, cloud, () => SWITCHES['the same provider, another server'](cloud, cloud));
    await install('Old', 'Vol 1');
    await expect(manager.renameVolume('Old', 'Vol 1', 'Old', 'New', UUID)).rejects.toMatchObject({
      code: 'LISTING_FAILED',
      message: 'Could not check the folder in WebDAV. Nothing was renamed.'
    });
    expect(cloud.writes()).toEqual([]);
  });

  it('a rename stops between two files, and deletes nothing', async () => {
    const cloud = new MemoryCloud([...OLD, 'Old/Vol 1.webp']);
    cloud.status = { accountScope: 'webdav:https://one.example.com' };
    await during('renameFile', cloud, () =>
      SWITCHES['the same provider, another server'](cloud, cloud)
    );
    await install('Old', 'Vol 1');
    await expect(manager.renameVolume('Old', 'Vol 1', 'Old', 'New', UUID)).rejects.toThrow(
      /no longer signed in/
    );
    expect(cloud.writes()).toEqual([
      'upload Old/New.mokuro',
      'rename Old/Vol 1.webp -> Old/New.webp'
    ]);
  });

  it.each([
    ['a volume', 'deleteFile', DELETES['a volume']],
    ['the series', 'deleteSeriesFolder', DELETES['the series']],
    [
      'a rename of a volume',
      'renameFile',
      () => manager.renameVolume('Old', 'Vol 2', 'Old', 'New')
    ],
    ['a rename of the series', 'renameFolder', () => manager.renameSeries('Old', 'New')]
  ] as const)('%s: what went is not taken off the list of the other', async (_w, member, run) => {
    const cloud = new MemoryCloud(OLD);
    await during(member, cloud, async () => {
      active.provider = new MemoryCloud(OLD).provider();
      webdavCache.clear();
      await webdavCache.fetch();
    });
    await Promise.resolve(run()).catch(() => {});
    expect(cloud.writes().length).toBeGreaterThan(0);
    expect(
      manager
        .getAllCloudVolumes()
        .map((file) => file.path)
        .sort()
    ).toEqual(OLD);
  });

  it('an upload of a sidecar: nothing is sent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const cloud = new MemoryCloud(OLD);
    cloud.status = { accountScope: 'webdav:https://one.example.com' };
    await during('listSeriesFolder', cloud, () =>
      SWITCHES['the same provider, another server'](cloud, cloud)
    );
    vi.advanceTimersByTime(31_000);
    await expect(manager.uploadFile('Old/Vol 1.webp', new Blob(['new']))).rejects.toMatchObject({
      code: 'LISTING_FAILED',
      message: 'Could not check the folder in WebDAV. Nothing was uploaded.'
    });
    vi.useRealTimers();
    expect(cloud.writes()).toEqual([]);
  });
});

describe('deleting one file', () => {
  const file = (path: string): CloudFileMetadata => ({
    provider: 'webdav',
    fileId: `folder:${path}`,
    path,
    modifiedTime: '',
    size: 1
  });

  it.each([...VOL_2.slice(1), 'S/Vol 2/001.jpg', 'S/Vol 3', 'S/Vol 3.jpg'])(
    'refuses %s',
    async (path) => {
      const cloud = await connect(new MemoryCloud(MIXED));
      const listed = manager.getAllCloudVolumes().find((f) => f.path === path) ?? file(path);
      await cloud.keeps([...VOL_2, ...VOL_3], () =>
        expect(manager.deleteFile(listed)).rejects.toMatchObject({ code: 'PAGE_FOLDER' })
      );
      expect(cloud.writes()).toEqual([]);
    }
  );

  it('deletes an archive a placeholder names without its extension', async () => {
    const cloud = await connect(mixed());
    const provider = active.provider!;
    const deleteFile = vi.spyOn(provider, 'deleteFile');
    const archive = manager.getCloudFile('S', 'Vol 2')!;
    await cloud.keeps(VOL_2, () => manager.deleteFile({ ...archive, path: 'S/Vol 2' }));
    expect(cloud.writes()).toEqual(['delete S/Vol 2.cbz']);
    // A provider that guards page folders goes by the path it is given.
    expect(deleteFile.mock.calls[0][0].path).toBe('S/Vol 2.cbz');
  });
});

describe('an archive beside a page folder that lacks pages', () => {
  const refused = {
    code: 'PAGE_FOLDER',
    message:
      'The page folder in WebDAV does not hold every page of this volume, so the archive was not deleted.'
  };
  const unknown = {
    code: 'PAGE_FOLDER',
    message:
      'Nothing says whether the page folder in WebDAV holds every page of this volume, so the archive was not deleted.'
  };
  /** Through the volume's own delete, and through that of its placeholder. */
  async function refusesBoth(cloud: MemoryCloud, reason: object, uuid?: string) {
    const archive = manager.getCloudFile('S', 'Vol 2')!;
    await cloud.keeps(['S/Vol 2', 'S/Vol 2.cbz'], async () => {
      await expect(manager.deleteManagedVolume('S', 'Vol 2', uuid)).rejects.toMatchObject(reason);
      await expect(manager.deleteFile({ ...archive, path: 'S/Vol 2' })).rejects.toMatchObject(
        reason
      );
    });
    expect(cloud.writes()).toEqual([]);
  }
  const imageOnly = (archive = '') =>
    new MemoryCloud({ 'S/Vol 2.cbz': archive, 'S/Vol 2/001.jpg': '', 'S/Vol 2/002.jpg': '' });

  it('stays, by the text beside it', async () => {
    await refusesBoth(await connect(mixed('001.jpg', '002.jpg', '003.jpg')), refused);
  });

  it('stays while this device has an unfinished upload of it noted', async () => {
    const cloud = await connect(mixed());
    noteUpload(active.provider!, 'S/vol 2', true);
    await refusesBoth(cloud, refused);
    noteUpload(active.provider!, 'S/Vol 2', false);
    await manager.deleteManagedVolume('S', 'Vol 2');
    expect(cloud.writes()).toEqual(['delete S/Vol 2.cbz']);
  });

  it('stays when the folder or its text cannot be read', async () => {
    const cloud = await connect(mixed());
    const failing = { code: 'LISTING_FAILED' };
    vi.spyOn(active.provider!.pages!, 'listPages').mockRejectedValue(new Error('offline'));
    await refusesBoth(cloud, failing);
    vi.mocked(active.provider!.pages!.listPages).mockRestore();
    cloud.put('S/Vol 2.mokuro', 'no json');
    await refusesBoth(cloud, failing);
  });

  it('without text: by the installed copy, series.json, and its size', async () => {
    let cloud = await connect(imageOnly());
    await refusesBoth(cloud, unknown);

    const index = (page_count: number) =>
      putSeriesIndex({
        series_key: normalizeSeriesKey('S'),
        series_title: 'S',
        file: { volumes: [{ volume_uuid: 'v', volume_title: 'Vol 2', page_count }] },
        source: { provider: 'webdav', path: 'S/series.json', size: 1, modifiedTime: '' },
        fetched_at: ''
      } as never);
    await index(3);
    await refusesBoth(cloud, refused);
    await index(2);
    cloud = await connect(imageOnly('x'.repeat(30)));
    await refusesBoth(cloud, refused);
    cloud = await connect(imageOnly('x'.repeat(21)));
    await manager.deleteManagedVolume('S', 'Vol 2');
    expect(cloud.writes()).toEqual(['delete S/Vol 2.cbz']);
  });

  it('stays when a page is empty or the folder is too small, text or not', async () => {
    const text = textOf('001.jpg', '002.jpg');
    const both = (archive: string, second: string) =>
      new MemoryCloud({
        'S/Vol 2.cbz': archive,
        'S/Vol 2.mokuro': text,
        'S/Vol 2/001.jpg': 'x'.repeat(100),
        'S/Vol 2/002.jpg': second
      });
    let cloud = await connect(both('x'.repeat(100), 'x'));
    const { pages } = active.provider!;
    const listPages = pages!.listPages;
    pages!.listPages = async (folder) =>
      (await listPages(folder)).map((page) => ({ ...page, size: page.size === 1 ? 0 : page.size }));
    // A write to the disk that was cut off leaves the file it had made.
    await refusesBoth(cloud, refused);

    cloud = await connect(both('x'.repeat(200), 'x'.repeat(10)));
    const archive = manager.getCloudFile('S', 'Vol 2')!;
    await refusesBoth(cloud, refused);
    // By the size that is listed, not by the caller's.
    await cloud.keeps(['S/Vol 2.cbz'], () =>
      expect(manager.deleteFile({ ...archive, size: 0 })).rejects.toMatchObject(refused)
    );

    cloud = await connect(both('x'.repeat(200), 'x'.repeat(100)));
    await manager.deleteManagedVolume('S', 'Vol 2');
    expect(cloud.writes()).toEqual(['delete S/Vol 2.cbz']);
  });

  it('stays when the installed copy has pages the folder lacks', async () => {
    const cloud = await connect(imageOnly());
    await install('S', 'Vol 2');
    await db.volume_ocr.update(UUID, {
      pages: ['001.jpg', '002.jpg', '003.jpg'].map(
        (img_path) => ({ version: '', img_width: 1, img_height: 1, blocks: [], img_path }) as never
      )
    });
    await cloud.keeps(['S/Vol 2', 'S/Vol 2.cbz'], () =>
      expect(manager.deleteManagedVolume('S', 'Vol 2', UUID)).rejects.toMatchObject(refused)
    );
  });
});

describe('deleting a series from the cloud', () => {
  it('without page folders: one check, then the whole folder, as ever', async () => {
    const cloud = await connect(new MemoryCloud(ARCHIVES));
    expect(await manager.deleteSeriesFolder('S')).toEqual({ succeeded: 1, failed: 0 });
    expect(cloud.calls).toEqual(['listSeriesFolder S', 'deleteSeriesFolder S']);
  });

  it('with page folders: only archives without one, one by one', async () => {
    const cloud = await connect(new MemoryCloud([...MIXED, 'S/Vol 1.edit.mokuro']));
    await putSeriesIndex({ series_key: 's', series_title: 'S', file: {}, fetched_at: '' } as never);
    const result = await cloud.keeps([...VOL_2, ...VOL_3, 'S/Vol 2.cbz', 'S/series.json'], () =>
      manager.deleteSeriesFolder('S')
    );
    expect(result).toEqual({ succeeded: 1, failed: 0, pageFoldersKept: 2 });
    expect(cloud.writes().sort()).toEqual([
      'delete S/Vol 1.cbz',
      'delete S/Vol 1.edit.mokuro',
      'delete S/Vol 1.mokuro',
      'delete S/Vol 1.webp'
    ]);
    expect(cloud.writes().at(-1)).toBe('delete S/Vol 1.cbz');
    // The series is still there: so is what this device knows of it.
    expect(await getSeriesIndex('s')).toBeDefined();
  });

  it('obeys page folders that only the fresh listing shows', async () => {
    const cloud = await connect(new MemoryCloud(ARCHIVES));
    cloud.put('S/Vol 7/001.jpg');
    const result = await cloud.keeps(['S/Vol 7', 'S/series.json'], () =>
      manager.deleteSeriesFolder('S')
    );
    expect(result).toEqual({ succeeded: 1, failed: 0, pageFoldersKept: 1 });
  });

  it('never deletes over a folder it was not told about', async () => {
    const cloud = await connect(new MemoryCloud([...ARCHIVES, 'S/Notes/readme.txt']));
    const result = await cloud.keeps(['S/Notes'], () => manager.deleteSeriesFolder('S'));
    expect(result).toEqual({ succeeded: 1, failed: 0 });
    // Nothing in the folder is a volume any more: its index goes, the notes stay.
    expect(cloud.paths()).toEqual(['S/Notes/readme.txt', 'T/Vol 1.cbz']);
  });

  it('never deletes over images in a folder with a hidden name', async () => {
    const cloud = await connect(new MemoryCloud(['H/.hack 01.cbz', 'H/.hack 02/001.jpg']));
    await cloud.keeps(['H/.hack 02'], () => manager.deleteSeriesFolder('H'));
    expect(cloud.paths()).toEqual(['H/.hack 02/001.jpg']);
  });

  it('takes the archives of a nested folder, not the page folder beside it', async () => {
    const cloud = await connect(
      new MemoryCloud(['S/Extras/a.cbz', 'S/Extras/a.mokuro', 'S/Vol 3/001.jpg', 'S/Vol 3.mokuro'])
    );
    await cloud.keeps(['S/Vol 3', 'S/Vol 3.mokuro'], () => manager.deleteSeriesFolder('S'));
    expect(cloud.paths()).toEqual(['S/Vol 3.mokuro', 'S/Vol 3/001.jpg']);
  });

  it('deletes nothing when the folder cannot be checked', async () => {
    const cloud = await connect(new MemoryCloud(ARCHIVES));
    cloud.offline = true;
    await cloud.keeps(ARCHIVES, () =>
      expect(manager.deleteSeriesFolder('S')).rejects.toMatchObject({
        code: 'LISTING_FAILED',
        message: 'Could not check the folder in WebDAV. Nothing was deleted.'
      })
    );
    expect(cloud.writes()).toEqual([]);
  });

  it('counts an archive that would not go, and keeps what is beside it listed', async () => {
    const cloud = new MemoryCloud(MIXED);
    const provider = cloud.provider();
    const remove = provider.deleteFile.bind(provider);
    provider.deleteFile = async (file) => {
      if (file.path.endsWith('.cbz')) throw new Error('locked');
      return remove(file);
    };
    await connect(cloud, provider);
    expect(await manager.deleteSeriesFolder('S')).toEqual({
      succeeded: 0,
      failed: 1,
      pageFoldersKept: 2
    });
  });

  it('a series of page folders alone: nothing to delete, nothing asked', async () => {
    const cloud = await connect(new MemoryCloud(['S/Vol 3/001.jpg', 'S/Vol 3.mokuro']));
    const result = await cloud.keeps(['S/Vol 3', 'S/Vol 3.mokuro'], () =>
      manager.deleteSeriesFolder('S')
    );
    expect(result).toEqual({ succeeded: 0, failed: 0, pageFoldersKept: 1 });
    expect(cloud.writes()).toEqual([]);
  });
});

describe('renaming a volume', () => {
  const REFUSED = {
    code: 'PAGE_FOLDER',
    message: 'This volume has a page folder in WebDAV, which the reader cannot rename yet.'
  };

  it.each(['Vol 2', 'Vol 3'])('refused when it has a page folder (%s)', async (title) => {
    const cloud = await connect(new MemoryCloud(MIXED));
    await install('S', title);
    await cloud.keeps([...VOL_2, ...VOL_3, 'S/Vol 2.cbz'], () =>
      expect(manager.renameVolume('S', title, 'S', 'New', UUID)).rejects.toMatchObject(REFUSED)
    );
    expect(cloud.writes()).toEqual([]);
  });

  it('refused by a page folder that only the fresh listing shows', async () => {
    const cloud = await connect(new MemoryCloud(ARCHIVES));
    await install('S', 'Vol 1');
    cloud.put('S/Vol 1/001.jpg');
    await cloud.keeps(['S/Vol 1', 'S/Vol 1.mokuro'], () =>
      expect(manager.renameVolume('S', 'Vol 1', 'S', 'New', UUID)).rejects.toMatchObject(REFUSED)
    );
    expect(cloud.writes()).toEqual([]);
  });

  it('renames nothing when the folder cannot be checked', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    await install('S', 'Vol 1');
    cloud.offline = true;
    await cloud.keeps(MIXED, () =>
      expect(manager.renameVolume('S', 'Vol 1', 'S', 'New', UUID)).rejects.toMatchObject({
        code: 'LISTING_FAILED',
        message: 'Could not check the folder in WebDAV. Nothing was renamed.'
      })
    );
    expect(cloud.writes()).toEqual([]);
    // What the cloud does not hold is a local rename, offline too.
    expect(await manager.renameVolume('S', 'Vol 9', 'S', 'New')).toBe(0);
  });

  it('nor when no page folder is known and the library cannot be listed', async () => {
    const cloud = await connect(new MemoryCloud(ARCHIVES));
    await install('S', 'Vol 1');
    // Made on another device since the last listing.
    cloud.put('S/Vol 1/001.jpg');
    cloud.offline = true;
    const refusal = { code: 'LISTING_FAILED' };
    const volumes = [{ volumeUuid: UUID, volumeTitle: 'Vol 1' }];
    await cloud.keeps(['S/Vol 1', 'S/Vol 1.mokuro', 'S/Vol 1.cbz'], async () => {
      await expect(manager.renameVolume('S', 'Vol 1', 'S', 'New', UUID)).rejects.toMatchObject(
        refusal
      );
      await expect(manager.renameSeries('S', 'New')).rejects.toMatchObject(refusal);
      await expect(manager.renameSeries('S', 'New', volumes)).rejects.toMatchObject(refusal);
    });
    expect(cloud.writes()).toEqual([]);
    expect(await manager.renameVolume('S', 'Vol 9', 'S', 'New')).toBe(0);
  });

  it.each(['unchanged', 'reset', 'failed'] as const)(
    'on Google Drive the feed counts, but not a full listing in its place that failed (%s)',
    async (answer) => {
      const cloud = new MemoryCloud(
        [...ARCHIVES, 'S/Vol 3/001.jpg'],
        'google-drive',
        'Google Drive'
      );
      const cache = driveCache(() => cloud);
      const feed = async () => (cloud.calls.push('feed'), answer);
      await connect(
        cloud,
        cloud.provider(),
        new Proxy(cache, {
          get: (target, key) => (key === 'refreshFromChanges' ? feed : Reflect.get(target, key))
        })
      );
      await install('S', 'Vol 1');
      const rename = manager.renameVolume('S', 'Vol 1', 'S', 'New', UUID);
      if (answer === 'failed') {
        await expect(rename).rejects.toMatchObject({ code: 'LISTING_FAILED' });
        expect(cloud.writes()).toEqual(['feed']);
      } else {
        expect(await rename).toBeGreaterThan(0);
      }
    }
  );

  it.each([{ overwrite: false }, { overwrite: true }])(
    'never lands on a page folder (%o)',
    async (options) => {
      const cloud = await connect(new MemoryCloud(MIXED));
      await install('S', 'Vol 1');
      for (const target of ['Vol 2', 'Vol 3']) {
        await cloud.keeps(MIXED, () =>
          expect(
            manager.renameVolume('T', 'Vol 1', 'S', target, UUID, options)
          ).rejects.toMatchObject({ code: 'PAGE_FOLDER' })
        );
      }
    }
  );

  it('never puts a layer over the text of a page folder', async () => {
    const cloud = new MemoryCloud([
      'T/Old.cbz',
      'T/Old.mokuro',
      'T/Old.5.mokuro',
      'S/Vol 1.5.mokuro',
      'S/Vol 1.5/001.jpg'
    ]);
    await connect(cloud);
    await install('T', 'Old');
    const layer = manager.getCloudVolumesBySeries('T').find((f) => f.path === 'T/Old.5.mokuro')!;
    await db.volume_ocr_layers.put({
      volume_uuid: UUID,
      layer_id: '5',
      name: '5',
      kind: 'engine',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
      cloud: { provider: 'webdav', size: layer.size, synced_at: '2026-01-01T00:00:00.000Z' }
    } as never);
    await cloud.keeps(['S/Vol 1.5', 'S/Vol 1.5.mokuro'], () =>
      expect(
        manager.renameVolume('T', 'Old', 'S', 'Vol 1', UUID, { overwrite: true })
      ).rejects.toMatchObject({ code: 'PAGE_FOLDER' })
    );
    expect(cloud.writes()).toEqual([]);
  });

  it('never puts a text over a layer of a page folder', async () => {
    const cloud = await connect(
      new MemoryCloud(['T/Old.cbz', 'T/Old.mokuro', 'S/Vol 1/001.jpg', 'S/Vol 1.5.mokuro'])
    );
    await install('T', 'Old');
    await cloud.keeps(['S/Vol 1', 'S/Vol 1.5.mokuro'], () =>
      expect(manager.renameVolume('T', 'Old', 'S', 'Vol 1.5', UUID)).rejects.toMatchObject({
        code: 'PAGE_FOLDER'
      })
    );
    expect(cloud.writes()).toEqual([]);
  });

  it('moves an archive out from beside a page folder, and leaves the series.json there', async () => {
    const cloud = await connect(
      new MemoryCloud([
        'S/Vol 1.cbz',
        'S/Vol 1.mokuro',
        'S/series.json',
        ...['S/Vol 3.mokuro', 'S/Vol 3.jpg', 'S/Vol 3/001.webp']
      ])
    );
    await install('S', 'Vol 1');
    await cloud.keeps([...VOL_3, 'S/series.json'], () =>
      manager.renameVolume('S', 'Vol 1', 'New', 'Vol 1', UUID)
    );
    expect(cloud.writes()).toEqual([
      'upload New/Vol 1.mokuro',
      'rename S/Vol 1.cbz -> New/Vol 1.cbz',
      'delete S/Vol 1.mokuro'
    ]);
  });

  it('is allowed to keep its own name', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    expect(await cloud.keeps(VOL_2, () => manager.renameVolume('S', 'Vol 2', 'S', 'Vol 2'))).toBe(
      0
    );
  });
});

describe('renaming a series', () => {
  const volumes = [{ volumeUuid: UUID, volumeTitle: 'Vol 1' }];
  const REFUSED = {
    code: 'PAGE_FOLDER',
    message: 'This series has page folders in WebDAV. Rename the folder there.'
  };

  it.each([[volumes], [undefined]])('refused when it holds one (%j)', async (list) => {
    const cloud = await connect(new MemoryCloud(MIXED));
    await cloud.keeps([...VOL_2, ...VOL_3], () =>
      expect(manager.renameSeries('S', 'New', list)).rejects.toMatchObject(REFUSED)
    );
    expect(cloud.writes()).toEqual([]);
  });

  it('refused when the series is nothing but images', async () => {
    const cloud = await connect(new MemoryCloud(['S/Vol 3/001.webp']));
    await cloud.keeps(['S/Vol 3'], () =>
      expect(manager.renameSeries('S', 'New')).rejects.toMatchObject(REFUSED)
    );
  });

  it('refused by a page folder that only the fresh listing shows', async () => {
    const cloud = await connect(new MemoryCloud(ARCHIVES));
    await install('S', 'Vol 1');
    cloud.put('S/Vol 5/001.jpg');
    await cloud.keeps(['S/Vol 5'], () =>
      expect(manager.renameSeries('S', 'New', volumes)).rejects.toMatchObject(REFUSED)
    );
    expect(cloud.writes()).toEqual([]);
  });

  it('renames nothing when the folder cannot be checked', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    cloud.offline = true;
    await cloud.keeps(MIXED, () =>
      expect(manager.renameSeries('T', 'New', volumes)).rejects.toMatchObject({
        code: 'LISTING_FAILED'
      })
    );
    expect(cloud.writes()).toEqual([]);
  });

  it('checks every volume against the page folders of the new name before the first write', async () => {
    const cloud = await connect(
      new MemoryCloud([
        'T/Vol 1.cbz',
        'T/Vol 1.mokuro',
        'T/Vol 2.cbz',
        'T/Vol 2.mokuro',
        'S/Vol 2.mokuro',
        ...PAGES
      ])
    );
    const second = 'aaaaaaaa-0000-4000-8000-000000000002';
    await install('T', 'Vol 1');
    await install('T', 'Vol 2', second);
    const both = [...volumes, { volumeUuid: second, volumeTitle: 'Vol 2' }];
    await cloud.keeps(['S/Vol 2', 'S/Vol 2.mokuro', 'T/Vol 1.cbz'], () =>
      expect(manager.renameSeries('T', 'S', both, { overwrite: true })).rejects.toMatchObject({
        code: 'PAGE_FOLDER'
      })
    );
    expect(cloud.writes()).toEqual([]);
    await cloud.keeps(['S/Vol 2', 'S/Vol 2.mokuro'], () =>
      expect(manager.renameSeries('T', 'S')).rejects.toMatchObject({ code: 'PAGE_FOLDER' })
    );
    expect(cloud.writes()).toEqual([]);
  });
});

describe('renaming a volume to a name that only folds differently', () => {
  const FILES = { 'S/vol 1.cbz': 'CBZ', 'S/vol 1.mokuro': 'OLD', 'S/vol 1.webp': 'COVER' };
  const rename = (from: string, to: string, options = {}) =>
    manager.renameVolume('S', from, 'S', to, UUID, options);

  it('is refused before the first write where the provider holds both for one', async () => {
    const cloud = new MemoryCloud(FILES);
    const isSameFile = vi.fn(async () => true);
    await connect(cloud, { ...cloud.provider(), isSameFile });
    await install('S', 'vol 1');
    await expect(rename('vol 1', 'Vol 1')).rejects.toMatchObject({ code: 'SAME_NAME' });
    expect(isSameFile).toHaveBeenCalledWith('S/vol 1.cbz', 'S/Vol 1.cbz');
    expect(cloud.writes()).toEqual([]);
  });

  it('keeps the new text where it went into the file of the old', async () => {
    const cloud = new MemoryCloud(FILES);
    const provider = cloud.provider();
    // OneDrive: a path is found in any case, and the item keeps its id and its name.
    provider.uploadFile = async (path, blob) => {
      const held = cloud.paths().find((p) => p.toLowerCase() === path.toLowerCase()) ?? path;
      const { id: fileId, modifiedTime } = cloud.put(held, await (blob as Blob).text());
      return { fileId, modifiedTime, size: 1 };
    };
    await connect(cloud, provider);
    await install('S', 'vol 1');
    await rename('vol 1', 'Vol 1');
    expect(cloud.paths()).toEqual(['S/Vol 1.cbz', 'S/Vol 1.mokuro', 'S/Vol 1.webp']);
    expect(cloud.files.get('S/Vol 1.mokuro')!.body).toContain('"volume":"Vol 1"');
    expect(
      manager
        .getCloudVolumesBySeries('S')
        .map((file) => file.path)
        .sort()
    ).toEqual(cloud.paths());
  });

  it.each([{ overwrite: false }, { overwrite: true }])(
    'is nothing to do where the cloud spells it so already (%o)',
    async (options) => {
      const cloud = await connect(new MemoryCloud(FILES));
      await install('S', 'VOL 1');
      await cloud.keeps(Object.keys(FILES), async () => {
        expect(await rename('VOL 1', 'vol 1', options)).toBe(0);
      });
      expect(cloud.writes()).toEqual([]);
    }
  );
});

describe('uploading beside a page folder', () => {
  const blob = new Blob(['new']);

  it.each(['S/Vol 2.mokuro', 'S/Vol 2.jpg', 'S/Vol 3.mokuro', 'S/Vol 3.webp', 'S/Vol 3/001.webp'])(
    'refuses %s',
    async (path) => {
      const cloud = await connect(new MemoryCloud(MIXED));
      await cloud.keeps([...VOL_2, ...VOL_3], async () => {
        await expect(manager.uploadFile(path, blob)).rejects.toMatchObject({ code: 'PAGE_FOLDER' });
        await expect(manager.blindUploadFile(path, blob)).rejects.toMatchObject({
          code: 'PAGE_FOLDER'
        });
      });
      expect(cloud.writes()).toEqual([]);
    }
  );

  it('lets the archive and series.json through', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    await cloud.keeps(VOL_3, async () => {
      await manager.uploadFile('S/Vol 3.cbz', blob);
      await manager.uploadFile('S/series.json', blob);
    });
    expect(cloud.writes()).toEqual(['upload S/Vol 3.cbz', 'upload S/series.json']);
  });
});

describe('uploading a sidecar where no page folder of its volume is known', () => {
  const blob = new Blob(['new']);
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['the first page folder of a library', []],
    ['a page folder beside another one', ['S/Vol 7/001.jpg', 'Z/Vol 9/001.jpg']]
  ])('looks at the series first, so %s keeps its text', async (_, held) => {
    const cloud = await connect(new MemoryCloud(['S/Vol 1.cbz', 'S/Vol 1.webp', ...held]));
    vi.advanceTimersByTime(31_000);
    const theirs = ['S/Vol 1/001.jpg', 'S/Vol 1.mokuro'];
    for (const path of theirs) cloud.put(path, 'theirs');
    await cloud.keeps(theirs, () =>
      expect(manager.blindUploadFile('S/Vol 1.mokuro', blob)).rejects.toMatchObject({
        code: 'PAGE_FOLDER'
      })
    );
    expect(cloud.calls).toEqual(['listSeriesFolder S']);
  });

  it.each([
    ['without page folders', []],
    ['with one', ['Z/Vol 9/001.jpg']]
  ])('asks once per series and 30 seconds, for a sidecar only: a library %s', async (_, held) => {
    const cloud = await connect(new MemoryCloud(['S/Vol 1.cbz', 'T/Vol 1.cbz', ...held]));
    await manager.uploadFile('S/Vol 1.mokuro', blob);
    expect(cloud.listings()).toEqual([]);
    vi.advanceTimersByTime(31_000);
    for (const path of ['S/Vol 1.webp', 'S/Vol 2.webp', 'T/Vol 1.webp', 'S/series.json', 'x.jpg']) {
      await manager.uploadFile(path, blob);
    }
    expect(cloud.listings()).toEqual(['listSeriesFolder S', 'listSeriesFolder T']);
    vi.advanceTimersByTime(31_000);
    await manager.uploadFile('S/Vol 3.webp', blob);
    expect(cloud.listings()).toHaveLength(3);
  });

  it('sends nothing when the series cannot be listed, and asks again next time', async () => {
    const cloud = await connect(new MemoryCloud(['S/Vol 1.cbz']));
    vi.advanceTimersByTime(31_000);
    cloud.offline = true;
    await expect(manager.uploadFile('S/Vol 1.webp', blob)).rejects.toMatchObject({
      code: 'LISTING_FAILED',
      message: 'Could not check the folder in WebDAV. Nothing was uploaded.'
    });
    cloud.offline = false;
    await manager.uploadFile('S/Vol 1.webp', blob);
    expect(cloud.writes()).toEqual(['upload S/Vol 1.webp']);
  });

  it('is one read of the feed on Google Drive, for every series', async () => {
    const cloud = new MemoryCloud(['S/Vol 1.cbz', 'T/Vol 1.cbz'], 'google-drive', 'Google Drive');
    await connect(
      cloud,
      cloud.provider(),
      driveCache(() => cloud)
    );
    vi.advanceTimersByTime(31_000);
    cloud.put('S/Vol 1/001.jpg');
    cloud.put('S/Vol 1.mokuro', 'theirs');
    await expect(manager.uploadFile('S/Vol 1.mokuro', blob)).rejects.toMatchObject({
      code: 'PAGE_FOLDER'
    });
    expect(cloud.calls).toEqual(['feed']);
  });
});

describe('series.json and catalog.json with page folders', () => {
  const entry = (uuid: string, title: string) => ({
    volume_uuid: uuid,
    volume_title: title,
    mokuro_version: '0.2.0',
    page_count: 200,
    character_count: 1000
  });
  const published = stringifySeriesFile(
    buildSeriesFile({
      seriesTitle: 'S',
      meta: undefined,
      localVolumes: [],
      existing: undefined,
      cloudVolumeTitles: new Set(['Vol 1', 'Vol 3', 'Gone']),
      cloudMeasuredVolumes: [entry('u1', 'Vol 1'), entry('u3', 'Vol 3'), entry('u9', 'Gone')]
    })!
  );
  const titlesIn = (body: string) =>
    (JSON.parse(body).volumes as { volume_title: string }[]).map((v) => v.volume_title).sort();

  it('a write keeps the entry of a page-folder volume and prunes a volume that is gone', async () => {
    const paths = Object.fromEntries(MIXED.map((p) => [p, '']));
    const cloud = await connect(new MemoryCloud({ ...paths, 'S/series.json': published }));
    await install('S', 'Vol 1', 'u1');
    expect(await cloud.keeps([...VOL_2, ...VOL_3], () => manager.writeSeriesFile('S'))).toBe(
      'written'
    );
    expect(titlesIn(cloud.files.get('S/series.json')!.body)).toEqual(['Vol 1', 'Vol 3']);
  });

  it('fills the entry of a volume installed from its page folder', async () => {
    const cloud = await connect(new MemoryCloud(['S/Vol 3.mokuro', 'S/Vol 3/001.webp']));
    await install('S', 'Vol 3', 'u3');
    expect(await manager.writeSeriesFile('S')).toBe('written');
    expect(titlesIn(cloud.files.get('S/series.json')!.body)).toEqual(['Vol 3']);
  });

  it('reads the series.json of a series of page folders alone', async () => {
    await connect(new MemoryCloud({ 'S/Vol 3/001.webp': '', 'S/series.json': published }));
    const file = await manager.refreshSeriesIndexForSeries('S');
    expect(file?.volumes.map((v) => v.volume_title)).toContain('Vol 3');
    expect(await getSeriesIndex(normalizeSeriesKey('S'))).toBeDefined();
  });

  it('lists a series of page folders alone in catalog.json', async () => {
    const cloud = await connect(new MemoryCloud([...MIXED, 'Pages/Vol 1/001.jpg']));
    expect(await manager.writeCatalogFile()).toBe('written');
    const { series } = JSON.parse(cloud.files.get('catalog.json')!.body);
    expect(series.map((s: { series_title: string }) => s.series_title).sort()).toEqual([
      'Pages',
      'S',
      'T'
    ]);
  });
});

describe('a listing brought up to date for a few series', () => {
  it('lists the root and the named series, nothing else', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    cloud.put('S/Vol 4/001.jpg');
    cloud.put('T/Vol 2.cbz');
    expect(await manager.refreshListingFor(['s'])).toBe(true);
    expect(cloud.calls).toEqual(['listRoot', 'listSeriesFolder S']);
    expect(cacheManager.getPageFolder('S/Vol 4')).not.toBeNull();
    // A series nobody asked about stays as it was.
    expect(manager.existsInCloud('T', 'Vol 2')).toBe(false);
  });

  it('lists a folder the cache does not know, drops one that is gone, skips history', async () => {
    const cloud = await connect(new MemoryCloud([...MIXED, 'history/device/2026-12.events']));
    cloud.put('New/Vol 1.cbz');
    cloud.remove('T/Vol 1.cbz');
    cloud.remove('T/Vol 1.mokuro');
    expect(await manager.refreshListingFor([])).toBe(true);
    expect(cloud.calls).toEqual(['listRoot', 'listSeriesFolder New']);
    expect(manager.existsInCloud('New', 'Vol 1')).toBe(true);
    expect(manager.existsInCloud('T', 'Vol 1')).toBe(false);
  });

  it('asks a folder with nothing to list once, and again when it is named', async () => {
    const cloud = await connect(new MemoryCloud([...MIXED, 'Books/a.epub', 'Notes/x/readme.txt']));
    expect(await manager.refreshListingFor(['S'])).toBe(true);
    expect(cloud.calls.sort()).toEqual([
      'listRoot',
      'listSeriesFolder Books',
      'listSeriesFolder Notes',
      'listSeriesFolder S'
    ]);
    cloud.calls = [];
    expect(await manager.refreshListingFor(['S'])).toBe(true);
    expect(cloud.calls).toEqual(['listRoot', 'listSeriesFolder S']);

    cloud.put('Books/Vol 1.cbz');
    cloud.calls = [];
    expect(await manager.refreshListingFor(['Books'])).toBe(true);
    expect(cloud.calls).toEqual(['listRoot', 'listSeriesFolder Books']);
    expect(manager.existsInCloud('Books', 'Vol 1')).toBe(true);
  });

  it('asks a folder again that went away and came back', async () => {
    const cloud = await connect(new MemoryCloud([...MIXED, 'Books/a.epub']));
    await manager.refreshListingFor([]);
    cloud.remove('Books/a.epub');
    await manager.refreshListingFor([]);
    cloud.put('Books/Vol 1.cbz');
    cloud.calls = [];
    await manager.refreshListingFor([]);
    expect(cloud.calls).toEqual(['listRoot', 'listSeriesFolder Books']);
  });

  it('keeps nothing of one account for the next', async () => {
    const cloud = await connect(new MemoryCloud([...MIXED, 'Books/a.epub']));
    cloud.status = { accountScope: 'webdav:a' };
    await manager.refreshListingFor([]);
    cloud.status = { accountScope: 'webdav:b' };
    cloud.put('Books/Vol 1.cbz');
    cloud.calls = [];
    await manager.refreshListingFor([], { maxAgeMs: 30_000 });
    expect(cloud.calls).toEqual(['listRoot', 'listSeriesFolder Books']);
  });

  it('answers a burst with the same requests for 30 seconds, and a caller that must know anew', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const cloud = await connect(new MemoryCloud(MIXED));
      const recent = { maxAgeMs: 30_000 };
      await Promise.all([
        manager.refreshListingFor(['S'], recent),
        manager.refreshListingFor(['S'], recent),
        manager.refreshListingFor([], recent)
      ]);
      await manager.refreshListingFor(['T'], recent);
      expect(cloud.calls).toEqual(['listRoot', 'listSeriesFolder S', 'listSeriesFolder T']);
      await manager.refreshListingFor(['S']);
      expect(cloud.calls.slice(3)).toEqual(['listRoot', 'listSeriesFolder S']);
      vi.setSystemTime(Date.now() + 31_000);
      cloud.calls = [];
      await manager.refreshListingFor(['S'], recent);
      expect(cloud.calls).toEqual(['listRoot', 'listSeriesFolder S']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says so when a request fails, and asks again next time', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    const recent = { maxAgeMs: 30_000 };
    cloud.offline = true;
    expect(await manager.refreshListingFor(['S'], recent)).toBe(false);
    cloud.offline = false;
    expect(await manager.refreshListingFor(['S'], recent)).toBe(true);
  });

  it('asks again when a whole listing overtook it', async () => {
    const cloud = new MemoryCloud(MIXED);
    const provider = cloud.provider();
    const list = provider.listSeriesFolder!.bind(provider);
    let overtake = true;
    provider.listSeriesFolder = async (series) => {
      const listing = await list(series);
      if (overtake) {
        overtake = false;
        await webdavCache.fetch();
      }
      return listing;
    };
    await connect(cloud, provider);
    expect(await manager.refreshListingFor(['S'])).toBe(true);
    expect(cloud.calls.filter((c) => c === 'listSeriesFolder S')).toHaveLength(2);
  });

  it('is a whole listing while the library holds no page folder, as today', async () => {
    const cloud = await connect(new MemoryCloud(ARCHIVES));
    cloud.put('S/Vol 5/001.jpg');
    expect(await manager.refreshListingFor(['S'])).toBe(true);
    expect(cloud.calls).toEqual(['listLibrary']);
    expect(cacheManager.getPageFolder('S/Vol 5')).not.toBeNull();
  });

  it('is one read of the change feed on Google Drive', async () => {
    const cloud = new MemoryCloud(MIXED, 'google-drive', 'Google Drive');
    await connect(
      cloud,
      cloud.provider(),
      driveCache(() => cloud)
    );
    cloud.put('S/Vol 4/001.jpg');
    expect(await manager.refreshListingFor(['S'])).toBe(true);
    expect(cloud.calls).toEqual(['feed']);
    expect(cacheManager.getPageFolder('S/Vol 4')).not.toBeNull();
  });

  it('answers false without a provider', async () => {
    expect(await manager.refreshListingFor(['S'])).toBe(false);
  });
});

describe('what an event costs in listing requests', () => {
  it('renaming a volume into another series: the root and both series', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    await install('T', 'Vol 1');
    await manager.renameVolume('T', 'Vol 1', 'S', 'Vol 9', UUID);
    expect(cloud.listings()).toEqual(['listRoot', 'listSeriesFolder T', 'listSeriesFolder S']);
  });

  it('the same on Google Drive: one read of the feed', async () => {
    const cloud = new MemoryCloud(MIXED, 'google-drive', 'Google Drive');
    await connect(
      cloud,
      cloud.provider(),
      driveCache(() => cloud)
    );
    await install('T', 'Vol 1');
    await manager.renameVolume('T', 'Vol 1', 'S', 'Vol 9', UUID);
    expect(cloud.listings()).toEqual([]);
    expect(cloud.calls.filter((c) => c === 'feed')).toHaveLength(1);
  });

  it('a rename in a library of archives: one whole listing, as today', async () => {
    const cloud = await connect(new MemoryCloud(ARCHIVES));
    await install('T', 'Vol 1');
    await manager.renameVolume('T', 'Vol 1', 'S', 'Vol 9', UUID);
    expect(cloud.listings()).toEqual(['listLibrary']);
  });

  it('a finished server OCR job: its own folder, page folders included', async () => {
    const cloud = await connect(new MemoryCloud(MIXED));
    cloud.put('S/Vol 4/001.jpg');
    cloud.put('S/Vol 1.mokuro', 'read');
    const result = await manager.refreshSeriesFolder('S');
    expect(cloud.listings()).toEqual(['listSeriesFolder S']);
    expect(result?.changed).toEqual(['S/Vol 1.mokuro']);
    expect(cacheManager.getPageFolder('S/Vol 4')).not.toBeNull();
  });
});
