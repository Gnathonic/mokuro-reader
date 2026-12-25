import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';

// Constructor should not attempt to restore a stored handle in tests.
vi.mock('$app/env', () => ({ browser: false }));

import { FilesystemProvider } from '../filesystem-provider';
import { ProviderError } from '../../../provider-interface';
import {
  refreshCloudBunkoMarker,
  resetCloudBunkoMarkersForTest
} from '#lib/catalog/cloud-bunko-marker.js';
import { servedMarker } from '#lib/catalog/__fixtures__/bunko-marker.js';
import { FakeDirHandle, FakeFileHandle, readTree, seedFile } from './fake-directory';

function makeProvider(root: FakeDirHandle): FilesystemProvider {
  const provider = new FilesystemProvider();
  // Inject the fake root directly (private field, set via cast for the test).
  (provider as unknown as { rootHandle: FileSystemDirectoryHandle }).rootHandle =
    root as unknown as FileSystemDirectoryHandle;
  return provider;
}

describe('FilesystemProvider.renameFolder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('moves files and removes the old folder on a normal rename', async () => {
    const root = new FakeDirHandle('');
    await seedFile(root, 'Naruto/v1.cbz', 'NARUTO-V1');
    const provider = makeProvider(root);

    await provider.renameFolder('Naruto', 'Boruto');

    const paths = (await provider.listCloudVolumes()).map((v) => v.path);
    expect(paths).toContain('Boruto/v1.cbz');
    expect(paths).not.toContain('Naruto/v1.cbz');
    expect(root.children.has('Naruto')).toBe(false);
  });

  it('does not destroy data when the new path nests under the old folder', async () => {
    const content = 'NARUTO-V1';
    const expectedSize = new Blob([content]).size;
    const root = new FakeDirHandle('');
    await seedFile(root, 'Naruto/v1.cbz', content);
    const provider = makeProvider(root);

    // e.g. a user renames series "Naruto" to "Naruto/Archive" (free-text input).
    await provider.renameFolder('Naruto', 'Naruto/Archive');

    const vols = await provider.listCloudVolumes();
    const moved = vols.find((v) => v.path === 'Naruto/Archive/v1.cbz');
    expect(moved, 'the renamed file must still exist').toBeDefined();

    // ...and its bytes must be intact (not truncated/destroyed by the cleanup
    // that, with the bug, recursively deleted the whole old folder).
    expect(moved!.size).toBe(expectedSize);
  });
});

function notAllowed(): Error {
  const e = new Error('The request is not allowed');
  e.name = 'NotAllowedError';
  return e;
}

describe('a write that fails', () => {
  it.each([
    ['of a new file: no empty one is listed as the backup', {}],
    ['of one that was there: it stays', { 'S/Vol 1.cbz': 'OLD' }]
  ])('%s', async (_what, before: Record<string, string>) => {
    const root = new FakeDirHandle('');
    await seedFile(root, 'S/Vol 2.cbz', 'V2');
    for (const [path, body] of Object.entries(before)) await seedFile(root, path, body);
    const open = vi.spyOn(FakeFileHandle.prototype, 'createWritable');
    open.mockRejectedValueOnce(
      Object.assign(new Error('disk full'), { name: 'QuotaExceededError' })
    );
    const upload = makeProvider(root).uploadFile('S/Vol 1.cbz', new Blob(['NEW']));
    await expect(upload).rejects.toThrow(/disk full/);
    expect(await readTree(root)).toEqual({ 'S/Vol 2.cbz': 'V2', ...before });
    open.mockRestore();
  });
});

