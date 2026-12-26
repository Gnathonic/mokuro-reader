import { writable, get } from 'svelte/store';
import type { VolumeMetadata } from '#lib/types/index.js';
import { downloadRow } from './download-progress';
import { showErrorNotice } from './error-notice';
import { progressTrackerStore } from './progress-tracker';
import type { WorkerTask } from './worker-pool';
import type { VolumeMetadata as WorkerVolumeMetadata } from './worker-pool';
import { db } from '#lib/catalog/db.js';
import { driveApiClient } from './sync/providers/google-drive/api-client';
import { driveFilesCache } from './sync/providers/google-drive/drive-files-cache';
import { unifiedCloudManager } from './sync/unified-cloud-manager';
import {
  cloudBasePath,
  downloadSourceOf,
  getCloudFileId,
  getCloudProvider,
  getCloudSize,
  getCloudModifiedTime
} from './cloud-fields';
import type { PageFolder, ProviderType } from './sync/provider-interface';
import {
  getFileProcessingPool,
  incrementPoolUsers,
  decrementPoolUsers
} from './file-processing-pool';
import { OCR_FILE_BYTES, gunzip } from './bounded-inflate';
import { normalizeFilename } from './misc';
import { requestPersistentStorage } from './upload';
import {
  getImageMimeType,
  isImageExtension,
  processVolume,
  saveVolume,
  isSystemFile
} from '#lib/import/index.js';
import type { DecompressedVolume } from '#lib/import/index.js';
import {
  ArchiveRefusedError,
  ArchiveUnreadableError,
  isQuotaError,
  readSource
} from '#lib/import/archive-limits.js';
import {
  assertReadable,
  readArchive,
  storesBlobsFaithfully,
  type ArchiveReader
} from '#lib/import/archive-reader.js';
import {
  leaseScratchDirectory,
  scratchFilesSupported,
  type ScratchLease
} from '#lib/import/archive-scratch.js';
import { generateUUID } from './uuid';
import { extractTitlesFromPath, generateDeterministicUUID } from './series-extraction';
import { shouldReplaceDownloadedVolume, uuidToInstallUnder } from './download-volume-repair';
import { hasWritableNonServerProvider } from '#lib/metadata/series-backfill.js';
import { scheduleSeriesFileWrite } from '#lib/metadata/series-file-sync.js';
import { dropStrandedMetadataOnlyRow } from '#lib/catalog/stranded-rows.js';
import { isMetadataOnly, needsDownload } from '#lib/catalog/volume-state.js';
import { recordArchiveSize } from '#lib/catalog/archive-size.js';
import {
  foldStem,
  isDirectlyInFolder,
  miscasedLayerStem,
  splitLayerSidecarName
} from './sync/syncable-file';
import { attachLayerToVolume, readLayerFile } from '#lib/reader/edit/layer-import.js';
import { pullLayersForVolume } from '#lib/metadata/layer-sync.js';
import {
  queueSidecarBackfillForVolume,
  queueSidecarBackfillFromImport
} from './sync/sidecar-backfill';
import type { SavedVolumeData } from '#lib/import/database.js';
import type { MokuroCloudAttestation } from '#lib/catalog/mokuro-hash.js';
import { isoToEpochSeconds } from '#lib/metadata/cloud-sidecar-stamps.js';

interface QueuedVolume {
  volumeUuid: string;
  cloudProvider: ProviderType;
  seriesTitle: string;
  volumeTitle: string;
  volumeMetadata: VolumeMetadata;
  status: 'queued' | 'downloading';
}

/** Installed from its `.cbz`, or page by page from its page folder. */
export type QueueItem =
  | (QueuedVolume & { source: 'archive'; cloudFileId: string })
  | (QueuedVolume & { source: 'folder'; cloudFileId?: undefined });

type ArchiveItem = Extract<QueueItem, { source: 'archive' }>;

const processIdOf = (item: Pick<QueueItem, 'cloudFileId' | 'volumeUuid'>) =>
  `download-${item.cloudFileId ?? item.volumeUuid}`;

/** The id of the row this volume's download has in the progress tracker. */
export function downloadProcessId(volume: VolumeMetadata): string {
  return processIdOf({
    cloudFileId: getCloudFileId(volume) ?? undefined,
    volumeUuid: volume.volume_uuid
  } as QueueItem);
}

interface SeriesQueueStatus {
  hasQueued: boolean;
  hasDownloading: boolean;
  queuedCount: number;
  downloadingCount: number;
}

interface DecompressedEntry {
  filename: string;
  /** The entry's bytes — or, for a page of an archive left on disk, a File pointing at them. */
  data: ArrayBuffer | Blob;
  /**
   * Set on a `.mokuro`/`.mokuro.gz` fetched from the cloud LISTING beside the
   * archive (`downloadSidecarEntries`), never on an archive entry: where the
   * file is stored, so the primary installed from it can vouch for the hash
   * of those bytes (`VolumeMetadata.mokuro_sha256_cloud`).
   */
  cloudSidecar?: MokuroCloudAttestation;
}

function getBaseStem(basePath: string): string {
  const filename = basePath.split('/').pop() || basePath;
  return filename.replace(/\.(cbz|zip|cbr|rar|7z)$/i, '');
}

function isThumbnailSidecar(filename: string, basePath: string): boolean {
  const normalized = filename.toLowerCase();
  if (normalized.includes('/')) return false;
  const stem = getBaseStem(basePath).toLowerCase();
  return normalized === `${stem}.webp`;
}

/** All packed OCR files of one volume, unpacked: its primary and the layers are held at once. */
const VOLUME_OCR_BYTES = 2 * OCR_FILE_BYTES;

async function parseMokuroGzEntry(
  entry: DecompressedEntry,
  normalizedFilename: string,
  limit: number
): Promise<File | null> {
  if (typeof DecompressionStream === 'undefined') {
    return null;
  }

  const decompressedBlob = await gunzip(new Blob([entry.data]), Math.min(limit, OCR_FILE_BYTES));
  const mokuroName = normalizedFilename.replace(/\.gz$/i, '');
  return new File([decompressedBlob], mokuroName, { type: 'application/json' });
}

// Internal queue state
const queueStore = writable<QueueItem[]>([]);

// Track if this queue is currently using the shared pool
let processingStarted = false;

