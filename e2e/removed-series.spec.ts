import { test, expect, type Page } from '@playwright/test';
import { device, ROOT } from './helpers/positions';
import { WebDavStub } from './helpers/webdav-stub';

/**
 * A series deleted from the device and the cloud leaves nothing
 * behind: the cards are drawn from a listing a moment old, and a
 * cover looked up for one of them must not make a new, empty volume.
 */

const SERIES = { title: 'Series A', uuid: 'e2e-gone-a', volumes: ['Vol 1', 'Vol 2'] };

async function install(page: Page, stub: WebDavStub) {
  for (const v of SERIES.volumes)
    for (const [ext, body] of [
      ['cbz', 'archive'],
      ['webp', 'cover']
    ])
      stub.file(`${ROOT}/${SERIES.title}/${v}.${ext}`, Buffer.from(body), new Date().toUTCString());
  await page.evaluate(async (s) => {
    const { db } = await import('/src/lib/catalog/db.ts');
    await db.open();
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 300;
    canvas.getContext('2d')!.fillRect(0, 0, 200, 300);
    const blob: Blob = await new Promise((r) => canvas.toBlob((b) => r(b!), 'image/png'));
    for (const v of s.volumes) {
      const volume_uuid = `${s.uuid}-${v.replace(' ', '-')}`;
      await db.volumes.put({
        volume_uuid,
        series_uuid: s.uuid,
        series_title: s.title,
        volume_title: v,
        mokuro_version: '',
        page_count: 1,
        character_count: 0,
        page_char_counts: [0],
        thumbnail: new File([blob], 'thumb.png', { type: 'image/png' })
      });
      await db.volume_files.put({ volume_uuid, files: { '1.png': new File([blob], '1.png') } });
    }
    const { unifiedCloudManager } = await import('/src/lib/util/sync/unified-cloud-manager.ts');
    await unifiedCloudManager.fetchAllCloudVolumes();
  }, SERIES);
}

const rows = (page: Page) =>
  page.evaluate(async () => {
    const { db } = await import('/src/lib/catalog/db.ts');
    return (await db.volumes.toArray()).map((v) => `${v.series_title}/${v.volume_title}`).sort();
  });

test('a series deleted here and in the cloud stays away', async ({ browser }) => {
  const stub = new WebDavStub();
  const page = await device(browser, stub);
  await install(page, stub);
  await page.evaluate((uuid) => (window.location.hash = `#/series/${uuid}`), SERIES.uuid);

  await page.getByRole('button', { name: 'Remove manga' }).click();
  const popup = page.getByTestId('confirmation-popup');
  await popup.getByLabel(/^Also delete from /).check();
  await popup.getByLabel(/^Also forget stats/).check();
  await popup.getByRole('button', { name: 'Yes', exact: true }).click();
  await expect.poll(() => [...stub.files.keys()].filter((p) => p.endsWith('.cbz'))).toEqual([]);

  // Past every delay between the listing, the cards and their covers.
  await page.waitForTimeout(2500);
  expect(await rows(page)).toEqual([]);
});
