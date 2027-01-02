import { writable, get } from 'svelte/store';
import type { VolumeMetadata } from '#lib/types/index.js';
import type { WorkerTask } from './worker-pool';
import { getBackupUiBridge } from './backup-ui';
import { sidecarListingMaxAge } from './sync/listing-refresh';
import { unifiedCloudManager } from './sync/unified-cloud-manager';
import type {
  BackupProviderType,
  PageFolder,
  ProviderStatus,
  ServerOcrQueued,
  SyncProvider,
  UploadFileResult
} from './sync/provider-interface';
import { isPseudoProvider, exportProvider } from './sync/provider-interface';
import {
  accountCanAddFiles,
  accountCanAddToSeries,
  CANNOT_ADD_FILES_MESSAGE,
  CANNOT_ADD_TO_SERIES_MESSAGE,
  closedSeriesNotice,
  OWNERSHIP_REFRESH_MAX_AGE_MS
} from './sync/account-capabilities';
import {
  cancelPoolTasks,
  getFileProcessingPool,
  incrementPoolUsers,
  decrementPoolUsers
} from './file-processing-pool';
import { registerUploadCanceller } from './sync/upload-cancellation';
import { downloadFileBlob } from './volume-sidecars';
import { stampLayersSynced, type LayerUploadSnapshot } from '#lib/metadata/layer-sync.js';
import { migrateLegacyBrowserOcr } from '#lib/browser-ocr/migrate.js';
import { personalLayerAccount } from '#lib/catalog/mokuro-hash.js';
import { freshGateStatus } from '#lib/util/sync/identity-gates.js';
import { uploadVolumeFiles } from './volume-upload-order';
import { flushCatalogFileWrites } from '#lib/metadata/catalog-file-sync.js';
import {
  cancelScheduledSeriesFileWrite,
  markListingFresh,
  scheduleSeriesFileWrite
} from '#lib/metadata/series-file-sync.js';
import { isVolumeInstalled } from '#lib/catalog/volume-state.js';
import { normalizeVolumeTitleKey } from '#lib/metadata/series-key.js';
import { recordArchiveSize } from '#lib/catalog/archive-size.js';
import { streamScopeOf } from '#lib/catalog/stream-scope.js';
import {
  recordUploadedPrimarySidecar,
  recordUploadedPrimarySidecarBlob
} from '#lib/catalog/mokuro-upload-record.js';
import { clearUploadFailure, recordUploadFailure } from './upload-failures';
import { isStorageFullFailure, storageFullMessage } from './sync/core/storage-full';
import { getUploadWorkerCredentials, prepareSeriesUploadTarget } from './upload-worker-credentials';
import { cacheManager } from './sync/cache-manager';
import { uploadCacheEntry } from './sync/cloud-cache-interface';
import { libraryOf } from './sync/library-access';
import { assertSignedInAs, isBackedUpAsPages, uploadMissingSidecars } from './page-folder-upload';
import { pageFolderOfVolume, pageFolderRefusal, pageFolderTitle } from './sync/page-folder-guard';

export interface SidecarOptions {
  includeSidecars: boolean;
  embedSidecarsInArchive: boolean;
}
// Note: prepareVolumeData is no longer used - worker reads from IndexedDB directly

// Type for provider instances (real or export)
type ProviderInstance = SyncProvider | typeof exportProvider;

export interface BackupQueueItem {
  volumeUuid: string;
  seriesTitle: string;
  volumeTitle: string;
  provider: BackupProviderType; // Provider type string for routing
  uploadConcurrencyLimit: number; // Concurrency limit from provider instance
  volumeMetadata: VolumeMetadata;
  status: 'queued' | 'backing-up';
  downloadFilename?: string; // Only for export-for-download pseudo-provider
  sidecarOptions: SidecarOptions;
}

interface SeriesQueueStatus {
  hasQueued: boolean;
  hasBackingUp: boolean;
  queuedCount: number;
  backingUpCount: number;
}

interface WorkerUploadSidecars {
  mokuro?: { filename: string; blob: Blob };
  thumbnail?: { filename: string; blob: Blob };
  layers?: Array<{ layerId: string; filename: string; blob: Blob; updatedAt: string }>;
}

interface WorkerUploadCompleteData {
  type: 'complete';
  fileId?: string;
  /** Server-reported mtime from the upload response, when the provider returned one. */
  modifiedTime?: string;
  size?: number;
  data?: Uint8Array;
  filename?: string;
  sidecars?: WorkerUploadSidecars;
  /** Worker-driven uploads: the layers as serialized and uploaded (see the worker). */
  layerSnapshots?: LayerUploadSnapshot[];
  /** Worker-driven uploads: the primary `.mokuro` as uploaded (hash of the bytes sent). */
  mokuroSidecar?: { sha256: string; size: number; modifiedTime?: string };
  /** The server queued the archive for OCR (WebDAV to mokuro-bunko). */
  serverOcr?: ServerOcrQueued;
  /** The PUT response said the server stages and verifies PUTs (`X-Mokuro-Put`). */
  serverPutVerified?: boolean;
}

/**
 * The server queued the archive for OCR: watch the volume on that server's
 * queue file (`server-ocr-queue.ts`), which starts polling at once. A cloud
 * upload answers nothing about OCR; while a cloud-direct Bunko's marker is
 * fresh on that library the volume is watched on its queue file instead
 * (`watchCloudUpload` checks the marker and does nothing without one).
 */
async function rememberServerOcr(
  item: Pick<BackupQueueItem, 'volumeUuid' | 'seriesTitle' | 'volumeTitle'>,
  serverOcr: ServerOcrQueued | undefined
): Promise<void> {
  if (!serverOcr) {
    try {
      const { watchCloudUpload } = await import('#lib/catalog/server-ocr-queue.js');
      await watchCloudUpload({
        volumeUuid: item.volumeUuid,
        series: item.seriesTitle,
        volume: item.volumeTitle
      });
    } catch (error) {
      console.debug('[Backup] Could not watch the cloud Bunko queue:', error);
    }
    return;
  }
  try {
    const { watchUploadedVolume } = await import('#lib/catalog/server-ocr-queue.js');
    await watchUploadedVolume({
      volumeUuid: item.volumeUuid,
      series: item.seriesTitle,
      volume: item.volumeTitle,
      manifestUrl: serverOcr.manifestUrl
    });
  } catch (error) {
    console.warn('[Backup] Could not watch the server OCR queue:', error);
  }
}

// Internal queue state
const queueStore = writable<BackupQueueItem[]>([]);

// Track if this queue is currently using the shared pool
let processingStarted = false;

/** The end of the run in flight (`finishBackupRun` from `checkAndTerminatePool`), or null. */
let runEnding: Promise<void> | null = null;

/**
 * Per provider, how many times its uploads were cancelled
 * (`cancelBackupsForProvider`). An item compares the count it started under
 * at each await, so work already past the queue when the cancel landed stops
 * there instead of reaching the pool.
 */
const cancelGenerations = new Map<string, number>();

/**
 * The run in flight had its uploads cancelled (a logout): its drain ends
 * without the run-end listing and metadata writes. They would list and write
 * an account that is being logged out, and a listing landing after the
 * logout cleared the caches would fill them with that account's files again.
 * Cleared when the drain happens, and when a new cloud upload joins the run.
 */
let skipRunEnd = false;

/**
 * Is a backup/export run currently draining the queue?
 *
 * Read by the two upload-success sites below to decide how they schedule this
 * volume's `series.json` write (see `scheduleSeriesFileWrite`'s
 * `duringBackupRun` option in `series-file-sync.ts` for what that changes).
 * Exposed as a function rather than the raw flag so the writer module reads
 * an intent, not a mutable internal — and because it must be evaluated AT THE
 * CALL SITE, synchronously, inside the same `onComplete` handler that just
 * finished: that is the instant that is genuinely "mid-run", not whatever the
 * flag happens to read 2 seconds later when the debounce timer fires.
 */