// Subscribe to queue changes and update progress tracker
queueStore.subscribe((queue) => {
  const totalCount = queue.length;

  if (totalCount > 0) {
    progressTrackerStore.addProcess({
      id: 'download-queue-overall',
      description: 'Download Queue',
      status: `${totalCount} in queue`,
      progress: 0 // Progress bar won't show meaningful data for growing queue
    });
  } else {
    progressTrackerStore.removeProcess('download-queue-overall');
  }
});

/**
 * Add a single volume to the download queue
 */
export function queueVolume(volume: VolumeMetadata): void {
  // Request persistent storage from within the click that queued this download.
  // Cloud volumes are saved off the main gesture in the background worker, so
  // this synchronous enqueue is the only point in the cloud path that still
  // holds user activation — which Firefox needs to show its prompt. All cloud
  // entry points (queueSeriesVolumes, queueVolumesFromCloudFiles) funnel here.
  // Idempotent, so the per-volume repeat during a series queue is harmless.
  void requestPersistentStorage();

  const source = downloadSourceOf(volume);
  const cloudFileId = getCloudFileId(volume);
  const cloudProvider =
    getCloudProvider(volume) ?? volume.cloudPageFolder?.provider ?? volume.stream?.provider;

  // Both flavours of not-installed volume are downloadable: a cloud-only
  // placeholder, and a metadata-only row whose files were removed here.
  if (!needsDownload(volume) || !source || !cloudProvider) {
    console.warn('Can only queue not-installed volumes that the cloud has');
    return;
  }

  const queue = get(queueStore);

  // Check for duplicates by volumeUuid or cloudFileId. A page folder has no file
  // id, and its volume gets another uuid when it is opened while it waits here.
  const isDuplicate = queue.some(
    (item) =>
      item.volumeUuid === volume.volume_uuid ||
      (cloudFileId
        ? item.cloudFileId === cloudFileId
        : cloudBasePath(item.volumeMetadata) === cloudBasePath(volume))
  );

  if (isDuplicate) {
    console.log(`Volume ${volume.volume_title} already in queue`);
    return;
  }

  const queued: QueuedVolume = {
    volumeUuid: volume.volume_uuid,
    cloudProvider,
    seriesTitle: volume.series_title,
    volumeTitle: volume.volume_title,
    volumeMetadata: volume,
    status: 'queued'
  };
  const queueItem: QueueItem = cloudFileId
    ? { ...queued, source: 'archive', cloudFileId }
    : { ...queued, source: 'folder' };

  queueStore.update((q) => [...q, queueItem]);

  // Always call processQueue to handle newly added items
  processQueue();
}

/**
 * Add multiple volumes from a series to the queue
 */
export function queueSeriesVolumes(volumes: VolumeMetadata[]): void {
  const placeholders = volumes.filter((v) => downloadSourceOf(v) !== null);

  if (placeholders.length === 0) {
    console.warn('No downloadable volumes to queue');
    return;
  }

  // Sort alphabetically by series title first, then by volume title
  placeholders.sort((a, b) => {
    const seriesCompare = a.series_title.localeCompare(b.series_title, undefined, {
      numeric: true,
      sensitivity: 'base'
    });
    if (seriesCompare !== 0) {
      return seriesCompare;
    }
    return a.volume_title.localeCompare(b.volume_title, undefined, {
      numeric: true,
      sensitivity: 'base'
    });
  });

  // Add each volume individually (duplicate check happens in queueVolume)
  placeholders.forEach((volume) => queueVolume(volume));
}

/**
 * Parse a filename to extract series and volume information
 * Examples:
 *   "Sample Series 01.cbz" => { series: "Sample Series", volume: "01" }
 *   "Another Test Manga Vol 05.cbz" => { series: "Another Test Manga", volume: "05" }
 */
function parseFilename(filename: string): { series: string; volume: string } {
  // Remove extension
  const nameWithoutExt = filename.replace(/\.(cbz|zip)$/i, '');

  // Try to match common patterns: "Series Name 01", "Series Name v01", "Series Name Vol 01", etc.
  const volumePattern = /^(.+?)\s+(?:vol\.?\s*|v\.?\s*)?(\d+)$/i;
  const match = nameWithoutExt.match(volumePattern);

  if (match) {
    return {
      series: match[1].trim(),
      volume: match[2].padStart(2, '0') // Ensure 2-digit volume numbers
    };
  }

  // Fallback: use entire filename as series, no volume number
  return {
    series: nameWithoutExt,
    volume: '01'
  };
}

/**
 * Queue volumes from cloud file metadata (for sideloaded files)
 * Converts CloudFileMetadata to placeholder VolumeMetadata and queues for download
 */
export function queueVolumesFromCloudFiles(
  cloudFiles: import('./sync/provider-interface').CloudFileMetadata[]
): void {
  const placeholders: VolumeMetadata[] = cloudFiles
    .filter((file) => file.path.toLowerCase().endsWith('.cbz'))
    .map((file) => {
      // Look up file in cache to get proper path with parent folder
      // The cache has the full path (e.g., "SeriesName/Volume01.cbz")
      const cachedFile = unifiedCloudManager.getCloudVolume(file.fileId);
      const filePath = cachedFile?.path || file.path;

      // Use sophisticated extraction for consistent series names
      const { seriesTitle, volumeTitle } = extractTitlesFromPath(filePath);

      // Generate deterministic UUIDs from series + volume names
      // This ensures the same volume gets the same UUID across devices
      const seriesUuid = generateDeterministicUUID(seriesTitle);
      const volumeUuid = generateDeterministicUUID(`${seriesTitle}/${volumeTitle}`);

      return {
        mokuro_version: '0.0.0', // Placeholder - will be updated after download
        series_title: seriesTitle,
        series_uuid: seriesUuid,
        volume_title: volumeTitle,
        volume_uuid: volumeUuid,
        page_count: 0, // Placeholder - will be updated after download
        character_count: 0, // Placeholder - will be updated after download
        page_char_counts: [], // Placeholder - will be updated after download
        isPlaceholder: true,
        cloudProvider: file.provider,
        cloudFileId: file.fileId,
        cloudModifiedTime: file.modifiedTime,
        cloudSize: file.size,
        cloudPath: filePath // Store path for processing (from cache if available)
      };
    });

  queueSeriesVolumes(placeholders);
}

