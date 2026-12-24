import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The webdav library binds `fetch` when it loads.
const wire = vi.hoisted(() => {
  const state: { fetch: typeof fetch } = { fetch: () => Promise.reject(new Error('no server')) };
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    state.fetch(input, init)) as typeof fetch;
  return state;
});
const core = vi.hoisted(() => ({ uploadFile: vi.fn(), downloadFile: vi.fn() }));
vi.mock('$app/env', () => ({ browser: true, dev: false, building: false, version: 'test' }));
vi.mock('./identity', async (original) => ({
  ...(await original<typeof import('./identity')>()),
  fetchServerIdentity: vi.fn(async () => ({
    kind: 'authenticated',
    username: 'reader',
    role: 'editor',
    permissions: { canWriteProgress: true, canAddFiles: true, canModifyDelete: true }
  }))
}));
vi.mock('../../core/cloud-provider-core-registry', () => ({ getCloudProviderCore: () => core }));

import { db } from '#lib/catalog/db.js';
import { loadVerdicts, saveVerdicts } from '#lib/catalog/page-folder-verdicts.js';
import { PAGE_FOLDER_VECTORS } from '../../__fixtures__/page-folder-vectors';
import { isIgnoredName, withoutPageImages } from '../../page-folders';
import type { CloudFileMetadata } from '../../provider-interface';
import { isSyncableFile } from '../../syncable-file';
import { DavServer, SERVER, XML_STYLES } from './__fixtures__/dav-server';
import { WebDAVProvider } from './webdav-provider';

const DEEP = 'infinity /mokuro-reader';
const ROOT = '1 /mokuro-reader';
/** What the remembered ways to list are stored under: the server URL as `accountScope` has it. */
const stored = (what: 'mode' | 'infinity') =>
  localStorage.getItem(
    `${what === 'mode' ? 'webdav_listing_mode' : 'webdav_depth_infinity'}:${SERVER}/`
  );

let server: DavServer;
let provider: WebDAVProvider;

async function connect(library: DavServer): Promise<void> {
  server = library;
  wire.fetch = library.fetch;
  provider = new WebDAVProvider();
  await provider.login({
    serverUrl: SERVER + encodeURI(library.base),
    username: 'reader',
    password: 'secret'
  });
  server.log = [];
}

const paths = (entries: { path: string }[]) => entries.map((entry) => entry.path).sort();
const range = (count: number) => [...Array(count).keys()];
const scope = () => provider.getStatus().accountScope!;
const verdicts = async () =>
  [...(await loadVerdicts(scope())).values()].map((row) => [row.path, row.verdict]).sort();

/** `series` × `volumes` × `pages`, with a `.mokuro` beside each folder unless told otherwise. */
function pageLibrary(series: number, volumes: number, pages: number, mokuro = true): string[] {
  return range(series).flatMap((s) =>
    range(volumes).flatMap((v) => [
      ...(mokuro ? [`S${s}/V${v}.mokuro`] : []),
      ...range(pages).map((page) => `S${s}/V${v}/${String(page).padStart(3, '0')}.jpg`)
    ])
  );
}

const ARCHIVES = [
  'catalog.json',
  'volume-data.json',
  'history/2026-11/device-1/001.json',
  'A & B <1>/50% #1?+.cbz',
  'A & B <1>/50% #1?+.mokuro',
  '日本語 が/第01巻.cbz',
  '日本語 が/第01巻.webp',
  '日本語 が/か\u3099.cbz',
  'S/Vol 1.cbz',
  'S/Vol 1.mokuro.gz',
  'S/Vol 1.jpg',
  'S/Box/Vol 2.cbz',
  'S/Box/cover.jpg',
  'S/Box/scans/deep/001.png',
  'S/_ocr/Vol 1/001.json',
  'S/@eaDir/Vol 1.cbz/thumb.jpg',
  'S/series.json',
  'notes.txt',
  'S/&amp; é..cbz'
];

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  localStorage.clear();
  core.uploadFile.mockReset();
  await db.page_folders.clear();
});
afterEach(() => vi.restoreAllMocks());

