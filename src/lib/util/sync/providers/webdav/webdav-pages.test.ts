import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The webdav library binds `fetch` when it loads.
const wire = vi.hoisted(() => {
  const state: { fetch: typeof fetch } = { fetch: () => Promise.reject(new Error('no server')) };
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    state.fetch(input, init)) as typeof fetch;
  return state;
});
const identity = vi.hoisted(() => ({ kind: 'authenticated' as string }));
vi.mock('$app/env', () => ({ browser: true, dev: false, building: false, version: 'test' }));
vi.mock('./identity', async (original) => ({
  ...(await original<typeof import('./identity')>()),
  fetchServerIdentity: vi.fn(async () => ({
    kind: identity.kind,
    username: 'reader',
    role: 'editor',
    permissions: { canWriteProgress: true, canAddFiles: true, canModifyDelete: true }
  }))
}));
vi.mock('#lib/util/snackbar.js', () => ({ showSnackbar: vi.fn() }));

import { MAX_PAGES } from '../../page-folders';
import { PageAccessError, type PageFile, type PageFolder } from '../../provider-interface';
import { DavServer, SERVER } from './__fixtures__/dav-server';
import { WebDAVProvider } from './webdav-provider';
import { webdavPageAccess, type PageSession } from './webdav-pages';

const folder: PageFolder = {
  provider: 'webdav',
  folderId: '/mokuro-reader/S/Vol #1',
  path: 'S/Vol #1'
};
const page = (name: string): PageFile => ({ name, id: `${folder.folderId}/${name}`, size: 1 });
const reasonOf = (work: Promise<unknown>) =>
  work.then(
    () => 'no failure',
    (error) => (error instanceof PageAccessError ? error.reason : error)
  );

const session: PageSession = {
  account: async () => ({ serverUrl: SERVER, authorization: 'Basic abc' }),
  refused: async () => 'final',
  reconnect: () => {}
};
const pages = webdavPageAccess(session);

let server: DavServer;
function serve(files: string[], emptyFolders?: string[]) {
  server = new DavServer(files, emptyFolders);
  wire.fetch = server.fetch;
}
const requests = () => server.log.map(({ method, path }) => `${method} ${path}`);

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  localStorage.clear();
  identity.kind = 'authenticated';
});
afterEach(() => vi.restoreAllMocks());

describe('readPage', () => {
  it('is one GET, past the browser cache, that tells of every piece', async () => {
    serve(['S/Vol #1/50% é.jpg']);
    server.file('S/Vol #1/50% é.jpg', 'x'.repeat(2500));
    server.chunk = 1000;
    const onBytes = vi.fn();
    const blob = await pages.readPage(folder, page('50% é.jpg'), { onBytes });
    expect(blob.size).toBe(2500);
    expect(onBytes.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(server.log).toHaveLength(1);
    expect(server.log[0]).toMatchObject({
      method: 'GET',
      url: `${SERVER}/mokuro-reader/S/Vol%20%231/50%25%20%C3%A9.jpg`,
      headers: { authorization: 'Basic abc' },
      cache: 'no-store'
    });
  });

  it('stops with the reason of its signal: before the request, during it, and in the body', async () => {
    serve(['S/Vol #1/1.jpg']);
    const reason = new Error('page left the window');
    const before = new AbortController();
    before.abort(reason);
    await expect(pages.readPage(folder, page('1.jpg'), { signal: before.signal })).rejects.toBe(
      reason
    );
    expect(server.log).toEqual([]);

    const during = new AbortController();
    server.intercept = async () => {
      during.abort(reason);
      throw new TypeError('Failed to fetch');
    };
    await expect(pages.readPage(folder, page('1.jpg'), { signal: during.signal })).rejects.toBe(
      reason
    );

    const body = new AbortController();
    server.intercept = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            body.abort(reason);
            controller.error(new DOMException('aborted', 'AbortError'));
          }
        })
      );
    await expect(pages.readPage(folder, page('1.jpg'), { signal: body.signal })).rejects.toBe(
      reason
    );
  });

  it.each([
    [404, 'gone'],
    [410, 'gone'],
    [429, 'rate-limit'],
    [408, 'server'],
    [500, 'server'],
    [503, 'server'],
    [403, 'refused'],
    [401, 'sign-in']
  ])('%i means "%s", and is not asked again', async (status, reason) => {
    serve([]);
    server.intercept = () => new Response('', { status, headers: { 'Retry-After': '7' } });
    const error = await pages.readPage(folder, page('1.jpg')).catch((e) => e);
    expect(error).toBeInstanceOf(PageAccessError);
    expect(error).toMatchObject({ reason, providerType: 'webdav' });
    expect(error.retryAfterMs).toBe([429, 408, 500, 503].includes(status) ? 7000 : undefined);
    expect(server.log).toHaveLength(1);
  });

  it('no answer, or half of one, is "no-answer"', async () => {
    serve([]);
    server.intercept = () => Promise.reject(new TypeError('Failed to fetch'));
    expect(await reasonOf(pages.readPage(folder, page('1.jpg')))).toBe('no-answer');
    server.intercept = () =>
      new Response(
        new ReadableStream({ pull: (controller) => controller.error(new TypeError('network')) })
      );
    expect(await reasonOf(pages.readPage(folder, page('1.jpg')))).toBe('no-answer');
  });
});

