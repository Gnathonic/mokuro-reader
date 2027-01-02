import { readFileSync, rmSync } from 'node:fs';
import { test, expect, type Page } from '@playwright/test';
import { blankCoverBytes } from '../src/lib/catalog/__fixtures__/blank-covers';
import { gotoApp, waitForBoot } from './helpers/app';
import { importVolume } from './helpers/import-volume';
import { writeSyntheticVolume, type SyntheticVolume } from './helpers/synthetic-volume';
import { WebDavStub } from './helpers/webdav-stub';

/**
 * A blank cover already stored, or already in the cloud, is replaced (#422), against the
 * real app and a plain WebDAV server. The blank cover is the 268-byte file a browser that
 * reads canvases back as zero made of any page: every colour check here fails on it, since
 * it draws nothing at all.
 */

const SERVER = 'http://stub.test';
const ROOT = '/mokuro-reader';
const blank = Buffer.from(blankCoverBytes());

/** The colour in the middle of an image, `[r, g, b, a]`, as this browser decodes it. */
async function colourOf(page: Page, image: Buffer | null | undefined): Promise<number[] | null> {
  if (!image) return null;
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes]));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d')!;
    context.drawImage(bitmap, 0, 0);
    return [...context.getImageData(bitmap.width >> 1, bitmap.height >> 1, 1, 1).data];
  }, image.toString('base64'));
}

/** The middle of a `gradient` page, `[127, 127, 0]`. (A flat page's cover is as small as a blank one.) */
const isPage = (colour: number[] | null) =>
  !!colour && [127, 127, 0, 255].every((value, i) => Math.abs(value - colour[i]) < 25);

/** The cover the volume's row holds. */
async function storedCover(page: Page, uuid: string): Promise<Buffer | null> {
  const base64 = await page.evaluate(async (uuid) => {
    const { db } = await import('/src/lib/catalog/db.ts');
    const cover = (await db.volumes.get(uuid))?.thumbnail;
    if (!cover) return null;
    return btoa(String.fromCharCode(...new Uint8Array(await cover.arrayBuffer())));
  }, uuid);
  return base64 === null ? null : Buffer.from(base64, 'base64');
}

/** Leave the row as the fault left it. */
async function storeBlankCover(page: Page, uuid: string) {
  await page.evaluate(
    async ({ uuid, bytes }) => {
      const { db } = await import('/src/lib/catalog/db.ts');
      const thumbnail = new File([new Uint8Array(bytes)], 'cover.webp', { type: 'image/webp' });
      await db.volumes.update(uuid, { thumbnail, thumbnail_width: 246, thumbnail_height: 350 });
    },
    { uuid, bytes: [...blank] }
  );
}

/** How many pixels on screen are of the pages' yellows, a colour the catalog does not use. */
async function pageColoursOnScreen(page: Page): Promise<number> {
  const shot = (await page.screenshot()).toString('base64');
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes]));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d')!;
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 90 && data[i + 1] > 90 && data[i + 2] < 45) count++;
    }
    return count;
  }, shot);
}

async function signIn(page: Page) {
  await page.evaluate(async (serverUrl) => {
    const { providerManager } = await import('/src/lib/util/sync/provider-manager.ts');
    const provider = await providerManager.getOrLoadProvider('webdav');
    await provider.login({ serverUrl, username: '', password: '' });
    await providerManager.setCurrentProvider(provider);
  }, SERVER);
}

async function list(page: Page) {
  await page.evaluate(async () => {
    const { unifiedCloudManager } = await import('/src/lib/util/sync/unified-cloud-manager.ts');
    await unifiedCloudManager.fetchAllCloudVolumes();
  });
}

/** Put the volume on the server with a blank cover; `folder` as the server spells it. */
function backUp(stub: WebDavStub, volume: SyntheticVolume, folder = volume.seriesTitle) {
  const stem = `${ROOT}/${folder}/${folder} 01`;
  const at = new Date(Date.now() - 86_400_000).toUTCString();
  stub.file(`${stem}.cbz`, readFileSync(volume.cbz), at);
  stub.file(`${stem}.mokuro`, readFileSync(volume.mokuro), at);
  stub.file(`${stem}.webp`, blank, at);
  return `${stem}.webp`;
}

const coversOn = (stub: WebDavStub) =>
  [...stub.files.keys()].filter((path) => path.endsWith('.webp'));

let volume: SyntheticVolume;
let stub: WebDavStub;

