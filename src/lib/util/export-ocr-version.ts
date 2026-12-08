/**
 * The mokuro version a user's EXPORT of a volume writes, or null when the
 * export carries no `.mokuro` at all.
 *
 * An image-only volume (`mokuro_version === ''`) can still hold OCR in its
 * primary row: the editor writes there, and so does promoting a layer — the
 * reader's in-browser OCR among them. Its version stays '' on purpose: that is
 * what tells the cloud's gates (the OCR upgrade, the server's primary, the
 * main-sidecar upload) that the volume still owes a server's OCR. An export is
 * the user's own file, so it keeps that text, under the version its pages name
 * (mokuro writes one on every page), else its maker's, else the format version
 * bunko writes.
 *
 * Pure.
 */
import type { Page } from '#lib/types/index.js';

/** bunko's `MOKURO_FORMAT_VERSION` (`bunko-layout/src/sidecar.rs`). */
const MOKURO_FORMAT_VERSION = '0.2.5';

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function exportMokuroVersion(
  volume: { mokuro_version: string; ocr_maker?: { mokuro_version?: string } },
  pages: readonly Page[] | null | undefined
): string | null {
  if (trimmed(volume.mokuro_version)) return volume.mokuro_version;
  if (!pages?.some((page) => (page.blocks?.length ?? 0) > 0)) return null;
  const paged = pages.map((page) => trimmed(page.version)).find(Boolean);
  return paged || trimmed(volume.ocr_maker?.mokuro_version) || MOKURO_FORMAT_VERSION;
}
