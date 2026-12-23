import { expect, test as base, type BrowserContext, type Page } from '@playwright/test';
import { gotoApp } from './app';
import { solidPng, zip } from './synthetic-volume';
import { WebDavStub, type StubRequest } from './webdav-stub';

/**
 * Libraries that hold volumes as folders of page images ("page folders"), and
 * what a reader of one sees. Every page has its own colour, so that a spec can
 * tell WHICH image is on screen, not only that there is one.
 */

/**
 * WebKit runs on a stored profile: its ephemeral contexts, like its private
 * windows, take no File into IndexedDB, and no volume could be installed.
 */
export const test = base.extend({
  context: async ({ context, browserName, playwright, baseURL, viewport }, use, testInfo) => {
    if (browserName !== 'webkit') return use(context);
    const stored = await playwright.webkit.launchPersistentContext(
      testInfo.outputPath('webkit-profile'),
      { baseURL, viewport }
    );
    await use(stored);
    await stored.close();
  }
});

export const SERVER = 'http://stub.test';
export const ROOT = '/mokuro-reader';
export const ACCOUNT = { username: 'reader', password: 'first password' };
export const TEXT = 'テスト';

const WIDTH = 600;
const HEIGHT = 900;
const DATE = 'Wed, 16 Sep 2026 10:00:00 GMT';

type Colour = [number, number, number];

/** Of page `index` (0-based) in the volume with this number. */
export function colourOf(index: number, volume = 0): Colour {
  return [20 + index * 4, 40 + volume * 30, 200 - index * 3];
}

export const pageName = (index: number) => `${String(index + 1).padStart(3, '0')}.png`;

const images = new Map<string, Buffer>();
export function pageImage(index: number, volume = 0): Buffer {
  const colour = colourOf(index, volume);
  const key = colour.join();
  let image = images.get(key);
  if (!image) images.set(key, (image = solidPng(WIDTH, HEIGHT, colour)));
  return image;
}

export interface VolumeOptions {
  pages?: number;
  /** Tells volumes apart by the colour of their pages. */
  number?: number;
  uuid?: string;
  /** False: raw scans without a `.mokuro`. */
  mokuro?: boolean;
  cover?: boolean;
  /** How many of the pages are there: an upload that is still running. */
  uploaded?: number;
  /** Width and height of the last page, when it has another shape. */
  last?: [number, number];
}

export function mokuroOf(
  series: string,
  volume: string,
  { pages = 4, uuid, last = [WIDTH, HEIGHT] }: VolumeOptions = {}
) {
  return Buffer.from(
    JSON.stringify({
      version: '0.2.1',
      title: series,
      title_uuid: `series-${series.replaceAll(' ', '-')}`,
      volume,
      volume_uuid: uuid ?? uuidOf(series, volume),
      chars: TEXT.length * pages,
      pages: Array.from({ length: pages }, (_, i) => ({
        version: '0.2.1',
        img_width: i === pages - 1 ? last[0] : WIDTH,
        img_height: i === pages - 1 ? last[1] : HEIGHT,
        img_path: pageName(i),
        blocks: [
          {
            box: [260, 120, 340, 420],
            vertical: true,
            font_size: 72,
            lines: [TEXT],
            lines_coords: [
              [
                [264, 130],
                [336, 130],
                [336, 410],
                [264, 410]
              ]
            ]
          }
        ]
      }))
    })
  );
}

/** What the `.mokuro` of {@link exploded} and {@link archived} names. */
export const uuidOf = (series: string, volume: string) =>
  `${series} ${volume}`.toLowerCase().replace(/[^a-z0-9]+/g, '-');

function sidecars(stub: WebDavStub, series: string, volume: string, options: VolumeOptions) {
  const base = `${ROOT}/${series}/${volume}`;
  if (options.mokuro !== false)
    stub.file(`${base}.mokuro`, mokuroOf(series, volume, options), DATE);
  if (options.cover) stub.file(`${base}.jpg`, solidPng(50, 70, colourOf(0, options.number)), DATE);
}

