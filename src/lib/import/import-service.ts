/**
 * Import Service
 *
 * Main entry point for importing volumes from local files.
 * Orchestrates the pairing, routing, processing, and database operations.
 */

import { writable, get } from 'svelte/store';
import { pairMokuroWithSources } from './pairing';
import {
  archiveSourceLabel,
  isThumbnailSidecarPath,
  joinTitlePath,
  planArchiveListing,
  prescanArchives,
  stripArchiveExtension,
  type ListedEntry
} from './archive-listing';
import { decideImportRouting } from './routing';
import { processVolume, parseMokuroFile, matchImagesToPages } from './processing';
import { storedTitleSegment, volumeExists } from './database';
import {
  applyImportedSeriesFiles,
  collectSeriesFileFromBytes,
  collectSeriesFileFromFile,
  dropLinkSeriesFiles,
  recordImportedSeriesTitle,
  recordSeriesFile,
  resetImportedSeriesFiles,
  saveLinkVolume,
  type LinkSeriesGuard,
  type PendingSeriesFile
} from './series-file-import';
import { isSeriesFilePath } from '#lib/metadata/series-file.js';
import { hasWritableNonServerProvider } from '#lib/metadata/series-backfill.js';
import { scheduleSeriesFileWrite } from '#lib/metadata/series-file-sync.js';
import { createLocalQueueItem, requiresWorkerDecompression } from './local-provider';
import type {
  ArchiveReview,
  FileEntry,
  PairedSource,
  ImportQueueItem,
  DecompressedVolume,
  ProcessedVolume
} from './types';
import { isImageExtension, parseFilePath, isSystemFile } from './types';
import { getImportUiBridge, type MissingFilesInfo } from './import-ui';
import { showBackgroundNotice } from '#lib/util/error-notice.js';
import {
  applyStashedLayersFor,
  attachLayerFile,
  clearStashedLayerEntries,
  extractLayerEntries,
  stashLayerEntries
} from '#lib/reader/edit/layer-import.js';
import type { ImportNames } from './image-only-naming';
import {
  groupCandidates,
  nameGroup,
  type ReviewCandidate,
  type ReviewGroup
} from './image-only-review';
import { skipAllRemaining, type GroupDecision } from './review-session';
import { miscSettings } from '#lib/settings/misc.js';
import {
  existingVolumeCount,
  matchLibraryVolumes,
  noteVolumesInFlight,
  settleVolumesInFlight
} from './library-series';
import { generateUUID } from '#lib/util/uuid.js';
import { requestPersistentStorage } from '#lib/util/upload.js';
import { worksCallsOffOneByOne } from '#lib/util/sync/providers/filesystem/folder-calls.js';
import { planVolumeEntries, type VolumeExtractDef } from './archive-extraction';
import { ArchiveUnreadableError, isQuotaError } from './archive-limits';
import { assertReadable, readArchive, storableFiles } from './archive-reader';

// ============================================
// QUEUE STORE
// ============================================

/**
 * Import queue store for tracking import progress
 */
export const importQueue = writable<ImportQueueItem[]>([]);

/**
 * Currently processing item
 */
export const currentImport = writable<ImportQueueItem | null>(null);

/**
 * Whether an import is in progress
 */
export const isImporting = writable<boolean>(false);

// ============================================
// PROGRESS TRACKER SYNC
// ============================================

/**
 * Add an import item to the global progress tracker
 */
function addToProgressTracker(item: ImportQueueItem): void {
  getImportUiBridge().addProgress(
    `import-${item.id}`,
    `Importing ${item.displayTitle}`,
    'Queued',
    0
  );
}

/**
 * Update an import item's progress in the global tracker
 */
function updateProgressTracker(id: string, status: string, progress: number): void {
  getImportUiBridge().updateProgress(`import-${id}`, status, progress);
}

/**
 * Remove an import item from the global progress tracker
 */
function removeFromProgressTracker(id: string): void {
  getImportUiBridge().removeProgress(`import-${id}`);
}

/** Why nothing was imported although nothing went wrong. */
type NoFailure = 'cancelled' | 'already here';

/**
 * Report an import that brought nothing in: a notice with the reason, and the
 * progress tracker's row for a moment longer. A volume that is already here
 * never hides a failure still on screen, and an import the user cancelled is no
 * news to them.
 */
function reportImportError(
  item: ImportQueueItem,
  error: string | undefined,
  noFailure?: NoFailure
): void {
  const reason = error || 'Unknown error';
  updateProgressTracker(item.id, `Failed: ${reason}`, 0);
  if (noFailure === 'already here') showBackgroundNotice(reason);
  if (!noFailure) {
    getImportUiBridge().notifyError(`Import failed: ${item.displayTitle} — ${reason}`);
  }
  // Remove after delay so user can see the error
  setTimeout(() => {
    removeFromProgressTracker(item.id);
  }, 5000);
}

// ============================================
// FILE CONVERSION
// ============================================

/**
 * Convert File objects to FileEntry format
 */
function filesToEntries(files: File[]): FileEntry[] {
  const sourceStems = new Set(
    files
      .map((file) => file.webkitRelativePath || file.name)
      .map((path) => path.split('/').pop() || path)
      .map((name) => {
        const lower = name.toLowerCase();
        if (lower.endsWith('.mokuro.gz')) return name.slice(0, -10);
        if (lower.endsWith('.mokuro')) return name.slice(0, -7);
        if (/\.(cbz|zip|cbr|rar|7z)$/i.test(name))
          return name.replace(/\.(cbz|zip|cbr|rar|7z)$/i, '');
        return '';
      })
      .filter(Boolean)
      .map((stem) => stem.toLowerCase())
  );

  return files
    .map((file) => {
      // Use webkitRelativePath if available, otherwise use name
      const path = file.webkitRelativePath || file.name;
      return { path, file };
    })
    .filter((entry) => !isThumbnailSidecarPath(entry.path, sourceStems));
}

function getThumbnailCandidatePaths(basePath: string): string[] {
  return [`${basePath}.webp`];
}

/** The last import batch number handed out (`PairedSource.batch`). */
let lastBatch = 0;

/**
 * Batches whose remaining reviews are settled without asking (#285): "Skip all
 * remaining" skips the rest of that import — the archives a series pack still
 * holds included, whose steps the queue would only raise later — and a cancel
 * also drops whatever the review would still have queued. Cleared once
 * nothing is left to import.
 */
const skippedBatches = new Map<number, 'skip' | 'cancel'>();

/** Set while a cancel skips the open review: those skips are cancels. */
let cancelling = false;

/** A skip decision for `batch`: "all remaining" settles its later reviews too. */
function noteSkipAll(batch: number | undefined, decision: GroupDecision): void {
  if (batch === undefined || decision.action !== 'skip' || !decision.all) return;
  if (skippedBatches.get(batch) !== 'cancel')
    skippedBatches.set(batch, cancelling ? 'cancel' : 'skip');
}

/**
 * Sources found inside `parent` belong to its import — and carry its
 * `series.json` guard: an archive nested in a deep-linked one is the link's too.
 */
function inheritBatch(
  sources: PairedSource[] | undefined,
  parent: PairedSource
): PairedSource[] | undefined {
  for (const s of sources ?? []) {
    if (parent.batch !== undefined) s.batch ??= parent.batch;
    if (parent.seriesGuard) s.seriesGuard ??= parent.seriesGuard;
  }
  return sources;
}

/** The uuids of the reviewed volumes `pairings` were named with. */
function namedUuids(pairings: PairedSource[]): string[] {
  return pairings.flatMap((p) => (p.importNames ? [p.importNames.uuid] : []));
}

/** The reviewed names a queued source carries (#285). */
function carriedNames(source: PairedSource): ImportNames[] {
  return [
    ...(source.importNames ? [source.importNames] : []),
    ...(source.archiveReview ? source.archiveReview.names.values() : [])
  ];
}

/** The uuids of the reviewed volumes a queued source carries. */
function carriedUuids(source: PairedSource): string[] {
  return carriedNames(source).map((n) => n.uuid);
}

/** Volume uuids whose import review requested local OCR once saved. */
const ocrQueuedOnImport = new Set<string>();

