import { test, expect, type Page } from '@playwright/test';
import { gotoApp } from './helpers/app';
import { breakCanvasReadback } from './helpers/broken-readback';
import {
  ankiCropFlow,
  coverCropFlow,
  coverCropGesturesFlow,
  enableAnkiCapture,
  recordCanvasBlobs,
  stubAnkiConnect
} from './helpers/crop-flows';
import { importVolume } from './helpers/import-volume';
import { writeSyntheticVolume } from './helpers/synthetic-volume';

/**
 * #422: a browser that reads an accelerated canvas back as zeros made every
 * cover black. Every image the app cuts on a page canvas goes the same way: the
 * cover crops and the Anki card's picture, whose flows check the pixels.
 */

/** The stored cover's middle pixel, decoded outside the page's (faulty) canvases. */
async function coverPixel(page: Page, uuid: string): Promise<number[] | null> {
  return page.evaluate(async (uuid) => {
    const row = await new Promise<{ thumbnail?: Blob } | undefined>((resolve, reject) => {
      const open = indexedDB.open('mokuro_v3');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const get = open.result.transaction('volumes').objectStore('volumes').get(uuid);
        get.onsuccess = () => resolve(get.result);
        get.onerror = () => reject(get.error);
      };
    });
    if (!row?.thumbnail) return null;
    const bitmap = await createImageBitmap(row.thumbnail);
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
    context.drawImage(bitmap, 0, 0);
    return [...context.getImageData(bitmap.width >> 1, bitmap.height >> 1, 1, 1).data];
  }, uuid);
}

test('an import makes a real cover where accelerated canvases read back as zeros', async ({
  page
}) => {
  const volume = writeSyntheticVolume('Readback', 3, [200, 60, 30]);
  await breakCanvasReadback(page);
  await gotoApp(page);
  await importVolume(page, volume);

  await expect.poll(() => coverPixel(page, volume.volumeUuid)).not.toBeNull();
  const [r, g, b, a] = (await coverPixel(page, volume.volumeUuid))!;
  expect(a).toBe(255);
  // Lossy WebP: close, not equal.
  expect(Math.abs(r - 200)).toBeLessThan(12);
  expect(Math.abs(g - 60)).toBeLessThan(12);
  expect(Math.abs(b - 30)).toBeLessThan(12);
});

// What `image-crop.spec.ts` uses: every output pixel says where it came from.
const pageSize = { width: 1200, height: 900, gradient: true };

test('a cropped cover, turned or not, is cut from the page there', async ({ page }) => {
  test.setTimeout(180_000);
  const volume = writeSyntheticVolume('ReadbackCrop', 2, [0, 0, 128], pageSize);
  await breakCanvasReadback(page);
  await recordCanvasBlobs(page);
  await gotoApp(page);
  await importVolume(page, volume);
  await coverCropFlow(page, volume);
});

test('a cover cropped from two appended pages shows both there', async ({ page }) => {
  test.setTimeout(180_000);
  const volume = writeSyntheticVolume('ReadbackAppend', 2, [0, 0, 128], pageSize);
  await breakCanvasReadback(page);
  await recordCanvasBlobs(page);
  await gotoApp(page);
  await importVolume(page, volume);
  await coverCropGesturesFlow(page, volume);
});

test('an Anki card gets its picture there', async ({ page }) => {
  test.setTimeout(180_000);
  const volume = writeSyntheticVolume('ReadbackAnki', 2, [0, 0, 128], pageSize);
  const stub = await stubAnkiConnect(page);
  await breakCanvasReadback(page);
  await gotoApp(page);
  await enableAnkiCapture(page);
  await gotoApp(page);
  await importVolume(page, volume);
  await ankiCropFlow(page, volume, stub);
});
