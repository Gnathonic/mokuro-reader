import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { gotoApp } from './helpers/app';
import {
  FILES_OF_FOLDER,
  fill,
  fillSource,
  operationsOn,
  runOperation
} from './helpers/page-folder-operations';
import {
  ROOT,
  answer,
  counter,
  expectPage,
  exploded,
  goHash,
  installLocally,
  keptPages,
  notice,
  openSeries,
  pageImage,
  pageName,
  pickInMenu,
  storedRow,
  uuidOf,
  volumeLink
} from './helpers/streaming';
import { WebDavStub } from './helpers/webdav-stub';

/**
 * Page folders in Local Folder, where every page is on this device already
 * (docs/agents/streaming.md): scenario 11 (1, 6, 7 and 10) of section 9.2 of
 * docs/superpowers/specs/2026-12-22-streaming-volumes-design.md. The picker hands
 * out a folder of the origin's private file system: the provider, its handles and
 * the files are real. Chromium only, like the provider.
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'Local Folder needs Chromium');

const SERIES = 'Page Folders';
const PAGES = 24;
const UUID = uuidOf(SERIES, 'Vol 1');

interface Disk {
  /** Names of the folders that were read, and of the files that were opened or written. */
  folders: string[];
  opened: string[];
  written: string[];
}

interface RawDisk {
  getFile(this: FileSystemFileHandle): Promise<File>;
  createWritable(this: FileSystemFileHandle): Promise<FileSystemWritableFileStream>;
  values(this: FileSystemDirectoryHandle): AsyncIterable<FileSystemHandle>;
}

/**
 * The picker, and a count of what the app does on the disk. Across reloads: `slowness`, ms per page, and
 * `forgetful`, a browser that asks for the permission again after each of them.
 */
const DISK = `(() => {
  window.showDirectoryPicker = async () =>
    (await navigator.storage.getDirectory()).getDirectoryHandle('library', { create: true });
  const disk = (window.disk = { folders: [], opened: [], written: [] });
  let allowed = false;
  FileSystemHandle.prototype.queryPermission = async () =>
    localStorage.getItem('forgetful') && !allowed ? 'prompt' : 'granted';
  FileSystemHandle.prototype.requestPermission = async () => {
    allowed = true;
    return 'granted';
  };
  const file = FileSystemFileHandle.prototype;
  const folder = FileSystemDirectoryHandle.prototype;
  const { getFile, createWritable } = file;
  const { values } = folder;
  // For the spec's own look at the disk, which is not the app's.
  window.rawDisk = { getFile, createWritable, values };
  const slowly = async (name) => {
    const ms = /^\\d+\\.png$/.test(name) ? Number(localStorage.getItem('slowness')) : 0;
    if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
  };
  folder.values = function () {
    disk.folders.push(this.name);
    return values.call(this);
  };
  file.getFile = async function () {
    disk.opened.push(this.name);
    await slowly(this.name);
    return getFile.call(this);
  };
  file.createWritable = async function (...options) {
    disk.written.push(this.name);
    await slowly(this.name);
    return createWritable.apply(this, options);
  };
})();`;

const diskOf = (page: Page): Promise<Disk> =>
  page.evaluate(() => structuredClone((window as unknown as { disk: Disk }).disk));

const forgetDisk = (page: Page) =>
  page.evaluate(() => {
    const { disk } = window as unknown as { disk: Disk };
    disk.folders = [];
    disk.opened = [];
    disk.written = [];
  });

const slowness = (page: Page, ms: number) =>
  page.evaluate((ms) => localStorage.setItem('slowness', String(ms)), ms);

const countOf = (names: string[], name: string) => names.filter((other) => other === name).length;

/** Per page, how often its file was opened. */
const timesOpened = (names: string[]) =>
  Array.from({ length: PAGES }, (_, i) => countOf(names, pageName(i)));

/** Another program deletes this file or folder of the library. */
const deleteOnDisk = (page: Page, path: string) =>
  page.evaluate(async (path) => {
    const names = path.split('/');
    let folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('library');
    for (const name of names.slice(0, -1)) folder = await folder.getDirectoryHandle(name);
    await folder.removeEntry(names.at(-1)!, { recursive: true });
  }, path);