test.beforeEach(async ({ context }) => {
  volume = writeSyntheticVolume('Blank Tests', 3, [0, 0, 0], { gradient: true });
  stub = new WebDavStub();
  await context.route(`${SERVER}/**`, stub.handle);
});
test.afterEach(() => rmSync(volume.dir, { recursive: true, force: true }));

test('a stored blank cover is rebuilt from the pages, then replaces the one in the cloud', async ({
  page
}) => {
  await gotoApp(page);
  await importVolume(page, volume);
  const cover = backUp(stub, volume);
  await storeBlankCover(page, volume.volumeUuid);
  await signIn(page);

  await page.reload();
  await waitForBoot(page);

  await expect
    .poll(async () => isPage(await colourOf(page, await storedCover(page, volume.volumeUuid))), {
      timeout: 20_000,
      message: 'the stored cover was never rebuilt'
    })
    .toBe(true);
  // What the catalog draws, without another reload.
  await expect
    .poll(() => pageColoursOnScreen(page), { message: 'the catalog still shows no cover' })
    .toBeGreaterThan(10_000);

  await expect
    .poll(async () => isPage(await colourOf(page, stub.files.get(cover)?.body)), {
      timeout: 20_000,
      message: 'the cover in the cloud was never replaced'
    })
    .toBe(true);
  expect(coversOn(stub)).toEqual([cover]);

  // Done once: the next load finds nothing to do.
  const before = stub.log.length;
  await page.reload();
  await waitForBoot(page);
  await list(page);
  await page.waitForTimeout(3000);
  expect(stub.log.slice(before).filter((entry) => entry.path === cover)).toEqual([]);
});

test('a volume downloaded with a blank cover beside it gets one from its pages', async ({
  page
}) => {
  const cover = backUp(stub, volume);
  await gotoApp(page);
  await signIn(page);
  await list(page);
  await page.evaluate(async (path) => {
    const { unifiedCloudManager } = await import('/src/lib/util/sync/unified-cloud-manager.ts');
    const { queueVolumesFromCloudFiles } = await import('/src/lib/util/download-queue.ts');
    const files = unifiedCloudManager.getAllCloudVolumes() as { path: string }[];
    queueVolumesFromCloudFiles([files.find((file) => file.path === path) as never]);
  }, 'Blank Tests/Blank Tests 01.cbz');

  await expect
    .poll(async () => isPage(await colourOf(page, await storedCover(page, volume.volumeUuid))), {
      timeout: 30_000,
      message: 'the downloaded volume kept the blank cover'
    })
    .toBe(true);
  // The device that has the pages now repairs the cloud's copy for the others.
  await expect
    .poll(async () => isPage(await colourOf(page, stub.files.get(cover)?.body)), {
      timeout: 20_000
    })
    .toBe(true);
});

test('a volume imported by link keeps the cover made from its pages', async ({ page }) => {
  backUp(stub, volume);
  const archive = `${SERVER}${ROOT}/Blank Tests/Blank Tests 01.cbz`;
  await page.goto(`/#/upload?cbz=${encodeURIComponent(archive)}`);
  await expect(page.getByTestId('confirmation-source')).toBeVisible({ timeout: 30_000 });
  const asked = page.waitForResponse((response) => response.url().endsWith('01.webp'));
  await page.getByRole('dialog').locator('button').first().click();
  await asked;

  await expect(page.getByText('Imported Blank Tests 01')).toBeVisible({ timeout: 30_000 });
  // The link's own cover is applied after the volume is saved.
  await page.waitForTimeout(1500);
  expect(isPage(await colourOf(page, await storedCover(page, volume.volumeUuid)))).toBe(true);
});

test('resetting a cover uploads it beside the archive, however the cloud spells the folder', async ({
  page
}) => {
  await gotoApp(page);
  await importVolume(page, volume);
  const cover = backUp(stub, volume, 'blank tests');
  await signIn(page);
  await list(page);
  await page.evaluate(async (uuid) => {
    const { promptVolumeEditor } = await import('/src/lib/util/modals.ts');
    promptVolumeEditor(uuid);
  }, volume.volumeUuid);
  await page.getByRole('button', { name: 'Reset', exact: true }).click();

  await expect
    .poll(() => stub.log.filter((l) => l.method === 'PUT' && l.path.endsWith('.webp')).length, {
      timeout: 20_000
    })
    .toBeGreaterThan(0);
  await page.waitForTimeout(1000);
  expect(coversOn(stub)).toEqual([cover]);
  expect(isPage(await colourOf(page, stub.files.get(cover)?.body))).toBe(true);
});
