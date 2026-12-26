import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ stored: null as unknown }));
vi.mock('$app/env', () => ({ browser: false }));
vi.mock('../../../provider-manager', () => ({ providerManager: { updateStatus: vi.fn() } }));
vi.mock('../handle-store', () => ({
  loadRoot: async () => h.stored,
  saveRoot: async () => {},
  clearRoot: async () => {}
}));

import type { CloudFileMetadata, PageFile, PageFolder } from '../../../provider-interface';
import { FilesystemProvider } from '../filesystem-provider';
import { PathDisk } from './path-disk';

const VOLUME: PageFolder = { provider: 'filesystem', folderId: 'S/V', path: 'S/V' };
const folder = (path: string): PageFolder => ({ ...VOLUME, folderId: path, path });
const file = (path: string): CloudFileMetadata => ({
  provider: 'filesystem',
  fileId: path,
  path,
  modifiedTime: '',
  size: 1
});
const pageOf = (path: string): PageFile => ({
  name: path.split('/').slice(2).join('/'),
  id: path,
  size: 0
});
const textOf = async (blob: Promise<Blob>) => (await blob).text();

function on(disk: PathDisk) {
  const provider = new FilesystemProvider();
  const pick = (root: FileSystemDirectoryHandle | null) =>
    Object.assign(provider, { rootHandle: root, hasStoredHandle: true });
  pick(disk.root());
  const read = (path: string, opts?: { again?: boolean; whole?: boolean }) =>
    provider.pages.readPage(folder(path.split('/').slice(0, 2).join('/')), pageOf(path), opts);
  const names = (path = 'S/V') => provider.pages.listPages(folder(path), { namesOnly: true });
  return { provider, pick, read, names };
}

let disk: PathDisk;
beforeEach(() => {
  h.stored = null;
  disk = new PathDisk(['S/V/1.jpg', 'S/V/2.jpg', 'S/V/a/3.jpg', 'S/V.mokuro', 'S/W/1.jpg']);
});

describe('the names of a page folder', () => {
  it('come from one look into each folder: no page is opened', async () => {
    const { names } = on(disk);
    expect(await names()).toEqual([
      { name: '1.jpg', id: 'S/V/1.jpg', size: 0 },
      { name: '2.jpg', id: 'S/V/2.jpg', size: 0 },
      { name: 'a/3.jpg', id: 'S/V/a/3.jpg', size: 0 }
    ]);
    expect(disk.taken()).toEqual(['folder S', 'folder S/V', 'list S/V', 'list S/V/a']);
  });

  it('are not enough for whoever does not say so: sizes and dates are real', async () => {
    const { provider } = on(disk);
    const [first] = await provider.pages.listPages(VOLUME);
    const { bytes, date } = disk.files.get('S/V/1.jpg')!;
    expect(first).toEqual({
      name: '1.jpg',
      id: 'S/V/1.jpg',
      size: bytes.length,
      modifiedTime: new Date(date).toISOString()
    });
  });

  it.each([true, false])('tell all the time that the disk still answers (names: %s)', async (n) => {
    const { provider } = on(disk);
    const onBytes = vi.fn();
    let silent = 0;
    disk.meanwhile = () => {
      silent = Math.max(silent, disk.calls.length - onBytes.mock.calls.length);
    };
    await provider.pages.listPages(VOLUME, { namesOnly: n, onBytes });
    // The sizes are asked for together; the names one after the other.
    expect(silent).toBeLessThanOrEqual(n ? 2 : 4);
    expect(onBytes.mock.calls.length).toBeGreaterThanOrEqual(n ? 4 : 7);
  });
});

