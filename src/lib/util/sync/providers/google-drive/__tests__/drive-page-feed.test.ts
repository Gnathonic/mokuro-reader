/** Page folders in Drive's change feed: applied without listing the account again. */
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
const verdicts = vi.hoisted(() => ({
  loadVerdicts: vi.fn(async () => new Map()),
  saveVerdicts: vi.fn(async (_scope: string | null, _found: unknown[]) => {})
}));
vi.mock('#lib/catalog/page-folder-verdicts.js', () => verdicts);
const reader = vi.hoisted(() => ({ relist: vi.fn() }));
vi.mock('#lib/reader/pages/index.js', () => reader);

import { CACHE_MUTATION_COALESCE_MS } from '../../../coalesced-cache-store';
import { folderDeduplicator } from '../../../folder-deduplicator';
import { FakeDrive, refusal, type Node } from '../__fixtures__/fake-drive';
import { driveFilesCache as cache } from '../drive-files-cache';

const T1 = '2026-12-01T00:00:00.000Z';
let drive: FakeDrive;
/** `S/Vol 1/`: a page folder with its `.mokuro` beside it. */
let volume: Node;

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
const read = async () => {
  drive.resetLog();
  const result = await cache.refreshFromChanges();
  await settle();
  return result;
};

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  localStorage.clear();
  cache.clear();
  drive = new FakeDrive();
  vi.stubGlobal('gapi', drive.gapi);
  volume = drive.folder('S/Vol 1');
  drive.fileIn(volume, '1.jpg');
  drive.file('S/Vol 1.mokuro');
  drive.file('S/Vol 1.webp');
  drive.file('T/Vol 1.cbz');
  await cache.fetch();
  await settle();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the change feed and page folders', () => {
  it('drops 200 changed pages: no listing, no request but the feed, no new Map', async () => {
    for (let i = 0; i < 200; i++) drive.tell(drive.fileIn(volume, `${i + 2}.jpg`));
    const [held, folders] = [cache.listing.read(), cache.listing.readPageFolders()];
    expect(await read()).toBe('unchanged');
    expect([drive.feedReads, drive.lists.length, drive.lookups.length]).toEqual([1, 0, 0]);
    expect(cache.listing.read()).toBe(held);
    expect(cache.listing.readPageFolders()).toBe(folders);
    // Whoever has that volume open lists it again, once.
    await vi.waitFor(() => expect(reader.relist.mock.calls).toEqual([['S/Vol 1']]));
  });

  it('shows a volume another device uploaded: folder, pages, .mokuro and cover', async () => {
    const made = drive.folder('S/Vol 2');
    drive.tell(made);
    for (let i = 0; i < 200; i++) drive.tell(drive.fileIn(made, `${i}.png`));
    drive.tell(drive.file('S/Vol 2.mokuro.gz'), drive.file('S/Vol 2.webp'));
    const emitted: [string[], number][] = [];
    const stop = cache.listing.library.subscribe((library) =>
      emitted.push([
        [...library.files.values()].flat().map((f) => f.path),
        library.pageFolders.size
      ])
    );
    emitted.length = 0;
    expect(await read()).toBe('applied');
    await new Promise((resolve) => setTimeout(resolve, CACHE_MUTATION_COALESCE_MS + 50));
    stop();
    expect(pages()).toEqual(['S/Vol 1', 'S/Vol 2']);
    expect(files()).toEqual([
      'S/Vol 1.mokuro',
      'S/Vol 1.webp',
      'S/Vol 2.mokuro.gz',
      'S/Vol 2.webp',
      'T/Vol 1.cbz'
    ]);
    // Files and folder in one emission.
    expect(emitted).toHaveLength(1);
    expect(emitted[0][0]).toContain('S/Vol 2.mokuro.gz');
    expect([drive.lists.length, drive.lookups.length]).toEqual([0, 0]);
  });

  it('knows an image-only volume by its pages, and stores that', async () => {
    const made = drive.folder('S/Vol 2', { modifiedTime: T1 });
    drive.tell(made, drive.fileIn(made, '1.jpg'));
    expect(await read()).toBe('applied');
    expect(pages()).toEqual(['S/Vol 1', 'S/Vol 2']);
    expect(files()).toHaveLength(3);
    expect(drive.lists).toEqual([]);
    await vi.waitFor(() =>
      expect(verdicts.saveVerdicts.mock.calls).toEqual([
        ['google-drive:reader', [{ path: 'S/Vol 2', stamp: T1, verdict: 'pages' }]]
      ])
    );
  });

  it('takes the first page folder of a library of archives, and remembers it has some', async () => {
    cache.clear();
    drive = new FakeDrive();
    vi.stubGlobal('gapi', drive.gapi);
    drive.file('S/Extras/a.cbz');
    drive.file('S/Vol 1.cbz');
    await cache.fetch();
    expect(files()).toEqual(['Extras/a.cbz', 'S/Vol 1.cbz']);
    const made = drive.folder('S/Vol 2');
    drive.tell(made, drive.fileIn(made, '1.jpg'));
    expect(await read()).toBe('applied');
    expect(pages()).toEqual(['S/Vol 2']);
    expect(files()).toEqual(['Extras/a.cbz', 'S/Vol 1.cbz']);
    expect(localStorage.getItem('gdrive_page_folders')).toBe('1');
    expect(drive.lists).toEqual([]);
  });

  it('files what lies in a page folder anew when that becomes one, and when it is none', async () => {
    drive.file('S/Vol 2/series.json');
    await cache.fetch();
    const inside = () => files().filter((path) => path.endsWith('series.json'));
    expect(inside()).toEqual(['Vol 2/series.json']);
    const text = drive.file('S/Vol 2.mokuro');
    drive.tell(text);
    expect(await read()).toBe('applied');
    expect(pages()).toEqual(['S/Vol 1', 'S/Vol 2']);
    expect(inside()).toEqual(['S/Vol 2/series.json']);
    drive.trash(text);
    expect(await read()).toBe('applied');
    expect(pages()).toEqual(['S/Vol 1']);
    expect(inside()).toEqual(['Vol 2/series.json']);
  });

  it('follows a renamed folder and a renamed series', async () => {
    drive.fileIn(volume, '2.jpg');
    volume.name = 'Vol 1.5';
    drive.tell(volume);
    drive.tell(Object.assign(drive.folder('S'), { name: 'Renamed' }));
    expect(await read()).toBe('applied');
    // Without its `.mokuro` beside it, only a page inside makes it a volume.
    expect(pages()).toEqual(['Renamed/Vol 1.5']);
    expect(files()).toEqual(['Renamed/Vol 1.mokuro', 'Renamed/Vol 1.webp', 'T/Vol 1.cbz']);
  });

  it('takes a folder deleted for good out, with its series or alone', async () => {
    const id = volume.id;
    drive.nodes.delete(id);
    drive.tell(id);
    expect(await read()).toBe('applied');
    expect(pages()).toEqual([]);
    expect(files()).toHaveLength(3);
    expect(drive.lists).toEqual([]);
  });

  it('lists in full when an archive makes a page folder a folder of archives', async () => {
    drive.tell(drive.fileIn(volume, 'a.cbz'));
    expect(await read()).toBe('reset');
    expect(pages()).toEqual([]);
    // Its image is a file again, which the feed did not name.
    expect(files()).toEqual([
      'S/Vol 1.mokuro',
      'S/Vol 1.webp',
      'T/Vol 1.cbz',
      'Vol 1/1.jpg',
      'Vol 1/a.cbz'
    ]);
  });

  it('looks into an image-only volume that lost a page', async () => {
    drive.file('S/Vol 2/1.jpg');
    const only = drive.file('S/Vol 3/1.jpg');
    await cache.fetch();
    drive.trash(only);
    expect(await read()).toBe('applied');
    expect(pages()).toEqual(['S/Vol 1', 'S/Vol 2']);
    expect(drive.lists.map(({ pageSize }) => pageSize)).toEqual([20]);
  });

  it('counts a book the cache does not hold, which came with the listing', async () => {
    drive.file('S/Books/a.cbr');
    const cover = drive.file('S/Books/a.jpg');
    await cache.fetch();
    expect(pages()).toEqual(['S/Vol 1']);
    Object.assign(cover, { modifiedTime: T1 });
    drive.tell(cover);
    expect(await read()).toBe('applied');
    expect(pages()).toEqual(['S/Vol 1']);
    expect(files()).toContain('Books/a.jpg');
  });
});

