/** The Drive provider's page-folder half, and what it refuses to do to page folders. */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env', () => ({ browser: true }));
vi.mock('../token-manager', () => ({
  tokenManager: {
    isAuthenticated: vi.fn(() => true),
    getAccessToken: vi.fn(async () => 'TOKEN'),
    isBackendMode: vi.fn(() => false),
    renewRejectedToken: vi.fn(async () => ({ kind: 'failed' })),
    initTokenClient: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    token: { subscribe: (run: (token: string) => void) => (run('TOKEN'), () => {}) },
    needsAttention: { subscribe: (run: (on: boolean) => void) => (run(false), () => {}) }
  }
}));
const core = vi.hoisted(() => ({
  uploadFile: vi.fn(async (_request: { mimeType: string }) => ({ fileId: 'up' }))
}));
vi.mock('../../../core/cloud-provider-core-registry', () => ({
  getCloudProviderCore: vi.fn(() => core)
}));
vi.mock('#lib/util/backup.js', () => ({ findFile: vi.fn(async () => null) }));
vi.mock('../../../provider-manager', async () => {
  const { readable } = await import('svelte/store');
  return {
    providerManager: {
      updateStatus: vi.fn(),
      getActiveProvider: vi.fn(() => null),
      status: readable({ hasAnyAuthenticated: true, currentProviderType: null, providers: {} })
    }
  };
});
vi.mock('#lib/metadata/series-file-sync.js', () => ({
  scheduleSeriesFileWrite: vi.fn(),
  reconcileMissingMetadataFiles: vi.fn(async () => {}),
  markListingFresh: vi.fn()
}));
vi.mock('#lib/metadata/catalog-file-sync.js', () => ({ scheduleCatalogFileWrite: vi.fn() }));
vi.mock('#lib/catalog/page-folder-verdicts.js', () => ({
  loadVerdicts: vi.fn(async () => new Map()),
  saveVerdicts: vi.fn(async () => {})
}));

import { generatePlaceholders } from '#lib/catalog/placeholders.js';
import { findFile } from '#lib/util/backup.js';
import { cacheManager } from '../../../cache-manager';
import { filesNotIn, LISTING_FAILED_CODE, PAGE_FOLDER_CODE } from '../../../page-folder-guard';
import { providerManager } from '../../../provider-manager';
import { unifiedCloudManager, type CloudVolumeWithProvider } from '../../../unified-cloud-manager';
import { FakeDrive, refusal } from '../__fixtures__/fake-drive';
import { driveFilesCache } from '../drive-files-cache';
import { googleDriveProvider as provider } from '../google-drive-provider';

let drive: FakeDrive;
const writes = {
  update: vi.fn(async (_params: { fileId: string; resource?: object }) => ({ result: {} })),
  delete: vi.fn(async (_params: { fileId: string }) => ({ result: {} })),
  create: vi.fn(async () => ({ result: { id: 'made' } }))
};
/** The refusal of a delete of what was shown and is not at its place now. */
const CHANGED = /^'Vol 1' has changed in Google Drive .* Nothing was deleted there\. Look again\.$/;
const wrote = () =>
  [writes.update, writes.delete, writes.create].flatMap((write) => write.mock.calls);

/**
 * The next time Drive gets the requests of `like`, the last of them waits. `like` runs
 * once here, to count them.
 */
async function holdLast(like: () => Promise<unknown>) {
  let requests = 0;
  const count = () => void requests++;
  drive.beforeList = count;
  drive.beforeGet = count;
  forgetLookups();
  await like();
  forgetLookups();
  const last = requests;
  requests = 0;
  let now = () => {};
  const held = new Promise<void>((resolve) => (now = resolve));
  let arrived = () => {};
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  const hold = () => {
    if (++requests !== last) return;
    arrived();
    return held;
  };
  drive.beforeList = hold;
  drive.beforeGet = hold;
  return { reached, now };
}

/** One lookup of the reader folders is trusted for 30 s. */
const forgetLookups = () =>
  void ((provider as unknown as { quickReaderIds: null }).quickReaderIds = null);

