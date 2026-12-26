import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Writable } from 'svelte/store';

const h = vi.hoisted(() => ({
  provider: null as unknown,
  status: null as unknown,
  library: null as unknown,
  listed: true,
  folder: null as unknown,
  driveFolder: null as string | null,
  /** What is registered for the volume's type, signed in or not. */
  instance: undefined as unknown,
  resumeSession: vi.fn(async () => {}),
  showSnackbar: vi.fn(),
  noteNestedFolder: vi.fn(async () => {}),
  dropStreamText: vi.fn(async () => {})
}));
vi.mock('#lib/util/sync/provider-manager.js', async () => {
  const { writable } = await import('svelte/store');
  h.status = writable({ currentProviderType: 'webdav', needsAttention: false, providers: {} });
  return {
    providerManager: {
      getActiveProvider: () => h.provider,
      getProviderInstance: () => h.instance ?? h.provider,
      status: h.status
    }
  };
});
vi.mock('#lib/util/sync/init-providers.js', () => ({ resumeSession: h.resumeSession }));
vi.mock('#lib/util/sync/cache-manager.js', async () => {
  const { writable } = await import('svelte/store');
  h.library = writable({ files: new Map(), pageFolders: new Map() });
  return {
    cacheManager: {
      library: h.library,
      hasListing: () => h.listed,
      getPageFolder: () => h.folder,
      getCache: () => ({ listedAccountId: () => h.driveFolder })
    }
  };
});
vi.mock('#lib/util/snackbar.js', () => ({ showSnackbar: h.showSnackbar }));
vi.mock('#lib/catalog/page-folder-verdicts.js', () => ({ noteNestedFolder: h.noteNestedFolder }));
vi.mock('#lib/catalog/stream-store.js', async (original) => ({
  ...(await original<typeof import('#lib/catalog/stream-store.js')>()),
  dropStreamText: h.dropStreamText
}));

import { db } from '#lib/catalog/db.js';
import { miscSettings } from '#lib/settings/misc.js';
import type { Page, VolumeData, VolumeMetadata } from '#lib/types/index.js';
import {
  PageAccessError,
  type PageAccess,
  type PageFile,
  type PageFolder,
  type ProviderType
} from '#lib/util/sync/provider-interface.js';
import {
  FakeLocks,
  fakeCacheStorage,
  folderOf,
  jpeg,
  pageFile,
  pageFiles,
  png
} from './__fixtures__/fakes';
import {
  fetchPageForInstall,
  openPageSource,
  purgeStreams,
  relist,
  type PageSource
} from './index';
import { openSources } from './open-sources';
import { pageCache } from './page-cache';
import { _resetLimitersForTests } from './page-limiter';

type Reason = ConstructorParameters<typeof PageAccessError>[2];
const refusal = (reason: Reason) => new PageAccessError(reason, 'webdav', reason);
const HOUR = 3_600_000;

/** What the server holds, and what it was asked. */
const server = {
  files: [] as PageFile[],
  listing: null as Error | null,
  /** Per page id, page name, or '*'. */
  answers: new Map<string, Blob | Error | 'silent'>(),
  reads: [] as string[],
  ids: [] as string[],
  lists: 0,
  /** What the last listing was asked with. */
  asked: undefined as Parameters<PageAccess['listPages']>[1]
};
/** One for the file: the page cache under test opens it once per session. */
const storage = fakeCacheStorage();
let nav: { onLine: boolean; connection?: object };
let volumeNo = 0;
let path = '';
const scope = 'webdav:a';
const opened: PageSource[] = [];

const readPage: PageAccess['readPage'] = async (_folder, page, opts) => {
  server.reads.push(page.name);
  server.ids.push(page.id);
  const { answers } = server;
  const answer =
    answers.get(page.id) ?? answers.get(page.name) ?? answers.get('*') ?? jpeg(page.size || 100);
  if (answer === 'silent') {
    return new Promise((_, reject) =>
      opts?.signal?.addEventListener('abort', () => reject(opts.signal!.reason))
    );
  }
  if (answer instanceof Error) throw answer;
  return answer;
};
const listPages: PageAccess['listPages'] = async (_folder, opts) => {
  server.lists++;
  server.asked = opts;
  if (server.listing) throw server.listing;
  return server.files;
};
const providerOf = (type: ProviderType = 'webdav', accountScope: string | undefined = scope) => ({
  type,
  getStatus: () => ({ accountScope }),
  pages: { concurrency: type === 'filesystem' ? 1 : 5, readPage, listPages, reconnect: vi.fn() }
});
const setStatus = (over: object) =>
  (h.status as Writable<object>).update((status) => ({ ...status, ...over }));

/** Lets the database (real macrotasks) and promises run; no time passes. */
const idle = async () => {
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
};
const after = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await idle();
};

beforeEach(async () => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date']
  });
  vi.setSystemTime('2026-06-01T00:00:00Z');
  localStorage.clear();
  storage.pages().entries.clear();
  nav = { onLine: true };
  vi.stubGlobal('caches', storage);
  vi.stubGlobal('navigator', {
    get onLine() {
      return nav.onLine;
    },
    get connection() {
      return nav.connection;
    },
    locks: new FakeLocks(),
    storage: { estimate: async () => ({ usage: 0, quota: 2 ** 40 }) }
  });
  _resetLimitersForTests();
  miscSettings.update((s) => ({ ...s, streamAhead: 'auto', streamCacheMB: 'auto' }));
  path = `S/V${++volumeNo}`;
  Object.assign(server, { files: [], listing: null, reads: [], ids: [], lists: 0 });
  server.answers.clear();
  Object.assign(h, {
    provider: providerOf(),
    instance: undefined,
    listed: true,
    driveFolder: null
  });
  h.resumeSession.mockReset().mockResolvedValue(undefined);
  h.folder = folderOf(path);
  h.showSnackbar.mockClear();
  setStatus({ currentProviderType: 'webdav', needsAttention: false, providers: {} });
  await Promise.all([db.page_cache.clear(), db.page_locations.clear()]);
  await pageCache.free();
});