/**
 * Check if a specific volume is in the queue
 */
export function isVolumeInQueue(volumeUuid: string): boolean {
  const queue = get(queueStore);
  return queue.some((item) => item.volumeUuid === volumeUuid);
}

/**
 * Get queue status for an entire series
 */
export function getSeriesQueueStatus(seriesTitle: string): SeriesQueueStatus {
  const queue = get(queueStore);
  const seriesItems = queue.filter((item) => item.seriesTitle === seriesTitle);

  return {
    hasQueued: seriesItems.some((item) => item.status === 'queued'),
    hasDownloading: seriesItems.some((item) => item.status === 'downloading'),
    queuedCount: seriesItems.filter((item) => item.status === 'queued').length,
    downloadingCount: seriesItems.filter((item) => item.status === 'downloading').length
  };
}

/**
 * Get provider credentials for worker downloads
 * For MEGA, creates a temporary share link instead of passing credentials
 * For Local Folder, whose handles no worker can use, the file itself, unread: the one an
 * earlier try was `given`, which cannot be read any more if it was written anew since
 * Implements rate limiting to prevent API congestion
 */
async function getProviderCredentials(
  provider: ProviderType,
  fileId: string,
  given?: Blob
): Promise<any> {
  const activeProvider = unifiedCloudManager.getActiveProvider();
  if (!activeProvider || activeProvider.type !== provider) {
    throw new Error(`Active provider mismatch for download credentials: expected ${provider}`);
  }
  if (!activeProvider.supportsWorkerDownload) {
    if (given) return { file: given };
    const listed = unifiedCloudManager.getCloudVolume(fileId);
    if (!listed) throw new Error('Cloud file not found in cache');
    return { file: await activeProvider.downloadFile(listed) };
  }
  return activeProvider.getWorkerDownloadCredentials
    ? await activeProvider.getWorkerDownloadCredentials(fileId)
    : {};
}

/** The scratch file a downloaded archive is left in (`download-and-decompress`, `scratch`). */
const SCRATCH_ARCHIVE = 'archive';

/** The browser frees what a failed save has written only some 2 s later (Chromium 159). */
const CLEARED_AWAY_MS = 3000;

/**
 * The entries of a downloaded archive that was left on disk, in the shape the
 * worker used to return them: pages as Files that point into the archive (or
 * into scratch space of their own — `archive-reader.ts`), the small files a
 * volume is made from besides (OCR, layers) as bytes.
 * `release` lets go of what the page Files point at: after the volume is saved.
 */
async function entriesOfArchiveOnDisk(
  reader: ArchiveReader,
  onProgress: (done: number, total: number) => void
): Promise<{ entries: DecompressedEntry[]; release: () => Promise<void> }> {
  const pages: string[] = [];
  const small: string[] = [];
  for (const { filename } of reader.entries) {
    if (isSystemFile(filename)) continue;
    const extension = filename.toLowerCase().split('.').pop() || '';
    if (isImageExtension(extension)) pages.push(filename);
    // Not the archives inside it: a download installs one volume and never
    // opens those, and they are no small files to hold in memory.
    else if (/\.mokuro(\.gz)?$/i.test(filename)) small.push(filename);
  }
  const entries: DecompressedEntry[] = [];
  // Before the pages: nothing is held in scratch space yet if this fails.
  for (const [filename, data] of await reader.read(small)) entries.push({ filename, data });
  const extracted = await reader.files(pages, { onProgress });
  for (const [filename, data] of extracted.files) entries.push({ filename, data });
  return { entries, release: extracted.release };
}

/**
 * Convert worker decompressed entries to DecompressedVolume format
 * for use with the unified import system
 */
async function entriesToDecompressedVolume(
  entries: DecompressedEntry[],
  basePath: string
): Promise<DecompressedVolume> {
  let mokuroFile: File | null = null;
  let mokuroCloud: MokuroCloudAttestation | undefined;
  /** The primary so far is the cloud's PLAIN `.mokuro` — which beats its `.gz` twin. */
  let primaryIsPlainSidecar = false;
  let thumbnailSidecar: File | null = null;
  const imageFiles = new Map<string, File>();
  const nestedArchives: File[] = [];
  const layerFiles: Array<{ layerId: string; file: File }> = [];
  let ocrBytesLeft = VOLUME_OCR_BYTES;

  for (const entry of entries) {
    // Skip system files (macOS metadata, etc.)
    if (isSystemFile(entry.filename)) {
      continue;
    }

    const normalizedFilename = normalizeFilename(entry.filename);
    const extension = normalizedFilename.toLowerCase().split('.').pop() || '';

    if (normalizedFilename.endsWith('.mokuro') || normalizedFilename.endsWith('.mokuro.gz')) {
      // `<archive stem>.<id>.mokuro` inside the archive is an OCR LAYER of this
      // volume, never its primary — same archive-presence rule as the cloud
      // listing (`Vol 1.5.mokuro` in `Vol 1.5.cbz` splits to a stem that is
      // not the archive's, so it stays the primary). Classified by NAME before
      // any decoding: a rule-v1 orphan is skipped without being gunzipped
      // (bytes that are not gzip would otherwise fail the whole install).
      const layer = classifyArchiveMokuroEntry(normalizedFilename, getBaseStem(basePath));
      if (layer && 'orphan' in layer) continue;
      const decoded = normalizedFilename.endsWith('.gz')
        ? await parseMokuroGzEntry(entry, normalizedFilename, ocrBytesLeft)
        : new File([entry.data], normalizedFilename, { type: 'application/json' });
      if (!decoded) continue;
      if (normalizedFilename.endsWith('.gz')) ocrBytesLeft -= decoded.size;
      if (layer) {
        layerFiles.push({ layerId: layer.layerId, file: decoded });
      } else {
        // The listed sidecars come after the archive's entries, so the cloud's
        // primary beats a copy embedded in the archive — and the contract's
        // primary is `<Volume>.mokuro`, else `<Volume>.mokuro.gz`, whatever
        // order the listing returned them in.
        const gz = normalizedFilename.endsWith('.gz');
        if (primaryIsPlainSidecar && gz && entry.cloudSidecar) continue;
        mokuroFile = decoded;
        mokuroCloud = entry.cloudSidecar;
        primaryIsPlainSidecar = !!entry.cloudSidecar && !gz;
      }
    } else if (isThumbnailSidecar(normalizedFilename, basePath)) {
      const mimeType = getImageMimeType(extension);
      thumbnailSidecar = new File([entry.data], normalizedFilename, { type: mimeType });
      console.log('[Download Queue] Detected thumbnail sidecar entry:', normalizedFilename);
    } else if (['zip', 'cbz', 'cbr', 'rar', '7z'].includes(extension)) {
      // Nested archive
      nestedArchives.push(new File([entry.data], normalizedFilename));
    } else {
      // Only keep known image extensions as pages.
      // Unknown files were previously coerced to application/octet-stream and surfaced
      // as broken "page 1" entries in the cover picker.
      if (!isImageExtension(extension)) {
        continue;
      }
      const mimeType = getImageMimeType(extension);
      imageFiles.set(
        normalizedFilename,
        new File([entry.data], normalizedFilename, { type: mimeType })
      );
    }
  }

  return {
    mokuroFile,
    thumbnailSidecar,
    imageFiles,
    basePath,
    sourceType: 'cloud',
    nestedArchives,
    ...(layerFiles.length > 0 ? { layerFiles } : {}),
    ...(mokuroFile && mokuroCloud ? { mokuroCloud } : {})
  };
}