describe('folders the feed did not name', () => {
  it('looks each up once, and climbs to the series', async () => {
    const chapter = drive.folder('S/Vol 2/ch1');
    for (let i = 0; i < 50; i++) drive.tell(drive.fileIn(chapter, `${i}.jpg`));
    expect(await read()).toBe('applied');
    expect(pages()).toEqual(['S/Vol 1', 'S/Vol 2']);
    expect(drive.lookups).toEqual([chapter.id, drive.folder('S/Vol 2').id]);
    expect(drive.lists).toEqual([]);
  });

  it('lists in full beyond 20 of them', async () => {
    for (let i = 0; i < 21; i++) drive.tell(drive.file(`S/New ${i}/1.jpg`));
    expect(await read()).toBe('reset');
    expect(drive.lookups).toHaveLength(20);
    expect(pages()).toHaveLength(22);
  });

  it('lists in full when a look fails, and steps past nothing', async () => {
    const moved = drive.twin('Elsewhere');
    drive.tell(Object.assign(moved, { name: 'Vol 2', parents: [drive.folder('S').id] }));
    let failing = true;
    drive.beforeList = (q) => {
      if (failing && q.includes('in parents')) throw refusal(404, 'notFound');
    };
    drive.fileIn(moved, '1.jpg');
    expect(await read()).toBe('failed');
    expect(pages()).toEqual(['S/Vol 1']);
    failing = false;
    await read();
    expect(pages()).toEqual(['S/Vol 1', 'S/Vol 2']);
  });
});

