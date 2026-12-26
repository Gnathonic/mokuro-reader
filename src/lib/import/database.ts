/**
 * Database Operations for Volume Import
 *
 * Handles atomic writes to IndexedDB for imported volumes.
 * Writes to three tables in a single transaction:
 * - volumes: metadata
 * - volume_ocr: OCR data (pages with text blocks)
 * - volume_files: image files
 */

import { db } from '#lib/catalog/db.js';
import { mainMakerOfFile } from '#lib/reader/edit/ocr-label.js';
import { deleteLayersOfVolume, layerTables } from '#lib/catalog/layer-store.js';
import { requestPersistentStorage } from '#lib/util/upload.js';
import { sanitizeTitleSegment } from '#lib/util/sanitize-title.js';
import type { ProcessedVolume } from './types';
import type { StreamMarker, VolumeMetadata, VolumeOCR } from '#lib/types/index.js';
import { naturalSort } from '#lib/util/natural-sort.js';
import { isVolumeInstalled } from '#lib/catalog/volume-state.js';

/**
 * The uuids of every volume row filed under a stored series title — keys only,
 * through the `series_title` index, never a row read.
 */
export async function seriesVolumeUuids(seriesTitle: string): Promise<string[]> {
  const keys = await db.volumes.where('series_title').equals(seriesTitle).primaryKeys();
  return keys.map(String);
}

/**
 * Is this volume already INSTALLED?
 *
 * The import's duplicate check, so a row whose files were removed from the
 * device does not count: re-importing that volume is exactly how the user gets
 * its pages back, and the save fills the retained row (same uuid, so the read
 * history stays attached) instead of adding a second one.
 *
 * @param volumeUuid - The volume UUID to check
 * @returns True if the volume exists with its files
 */
export async function volumeExists(volumeUuid: string): Promise<boolean> {
  const existing = await db.volumes.get(volumeUuid);
  return existing !== undefined && isVolumeInstalled(existing);
}

/**
 * The title a volume is actually stored under: sanitized unless the caller asked
 * to preserve it (see `saveVolume`), and never empty. Exported because callers
 * that key other records off the stored series title (the `series.json` import)
 * must use exactly the same value.
 */
export function storedTitleSegment(raw: string, preserveTitles?: boolean): string {
  return (preserveTitles ? raw : sanitizeTitleSegment(raw)) || 'Untitled';
}

/**
 * What `saveVolume` committed, in EXACTLY the shape the database now holds.
 *
 * This is the byte-identity contract the import-time sidecar backfill relies
 * on: `metadata` is the very row written to `db.volumes` (including a
 * reinstall's merged-in thumbnail), and `ocrPages` is the very array written
 * to `volume_ocr` — `cumulativeChars` already stripped. Serializing a
 * `.mokuro` from these through `buildVolumeSidecarsFromData` produces the
 * same bytes `loadVolumeSidecars` would later produce from the database, so
 * an import-time upload and a future backup agree on size to the byte.
 */
export interface SavedVolumeData {
  /** The row written to `db.volumes`, post any reinstall merge. */
  metadata: VolumeMetadata;
  /** The pages array written to `volume_ocr` (`cumulativeChars` stripped). */
  ocrPages: unknown[];
}

/**
 * After an install or a delete: the pages this device kept of the volume's page
 * folder go. The folder in the cloud is not touched. Outside the transaction,
 * and never a reason for the save or the delete to fail.
 */
async function dropPagesOf(stream: StreamMarker | undefined): Promise<void> {
  if (!stream) return;
  try {
    const { dropStreamedPages } = await import('#lib/reader/pages/index.js');
    await dropStreamedPages(stream.account_scope, stream.path);
  } catch (error) {
    console.warn('[Streaming] pages kept of a volume not dropped:', error);
  }
}