describe('a library of archives', () => {
  for (const [name, style] of Object.entries(XML_STYLES)) {
    for (const base of ['', '/dav', '/remote.php/files/my user']) {
      it(`is listed as before: ${name}, at "${base}/"`, async () => {
        const library = new DavServer(ARCHIVES, ['S/Empty']);
        library.style = style;
        library.base = base;
        library.bareFolders = base === '/dav';
        library.chunk = 777;
        await connect(library);

        const before = await provider.listCloudVolumes();
        const asked = server.log;
        server.log = [];
        const { files, pageFolders } = await provider.listLibrary();

        expect(before.length).toBeGreaterThan(12);
        expect(files).toEqual(before);
        expect(pageFolders).toEqual([]);
        expect(server.log).toEqual(asked);
        expect(server.listings()).toEqual([DEEP]);
        expect(Object.keys(localStorage).filter((key) => key.includes('listing_mode'))).toEqual([]);
      });
    }
  }

  it('is walked as before where the server refuses one large request', async () => {
    const library = new DavServer(ARCHIVES, ['S/Empty']);
    library.infinity = false;
    await connect(library);
    const before = await provider.listCloudVolumes();
    const [first, ...asked] = server.listings();
    expect(first).toBe(DEEP);

    const { files } = await provider.listLibrary();
    const byPath = (a: CloudFileMetadata, b: CloudFileMetadata) => (a.path < b.path ? -1 : 1);
    expect(files.sort(byPath)).toEqual(before.sort(byPath));
    expect(server.listings().sort()).toEqual(asked.sort());
    expect(await db.page_folders.count()).toBe(0);
  });

  it('never leaves the one large request, however many images it holds', async () => {
    const covers = range(700).flatMap((v) => [
      `S/Box/Vol ${v}.cbz`,
      ...range(10).map((i) => `S/Box/covers/${v}-${i}.jpg`)
    ]);
    await connect(new DavServer(covers));
    const { files } = await provider.listLibrary();
    expect(files).toHaveLength(covers.length);
    expect(server.listings()).toEqual([DEEP]);
    expect(Object.keys(localStorage).filter((key) => key.includes('listing_mode'))).toEqual([]);
  });
});

it('counts the files of `_ocr` like pages, but only beside a page folder', async () => {
  const ocr = range(6100).map((i) => `S/_ocr/Vol 1/${i}.json`);
  await connect(new DavServer(['S/Vol 1.cbz', 'S/Vol 1.mokuro', ...ocr]));
  await provider.listLibrary();
  expect(server.listings()).toEqual([DEEP]);

  await connect(new DavServer(['S/Vol 1/001.jpg', 'S/Vol 1.mokuro', ...ocr]));
  const { files, pageFolders } = await provider.listLibrary();
  expect(server.listings()).toEqual([DEEP, ROOT, '1 /mokuro-reader/S']);
  expect([paths(files), paths(pageFolders)]).toEqual([['S/Vol 1.mokuro'], ['S/Vol 1']]);
});

describe('the example libraries', () => {
  for (const vector of PAGE_FOLDER_VECTORS) {
    const listed = (pages: string[]) =>
      withoutPageImages(
        vector.files.filter(isSyncableFile).map((path) => ({ path })) as CloudFileMetadata[],
        new Set(pages)
      );

    it(`one request: ${vector.name}`, async () => {
      await connect(new DavServer(vector.files, vector.emptyFolders));
      const { files, pageFolders } = await provider.listLibrary();
      expect(paths(pageFolders)).toEqual([...vector.pages].sort());
      expect(paths(files)).toEqual(paths(listed(vector.pages)));
    });

    it(`folder by folder: ${vector.name}`, async () => {
      const library = new DavServer(vector.files, vector.emptyFolders);
      library.infinity = false;
      await connect(library);
      const expected = vector.untilOpened ?? vector;
      const { files, pageFolders } = await provider.listLibrary();
      expect(paths(pageFolders)).toEqual([...expected.pages].sort());
      const names = paths(files);
      const missing = paths(listed(vector.pages)).filter((path) => !names.includes(path));
      for (const path of missing) {
        const unopened = expected.pages.some((folder) => path.startsWith(`${folder}/`));
        expect(unopened || path.split('/').some(isIgnoredName), path).toBe(true);
      }

      // What opening it finds (`noteNestedFolder`) is believed from then on.
      const nested = vector.nested.filter((path) => expected.pages.includes(path));
      if (nested.length === 0) return;
      const found = pageFolders.filter((folder) => nested.includes(folder.path));
      await saveVerdicts(
        scope(),
        found.map(({ path, stamp }) => ({ path, stamp, verdict: 'nested' }))
      );
      expect(paths((await provider.listLibrary()).pageFolders)).toEqual([...vector.pages].sort());
    });
  }
});