/**
 * Is a `.mokuro` entry of an archive an OCR layer of THAT archive's volume?
 * Only when it splits as `<archive stem>.<id>`. `<archive stem>.<ID>` (an id
 * miscased) is an orphan, skipped; any other `.mokuro` is the primary (or a
 * stray the pairing already tolerates). Exported for tests.
 */
export function classifyArchiveMokuroEntry(
  entryName: string,
  archiveStem: string
): { layerId: string } | { orphan: true } | null {
  const name = entryName.split('/').pop() ?? entryName;
  const archive = foldStem(archiveStem);
  const split = splitLayerSidecarName(name);
  if (split) return foldStem(split.stem) === archive ? { layerId: split.layerId } : null;
  const miscased = miscasedLayerStem(name);
  return miscased !== null && foldStem(miscased) === archive ? { orphan: true } : null;
}

/**
 * Process downloaded volume data using unified import system
 * Handles missing pages, image-only volumes, and all other import scenarios
 */

export async function processVolumeData(
  entries: DecompressedEntry[],
  placeholder: VolumeMetadata,
  /**
   * Bytes of the archive that actually arrived, as measured by the worker.
   * Undefined when nothing measured it — the listing's claim is NOT a
   * substitute: it is what the cloud says about a file, not what we received.
   */
  archiveBytes?: number
): Promise<void> {
  // Use the original cloud path for basePath to get proper series extraction
  // Falls back to volume_title if cloudPath not available (older placeholders)
  const basePath =
    (placeholder as VolumeMetadata & { cloudPath?: string }).cloudPath || placeholder.volume_title;

  // Convert entries to DecompressedVolume format
  const decompressedVolume = await entriesToDecompressedVolume(entries, basePath);
  await installVolume(decompressedVolume, placeholder, { archiveBytes });
}