afterEach(async () => {
  for (const source of opened.splice(0)) source.dispose();
  await pageCache.flush();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const textOf = (names: string[]): Page[] =>
  names.map((img_path) => ({
    version: '',
    img_width: 1000,
    img_height: 1400,
    blocks: [],
    img_path
  }));

interface OpenOptions {
  listedAgo?: number;
  imageOnly?: boolean;
  provider?: ProviderType;
  scope?: string;
  names?: string[];
}
/** Opens the volume as the reader does after `ensureStreamOpen` stored it. */
async function open(files: PageFile[], options: OpenOptions = {}) {
  const { listedAgo = 0, imageOnly = false, provider = 'webdav' } = options;
  const account_scope = options.scope ?? scope;
  server.files = files;
  await db.page_locations.put({
    account_scope,
    path,
    folder_id: `id:${path}`,
    provider,
    listed_at: Date.now() - listedAgo,
    pages: files
  });
  const names = options.names ?? files.map(({ name }) => name);
  const pages = imageOnly
    ? textOf(names).map((page) => ({ ...page, img_width: 0, img_height: 0 }))
    : textOf(names);
  const source = openPageSource(
    {
      volume_uuid: 'u',
      mokuro_version: imageOnly ? '' : '0.2.1',
      metadata_only: true,
      stream: { account_scope, provider, path }
    } as VolumeMetadata,
    { volume_uuid: 'u', pages } as VolumeData
  );
  opened.push(source);
  const changes: number[] = [];
  source.subscribe((index) => changes.push(index));
  return { source, changes };
}
const view = (source: PageSource, ...visible: number[]) =>
  source.setView({ visible, direction: 1 });
const kinds = (source: PageSource) =>
  Array.from({ length: source.count }, (_, i) => source.state(i).kind);
const nameOf = (n: number) => pageFile(n).name;

describe('openPageSource', () => {
  it('serves an installed volume with its own File objects and no request', async () => {
    const files = { '1.jpg': new File([jpeg()], '1.jpg'), '3.jpg': new File([jpeg()], '3.jpg') };
    const source = openPageSource(
      { mokuro_version: '' } as VolumeMetadata,
      { volume_uuid: 'u', pages: textOf(['1.jpg', '3.jpg']), files } as VolumeData
    );
    expect(source.streamed).toBe(false);
    expect(source.peek(1)).toBe(files['3.jpg']);
    expect(await source.load(0)).toBe(files['1.jpg']);
    expect(source.size(0)).toEqual({ width: 1000, height: 1400 });
    expect(source.state(2)).toEqual({ kind: 'missing' });
    await expect(source.load(2)).rejects.toMatchObject({ reason: 'missing', index: 2 });
    expect(openSources.size).toBe(0);
  });

  it('has only missing pages for a volume of another account', async () => {
    const { source } = await open(pageFiles(2), { scope: 'webdav:other' });
    expect(source.streamed).toBe(false);
    expect(kinds(source)).toEqual(['missing', 'missing']);
  });
});

describe('what is loaded, and when', () => {
  it('visible first, then ten ahead, then two behind; nothing else', async () => {
    const { source } = await open(pageFiles(40));
    await idle();
    expect(server.reads).toEqual([]);
    view(source, 20, 21);
    await idle();
    const expected = [20, 21, ...Array.from({ length: 10 }, (_, i) => 22 + i), 19, 18];
    expect(server.reads).toEqual(expected.map((i) => nameOf(i + 1)));
    expect(source.state(21).kind).toBe('ready');
    expect(source.state(35).kind).toBe('loading');
  });

  it('follows the reading direction, the setting, and mobile data', async () => {
    miscSettings.update((s) => ({ ...s, streamAhead: 3 }));
    const { source } = await open(pageFiles(40));
    source.setView({ visible: [20], direction: -1 });
    await idle();
    expect(server.reads).toEqual([20, 19, 18, 17, 21, 22].map((i) => nameOf(i + 1)));

    miscSettings.update((s) => ({ ...s, streamAhead: 'auto' }));
    nav.connection = { type: 'cellular' };
    server.reads = [];
    view(source, 30);
    await idle();
    expect(server.reads).toEqual([30, 31, 32, 33, 29, 28].map((i) => nameOf(i + 1)));
  });

  it('never fetches a kept page again, also after a reload', async () => {
    const first = await open(pageFiles(5));
    view(first.source, 0);
    await idle();
    expect(server.reads).toHaveLength(5);
    first.source.dispose();
    await pageCache.flush();
    const { source } = await open(pageFiles(5));
    view(source, 0);
    await idle();
    expect(server.reads).toHaveLength(5);
    expect(kinds(source)).toEqual(new Array(5).fill('ready'));
  });

  it('fetches no page twice while turning back and forth without a page cache', async () => {
    miscSettings.update((s) => ({ ...s, streamCacheMB: 'off' }));
    const { source } = await open(pageFiles(30));
    const seen = new Set<File>();
    for (const index of [0, 1, 2, 3, 4, 5, 6, 7, 6, 5, 4, 3, 2, 1, 0, 1, 2, 3]) {
      view(source, index);
      await idle();
      seen.add(source.peek(index)!);
    }
    expect(seen.size).toBe(8);
    expect(new Set(server.reads).size).toBe(server.reads.length);
    // Three ahead at most, for the pages have only the memory.
    expect(server.reads).toHaveLength(11);
    expect(storage.pages().entries.size).toBe(0);
  });

  it('stops loading ahead when the memory is full and nothing else can keep a page', async () => {
    miscSettings.update((s) => ({ ...s, streamCacheMB: 'off' }));
    const big = pageFiles(10).map((file) => ({ ...file, size: 30 * 2 ** 20 }));
    server.answers.set('*', jpeg());
    const { source } = await open(big);
    view(source, 0);
    // Before any page says how large it really is.
    expect(server.reads.length).toBe(0);
    await idle();
    expect(new Set(server.reads)).toEqual(new Set([1, 2, 3].map(nameOf)));
  });

  it('asks once for a page that fits neither in memory nor in the page cache', async () => {
    let collected = false;
    vi.stubGlobal(
      'WeakRef',
      class {
        constructor(private readonly target: object) {}
        deref = () => (collected ? undefined : this.target);
      }
    );
    // Listed far larger than they are, so none is kept.
    const { source } = await open(pageFiles(4).map((file) => ({ ...file, size: 40 * 2 ** 20 })));
    server.answers.set('*', jpeg());
    view(source, 0);
    await idle();
    expect(server.reads).toHaveLength(4);
    collected = true;
    for (const _ of [1, 2, 3]) {
      view(source, 0);
      await idle();
    }
    expect(server.reads.filter((name) => name === nameOf(4)).length).toBeLessThanOrEqual(1);
  });

  it('gives the same File as long as anything holds it', async () => {
    const { source } = await open(pageFiles(40));
    view(source, 0);
    await idle();
    const onScreen = source.peek(0)!;
    view(source, 30);
    await idle();
    expect(source.peek(0)).toBe(onScreen);
    view(source, 0);
    await idle();
    expect(source.peek(0)).toBe(onScreen);
    expect(await source.load(0)).toBe(onScreen);
  });

  it('drops pages nobody waits for any more after a jump', async () => {
    server.answers.set('*', 'silent');
    const { source } = await open(pageFiles(100));
    view(source, 0);
    await idle();
    expect(server.reads).toHaveLength(5);
    const waiting = source.load(9).catch((error) => error);
    server.answers.clear();
    view(source, 60);
    await idle();
    expect(await waiting).toMatchObject({ reason: 'aborted' });
    expect(server.reads).not.toContain(nameOf(10));
    // The five running ones hold every slot, and the page jumped to does not wait for them.
    expect(source.state(60).kind).toBe('ready');
    expect(source.state(61).kind).toBe('loading');
    await after(20_000);
    expect(source.state(61).kind).toBe('ready');
  });

  it('loads a page outside the view when it is asked for, and leaves it to the caller', async () => {
    const { source } = await open(pageFiles(40));
    view(source, 30);
    const cover = await source.load(0);
    expect(cover.name).toBe(nameOf(1));
    expect(source.peek(0)).toBe(cover);
  });

  it('tells the page whose state changed', async () => {
    const { source, changes } = await open(pageFiles(3));
    await idle();
    changes.length = 0;
    view(source, 0);
    await idle();
    expect(changes.sort()).toEqual([0, 1, 2]);
  });
});

describe('an open volume and its folder', () => {
  it('shows pages from the stored locations and lists the folder behind', async () => {
    const { source } = await open(pageFiles(3), { listedAgo: HOUR });
    view(source, 0);
    await idle();
    expect(source.state(0).kind).toBe('ready');
    expect(server.lists).toBe(1);
    expect((await db.page_locations.get([scope, path]))!.listed_at).toBe(Date.now());
  });

  it('does not list a folder again that was listed a moment ago', async () => {
    const { source } = await open(pageFiles(3));
    view(source, 0);
    await idle();
    expect(server.lists).toBe(0);
  });

  it('leaves a gap for a missing image and shows it once it is there', async () => {
    const files = [pageFile(1), pageFile(3)];
    const names = [1, 2, 3].map(nameOf);
    const { source, changes } = await open(files, { names });
    view(source, 0);
    await idle();
    expect(kinds(source)).toEqual(['ready', 'missing', 'ready']);
    expect((await source.load(2)).name).toBe(nameOf(3));
    await expect(source.load(1)).rejects.toMatchObject({ reason: 'missing' });
    changes.length = 0;
    server.files = pageFiles(3);
    relist('S/another');
    await idle();
    expect(server.lists).toBe(0);
    relist(path);
    await idle();
    expect(kinds(source)).toEqual(['ready', 'ready', 'ready']);
    expect(new Set(changes)).toEqual(new Set([1]));
  });

  it('lists once for a burst of changes, and once more for those during a listing', async () => {
    await open(pageFiles(3));
    await idle();
    for (let i = 0; i < 20; i++) relist(path);
    await idle();
    expect(server.lists).toBe(2);
  });

  it('swaps a replaced page in place, and only when the new image is here', async () => {
    const { source } = await open(pageFiles(20));
    view(source, 0);
    await idle();
    const [old, oldNext] = [source.peek(0), source.peek(1)];
    // Same size: only the date tells.
    const newer = { modifiedTime: '2026-05-01T00:00:00Z' };
    server.files = [pageFile(1, newer), pageFile(2, newer), ...pageFiles(20).slice(2)];
    server.answers.set(nameOf(1), 'silent');
    server.reads = [];
    relist(path);
    await idle();
    expect(source.peek(0)).toBe(old);
    expect(source.peek(1)).toBeDefined();
    expect(source.peek(1)).not.toBe(oldNext);
    expect(server.reads.sort()).toEqual([nameOf(1), nameOf(2)]);
    server.answers.clear();
    await after(20_500);
    expect(source.state(0).kind).toBe('ready');
    expect(source.peek(0)).not.toBe(old);
    // The rows hold the new version only.
    await pageCache.flush();
    const row = await db.page_cache.get([scope, path]);
    expect(row!.pages[nameOf(1)].modified).toBe(newer.modifiedTime);
  });

  it('reads Local Folder’s pages where they were, before its listing answers, and keeps none', async () => {
    const local = 'filesystem:mokuro-reader';
    h.provider = providerOf('filesystem', local);
    setStatus({ currentProviderType: 'filesystem' });
    const listed = Promise.withResolvers<PageFile[]>();
    const { pages } = h.provider as ReturnType<typeof providerOf>;
    vi.spyOn(pages, 'listPages').mockReturnValue(listed.promise);
    const { source } = await open(pageFiles(6), {
      provider: 'filesystem',
      scope: local,
      listedAgo: HOUR
    });
    view(source, 0);
    await idle();
    const here = ['ready', 'ready', 'ready', 'ready'];
    expect(kinds(source)).toEqual([...here, 'loading', 'loading']);
    listed.resolve(pageFiles(5));
    await idle();
    expect(kinds(source)).toEqual([...here, 'loading', 'missing']);
    expect(storage.pages().entries.size).toBe(0);
  });

  it('keeps what is here when the folder is gone, and says so once', async () => {
    const { source } = await open(pageFiles(30));
    view(source, 0);
    await idle();
    server.listing = refusal('gone');
    relist(path);
    await idle();
    relist(path);
    await idle();
    view(source, 12);
    await idle();
    expect(source.state(12).kind).toBe('missing');
    view(source, 0);
    await idle();
    expect(source.state(0).kind).toBe('ready');
    expect(h.showSnackbar).toHaveBeenCalledTimes(1);
    expect(h.showSnackbar.mock.calls[0][0]).toBe(
      "This volume's folder is no longer in WebDAV. The pages already loaded stay until you close it."
    );
    server.listing = null;
    relist(path);
    await idle();
    expect(source.state(12).kind).toBe('loading');
  });

  it('hands a folder that holds an archive on, and reads on', async () => {
    const { source } = await open(pageFiles(3), { listedAgo: HOUR });
    server.listing = refusal('nested');
    view(source, 0);
    await idle();
    expect(h.noteNestedFolder).toHaveBeenCalledWith(scope, h.folder);
    expect(source.state(0).kind).toBe('ready');
  });

  it('does not bring a row back that was dropped meanwhile', async () => {
    await open(pageFiles(3), { listedAgo: HOUR });
    await db.page_locations.clear();
    await idle();
    expect(server.lists).toBe(1);
    expect(await db.page_locations.count()).toBe(0);
  });
});

describe('an image-only folder', () => {
  it('learns sizes from the bytes, tells them with the page, and stores them', async () => {
    const files = pageFiles(3).map((file) => ({ ...file, size: 64 }));
    server.answers.set('*', png(800, 1200));
    const { source, changes } = await open(files, { imageOnly: true });
    await idle();
    expect(source.size(0)).toBeUndefined();
    changes.length = 0;
    const seen: unknown[] = [];
    source.subscribe((i) => i === 0 && seen.push([source.state(0).kind, source.size(0)]));
    view(source, 0);
    await idle();
    expect(seen).toEqual([['ready', { width: 800, height: 1200 }]]);
    await after(2000);
    const row = await db.page_locations.get([scope, path]);
    expect(row!.pages[0]).toMatchObject({ width: 800, height: 1200 });

    // The next listing does not know them, and does not take them away.
    relist(path);
    await idle();
    expect((await db.page_locations.get([scope, path]))!.pages[0].width).toBe(800);
  });

  it('takes the sizes a listing gives', async () => {
    const files = pageFiles(2).map((file) => ({ ...file, width: 10, height: 20 }));
    const { source } = await open(files, { imageOnly: true });
    await idle();
    expect(source.size(1)).toEqual({ width: 10, height: 20 });
  });

  it('shows appended pages at once, and other changes at the next open', async () => {
    const { source, changes } = await open(pageFiles(2), { imageOnly: true });
    await db.volumes.put({
      volume_uuid: 'u',
      mokuro_version: '',
      metadata_only: true,
      page_count: 2,
      page_char_counts: [0, 0],
      stream: { account_scope: scope, provider: 'webdav', path }
    } as unknown as VolumeMetadata);
    const counted = async () => (await db.volumes.get('u'))!.page_count;
    await idle();
    changes.length = 0;
    server.files = pageFiles(4);
    relist(path);
    await idle();
    expect(source.count).toBe(4);
    expect(changes).toEqual([2, 3]);
    expect((await source.load(3)).name).toBe(nameOf(4));
    expect(await counted()).toBe(4);

    server.files = [pageFile(0, { name: '000.jpg' }), ...pageFiles(4)];
    relist(path);
    await idle();
    expect(source.count).toBe(4);
    expect((await source.load(0)).name).toBe(nameOf(1));
    expect((await db.page_locations.get([scope, path]))!.pages).toHaveLength(5);
    expect(await counted()).toBe(5);
    await db.volumes.clear();
  });
});

describe('Local Folder, whose listing gives names alone', () => {
  const local = 'filesystem:mokuro-reader';
  const PAGE = { width: 800, height: 1200 };
  /** As `listPages` answers it when asked for names. */
  const named = (count: number, over: Partial<PageFile> = {}): PageFile[] =>
    pageFiles(count).map(({ name, id }) => ({ name, id, size: 0, ...over }));
  const openLocal = (files: PageFile[], options: OpenOptions = {}) => {
    h.provider = providerOf('filesystem', local);
    setStatus({ currentProviderType: 'filesystem' });
    return open(files, { imageOnly: true, provider: 'filesystem', scope: local, ...options });
  };
  const measured = (source: PageSource) =>
    Array.from({ length: source.count }, (_, i) => source.size(i)).filter(Boolean).length;
  beforeEach(() => void server.answers.set('*', png(PAGE.width, PAGE.height)));

  it('asks for no more than names, and hears that the disk is still at work', async () => {
    await openLocal(named(3), { listedAgo: HOUR });
    await idle();
    expect(server.lists).toBe(1);
    expect(server.asked).toMatchObject({ namesOnly: true, onBytes: expect.any(Function) });
  });

  it('measures the pages after those to show, the nearest first', async () => {
    const { source } = await openLocal(named(12));
    await idle();
    // Nobody has said yet which page is read.
    expect(server.reads).toEqual([]);
    view(source, 5);
    await idle();
    const order = [5, 6, 7, 8, 4, 3, 2, 1, 9, 0, 10, 11];
    expect(server.reads).toEqual(order.map((i) => nameOf(i + 1)));
    expect(measured(source)).toBe(12);
    // Only to measure them: they are not here.
    expect(source.state(11).kind).toBe('loading');
  });

  it('tells the sizes together, for the pages are laid out again every time', async () => {
    const { source, changes } = await openLocal(named(40));
    await idle();
    changes.length = 0;
    view(source, 0);
    await idle();
    expect(measured(source)).toBe(40);
    expect(changes).not.toContain(20);
    changes.length = 0;
    await after(1000);
    expect(changes.sort((a, b) => a - b)).toEqual(Array.from({ length: 36 }, (_, i) => i + 4));
  });

  it('measures nothing twice: the next open has the sizes', async () => {
    const first = await openLocal(named(12));
    view(first.source, 0);
    await idle();
    await after(2000);
    first.source.dispose();
    const row = (await db.page_locations.get([local, path]))!;
    expect(row.pages.every(({ width }) => width === PAGE.width)).toBe(true);
    server.reads = [];
    // As the app opens it an hour later: the row's sizes, and a listing without any.
    const { source } = await openLocal(row.pages, { listedAgo: HOUR });
    server.files = named(12);
    view(source, 0);
    await idle();
    expect(measured(source)).toBe(12);
    expect(server.reads).toEqual([0, 1, 2, 3].map((i) => nameOf(i + 1)));
  });

  it('takes the sizes an earlier version of the app stored beside a date', async () => {
    const { source } = await openLocal(
      named(12, { size: 5000, modifiedTime: '2026-01-01T00:00:00Z', ...PAGE }),
      { listedAgo: HOUR }
    );
    server.files = named(12);
    view(source, 0);
    await idle();
    expect(measured(source)).toBe(12);
    expect(server.reads).toHaveLength(4);
    await after(3000);
    const { pages } = (await db.page_locations.get([local, path]))!;
    expect(pages.every(({ width, modifiedTime }) => width === PAGE.width && !modifiedTime)).toBe(
      true
    );
  });

  describe.each([true, false])(
    'a page that another program writes (raw scans: %s)',
    (imageOnly) => {
      const broken = new Blob(['no image']);

      it('is here once it is whole, without a word to the user', async () => {
        server.answers.set(nameOf(1), new Blob([]));
        const { source, changes } = await openLocal(named(3), { imageOnly });
        view(source, 0);
        await idle();
        expect(source.state(0).kind).toBe('loading');
        server.answers.delete(nameOf(1));
        await after(500);
        expect(source.state(0).kind).toBe('ready');
        expect(changes).toContain(0);
      });

      it('is read again when the user comes back to it, or asks', async () => {
        server.answers.set(nameOf(1), broken);
        const { source } = await openLocal(named(40), { imageOnly });
        view(source, 0);
        await idle();
        await after(500);
        expect(source.state(0)).toEqual({ kind: 'failed', reason: 'not-an-image' });
        view(source, 20);
        await idle();
        server.answers.delete(nameOf(1));
        view(source, 0);
        await idle();
        expect(source.state(0).kind).toBe('ready');

        server.answers.set(nameOf(31), broken);
        view(source, 30);
        await idle();
        await after(500);
        expect(source.state(30).kind).toBe('failed');
        server.answers.delete(nameOf(31));
        source.retry(30);
        await idle();
        expect(source.state(30).kind).toBe('ready');
      });

      it('while it was only loaded ahead, is read again on screen, and not on every turn', async () => {
        server.answers.set(nameOf(3), broken);
        const { source } = await openLocal(named(40), { imageOnly });
        view(source, 0);
        await idle();
        await after(500);
        const reads = () => server.reads.filter((name) => name === nameOf(3)).length;
        const before = reads();
        view(source, 1);
        await idle();
        await after(5000);
        expect(reads()).toBe(before);
        server.answers.delete(nameOf(3));
        view(source, 2);
        await idle();
        expect(source.state(2).kind).toBe('ready');
      });
    }
  );

  it('a read that never ends holds up no other page', async () => {
    server.answers.set(nameOf(11), 'silent');
    const { source } = await openLocal(named(40), { imageOnly: false });
    view(source, 10, 11);
    await idle();
    await after(1000);
    expect(source.state(10).kind).toBe('loading');
    expect(source.state(11).kind).toBe('ready');
    expect([12, 13, 14].map((i) => source.state(i).kind)).toEqual(['ready', 'ready', 'ready']);
  });

  it('a page that was gone for a moment is read once more before it counts as missing', async () => {
    const { source } = await openLocal(named(3), { listedAgo: HOUR, imageOnly: false });
    await idle();
    await after(60_000);
    const pages = (h.provider as ReturnType<typeof providerOf>).pages;
    const gone = new Set([nameOf(1), nameOf(2)]);
    vi.spyOn(pages, 'readPage').mockImplementation(async (_folder, page) => {
      server.reads.push(page.name);
      if (gone.has(page.name)) throw refusal('gone');
      return jpeg();
    });
    vi.spyOn(pages, 'listPages').mockImplementation(async () => {
      gone.delete(nameOf(1));
      return server.files;
    });
    view(source, 0);
    await idle();
    expect(kinds(source)).toEqual(['ready', 'missing', 'ready']);
    expect(server.reads.filter((name) => name === nameOf(2))).toHaveLength(2);
  });

  it('believes the page itself, when it was replaced by one of another shape', async () => {
    const { source, changes } = await openLocal(named(3, { width: 10, height: 20 }));
    await idle();
    expect(source.size(0)).toEqual({ width: 10, height: 20 });
    changes.length = 0;
    view(source, 0);
    await idle();
    expect(source.size(0)).toEqual(PAGE);
    expect(changes).toContain(0);
  });

  it('never lets a page to show wait for one that is measured', async () => {
    server.answers.set(nameOf(5), 'silent');
    const { source } = await openLocal(named(40));
    view(source, 0);
    await idle();
    expect(server.reads.at(-1)).toBe(nameOf(5));
    view(source, 20);
    await idle();
    expect(source.state(20).kind).toBe('ready');
  });

  it('goes on past a page without a size, and asks for it once', async () => {
    server.answers.set(nameOf(6), refusal('server'));
    server.answers.set(nameOf(7), new Blob(['no image']));
    server.answers.set(nameOf(8), jpeg());
    const { source } = await openLocal(named(12));
    view(source, 0);
    await idle();
    await after(60_000);
    expect(measured(source)).toBe(9);
    expect(server.reads).toHaveLength(12);
    expect(source.state(5).kind).toBe('loading');
  });

  it('stops when the permission is gone, and goes on when it is back', async () => {
    server.answers.set(nameOf(6), refusal('sign-in'));
    const { source } = await openLocal(named(12));
    view(source, 0);
    await idle();
    expect(server.reads.at(-1)).toBe(nameOf(6));
    setStatus({ providers: { filesystem: { needsAttention: true } } });
    const provider = h.provider;
    h.provider = null;
    setStatus({});
    await idle();
    expect(source.state(9)).toEqual({ kind: 'waiting', reason: 'sign-in' });
    server.answers.delete(nameOf(6));
    h.provider = provider;
    setStatus({ providers: {} });
    await idle();
    expect(measured(source)).toBe(12);
  });

  it('measures nothing of a volume with text, nor of another provider', async () => {
    const withText = await openLocal(named(12), { imageOnly: false });
    view(withText.source, 0);
    await idle();
    expect(server.reads).toHaveLength(4);
    withText.source.dispose();
    server.reads = [];
    h.provider = providerOf();
    setStatus({ currentProviderType: 'webdav' });
    const { source } = await open(pageFiles(30), { imageOnly: true });
    view(source, 0);
    await idle();
    expect(server.reads).toHaveLength(11);
  });
});

describe('when the server does not answer', () => {
  /** To nothing: neither a page nor the folder. */
  const away = () => {
    server.answers.set('*', refusal('no-answer'));
    server.listing = refusal('no-answer');
  };
  const back = () => {
    server.answers.clear();
    server.listing = null;
  };

  it('waits as a whole after four tries, shows kept pages, and comes back by itself', async () => {
    const { source, changes } = await open(pageFiles(40));
    view(source, 0);
    await idle();
    away();
    view(source, 14);
    await idle();
    expect(source.state(14).kind).toBe('loading');
    changes.length = 0;
    await after(8500);
    expect(source.state(14)).toEqual({ kind: 'waiting', reason: 'unreachable' });
    expect(source.state(39)).toEqual({ kind: 'waiting', reason: 'unreachable' });
    expect(changes).toContain(39);
    await expect(source.load(14)).rejects.toMatchObject({ reason: 'unreachable' });

    // Kept pages still open.
    view(source, 5);
    await idle();
    expect(source.state(5).kind).toBe('ready');

    // One page, one try, every 30 seconds.
    view(source, 20);
    server.reads = [];
    await after(30_000);
    expect(server.reads).toEqual([nameOf(21)]);
    back();
    await after(30_000);
    expect(source.state(20).kind).toBe('ready');
    expect(source.state(28).kind).toBe('ready');
  });

  it.each([
    ['others are still to come', 40],
    ['every other page is here', 4]
  ])('one page whose answer always breaks off stops no other: %s', async (_, count) => {
    const { source } = await open(pageFiles(count));
    server.answers.set(nameOf(2), refusal('no-answer'));
    view(source, 0);
    await idle();
    await after(8500);
    expect(kinds(source)).not.toContain('waiting');
    view(source, 1);
    await idle();
    await after(8500);
    expect(source.state(1)).toEqual({ kind: 'failed', reason: 'server' });
    expect(kinds(source)).not.toContain('waiting');
    if (count > 4) {
      expect(source.state(39).kind).toBe('loading');
      view(source, 30);
      await idle();
      expect(source.state(30).kind).toBe('ready');
    }
    // Coming back to it asks again, and then it is there.
    server.answers.clear();
    view(source, 0);
    view(source, 1);
    source.retry(1);
    await idle();
    expect(source.state(1).kind).toBe('ready');
  });

  /** Every page is here but the second, which never gets an answer. */
  const onlyOneLacking = async () => {
    const opened = await open(pageFiles(4));
    server.answers.set(nameOf(2), refusal('no-answer'));
    view(opened.source, 1);
    await idle();
    return opened;
  };

  it('with no other page to ask for, the folder tells whether the server is there', async () => {
    const { source } = await onlyOneLacking();
    server.listing = refusal('no-answer');
    await after(8500);
    expect(server.lists).toBe(1);
    expect(source.state(1)).toEqual({ kind: 'waiting', reason: 'unreachable' });

    // It is back, and the page as broken as before: the page is asked for, then the folder.
    server.listing = null;
    server.reads = [];
    await after(30_000);
    expect(server.reads).toEqual([nameOf(2)]);
    expect(source.state(1).kind).toBe('waiting');
    await after(30_000);
    expect(source.state(1).kind).toBe('loading');
    await after(8500);
    expect(source.state(1)).toEqual({ kind: 'failed', reason: 'server' });
    // And the source rests.
    server.lists = 0;
    server.reads = [];
    await after(120_000);
    expect([server.lists, server.reads]).toEqual([0, []]);
  });

  it.each(['server', 'refused', 'rate-limit'] as const)(
    'a folder that answers "%s" is an answer too',
    async (reason) => {
      const { source } = await onlyOneLacking();
      server.listing = refusal(reason);
      await after(8500);
      expect(source.state(1)).toEqual({ kind: 'failed', reason: 'server' });
    }
  );

  it.each([
    ['gone', { kind: 'missing' }],
    ['sign-in', { kind: 'waiting', reason: 'sign-in' }]
  ] as const)('a folder that answers "%s" says so of the page', async (reason, state) => {
    const { source } = await onlyOneLacking();
    server.listing = refusal(reason);
    await after(8500);
    expect(source.state(1)).toEqual(state);
    server.reads = [];
    await after(120_000);
    expect(server.reads).toEqual([]);
  });

  it('asks for the page anew when the folder has another one by now', async () => {
    const { source } = await onlyOneLacking();
    server.answers.set(server.files[1].id, refusal('no-answer'));
    server.answers.delete(nameOf(2));
    server.files = server.files.map((file, i) =>
      i === 1 ? { ...file, id: 'new', size: 77 } : file
    );
    await after(8500);
    expect(source.state(1).kind).toBe('ready');
    expect(server.ids.at(-1)).toBe('new');
  });

  it('two such pages, one after the other, neither', async () => {
    const { source } = await open(pageFiles(40));
    for (const n of [2, 3]) server.answers.set(nameOf(n), refusal('no-answer'));
    view(source, 1, 2);
    await idle();
    await after(8500);
    expect([1, 2, 3].map((i) => source.state(i).kind)).toEqual(['failed', 'failed', 'ready']);
  });

  it('two such pages far apart, with every other page here: each fails when it is on screen', async () => {
    const { source } = await open(pageFiles(40));
    for (const n of [4, 39]) server.answers.set(nameOf(n), refusal('no-answer'));
    for (let at = 0; at < 40; at += 4) {
      if (at === 4 || at === 36) continue;
      view(source, at, at + 1, at + 2, at + 3);
      await idle();
    }
    // The last of them wants the page beside it too, so by now that one had its tries.
    await after(8500);
    server.lists = 0;
    view(source, 3);
    await idle();
    await after(8500);
    expect(source.state(3)).toEqual({ kind: 'failed', reason: 'server' });
    expect(kinds(source)).not.toContain('waiting');
    view(source, 38);
    await idle();
    await after(8500);
    expect(source.state(38)).toEqual({ kind: 'failed', reason: 'server' });
    expect(kinds(source)).not.toContain('waiting');
    // And the source rests.
    server.reads = [];
    server.lists = 0;
    await after(120_000);
    expect([server.lists, server.reads]).toEqual([0, []]);
  });

  it('a server that is away is known after one page more, and its folder', async () => {
    const { source } = await open(pageFiles(40));
    away();
    view(source, 20);
    await idle();
    await after(8500);
    expect(source.state(20)).toEqual({ kind: 'waiting', reason: 'unreachable' });
    expect(server.lists).toBe(1);
    const asked = new Map<string, number>();
    for (const name of server.reads) asked.set(name, (asked.get(name) ?? 0) + 1);
    expect([...asked.values()].filter((times) => times === 1)).toHaveLength(1);
  });

  it('comes back although the first page it asks for is such a page', async () => {
    const { source } = await open(pageFiles(40));
    away();
    view(source, 0);
    await idle();
    await after(8500);
    expect(source.state(0).kind).toBe('waiting');
    back();
    server.answers.set(nameOf(1), refusal('no-answer'));
    await after(60_000);
    expect(source.state(1).kind).toBe('ready');
    await after(8500);
    expect(source.state(0)).toEqual({ kind: 'failed', reason: 'server' });
  });

  it('says that it waits when a kept page turns out to be gone', async () => {
    const before = await open(pageFiles(3));
    view(before.source, 0);
    await idle();
    before.source.dispose();
    await pageCache.flush();
    server.answers.set('*', refusal('no-answer'));
    nav.onLine = false;
    h.provider = null;
    const { source, changes } = await open(pageFiles(3), { listedAgo: HOUR });
    await idle();
    // Not the row: only the browser knows that it threw the bytes away.
    storage.pages().entries.clear();
    changes.length = 0;
    const asked = source.load(0);
    asked.catch(() => {});
    view(source, 0);
    await idle();
    expect(source.state(0)).toEqual({ kind: 'waiting', reason: 'unreachable' });
    expect(changes).toContain(0);
    await expect(asked).rejects.toMatchObject({ reason: 'unreachable' });
  });

  it('asks at once when the browser is online again, the tab shows, or the user asks', async () => {
    server.answers.set('*', refusal('no-answer'));
    server.listing = refusal('no-answer');
    const { source } = await open(pageFiles(3));
    view(source, 0);
    await idle();
    await after(8500);
    expect(source.state(0).kind).toBe('waiting');
    server.reads = [];
    window.dispatchEvent(new Event('online'));
    await idle();
    expect(server.reads).toEqual([nameOf(1)]);
    document.dispatchEvent(new Event('visibilitychange'));
    await idle();
    expect(server.reads).toHaveLength(2);

    server.answers.set('*', 'silent');
    source.retry();
    await idle();
    expect(source.state(0).kind).toBe('loading');
    expect(source.state(1).kind).toBe('waiting');
    await after(20_000);
    expect(source.state(0).kind).toBe('waiting');
    server.answers.clear();
    source.retry(0);
    await idle();
    expect(kinds(source)).toEqual(['ready', 'ready', 'ready']);
  });

  it('does not ask while the tab is hidden', async () => {
    server.answers.set('*', refusal('no-answer'));
    server.listing = refusal('no-answer');
    const { source } = await open(pageFiles(3));
    view(source, 0);
    await idle();
    await after(8500);
    expect(source.state(0).kind).toBe('waiting');
    server.reads = [];
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await after(120_000);
    expect(server.reads).toEqual([]);
  });

  it('opens a volume read before without any connection', async () => {
    const before = await open(pageFiles(20));
    view(before.source, 0);
    await idle();
    before.source.dispose();
    await pageCache.flush();
    nav.onLine = false;
    h.provider = null;
    h.listed = false;
    localStorage.setItem('stream_last_scope', scope);
    server.reads = [];
    const { source } = await open(pageFiles(20), { listedAgo: HOUR });
    view(source, 0);
    await idle();
    expect(source.state(0).kind).toBe('ready');
    expect(source.state(15)).toEqual({ kind: 'waiting', reason: 'unreachable' });
    expect(server.reads).toEqual([]);

    nav.onLine = true;
    h.provider = providerOf();
    view(source, 15);
    setStatus({ needsAttention: false });
    await idle();
    expect(source.state(15).kind).toBe('ready');
    expect(server.lists).toBe(1);
  });
});

describe('while the app connects', () => {
  /** The app has just started: a provider is configured, and not signed in yet. */
  const starting = async (type: ProviderType = 'webdav', instance: object = {}) => {
    const account = `${type}:a`;
    h.provider = null;
    h.instance = { type, ...instance };
    h.listed = false;
    localStorage.setItem('stream_last_scope', account);
    setStatus({ currentProviderType: type, providers: { [type]: { hasStoredCredentials: true } } });
    const { source } = await open(pageFiles(3), {
      provider: type,
      scope: account,
      listedAgo: HOUR
    });
    view(source, 0);
    return source;
  };
  const connected = async (type: ProviderType = 'webdav') => {
    h.provider = providerOf(type, `${type}:a`);
    setStatus({});
    await idle();
  };

  it('loads until the provider is there, and asks for a sign-in when it never comes', async () => {
    const source = await starting('onedrive', { reauthenticate() {} });
    await after(29_000);
    expect(source.state(0).kind).toBe('loading');
    await after(1000);
    expect(source.state(0)).toEqual({ kind: 'waiting', reason: 'sign-in' });
    await connected('onedrive');
    expect(source.state(0).kind).toBe('ready');
    expect(h.resumeSession).not.toHaveBeenCalled();
  });

  it('a server that was away at the start: says so at once, and signs in by itself later', async () => {
    const source = await starting('webdav', { sessionPending: true, async resumeSession() {} });
    await idle();
    expect(source.state(0)).toEqual({ kind: 'waiting', reason: 'unreachable' });
    expect(h.resumeSession).not.toHaveBeenCalled();
    await after(30_000);
    expect(h.resumeSession).toHaveBeenCalledExactlyOnceWith('webdav');
    window.dispatchEvent(new Event('online'));
    await idle();
    expect(h.resumeSession).toHaveBeenCalledTimes(2);
    expect(source.state(0).kind).toBe('waiting');
    expect(server.reads).toEqual([]);

    h.resumeSession.mockImplementation(() => connected());
    await after(30_000);
    expect(source.state(0).kind).toBe('ready');
    expect(server.lists).toBe(1);
  });

  it('Try again signs in too, and the page shows that it loads meanwhile', async () => {
    const source = await starting('mega', { sessionPending: true, async resumeSession() {} });
    await idle();
    let end!: () => void;
    h.resumeSession.mockReturnValueOnce(new Promise((resolve) => (end = resolve)));
    source.retry(0);
    await idle();
    expect(source.state(0).kind).toBe('loading');
    expect(source.state(1).kind).toBe('waiting');
    end();
    await idle();
    expect(source.state(0)).toEqual({ kind: 'waiting', reason: 'unreachable' });
  });

  it('a sign-in that hangs is a server that does not answer', async () => {
    const source = await starting('webdav', { async resumeSession() {} });
    await after(30_000);
    expect(source.state(0)).toEqual({ kind: 'waiting', reason: 'unreachable' });
  });

  it('reads nothing from another account', async () => {
    const { source } = await open(pageFiles(3));
    h.provider = providerOf('webdav', 'webdav:b');
    setStatus({});
    view(source, 0);
    await idle();
    expect(source.state(0)).toEqual({ kind: 'waiting', reason: 'sign-in' });
    expect(server.reads).toEqual([]);
  });

  it('reads as the last account while Google Drive has not named this one', async () => {
    const drive = 'google-drive:ROOT';
    h.provider = providerOf('google-drive', 'google-drive:default');
    h.listed = false;
    setStatus({ currentProviderType: 'google-drive' });
    localStorage.setItem('stream_last_scope', drive);
    const { source } = await open(pageFiles(3), { provider: 'google-drive', scope: drive });
    view(source, 0);
    await idle();
    expect(source.state(0).kind).toBe('ready');
    // The listing names another account.
    h.driveFolder = 'OTHER';
    (h.library as Writable<object>).update((library) => ({ ...library }));
    server.reads = [];
    source.retry();
    await idle();
    expect(server.reads).toEqual([]);
  });
});

describe('when one page fails', () => {
  it('a server error is shown on a visible page only, and Try again loads it', async () => {
    server.answers.set(nameOf(1), refusal('server'));
    server.answers.set(nameOf(3), refusal('server'));
    const { source } = await open(pageFiles(5));
    view(source, 0);
    await idle();
    await after(8500);
    expect(source.state(0)).toEqual({ kind: 'failed', reason: 'server' });
    expect(source.state(1).kind).toBe('ready');
    expect(source.state(2).kind).toBe('loading');
    await expect(source.load(0)).rejects.toMatchObject({ reason: 'server' });

    // The page ahead is not asked for again and again.
    server.reads = [];
    await after(60_000);
    expect(server.reads).toEqual([]);
    view(source, 2);
    await idle();
    // On screen now; and the first page, left behind, is tried again.
    expect(server.reads).toEqual([nameOf(3), nameOf(1)]);

    server.answers.clear();
    view(source, 0);
    await after(500); // the wait before its second try
    expect(source.state(0).kind).toBe('ready');
  });

  it('retry loads a failed page again', async () => {
    server.answers.set(nameOf(1), refusal('refused'));
    const { source } = await open(pageFiles(3));
    view(source, 0);
    await idle();
    expect(source.state(0)).toEqual({ kind: 'failed', reason: 'refused' });
    expect(source.state(1).kind).toBe('ready');
    server.answers.clear();
    source.retry(0);
    await idle();
    expect(source.state(0).kind).toBe('ready');
  });

  it('a file that is no image says so and is not kept', async () => {
    server.answers.set(nameOf(1), new Blob(['<svg/>'.padEnd(100)]));
    const { source } = await open(pageFiles(3));
    view(source, 0);
    await idle();
    expect(source.state(0)).toEqual({ kind: 'failed', reason: 'not-an-image' });
    await pageCache.flush();
    expect(Object.keys((await db.page_cache.get([scope, path]))!.pages)).not.toContain(nameOf(1));
  });

  it('a page not found is looked for by its name, once a minute', async () => {
    server.answers.set('*', refusal('gone'));
    const { source } = await open(pageFiles(3), { listedAgo: 2 * HOUR });
    await idle();
    expect(server.lists).toBe(1);
    await after(60_000);
    // MEGA: a new handle under the same name.
    server.files = pageFiles(3).map((file) => ({ ...file, id: `new-${file.name}`, revision: 'n' }));
    const read = vi.spyOn((h.provider as ReturnType<typeof providerOf>).pages, 'readPage');
    read.mockImplementation(async (_folder, page) => {
      server.ids.push(page.id);
      if (!page.id.startsWith('new-') || page.name === nameOf(2)) throw refusal('gone');
      return jpeg();
    });
    view(source, 0);
    await idle();
    expect(server.lists).toBe(2);
    expect(kinds(source)).toEqual(['ready', 'missing', 'ready']);
    await after(30_000);
    expect(server.lists).toBe(2);

    // Try again asks at once.
    read.mockResolvedValue(jpeg());
    source.retry(1);
    await idle();
    expect(server.lists).toBe(3);
    expect(source.state(1).kind).toBe('ready');
  });

  it('a lost sign-in stops everything until the provider is connected again', async () => {
    const { source } = await open(pageFiles(40));
    view(source, 0);
    await idle();
    server.answers.set('*', refusal('sign-in'));
    setStatus({ needsAttention: true });
    view(source, 20);
    await idle();
    expect(source.state(20)).toEqual({ kind: 'waiting', reason: 'sign-in' });
    server.reads = [];
    await after(120_000);
    setStatus({ needsAttention: true });
    await idle();
    expect(server.reads).toEqual([]);
    server.answers.clear();
    setStatus({ needsAttention: false });
    await idle();
    expect(source.state(20).kind).toBe('ready');
  });
});

describe('closing', () => {
  it('aborts what runs, refuses what waits, and says nothing more', async () => {
    server.answers.set('*', 'silent');
    const { source, changes } = await open(pageFiles(10));
    view(source, 0);
    await idle();
    const load = source.load(0).catch((error) => error);
    changes.length = 0;
    source.dispose();
    expect(await load).toMatchObject({ reason: 'aborted' });
    await after(120_000);
    expect(changes).toEqual([]);
    expect(server.reads).toHaveLength(5);
    expect(openSources.size).toBe(0);
    await expect(source.load(0)).rejects.toMatchObject({ reason: 'aborted' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a sign-out closes the open volume and removes everything of the account', async () => {
    const { source } = await open(pageFiles(3));
    view(source, 0);
    await idle();
    await db.page_folders.put({ account_scope: scope, path, verdict: 'pages', looked_at: 1 });
    await db.page_folders.put({
      account_scope: 'webdav:b',
      path,
      verdict: 'pages',
      looked_at: 1
    });
    const purge = purgeStreams([scope, scope]);
    await idle();
    await purge;
    expect(openSources.size).toBe(0);
    expect(await db.page_cache.count()).toBe(0);
    expect(await db.page_locations.count()).toBe(0);
    expect(storage.pages().entries.size).toBe(0);
    expect(h.dropStreamText).toHaveBeenCalledWith(scope, [path]);
    expect((await db.page_folders.toArray()).map((row) => row.account_scope)).toEqual(['webdav:b']);
    expect(localStorage.getItem('stream_purge_owed')).toBeNull();
  });
});

describe('fetchPageForInstall', () => {
  const folder = (): PageFolder => h.folder as PageFolder;
  const never = new AbortController().signal;
  const install = async (file: PageFile, signal = never) => {
    const result = fetchPageForInstall(folder(), file, signal).then(
      (value) => value,
      (error) => error
    );
    await after(0);
    return result;
  };

  it('takes kept pages, fetches the rest, and protects them all', async () => {
    const { source } = await open(pageFiles(20));
    view(source, 0);
    await idle();
    const read = server.reads.length;
    expect(await install(pageFile(1))).toMatchObject({ name: nameOf(1), type: 'image/jpeg' });
    expect(server.reads).toHaveLength(read);
    expect(await install(pageFile(20))).toMatchObject({ name: nameOf(20) });
    expect(server.reads).toHaveLength(read + 1);
    await pageCache.flush();
    const row = await db.page_cache.get([scope, path]);
    expect(row!.installing_at).toBe(Date.now());
    expect(row!.pages[nameOf(20)]).toBeDefined();
    // The next try, in this session or another, finds it.
    await install(pageFile(20));
    expect(server.reads).toHaveLength(read + 1);
  });

  it('fetches again what was replaced since', async () => {
    await install(pageFile(1));
    await install(pageFile(1, { modifiedTime: '2026-05-05T00:00:00Z' }));
    expect(server.reads).toHaveLength(2);
  });

  it('ends with the reason: the abort, the provider’s, or a full device', async () => {
    const control = new AbortController();
    server.answers.set('*', 'silent');
    const running = install(pageFile(1), control.signal);
    await idle();
    control.abort(new Error('cancelled'));
    await expect(running).resolves.toMatchObject({ message: 'cancelled' });

    server.answers.set('*', refusal('refused'));
    expect(await install(pageFile(2))).toMatchObject({ reason: 'refused' });

    server.answers.clear();
    const cache = storage.pages();
    cache.putError = new DOMException('full', 'QuotaExceededError');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await install(pageFile(3))).toMatchObject({ name: 'QuotaExceededError' });
    cache.putError = null;

    h.provider = null;
    expect(await install(pageFile(4))).toMatchObject({ reason: 'sign-in' });
  });
});