describe('20 series × 10 volumes × 50 pages', () => {
  const walk = [ROOT, ...range(20).map((s) => `1 /mokuro-reader/S${s}`)].sort();

  it('breaks the large answer off once, then lists series folders only', async () => {
    await connect(new DavServer(pageLibrary(20, 10, 50)));
    const whole = server.multistatus('/mokuro-reader', true).length;

    const first = await provider.listLibrary();
    expect(server.listings().sort()).toEqual([...walk, DEEP].sort());
    expect(server.bytesRead).toBeLessThan(whole);
    expect(JSON.parse(stored('mode')!)).toEqual({ mode: 'shallow', series: 20, tooMany: 200 });
    expect(stored('infinity')).toBe('1');
    expect(first.pageFolders).toHaveLength(200);
    expect(paths(first.files)).toEqual(
      paths(range(200).map((i) => ({ path: `S${Math.floor(i / 10)}/V${i % 10}.mokuro` })))
    );

    const second = await provider.listLibrary();
    expect(server.listings().sort()).toEqual(walk);
    expect(second).toEqual(first);
    // A new session, too.
    await connect(server);
    await provider.listLibrary();
    expect(server.listings().sort()).toEqual(walk);
  });

  it('looks into folders without a .mokuro once', async () => {
    await connect(new DavServer(pageLibrary(20, 10, 50, false)));
    const first = await provider.listLibrary();
    expect(server.listings()).toHaveLength(1 + 21 + 200);
    expect(first.pageFolders).toHaveLength(200);
    expect(first.files).toEqual([]);
    expect(await provider.listLibrary()).toEqual(first);
    expect(server.listings().sort()).toEqual(walk);
  });

  it('goes back to one request when few page folders are left', async () => {
    await connect(new DavServer(pageLibrary(20, 10, 50)));
    await provider.listLibrary();
    // 16 × 200 is still more than half of the 6,000 entries.
    for (const s of range(20).slice(1)) server.remove(`S${s}`);
    for (const v of range(6)) server.file(`S1/V${v}/001.jpg`);
    server.listings();
    await provider.listLibrary();
    expect(server.listings()).toEqual([
      ROOT,
      '1 /mokuro-reader/S0',
      '1 /mokuro-reader/S1',
      ...range(6).map((v) => `1 /mokuro-reader/S1/V${v}`)
    ]);
    server.remove('S1/V5');
    server.listings();
    const walked = await provider.listLibrary();
    expect(server.listings()).toEqual([ROOT, '1 /mokuro-reader/S0', '1 /mokuro-reader/S1']);
    const deep = await provider.listLibrary();
    expect(server.listings()).toEqual([DEEP]);
    expect(paths(deep.pageFolders)).toEqual(paths(walked.pageFolders));
    expect(paths(deep.files)).toEqual(paths(walked.files));
    expect(deep.pageFolders).toHaveLength(15);
  });
});

it('does not try again what was too long, while there are as many page folders', async () => {
  await connect(new DavServer(pageLibrary(1, 10, 700)));
  await provider.listLibrary();
  server.listings();
  await provider.listLibrary();
  await provider.listLibrary();
  expect(server.listings()).toEqual([ROOT, '1 /mokuro-reader/S0', ROOT, '1 /mokuro-reader/S0']);
  server.remove('S0/V9');
  await provider.listLibrary();
  server.listings();
  await provider.listLibrary();
  expect(server.listings()).toContain(DEEP);
});