/** Save a volume that is here whole. `folder`: the page folder it came from; else an archive. */
async function installVolume(
  decompressedVolume: DecompressedVolume,
  placeholder: VolumeMetadata,
  {
    archiveBytes,
    folder,
    checkSaved
  }: {
    archiveBytes?: number;
    folder?: PageFolder;
    /** See `saveVolume`. */
    checkSaved?: () => Promise<void>;
  }
): Promise<void> {
  // Use unified import system to process the volume
  // This handles missing pages, image-only volumes, placeholder generation, etc.
  const processedVolume = await processVolume(decompressedVolume);
  // Hash of the bytes installed (`processVolume`) + where the cloud stores them.
  if (decompressedVolume.mokuroCloud && processedVolume.metadata.mokuroSha256) {
    processedVolume.metadata.mokuroCloud = decompressedVolume.mokuroCloud;
  }

  // UUID contract with the catalog placeholder (see `generatePlaceholders`):
  // the queued placeholder keeps whatever uuid it was shown with, and the
  // imported volume must land on the same one so progress recorded against the
  // placeholder (volume-data.json is keyed by uuid) stays attached.
  //
  // - OCR volumes: `processVolume` takes the uuid from the archive's `.mokuro`,
  //   which is the same source the `series.json` index entry was written from,
  //   so an index-backed placeholder already matches. Without an index the
  //   placeholder's uuid was derived from the path and the real one replaces it
  //   — the pre-existing behaviour, and the placeholder disappears because the
  //   local row now owns that cloud path.
  // - Image-only volumes: the import mints a uuid from the path, so the
  //   placeholder's uuid is forced in below.
  //
  // Keep cloud placeholder series identity for image-only imports so they stay grouped
  // with existing volumes before OCR sidecars are applied.
  const isImageOnly =
    !processedVolume.metadata.mokuroVersion || processedVolume.metadata.mokuroVersion.trim() === '';
  if (isImageOnly) {
    processedVolume.metadata.series = placeholder.series_title;
    processedVolume.metadata.seriesUuid = placeholder.series_uuid;
    processedVolume.metadata.volume = placeholder.volume_title;
    processedVolume.metadata.volumeUuid = placeholder.volume_uuid;
    processedVolume.ocrData.volume_uuid = placeholder.volume_uuid;
    processedVolume.fileData.volume_uuid = placeholder.volume_uuid;
  }
  if (folder) {
    if (processedVolume.metadata.missingPages) {
      throw new Error('Some pages of this volume could not be read.');
    }
    // As the cloud spells them: by these the catalog knows the folder as its copy.
    const [series, title] = folder.path.split('/');
    processedVolume.metadata.series = series;
    processedVolume.metadata.volume = title;
  }

  const { uuid, installed } = await uuidToInstallUnder(
    placeholder,
    processedVolume.metadata.volumeUuid,
    folder && { folder, hasText: !isImageOnly }
  );
  processedVolume.metadata.volumeUuid = uuid;
  processedVolume.ocrData.volume_uuid = uuid;
  processedVolume.fileData.volume_uuid = uuid;

  const [existingVolume, existingOcr, existingFiles] = await Promise.all([
    db.volumes.get(processedVolume.metadata.volumeUuid),
    db.volume_ocr.get(processedVolume.metadata.volumeUuid),
    db.volume_files.get(processedVolume.metadata.volumeUuid)
  ]);

  let saved: SavedVolumeData | undefined;
  if (
    // An install that came by another way meanwhile is left alone.
    !installed &&
    shouldReplaceDownloadedVolume(
      existingVolume,
      existingOcr,
      existingFiles,
      processedVolume.metadata.mokuroVersion
    )
  ) {
    // A metadata-only row is this volume's history: leave it for `saveVolume`
    // to fill in place (same uuid, same cover). Any other stale row is replaced
    // wholesale, by the save itself: one that fails leaves the old volume whole.
    const replaceInstalled = existingVolume !== undefined && !isMetadataOnly(existingVolume);

    // Save using unified database function. preserveTitles: the titles here
    // come from the cloud path / legacy .mokuro — sanitizing them would break
    // the stored-title === cloud-path identity for legacy backups (volume
    // reads as un-backed-up, renames miss its files). Legacy titles are
    // sanitized at rename time instead, when the cloud files move with them.
    // Never `replaceInstalled` with `checkSaved`: only a page folder has a check, and one
    // whose volume is installed does not come here.
    saved = await saveVolume(processedVolume, {
      preserveTitles: true,
      replaceInstalled,
      checkSaved
    });
    await dropStrandedMetadataOnlyRow(processedVolume.metadata.volumeUuid);

    // How big the archive we just installed was — inside this branch on
    // purpose: a download that decided to leave the existing row alone did not
    // put those bytes on it, so it has no business restamping its size.
    // `saveVolume` writes the row with a `put`, so this has to come after it.
    await recordArchiveSize(processedVolume.metadata.volumeUuid, archiveBytes);
  }

  // Update cloud file description if folder name doesn't match series title
  const cloudFileId = folder ? null : getCloudFileId(placeholder);
  const cloudProvider = folder?.provider ?? getCloudProvider(placeholder);

  if (cloudFileId && cloudProvider) {
    try {
      const folderName = placeholder.series_title;
      const actualSeriesTitle = processedVolume.metadata.series;

      if (folderName !== actualSeriesTitle && cloudProvider === 'google-drive') {
        // Only Drive supports description updates currently
        const fileMetadata = await driveApiClient.getFileMetadata(
          cloudFileId,
          'capabilities/canEdit,description'
        );
        const canEdit = fileMetadata.capabilities?.canEdit ?? false;
        const currentDescription = fileMetadata.description || '';

        if (canEdit) {
          const hasSeriesTag = /^series:\s*.+/im.test(currentDescription);

          if (!hasSeriesTag) {
            const seriesTag = `Series: ${actualSeriesTitle}`;
            const newDescription = currentDescription
              ? `${seriesTag}\n${currentDescription}`
              : seriesTag;

            await driveApiClient.updateFileDescription(cloudFileId, newDescription);

            // Also update driveFilesCache
            driveFilesCache.updateFileDescription(cloudFileId, newDescription);
            // Update unified cloud manager cache
            unifiedCloudManager.updateCacheEntry(cloudFileId, {
              description: newDescription
            });
          }
        }
      }
    } catch (error) {
      console.warn('Failed to update cloud file description:', error);
    }
  }

  // The volume is installed now. If the cloud archive it came from predates
  // the sidecar convention (mokuro embedded in the .cbz, no cover file), the
  // data the missing sidecars should carry is IN MEMORY right here — the
  // DB-shaped pages `saveVolume` just committed and the cover the import
  // generated — so the import feed uploads them immediately, with no Dexie
  // re-read, gated on this download's provider still being the active one.
  // Fire-and-forget by contract: never throws, never delays this import.
  // (Nothing is ever uploaded beside a page folder for its own sake.)
  if (saved && cloudProvider && !folder) {
    queueSidecarBackfillFromImport(saved, cloudProvider);
  }
  // Safety net for whatever the import feed declined (provider switched
  // mid-download, a download that reused the existing install, no provider on
  // the placeholder): nominate for the deferred drain, which re-derives
  // everything from the provider cache. A volume the import feed already
  // handled no-ops here at the attempted-set check — or, across sessions, at
  // the cache the upload itself updated — without touching the database.
  if (!folder) queueSidecarBackfillForVolume(processedVolume.metadata.volumeUuid);

  // OCR layers: the ones that travelled INSIDE the archive attach now, and the
  // ones listed beside it in the cloud (`<title>.<id>.mokuro`, e.g. a bunko
  // engine's output) are pulled from the listing already in hand — so a fresh
  // download shows its layers without waiting for a second listing.
  void installDownloadedLayers(
    processedVolume.metadata.volumeUuid,
    decompressedVolume.layerFiles,
    cloudProvider ?? undefined
  );

  // The volume is INSTALLED now (freshly saved, or the kept existing install)
  // and its measured page/char counts are in Dexie — publish them. Without
  // this, installing never scheduled a `series.json` write at all, so a
  // published 0/0 no-metadata entry for this volume stood forever: the first
  // browse-time write ratchets the file into existence with only the shown
  // volume measured, and after that cover resolution takes the indexed path
  // (no measurement, no write) while the sidecar backfill sees the stampless
  // 0/0 entry as never-stale and the installed volume as never-pull — nothing
  // left to trigger a write (see `maybeScheduleSeriesHealWrite` in
  // `series-backfill.ts`, this trigger's read-cycle counterpart).
  //
  // Scheduled under the FOLDER title (the placeholder's series_title comes
  // from the cloud path), with no options: no `fromCloudListing` — no listing
  // was fetched to back this schedule, so the debounced write pays the
  // ordinary TTL-coalesced refresh — and the 2 s per-series debounce is what
  // makes a batch install of one series coalesce into ~one PUT instead of one
  // per volume. Gated so read-only providers and servers that compile
  // series.json themselves are never written to; the write re-checks its own
  // gates at fire time. A page folder alone is never a reason to write the file
  // (`docs/agents/series-json.md`).
  if (!folder && hasWritableNonServerProvider()) {
    scheduleSeriesFileWrite(placeholder.series_title);
  }
}

