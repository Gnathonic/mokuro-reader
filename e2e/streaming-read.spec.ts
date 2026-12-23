import { expect, type Page } from '@playwright/test';
import { WebDavStub } from './helpers/webdav-stub';
import {
  ACCOUNT,
  ROOT,
  colourOf,
  connected,
  counter,
  expectPage,
  exploded,
  goHash,
  listingsOf,
  notice,
  openSeries,
  pageGets,
  pagePath,
  seenPages,
  storedProgress,
  storedRow,
  test,
  uuidOf,
  volumeLink
} from './helpers/streaming';

/**
 * Reading a volume the cloud holds as a folder of page images, without
 * installing it (docs/agents/streaming.md): the real app against a WebDAV server
 * in memory. Scenarios 1, 3, 4, 5 and 9 of section 9.2 of
 * docs/superpowers/specs/2026-12-22-streaming-volumes-design.md.
 */

const SERIES = 'Page Folders';
const PAGES = 30;
const folder = (volume: string) => `${ROOT}/${SERIES}/${volume}`;
/** Page 1 and the ten after it ("Pages to load ahead": Auto). */
const FIRST_WINDOW = Array.from({ length: 11 }, (_, i) => i);

async function pick(page: Page, volume: string) {
  await openSeries(page, SERIES);
  await volumeLink(page, volume).click();
}

test.describe('1. a page folder never opened before', () => {
  test('opens at page 1 with one listing of its folder and only the pages near it', async ({
    context
  }) => {
    const stub = new WebDavStub();
    exploded(stub, SERIES, 'Vol 1', { pages: PAGES, cover: true });
    exploded(stub, SERIES, 'Vol 2', { pages: PAGES, number: 1 });
    const page = await connected(context, stub);
    expect(pageGets(stub.log, SERIES, 'Vol 1').size).toBe(0);
    const from = stub.log.length;

    await pick(page, 'Vol 1');
    await expectPage(page, 0);
    await expect(counter(page, 1, PAGES)).toBeVisible();

    // Every page asked for arrives, then nothing more is asked.
    await expect.poll(() => [...pageGets(stub.log, SERIES, 'Vol 1').keys()]).toEqual(FIRST_WINDOW);
    await page.waitForTimeout(1500);
    const log = stub.log.slice(from);
    expect([...pageGets(log, SERIES, 'Vol 1')]).toEqual(FIRST_WINDOW.map((i) => [i, 1]));
    expect(listingsOf(log)).toEqual([[folder('Vol 1'), '1']]);
    expect(stub.gets(`${folder('Vol 1')}.mokuro`)).toBe(1);
    expect(pageGets(stub.log, SERIES, 'Vol 2').size).toBe(0);
    // Its text is here, its pages are not: it does not pass for installed.
    expect(await storedRow(page, uuidOf(SERIES, 'Vol 1'))).toMatchObject({
      title: 'Vol 1',
      metadataOnly: true,
      stream: `${SERIES}/Vol 1`,
      pageCount: PAGES,
      mokuroVersion: '0.2.1',
      files: 0
    });
  });

  test('survives a reload during that first open, and opens from its link in a new tab', async ({
    context
  }) => {
    const stub = new WebDavStub();
    exploded(stub, SERIES, 'Vol 1', { pages: PAGES });
    const page = await connected(context, stub);

    stub.delays.set(`${folder('Vol 1')}.mokuro`, 4000);
    await pick(page, 'Vol 1');
    await expect.poll(() => stub.gets(`${folder('Vol 1')}.mokuro`)).toBe(1);
    expect(await storedRow(page, uuidOf(SERIES, 'Vol 1'))).toBeNull();
    const link = new URL(page.url()).hash;
    expect(link).toContain('#/reader/');
    await page.reload();
    stub.delays.clear();
    await expectPage(page, 0);
    await expect(counter(page, 1, PAGES)).toBeVisible();
    // Now the address names the uuid its `.mokuro` gives. The old one still works.
    expect(new URL(page.url()).hash).toContain(uuidOf(SERIES, 'Vol 1'));

    const tab = await context.newPage();
    await tab.goto(`/${link}`);
    await expectPage(tab, 0);
    await expect(counter(tab, 1, PAGES)).toBeVisible();
  });

  test('a press on the cover opens it, also when the cover arrives before the release', async ({
    context
  }) => {
    const stub = new WebDavStub();
    exploded(stub, SERIES, 'Vol 1', { pages: PAGES, cover: true });
    stub.delays.set(`${folder('Vol 1')}.jpg`, 4000);
    const page = await connected(context, stub);
    await openSeries(page, SERIES);
    const link = volumeLink(page, 'Vol 1');
    const { x, y, width } = (await link.boundingBox())!;
    await page.mouse.move(x + width / 2, y + 100);
    await expect(link.locator('img, canvas')).toHaveCount(0);
    await page.mouse.down();
    await expect(link.locator('img, canvas')).not.toHaveCount(0, { timeout: 20_000 });
    await page.mouse.up();
    await expectPage(page, 0);
  });

  test('raw scans open as they are, and a page that is not uploaded yet says so', async ({
    context
  }) => {
    const stub = new WebDavStub();
    exploded(stub, SERIES, 'Raw', { pages: 5, mokuro: false });
    exploded(stub, SERIES, 'Half', { pages: 5, uploaded: 2, number: 1 });
    const page = await connected(context, stub);

    await pick(page, 'Raw');
    await expectPage(page, 0);
    await expect(counter(page, 1, 5)).toBeVisible();

    await pick(page, 'Half');
    await expectPage(page, 0, 1);
    await page.keyboard.press('End');
    await expect(notice(page, 4)).toContainText('This page is not in the folder.');
    // It arrives: "Try again" finds it.
    exploded(stub, SERIES, 'Half', { pages: 5, number: 1 });
    await expect(async () => {
      await notice(page, 4).getByRole('button', { name: 'Try again' }).click({ timeout: 1000 });
      await expectPage(page, 4, 1, 3000);
    }).toPass({ timeout: 75_000 });
  });
});

