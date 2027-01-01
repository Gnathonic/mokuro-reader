import { expect, expectStored, fixture, launchImportApp, test } from './support/app';
import { copyFixture, type FixtureSpec } from './support/volumes';

/**
 * An import COPIES. Once it reports a volume saved, the picked file can be
 * deleted, moved or changed and the library still holds every page.
 *
 * This is the trap of any import that avoids copying page bytes through
 * memory: a stored File that still points at the user's archive reads fine
 * until the archive is gone — on the device, a week later. So: import, delete
 * the source, reload, and read every page back.
 */

const CASES: FixtureSpec[] = [
  { name: 'gone-embedded-store', shape: 'embedded', method: 'store' },
  { name: 'gone-embedded-deflate', shape: 'embedded', method: 'deflate' },
  { name: 'gone-sidecar-store', shape: 'sidecar', method: 'store' },
  { name: 'gone-image-only-store', shape: 'image-only', method: 'store' },
  { name: 'gone-nested-store', shape: 'nested', method: 'store', count: 2 },
  { name: 'gone-folder', shape: 'folder' }
];

for (const spec of CASES) {
  test(`the library keeps its pages when the source is deleted: ${spec.name}`, async ({
    app
  }, testInfo) => {
    test.skip(
      spec.shape === 'folder' && app.platform.kind === 'android',
      'a phone cannot pick a folder'
    );
    const dir = testInfo.outputPath('picked');
    const built = copyFixture(await fixture(spec), dir);
    await app.import(built);
    await app.deleteSources(built);
    await app.reload();
    expectStored(await app.stored(), built.volumes);
  });
}

/**
 * The same in an incognito window. Chromium keeps a stored file-backed Blob as a
 * reference there, not a copy: an import that trusted the engine alone lost a
 * downloaded volume's pages the moment its scratch file was released, and a
 * picked archive's once the archive was gone. WebKit's private windows refuse to
 * store a Blob in IndexedDB at all.
 */
for (const spec of CASES.filter((c) => c.shape !== 'nested')) {
  test(`the library keeps its pages when the source is deleted, in an incognito window: ${spec.name}`, async ({
    browserName,
    baseURL
  }, testInfo) => {
    test.skip(browserName === 'webkit', 'a WebKit private window stores no Blob in IndexedDB');
    test.skip(!!process.env.IMPORT_ANDROID_SERIAL, 'desktop only');
    const app = await launchImportApp(browserName, testInfo.outputPath('profile'), baseURL!, {
      incognito: true
    });
    try {
      const built = copyFixture(await fixture(spec), testInfo.outputPath('picked'));
      await app.import(built);
      await app.deleteSources(built);
      await app.reload();
      expectStored(await app.stored(), built.volumes);
    } finally {
      await app.close();
    }
  });
}

/**
 * Editing a volume writes its whole row again, cover included. WebKit deletes the
 * file of the cover it replaces while the new one still reads from it, so after one
 * edit the cover was gone until the browser was quit, and every further edit of the
 * volume failed (`catalog/owned-cover.ts`).
 */
test('a volume can be edited again and again, and keeps its cover', async ({ app }) => {
  test.skip(!app.platform.restart, 'needs a browser this process started');
  await app.import(await fixture({ name: 'edited', shape: 'embedded' }));
  // Another day: the cover comes from the disk, not from the import's memory.
  await app.restart();
  const [imported] = await app.stored();
  expect(imported.coverSha256, 'the import stored a cover').toMatch(/^[0-9a-f]{64}$/);

  await app.page.locator('a[href*="#/series/"]').first().click();
  await app.page.getByRole('button', { name: 'List' }).click();
  for (const title of ['Edited once', 'Edited twice', 'Edited three times']) {
    await app.page.locator('[title="Edit volume"]').first().click();
    await app.page.locator('#volume-title').fill(title);
    await app.page.locator('dialog button', { hasText: /^\s*Save\s*$/ }).click();
    await expect
      .poll(async () => (await app.stored())[0].volumeTitle, { message: 'the edit is stored' })
      .toBe(title);
    expect((await app.stored())[0].coverSha256, `the cover after '${title}'`).toBe(
      imported.coverSha256
    );
    await expect(app.page.locator('#volume-title')).toHaveCount(0);
  }

  await app.restart();
  const [edited] = await app.stored();
  expect(edited).toEqual({ ...imported, volumeTitle: 'Edited three times' });
});