beforeEach(async () => {
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  vi.clearAllMocks();
  localStorage.clear();
  driveFilesCache.clear();
  forgetLookups();
  drive = new FakeDrive();
  const { gapi } = drive;
  Object.assign(gapi.client.drive.files, writes);
  vi.stubGlobal('gapi', gapi);
  drive.file('S/Vol 1/1.jpg');
  drive.file('S/Vol 1.mokuro');
  drive.file('S/Extras/a.cbz');
  drive.file('Archives/Vol 1.cbz');
  await driveFilesCache.fetch();
  await new Promise((resolve) => setTimeout(resolve, 20));
  drive.resetLog();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('what it never does to a page folder', () => {
  it('refuses to trash a series that holds one, and says so', async () => {
    await expect(provider.deleteSeriesFolder('S')).rejects.toMatchObject({
      code: PAGE_FOLDER_CODE
    });
    expect(wrote()).toEqual([]);
  });

  it.each([
    ['in the other unicode form', '\u304c', '\u304b\u3099'],
    ['in capitals', 'old', 'Old']
  ])('goes by the exact name of a series: another has it %s', async (_what, series, other) => {
    drive.file(`${other}/Vol 1/1.jpg`);
    drive.file(`${series}/Vol 1.cbz`);
    await driveFilesCache.fetch();
    await expect(provider.deleteSeriesFolder(other)).rejects.toMatchObject({
      code: PAGE_FOLDER_CODE
    });
    expect(wrote()).toEqual([]);
    useManager();
    expect(await unifiedCloudManager.deleteSeriesFolder(series)).toEqual({
      succeeded: 1,
      failed: 0
    });
    expect(wrote()).toEqual([[expect.objectContaining({ fileId: drive.folder(series).id })]]);
  });

  it('refuses to rename a series that holds one', async () => {
    await expect(provider.renameFolder('S', 'New')).rejects.toMatchObject({
      code: PAGE_FOLDER_CODE
    });
    expect(wrote()).toEqual([]);
  });

  it('leaves one without pages alone when empty folders are cleaned up', async () => {
    drive.folder('S/Vol 2');
    drive.file('S/Vol 2.mokuro');
    await driveFilesCache.fetch();
    await provider.removeDirectoryIfEmpty('S/Vol 2');
    await provider.removeDirectoryIfEmpty('S');
    expect(wrote()).toEqual([]);
  });

  it('deletes, renames and overwrites no page', async () => {
    const [page] = drive.childrenOf(drive.folder('S/Vol 1').id);
    const file = {
      provider: 'google-drive' as const,
      fileId: page.id,
      path: 'S/Vol 1/1.jpg',
      modifiedTime: '',
      size: 1
    };
    const refused = { code: PAGE_FOLDER_CODE };
    await expect(provider.deleteFile(file)).rejects.toMatchObject(refused);
    await expect(provider.renameFile(file, 'S/Vol 2/1.jpg')).rejects.toMatchObject(refused);
    vi.mocked(findFile).mockResolvedValueOnce(page.id);
    await expect(provider.uploadFile('S/Vol 1/1.jpg', new Blob(['x']))).rejects.toMatchObject({
      code: 'TARGET_EXISTS'
    });
    expect(core.uploadFile).not.toHaveBeenCalled();
    expect(wrote()).toEqual([]);

    // A new page goes in.
    await provider.uploadFile('S/Vol 1/2.jpg', new Blob(['x']));
    expect(core.uploadFile).toHaveBeenCalledTimes(1);
  });

  it('trashes a series of archives as ever', async () => {
    await provider.deleteSeriesFolder('Archives');
    expect(writes.update).toHaveBeenCalledTimes(1);
    expect(writes.update.mock.calls[0][0]).toMatchObject({
      fileId: drive.folder('Archives').id
    });
    expect(writes.delete).not.toHaveBeenCalled();
  });

  it('never takes the parent of a file that lies deeper for the series folder', async () => {
    const deep = drive.file('Group/Series/Vol 1.cbz');
    vi.spyOn(driveFilesCache, 'getDriveFilesBySeries').mockReturnValue([
      {
        provider: 'google-drive',
        fileId: deep.id,
        path: 'Group/Series/Vol 1.cbz',
        modifiedTime: '',
        size: 1,
        parentId: deep.parents![0]
      }
    ]);
    await expect(provider.deleteSeriesFolder('Group')).rejects.toMatchObject({
      code: 'FOLDER_NOT_FOUND'
    });
    expect(wrote()).toEqual([]);
  });
});

describe('deleting from a library in groups', () => {
  beforeEach(async () => {
    for (const name of ['Vol 1.cbz', 'Vol 1.mokuro', 'Vol 2.cbz'])
      drive.file(`Group/Series/${name}`);
    await driveFilesCache.fetch();
    vi.mocked(providerManager.getActiveProvider).mockReturnValue(provider);
    cacheManager.registerCache('google-drive', driveFilesCache);
    cacheManager.setActiveProvider('google-drive');
  });
  const listed = () => driveFilesCache.getBySeries('Series').map((file) => file.path);

  it('takes the files of the volume, and the others stay listed', async () => {
    await unifiedCloudManager.deleteManagedVolume('Series', 'Vol 1');
    expect(wrote()).toHaveLength(2);
    expect(listed()).toEqual(['Series/Vol 2.cbz']);
  });

  it('trashes the folder of the series, and says how many volumes went', async () => {
    const result = await unifiedCloudManager.deleteSeriesFolder('Series');
    expect(result).toEqual({ succeeded: 2, failed: 0 });
    expect(wrote()).toEqual([
      [expect.objectContaining({ fileId: drive.folder('Group/Series').id })]
    ]);
    expect(listed()).toEqual([]);
  });
});

/** Since this device listed the library, another one has worked in it. */
describe.each(['Old', 'Group/Old'])('deleting the series at %s from a stale list', (path) => {
  beforeEach(async () => {
    drive.file(`${path}/Vol 1.cbz`);
    drive.file(`${path}/Vol 1.mokuro`);
    await driveFilesCache.fetch();
    vi.mocked(providerManager.getActiveProvider).mockReturnValue(provider);
    cacheManager.registerCache('google-drive', driveFilesCache);
    cacheManager.setActiveProvider('google-drive');
  });
  const old = () => drive.folder(path);
  const deletes = [
    ['the series', () => unifiedCloudManager.deleteSeriesFolder('Old')],
    ['a volume', () => unifiedCloudManager.deleteManagedVolume('Old', 'Vol 1')]
  ] as const;
  const changes: Record<string, () => unknown> = {
    renamed: () => {
      drive.file(`${path}/Vol 2.cbz`);
      old().name = 'New';
    },
    'renamed in case only': () => (old().name = 'old'),
    'moved into another series': () => (old().parents = [drive.folder('Other').id]),
    'moved out of the library': () =>
      (old().parents = [drive.add({ name: 'Backups', mimeType: old().mimeType }).id]),
    'renamed, and a new one has its name': () => {
      old().name = 'New';
      drive.file(`${path}/Vol 1.cbz`);
    },
    'trashed, and a new one has its name': () => {
      drive.trash(old());
      drive.file('Old/Vol 1.cbz');
    },
    gone: () => drive.trash(old()),
    'gone, beside one that only folds alike': () => {
      for (const name of ['Vol 1.cbz', 'Vol 1.mokuro', 'series.json']) drive.file(`old/${name}`);
      drive.trash(old());
    }
  };

  it.each([['Vol 1.cbz'], ['Vol 1.mokuro', 'Vol 1.cbz']])(
    'a volume: another device sent %s too: neither copy goes',
    async (...names) => {
      for (const name of names) drive.file(`${path}/${name}`);
      const run = () => unifiedCloudManager.deleteManagedVolume('Old', 'Vol 1');
      await expect(run()).rejects.toThrow(CHANGED);
      expect(wrote()).toEqual([]);
      expect(driveFilesCache.getBySeries('Old')).toHaveLength(2 + names.length);
    }
  );

  for (const [what, run] of deletes) {
    for (const [change, make] of Object.entries(changes)) {
      it(`${what}: ${change}: nothing goes, and the user hears why`, async () => {
        make();
        await expect(run()).rejects.toMatchObject({
          code: LISTING_FAILED_CODE,
          message: expect.stringMatching(CHANGED)
        });
        expect(wrote()).toEqual([]);
      });
    }

    it(`${what}: gone, beside a listed one that only folds alike: that one stays`, async () => {
      drive.file('old/Vol 1.cbz');
      await driveFilesCache.fetch();
      drive.trash(old());
      await expect(run()).rejects.toThrow(CHANGED);
      expect(wrote()).toEqual([]);
      expect(driveFilesCache.getBySeries('Old')).toEqual([]);
    });

    it(`${what}: Drive cannot be asked: nothing goes, and the list stays`, async () => {
      drive.beforeList = () => {
        throw refusal(403, 'cannotSay');
      };
      drive.beforeGet = drive.beforeList;
      await expect(run()).rejects.toMatchObject({ code: LISTING_FAILED_CODE });
      expect(wrote()).toEqual([]);
      expect(driveFilesCache.getBySeries('Old')).toHaveLength(2);
    });

    it(`${what}: as it was: it goes`, async () => {
      await run();
      expect(wrote()).not.toEqual([]);
    });

    it(`${what}: another account is signed in by the time Drive answers`, async () => {
      const second = new FakeDrive();
      Object.assign(second.nodes.get('reader')!, { id: 'their-reader' });
      second.nodes.set('their-reader', second.nodes.get('reader')!);
      second.nodes.delete('reader');
      const add = (name: string, parent: string, mimeType: string) =>
        second.add({ name, parents: [parent], mimeType, size: '10' }).id;
      const theirs = add('Old', 'their-reader', drive.folder(path).mimeType);
      add('Vol 1.cbz', theirs, 'application/x-cbz');
      add('Vol 1.mokuro', theirs, 'application/json');

      // All requests of the check before its last are the first account's.
      const release = await holdLast(() => provider.listSeriesFolder('Old'));
      const deleted = run();
      deleted.catch(() => {});
      await release.reached;
      driveFilesCache.clear();
      const { gapi } = second;
      Object.assign(gapi.client.drive.files, writes);
      vi.stubGlobal('gapi', gapi);
      forgetLookups();
      await driveFilesCache.fetch();
      expect(driveFilesCache.getBySeries('Old')).toHaveLength(2);
      release.now();
      await expect(deleted).rejects.toMatchObject({
        code: LISTING_FAILED_CODE,
        message: 'Could not check the folder in Google Drive. Nothing was deleted there.'
      });
      expect(wrote()).toEqual([]);
      expect(driveFilesCache.getBySeries('Old')).toHaveLength(2);
    });
  }
});

describe('after an archive was found to have left its place', () => {
  beforeEach(async () => {
    drive.file('Old/Vol 1.cbz');
    await driveFilesCache.fetch();
    vi.mocked(providerManager.getActiveProvider).mockReturnValue(provider);
    cacheManager.registerCache('google-drive', driveFilesCache);
    cacheManager.setActiveProvider('google-drive');
  });
  const paths = () => driveFilesCache.getAllFiles().map((file) => file.path);

  it.each([
    ['the feed usable', () => {}],
    ['the feed refused', () => Object.assign(driveFilesCache, { feedUnavailable: true })]
  ])('the library is listed in full, %s', async (_what, prepare) => {
    prepare();
    drive.folder('Old').name = 'New';
    await expect(unifiedCloudManager.deleteSeriesFolder('Old')).rejects.toThrow(CHANGED);
    expect(paths()).not.toContain('Old/Vol 1.cbz');
    await vi.waitFor(() => expect(paths()).toContain('New/Vol 1.cbz'));
    expect(wrote()).toEqual([]);
  });

  it('nobody else asks the feed, which could not bring it back', async () => {
    drive.folder('Old').name = 'New';
    await driveFilesCache.listSeriesFolder('Old', ['reader']);
    expect(driveFilesCache.changeFeedUsable()).toBe(false);
    expect(await driveFilesCache.refreshFromChanges()).toBe('reset');
    expect(paths()).toContain('New/Vol 1.cbz');
  });

  it('also when a whole listing was under way that had read the old name', async () => {
    const release = await holdLast(() => driveFilesCache.fetch());
    const listing = driveFilesCache.fetch();
    await release.reached;
    drive.beforeList = () => {};
    drive.beforeGet = () => {};
    drive.folder('Old').name = 'New';
    await expect(unifiedCloudManager.deleteSeriesFolder('Old')).rejects.toThrow(CHANGED);
    release.now();
    await listing;
    await vi.waitFor(() => expect(paths()).toContain('New/Vol 1.cbz'));
    await vi.waitFor(() => expect(driveFilesCache.changeFeedUsable()).toBe(true));
    expect(await driveFilesCache.refreshFromChanges()).toBe('unchanged');
  });
});

describe('deleting the archives of a series with a page folder', () => {
  it('counts two archives of one path, whose sidecars are the same, as gone', async () => {
    drive.file('Old/Vol 2.cbz');
    drive.file('Old/Vol 2.cbz');
    drive.file('Old/Vol 2.mokuro');
    drive.file('Old/Vol 3.cbz');
    drive.file('Old/Vol 9/1.jpg');
    await driveFilesCache.fetch();
    vi.mocked(providerManager.getActiveProvider).mockReturnValue(provider);
    cacheManager.registerCache('google-drive', driveFilesCache);
    cacheManager.setActiveProvider('google-drive');
    writes.delete.mockImplementation(async ({ fileId }) => {
      if (!drive.nodes.has(fileId)) throw refusal(404, 'notFound');
      drive.trash(drive.nodes.get(fileId)!);
      return { result: {} };
    });
    const result = await unifiedCloudManager.deleteSeriesFolder('Old');
    writes.delete.mockImplementation(async () => ({ result: {} }));
    expect(result).toEqual({ succeeded: 3, failed: 0, pageFoldersKept: 1 });
    expect(driveFilesCache.getBySeries('Old')).toEqual([]);
    expect(drive.childrenOf(drive.folder('Old').id).map(({ name }) => name)).toEqual(['Vol 9']);
  });
});

/** What the manager does with the account behind it, whole. */
const useManager = () => {
  vi.mocked(providerManager.getActiveProvider).mockReturnValue(provider);
  cacheManager.registerCache('google-drive', driveFilesCache);
  cacheManager.setActiveProvider('google-drive');
};
const names = (path: string) => drive.childrenOf(drive.folder(path).id).map(({ name }) => name);

/** So much later that no answer from before counts, those of the tests before included. */
let minutes = 0;
const later = () => {
  minutes += 1;
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + minutes * 60_000 });
};

