import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env', () => ({ browser: false }));
const core = vi.hoisted(() => ({ uploadFile: vi.fn() }));
vi.mock('../../../core/cloud-provider-core-registry', () => ({
  getCloudProviderCore: vi.fn(() => core)
}));
const tokens = vi.hoisted(() => ({
  initialize: vi.fn(async () => {}),
  isAuthenticated: vi.fn(() => true),
  getAccessToken: vi.fn(async () => 'TOKEN'),
  renewAccessToken: vi.fn(async () => 'RENEWED'),
  markNeedsAttention: vi.fn()
}));
vi.mock('../token-manager', () => ({ onedriveTokenManager: tokens }));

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
vi.mock('#lib/catalog/stream-scope.js', () => ({ streamScopeOf: () => 'onedrive:me' }));

import { OneDriveProvider } from '../onedrive-provider';
import { PAGE_FOLDER_VECTORS } from '../../../__fixtures__/page-folder-vectors';
import type { PageFolder } from '../../../provider-interface';

interface Item {
  id: string;
  name: string;
  size?: number;
  lastModifiedDateTime?: string;
  folder?: { childCount: number };
  file?: object;
  [facet: string]: unknown;
}

/** Graph over one tree, behind `fetch`, so that requests are counted as sent. */
class FakeGraph {
  readonly items = new Map<string, Item>();
  readonly requests: { url: string; token: string; cache?: string }[] = [];
  /** Answers to give before the tree is asked, per part of the address. */
  readonly answers: [string, () => Response | Promise<Response>][] = [];
  pageSize = 999;

  put(path: string, facets: Partial<Item> = {}): Item {
    return this.add(path, { size: 1, file: {}, ...facets });
  }

  folder(path: string): Item {
    return this.items.get(path) ?? this.add(path, { folder: { childCount: 0 } });
  }

  private add(path: string, rest: Partial<Item>): Item {
    const cut = path.lastIndexOf('/');
    if (cut >= 0 && !this.items.has(path)) this.folder(path.slice(0, cut)).folder!.childCount++;
    const item: Item = {
      id: `id:${path}`,
      name: path.slice(cut + 1),
      lastModifiedDateTime: '2026-01-01T00:00:00Z',
      ...rest
    };
    this.items.set(path, item);
    return item;
  }

  remove(path: string) {
    for (const key of [...this.items.keys()]) {
      if (key === path || key.startsWith(`${path}/`)) this.items.delete(key);
    }
  }

  readonly fetch = async (address: string | URL | Request, init: RequestInit = {}) => {
    const url = decodeURIComponent(String(address));
    const token = (init.headers as Record<string, string>).Authorization.replace('Bearer ', '');
    this.requests.push({ url, token, cache: init.cache });
    const at = this.answers.findIndex(([part]) => url.includes(part));
    if (at >= 0) return this.answers.splice(at, 1)[0][1]();

    const [path, query = ''] = url.split('/me/drive/')[1].split('?');
    if (path.endsWith('/content')) {
      const item = this.byId(path.slice('items/'.length, -'/content'.length));
      return item ? new Response(`bytes of ${item.name}`) : answer(404);
    }
    if (!path.endsWith('/children')) {
      const item = this.items.get(path.replace('root:/', ''));
      return item ? answer(200, item) : answer(404);
    }
    const folder = path.startsWith('items/')
      ? this.pathOf(path.slice('items/'.length, -'/children'.length))
      : path.slice('root:/'.length, -':/children'.length);
    if (folder === undefined || !this.items.has(folder)) return answer(404);
    const children = [...this.items]
      .filter(([p]) => p.startsWith(`${folder}/`) && !p.slice(folder.length + 1).includes('/'))
      .map(([, item]) => item);
    const skip = Number(/skip=(\d+)/.exec(query)?.[1] ?? 0);
    const more = skip + this.pageSize < children.length;
    const next = `https://graph.microsoft.com/v1.0/me/drive/${path}?skip=${skip + this.pageSize}`;
    return answer(200, {
      value: children.slice(skip, skip + this.pageSize),
      ...(more ? { '@odata.nextLink': next } : {})
    });
  };