describe('listPages', () => {
  it('lists the folder and its plain subfolders, in reading order', async () => {
    serve(
      [
        'S/Vol #1/10.jpg',
        'S/Vol #1/2.jpg',
        'S/Vol #1/info.txt',
        'S/Vol #1/ch2/1.png',
        'S/Vol #1/@eaDir/2.jpg',
        'S/Vol #1/a/b/c/1.jpg',
        'S/Vol #1/a/b/c/d/1.jpg'
      ],
      ['S/Vol #1/empty']
    );
    const listed = await pages.listPages(folder);
    expect(listed.map(({ name }) => name)).toEqual(['2.jpg', '10.jpg', 'a/b/c/1.jpg', 'ch2/1.png']);
    const node = server.nodes.get('/mokuro-reader/S/Vol #1/2.jpg')!;
    expect(listed[0]).toEqual({
      name: '2.jpg',
      id: '/mokuro-reader/S/Vol #1/2.jpg',
      size: node.size,
      modifiedTime: node.lastmod,
      revision: node.etag
    });
    expect(requests().sort()).toEqual(
      ['', '/a', '/a/b', '/a/b/c', '/ch2', '/empty'].map(
        (path) => `PROPFIND ${folder.folderId}${path}`
      )
    );
    expect(server.log.every(({ depth }) => depth === '1')).toBe(true);
  });

  it('rejects a folder of archives, a folder that is gone, and an answer that is no listing', async () => {
    serve(['S/Vol #1/1.jpg', 'S/Vol #1/x/Vol 1.cbz']);
    expect(await reasonOf(pages.listPages(folder))).toBe('nested');
    expect(await reasonOf(pages.listPages({ ...folder, folderId: '/mokuro-reader/gone' }))).toBe(
      'gone'
    );
    server.intercept = () => new Response('<html>sign in</html>', { status: 200 });
    expect(await reasonOf(pages.listPages(folder))).toBe('server');
  });

  it('gives a folder without pages as an empty list', async () => {
    serve([], ['S/Vol #1']);
    expect(await pages.listPages(folder)).toEqual([]);
  });

  it('has a bound on pages and on requests', async () => {
    serve(
      [...Array(MAX_PAGES + 20).keys()].map((i) => `S/Vol #1/${i}.jpg`),
      ['S/Vol #1/x', 'S/Vol #1/y']
    );
    expect(await pages.listPages(folder)).toHaveLength(MAX_PAGES);
    expect(server.log).toHaveLength(1);
  });
});

