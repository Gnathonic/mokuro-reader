/**
 * Decouples a volume's displayed/indexed character counts (`character_count` and
 * `page_char_counts` on `db.volumes`) and text-export views from the legacy
 * primary `volume_ocr` row.
 *
 * When a volume has primary OCR (`mokuro_version`, `ocr_edited_at`, or
 * `ocr_maker.engine`), the primary row owns its character counts. When an
 * image-only volume has no primary OCR — e.g. it was OCR'd in the browser or
 * received a Bunko `ppocr-manga` layer — `syncLayerCharCounts` mirrors the best
 * non-translation OCR layer's counts onto `db.volumes` so catalog cards,
 * SeriesView totals/estimates, and `series.json` all work without polluting
 * `mokuro_version` or breaking Bunko primary-OCR upgrade gates.
 */
import { db } from '#lib/catalog/db.js';
import { getLayerPages, listLayerMetas } from '#lib/catalog/layer-store.js';
import { isVolumeInstalled } from '#lib/catalog/volume-state.js';
import { isTranslationLayer } from '#lib/reader/edit/layer-kind.js';
import { BROWSER_OCR_LAYER_ID } from '#lib/reader/edit/layer-names.js';
import type { Page, VolumeMetadata, VolumeOcrLayer } from '#lib/types/index.js';
import { buildPageCharCounts } from '#lib/catalog/cloud-ocr-upgrade.js';

/**
 * True when a volume row carries legacy primary OCR (as opposed to being an
 * image-only volume whose text lives only in `volume_ocr_layers`).
 *
 * Deliberately does NOT inspect `character_count`: layer-only volumes populate
 * `character_count` / `page_char_counts` from their active OCR layer for
 * catalog/series stats while keeping `mokuro_version === ''`.
 */
export function hasPrimaryOcrMetadata(
  volume: Pick<VolumeMetadata, 'mokuro_version' | 'ocr_edited_at' | 'ocr_maker'> | null | undefined
): boolean {
  if (!volume) return false;
  return (
    (volume.mokuro_version ?? '').trim() !== '' ||
    !!volume.ocr_edited_at ||
    !!volume.ocr_maker?.engine
  );
}

/**
 * Pick the best non-translation layer to represent an image-only volume's
 * character counts and text views:
 * 1. Complete `ppocr-manga`
 * 2. Any complete `ocr` layer
 * 3. Any complete `edit` layer
 * 4. Incomplete `ppocr-manga`
 * 5. Any incomplete `ocr` layer
 * 6. Any other non-translation layer
 */
export function pickStatsOcrLayer(layers: readonly VolumeOcrLayer[]): VolumeOcrLayer | null {
  const eligible = layers.filter((l) => !isTranslationLayer(l));
  if (eligible.length === 0) return null;
  return (
    eligible.find((l) => l.layer_id === BROWSER_OCR_LAYER_ID && !l.incomplete) ??
    eligible.find((l) => l.kind === 'ocr' && !l.incomplete) ??
    eligible.find((l) => l.kind === 'edit' && !l.incomplete) ??
    eligible.find((l) => l.layer_id === BROWSER_OCR_LAYER_ID) ??
    eligible.find((l) => l.kind === 'ocr') ??
    eligible[0]
  );
}

function sameNumberArray(a: readonly number[] | undefined, b: readonly number[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function pagesHavePrimaryContent(pages: readonly Page[] | undefined): boolean {
  if (!pages?.length) return false;
  return pages.some((p) => (p.blocks?.length ?? 0) > 0 || (p.version ?? '').trim() !== '');
}

/**
 * Recompute `character_count` and `page_char_counts` on `db.volumes` from the
 * best OCR layer when `volumeUuid` is an installed volume with no primary OCR.
 * No-op for volumes that already have primary OCR or are not installed.
 */
export async function syncLayerCharCounts(volumeUuid: string): Promise<void> {
  if (!db.volumes || !db.volume_ocr_layers) return;
  const volume = await db.volumes.get(volumeUuid);
  if (!volume || !isVolumeInstalled(volume) || hasPrimaryOcrMetadata(volume)) return;

  // Defense-in-depth for pre-migration rows whose primary holds text without
  // mokuro_version / ocr_edited_at / ocr_maker set yet.
  if (db.volume_ocr) {
    const primary = await db.volume_ocr.get(volumeUuid);
    if (pagesHavePrimaryContent(primary?.pages)) return;
  }

  const metas = await listLayerMetas(db, volumeUuid);
  const chosen = pickStatsOcrLayer(metas);
  let totalChars = 0;
  let cumulative: number[] = [];
  if (chosen) {
    const pages = await getLayerPages(db, volumeUuid, chosen.layer_id);
    if (pages?.length) {
      const counts = buildPageCharCounts(pages);
      totalChars = counts.totalChars;
      cumulative = counts.cumulative;
    }
  }

  if (
    volume.character_count === totalChars &&
    sameNumberArray(volume.page_char_counts, cumulative)
  ) {
    return;
  }

  await db.volumes.update(volumeUuid, {
    character_count: totalChars,
    page_char_counts: cumulative
  });
}

/**
 * Load the pages that represent a volume's text for non-reader text views
 * (`VolumeTextView`, `SeriesTextView`): primary `volume_ocr` when present and
 * non-empty, else the best non-translation OCR layer (`pickStatsOcrLayer`).
 */
export async function loadEffectiveVolumePages(
  volume: Pick<VolumeMetadata, 'volume_uuid' | 'mokuro_version' | 'ocr_edited_at' | 'ocr_maker'>,
  primaryPages?: Page[]
): Promise<Page[]> {
  const primary = primaryPages ?? (await db.volume_ocr?.get(volume.volume_uuid))?.pages ?? [];
  if (hasPrimaryOcrMetadata(volume) || primary.some((p) => (p.blocks?.length ?? 0) > 0)) {
    return primary;
  }
  if (!db.volume_ocr_layers) return primary;
  const metas = await listLayerMetas(db, volume.volume_uuid);
  const chosen = pickStatsOcrLayer(metas);
  if (!chosen) return primary;
  const layerPages = await getLayerPages(db, volume.volume_uuid, chosen.layer_id);
  return layerPages ?? primary;
}