function getSidecarCandidatesForPlaceholder(placeholder: VolumeMetadata): string[] {
  const cloudPath =
    (placeholder as VolumeMetadata & { cloudPath?: string }).cloudPath ||
    `${placeholder.series_title}/${placeholder.volume_title}.cbz`;
  const noExt = cloudPath.replace(/\.(cbz|zip|cbr|rar|7z)$/i, '');
  return [`${noExt}.mokuro`, `${noExt}.mokuro.gz`, `${noExt}.webp`];
}

function normalizePathKey(value: string): string {
  return normalizeFilename(value).toLowerCase();
}

function basename(path: string): string {
  return path.split('/').pop() || path;
}

function dirname(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx >= 0 ? path.slice(0, idx) : '';
}

function findSidecarFiles(
  placeholder: VolumeMetadata,
  allFiles: import('./sync/provider-interface').CloudFileMetadata[]
): import('./sync/provider-interface').CloudFileMetadata[] {
  const exactCandidates = new Set(
    getSidecarCandidatesForPlaceholder(placeholder).map((candidate) => normalizePathKey(candidate))
  );

  // Fast path: exact normalized path match
  const exactMatches = allFiles.filter((file) => exactCandidates.has(normalizePathKey(file.path)));
  if (exactMatches.length > 0) {
    console.log(
      '[Download Queue] Sidecar exact matches:',
      exactMatches.map((file) => file.path)
    );
    return exactMatches;
  }

  // Fallback: robust basename/stem matching to handle encoded paths and naming variance.
  const targetStem = normalizePathKey(placeholder.volume_title);
  const cloudPath =
    (placeholder as VolumeMetadata & { cloudPath?: string }).cloudPath ||
    `${placeholder.series_title}/${placeholder.volume_title}.cbz`;
  const cloudDir = normalizePathKey(dirname(cloudPath));
  const seriesDir = normalizePathKey(placeholder.series_title);

  const fallbackMatches = allFiles.filter((file) => {
    const filePathKey = normalizePathKey(file.path);
    // Directly in the archive's own directory or the series folder: deeper, a
    // namesake is a page image or another volume's file.
    if (!isDirectlyInFolder(filePathKey, cloudDir) && !isDirectlyInFolder(filePathKey, seriesDir)) {
      return false;
    }

    const name = normalizePathKey(basename(file.path));
    return (
      name === `${targetStem}.mokuro` ||
      name === `${targetStem}.mokuro.gz` ||
      name === `${targetStem}.webp`
    );
  });

  if (fallbackMatches.length > 0) {
    console.log(
      '[Download Queue] Sidecar fallback matches:',
      fallbackMatches.map((file) => file.path)
    );
    return fallbackMatches;
  }

  console.log(
    '[Download Queue] No sidecar matches found for:',
    placeholder.series_title,
    placeholder.volume_title
  );
  return [];
}

/**
 * The stored file's identity for a sidecar just downloaded from the listing:
 * the listing's size when it has one (else the bytes received — the same file),
 * and its mtime unless the cache entry is a provisional client-clock stamp.
 */
function listedSidecarAttestation(
  provider: string,
  file: import('./sync/provider-interface').CloudFileMetadata,
  receivedBytes: number
): MokuroCloudAttestation | undefined {
  const size = file.size && file.size > 0 ? file.size : receivedBytes;
  if (!(size > 0)) return undefined;
  const modified = file.modifiedTimeProvisional ? undefined : isoToEpochSeconds(file.modifiedTime);
  return { provider, size, ...(modified !== undefined ? { modified } : {}) };
}

async function downloadSidecarEntries(placeholder: VolumeMetadata): Promise<DecompressedEntry[]> {
  const provider = unifiedCloudManager.getActiveProvider();
  if (!provider) return [];

  const allFiles = unifiedCloudManager.getAllCloudVolumes();
  const selected = findSidecarFiles(placeholder, allFiles);
  if (selected.length > 0) {
    console.log(
      '[Download Queue] Downloading sidecars:',
      selected.map((sidecar) => sidecar.path)
    );
  }

  const sidecarEntries: DecompressedEntry[] = [];
  for (const sidecar of selected) {
    const blob = await provider.downloadFile(sidecar);
    const data = await readSource(blob, 0, blob.size);
    const filename = sidecar.path.split('/').pop() || sidecar.path;
    const cloudSidecar = /\.mokuro(\.gz)?$/i.test(filename)
      ? listedSidecarAttestation(provider.type, sidecar, data.byteLength)
      : undefined;
    sidecarEntries.push({ filename, data, ...(cloudSidecar ? { cloudSidecar } : {}) });
  }

  return sidecarEntries;
}

/**
 * Handle download errors consistently
 */
function handleDownloadError(item: QueueItem, processId: string, errorMessage: string): void {
  progressTrackerStore.updateProcess(processId, {
    progress: 0,
    status: `Error: ${errorMessage}`
  });
  showErrorNotice(`Download failed: ${item.volumeTitle} — ${errorMessage || 'Unknown error'}`);
  queueStore.update((q) => q.filter((i) => i.volumeUuid !== item.volumeUuid));
  removeProcessLater(processId);
}

/** Unless the volume is downloading again by then: its row has the same id. */
function removeProcessLater(processId: string): void {
  setTimeout(() => {
    if (!get(queueStore).some((item) => processIdOf(item) === processId)) {
      progressTrackerStore.removeProcess(processId);
    }
  }, 3000);
}

/**
 * Check if queue is empty and release shared pool if so
 */
function checkAndTerminatePool(): void {
  const currentQueue = get(queueStore);
  if (currentQueue.length === 0 && processingStarted) {
    decrementPoolUsers();
    processingStarted = false;
  }
}

/**
 * Cleanup MEGA share link after download completes or fails
 *
 * NOTE: Cleanup failures are not critical. MEGA likely reuses existing share links,
 * so if cleanup fails (due to disconnect, crash, etc.), the next download attempt
 * will automatically reuse the existing link. This provides a self-healing behavior
 * where orphaned links are eventually reused and cleaned up on successful downloads.
 */
async function cleanupProviderDownloadCredentials(
  providerType: ProviderType,
  fileId: string
): Promise<void> {
  const activeProvider = unifiedCloudManager.getActiveProvider();
  if (!activeProvider || activeProvider.type !== providerType) return;
  if (activeProvider.cleanupWorkerDownload) {
    await activeProvider.cleanupWorkerDownload(fileId);
  }
}