/** Follow what every mounted page shows, frame by frame, until the returned function is called. */
async function followPages(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const seen = new Set<string>();
    const reads: Promise<string | null>[] = [];
    let running = true;
    const read = async (index: string, url: string) => {
      const response = await fetch(url).catch(() => null); // revoked meanwhile
      if (!response) return null;
      const image = await createImageBitmap(await response.blob());
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0, 1, 1, 0, 0, 1, 1);
      return `${index}: ${[...context.getImageData(0, 0, 1, 1).data.slice(0, 3)].join()}`;
    };
    const look = () => {
      for (const element of document.querySelectorAll<HTMLElement>('[data-page-index]')) {
        const art = element.querySelector<HTMLElement>('.pageImage');
        const url = art && /url\("?([^")]+)/.exec(art.style.backgroundImage)?.[1];
        const index = element.dataset.pageIndex!;
        if (!url || seen.has(`${index} ${url}`)) continue;
        seen.add(`${index} ${url}`);
        reads.push(read(index, url));
      }
      if (running) requestAnimationFrame(look);
    };
    look();
    Object.assign(window, {
      stopFollowing: async () => {
        running = false;
        return [...new Set((await Promise.all(reads)).filter((line) => line !== null))];
      }
    });
  });
  return () =>
    page.evaluate(() =>
      (window as unknown as { stopFollowing(): Promise<string[]> }).stopFollowing()
    );
}

const wrongPages = (shown: string[]) =>
  shown.filter((line) => {
    const [index, colour] = line.split(': ');
    return colour !== colourOf(Number(index)).join();
  });

