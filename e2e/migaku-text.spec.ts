import { expect, test, type Page } from '@playwright/test';
import { gotoApp } from './helpers/app';
import { rewriteLikeMigaku } from './helpers/migaku-like';
import * as streaming from './helpers/streaming';
import { WebDavStub } from './helpers/webdav-stub';

/**
 * The series page with Migaku on: a volume's name, its badge and its figures each
 * keep their own text and place, and an icon stays in front of its label.
 */

const SERIES = 'ためしの本棚！';
const SERIES_UUID = 'e2e-migaku-series';
/** Each ends in something Migaku does not read as a word. */
const NAMES = ['ためしの本棚！ - 01', 'ためしの本棚！ - 02', '英雄の旅（上）', 'ためしの本棚。'];

async function openSeries(page: Page, view: 'grid' | 'list') {
  await gotoApp(page);
  await page.evaluate(
    async ({ SERIES, SERIES_UUID, NAMES, view }) => {
      const { db } = await import('/src/lib/catalog/db.ts');
      const { normalizeSeriesKey } = await import('/src/lib/metadata/series-key.ts');
      localStorage.setItem('series-view-mode', view);
      await db.open();
      await db.volumes.clear();
      for (const [i, volume_title] of NAMES.entries()) {
        const imageOnly = i === 1;
        await db.volumes.put({
          volume_uuid: `e2e-migaku-${i}`,
          series_uuid: SERIES_UUID,
          series_title: SERIES,
          volume_title,
          mokuro_version: imageOnly ? '' : '0.2.1',
          page_count: 190,
          character_count: imageOnly ? 0 : 17200,
          page_char_counts: Array.from({ length: 190 }, (_, p) => (imageOnly ? 0 : (p + 1) * 90))
        });
      }
      await db.series_metadata.put({
        series_key: normalizeSeriesKey(SERIES),
        series_title: SERIES,
        external_ids: { anilist: 1 },
        titles: { native: SERIES },
        synonyms: [],
        updated_at: '2026-01-01T00:00:00.000Z'
      });
    },
    { SERIES, SERIES_UUID, NAMES, view }
  );
  await gotoApp(page);
  await page.evaluate((id) => (window.location.hash = `#/series/${id}`), SERIES_UUID);
  for (const name of NAMES) {
    await expect(page.getByText(name, { exact: true })).toBeVisible({ timeout: 20_000 });
  }
  await expect(page.getByText('AniList', { exact: true })).toBeVisible();
}

const squeezed = (text: string) => text.replace(/\s+/g, '');

/**
 * What the page shows, element by element, and whether each icon leads its label.
 * Without blanks: Migaku drops the one after a "！" itself, on any page.
 */
function readPage(page: Page) {
  return page.evaluate((names) => {
    const squeeze = (text: string | null) => (text ?? '').replace(/\s+/g, '');
    // Found before the rewrite, read again after it: the elements themselves stay.
    const w = window as unknown as { __shown?: Element[] };
    w.__shown ??= [...document.querySelectorAll('main *, a, a *, p, span')].filter((el) => {
      const own = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE);
      return own.some((n) => squeeze(n.textContent)) && el.getClientRects().length > 0;
    });
    const texts = w.__shown.map((el) => squeeze(el.textContent));
    const icons = [...document.querySelectorAll('svg')]
      .filter((svg) => svg.getClientRects().length > 0 && squeeze(svg.parentElement!.textContent))
      .map((svg) => {
        const range = document.createRange();
        range.selectNodeContents(svg.parentElement!);
        range.setEndBefore(svg);
        return `${squeeze(range.toString())}[icon]${squeeze(svg.parentElement!.textContent)}`;
      });
    return { texts, icons, names: names.filter((name) => texts.includes(name)) };
  }, NAMES.map(squeezed));
}

for (const view of ['grid', 'list'] as const) {
  test(`Migaku's rewrite moves no text on the series page (${view})`, async ({ page }) => {
    await openSeries(page, view);
    const before = await readPage(page);
    expect(before.names).toEqual(NAMES.map(squeezed));
    expect(before.texts).toContain('ImageOnly');
    expect(before.texts.filter((text) => text === '1/190')).toHaveLength(NAMES.length);
    expect(before.icons).toContain('[icon]AniList');

    await rewriteLikeMigaku(page);
    // It did rewrite: the names are in pieces now.
    await expect(page.locator('.ext-sentence span', { hasText: '英雄' }).first()).toBeAttached();
    expect(await readPage(page)).toEqual(before);
  });
}

for (const view of ['grid', 'list'] as const) {
  streaming.test(`nor on that of volumes read from the cloud (${view})`, async ({ context }) => {
    const stub = new WebDavStub();
    for (const name of NAMES) streaming.exploded(stub, SERIES, name, { pages: 2, cover: true });
    const page = await streaming.connected(context, stub);
    await page.evaluate((view) => localStorage.setItem('series-view-mode', view), view);
    await page.reload();
    await streaming.openSeries(page, SERIES);
    for (const name of NAMES) await expect(streaming.volumeLink(page, name)).toBeVisible();
    await streaming.settled(page, stub);

    const before = await readPage(page);
    expect(before.names).toEqual(NAMES.map(squeezed));
    await rewriteLikeMigaku(page);
    await expect(page.locator('.ext-sentence span', { hasText: '英雄' }).first()).toBeAttached();
    expect(await readPage(page)).toEqual(before);
  });
}