  private pathOf(id: string): string | undefined {
    return [...this.items].find(([, item]) => item.id === id)?.[0];
  }
  private byId(id: string): Item | undefined {
    return [...this.items.values()].find((item) => item.id === id);
  }
}

const answer = (status: number, body: unknown = {}, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers });

let graph: FakeGraph;
let provider: OneDriveProvider;

beforeEach(() => {
  vi.clearAllMocks();
  verdicts.rows.clear();
  verdicts.loadVerdicts.mockImplementation(async () => new Map(verdicts.rows));
  verdicts.saveVerdicts.mockImplementation(async (_scope: string, found: Iterable<Row>) => {
    for (const row of found) verdicts.rows.set(row.path, row);
  });
  graph = new FakeGraph();
  vi.stubGlobal('fetch', graph.fetch);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  provider = new OneDriveProvider();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function library(files: string[], emptyFolders: string[] = []) {
  graph.folder('mokuro-reader');
  for (const file of files) graph.put(`mokuro-reader/${file}`);
  for (const folder of emptyFolders) graph.folder(`mokuro-reader/${folder}`);
}

const pathsOf = (items: { path: string }[]) => items.map(({ path }) => path).sort();
const listedFolders = () =>
  graph.requests
    .filter(({ url }) => url.includes('/children'))
    .map(({ url }) => /root:\/mokuro-reader\/?(.*?):\/children/.exec(url)![1])
    .sort();
const folder = (path: string): PageFolder => ({
  provider: 'onedrive',
  folderId: `id:mokuro-reader/${path}`,
  path
});

describe('listLibrary', () => {
  it.each(PAGE_FOLDER_VECTORS)(
    '$name',
    async ({ files, emptyFolders, pages, nested, untilOpened }) => {
      library(files, emptyFolders);
      const expected = untilOpened ?? { pages, nested };
      const listing = await provider.listLibrary();
      expect(pathsOf(listing.pageFolders)).toEqual([...expected.pages].sort());
      // The files are the ordinary listing without what is in page folders.
      const outside = (path: string) => !expected.pages.some((p) => path.startsWith(`${p}/`));
      expect(pathsOf(listing.files).filter(outside)).toEqual(
        pathsOf(await provider.listCloudVolumes()).filter(outside)
      );
      expect(listing.files.some(({ path }) => !outside(path) && /\.jpg$/.test(path))).toBe(false);
      const stored = [...verdicts.rows.values()] as Row[];
      expect(pathsOf(stored.filter((row) => row.verdict === 'nested'))).toEqual(
        [...expected.nested].sort()
      );

      // What was found holds on the next listing.
      const again = await provider.listLibrary();
      expect(pathsOf(again.pageFolders)).toEqual([...expected.pages].sort());
      // A folder known to hold pages is not entered: junk in it is seen no more.
      expect(pathsOf(again.files).filter(outside)).toEqual(pathsOf(listing.files).filter(outside));
    }
  );

  it('without subfolders in a series: the same requests and files, and no verdict read', async () => {
    library(['volume-data.json', 'history/dev/events.jsonl', 'S/v.cbz', 'S/v.jpg', 'T/v.cbz']);
    const before = await provider.listCloudVolumes();
    const requests = graph.requests.splice(0);
    expect(await provider.listLibrary()).toEqual({ files: before, pageFolders: [] });
    // `history/<device>` is no candidate; every folder is read once.
    expect(graph.requests.map((r) => r.url).sort()).toEqual(requests.map((r) => r.url).sort());
    expect(verdicts.loadVerdicts).not.toHaveBeenCalled();
    expect(verdicts.saveVerdicts).not.toHaveBeenCalled();
  });

  it('a library that does not exist is empty; a folder that fails below it is an error', async () => {
    expect(await provider.listLibrary()).toEqual({ files: [], pageFolders: [] });
    library(['S/v.cbz']);
    graph.answers.push(['S:/children', () => answer(404)]);
    await expect(provider.listLibrary()).rejects.toThrow(/404/);
  });

  it('does not enter volumes with their .mokuro beside them', async () => {
    const files: string[] = [];
    for (let s = 0; s < 20; s++) {
      for (let v = 0; v < 10; v++) {
        files.push(`S${s}/V${v}.mokuro`);
        for (let p = 0; p < 50; p++) files.push(`S${s}/V${v}/${p}.jpg`);
      }
    }
    library(files);
    const listing = await provider.listLibrary();
    expect(listing.pageFolders).toHaveLength(200);
    expect(listing.files).toHaveLength(200);
    expect(graph.requests).toHaveLength(22);
    expect(verdicts.saveVerdicts).not.toHaveBeenCalled();
  });

  it('looks into an image-only folder once, until its stamp moves or the user asks', async () => {
    library(['S/V/1.jpg']);
    const looked = async (opts = {}) => {
      graph.requests.length = 0;
      expect(pathsOf((await provider.listLibrary(opts)).pageFolders)).toEqual(['S/V']);
      return listedFolders().includes('S/V');
    };
    expect(await looked()).toBe(true);
    expect(await looked()).toBe(false);
    expect(await looked({ lookAgain: true })).toBe(true);
    graph.put('mokuro-reader/S/V/2.jpg');
    expect(await looked()).toBe(true);
    expect(await looked()).toBe(false);
  });

  it("looks once into a folder beside an archive, whose .mokuro may be that one's", async () => {
    library(['S/V.cbz', 'S/V.mokuro', 'S/V/1.jpg', 'S/W.cbz', 'S/W.mokuro', 'S/W/Ch 1.cbz']);
    const listed = async () => {
      graph.requests.length = 0;
      const { files, pageFolders } = await provider.listLibrary();
      expect(pathsOf(pageFolders)).toEqual(['S/V']);
      expect(pathsOf(files)).toContain('S/W/Ch 1.cbz');
      return listedFolders();
    };
    expect(await listed()).toEqual(['', 'S', 'S/V', 'S/W']);
    expect(await listed()).toEqual(['', 'S', 'S/W']);
    const { otherFolders } = await provider.listSeriesFolder('S');
    expect(otherFolders).toEqual([]);
  });

  it('never stores that a folder holds no page', async () => {
    library(['S/Up.mokuro'], ['S/Empty', 'S/Up']);
    await provider.listLibrary({ lookAgain: true });
    const nothing = await provider.listLibrary();
    expect(nothing.pageFolders.map(({ path }) => path)).toEqual(['S/Up']);
    expect(verdicts.rows.size).toBe(0);
    // Pages arrive, and the date of the folder stays.
    graph.put('mokuro-reader/S/Empty/1.jpg');
    expect(pathsOf((await provider.listLibrary()).pageFolders)).toEqual(['S/Empty', 'S/Up']);
  });

  it('judges a folder of archives by what is in it now', async () => {
    library(['S/Box/a.cbz', 'S/Box/1.jpg']);
    await provider.listLibrary();
    expect(verdicts.rows.get('S/Box')).toMatchObject({ verdict: 'nested' });
    graph.remove('mokuro-reader/S/Box/a.cbz');
    const listing = await provider.listLibrary();
    expect(listing.files).toEqual([]);
    expect(pathsOf(listing.pageFolders)).toEqual(['S/Box']);
    expect(verdicts.rows.get('S/Box')).toMatchObject({ verdict: 'pages' });
  });

  it('gives a page folder its id, its date and a stamp that moves with its children', async () => {
    library(['S/V/1.jpg', 'S/V.mokuro']);
    const [first] = (await provider.listLibrary()).pageFolders;
    expect(first).toEqual({
      ...folder('S/V'),
      modifiedTime: '2026-01-01T00:00:00Z',
      stamp: '2026-01-01T00:00:00Z|1'
    });
    graph.put('mokuro-reader/S/V/2.jpg');
    expect((await provider.listLibrary()).pageFolders[0].stamp).not.toBe(first.stamp);
  });
});

describe('listSeriesFolder and listRoot', () => {
  it('lists one series with one request, and names what nobody was told about', async () => {
    library(['S/V.mokuro', 'S/V/1.jpg', 'S/w.cbz', 'S/Box/a.cbz', 'S/Notes/a.txt', 'T/v.cbz']);
    const listing = await provider.listSeriesFolder('S');
    expect(pathsOf(listing.files)).toEqual(['S/Box/a.cbz', 'S/V.mokuro', 'S/w.cbz']);
    expect(pathsOf(listing.pageFolders)).toEqual(['S/V']);
    expect(listing.otherFolders).toEqual(['Notes']);
    expect(listedFolders()).toEqual(['S', 'S/Box', 'S/Notes']);
  });

  it('a series that is gone is empty; any other failure rejects', async () => {
    library(['S/Box/a.cbz']);
    const nothing = { files: [], pageFolders: [], otherFolders: [] };
    expect(await provider.listSeriesFolder('Nope')).toEqual(nothing);
    expect(await provider.listSeriesFolder('No/pe')).toEqual(nothing);
    graph.answers.push(['S:/children', () => answer(503)]);
    await expect(provider.listSeriesFolder('S')).rejects.toThrow(/503/);
    graph.answers.push(['S/Box:/children', () => answer(404)]);
    await expect(provider.listSeriesFolder('S')).rejects.toThrow(/404/);
  });

  it('a title with a slash is a deeper folder, and may be a page folder itself', async () => {
    library(['A/B/v.cbz', 'A/B/more/x.txt', 'A/P/1.jpg']);
    const deeper = await provider.listSeriesFolder('A/B');
    expect(pathsOf(deeper.files)).toEqual(['A/B/v.cbz']);
    expect(deeper.otherFolders).toEqual(['more']);
    const pages = await provider.listSeriesFolder('A/P');
    expect(pages.files).toEqual([]);
    expect(pathsOf(pages.pageFolders)).toEqual(['A/P']);
  });

  it('lists the root with one request', async () => {
    expect(await provider.listRoot()).toEqual({ files: [], folders: [] });
    library(['volume-data.json', 'notes.txt', 'S/v.cbz', 'T/v.cbz']);
    graph.requests.length = 0;
    const root = await provider.listRoot();
    expect(pathsOf(root.files)).toEqual(['volume-data.json']);
    expect(root.folders).toEqual(['S', 'T']);
    expect(graph.requests).toHaveLength(1);
  });
});

describe('listPages', () => {
  it('reads all of it by id, subfolders and later parts of the answer too', async () => {
    library(['S/V/10.jpg', 'S/V/ch2/1.jpg', 'S/V/@eaDir/1.jpg', 'S/V/x.txt']);
    graph.put('mokuro-reader/S/V/2.jpg', {
      size: 9,
      cTag: 'c2',
      image: { width: 800, height: 1200 }
    });
    graph.pageSize = 2;
    const pages = await provider.pages.listPages(folder('S/V'));
    expect(pages.map(({ name }) => name)).toEqual(['2.jpg', '10.jpg', 'ch2/1.jpg']);
    expect(pages[0]).toEqual({
      name: '2.jpg',
      id: 'id:mokuro-reader/S/V/2.jpg',
      size: 9,
      modifiedTime: '2026-01-01T00:00:00Z',
      revision: 'c2',
      width: 800,
      height: 1200
    });
    expect(graph.requests.some(({ url }) => url.includes('@eaDir'))).toBe(false);
    // Without `folder` in the answer a subfolder could not be told from a file.
    expect(graph.requests[0].url).toMatch(/\$select=[^&]*\bfolder\b/);
  });

  it('does not trust the pixels of a turned photo, or an empty facet', async () => {
    library([]);
    const image = { width: 800, height: 1200 };
    graph.put('mokuro-reader/S/V/1.jpg', { image, photo: { orientation: 6 } });
    graph.put('mokuro-reader/S/V/2.jpg', { image, photo: { orientation: 1 } });
    graph.put('mokuro-reader/S/V/3.jpg', { image: {} });
    const pages = await provider.pages.listPages(folder('S/V'));
    expect(pages.map(({ width }) => width)).toEqual([undefined, 800, undefined]);
  });

  it('refuses a folder of archives, and tells one that is gone', async () => {
    library(['S/V/1.jpg', 'S/V/x/a.cbz']);
    await expect(provider.pages.listPages(folder('S/V'))).rejects.toMatchObject({
      reason: 'nested'
    });
    await expect(provider.pages.listPages(folder('S/W'))).rejects.toMatchObject({
      reason: 'gone'
    });
  });
});

describe('readPage', () => {
  const page = { name: '1.jpg', id: 'id:mokuro-reader/S/V/1.jpg', size: 1 };
  const read = (opts = {}) => provider.pages.readPage(folder('S/V'), page, opts);
  beforeEach(() => library(['S/V/1.jpg']));

  it('reads the bytes past the browser cache, and tells that they arrive', async () => {
    const onBytes = vi.fn();
    const blob = await read({ onBytes });
    expect(blob.size).toBe('bytes of 1.jpg'.length);
    expect(onBytes).toHaveBeenCalled();
    expect(graph.requests).toEqual([expect.objectContaining({ cache: 'no-store' })]);
  });

  it('renews a refused token and sends the request once more', async () => {
    graph.answers.push(['/content', () => answer(401)]);
    await read();
    expect(graph.requests.map(({ token }) => token)).toEqual(['TOKEN', 'RENEWED']);
    expect(tokens.renewAccessToken).toHaveBeenCalledWith('TOKEN');
    expect(tokens.markNeedsAttention).not.toHaveBeenCalled();
  });

  it('asks for a sign-in when the new token is refused too, or there is none', async () => {
    graph.answers.push(['/content', () => answer(401)], ['/content', () => answer(401)]);
    await expect(read()).rejects.toMatchObject({ reason: 'sign-in' });
    expect(graph.requests).toHaveLength(2);
    expect(tokens.markNeedsAttention).toHaveBeenCalledTimes(1);
    tokens.getAccessToken.mockRejectedValueOnce(
      Object.assign(new Error('x'), { name: 'InteractionRequiredAuthError' })
    );
    await expect(read()).rejects.toMatchObject({ reason: 'sign-in' });
    tokens.getAccessToken.mockRejectedValueOnce(new Error('endpoints could not be resolved'));
    await expect(read()).rejects.toMatchObject({ reason: 'no-answer' });
  });

  it.each([
    [429, 'rate-limit'],
    [509, 'rate-limit'],
    [503, 'server'],
    [408, 'server'],
    [404, 'gone'],
    [403, 'refused']
  ])('%i is %s', async (status, reason) => {
    graph.answers.push(['/content', () => answer(status, {}, { 'Retry-After': '7' })]);
    await expect(read()).rejects.toMatchObject({ reason, retryAfterMs: 7000 });
    expect(graph.requests).toHaveLength(1);
  });

  it('no network, and an answer that breaks off, are no answer', async () => {
    graph.answers.push(['/content', () => Promise.reject(new TypeError('Failed to fetch'))]);
    await expect(read()).rejects.toMatchObject({ reason: 'no-answer' });
    const broken = new ReadableStream({ start: (c) => c.error(new TypeError('network error')) });
    graph.answers.push(['/content', () => new Response(broken)]);
    await expect(read()).rejects.toMatchObject({ reason: 'no-answer' });
  });

  it('an aborted request rejects as aborted and asks nothing more', async () => {
    const control = new AbortController();
    graph.answers.push([
      '/content',
      () => {
        control.abort();
        return Promise.reject(new DOMException('aborted', 'AbortError'));
      }
    ]);
    await expect(read({ signal: control.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await expect(read({ signal: control.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(graph.requests).toHaveLength(1);
  });
});

describe('sending pages into a page folder', () => {
  beforeEach(() => {
    library(['S/V/1.jpg']);
    core.uploadFile.mockReset().mockResolvedValue({ fileId: 'new' });
  });
  const upload = async (path: string) => {
    graph.requests.length = 0;
    await provider.uploadFile(path, new Blob(['x']));
    return graph.requests.length;
  };

  it('asks for the folder once, and again after a page that failed', async () => {
    expect(await upload('S/V/2.jpg')).toBe(1);
    expect(await upload('S/V/3.jpg')).toBe(0);
    core.uploadFile.mockRejectedValueOnce(new Error('OneDrive upload HTTP 404'));
    await expect(upload('S/V/4.jpg')).rejects.toMatchObject({ code: 'UPLOAD_FAILED' });
    expect(await upload('S/V/4.jpg')).toBe(1);
  });

  it('asks as ever for what is no page', async () => {
    library(['history/dev/events.jsonl']);
    for (const path of ['S/v.cbz', 'history/dev/events.jsonl']) {
      await upload(path);
      expect(await upload(path)).toBe(1);
    }
  });
});