describe('a page of a folder that was listed', () => {
  it('is one call, and the file as it is now', async () => {
    const { names, read } = on(disk);
    await names();
    disk.taken();
    expect(await textOf(read('S/V/a/3.jpg'))).toBe('S/V/a/3.jpg');
    disk.put('S/V/a/3.jpg', 'replaced');
    expect(await textOf(read('S/V/a/3.jpg'))).toBe('replaced');
    expect(disk.taken()).toEqual(['getFile S/V/a/3.jpg', 'getFile S/V/a/3.jpg']);
  });

  it('that another program deleted is looked up once from the root, and then gone', async () => {
    const { names, read } = on(disk);
    await names();
    disk.move('S/V/1.jpg');
    disk.taken();
    await expect(read('S/V/1.jpg')).rejects.toMatchObject({ reason: 'gone' });
    expect(disk.taken()).toEqual(['getFile S/V/1.jpg', 'folder S', 'folder S/V', 'file S/V/1.jpg']);
    // The others are kept.
    await read('S/V/2.jpg');
    expect(disk.taken()).toEqual(['getFile S/V/2.jpg']);
  });

  it.each(['S', 'S/V'])('is gone when %s was renamed, and back when it is', async (path) => {
    const { names, read } = on(disk);
    await names();
    disk.move(path, 'Elsewhere/X');
    await expect(read('S/V/1.jpg')).rejects.toMatchObject({ reason: 'gone' });
    await expect(names()).rejects.toMatchObject({ reason: 'gone' });
    disk.move('Elsewhere/X', path);
    expect(await textOf(read('S/V/1.jpg'))).toBe('S/V/1.jpg');
    expect(await names()).toHaveLength(3);
  });

  it('whose handle fails in another way is looked up too', async () => {
    const { names, read } = on(disk);
    await names();
    disk.failures.set('S/V/1.jpg', 'InvalidStateError');
    expect(await textOf(read('S/V/1.jpg'))).toBe('S/V/1.jpg');
  });

  it('is looked up anew for whoever could not read the file it got', async () => {
    const { names, read } = on(disk);
    await names();
    disk.taken();
    await read('S/V/1.jpg', { again: true });
    expect(disk.taken()).toEqual(['folder S', 'folder S/V', 'file S/V/1.jpg', 'getFile S/V/1.jpg']);
  });

  it('is asked for once when the permission is gone: the user has to sign in', async () => {
    const { provider, names, read } = on(disk);
    await names();
    disk.taken();
    disk.refused = true;
    await expect(read('S/V/1.jpg')).rejects.toMatchObject({ reason: 'sign-in' });
    expect(disk.taken()).toEqual(['getFile S/V/1.jpg']);
    expect(provider.isAuthenticated()).toBe(false);
  });
});