describe('while the first listing of the session is under way', () => {
  beforeEach(async () => {
    drive.file('Old/Vol 1.cbz');
    useManager();
    driveFilesCache.clear();
    forgetLookups();
    writes.update.mockImplementation(async ({ fileId, resource }) => ({
      result: { id: fileId, ...resource }
    }));
  });
  afterEach(() => {
    writes.update.mockImplementation(async () => ({ result: {} }));
    vi.useRealTimers();
  });

  it.each([
    ['a volume', () => unifiedCloudManager.renameVolume('Old', 'Vol 1', 'New', 'Vol 1')],
    ['a series', () => unifiedCloudManager.renameSeries('Old', 'New')]
  ])('%s is renamed once it has landed', async (_what, rename) => {
    const listing = driveFilesCache.fetch();
    await rename();
    await listing;
    expect(writes.update).toHaveBeenCalledTimes(1);
  });

  it('nothing is renamed in the cloud when the user signs out before it lands', async () => {
    const release = await holdLast(() => driveFilesCache.fetch());
    driveFilesCache.clear();
    const renamed = unifiedCloudManager.renameSeries('Old', 'New');
    await release.reached;
    driveFilesCache.clear();
    release.now();
    expect(await renamed).toMatchObject({ changed: 0 });
    expect(wrote()).toEqual([]);
  });

  it('a sidecar goes up in an account whose reader folder is only just being made', async () => {
    const library = [...drive.nodes];
    drive.nodes.clear();
    await driveFilesCache.fetch();
    later();
    const release = await holdLast(() => provider.listSeriesFolder('New'));
    const sent = unifiedCloudManager.uploadFile('New/Vol 1.mokuro', new Blob(['x']));
    sent.catch(() => {});
    await release.reached;
    // Another upload has made the folder, and a listing has seen it.
    for (const [id, node] of library) drive.nodes.set(id, node);
    drive.beforeList = () => {};
    drive.beforeGet = () => {};
    await driveFilesCache.fetch();
    release.now();
    await sent;
    expect(core.uploadFile).toHaveBeenCalledTimes(1);
  });
});