export function isBackupRunActive(): boolean {
  return processingStarted;
}

// Queue lock: Ensures processQueue() executions wait in line instead of skipping
// Each call waits for the previous one to finish before proceeding
let queueLock = Promise.resolve();

// Subscribe to queue changes and update progress tracker
let lastQueueCount = 0;
queueStore.subscribe((queue) => {
  const totalCount = queue.length;

  if (totalCount > 0) {
    getBackupUiBridge().addProgress(
      'backup-queue-overall',
      'Backup Queue',
      `${totalCount} in queue`,
      0
    );
  } else {
    getBackupUiBridge().removeProgress('backup-queue-overall');
    if (lastQueueCount > 0) {
      // Drain: the uploads may have changed what this account owns server-side
      // (mokuro-bunko grants series ownership from archive uploads), so re-ask
      // the identity endpoint — otherwise the edit/delete gates keep judging by
      // the connect-time snapshot and wrongly block series just uploaded.
      void unifiedCloudManager.getActiveProvider()?.refreshIdentity?.();
    }
  }
  lastQueueCount = totalCount;
});

/**
 * What `queueVolumeForBackup` did with a volume:
 * - `added`: queued by THIS call;
 * - `already-queued`: it was queued for this provider already (nothing new —
 *   announcing it as added over-reports a second Backup press);
 * - `refused`: skipped. The queue told the user why itself, and a caller's
 *   own snackbar would wipe that notice out of the snackbar's one slot.
 */
export type QueueBackupResult = 'added' | 'already-queued' | 'refused';

/** Add a single volume to the backup queue (see {@link QueueBackupResult}). */
export function queueVolumeForBackup(
  volume: VolumeMetadata,
  providerInstance?: SyncProvider,
  sidecarOptions: SidecarOptions = { includeSidecars: true, embedSidecarsInArchive: false }
): QueueBackupResult {
  // Nothing to upload for a volume whose pages are not on this device (a
  // metadata-only row, or a cloud placeholder that never was).
  if (!isVolumeInstalled(volume)) {
    console.warn('Skipping backup of a volume that is not installed:', volume.volume_title);
    return 'refused';
  }

  // Get default provider if not specified
  const targetProvider = providerInstance || unifiedCloudManager.getDefaultProvider();
  if (!targetProvider) {
    console.warn('No cloud provider available for backup');
    getBackupUiBridge().notify('Please connect to a cloud storage provider first');
    return 'refused';
  }

  // An account the server lets sync progress but not add files (bunko
  // `registered`): every upload would be refused per file, every time.
  if (!accountCanAddFiles(targetProvider.getStatus?.())) {
    console.info('Skipping backup: this account cannot add files on this server');
    getBackupUiBridge().notify(CANNOT_ADD_FILES_MESSAGE);
    return 'refused';
  }

  // The folder the cloud already holds for this series, in ITS spelling:
  // a server that merged `one piece/` into `One Piece/` would otherwise be
  // handed the losing folder again. The exact title when the cloud has it
  // (or has no such series). Not gated on bunko: on plain storage too, a
  // title with no exact folder joins the folder folding onto it instead of
  // minting a second spelling beside it.
  const seriesTitle = unifiedCloudManager.resolveCloudFolderTitle(volume.series_title);

  // bunko 0.8: another account owns this series, so every file would be
  // refused. (A series backup filters these out first, with one notice.)
  if (!accountCanAddToSeries(targetProvider.getStatus?.(), seriesTitle)) {
    console.info(`Skipping backup: another account owns '${seriesTitle}' on this server`);
    getBackupUiBridge().notify(CANNOT_ADD_TO_SERIES_MESSAGE);
    return 'refused';
  }

  const queue = get(queueStore);

  // Check for duplicates by volumeUuid:provider (allows same volume to be queued for different providers)
  const isDuplicate = queue.some(
    (item) => item.volumeUuid === volume.volume_uuid && item.provider === targetProvider.type
  );

  if (isDuplicate) {
    console.log(`Volume ${volume.volume_title} already in backup queue for ${targetProvider.type}`);
    return 'already-queued';
  }

  const queueItem: BackupQueueItem = {
    volumeUuid: volume.volume_uuid,
    seriesTitle,
    volumeTitle: volume.volume_title,
    provider: targetProvider.type,
    uploadConcurrencyLimit: targetProvider.uploadConcurrencyLimit,
    volumeMetadata: volume,
    status: 'queued',
    sidecarOptions
  };

  queueStore.update((q) => [...q, queueItem]);

  // Always call processQueue to handle newly added items
  processQueue();
  return 'added';
}

/**
 * Add a single volume to the export queue (local download)
 */
export function queueVolumeForExport(
  volume: VolumeMetadata,
  filename: string,
  extension: 'zip' | 'cbz' = 'cbz',
  sidecarOptions: SidecarOptions = { includeSidecars: false, embedSidecarsInArchive: false }
): void {
  // Same rule as the backup queue: there are no pages to write out.
  if (!isVolumeInstalled(volume)) {
    console.warn('Skipping export of a volume that is not installed:', volume.volume_title);
    return;
  }

  const queue = get(queueStore);

  // Check for duplicates by volumeUuid
  const isDuplicate = queue.some((item) => item.volumeUuid === volume.volume_uuid);

  if (isDuplicate) {
    console.log(`Volume ${volume.volume_title} already in export queue`);
    return;
  }

  const queueItem: BackupQueueItem = {
    volumeUuid: volume.volume_uuid,
    seriesTitle: volume.series_title,
    volumeTitle: volume.volume_title,
    provider: exportProvider.type,
    uploadConcurrencyLimit: exportProvider.uploadConcurrencyLimit,
    volumeMetadata: volume,
    status: 'queued',
    downloadFilename: filename,
    sidecarOptions
  };

  queueStore.update((q) => [...q, queueItem]);

  // Always call processQueue to handle newly added items
  processQueue();
}

/** The provider's page folders, as listed; none in a library of archives. */
function pageFoldersOf(provider: SyncProvider | null, series?: string): PageFolder[] {
  return (provider && cacheManager.getCache(provider.type)?.listing?.getPageFolders(series)) || [];
}

const seriesOf = ({ path }: PageFolder) => path.slice(0, path.lastIndexOf('/'));

/** Those of a series in every spelling of it: where names ignore case, `s/` is `S/`. */
function pageFoldersAlike(provider: SyncProvider, series: string): PageFolder[] {
  const key = normalizeVolumeTitleKey(series);
  return pageFoldersOf(provider).filter(
    (folder) => normalizeVolumeTitleKey(seriesOf(folder)) === key
  );
}

/**
 * May the worker send this volume's sidecars, replacing those in the cloud as it
 * always does? Not where a page folder may use them: the volume's own, or one
 * whose files can be spelled like this volume's (`Vol 1` and `Vol 1.5`: the text of
 * one reads as a layer of the other). Those that are not listed yet are then sent
 * from here, before the archive; layer sync sees to the layers. Throws when the
 * series cannot be listed: nothing goes up unchecked.
 *
 * A backup goes to the folder it was queued for or nowhere. So this throws too when such a
 * page folder lies in another spelling of the series and the root does not show the queued
 * one beside it: another device made `S/` meanwhile, and where names ignore case the files
 * of `s/` are those in `S/`. The list is new by then, and the next backup is queued for `S/`.
 * Unless that list has an archive of the volume: then no backup is offered any more, and
 * `onBackedUp` is told before the throw.
 */