describe('another folder is picked while a rename runs', () => {
  const NEW = 'Old/Vol 2.cbz';
  const pathsOf = async (root: FakeDirHandle) =>
    (await makeProvider(root).listCloudVolumes()).map((file) => file.path).sort();

  /** A provider on `root` that is on `other` once it has asked for `step` handles. */
  function switching(root: FakeDirHandle, other: FakeDirHandle, step: number) {
    const provider = makeProvider(root);
    let asked = 0;
    const count = () => {
      if (++asked === step) (provider as unknown as { rootHandle: unknown }).rootHandle = other;
    };
    for (const dir of [root, root.children.get('Old') as FakeDirHandle]) {
      const { getDirectoryHandle, getFileHandle } = dir;
      dir.getDirectoryHandle = (...args) => (count(), getDirectoryHandle.apply(dir, args));
      dir.getFileHandle = (...args) => (count(), getFileHandle.apply(dir, args));
    }
    return { provider, asked: () => asked };
  }

  async function twoFolders() {
    const [root, other] = [new FakeDirHandle('Manga'), new FakeDirHandle('Manga')];
    await seedFile(root, 'Old/Vol 1.cbz', 'MINE');
    await seedFile(other, 'Old/Vol 1.cbz', 'THEIRS');
    return { root, other };
  }

  it.each(['renameFile', 'renameFolder'] as const)(
    '%s: it ends in the folder it began in, and the other is not touched',
    async (member) => {
      let steps = 1;
      for (let step = 1; step <= steps; step++) {
        const { root, other } = await twoFolders();
        const [file] = await makeProvider(root).listCloudVolumes();
        const { provider, asked } = switching(root, other, step);
        if (member === 'renameFile') await provider.renameFile(file, NEW);
        else await provider.renameFolder('Old', 'New');
        steps = asked();
        expect(await pathsOf(other), `switched at ${step}`).toEqual(['Old/Vol 1.cbz']);
        expect(await pathsOf(root)).toEqual([member === 'renameFile' ? NEW : 'New/Vol 1.cbz']);
      }
      expect(steps).toBeGreaterThan(3);
    }
  );
});

describe('error classification', () => {
  it('converts NotFoundError to a typed NOT_FOUND ProviderError with a sniffable message', async () => {
    const root = new FakeDirHandle('');
    const provider = makeProvider(root);

    const err = await provider
      .downloadFile({
        provider: 'filesystem',
        fileId: 'S/v.cbz',
        path: 'S/v.cbz',
        modifiedTime: '',
        size: 1
      })
      .catch((e) => e);

    expect(err).toBeInstanceOf(ProviderError);
    expect(err.code).toBe('NOT_FOUND');
    expect(err.message).toMatch(/not found/i);
  });

  it('converts NotAllowedError to isAuthError and flips into needs-reconnect state', async () => {
    const root = new FakeDirHandle('');
    root.getFileHandle = vi.fn().mockRejectedValue(notAllowed());
    const provider = makeProvider(root);
    (provider as unknown as { hasStoredHandle: boolean }).hasStoredHandle = true;

    const err = await provider
      .downloadFile({
        provider: 'filesystem',
        fileId: 'v.cbz',
        path: 'v.cbz',
        modifiedTime: '',
        size: 1
      })
      .catch((e) => e);

    expect(err).toBeInstanceOf(ProviderError);
    expect(err.isAuthError).toBe(true);
    expect(provider.isAuthenticated()).toBe(false);
    expect(provider.getStatus().needsAttention).toBe(true);
  });

  it('converts deleteFile NotFoundError to the typed NOT_FOUND consumed by idempotent deletes', async () => {
    const root = new FakeDirHandle('');
    const provider = makeProvider(root);

    const err = await provider
      .deleteFile({
        provider: 'filesystem',
        fileId: 'S/v.cbz',
        path: 'S/v.cbz',
        modifiedTime: '',
        size: 1
      })
      .catch((e) => e);

    expect(err).toBeInstanceOf(ProviderError);
    expect(err.code).toBe('NOT_FOUND');
  });
});

