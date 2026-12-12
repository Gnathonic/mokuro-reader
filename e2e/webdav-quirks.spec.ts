import { test, expect, type Page, type Route } from '@playwright/test';
import { gotoApp } from './helpers/app';

/**
 * End-to-end WebDAV quirks & mokuro-bunko v0.7.12 backward-compatibility suite:
 *
 * 1. Hostile plain WebDAV server (Nextcloud/Apache/nginx-like):
 *    - Rejects `PROPFIND Depth: infinity` with HTTP 403.
 *      Verifies recursive `Depth: 1` fallback lists every nested series and
 *      caches `webdav_depth_infinity:<origin> = '0'` so subsequent listings
 *      and reloads send zero wasted `Depth: infinity` requests (#405).
 *    - Omits `ETag` and `Last-Modified` from `Access-Control-Expose-Headers`.
 *      Verifies `downloadControlFile` derives a body-fingerprint version so
 *      same-second edits are never treated as unchanged (#399).
 *
 * 2. mokuro-bunko v0.7.12 compatibility:
 *    - `/login/api/me` reports `version: "0.7.12"` with per-user `history/`.
 *    - Per-series queue-file v2 (`<series>/.mokuro-queue.json`) returns 404,
 *      while root `/.mokuro-queue.json` serves v1 queue entries with multiple
 *      jobs. Verifies graceful fallback to v1 queue polling and soonest-first
 *      pending job display on the volume card (#380).
 *    - `PUT` of a client-generated `ppocr-manga` layer returns `403 Forbidden`
 *      (non-admin uploader on v0.7.12). Verifies the push handles the refusal
 *      cleanly without crashing or looping.
 */

const QUIRKS_ORIGIN = 'http://quirks.test';
const BUNKO_ORIGIN = 'http://bunko0712.test';
const ROOT = '/mokuro-reader';

interface Entry {
  dir: boolean;
  body: Buffer;
  mtime: string;
}

class HostileWebDavStub {
  files = new Map<string, Entry>();
  log: Array<{ method: string; path: string; depth?: string }> = [];
  rejectDepthInfinity = true;
  exposeEtag = false;
  bunkoMe: Record<string, unknown> | null = null;
  refuseLayerPuts = false;

  constructor() {
    this.dir('/');
    this.dir(ROOT);
  }

  dir(path: string) {
    this.files.set(this.norm(path), {
      dir: true,
      body: Buffer.alloc(0),
      mtime: 'Wed, 16 Sep 2026 10:00:00 GMT'
    });
  }

  file(path: string, body: string | Buffer, mtime = 'Wed, 16 Sep 2026 10:00:00 GMT') {
    const p = this.norm(path);
    const parent = p.slice(0, p.lastIndexOf('/')) || '/';
    if (!this.files.has(parent)) this.dir(parent);
    this.files.set(p, {
      dir: false,
      body: typeof body === 'string' ? Buffer.from(body, 'utf8') : body,
      mtime
    });
  }

  norm(path: string): string {
    const decoded = decodeURIComponent(path).replace(/\/+$/, '');
    return decoded === '' ? '/' : decoded;
  }

  private children(path: string, deep: boolean): string[] {
    const prefix = path === '/' ? '/' : `${path}/`;
    return [...this.files.keys()].filter(
      (p) => p !== path && p.startsWith(prefix) && (deep || !p.slice(prefix.length).includes('/'))
    );
  }