async function workerSendsSidecars(
  provider: SyncProvider,
  item: BackupQueueItem,
  onBackedUp: () => void
): Promise<boolean> {
  if (!item.sidecarOptions.includeSidecars) return false;
  const { seriesTitle: series, volumeTitle: stem, volumeUuid } = item;
  // Before the first listing, or after one that failed, nobody knows of any page folder.
  const listing = cacheManager.getCache(provider.type)?.listing;
  if (!listing) return true;
  // A sign-in can fall into every request here. An account may get its name by the first.
  const session = listing.session();
  let scope = streamScopeOf(provider);
  if (listing.hasListing() && pageFoldersOf(provider).length === 0) {
    // The cache takes nothing of a server that answers for `s` with what lies in `S`.
    const seen = await unifiedCloudManager.lookForPageFolders(provider, series);
    if (listing.session() !== session) throw pageFolderRefusal.notChecked(provider, 'uploaded');
    if (pageFoldersOf(provider).length === 0 && !seen?.pageFolders.length) return true;
  }
  const own = `${normalizeVolumeTitleKey(stem)}.`;
  /** The spellings of the series with a page folder that shares names with this volume. */
  const foldersSharing = async (maxAgeMs: number): Promise<string[]> => {
    const fresh = await unifiedCloudManager.refreshListingFor([series], { maxAgeMs });
    if (!fresh || listing.session() !== session) {
      throw pageFolderRefusal.notChecked(provider, 'uploaded');
    }
    scope ??= streamScopeOf(provider);
    assertSignedInAs(provider, scope);
    const sharing = pageFoldersAlike(provider, series).filter((folder) => {
      const other = `${normalizeVolumeTitleKey(pageFolderTitle(folder))}.`;
      return other.startsWith(own) || own.startsWith(other);
    });
    return sharing.map(seriesOf);
  };
  let sharing = await foldersSharing(sidecarListingMaxAge(provider));
  if (sharing.length > 0 && !sharing.includes(series)) {
    // The root itself is asked: in the list a receipt of an upload may stand for a folder `s`.
    const root = await libraryOf(provider)
      .listRoot()
      .catch(() => null);
    sharing = await foldersSharing(0);
    if (sharing.length > 0 && !sharing.includes(series)) {
      if (!root) throw pageFolderRefusal.notChecked(provider, 'uploaded');
      // Two folders: what lies in the other one is not this series'.
      if ([series, sharing[0]].every((folder) => root.folders.includes(folder))) return true;
      const isBackedUp = unifiedCloudManager.existsInCloud(series, stem);
      if (isBackedUp) onBackedUp();
      throw pageFolderRefusal.uploadToOtherSpelling(provider, sharing[0], isBackedUp);
    }
  }
  if (sharing.length === 0) return true;
  const files = unifiedCloudManager.getCloudVolumesBySeries(series);
  const pageFolders = pageFoldersOf(provider, series);
  await uploadMissingSidecars(provider, { volumeUuid, series, stem }, { files, pageFolders }, () =>
    assertSignedInAs(provider, scope)
  );
  return false;
}

/**
 * Put an uploaded archive into the list, by its receipt. But with a page folder in another
 * spelling of the series the store may have put it there, and the receipt would show a folder
 * `s` that does not exist: the next backup would be queued for it. Then the series is listed.
 * `session`: the listing's when the upload began. The list of a later one is another account's.
 */
async function noteUploadedArchive(
  provider: SyncProvider,
  item: BackupQueueItem,
  uploaded: UploadFileResult,
  size: number,
  session: object | undefined
): Promise<void> {
  const { seriesTitle: series, volumeTitle } = item;
  const mayLieElsewhere =
    pageFoldersAlike(provider, series).some((folder) => seriesOf(folder) !== series) &&
    unifiedCloudManager.refreshesSeriesAlone();
  if (mayLieElsewhere && (await unifiedCloudManager.refreshListingFor([series]))) return;
  const cache = cacheManager.getCache(provider.type);
  if (cache?.listing?.session() !== session) return;
  const path = `${series}/${volumeTitle}.cbz`;
  cache?.add?.(path, uploadCacheEntry(provider.type, path, size, uploaded));
}

/** What a series backup request did: volumes now in the queue, and those skipped as closed. */
export interface SeriesBackupQueued {
  /** Volumes this call added to the queue. */
  queued: number;
  /** Volumes that were in the queue already (a second Backup press). */
  alreadyQueued: number;
  closed: number;
}

function volumeCount(n: number): string {
  return `${n} volume${n === 1 ? '' : 's'}`;
}

/**
 * Add multiple volumes to the backup queue. The queue gives the request's ONE
 * notice itself ("Added N", plus what it skipped): the snackbar has a single
 * slot, so a caller's own "Added N" shown after it erased the skip notice.
 * `alreadyBackedUp` is the caller's count of volumes it left out as backed up;
 * volumes the cloud holds as page folders are left out here.
 */
