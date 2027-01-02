import { test, expect, type Page } from '@playwright/test';
import { WebDavStub } from './helpers/webdav-stub';
import {
  PAGES,
  ROOT,
  SERIES_UUID,
  VOL,
  counter,
  device,
  installVolume,
  openVolume,
  positionsFile,
  progress,
  read,
  sync
} from './helpers/positions';

/**
 * #304 between devices: a finish and its date outlive the page turns of a
 * device that never heard of it, whichever file arrives first, and an un-read
 * is not undone by one. The devices (browser contexts) share an in-memory
 * WebDAV server.
 */

test.describe.configure({ timeout: 120_000 });

const VOLUME_DATA = `${ROOT}/volume-data.json`;
const LAST_YEAR = '2025-06-01T12:00:00.000Z';

interface Finish {
  progress: number;
  completed: boolean;
  completedAt: string | null;
}

async function record(page: Page): Promise<Finish | null> {
  return page.evaluate(async (VOL) => {
    const { volumesWithTrash } = await import('/src/lib/settings/volume-data.ts');
    let all: Record<string, { progress: number; completed: boolean; completedAt?: string }> = {};
    volumesWithTrash.subscribe((v) => (all = v))();
    const r = all[VOL];
    return r
      ? { progress: r.progress, completed: r.completed, completedAt: r.completedAt ?? null }
      : null;
  }, VOL);
}

function cloudRecord(stub: WebDavStub): Finish | null {
  const entry = stub.files.get(VOLUME_DATA);
  const r = entry && JSON.parse(entry.body.toString())[VOL];
  return r
    ? { progress: r.progress ?? 0, completed: !!r.completed, completedAt: r.completedAt ?? null }
    : null;
}

const volumeDataPuts = (stub: WebDavStub) =>
  stub.log.filter((l) => l.method === 'PUT' && l.path === VOLUME_DATA).length;

/** Every device and the file agree on `expected`, and nobody uploads it again. */
async function settlesOn(stub: WebDavStub, devices: Page[], expected: Finish) {
  for (const page of [...devices, ...devices]) await sync(page);
  for (const page of devices) expect(await record(page)).toEqual(expected);
  expect(cloudRecord(stub)).toEqual(expected);
  const puts = volumeDataPuts(stub);
  for (const page of devices) await sync(page);
  expect(volumeDataPuts(stub)).toBe(puts);
}

/** Every request of this device waits until the returned function is called. */
async function holdRequests(page: Page): Promise<() => void> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('http://stub.test/**', async (route) => {
    await gate;
    await route.fallback();
  });
  return release;
}

/** RTL: ArrowLeft is forward. */
async function turn(page: Page, key: 'ArrowLeft' | 'ArrowRight', to: number) {
  await page.keyboard.press(key);
  await expect(counter(page, to)).toBeVisible();
}

const toSeries = (page: Page) =>
  page.evaluate((uuid) => (window.location.hash = `#/series/${uuid}`), SERIES_UUID);

/** Read from p.48 to the end in the reader, and leave: the finish goes up. */
async function finishInReader(page: Page, stub: WebDavStub): Promise<string> {
  await read(page, [47, 48]);
  await openVolume(page);
  await expect(counter(page, 48)).toBeVisible({ timeout: 20000 });
  await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => (await record(page))?.completed).toBe(true);
  await toSeries(page);
  await sync(page);
  const { completed, completedAt } = cloudRecord(stub)!;
  expect(completed).toBe(true);
  expect(completedAt).toBeTruthy();
  await expect
    .poll(async () => positionsFile(stub)[VOL]?.[1] === (await progress(page)), { timeout: 15000 })
    .toBe(true);
  return completedAt!;
}

/** Both devices hold the volume, finished a year ago. */
async function bothFinishedLastYear(stub: WebDavStub, devices: Page[]) {
  for (const page of devices) await installVolume(page);
  await devices[0].evaluate(
    async ({ VOL, PAGES, at }) => {
      const { volumesWithTrash, VolumeData } = await import('/src/lib/settings/volume-data.ts');
      volumesWithTrash.set({
        [VOL]: new VolumeData({
          progress: PAGES,
          completed: true,
          completedAt: at,
          lastProgressUpdate: at,
          addedOn: at
        })
      });
    },
    { VOL, PAGES, at: LAST_YEAR }
  );
  for (const page of devices) await sync(page);
  for (const page of devices) {
    expect(await record(page)).toEqual({
      progress: PAGES,
      completed: true,
      completedAt: LAST_YEAR
    });
  }
}

/** Every volume of the series is finished, so the reader offers a re-read first. */
async function openFinished(page: Page) {
  await openVolume(page);
  await page.locator('dialog button', { hasText: 'Not now' }).click({ timeout: 20000 });
}