describe('renameFile idempotency', () => {
  it('treats source-gone + matching destination as an already-completed rename', async () => {
    const root = new FakeDirHandle('');
    await seedFile(root, 'B/v.cbz', '42-bytes-content-simulated-here-abcdefghi'); // 41 chars
    const destSize = new Blob(['42-bytes-content-simulated-here-abcdefghi']).size;
    const provider = makeProvider(root);

    const result = await provider.renameFile(
      {
        provider: 'filesystem',
        fileId: 'A/v.cbz',
        path: 'A/v.cbz',
        modifiedTime: '',
        size: destSize
      },
      'B/v.cbz'
    );

    expect(result.path).toBe('B/v.cbz');
    expect(result.size).toBe(destSize);
  });

  it('still throws typed NOT_FOUND when the source is gone and no matching destination exists', async () => {
    const root = new FakeDirHandle('');
    const provider = makeProvider(root);

    const err = await provider
      .renameFile(
        {
          provider: 'filesystem',
          fileId: 'A/v.cbz',
          path: 'A/v.cbz',
          modifiedTime: '',
          size: 42
        },
        'B/v.cbz'
      )
      .catch((e) => e);

    expect(err).toBeInstanceOf(ProviderError);
    expect(err.code).toBe('NOT_FOUND');
  });

  it('does not converge on a destination whose size differs from the source record', async () => {
    const root = new FakeDirHandle('');
    await seedFile(root, 'B/v.cbz', 'different-length-content');
    const provider = makeProvider(root);

    const err = await provider
      .renameFile(
        {
          provider: 'filesystem',
          fileId: 'A/v.cbz',
          path: 'A/v.cbz',
          modifiedTime: '',
          size: 99999
        },
        'B/v.cbz'
      )
      .catch((e) => e);

    expect(err).toBeInstanceOf(ProviderError);
    expect(err.code).toBe('NOT_FOUND');
  });
});

describe('renameFile to another spelling of the same name', () => {
  const listed = async (provider: FilesystemProvider, path: string) =>
    (await provider.listCloudVolumes()).find((f) => f.path === path)!;

  it.each([
    ['another case of the file name', 'S/Vol 1.cbz', 'S/vol 1.cbz'],
    ['another case of the folder', 'S/Vol 1.cbz', 's/Vol 1.cbz']
  ])('a case-insensitive disk keeps the one file there is: %s', async (_, from, to) => {
    const root = new FakeDirHandle('', true);
    await seedFile(root, from, 'ARCHIVE');
    const provider = makeProvider(root);
    const file = await listed(provider, from);

    const renamed = await provider.renameFile(file, to).catch((error) => error);
    expect(await readTree(root)).toEqual({ [from]: 'ARCHIVE' });
    expect(renamed).toBe(file);
  });

  it('a case-insensitive disk whose file took the new spelling since the listing keeps it too', async () => {
    const root = new FakeDirHandle('', true);
    await seedFile(root, 'S/vol 1.cbz', 'ARCHIVE');
    const provider = makeProvider(root);
    const file = { ...(await listed(provider, 'S/vol 1.cbz')) };
    file.path = file.fileId = 'S/Vol 1.cbz';

    const renamed = await provider.renameFile(file, 'S/vol 1.cbz').catch((error) => error);
    expect(await readTree(root)).toEqual({ 'S/vol 1.cbz': 'ARCHIVE' });
    expect(renamed).toMatchObject({ fileId: 'S/vol 1.cbz', path: 'S/vol 1.cbz', size: 7 });
  });

  it('a case-sensitive disk really renames it', async () => {
    const root = new FakeDirHandle('');
    await seedFile(root, 'S/Vol 1.cbz', 'ARCHIVE');
    const provider = makeProvider(root);

    const renamed = await provider.renameFile(await listed(provider, 'S/Vol 1.cbz'), 'S/vol 1.cbz');
    expect(renamed.path).toBe('S/vol 1.cbz');
    expect(await readTree(root)).toEqual({ 'S/vol 1.cbz': 'ARCHIVE' });
  });

  it('a case-sensitive disk holding both spellings refuses, both files kept', async () => {
    const root = new FakeDirHandle('');
    await seedFile(root, 'S/Vol 1.cbz', 'ARCHIVE');
    await seedFile(root, 'S/vol 1.cbz', 'ANOTHER ARCHIVE');
    const provider = makeProvider(root);

    await expect(
      provider.renameFile(await listed(provider, 'S/Vol 1.cbz'), 'S/vol 1.cbz')
    ).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
    expect(await readTree(root)).toEqual({
      'S/Vol 1.cbz': 'ARCHIVE',
      'S/vol 1.cbz': 'ANOTHER ARCHIVE'
    });
  });

  it('renameFolder to another case keeps every file on a case-insensitive disk', async () => {
    const root = new FakeDirHandle('', true);
    await seedFile(root, 'Series/v1.cbz', 'ONE');
    await seedFile(root, 'Series/v2.cbz', 'TWO!');
    const provider = makeProvider(root);

    const files = await provider.renameFolder('Series', 'series').catch(() => []);
    expect(await readTree(root)).toEqual({ 'Series/v1.cbz': 'ONE', 'Series/v2.cbz': 'TWO!' });
    expect(files.map((f) => f.path)).toEqual(['Series/v1.cbz', 'Series/v2.cbz']);
  });
});