/** Approved volumes now on their way: they count toward their series until they land. */
function noteApproved(names: Iterable<ImportNames>, decision?: GroupDecision): void {
  // A restored volume already has its row (under its own series).
  const list = [...names];
  noteVolumesInFlight(list.filter((n) => !n.restore));
  if (decision?.action === 'import' && decision.queueOcr) {
    for (const { uuid } of list) ocrQueuedOnImport.add(uuid);
  }
}

function settleInFlight(uuids: Iterable<string>): void {
  const list = [...uuids];
  for (const uuid of list) ocrQueuedOnImport.delete(uuid);
  settleVolumesInFlight(list);
}

/**
 * Image-only review groups offered but not decided yet (#285). An approval
 * still has volumes to save, so they keep a batch's `series.json` waiting.
 */
let pendingReviewGroups = 0;

/**
 * Volumes being imported OUTSIDE the queue right now: a lone drop processed
 * directly, a deep link. While one runs, the queue does not start (it resumes
 * when the last one ends) and no second direct import starts — one archive's
 * images in memory at a time, whichever path it came by.
 */
let directImports = 0;

/**
 * Is work still outstanding — queued, processing (in the queue or directly),
 * or waiting in review?
 *
 * Deliberately NOT `queue.length === 0`: failed items stay in the store until
 * the user clears them, and a pinned `error` item must not stop later imports
 * from applying their `series.json` (the pending files would then sit in the
 * batch and risk being keyed to an unrelated import).
 */
function hasUnfinishedImports(): boolean {
  return (
    // The running queue item first: its status is whatever its last progress
    // report said ('Scanning archive...'), not 'processing', so the store
    // alone would call the queue idle mid-item — and a lone drop would then
    // run directly beside it, and any finished import would drain the batch
    // under it. `processQueue` clears the flag before its own check.
    processingQueue ||
    pendingReviewGroups > 0 ||
    directImports > 0 ||
    get(importQueue).some((item) => item.status === 'queued' || item.status === 'processing')
  );
}

/** A direct import starts: the queue waits for it (one archive at a time). */
function beginDirectImport(): void {
  directImports++;
}

/** A direct import ends. Whatever was queued meanwhile waited for it. */
function endDirectImport(): void {
  directImports = Math.max(0, directImports - 1);
  if (directImports === 0 && get(importQueue).some((item) => item.status === 'queued')) {
    void processQueue();
  }
  wakeTurnWaiters();
}

/** Deep links waiting for the running import to end (`waitForImportTurn`). */
let turnWaiters: (() => void)[] = [];

function wakeTurnWaiters(): void {
  const waiting = turnWaiters;
  turnWaiters = [];
  for (const wake of waiting) wake();
}

/**
 * Resolves once nothing is being imported — neither the queue nor a direct
 * import — so the caller can start its own direct import at once (no await in
 * between): one archive in memory at a time. Whatever queued meanwhile goes
 * first; the queue in turn waits for the caller's import to end.
 */
async function waitForImportTurn(): Promise<void> {
  while (processingQueue || directImports > 0) {
    await new Promise<void>((resolve) => turnWaiters.push(resolve));
  }
}

/**
 * Resolves once no import is running, queued or waiting for its review — so
 * whatever a finished import left for later (the archives found inside it) has
 * been dealt with too. For letting go of what an import's files point at.
 */
export async function importsSettled(): Promise<void> {
  while (hasUnfinishedImports()) {
    // Woken by the queue and by direct imports; a review that is answered with
    // nothing to import wakes no one, hence the clock.
    await Promise.race([
      new Promise<void>((resolve) => turnWaiters.push(resolve)),
      new Promise<void>((resolve) => setTimeout(resolve, 5_000))
    ]);
  }
}

/**
 * Note the series title a saved volume ended up under, so a `series.json` that
 * came with this import can be keyed to it once the batch is done.
 *
 * Also the disk-import half of the install trigger (`download-queue.ts`'s
 * `processVolumeData` is the cloud half): a volume imported from disk carries
 * measured page/char counts that a published 0/0 no-metadata entry for the
 * same archive is waiting on, and without a schedule here nothing publishes
 * them — installing was the one event that never scheduled a `series.json`
 * write. Same shape as the cloud half: the 2 s per-series debounce coalesces
 * a batch import into ~one write, the gate keeps read-only and
 * server-compiled providers untouched, and a series the cloud does not hold
 * is dropped by the write's own fire-time gates.
 */
function noteImportedVolume(processed: ProcessedVolume, batch: number | undefined): void {
  const seriesTitle = savedTitle(processed);
  const uuid = processed.metadata.volumeUuid;
  const shouldQueueOcr =
    ocrQueuedOnImport.delete(uuid) ||
    (processed.metadata.imageOnly && get(miscSettings).browserOcrOnImport);
  // Saved: its series counts it from the database now.
  settleInFlight([uuid]);
  recordImportedSeriesTitle(seriesTitle, uuid, batch);
  // Layer files that rode beside this volume in the batch attach now that its
  // row exists. Never throws; a layer that finds no volume simply stays behind.
  void applyStashedLayersFor(uuid, processed.metadata.volume);
  if (hasWritableNonServerProvider()) {
    scheduleSeriesFileWrite(seriesTitle);
  }
  if (shouldQueueOcr && processed.metadata.imageOnly) {
    const title = storedTitleSegment(processed.metadata.volume);
    void import('#lib/browser-ocr/run-action.js')
      .then(({ startBrowserOcr }) =>
        startBrowserOcr({ volume_uuid: uuid, volume_title: title }, { skipConfirm: true })
      )
      .catch((error) => console.error('[Import] Failed to queue local OCR:', error));
  }
}

/** The series title `saveVolume` stores a processed volume under. */
function savedTitle(processed: ProcessedVolume): string {
  return storedTitleSegment(processed.metadata.series);
}

// ============================================
// ARCHIVE READING (`archive-reader.ts`)
// ============================================

interface DecompressedEntry {
  filename: string;
  data: ArrayBuffer;
}

/**
 * Which entries a small read takes: an extension match OR a path match.
 */
interface ExtractFilter {
  extensions?: string[];
  pathPrefixes?: string[];
}

function matchesExtractFilter(filename: string, filter: ExtractFilter): boolean {
  if (filter.extensions?.length) {
    const ext = filename.split('.').pop()?.toLowerCase() || '';
    if (filter.extensions.includes(ext)) return true;
  }
  if (filter.pathPrefixes?.length) {
    for (const prefix of filter.pathPrefixes) {
      if (filename.startsWith(prefix + '/') || filename === prefix) return true;
    }
  }
  return !filter.extensions?.length && !filter.pathPrefixes?.length;
}

/**
 * An archive's entry names (system files left out), with the bytes of the
 * entries `read` selects and an empty buffer for every other one.
 *
 * For the SMALL files of an archive only — OCR files, `series.json`, cover
 * sidecars: their bytes are held in memory. Pages never come through here;
 * they are Files from `withArchiveFiles`.
 */
async function listArchive(archiveFile: File, read?: ExtractFilter): Promise<DecompressedEntry[]> {
  const reader = await readArchive(archiveFile);
  const names = reader.entries
    .map((entry) => entry.filename)
    .filter((filename) => !isSystemFile(filename));
  const wanted = new Set(
    read ? names.filter((filename) => matchesExtractFilter(filename, read)) : []
  );
  const bytes = wanted.size > 0 ? await reader.read(wanted) : new Map<string, ArrayBuffer>();
  const entries: DecompressedEntry[] = [];
  for (const filename of names) {
    const data = bytes.get(filename);
    // An entry that was wanted and could not be read is left out, as a failed extraction always was.
    if (data) entries.push({ filename, data });
    else if (!wanted.has(filename)) entries.push({ filename, data: new ArrayBuffer(0) });
  }
  return entries;
}

/**
 * A failure of the storage under a File, not of the volume: worth one more careful try.
 * So is a page that cannot be read when `scratch` space holds some of them. The caller
 * has made sure of the picked file.
 */
function isStorageFailure(error: unknown, scratch: boolean): boolean {
  if (error instanceof ArchiveUnreadableError) return scratch;
  return (
    typeof DOMException !== 'undefined' &&
    error instanceof DOMException &&
    ['NotReadableError', 'NotFoundError', 'DataCloneError', 'UnknownError', 'AbortError'].includes(
      error.name
    )
  );
}

