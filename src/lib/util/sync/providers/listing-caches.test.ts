import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import { get } from 'svelte/store';
import type { CloudCache } from '../cloud-cache-interface';
import type { CloudFileMetadata, ProviderType } from '../provider-interface';

// The caches that install a provider's whole listing in one swap. Each
// listing is held open by the test, so a write lands exactly where it does in
// a real sync: after the walk read the folder, before the swap.
const h = vi.hoisted(() => {
  const list = vi.fn<() => Promise<CloudFileMetadata[]>>();
  return {
    list,
    provider: {
      isAuthenticated: () => true,
      listCloudVolumes: list,
      getFolderOperations: () => ({})
    }
  };
});

vi.mock('./onedrive/onedrive-provider', () => ({ onedriveProvider: h.provider }));
vi.mock('./webdav/webdav-provider', () => ({ webdavProvider: h.provider }));
vi.mock('./filesystem/filesystem-provider', () => ({ filesystemProvider: h.provider }));
vi.mock('./mega/mega-provider', () => ({ megaProvider: h.provider }));
// MEGA dedups after every listing; nothing here to merge.
vi.mock('../folder-deduplicator', () => ({
  folderDeduplicator: { deduplicateAll: async () => ({ groupsMerged: 0 }) }
}));

import { onedriveCache } from './onedrive/onedrive-cache';
import { webdavCache } from './webdav/webdav-cache';
import { filesystemCache } from './filesystem/filesystem-cache';
import { megaCache } from './mega/mega-cache';

let provider: ProviderType = 'onedrive';
const file = (
  path: string,
  fileId: string,
  stamp: Partial<CloudFileMetadata> = {}
): CloudFileMetadata => ({
  provider,
  fileId,
  path,
  modifiedTime: '2026-10-30T00:00:00.000Z',
  size: 10,
  ...stamp
});

function heldListing(): (files: CloudFileMetadata[]) => void {
  let release!: (files: CloudFileMetadata[]) => void;
  h.list.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
  return (files) => release(files);
}

