/** The Drive provider's page-folder half, and what it refuses to do to page folders. */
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
vi.mock('../../../provider-manager', () => ({
  providerManager: { updateStatus: vi.fn(), getActiveProvider: vi.fn(() => null) }
}));
vi.mock('#lib/catalog/page-folder-verdicts.js', () => ({
  loadVerdicts: vi.fn(async () => new Map()),
  saveVerdicts: vi.fn(async () => {})
}));

import { findFile } from '#lib/util/backup.js';
import { PAGE_FOLDER_CODE } from '../../../page-folder-guard';
import { FakeDrive } from '../__fixtures__/fake-drive';
import { driveFilesCache } from '../drive-files-cache';
import { googleDriveProvider as provider } from '../google-drive-provider';

let drive: FakeDrive;
const writes = {
  update: vi.fn(async (_params: { fileId: string; resource?: object }) => ({ result: {} })),
  delete: vi.fn(async (_params: { fileId: string }) => ({ result: {} })),
  create: vi.fn(async () => ({ result: { id: 'made' } }))
};
const wrote = () =>
  [writes.update, writes.delete, writes.create].flatMap((write) => write.mock.calls);

beforeEach(async () => {
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  vi.clearAllMocks();
  localStorage.clear();
  driveFilesCache.clear();
  // One lookup of the reader folders is trusted for 30 s: not across tests.
  (provider as unknown as { quickReaderIds: null }).quickReaderIds = null;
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
  it('refuses to trash a series that holds one, in either unicode form, and says so', async () => {
    const [composed, decomposed] = ['\u304c', '\u304b\u3099'];
    drive.file(`${decomposed}/Vol 1/1.jpg`);
    drive.file(`${composed}/Vol 1.cbz`);
    await driveFilesCache.fetch();
    for (const series of ['S', composed, decomposed]) {
      await expect(provider.deleteSeriesFolder(series)).rejects.toMatchObject({
        code: PAGE_FOLDER_CODE
      });
    }
    expect(wrote()).toEqual([]);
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

describe('the library half', () => {
  it('lists the library, one series and the root', async () => {
    const library = await provider.listLibrary();
    expect(library.files.map((file) => file.path).sort()).toEqual([
      'Archives/Vol 1.cbz',
      'S/Extras/a.cbz',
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

  it('answers an account without a reader folder with nothing', async () => {
    drive.nodes.clear();
    expect(await provider.listSeriesFolder('S')).toEqual({
      files: [],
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