/**
 * Run `use` with Files for the entries `paths` of `archiveFile`, and let go of
 * whatever is behind those Files once it returns — so `use` must have SAVED
 * them (IndexedDB copies) or be done with them.
 *
 * The Files point at bytes on disk wherever the browser allows
 * (`archive-reader.ts`); when storing them fails, `use` runs once more with
 * every page copied into memory first, as imports always worked before.
 */
async function withArchiveFiles<T>(
  archiveFile: File,
  paths: Iterable<string>,
  onProgress: ((done: number, total: number) => void) | undefined,
  use: (files: Map<string, File>) => Promise<T>
): Promise<T> {
  const reader = await readArchive(archiveFile);
  const wanted = [...paths];
  const extracted = await reader.files(wanted, { onProgress });
  try {
    return await use(extracted.files);
  } catch (error) {
    // A File that points into the archive fails wherever it is used, the save
    // included. Say so when the archive is what is gone.
    await assertReadable([archiveFile]);
    if (!extracted.retryable || !isStorageFailure(error, extracted.scratch)) throw error;
    console.warn('[Archive Import] Storing pages from disk failed; copying them instead:', error);
  } finally {
    await extracted.release();
  }
  const copied = await reader.files(wanted, { onProgress, careful: true });
  try {
    return await use(copied.files);
  } finally {
    await copied.release();
  }
}

/**
 * Process an archive using streaming extraction for memory efficiency.
 * Opens archive once to scan + extract mokuro files, then streams images.
 *
 * @param archiveTitlePath - Where the archive itself sits, extension dropped
 *   (what its image-only volumes are grouped and identified by); defaults to
 *   the file's own picked path. A nested archive passes its outer archive's
 *   path + its own.
 * @param review - Names approved in the pre-import review; without it,
 *   image-only volumes are reviewed here (nested archives, unlisted archives,
 *   deep links).
 * @param batch - The import this archive belongs to (`PairedSource.batch`).
 * @param reviewed - Collects the uuids of the image-only volumes approved for
 *   this archive, so the caller can settle them however this ends.
 * @param seriesGuard - The guard a `series.json` inside this archive is
 *   collected with (`PairedSource.seriesGuard`).
 */
async function processArchiveContents(
  archiveFile: File,
  externalMokuroFile: File | null,
  onProgress?: (status: string, progress: number) => void,
  archiveTitlePath?: string,
  review?: ArchiveReview,
  batch?: number,
  reviewed: string[] = [],
  seriesGuard?: LinkSeriesGuard
): Promise<{
  success: boolean;
  error?: string;
  noFailure?: NoFailure;
  /** Nothing imported because the review skipped everything it held. */
  skipped?: boolean;
  nestedSources?: PairedSource[];
}> {
  onProgress?.('Scanning archive...', 5);

  // PASS 1: Single pass - list ALL files and extract mokuro files only
  // Uses listAllExtractFiltered to scan file list while extracting mokuro content
  const scanEntries = await listArchive(archiveFile, { extensions: ['mokuro'] });

  onProgress?.('Analyzing structure...', 15);

  // The same names → pairings step the pre-import scan runs
  // (archive-listing.ts), here with the `.mokuro` bytes in hand.
  const archivePath =
    archiveTitlePath ?? stripArchiveExtension(archiveFile.webkitRelativePath || archiveFile.name);
  const plan = await planArchiveListing(
    scanEntries,
    { name: archiveFile.name, titlePath: archivePath },
    externalMokuroFile
  );
  for (const warning of plan.warnings) console.warn('[Archive Import]', warning);
  // `<stem>.<id>.mokuro` entries beside a volume are its OCR layers, not
  // volumes of their own: hold them until the volume is saved.
  stashLayerEntries(plan.layerEntries);
  const { mokuroPairings, imageOnlyPairings, nestedArchivePaths, seriesFilePaths } = plan;

  // Image-only volumes: named in the pre-import review when the archive was
  // listed before it was queued; otherwise reviewed now (#285).
  let confirmedImageOnlyPairings: PairedSource[] = [];
  const reviewOutcome: { error?: string } = {};
  if (imageOnlyPairings.length > 0) {
    const approved = review
      ? namesFromReview(imageOnlyPairings, plan.innerPaths, review)
      : await reviewInQueue(imageOnlyPairings, archiveFile, plan.innerPaths, batch, reviewOutcome);
    confirmedImageOnlyPairings = imageOnlyPairings.filter((pairing) => {
      pairing.importNames = approved.get(pairing.id);
      return pairing.importNames !== undefined;
    });
    reviewed.push(...namedUuids(confirmedImageOnlyPairings));
  }

  // Combine confirmed pairings
  const allPairings = [...mokuroPairings, ...confirmedImageOnlyPairings];

  // Extract embedded thumbnail sidecars (small files) for matched volumes only.
  // We keep this separate from image extraction so sidecars do not become pages.
  const thumbnailCandidates = new Set<string>();
  const pairingThumbPaths = new Map<string, string[]>();
  for (const pairing of allPairings) {
    const candidates = getThumbnailCandidatePaths(pairing.basePath);
    pairingThumbPaths.set(pairing.id, candidates);
    for (const candidate of candidates) {
      thumbnailCandidates.add(candidate);
    }
  }

  // One targeted pass for the small files we only listed so far: the thumbnail
  // sidecars of the matched volumes and any `series.json` in the archive.
  const thumbnailByPath = new Map<string, File>();
  const smallFilePaths = [...thumbnailCandidates, ...seriesFilePaths];
  if (smallFilePaths.length > 0) {
    const smallEntries = await listArchive(archiveFile, { pathPrefixes: smallFilePaths });
    for (const entry of smallEntries) {
      if (entry.data.byteLength === 0) continue; // listed only
      if (isSeriesFilePath(entry.filename)) {
        collectSeriesFileFromBytes(
          entry.filename,
          entry.data,
          archiveFile.lastModified,
          seriesGuard
        );
        continue;
      }
      const filename = entry.filename.split('/').pop() || entry.filename;
      thumbnailByPath.set(
        entry.filename.toLowerCase(),
        new File([entry.data], filename, { lastModified: Date.now() })
      );
    }
  }

  // If no pairings and no nested archives, nothing to import
  if (allPairings.length === 0 && nestedArchivePaths.length === 0) {
    // Its image-only volumes were all skipped (Skip, Skip all remaining, a
    // cancel, or already in the library): finished as asked, not failed.
    if (imageOnlyPairings.length > 0 && !reviewOutcome.error) {
      return { success: true, skipped: true };
    }
    return {
      success: false,
      error: reviewOutcome.error ?? 'No importable volumes found in archive'
    };
  }

  // PASS 2: one volume at a time — its pages as Files, processed, saved, let go
  // of — so what an import holds never grows with the number of volumes.
  const allNestedSources: PairedSource[] = [];
  let successCount = 0;
  let lastError: string | undefined;
  let noFailure: NoFailure | undefined;
  /** Volumes (and nested archives) that could not be read or saved — not those skipped as cancelled or already there. */
  const failed: { title: string; error: string }[] = [];
  const totalVolumes = allPairings.length;
  const reader = await readArchive(archiveFile);

  if (totalVolumes > 0) {
    // Use original basePath for extraction (images are at that path), not the renamed one
    const volumeDefs: VolumeExtractDef[] = allPairings.map((pairing, i) => ({
      id: `vol-${i}`,
      pathPrefix: plan.innerPaths.get(pairing.id) ?? pairing.basePath
    }));
    const pagePlan = planVolumeEntries(
      reader.entries.map((entry) => entry.filename),
      volumeDefs
    );

    for (let i = 0; i < allPairings.length; i++) {
      const pairing = allPairings[i];
      // Entry path in the archive → path inside the volume.
      const pages = pagePlan.get(`vol-${i}`) ?? new Map<string, string>();
      // Each volume's share of 20…95%: the first half extracting, the rest processing and saving.
      const share = 75 / totalVolumes;
      const base = 20 + i * share;
      const label = totalVolumes > 1 ? ` ${i + 1}/${totalVolumes}` : '';
      onProgress?.(`Extracting${label}...`, base);

      try {
        await withArchiveFiles(
          archiveFile,
          pages.keys(),
          (done, total) =>
            onProgress?.(
              `Extracting${label}... ${Math.round((done / Math.max(1, total)) * 100)}%`,
              base + (done / Math.max(1, total)) * share * 0.5
            ),
          async (entryFiles) => {
            const volumeImageFiles = new Map<string, File>();
            for (const [entryPath, file] of entryFiles) {
              volumeImageFiles.set(pages.get(entryPath) ?? entryPath, file);
            }
            onProgress?.(`Processing${label}: ${pairing.basePath}...`, base + share * 0.5);

            const decompressed: DecompressedVolume = {
              mokuroFile: pairing.mokuroFile,
              thumbnailSidecar: null,
              imageFiles: volumeImageFiles,
              basePath: pairing.basePath,
              titlePath: pairing.titlePath,
              importNames: pairing.importNames,
              sourceType: 'local',
              nestedArchives: []
            };

            const thumbCandidates = pairingThumbPaths.get(pairing.id) || [];
            for (const candidate of thumbCandidates) {
              const thumb = thumbnailByPath.get(candidate.toLowerCase());
              if (thumb) {
                decompressed.thumbnailSidecar = thumb;
                break;
              }
            }

            // Check for missing files before processing (same as directory flow)
            if (decompressed.mokuroFile) {
              const mokuroData = await parseMokuroFile(decompressed.mokuroFile);
              decompressed.parsedMokuro = mokuroData;
              const matchResult = matchImagesToPages(mokuroData.pages, decompressed.imageFiles);

              if (matchResult.missing.length > 0) {
                // Show warning modal and wait for user decision
                const shouldContinue = await promptForMissingFiles({
                  volumeName: mokuroData.volume || pairing.basePath,
                  missingFiles: matchResult.missing,
                  totalPages: mokuroData.pages.length
                });

                if (!shouldContinue) {
                  lastError = `Import cancelled - ${matchResult.missing.length} missing files`;
                  noFailure = 'cancelled';
                  return; // Skip this volume, continue with next
                }
              }
            }

            const processed = await processVolume(decompressed);

            if (await volumeExists(processed.metadata.volumeUuid)) {
              lastError = `Volume "${processed.metadata.volume}" already exists`;
              noFailure = 'already here';
            } else {
              // Saved before `withArchiveFiles` lets go of what the page Files point at.
              await saveLinkVolume(processed, seriesGuard, () => assertReadable([archiveFile]));
              noteImportedVolume(processed, batch);
              successCount++;
            }

            if (processed.nestedSources.length > 0) {
              allNestedSources.push(...processed.nestedSources);
            }
          }
        );
      } catch (err) {
        // The file itself is gone or changed: neither this volume nor the next
        // can be read, and the import must not end as a finished one because
        // earlier volumes made it.
        if (err instanceof ArchiveUnreadableError) throw err;
        failed.push({
          title: pairing.basePath.split('/').pop() || archiveFile.name,
          error: (err instanceof Error && err.message) || 'Unknown error'
        });
        console.error(`[Archive Import] Error processing volume ${i + 1}:`, err);
      }
    }
  }

  // Nested archives: each becomes a File of its own (a reference into this
  // archive where the browser allows), queued like a picked archive. What is
  // behind that File is let go of when its own import has finished.
  if (nestedArchivePaths.length > 0) {
    onProgress?.('Extracting nested archives...', 95);
    const sizes = new Map(reader.entries.map((entry) => [entry.filename, entry.size]));
    for (const path of nestedArchivePaths) {
      let extracted: Awaited<ReturnType<typeof reader.files>>;
      try {
        extracted = await reader.files([path], { readOnly: true });
      } catch (error) {
        // The ones before it will not be queued: let go of what is behind them.
        for (const nested of allNestedSources) await nested.dispose?.();
        throw error;
      }
      const inner = extracted.files.get(path);
      const filename = path.split('/').pop() || path;
      if (!inner) {
        await extracted.release();
        failed.push({
          title: stripArchiveExtension(filename),
          error: 'It could not be read from the archive.'
        });
        continue;
      }
      allNestedSources.push({
        id: generateUUID(),
        mokuroFile: null,
        source: { type: 'archive', file: inner },
        basePath: filename.replace(/\.(zip|cbz|cbr|rar|7z)$/i, ''),
        titlePath: joinTitlePath(archivePath, stripArchiveExtension(path)),
        estimatedSize: sizes.get(path) ?? inner.size,
        imageOnly: false,
        batch,
        dispose: extracted.release,
        ...(seriesGuard ? { seriesGuard } : {})
      });
    }
  }

  // Success if we imported volumes OR found nested archives to queue
  const hasNestedSources = allNestedSources.length > 0;
  const success = successCount > 0 || hasNestedSources;
  // The rest of the archive made it, so the import counts as a success and
  // nothing further on would mention the volumes that did not.
  if (success && failed.length > 0) {
    const more = failed.length > 1 ? ` and ${failed.length - 1} more` : '';
    getImportUiBridge().notifyError(
      `Import failed: ${failed[0].title}${more} — ${failed[0].error}`
    );
  }
  return {
    success,
    error: success ? undefined : (failed.at(-1)?.error ?? lastError),
    noFailure: success || failed.length > 0 ? undefined : noFailure,
    nestedSources: hasNestedSources ? allNestedSources : undefined
  };
}