/** A volume as a page folder, with its `.mokuro` (and cover) beside it. */
export function exploded(
  stub: WebDavStub,
  series: string,
  volume: string,
  options: VolumeOptions = {}
) {
  const { pages = 4, uploaded = pages, number, last } = options;
  stub.dir(`${ROOT}/${series}`);
  const folder = `${ROOT}/${series}/${volume}`;
  stub.dir(folder);
  for (let i = 0; i < uploaded; i++) {
    const image =
      last && i === pages - 1 ? solidPng(...last, colourOf(i, number)) : pageImage(i, number);
    stub.file(`${folder}/${pageName(i)}`, image, DATE);
  }
  sidecars(stub, series, volume, options);
}

/** The same volume as an archive. */
export function archived(
  stub: WebDavStub,
  series: string,
  volume: string,
  options: VolumeOptions = {}
) {
  const { pages = 4, number } = options;
  const entries = Array.from({ length: pages }, (_, i) => ({
    name: pageName(i),
    data: pageImage(i, number)
  }));
  stub.file(`${ROOT}/${series}/${volume}.cbz`, zip(entries), DATE);
  sidecars(stub, series, volume, options);
}

/** Everything of the stub below `path`, and beside it under the same name, with its identity. */
export function snapshot(stub: WebDavStub, ...paths: string[]): Record<string, string> {
  const inside = (file: string) =>
    paths.some(
      (path) => file === path || file.startsWith(`${path}/`) || file.startsWith(`${path}.`)
    );
  return Object.fromEntries(
    [...stub.files]
      .filter(([path, entry]) => !entry.dir && inside(path))
      // A tag is minted by every write: the same bytes written again are a change too.
      .map(([path, entry]) => [path, entry.etag])
  );
}

// ---- requests ----

export const pagePath = (series: string, volume: string, index: number) =>
  `${ROOT}/${series}/${volume}/${pageName(index)}`;

/**
 * The listings of the library, as `[path, depth]`. Not those of `history/`: the
 * progress sync of an opened reader reads that folder in every library.
 */
export const listingsOf = (log: StubRequest[]) =>
  log
    .filter((l) => l.method === 'PROPFIND' && l.depth !== '0' && l.path !== `${ROOT}/history`)
    .map((l) => [l.path, l.depth]);

/** How often each page of a folder was asked for, by 0-based index. */
export function pageGets(log: StubRequest[], series: string, volume: string): Map<number, number> {
  const folder = `${ROOT}/${series}/${volume}/`;
  const counts = new Map<number, number>();
  for (const { method, path } of log) {
    if (method !== 'GET' || !path.startsWith(folder)) continue;
    const index = Number.parseInt(path.slice(folder.length), 10) - 1;
    counts.set(index, (counts.get(index) ?? 0) + 1);
  }
  return new Map([...counts].sort(([a], [b]) => a - b));
}

/** Wait until the app has asked for nothing for `quiet` ms: what it had to do is done. */
export async function settled(page: Page, stub: WebDavStub, quiet = 4000) {
  let seen = -1;
  while (seen !== stub.log.length) {
    seen = stub.log.length;
    await page.waitForTimeout(quiet);
  }
}

// ---- the app ----

/** Where the devices find their stub, when not at {@link SERVER}. */
const addresses = new WeakMap<BrowserContext, string>();

/** A tab of a device that has never been used, in front of the stub. */
export async function openApp(context: BrowserContext, stub: WebDavStub): Promise<Page> {
  // Only a stored profile, which here means WebKit, has no browser to ask.
  if ((context.browser()?.browserType().name() ?? 'webkit') === 'webkit') {
    const { url, server } = await stub.listen();
    addresses.set(context, url);
    context.on('close', () => server.close());
    // This build gives an origin 1000 MB, and with under 1 GB free the reader
    // keeps no page. Safari gives a share of the disk.
    await context.addInitScript(() => {
      const { estimate } = StorageManager.prototype;
      StorageManager.prototype.estimate = async function () {
        return { ...(await estimate.call(this)), quota: 100 * 2 ** 30 };
      };
    });
  } else {
    await context.route(`${SERVER}/**`, stub.handle);
  }
  const page = await context.newPage();
  await gotoApp(page);
  await page.evaluate(async () => {
    const { updateSetting } = await import('/src/lib/settings/index.ts');
    updateSetting('continuousScroll', false);
    updateSetting('singlePageView', 'single');
  });
  return page;
}