/**
 * Save a processed volume to the database
 *
 * Performs an atomic write to all three tables.
 * Will fail if the volume already exists (duplicate prevention).
 *
 * @param volume - The processed volume to save
 * @param options.preserveTitles - Keep the titles EXACTLY as provided instead
 *   of sanitizing them. Set by cloud downloads: their titles come from the
 *   remote path / legacy .mokuro, and rewriting them here would break the
 *   stored-title === cloud-path identity every cloud lookup relies on (the
 *   volume would read as un-backed-up and renames would miss its files).
 *   Legacy titles get sanitized later, at rename time, where the rename
 *   machinery moves the cloud files along with the title.
 * @param options.beforeWrite - Runs INSIDE the save's transaction, once the row
 *   is final (titles included, after a reinstall kept its stored ones) and
 *   before anything is written. A check made here and the write are one
 *   transaction, so nothing can land between them. When it is given, the
 *   transaction also spans `series_metadata` and `series_index`, which it may
 *   read. It may await ONLY Dexie operations on those tables and the volume
 *   tables: any other await lets the transaction commit early, and the write
 *   then fails with `TransactionInactiveError`. If it throws, nothing is saved.
 * @returns The exact objects committed — see {@link SavedVolumeData}. A cloud
 *   download feeds these straight to the import-time sidecar backfill
 *   (`queueSidecarBackfillFromImport`) so it can serialize the `.mokuro` from
 *   the DB-shaped data without re-reading what was just written.
 * @throws If the volume already exists or if the transaction fails
 */
