import { expect, type BrowserContext, type Page } from '@playwright/test';
import { solidPng } from './helpers/synthetic-volume';
import { WebDavStub } from './helpers/webdav-stub';
import {
  ROOT,
  answer,
  colourOf,
  connect,
  connected,
  counter,
  expectPage,
  exploded,
  goHash,
  installLocally,
  keptPages,
  openApp,
  openSeries,
  pageGets,
  pageImage,
  pagePath,
  pickInMenu,
  settled,
  snapshot,
  storedProgress,
  storedRow,
  test,
  uuidOf,
  volumeLink
} from './helpers/streaming';

/**
 * From a page folder to an installed volume and back, and from an installed
 * volume to a page folder (docs/agents/streaming.md): scenarios 6 and 10 of
 * section 9.2 of docs/superpowers/specs/2026-12-22-streaming-volumes-design.md.
 */

const SERIES = 'Page Folders';
const PAGES = 24;
const FOLDER = `${ROOT}/${SERIES}/Vol 1`;
const UUID = uuidOf(SERIES, 'Vol 1');
/** Pages on their way when a tab closes: their answers are lost. */
const AT_ONCE = 6;
const DATE = 'Wed, 16 Sep 2026 10:00:00 GMT';

const installed = async (page: Page) => {
  const row = await storedRow(page, UUID);
  return row && !row.metadataOnly ? row.files : 0;
};