/** Sign in, and wait for the listing a sign-in ends with. */
export async function connect(page: Page, account = ACCOUNT) {
  await page.evaluate(
    async (credentials) => {
      const { providerManager } = await import('/src/lib/util/sync/provider-manager.ts');
      const { unifiedCloudManager } = await import('/src/lib/util/sync/unified-cloud-manager.ts');
      const provider = await providerManager.getOrLoadProvider('webdav');
      await provider.login(credentials);
      await providerManager.setCurrentProvider(provider);
      await unifiedCloudManager.fetchAllCloudVolumes();
    },
    { serverUrl: addresses.get(page.context()) ?? SERVER, ...account }
  );
}

export async function connected(context: BrowserContext, stub: WebDavStub): Promise<Page> {
  const page = await openApp(context, stub);
  await connect(page);
  return page;
}

export async function goHash(page: Page, hash: string) {
  await page.evaluate((to) => (window.location.hash = to), hash);
}

/** The series page, reached by its address as any link to it does. */
export async function openSeries(page: Page, series: string) {
  await goHash(page, `#/series/${encodeURIComponent(series)}`);
}

/** The volume's link on the series page: what a tap on its card or row hits. */
export const volumeLink = (page: Page, volume: string) =>
  page.locator('a[href*="#/reader/"]').filter({ hasText: volume }).first();

export const counter = (page: Page, shown: number, of: number) =>
  page.getByText(`${shown} / ${of}`, { exact: true });

export interface SeenPage {
  index: number;
  /** `r,g,b` of the image in its middle; null while the page says why it is not here. */
  colour: string | null;
  /** `loading`, `waiting`, `failed`, `missing`: the notice in the page's place. */
  state: string | null;
}

/** Every page mounted now, with the image it shows. */
export async function seenPages(page: Page): Promise<SeenPage[]> {
  return page.evaluate(async () => {
    const seen = [];
    for (const element of document.querySelectorAll<HTMLElement>('[data-page-index]')) {
      const index = Number(element.dataset.pageIndex);
      const state = element.dataset.pageState ?? null;
      const art = element.querySelector('.pageImage');
      const url = art && /url\("?([^")]+)/.exec(getComputedStyle(art).backgroundImage)?.[1];
      let colour = null;
      if (url) {
        const image = await createImageBitmap(await (await fetch(url)).blob());
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d')!;
        context.drawImage(image, image.width / 2, image.height / 2, 1, 1, 0, 0, 1, 1);
        colour = [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)].join();
      }
      seen.push({ index, colour, state });
    }
    return seen;
  });
}

/** Page `index` is on screen, with ITS image. */
export async function expectPage(page: Page, index: number, volume = 0, timeout = 30_000) {
  await expect
    .poll(async () => (await seenPages(page)).filter((seen) => seen.index === index), {
      timeout,
      message: `page ${index + 1} never showed its image`
    })
    .toEqual([{ index, colour: colourOf(index, volume).join(), state: null }]);
}

/** The words in place of page `index`. */
export const notice = (page: Page, index: number) =>
  page.locator(`[data-page-index="${index}"][data-page-state]`);

/** The stored row of a volume, without its blobs. */
export async function storedRow(page: Page, uuid: string) {
  return page.evaluate(async (id) => {
    const { db } = await import('/src/lib/catalog/db.ts');
    const row = await db.volumes.get(id);
    const files = await db.volume_files.get(id);
    return row
      ? {
          title: row.volume_title,
          metadataOnly: !!row.metadata_only,
          stream: row.stream?.path ?? null,
          pageCount: row.page_count,
          mokuroVersion: row.mokuro_version,
          files: files ? Object.keys(files.files ?? {}).length : 0
        }
      : null;
  }, uuid);
}

/** The page the reader has stored for a volume (1-based). */
export async function storedProgress(page: Page, uuid: string): Promise<number | null> {
  return page.evaluate(async (id) => {
    const { volumesWithTrash } = await import('/src/lib/settings/volume-data.ts');
    let all: Record<string, { progress: number }> = {};
    volumesWithTrash.subscribe((v) => (all = v))();
    return all[id]?.progress ?? null;
  }, uuid);
}