export async function saveVolume(
  volume: ProcessedVolume,
  options?: {
    preserveTitles?: boolean;
    /**
     * Take the place of an installed volume with this uuid, layers included. In
     * the save's own transaction, so a save that fails leaves the old one whole.
     */
    replaceInstalled?: boolean;
    beforeWrite?: (row: VolumeMetadata) => Promise<void>;
    /**
     * Runs once the volume is stored, before anything goes by that. If it throws, the
     * save is taken back and fails with that error: the volume's row is what it was, or
     * none. For pages that are files somebody else may write to: the browser copies them
     * during the save and does not notice when one changes meanwhile. Not together with
     * `replaceInstalled`: what was replaced would not come back.
     */
    checkSaved?: () => Promise<void>;
  }
): Promise<SavedVolumeData> {
  const { metadata, ocrData, fileData } = volume;
  const canonicalVolumeUuid = metadata.volumeUuid;

  // Ask, never wait: Firefox answers this request with a permission prompt, and
  // the promise stays pending until the user responds — an awaited request left
  // every Firefox import sitting at "Importing…" behind an unanswered doorhanger.
  // (Each import entry point already asks from its user gesture; this is the
  // backstop for callers that do not.)
  void requestPersistentStorage();

  // Sort files by name for consistent ordering
  const sortedFiles = Object.fromEntries(
    Object.entries(fileData.files).sort(([aKey], [bKey]) => naturalSort(aKey, bKey))
  );

  // Calculate page_char_counts from pages
  const pageCharCounts = ocrData.pages.map((page) => page.cumulativeChars);

  const mainMaker = mainMakerOfFile(metadata.ocrProvenance, metadata.mokuroVersion);

  // Convert ProcessedMetadata to VolumeMetadata format
  const volumeMetadata: VolumeMetadata = {
    mokuro_version: metadata.mokuroVersion || '',
    series_title: storedTitleSegment(metadata.series, options?.preserveTitles),
    series_uuid: metadata.seriesUuid,
    volume_title: storedTitleSegment(metadata.volume, options?.preserveTitles),
    volume_uuid: metadata.volumeUuid,
    page_count: metadata.pageCount,
    character_count: metadata.chars,
    page_char_counts: pageCharCounts,
    thumbnail:
      metadata.thumbnail instanceof Blob
        ? metadata.thumbnail instanceof File
          ? metadata.thumbnail
          : new File([metadata.thumbnail], 'thumbnail', {
              type: metadata.thumbnail.type || 'image/jpeg'
            })
        : undefined,
    thumbnail_width: metadata.thumbnailWidth,
    thumbnail_height: metadata.thumbnailHeight,
    missing_pages: metadata.missingPages,
    missing_page_paths: metadata.missingPagePaths,
    spine_width: metadata.spineWidth,
    // A `put` below replaces the whole row, so a reinstall from different
    // bytes can never keep a stale hash: it is set here or absent.
    ...(metadata.mokuroSha256 ? { mokuro_sha256: metadata.mokuroSha256 } : {}),
    ...(metadata.mokuroSha256 && metadata.mokuroCloud
      ? { mokuro_sha256_cloud: metadata.mokuroCloud }
      : {}),
    // Same rule: the file's block or none, never a previous install's.
    ...(metadata.ocrProvenance ? { ocr_provenance: [metadata.ocrProvenance] } : {}),
    // What made this main (names the primary); unknown for an EDITED main.
    ...(mainMaker ? { ocr_maker: mainMaker } : {})
  };

  // Strip cumulativeChars (it's stored in page_char_counts) — this is the
  // DB shape of the pages, and the ONLY shape a `.mokuro` may ever be
  // serialized from (see `SavedVolumeData`).
  const pagesForDb = ocrData.pages.map(({ cumulativeChars, ...page }) => page);

  // Write to all 3 tables atomically. A `beforeWrite` check reads the series
  // tables too, so they join the transaction only then.
  const beforeWrite = options?.beforeWrite;
  const replaceInstalled = options?.replaceInstalled === true;
  const tables = [
    db.volumes,
    db.volume_ocr,
    db.volume_files,
    ...(beforeWrite ? [db.series_metadata, db.series_index] : []),
    ...(replaceInstalled ? layerTables(db) : [])
  ];
  let endedStream: StreamMarker | undefined;
  let before: { row?: VolumeMetadata; ocr?: VolumeOCR } = {};
  await db.transaction('rw', tables, async () => {
    if (replaceInstalled) {
      const old = await db.volumes.get(canonicalVolumeUuid);
      if (old && isVolumeInstalled(old)) {
        endedStream = old.stream;
        await deleteRowsOf(canonicalVolumeUuid);
      }
    }

    const [existingVolume, existingOcr, existingFiles] = await Promise.all([
      db.volumes.get(canonicalVolumeUuid),
      db.volume_ocr.get(canonicalVolumeUuid),
      db.volume_files.get(canonicalVolumeUuid)
    ]);

    before = { row: existingVolume, ocr: existingOcr };

    // An INSTALLED row is a real duplicate. A metadata-only row is not: this
    // save is the reinstall, and it fills that row.
    if (existingVolume && isVolumeInstalled(existingVolume)) {
      throw new Error(`Volume ${canonicalVolumeUuid} already exists in database`);
    }

    if (existingVolume) {
      // A reviewed image-only volume restored onto the row it already was
      // (#285) keeps that row's titles, and the caller sees what was stored.
      if (metadata.keepStoredTitles) {
        volumeMetadata.series_title = existingVolume.series_title;
        volumeMetadata.series_uuid = existingVolume.series_uuid;
        volumeMetadata.volume_title = existingVolume.volume_title;
        metadata.series = existingVolume.series_title;
        metadata.seriesUuid = existingVolume.series_uuid;
        metadata.volume = existingVolume.volume_title;
      }
      // Reinstall: the retained cover is already the right one, so keep it when
      // the archive did not bring its own rather than re-deriving it from page 1.
      if (!volumeMetadata.thumbnail && existingVolume.thumbnail) {
        volumeMetadata.thumbnail = existingVolume.thumbnail;
        volumeMetadata.thumbnail_width = existingVolume.thumbnail_width;
        volumeMetadata.thumbnail_height = existingVolume.thumbnail_height;
      }
      // Same rule for the archive size: a `put` replaces the whole row, and an
      // import that does not know how big the `.cbz` was must not erase the
      // size the row was already carrying.
      if (!volumeMetadata.archive_size && existingVolume.archive_size) {
        volumeMetadata.archive_size = existingVolume.archive_size;
      }
    }

    // The row is final here; nothing has been written yet.
    if (beforeWrite) await beforeWrite(volumeMetadata);

    // Clean up stale rows left behind by an interrupted delete before re-importing.
    if (existingOcr) {
      await db.volume_ocr.delete(canonicalVolumeUuid);
    }

    if (existingFiles) {
      await db.volume_files.delete(canonicalVolumeUuid);
    }

    if (existingVolume) {
      endedStream = existingVolume.stream;
      // `put` replaces the whole row, which is what clears `metadata_only` and
      // `stream`: a row written with its files is installed by definition.
      await db.volumes.put(volumeMetadata);
    } else {
      await db.volumes.add(volumeMetadata);
    }

    // Write OCR data (already DB-shaped, see above)
    await db.volume_ocr.add({
      volume_uuid: canonicalVolumeUuid,
      pages: pagesForDb as any // Cast to any since Page type is stricter
    });

    // Write files
    await db.volume_files.add({
      volume_uuid: canonicalVolumeUuid,
      files: sortedFiles
    });
  });

  try {
    await options?.checkSaved?.();
  } catch (error) {
    await takeBackSave(canonicalVolumeUuid, before);
    throw error;
  }

  await dropPagesOf(endedStream);

  // Import-time thumbnail generation can fail for some files.
  // Trigger best-effort background recovery so UI placeholders resolve
  // without requiring navigation or refresh.
  if (
    !volumeMetadata.thumbnail ||
    !volumeMetadata.thumbnail_width ||
    !volumeMetadata.thumbnail_height
  ) {
    db.processThumbnails(1).catch((error) => {
      console.error('Failed to recover missing thumbnail after import:', error);
    });
  }

  // Deliberately NO backfill nomination for local imports (reverted): a local
  // importer's cloud provider is invariably absent, read-only, or
  // server-compiled — the writable gate skips all three, so the nomination
  // only ever no-oped. Cloud downloads nominate from `download-queue.ts`,
  // and the listing-load sweep remains the catch-all for installed volumes.
  return { metadata: volumeMetadata, ocrPages: pagesForDb };
}