/**
 * Convert a directory-based PairedSource to DecompressedVolume
 */
function directoryToDecompressed(source: PairedSource): DecompressedVolume {
  if (source.source.type !== 'directory') {
    throw new Error('Expected directory source');
  }

  return {
    mokuroFile: source.mokuroFile,
    thumbnailSidecar: null,
    imageFiles: source.source.files,
    basePath: source.basePath,
    titlePath: source.titlePath,
    importNames: source.importNames,
    sourceType: 'local',
    nestedArchives: []
  };
}

/**
 * Convert a TOC directory source to DecompressedVolume
 * Merges all chapter files into a single volume
 */
function tocDirectoryToDecompressed(source: PairedSource): DecompressedVolume {
  if (source.source.type !== 'toc-directory') {
    throw new Error('Expected toc-directory source');
  }

  const imageFiles = new Map<string, File>();

  // Merge all chapters, preserving chapter path prefixes
  for (const [chapterName, files] of source.source.chapters) {
    for (const [filename, file] of files) {
      imageFiles.set(`${chapterName}/${filename}`, file);
    }
  }

  return {
    mokuroFile: source.mokuroFile,
    thumbnailSidecar: null,
    imageFiles,
    basePath: source.basePath,
    titlePath: source.titlePath,
    importNames: source.importNames,
    sourceType: 'local',
    nestedArchives: []
  };
}

// ============================================
// SINGLE VOLUME PROCESSING
// ============================================

/**
 * Process and save a single volume
 * Returns additional sources to queue (for multi-volume archives and nested archives)
 */