describe('before a sidecar goes up, when Drive cannot say what is new', () => {
  beforeEach(async () => {
    drive.file('Old/Vol 1.cbz');
    await driveFilesCache.fetch();
    useManager();
    later();
    drive.tell(drive.file('Old/Vol 2/1.jpg'), drive.file('Old/Vol 2.mokuro'));
    drive.tell(drive.folder('Old/Vol 2'));
  });
  afterEach(() => vi.useRealTimers());
  const offline = (on: boolean) => {
    const fail = () => {
      if (on) throw refusal(403, 'cannotSay');
    };
    Object.assign(drive, { beforeFeed: fail, beforeList: fail, beforeGet: fail });
  };
  const send = () => unifiedCloudManager.uploadFile('Old/Vol 2.mokuro', new Blob(['x']));

  it('nothing does, and the next one asks again', async () => {
    offline(true);
    await expect(send()).rejects.toMatchObject({ code: LISTING_FAILED_CODE });
    await expect(send()).rejects.toMatchObject({ code: LISTING_FAILED_CODE });
    offline(false);
    await expect(send()).rejects.toMatchObject({ code: PAGE_FOLDER_CODE });
    expect(core.uploadFile).not.toHaveBeenCalled();
  });

  it('a refresh that failed says so', async () => {
    offline(true);
    expect(await driveFilesCache.refreshFromChanges()).toBe('failed');
    expect(await unifiedCloudManager.refreshListingFor(['Old'])).toBe(false);
    offline(false);
    expect(await unifiedCloudManager.refreshListingFor(['Old'])).toBe(true);
    expect(cacheManager.getPageFolder('Old/Vol 2')).not.toBeNull();
  });
});

describe('volumes that lie in the reader folder itself', () => {
  const LOOSE = 'mokuro-reader';
  beforeEach(async () => {
    for (const name of ['Loose 1.cbz', 'Loose 1.mokuro', 'Loose 2.cbz', 'volume-data.json'])
      drive.file(name);
    await driveFilesCache.fetch();
    useManager();
    writes.delete.mockImplementation(async ({ fileId }) => {
      drive.trash(drive.nodes.get(fileId)!);
      return { result: {} };
    });
  });
  afterEach(() => void writes.delete.mockImplementation(async () => ({ result: {} })));
  const files = () => names('').filter((name) => name.includes('.'));

  it('go one by one', async () => {
    await unifiedCloudManager.deleteManagedVolume(LOOSE, 'Loose 1');
    expect(files()).toEqual(['Loose 2.cbz', 'volume-data.json']);
    expect(writes.update).not.toHaveBeenCalled();
    expect(driveFilesCache.getBySeries(LOOSE).map((file) => file.path)).toEqual([
      `${LOOSE}/Loose 2.cbz`
    ]);
  });

  it('go together, and the reader folder never does', async () => {
    const result = await unifiedCloudManager.deleteSeriesFolder(LOOSE);
    expect(result).toEqual({ succeeded: 2, failed: 0 });
    expect(files()).toEqual(['volume-data.json']);
    expect(names('')).toContain('Archives');
    expect(writes.update).not.toHaveBeenCalled();
  });

  it('the provider refuses to take the folder, whoever asks', async () => {
    await expect(provider.deleteSeriesFolder(LOOSE)).rejects.toMatchObject({
      code: 'FOLDER_NOT_FOUND'
    });
    expect(wrote()).toEqual([]);
  });
});

