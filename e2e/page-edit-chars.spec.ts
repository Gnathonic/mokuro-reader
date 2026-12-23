import { test, expect, type Page } from '@playwright/test';
import { gotoApp } from './helpers/app';

/**
 * #224: the volume editor's page field after "Mark as read" / "Mark as unread".
 * Marking moves the position, never what was read, so putting the page back
 * must not count reading twice, nor wipe it — while a page edited straight
 * after reading, and "Reset All", still correct the characters read. All
 * through the real reader, series page buttons and volume editor.
 */

const SERIES_UUID = 'e2e-page-edit-series';
const VOL = 'e2e-page-edit-volume';
/** Uneven on purpose: 20% of the pages hold far more than 20% of the text. */
const PAGE_CHARS = [30, 30, 5, 5, 5, 5, 5, 5, 5, 5];
const READ = 60; // pages 1 and 2
const TOTAL = 100;

async function installVolume(page: Page) {
  await page.evaluate(
    async ({ SERIES_UUID, VOL, PAGE_CHARS, TOTAL }) => {
      const { db } = await import('/src/lib/catalog/db.ts');
      await db.open();
      const canvas = document.createElement('canvas');
      canvas.width = 200;
      canvas.height = 300;
      canvas.getContext('2d')!.fillRect(0, 0, 200, 300);
      const blob: Blob = await new Promise((r) => canvas.toBlob((b) => r(b!), 'image/png'));
      const pages = PAGE_CHARS.map((chars, i) => ({
        version: '0.2.1',
        img_width: 200,
        img_height: 300,
        img_path: `${String(i + 1).padStart(3, '0')}.png`,
        blocks: [
          { box: [20, 20, 60, 280], vertical: true, font_size: 8, lines: ['あ'.repeat(chars)] }
        ]
      }));
      const files: Record<string, File> = {};
      for (const p of pages)
        files[p.img_path] = new File([blob], p.img_path, { type: 'image/png' });
      let sum = 0;
      await db.volumes.put({
        volume_uuid: VOL,
        series_uuid: SERIES_UUID,
        series_title: 'Page Edit Series',
        volume_title: 'Vol 1',
        mokuro_version: '0.2.1',
        page_count: pages.length,
        character_count: TOTAL,
        page_char_counts: PAGE_CHARS.map((chars) => (sum += chars)),
        thumbnail: new File([blob], 'thumb.png', { type: 'image/png' }),
        thumbnail_width: 200,
        thumbnail_height: 300
      });
      await db.volume_ocr.put({ volume_uuid: VOL, pages });
      await db.volume_files.put({ volume_uuid: VOL, files });
      const { updateSetting } = await import('/src/lib/settings/index.ts');
      updateSetting('continuousScroll', false);
      updateSetting('singlePageView', 'single');
    },
    { SERIES_UUID, VOL, PAGE_CHARS, TOTAL }
  );
}

/** The characters read the stats show, the position, and the edits history holds. */
async function state(page: Page) {
  return page.evaluate(async (VOL) => {
    const stats = await import('/src/lib/reading-history/stats-store.ts');
    const { volumesWithTrash } = await import('/src/lib/settings/volume-data.ts');
    const { historyDb } = await import('/src/lib/reading-history/history-db.ts');
    const events = await historyDb().reading_events.where('volume').equals(VOL).toArray();
    stats.flushReadingStats();
    let counted: Parameters<typeof stats.figuresFor>[0] | undefined;
    stats.readingStats.subscribe((s) => (counted = s))();
    let records: Record<string, { progress: number; completed: boolean }> = {};
    volumesWithTrash.subscribe((v) => (records = v as never))();
    return {
      charsRead: stats.figuresFor(counted!, VOL, records[VOL] as never).chars,
      progress: records[VOL]?.progress,
      completed: records[VOL]?.completed,
      edits: events.flatMap((e) => (e.kind === 'adjust' ? [e.chars_delta] : []))
    };
  }, VOL);
}

/** Read pages 1 and 2 of 10 in the reader, then go to the series page. */
async function readTwoPages(page: Page) {
  await gotoApp(page);
  await installVolume(page);
  await page.evaluate((hash) => (window.location.hash = hash), `#/reader/${SERIES_UUID}/${VOL}`);
  await expect(page.locator('[data-page-index="0"]')).toBeVisible({ timeout: 45000 });
  await page.waitForTimeout(3000);
  await page.keyboard.press('ArrowLeft');
  await page.waitForTimeout(3000);
  await page.evaluate((uuid) => (window.location.hash = `#/series/${uuid}`), SERIES_UUID);
  await page.getByRole('button', { name: 'List' }).click();
  await expect
    .poll(() => state(page), { timeout: 15000 })
    .toEqual({ charsRead: READ, progress: 2, completed: false, edits: [] });
}

async function mark(page: Page, as: 'read' | 'unread') {
  await page.locator(`[title="Mark as ${as}"]`).first().click();
  await expect(
    page.locator(`[title="Mark as ${as === 'read' ? 'unread' : 'read'}"]`).first()
  ).toBeVisible();
}

const save = async (page: Page) => {
  await page.locator('dialog button', { hasText: /^\s*Save\s*$/ }).click();
  await expect(page.locator('#progress')).toHaveCount(0);
};

/** Set "Current Page" in the volume editor; `shows` = the characters it then names. */
async function setPage(page: Page, to: number, shows?: number) {
  await page.locator('[title="Edit volume"]').first().click();
  await page.locator('#progress').fill(String(to));
  if (shows) await expect(page.locator('dialog')).toContainText(`${shows} / ${TOTAL}`);
  await save(page);
  await expect.poll(async () => (await state(page)).progress).toBe(to);
  // An edit's event is stored just after the save: give a wrong one time to land.
  await page.waitForTimeout(1000);
}

test('read, Mark as read, Mark as unread, old page set again: nothing counts twice', async ({
  page
}) => {
  await readTwoPages(page);
  await mark(page, 'read');
  await mark(page, 'unread');
  expect(await state(page)).toMatchObject({ charsRead: READ, progress: 0 });
  await setPage(page, 2);
  expect(await state(page)).toEqual({
    charsRead: READ,
    progress: 2,
    completed: false,
    edits: []
  });
});

test('Mark as read, then a lower page: what was read stays', async ({ page }) => {
  await readTwoPages(page);
  await mark(page, 'read');
  await setPage(page, 2);
  expect(await state(page)).toMatchObject({ charsRead: READ, progress: 2, edits: [] });
  await setPage(page, 1);
  expect(await state(page)).toMatchObject({ charsRead: READ, progress: 1, edits: [] });
});

test('a page corrected straight after reading, and Reset All, still move the characters', async ({
  page
}) => {
  await readTwoPages(page);
  await setPage(page, 4, 70);
  expect(await state(page)).toMatchObject({ charsRead: 70, edits: [10] });
  await setPage(page, 1, 30);
  expect(await state(page)).toMatchObject({ charsRead: 30, edits: [10, -40] });

  // Reset All of a volume marked read takes what was read, not the whole volume.
  await mark(page, 'read');
  await page.locator('[title="Edit volume"]').first().click();
  await page.getByRole('button', { name: 'Reset All' }).click();
  await save(page);
  await expect
    .poll(() => state(page))
    .toMatchObject({ charsRead: 0, progress: 0, edits: [10, -40, -30] });
});
