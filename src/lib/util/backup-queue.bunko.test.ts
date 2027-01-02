/**
 * "Backup to cloud" to a mokuro-bunko that says nothing about verified PUTs (before
 * 0.5.0), which deletes a volume's other files with its archive. The real queue, pool,
 * worker code, WebDAV provider and database, against HTTP.
 */
import 'fake-indexeddb/auto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env', () => ({ browser: true, dev: false, building: false, version: 'test' }));
/** The pool's workers, in this thread. One backup runs at a time. */
const workers = vi.hoisted(() => ({
  busy: null as { onmessage?: (event: { data: unknown }) => void } | null
}));
vi.mock('#lib/workers/unified-file-worker.ts?worker', () => ({
  default: class {
    onmessage?: (event: { data: unknown }) => void;
    postMessage(data: unknown) {
      workers.busy = this;
      self.dispatchEvent(new MessageEvent('message', { data }));
    }
    terminate() {}
  }
}));
const ui = vi.hoisted(() => ({
  addProgress: vi.fn(),
  updateProgress: vi.fn(),
  removeProgress: vi.fn(),
  notify: vi.fn(),
  notifyError: vi.fn()
}));
vi.mock('#lib/util/backup-ui.js', () => ({ getBackupUiBridge: () => ui }));

import { db } from '#lib/catalog/db.js';
import { putLayerWithPages } from '#lib/catalog/layer-store.js';
import { providerManager } from '#lib/util/sync/provider-manager.js';
import { webdavProvider } from '#lib/util/sync/providers/webdav/webdav-provider.js';
import { cbzStemsOf, classifyMokuroSidecar } from '#lib/util/sync/syncable-file.js';
import { unifiedCloudManager } from '#lib/util/sync/unified-cloud-manager.js';
import { backupQueueSettled, queueVolumeForBackup } from './backup-queue';

const ME = JSON.stringify({
  authenticated: true,
  username: 'u',
  role: 'admin',
  permissions: { canWriteProgress: true, canAddFiles: true, canModifyDelete: true }
});

/**
 * No `X-Mokuro-Put`, a PUT replaces a file in place, and `one piece/` is `One Piece/`. Its
 * deletes are the worst case, those of 0.5.0 and later: text, cover and layers go with the
 * archive. Before that a delete took the `.mokuro` and the `.webp`, and no layer.
 */
class OldBunko {
  /** Library path to body. */
  files = new Map<string, string>();
  requests: string[] = [];
  /** Does it say at sign-in that it is a mokuro-bunko? */
  saysWhoItIs = true;
  /** Runs before a PUT is applied; a number refuses it. */
  onPut: (path: string) => number | void = () => {};
  private server?: Server;