/** Put what `library` holds on the disk; what is there under other names stays. */
async function put(page: Page, library: WebDavStub) {
  const files = [...library.files]
    .filter(([path, { dir }]) => !dir && path.startsWith(`${ROOT}/`))
    .map(([path, { body }]) => ({
      path: path.slice(ROOT.length + 1),
      body: body.toString('base64')
    }));
  await page.evaluate(async (files) => {
    const { createWritable } = (window as unknown as { rawDisk: RawDisk }).rawDisk;
    const root = await navigator.storage.getDirectory();
    const library = await root.getDirectoryHandle('library', { create: true });
    for (const { path, body } of files) {
      const names = path.split('/');
      const name = names.pop()!;
      let folder = library;
      for (const other of names) folder = await folder.getDirectoryHandle(other, { create: true });
      const writable = await createWritable.call(
        await folder.getFileHandle(name, { create: true })
      );
      await writable.write(Uint8Array.from(atob(body), (c) => c.charCodeAt(0)));
      await writable.close();
    }
  }, files);
}

/** Every file of the library: path → size, date and bytes. A file written again shows by its date. */
async function onDisk(page: Page, below = ''): Promise<Record<string, string>> {
  return page.evaluate(async (below) => {
    const { getFile, values } = (window as unknown as { rawDisk: RawDisk }).rawDisk;
    const found: Record<string, string> = {};
    const walk = async (folder: FileSystemDirectoryHandle, prefix: string) => {
      for await (const handle of values.call(folder)) {
        const path = `${prefix}${handle.name}`;
        if (handle.kind === 'directory') {
          await walk(handle as FileSystemDirectoryHandle, `${path}/`);
          continue;
        }
        // A write that ends meanwhile takes its temporary file away, also between
        // the handle and the bytes. Any other file that is missing here fails the test.
        const file = await getFile.call(handle as FileSystemFileHandle).catch(() => null);
        const bytes = await file?.arrayBuffer().catch(() => null);
        if (!file || !bytes) continue;
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        const hash = [...new Uint8Array(digest).slice(0, 8)].join('.');
        if (path.startsWith(below)) found[path] = `${file.size} ${file.lastModified} ${hash}`;
      }
    };
    const root = await navigator.storage.getDirectory();
    await walk(await root.getDirectoryHandle('library', { create: true }), '');
    return found;
  }, below);
}

async function openApp(context: BrowserContext): Promise<Page> {
  await context.addInitScript(DISK);
  const page = await context.newPage();
  await gotoApp(page);
  await page.evaluate(async () => {
    const { updateSetting } = await import('/src/lib/settings/index.ts');
    updateSetting('continuousScroll', false);
    updateSetting('singlePageView', 'single');
  });
  return page;
}

/** Pick the folder on the cloud page, and wait until it is listed and the app is at rest. */
async function connect(page: Page) {
  await goHash(page, '#/cloud');
  await page.getByRole('button', { name: /Local Folder/ }).click();
  await listed(page);
}

async function listed(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const { cacheManager } = await import('/src/lib/util/sync/cache-manager.ts');
          return !!cacheManager.getCache('filesystem')?.isLoaded();
        }),
      { timeout: 30_000 }
    )
    .toBe(true);
  await atRest(page);
}

async function atRest(page: Page) {
  let seen = '';
  for (;;) {
    const now = JSON.stringify(await diskOf(page));
    if (now === seen) return;
    seen = now;
    await page.waitForTimeout(1500);
  }
}

const installed = async (page: Page) => {
  const row = await storedRow(page, UUID);
  return row && !row.metadataOnly ? row.files : 0;
};