test.describe('3. pages that arrive slowly and out of order', () => {
  function slowLibrary() {
    const stub = new WebDavStub();
    exploded(stub, SERIES, 'Vol 1', { pages: PAGES });
    for (let i = 0; i < PAGES; i++) {
      stub.delays.set(pagePath(SERIES, 'Vol 1', i), 150 + ((i * 7) % 5) * 250);
    }
    return stub;
  }

  test('paged: no page ever shows the image of another', async ({ context }) => {
    const stub = slowLibrary();
    const page = await connected(context, stub);
    await pick(page, 'Vol 1');
    await expect(counter(page, 1, PAGES)).toBeVisible({ timeout: 30_000 });

    const stop = await followPages(page);
    for (let i = 0; i < 14; i++) {
      await page.keyboard.press('PageDown');
      await page.waitForTimeout(i % 3 ? 60 : 300);
    }
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('PageUp');
      await page.waitForTimeout(60);
    }
    await expect(counter(page, 9, PAGES)).toBeVisible();
    await expectPage(page, 8);
    await page.keyboard.press('End');
    await expect(counter(page, PAGES, PAGES)).toBeVisible();
    await expectPage(page, PAGES - 1);

    const shown = await stop();
    expect(wrongPages(shown)).toEqual([]);
    expect(shown.length).toBeGreaterThan(5);
    // Turning back and forth never asked for a page twice.
    expect([...pageGets(stub.log, SERIES, 'Vol 1').values()].every((n) => n === 1)).toBe(true);
  });

  for (const scrollMode of ['vertical', 'horizontal'] as const) {
    test(`${scrollMode} strip: no page ever shows the image of another`, async ({ context }) => {
      const stub = slowLibrary();
      const page = await connected(context, stub);
      await page.evaluate(async (mode) => {
        const { updateSetting } = await import('/src/lib/settings/index.ts');
        updateSetting('continuousScroll', true);
        updateSetting('scrollMode', mode);
      }, scrollMode);
      await pick(page, 'Vol 1');
      await expect(counter(page, 1, PAGES)).toBeVisible({ timeout: 30_000 });

      const stop = await followPages(page);
      for (let i = 0; i < 12; i++) {
        await page.keyboard.press('PageDown');
        await page.waitForTimeout(i % 3 ? 100 : 400);
      }
      await page.keyboard.press('End');
      await expectPage(page, PAGES - 1);
      await page.keyboard.press('Home');
      await expect(counter(page, 1, PAGES)).toBeVisible();
      await expectPage(page, 0);

      const shown = await stop();
      expect(wrongPages(shown)).toEqual([]);
      expect(shown.length).toBeGreaterThan(5);
      expect([...pageGets(stub.log, SERIES, 'Vol 1').values()].every((n) => n === 1)).toBe(true);
    });
  }
});

test.describe('4. without a connection', () => {
  async function readSome(page: Page) {
    await pick(page, 'Vol 1');
    await expectPage(page, 0);
    // Pages 1 to 11 are here; the last one is not.
    await page.waitForTimeout(1500);
  }

  test('offline: read pages show, others say so, and they load when it is back', async ({
    context
  }) => {
    test.setTimeout(150_000);
    const stub = new WebDavStub();
    exploded(stub, SERIES, 'Vol 1', { pages: PAGES });
    const page = await connected(context, stub);
    await readSome(page);

    stub.refuse = true;
    await context.setOffline(true);
    await page.keyboard.press('PageDown');
    await expectPage(page, 1);
    await page.keyboard.press('End');
    await expect(notice(page, PAGES - 1)).toContainText(
      'You are offline. This page is not on this device yet.',
      { timeout: 30_000 }
    );
    // Leaving and coming back works too: everything to open it is here.
    await page.keyboard.press('Home');
    await expectPage(page, 0);
    await goHash(page, '#/catalog');
    await expect(page.locator('[data-page-index]')).toHaveCount(0);
    await pick(page, 'Vol 1');
    await expectPage(page, 0);
    await page.keyboard.press('End');
    await expect(notice(page, PAGES - 1)).toContainText('You are offline.', { timeout: 30_000 });

    stub.refuse = false;
    await context.setOffline(false);
    await expectPage(page, PAGES - 1);
  });

  test('a server that refuses: the same, though the browser is online', async ({ context }) => {
    test.setTimeout(150_000);
    const stub = new WebDavStub();
    exploded(stub, SERIES, 'Vol 1', { pages: PAGES });
    const page = await connected(context, stub);
    await readSome(page);

    stub.refuse = true;
    await page.keyboard.press('End');
    await expect(notice(page, PAGES - 1)).toContainText('Cannot reach WebDAV.', {
      timeout: 30_000
    });
    await page.keyboard.press('Home');
    await expectPage(page, 0);
    await page.keyboard.press('PageDown');
    await expectPage(page, 1);
    await page.keyboard.press('End');
    await expect(notice(page, PAGES - 1)).toBeVisible();

    stub.refuse = false;
    // One visible page is tried every 30 s: nobody has to tap.
    await expectPage(page, PAGES - 1, 0, 45_000);
  });

  test('a server that was down when the app started: pages load once it is back', async ({
    context
  }) => {
    test.setTimeout(150_000);
    const stub = new WebDavStub();
    exploded(stub, SERIES, 'Vol 1', { pages: PAGES });
    const page = await connected(context, stub);
    await readSome(page);

    stub.refuse = true;
    await page.reload();
    await expectPage(page, 0);
    await page.keyboard.press('End');
    await expect(notice(page, PAGES - 1)).toContainText('Cannot reach WebDAV.', {
      timeout: 30_000
    });

    stub.refuse = false;
    await expectPage(page, PAGES - 1, 0, 45_000);
  });
});

