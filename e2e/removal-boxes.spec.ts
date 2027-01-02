import { test, expect, type Page } from '@playwright/test';
import { device, ROOT } from './helpers/positions';
import { WebDavStub } from './helpers/webdav-stub';

/**
 * The boxes in the removal dialogs start empty every time: a tick for one volume
 * must not take the cloud copy, or the stats, of the next one along.
 */

const SERIES = [
  { title: 'Series A', uuid: 'e2e-box-a', volumes: ['Vol 1', 'Vol 2'] },
  { title: 'Series B', uuid: 'e2e-box-b', volumes: ['Vol 1'] }
];
const archive = (series: string, volume: string) => `${ROOT}/${series}/${volume}.cbz`;

/** Every volume on the device, and its archive in the cloud. */
async function install(page: Page, stub: WebDavStub) {
  for (const s of SERIES)
    for (const v of s.volumes)
      stub.file(archive(s.title, v), Buffer.from('archive'), new Date().toUTCString());
  await page.evaluate(async (SERIES) => {
    const { db } = await import('/src/lib/catalog/db.ts');
    await db.open();
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 300;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#7aa6c2';
    context.fillRect(0, 0, 200, 300);
    const blob: Blob = await new Promise((r) => canvas.toBlob((b) => r(b!), 'image/png'));
    const page = { version: '0.2.1', img_width: 200, img_height: 300, img_path: '1.png' };
    for (const s of SERIES)
      for (const v of s.volumes) {
        const volume_uuid = `${s.uuid}-${v.replace(' ', '-')}`;
        await db.volumes.put({
          volume_uuid,
          series_uuid: s.uuid,
          series_title: s.title,
          volume_title: v,
          mokuro_version: '0.2.1',
          page_count: 1,
          character_count: 0,
          page_char_counts: [0],
          thumbnail: new File([blob], 'thumb.png', { type: 'image/png' })
        });
        await db.volume_ocr.put({ volume_uuid, pages: [{ ...page, blocks: [] }] });
        await db.volume_files.put({ volume_uuid, files: { '1.png': new File([blob], '1.png') } });
      }
    const { unifiedCloudManager } = await import('/src/lib/util/sync/unified-cloud-manager.ts');
    await unifiedCloudManager.fetchAllCloudVolumes();
  }, SERIES);
}

async function openSeries(page: Page, uuid: string) {
  await page.evaluate((uuid) => (window.location.hash = `#/series/${uuid}`), uuid);
  // The page before it has a "Remove manga" of its own.
  const { title } = SERIES.find((s) => s.uuid === uuid)!;
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
}

/** Delete on the volume's card, as a hover and the Delete key do. */
async function askToRemove(page: Page, volume: string) {
  await page.getByText(volume, { exact: true }).first().hover();
  await page.keyboard.press('Delete');
  await expect(popup(page)).toContainText(`Remove ${volume} from this device?`);
}

const popup = (page: Page) => page.getByTestId('confirmation-popup');
const cloudBox = (page: Page) => popup(page).getByLabel(/^Also delete from /);
const statsBox = (page: Page) => popup(page).getByLabel(/^Also forget stats/);
const yes = (page: Page) => popup(page).getByRole('button', { name: 'Yes', exact: true }).click();

const pagesOnDevice = (page: Page, uuid: string) =>
  page.evaluate(async (uuid) => {
    const { db } = await import('/src/lib/catalog/db.ts');
    return (await db.volume_files.get(uuid)) !== undefined;
  }, uuid);

test('ticked boxes do not tick the next ones', async ({ browser }) => {
  const stub = new WebDavStub();
  const page = await device(browser, stub);
  await install(page, stub);
  await openSeries(page, 'e2e-box-a');

  // Asked for: the cloud copy goes too.
  await askToRemove(page, 'Vol 1');
  await expect(cloudBox(page)).not.toBeChecked();
  await expect(statsBox(page)).not.toBeChecked();
  await cloudBox(page).check();
  await statsBox(page).check();
  await yes(page);
  await expect.poll(() => stub.files.has(archive('Series A', 'Vol 1'))).toBe(false);

  // The next volume: removed from the device, kept in the cloud.
  await openSeries(page, 'e2e-box-a');
  await askToRemove(page, 'Vol 2');
  await expect(cloudBox(page)).not.toBeChecked();
  await expect(statsBox(page)).not.toBeChecked();
  await yes(page);
  await expect.poll(() => pagesOnDevice(page, 'e2e-box-a-Vol-2')).toBe(false);

  // And a whole series.
  await openSeries(page, 'e2e-box-b');
  await page.getByRole('button', { name: 'Remove manga' }).click();
  await expect(popup(page)).toContainText('Remove this manga from this device?');
  await expect(cloudBox(page)).not.toBeChecked();
  await expect(statsBox(page)).not.toBeChecked();
  await yes(page);
  await expect.poll(() => pagesOnDevice(page, 'e2e-box-b-Vol-1')).toBe(false);

  // Kept: the rows of the two that were only removed, not the one to forget.
  const rows = await page.evaluate(async () => {
    const { db } = await import('/src/lib/catalog/db.ts');
    return (await db.volumes.toCollection().primaryKeys()).sort();
  });
  expect(rows).toEqual(['e2e-box-a-Vol-2', 'e2e-box-b-Vol-1']);
  expect(stub.files.has(archive('Series A', 'Vol 2'))).toBe(true);
  expect(stub.files.has(archive('Series B', 'Vol 1'))).toBe(true);
  expect(stub.log.filter((l) => l.method === 'DELETE' && l.path.endsWith('.cbz'))).toHaveLength(1);
});

test('a "yes" an older version saved ticks nothing', async ({ browser }) => {
  const stub = new WebDavStub();
  const page = await device(browser, stub);
  await page.evaluate(() => {
    localStorage.setItem('deleteCloudPreference', 'true');
    localStorage.setItem('forgetVolumePreference', 'true');
  });
  await install(page, stub);

  await openSeries(page, 'e2e-box-a');
  await askToRemove(page, 'Vol 1');
  await expect(cloudBox(page)).not.toBeChecked();
  await expect(statsBox(page)).not.toBeChecked();
  await popup(page).getByRole('button', { name: 'No', exact: true }).click();

  await openSeries(page, 'e2e-box-b');
  await page.getByRole('button', { name: 'Remove manga' }).click();
  await expect(cloudBox(page)).not.toBeChecked();
  await expect(statsBox(page)).not.toBeChecked();
});

test('a removal that ends later does not take the reader off the page they went to', async ({
  browser
}) => {
  const stub = new WebDavStub();
  const page = await device(browser, stub);
  await install(page, stub);

  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let asked = 0;
  await page.route('**/*.cbz', async (route) => {
    if (route.request().method() === 'DELETE') {
      asked++;
      await held;
    }
    await route.fallback();
  });

  // The only volume of its series: staying there would end in the catalog.
  await openSeries(page, 'e2e-box-b');
  await askToRemove(page, 'Vol 1');
  await cloudBox(page).check();
  await statsBox(page).check();
  await yes(page);
  await expect.poll(() => asked).toBe(1);

  await openSeries(page, 'e2e-box-a');
  release();
  await expect.poll(() => pagesOnDevice(page, 'e2e-box-b-Vol-1')).toBe(false);
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => window.location.hash)).toBe('#/series/e2e-box-a');
});