describe('renameFolder reads the old folder only', () => {
  /** The names of the folders whose entries were read. */
  function foldersRead() {
    const read: string[] = [];
    const values = FakeDirHandle.prototype.values;
    vi.spyOn(FakeDirHandle.prototype, 'values').mockImplementation(function (this: FakeDirHandle) {
      read.push(this.name);
      return values.call(this);
    });
    return read;
  }
  afterEach(() => vi.restoreAllMocks());

  it.each(['New', 'Old'])('to %s', async (to) => {
    const root = new FakeDirHandle('');
    await seedFile(root, 'Old/v1.cbz', 'ONE');
    await seedFile(root, 'Old/sub/v2.cbz', 'TWO!');
    await seedFile(root, 'Other/v1.cbz', 'OTHER');
    const provider = makeProvider(root);
    const read = foldersRead();

    const files = await provider.renameFolder('Old', to);
    expect(files.map((f) => f.path).sort()).toEqual([`${to}/sub/v2.cbz`, `${to}/v1.cbz`]);
    expect(read).toContain('Old');
    expect(read).not.toContain('Other');
  });

  it.each([true, false])(
    'renames nothing for another spelling (case-insensitive disk: %s)',
    async (caseInsensitive) => {
      const root = new FakeDirHandle('', caseInsensitive);
      await seedFile(root, 'Series/v1.cbz', 'ONE');
      const provider = makeProvider(root);

      for (const [from, to] of [
        ['series', 'New'],
        ['series', 'series'],
        ['Series/v1.cbz', 'New'],
        ['Gone', 'New'],
        ['', 'New']
      ]) {
        expect(await provider.renameFolder(from, to), `${from} -> ${to}`).toEqual([]);
      }
      expect(await readTree(root)).toEqual({ 'Series/v1.cbz': 'ONE' });
    }
  );

  it('takes only the folder of that very spelling where a disk has both', async () => {
    const root = new FakeDirHandle('');
    await seedFile(root, 'S/v1.cbz', 'ONE');
    await seedFile(root, 's/v1.cbz', 'ANOTHER');
    const provider = makeProvider(root);

    await provider.renameFolder('s', 'New');
    expect(await readTree(root)).toEqual({ 'S/v1.cbz': 'ONE', 'New/v1.cbz': 'ANOTHER' });
  });
});

describe('getStorageQuota', () => {
  it('returns the unavailable shape — origin estimate is not folder disk space', async () => {
    const provider = makeProvider(new FakeDirHandle(''));
    await expect(provider.getStorageQuota()).resolves.toEqual({
      used: 0,
      total: null,
      available: null
    });
  });
});