describe.each([
  ['onedrive', onedriveCache],
  ['webdav', webdavCache],
  ['filesystem', filesystemCache],
  ['mega', megaCache]
] as [ProviderType, CloudCache<CloudFileMetadata>][])('%s listing cache', (name, cache) => {
  beforeEach(() => {
    h.list.mockReset();
    cache.clear();
    provider = name;
  });

  /** A first listing, finished: the cache holds these records as the server's. */
  async function listed(files: CloudFileMetadata[]): Promise<void> {
    h.list.mockResolvedValueOnce(files);
    await cache.fetch();
  }

  // Ids outlive an overwrite (OneDrive keeps the item, WebDAV and Local
  // Folder key by path): a walk that read the folder after another device
  // wrote over this upload holds the newer revision under the same id.
  const older = { modifiedTime: '2026-10-30T00:00:00.000Z', size: 10 };
  const theirs = { modifiedTime: '2026-10-30T00:00:05.000Z', size: 42 };

  it("keeps another device's overwrite the walk read after this upload", async () => {
    await listed([file('volume-data.json', 'V1', older)]);
    const finish = heldListing();
    const fetched = cache.fetch();
    cache.add!('volume-data.json', {
      ...file('volume-data.json', 'V1', { size: 20, modifiedTime: '2026-10-30T00:00:03.000Z' }),
      modifiedTimeProvisional: true
    });
    finish([file('volume-data.json', 'V1', theirs)]);
    await fetched;

    expect(cache.getAll('volume-data.json')).toMatchObject([theirs]);
  });

  it('takes the upload over the revision the walk read before it', async () => {
    await listed([file('volume-data.json', 'V1', older)]);
    const finish = heldListing();
    const fetched = cache.fetch();
    const mine = { size: 20, modifiedTime: '2026-10-30T00:00:03.000Z' };
    cache.add!('volume-data.json', {
      ...file('volume-data.json', 'V1', mine),
      modifiedTimeProvisional: true
    });
    cache.add!('volume-data.json', {
      ...file('volume-data.json', 'V1', { size: 21 }),
      modifiedTimeProvisional: true
    });
    finish([file('volume-data.json', 'V1', older)]);
    await fetched;

    expect(cache.getAll('volume-data.json')).toMatchObject([{ size: 21 }]);
  });

  it('keeps a file re-created at a deleted path the walk read after the delete', async () => {
    await listed([file('Series/Vol 1.cbz', 'C1', older)]);
    const finish = heldListing();
    const fetched = cache.fetch();
    cache.removeById!('C1');
    finish([file('Series/Vol 1.cbz', 'C1', theirs)]);
    await fetched;

    expect(cache.getAll('Series/Vol 1.cbz')).toMatchObject([theirs]);
  });

  it('a fetch after a clear() lists again instead of joining the dead listing', async () => {
    const finishDead = heldListing();
    const dead = cache.fetch();
    cache.clear();
    const finish = heldListing();
    const fetched = cache.fetch();
    expect(h.list).toHaveBeenCalledTimes(2);
    expect(get(cache.isFetchingState!)).toBe(true);

    finish([file('volume-data.json', 'V2')]);
    await fetched;
    finishDead([file('volume-data.json', 'V1')]);
    await dead;

    expect(cache.getAllFiles().map((f) => f.fileId)).toEqual(['V2']);
    expect(cache.isLoaded()).toBe(true);
    expect(get(cache.isFetchingState!)).toBe(false);
  });

  it('keeps a root file uploaded while a listing was in flight', async () => {
    // The walk read the root before the first volume-data.json went up: a
    // sync after the swap would find no cloud copy and write over it unread.
    const finish = heldListing();
    const fetched = cache.fetch();
    cache.add!('volume-data.json', {
      ...file('volume-data.json', 'V1'),
      modifiedTimeProvisional: true
    });
    finish([file('profiles.json', 'R1'), file('Series/Vol 1.cbz', 'C1')]);
    await fetched;

    expect(cache.getAll('volume-data.json').map((f) => f.fileId)).toEqual(['V1']);
    expect(cache.get('profiles.json')?.fileId).toBe('R1');
  });

  it('keeps a delete made while a listing was in flight', async () => {
    const finish = heldListing();
    const fetched = cache.fetch();
    cache.removeById!('C1');
    finish([file('Series/Vol 1.cbz', 'C1'), file('volume-data.json', 'V1')]);
    await fetched;

    expect(cache.has('Series/Vol 1.cbz')).toBe(false);
    expect(cache.has('volume-data.json')).toBe(true);
  });

  it('a fetch while one is in flight resolves once that listing is in', async () => {
    const finish = heldListing();
    const first = cache.fetch();
    let joined = false;
    const second = cache.fetch().then(() => (joined = true));
    await Promise.resolve();
    await Promise.resolve();
    expect(joined, 'resolved before the listing it joined').toBe(false);

    finish([file('volume-data.json', 'V1')]);
    await Promise.all([first, second]);
    expect(cache.get('volume-data.json')?.fileId).toBe('V1');
    expect(h.list).toHaveBeenCalledTimes(1);
  });

  it('a listing that ends after a clear() installs nothing', async () => {
    const finish = heldListing();
    const fetched = cache.fetch();
    cache.clear();
    finish([file('volume-data.json', 'V1')]);
    await fetched;

    expect(cache.getAllFiles()).toEqual([]);
    expect(cache.isLoaded()).toBe(false);
  });
});

describe('mega: how much of the tree a listing loads', () => {
  const reused = () => h.list.mock.calls.map((args) => !!(args as unknown[])[0]);
  beforeEach(() => {
    h.list.mockReset();
    h.list.mockResolvedValue([]);
    megaCache.clear();
    provider = 'mega';
  });

  it('reloads it, except after an operation that left it fresh', async () => {
    await megaCache.fetch();
    await megaCache.fetch({ reuseTree: true });
    await megaCache.fetch(true);
    await megaCache.fetch({ lookAgain: true });
    expect(reused()).toEqual([false, true, true, false]);
  });

  it('a reload never joins a listing of the tree in hand', async () => {
    const finish = heldListing();
    const quick = megaCache.fetch({ reuseTree: true });
    const full = megaCache.fetch();
    finish([]);
    await Promise.all([quick, full]);
    expect(reused()).toEqual([true, false]);
  });
});