describe('stored verdicts, folder by folder', () => {
  const inside = '1 /mokuro-reader/S/V';
  const list = async (options = {}) => {
    const library = await provider.listLibrary(options);
    return {
      looked: server.listings().includes(inside),
      pages: paths(library.pageFolders),
      files: paths(library.files)
    };
  };
  const start = async (files: string[]) => {
    const library = new DavServer(files);
    library.infinity = false;
    await connect(library);
  };

  it('`pages` holds until the folder changes, or the user asks to look again', async () => {
    await start(['S/V/001.jpg']);
    expect(await list()).toEqual({ looked: true, pages: ['S/V'], files: [] });
    expect(await verdicts()).toEqual([['S/V', 'pages']]);
    expect(await list()).toEqual({ looked: false, pages: ['S/V'], files: [] });
    expect((await list({ lookAgain: true })).looked).toBe(true);
    server.file('S/V/Vol 1.cbz');
    expect(await list()).toEqual({
      looked: true,
      pages: [],
      files: ['S/V/001.jpg', 'S/V/Vol 1.cbz']
    });
  });

  it("looks once into a folder beside an archive, whose .mokuro may be that one's", async () => {
    await start(['S/V.cbz', 'S/V.mokuro', 'S/V/001.jpg']);
    const files = ['S/V.cbz', 'S/V.mokuro'];
    expect(await list()).toEqual({ looked: true, pages: ['S/V'], files });
    expect(await list()).toEqual({ looked: false, pages: ['S/V'], files });
    server.remove('S/V/001.jpg');
    server.file('S/V/Ch 1.cbz');
    const archives = [...files, 'S/V/Ch 1.cbz'];
    expect(await list()).toEqual({ looked: true, pages: [], files: archives });
    expect(await list()).toEqual({ looked: true, pages: [], files: archives });
  });

  it('"no image inside" is not stored', async () => {
    await start(['S/V/readme.txt']);
    expect(await list()).toEqual({ looked: true, pages: [], files: [] });
    expect(await db.page_folders.count()).toBe(0);
    expect((await list()).looked).toBe(true);
  });

  it('a folder of archives with a .mokuro beside it stays one when its date moves', async () => {
    await start(['S/V/Vol 1.cbz', 'S/V/a.jpg', 'S/V.mokuro']);
    server.infinity = true;
    expect((await list()).pages).toEqual([]);
    expect(await verdicts()).toEqual([['S/V', 'nested']]);
    server.infinity = false;
    localStorage.setItem(`webdav_depth_infinity:${SERVER}/`, '0');
    await connect(server);
    server.file('S/V/Vol 2.cbz');
    expect(await list()).toEqual({
      looked: true,
      pages: [],
      files: ['S/V.mokuro', 'S/V/Vol 1.cbz', 'S/V/Vol 2.cbz', 'S/V/a.jpg']
    });
    server.remove('S/V/Vol 1.cbz');
    server.remove('S/V/Vol 2.cbz');
    expect((await list()).pages).toEqual(['S/V']);
  });

  it('a server without dates and ETags on folders is looked at every time', async () => {
    await start(['S/V/001.jpg']);
    for (const node of server.nodes.values()) node.lastmod = node.etag = null;
    expect((await list()).looked).toBe(true);
    expect(await db.page_folders.count()).toBe(0);
    expect(await list()).toEqual({ looked: true, pages: ['S/V'], files: [] });
  });
});