describe('removeDirectoryIfEmpty', () => {
  it('removes an empty directory non-recursively', async () => {
    const root = new FakeDirHandle('');
    await root.getDirectoryHandle('Old Series', { create: true });
    const removeSpy = vi.spyOn(root, 'removeEntry');
    const provider = makeProvider(root);

    await provider.removeDirectoryIfEmpty('Old Series');

    expect(removeSpy).toHaveBeenCalledWith('Old Series');
    expect(root.children.has('Old Series')).toBe(false);
  });

  it('keeps a directory that still has entries', async () => {
    const root = new FakeDirHandle('');
    await seedFile(root, 'Old Series/v.cbz', 'DATA');
    const removeSpy = vi.spyOn(root, 'removeEntry');
    const provider = makeProvider(root);

    await provider.removeDirectoryIfEmpty('Old Series');

    expect(removeSpy).not.toHaveBeenCalled();
    expect(root.children.has('Old Series')).toBe(true);
  });

  it('is best-effort: swallows a missing directory', async () => {
    const provider = makeProvider(new FakeDirHandle(''));
    await expect(provider.removeDirectoryIfEmpty('Old Series')).resolves.toBeUndefined();
  });
});

describe('FilesystemProvider.getStatus metadata gates', () => {
  it('states the two metadata flags explicitly instead of leaving them undefined', () => {
    // `series.json` / `catalog.json` writing gates on these. Omitting them
    // reads as "not read-only, not server-compiled" by accident rather than by
    // decision — and the next gate added would default the other way.
    const provider = makeProvider(new FakeDirHandle(''));
    const status = provider.getStatus();

    // The picker asks for `readwrite` and a restored handle is only adopted
    // when that permission is already granted, so a connected folder is
    // writable by construction.
    expect(status.isReadOnly).toBe(false);
    // No server on the other end of a local folder — this client compiles both.
    expect(status.serverCompilesMetadata).toBe(false);
  });

  it('keeps the flags set while disconnected, so the gates never read undefined', () => {
    const status = new FilesystemProvider().getStatus();

    expect(status.isAuthenticated).toBe(false);
    expect(status.isReadOnly).toBe(false);
    expect(status.serverCompilesMetadata).toBe(false);
  });

  it('is `filesystem:<folder name>` once a folder is connected', () => {
    const provider = makeProvider(new FakeDirHandle('my-manga-library'));

    expect(provider.getStatus().accountScope).toBe('filesystem:my-manga-library');
  });

  it('is undefined before any folder is connected', () => {
    const status = new FilesystemProvider().getStatus();

    expect(status.accountScope).toBeUndefined();
  });
});

describe('FilesystemProvider.statFile (conditional root-file reads)', () => {
  it('stats the file without reading it: lastModified and size, as the listing reports them', async () => {
    const root = new FakeDirHandle('');
    await seedFile(root, 'volume-data.json', '{"a":1}');
    const provider = makeProvider(root);
    const [listed] = await provider.listCloudVolumes();
    expect(await provider.statFile(listed)).toEqual({
      size: listed.size,
      modifiedTime: listed.modifiedTime
    });
  });

  it('moves with a write; a gone file is null', async () => {
    const root = new FakeDirHandle('');
    await seedFile(root, 'volume-data.json', '{"a":1}');
    const provider = makeProvider(root);
    const [listed] = await provider.listCloudVolumes();
    const before = await provider.statFile(listed);
    const uploaded = await provider.uploadFile('volume-data.json', new Blob(['{"a":2}']));
    const after = await provider.statFile(listed);
    expect(after).not.toEqual(before);
    // The upload receipt is the stamp the next stat reports.
    expect(after).toEqual({ size: uploaded.size, modifiedTime: uploaded.modifiedTime });

    await provider.deleteFile(listed);
    expect(await provider.statFile(listed)).toBeNull();
  });
});