describe('deleting a series whose folder is not its alone', () => {
  beforeEach(async () => {
    for (const path of [
      'Group/Vol 1.cbz',
      'Group/Vol 1.mokuro',
      'Group/series.json',
      'Group/Two/Vol 1.cbz',
      'Group/Three/Vol 1.cbz',
      'Group/Three/Vol 2/1.jpg'
    ])
      drive.file(path);
    useManager();
    writes.delete.mockImplementation(async ({ fileId }) => {
      drive.trash(drive.nodes.get(fileId)!);
      return { result: {} };
    });
  });
  afterEach(() => void writes.delete.mockImplementation(async () => ({ result: {} })));

  it.each(['Group', 'Shelf/Group'])('%s: only what lies in it goes', async (path) => {
    if (path !== 'Group') drive.folder('Group').parents = [drive.folder('Shelf').id];
    await driveFilesCache.fetch();
    const result = await unifiedCloudManager.deleteSeriesFolder('Group');
    expect(result).toMatchObject({ succeeded: 1, failed: 0 });
    expect(names(path).sort()).toEqual(['Three', 'Two']);
    expect(names(`${path}/Three`).sort()).toEqual(['Vol 1.cbz', 'Vol 2']);
    expect(writes.update).not.toHaveBeenCalled();
    expect(driveFilesCache.getBySeries('Two')).toHaveLength(1);
  });

  it('nor when it holds a page folder of its own', async () => {
    drive.file('Group/Vol 5/1.jpg');
    await driveFilesCache.fetch();
    const result = await unifiedCloudManager.deleteSeriesFolder('Group');
    expect(result).toMatchObject({ succeeded: 1, failed: 0 });
    expect(names('Group').sort()).toEqual(['Three', 'Two', 'Vol 5', 'series.json']);
    expect(names('Group/Two')).toEqual(['Vol 1.cbz']);
  });

  it('a series in two folders loses the files of both, and no folder', async () => {
    drive.file('Archives/notes.txt');
    drive.file('Shelf/Archives/Vol 2.cbz');
    await driveFilesCache.fetch();
    const result = await unifiedCloudManager.deleteSeriesFolder('Archives');
    expect(result).toEqual({ succeeded: 2, failed: 0 });
    expect(names('Archives')).toEqual(['notes.txt']);
    expect(names('Shelf/Archives')).toEqual([]);
    expect(writes.update).not.toHaveBeenCalled();
  });
});

/** Deletes and renames that Drive carries out, so that what is left can be looked at. */
const carryOut = () => {
  beforeEach(() => {
    writes.delete.mockImplementation(async ({ fileId }) => {
      drive.trash(drive.nodes.get(fileId)!);
      return { result: {} };
    });
    writes.update.mockImplementation(async (params) => {
      const { fileId, resource, addParents } = params as typeof params & { addParents?: string };
      const node = Object.assign(drive.nodes.get(fileId)!, resource);
      if (addParents) node.parents = [addParents];
      if (node.trashed) drive.trash(node);
      return { result: { ...node } };
    });
  });
  afterEach(() => {
    writes.delete.mockImplementation(async () => ({ result: {} }));
    writes.update.mockImplementation(async () => ({ result: {} }));
  });
};
const FOLDER = 'application/vnd.google-apps.folder';
/** A folder outside `mokuro-reader`. */
const outsideOf = (name: string, parent?: string) =>
  drive.add({ name, mimeType: FOLDER, ...(parent ? { parents: [parent] } : {}) });

describe('deleting a series whose folder holds a library of its own', () => {
  carryOut();
  beforeEach(useManager);
  const places: Record<string, () => { series: string; top: string }> = {
    'outside the library': () => ({ series: 'Manga', top: outsideOf('Manga').id }),
    'in the library': () => ({ series: 'Backup', top: drive.folder('Backup').id })
  };
  describe.each(Object.entries(places))('%s', (_where, make) => {
    it.each([
      ['archives', []],
      ['a page folder too', ['Vol 2/1.jpg', 'Vol 2.mokuro']],
      ['nothing yet', null]
    ])('with %s: it stays, and what is loose goes', async (_what, more) => {
      const { series, top } = make();
      drive.fileIn(drive.nodes.get(top)!, 'Extra 1.cbz');
      const nested = outsideOf('mokuro-reader', top);
      if (more) {
        const two = outsideOf('Two', nested.id);
        drive.fileIn(two, 'Vol 1.cbz');
        drive.fileIn(nested, 'volume-data.json');
        for (const path of more) {
          const [name, page] = path.split('/');
          drive.fileIn(page ? outsideOf(name, two.id) : two, page ?? name);
        }
      }
      await driveFilesCache.fetch();
      const before = driveFilesCache.getBySeries('Two').map((file) => file.path);
      const held = [...drive.nodes.keys()].length;
      expect(await unifiedCloudManager.deleteSeriesFolder(series)).toEqual({
        succeeded: 1,
        failed: 0
      });
      expect([...drive.nodes.keys()]).toHaveLength(held - 1);
      expect(drive.childrenOf(top).map(({ name }) => name)).toEqual(['mokuro-reader']);
      expect(driveFilesCache.getBySeries(series)).toEqual([]);
      expect(driveFilesCache.getBySeries('Two').map((file) => file.path)).toEqual(before);
    });
  });
});