/**
 * Process download using workers for all providers
 * - Google Drive: Workers download with OAuth token and decompress
 * - WebDAV: Workers download with Basic Auth and decompress
 * - MEGA: Workers download from share link via MEGA API and decompress
 * - Local Folder: Workers copy the file they are handed to scratch space, in one read;
 *   where that cannot be had, or when it came to nothing, they unpack the file where it is
 */
async function processDownload(item: ArchiveItem, processId: string): Promise<void> {
  const provider = unifiedCloudManager.getActiveProvider();

  if (!provider) {
    handleDownloadError(item, processId, `No cloud provider authenticated`);
    return;
  }

  const pool = await getFileProcessingPool();
  const fileSize = getCloudSize(item.volumeMetadata) || 0;

  const providerType = provider.type;
  const downloadConcurrencyLimit = provider.downloadConcurrencyLimit;
  const row = downloadRow(processId, providerType === 'filesystem');

  // Estimate memory requirement (download + decompress + processing overhead)
  // More accurate multiplier: compressed file + decompressed data + working memory
  // Where the archive is left on disk (see `scratch` below) the worker holds a
  // download's pieces only while writing them (WebDAV, MEGA, Local Folder), or the archive
  // once (providers that receive it whole) — never its decompressed pages.
  let onDisk = (await storesBlobsFaithfully()) && (await scratchFilesSupported());
  const streamsToDisk = ['webdav', 'mega', 'filesystem'].includes(providerType);
  const inMemory = Math.max(fileSize * 2.8, 50 * 1024 * 1024);
  const memoryRequirement = !onDisk
    ? inMemory
    : streamsToDisk
      ? 64 * 1024 * 1024
      : fileSize * 1.1 + 50 * 1024 * 1024;

  // Create worker metadata
  const workerMetadata: WorkerVolumeMetadata = {
    volumeUuid: item.volumeUuid,
    driveFileId: item.cloudFileId,
    seriesTitle: item.seriesTitle,
    volumeTitle: item.volumeTitle,
    driveModifiedTime: getCloudModifiedTime(item.volumeMetadata) ?? undefined,
    driveSize: getCloudSize(item.volumeMetadata) ?? undefined
  };

  // Where the browser can import a file-backed archive by reference, the worker
  // leaves the download on disk and nothing is decompressed into memory.
  let scratch: ScratchLease | null = null;
  let given: Blob | undefined;
  const fileName = item.volumeTitle + '.cbz';

  /**
   * A Local Folder's file is still there, and its copy may have had the room that the
   * volume needs: once more, from the file itself. For after everything was let go of.
   */
  const tryWithoutCopy = async () => {
    await new Promise((resolve) => setTimeout(resolve, CLEARED_AWAY_MS));
    onDisk = false;
    task.memoryRequirement = inMemory;
    pool.addTask(task);
  };

  // Create worker task for download+decompress
  const task: WorkerTask = {
    id: item.cloudFileId,
    memoryRequirement,
    provider: `${providerType}:download`,
    providerConcurrencyLimit: downloadConcurrencyLimit,
    metadata: workerMetadata,
    // Defer credential fetching until worker is actually ready (prevents race conditions in queue ordering)
    prepareData: async () => {
      // Get provider credentials (for MEGA, this creates a temporary share link)
      const credentials = await getProviderCredentials(providerType, item.cloudFileId, given);
      given = credentials.file;
      scratch = onDisk
        ? await leaseScratchDirectory(`download-${generateUUID()}`).catch(() => null)
        : null;

      return {
        mode: 'download-and-decompress',
        provider: providerType,
        fileId: item.cloudFileId,
        fileName,
        credentials,
        metadata: workerMetadata,
        ...(scratch
          ? {
              scratch: { directory: scratch.directory, file: SCRATCH_ARCHIVE },
              expectedSize: credentials.file?.size ?? fileSize
            }
          : {})
      };
    },
    onProgress: ({ loaded, total, phase }) =>
      phase === 'unpacking' ? row.unpacked(loaded, total) : row.arrived(loaded, total),
    onComplete: async (data, releaseMemory) => {
      let releasePages: () => Promise<void> = async () => {};
      let again = false;
      // Unpacking and saving: nothing but this device's own storage is read and written.
      let storing = false;
      try {
        let archiveEntries: DecompressedEntry[] = data.entries;
        if (data.archiveOnDisk && scratch) {
          // Under its own name, by which what is wrong with it is told.
          const archive = new File([await scratch.open(SCRATCH_ARCHIVE)], fileName);
          const reader = await readArchive(archive);
          storing = true;
          const unpacked = await entriesOfArchiveOnDisk(reader, row.unpacked);
          archiveEntries = unpacked.entries;
          releasePages = unpacked.release;
          storing = false;
        }

        row.besides();
        const sidecarEntries = await downloadSidecarEntries(item.volumeMetadata);
        const allEntries =
          sidecarEntries.length > 0 ? [...archiveEntries, ...sidecarEntries] : archiveEntries;
        console.log(
          '[Download Queue] Sidecar entries merged:',
          sidecarEntries.map((entry) => entry.filename)
        );
        row.saving();
        storing = true;
        // Saved in here — only then may what the page Files point at go (the `finally`).
        await processVolumeData(allEntries, item.volumeMetadata, data.archiveSize);

        row.done();

        queueStore.update((q) => q.filter((i) => i.volumeUuid !== item.volumeUuid));
        setTimeout(() => progressTrackerStore.removeProcess(processId), 3000);

        // Process next item in queue
        processQueue();
      } catch (error) {
        console.error(`Failed to process ${item.volumeTitle}:`, error);
        // Whatever it was: a full device shows itself in many ways.
        again =
          storing &&
          !!data.archiveOnDisk &&
          providerType === 'filesystem' &&
          !(error instanceof ArchiveRefusedError);
        if (again) row.waiting();
        else {
          row.stop();
          handleDownloadError(item, processId, messageOf(error, storing));
        }
      } finally {
        await releasePages();
        await scratch?.release();
        await cleanupProviderDownloadCredentials(provider.type, item.cloudFileId);
        releaseMemory();
        if (again) await tryWithoutCopy();
        else checkAndTerminatePool();
      }
    },
    onError: async (data) => {
      console.error(`Error downloading ${item.volumeTitle}:`, data.error);
      const noRoom = data.kind === 'no-room';
      const again = noRoom && onDisk && providerType === 'filesystem';
      if (again) row.waiting();
      else row.stop();
      await scratch?.release();
      await cleanupProviderDownloadCredentials(provider.type, item.cloudFileId);
      if (again) return tryWithoutCopy();
      handleDownloadError(item, processId, noRoom ? NO_SPACE : data.error);
      checkAndTerminatePool();

      // Process next item in queue even after error
      processQueue();
    }
  };

  pool.addTask(task);
}