export function queueSeriesVolumesForBackup(
  volumes: VolumeMetadata[],
  providerInstance?: SyncProvider,
  sidecarOptions: SidecarOptions = { includeSidecars: true, embedSidecarsInArchive: false },
  { alreadyBackedUp = 0 }: { alreadyBackedUp?: number } = {}
): SeriesBackupQueued {
  const nothing: SeriesBackupQueued = { queued: 0, alreadyQueued: 0, closed: 0 };
  // Get default provider if not specified
  const targetProvider = providerInstance || unifiedCloudManager.getDefaultProvider();
  if (!targetProvider) {
    console.warn('No cloud provider available for backup');
    getBackupUiBridge().notify('Please connect to a cloud storage provider first');
    return nothing;
  }

  if (volumes.length === 0) {
    console.warn('No volumes to queue for backup');
    return nothing;
  }

  // One notice for the whole series, not one per volume.
  if (!accountCanAddFiles(targetProvider.getStatus?.())) {
    console.info('Skipping backup: this account cannot add files on this server');
    getBackupUiBridge().notify(CANNOT_ADD_FILES_MESSAGE);
    return nothing;
  }

  const inPages = volumes.filter(
    (volume) => isVolumeInstalled(volume) && isBackedUpAsPages(volume, targetProvider)
  );
  if (inPages.length > 0) {
    if (inPages.length === volumes.length) {
      getBackupUiBridge().notify('All volumes already backed up');
      return nothing;
    }
    alreadyBackedUp += inPages.length;
    volumes = volumes.filter((volume) => !inPages.includes(volume));
  }

  // bunko 0.8: the volumes of series another account owns are skipped, with
  // ONE notice for all of them rather than one per volume.
  const status = targetProvider.getStatus?.();
  const closed = volumes.filter(
    (volume) =>
      isVolumeInstalled(volume) &&
      !accountCanAddToSeries(
        status,
        unifiedCloudManager.resolveCloudFolderTitle(volume.series_title)
      )
  );
  const closedNotice =
    closed.length > 0
      ? closedSeriesNotice(
          new Set(closed.map((volume) => normalizeVolumeTitleKey(volume.series_title))).size,
          closed.length
        )
      : '';
  if (closed.length > 0) {
    console.info(`Skipping backup of ${closed.length} volume(s) in series other accounts own`);
  }
  const open = closed.length > 0 ? volumes.filter((volume) => !closed.includes(volume)) : volumes;

  // Sort alphabetically by series title first, then by volume title
  const sorted = [...open].sort((a, b) => {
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

  // Add each volume individually (duplicate check happens in queueVolumeForBackup).
  // Only what THIS call added counts as added: a second Backup press finds
  // the first press's volumes still queued.
  let queued = 0;
  let alreadyQueued = 0;
  for (const volume of sorted) {
    const result = queueVolumeForBackup(volume, targetProvider, sidecarOptions);
    if (result === 'added') queued++;
    else if (result === 'already-queued') alreadyQueued++;
  }

  let notice = '';
  if (queued > 0) {
    const aside = [
      ...(alreadyBackedUp > 0 ? [`${alreadyBackedUp} already backed up`] : []),
      ...(alreadyQueued > 0 ? [`${alreadyQueued} already queued`] : [])
    ];
    notice =
      `Added ${volumeCount(queued)} to backup queue` +
      (aside.length > 0 ? ` (${aside.join(', ')})` : '');
  } else if (alreadyQueued > 0) {
    notice = `${volumeCount(alreadyQueued)} already in backup queue`;
  }
  if (notice || closedNotice) {
    getBackupUiBridge().notify(
      notice && closedNotice ? `${notice}. ${closedNotice}` : notice || closedNotice
    );
  }
  return { queued, alreadyQueued, closed: closed.length };
}

/**
 * Check if a specific volume is in the backup queue
 * @param volumeUuid The volume UUID to check
 * @param provider Optional provider to check for. If not specified, checks if volume is queued for ANY provider
 */
export function isVolumeInBackupQueue(volumeUuid: string, provider?: string): boolean {
  const queue = get(queueStore);
  if (provider) {
    return queue.some((item) => item.volumeUuid === volumeUuid && item.provider === provider);
  }
  return queue.some((item) => item.volumeUuid === volumeUuid);
}

/**
 * Get queue status for an entire series
 */
export function getSeriesBackupQueueStatus(seriesTitle: string): SeriesQueueStatus {
  const queue = get(queueStore);
  const seriesItems = queue.filter((item) => item.seriesTitle === seriesTitle);

  return {
    hasQueued: seriesItems.some((item) => item.status === 'queued'),
    hasBackingUp: seriesItems.some((item) => item.status === 'backing-up'),
    queuedCount: seriesItems.filter((item) => item.status === 'queued').length,
    backingUpCount: seriesItems.filter((item) => item.status === 'backing-up').length
  };
}

// prepareSeriesUploadTarget / getUploadWorkerCredentials moved to
// `upload-worker-credentials.ts` — the sidecar backfill's worker feed shares
// them (and, deliberately, their per-`provider:series` folder lock map).

/**
 * Handle backup errors consistently
 */
/** How long a failed item's tray line stays up: long enough to be read, unlike a success. */
const FAILED_TRAY_MS = 15_000;

/**
 * A backup that failed for good (the worker has already spent its retries on
 * anything transient). Never silent: an error notice that successes cannot
 * overwrite, a tray line that stays up, and — for a cloud upload — a
 * persistent per-volume "Upload failed" state with a Retry, which only the
 * volume's next successful upload clears. Nothing here marks it backed up.
 */
function handleBackupError(
  item: BackupQueueItem,
  processId: string,
  errorMessage: string,
  detail?: string,
  kind?: string
): void {
  const isCloud = !isPseudoProvider(item.provider);
  // A worker hands back text, not the provider's typed QUOTA_EXCEEDED: give a
  // full account the same actionable wording the main-thread upload raises.
  // The rest of the queue still runs; whether a full account should pause it
  // is a separate decision.
  const reason =
    isCloud && isStorageFullFailure({ kind, error: errorMessage })
      ? storageFullMessage(item.provider)
      : detail?.trim() || errorMessage;
  const ui = getBackupUiBridge();
  if (isCloud) {
    recordUploadFailure({
      volume_uuid: item.volumeUuid,
      volume_title: item.volumeTitle,
      series_title: item.seriesTitle,
      provider: item.provider,
      reason
    });
    ui.updateProgress(processId, `Upload failed: ${reason}`, 0);
    (ui.notifyError ?? ui.notify)(`Upload failed: ${item.volumeTitle} — ${reason}`);
  } else {
    ui.updateProgress(processId, `Error: ${errorMessage}`, 0);
    ui.notify(`Failed to backup ${item.volumeTitle}: ${errorMessage}`);
  }
  queueStore.update((q) =>
    q.filter((i) => !(i.volumeUuid === item.volumeUuid && i.provider === item.provider))
  );
  setTimeout(() => ui.removeProgress(processId), isCloud ? FAILED_TRAY_MS : 3000);
}

/**
 * Series that got at least one volume uploaded in this run, kept as the
 * DRAIN-TIME catch-all for their `<Series>/series.json` index.
 *
 * The primary write now happens live: each upload-success site also calls
 * `scheduleSeriesFileWrite(item.seriesTitle, { duringBackupRun: true })`,
 * whose 2 s debounce + serialized write chain already collapses a whole
 * run's volumes for one series into one or two PUTs. This set exists for what
 * that debounced write can lose a race with — a run that gets interrupted
 * before its timer fires, or a volume removed mid-run right after its own
 * write went out — so a run still ends with every backed-up series indexed
 * even if its live write never landed. Redundant with an already-successful
 * live write is fine: `writeSeriesFile` is a cheap union, not a resend of
 * bytes nobody asked for.
 */
const seriesNeedingIndexWrite = new Set<string>();
/** Those of volumes the cloud turned out to have already: our listing does not show them yet. */
const seriesToListAgain = new Set<string>();

/**
 * Did this run put anything IN the cloud? `finishBackupRun` also ends
 * export-to-disk drains, and a purely local download must not end in a
 * `catalog.json` upload. Not derivable from the set above: that one is emptied
 * by the index writes that run first.
 */
let uploadedThisRun = false;

/**
 * Series whose queued volumes this run dropped because another account came
 * to own them (bunko 0.8) — one notice per series per run, not per volume.
 */
const closedSeriesSkippedThisRun = new Set<string>();

/**
 * Has `seriesTitle` closed to this account (bunko 0.8 series owners)? Only
 * that: an account that lost the right to add files at all keeps today's
 * per-volume failures rather than a notice naming the wrong reason.
 */
function seriesClosed(status: ProviderStatus | undefined, seriesTitle: string): boolean {
  return accountCanAddFiles(status) && !accountCanAddToSeries(status, seriesTitle);
}

/** A queued item whose series another account owns now: dropped, never an "Upload failed". */
function skipClosedSeriesItem(item: BackupQueueItem, processId: string): void {
  const key = normalizeVolumeTitleKey(item.seriesTitle);
  if (!closedSeriesSkippedThisRun.has(key)) {
    closedSeriesSkippedThisRun.add(key);
    const reason = CANNOT_ADD_TO_SERIES_MESSAGE;
    getBackupUiBridge().notify(
      `Skipped ${item.seriesTitle}: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`
    );
  }
  console.info(`[Backup] skipped ${item.volumeTitle}: another account owns ${item.seriesTitle}`);
  dropItem(item, processId);
}

/** A queued item whose archive another device sent meanwhile: `reason` says so. Nothing failed. */
function skipBackedUpItem(item: BackupQueueItem, processId: string, reason: string): void {
  clearUploadFailure(item.volumeUuid);
  getBackupUiBridge().notify(
    `Skipped ${item.volumeTitle}: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`
  );
  dropItem(item, processId);
}

/**
 * Whether the cloud has `item`'s archive, asked of its folder itself: the listing we hold
 * can be old, or have failed. A copy with missing pages must not replace that archive,
 * which may be whole. In a Local Folder an empty file is what a failed write left; a
 * WebDAV size of 0 can also be a server that names none. Throws when the folder cannot be
 * read: no backup then.
 */
async function inCloud(provider: SyncProvider, item: BackupQueueItem): Promise<boolean> {
  const archive = normalizeVolumeTitleKey(`${item.seriesTitle}/${item.volumeTitle}.cbz`);
  const files = (await provider.listFolder?.(item.seriesTitle)) ?? [];
  return files.some(
    (file) =>
      normalizeVolumeTitleKey(file.path) === archive &&
      (file.size > 0 || provider.type !== 'filesystem')
  );
}

/**
 * The same of a page folder with every page this copy has: a device takes the archive where
 * both are, and would get the one with missing pages. Another device may have made it since
 * the listing, or be in the middle of it: so its pages are asked for.
 */
async function inCloudAsPages(provider: SyncProvider, item: BackupQueueItem): Promise<boolean> {
  if (!cacheManager.getCache(provider.type)?.listing) return false;
  await unifiedCloudManager.lookForPageFolders(provider, item.seriesTitle, 0);
  const volume = { ...item.volumeMetadata, series_title: item.seriesTitle };
  if (!isBackedUpAsPages(volume, provider)) return false;
  const series = unifiedCloudManager.resolveCloudFolderTitle(item.seriesTitle);
  const folder = pageFolderOfVolume(pageFoldersOf(provider, series), volume.volume_title);
  if (!folder) return false;
  const { holdsPagesOf } = await import('./sync/page-folder-complete');
  return holdsPagesOf(provider, folder, volume);
}

/** Drop an item that has nothing to send. The listing at the end of the run shows its backup. */
function dropItem(item: BackupQueueItem, processId: string): void {
  queueStore.update((q) =>
    q.filter((i) => !(i.volumeUuid === item.volumeUuid && i.provider === item.provider))
  );
  getBackupUiBridge().removeProgress(processId);
}

/** Note that this run uploaded a volume of `seriesTitle`. */
export function noteSeriesNeedingIndexWrite(seriesTitle: string): void {
  uploadedThisRun = true;
  if (seriesTitle) seriesNeedingIndexWrite.add(seriesTitle);
}

/**
 * Write the per-series index for every series this run backed up. Runs after
 * the cache refresh so the file is built from the server's real listing (which
 * is also what prunes entries for volumes that are no longer in the cloud).
 * Non-fatal: a failed index write never fails a backup that succeeded.
 */
async function writeSeriesIndexesForRun(): Promise<void> {
  const seriesTitles = [...seriesNeedingIndexWrite];
  seriesNeedingIndexWrite.clear();
  for (const seriesTitle of seriesTitles) {
    try {
      // The live per-completion write is still pending — or already running —
      // for this exact series (2 s debounce, scheduled as its last volume
      // finished; the listing fetch above takes longer than that). Cancel it
      // FIRST and AWAIT what was already in flight: this pass writes the same
      // file from the same builder, so a timer left armed costs a duplicate PUT
      // (new mtime, every other device re-downloading an unchanged file), and a
      // write already out on its PUT would otherwise run concurrently with this
      // one — a same-series race nothing else serializes.
      await cancelScheduledSeriesFileWrite(seriesTitle);
      await unifiedCloudManager.writeSeriesFile(seriesTitle);
    } catch (error) {
      // Best-effort by contract: never fails a backup that succeeded.
      console.debug(`[Backup Queue] could not write series.json for '${seriesTitle}':`, error);
    }
  }
}

/**
 * The end of a backup run: replace the optimistic cache entries with the
 * server's real listing (of the run's series alone, where the library holds page
 * folders and the provider can do that), publish this run's `series.json` files
 * against it, and only THEN let the index refresh read them back.
 *
 * The order matters. The refresh downloads every sidecar whose listing stamp
 * differs from the cached record, so running it on the pre-write listing races
 * the writes: it re-reads the copies we are about to replace and can cache the
 * pre-upload version of a file we just wrote. Suppressing it during the fetch
 * and starting it afterwards makes the run strictly write-then-read.
 */
export async function finishBackupRun(): Promise<void> {
  closedSeriesSkippedThisRun.clear();
  if (
    pageFoldersOf(unifiedCloudManager.getActiveProvider()).length > 0 &&
    unifiedCloudManager.refreshesSeriesAlone()
  ) {
    // Not stamped fresh as a whole: the metadata writers share these answers.
    const series = new Set([...seriesNeedingIndexWrite, ...seriesToListAgain]);
    if (!(await unifiedCloudManager.refreshListingFor([...series]))) {
      // Stale: write nothing from it. What this run owes stays for the next one.
      console.warn('[Backup Queue] The listing could not be refreshed; no metadata written');
      return;
    }
  } else {
    await unifiedCloudManager.fetchAllCloudVolumes({ refreshIndexes: false });
    // That fetch IS the whole-account listing the metadata writers need. Stamping
    // it makes them reuse it, instead of every run paying for a second one.
    markListingFresh();
  }
  seriesToListAgain.clear();
  await writeSeriesIndexesForRun();
  // The run may have created or removed whole series folders, which is exactly
  // what the root catalog lists. One write for the whole run — and none at all
  // for a run that only wrote files to the user's disk.
  //
  // Read and cleared HERE rather than at the top of the run: everything above
  // can throw, and the intent to publish has to survive that for the next run,
  // exactly like the series still queued in `seriesNeedingIndexWrite` do.
  // Cleared before the await, so an upload finishing during the write still
  // arms the following run.
  if (uploadedThisRun) {
    uploadedThisRun = false;
    await flushCatalogFileWrites();
  }
  unifiedCloudManager.refreshSeriesIndexesInBackground();
}

/**
 * Check if queue is empty and release shared pool if so
 */
async function checkAndTerminatePool(): Promise<void> {
  const currentQueue = get(queueStore);
  if (currentQueue.length === 0 && processingStarted) {
    decrementPoolUsers();
    processingStarted = false;

    if (skipRunEnd) {
      skipRunEnd = false;
      console.log('[Backup Queue] Uploads cancelled; run ended without a listing');
      return;
    }

    // Replace the optimistic cache entries with real server data, write this
    // run's series.json files against that listing, then let the index refresh
    // read them back.
    console.log('[Backup Queue] All uploads complete, refreshing cloud cache...');
    const ending = finishBackupRun();
    runEnding = ending;
    try {
      await ending;
    } finally {
      if (runEnding === ending) runEnding = null;
    }
    console.log('[Backup Queue] Cloud cache refreshed with server data');
  }
}

/**
 * Cancel every backup to `provider`: the items still queued, the ones on their
 * way to the pool, and the uploads in flight (their workers are terminated,
 * see `WorkerPool.cancelTasks`; the sidecar backfill's uploads share the same
 * pool key and go too). Nothing is recorded as an upload failure: the user
 * did not lose an upload, they ended the session it belonged to. Exports and
 * other providers' uploads keep running.
 *
 * Called on an explicit logout of any provider (through `upload-cancellation.ts`),
 * before it ends its session: the rest would go into the next account.
 */
export function cancelBackupsForProvider(
  provider: BackupProviderType,
  reason = 'Upload cancelled'
): void {
  cancelGenerations.set(provider, (cancelGenerations.get(provider) ?? 0) + 1);

  const dropped = get(queueStore).filter((item) => item.provider === provider);
  if (dropped.length > 0) {
    queueStore.update((q) => q.filter((item) => item.provider !== provider));
    for (const item of dropped) getBackupUiBridge().removeProgress(`backup-${item.volumeUuid}`);
  }

  if (!isPseudoProvider(provider)) {
    // The run's pending metadata writes are for the account being left.
    seriesNeedingIndexWrite.clear();
    seriesToListAgain.clear();
    uploadedThisRun = false;
    closedSeriesSkippedThisRun.clear();
    if (processingStarted) skipRunEnd = true;
  }

  const cancelled = cancelPoolTasks((task) => task.provider === `${provider}:upload`, reason);
  if (dropped.length > 0 || cancelled > 0) {
    console.log(
      `[Backup Queue] Cancelled ${provider} uploads: ${dropped.length} queued item(s), ${cancelled} pool task(s)`
    );
  }
  void checkAndTerminatePool();
}

registerUploadCanceller((provider, reason) => cancelBackupsForProvider(provider, reason), {
  atEverySignOut: true
});

/**
 * Resolves once nothing is queued or uploading AND the last run has ended —
 * its listing, `series.json` and `catalog.json` writes done (or skipped). An
 * upload alone leaving the queue is not the end: the run's metadata writes
 * come after it.
 */
export async function backupQueueSettled(): Promise<void> {
  for (;;) {
    if (runEnding) {
      await runEnding.catch(() => {});
      continue;
    }
    if (get(queueStore).length === 0 && !processingStarted) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Process backup/export using workers for all providers (including pseudo-providers)
 * Data loading is deferred until worker is ready to prevent memory pressure
 */
async function processBackup(item: BackupQueueItem, processId: string): Promise<void> {
  // Check if this is an export operation (pseudo-provider)
  const isExport = isPseudoProvider(item.provider);

  // Cancelled (`cancelBackupsForProvider`) since this item started: it has
  // already left the queue, so it just stops.
  const generation = cancelGenerations.get(item.provider) ?? 0;
  const cancelledSinceStart = () => (cancelGenerations.get(item.provider) ?? 0) !== generation;
  const dropCancelled = () => {
    // By then the volume may be in the queue again, for the next account.
    if (!cancelledSinceStart()) {
      queueStore.update((q) =>
        q.filter((i) => !(i.volumeUuid === item.volumeUuid && i.provider === item.provider))
      );
    }
    getBackupUiBridge().removeProgress(processId);
  };
  const stopIfCancelled = () => {
    if (cancelledSinceStart()) throw new Error('Upload cancelled');
  };

  // For real providers, get the active provider and validate authentication
  const provider = isExport ? null : unifiedCloudManager.getActiveProvider();

  if (!isExport && !provider) {
    handleBackupError(item, processId, 'No cloud provider authenticated');
    return;
  }

  // Providers that can't upload from a worker (e.g. filesystem: the directory
  // handle is bound to the window that received it) still go through the pool.
  // The worker compresses only — main thread then performs the actual upload
  // inside onComplete, while the task's memory reservation is still held.
  const needsMainThreadUpload = !isExport && provider !== null && !provider.supportsWorkerUpload;

  const pool = await getFileProcessingPool();
  if (cancelledSinceStart()) {
    getBackupUiBridge().removeProgress(processId);
    await checkAndTerminatePool();
    return;
  }

  // Estimate volume size (rough estimate: page count * 0.5MB average per page)
  const estimatedSize = (item.volumeMetadata.page_count || 10) * 0.5 * 1024 * 1024;
  // Estimate memory requirement (compression + upload buffer)
  // Compression overhead can be 2-3x the input size during processing
  const memoryRequirement = Math.max(estimatedSize * 6.0, 50 * 1024 * 1024);

  // Calculate effective concurrency limit for export tasks
  // Export is CPU/memory bound, so we use pool limit minus 2 to leave headroom for other operations
  let effectiveConcurrencyLimit = item.uploadConcurrencyLimit;
  console.log(`[Backup Queue] Initial concurrency limit for ${item.volumeTitle}:`, {
    provider: item.provider,
    isExport,
    storedLimit: item.uploadConcurrencyLimit,
    poolMax: pool.maxConcurrentWorkers
  });
  if (isExport) {
    effectiveConcurrencyLimit = Math.max(1, pool.maxConcurrentWorkers - 2);
    console.log(
      `[Backup Queue] Export concurrency limit: ${effectiveConcurrencyLimit} (pool: ${pool.maxConcurrentWorkers})`
    );
  }

  // The series may have closed since this item was queued (an identity
  // refresh after another volume's 403): drop it before reserving memory.
  if (!isExport && seriesClosed(provider!.getStatus?.(), item.seriesTitle)) {
    skipClosedSeriesItem(item, processId);
    await checkAndTerminatePool();
    return;
  }

  // Set by `prepareData` when the series closed while this item waited in the
  // pool: its throw reaches `onError` (the pool's contract), which must drop
  // the item instead of recording an upload failure.
  let closedWhileWaiting = false;
  // The same for a volume that another device backed up meanwhile.
  let backedUpMeanwhile = false;
  const sendsSidecars = () =>
    workerSendsSidecars(provider!, item, () => {
      backedUpMeanwhile = true;
    });
  // The listing's session when the upload began (`noteUploadedArchive`).
  let session: object | undefined;
  // Set by `prepareData` when the cloud has the archive already; the same way out.
  let keptInCloud = false;

  try {
    // Create worker task with lazy data loading
    const task: WorkerTask = {
      id: item.volumeUuid,
      memoryRequirement,
      provider: `${item.provider}:upload`, // Provider:operation identifier for concurrency tracking
      providerConcurrencyLimit: effectiveConcurrencyLimit, // Provider's upload limit (dynamic for exports)
      // Worker reads from IndexedDB directly - avoids memory issues with large volumes
      // by not transferring file data through postMessage
      prepareData: async () => {
        getBackupUiBridge().updateProgress(processId, 'Preparing...', 5);
        await migrateLegacyBrowserOcr();
        if (provider) session = cacheManager.getCache(provider.type)?.listing?.session();
        const keepCloudCopy = async () => {
          if (isExport || !item.volumeMetadata.missing_pages) return;
          keptInCloud = (await inCloud(provider!, item)) || (await inCloudAsPages(provider!, item));
          if (keptInCloud) throw new Error('The cloud has this volume already');
        };
        let includeSidecars = item.sidecarOptions.includeSidecars;
        if (needsMainThreadUpload) {
          // First the text that a page folder may lack: with it, that is the backup.
          includeSidecars = await sendsSidecars();
          await keepCloudCopy();
        }

        // Export-for-download (pseudo-provider) and main-thread-upload providers
        // both use the worker's "null provider" compress-only mode. For the
        // filesystem provider the real upload happens in onComplete using the
        // main-thread uploadFile API — the worker is only doing compression.
        if (isExport || needsMainThreadUpload) {
          return {
            mode: 'compress-from-db',
            provider: null,
            volumeUuid: item.volumeUuid,
            volumeTitle: item.volumeTitle,
            seriesTitle: item.seriesTitle,
            downloadFilename: item.downloadFilename || `${item.volumeTitle}.cbz`,
            embedThumbnailSidecar: item.sidecarOptions.embedSidecarsInArchive,
            // Export-to-file keeps embedding OCR data (self-contained .cbz);
            // main-thread cloud upload (filesystem) stores it as a sidecar,
            // matching every other cloud provider.
            embedMokuroInArchive: isExport,
            // Same split for the series sidecar: an exported archive carries
            // `series.json` so a re-import restores the series facts, while a
            // cloud upload gets the managed `<Series>/series.json` instead.
            embedSeriesFile: isExport,
            // An export that embeds its sidecars downloads nothing beside the
            // archive (see `onComplete`), so the OCR layer files have to be IN
            // it or they are dropped from the export. Never for the main-thread
            // cloud upload sharing this branch: cloud layers stay separate
            // files, stamped one by one.
            embedLayerFiles:
              isExport &&
              item.sidecarOptions.includeSidecars &&
              item.sidecarOptions.embedSidecarsInArchive,
            includeSidecars
          };
        }

        // Worker-driven cloud upload (Google Drive, MEGA, WebDAV)
        // The layer gates below follow the server NOW (throttled): a bunko
        // rolled back under an open tab would share the `edit` layer. Read
        // before the credentials, which may create the series folder.
        const status =
          typeof provider!.getStatus === 'function' ? await freshGateStatus(provider!) : undefined;
        if (seriesClosed(status, item.seriesTitle)) {
          closedWhileWaiting = true;
          throw new Error(`Another account owns '${item.seriesTitle}' on this server`);
        }
        // The pool has already rejected a cancelled task; this only keeps its
        // late `prepareData` from asking a logged-out provider for credentials.
        stopIfCancelled();
        await provider!.confirmListings?.();
        includeSidecars = await sendsSidecars();
        stopIfCancelled();
        const credentials = await getUploadWorkerCredentials(provider!, item.seriesTitle);
        // Beside a page folder that shares names with this volume no archive is deleted
        // before its PUT, whatever the server is: a mokuro-bunko that did not say so at the
        // sign-in would take the folder's text along, and it may be of a volume not here.
        if (item.sidecarOptions.includeSidecars && !includeSidecars) {
          credentials.webdavReplacesInPlace = true;
        }
        // After the credentials: MEGA brings an old tree up to date for them.
        await keepCloudCopy();

        return {
          mode: 'compress-from-db',
          provider: provider!.type,
          volumeUuid: item.volumeUuid,
          volumeTitle: item.volumeTitle,
          seriesTitle: item.seriesTitle,
          credentials,
          embedThumbnailSidecar: item.sidecarOptions.embedSidecarsInArchive,
          // Cloud uploads store OCR metadata as a separate sidecar file.
          embedMokuroInArchive: false,
          downloadFilename: `${item.volumeTitle}.cbz`,
          includeSidecars,
          // bunko: the editor's `original` snapshot stays local, and the `edit`
          // layer wherever the server would share it (`layerStaysLocal`).
          serverCompilesMetadata: status?.serverCompilesMetadata === true,
          editLayerSync: status?.editLayerSync,
          // Another account's personal layer never goes into this one's overlay
          // (only a bunko keeping one per account has two behind one path).
          accountScope: personalLayerAccount(status ?? {})
        };
      },
      onProgress: (data) => {
        if (data.phase === 'retrying' && data.retry) {
          const { attempt, attempts, delayMs, reason } = data.retry as {
            attempt: number;
            attempts: number;
            delayMs: number;
            reason: string;
          };
          getBackupUiBridge().updateProgress(
            processId,
            `Upload failed (${reason}) — retrying in ${Math.round(delayMs / 1000)} s (attempt ${attempt} of ${attempts})...`,
            0
          );
          return;
        }
        if (data.phase === 'compressing') {
          getBackupUiBridge().updateProgress(
            processId,
            'Compressing...',
            Math.round(data.progress)
          );
          return;
        }
        if (data.phase === 'sidecars') {
          // Sidecar uploads are informational only and don't affect tracked progress.
          getBackupUiBridge().updateProgress(processId, 'Uploading sidecars...', 100);
          return;
        }
        if (data.phase === 'uploading') {
          getBackupUiBridge().updateProgress(
            processId,
            'Uploading archive...',
            Math.round(data.progress)
          );
        }
      },
      onComplete: async (rawData, releaseMemory) => {
        try {
          const data = rawData as WorkerUploadCompleteData;
          // Main-thread upload path (e.g. filesystem provider). Worker returned
          // the compressed archive + sidecars; we perform the actual writes now.
          // Memory remains reserved by the pool until this handler returns.
          // The pool lets a task go once its worker is done: each file asks for itself.
          if (needsMainThreadUpload && data?.data) {
            stopIfCancelled();
            if (provider!.prepareUploadTarget) {
              await prepareSeriesUploadTarget(provider!, item.seriesTitle);
            }

            const archivePath = `${item.seriesTitle}/${item.volumeTitle}.cbz`;
            const archiveBytes = new Uint8Array(data.data);
            const archiveBlob = new Blob([archiveBytes], { type: 'application/x-cbz' });

            const sidecars = item.sidecarOptions.includeSidecars ? data.sidecars : undefined;
            if (sidecars?.mokuro || sidecars?.thumbnail || sidecars?.layers?.length) {
              getBackupUiBridge().updateProgress(processId, 'Uploading sidecars...', 100);
            }
            // The Worker's order: a layer bunko anchors on the archive goes after it.
            const { archive: uploaded, layers: sentLayers } = await uploadVolumeFiles(
              sidecars,
              {
                sidecar: async (sidecar) => {
                  stopIfCancelled();
                  return provider!.uploadFile(
                    `${item.seriesTitle}/${sidecar.filename}`,
                    sidecar.blob
                  );
                },
                archive: async () => {
                  stopIfCancelled();
                  getBackupUiBridge().updateProgress(processId, 'Uploading archive...', 0);
                  return provider!.uploadFile(
                    archivePath,
                    archiveBlob,
                    undefined,
                    (loaded, total) => {
                      if (total > 0) {
                        getBackupUiBridge().updateProgress(
                          processId,
                          'Uploading archive...',
                          Math.round((loaded / total) * 100)
                        );
                      }
                    }
                  );
                }
              },
              {
                onPrimary: (sidecar, sent) =>
                  recordUploadedPrimarySidecarBlob(
                    item.volumeUuid,
                    provider!.type,
                    sidecar.blob,
                    sent
                  )
              }
            );

            await noteUploadedArchive(provider!, item, uploaded, archiveBlob.size, session);

            // The blob we just uploaded IS the archive, so its size is the one
            // fact about it nobody has to guess. Recorded before the index
            // write below, which reads the row to build the `series.json` entry.
            await recordArchiveSize(item.volumeUuid, archiveBlob.size);
            await rememberServerOcr(item, uploaded.serverOcr);
            if (item.sidecarOptions.includeSidecars) {
              // Stamped against what the worker SERIALIZED, not the rows as
              // they are now: a layer edited during the upload must keep
              // reading as edited.
              void stampLayersSynced(
                item.volumeUuid,
                provider!.type,
                sentLayers.map((layer) => ({
                  layerId: layer.layerId,
                  updatedAt: layer.updatedAt,
                  size: layer.blob.size
                })),
                personalLayerAccount(provider!.getStatus?.() ?? {})
              );
            }

            noteSeriesNeedingIndexWrite(item.seriesTitle);
            // Debounced (2s), coalesced per series, and — mid-run —
            // network-read-free (see `series-file-sync.ts`'s
            // `duringBackupRun`). A run of hundreds no longer waits until
            // drain for its first sidecar; the drain-time pass above stays as
            // the catch-all for whatever this loses a debounce race with.
            scheduleSeriesFileWrite(item.seriesTitle, { duringBackupRun: isBackupRunActive() });
            getBackupUiBridge().updateProgress(processId, 'Backup complete', 100);
            clearUploadFailure(item.volumeUuid);
            getBackupUiBridge().notify(`Backed up ${item.volumeTitle} successfully`);
            queueStore.update((q) =>
              q.filter((i) => !(i.volumeUuid === item.volumeUuid && i.provider === item.provider))
            );
            setTimeout(() => getBackupUiBridge().removeProgress(processId), 3000);
            return;
          }

          // Handle export-for-download (trigger browser download)
          if (isExport && data?.data) {
            getBackupUiBridge().updateProgress(processId, 'Download ready', 100);

            // Trigger browser download using Transferable Object data
            const archiveBytes = new Uint8Array(data.data);
            const blob = new Blob([archiveBytes], { type: 'application/x-cbz' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = item.downloadFilename || `${item.volumeTitle}.cbz`;
            link.click();
            URL.revokeObjectURL(url);

            if (
              item.sidecarOptions.includeSidecars &&
              !item.sidecarOptions.embedSidecarsInArchive &&
              data.sidecars
            ) {
              if (data.sidecars.mokuro) {
                downloadFileBlob(
                  new File([data.sidecars.mokuro.blob], data.sidecars.mokuro.filename, {
                    type: data.sidecars.mokuro.blob.type || 'application/json'
                  })
                );
              }
              if (data.sidecars.thumbnail) {
                downloadFileBlob(
                  new File([data.sidecars.thumbnail.blob], data.sidecars.thumbnail.filename, {
                    type: data.sidecars.thumbnail.blob.type || 'image/webp'
                  })
                );
              }
              for (const layer of data.sidecars.layers ?? []) {
                downloadFileBlob(
                  new File([layer.blob], layer.filename, {
                    type: layer.blob.type || 'application/json'
                  })
                );
              }
            }

            getBackupUiBridge().notify(`Exported ${item.volumeTitle} successfully`);
            queueStore.update((q) =>
              q.filter((i) => !(i.volumeUuid === item.volumeUuid && i.provider === item.provider))
            );
            setTimeout(() => getBackupUiBridge().removeProgress(processId), 3000);

            return; // Early return for export
          }

          // Handle real cloud backup (worker-driven upload flow)
          const uploadedFileId = data?.fileId;
          if (!uploadedFileId) {
            throw new Error('Backup worker did not return cloud file ID');
          }

          const receipt = { ...data, fileId: uploadedFileId };
          await noteUploadedArchive(provider!, item, receipt, 0, session);
          // Same fact the cache entry above carries: the bytes the worker sent.
          await recordArchiveSize(item.volumeUuid, data.size);
          // The worker uploaded the layer files with the other sidecars: stamp
          // the rows as synced so the next listing does not push them again —
          // against the snapshot it uploaded, so an edit made meanwhile survives.
          if (item.sidecarOptions.includeSidecars) {
            void stampLayersSynced(
              item.volumeUuid,
              provider!.type,
              data.layerSnapshots ?? [],
              personalLayerAccount(provider!.getStatus?.() ?? {})
            );
          }
          // The primary sidecar the worker sent: its hash is this volume's now,
          // and one this device can vouch for in `series.json`. Before the
          // index write below, which reads the row.
          if (data.mokuroSidecar) {
            await recordUploadedPrimarySidecar(item.volumeUuid, {
              provider: provider!.type,
              ...data.mokuroSidecar
            });
          }
          await rememberServerOcr(item, data.serverOcr);
          // A worker cannot write the provider's state: the main thread records it.
          if (data.serverPutVerified) provider!.notePutVerified?.();
          noteSeriesNeedingIndexWrite(item.seriesTitle);
          // See the matching comment on the main-thread-upload path above.
          scheduleSeriesFileWrite(item.seriesTitle, { duringBackupRun: isBackupRunActive() });

          getBackupUiBridge().updateProgress(processId, 'Backup complete', 100);
          clearUploadFailure(item.volumeUuid);
          getBackupUiBridge().notify(`Backed up ${item.volumeTitle} successfully`);
          queueStore.update((q) =>
            q.filter((i) => !(i.volumeUuid === item.volumeUuid && i.provider === item.provider))
          );

          // Archive cache entry is added immediately after upload.

          // Note: Full cache refresh is deferred until all uploads complete (see checkAndTerminatePool)
          // to prevent overlapping fetches from overwriting manual cache additions

          setTimeout(() => getBackupUiBridge().removeProgress(processId), 3000);
        } catch (error) {
          if (cancelledSinceStart()) {
            dropCancelled();
            return;
          }
          console.error(
            `Failed to finalize ${isExport ? 'export' : 'backup'} for ${item.volumeTitle}:`,
            error
          );
          handleBackupError(
            item,
            processId,
            error instanceof Error ? error.message : 'Unknown error'
          );
        } finally {
          releaseMemory();
          await checkAndTerminatePool();
        }
      },
      onError: async (data) => {
        // Cancelled (a logout): the item already left the queue and nothing
        // failed, so no failure record and no error notice.
        if (data?.kind === 'cancelled' || cancelledSinceStart()) {
          dropCancelled();
          await checkAndTerminatePool();
          return;
        }
        if (closedWhileWaiting) {
          skipClosedSeriesItem(item, processId);
          await checkAndTerminatePool();
          return;
        }
        if (backedUpMeanwhile) {
          skipBackedUpItem(item, processId, data.error);
          await checkAndTerminatePool();
          return;
        }
        if (keptInCloud) {
          // A failure from before is settled: there is a backup, and no Retry for it.
          clearUploadFailure(item.volumeUuid);
          getBackupUiBridge().notify(`Not uploaded: ${item.volumeTitle} is already backed up`);
          seriesToListAgain.add(item.seriesTitle);
          dropItem(item, processId);
          await checkAndTerminatePool();
          return;
        }
        console.error(`Error backing up ${item.volumeTitle}:`, data.error);
        // bunko 0.8 refuses uploads into a series another account owns: this
        // session's list of those may be stale, so ask again. The volumes of
        // the series still queued are then dropped before they upload.
        if (
          !isExport &&
          /\b403\b/.test(String(data.error)) &&
          provider!.getStatus?.().addFilesPermissions
        ) {
          void provider!.refreshIdentity?.({ maxAgeMs: OWNERSHIP_REFRESH_MAX_AGE_MS });
        }
        handleBackupError(item, processId, data.error, data.detail, data.kind);
        await checkAndTerminatePool();
      }
    };

    pool.addTask(task);
  } catch (error) {
    console.error(`Failed to prepare backup for ${item.volumeTitle}:`, error);
    handleBackupError(item, processId, error instanceof Error ? error.message : 'Unknown error');
    await checkAndTerminatePool();
  }
}

/**
 * Process the queue - unified backup handling for all providers
 * Processes all queued items concurrently (respecting worker pool limits)
 *
 * Lock pattern: Only queue read/update is serialized, everything else is parallel
 */
async function processQueue(): Promise<void> {
  // Wait for previous processQueue() to finish queue access
  await queueLock;

  // Create new lock for next caller to wait on
  let releaseLock: () => void;
  queueLock = new Promise((resolve) => {
    releaseLock = resolve;
  });

  let queuedItems: BackupQueueItem[];
  try {
    // CRITICAL SECTION: Only queue reading/updating (serialized)
    const queue = get(queueStore);
    queuedItems = queue.filter((item) => item.status === 'queued');

    // Nothing to do if no queued items
    if (queuedItems.length === 0) {
      return;
    }

    // New cloud work joins the run: its end publishes again.
    if (queuedItems.some((item) => !isPseudoProvider(item.provider))) skipRunEnd = false;

    // Mark all items as backing-up atomically
    queuedItems.forEach((item) => {
      queueStore.update((q) =>
        q.map((i) =>
          i.volumeUuid === item.volumeUuid && i.provider === item.provider
            ? { ...i, status: 'backing-up' as const }
            : i
        )
      );
    });
  } finally {
    // Release lock immediately after queue update
    releaseLock!();
  }

  // OUTSIDE LOCK: Pool initialization and task submission (parallel)

  // Mark processing as started and register as pool user
  if (!processingStarted) {
    processingStarted = true;
    incrementPoolUsers();

    // Pre-initialize the pool (parallel - don't block other processQueue calls)
    await getFileProcessingPool();
  }

  // Submit tasks to worker pool (parallel)
  queuedItems.forEach((item) => {
    const processId = `backup-${item.volumeUuid}`;

    // Add progress tracker
    const isExport = isPseudoProvider(item.provider);
    getBackupUiBridge().addProgress(
      processId,
      isExport ? `Exporting ${item.volumeTitle}` : `Backing up ${item.volumeTitle}`,
      'Queued...',
      0
    );

    console.log(`[Backup Queue] Processing ${isExport ? 'export' : 'backup'}:`, {
      volumeTitle: item.volumeTitle,
      provider: item.provider
    });

    // Start backup/export (worker pool handles global concurrency)
    processBackup(item, processId);
  });
}

// Export the store for reactive subscriptions
export const backupQueue = {
  subscribe: queueStore.subscribe,
  queueVolumeForBackup,
  queueVolumeForExport,
  queueSeriesVolumesForBackup,
  isVolumeInBackupQueue,
  getSeriesBackupQueueStatus
};