async function processSingleVolume(
  source: PairedSource,
  onProgress?: (status: string, progress: number) => void
): Promise<{
  success: boolean;
  error?: string;
  noFailure?: NoFailure;
  skipped?: boolean;
  additionalSources?: PairedSource[];
}> {
  try {
    onProgress?.('Preparing...', 0);

    // For archive + external mokuro, process as a single explicit pair.
    // This avoids generic intra-archive pairing that can split CBZ and sidecar imports.
    if (source.source.type === 'archive' && source.mokuroFile) {
      const archiveFile = source.source.file;
      const mokuroFile = source.mokuroFile;
      onProgress?.('Scanning archive...', 10);
      const reader = await readArchive(archiveFile);
      const names = reader.entries
        .map((entry) => entry.filename)
        .filter((filename) => !isSystemFile(filename));

      for (const [filename, data] of await reader.read(names.filter(isSeriesFilePath))) {
        collectSeriesFileFromBytes(filename, data, archiveFile.lastModified, source.seriesGuard);
      }

      const archiveStem = archiveFile.name.replace(/\.(zip|cbz|cbr|rar|7z)$/i, '').toLowerCase();
      const pagePaths = names.filter((path) => {
        const ext = path.split('.').pop()?.toLowerCase() || '';
        if (!isImageExtension(ext)) return false;
        // Ignore embedded cover sidecar if it matches archive stem.
        const lowerFilename = (path.split('/').pop() || path).toLowerCase();
        return !(lowerFilename.endsWith('.webp') && lowerFilename === `${archiveStem}.webp`);
      });

      return await withArchiveFiles(
        archiveFile,
        pagePaths,
        (done, total) => onProgress?.('Extracting...', 10 + (done / Math.max(1, total)) * 35),
        async (imageFiles) => {
          const decompressed: DecompressedVolume = {
            mokuroFile,
            thumbnailSidecar: null,
            imageFiles,
            basePath: source.basePath,
            sourceType: 'local',
            nestedArchives: []
          };

          onProgress?.('Checking files...', 45);
          const mokuroData = await parseMokuroFile(mokuroFile);
          decompressed.parsedMokuro = mokuroData;
          const matchResult = matchImagesToPages(mokuroData.pages, decompressed.imageFiles);
          if (matchResult.missing.length > 0) {
            const shouldContinue = await promptForMissingFiles({
              volumeName: mokuroData.volume || source.basePath,
              missingFiles: matchResult.missing,
              totalPages: mokuroData.pages.length
            });
            if (!shouldContinue) {
              return {
                success: false,
                noFailure: 'cancelled',
                error: `Import cancelled - ${matchResult.missing.length} missing files`
              };
            }
          }

          onProgress?.('Processing...', 60);
          const processed = await processVolume(decompressed);

          if (await volumeExists(processed.metadata.volumeUuid)) {
            return {
              success: false,
              noFailure: 'already here',
              error: `Volume "${processed.metadata.volume}" already exists`
            };
          }

          onProgress?.('Saving...', 85);
          // Saved before `withArchiveFiles` lets go of what the page Files point at.
          await saveLinkVolume(processed, source.seriesGuard, () => assertReadable([archiveFile]));
          noteImportedVolume(processed, source.batch);
          onProgress?.('Complete', 100);
          return { success: true };
        }
      );
    }

    // For archive-only sources, use two-pass extraction for memory efficiency.
    // processArchiveContents handles scan, extraction, pairing, and saving.
    if (source.source.type === 'archive') {
      // Saved, failed or thrown, the volumes reviewed for this archive are no
      // longer on their way (#285).
      const reviewed: string[] = [];
      let result: Awaited<ReturnType<typeof processArchiveContents>>;
      try {
        result = await processArchiveContents(
          source.source.file,
          source.mokuroFile,
          onProgress,
          source.titlePath,
          source.archiveReview,
          source.batch,
          reviewed,
          source.seriesGuard
        );
      } finally {
        settleInFlight(reviewed);
      }

      return {
        success: result.success,
        error: result.error,
        noFailure: result.noFailure,
        skipped: result.skipped,
        additionalSources: inheritBatch(result.nestedSources, source)
      };
    }

    // Convert source to DecompressedVolume
    let decompressed: DecompressedVolume;

    if (source.source.type === 'toc-directory') {
      decompressed = tocDirectoryToDecompressed(source);
    } else {
      decompressed = directoryToDecompressed(source);
    }
    // Picked files, in the form this browser can be trusted to store (`storableFiles`).
    const picked = decompressed.imageFiles;
    decompressed.imageFiles = await storableFiles(picked);

    // Check for missing files before processing (only for volumes with mokuro files)
    if (decompressed.mokuroFile) {
      onProgress?.('Checking files...', 45);

      const mokuroData = await parseMokuroFile(decompressed.mokuroFile);
      decompressed.parsedMokuro = mokuroData;
      const matchResult = matchImagesToPages(mokuroData.pages, decompressed.imageFiles);

      if (matchResult.missing.length > 0) {
        // Show warning modal and wait for user decision
        const shouldContinue = await promptForMissingFiles({
          volumeName: mokuroData.volume || source.basePath,
          missingFiles: matchResult.missing,
          totalPages: mokuroData.pages.length
        });

        if (!shouldContinue) {
          return {
            success: false,
            noFailure: 'cancelled',
            error: `Import cancelled - ${matchResult.missing.length} missing files`
          };
        }
      }
    }

    onProgress?.('Processing...', 50);

    // Process the volume
    const processed = await processVolume(decompressed);

    // Check for duplicates
    if (await volumeExists(processed.metadata.volumeUuid)) {
      return {
        success: false,
        noFailure: 'already here',
        error: `Volume "${processed.metadata.volume}" already exists`
      };
    }

    onProgress?.('Saving...', 80);

    // Save to database
    // Not `storableFiles`' copies, which nobody writes to.
    const checkPages = () => assertReadable(picked.values());
    try {
      // Android opens each picked file slowly: no import there pays for one more read per page.
      const checkSaved = worksCallsOffOneByOne() ? undefined : checkPages;
      await saveLinkVolume(processed, source.seriesGuard, checkSaved);
    } catch (error) {
      // Say so when it is the picked files that are gone, not the browser's storage.
      if (!isQuotaError(error)) await checkPages();
      throw error;
    }
    noteImportedVolume(processed, source.batch);

    onProgress?.('Complete', 100);

    // Queue nested archives for processing
    // Add at FRONT of queue so nested archives complete before moving to other items
    if (processed.nestedSources.length > 0) {
      const queue = get(importQueue);
      const newItems = inheritBatch(processed.nestedSources, source)!.map(createLocalQueueItem);
      newItems.forEach(addToProgressTracker);
      const processing = queue.filter((item) => item.status === 'processing');
      const queued = queue.filter((item) => item.status === 'queued');
      importQueue.set([...processing, ...newItems, ...queued]);
    }

    return { success: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return { success: false, error: message };
  } finally {
    // A nested archive's File may point into scratch space: its import is over.
    await source.dispose?.();
  }
}

// ============================================
// QUEUE PROCESSING
// ============================================

let processingQueue = false;

/**
 * Process the import queue
 */
async function processQueue(): Promise<void> {
  // A direct import in flight: its end starts the queue (one archive at a time).
  if (processingQueue || directImports > 0) return;

  processingQueue = true;
  isImporting.set(true);

  try {
    while (true) {
      const queue = get(importQueue);
      const nextItem = queue.find((item) => item.status === 'queued');

      if (!nextItem) break;

      // Update status
      importQueue.update((q) =>
        q.map((item) =>
          item.id === nextItem.id ? { ...item, status: 'processing' as const } : item
        )
      );
      currentImport.set({ ...nextItem, status: 'processing' });
      updateProgressTracker(nextItem.id, 'Processing', 5);

      // Process the volume
      const result = await processSingleVolume(nextItem.source, (status, progress) => {
        importQueue.update((q) =>
          q.map((item) =>
            item.id === nextItem.id ? { ...item, status: status as any, progress } : item
          )
        );
        updateProgressTracker(nextItem.id, status, progress);
      });
      // Saved or failed, what it carried from the review is no longer on its way.
      settleInFlight(carriedUuids(nextItem.source));

      // Queue additional sources (from multi-volume archives or nested archives)
      // Add at FRONT of queue so all volumes from same archive complete together
      if (result.additionalSources && result.additionalSources.length > 0) {
        const newItems = result.additionalSources.map(createLocalQueueItem);
        newItems.forEach(addToProgressTracker);
        importQueue.update((q) => {
          // Insert after any currently processing items, before queued items
          const processing = q.filter((item) => item.status === 'processing');
          const queued = q.filter((item) => item.status === 'queued');
          return [...processing, ...newItems, ...queued];
        });
      }

      if (result.success) {
        // Remove from queue on success
        importQueue.update((q) => q.filter((item) => item.id !== nextItem.id));
        removeFromProgressTracker(nextItem.id);
      } else {
        // Mark as error
        importQueue.update((q) =>
          q.map((item) =>
            item.id === nextItem.id
              ? { ...item, status: 'error' as const, errorMessage: result.error }
              : item
          )
        );
        reportImportError(nextItem, result.error, result.noFailure);
      }

      currentImport.set(null);
    }
  } finally {
    processingQueue = false;
    isImporting.set(false);
    currentImport.set(null);
    wakeTurnWaiters();
    // The queue is drained and no review step is still open: every volume of
    // this batch has a stored title, so any `series.json` that came with it
    // can finally be keyed to a series. (A series still in review has
    // volumes to come; its approval runs the queue again.)
    if (!hasUnfinishedImports()) {
      skippedBatches.clear();
      await applyImportedSeriesFiles();
    }
  }
}

// ============================================
// MAIN ENTRY POINT
// ============================================

export interface ImportResult {
  success: boolean;
  /**
   * Items imported or queued by the time `importFiles` resolves. Image-only
   * volumes are queued only once the user approves their series (#285): those
   * still in review then are counted in `awaitingReview` instead.
   */
  imported: number;
  failed: number;
  errors: string[];
  /** Of `imported`, the items handed to the background queue — not saved yet. */
  queued: number;
  /** Image-only volumes offered for review and still undecided when `importFiles` resolved. */
  awaitingReview: number;
}

/**
 * What to tell the user once `importFiles` resolves: "complete" only when
 * nothing of the import is still queued or waiting in review.
 */
export function describeImportOutcome(result: ImportResult): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (result.awaitingReview > 0) {
    return `${plural(result.awaitingReview, 'volume')} waiting for your review`;
  }
  if (result.queued > 0) return `Importing ${plural(result.queued, 'item')}...`;
  if (!result.success) return `Import failed: ${result.errors[0] ?? 'Unknown error'}`;
  if (result.imported === 0) return 'Nothing was imported';
  return 'Import complete!';
}

