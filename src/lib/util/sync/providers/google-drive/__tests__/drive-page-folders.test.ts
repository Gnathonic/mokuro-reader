/**
 * Page folders in Google Drive's listing: what it costs, what it finds, and what
 * a library without them must never notice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../token-manager', () => ({
  tokenManager: {
    isAuthenticated: vi.fn(() => true),
    renewRejectedToken: vi.fn(async () => ({ kind: 'failed' })),
    reAuthenticate: vi.fn(),
    clearToken: vi.fn(),
    initTokenClient: vi.fn(async () => {}),
    token: { subscribe: (run: (token: string) => void) => (run('TOKEN'), () => {}) }
  }
}));
vi.mock('../google-drive-provider', () => ({
  googleDriveProvider: {
    type: 'google-drive',
    isAuthenticated: vi.fn(() => true),
    getFolderOperations: vi.fn(() => ({})),
    adoptListedReaderFolder: vi.fn(),
    readControlFile: vi.fn(async () => null)
  }
}));
vi.mock('../../../folder-deduplicator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../folder-deduplicator')>()),
  folderDeduplicator: { deduplicateAll: vi.fn(async () => ({ groupsMerged: 0 })) }
}));
interface Row {
  path: string;
  stamp?: string;
  verdict: 'pages' | 'nested';
}
const verdicts = vi.hoisted(() => ({
  rows: new Map<string, unknown>(),
  loadVerdicts: vi.fn(),
  saveVerdicts: vi.fn()
}));
vi.mock('#lib/catalog/page-folder-verdicts.js', () => verdicts);

import { PAGE_FOLDER_VECTORS } from '../../../__fixtures__/page-folder-vectors';
import { folderDeduplicator } from '../../../folder-deduplicator';
import { isImageName, isPageFolderCandidate } from '../../../page-folders';
import { isSyncableFile } from '../../../syncable-file';
import { ARCHIVE_LISTING, fillArchiveLibrary } from '../__fixtures__/archive-library';
import { FakeDrive, refusal } from '../__fixtures__/fake-drive';
import { driveFilesCache as cache } from '../drive-files-cache';

const ALL = `'me' in owners and trashed=false`;
const HINT = 'gdrive_page_folders';
let drive: FakeDrive;

const pages = () =>
  cache.listing
    .getPageFolders()
    .map((folder) => folder.path)
    .sort();
const files = () =>
  cache
    .getAllFiles()
    .map((file) => file.path)
    .sort();
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function use(next: FakeDrive): FakeDrive {
  drive = next;
  vi.stubGlobal('gapi', drive.gapi);
  return drive;
}

/** `series` × `volumes` page folders of `count` pages, `.mokuro` and cover beside each. */
function library(series: number, volumes: number, count: number, extra = ''): FakeDrive {
  const made = new FakeDrive();
  for (let s = 0; s < series; s++) {
    const top = made.folder(`S${s}`);
    for (let v = 0; v < volumes; v++) {
      const name = `S${s} Vol ${v}`;
      const folder = made.add({ name, mimeType: top.mimeType, parents: [top.id] });
      for (let p = 0; p < count; p++) made.fileIn(folder, `${p}.jpg`);
      made.fileIn(top, `${name}.mokuro.gz`);
      made.fileIn(top, `${name}${extra}.webp`);
    }
  }
  return made;
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  verdicts.rows.clear();
  verdicts.loadVerdicts.mockImplementation(async () => verdicts.rows);
  verdicts.saveVerdicts.mockImplementation(async (_scope: string | null, found: Row[]) => {
    for (const row of found) verdicts.rows.set(row.path, row);
  });
  vi.mocked(folderDeduplicator.deduplicateAll).mockClear();
  verdicts.loadVerdicts.mockClear();
  verdicts.saveVerdicts.mockClear();
  localStorage.clear();
  cache.clear();
  use(new FakeDrive());
});