  private multistatus(paths: string[]): string {
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const responses = paths.map((p) => {
      const e = this.files.get(p)!;
      const href = e.dir && p !== '/' ? `${p}/` : p;
      return (
        `<d:response><d:href>${esc(encodeURI(href))}</d:href><d:propstat><d:prop>` +
        `<d:resourcetype>${e.dir ? '<d:collection/>' : ''}</d:resourcetype>` +
        `<d:getcontentlength>${e.dir ? 0 : e.body.byteLength}</d:getcontentlength>` +
        `<d:getlastmodified>${e.mtime}</d:getlastmodified>` +
        `<d:getcontenttype>${e.dir ? 'httpd/unix-directory' : 'application/octet-stream'}</d:getcontenttype>` +
        `<d:displayname>${esc(p.split('/').pop() ?? '')}</d:displayname>` +
        `</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
      );
    });
    return `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses.join('')}</d:multistatus>`;
  }

  handle = async (route: Route) => {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const path = this.norm(url.pathname);
    const depth = request.headers()['depth'];

    const cors: Record<string, string> = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods':
        'GET, HEAD, PUT, DELETE, OPTIONS, PROPFIND, MKCOL, MOVE, COPY',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Expose-Headers': this.exposeEtag
        ? 'ETag, Last-Modified, Content-Length, Content-Type'
        : 'Content-Length, Content-Type'
    };

    const reply = (
      status: number,
      body: string | Buffer = '',
      headers: Record<string, string> = {}
    ) => route.fulfill({ status, body, headers: { ...cors, ...headers } });

    if (method === 'OPTIONS') {
      return reply(200, '', {
        DAV: '1,2',
        Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY, PROPFIND'
      });
    }

    if (url.pathname.endsWith('/login/api/me')) {
      if (this.bunkoMe) {
        return reply(200, JSON.stringify(this.bunkoMe), { 'Content-Type': 'application/json' });
      }
      return reply(404, 'not bunko');
    }

    this.log.push({ method, path, ...(depth ? { depth } : {}) });
    const entry = this.files.get(path);

    switch (method) {
      case 'PROPFIND': {
        if (this.rejectDepthInfinity && (depth ?? '').toLowerCase() === 'infinity') {
          return reply(403, 'Depth infinity disabled');
        }
        if (!entry) return reply(404);
        const d = (depth ?? '1').toLowerCase();
        const paths =
          d === '0'
            ? [path]
            : [path, ...this.children(path, d === 'infinity')].filter((p) => this.files.has(p));
        return reply(207, this.multistatus(paths), { 'Content-Type': 'application/xml' });
      }
      case 'HEAD':
      case 'GET': {
        if (!entry || entry.dir) return reply(404);
        return reply(200, method === 'GET' ? entry.body : Buffer.alloc(0), {
          'Content-Type': path.endsWith('.json') ? 'application/json' : 'application/octet-stream',
          'Content-Length': String(entry.body.byteLength)
        });
      }
      case 'MKCOL': {
        this.dir(path);
        return reply(201);
      }
      case 'PUT': {
        if (this.refuseLayerPuts && /\.ppocr-manga\.mokuro$/i.test(path)) {
          return reply(403, 'Forbidden: layer writes restricted to admins');
        }
        this.file(path, request.postDataBuffer() ?? Buffer.alloc(0));
        return reply(201);
      }
      default:
        return reply(405);
    }
  };
}

async function connectWebDav(page: Page, serverUrl: string, username = '', password = '') {
  await page.evaluate(
    async ({ serverUrl, username, password }) => {
      const { providerManager } = await import('/src/lib/util/sync/provider-manager.ts');
      const provider = await providerManager.getOrLoadProvider('webdav');
      await provider.login({ serverUrl, username, password });
      await providerManager.setCurrentProvider(provider);
    },
    { serverUrl, username, password }
  );
}

test.describe('WebDAV quirks and mokuro-bunko v0.7.12 compatibility', () => {
  test('Depth: infinity 403 falls back to cached Depth: 1 and stripped ETag uses body fingerprint', async ({
    page
  }) => {
    const stub = new HostileWebDavStub();
    stub.rejectDepthInfinity = true;
    stub.exposeEtag = false;
    stub.file(`${ROOT}/Series Alpha/Alpha 01.cbz`, 'fake-cbz-a');
    stub.file(`${ROOT}/Series Alpha/Alpha 01.mokuro`, '{"version":"0.2.1","pages":[]}');
    stub.file(`${ROOT}/Series Beta/Beta 01.cbz`, 'fake-cbz-b');
    stub.file(`${ROOT}/Series Beta/Beta 01.mokuro`, '{"version":"0.2.1","pages":[]}');
    stub.file(`${ROOT}/volume-data.json`, JSON.stringify({ v1: { progress: 1 } }));

    await page.route(`${QUIRKS_ORIGIN}/**`, stub.handle);
    await gotoApp(page);
    await connectWebDav(page, QUIRKS_ORIGIN);

    // First listing: probes Depth: infinity (gets 403), falls back to Depth: 1,
    // discovers both series folders, and persists the negative probe in localStorage.
    const firstList = await page.evaluate(async () => {
      const { providerManager } = await import('/src/lib/util/sync/provider-manager.ts');
      const provider = await providerManager.getOrLoadProvider('webdav');
      const files = await provider.listCloudVolumes();
      return {
        paths: files.map((f) => f.path).sort(),
        cachedDepth: window.localStorage.getItem('webdav_depth_infinity:http://quirks.test/')
      };
    });

    expect(firstList.paths).toContain('Series Alpha/Alpha 01.cbz');
    expect(firstList.paths).toContain('Series Beta/Beta 01.cbz');
    expect(firstList.cachedDepth).toBe('0');

    const infinityCountAfterFirst = stub.log.filter(
      (l) => l.method === 'PROPFIND' && l.depth?.toLowerCase() === 'infinity'
    ).length;
    expect(infinityCountAfterFirst).toBe(1);

    // Second listing: MUST skip Depth: infinity completely (0 additional 403s).
    const secondList = await page.evaluate(async () => {
      const { providerManager } = await import('/src/lib/util/sync/provider-manager.ts');
      const provider = await providerManager.getOrLoadProvider('webdav');
      const files = await provider.listCloudVolumes();
      return files.map((f) => f.path).sort();
    });
    expect(secondList).toEqual(firstList.paths);
    const infinityCountAfterSecond = stub.log.filter(
      (l) => l.method === 'PROPFIND' && l.depth?.toLowerCase() === 'infinity'
    ).length;
    expect(infinityCountAfterSecond).toBe(1);

    // Control file with ETag & Last-Modified stripped from CORS exposure:
    // readControlFile derives a body-fingerprint etag that returns 'not-modified'
    // when unchanged, and a distinct etag when content changes inside the same second.
    const read1 = await page.evaluate(async () => {
      const { providerManager } = await import('/src/lib/util/sync/provider-manager.ts');
      const provider = await providerManager.getOrLoadProvider('webdav');
      const res = await provider.readControlFile!('volume-data.json');
      if (!res || res === 'not-modified') return null;
      return { etag: res.etag, text: await res.nodes[0].blob.text() };
    });
    expect(read1).not.toBeNull();
    expect(read1!.etag).toBeTruthy();
    expect(JSON.parse(read1!.text)).toEqual({ v1: { progress: 1 } });

    // Unchanged body with matching fingerprint -> 'not-modified'.
    const unchanged = await page.evaluate(async (prevEtag) => {
      const { providerManager } = await import('/src/lib/util/sync/provider-manager.ts');
      const provider = await providerManager.getOrLoadProvider('webdav');
      return provider.readControlFile!('volume-data.json', { ifNoneMatch: prevEtag });
    }, read1!.etag);
    expect(unchanged).toBe('not-modified');

    // Mutate content on server (identical mtime, no exposed ETag): fingerprint changes!
    stub.file(`${ROOT}/volume-data.json`, JSON.stringify({ v1: { progress: 42 } }));
    const read2 = await page.evaluate(async (prevEtag) => {
      const { providerManager } = await import('/src/lib/util/sync/provider-manager.ts');
      const provider = await providerManager.getOrLoadProvider('webdav');
      const res = await provider.readControlFile!('volume-data.json', {
        ifNoneMatch: prevEtag
      });
      if (!res || res === 'not-modified') return res;
      return { etag: res.etag, text: await res.nodes[0].blob.text() };
    }, read1!.etag);

    expect(read2).not.toBeNull();
    expect(read2).not.toBe('not-modified');
    expect((read2 as { etag: string; text: string }).etag).not.toBe(read1!.etag);
    expect(JSON.parse((read2 as { etag: string; text: string }).text)).toEqual({
      v1: { progress: 42 }
    });
  });

  test('mokuro-bunko v0.7.12: falls back to v1 queue, orders soonest job first, and handles 403 layer push cleanly', async ({
    page
  }) => {
    const SERIES = 'Bunko Compat';
    const SERIES_UUID = 'e2e-bunko-0712-series';
    const VOLUME_UUID = 'e2e-bunko-0712-volume';

    const now = Date.now();
    const isoInMin = (m: number) =>
      new Date(now + m * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

    const stub = new HostileWebDavStub();
    stub.rejectDepthInfinity = false;
    stub.exposeEtag = true;
    stub.refuseLayerPuts = true;
    stub.bunkoMe = {
      authenticated: true,
      username: 'reader',
      role: 'uploader',
      created_at: '2026-01-01 00:00:00',
      version: '0.7.12',
      per_user_files: [
        'volume-data.json',
        'profiles.json',
        'goals.json',
        'positions.json',
        'history/'
      ],
      per_user_layers: ['edit'],
      permissions: {
        canWriteProgress: true,
        canAddFiles: true,
        canModifyDelete: false
      }
    };

    // Archive on server; per-series queue-file v2 intentionally absent (404),
    // root v1 `.mokuro-queue.json` lists two jobs in reverse ETA order.
    stub.file(`${ROOT}/${SERIES}/Vol 1.cbz`, 'fake-cbz');
    stub.file(
      `${ROOT}/.mokuro-queue.json`,
      JSON.stringify({
        version: 1,
        generated_at: isoInMin(0),
        held: null,
        next_check_after: 120,
        pending_volumes: 1,
        volumes: [
          {
            series: SERIES,
            volume: 'Vol 1',
            path: `${ROOT}/${encodeURIComponent(SERIES)}/Vol%201.cbz`,
            manifest: `/catalog/api/manifest?series=${encodeURIComponent(SERIES)}&volume=Vol%201`,
            jobs: [
              {
                kind: 'layer',
                id: 'hayai-nova',
                state: 'queued',
                eta: isoInMin(15),
                progress: null
              },
              {
                kind: 'ocr',
                id: 'mokuro-fp16',
                state: 'running',
                eta: isoInMin(2),
                progress: 0.5
              }
            ]
          }
        ]
      })
    );

    await page.route(`${BUNKO_ORIGIN}/**`, stub.handle);
    await gotoApp(page);

    // Seed local image-only volume + a completed local ppocr-manga layer to test 403 upload handling.
    await page.evaluate(
      async ({ SERIES, SERIES_UUID, VOLUME_UUID }) => {
        const { db } = await import('/src/lib/catalog/db.ts');
        const { clearAllLayers, putLayerWithPages } =
          await import('/src/lib/catalog/layer-store.ts');
        await db.open();
        await Promise.all([
          db.volumes.clear(),
          db.volume_ocr.clear(),
          db.volume_files.clear(),
          clearAllLayers(db)
        ]);
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 600;
        canvas.getContext('2d')!.fillRect(0, 0, 400, 600);
        const blob: Blob = await new Promise((r) => canvas.toBlob((b) => r(b!), 'image/png'));
        await db.volumes.put({
          volume_uuid: VOLUME_UUID,
          series_uuid: SERIES_UUID,
          series_title: SERIES,
          volume_title: 'Vol 1',
          mokuro_version: '',
          page_count: 1,
          character_count: 2,
          page_char_counts: [2]
        });
        await db.volume_ocr.put({
          volume_uuid: VOLUME_UUID,
          pages: [{ version: '', img_width: 400, img_height: 600, img_path: '001.png', blocks: [] }]
        });
        await db.volume_files.put({
          volume_uuid: VOLUME_UUID,
          files: { '001.png': new File([blob], '001.png', { type: 'image/png' }) }
        });
        await putLayerWithPages(db, {
          volume_uuid: VOLUME_UUID,
          layer_id: 'ppocr-manga',
          kind: 'ocr',
          name: 'PP-OCR Manga',
          engine: 'ppocr-manga',
          updated_at: new Date().toISOString(),
          pages: [
            {
              version: '0.2.5',
              img_width: 400,
              img_height: 600,
              img_path: '001.png',
              blocks: [{ box: [50, 50, 150, 150], vertical: true, font_size: 24, lines: ['あい'] }]
            }
          ]
        });
      },
      { SERIES, SERIES_UUID, VOLUME_UUID }
    );

    await connectWebDav(page, BUNKO_ORIGIN, 'reader', 'secret');

    // Verify Bunko v0.7.12 capabilities and history support.
    const serverInfo = await page.evaluate(async () => {
      const { providerManager } = await import('/src/lib/util/sync/provider-manager.ts');
      const provider = await providerManager.getOrLoadProvider('webdav');
      const { unifiedCloudManager } = await import('/src/lib/util/sync/unified-cloud-manager.ts');
      await unifiedCloudManager.fetchAllCloudVolumes();
      const status = provider.getStatus();
      return {
        serverCompilesMetadata: status.serverCompilesMetadata,
        historySync: status.historySync,
        positionsSync: status.positionsSync,
        editLayerSync: status.editLayerSync
      };
    });
    expect(serverInfo.serverCompilesMetadata).toBe(true);
    expect(serverInfo.historySync).toBe(true);
    expect(serverInfo.positionsSync).toBe(true);
    expect(serverInfo.editLayerSync).toBe('push');

    // Navigate to Series View by series title (matching how Catalog routes to SeriesView):
    // triggers queue-file v2 look (404) -> v1 root fallback, and displays pending server OCR
    // status with the running/soonest job first.
    await page.evaluate((seriesTitle) => {
      window.location.hash = `#/series/${encodeURIComponent(seriesTitle)}`;
    }, SERIES);
    await expect(page.getByText('Vol 1')).toBeVisible({ timeout: 15_000 });

    await expect
      .poll(
        () => stub.log.some((l) => l.method === 'GET' && l.path === `${ROOT}/.mokuro-queue.json`),
        { timeout: 15_000, message: 'never fell back to v1 root /.mokuro-queue.json' }
      )
      .toBe(true);

    // The volume card shows the soonest/running job ("50%" / Mokuro) rather than the later queued job.
    await expect(page.getByText(/50%|Mokuro/i).first()).toBeVisible({ timeout: 15_000 });

    // Run layer sync twice against a v0.7.12 server that refuses ppocr-manga PUTs with 403.
    // Must handle the refusal cleanly without crashing or retrying endlessly.
    await page.evaluate(async () => {
      const { listingFromCache, syncLayersFromListing } =
        await import('/src/lib/metadata/layer-sync.ts');
      const listing = listingFromCache('webdav');
      await syncLayersFromListing(listing, 'webdav');
      await syncLayersFromListing(listing, 'webdav');
    });

    const layerPuts = stub.log.filter(
      (l) => l.method === 'PUT' && l.path.endsWith('/Vol 1.ppocr-manga.mokuro')
    );
    expect(layerPuts.length).toBeLessThanOrEqual(1);
  });
});
