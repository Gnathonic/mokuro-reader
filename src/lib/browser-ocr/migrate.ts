/**
 * One-time automatic migration for volumes OCR'd by earlier in-browser OCR
 * builds before browser OCR moved onto the shared `ppocr-manga` layer:
 *
 * 1. Legacy `ppocr-web` layer rows -> renamed/moved to `ppocr-manga`.
 * 2. Untouched image-only volumes (`mokuro_version === ''`, no `ocr_edited_at`)
 *    whose primary `volume_ocr` already holds browser-OCR pages -> lifted into
 *    a `ppocr-manga` layer (`incomplete: true` if unread non-missing pages
 *    remain, else complete with `passive_at = updated_at` so `layer-sync`
 *    uploads it automatically when the server does not have `ppocr-manga` yet).
 */
import { db } from '#lib/catalog/db.js';
import {
  deleteLayerRows,
  getLayerMeta,
  getLayerWithPages,
  layerTables,
  putLayerWithPages
} from '#lib/catalog/layer-store.js';
import { isVolumeInstalled } from '#lib/catalog/volume-state.js';
import { syncLayerCharCounts } from '#lib/catalog/layer-char-counts.js';
import { BROWSER_OCR_LAYER_ID, layerNameForId } from '#lib/reader/edit/layer-names.js';
import type { Page, VolumeMetadata } from '#lib/types/index.js';
import { buildPageCharCounts } from '#lib/catalog/cloud-ocr-upgrade.js';

const LEGACY_LAYER_ID = 'ppocr-web';

let migrationPromise: Promise<number> | null = null;

function isPageRead(page: Page | undefined): boolean {
  if (!page) return false;
  return (page.blocks?.length ?? 0) > 0 || (page.version ?? '').trim() !== '';
}

function hasUnreadPages(pages: Page[], missingPaths: readonly string[] | undefined): boolean {
  const missing = new Set(missingPaths ?? []);
  return pages.some((p) => !missing.has(p.img_path) && !isPageRead(p));
}

function blankCopy(page: Page): Page {
  return {
    version: '',
    img_width: page.img_width,
    img_height: page.img_height,
    img_path: page.img_path,
    blocks: []
  };
}

/**
 * Migrate any legacy browser-OCR data (old `ppocr-web` layers or primary-stored
 * browser OCR on image-only volumes) into `ppocr-manga` layers. Memoized per
 * session; safe to call on boot, before backup, and in `layer-sync`.
 *
 * Returns how many complete `ppocr-manga` layers were created (and are ready
 * to push to cloud/bunko).
 */
export function migrateLegacyBrowserOcr(): Promise<number> {
  if (migrationPromise) return migrationPromise;
  migrationPromise = runMigration().catch((error) => {
    console.debug('[Browser OCR] legacy migration skipped:', error);
    migrationPromise = null;
    return 0;
  });
  return migrationPromise;
}

/** Tests: allow running the migration again in a fresh test case. */
export function resetLegacyBrowserOcrMigrationForTest(): void {
  migrationPromise = null;
}

async function runMigration(): Promise<number> {
  if (!db.volumes || !db.volume_ocr || !db.volume_ocr_layers) return 0;
  let completedMigrated = 0;

  // 1. Rename any legacy `ppocr-web` layer rows to `ppocr-manga`.
  const legacyLayers = (await db.volume_ocr_layers.toArray()).filter(
    (m) => m.layer_id === LEGACY_LAYER_ID
  );
  for (const meta of legacyLayers) {
    const complete = await migrateLegacyLayerRow(meta.volume_uuid);
    await syncLayerCharCounts(meta.volume_uuid);
    if (complete) completedMigrated++;
  }

  // 2. Lift primary-stored browser OCR on untouched image-only volumes into `ppocr-manga`.
  const allVolumes = (await db.volumes.toArray()) as VolumeMetadata[];
  for (const vol of allVolumes) {
    if (!isVolumeInstalled(vol)) continue;
    if ((vol.mokuro_version ?? '').trim() !== '' || vol.ocr_edited_at) continue;
    const complete = await migrateLegacyPrimaryRow(vol.volume_uuid);
    if (complete) completedMigrated++;
  }

  return completedMigrated;
}

async function migrateLegacyLayerRow(volumeUuid: string): Promise<boolean> {
  return db.transaction('rw', [db.volumes, ...layerTables(db)], async () => {
    const [vol, legacy, existing] = await Promise.all([
      db.volumes.get(volumeUuid),
      getLayerWithPages(db, volumeUuid, LEGACY_LAYER_ID),
      getLayerMeta(db, volumeUuid, BROWSER_OCR_LAYER_ID)
    ]);
    if (!legacy) return false;
    if (existing || !vol || !isVolumeInstalled(vol)) {
      await deleteLayerRows(db, volumeUuid, LEGACY_LAYER_ID);
      return false;
    }
    const incomplete = hasUnreadPages(legacy.pages, vol.missing_page_paths);
    const now = new Date().toISOString();
    await putLayerWithPages(db, {
      volume_uuid: volumeUuid,
      layer_id: BROWSER_OCR_LAYER_ID,
      name: layerNameForId(BROWSER_OCR_LAYER_ID),
      kind: 'ocr',
      engine: BROWSER_OCR_LAYER_ID,
      created_at: legacy.created_at,
      updated_at: now,
      machine_at: now,
      ...(incomplete ? { incomplete: true as const } : { passive_at: now }),
      pages: legacy.pages
    });
    await deleteLayerRows(db, volumeUuid, LEGACY_LAYER_ID);
    return !incomplete;
  });
}

async function migrateLegacyPrimaryRow(volumeUuid: string): Promise<boolean> {
  return db.transaction('rw', [db.volumes, db.volume_ocr, ...layerTables(db)], async () => {
    const [vol, ocr, existing] = await Promise.all([
      db.volumes.get(volumeUuid),
      db.volume_ocr.get(volumeUuid),
      getLayerMeta(db, volumeUuid, BROWSER_OCR_LAYER_ID)
    ]);
    if (!vol || !isVolumeInstalled(vol) || !ocr?.pages?.length) return false;
    if ((vol.mokuro_version ?? '').trim() !== '' || vol.ocr_edited_at) return false;
    if (!ocr.pages.some(isPageRead)) return false;

    const incomplete = hasUnreadPages(ocr.pages, vol.missing_page_paths);
    const now = new Date().toISOString();
    if (!existing) {
      await putLayerWithPages(db, {
        volume_uuid: volumeUuid,
        layer_id: BROWSER_OCR_LAYER_ID,
        name: layerNameForId(BROWSER_OCR_LAYER_ID),
        kind: 'ocr',
        engine: BROWSER_OCR_LAYER_ID,
        created_at: now,
        updated_at: now,
        machine_at: now,
        ...(incomplete ? { incomplete: true as const } : { passive_at: now }),
        pages: ocr.pages
      });
    }
    await db.volume_ocr.put({ volume_uuid: volumeUuid, pages: ocr.pages.map(blankCopy) });
    const statsPages = existing
      ? ((await getLayerWithPages(db, volumeUuid, BROWSER_OCR_LAYER_ID))?.pages ?? ocr.pages)
      : ocr.pages;
    const { totalChars, cumulative } = buildPageCharCounts(statsPages);
    await db.volumes.update(volumeUuid, {
      ocr_maker: undefined,
      character_count: totalChars,
      page_char_counts: cumulative
    });
    return !existing && !incomplete;
  });
}