afterEach(async () => {
  await settle();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('which folders are volumes', () => {
  for (const vector of PAGE_FOLDER_VECTORS) {
    for (const hinted of [false, true]) {
      it(`${vector.name} (${hinted ? 'images left out' : 'everything listed'})`, async () => {
        for (const folder of vector.emptyFolders ?? []) drive.folder(folder);
        for (const file of vector.files) drive.file(file);
        if (hinted) localStorage.setItem(HINT, '1');

        await cache.fetch();

        expect(pages()).toEqual([...vector.pages].sort());
        const inside = (path: string) =>
          vector.pages.some((folder) => path.startsWith(`${folder}/`)) && isImageName(path);
        // Whatever is no page is listed as ever.
        const kept = vector.files.filter((path) => !inside(path) && isSyncableFile(path));
        const names = new Set(cache.getAllFiles().map((file) => file.fileId));
        const idsOf = [...drive.nodes.values()]
          .filter((node) => names.has(node.id))
          .map((node) => node.name);
        expect(idsOf.sort()).toEqual(
          kept.map((path) => path.slice(path.lastIndexOf('/') + 1)).sort()
        );
      });
    }
  }

  it('publishes files and page folders in one emission', async () => {
    drive.file('S/Vol 1/1.jpg');
    drive.file('S/Vol 1.mokuro');
    const seen: [number, number][] = [];
    const stop = cache.listing.library.subscribe((l) =>
      seen.push([l.files.size, l.pageFolders.size])
    );
    await cache.fetch();
    stop();
    expect(seen).toEqual([
      [0, 0],
      [1, 1]
    ]);
  });

  it('holds the folder with its id and date, and knows an empty one', async () => {
    const full = drive.folder('S/Vol 1', { modifiedTime: '2026-11-05T00:00:00.000Z' });
    drive.fileIn(full, '1.jpg');
    drive.folder('S/Vol 2');
    drive.file('S/Vol 2.mokuro');
    await cache.fetch();
    expect(cache.listing.getPageFolder('S/Vol 1')).toEqual({
      provider: 'google-drive',
      folderId: full.id,
      path: 'S/Vol 1',
      parentId: drive.folder('S').id,
      modifiedTime: '2026-11-05T00:00:00.000Z',
      stamp: '2026-11-05T00:00:00.000Z'
    });
    expect(cache.listing.getPageFolder('S/Vol 2')?.empty).toBe(true);
  });

  it('takes a `/` in a Drive name for no path of ours', async () => {
    const series = drive.folder('S');
    const odd = drive.add({ name: 'A/B', mimeType: series.mimeType, parents: [series.id] });
    drive.fileIn(odd, '1.jpg');
    await cache.fetch();
    expect(pages()).toEqual([]);
  });
});

describe('two folders of one path', () => {
  for (const hinted of [false, true]) {
    it(`takes the one with pages and merges neither (${hinted ? 'hinted' : 'complete'})`, async () => {
      if (hinted) localStorage.setItem(HINT, '1');
      const full = drive.folder('S/Vol 1');
      drive.fileIn(full, '1.jpg');
      drive.twin('S/Vol 1', { modifiedTime: '2026-12-01T00:00:00.000Z' });
      drive.file('S/Vol 1.mokuro');
      await cache.fetch();
      await settle();
      expect(cache.listing.getPageFolder('S/Vol 1')?.folderId).toBe(full.id);
      expect(folderDeduplicator.deduplicateAll).not.toHaveBeenCalled();
    });
  }

  it('is no `nested` pair because the twin holds an archive', async () => {
    const full = drive.folder('S/Vol 1');
    drive.fileIn(full, '1.jpg');
    drive.fileIn(drive.twin('S/Vol 1'), 'a.cbz');
    await cache.fetch();
    expect(cache.listing.getPageFolder('S/Vol 1')?.folderId).toBe(full.id);
    expect(files()).toEqual(['Vol 1/a.cbz']);
  });
});

describe('a library of archives', () => {
  const listed = () =>
    [...cache.listing.read()].map(([key, held]) => [
      key,
      held.map((file) => `${file.path} ${file.fileId} ${file.size}`)
    ]);

  it('is listed exactly as before page folders, with the same single request', async () => {
    fillArchiveLibrary(drive);
    await cache.fetch();
    expect(listed()).toEqual(ARCHIVE_LISTING);
    expect(pages()).toEqual([]);
    expect(drive.lists).toEqual([{ q: ALL, pageSize: 1000 }]);
  });

  it('is the same set of files when images are asked for apart', async () => {
    fillArchiveLibrary(drive);
    localStorage.setItem(HINT, '1');
    await cache.fetch();
    const sorted = (rows: unknown[][]) =>
      rows.map(([key, held]) => [key, [...(held as string[])].sort()]).sort();
    expect(sorted(listed())).toEqual(sorted(ARCHIVE_LISTING));
  });

  it('pays the feed nothing for new folders and covers', async () => {
    fillArchiveLibrary(drive);
    await cache.fetch();
    drive.resetLog();
    drive.tell(drive.folder('Group/New'), drive.folder('Series A/Later'));
    drive.tell(drive.file('Series A/art.png', { parents: ['nobody'] }));
    expect(await cache.refreshFromChanges()).toBe('unchanged');
    expect([drive.feedReads, drive.lists, drive.lookups]).toEqual([1, [], []]);
  });
});

describe('what a listing costs', () => {
  it('lists an archive library with the one query it always sent', async () => {
    for (let i = 0; i < 30; i++) {
      drive.file(`S${i}/Vol 1.cbz`);
      drive.file(`S${i}/Vol 1.webp`);
    }
    await cache.fetch();
    expect(drive.lists).toEqual([{ q: ALL, pageSize: 1000 }]);
    expect(verdicts.loadVerdicts).not.toHaveBeenCalled();
    expect(verdicts.saveVerdicts).not.toHaveBeenCalled();
    expect(localStorage.getItem(HINT)).toBeNull();
  });

  it('keeps every page of 20 x 10 x 50 out of the listing', async () => {
    use(library(20, 10, 50));
    await cache.fetch();
    expect(pages()).toHaveLength(200);
    expect(files()).toHaveLength(400);
    // One page of everything, then all but images (621 entries), then the covers
    // of 20 series folders.
    expect(drive.lists).toHaveLength(3);
    expect(localStorage.getItem(HINT)).toBe('1');

    drive.resetLog();
    await cache.fetch();
    expect(drive.lists.map(({ q }) => q)).toEqual([
      `${ALL} and not mimeType contains 'image/'`,
      expect.stringMatching(/ and mimeType contains 'image\/' and \('n\d+' in parents or /)
    ]);
  });

  it('asks for the covers of 1000 series with one volume each in batches: 30 requests', async () => {
    use(library(1000, 1, 3));
    localStorage.setItem(HINT, '1');
    await cache.fetch();
    expect(pages()).toHaveLength(1000);
    expect(files()).toHaveLength(2000);
    expect(drive.lists.length).toBeLessThanOrEqual(30);
  });

  it('asks for all images at once while one volume in 1000 series is a page folder', async () => {
    for (let i = 0; i < 1000; i++) {
      drive.file(`S${i}/Vol 1.cbz`);
      drive.file(`S${i}/Vol 1.webp`);
    }
    drive.file('S0/Vol 2.mokuro');
    for (let i = 0; i < 200; i++) drive.file(`S0/Vol 2/${i}.jpg`);
    localStorage.setItem(HINT, '1');
    await cache.fetch();
    expect(pages()).toEqual(['S0/Vol 2']);
    expect(files()).toHaveLength(2001);
    const images = drive.lists.filter(({ q }) => q.includes(`mimeType contains 'image/'`));
    expect(images.filter(({ q }) => q.includes('in parents'))).toEqual([]);
    // 2,004 entries without images, 1,200 images.
    expect(drive.lists).toHaveLength(5);
  });

  it('gives up the query for all images once the folders would have cost less', async () => {
    // Volumes far thicker than an ordinary one, so that the estimate is wrong.
    use(library(2, 1, 4000));
    localStorage.setItem(HINT, '1');
    await cache.fetch();
    expect(files()).toHaveLength(4);
    expect(drive.lists.length).toBeLessThanOrEqual(3);
  });

  it('takes a long run of covers for page folders once, not on every listing', async () => {
    const series = Array.from({ length: 50 }, (_, i) => drive.folder(`S${i}`));
    for (let i = 0; i < 1500; i++) drive.fileIn(series[i % 50], `Vol ${i}.webp`);
    for (let i = 0; i < 1500; i++) drive.fileIn(series[i % 50], `Vol ${i}.cbz`);
    await cache.fetch();
    expect(files()).toHaveLength(3000);

    const plain = Array.from({ length: 4 }, () => ({ q: ALL, pageSize: 1000 }));
    for (let session = 0; session < 2; session++) {
      drive.resetLog();
      cache.clear();
      await cache.fetch();
      expect(files()).toHaveLength(3000);
      expect(drive.lists).toEqual(plain);
    }

    // Page folders are still met, one such listing later at most.
    drive.resetLog();
    drive.file('S0/New.mokuro');
    for (let i = 0; i < 5000; i++) drive.file(`S0/New/${i}.jpg`);
    await cache.fetch();
    expect(pages()).toEqual(['S0/New']);
    drive.resetLog();
    await cache.fetch();
    expect(drive.lists.map(({ q }) => q)).not.toContain(ALL);
  });

  it('comes back to the one query once the last page folder is gone', async () => {
    localStorage.setItem(HINT, '1');
    drive.file('S/Vol 1.cbz');
    drive.file('S/Vol 1.webp');
    await cache.fetch();
    expect(files()).toEqual(['S/Vol 1.cbz', 'S/Vol 1.webp']);
    expect(localStorage.getItem(HINT)).toBeNull();
    drive.resetLog();
    await cache.fetch();
    expect(drive.lists).toEqual([{ q: ALL, pageSize: 1000 }]);
  });
});

describe('a Drive that refuses a query', () => {
  const byType = (q: string) => /mimeType contains/.test(q);

  it('lists everything for the session when it cannot tell images apart', async () => {
    use(library(3, 2, 5));
    drive.file('S0/Loose/1.jpg');
    drive.refuses = byType;
    localStorage.setItem(HINT, '1');
    await cache.fetch();
    expect(pages()).toHaveLength(7);
    expect(files()).toHaveLength(12);

    drive.resetLog();
    await cache.fetch();
    expect(drive.lists).toEqual([{ q: ALL, pageSize: 1000 }]);
    expect(pages()).toHaveLength(7);

    // Asked again after the next login.
    cache.clear();
    drive.resetLog();
    localStorage.setItem(HINT, '1');
    await cache.fetch();
    expect(drive.lists[0].q).toContain('not mimeType');
  });

  it('finds everything in the full walk when the refusal comes after the first pages', async () => {
    use(library(20, 10, 50));
    drive.refuses = byType;
    await cache.fetch();
    expect(pages()).toHaveLength(200);
    expect(files()).toHaveLength(400);
  });

  it('names fewer folders when 40 are too many, and remembers it', async () => {
    use(library(100, 1, 30));
    localStorage.setItem(HINT, '1');
    const tooLong = (q: string) => q.split(' in parents').length - 1 > 15;
    drive.refuses = tooLong;
    await cache.fetch();
    expect(files()).toHaveLength(200);
    expect(pages()).toHaveLength(100);
    drive.resetLog();
    await cache.fetch();
    expect(files()).toHaveLength(200);
    expect(drive.lists.some(({ q }) => tooLong(q))).toBe(false);
    // All but the images in one request, then 100 folders in batches of 10.
    expect(drive.lists).toHaveLength(11);
  });

  it('takes a refusal of the type for no refusal of the number of folders', async () => {
    for (let i = 0; i < 90; i++) drive.file(`S/Part ${i}/a.cbz`);
    drive.refuses = byType;
    await cache.listSeriesFolder('S', ['reader']);
    drive.resetLog();
    const listing = await cache.listSeriesFolder('S', ['reader']);
    expect(listing.files).toHaveLength(90);
    // The series, what is in it, what its 90 subfolders hold, and their images.
    expect(drive.lists).toHaveLength(1 + 1 + 3 + 3);
  });

  it('keeps the listing it had when a request fails', async () => {
    use(library(3, 2, 5));
    await cache.fetch();
    const before = cache.listing.read();
    drive.beforeList = (q) => {
      if (/in parents/.test(q)) throw refusal(404, 'notFound');
    };
    drive.file('S0/Vol 9.cbz');
    await cache.fetch();
    expect(cache.listing.read()).toBe(before);
    await expect(cache.listLibrary()).rejects.toThrow();
  });
});

describe('looks and what is stored of them', () => {
  beforeEach(() => {
    localStorage.setItem(HINT, '1');
    drive.file('S/Vol 1/1.jpg');
    drive.file('S/Notes/readme.txt');
  });
  const looks = () => drive.lists.filter(({ pageSize }) => pageSize < 1000);
  /** The listing does not wait for its verdicts to be stored. */
  const stored = () => vi.waitFor(() => expect(verdicts.saveVerdicts).toHaveBeenCalled());

  it('looks once, stores what holds pages, and never that one holds none', async () => {
    await cache.fetch();
    await stored();
    expect(pages()).toEqual(['S/Vol 1']);
    expect(looks()).toHaveLength(2);
    expect([...verdicts.rows.values()]).toEqual([
      { path: 'S/Vol 1', stamp: '2026-11-01T10:00:00.000Z', verdict: 'pages' }
    ]);

    drive.resetLog();
    await cache.fetch();
    expect(pages()).toEqual(['S/Vol 1']);
    expect(looks()).toHaveLength(1);
  });

  it("looks once into a folder beside an archive, whose .mokuro may be that one's", async () => {
    for (const name of ['Vol 2', 'Vol 3']) {
      drive.file(`S/${name}.cbz`);
      drive.file(`S/${name}.mokuro`);
    }
    drive.file('S/Vol 2/1.jpg');
    drive.folder('S/Vol 3');
    await cache.fetch();
    await stored();
    expect(pages()).toEqual(['S/Vol 1', 'S/Vol 2']);
    expect([...verdicts.rows.keys()].sort()).toEqual(['S/Vol 1', 'S/Vol 2']);
    drive.resetLog();
    await cache.fetch();
    expect(pages()).toEqual(['S/Vol 1', 'S/Vol 2']);
    // `Notes` and the empty one.
    expect(looks()).toHaveLength(2);
  });

  it('looks again when asked to, and when the folder has changed', async () => {
    await cache.fetch();
    await stored();
    drive.resetLog();
    await cache.fetch({ lookAgain: true });
    expect(looks()).toHaveLength(2);

    drive.folder('S/Vol 1', { modifiedTime: '2026-12-01T00:00:00.000Z' });
    drive.resetLog();
    await cache.fetch();
    expect(looks()).toHaveLength(2);
  });

  it('names the account by its reader folder, before the listing is installed', async () => {
    await cache.fetch();
    await stored();
    const scopes = [...verdicts.loadVerdicts.mock.calls, ...verdicts.saveVerdicts.mock.calls].map(
      ([scope]) => scope
    );
    expect(new Set(scopes)).toEqual(new Set(['google-drive:reader']));
    expect(cache.listedAccountId()).toBe('reader');
    cache.clear();
    expect(cache.listedAccountId()).toBeNull();
  });

  it('finds pages that lie in subfolders only', async () => {
    drive.file('S/Vol 2/ch1/1.jpg');
    drive.file('S/Vol 3/a/b/c/d/1.jpg');
    await cache.fetch();
    expect(pages()).toEqual(['S/Vol 1', 'S/Vol 2']);
  });

  it('installs nothing of an account that signed out during a look', async () => {
    drive.beforeList = (q) => {
      if (/in parents/.test(q)) cache.clear();
    };
    await cache.fetch();
    expect(cache.listing.hasListing()).toBe(false);
    expect(pages()).toEqual([]);
    expect(verdicts.saveVerdicts).not.toHaveBeenCalled();
  });
});

describe('where files are filed', () => {
  it('keeps `<parent>/<name>` for a library in groups', async () => {
    drive.file('Group/Series/Vol 1.cbz');
    drive.file('Group/Series/Vol 1.webp');
    drive.file('Group/Series/series.json');
    drive.file('Other/Vol 1/1.jpg');
    await cache.fetch();
    expect(files()).toEqual(['Series/Vol 1.cbz', 'Series/Vol 1.webp', 'Series/series.json']);
  });

  it('keeps it around page folders too, and the whole path only in one', async () => {
    drive.file('S/Vol 1/1.jpg');
    drive.file('S/Vol 1/series.json');
    drive.file('S/Vol 1.mokuro');
    drive.file('S/Extras/a.cbz');
    drive.file('S/Extras/a.jpg');
    drive.file('Group/S/Vol 2.cbz');
    drive.file('Group/T/Vol 1.cbz');
    drive.file('Group/Pictures/1.jpg');
    await cache.fetch();
    expect(pages()).toEqual(['Group/Pictures', 'S/Vol 1']);
    expect(files()).toEqual([
      'Extras/a.cbz',
      'Extras/a.jpg',
      'S/Vol 1.mokuro',
      'S/Vol 1/series.json',
      'S/Vol 2.cbz',
      'T/Vol 1.cbz'
    ]);
  });

  it('drops a page that was stored with a wrong type', async () => {
    drive.file('S/Vol 1/1.png', { mimeType: 'application/x-cbz' });
    drive.file('S/Vol 1/2.jpg', { mimeType: 'application/x-cbz' });
    drive.file('S/Vol 1.mokuro');
    localStorage.setItem(HINT, '1');
    await cache.fetch();
    expect(files()).toEqual(['S/Vol 1.mokuro']);
    expect(pages()).toEqual(['S/Vol 1']);
  });

  it('never makes a volume folder of reading history', async () => {
    drive.file('history/dev/2026-10.events');
    drive.file('history/dev/1.jpg');
    await cache.fetch();
    expect(pages()).toEqual([]);
    expect(isPageFolderCandidate('history/dev')).toBe(false);
    expect(files()).toContain('history/dev/2026-10.events');
  });
});

describe('listings beside the cache', () => {
  it('lists the library without touching the cache', async () => {
    drive.file('S/Vol 1/1.jpg');
    drive.file('S/Vol 1.mokuro');
    const { files: found, pageFolders } = await cache.listLibrary();
    expect(found.map((file) => file.path)).toEqual(['S/Vol 1.mokuro']);
    expect(pageFolders.map((folder) => folder.path)).toEqual(['S/Vol 1']);
    expect(cache.listing.hasListing()).toBe(false);
  });

  it('lists one series: whole paths, its page folders, and what nobody is told about', async () => {
    drive.file('S/Vol 1/1.jpg');
    drive.file('S/Vol 1.mokuro');
    drive.file('S/Vol 2/1.jpg');
    drive.file('S/Extras/a.cbz');
    drive.file('S/Extras/a.jpg');
    drive.file('S/Notes/readme.txt');
    drive.file('S/Scans/deep/a/b/c/1.jpg');
    drive.file('S/@eaDir/x.txt');
    drive.folder('S/Empty');
    drive.file('T/Vol 1.cbz');
    const listing = await cache.listSeriesFolder('S', ['reader']);
    expect(listing.files.map((file) => file.path).sort()).toEqual([
      'S/Extras/a.cbz',
      'S/Extras/a.jpg',
      'S/Scans/deep/a/b/c/1.jpg',
      'S/Vol 1.mokuro'
    ]);
    expect(listing.pageFolders.map((folder) => folder.path).sort()).toEqual(['S/Vol 1', 'S/Vol 2']);
    expect(listing.otherFolders.sort()).toEqual(['Notes', 'Scans']);
    // No page was listed: nothing asks for the children of `Vol 1` with its images.
    const vol1 = drive.folder('S/Vol 1').id;
    expect(
      drive.lists.filter(({ q }) => q.includes(`'${vol1}'`) && !q.includes('not mimeType contains'))
    ).toEqual([]);
  });

  it('puts one series into the cache without filing anything twice', async () => {
    drive.file('Group/Series/Vol 1.cbz');
    drive.file('Group/note.mokuro');
    await cache.fetch();
    const before = cache.listing.read();
    await cache.replaceFolderEntries('Group', () => cache.listSeriesFolder('Group', ['reader']));
    expect(files()).toEqual(['Group/note.mokuro', 'Series/Vol 1.cbz']);
    expect(cache.listing.read()).toBe(before);
  });

  describe('a series inside a group folder', () => {
    const one = (series: string) => cache.listSeriesFolder(series, ['reader']);
    const refresh = (series: string) => cache.replaceFolderEntries(series, () => one(series));

    beforeEach(async () => {
      drive.file('Group/Series/Vol 1.cbz');
      drive.file('Group/Series/Vol 1.mokuro');
      drive.file('Group/Series/Vol 2.cbz');
      await cache.fetch();
    });

    it('is listed where the cache files it, and stays in the cache', async () => {
      const before = cache.listing.read();
      const listing = await one('Series');
      expect(listing.files.map((file) => file.path).sort()).toEqual([
        'Series/Vol 1.cbz',
        'Series/Vol 1.mokuro',
        'Series/Vol 2.cbz'
      ]);
      expect(listing.otherFolders).toEqual([]);
      await refresh('Series');
      expect(cache.listing.read()).toBe(before);
    });

    it('is one series with the folder of its name in the library, or outside it', async () => {
      drive.file('Series/Vol 3.cbz');
      const loose = drive.add({ name: 'Series', mimeType: MIME });
      drive.fileIn(loose, 'Vol 4.cbz');
      await cache.fetch();
      await refresh('Series');
      expect(files()).toEqual([
        'Series/Vol 1.cbz',
        'Series/Vol 1.mokuro',
        'Series/Vol 2.cbz',
        'Series/Vol 3.cbz',
        'Series/Vol 4.cbz'
      ]);
    });

    it('says what else its folder holds, so that nobody deletes it whole', async () => {
      drive.file('Group/Series/Scans/1.jpg');
      drive.file('Group/Series/Extras/a.cbz');
      drive.folder('Group/Series/Empty');
      expect(await one('Series')).toMatchObject({ pageFolders: [], otherFolders: ['Scans'] });
    });

    // An id outlives every rename and move: what it names by now has to be asked.
    const group = () => drive.folder('Group');
    const held = () => drive.folder('Group/Series');
    const MIME = 'application/vnd.google-apps.folder';
    const outside = () => drive.add({ name: 'Backups', mimeType: MIME });
    const elsewhere: Record<string, () => unknown> = {
      'was renamed': () => (held().name = 'New'),
      'was renamed in case only': () => (held().name = 'series'),
      'was moved into another series': () => (held().parents = [drive.folder('Other').id]),
      'was moved out of the library': () => (held().parents = [outside().id]),
      'is in a folder that was renamed': () => (group().name = 'Finished'),
      'is in a folder that was moved out of the library': () => (group().parents = [outside().id]),
      'is in a library that was renamed': () => (drive.nodes.get('reader')!.name = 'Old library'),
      'was made a page folder': () => {
        for (const node of drive.childrenOf(held().id)) drive.nodes.delete(node.id);
        drive.file('Group/Series/001.jpg');
      }
    };
    for (const [what, change] of Object.entries(elsewhere)) {
      it(`is this series no longer once it ${what}`, async () => {
        const readers = what.startsWith('is in a library') ? [] : ['reader'];
        change();
        const listing = await cache.listSeriesFolder('Series', readers);
        expect(listing).toMatchObject({ files: [], filed: [], otherFolders: [] });
        await cache.replaceFolderEntries('Series', async () => listing);
        expect(files()).toEqual([]);
        // The feed moves only what the cache holds, so it could not bring it back.
        expect(cache.changeFeedUsable()).toBe(false);
      });
    }

    it('is the same series in Unicode of the same form only', async () => {
      const [composed, apart] = ['ガガ', 'ガガ'].map((name, i) =>
        name.normalize(i ? 'NFD' : 'NFC')
      );
      drive.file(`Group/${composed}/Vol 1.cbz`);
      await cache.fetch();
      expect((await one(composed)).files).toHaveLength(1);
      drive.folder(`Group/${composed}`).name = apart;
      expect(await one(composed)).toMatchObject({ files: [], filed: [] });
    });

    it('is empty once it is gone, in the trash or for good', async () => {
      held().trashed = true;
      expect(await one('Series')).toMatchObject({ files: [], filed: [] });
      drive.trash(held());
      expect(await one('Series')).toMatchObject({ files: [], filed: [] });
    });

    it('is not the new folder that took its name', async () => {
      for (const gone of [() => (held().name = 'New'), () => (held().trashed = true)]) {
        use(new FakeDrive());
        drive.file('Group/Series/Vol 1.cbz');
        await cache.fetch();
        gone();
        drive.file('Series/Vol 1.cbz');
        const listing = await one('Series');
        expect(listing.files).toHaveLength(1);
        expect(listing.files[0]).toMatchObject({ parentId: drive.folder('Series').id });
        expect(listing.filed).toEqual(listing.files);
      }
    });

    it('is still the series when the library, and all in it, lies elsewhere', async () => {
      drive.nodes.get('reader')!.parents = [outside().id];
      const listing = await one('Series');
      expect(listing.files).toHaveLength(3);
    });

    it('cannot be listed when Drive does not say what became of it', async () => {
      const before = cache.listing.read();
      for (const status of [403, 400]) {
        for (const asked of [held().id, group().id]) {
          drive.beforeGet = (id) => {
            if (id === asked) throw refusal(status, 'cannotSay');
          };
          await expect(refresh('Series')).rejects.toBeDefined();
        }
      }
      expect(cache.listing.read()).toBe(before);
    });

    it('lends its text to no page folder of that name, and is not lost to it', async () => {
      drive.file('Series/Vol 1/1.jpg');
      const listing = await one('Series');
      expect(listing.pageFolders.map((folder) => folder.path)).toEqual(['Series/Vol 1']);
      expect(listing.files).toEqual([]);
      await refresh('Series');
      expect(files()).toEqual(['Series/Vol 1.cbz', 'Series/Vol 1.mokuro', 'Series/Vol 2.cbz']);
    });
  });

  it('lists the root', async () => {
    drive.file('volume-data.json');
    drive.file('notes.txt');
    drive.file('S/Vol 1.cbz');
    drive.folder('Empty');
    const root = await cache.listRoot(['reader']);
    expect(root.files.map((file) => file.path)).toEqual(['volume-data.json']);
    expect(root.folders).toEqual(['S', 'Empty']);
    expect(drive.lists).toHaveLength(1);
  });
});