test('1. a page folder never opened before', async ({ context }) => {
  const library = new WebDavStub();
  exploded(library, SERIES, 'Vol 1', { pages: PAGES, cover: true });
  exploded(library, SERIES, 'Vol 2', { pages: PAGES, number: 1 });
  const page = await openApp(context);
  await put(page, library);
  await connect(page);
  // No listing opens a page.
  expect((await diskOf(page)).opened.filter((name) => /^\d+\.png$/.test(name))).toEqual([]);
  const before = await onDisk(page, `${SERIES}/`);
  await forgetDisk(page);

  await openSeries(page, SERIES);
  await volumeLink(page, 'Vol 1').click();
  await expectPage(page, 0);
  await expect(counter(page, 1, PAGES)).toBeVisible();
  await atRest(page);

  const { folders, opened } = await diskOf(page);
  expect(countOf(folders, 'Vol 1')).toBe(1);
  expect(countOf(folders, 'Vol 2')).toBe(0);
  expect(countOf(opened, 'Vol 1.mokuro')).toBe(1);
  // Only what is shown, and three ahead, as always where pages are not kept: the text has the sizes.
  expect(timesOpened(opened)).toEqual(Array.from({ length: PAGES }, (_, i) => (i <= 3 ? 1 : 0)));
  expect(await storedRow(page, UUID)).toMatchObject({ metadataOnly: true, files: 0 });
  // Its pages are on this device already: no second copy.
  expect(Object.values(await keptPages(page)).filter((pages) => pages > 0)).toEqual([]);

  // A reload during a first open, and the same link in a new tab.
  await goHash(page, '#/catalog');
  await openSeries(page, SERIES);
  await slowness(page, 300);
  await volumeLink(page, 'Vol 2').click();
  await expect.poll(() => new URL(page.url()).hash).toContain('#/reader/');
  const link = new URL(page.url()).hash;
  await page.reload();
  await expectPage(page, 0, 1);
  await expect(counter(page, 1, PAGES)).toBeVisible();
  const tab = await context.newPage();
  await tab.goto(`/${link}`);
  await expectPage(tab, 0, 1);

  expect(await onDisk(page, `${SERIES}/`)).toEqual(before);
});

test('raw scans: the page to read comes first, and the sizes of the others after it', async ({
  context
}) => {
  const library = new WebDavStub();
  exploded(library, SERIES, 'Scans', { pages: PAGES, mokuro: false, last: [600, 1800] });
  const page = await openApp(context);
  await put(page, library);
  await connect(page);
  await openSeries(page, SERIES);
  await slowness(page, 200);
  await forgetDisk(page);
  await volumeLink(page, 'Scans').click();
  await expectPage(page, 0);
  // One after another, at 200 ms each: all of them would be here after five seconds.
  const early = (await diskOf(page)).opened.filter((name) => /^\d+\.png$/.test(name));
  expect(early[0]).toBe(pageName(0));
  expect(early.length).toBeLessThan(PAGES / 2);

  const sizes = () =>
    page.evaluate(async () => {
      const { db } = await import('/src/lib/catalog/db.ts');
      const [row] = await db.page_locations.toArray();
      return row.pages.map(({ width, height }) => `${width}x${height}`);
    });
  await expect
    .poll(sizes, { timeout: 20_000 })
    .toEqual(Array.from({ length: PAGES }, (_, i) => (i < PAGES - 1 ? '600x900' : '600x1800')));
  // Each once, also those that were shown.
  expect(timesOpened((await diskOf(page)).opened)).toEqual(new Array(PAGES).fill(1));

  // They are remembered: opened again, only the pages near the first are read.
  await goHash(page, '#/catalog');
  await openSeries(page, SERIES);
  await slowness(page, 0);
  await forgetDisk(page);
  await volumeLink(page, 'Scans').click();
  await expectPage(page, 0);
  await atRest(page);
  expect(timesOpened((await diskOf(page)).opened)).toEqual(
    Array.from({ length: PAGES }, (_, i) => (i <= 3 ? 1 : 0))
  );
});

test('another program changes the folder while its volume is read', async ({ context }) => {
  const library = new WebDavStub();
  exploded(library, SERIES, 'Vol 1', { pages: PAGES });
  const page = await openApp(context);
  await put(page, library);
  await connect(page);
  await openSeries(page, SERIES);
  await volumeLink(page, 'Vol 1').click();
  await expectPage(page, 0);
  await atRest(page);

  const other = new WebDavStub();
  other.file(`${ROOT}/${SERIES}/Vol 1/${pageName(6)}`, pageImage(6, 1), '');
  await put(page, other);
  await deleteOnDisk(page, `${SERIES}/Vol 1/${pageName(10)}`);
  await forgetDisk(page);
  const turnTo = async (index: number, volume = 0) => {
    await page.keyboard.press('PageDown');
    await expectPage(page, index, volume);
  };
  for (const index of [1, 2, 3, 4, 5]) await turnTo(index);
  await turnTo(6, 1);
  // By the handles of the listing: the folder was not read again for these.
  expect((await diskOf(page)).folders).toEqual([]);
  for (const index of [7, 8, 9]) await turnTo(index);
  await page.keyboard.press('PageDown');
  await expect(notice(page, 10)).toHaveAttribute('data-page-state', 'missing');
  await turnTo(11);

  await deleteOnDisk(page, `${SERIES}/Vol 1`);
  await page.keyboard.press('End');
  await expect(notice(page, PAGES - 1)).toHaveAttribute('data-page-state', 'missing');
});

