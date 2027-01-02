import { test as base, devices, expect, type Page } from '@playwright/test';
import { gotoApp, waitForBoot } from './helpers/app';
import { ensureBrowserOcrModels, routeBrowserOcrModels } from './helpers/browser-ocr-models';

/**
 * End-to-end verification of in-browser OCR (PP-OCR Manga ONNX/WASM):
 *
 * 1. Real WASM inference on a 2-page image-only manga volume rendered with
 *    Japanese dialogue:
 *    - Opening the reader shows `BrowserOcrOfferModal` with the streamlined
 *      `~23 MB` note + `Model licenses` link and NO blocking legal confirm popup.
 *    - Clicking "Run OCR" downloads the models from the default first-party
 *      mirror URL (intercepted locally for determinism), runs real ONNX WASM
 *      inference in the worker, and renders live `.textBox` overlays without
 *      reloading the reader.
 *    - Legacy primary `volume_ocr` stays untouched (decoupled), while
 *      `ppocr-manga` completes (`incomplete: false`) and populates
 *      `character_count` / `page_char_counts` on the volume metadata.
 *    - Series view clears the `Image Only` / `OCR Incomplete` badges and shows
 *      the non-zero character count; Volume Text View and Series Text View
 *      render the recognized OCR text.
 *    - Settings → Local OCR displays the OPFS model cache size (~23.2 MB),
 *      Apache-2.0 & notices links, and "Clear cache" resets it to "Not downloaded".
 *
 * 2. Startup interrupted-OCR resume modal (`BrowserOcrResumeModal`):
 *    - An incomplete unpaused `ppocr-manga` layer triggers the resume modal on
 *      boot with exact page progress.
 *    - Clicking "Not now" stamps `paused: true` so reloading does not re-prompt,
 *      and the volume card displays the `OCR Incomplete` badge.
 */

const SERIES_TITLE = 'Browser OCR E2E';
const SERIES_UUID = 'e2e-browser-ocr-series';
const VOLUME_UUID = 'e2e-browser-ocr-volume';

// WebKit's ephemeral context rejects File values in IndexedDB, including the
// image-only volume used here. A fresh persistent profile matches Safari.
const test = base.extend({
  context: async ({ context, browserName, playwright, baseURL, viewport }, use, testInfo) => {
    if (browserName !== 'webkit') return use(context);
    const persistent = await playwright.webkit.launchPersistentContext(
      testInfo.outputPath('webkit-profile'),
      // Exercise the Apple mobile runtime with this engine. The other two
      // projects exercise the standard CPU fallback.
      { baseURL, viewport, hasTouch: true, userAgent: devices['iPad Mini'].userAgent }
    );
    try {
      await use(persistent);
    } finally {
      await persistent.close();
    }
  }
});

let models: Map<string, Buffer>;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  models = await ensureBrowserOcrModels();
});

/**
 * Render a 600×900 manga-style speech bubble PNG with crisp Japanese dialogue
 * in-page so PP-OCR Manga detects and recognizes real Japanese characters.
 */
