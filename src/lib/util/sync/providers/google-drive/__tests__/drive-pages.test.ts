/** Reading the pages of a page folder from Google Drive. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({
  token: 'T1',
  renewal: { kind: 'failed' } as { kind: string; token?: string }
}));
const tokens = vi.hoisted(() => ({
  isAuthenticated: vi.fn(() => true),
  getAccessToken: vi.fn(async () => session.token),
  renewRejectedToken: vi.fn(async (_refused: string) => {
    if (session.renewal.token) session.token = session.renewal.token;
    return session.renewal;
  }),
  reAuthenticate: vi.fn(),
  clearToken: vi.fn(),
  initTokenClient: vi.fn(async () => {}),
  token: { subscribe: (run: (token: string) => void) => (run(session.token), () => {}) }
}));
vi.mock('../token-manager', () => ({ tokenManager: tokens }));
vi.mock('#lib/util/snackbar.js', () => ({ showSnackbar: vi.fn() }));

import type { PageFolder } from '../../../provider-interface';
import { FakeDrive, type Node } from '../__fixtures__/fake-drive';
import { drivePages } from '../drive-pages';

type Answer = () => Response | Promise<Response>;
let drive: FakeDrive;
let folder: PageFolder;
let sent: { url: URL; token: string; init: RequestInit }[];
/** Answers given before the account is asked. */
let answers: Answer[];
let tokenCount = 0;

const refusalBody = (reason?: string) =>
  JSON.stringify({ error: reason ? { errors: [{ reason }] } : {} });
const refuse =
  (status: number, reason?: string, headers?: Record<string, string>): Answer =>
  () =>
    new Response(refusalBody(reason), { status, headers });

async function answer(input: string, init: RequestInit): Promise<Response> {
  init.signal?.throwIfAborted();
  const url = new URL(input);
  const token = new Headers(init.headers).get('Authorization')!.replace('Bearer ', '');
  sent.push({ url, token, init });
  const next = answers.shift();
  if (next) return next();
  const id = url.pathname.match(/\/files\/([^/]+)$/)?.[1];
  if (id) {
    const node = drive.nodes.get(id);
    if (!node) return refuse(404, 'notFound')();
    return new Response(`bytes of ${node.name}`, { headers: { 'Content-Type': node.mimeType } });
  }
  const { q, fields, pageSize, pageToken } = Object.fromEntries(url.searchParams);
  return Response.json(await drive.list({ q, fields, pageSize: Number(pageSize), pageToken }));
}

const page = (node: Node) => ({ name: node.name, id: node.id, size: 1 });

