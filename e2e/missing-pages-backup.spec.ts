import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { gotoApp } from './helpers/app';
import { importVolume } from './helpers/import-volume';
import { writeSyntheticVolume, type SyntheticVolume } from './helpers/synthetic-volume';
import { WebDavStub } from './helpers/webdav-stub';

/**
 * A copy with missing pages never replaces the archive in the cloud, which may be the
 * whole one, also when this device does not know of that archive yet.
 */

const SERVER = 'http://stub.test';
let volume: SyntheticVolume;
test.beforeEach(() => void (volume = writeSyntheticVolume('Holes', 3)));
test.afterEach(() => rmSync(volume.dir, { recursive: true, force: true }));

test('Backup of a copy with missing pages leaves the archive another device put there', async ({
  page
}) => {
  const stub = new WebDavStub();
  await page.route(`${SERVER}/**`, stub.handle);
  await gotoApp(page);
  await importVolume(page, volume);
  // As an import saves a volume whose archive did not have them all.
  await page.evaluate(async (uuid) => {
    const { db } = await import('/src/lib/catalog/db.ts');
    await db.volumes.update(uuid, { missing_pages: 1, missing_page_paths: ['002.png'] });
  }, volume.volumeUuid);

  await page.locator('nav button[title$="Not connected"]').click();
  await page.getByRole('button', { name: /WebDAV/ }).click();
  await page.getByPlaceholder(/^Server URL/).fill(SERVER);
  await page.getByPlaceholder(/^Username/).fill('reader');
  await page.getByPlaceholder('Password or App Token').fill('not-a-secret');
  await page.getByRole('button', { name: 'Connect to WebDAV' }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });

  await page.evaluate((title) => (location.hash = `#/series/${title}`), volume.seriesTitle);
  const toggle = page.getByRole('button', { name: /^(List|Grid)$/ });
  await expect(toggle).toBeVisible({ timeout: 20_000 });
  if ((await toggle.innerText()).trim() === 'List') await toggle.click();
  const backup = page.locator('button[title="Backup to WebDAV"]');
  await expect(backup).toBeVisible({ timeout: 20_000 });

  // Another device's backup arrives; the listing here is from before.
  const path = `/mokuro-reader/${volume.seriesTitle}/${volume.seriesTitle} 01.cbz`;
  const whole = Buffer.from('the whole archive');
  stub.file(path, whole, new Date().toUTCString());
  await backup.click();

  // The card shows it as backed up, and it can be deleted like any other.
  await expect(page.locator('button[title="Delete from WebDAV"]')).toBeVisible({
    timeout: 60_000
  });
  expect(stub.files.get(path)?.body).toEqual(whole);
  expect(stub.log.filter((l) => l.path === path && /PUT|DELETE/.test(l.method))).toEqual([]);
});
