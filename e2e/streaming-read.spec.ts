import { expect, type BrowserContext, type Page } from '@playwright/test';
import { solidPng } from './helpers/synthetic-volume';
import { WebDavStub } from './helpers/webdav-stub';
import {
  ACCOUNT,
  ROOT,
  SERVER,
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
  pageImage,
  pagePath,
  seenPages,
  settled,
  storedProgress,
  storedRecord,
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

/** What is recorded once the reader is closed. */
async function left(page: Page, uuid: string) {
  await openSeries(page, SERIES);
  return storedRecord(page, uuid);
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

  /** `positions.json`: another device was on `at` of `uuid` at `when`. */
  const elsewhereAt = (stub: WebDavStub, uuid: string, at: number, when: number) =>
    stub.file(
      `${ROOT}/positions.json`,
      Buffer.from(
        JSON.stringify({ version: 1, positions: { [uuid]: [when, at, at * 3, 'other-device'] } })
      ),
      new Date().toUTCString()
    );

  test('left at its end, read on elsewhere: a late answer moves the reader, and nothing is finished', async ({
    context
  }) => {
    const stub = new WebDavStub();
    exploded(stub, SERIES, 'Vol 1', { pages: 6 });
    const uuid = uuidOf(SERIES, 'Vol 1');
    const elsewhere = Date.now() - 86_400_000;
    elsewhereAt(stub, uuid, 3, elsewhere);
    const page = await connected(context, stub);
    await settled(page, stub);
    await page.evaluate(
      async ([id, stamp]) => {
        const { VolumeData, volumesWithTrash } = await import('/src/lib/settings/volume-data.ts');
        const record = new VolumeData({
          progress: 6,
          lastProgressUpdate: new Date(stamp).toISOString()
        });
        volumesWithTrash.update((all) => ({ ...all, [id]: record }));
      },
      [uuid, elsewhere - 86_400_000] as const
    );

    elsewhereAt(stub, uuid, 3, elsewhere);
    stub.delays.set(`${ROOT}/positions.json`, 6000);
    await pick(page, 'Vol 1');
    await expectPage(page, 5);
    expect(await storedRecord(page, uuid)).toMatchObject({ progress: 6, completed: false });
    await expectPage(page, 2);
    await expect(counter(page, 3, 6)).toBeVisible();
    expect(await storedRecord(page, uuid)).toMatchObject({ progress: 3, completed: false });
  });

  test('read to its end elsewhere: with the place alone it is finished', async ({ context }) => {
    const stub = new WebDavStub();
    exploded(stub, SERIES, 'Vol 1', { pages: 6 });
    const uuid = uuidOf(SERIES, 'Vol 1');
    const elsewhere = Date.now() - 86_400_000;
    elsewhereAt(stub, uuid, 2, elsewhere - 60_000);
    const page = await connected(context, stub);
    await settled(page, stub);
    elsewhereAt(stub, uuid, 6, elsewhere);
    await pick(page, 'Vol 1');
    await expectPage(page, 5);
    expect(await storedRecord(page, uuid)).toMatchObject({
      progress: 6,
      lastProgressUpdate: new Date(elsewhere).toISOString()
    });
    await page.goBack();
    // The card says so by its colour, as of every finished volume.
    await expect(counter(page, 6, 6).locator('..')).toHaveClass(/text-green-400/);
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

type Strip = 'vertical' | 'horizontal';

async function readInStrip(page: Page, scrollMode: Strip, size?: string) {
  await page.evaluate(
    async ([mode, zoom]) => {
      const { updateSetting } = await import('/src/lib/settings/index.ts');
      updateSetting('continuousScroll', true);
      updateSetting('scrollMode', mode);
      if (zoom) updateSetting('continuousZoomDefault', zoom);
    },
    [scrollMode, size] as const
  );
}

test.describe('a scroll strip and pages that are not here yet', () => {
  for (const mode of ['vertical', 'horizontal'] as const) {
    test(`${mode}: a jump asks for the page it leads to, not for those it passes`, async ({
      context
    }) => {
      const stub = new WebDavStub();
      exploded(stub, SERIES, 'Vol 1', { pages: PAGES });
      const page = await connected(context, stub);
      await readInStrip(page, mode);
      await pick(page, 'Vol 1');
      await expectPage(page, 0);
      await page.waitForTimeout(1500);
      for (let i = 0; i < PAGES; i++) stub.delays.set(pagePath(SERIES, 'Vol 1', i), 1500);

      const from = stub.log.length;
      await page.keyboard.press('End');
      await expectPage(page, PAGES - 1);
      const asked = stub.log
        .slice(from)
        .filter(({ method, path }) => method === 'GET' && path.startsWith(`${folder('Vol 1')}/`))
        .map(({ path }) => path);
      expect(asked[0]).toBe(pagePath(SERIES, 'Vol 1', PAGES - 1));
    });

    test(`${mode}: the page being read stays put when a page of another shape arrives`, async ({
      context
    }) => {
      const stub = new WebDavStub();
      exploded(stub, SERIES, 'Scans', { pages: 8, mokuro: false });
      // Wider (or taller) than the others: it makes the strip itself wider (taller).
      const [width, height] = mode === 'vertical' ? [2400, 900] : [600, 2400];
      const odd = pagePath(SERIES, 'Scans', 1);
      stub.file(odd, solidPng(width, height, colourOf(1)));
      stub.delays.set(odd, 8000);
      const page = await connected(context, stub);
      await readInStrip(page, mode, 'zoomOriginal');
      await pick(page, 'Scans');
      await expectPage(page, 0);
      if (mode === 'vertical') {
        await page.mouse.move(960, 540);
        await page.keyboard.down('Control');
        for (let i = 0; i < 2; i++) await page.mouse.wheel(0, -120);
        await page.keyboard.up('Control');
      }
      await page.waitForTimeout(1000);

      const at = async (index: number) =>
        (await page.locator(`[data-page-index="${index}"]`).boundingBox())!;
      const shape = async () => {
        const box = await at(1);
        return Math.round((100 * box.width) / box.height);
      };
      const before = await at(0);
      expect(await shape()).toBe(67);
      await expectPage(page, 1);
      await expect.poll(shape).toBe(Math.round((100 * width) / height));
      await page.waitForTimeout(500);
      const after = await at(0);
      expect(Math.abs(after.x - before.x)).toBeLessThan(1.5);
      expect(Math.abs(after.y - before.y)).toBeLessThan(1.5);
      expect(after.width).toBeCloseTo(before.width, 0);
    });
  }
});

test.describe('horizontal, raw scans: page 1 is in the middle the first time too', () => {
  for (const [what, size, shape, zoom] of [
    ['tall ones on a phone', { width: 390, height: 844 }, [400, 2400], 'zoomFitToScreen'],
    ['wide ones', { width: 1920, height: 1080 }, [1300, 900], 'zoomFitToScreen'],
    ['wider than the window', { width: 390, height: 844 }, [600, 900], 'zoomOriginal']
  ] as [string, { width: number; height: number }, [number, number], 'zoomOriginal'][]) {
    test(what, async ({ context }) => {
      const stub = new WebDavStub();
      exploded(stub, SERIES, 'Scans', { pages: 6, mokuro: false });
      for (let i = 0; i < 6; i++) {
        stub.file(pagePath(SERIES, 'Scans', i), solidPng(...shape, colourOf(i)));
      }
      const page = await connected(context, stub);
      await page.setViewportSize(size);
      await readInStrip(page, 'horizontal', zoom);
      const uuid = () => page.evaluate(() => location.hash.split('/').pop()!);
      const places: number[][] = [];
      for (let opening = 0; opening < 2; opening++) {
        await pick(page, 'Scans');
        await expectPage(page, 0);
        await page.waitForTimeout(1500);
        const { x, y, width, height } = (await page
          .locator('[data-page-index="0"]')
          .boundingBox())!;
        places.push([x, y, width, height].map(Math.round));
        expect((await storedRecord(page, await uuid()))?.completed ?? false).toBe(false);
      }
      const [first, second] = places;
      first.forEach((at, i) => expect(Math.abs(at - second[i])).toBeLessThanOrEqual(1));
    });
  }
});

test.describe('a scroll strip and the end of a volume', () => {
  const open = async (context: BrowserContext, mode: Strip, width?: number) => {
    const stub = new WebDavStub();
    exploded(stub, SERIES, 'Vol 1', { pages: 7 });
    const page = await connected(context, stub);
    if (width) await page.setViewportSize({ width, height: 900 });
    await readInStrip(page, mode);
    await pick(page, 'Vol 1');
    await expectPage(page, 0);
    return page;
  };

  test('horizontal: Space ends at a spread that shows the last page, and that finishes it', async ({
    context
  }) => {
    const page = await open(context, 'horizontal');
    for (const spread of ['2,3 / 7', '4,5 / 7', '6,7 / 7']) {
      await page.keyboard.press('Space');
      await expect(page.getByText(spread)).toBeVisible();
    }
    await expectPage(page, 6);
    expect(await left(page, uuidOf(SERIES, 'Vol 1'))).toMatchObject({
      progress: 6,
      completed: true
    });
  });

  for (const last of [
    [600, 300],
    [1300, 900]
  ] as [number, number][]) {
    test(`vertical, on a phone: a last page of ${last.join('x')} is read when it stands whole under the one before`, async ({
      context
    }) => {
      const stub = new WebDavStub();
      exploded(stub, SERIES, 'Vol 1', { pages: 7, last });
      const page = await connected(context, stub);
      await page.setViewportSize({ width: 390, height: 844 });
      await readInStrip(page, 'vertical');
      await pick(page, 'Vol 1');
      await expectPage(page, 0);
      const uuid = uuidOf(SERIES, 'Vol 1');
      const end = page.locator('[data-page-index="6"]');
      /** How far the bottom of the last page is below that of the screen. */
      const below = async () => {
        const box = (await end.count()) ? await end.boundingBox() : null;
        return box ? box.y + box.height - 844 : Infinity;
      };
      await page.mouse.move(195, 400);
      await expect(async () => {
        const by = Math.min(400, Math.ceil(await below()) + 2);
        if (by > 2) await page.mouse.wheel(0, by);
        await page.waitForTimeout(300);
        expect(await below()).toBeLessThanOrEqual(0);
      }).toPass({ timeout: 30_000 });
      await expectPage(page, 6);
      await expect.poll(() => storedProgress(page, uuid)).toBe(6);
      expect(await left(page, uuid)).toMatchObject({ progress: 6, completed: true });
    });
  }

  test('vertical: a place past the end of a folder that has grown stays, until its new pages are listed', async ({
    context
  }) => {
    const stub = new WebDavStub();
    // The last page is so tall that, opened at its top, the one before is nearer the middle.
    exploded(stub, SERIES, 'Scans', { pages: 6, mokuro: false, last: [600, 4000] });
    const page = await connected(context, stub);
    await readInStrip(page, 'vertical', 'zoomOriginal');
    await pick(page, 'Scans');
    await expectPage(page, 0);
    const uuid = new URL(page.url()).hash.split('/').pop()!;
    await page.keyboard.press('End');
    await expectPage(page, 5);
    // The next opening lays the strip out with its size.
    const height = () =>
      page.evaluate(async () => {
        const { db } = await import('/src/lib/catalog/db.ts');
        return (await db.page_locations.toArray())[0]?.pages[5]?.height;
      });
    await expect.poll(height).toBe(4000);
    await openSeries(page, SERIES);

    // Another device has read on in what was uploaded since.
    for (let i = 6; i < 14; i++) stub.file(pagePath(SERIES, 'Scans', i), pageImage(i));
    await page.evaluate(async (id) => {
      const { VolumeData, volumesWithTrash } = await import('/src/lib/settings/volume-data.ts');
      const record = new VolumeData({ progress: 11, lastProgressUpdate: new Date().toISOString() });
      volumesWithTrash.update((all) => ({ ...all, [id]: record }));
      // A list of the folder this young would not be asked for again.
      const { db } = await import('/src/lib/catalog/db.ts');
      await db.page_locations.toCollection().modify({ listed_at: 0 });
    }, uuid);
    const elsewhere = await storedRecord(page, uuid);
    stub.listingDelays.set(folder('Scans'), 4000);
    await volumeLink(page, 'Scans').click();
    await expect(page.getByText('/ 6')).toBeVisible();
    await expectPage(page, 5);
    await page.waitForTimeout(1000);
    expect(await storedRecord(page, uuid)).toEqual(elsewhere);
    await expect(counter(page, 11, 14)).toBeVisible();
    await expectPage(page, 10);
    await page.waitForTimeout(500);
    expect(await storedRecord(page, uuid)).toEqual(elsewhere);
  });

  const UPRIGHT = { width: 390, height: 844 };
  const SIDEWAYS = { width: 844, height: 390 };
  for (const [what, size, last] of [
    ['upright', UPRIGHT, undefined],
    ['upright, a last page wider than two screens', UPRIGHT, [1800, 900]],
    ['on its side, three pages on screen', SIDEWAYS, undefined],
    ['on its side, a short last page', SIDEWAYS, [300, 900]],
    ['on its side, a last page wider than the screen', SIDEWAYS, [2100, 900]]
  ] as [string, { width: number; height: number }, [number, number] | undefined][]) {
    test(`horizontal, a phone ${what}: drawn to the end of the last page without a rest`, async ({
      context
    }) => {
      const stub = new WebDavStub();
      exploded(stub, SERIES, 'Vol 1', { pages: 7, last });
      const page = await connected(context, stub);
      await page.setViewportSize(size);
      await readInStrip(page, 'horizontal');
      await pick(page, 'Vol 1');
      await expectPage(page, 0);
      await page.waitForTimeout(500);
      const uuid = uuidOf(SERIES, 'Vol 1');
      expect((await storedRecord(page, uuid))?.completed ?? false).toBe(false);

      /** How far the last page goes on beyond the left edge of the window. */
      const beyond = () =>
        page.evaluate(() => {
          const pages = document.querySelectorAll('.scrollbar-hide > div > div > .relative');
          return -pages[pages.length - 1].getBoundingClientRect().left;
        });
      const y = size.height / 2;
      for (let far = await beyond(); far > 0; far -= size.width - 40) {
        await page.mouse.move(20, y);
        await page.mouse.down();
        await page.mouse.move(20 + Math.min(far, size.width - 40), y, { steps: 2 });
        await page.mouse.up();
      }
      expect(Math.abs(await beyond())).toBeLessThan(2);
      await expect
        .poll(() => storedRecord(page, uuid))
        .toMatchObject({ completed: true, completedAt: expect.any(String) });
      const record = await left(page, uuid);
      expect(record).toMatchObject({ completed: true });
      expect(record!.progress).toBeGreaterThanOrEqual(6);
      await expect(page.getByText('7 / 7')).toBeVisible();
    });
  }

  test.describe('horizontal, a phone: swiped to the end, the browser scrolling by itself', () => {
    test.use({ hasTouch: true });
    test.skip(({ browserName }) => browserName !== 'chromium', 'only Chromium takes real touches');

    for (const [what, size, last] of [
      ['upright', UPRIGHT, undefined],
      ['upright, a last page wider than two screens', UPRIGHT, [1800, 900]],
      ['on its side, a last page wider than the screen', SIDEWAYS, [2400, 900]]
    ] as [string, { width: number; height: number }, [number, number] | undefined][]) {
      for (const way of ['from a text box', 'with a rest on the way'] as const) {
        test(`${what}, ${way}`, async ({ context }) => {
          const stub = new WebDavStub();
          exploded(stub, SERIES, 'Vol 1', { pages: 8, last });
          const page = await connected(context, stub);
          await page.setViewportSize(size);
          await readInStrip(page, 'horizontal');
          await pick(page, 'Vol 1');
          await expectPage(page, 0);
          await page.waitForTimeout(500);
          const cdp = await context.newCDPSession(page);
          const touch = (type: string, x?: number, y?: number) =>
            cdp.send('Input.dispatchTouchEvent', {
              type: type as 'touchStart',
              touchPoints: x === undefined ? [] : [{ x, y: y! }]
            });
          /** The leftmost text box in the window, and how far the last page goes on beyond it. */
          const look = () =>
            page.evaluate(() => {
              const pages = document.querySelectorAll('.scrollbar-hide > div > div > .relative');
              const boxes = [...document.querySelectorAll('.textBox')]
                .map((box) => box.getBoundingClientRect())
                .filter((box) => box.left >= 0 && box.right < innerWidth - 40)
                .sort((a, b) => a.left - b.left);
              return {
                beyond: -pages[pages.length - 1].getBoundingClientRect().left,
                box: boxes[0] && { x: boxes[0].left + 5, y: boxes[0].top + 20 }
              };
            });
          for (let i = 0; i < 60; i++) {
            const { beyond, box } = await look();
            if (beyond <= 0) break;
            const from = way === 'from a text box' && box ? box : { x: 20, y: size.height - 20 };
            const to = size.width - 10;
            const middle = (from.x + to) / 2;
            await touch('touchStart', from.x, from.y);
            for (let x = from.x; x < middle; x += 30) await touch('touchMove', x, from.y);
            if (way === 'with a rest on the way') await page.waitForTimeout(250);
            for (let x = middle; x <= to; x += 30) await touch('touchMove', x, from.y);
            await touch('touchEnd');
            await page.waitForTimeout(400);
          }
          expect((await look()).beyond).toBeLessThanOrEqual(0);
          await expect
            .poll(() => storedRecord(page, uuidOf(SERIES, 'Vol 1')))
            .toMatchObject({ completed: true, progress: expect.any(Number) });
          expect(await storedProgress(page, uuidOf(SERIES, 'Vol 1'))).toBeGreaterThanOrEqual(7);
        });
      }
    }
  });

  for (const [mode, back] of [
    ['vertical', 'PageUp'],
    ['horizontal', 'ArrowRight']
  ] as const) {
    test(`${mode}: one page back from the end it stays finished`, async ({ context }) => {
      // Too narrow for two pages: with both on screen a step between them moves nothing.
      const page = await open(context, mode, 800);
      const uuid = uuidOf(SERIES, 'Vol 1');
      await page.keyboard.press('End');
      await expect
        .poll(() => storedRecord(page, uuid), { timeout: 15_000 })
        .toMatchObject({ progress: 7, completed: true });
      await page.keyboard.press(back);
      await expect.poll(() => storedProgress(page, uuid)).toBe(6);
      expect(await left(page, uuid)).toMatchObject({ progress: 6, completed: true });
    });
  }
});

test('a folder that grew: its real end, read on one device, stays read when another opens it', async ({
  context,
  browser,
  browserName
}) => {
  test.skip(browserName === 'webkit', 'has one stored profile: no second device');
  test.setTimeout(120_000);
  const stub = new WebDavStub();
  exploded(stub, SERIES, 'Scans', { pages: 10, mokuro: false });
  const phone = await connected(context, stub);
  const other = await browser.newContext();
  const tablet = await connected(other, stub);
  const sync = (page: Page) =>
    page.evaluate(async () => {
      const { unifiedCloudManager } = await import('/src/lib/util/sync/unified-cloud-manager.ts');
      await unifiedCloudManager.fetchAllCloudVolumes();
      return (await unifiedCloudManager.syncProgress({ silent: false })).succeeded;
    });

  await pick(phone, 'Scans');
  await expect(counter(phone, 1, 10)).toBeVisible();
  const uuid = new URL(phone.url()).hash.split('/').pop()!;
  await phone.keyboard.press('End');
  const part = await left(phone, uuid);
  expect(part).toMatchObject({ progress: 10, completed: true });
  expect(await sync(phone)).toBe(1);
  expect(await sync(tablet)).toBe(1);
  expect(await storedRecord(tablet, uuid)).toEqual(part);

  // The rest arrives, and the phone reads it. Nothing of that is uploaded yet.
  for (let i = 10; i < 14; i++) stub.file(pagePath(SERIES, 'Scans', i), pageImage(i));
  await context.route(`${SERVER}/**`, (route) =>
    route.request().method() === 'PUT' ? route.abort() : route.fallback()
  );
  const anew = (page: Page) =>
    page.evaluate(async () => {
      const { db } = await import('/src/lib/catalog/db.ts');
      await db.page_locations.toCollection().modify({ listed_at: 0 });
    });
  await anew(phone);
  await volumeLink(phone, 'Scans').click();
  await expect(counter(phone, 10, 14)).toBeVisible();
  await phone.keyboard.press('End');
  const whole = await left(phone, uuid);
  expect(whole).toMatchObject({ progress: 14, completed: true });
  expect(whole!.completedAt! > part!.completedAt!).toBe(true);

  await pick(tablet, 'Scans');
  await expect(counter(tablet, 10, 14)).toBeVisible();
  await tablet.keyboard.press('PageUp');
  await expect(counter(tablet, 9, 14)).toBeVisible();
  expect(await left(tablet, uuid)).toMatchObject({ progress: 9, completed: false });
  expect(await sync(tablet)).toBe(1);

  await context.unroute(`${SERVER}/**`);
  await context.route(`${SERVER}/**`, stub.handle);
  for (const page of [phone, tablet, phone, tablet]) expect(await sync(page)).toBe(1);
  for (const page of [phone, tablet]) {
    expect(await storedRecord(page, uuid)).toMatchObject({
      progress: 9,
      completed: true,
      completedAt: whole!.completedAt
    });
  }
  await other.close();
});

test('on a phone, the row of a volume with pages on this device keeps its buttons on screen', async ({
  context
}) => {
  const stub = new WebDavStub();
  exploded(stub, SERIES, 'Vol 1', { pages: PAGES });
  const page = await connected(context, stub);
  await page.setViewportSize({ width: 390, height: 800 });
  await page.evaluate(() => localStorage.setItem('series-view-mode', 'list'));
  await pick(page, 'Vol 1');
  await expectPage(page, 0);
  await openSeries(page, SERIES);
  const row = page.locator('[data-testid="kept-pages"]').locator('xpath=../..');
  await expect(row).toContainText('of 30 pages on this device');
  const buttons = await row
    .getByRole('button')
    .evaluateAll((all) => all.map((button) => button.getBoundingClientRect().right));
  expect(buttons.length).toBeGreaterThan(2);
  expect(Math.max(...buttons)).toBeLessThanOrEqual(390);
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