test('a reload that takes the permission away: one tap gives it back, and the library is listed', async ({
  context
}) => {
  const library = new WebDavStub();
  exploded(library, SERIES, 'Vol 1', { pages: PAGES, cover: true });
  exploded(library, SERIES, 'Vol 2', { pages: PAGES, number: 1 });
  const page = await openApp(context);
  await put(page, library);
  await connect(page);
  await openSeries(page, SERIES);
  await volumeLink(page, 'Vol 1').click();
  await expectPage(page, 0);
  await page.evaluate(() => localStorage.setItem('forgetful', 'yes'));
  await page.reload();
  await expect(
    page.getByText('Chrome needs your permission again to read the folder “library”.')
  ).toBeVisible();
  // Nothing may touch the folder before the user allowed it.
  expect((await diskOf(page)).folders).toEqual([]);

  await page.getByRole('button', { name: 'Allow access' }).click();
  await expectPage(page, 0, 0, 15_000);
  await atRest(page);
  expect(countOf((await diskOf(page)).folders, 'library')).toBe(1);
  await openSeries(page, SERIES);
  await expect(volumeLink(page, 'Vol 2')).toContainText('Streams from Local Folder');
});

test('6. download for offline, and back to the folder', async ({ context }) => {
  test.setTimeout(120_000);
  const library = new WebDavStub();
  exploded(library, SERIES, 'Vol 1', { pages: PAGES, cover: true });
  const page = await openApp(context);
  await put(page, library);
  await connect(page);
  const before = await onDisk(page, `${SERIES}/`);
  await openSeries(page, SERIES);
  const download = page.getByTitle('Download for offline reading');

  await slowness(page, 150);
  await forgetDisk(page);
  await download.click();
  await expect
    .poll(async () => (await diskOf(page)).opened.length, { intervals: [100] })
    .toBeGreaterThan(PAGES + 8);
  await page.reload();
  await listed(page);
  // Nothing half-installed; the pages are read again from the folder they are in.
  expect(await installed(page)).toBe(0);
  await slowness(page, 0);
  await download.click();
  await expect.poll(() => installed(page), { timeout: 60_000 }).toBe(PAGES);

  await forgetDisk(page);
  await volumeLink(page, 'Vol 1').click();
  await expectPage(page, 0);
  await page.keyboard.press('End');
  await expectPage(page, PAGES - 1);
  expect((await diskOf(page)).opened.filter((name) => /^\d+\.png$/.test(name))).toEqual([]);

  await goHash(page, '#/catalog');
  await openSeries(page, SERIES);
  await pickInMenu(page, UUID, 'Delete');
  await answer(page, 'Remove Vol 1 from this device?');
  await expect.poll(() => installed(page)).toBe(0);
  await openSeries(page, SERIES);
  await expect(volumeLink(page, 'Vol 1')).toContainText('Streams from Local Folder');
  await volumeLink(page, 'Vol 1').click();
  await expect(counter(page, PAGES, PAGES)).toBeVisible({ timeout: 30_000 });
  await expectPage(page, PAGES - 1);
  expect((await diskOf(page)).opened).toContain(pageName(PAGES - 1));

  expect(await onDisk(page, `${SERIES}/`)).toEqual(before);
});

/** What the page folder uses: everything of that name but the archive. */
const folderOnDisk = async (page: Page, series: string) =>
  Object.fromEntries(
    Object.entries(await onDisk(page, `${series}/Vol 1`)).filter(([path]) => !path.endsWith('.cbz'))
  );