describe('a series with a page folder, and archives in another folder of its name', () => {
  carryOut();
  const deleteSeries = () => unifiedCloudManager.deleteSeriesFolder('Old');
  const deleteVolume = () => unifiedCloudManager.deleteManagedVolume('Old', 'Vol 1');
  const cards = () => {
    const files = new Map<string, CloudVolumeWithProvider[]>();
    for (const file of driveFilesCache.getAllFiles()) {
      const series = file.path.split('/')[0];
      files.set(series, [...(files.get(series) ?? []), file]);
    }
    return generatePlaceholders(files, [])
      .map((card) => `${card.series_title}/${card.volume_title}`)
      .filter((card) => card.startsWith('Old/'));
  };

  describe.each([
    ['outside the library', () => outsideOf('Old', outsideOf('Outside').id)],
    ['in a group', () => drive.folder('Shelf/Old')]
  ])('%s', (_where, make) => {
    let folder: ReturnType<typeof make>;
    beforeEach(async () => {
      folder = make();
      drive.fileIn(folder, 'Vol 1.cbz');
      drive.fileIn(folder, 'Vol 1.mokuro');
      drive.file('Old/Vol 2/1.jpg');
      drive.file('Old/Vol 2.mokuro');
      await driveFilesCache.fetch();
      useManager();
    });
    const left = () => drive.childrenOf(folder.id).map(({ name }) => name);

    it('has its card, and is in the cloud', () => {
      expect(cards()).toEqual(['Old/Vol 1']);
      expect(unifiedCloudManager.existsInCloud('Old', 'Vol 1')).toBe(true);
    });

    it('a delete of the volume takes its files', async () => {
      await deleteVolume();
      expect(left()).toEqual([]);
      expect(names('Old').sort()).toEqual(['Vol 2', 'Vol 2.mokuro']);
      expect(driveFilesCache.getBySeries('Old').map(({ path }) => path)).toEqual([
        'Old/Vol 2.mokuro'
      ]);
    });

    it('a delete of the series takes them too, and says that the page folder stays', async () => {
      expect(await deleteSeries()).toEqual({ succeeded: 1, failed: 0, pageFoldersKept: 1 });
      expect(left()).toEqual([]);
      expect(drive.nodes.has(folder.id)).toBe(true);
      expect(names('Old').sort()).toEqual(['Vol 2', 'Vol 2.mokuro']);
    });

    it('a rename moves them', async () => {
      expect(await unifiedCloudManager.renameVolume('Old', 'Vol 1', 'Old', 'Vol 3')).toBe(2);
      expect(left()).toEqual([]);
      expect(names('Old').sort()).toEqual(['Vol 2', 'Vol 2.mokuro', 'Vol 3.cbz', 'Vol 3.mokuro']);
    });

    it('a fresh listing of the series loses nothing', async () => {
      const before = driveFilesCache.listing.read();
      await driveFilesCache.replaceFolderEntries('Old', () => provider.listSeriesFolder('Old'));
      expect(driveFilesCache.listing.read()).toBe(before);
    });
  });

  it('takes no folder of archives for a page folder of the same path in another library', async () => {
    drive.file('Old/Vol 2/1.jpg');
    drive.file('Old/Vol 1.cbz');
    const old = outsideOf('Old', outsideOf('mokuro-reader', outsideOf('Backup').id).id);
    drive.fileIn(outsideOf('Vol 2', old.id), 'Side.cbz');
    await driveFilesCache.fetch();
    useManager();
    const before = driveFilesCache.listing.read();
    await driveFilesCache.replaceFolderEntries('Old', () => provider.listSeriesFolder('Old'));
    expect(driveFilesCache.listing.read()).toBe(before);
    await deleteVolume();
    expect(driveFilesCache.getBySeries('Old')).toEqual([]);
    expect(driveFilesCache.getBySeries('Vol 2').map(({ path }) => path)).toEqual([
      'Vol 2/Side.cbz'
    ]);
  });

  it.each(['Shelf/Extras/a.jpg', 'Shelf/Gone/Vol 1.webp', 'Shelf/Vol 9/1.jpg'])(
    '%s hides no series of its group',
    async (picture) => {
      drive.file('Shelf/Old/Vol 1.cbz');
      drive.file(picture);
      await driveFilesCache.fetch();
      expect(driveFilesCache.listing.getPageFolders('Shelf')).toHaveLength(1);
      expect(cards()).toEqual(['Old/Vol 1']);
    }
  );
});

describe('a series called like the beginning of another folder', () => {
  it('leaves that one listed: a name in Drive may hold a slash', async () => {
    drive.file('Fate/Vol 1.cbz');
    drive.fileIn(outsideOf('Fate/Zero', 'reader'), 'Vol 1.cbz');
    await driveFilesCache.fetch();
    useManager();
    await unifiedCloudManager.deleteManagedVolume('Fate', 'Vol 1');
    expect(driveFilesCache.getBySeries('Fate')).toEqual([]);
    expect(driveFilesCache.getBySeries('Fate/Zero')).toHaveLength(1);
    expect(wrote()).toHaveLength(1);
  });
});