beforeEach(() => {
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  // A token of its own per test: one refused for good stays refused.
  session.token = `T${++tokenCount}`;
  session.renewal = { kind: 'failed' };
  vi.clearAllMocks();
  drive = new FakeDrive();
  sent = [];
  answers = [];
  folder = {
    provider: 'google-drive',
    folderId: drive.folder('S/Vol 1').id,
    path: 'S/Vol 1'
  };
  vi.stubGlobal('fetch', vi.fn(answer));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('listPages', () => {
  it('lists one folder with one request, in reading order, sizes included', async () => {
    drive.file('S/Vol 1/10.jpg', { md5Checksum: 'ten', size: '1234' });
    drive.file('S/Vol 1/2.jpg', { imageMediaMetadata: { width: 800, height: 1200 } });
    drive.file('S/Vol 1/3.jpg', { imageMediaMetadata: { width: 800, height: 1200, rotation: 1 } });
    drive.file('S/Vol 1/notes.txt');
    const pages = await drivePages.listPages(folder);
    expect(pages.map((p) => p.name)).toEqual(['2.jpg', '3.jpg', '10.jpg']);
    expect(pages[0]).toMatchObject({ width: 800, height: 1200 });
    // A turned photo: which way round Drive measured it is not said.
    expect(pages[1]).not.toHaveProperty('width');
    expect(pages[2]).toMatchObject({
      size: 1234,
      revision: 'ten',
      modifiedTime: '2026-11-01T10:00:00.000Z'
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].url.searchParams.get('q')).toBe(
      `('${folder.folderId}' in parents) and trashed=false`
    );
  });

  it('reads on past 1000 pages', async () => {
    for (let i = 0; i < 1500; i++) drive.file(`S/Vol 1/${i}.jpg`);
    expect(await drivePages.listPages(folder)).toHaveLength(1500);
    expect(sent).toHaveLength(2);
  });

  it('finds pages in subfolders, a level per request, and skips junk', async () => {
    drive.file('S/Vol 1/ch1/1.jpg');
    drive.file('S/Vol 1/ch2/1.jpg');
    drive.file('S/Vol 1/ch2/b/1.jpg');
    drive.file('S/Vol 1/__MACOSX/1.jpg');
    drive.file('S/Vol 1/a/b/c/d/1.jpg');
    const pages = await drivePages.listPages(folder);
    expect(pages.map((p) => p.name)).toEqual(['ch1/1.jpg', 'ch2/1.jpg', 'ch2/b/1.jpg']);
    expect(sent).toHaveLength(4);
  });

  it('answers an empty folder with no pages', async () => {
    expect(await drivePages.listPages(folder)).toEqual([]);
  });

  it('rejects a folder of archives as `nested`', async () => {
    drive.file('S/Vol 1/1.jpg');
    drive.file('S/Vol 1/x/a.cbz');
    await expect(drivePages.listPages(folder)).rejects.toMatchObject({ reason: 'nested' });
  });

  it('ends, whatever somebody put into the folder', async () => {
    for (let i = 0; i < 2000; i++) drive.file(`S/Vol 1/${i}/1.jpg`);
    await drivePages.listPages(folder);
    expect(sent.length).toBeLessThanOrEqual(40);
  });
});

describe('readPage', () => {
  it('reads one page with one request the HTTP cache does not keep', async () => {
    const node = drive.file('S/Vol 1/1.jpg');
    const onBytes = vi.fn();
    const blob = await drivePages.readPage(folder, page(node), { onBytes });
    expect(await blob.text()).toBe('bytes of 1.jpg');
    expect(blob.type).toBe('image/jpeg');
    expect(sent).toHaveLength(1);
    expect(sent[0].url.search).toBe('?alt=media');
    expect(sent[0].init.cache).toBe('no-store');
    expect(onBytes).toHaveBeenCalled();
  });

  it('says why it failed', async () => {
    const node = page(drive.file('S/Vol 1/1.jpg'));
    const reasons: [Answer, object][] = [
      [
        refuse(429, 'rateLimitExceeded', { 'Retry-After': '7' }),
        { reason: 'rate-limit', retryAfterMs: 7000 }
      ],
      [refuse(403, 'userRateLimitExceeded'), { reason: 'rate-limit' }],
      [refuse(408), { reason: 'server' }],
      [refuse(500), { reason: 'server' }],
      [refuse(507), { reason: 'server' }],
      [refuse(404, 'notFound'), { reason: 'gone' }],
      [refuse(410), { reason: 'gone' }],
      [refuse(403, 'cannotDownloadFile'), { reason: 'refused' }],
      [() => Promise.reject(new TypeError('Failed to fetch')), { reason: 'no-answer' }]
    ];
    for (const [given, wanted] of reasons) {
      answers = [given];
      await expect(drivePages.readPage(folder, node)).rejects.toMatchObject(wanted);
    }
    // Retries are the caller's.
    expect(sent).toHaveLength(reasons.length);
    expect(tokens.renewRejectedToken).not.toHaveBeenCalled();
  });

  it('calls a body that breaks off no answer', async () => {
    const node = page(drive.file('S/Vol 1/1.jpg'));
    answers = [
      () =>
        new Response(
          new ReadableStream({
            start: (stream) => stream.enqueue(new Uint8Array(3)),
            pull: (stream) => stream.error(new TypeError('network error'))
          })
        )
    ];
    await expect(drivePages.readPage(folder, node)).rejects.toMatchObject({ reason: 'no-answer' });
  });

  it('rejects an abort with the reason of the signal, before and during the request', async () => {
    const node = page(drive.file('S/Vol 1/1.jpg'));
    const why = new DOMException('turned', 'AbortError');
    await expect(
      drivePages.readPage(folder, node, { signal: AbortSignal.abort(why) })
    ).rejects.toBe(why);
    expect(sent).toHaveLength(0);

    const control = new AbortController();
    answers = [
      () => {
        control.abort(why);
        throw why;
      }
    ];
    await expect(drivePages.readPage(folder, node, { signal: control.signal })).rejects.toBe(why);
  });
});

describe('a refused token', () => {
  const four = () => {
    const nodes = [1, 2, 3, 4].map((i) => page(drive.file(`S/Vol 1/${i}.jpg`)));
    return Promise.allSettled(nodes.map((node) => drivePages.readPage(folder, node)));
  };

  it('is renewed once for four pages, and each is asked for again', async () => {
    session.renewal = { kind: 'renewed', token: 'fresh' };
    answers = Array.from({ length: 4 }, () => refuse(401, 'authError'));
    const results = await four();
    expect(results.map((r) => r.status)).toEqual(Array(4).fill('fulfilled'));
    expect(tokens.renewRejectedToken).toHaveBeenCalledTimes(1);
    expect(sent.map(({ token }) => token).slice(4)).toEqual(Array(4).fill('fresh'));
  });

  it('asks the user once when nothing renews it, and sends no more with it', async () => {
    answers = Array.from({ length: 4 }, () => refuse(401, 'authError'));
    const results = await four();
    for (const result of results) {
      expect(result).toMatchObject({ status: 'rejected', reason: { reason: 'sign-in' } });
    }
    expect(tokens.reAuthenticate.mock.calls.length + tokens.clearToken.mock.calls.length).toBe(1);
    sent = [];
    await expect(drivePages.listPages(folder)).rejects.toMatchObject({ reason: 'sign-in' });
    expect(sent).toHaveLength(0);
    // After the sign-in.
    session.token = 'after sign-in';
    await expect(drivePages.listPages(folder)).resolves.toHaveLength(4);
  });

  it('can wait for a sign-in service that does not answer', async () => {
    session.renewal = { kind: 'transient' };
    answers = [refuse(401, 'authError')];
    await expect(drivePages.listPages(folder)).rejects.toMatchObject({ reason: 'no-answer' });
    await expect(drivePages.listPages(folder)).resolves.toEqual([]);
  });

  it('is not renewed twice for one page', async () => {
    session.renewal = { kind: 'renewed', token: 'fresh' };
    answers = [refuse(401), refuse(401)];
    await expect(drivePages.listPages(folder)).rejects.toMatchObject({ reason: 'sign-in' });
    expect(sent).toHaveLength(2);
    expect(tokens.renewRejectedToken).toHaveBeenCalledTimes(1);
  });

  it('is a sign-in when there is none', async () => {
    session.token = '';
    await expect(drivePages.listPages(folder)).rejects.toMatchObject({ reason: 'sign-in' });
    expect(sent).toHaveLength(0);
  });
});