describe('the handles of folders', () => {
  it('that the listing of the library saw need no lookup', async () => {
    const { provider, names } = on(disk);
    await provider.listLibrary();
    disk.taken();
    await names();
    await provider.downloadFile(file('S/V.mokuro'));
    expect(disk.taken()).toEqual([
      'list S/V',
      'list S/V/a',
      'file S/V.mokuro',
      'getFile S/V.mokuro'
    ]);
  });

  it('a page of a folder nobody listed is found by its name, and only the first time', async () => {
    const { read } = on(disk);
    await read('S/V/1.jpg');
    await read('S/V/1.jpg');
    expect(disk.taken()).toEqual([
      'folder S',
      'folder S/V',
      'file S/V/1.jpg',
      'getFile S/V/1.jpg',
      'getFile S/V/1.jpg'
    ]);
  });

  it('are looked up once for all who ask at the same time', async () => {
    const { names, read } = on(disk);
    // An open and its first page.
    const [listed, page] = await Promise.all([names(), textOf(read('S/V/1.jpg'))]);
    expect([listed.length, page]).toEqual([3, 'S/V/1.jpg']);
    expect(disk.taken().filter((call) => call.startsWith('folder'))).toEqual([
      'folder S',
      'folder S/V'
    ]);
  });

  it('that were looked up in vain are looked up again by the next who asks', async () => {
    const { names, read } = on(disk);
    disk.move('S', 'Elsewhere');
    const both = await Promise.allSettled([names(), read('S/V/1.jpg')]);
    expect(both.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    disk.move('Elsewhere', 'S');
    expect(await names()).toHaveLength(3);
  });

  it('a file that is not there is asked for once when nothing is kept of its path', async () => {
    const { provider } = on(disk);
    const gone = provider.downloadFile(file('none.json'));
    await expect(gone).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(disk.taken()).toEqual(['file none.json']);
  });
});

describe('another folder of the same name', () => {
  it('shows no page of the one before, whichever way it came', async () => {
    const other = new PathDisk();
    other.put('S/V/1.jpg', 'of the other library');
    const { provider, pick, names, read } = on(disk);
    await names();
    pick(other.root());
    expect(await textOf(read('S/V/1.jpg'))).toBe('of the other library');

    await provider.logout();
    await expect(read('S/V/1.jpg')).rejects.toMatchObject({ reason: 'sign-in' });

    pick(null);
    const handle = Object.assign(disk.root(), { requestPermission: async () => 'granted' });
    h.stored = { handle, id: 'a' };
    disk.taken();
    await provider.reauthenticate();
    expect(await textOf(read('S/V/1.jpg'))).toBe('S/V/1.jpg');
    // From the root on, although this library's handles were kept before.
    expect(disk.taken()[0]).toBe('folder S');
  });

  it('picked while a folder is listed, gets none of its handles', async () => {
    const other = new PathDisk();
    other.put('S/V/1.jpg', 'of the other library');
    const { pick, names, read } = on(disk);
    disk.meanwhile = (call) => {
      if (call === 'list S/V') pick(other.root());
    };
    await names();
    expect(await textOf(read('S/V/1.jpg'))).toBe('of the other library');
  });
});

describe('what this app changes itself', () => {
  it.each<[string, (provider: FilesystemProvider) => Promise<unknown>, string, string]>([
    ['an upload', (p) => p.uploadFile('S/V/1.jpg', new Blob(['new'])), 'new', 'file S/V/1.jpg'],
    [
      'a rename onto it',
      (p) => p.renameFile(file('S/W/1.jpg'), 'S/V/1.jpg'),
      'S/W/1.jpg',
      'file S/V/1.jpg'
    ],
    [
      'a rename away',
      (p) => p.renameFile(file('S/V/1.jpg'), 'S/V/9.jpg'),
      'gone',
      'file S/V/1.jpg'
    ],
    ['a delete', (p) => p.deleteFile(file('S/V/1.jpg')), 'gone', 'file S/V/1.jpg'],
    ['the delete of the series', (p) => p.deleteSeriesFolder('S'), 'gone', 'folder S']
  ])('after %s nothing is kept of it', async (_what, change, then, firstLook) => {
    const { provider, names, read } = on(disk);
    // The size decides whether a rename may write over what is there.
    disk.put('S/V/1.jpg', 'S/V/1.jpg');
    await names();
    await change(provider);
    disk.taken();
    const now = read('S/V/1.jpg');
    if (then === 'gone') await expect(now).rejects.toMatchObject({ reason: 'gone' });
    else expect(await textOf(now)).toBe(then);
    expect(disk.taken()[0]).toBe(firstLook);
  });

  it('the folder a file was written into is still known', async () => {
    const { provider } = on(disk);
    await provider.listLibrary();
    await provider.uploadFile('S/series.json', new Blob(['{}']));
    await provider.deleteFile(file('S/W/1.jpg'));
    disk.taken();
    await provider.downloadFile(file('S/V.mokuro'));
    expect(disk.taken()).toEqual(['file S/V.mokuro', 'getFile S/V.mokuro']);
  });
});

describe('on Android the reader’s calls come before those of the listing', () => {
  /** Every call takes 10 ms. `most`: how many of the listing's were under way together. */
  function slow(disk: PathDisk) {
    const seen = { most: 0, atOnce: 0 };
    disk.meanwhile = async (call) => {
      if (!call.startsWith('list') && !call.startsWith('getFile')) return;
      seen.most = Math.max(seen.most, ++seen.atOnce);
      await new Promise((resolve) => setTimeout(resolve, 10));
      seen.atOnce--;
    };
    return seen;
  }
  const library = () =>
    new PathDisk(Array.from({ length: 60 }, (_, i) => `S${i % 20}/V${i}.cbz`).concat('S0/V/1.jpg'));
  const onAndroid = (yes: boolean) =>
    vi.stubGlobal('navigator', {
      userAgent: yes ? 'Mozilla/5.0 (Linux; Android 16) Chrome/145' : 'Mozilla/5.0 (X11; Linux)',
      maxTouchPoints: yes ? 5 : 0
    });
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    [true, 1, 1],
    [false, 8, 4]
  ])(
    'on Android: %s — calls of the listing at once, pages at once',
    async (android, most, pages) => {
      onAndroid(android);
      const disk = library();
      const seen = slow(disk);
      const { provider } = on(disk);
      const listing = provider.listLibrary();
      await vi.advanceTimersByTimeAsync(3000);
      expect((await listing).files).toHaveLength(60);
      if (android) expect(seen.most).toBe(most);
      else expect(seen.most).toBeGreaterThanOrEqual(most);
      expect(provider.pages.concurrency).toBe(pages);
    }
  );

  it('nothing of the listing starts while a page is read, nor until its bytes are', async () => {
    onAndroid(true);
    const disk = library();
    slow(disk);
    const { provider, read } = on(disk);
    const listing = provider.listLibrary();
    await vi.advanceTimersByTimeAsync(300);
    disk.taken();
    const page = read('S0/V/1.jpg');
    await vi.advanceTimersByTimeAsync(159);
    await page;
    expect(disk.taken()).toEqual(['file S0/V/1.jpg', 'getFile S0/V/1.jpg', 'bytes S0/V/1.jpg']);
    await vi.advanceTimersByTimeAsync(3000);
    expect((await listing).files).toHaveLength(60);
  });

  it('a busy device takes long for the bytes of a page: the listing waits for them too', async () => {
    onAndroid(true);
    const disk = library();
    const { provider, read } = on(disk);
    disk.meanwhile = (call) =>
      new Promise((resolve) => setTimeout(resolve, call.startsWith('bytes') ? 900 : 10));
    const listing = provider.listLibrary();
    await vi.advanceTimersByTimeAsync(300);
    disk.taken();
    const page = read('S0/V/1.jpg');
    await vi.advanceTimersByTimeAsync(1000);
    expect(disk.taken()).toEqual(['file S0/V/1.jpg', 'getFile S0/V/1.jpg', 'bytes S0/V/1.jpg']);
    // Whoever shows it goes to the disk no more, and still gets the file that was there.
    const file = (await page) as File;
    expect(await file.text()).toBe('S0/V/1.jpg');
    expect([file.name, file.lastModified]).toEqual(['1.jpg', disk.files.get('S0/V/1.jpg')!.date]);
    await vi.advanceTimersByTimeAsync(3000);
    expect((await listing).files).toHaveLength(60);
  });

  it.each([
    [true, undefined, true],
    [true, false, false],
    [false, undefined, false],
    [false, true, true]
  ])('on Android: %s, asked for whole: %s — copies the bytes: %s', async (android, whole, copy) => {
    onAndroid(android);
    const disk = library();
    await on(disk).read('S0/V/1.jpg', { whole });
    expect(disk.taken().includes('bytes S0/V/1.jpg')).toBe(copy);
  });

  it('nor while the reader that has just looked into a folder comes to its first page', async () => {
    onAndroid(true);
    const disk = library();
    slow(disk);
    const { provider, read } = on(disk);
    const folder = { provider: 'filesystem', folderId: 'S0/V', path: 'S0/V' } as const;
    const names = provider.pages.listPages(folder, { namesOnly: true });
    const listing = provider.listLibrary();
    await vi.advanceTimersByTimeAsync(100);
    await names;
    disk.taken();
    await vi.advanceTimersByTimeAsync(2500);
    expect(disk.taken()).toEqual([]);
    const page = read('S0/V/1.jpg');
    await vi.advanceTimersByTimeAsync(20);
    await page;
    await vi.advanceTimersByTimeAsync(4000);
    expect((await listing).files).toHaveLength(60);
  });

  it('a slow phone reads its first page before the root, which takes longest, and turns before the rest', async () => {
    onAndroid(true);
    const disk = library();
    for (const page of ['2', '3', '4', '5']) disk.put(`S0/V/${page}.jpg`);
    const { provider, read } = on(disk);
    disk.meanwhile = () => new Promise((resolve) => setTimeout(resolve, 1500));
    const folder = { provider: 'filesystem', folderId: 'S0/V', path: 'S0/V' } as const;
    const opened = provider.listSeriesFolder('S0').then(async () => {
      await provider.pages.listPages(folder, { namesOnly: true });
      for (const page of [1, 2, 3, 4, 5]) await read(`S0/V/${page}.jpg`);
    });
    const listing = provider.listLibrary();
    await vi.advanceTimersByTimeAsync(40_000);
    await opened;
    const calls = disk.taken();
    const root = calls.indexOf('list /');
    expect(root).toBeGreaterThan(calls.indexOf('bytes S0/V/1.jpg'));
    // No call of the listing stands between the steps of a page.
    for (const page of [2, 3, 4, 5]) {
      const at = calls.indexOf(`getFile S0/V/${page}.jpg`);
      expect(calls[at + 1]).toBe(`bytes S0/V/${page}.jpg`);
    }
    await vi.advanceTimersByTimeAsync(300_000);
    expect((await listing).files).toHaveLength(60);
  });

  it('the listing of a folder that hangs holds up nothing in the one picked after it', async () => {
    onAndroid(true);
    const dead = library();
    dead.meanwhile = () => new Promise(() => {});
    const { provider, pick } = on(dead);
    void provider.listLibrary();
    await vi.advanceTimersByTimeAsync(10);
    await provider.logout();
    pick(disk.root());
    const listing = provider.listLibrary();
    await vi.advanceTimersByTimeAsync(3000);
    expect((await listing).files.map(({ path }) => path)).toEqual(['S/V.mokuro']);
  });

  it.each([
    [true, 4999],
    [false, 0]
  ])('on Android: %s — other work in the background waits %d ms at most', async (android, ms) => {
    onAndroid(android);
    const disk = library();
    const { provider } = on(disk);
    let idle = false;
    disk.meanwhile = () => new Promise(() => {});
    void provider.downloadFile(file('S0/V0.cbz'));
    void provider.whenIdle().then(() => (idle = true));
    await vi.advanceTimersByTimeAsync(ms);
    expect(idle).toBe(!android);
    await vi.advanceTimersByTimeAsync(1);
    expect(idle).toBe(true);
  });
});