async function seedImageOnlyVolume(page: Page, pageLines: string[][]): Promise<void> {
  await gotoApp(page);
  await page.evaluate(
    async ({ SERIES_TITLE, SERIES_UUID, VOLUME_UUID, pageLines }) => {
      const { db } = await import('/src/lib/catalog/db.ts');
      const { clearAllLayers } = await import('/src/lib/catalog/layer-store.ts');
      const { clearModelCache } = await import('/src/lib/browser-ocr/models.ts');
      const { updateSetting } = await import('/src/lib/settings/index.ts');
      const { updateMiscSetting } = await import('/src/lib/settings/misc.ts');

      await db.open();
      await Promise.all([
        db.volumes.clear(),
        db.volume_ocr.clear(),
        db.volume_files.clear(),
        clearAllLayers(db),
        clearModelCache()
      ]);

      window.localStorage.removeItem('mokuro-reader:browser-ocr-accepted');
      updateSetting('continuousScroll', false);
      updateSetting('singlePageView', 'single');
      updateMiscSetting('browserOcrAutoRun', 'ask');
      updateMiscSetting('browserOcrAutoResume', 'ask');
      updateMiscSetting('browserOcrBackend', 'wasm');
      updateMiscSetting('browserOcrWorkers', 1);

      const files: Record<string, File> = {};
      const emptyPages = [];

      for (let i = 0; i < pageLines.length; i++) {
        const name = `${String(i + 1).padStart(3, '0')}.png`;
        const canvas = document.createElement('canvas');
        canvas.width = 600;
        canvas.height = 900;
        const ctx = canvas.getContext('2d')!;

        // Crisp white page with a manga speech bubble and large black Japanese text.
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, 600, 900);

        ctx.strokeStyle = '#111111';
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.ellipse(300, 420, 210, 290, 0, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = '#000000';
        ctx.font =
          'bold 54px "Noto Sans CJK JP", "IPAGothic", "IPAexGothic", "Noto Sans JP", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';

        const lines = pageLines[i];
        lines.forEach((line, idx) => {
          const y = 320 + idx * 110;
          ctx.fillText(line, 300, y);
        });

        const blob: Blob = await new Promise((resolve) =>
          canvas.toBlob((b) => resolve(b!), 'image/png')
        );
        files[name] = new File([blob], name, { type: 'image/png' });
        emptyPages.push({
          version: '',
          img_width: 600,
          img_height: 900,
          img_path: name,
          blocks: []
        });
      }

      await db.volumes.put({
        volume_uuid: VOLUME_UUID,
        series_uuid: SERIES_UUID,
        series_title: SERIES_TITLE,
        volume_title: 'Vol 1',
        mokuro_version: '',
        page_count: pageLines.length,
        character_count: 0,
        page_char_counts: pageLines.map(() => 0)
      });
      await db.volume_ocr.put({ volume_uuid: VOLUME_UUID, pages: emptyPages });
      await db.volume_files.put({ volume_uuid: VOLUME_UUID, files });
    },
    { SERIES_TITLE, SERIES_UUID, VOLUME_UUID, pageLines }
  );
}