describe('FilesystemProvider.readControlFile (a Bunko managing the folder)', () => {
  beforeEach(() => {
    localStorage.clear();
    resetCloudBunkoMarkersForTest();
  });

  it('is null when the folder has no such file, or a folder of that name', async () => {
    const root = new FakeDirHandle('manga');
    const provider = makeProvider(root);
    expect(await provider.readControlFile('.mokuro-bunko.json')).toBeNull();
    await root.getDirectoryHandle('.mokuro-queue.json', { create: true });
    expect(await provider.readControlFile('.mokuro-queue.json')).toBeNull();
  });

  it('reads the root file as one node, versioned by lastModified and size', async () => {
    const root = new FakeDirHandle('manga');
    await seedFile(root, '.mokuro-queue.json', '{"version":1}');
    const provider = makeProvider(root);
    const result = await provider.readControlFile('.mokuro-queue.json');
    if (!result || result === 'not-modified') throw new Error('expected nodes');
    const file = await (await root.getFileHandle('.mokuro-queue.json')).getFile();
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]).toMatchObject({
      id: '.mokuro-queue.json',
      etag: `${file.lastModified}:${file.size}`,
      modified: new Date(file.lastModified).toISOString()
    });
    expect(await result.nodes[0].blob.text()).toBe('{"version":1}');
  });

  it("answers 'not-modified' while lastModified:size is unchanged, without reading the bytes", async () => {
    const root = new FakeDirHandle('manga');
    await seedFile(root, '.mokuro-queue.json', '{"version":1}');
    const provider = makeProvider(root);
    const first = await provider.readControlFile('.mokuro-queue.json');
    if (!first || first === 'not-modified') throw new Error('expected nodes');
    const arrayBuffer = vi.spyOn(Blob.prototype, 'arrayBuffer');
    try {
      expect(
        await provider.readControlFile('.mokuro-queue.json', { ifNoneMatch: first.etag })
      ).toBe('not-modified');
      // A stat only: the bytes are not read again.
      expect(arrayBuffer).not.toHaveBeenCalled();
    } finally {
      arrayBuffer.mockRestore();
    }
  });

  it('reads again after the file changed', async () => {
    const root = new FakeDirHandle('manga');
    await seedFile(root, '.mokuro-queue.json', '{"version":1}');
    const provider = makeProvider(root);
    const first = await provider.readControlFile('.mokuro-queue.json');
    if (!first || first === 'not-modified') throw new Error('expected nodes');
    // Bunko writes its next version (a rename over the old one: new mtime).
    await seedFile(root, '.mokuro-queue.json', '{"version":1,"held":null}');
    const second = await provider.readControlFile('.mokuro-queue.json', {
      ifNoneMatch: first.etag
    });
    if (!second || second === 'not-modified') throw new Error('expected nodes');
    expect(second.etag).not.toBe(first.etag);
    expect(await second.nodes[0].blob.text()).toBe('{"version":1,"held":null}');
  });

  describe('in a series folder ({ folder })', () => {
    const SQ = '.mokuro-series-queue.json';

    it('reads <folder>/<name> by handle: one node, its id the path, versioned by lastModified:size', async () => {
      const root = new FakeDirHandle('manga');
      await seedFile(root, `Example Saga/${SQ}`, '{"v":2}');
      await seedFile(root, SQ, '{"root":true}');
      const provider = makeProvider(root);

      const result = await provider.readControlFile(SQ, { folder: 'Example Saga' });
      if (!result || result === 'not-modified') throw new Error('expected nodes');
      const dir = await root.getDirectoryHandle('Example Saga');
      const file = await (await dir.getFileHandle(SQ)).getFile();
      expect(result.nodes).toHaveLength(1);
      expect(result.nodes[0]).toMatchObject({
        id: `Example Saga/${SQ}`,
        etag: `${file.lastModified}:${file.size}`
      });
      expect(await result.nodes[0].blob.text()).toBe('{"v":2}');

      // The root file of the same name is its own read.
      const atRoot = await provider.readControlFile(SQ);
      if (!atRoot || atRoot === 'not-modified') throw new Error('expected nodes');
      expect(await atRoot.nodes[0].blob.text()).toBe('{"root":true}');

      const arrayBuffer = vi.spyOn(Blob.prototype, 'arrayBuffer');
      try {
        expect(
          await provider.readControlFile(SQ, { folder: 'Example Saga', ifNoneMatch: result.etag })
        ).toBe('not-modified');
        expect(arrayBuffer).not.toHaveBeenCalled();
      } finally {
        arrayBuffer.mockRestore();
      }
    });

    it('finds the folder by its folded name when no folder has the exact one — every match', async () => {
      const root = new FakeDirHandle('manga');
      await seedFile(root, `Example Saga/${SQ}`, '{"rev":1}');
      await seedFile(root, `EXAMPLE SAGA/${SQ}`, '{"rev":2}');
      await seedFile(root, `Other Saga/${SQ}`, '{"rev":3}');
      const provider = makeProvider(root);

      const result = await provider.readControlFile(SQ, { folder: 'example saga' });
      if (!result || result === 'not-modified') throw new Error('expected nodes');
      expect(result.nodes.map((n) => n.id).sort()).toEqual([
        `EXAMPLE SAGA/${SQ}`,
        `Example Saga/${SQ}`
      ]);

      // An exact name is the one lookup (a case-insensitive disk has no other).
      const exact = await provider.readControlFile(SQ, { folder: 'Example Saga' });
      if (!exact || exact === 'not-modified') throw new Error('expected nodes');
      expect(exact.nodes.map((n) => n.id)).toEqual([`Example Saga/${SQ}`]);
    });

    it('is null for a missing folder or file, a file in the folder’s place, and a name that is no one folder', async () => {
      const root = new FakeDirHandle('manga');
      await seedFile(root, 'Empty Saga/Vol 1.cbz', 'CBZ');
      await seedFile(root, 'Not A Folder', 'x');
      await seedFile(root, `Example Saga/${SQ}`, '{"v":2}');
      const provider = makeProvider(root);

      expect(await provider.readControlFile(SQ, { folder: 'Missing' })).toBeNull();
      expect(await provider.readControlFile(SQ, { folder: 'Empty Saga' })).toBeNull();
      expect(await provider.readControlFile(SQ, { folder: 'Not A Folder' })).toBeNull();
      const lookups = vi.spyOn(root, 'getDirectoryHandle');
      for (const folder of ['', '.', '..', 'Example Saga/..', 'Example Saga/Sub']) {
        expect(await provider.readControlFile(SQ, { folder })).toBeNull();
      }
      expect(lookups).not.toHaveBeenCalled();
    });
  });

  it('a revoked permission is an auth error', async () => {
    const root = new FakeDirHandle('manga');
    const provider = makeProvider(root);
    vi.spyOn(root, 'getFileHandle').mockRejectedValue(notAllowed());
    const error = await provider.readControlFile('.mokuro-bunko.json').catch((e) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).isAuthError).toBe(true);
  });

  it('a fresh marker in the folder turns serverCompilesMetadata on, as on Drive', async () => {
    const now = Date.now();
    const root = new FakeDirHandle('manga');
    await seedFile(root, '.mokuro-bunko.json', JSON.stringify(servedMarker(now)));
    const provider = makeProvider(root);
    expect(provider.getStatus().serverCompilesMetadata).toBe(false);

    expect(await refreshCloudBunkoMarker(provider)).toBe(true);

    const status = provider.getStatus();
    expect(status.serverCompilesMetadata).toBe(true);
    expect(status.cloudBunko?.fresh).toBe(true);
  });
});