test.describe('5. a password that stops working in mid-read', () => {
  test('pages ask for a sign-in, and load after it', async ({ context }) => {
    test.setTimeout(150_000);
    const stub = new WebDavStub();
    stub.account = ACCOUNT;
    exploded(stub, SERIES, 'Vol 1', { pages: PAGES });
    const page = await connected(context, stub);
    await pick(page, 'Vol 1');
    await expectPage(page, 0);
    await page.waitForTimeout(1500);

    const changed = { ...ACCOUNT, password: 'second password' };
    stub.account = changed;
    const before = stub.log.length;
    await page.keyboard.press('End');
    await expect(notice(page, PAGES - 1)).toContainText(
      'Sign in to WebDAV again to load this page.',
      { timeout: 30_000 }
    );
    // Once per refused password, not once per page.
    await page.waitForTimeout(1500);
    expect(stub.log.slice(before).filter((l) => l.status === 401).length).toBeLessThan(12);
    // What is here still shows.
    await page.keyboard.press('Home');
    await expectPage(page, 0);
    await page.keyboard.press('End');

    await notice(page, PAGES - 1)
      .getByRole('button', { name: 'Sign in' })
      .click();
    await page.getByPlaceholder('Password or App Token').fill(changed.password);
    await page.getByRole('button', { name: 'Connect to WebDAV' }).click();
    await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible({ timeout: 30_000 });

    await pick(page, 'Vol 1');
    await expect(counter(page, PAGES, PAGES)).toBeVisible({ timeout: 30_000 });
    await expectPage(page, PAGES - 1);
  });
});

test.describe('9. a volume that opens slowly', () => {
  test('does not come back after another one was picked', async ({ context }) => {
    const stub = new WebDavStub();
    exploded(stub, SERIES, 'Vol A', { pages: 6 });
    exploded(stub, SERIES, 'Vol B', { pages: 6, number: 2 });
    const page = await connected(context, stub);

    stub.delays.set(`${folder('Vol A')}.mokuro`, 4000);
    await pick(page, 'Vol A');
    await expect.poll(() => stub.gets(`${folder('Vol A')}.mokuro`)).toBe(1);
    await page.keyboard.press('Escape');
    if (page.url().includes('#/reader/')) await page.goBack();
    await volumeLink(page, 'Vol B').click();
    await expectPage(page, 0, 2);
    const url = page.url();

    // A's answer is here by now.
    await page.waitForTimeout(5000);
    expect(page.url()).toBe(url);
    expect((await seenPages(page)).filter((seen) => seen.colour)).toEqual([
      { index: 0, colour: colourOf(0, 2).join(), state: null }
    ]);
    expect(await storedRow(page, uuidOf(SERIES, 'Vol A'))).toBeNull();
    expect(await storedProgress(page, uuidOf(SERIES, 'Vol A'))).toBeNull();
  });
});