/**
 * Import files into the catalog
 *
 * Main entry point for local file imports. Handles:
 * - Pairing mokuro files with image sources
 * - Routing single items directly, multiple to queue
 * - Decompressing archives
 * - Processing and saving volumes
 *
 * @param files - Array of File objects from drag-drop or file picker
 * @param options - Optional callbacks for preparation progress
 * @returns Import result with success/failure counts
 */
export interface ImportOptions {
  /** Called when pairing is complete with the number of volumes found */
  onPreparing?: (volumesFound: number) => void;
}

function createArchiveSource(archiveFile: File, mokuroFile: File | null): PairedSource {
  const path = archiveFile.webkitRelativePath || archiveFile.name;
  const { stem } = parseFilePath(path);
  const estimatedSize = archiveFile.size + (mokuroFile?.size || 0);

  return {
    id: generateUUID(),
    mokuroFile,
    source: { type: 'archive', file: archiveFile },
    basePath: stem || archiveFile.name.replace(/\.(cbz|zip|cbr|rar|7z)$/i, ''),
    estimatedSize,
    imageOnly: false
  };
}

/** How a deep link's archive is imported (`importArchiveWithOptionalMokuro`). */
export interface LinkedArchiveImportOptions {
  /**
   * The series a LINK's `series.json` must leave alone
   * (`LinkSeriesGuard.protectedKeys`), resolved once this import has its turn
   * — not before: a queued import that ran meanwhile may have added the very
   * series the link names — and again when the file is applied, for whatever
   * the library gained in between that this link did not create. Applies to
   * the `seriesFile` below and to every `series.json` found inside the
   * archive (or archives nested in it). A failure to resolve it fails the
   * import: no guard, no import.
   */
  protectSeries?: () => Promise<ReadonlySet<string>>;
  /**
   * A `series.json` that came WITH the archive (a manifest's): joins the batch
   * inside the import turn, under the same guard, so no other import's apply
   * can drain it against that import's titles. Dropped, unapplied, when this
   * import fails or imports nothing.
   */
  seriesFile?: PendingSeriesFile | null;
}

export async function importArchiveWithOptionalMokuro(
  archiveFile: File,
  mokuroFile: File | null,
  options: LinkedArchiveImportOptions = {}
): Promise<ImportResult> {
  const result: ImportResult = {
    success: true,
    imported: 0,
    failed: 0,
    errors: [],
    queued: 0,
    awaitingReview: 0
  };

  // Request persistent storage within the originating user gesture (see the
  // note in importFiles) before we await any decompression/processing work.
  void requestPersistentStorage();

  const pairedSource = createArchiveSource(archiveFile, mokuroFile);
  const batch = ++lastBatch;
  pairedSource.batch = batch;
  const queueItem = createLocalQueueItem(pairedSource);
  addToProgressTracker(queueItem);

  // One archive in memory at a time: a running import (queue or direct)
  // finishes first. The caller awaits the volume this import installs, so it
  // waits its turn here rather than joining the queue.
  if (processingQueue || directImports > 0) {
    updateProgressTracker(queueItem.id, 'Waiting for the current import...', 0);
    await waitForImportTurn();
  }

  isImporting.set(true);
  currentImport.set({ ...queueItem, status: 'processing' });
  updateProgressTracker(queueItem.id, 'Processing', 5);
  beginDirectImport();

  // Whether this import brought anything in (a volume saved, or archives
  // queued): a link's series.json describes the series of what it imported.
  let broughtIn = false;
  try {
    if (options.protectSeries) {
      try {
        pairedSource.seriesGuard = {
          batch,
          protectedKeys: await options.protectSeries(),
          refresh: options.protectSeries
        };
      } catch (error) {
        // No guard, no import: a link's series.json would otherwise be free
        // to land on any series the user has.
        const message = error instanceof Error ? error.message : 'Unknown error';
        reportImportError(queueItem, `Could not read the library: ${message}`);
        throw error;
      }
    }
    if (options.seriesFile) {
      recordSeriesFile(
        pairedSource.seriesGuard
          ? { ...options.seriesFile, linkGuard: pairedSource.seriesGuard }
          : options.seriesFile
      );
    }

    const processResult = await processSingleVolume(pairedSource, (status, progress) => {
      updateProgressTracker(queueItem.id, status, progress);
    });

    if (processResult.additionalSources && processResult.additionalSources.length > 0) {
      const newItems = processResult.additionalSources.map(createLocalQueueItem);
      newItems.forEach(addToProgressTracker);
      importQueue.update((q) => [...q, ...newItems]);
      // Runs once this import ends (`endDirectImport`).
      processQueue();
      result.imported += processResult.additionalSources.length;
      result.queued += processResult.additionalSources.length;
      broughtIn = true;
    }

    if (processResult.success) {
      if (!processResult.skipped) {
        result.imported += 1;
        broughtIn = true;
      }
      removeFromProgressTracker(queueItem.id);
    } else {
      result.success = false;
      result.failed = 1;
      result.errors.push(processResult.error || 'Unknown error');
      reportImportError(queueItem, processResult.error, processResult.noFailure);
    }
  } finally {
    // Failed, skipped or thrown: the link's series.json has no series of its
    // own here, and must not wait in the batch for another import's.
    if (!broughtIn && pairedSource.seriesGuard) dropLinkSeriesFiles(batch);
    isImporting.set(false);
    currentImport.set(null);
    endDirectImport();
    if (!hasUnfinishedImports()) {
      await applyImportedSeriesFiles();
    }
  }

  return result;
}

export async function importFiles(files: File[], options?: ImportOptions): Promise<ImportResult> {
  try {
    return await runImportFiles(files, options);
  } finally {
    // Anything still queued (a multi-item batch, a nested archive) has volumes
    // that are not saved yet, so its `series.json` files wait for the queue to
    // drain — `processQueue` applies them there, once every volume of the batch
    // has a stored title to key them to.
    if (!hasUnfinishedImports()) {
      await applyImportedSeriesFiles();
    }
  }
}