describe('two folders of one name', () => {
  it('starts no merge for two page folders, nor inside one', async () => {
    const twin = drive.twin('S/Vol 1');
    drive.tell(twin, drive.fileIn(twin, '1.jpg'));
    const [a, b] = [drive.twin('S/Vol 1/ch1'), drive.twin('S/Vol 1/ch1')];
    drive.tell(a, b, drive.fileIn(a, '1.jpg'), drive.fileIn(b, '1.jpg'));
    await read();
    expect(pages()).toEqual(['S/Vol 1']);
    expect(folderDeduplicator.deduplicateAll).not.toHaveBeenCalled();
  });

  it('still merges two series folders', async () => {
    drive.tell(drive.twin('T'));
    await read();
    await vi.waitFor(() => expect(folderDeduplicator.deduplicateAll).toHaveBeenCalledTimes(1));
  });
});

describe('a feed read that was overtaken', () => {
  it('applies nothing once the account signed out during a look', async () => {
    const moved = drive.add({ name: 'Vol 2', mimeType: volume.mimeType, parents: volume.parents });
    drive.tell(moved);
    drive.beforeList = () => cache.clear();
    expect(await read()).toBe('failed');
    expect(pages()).toEqual([]);
    expect(cache.listing.hasListing()).toBe(false);
  });

  it('keeps a folder that a listing of the series saw meanwhile', async () => {
    let finish = () => {};
    const waits = new Promise<void>((resolve) => (finish = resolve));
    const made = drive.folder('S/Vol 2', { modifiedTime: T1 });
    drive.fileIn(made, '1.jpg');
    const replaced = cache.replaceFolderEntries('S', async () => {
      const listing = await cache.listSeriesFolder('S', ['reader']);
      await waits;
      return listing;
    });
    await settle();
    drive.trash(volume);
    await read();
    finish();
    expect(await replaced).toBe(true);
    expect(pages()).toEqual(['S/Vol 2']);
  });
});

describe('how far the log is read', () => {
  it('reads at least 4 and no more pages than a listing costs', async () => {
    for (let i = 0; i < 4001; i++) drive.tell(volume);
    expect(await read()).toBe('reset');
    expect(drive.feedReads).toBe(4);
    for (let i = 0; i < 4000; i++) drive.tell(volume);
    expect(await read()).toBe('unchanged');
    expect(drive.feedReads).toBe(4);
  });
});