test.describe('6. download for offline', () => {
  test('goes on after a reload, reads without the server, and streams again once removed', async ({
    context
  }) => {
    test.setTimeout(180_000);
    const stub = new WebDavStub();
    exploded(stub, SERIES, 'Vol 1', { pages: PAGES, cover: true });
    for (let i = 0; i < PAGES; i++) stub.delays.set(pagePath(SERIES, 'Vol 1', i), 500);
    const page = await connected(context, stub);
    await openSeries(page, SERIES);
    const download = page.getByTitle('Download for offline reading');

    await download.click();
    const answered = () =>
      stub.log
        .filter((l) => l.status === 200 && l.path.startsWith(`${FOLDER}/`))
        .map((l) => l.path);
    // Answered by the server is not yet kept by the browser.
    const bytesKept = () =>
      page.evaluate(async () => (await (await caches.open('streamed-pages-v1')).keys()).length);
    let here: string[] = [];
    const allKept = async () => {
      here = answered();
      return here.length > PAGES / 3 && (await bytesKept()) >= here.length;
    };
    await expect.poll(allKept, { intervals: [50], timeout: 30_000 }).toBe(true);
    await page.waitForTimeout(100);
    await page.reload();
    expect(here.length).toBeLessThan(PAGES);
    expect(await installed(page)).toBe(0);

    await download.click();
    await expect.poll(() => installed(page), { timeout: 60_000 }).toBe(PAGES);
    const gets = pageGets(stub.log, SERIES, 'Vol 1');
    expect(gets.size).toBe(PAGES);
    const again = [...gets]
      .filter(([, count]) => count > 1)
      .map(([i]) => pagePath(SERIES, 'Vol 1', i));
    // Only those whose answer the reload cut off.
    expect(again.filter((path) => here.includes(path))).toEqual([]);
    expect(again.length).toBeLessThanOrEqual(AT_ONCE);
    expect(Math.max(...gets.values())).toBeLessThanOrEqual(2);
    // The copies the stream kept are gone: the volume has its own.
    await expect.poll(() => keptPages(page)).toEqual({});

    // Installed: the server is not needed.
    stub.refuse = true;
    await volumeLink(page, 'Vol 1').click();
    await expectPage(page, 0);
    await page.keyboard.press('End');
    await expect(counter(page, PAGES, PAGES)).toBeVisible();
    await expectPage(page, PAGES - 1);
    stub.refuse = false;
    stub.delays.clear();

    // Removed: it is a volume that streams, at the page where it was left.
    await goHash(page, '#/catalog');
    await openSeries(page, SERIES);
    const before = snapshot(stub, FOLDER);
    await pickInMenu(page, UUID, 'Delete');
    await answer(page, 'Remove Vol 1 from this device?');
    await expect.poll(() => installed(page)).toBe(0);
    await openSeries(page, SERIES);
    await expect(volumeLink(page, 'Vol 1')).toContainText('Streams from WebDAV');
    const from = stub.log.length;
    await volumeLink(page, 'Vol 1').click();
    await expect(counter(page, PAGES, PAGES)).toBeVisible({ timeout: 30_000 });
    await expectPage(page, PAGES - 1);
    expect(pageGets(stub.log.slice(from), SERIES, 'Vol 1').get(PAGES - 1)).toBe(1);
    expect(snapshot(stub, FOLDER)).toEqual(before);
  });

  test('pages read before are not fetched again by a download', async ({ context }) => {
    test.setTimeout(120_000);
    const stub = new WebDavStub();
    exploded(stub, SERIES, 'Vol 1', { pages: PAGES });
    const page = await connected(context, stub);
    await openSeries(page, SERIES);
    await volumeLink(page, 'Vol 1').click();
    await expectPage(page, 0);
    await settled(page, stub, 1500);
    expect(pageGets(stub.log, SERIES, 'Vol 1').size).toBe(11);

    await goHash(page, '#/catalog');
    await openSeries(page, SERIES);
    await expect(volumeLink(page, 'Vol 1')).toContainText('11 of 24 pages on this device');
    await pickInMenu(page, UUID, 'Download for offline');
    await expect.poll(() => installed(page), { timeout: 60_000 }).toBe(PAGES);
    expect([...pageGets(stub.log, SERIES, 'Vol 1').values()]).toEqual(Array(PAGES).fill(1));
  });

  for (const scrollMode of ['vertical', 'horizontal'] as const) {
    test(`ends while the volume is read in a ${scrollMode} strip: the page stays where it is`, async ({
      context
    }) => {
      test.setTimeout(120_000);
      // So many that the reader never comes near the pages that differ.
      const pages = 44;
      const stub = new WebDavStub();
      // Without a `.mokuro` nobody knows the size of a page that was not loaded, and
      // these are not like the others: the strip above the reader's page changes.
      exploded(stub, SERIES, 'Vol 1', { pages, mokuro: false });
      for (const i of [12, 13, 14, 15]) {
        stub.file(pagePath(SERIES, 'Vol 1', i), solidPng(1500, 300, colourOf(i)), DATE);
        // The install waits for these alone, the reader for none.
        stub.delays.set(pagePath(SERIES, 'Vol 1', i), 15_000);
      }
      const page = await connected(context, stub);
      await page.evaluate(async (mode) => {
        const { updateSetting } = await import('/src/lib/settings/index.ts');
        updateSetting('continuousScroll', true);
        updateSetting('scrollMode', mode);
      }, scrollMode);
      /** The page nearest to the middle of the screen, and where it is. */
      const place = () =>
        page.evaluate(() => {
          const away = ({ left, right, top, bottom }: DOMRect) =>
            Math.hypot((left + right - innerWidth) / 2, (top + bottom - innerHeight) / 2);
          const [middle] = [...document.querySelectorAll<HTMLElement>('[data-page-index]')].sort(
            (a, b) => away(a.getBoundingClientRect()) - away(b.getBoundingClientRect())
          );
          if (!middle) return { index: '-1', left: 0, top: 0 };
          const { left, top } = middle.getBoundingClientRect();
          return { index: middle.dataset.pageIndex, left: Math.round(left), top: Math.round(top) };
        });
      /** Its uuid is a new one: no `.mokuro` names it. */
      const stored = () =>
        page.evaluate(async () => {
          const { db } = await import('/src/lib/catalog/db.ts');
          const [row] = await db.volumes.toArray();
          return { uuid: row.volume_uuid, pages: row.metadata_only ? 0 : row.page_count };
        });
      // Opened again near the end, the strip never passes those four.
      await openSeries(page, SERIES);
      await volumeLink(page, 'Vol 1').click();
      await expectPage(page, 0);
      await page.keyboard.press('End');
      await expectPage(page, pages - 1);
      for (let i = 0; i < 3; i++) {
        await page.keyboard.press('PageUp');
        await page.waitForTimeout(600);
      }
      const { uuid } = await stored();
      // Before the last two pages: a volume left there asks about a re-read when it opens.
      const left = async () => pages - ((await storedProgress(page, uuid)) ?? 0);
      await expect.poll(left).toBeGreaterThan(1);
      await expect.poll(left).toBeLessThan(8);
      await goHash(page, '#/catalog');
      await openSeries(page, SERIES);
      await pickInMenu(page, uuid, 'Download for offline');
      await volumeLink(page, 'Vol 1').click();
      await expect
        .poll(async () => Number((await place()).index), { timeout: 30_000 })
        .toBeGreaterThan(pages - 8);
      // Not at the edge of a page, where any reader would land by itself.
      await page.mouse.move(900, 500);
      await page.mouse.wheel(0, 130);
      await page.waitForTimeout(1000);

      const before = await place();
      expect((await stored()).pages).toBe(0);

      await expect.poll(async () => (await stored()).pages, { timeout: 60_000 }).toBe(pages);
      await expect.poll(() => keptPages(page)).toEqual({});
      await page.waitForTimeout(1000);
      const after = await place();
      expect(after.index).toBe(before.index);
      expect(Math.abs(after.left - before.left)).toBeLessThanOrEqual(2);
      expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2);

      // From here on it is read from the device.
      stub.refuse = true;
      await page.keyboard.press('Home');
      await expectPage(page, 0);
    });
  }
});

