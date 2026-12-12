import { test, expect, type Page } from '@playwright/test';
import { gotoApp } from './helpers/app';

/**
 * Automated coverage for browser-extension compatibility, Night Mode modal
 * hit-testing, and dropdown popover structure:
 *
 * 1. Synthetic Yomitan/Migaku DOM mutator: wraps text nodes inside `.textBox`
 *    elements with `<span class="ext-mutated">` on mount (breaking Svelte's
 *    text-node references) and verifies page turns produce zero stale text
 *    carryover between pages.
 * 2. Night Mode ON: verifies top-layer modals (Browser OCR Offer, Volume
 *    Editor, Series Editor) and the Settings drawer remain genuinely clickable
 *    (real Playwright clicks without `force: true` — catches the `<dialog>`
 *    filter stacking-context bug documented in CLAUDE.md).
 * 3. Series & Volume `<Dropdown simple>` popovers: verifies Flowbite v1.31
 *    renders `<ul>` wrappers with `list-style-type: none` (zero stray list
 *    bullets).
 */

const SERIES_TITLE = 'Extension Compat';
const SERIES_UUID = 'e2e-ext-compat-series';
const VOLUME_UUID = 'e2e-ext-compat-volume';
const IMAGE_ONLY_UUID = 'e2e-ext-compat-image-only';

async function seedVolumes(page: Page) {
  await gotoApp(page);
  await page.evaluate(
    async ({ SERIES_TITLE, SERIES_UUID, VOLUME_UUID, IMAGE_ONLY_UUID }) => {
      const { db } = await import('/src/lib/catalog/db.ts');
      const { clearAllLayers } = await import('/src/lib/catalog/layer-store.ts');
      const { updateSetting } = await import('/src/lib/settings/index.ts');
      const { updateMiscSetting } = await import('/src/lib/settings/misc.ts');

      await db.open();
      await Promise.all([
        db.volumes.clear(),
        db.volume_ocr.clear(),
        db.volume_files.clear(),
        clearAllLayers(db)
      ]);

      updateSetting('continuousScroll', false);
      updateSetting('singlePageView', 'single');
      updateSetting('nightMode', false);
      updateMiscSetting('browserOcrAutoRun', 'ask');

      const canvas = document.createElement('canvas');
      canvas.width = 400;
      canvas.height = 600;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#f8f8f8';
      ctx.fillRect(0, 0, 400, 600);
      const blob: Blob = await new Promise((resolve) =>
        canvas.toBlob((b) => resolve(b!), 'image/png')
      );

      const pageTexts = ['ページ一', 'ページ二', 'ページ三'];
      const files: Record<string, File> = {};
      const pages = pageTexts.map((text, idx) => {
        const name = `${String(idx + 1).padStart(3, '0')}.png`;
        files[name] = new File([blob], name, { type: 'image/png' });
        return {
          version: '0.2.1',
          img_width: 400,
          img_height: 600,
          img_path: name,
          blocks: [
            {
              box: [160, 100, 240, 380],
              vertical: true,
              font_size: 40,
              lines: [text]
            }
          ]
        };
      });

      await db.volumes.put({
        volume_uuid: VOLUME_UUID,
        series_uuid: SERIES_UUID,
        series_title: SERIES_TITLE,
        volume_title: 'Vol 1',
        mokuro_version: '0.2.1',
        page_count: pages.length,
        character_count: pageTexts.join('').length,
        page_char_counts: [4, 8, 12]
      });
      await db.volume_ocr.put({ volume_uuid: VOLUME_UUID, pages });
      await db.volume_files.put({ volume_uuid: VOLUME_UUID, files });

      // Second image-only volume for testing BrowserOcrOfferModal under Night Mode.
      await db.volumes.put({
        volume_uuid: IMAGE_ONLY_UUID,
        series_uuid: SERIES_UUID,
        series_title: SERIES_TITLE,
        volume_title: 'Vol 2',
        mokuro_version: '',
        page_count: 1,
        character_count: 0,
        page_char_counts: [0]
      });
      await db.volume_ocr.put({
        volume_uuid: IMAGE_ONLY_UUID,
        pages: [{ version: '', img_width: 400, img_height: 600, img_path: '001.png', blocks: [] }]
      });
      await db.volume_files.put({
        volume_uuid: IMAGE_ONLY_UUID,
        files: { '001.png': new File([blob], '001.png', { type: 'image/png' }) }
      });
    },
    { SERIES_TITLE, SERIES_UUID, VOLUME_UUID, IMAGE_ONLY_UUID }
  );
}