/**
 * Install a volume from its page folder. The pages come through the reader's own
 * page limiter and page cache, on the main thread; no worker is involved.
 */
async function processFolderDownload(
  item: Extract<QueueItem, { source: 'folder' }>,
  processId: string
): Promise<void> {
  const row = downloadRow(processId, item.cloudProvider === 'filesystem');
  let storing = false;
  try {
    const provider = unifiedCloudManager.getActiveProvider();
    if (!provider) throw new Error('No cloud provider authenticated');
    const { downloadPageFolder } = await import('./page-folder-download');
    const downloaded = await downloadPageFolder(provider, item.volumeMetadata, row.pages);
    row.saving();
    storing = true;
    const checkPages = () => assertReadable(downloaded.sources);
    await installVolume(downloaded.volume, item.volumeMetadata, {
      folder: downloaded.folder,
      checkSaved: downloaded.checkSaved ? checkPages : undefined
    }).catch(async (error) => {
      // Where the save copies the files of the folder, one that is gone fails it by any name.
      if (!isQuotaError(error)) await checkPages();
      throw error;
    });
    // Not before: until the save the kept pages are all a next try would have.
    await downloaded.endStream();
    row.done();
    queueStore.update((q) => q.filter((i) => i.volumeUuid !== item.volumeUuid));
    removeProcessLater(processId);
  } catch (error) {
    console.error(`Failed to download the pages of ${item.volumeTitle}:`, error);
    // Of a Local Folder some pages are read only now: that they cannot be is not for want of space.
    const unreadable = error instanceof ArchiveUnreadableError;
    handleDownloadError(item, processId, messageOf(error, storing && !unreadable));
  } finally {
    row.stop();
    checkAndTerminatePool();
    processQueue();
  }
}

const NO_SPACE = 'Not enough space on this device, so the volume was not added.';

/** The browser's own errors, also as Dexie hands them on, and pages it cannot give back. */
const isBrowserError = (error: unknown) =>
  error instanceof DOMException ||
  error instanceof ArchiveUnreadableError ||
  (error instanceof Error && 'inner' in error);

/**
 * `storing`: it happened while only this device's own storage was at work. A full disk
 * has a dozen names there, none of which says so.
 */
function messageOf(error: unknown, storing: boolean): string {
  if (isQuotaError(error)) return NO_SPACE;
  if (storing && isBrowserError(error)) {
    return 'The volume could not be saved. This device may be out of space.';
  }
  return (error as Partial<Error> | null)?.message || 'Unknown error';
}

/**
 * Process the queue - unified download handling for all providers
 * Processes items one at a time to preserve queue ordering
 * When a download completes, processQueue() is called again to start the next item
 */
async function processQueue(): Promise<void> {
  // Check if there are queued items and initialize pool if needed
  // Take initial snapshot just to check if we need to initialize
  const initialQueue = get(queueStore);
  const hasQueuedItems = initialQueue.some((item) => item.status === 'queued');

  // Mark processing as started and register as pool user if we have queued items
  if (hasQueuedItems && !processingStarted) {
    processingStarted = true;
    incrementPoolUsers();

    // Pre-initialize the pool BEFORE processing any items
    await getFileProcessingPool();
  }

  // CRITICAL: Re-fetch queue state AFTER any await points
  // This prevents race conditions where multiple processQueue() calls interleave
  // and process the same item using stale snapshots
  const queue = get(queueStore);
  // One page folder at a time, beside the archives: it calls here when it ends.
  const folderRuns = queue.some(
    (item) => item.source === 'folder' && item.status === 'downloading'
  );
  const queuedItems = queue.filter(
    (item) => item.status === 'queued' && !(folderRuns && item.source === 'folder')
  );

  // Process only the FIRST queued item to preserve ordering
  // When it completes, it will call processQueue() again to process the next item
  // This ensures downloads complete in the order they were queued
  const item = queuedItems[0];
  if (!item) {
    return; // No queued items
  }

  // Get active provider (single-provider architecture)
  const provider = unifiedCloudManager.getActiveProvider();
  if (!provider) {
    console.error(`[Download Queue] No cloud provider authenticated, skipping ${item.volumeTitle}`);
    return;
  }

  // Mark as downloading
  queueStore.update((q) =>
    q.map((i) => (i.volumeUuid === item.volumeUuid ? { ...i, status: 'downloading' as const } : i))
  );

  const processId = processIdOf(item);

  // Add progress tracker
  progressTrackerStore.addProcess({
    id: processId,
    description: `Downloading ${item.volumeTitle}`,
    progress: 0,
    status: 'Starting download...'
  });

  // Start download - process one at a time to preserve queue ordering
  // When this completes, onComplete will call processQueue() to start the next item
  if (item.source === 'folder') void processFolderDownload(item, processId);
  else processDownload(item, processId);
}

// Export the store for reactive subscriptions
export const downloadQueue = {
  subscribe: queueStore.subscribe,
  queueVolume,
  queueSeriesVolumes,
  isVolumeInQueue,
  getSeriesQueueStatus
};

async function installDownloadedLayers(
  volumeUuid: string,
  layerFiles: Array<{ layerId: string; file: File }> | undefined,
  cloudProvider: ProviderType | undefined
): Promise<void> {
  try {
    for (const entry of layerFiles ?? []) {
      const read = await readLayerFile(entry.file);
      // Passive: a layer embedded in the archive must lose to the real sidecar
      // the pull below (or any later listing) finds, never be pushed over it —
      // and to a local row with unpushed edits, which the attach leaves alone.
      if (read) {
        await attachLayerToVolume(volumeUuid, entry.layerId, read.pages, {
          passive: true,
          engine: read.engine,
          made: read.made
        });
      }
    }
    if (cloudProvider) await pullLayersForVolume(volumeUuid, cloudProvider);
  } catch (error) {
    console.warn('[Download Queue] could not install OCR layers:', error);
  }
}