describe.each([
  ['onedrive', onedriveCache],
  ['webdav', webdavCache],
  ['filesystem', filesystemCache],
  ['mega', megaCache]
] as const)('%s cache with page folders', (name, cache) => {
  const folder = (path: string) => ({ provider: name, folderId: path, path });
  const listLibrary = vi.fn();
  const withLibrary = h.provider as { listLibrary?: typeof listLibrary };

  beforeEach(() => {
    provider = name;
    cache.clear();
    listLibrary.mockReset();
    withLibrary.listLibrary = listLibrary;
  });
  afterEach(() => {
    delete withLibrary.listLibrary;
  });

  it('publishes files and page folders of one listing in one emission', async () => {
    listLibrary.mockResolvedValue({
      files: [file('S/Vol 1.mokuro', 'M1')],
      pageFolders: [folder('S/Vol 1')]
    });
    const seen: [number, number, boolean][] = [];
    const stop = cache.listing.library.subscribe(({ files, pageFolders }) =>
      seen.push([files.size, pageFolders.size, cache.listing.hasListing()])
    );
    await cache.fetch();
    stop();
    expect(seen).toEqual([
      [0, 0, false],
      [1, 1, true]
    ]);
  });

  it('leaves both halves as they were when the listing fails, and drops both on clear()', async () => {
    listLibrary.mockResolvedValueOnce({ files: [], pageFolders: [folder('S/Vol 1')] });
    await cache.fetch();
    listLibrary.mockRejectedValueOnce(new Error('offline'));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    await cache.fetch();
    quiet.mockRestore();
    expect(cache.listing.getPageFolders()).toEqual([folder('S/Vol 1')]);
    cache.clear();
    expect(cache.listing.getPageFolders()).toEqual([]);
    expect(cache.listing.hasListing()).toBe(false);
  });

  it('does not let "look again" join a listing that trusts stored verdicts', async () => {
    let finish!: (listing: object) => void;
    listLibrary.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    listLibrary.mockResolvedValue({ files: [], pageFolders: [] });
    const plain = cache.fetch();
    const again = cache.fetch({ lookAgain: true });
    const joined = cache.fetch();
    finish({ files: [], pageFolders: [] });
    await Promise.all([plain, again, joined]);
    expect(listLibrary.mock.calls).toEqual([[undefined], [{ lookAgain: true }]]);
  });

  it('brings one series and the root up to date, and leaves the rest', async () => {
    listLibrary.mockResolvedValue({
      files: [
        file('catalog.json', 'C1'),
        file('S/a.cbz', 'A'),
        file('T/b.cbz', 'B'),
        file('Gone/c.cbz', 'G')
      ],
      pageFolders: [folder('S/Vol 1'), folder('T/Vol 1'), folder('Gone/Vol 1')]
    });
    await cache.fetch();

    // Files alone say nothing about page folders.
    await cache.replaceFolderEntries('S', async () => [file('S/a2.cbz', 'A2')]);
    expect(cache.listing.getPageFolders('S')).toEqual([folder('S/Vol 1')]);

    await cache.replaceFolderEntries('S', async () => ({
      files: [file('S/a3.cbz', 'A3')],
      pageFolders: [folder('S/Vol 2')]
    }));
    await cache.replaceRootEntries(async () => {
      cache.listing.addPageFolder(folder('New/Vol 1'));
      return { files: [file('goals.json', 'G1')], folders: ['S', 'T'] };
    });

    expect(
      cache
        .getAllFiles()
        .map((f) => f.path)
        .sort()
    ).toEqual(['S/a3.cbz', 'T/b.cbz', 'goals.json']);
    expect(
      cache.listing
        .getPageFolders()
        .map((f) => f.path)
        .sort()
    ).toEqual(['New/Vol 1', 'S/Vol 2', 'T/Vol 1']);
  });
});