describe('a listing that fails', () => {
  it('rejects when the server cuts it off, and names no library', async () => {
    await connect(new DavServer(pageLibrary(2, 2, 3)));
    await provider.listLibrary();
    const text = server.multistatus('/mokuro-reader', true);
    server.intercept = (request) =>
      request.depth === 'infinity'
        ? new Response(text.slice(0, text.length * 0.6), { status: 207 })
        : undefined;
    await expect(provider.listLibrary()).rejects.toMatchObject({ code: 'LIST_FAILED' });
  });

  it('rejects when one series folder fails, and asks for no more', async () => {
    const library = new DavServer(pageLibrary(40, 1, 1));
    library.infinity = false;
    await connect(library);
    server.intercept = ({ path }) =>
      path.endsWith('/S3') ? new Response('', { status: 500 }) : undefined;
    await expect(provider.listLibrary()).rejects.toMatchObject({ code: 'LIST_FAILED' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.log.length).toBeLessThan(20);
  });

  it('stores nothing when the user signed out meanwhile', async () => {
    const library = new DavServer(pageLibrary(1, 10, 700, false));
    await connect(library);
    let release = () => {};
    server.intercept = async ({ path, depth }) => {
      if (path.endsWith('/S0') && depth === '1') await new Promise<void>((r) => (release = r));
      return undefined;
    };
    const listing = provider.listLibrary().catch(() => null);
    await vi.waitFor(() => expect(server.log.at(-1)?.path).toBe('/mokuro-reader/S0'));
    await provider.logout();
    release();
    await listing;
    expect(await db.page_folders.count()).toBe(0);
    expect(Object.keys(localStorage).filter((key) => key.includes('listing_mode'))).toEqual([]);
  });
});

describe('listSeriesFolder and listRoot', () => {
  const FILES = [
    'S/Vol 1.cbz',
    'S/Vol 2.mokuro',
    'S/Vol 2/001.jpg',
    'S/Box/Vol 3.cbz',
    'S/Box/a.jpg',
    'S/Notes/readme.txt',
    'S/@eaDir/x.jpg',
    'S/_ocr/Vol 2/001.json',
    'T/Vol 1/001.jpg',
    'catalog.json'
  ];

  it('gives one series, and what in it is no volume', async () => {
    await connect(new DavServer(FILES, ['S/Empty']));
    await provider.listLibrary();
    server.listings();
    const series = await provider.listSeriesFolder('S');
    expect(paths(series.files)).toEqual([
      'S/Box/Vol 3.cbz',
      'S/Box/a.jpg',
      'S/Vol 1.cbz',
      'S/Vol 2.mokuro'
    ]);
    expect(paths(series.pageFolders)).toEqual(['S/Vol 2']);
    expect(series.otherFolders).toEqual(['Notes']);
    expect(server.listings().sort()).toEqual(
      ['', '/Box', '/Empty', '/Notes'].map((p) => `1 /mokuro-reader/S${p}`)
    );
  });

  it('is empty for a series that is not there, and rejects when a part of it cannot be read', async () => {
    await connect(new DavServer(FILES));
    expect(await provider.listSeriesFolder('gone')).toEqual({
      files: [],
      pageFolders: [],
      otherFolders: []
    });
    server.intercept = ({ path }) =>
      path.endsWith('/Box') ? new Response('', { status: 404 }) : undefined;
    await expect(provider.listSeriesFolder('S')).rejects.toMatchObject({ code: 'LIST_FAILED' });
  });

  it("passes over a system's own folder that is closed to the user, and over no other", async () => {
    let closed = '/@eaDir';
    await connect(new DavServer(['S/Vol 1.cbz', 'S/@eaDir/x.jpg', 'S/.hack 02/001.jpg']));
    server.intercept = ({ path }) =>
      path.endsWith(closed) ? new Response('', { status: 403 }) : undefined;
    const { files, otherFolders } = await provider.listSeriesFolder('S');
    expect(paths(files)).toEqual(['S/.hack 02/001.jpg', 'S/Vol 1.cbz']);
    expect(otherFolders).toEqual(['.hack 02']);
    closed = '/.hack 02';
    await expect(provider.listSeriesFolder('S')).rejects.toMatchObject({ code: 'LIST_FAILED' });
  });

  it('listRoot is one request', async () => {
    await connect(new DavServer(FILES));
    const root = await provider.listRoot();
    expect(paths(root.files)).toEqual(['catalog.json']);
    expect(root.folders.sort()).toEqual(['S', 'T']);
    expect(server.listings()).toEqual([ROOT]);
  });
});

describe('a page folder is never changed', () => {
  const FILES = ['S/Vol 1.mokuro', 'S/Vol 1/001.jpg', 'S/Vol 2.cbz', 'T/Vol 1.cbz'];
  const file = (path: string): CloudFileMetadata => ({
    provider: 'webdav',
    fileId: `/mokuro-reader/${path}`,
    path,
    modifiedTime: '',
    size: 1
  });
  const changes = () =>
    server.log.filter(({ method }) => !['PROPFIND', 'GET', 'HEAD', 'OPTIONS'].includes(method));

  it('by a delete or a rename of it, of a page, or of its series', async () => {
    await connect(new DavServer(FILES));
    await provider.listLibrary();
    const refused = { code: 'PAGE_FOLDER' };
    await expect(provider.deleteFile(file('S/Vol 1/001.jpg'))).rejects.toMatchObject(refused);
    await expect(provider.deleteFile(file('S/Vol 1'))).rejects.toMatchObject(refused);
    await expect(provider.deleteSeriesFolder('S')).rejects.toMatchObject(refused);
    await expect(provider.renameFolder('S', 'U')).rejects.toMatchObject(refused);
    await expect(provider.renameFolder('S/Vol 1', 'S/Vol 9')).rejects.toMatchObject(refused);
    await expect(
      provider.renameFile(file('S/Vol 1/001.jpg'), 'S/Vol 1/002.jpg')
    ).rejects.toMatchObject(refused);
    await expect(provider.renameFile(file('T/Vol 1.cbz'), 'S/Vol 1/001.jpg')).rejects.toMatchObject(
      refused
    );
    // Emptied or not: it is somebody's volume.
    server.remove('S/Vol 1/001.jpg');
    await provider.removeDirectoryIfEmpty('S/Vol 1');
    expect(changes()).toEqual([]);

    await provider.deleteFile(file('S/Vol 2.cbz'));
    expect(changes().map(({ path }) => path)).toEqual(['/mokuro-reader/S/Vol 2.cbz']);
  });

  it('by a rename when only a fresh listing shows it', async () => {
    await connect(new DavServer(['S/Vol 2.cbz', 'T/Vol 1.cbz']));
    await provider.listLibrary();
    server.file('S/Vol 1/001.jpg');
    await expect(provider.renameFolder('S', 'U')).rejects.toMatchObject({ code: 'PAGE_FOLDER' });
    expect(changes()).toEqual([]);
  });

  it('by a series delete that has to go file by file: the cloud manager lists it first', async () => {
    await connect(new DavServer(['S/Vol 2.cbz']));
    await provider.listLibrary();
    server.file('S/Vol 1/001.jpg');
    server.intercept = ({ method, path }) =>
      method === 'DELETE' && path.endsWith('/S') ? new Response('', { status: 405 }) : undefined;
    await expect(provider.deleteSeriesFolder('S')).rejects.toMatchObject({
      code: 'FOLDER_DELETE_REFUSED'
    });
    expect(changes().map(({ path }) => path)).toEqual(['/mokuro-reader/S']);
    expect(server.nodes.has('/mokuro-reader/S/Vol 2.cbz')).toBe(true);
  });

  it('by an upload of a page that is there already', async () => {
    await connect(new DavServer(FILES));
    await provider.listLibrary();
    const size = server.nodes.get('/mokuro-reader/S/Vol 1/001.jpg')!.size!;
    const receipt = await provider.uploadFile('S/Vol 1/001.jpg', new Blob(['x'.repeat(size)]));
    expect(receipt).toMatchObject({ fileId: '/mokuro-reader/S/Vol 1/001.jpg', size });
    await expect(provider.uploadFile('S/Vol 1/001.jpg', new Blob(['other']))).rejects.toMatchObject(
      { code: 'TARGET_EXISTS' }
    );
    expect(core.uploadFile).not.toHaveBeenCalled();
    expect(changes()).toEqual([]);

    core.uploadFile.mockResolvedValue({ fileId: '/mokuro-reader/S/Vol 1/002.jpg' });
    await provider.uploadFile('S/Vol 1/002.jpg', new Blob(['new']));
    expect(core.uploadFile).toHaveBeenCalledOnce();
  });

  it('nor sent into the account that signed in while it was being looked up', async () => {
    await connect(new DavServer(FILES));
    await provider.listLibrary();
    core.uploadFile.mockResolvedValue({ fileId: '/mokuro-reader/S/Vol 1/002.jpg' });
    server.intercept = ({ path }) => {
      if (path.endsWith('002.jpg')) localStorage.setItem('webdav_username', 'another');
      return undefined;
    };
    await provider.uploadFile('S/Vol 1/002.jpg', new Blob(['new']));
    expect(localStorage.getItem('webdav_username')).toBe('another');
    expect(core.uploadFile.mock.calls[0][0].credentials.webdavUsername).toBe('reader');
  });
});

describe('another account that signs in between two requests', () => {
  const file = (path: string): CloudFileMetadata => ({
    provider: 'webdav',
    fileId: `/mokuro-reader/${path}`,
    path,
    modifiedTime: '',
    size: 1
  });
  const FILES = ['S/Vol 1.cbz', 'S/Vol 1.mokuro', 'T/Vol 1.cbz'];
  const refuseFolder = (path: string) => path.endsWith('/S');
  const operations: [string, () => Promise<unknown>, refusesFolder?: true][] = [
    ['a delete of a series', () => provider.deleteSeriesFolder('S')],
    ['a delete of a series file by file', () => provider.deleteSeriesFolder('S'), true],
    ['a rename of a file', () => provider.renameFile(file('S/Vol 1.cbz'), 'New/Vol 1.cbz')],
    ['a rename of a folder', () => provider.renameFolder('S', 'New')],
    ['the end of an empty folder', () => provider.removeDirectoryIfEmpty('Empty')]
  ];

  it.each(operations)('is never written to by %s', async (_what, run, refusesFolder) => {
    let reached = true;
    for (let switchAt = 1; reached; switchAt++) {
      await connect(new DavServer(FILES, ['Empty']));
      await provider.listLibrary();
      server.log = [];
      const first = server.log.length;
      let requests = 0;
      reached = false;
      server.intercept = async ({ method, path }) => {
        if (++requests === switchAt) {
          reached = true;
          await provider.logout();
          await provider.login({ serverUrl: SERVER, username: 'second', password: 'theirs' });
        }
        return refusesFolder && method === 'DELETE' && refuseFolder(path)
          ? new Response('', { status: 405 })
          : undefined;
      };
      await run().catch(() => {});
      const theirs = `Basic ${btoa('second:theirs')}`;
      const written = server.log
        .slice(first)
        .filter(({ method }) => ['DELETE', 'MOVE', 'MKCOL', 'PUT'].includes(method))
        .filter(({ headers }) => Object.values(headers).includes(theirs));
      expect(written, `signed in at request ${switchAt}`).toEqual([]);
      expect(switchAt).toBeLessThan(30);
    }
  });
});

describe('sending pages into a listed page folder', () => {
  /** The upload core's PUT, against the same server. */
  class ServerXhr {
    upload = {};
    status = 0;
    statusText = '';
    responseText = '';
    onload?: () => void;
    private path = '';
    open(_method: string, url: string) {
      this.path = decodeURIComponent(new URL(url).pathname);
    }
    setRequestHeader() {}
    getResponseHeader() {
      return null;
    }
    send(blob: Blob) {
      const { path } = this;
      server.log.push({ method: 'PUT', url: path, path, headers: {} });
      const there = server.nodes.has(path.slice(0, path.lastIndexOf('/')));
      if (there) server.file(path.replace('/mokuro-reader/', ''), 'x'.repeat(blob.size));
      this.status = there ? 201 : 409;
      queueMicrotask(() => this.onload?.());
    }
  }
  const sent = () => {
    const requests = server.log.map(({ method, path }) => `${method} ${path}`);
    server.log = [];
    return requests;
  };

  beforeEach(async () => {
    vi.stubGlobal('XMLHttpRequest', ServerXhr);
    const { webdavCore } = await import('../../core/providers/webdav-core');
    core.uploadFile.mockReset().mockImplementation(webdavCore.uploadFile);
    await connect(new DavServer(['S/Vol 1/001.jpg', 'S/Vol 1.mokuro']));
    await provider.listLibrary();
    // Whether the library folder is there is asked once.
    await provider.uploadFile('S/Vol 1/002.jpg', new Blob(['2']));
    sent();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('asks for the page and sends it, and nothing else', async () => {
    await provider.uploadFile('S/Vol 1/003.jpg', new Blob(['3']));
    expect(sent()).toEqual([
      'PROPFIND /mokuro-reader/S/Vol 1/003.jpg',
      'PUT /mokuro-reader/S/Vol 1/003.jpg'
    ]);
  });

  it('makes a subfolder once', async () => {
    server.nodes.set('/mokuro-reader/S/Vol 1/b', { lastmod: null, etag: null });
    await provider.uploadFile('S/Vol 1/b/001.jpg', new Blob(['1']));
    expect(sent()).toContain('PROPFIND /mokuro-reader/S/Vol 1/b');
    await provider.uploadFile('S/Vol 1/b/002.jpg', new Blob(['2']));
    expect(sent()).toHaveLength(2);
  });

  it('looks at the folders again after a page that failed', async () => {
    server.remove('S/Vol 1');
    server.log = [];
    await expect(provider.uploadFile('S/Vol 1/003.jpg', new Blob(['3']))).rejects.toMatchObject({
      code: 'UPLOAD_FAILED'
    });
    sent();
    await provider.uploadFile('S/Vol 1/003.jpg', new Blob(['3'])).catch(() => {});
    expect(sent()).toContain('PROPFIND /mokuro-reader/S/Vol 1');
  });

  it('never deletes what appeared under the name after it asked', async () => {
    server.intercept = ({ method, path }) => {
      if (method === 'PROPFIND' && path.endsWith('/003.jpg')) {
        server.intercept = null;
        server.file('S/Vol 1/003.jpg', 'theirs');
        return new Response('', { status: 404 });
      }
    };
    await provider.uploadFile('S/Vol 1/003.jpg', new Blob(['3']));
    expect(sent().some((request) => request.startsWith('DELETE'))).toBe(false);
  });
});