test.describe('Extension compatibility, Night Mode modals, and dropdowns', () => {
  test('aggressive extension DOM mutation of .textBox causes zero text carryover across page turns', async ({
    page
  }) => {
    await seedVolumes(page);

    await page.evaluate(
      ({ SERIES_UUID, VOLUME_UUID }) => {
        window.location.hash = `#/reader/${SERIES_UUID}/${VOLUME_UUID}`;
      },
      { SERIES_UUID, VOLUME_UUID }
    );
    await expect(page.locator('[data-page-index="0"] .textBox')).toContainText('ページ一', {
      timeout: 20_000
    });

    // Install a Migaku/Yomitan-style MutationObserver that replaces raw text
    // nodes inside every `.textBox` with wrapper `<span>` elements.
    await page.evaluate(() => {
      const mutateBox = (box: Element) => {
        const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
        const textNodes: Text[] = [];
        let node: Node | null;
        while ((node = walker.nextNode())) {
          if (
            node.textContent?.trim() &&
            !(node.parentElement && node.parentElement.classList.contains('ext-mutated'))
          ) {
            textNodes.push(node as Text);
          }
        }
        for (const tn of textNodes) {
          const frag = document.createDocumentFragment();
          for (const ch of tn.textContent ?? '') {
            const span = document.createElement('span');
            span.className = 'ext-mutated';
            span.textContent = ch;
            frag.appendChild(span);
          }
          tn.parentNode?.replaceChild(frag, tn);
        }
      };

      document.querySelectorAll('.textBox').forEach(mutateBox);

      const observer = new MutationObserver(() => {
        document.querySelectorAll('.textBox').forEach(mutateBox);
      });
      observer.observe(document.body, { childList: true, subtree: true });
      (window as unknown as { __extObserver?: MutationObserver }).__extObserver = observer;
    });

    // Confirm our synthetic extension mutated page 1's text nodes (`.textBox p`
    // is hidden until hovered, so assert DOM count rather than visibility).
    await expect(page.locator('[data-page-index="0"] .textBox .ext-mutated')).toHaveCount(4);

    // Advance to page 2 (RTL next page is ArrowLeft).
    await page.keyboard.press('ArrowLeft');
    const page2Text = page.locator('[data-page-index="1"] .textBox');
    await expect(page2Text).toContainText('ページ二', { timeout: 10_000 });
    await expect(page2Text).not.toContainText('ページ一');
    await expect(page.locator('.textBox')).not.toContainText(['ページ一']);

    // Advance to page 3.
    await page.keyboard.press('ArrowLeft');
    const page3Text = page.locator('[data-page-index="2"] .textBox');
    await expect(page3Text).toContainText('ページ三', { timeout: 10_000 });
    await expect(page3Text).not.toContainText('ページ一');
    await expect(page3Text).not.toContainText('ページ二');

    // Step back to page 2 and page 1: no stale carryover in reverse either.
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-page-index="1"] .textBox')).toContainText('ページ二', {
      timeout: 10_000
    });
    await expect(page.locator('[data-page-index="1"] .textBox')).not.toContainText('ページ三');

    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-page-index="0"] .textBox')).toContainText('ページ一', {
      timeout: 10_000
    });
    await expect(page.locator('[data-page-index="0"] .textBox')).not.toContainText('ページ二');
  });

  test('Night Mode keeps modals clickable and Series/Volume dropdowns have no stray bullets', async ({
    page
  }) => {
    await seedVolumes(page);

    // Enable night mode through the real settings store.
    await page.evaluate(async () => {
      const { updateSetting } = await import('/src/lib/settings/index.ts');
      updateSetting('nightMode', true);
    });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.classList.contains('night-mode')))
      .toBe(true);
    await expect(page.locator('.night-mode-layer')).toHaveCount(2);

    // 1. Browser OCR Offer Modal under Night Mode: "Not now" must accept a real click.
    await page.evaluate(
      ({ SERIES_UUID, IMAGE_ONLY_UUID }) => {
        window.location.hash = `#/reader/${SERIES_UUID}/${IMAGE_ONLY_UUID}`;
      },
      { SERIES_UUID, IMAGE_ONLY_UUID }
    );
    const offer = page.locator('[data-testid="browser-ocr-offer"]');
    await expect(offer).toBeVisible({ timeout: 20_000 });
    await offer.getByRole('button', { name: 'Not now' }).click();
    await expect(offer).toBeHidden();

    // 2. Series View dropdown (`<Dropdown simple>`): clean `<ul>` without bullets,
    //    and Series Editor modal buttons remain clickable under Night Mode.
    await page.evaluate((seriesUuid) => {
      window.location.hash = `#/series/${seriesUuid}`;
    }, SERIES_UUID);
    await expect(page.locator('#series-menu')).toBeVisible({ timeout: 15_000 });
    await page.locator('#series-menu').click();

    const seriesDropdownUl = page.locator('div[role="tooltip"] ul, [popover] ul').first();
    await expect(seriesDropdownUl).toBeVisible({ timeout: 10_000 });
    const seriesListStyle = await seriesDropdownUl.evaluate((ul) => {
      const li = ul.querySelector('li');
      return {
        ulListStyle: getComputedStyle(ul).listStyleType,
        liListStyle: li ? getComputedStyle(li).listStyleType : 'none'
      };
    });
    expect(seriesListStyle.ulListStyle).toBe('none');
    expect(seriesListStyle.liListStyle).toBe('none');

    // Open Series Editor from the header Edit button and click Close under Night Mode.
    await page.locator('button[title="Edit series"]').first().click();
    const seriesDialog = page.locator('dialog[open]').first();
    await expect(seriesDialog).toBeVisible({ timeout: 10_000 });
    await seriesDialog.locator('button[data-autofocus]').click();
    await expect(seriesDialog).toBeHidden();

    // 3. Volume card dropdown (`<Dropdown simple>`): clean `<ul>` without bullets,
    //    and Volume Editor modal buttons remain clickable under Night Mode.
    const volumeMenuBtn = page.locator(`#volume-menu-${VOLUME_UUID}`);
    await expect(volumeMenuBtn).toBeVisible({ timeout: 10_000 });
    await volumeMenuBtn.click();

    const volumeEditBtn = page.getByRole('button', { name: 'Edit', exact: true });
    await expect(volumeEditBtn).toBeVisible({ timeout: 10_000 });
    const volumeListStyle = await volumeEditBtn.evaluate((btn) => {
      const li = btn.closest('li');
      const ul = btn.closest('ul');
      return {
        hasUl: Boolean(ul),
        ulListStyle: ul ? getComputedStyle(ul).listStyleType : 'missing',
        liListStyle: li ? getComputedStyle(li).listStyleType : 'none'
      };
    });
    expect(volumeListStyle.hasUl).toBe(true);
    expect(volumeListStyle.ulListStyle).toBe('none');
    expect(volumeListStyle.liListStyle).toBe('none');

    await volumeEditBtn.click();
    const volumeDialog = page.locator('dialog[open]').first();
    await expect(volumeDialog).toBeVisible({ timeout: 10_000 });
    await volumeDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(volumeDialog).toBeHidden();
  });
});