  async start(): Promise<string> {
    const server = createServer(async (request, response) => {
      const parts: Buffer[] = [];
      for await (const part of request) parts.push(part);
      const { pathname } = new URL(request.url!, 'http://localhost');
      const path = this.asStored(
        decodeURIComponent(pathname).replace(/^\/(mokuro-reader\/?)?|\/$/g, '')
      );
      const depth = String(request.headers.depth);
      const [status, body = ''] = this.answer(request.method!, path, depth, Buffer.concat(parts));
      response.writeHead(status, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': '*, PUT, DELETE, PROPFIND, MKCOL',
        'Access-Control-Allow-Headers': request.headers['access-control-request-headers'] ?? '*',
        'Access-Control-Expose-Headers': '*',
        'Content-Type': body.startsWith('<') ? 'application/xml' : 'application/json'
      });
      response.end(body);
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://localhost:${(server.address() as AddressInfo).port}`;
  }

  stop(): void {
    this.server?.closeAllConnections();
    this.server?.close();
  }

  /** `s/Vol 1.cbz` in the series folder there is, `S/`. */
  private asStored(path: string): string {
    const [series, ...rest] = path.split('/');
    const there = [...this.files.keys()]
      .map((file) => file.split('/')[0])
      .find((folder) => folder.toLowerCase() === series.toLowerCase());
    return [there ?? series, ...rest].join('/');
  }

  private answer(method: string, path: string, depth: string, body: Buffer): [number, string?] {
    if (path === 'login/api/me') return this.saysWhoItIs ? [200, ME] : [503];
    if (method === 'PUT' || method === 'DELETE') this.requests.push(`${method} ${path}`);
    switch (method) {
      case 'PROPFIND':
        return this.list(path, depth);
      case 'PUT': {
        const refused = this.onPut(path);
        if (refused) return [refused];
        this.files.set(path, body.toString('latin1'));
        return [201];
      }
      case 'DELETE':
        if (path.endsWith('.cbz')) this.takeSidecars(path);
        return [this.files.delete(path) ? 204 : 404];
      case 'GET':
      case 'HEAD':
        return this.files.has(path) ? [200, this.files.get(path)] : [404];
      default:
        return [200];
    }
  }

  private list(path: string, depth: string): [number, string?] {
    const all = new Set(['', ...this.files.keys()]);
    for (const file of this.files.keys()) {
      for (let i = file.indexOf('/'); i > 0; i = file.indexOf('/', i + 1))
        all.add(file.slice(0, i));
    }
    if (!all.has(path)) return [404];
    const inside = path && `${path}/`;
    const listed = [...all].filter(
      (p) =>
        p === path ||
        (depth !== '0' &&
          p.startsWith(inside) &&
          (depth === 'infinity' || !p.slice(inside.length).includes('/')))
    );
    const entries = listed.map((p) => {
      const file = this.files.get(p);
      return (
        `<d:response><d:href>${encodeURI(`/mokuro-reader/${p}`)}</d:href><d:propstat><d:prop>` +
        `<d:resourcetype>${file === undefined ? '<d:collection/>' : ''}</d:resourcetype>` +
        `<d:getcontentlength>${file?.length ?? 0}</d:getcontentlength>` +
        '<d:getlastmodified>Tue, 01 Dec 2026 00:00:00 GMT</d:getlastmodified>' +
        '</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>'
      );
    });
    return [207, `<d:multistatus xmlns:d="DAV:">${entries.join('')}</d:multistatus>`];
  }

  /** Bunko's `sweep_set`. It knows archives alone: a folder of pages is no volume to it. */
  private takeSidecars(archive: string): void {
    const folder = archive.slice(0, archive.lastIndexOf('/') + 1);
    const stem = archive.slice(folder.length, -'.cbz'.length);
    const names = [...this.files.keys()]
      .filter((path) => path.startsWith(folder))
      .map((path) => path.slice(folder.length));
    for (const name of names) {
      const sidecar = classifyMokuroSidecar(name, cbzStemsOf(names));
      const isOwn = sidecar.kind !== 'orphan' && sidecar.stem === stem;
      if (isOwn || name === `${stem}.webp`) this.files.delete(folder + name);
    }
  }
}

/** An installed volume with text, a cover and a layer that is in the cloud already. */
async function install(volume_title: string, series_title = 'S') {
  const volume_uuid = `uuid-${volume_title}`;
  const pages = [
    { version: '0.2.0', img_width: 9, img_height: 9, img_path: '001.jpg', blocks: [] }
  ] as never[];
  const volume = {
    volume_uuid,
    volume_title,
    series_uuid: 'series',
    series_title,
    mokuro_version: '0.2.0',
    page_count: 1,
    character_count: 0,
    page_char_counts: [0],
    thumbnail: new File(['cover of this device'], 'c.webp', { type: 'image/webp' })
  };
  await db.volumes.put(volume);
  await db.volume_ocr.put({ volume_uuid, pages });
  await db.volume_files.put({ volume_uuid, files: { '001.jpg': new File(['jpg'], '001.jpg') } });
  await putLayerWithPages(db, {
    volume_uuid,
    layer_id: 'gcv',
    kind: 'ocr',
    name: 'gcv',
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-11-01T00:00:00.000Z',
    cloud: { provider: 'webdav', synced_at: '2026-11-02T00:00:00.000Z' },
    pages
  });
  return volume;
}

let server: OldBunko;

/** Sign in to a server that holds `paths`, each with its own name in it, and list it. */
async function connect(paths: string[]): Promise<void> {
  for (const path of paths) server.files.set(path, path);
  await webdavProvider.login({ serverUrl: await server.start(), username: 'u', password: 'p' });
  providerManager.registerProvider(webdavProvider);
  await providerManager.setCurrentProvider(webdavProvider);
  await unifiedCloudManager.fetchAllCloudVolumes();
  server.requests = [];
}

async function backUp(volume_title: string, paths: string[]): Promise<void> {
  const volume = await install(volume_title);
  await connect(paths);
  expect(queueVolumeForBackup(volume, webdavProvider)).toBe('added');
  await backupQueueSettled();
}

const missing = (paths: string[]) => paths.filter((path) => !server.files.has(path));
const replaced = (paths: string[]) =>
  paths.filter((path) => server.files.has(path) && server.files.get(path) !== path);

beforeAll(async () => {
  await import('#lib/workers/unified-file-worker.js');
});

beforeEach(() => {
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  vi.spyOn(self, 'postMessage').mockImplementation(((data: unknown) =>
    workers.busy?.onmessage?.({ data })) as typeof self.postMessage);
  vi.spyOn(unifiedCloudManager, 'refreshSeriesIndexesInBackground').mockReturnValue(undefined);
  vi.clearAllMocks();
  server = new OldBunko();
});

afterEach(async () => {
  await webdavProvider.logout();
  server.stop();
  await Promise.all(db.tables.map((table) => table.clear()));
  vi.restoreAllMocks();
});

const filesOf = (stem: string) => [
  `S/${stem}.cbz`,
  `S/${stem}.mokuro`,
  `S/${stem}.webp`,
  `S/${stem}.gcv.mokuro`,
  // Of another device, or made by the server.
  `S/${stem}.hayai.mokuro.gz`
];
const BACKED_UP = (title: string) => [[`Backed up ${title} successfully`]];

describe.each([
  ['in a worker', true],
  ['on the main thread', false]
])('a backup over an archive, sent %s', (_where, supportsWorkerUpload) => {
  beforeEach(() => void Object.assign(webdavProvider, { supportsWorkerUpload }));
  afterEach(() => void Object.assign(webdavProvider, { supportsWorkerUpload: true }));

  it.each([
    ['Vol 1', 'no page folder', []],
    ['Vol 1', 'the page folder of another volume', ['S/Vol 2/001.jpg', 'S/Vol 2.mokuro']],
    ['Vol 1', 'a page folder "Vol 1.5" without text', ['S/Vol 1.5/001.jpg']],
    ['Vol 1', 'a page folder "Vol 1.5"', ['S/Vol 1.5/001.jpg', 'S/Vol 1.5.mokuro']],
    ['Vol 1', 'a page folder of its own', ['S/Vol 1/001.jpg']],
    ['Vol 1.5', 'a page folder "Vol 1"', ['S/Vol 1/001.jpg', 'S/Vol 1.mokuro', 'S/Vol 1.webp']]
  ])('of %s beside %s takes nothing else along', async (title, _beside, folder) => {
    const paths = [...filesOf(title), ...folder];
    await backUp(title, paths);
    expect(missing(paths)).toEqual([]);
    expect(replaced(folder)).toEqual([]);
    // Only this device's own text and cover go up again, as with any backup.
    expect(replaced([`S/${title}.cbz`, `S/${title}.hayai.mokuro.gz`])).toEqual([`S/${title}.cbz`]);
    expect(ui.notify.mock.calls).toEqual(BACKED_UP(title));
    expect(ui.notifyError).not.toHaveBeenCalled();
  });

  it('nor what came after the listing', async () => {
    const late = [...filesOf('Vol 1'), 'S/Vol 1.5.mokuro'];
    server.onPut = (path) => {
      if (path === 'S/Vol 1.mokuro') for (const p of late) server.files.set(p, p);
    };
    await backUp('Vol 1', ['S/Vol 1.5/001.jpg']);
    expect(missing(late)).toEqual([]);
    expect(replaced(['S/Vol 1.cbz', 'S/Vol 1.5.mokuro'])).toEqual(['S/Vol 1.cbz']);
    expect(ui.notify.mock.calls).toEqual(BACKED_UP('Vol 1'));
  });

  it('leaves the old archive and all of its files when it is refused', async () => {
    server.onPut = (path) => (path.endsWith('.cbz') ? 400 : undefined);
    const paths = [...filesOf('Vol 1'), 'S/Vol 1.5/001.jpg'];
    await backUp('Vol 1', paths);
    expect(missing(paths)).toEqual([]);
    expect(replaced(['S/Vol 1.cbz'])).toEqual([]);
    expect(ui.notify).not.toHaveBeenCalled();
    expect(ui.notifyError).toHaveBeenCalledWith(expect.stringMatching(/^Upload failed: Vol 1/));
  });

  it('goes to the series as another device spelled it only when it is asked again', async () => {
    const [first, second] = [await install('Vol 1', 's'), await install('Vol 2', 's')];
    await connect(['T/Vol 9/001.jpg']);
    const made = ['S/Vol 2/001.jpg', 'S/Vol 2.mokuro', 'S/Vol 2.webp'];
    for (const path of made) server.files.set(path, path);
    const NOW_S = "The series is 'S' in WebDAV now. Nothing was uploaded. Back it up again.";

    expect(queueVolumeForBackup(first, webdavProvider)).toBe('added');
    expect(queueVolumeForBackup(second, webdavProvider)).toBe('added');
    await backupQueueSettled();
    expect(ui.notify.mock.calls).toEqual(BACKED_UP('Vol 1'));
    expect(ui.notifyError.mock.calls).toEqual([[`Upload failed: Vol 2 — ${NOW_S}`]]);
    expect(server.requests.filter((request) => request.includes('Vol 2'))).toEqual([]);

    expect(queueVolumeForBackup(second, webdavProvider)).toBe('added');
    await backupQueueSettled();
    expect(ui.notify).toHaveBeenLastCalledWith('Backed up Vol 2 successfully');
    expect(server.requests.filter((request) => request.includes('Vol 2'))).toEqual([
      'PUT S/Vol 2.cbz'
    ]);
    expect(missing(made)).toEqual([]);
    expect(replaced(made)).toEqual([]);
  });
});

it.each([
  ['its own', ['S/Vol 1/001.jpg']],
  ['"Vol 1.5", whose text reads as a layer of it', ['S/Vol 1.5/001.jpg', 'S/Vol 1.5.mokuro']]
])(
  'a backup deletes no archive beside a page folder, %s, on a server that did not say what it is',
  async (_which, folder) => {
    server.saysWhoItIs = false;
    const paths = [...filesOf('Vol 1'), ...folder];
    await backUp('Vol 1', paths);
    expect(missing(paths)).toEqual([]);
    expect(replaced(['S/Vol 1.cbz', 'S/Vol 1.gcv.mokuro', ...folder])).toEqual(['S/Vol 1.cbz']);
    expect(server.requests).not.toContain('DELETE S/Vol 1.cbz');
    expect(ui.notify.mock.calls).toEqual(BACKED_UP('Vol 1'));
  }
);