/** What is recorded of a volume: where it was left, and whether and when it was finished. */
export async function storedRecord(page: Page, uuid: string) {
  return page.evaluate(async (id) => {
    const { volumesWithTrash } = await import('/src/lib/settings/volume-data.ts');
    type Stored = Record<'completedAt' | 'lastProgressUpdate', string | undefined>;
    let all: Record<string, Stored & { progress: number; completed: boolean }> = {};
    volumesWithTrash.subscribe((records) => (all = records))();
    const { progress, completed, completedAt, lastProgressUpdate } = all[id];
    return { progress, completed, completedAt, lastProgressUpdate };
  }, uuid);
}

/** How many pages of a folder this device keeps, bytes included. */
export async function keptPages(page: Page): Promise<Record<string, number>> {
  return page.evaluate(async () => {
    const { db } = await import('/src/lib/catalog/db.ts');
    const rows = await db.page_cache.toArray();
    const cache = await caches.open('streamed-pages-v1');
    const kept: Record<string, number> = {};
    for (const row of rows) {
      let count = 0;
      for (const { key } of Object.values(row.pages)) if (await cache.match(key)) count++;
      kept[row.path] = count;
    }
    return kept;
  });
}

/** Put a volume on this device, as an import or a download leaves it. */
export async function installLocally(
  page: Page,
  series: string,
  volume: string,
  options: VolumeOptions = {}
) {
  const { pages = 4, number } = options;
  await page.evaluate(
    async ({ mokuro, images, cover }) => {
      const { db } = await import('/src/lib/catalog/db.ts');
      const file = (base64: string, name: string) =>
        new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], name, {
          type: 'image/png'
        });
      const bitmap = await createImageBitmap(file(cover, 'cover.png'));
      const { width, height } = bitmap;
      const canvas = new OffscreenCanvas(width, height);
      canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
      const type = 'image/jpeg';
      const thumbnail = new File([await canvas.convertToBlob({ type })], 'cover.jpg', { type });
      const names: string[] = mokuro.pages.map((page: { img_path: string }) => page.img_path);
      const chars = mokuro.chars / names.length;
      await db.transaction('rw', db.volumes, db.volume_ocr, db.volume_files, async () => {
        await db.volumes.put({
          volume_uuid: mokuro.volume_uuid,
          series_uuid: mokuro.title_uuid,
          series_title: mokuro.title,
          volume_title: mokuro.volume,
          mokuro_version: mokuro.version,
          page_count: names.length,
          character_count: mokuro.chars,
          page_char_counts: names.map((_, i) => chars * (i + 1)),
          // As an import stores it: a PNG, or one without its size, is made again some
          // time after the start, and no upload sends a PNG as a cover.
          thumbnail,
          thumbnail_width: width,
          thumbnail_height: height
        });
        await db.volume_ocr.put({ volume_uuid: mokuro.volume_uuid, pages: mokuro.pages });
        await db.volume_files.put({
          volume_uuid: mokuro.volume_uuid,
          files: Object.fromEntries(names.map((name, i) => [name, file(images[i], name)]))
        });
      });
    },
    {
      mokuro: JSON.parse(mokuroOf(series, volume, options).toString()),
      images: Array.from({ length: pages }, (_, i) => pageImage(i, number).toString('base64')),
      cover: solidPng(50, 70, colourOf(0, number)).toString('base64')
    }
  );
}

/** Pick an entry of a volume's menu on the series page. */
export async function pickInMenu(page: Page, uuid: string, entry: string) {
  await page.locator(`#volume-menu-${uuid}`).click();
  await page.getByRole('button', { name: entry, exact: true }).click();
}

/** The answer to the question on screen. */
export async function answer(page: Page, question: string | RegExp, button = 'Yes') {
  const popup = page.getByTestId('confirmation-popup');
  await expect(popup).toContainText(question);
  await popup.getByRole('button', { name: button, exact: true }).click();
  await expect(popup).toHaveCount(0);
}