async function runImportFiles(files: File[], options?: ImportOptions): Promise<ImportResult> {
  const result: ImportResult = {
    success: true,
    imported: 0,
    failed: 0,
    errors: [],
    queued: 0,
    awaitingReview: 0
  };

  if (files.length === 0) {
    return result;
  }

  // Request persistent storage now, while we still hold the user gesture that
  // triggered this import. Firefox only surfaces its persistent-storage prompt
  // for a gesture-initiated request; once we await pairing/decompression below,
  // the user activation is gone and the prompt never appears. Fire-and-forget —
  // the prompt is non-blocking and resolves independently of the import.
  void requestPersistentStorage();

  try {
    // Convert to FileEntry format
    clearStashedLayerEntries();
    const picked = filesToEntries(files);

    // A picked/dropped `series.json` is not a volume — pairing ignores it, so
    // collect it here and apply it once the batch's volumes are saved.
    for (const entry of picked) {
      if (isSeriesFilePath(entry.path)) {
        await collectSeriesFileFromFile(entry.path, entry.file);
      }
    }

    // OCR layer files (`<stem>.<id>.mokuro`): beside their volume they wait
    // for it to be saved; on their own they attach to the installed volume
    // they name. One that names nothing installed falls through to pairing
    // (and is reported like any other stray file).
    const layerSplit = extractLayerEntries(picked);
    stashLayerEntries(layerSplit.layers);
    const entries = layerSplit.entries;
    // A rule-v1 orphan (`Vol 1.GCV.mokuro`) is dropped before pairing, and the
    // user is told why — left in, it was a generic "orphaned mokuro file".
    for (const note of layerSplit.skipped) {
      console.warn('[Import]', note);
      getImportUiBridge().notify(note);
    }
    let attachedLayers = 0;
    for (const layer of layerSplit.standalone) {
      const attached = await attachLayerFile(layer.file, { path: layer.path });
      if (attached.status === 'attached') {
        attachedLayers++;
        getImportUiBridge().notify(
          `Attached OCR layer "${attached.layerId}" to ${attached.volumeTitle}`
        );
      } else {
        entries.push({ path: layer.path, file: layer.file });
      }
    }

    // Pair mokuro files with sources
    const pairingResult = await pairMokuroWithSources(entries);

    if (pairingResult.warnings.length > 0) {
      pairingResult.warnings.forEach((warning) => {
        console.warn('[Import]', warning);
      });
    }

    if (pairingResult.pairings.length === 0) {
      if (attachedLayers === 0 && layerSplit.skipped.length === 0) {
        getImportUiBridge().notify('No importable volumes found');
      }
      return result;
    }
    const batch = ++lastBatch;
    for (const pairing of pairingResult.pairings) pairing.batch = batch;

    // Image-only folders are reviewed; archives are LISTED first (entry names
    // only, one at a time) so their image-only volumes join the same review
    // instead of stopping the queue archive by archive (#285).
    const imageOnlyFolders = pairingResult.pairings.filter((p) => p.imageOnly);
    const others = pairingResult.pairings.filter((p) => !p.imageOnly);
    const scans = await prescanArchives(others, listArchiveNames);

    const plain: PairedSource[] = [];
    const candidates: ReviewCandidate[] = [];
    const targets = new Map<string, ReviewTarget>();
    for (const pairing of imageOnlyFolders) {
      candidates.push({
        id: pairing.id,
        basePath: pairing.basePath,
        titlePath: pairing.titlePath,
        source: pairing.basePath
      });
      targets.set(pairing.id, { kind: 'folder', pairing });
    }
    for (const pairing of others) {
      const scan = scans.get(pairing.id);
      if (scan?.kind !== 'review' || pairing.source.type !== 'archive') {
        plain.push(pairing);
        continue;
      }
      const held: HeldArchive = {
        pairing,
        waiting: new Set(),
        names: new Map(),
        importsRegardless: scan.importsRegardless,
        settled: false
      };
      for (const inner of scan.inner) {
        const id = `${pairing.id}:${inner.innerPath}`;
        candidates.push({
          id,
          basePath: inner.basePath,
          titlePath: inner.titlePath,
          source: archiveSourceLabel(pairing.source.file, inner.innerPath)
        });
        targets.set(id, { kind: 'archive', held, innerPath: inner.innerPath });
        held.waiting.add(id);
      }
    }

    if (plain.length === 0 && candidates.length === 0) {
      getImportUiBridge().notify('No volumes to import');
      return result;
    }

    // Notify caller that preparation is complete
    options?.onPreparing?.(plain.length + candidates.length);

    // `.mokuro` volumes route as before — but a lone one is processed directly
    // only when nothing else is running (queued, in the queue, or another
    // direct import) or waiting in review: two imports at once would hold two
    // archives in memory (the queue is strictly sequential, and it does not
    // start while a direct import runs).
    const routing = decideImportRouting(plain);
    if (routing.directProcess && candidates.length === 0 && !hasUnfinishedImports()) {
      // Single item - process directly
      const queueItem = createLocalQueueItem(routing.directProcess);
      isImporting.set(true);
      currentImport.set(queueItem);
      addToProgressTracker(queueItem);
      updateProgressTracker(queueItem.id, 'Processing', 5);
      beginDirectImport();

      try {
        const processResult = await processSingleVolume(
          routing.directProcess,
          (status, progress) => {
            updateProgressTracker(queueItem.id, status, progress);
          }
        );

        // Queue additional sources (from multi-volume archives or nested archives)
        // Add at FRONT of queue so all volumes from same archive complete together
        if (processResult.additionalSources && processResult.additionalSources.length > 0) {
          const newItems = processResult.additionalSources.map(createLocalQueueItem);
          newItems.forEach(addToProgressTracker);
          importQueue.update((q) => {
            const processing = q.filter((item) => item.status === 'processing');
            const queued = q.filter((item) => item.status === 'queued');
            return [...processing, ...newItems, ...queued];
          });

          // Processed once this import ends (`endDirectImport`).
          processQueue();

          result.imported += processResult.additionalSources.length;
          result.queued += processResult.additionalSources.length;
        }

        if (processResult.success) {
          if (!processResult.skipped) result.imported += 1;
          removeFromProgressTracker(queueItem.id);
        } else {
          result.failed = 1;
          result.errors.push(processResult.error || 'Unknown error');
          result.success = false;
          reportImportError(queueItem, processResult.error, processResult.noFailure);
        }
      } finally {
        isImporting.set(false);
        currentImport.set(null);
        endDirectImport();
      }
    } else if (plain.length > 0) {
      enqueueAtEnd(plain);
      processQueue();
      // The queue processes in the background.
      result.imported = plain.length;
      result.queued = plain.length;
    }

    // Image-only volumes: one review step per series. Each approval is queued
    // at once, so series 1 imports while series 2 is on screen.
    if (candidates.length > 0) {
      const offered = await offerForReview(candidates, targets, batch);
      result.awaitingReview = offered.awaitingReview;
      result.imported += offered.queued;
      result.queued += offered.queued;
    }

    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    getImportUiBridge().notifyError(`Import failed: ${message}`);
    result.success = false;
    result.errors.push(message);
    return result;
  }
}

/** What approving a review candidate queues. */
type ReviewTarget =
  | { kind: 'folder'; pairing: PairedSource }
  | { kind: 'archive'; held: HeldArchive; innerPath: string };

/** A pre-scanned archive waiting for the review of its image-only volumes. */
interface HeldArchive {
  pairing: PairedSource;
  /** Candidate ids not decided yet; the archive is queued once, after the last. */
  waiting: Set<string>;
  names: Map<string, ImportNames>;
  /** It also holds `.mokuro` volumes or archives: queued whatever the review decides. */
  importsRegardless: boolean;
  settled: boolean;
}

/**
 * Entry names of an archive — central directory only, no entry bytes (not
 * even `.mokuro`): the pre-scan must not raise an import's peak memory.
 */
async function listArchiveNames(file: File): Promise<ListedEntry[]> {
  return listArchive(file);
}

/** Queue `sources` behind everything already queued; `tracked` collects each progress row added. */
function enqueueAtEnd(sources: PairedSource[], tracked: ImportQueueItem[] = []): void {
  const items = sources.map(createLocalQueueItem);
  for (const item of items) {
    addToProgressTracker(item);
    tracked.push(item);
  }
  importQueue.update((q) => [...q, ...items]);
}

/**
 * Ready `groups` for review, keys only: which volumes the library already has
 * (`matchLibraryVolumes` — a re-import keeps the row and its history), and
 * how many volumes each group's series has besides the ones it would add.
 */
async function prepareGroups(groups: ReviewGroup[]): Promise<ReviewGroup[]> {
  await matchLibraryVolumes(groups);
  for (const group of groups) {
    group.existingCount = await existingVolumeCount(group.series, group.ownUuids);
  }
  return groups;
}

/**
 * A review decision the import could not act on. The review session swallows
 * a throwing callback with a console line only, so every decision callback
 * reports its own failures here: to the user, and by dropping any progress
 * row it added for an item that never reached the queue.
 */