describe('how much is kept', () => {
  it('the pages of the last few folders, those in use longest', async () => {
    const volumes = Array.from({ length: 8 }, (_, i) => `T/V${i}`);
    for (const volume of volumes) disk.put(`${volume}/1.jpg`);
    const { names, read } = on(disk);
    for (const volume of volumes) {
      await names(volume);
      await read('T/V0/1.jpg');
    }
    const isKept = async (volume: string) => {
      disk.taken();
      await read(`${volume}/1.jpg`);
      return disk.taken().length === 1;
    };
    expect(await isKept('T/V0')).toBe(true);
    expect(await isKept('T/V7')).toBe(true);
    expect(await isKept('T/V1')).toBe(false);
  });

  it('at most a thousand volume folders of a large library, and every series', async () => {
    const paths = Array.from({ length: 1200 }, (_, i) => `S${i % 40}/V${i}/1.jpg`);
    const large = new PathDisk(paths);
    const { provider, names } = on(large);
    await provider.listLibrary();
    large.taken();
    for (const path of paths) await names(path.slice(0, path.lastIndexOf('/')));
    const lookups = large.taken().filter((call) => call.startsWith('folder '));
    expect(lookups.length).toBeGreaterThanOrEqual(200);
    expect(lookups.filter((call) => !call.includes('/'))).toEqual([]);
  });

  it('as many series as a large library has', async () => {
    const large = new PathDisk(Array.from({ length: 1500 }, (_, i) => `S${i}/v.cbz`));
    const { provider } = on(large);
    await provider.listLibrary();
    large.taken();
    for (let i = 0; i < 1500; i++) await provider.downloadFile(file(`S${i}/v.cbz`));
    expect(large.taken().filter((call) => call.startsWith('folder '))).toEqual([]);
  });
});
