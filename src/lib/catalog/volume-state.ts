import type { VolumeMetadata } from '#lib/types/index.js';

/**
 * A volume in the catalog is in one of three states:
 *
 * - **installed** — a `volumes` row with its OCR and image rows behind it. The
 *   only state that can be read, exported, backed up or extracted.
 * - **metadata only** — a `volumes` row without its OCR and image rows, because
 *   the user removed them from this device (`metadata_only`). The metadata, the
 *   thumbnail and above all the `volume_uuid` survive, so the read history keyed
 *   by that uuid keeps counting and the catalog keeps its cover. Nothing can
 *   read its pages.
 * - **placeholder** — no row at all: a volume that only ever existed in the
 *   cloud (`isPlaceholder`, synthesised per listing by `placeholders.ts`).
 *
 * The last two both mean "the pages are not here, offer a download"; only the
 * first means "the pages are here". Either of the two may still be readable
 * from a page folder ({@link isStreamable}), which changes neither answer. Test them through these two helpers instead
 * of the raw flags, so a site is never accidentally written for one of the two
 * absent states and not the other.
 */

/** Are this volume's pages on the device? */
export function isVolumeInstalled(volume: VolumeMetadata): boolean {
  return !volume.isPlaceholder && !volume.metadata_only;
}

/** Does this volume need downloading before it can be read? */
export function needsDownload(
  volume: Pick<VolumeMetadata, 'isPlaceholder' | 'metadata_only'>
): boolean {
  return !!(volume.isPlaceholder || volume.metadata_only);
}

/**
 * Can it be read without being installed, from its page folder in the cloud?
 * A stored marker counts only while `streamOf` (`stream-scope.ts`) says so: the
 * catalog join drops a dead one, and whoever reads raw rows asks it first.
 */
export function isStreamable(
  volume: Pick<VolumeMetadata, 'isPlaceholder' | 'metadata_only' | 'cloudPageFolder' | 'stream'>
): boolean {
  return needsDownload(volume) && !!(volume.cloudPageFolder || volume.stream);
}

/**
 * May the volume get more pages than it has? One read from a page folder without a
 * `.mokuro`: the folder may still be uploading, and nothing says how many are to come.
 */
export function mayGrow(
  volume: Parameters<typeof isStreamable>[0] & Pick<VolumeMetadata, 'mokuro_version'>
): boolean {
  return isStreamable(volume) && volume.mokuro_version === '';
}

/** A volume's page count, for judging a page by: `soFar` when it {@link mayGrow}. */
export type PageTotal = number | { soFar: number };

/** The pages there are now. */
export function pagesNow(total: PageTotal): number {
  return typeof total === 'object' ? total.soFar : total;
}

export function pageTotalOf(
  volume: Parameters<typeof mayGrow>[0] & Pick<VolumeMetadata, 'page_count'>
): PageTotal {
  return mayGrow(volume) ? { soFar: volume.page_count } : volume.page_count;
}

/** May picking this volume open the reader at once? */
export function canOpen(volume: VolumeMetadata): boolean {
  return isVolumeInstalled(volume) || isStreamable(volume);
}

/**
 * A row kept for its history after its files were removed. Placeholders are NOT
 * this: they have no row and no history.
 */
export function isMetadataOnly(volume: VolumeMetadata): boolean {
  return !volume.isPlaceholder && !!volume.metadata_only;
}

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