describe('a volume that is not where its card had it', () => {
  carryOut();
  beforeEach(async () => {
    drive.file('Old/Vol 1.cbz');
    drive.file('Old/Vol 2.cbz');
    await driveFilesCache.fetch();
    useManager();
  });
  const remove = () => unifiedCloudManager.deleteManagedVolume('Old', 'Vol 1');
  const archive = () => drive.childrenOf(drive.folder('Old').id)[0];

  it.each([
    ['moved', () => void (archive().parents = [drive.folder('New').id])],
    ['renamed', () => void (archive().name = 'Vol 01.cbz')],
    ['in the trash', () => drive.trash(archive())]
  ])('is not said to be deleted: %s', async (_what, change) => {
    change();
    const before = drive.nodes.size;
    await expect(remove()).rejects.toMatchObject({
      code: LISTING_FAILED_CODE,
      message: expect.stringMatching(CHANGED)
    });
    expect(drive.nodes.size).toBe(before);
    expect(wrote()).toEqual([]);
  });

  it('a second try goes by the list as it is by then', async () => {
    drive.trash(archive());
    drive.file('Old/Vol 1.cbz');
    await expect(remove()).rejects.toThrow(CHANGED);
    await remove();
    expect(names('Old')).toEqual(['Vol 2.cbz']);
  });

  it.each(['Old', 'Old, and one of its name beside it'])(
    'an archive in capitals (`.CBZ`) is one, in %s',
    async (where) => {
      const twin = where === 'Old' ? drive.folder('Old') : drive.twin('Old');
      drive.fileIn(twin, 'Vol 7.CBZ');
      await driveFilesCache.fetch();
      expect(driveFilesCache.getBySeries('Old')).toHaveLength(3);
      await unifiedCloudManager.deleteManagedVolume('Old', 'Vol 7');
      expect(driveFilesCache.getBySeries('Old')).toHaveLength(2);
      expect(await unifiedCloudManager.deleteSeriesFolder('Old')).toEqual({
        succeeded: 2,
        failed: 0
      });
    }
  );
});

describe('the listing of one series, and the cache', () => {
  /** The same numbers for the same seed (mulberry32). */
  const numbersOf = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const FOLDERS = ['Old', 'old', 'Group', 'Vol 1', 'Vol 2', 'mokuro-reader', 'A/B', 'history'];
  const FILES = ['Vol 1.cbz', 'Vol 1.CBZ', 'Vol 2.cbz', 'Vol 1.mokuro', 'Vol 1.webp', '1.jpg'];
  const OTHERS = ['a.cbr', 'series.json', 'notes.txt', '._Vol 1.cbz'];

  /** Where they differ, a delete of what is shown is refused for ever. */
  const SEEDS = Number(process.env.DRIVE_SEEDS ?? 60);
  it(`have the same archives at the same place (${SEEDS} libraries)`, async () => {
    const differs: string[] = [];
    let compared = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const next = numbersOf(seed);
      const pick = <T>(from: readonly T[]) => from[Math.floor(next() * from.length)];
      drive = new FakeDrive();
      vi.stubGlobal('gapi', drive.gapi);
      const folders = [drive.nodes.get('reader')!];
      for (let i = 0; i < 9; i++) {
        folders.push(outsideOf(pick(FOLDERS), next() < 0.12 ? undefined : pick(folders).id));
      }
      for (let i = 0; i < 18; i++) {
        drive.fileIn(pick(folders), pick(next() < 0.85 ? FILES : OTHERS));
      }
      driveFilesCache.clear();
      forgetLookups();
      await driveFilesCache.fetch();
      for (const [series, held] of driveFilesCache.listing.read()) {
        const archives = held.filter(({ path }) => /\.cbz$/i.test(path));
        if (archives.length === 0) continue;
        compared += archives.length;
        const { filed } = await provider.listSeriesFolder(series);
        const missing = filesNotIn(archives, filed!).map(({ path }) => path);
        if (missing.length > 0) differs.push(`${seed}: ${series}: ${missing}`);
      }
    }
    expect(differs).toEqual([]);
    expect(compared).toBeGreaterThan(SEEDS);
  });
});

describe('duplicates: files of one path, of which one stays', () => {
  carryOut();
  let copies: ReturnType<typeof drive.file>[];
  beforeEach(async () => {
    copies = ['Vol 1.cbz', 'Vol 1.cbz', 'Vol 2.cbz', 'Vol 2.cbz'].map((name) =>
      drive.fileIn(drive.folder('Old'), name)
    );
    await driveFilesCache.fetch();
    useManager();
    drive.resetLog();
  });
  /** The second copy of each volume, as the series page takes them. */
  const duplicates = () => {
    const ids = [copies[1].id, copies[3].id];
    return driveFilesCache.getBySeries('Old').filter((file) => ids.includes(file.fileId));
  };

  it('go after one listing', async () => {
    forgetLookups();
    await provider.listSeriesFolder('Old');
    const perListing = drive.lists.length;
    drive.resetLog();
    forgetLookups();
    expect(await unifiedCloudManager.deleteFiles(duplicates())).toEqual({
      succeeded: 2,
      failed: 0
    });
    expect(drive.childrenOf(drive.folder('Old').id)).toEqual([copies[0], copies[2]]);
    expect(drive.lists).toHaveLength(perListing);
  });

  it('counts one that Drive would not delete', async () => {
    writes.delete.mockRejectedValueOnce(refusal(403, 'forbidden'));
    expect(await unifiedCloudManager.deleteFiles(duplicates())).toEqual({
      succeeded: 1,
      failed: 1
    });
  });

  it.each([
    ['one of them', 3],
    ['the copy that would stay', 0]
  ])('none goes when %s has left', async (_what, index) => {
    const shown = duplicates();
    drive.trash(copies[index]);
    await expect(unifiedCloudManager.deleteFiles(shown)).rejects.toThrow(
      /^'Vol [12]' has changed in Google Drive .* Nothing was deleted there/
    );
    if (index === 0) {
      await driveFilesCache.fetch();
      drive.trash(copies[2]);
      const [, second] = shown;
      await expect(unifiedCloudManager.deleteFile(second)).rejects.toThrow(/^'Vol 2' has changed/);
    }
    expect(wrote()).toEqual([]);
  });
});