for (const when of ['listed', 'added after the listing'] as const) {
  for (const { kind, withArchive, operations } of operationsOn('Local Folder')) {
    test(`7. ${kind}, ${when}: the page folder is identical after deletes and renames`, async ({
      context
    }) => {
      test.setTimeout(180_000);
      const cases = operations.map((operation, i) => ({ ...operation, series: `S${i}` }));
      const library = new WebDavStub();
      for (const { series } of cases) {
        fill(library, series, { folder: when === 'listed', archive: withArchive });
        fillSource(library, series);
      }
      const page = await openApp(context);
      await put(page, library);
      await connect(page);
      if (when !== 'listed') {
        const added = new WebDavStub();
        for (const { series } of cases) {
          fill(added, series, { folder: true, archive: withArchive });
        }
        await put(page, added);
      }

      for (const { series, name, run, archiveAfter, ...operation } of cases) {
        // This device lists nothing of that name: there is no backup to delete.
        const unknown = when !== 'listed' && !withArchive && name === 'delete the volume';
        const refusal = unknown ? null : operation.answer;
        const before = await folderOnDisk(page, series);
        expect(Object.keys(before)).toHaveLength(FILES_OF_FOLDER);
        const said = await runOperation(page, run, series);
        if (refusal) expect(said, name).toMatch(refusal);
        else expect(said, name).toBeNull();
        await atRest(page);
        const after = await onDisk(page, `${series}/`);
        expect(await folderOnDisk(page, series), name).toEqual(before);
        expect(`${series}/Vol 1.cbz` in after, name).toBe(archiveAfter);
        if (refusal) expect(Object.keys(after), name).toContain(`${series}/Vol 2.cbz`);
      }
    });
  }
}

test('10. back up as a page folder, broken half-way and repeated', async ({ context }) => {
  test.setTimeout(120_000);
  const page = await openApp(context);
  await installLocally(page, SERIES, 'Vol 1', { pages: PAGES });
  await connect(page);
  await slowness(page, 300);

  await openSeries(page, SERIES);
  await pickInMenu(page, UUID, 'Back up as page folder');
  await answer(page, 'Pages are uploaded one by one', 'Back up');
  const whole = async () =>
    Object.entries(await onDisk(page, `${SERIES}/Vol 1/`)).filter(([, v]) => !v.startsWith('0 '));
  await expect
    .poll(async () => (await whole()).length, { intervals: [100] })
    .toBeGreaterThan(PAGES / 3);
  await page.reload();
  await listed(page);
  const atBreak = Object.fromEntries(await whole());
  expect(Object.keys(atBreak).length).toBeLessThan(PAGES);
  expect(await onDisk(page, `${SERIES}/Vol 1.`)).toEqual({});

  await slowness(page, 0);
  await forgetDisk(page);
  await openSeries(page, SERIES);
  await pickInMenu(page, UUID, 'Back up as page folder');
  await expect
    .poll(async () => Object.keys(await onDisk(page, `${SERIES}/Vol 1.`)), { timeout: 60_000 })
    .toContain(`${SERIES}/Vol 1.mokuro`);
  await atRest(page);
  // Each page is there with its bytes, and none that was there was written again.
  const after = await onDisk(page, `${SERIES}/Vol 1/`);
  expect(Object.keys(after).sort()).toEqual(
    Array.from({ length: PAGES }, (_, i) => `${SERIES}/Vol 1/${pageName(i)}`)
  );
  for (let i = 0; i < PAGES; i++) {
    expect(after[`${SERIES}/Vol 1/${pageName(i)}`]).toMatch(new RegExp(`^${pageImage(i).length} `));
  }
  expect(after).toMatchObject(atBreak);
  const written = (await diskOf(page)).written.filter((name) => /\.(png|mokuro)$/.test(name));
  expect(new Set(written).size).toBe(written.length);
  expect(written.length).toBe(PAGES - Object.keys(atBreak).length + 1);
  expect(written.at(-1)).toBe('Vol 1.mokuro');

  await pickInMenu(page, UUID, 'Delete');
  await answer(page, 'Remove Vol 1 from this device?');
  await expect.poll(() => installed(page)).toBe(0);
  await openSeries(page, SERIES);
  await volumeLink(page, 'Vol 1').click();
  await expectPage(page, 0);
  await page.keyboard.press('End');
  await expectPage(page, PAGES - 1);
});