test.describe('10. back up as a page folder', () => {
  const PAGE = new RegExp(`^${FOLDER}/\\d+\\.png$`);
  const uploads = (stub: WebDavStub) =>
    stub.log.filter((l) => l.method === 'PUT' && l.path.startsWith(FOLDER));
  const pagesThere = (stub: WebDavStub) => [...stub.files.keys()].filter((path) => PAGE.test(path));

  async function start(page: Page) {
    await openSeries(page, SERIES);
    await pickInMenu(page, UUID, 'Back up as page folder');
  }

  /** All pages arrived, each once, and the text after everything else. */
  function expectWhole(stub: WebDavStub, atBreak: Record<string, string>) {
    expect(pagesThere(stub).sort()).toEqual(
      Array.from({ length: PAGES }, (_, i) => pagePath(SERIES, 'Vol 1', i))
    );
    for (let i = 0; i < PAGES; i++) {
      expect(stub.files.get(pagePath(SERIES, 'Vol 1', i))!.body.equals(pageImage(i))).toBe(true);
    }
    // What had arrived was neither sent again nor written again.
    expect(snapshot(stub, FOLDER)).toMatchObject(atBreak);
    // WebKit repeats a request by itself when its connection breaks: those get no answer.
    const answered = uploads(stub).filter((l) => l.status !== 0);
    for (const path of Object.keys(atBreak)) {
      expect(answered.filter((l) => l.path === path).length, path).toBeLessThanOrEqual(1);
    }
    const accepted = uploads(stub).filter((l) => l.status === 201);
    expect(new Set(accepted.map((l) => l.path)).size).toBe(accepted.length);
    expect(accepted.at(-1)!.path).toBe(`${FOLDER}.mokuro`);
    expect(accepted.at(-2)!.path).toMatch(/\/Vol 1\.(webp|jpe?g)$/);
    // Nothing but uploads touched it.
    expect(
      stub.log.filter((l) => /DELETE|MOVE/.test(l.method) && l.path.startsWith(FOLDER))
    ).toEqual([]);
  }

  async function expectReadable(context: BrowserContext, stub: WebDavStub) {
    const other = await context.browser()!.newContext({ baseURL: test.info().project.use.baseURL });
    const page = await connected(other, stub);
    await openSeries(page, SERIES);
    await volumeLink(page, 'Vol 1').click();
    await expectPage(page, 0);
    await expect(counter(page, 1, PAGES)).toBeVisible();
    await page.keyboard.press('End');
    await expectPage(page, PAGES - 1);
    expect(await storedRow(page, UUID)).toMatchObject({ stream: `${SERIES}/Vol 1`, files: 0 });
    await other.close();
  }

  test('a reload half-way, then the same again: every page is sent once', async ({ context }) => {
    test.setTimeout(180_000);
    const stub = new WebDavStub();
    stub.uploadDelay = 300;
    const page = await openApp(context, stub);
    await installLocally(page, SERIES, 'Vol 1', { pages: PAGES });
    await connect(page);

    await start(page);
    await answer(page, 'Pages are uploaded one by one', 'Back up');
    await expect
      .poll(() => pagesThere(stub).length, { timeout: 30_000 })
      .toBeGreaterThan(PAGES / 3);
    await page.reload();
    // What was on its way arrives.
    await page.waitForTimeout(1000);
    const atBreak = snapshot(stub, FOLDER);
    expect(Object.keys(atBreak).length).toBeLessThan(PAGES);
    expect(stub.files.has(`${FOLDER}.mokuro`)).toBe(false);

    // It does not pass for backed up, so the same entry is there. It asks once per device.
    await start(page);
    await expect.poll(() => stub.files.has(`${FOLDER}.mokuro`), { timeout: 60_000 }).toBe(true);
    await settled(page, stub, 1500);
    expectWhole(stub, atBreak);
    // Only Chromium leaves the menu open after a pick.
    const says = page.getByText('In WebDAV as pages');
    if (!(await says.isVisible())) await page.locator(`#volume-menu-${UUID}`).click();
    await expect(says).toBeVisible();
    await expect(page.getByRole('button', { name: 'Backup to cloud', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /page folder/ })).toHaveCount(0);

    await expectReadable(context, stub);
  });

  test('a server that goes away half-way: it goes on by itself', async ({ context }) => {
    test.setTimeout(180_000);
    const stub = new WebDavStub();
    stub.uploadDelay = 300;
    const page = await openApp(context, stub);
    await installLocally(page, SERIES, 'Vol 1', { pages: PAGES });
    await connect(page);

    await start(page);
    await answer(page, 'Pages are uploaded one by one', 'Back up');
    await expect
      .poll(() => pagesThere(stub).length, { timeout: 30_000 })
      .toBeGreaterThan(PAGES / 3);
    stub.refuse = true;
    await page.waitForTimeout(1000);
    const atBreak = snapshot(stub, FOLDER);
    expect(Object.keys(atBreak).length).toBeLessThan(PAGES);
    await page.waitForTimeout(3000);
    stub.refuse = false;

    await expect.poll(() => stub.files.has(`${FOLDER}.mokuro`), { timeout: 60_000 }).toBe(true);
    await settled(page, stub, 1500);
    expectWhole(stub, atBreak);
    await expectReadable(context, stub);
  });
});