function reportDecisionFailure(error: unknown, tracked: ImportQueueItem[] = []): void {
  console.error('[Import] Could not import a reviewed series:', error);
  try {
    const queued = new Set(get(importQueue).map((item) => item.id));
    for (const item of tracked) if (!queued.has(item.id)) removeFromProgressTracker(item.id);
    const message = error instanceof Error ? error.message : 'Unknown error';
    getImportUiBridge().notifyError(`Import failed: ${message}`);
  } catch (reportError) {
    console.error('[Import] Could not report the failure:', reportError);
  }
}

/**
 * Offer `groups` for review and count them as pending until each is decided.
 * `onDecided` runs exactly once per group (a repeated or unknown id is
 * ignored), with how many of these groups are still undecided.
 */
function offerGroups(
  groups: ReviewGroup[],
  onDecided: (group: ReviewGroup, decision: GroupDecision, undecided: number) => void
): ReadonlySet<string> {
  const undecided = new Set(groups.map((g) => g.id));
  pendingReviewGroups += groups.length;
  try {
    getImportUiBridge().reviewImageOnly(groups, (groupId, decision) => {
      const group = groups.find((g) => g.id === groupId);
      if (!group || !undecided.delete(groupId)) return;
      pendingReviewGroups--;
      onDecided(group, decision, undecided.size);
    });
  } catch (error) {
    // Never offered: nothing will ever decide these groups.
    pendingReviewGroups -= undecided.size;
    undecided.clear();
    throw error;
  }
  return undecided;
}

/**
 * The names a decision gives a group's volumes; a failure to name them is
 * reported (and `onFailure` told) and skips them.
 */
function approvedNames(
  group: ReviewGroup,
  decision: GroupDecision,
  onFailure?: (reason: string) => void
): Map<string, ImportNames> {
  if (decision.action !== 'import') return new Map();
  try {
    return nameGroup(group, decision.naming);
  } catch (error) {
    reportDecisionFailure(error);
    onFailure?.((error instanceof Error && error.message) || 'Unknown error');
    return new Map();
  }
}

/**
 * Offer a batch's image-only volumes for review and queue each approved
 * group as soon as it is decided. Resolves once the groups are OFFERED — the
 * user reviews while earlier approvals import — with how many volumes are
 * still waiting for a decision, and how many queue items decisions made
 * before then queued.
 */
async function offerForReview(
  candidates: ReviewCandidate[],
  targets: Map<string, ReviewTarget>,
  batch: number
): Promise<{ awaitingReview: number; queued: number }> {
  const groups = await prepareGroups(groupCandidates(candidates));
  let offering = true;
  let queuedWhileOffering = 0;
  const undecided = offerGroups(groups, (group, decision) => {
    noteSkipAll(batch, decision);
    // Cancelled: nothing this import still holds is queued, not even an
    // archive's `.mokuro` volumes.
    const cancelled = skippedBatches.get(batch) === 'cancel';
    const names = cancelled ? new Map<string, ImportNames>() : approvedNames(group, decision);
    // On their way from now on — an archive also holding another series'
    // volumes is queued only after that series' decision.
    noteApproved(names.values(), decision);
    const ready: PairedSource[] = [];
    for (const candidate of group.candidates) {
      const target = targets.get(candidate.id);
      const approved = names.get(candidate.id);
      if (!target) continue;
      if (target.kind === 'folder') {
        if (approved) {
          target.pairing.importNames = approved;
          ready.push(target.pairing);
        }
        continue;
      }
      const { held } = target;
      held.waiting.delete(candidate.id);
      if (approved) held.names.set(target.innerPath, approved);
      if (held.waiting.size === 0 && !held.settled) {
        held.settled = true;
        if (!cancelled && (held.names.size > 0 || held.importsRegardless)) {
          held.pairing.archiveReview = { approved: true, names: held.names };
          ready.push(held.pairing);
        } else {
          settleInFlight([...held.names.values()].map((n) => n.uuid));
        }
      }
    }

    const tracked: ImportQueueItem[] = [];
    try {
      if (ready.length > 0) {
        enqueueAtEnd(ready, tracked);
        if (offering) queuedWhileOffering += ready.length;
        processQueue().catch((error) => reportDecisionFailure(error));
      } else if (!hasUnfinishedImports()) {
        // Everything skipped and nothing running: settle the batch's series.json.
        applyImportedSeriesFiles().catch((error) => reportDecisionFailure(error));
      }
    } catch (error) {
      settleInFlight([...names.values(), ...ready.flatMap(carriedNames)].map((n) => n.uuid));
      reportDecisionFailure(error, tracked);
    }
  });
  offering = false;
  return {
    awaitingReview: groups
      .filter((group) => undecided.has(group.id))
      .reduce((sum, group) => sum + group.candidates.length, 0),
    queued: queuedWhileOffering
  };
}

/** Approved names of an archive reviewed before it was queued, by pairing id. */
function namesFromReview(
  pairings: PairedSource[],
  innerPaths: Map<string, string>,
  review: ArchiveReview
): Map<string, ImportNames> {
  const names = new Map<string, ImportNames>();
  for (const pairing of pairings) {
    const approved = review.names.get(innerPaths.get(pairing.id) ?? pairing.basePath);
    if (approved) names.set(pairing.id, approved);
  }
  return names;
}

/**
 * Review an archive's image-only volumes from inside the queue — archives the
 * pre-scan could not see (nested in another archive, unlisted, deep links).
 * The queue waits for these groups' decisions, as it always waited here.
 */
async function reviewInQueue(
  pairings: PairedSource[],
  archiveFile: File,
  innerPaths: Map<string, string>,
  batch?: number,
  outcome: { error?: string } = {}
): Promise<Map<string, ImportNames>> {
  const approved = new Map<string, ImportNames>();
  // "Skip all remaining" (or a cancel) already answered for this import.
  if (batch !== undefined && skippedBatches.has(batch)) return approved;
  const candidates: ReviewCandidate[] = pairings.map((p) => ({
    id: p.id,
    basePath: p.basePath,
    titlePath: p.titlePath,
    source: archiveSourceLabel(archiveFile, innerPaths.get(p.id) ?? p.basePath)
  }));
  const groups = await prepareGroups(groupCandidates(candidates));
  if (batch !== undefined && skippedBatches.has(batch)) return approved;
  await new Promise<void>((resolve, reject) => {
    try {
      offerGroups(groups, (group, decision, undecided) => {
        noteSkipAll(batch, decision);
        const names = approvedNames(group, decision, (reason) => (outcome.error = reason));
        noteApproved(names.values(), decision);
        for (const [id, approvedName] of names) approved.set(id, approvedName);
        // The queue resumes after the last decision, whatever became of it.
        if (undecided === 0) resolve();
      });
    } catch (error) {
      reject(error);
    }
  });
  return approved;
}

/**
 * Prompt user when importing a volume with missing files
 * Shows the list of missing files and lets user choose to import anyway
 */
async function promptForMissingFiles(info: MissingFilesInfo): Promise<boolean> {
  return getImportUiBridge().promptMissing(info);
}

/**
 * Clear completed/errored items from the queue
 */
export function clearCompletedImports(): void {
  importQueue.update((q) =>
    q.filter((item) => item.status === 'queued' || item.status === 'processing')
  );
}

/**
 * Cancel all queued imports
 */
export function cancelQueuedImports(): void {
  const queue = get(importQueue);
  const live = queue.filter((item) => item.status === 'queued' || item.status === 'processing');
  // Every import still running or queued is cancelled as a whole: its review
  // steps on screen and the ones its archives would still raise (#285).
  for (const item of live) {
    if (item.source.batch !== undefined) skippedBatches.set(item.source.batch, 'cancel');
  }
  for (const item of queue) {
    if (item.status === 'queued') settleInFlight(carriedUuids(item.source));
  }
  importQueue.update((q) => q.filter((item) => item.status === 'processing'));
  cancelling = true;
  try {
    skipAllRemaining();
  } finally {
    cancelling = false;
  }
  // The volumes those items would have saved are never coming, so any
  // `series.json` still waiting for them has nothing left to key onto.
  resetImportedSeriesFiles();
}