test('a new device that hears of the last page first keeps the finish', async ({ browser }) => {
  const stub = new WebDavStub();
  const phone = await device(browser, stub);
  await installVolume(phone);
  // The reader opened it here first, as it does for every volume.
  await phone.evaluate(async (VOL) => {
    const { initializeVolume } = await import('/src/lib/settings/volume-data.ts');
    initializeVolume(VOL);
  }, VOL);
  const completedAt = await finishInReader(phone, stub);
  const page = await progress(phone);

  // volume-data.json is slow: positions.json makes this device's record.
  stub.delays.set(VOLUME_DATA, 3000);
  const laptop = await device(browser, stub);
  await installVolume(laptop);
  const synced = sync(laptop);
  await expect.poll(() => record(laptop), { timeout: 15000 }).toMatchObject({ progress: page });
  expect((await record(laptop))?.completed).toBe(false);
  await synced;
  stub.delays.delete(VOLUME_DATA);

  await settlesOn(stub, [laptop, phone], { progress: page!, completed: true, completedAt });
});

test('a page turned on a device that missed the finish does not erase it', async ({ browser }) => {
  const stub = new WebDavStub();
  const phone = await device(browser, stub);
  const laptop = await device(browser, stub);
  await installVolume(phone);
  await installVolume(laptop);
  await read(phone, [38, 39, 40]);
  await sync(phone);
  await sync(laptop);
  expect(await progress(laptop)).toBe(40);

  const release = await holdRequests(laptop);
  const completedAt = await finishInReader(phone, stub);
  // No answer from the cloud: the laptop opens where it stopped, and reads on.
  await openVolume(laptop);
  await expect(counter(laptop, 40)).toBeVisible({ timeout: 20000 });
  await turn(laptop, 'ArrowLeft', 41);
  await toSeries(laptop);
  release();

  await settlesOn(stub, [laptop, phone], { progress: 41, completed: true, completedAt });
  await laptop.getByRole('button', { name: 'List' }).click();
  await expect(laptop.locator('[title="Mark as unread"]').first()).toBeVisible();
});

test('opening where another device looked back keeps the finish', async ({ browser }) => {
  const stub = new WebDavStub();
  const phone = await device(browser, stub);
  const laptop = await device(browser, stub);
  await bothFinishedLastYear(stub, [phone, laptop]);

  // The phone looks for a scene. Its first push makes the file, which the
  // laptop's next listing shows; then it goes on to p.44 and only pushes that.
  const pushed = (p: number) =>
    expect.poll(() => positionsFile(stub)[VOL]?.[1], { timeout: 15000 }).toBe(p);
  await openFinished(phone);
  await expect(counter(phone, PAGES)).toBeVisible({ timeout: 20000 });
  await turn(phone, 'ArrowRight', 49);
  await pushed(49);
  await sync(laptop);
  for (const p of [48, 47, 46, 45, 44]) await turn(phone, 'ArrowRight', p);
  await pushed(44);

  await openVolume(laptop);
  await expect(laptop.getByText(/Continued from .+, p\.44/)).toBeVisible({ timeout: 20000 });
  const expected = { progress: 44, completed: true, completedAt: LAST_YEAR };
  expect(await record(laptop)).toEqual(expected);
  // Still a finished series: the reader asks about a re-read.
  await laptop.locator('dialog button', { hasText: 'Not now' }).click({ timeout: 20000 });
  await expect(counter(laptop, 44)).toBeVisible();
  await toSeries(laptop);
  await toSeries(phone);
  await settlesOn(stub, [laptop, phone], expected);
});

test('marked unread, it stays so when a device that missed it turns a page last', async ({
  browser
}) => {
  const stub = new WebDavStub();
  const phone = await device(browser, stub);
  const laptop = await device(browser, stub);
  const tablet = await device(browser, stub);
  for (const page of [phone, laptop, tablet]) await installVolume(page);
  await read(phone, [38, 39, 40]);
  for (const page of [phone, laptop]) await sync(page);

  const release = await holdRequests(laptop);
  const completedAt = await finishInReader(phone, stub);
  await sync(tablet);
  expect(await record(tablet)).toMatchObject({ completed: true, completedAt });
  await phone.getByRole('button', { name: 'List' }).click();
  await phone.locator('[title="Mark as unread"]').first().click();
  await read(
    phone,
    Array.from({ length: 20 }, (_, i) => i + 1)
  );
  await sync(phone);

  // The laptop knows of neither, and the tablet still holds the finish.
  await openVolume(laptop);
  await expect(counter(laptop, 40)).toBeVisible({ timeout: 20000 });
  await turn(laptop, 'ArrowLeft', 41);
  await toSeries(laptop);
  release();

  await settlesOn(stub, [laptop, tablet, phone], {
    progress: 41,
    completed: false,
    completedAt: null
  });
});