/** The row as it was, not merely `metadata_only`: with its own cover, counts and stream. */
async function takeBackSave(
  volumeUuid: string,
  before: { row?: VolumeMetadata; ocr?: VolumeOCR }
): Promise<void> {
  await db.transaction('rw', [db.volumes, db.volume_ocr, db.volume_files], async () => {
    await db.volume_files.delete(volumeUuid);
    await (before.row ? db.volumes.put(before.row) : db.volumes.delete(volumeUuid));
    await (before.ocr ? db.volume_ocr.put(before.ocr) : db.volume_ocr.delete(volumeUuid));
  });
}

/**
 * Remove a volume's files from this device, keeping the volume.
 *
 * The heavy rows (OCR and images) go; the `volumes` row stays, flagged
 * `metadata_only`. That row is the volume's history: the read state, the
 * re-read count and the AniList push bookkeeping are all keyed by
 * `volume_uuid`, and the thumbnail lives inline on it, so keeping it is what
 * makes "remove from device" cost only disk — the catalog still shows the
 * cover, the stats still count, and re-downloading fills the same row.
 *
 * @param volumeUuid - The volume UUID whose files to remove
 */
export async function removeVolumeFiles(volumeUuid: string): Promise<void> {
  let endedStream: StreamMarker | undefined;
  // The volume's layers (both layer tables) stay — see deleteVolumeCompletely.
  await db.transaction('rw', [db.volumes, db.volume_ocr, db.volume_files], async () => {
    endedStream = (await db.volumes.get(volumeUuid))?.stream;
    await db.volume_ocr.delete(volumeUuid);
    await db.volume_files.delete(volumeUuid);
    // A marker says that the text is here; without it the listing alone decides.
    await db.volumes.update(volumeUuid, {
      metadata_only: true,
      ...(endedStream ? { stream: undefined } : {})
    });
  });
  await dropPagesOf(endedStream);
}

/**
 * Delete a volume from the database entirely
 *
 * Removes all data for a volume from every table that holds any (the three
 * volume tables and both layer tables) atomically — the row included, so nothing is left to attach history to. Used by the delete
 * confirmations when the user also asked to forget the stats.
 *
 * @param volumeUuid - The volume UUID to delete
 * @param when - Asked inside the transaction, with the row as it is now. False
 *   deletes nothing: for a caller that decided on a row it read before, which an
 *   install may have filled since.
 */
export async function deleteVolumeCompletely(
  volumeUuid: string,
  when?: (row: VolumeMetadata) => boolean
): Promise<void> {
  let endedStream: StreamMarker | undefined;
  await db.transaction(
    'rw',
    [db.volumes, db.volume_ocr, db.volume_files, ...layerTables(db)],
    async () => {
      const row = await db.volumes.get(volumeUuid);
      if (when && !(row && when(row))) return;
      endedStream = row?.stream;
      await deleteRowsOf(volumeUuid);
    }
  );
  await dropPagesOf(endedStream);
}

/** Within the caller's transaction, which spans the volume tables and both layer tables. */
async function deleteRowsOf(volumeUuid: string): Promise<void> {
  await db.volumes.delete(volumeUuid);
  await db.volume_ocr.delete(volumeUuid);
  await db.volume_files.delete(volumeUuid);
  // Layers are OCR, not pages: they go only when the volume itself goes
  // (`removeVolumeFiles` keeps them, like the row and its history).
  // Metadata AND pages rows: an orphaned pages row is a volume of OCR that
  // nothing would ever list or delete again.
  await deleteLayersOfVolume(db, volumeUuid);
}