test.describe('In-browser OCR (real ONNX WASM)', () => {
  test('offer modal → real WASM OCR → live text boxes → decoupled stats, text views, and cache clear', async ({
    context,
    browserName,
    page
  }) => {
    test.setTimeout(180_000);
    const requestedUrls = await routeBrowserOcrModels(context, models);
    await seedImageOnlyVolume(page, [
      ['こんにちは', 'ありがとう'],
      ['さようなら', 'またあした']
    ]);

    // Open reader directly on the image-only volume.
    await page.evaluate(
      ({ SERIES_UUID, VOLUME_UUID }) => {
        window.location.hash = `#/reader/${SERIES_UUID}/${VOLUME_UUID}`;
      },
      { SERIES_UUID, VOLUME_UUID }
    );
    await expect(page.locator('[data-page-index="0"]')).toBeVisible({ timeout: 20_000 });

    // Streamlined offer modal appears with compact ~23 MB note + Model licenses link.
    const offer = page.locator('[data-testid="browser-ocr-offer"]');
    await expect(offer).toBeVisible({ timeout: 15_000 });
    await expect(offer).toContainText('~23 MB');
    const licenseLink = offer.getByRole('link', { name: 'Model licenses' });
    await expect(licenseLink).toHaveAttribute('href', /Gnathonic\/mokuro-ocr-models.*NOTICE\.md$/);

    // Click "Run OCR": no blocking legal confirmation dialog appears.
    await offer.getByRole('button', { name: 'Run OCR' }).click();
    await expect(offer).toBeHidden();
    await expect(page.getByText('I understand')).toHaveCount(0);

    // Live .textBox overlays appear on page 1 without reloading the reader.
    const textBoxes = page.locator('[data-page-index="0"] .textBox');
    await expect
      .poll(async () => (await textBoxes.allTextContents()).join('').trim().length, {
        timeout: 90_000,
        message: 'browser OCR never produced visible text boxes on page 1'
      })
      .toBeGreaterThan(0);

    // Wait for both pages to complete (HUD clears and ppocr-manga layer becomes complete).
    await expect(page.locator('[data-testid="browser-ocr-status"]')).toBeHidden({
      timeout: 90_000
    });

    // Playwright WebKit does not report dedicated-worker requests to
    // context.route. The cache assertion below still checks the full download.
    if (browserName !== 'webkit')
      expect(
        requestedUrls.some((u) =>
          u.startsWith('https://raw.githubusercontent.com/Gnathonic/mokuro-ocr-models/')
        )
      ).toBe(true);

    // Verify decoupled storage: legacy primary volume_ocr remains empty, ppocr-manga
    // layer holds the OCR text, and volume character_count is populated.
    // The status goes away before the run's last write (`finalizeJob`), and the
    // counts are the last of it: wait for them.
    await expect
      .poll(
        () =>
          page.evaluate(async (uuid) => {
            const { db } = await import('/src/lib/catalog/db.ts');
            return (await db.volumes.get(uuid))?.character_count ?? 0;
          }, VOLUME_UUID),
        { timeout: 15_000 }
      )
      .toBeGreaterThan(0);
    const dbState = await page.evaluate(async (uuid) => {
      const { db } = await import('/src/lib/catalog/db.ts');
      const { listLayersWithPages } = await import('/src/lib/catalog/layer-store.ts');
      const vol = await db.volumes.get(uuid);
      const primary = await db.volume_ocr.get(uuid);
      const layers = await listLayersWithPages(db, uuid);
      const ppocr = layers.find((l) => l.layer_id === 'ppocr-manga');
      const primaryBlocks = primary?.pages.reduce((n, p) => n + p.blocks.length, 0) ?? -1;
      const ppocrText =
        ppocr?.pages
          .flatMap((p) => p.blocks.flatMap((b) => b.lines))
          .join('')
          .trim() ?? '';
      return {
        characterCount: vol?.character_count ?? 0,
        pageCharCounts: vol?.page_char_counts ?? [],
        mokuroVersion: vol?.mokuro_version ?? '',
        primaryBlocks,
        hasPpocr: Boolean(ppocr),
        ppocrIncomplete: Boolean(ppocr?.incomplete),
        ppocrText
      };
    }, VOLUME_UUID);

    expect(dbState.primaryBlocks).toBe(0);
    expect(dbState.mokuroVersion).toBe('');
    expect(dbState.hasPpocr).toBe(true);
    expect(dbState.ppocrIncomplete).toBe(false);
    expect(dbState.characterCount).toBeGreaterThan(0);
    expect(dbState.pageCharCounts.length).toBe(2);
    expect(dbState.ppocrText.length).toBeGreaterThan(0);

    // A later OCR flush only changes the other page. Keep the actual nodes a
    // dictionary or annotation tool would be using, including the selected text.
    const visible = await page.locator('[data-page-index="0"]').evaluateHandle((root) => {
      const image = root.querySelector<HTMLElement>('.pageImage')!;
      const line = root.querySelector('.ocr-line')!;
      const text = line.firstChild!;
      const selection = window.getSelection()!;
      selection.setBaseAndExtent(text, 0, text, text.textContent!.length);
      return {
        image,
        url: image.style.backgroundImage,
        line,
        text,
        start: selection.anchorNode,
        end: selection.focusOffset
      };
    });
    await page.evaluate(async (uuid) => {
      const { db } = await import('/src/lib/catalog/db.ts');
      const { getLayerPages } = await import('/src/lib/catalog/layer-store.ts');
      const { emitBrowserOcrPage } = await import('/src/lib/browser-ocr/state.ts');
      const { currentVolume } = await import('/src/lib/catalog/index.ts');
      const pages = await getLayerPages(db, uuid, 'ppocr-manga');
      const second = pages[1];
      second.blocks[0].lines[0] += '次';
      emitBrowserOcrPage({ volumeUuid: uuid, layerId: 'ppocr-manga', pageIndex: 1, page: second });
      const row = await db.volumes.get(uuid);
      const count = row.character_count + 1;
      await db.volumes.update(uuid, {
        character_count: count,
        page_char_counts: [row.page_char_counts[0], count]
      });
      await new Promise<void>((resolve) => {
        const off = currentVolume.subscribe((v) => {
          if (v?.character_count === count) {
            queueMicrotask(() => off());
            resolve();
          }
        });
      });
    }, VOLUME_UUID);
    await expect(textBoxes.first()).toBeAttached();
    expect(
      await visible.evaluate(({ image, url, line, text, start, end }) => ({
        image: image.isConnected && image.style.backgroundImage === url && url !== '',
        line: line.isConnected && line.firstChild === text,
        selected:
          start === text &&
          end > 0 &&
          window.getSelection()?.anchorNode === text &&
          window.getSelection()?.focusOffset === end
      }))
    ).toEqual({ image: true, line: true, selected: true });

    // Series view: badges clear and character count is shown.
    await page.evaluate((seriesUuid) => {
      window.location.hash = `#/series/${seriesUuid}`;
    }, SERIES_UUID);
    await expect(page.getByText('Vol 1')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Image Only')).toHaveCount(0);
    await expect(page.getByText('OCR Incomplete')).toHaveCount(0);

    // Volume text view renders the recognized OCR text even though primary OCR is empty.
    await page.evaluate(
      ({ SERIES_UUID, VOLUME_UUID }) => {
        window.location.hash = `#/reader/${SERIES_UUID}/${VOLUME_UUID}/text`;
      },
      { SERIES_UUID, VOLUME_UUID }
    );
    const sampleChunk = dbState.ppocrText.slice(0, 2);
    await expect(page.locator('pre').first()).toContainText(sampleChunk, {
      timeout: 15_000
    });

    // Series text view also renders the recognized OCR text.
    await page.evaluate((seriesUuid) => {
      window.location.hash = `#/series/${seriesUuid}/text`;
    }, SERIES_UUID);
    await expect(page.locator('pre').first()).toContainText(sampleChunk, {
      timeout: 15_000
    });

    // Settings → Local OCR: OPFS cache reports ~23.2 MB, license links present, Clear cache works.
    await page.evaluate(() => {
      window.location.hash = '#/catalog';
    });
    await waitForBoot(page);
    await page.locator('nav div.md\\:order-2 > button').nth(2).click();
    const settingsDrawer = page.locator('#settings');
    await expect(settingsDrawer).toBeVisible({ timeout: 10_000 });
    await settingsDrawer.getByRole('button', { name: 'Local OCR' }).click();

    if (browserName === 'webkit') {
      await expect(settingsDrawer).toContainText('one CPU worker');
    } else {
      await expect(settingsDrawer.locator('#local-ocr-backend')).toBeVisible();
    }
    await expect(settingsDrawer).toContainText(/23\.\d MB cached/, { timeout: 10_000 });
    await expect(settingsDrawer.getByRole('link', { name: 'Apache-2.0' })).toHaveAttribute(
      'href',
      /LICENSE-APACHE-2\.0\.txt$/
    );
    await expect(
      settingsDrawer.getByRole('link', { name: 'notices & dataset attribution' })
    ).toHaveAttribute('href', /NOTICE\.md$/);

    await settingsDrawer.getByRole('button', { name: 'Clear cache' }).click();
    await expect(settingsDrawer).toContainText('Not downloaded', { timeout: 10_000 });
  });

  test('interrupted OCR shows startup resume modal, and Not now pauses it cleanly', async ({
    page
  }) => {
    await seedImageOnlyVolume(page, [['テスト一'], ['テスト二']]);

    // Seed an incomplete, unpaused ppocr-manga layer (1 of 2 pages completed).
    await page.evaluate(async (uuid) => {
      const { db } = await import('/src/lib/catalog/db.ts');
      const { putLayerWithPages } = await import('/src/lib/catalog/layer-store.ts');
      await putLayerWithPages(db, {
        volume_uuid: uuid,
        layer_id: 'ppocr-manga',
        kind: 'ocr',
        name: 'PP-OCR Manga',
        engine: 'ppocr-manga',
        incomplete: true,
        updated_at: new Date().toISOString(),
        pages: [
          {
            version: '0.2.5',
            img_width: 600,
            img_height: 900,
            img_path: '001.png',
            blocks: [
              { box: [100, 100, 300, 200], vertical: false, font_size: 40, lines: ['テスト一'] }
            ]
          },
          {
            version: '',
            img_width: 600,
            img_height: 900,
            img_path: '002.png',
            blocks: []
          }
        ]
      });
    }, VOLUME_UUID);

    // Reloading the app detects the interrupted run and opens BrowserOcrResumeModal.
    await page.reload();
    await waitForBoot(page);

    const resumeModal = page.locator('[data-testid="browser-ocr-resume"]');
    await expect(resumeModal).toBeVisible({ timeout: 15_000 });
    await expect(resumeModal).toContainText('Resume interrupted OCR?');
    await expect(resumeModal).toContainText('1 / 2 pages');

    // Dismissing marks the layer paused so it does not re-prompt on the next boot.
    await resumeModal.getByRole('button', { name: 'Not now' }).click();
    await expect(resumeModal).toBeHidden();

    await expect
      .poll(async () =>
        page.evaluate(async (uuid) => {
          const { db } = await import('/src/lib/catalog/db.ts');
          const { getLayerMeta } = await import('/src/lib/catalog/layer-store.ts');
          const meta = await getLayerMeta(db, uuid, 'ppocr-manga');
          return Boolean(meta?.paused);
        }, VOLUME_UUID)
      )
      .toBe(true);

    await page.reload();
    await waitForBoot(page);
    const series = page.getByRole('link', { name: SERIES_TITLE });
    await expect(series).toBeVisible();
    await expect(resumeModal).toHaveCount(0);

    // Series view shows the OCR Incomplete badge for the paused partial layer.
    await series.click();
    await expect(page.getByText('OCR Incomplete')).toBeVisible({ timeout: 15_000 });
  });
});