describe('a folder of the same name elsewhere that only holds images', () => {
  const outside = (...held: string[]) => {
    const old = outsideOf('Old', outsideOf('Outside').id);
    for (const name of held) drive.fileIn(old, name);
    return old;
  };
  const deletes = [
    ['the series', () => unifiedCloudManager.deleteSeriesFolder('Old')],
    ['a volume', () => unifiedCloudManager.deleteManagedVolume('Old', 'Vol 1')]
  ] as const;
  beforeEach(useManager);

  for (const [what, run] of deletes) {
    it.each(['Vol 1.webp', 'Vol 9.webp', 'IMG_1.jpg'])(
      `${what}: it keeps %s, and is in nobody's way`,
      async (image) => {
        const old = outside(image);
        drive.file('Old/Vol 1.cbz');
        await driveFilesCache.fetch();
        await run();
        const touched = wrote().map(([params]) => (params as { fileId: string }).fileId);
        const own = drive.folder('Old');
        expect(touched).toEqual([what === 'a volume' ? drive.childrenOf(own.id)[0].id : own.id]);
        expect(drive.childrenOf(old.id)).toHaveLength(1);
      }
    );

    it(`${what}: its archive gone and pages come, the series was replaced`, async () => {
      const old = outside('Vol 1.cbz');
      await driveFilesCache.fetch();
      drive.trash(drive.childrenOf(old.id)[0]);
      drive.fileIn(old, '1.jpg');
      await expect(run()).rejects.toMatchObject({ code: LISTING_FAILED_CODE });
      expect(wrote()).toEqual([]);
    });
  }
});

describe('the library half', () => {
  it('asks again for a reader folder that was not there yet', async () => {
    vi.mocked(providerManager.getActiveProvider).mockReturnValue(provider);
    cacheManager.registerCache('google-drive', driveFilesCache);
    cacheManager.setActiveProvider('google-drive');
    const { nodes } = drive;
    const library = [...nodes];
    nodes.clear();
    driveFilesCache.clear();
    await driveFilesCache.fetch();
    expect(await provider.listRoot()).toEqual({ files: [], folders: [] });
    // The first upload makes it, and is in the cache by its receipt.
    for (const [id, node] of library) nodes.set(id, node);
    const archive = drive.childrenOf(drive.folder('Archives').id)[0];
    driveFilesCache.add('Archives/Vol 1.cbz', {
      provider: 'google-drive',
      fileId: archive.id,
      path: 'Archives/Vol 1.cbz',
      modifiedTime: archive.modifiedTime!,
      modifiedTimeProvisional: false,
      size: 10,
      parentId: archive.parents![0]
    });
    await unifiedCloudManager.deleteManagedVolume('Archives', 'Vol 1');
    expect(wrote()).toHaveLength(1);
  });

  it('lists the library, one series and the root', async () => {
    const library = await provider.listLibrary();
    expect(library.files.map((file) => file.path).sort()).toEqual([
      'Archives/Vol 1.cbz',
      'Extras/a.cbz',
      'S/Vol 1.mokuro'
    ]);
    expect(library.pageFolders.map((folder) => folder.path)).toEqual(['S/Vol 1']);

    const series = await provider.listSeriesFolder('S');
    expect(series.files.map((file) => file.path).sort()).toEqual([
      'S/Extras/a.cbz',
      'S/Vol 1.mokuro'
    ]);
    expect(series.pageFolders.map((folder) => folder.path)).toEqual(['S/Vol 1']);
    expect(series.otherFolders).toEqual([]);

    expect((await provider.listRoot()).folders.sort()).toEqual(['Archives', 'S']);
  });

  it('finds or makes a folder in the one it is given, and looks for none above it', async () => {
    const volume = drive.folder('S/Vol 1');
    const inside = drive.folder('S/Vol 1/a');
    expect(await provider.prepareUploadTarget('a', volume.id)).toEqual({
      seriesFolderId: inside.id
    });
    expect(await provider.prepareUploadTarget('b', volume.id)).toEqual({ seriesFolderId: 'made' });
    expect(writes.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ resource: expect.objectContaining({ parents: [volume.id] }) })
    );
    expect(drive.lists.filter(({ q }) => !q.includes(`'${volume.id}' in parents`))).toEqual([]);
  });

  it('answers an account without a reader folder with nothing', async () => {
    drive.nodes.clear();
    expect(await provider.listSeriesFolder('S')).toEqual({
      files: [],
      filed: [],
      pageFolders: [],
      otherFolders: []
    });
    expect(await provider.listRoot()).toEqual({ files: [], folders: [] });
  });

  it('tells a failed listing from an empty one', async () => {
    drive.beforeList = () => {
      throw { status: 404, result: {} };
    };
    await expect(provider.listLibrary()).rejects.toMatchObject({ code: 'LIST_FAILED' });
    await expect(provider.listSeriesFolder('S')).rejects.toThrow();
    await expect(provider.listRoot()).rejects.toThrow();
  });
});

describe('another account', () => {
  it('is not asked with the folders of the one before', async () => {
    await provider.listRoot();
    await provider.logout();
    drive.nodes.clear();
    drive.add({
      id: 'other',
      name: 'mokuro-reader',
      mimeType: 'application/vnd.google-apps.folder'
    });
    drive.fileIn(drive.nodes.get('other')!, 'profiles.json');
    expect((await provider.listRoot()).files.map((file) => file.path)).toEqual(['profiles.json']);
  });
});

describe('uploads', () => {
  it('stores the true type of every image, which the listing leaves out by', async () => {
    const types: Record<string, string> = {};
    for (const name of [
      'a.png',
      'a.avif',
      'a.jxl',
      'a.JPG',
      'a.webp',
      'a.cbz',
      'a.mokuro',
      'a.json'
    ]) {
      await provider.uploadFile(`Archives/${name}`, new Blob(['x']));
      types[name] = core.uploadFile.mock.lastCall![0].mimeType;
    }
    expect(types).toEqual({
      'a.png': 'image/png',
      'a.avif': 'image/avif',
      'a.jxl': 'image/jxl',
      'a.JPG': 'image/jpeg',
      'a.webp': 'image/webp',
      'a.cbz': 'application/x-cbz',
      'a.mokuro': 'application/x-cbz',
      'a.json': 'application/json'
    });
  });
});