describe('the session', () => {
  const TOKEN_PATH = '/login/api/token';
  let provider: WebDAVProvider;
  let issued: number;
  let answerToken: () => Response | Promise<Response>;
  const login = (password: string) =>
    provider.login({ serverUrl: SERVER, username: 'reader', password });
  const tokenRequests = () => server.log.filter(({ path }) => path === TOKEN_PATH).length;
  /** Only this header is let through to pages. */
  let accepted: string | null;

  beforeEach(() => {
    serve([1, 2, 3, 4, 5].map((i) => `S/Vol #1/${i}.jpg`));
    issued = 0;
    accepted = null;
    answerToken = () =>
      new Response(
        JSON.stringify({
          token: `token-${++issued}`,
          token_type: 'Bearer',
          kind: 'reader',
          expires_at: Date.now() / 1000 + 86400 * 90,
          user: { username: 'reader', role: 'editor' }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    server.intercept = ({ path, method, headers }) => {
      if (path === TOKEN_PATH) return answerToken();
      if (method === 'GET' && accepted && headers.authorization !== accepted) {
        return new Response('', { status: 401 });
      }
      return undefined;
    };
    provider = new WebDAVProvider();
  });

  const readAll = () =>
    Promise.all(
      [1, 2, 3, 4, 5].map((i) => reasonOf(provider.pages.readPage(folder, page(`${i}.jpg`))))
    );

  it('gets one new token for five pages refused at once', async () => {
    await login('secret');
    expect(tokenRequests()).toBe(1);
    accepted = 'Bearer token-2';
    server.log = [];
    expect(await readAll()).toEqual(Array(5).fill('no failure'));
    expect(tokenRequests()).toBe(1);
    expect(server.log.filter(({ method }) => method === 'GET')).toHaveLength(10);
  });

  it('waits when a new token cannot be had right now, and keeps the password', async () => {
    await login('secret');
    accepted = 'Bearer token-2';
    answerToken = () => Promise.reject(new TypeError('Failed to fetch'));
    expect(await readAll()).toEqual(Array(5).fill('no-answer'));
    expect(provider.getStatus().needsAttention).toBe(false);
    expect(localStorage.getItem('webdav_password')).toBe('secret');
  });

  it('asks for a sign-in when the password is refused', async () => {
    await login('secret');
    accepted = 'Bearer token-9';
    answerToken = () => new Response('{"error":"Invalid credentials"}', { status: 401 });
    expect(await readAll()).toEqual(Array(5).fill('sign-in'));
    expect(provider.getStatus().needsAttention).toBe(true);
    // And sends nothing more until then.
    server.log = [];
    expect(await readAll()).toEqual(Array(5).fill('sign-in'));
    expect(server.log).toEqual([]);
  });

  it('a late refusal of the old password does not touch the new one', async () => {
    answerToken = () => new Response('', { status: 404 });
    await login('old');
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const plain = server.intercept!;
    server.intercept = async (request) => {
      if (request.method !== 'GET' || request.path !== `${folder.folderId}/1.jpg`) {
        return plain(request);
      }
      if (request.headers.authorization === oldHeader) {
        await held;
        return new Response('', { status: 401 });
      }
      return undefined;
    };
    const oldHeader = `Basic ${btoa('reader:old')}`;
    const read = reasonOf(provider.pages.readPage(folder, page('1.jpg')));
    await vi.waitFor(() => expect(server.log.at(-1)?.method).toBe('GET'));
    await login('new');
    release();
    expect(await read).toBe('no failure');
    expect(localStorage.getItem('webdav_password')).toBe('new');
    expect(provider.getStatus().needsAttention).toBe(false);
  });

  it('without a session: "sign-in", but "no-answer" while the stored one waits for its server', async () => {
    expect(await reasonOf(provider.pages.readPage(folder, page('1.jpg')))).toBe('sign-in');
    await login('secret');
    const answer = server.intercept;
    server.intercept = () => Promise.reject(new TypeError('Failed to fetch'));
    provider = new WebDAVProvider();
    await provider.whenReady();
    server.log = [];
    expect(await reasonOf(provider.pages.readPage(folder, page('1.jpg')))).toBe('no-answer');
    expect(server.log).toEqual([]);
    server.intercept = answer;
    await login('secret');
    expect(await reasonOf(provider.pages.readPage(folder, page('1.jpg')))).toBe('no failure');
    await provider.logout();
    expect(await reasonOf(provider.pages.listPages(folder))).toBe('sign-in');
  });

  it('reads a public server without credentials', async () => {
    identity.kind = 'anonymous';
    await provider.login({ serverUrl: SERVER });
    server.log = [];
    expect(await reasonOf(provider.pages.readPage(folder, page('1.jpg')))).toBe('no failure');
    expect(server.log[0].headers.authorization).toBeUndefined();
  });
});
