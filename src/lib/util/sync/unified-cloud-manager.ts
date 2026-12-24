import { accountCanModifyDelete, CANNOT_RENAME_MESSAGE } from './account-capabilities';
import { derived, type Readable } from 'svelte/store';
import {
  ProviderError,
  type SyncProvider,
  type CloudFileMetadata,
  type ProviderType,
  type UploadFileResult,
  type UploadPayload
} from './provider-interface';
import { unifiedSyncService, type SyncOptions, type SyncResult } from './unified-sync-service';
import { cacheManager } from './cache-manager';
import { HISTORY_FOLDER } from '#lib/reading-history/paths.js';
import { uploadCacheEntry } from './cloud-cache-interface';
import { noteRootFileUpload } from './root-file-memo';
import { providerManager } from './provider-manager';
import { generateVolumeSidecarsFromDb } from '#lib/util/compress-volume.js';
import { isMetadataOnly } from '#lib/catalog/volume-state.js';
import { volumesForFoldedSeriesTitle } from '#lib/catalog/volumes-by-series.js';
import { compareCodePoints, foldName } from '#lib/util/names/fold.js';
import { listedPathOn } from './listed-spelling';
import { db } from '#lib/catalog/db.js';
import { getLayerMeta } from '#lib/catalog/layer-store.js';
import type { VolumeMetadata, VolumeOcrLayer } from '#lib/types/index.js';
import {
  FACTLESS_UPDATED_AT,
  SERIES_FILE_NAME,
  buildSeriesFile,
  hasSeriesFacts,
  isSeriesFilePath,
  parseSeriesFileWithReport,
  seriesFactsStamp,
  seriesFileCarriesServerRequest,
  withServerIndexClears,
  type CloudSidecarStamp,
  type SeriesFile,
  type SeriesFileVolume,
  stringifySeriesFile
} from '#lib/metadata/series-file.js';
import { buildCloudSidecarStamps } from '#lib/metadata/cloud-sidecar-stamps.js';
import {
  CATALOG_FILE_NAME,
  buildCatalogFile,
  catalogEntryFromMeta,
  catalogSeriesEqual,
  isCatalogFilePath,
  parseCatalogFile,
  stringifyCatalogFile,
  type CatalogFile
} from '#lib/metadata/catalog-file.js';
import { normalizeSeriesKey, normalizeVolumeTitleKey } from '#lib/metadata/series-key.js';
import {
  getSeriesMetadataByFoldedTitle,
  getSeriesMetadataByFoldedTitles,
  getSeriesMetadataForTitle,
  upsertFromSeriesFile
} from '#lib/metadata/store.js';
import type { SeriesMetadata } from '#lib/metadata/types.js';
import {
  deleteSeriesIndex,
  getSeriesIndex,
  indexNeedsRefresh,
  moveSeriesIndexKey,
  putSeriesIndex,
  type SeriesIndexRecord
} from '#lib/metadata/series-index.js';
import {
  catalogNeedsRefresh,
  dropCatalogEntries,
  getCatalogIndex,
  moveCatalogIndexKey,
  putCatalogIndex
} from '#lib/metadata/catalog-index.js';
import { refreshSeriesIndexes } from '#lib/metadata/series-index-sync.js';
// Deferred-use import into the module cycle hole-patch → unified-cloud-manager
// → hole-patch (the resolver reads this manager's listing state). Safe for the
// same reason the existing unified-cloud-manager ↔ series-file-sync cycle is:
// nothing on either side calls across at module-init time, only from inside
// function bodies.
import { resolveSyncedProgress } from '#lib/metadata/hole-patch.js';
import { refreshCatalogIndex } from '#lib/metadata/catalog-index-sync.js';
import { markListingFresh, reconcileMissingMetadataFiles } from '#lib/metadata/series-file-sync.js';
import { sweepInstalledVolumesForSidecarBackfill } from './sidecar-backfill';
import { syncLayersFromListing } from '#lib/metadata/layer-sync.js';
import { adoptCloudSeriesSpellings } from './cloud-spelling-adoption';
import { recordUploadedPrimarySidecarBlob } from '#lib/catalog/mokuro-upload-record.js';
import { sha256Hex } from '#lib/catalog/mokuro-hash.js';
import { sealOf } from '#lib/catalog/ocr-provenance.js';
import { isLayerFileRefusal } from '#lib/util/volume-upload-order.js';
import {
  FolderNames,
  cbzStemOf,
  classifyMokuroSidecar,
  isCbzFile,
  isDirectlyInFolder,
  isMokuroFile,
  nearestNameFirst,
  splitLayerSidecarName,
  stripFoldedSuffix
} from './syncable-file';
import { foreignArchiveNamesIn } from './foreign-archives';

/** A managed sidecar whose CONTENT embeds the volume's title/series (by its fold, R2). */
function isMokuroSidecarPath(path: string): boolean {
  return isMokuroFile(normalizeCloudPath(path));
}

/** The archive, main and cover listed under one spelling of a volume's name. */
interface ListedName {
  /** `<folder>/<name>`, as the cloud spells it. */
  stem: string;
  name: string;
  files: CloudFileMetadata[];
}

/** One file that goes with a listed name (`UnifiedCloudManager.sweepOf`). */
interface SweptFile {
  file: CloudFileMetadata;
  /** `<folder>/<name>` as THIS file spells it; without the id for a layer. */
  stem: string;
  /** Set for an OCR layer file: what a rename rebuilds its name from. */
  layer?: { layerId: string; gz: boolean };
}

/** What a delete or rename of one volume may touch, and what it leaves. */
interface OwnFiles extends ListedName {
  /** The archive, main and cover, in every spelling that is the volume's. */
  files: CloudFileMetadata[];
  layers: SweptFile[];
  /** Layer files no row of this device vouches for: they stay where they are. */
  unvouched: CloudFileMetadata[];
  /**
   * With no archive in `files`: the `<folder>/<name>` of one in another spelling that
   * nothing tells is this volume's, or is not.
   */
  unclearArchive?: string;
}

/** A main sidecar as read from the cloud; empty when it cannot be read as a `.mokuro`. */
interface MainContent {
  text?: string;
  sha256?: string;
  json?: Record<string, unknown>;
  /** The `volume_uuid` in it. */
  uuid?: string;
}

function basenameOfPath(path: string): string {
  return normalizeCloudPath(path).split('/').pop() ?? '';
}

/** `<folder>` of a `<folder>/<name>`. */
function folderOfPath(path: string): string {
  const normalized = normalizeCloudPath(path);
  return normalized.slice(0, Math.max(0, normalized.lastIndexOf('/')));
}

/**
 * Are these two paths one entry of the library, in whatever spelling (R1)? For two paths
 * of one folder. Of two listed folders whose names fold alike each has entries of its own:
 * {@link isSamePlace}.
 */
function isSameEntry(a: string, b: string): boolean {
  return foldName(normalizeCloudPath(a)) === foldName(normalizeCloudPath(b));
}

/**
 * Are these one entry of ONE folder? Each path has its folder as the cloud spells it
 * (`resolveCloudFolderTitle`), so `s/Vol 1` and `S/Vol 1` are in two that are both listed.
 */
function isSamePlace(a: string, b: string): boolean {
  return folderOfPath(a) === folderOfPath(b) && isSameEntry(a, b);
}

/**
 * Does this device's own sync state say `file` IS that layer row's cloud copy?
 *
 * Sidecar names rule 2 classifies by filename shape alone, which is fine for
 * deciding what to LOOK at (pull planning) and not nearly enough for deciding
 * what to delete or move: `Foo.5.mokuro` with no `Foo.5.cbz` beside it reads as
 * layer "5" of `Foo`, yet may be the leftover primary sidecar of a removed
 * volume `Foo.5`, or a manual copy. Only a `cloud` stamp — written when this
 * device pushed or pulled that very file (`layer-sync.ts`) — ties the two
 * together: same provider, and the same size whenever both sides know one (the
 * same size clause `cloudCopyMoved` uses). A row that never synced proves
 * nothing about a file that happens to share its id.
 */
function layerFileIsCorroborated(
  row: Pick<VolumeOcrLayer, 'cloud'> | undefined,
  file: CloudFileMetadata,
  providerType: string
): boolean {
  const stamp = row?.cloud;
  if (!stamp || stamp.provider !== providerType) return false;
  if (stamp.size !== undefined && file.size !== undefined && stamp.size !== file.size) return false;
  return true;
}

/**
 * Did a provider op fail because THIS operation's target was already gone?
 * Typed only: providers throw code 'NOT_FOUND' at the boundary where the
 * status is unambiguous. Message sniffing ('404'/'not found') is forbidden
 * here — wrapped errors (folder resolution, proxy pages, stale ids) match
 * those substrings and would let a genuine failure gate a destructive step.
 */
function isAlreadyGoneError(error: unknown): boolean {
  return error instanceof ProviderError && error.code === 'NOT_FOUND';
}

/**
 * CloudFileMetadata with provider information for placeholder generation
 */
export interface CloudVolumeWithProvider extends CloudFileMetadata {
  provider: ProviderType;
}

/** Per-volume outcome of a series rename fan-out. */
export interface SeriesRenameFailure {
  volumeUuid: string;
  volumeTitle: string;
  error: unknown;
}

export interface SeriesRenameResult {
  /** Remote files changed across all volumes. */
  changed: number;
  /** Volumes whose cloud files are fully at the new path (incl. volumes with
   * nothing backed up — trivially consistent). Safe to commit locally. */
  renamedVolumeUuids: string[];
  /** Volumes whose cloud rename failed — must NOT be committed locally. */
  failures: SeriesRenameFailure[];
}

/** See `UnifiedCloudManager.listingFolderIndex`. */
interface ListingFolderIndex {
  /** The cache revision it was built from; `null` is never reused. */
  revision: object | null;
  /** The first segment of every listed path — the exact-folder test. */
  firstSegments: Set<string>;
  /** Folded name → the folders holding a file directly, naturally sorted. */
  foldedFolders: Map<string, string[]>;
  /**
   * `<folded folder>\n<folded volume>` → every listed `.cbz` folding onto that
   * pair, directly in the folder, in listing order. The records themselves, so a folded
   * HIT is answered from here too (`getCloudFile`), not by a series filter.
   */
  foldedArchives: Map<string, CloudFileMetadata[]>;
}

function normalizeCloudPath(path: string): string {
  return path.replace(/^\/+|\/+$/g, '');
}

/**
 * The volume-file suffixes a managed file's base is cut before (R2: on the
 * fold). `.nocover` is Bunko's (it is never listed to the reader, Bunko sweeps
 * it with the archive), named here so a rename would carry its suffix.
 */
const MANAGED_SUFFIXES = [
  '.cbz',
  '.mokuro.gz',
  '.mokuro',
  '.jpeg',
  '.webp',
  '.jpg',
  '.nocover'
] as const;

/** The archive extensions no listing carries (`foreign-archives.ts`). */
const FOREIGN_ARCHIVE_SUFFIXES = ['.cbr', '.zip', '.rar'] as const;

function stripManagedFileExtension(path: string): string {
  return stripFoldedSuffix(path, MANAGED_SUFFIXES)?.raw ?? path;
}

/** The fold of a managed file's base: two spellings of one volume's files share it (R1). */
function managedBaseFold(path: string): string {
  return stripFoldedSuffix(path, MANAGED_SUFFIXES)?.fold ?? foldName(path);
}

/**
 * The managed extension a listed file carries (`.cbz`, `.mokuro.gz`, `.webp`…).
 *
 * Read off the file's OWN path rather than by slicing a base path built from the
 * caller's titles: a source file matched by fold can be spelled differently from
 * what was asked for — and a decomposed name is not even the same LENGTH — so
 * slicing would cut the name, not the extension.
 */
function managedExtensionOf(path: string): string {
  const normalized = normalizeCloudPath(path);
  return normalized.slice(stripManagedFileExtension(normalized).length);
}

/**
 * Which of two `series_metadata` records folding to the SAME series wins.
 *
 * Two can exist at once — a cloud upsert files one under a decomposed title
 * while a local import files one under the composed spelling — and the table's
 * key order is an accident, so the scan cannot just take the first match. Same
 * ranking every other merge in this module uses: a record that says something
 * about the series beats one that says nothing, and between two that both speak,
 * the newer FACTS clock wins (never `updated_at`, which every per-user write
 * bumps).
 */
function pickSeriesMetadata(
  current: SeriesMetadata | undefined,
  next: SeriesMetadata
): SeriesMetadata {
  if (!current) return next;

  const currentHasFacts = hasSeriesFacts(current);
  const nextHasFacts = hasSeriesFacts(next);
  if (currentHasFacts !== nextHasFacts) return nextHasFacts ? next : current;

  const currentStamp = seriesFactsStamp(current) ?? FACTLESS_UPDATED_AT;
  const nextStamp = seriesFactsStamp(next) ?? FACTLESS_UPDATED_AT;
  return nextStamp > currentStamp ? next : current;
}

/**
 * Unified Cloud Manager - Single Provider Design
 *
 * Provides a convenient interface for cloud storage operations.
 * Delegates to THE current provider via providerManager.
 *
 * ARCHITECTURE NOTE:
 * This manager provides a unified API but delegates all operations to:
 * - providerManager.getActiveProvider() for provider operations
 * - cacheManager for cache operations
 *
 * Only ONE provider can be active at a time.
 */

class UnifiedCloudManager {
  /**
   * The `series.json` refresh the most recent listing started, or `null`.
   * Retained so a caller that needs the cached indexes to be CURRENT — the
   * post-sync progress resolution — can await the run already in flight
   * instead of starting a second one. Always settles without rejecting (the
   * refresh logs its own failures).
   */
  private seriesIndexRefresh: Promise<void> | null = null;

  /**
   * The resolution run the last successful sync started (see
   * `resolveSyncedProgress` in `hole-patch.ts`), retained for callers and
   * tests that need the rows it mints. Sync itself never waits on it.
   */
  progressResolution: Promise<void> = Promise.resolve();

  /** Settles when the series-index refresh the last listing started has finished; immediately when none is running. */
  whenSeriesIndexesSettled(): Promise<void> {
    return this.seriesIndexRefresh ?? Promise.resolve();
  }

  /**
   * Everything the listings started in the background (`refreshSeriesIndexesInBackground`:
   * the index and catalog refreshes, the spelling adoption and the write-side passes
   * behind it), retained only so it can be waited out. Each entry settles without
   * rejecting and leaves the set when it does.
   */
  private listingWork = new Set<Promise<unknown>>();

  /** Retain `work` in `listingWork` until it settles. */
  private retainListingWork(work: Promise<unknown>): void {
    this.listingWork.add(work);
    void work.finally(() => this.listingWork.delete(work));
  }

  /**
   * Settles once the background work every listing so far started has finished,
   * including work a listing started meanwhile. For the interop rig's driver: the
   * `series.json` writes a listing's backfill queues are queued only once the
   * spelling adoption ahead of it is done, after the listing itself resolved, so a
   * caller counting writes must wait for this before it settles the writes.
   */
  async whenListingWorkSettled(): Promise<void> {
    while (this.listingWork.size > 0) await Promise.all([...this.listingWork]);
  }

  /** A listing's background work is still running. */
  listingWorkPending(): boolean {
    return this.listingWork.size > 0;
  }

  // Lazily memoized derived store so every subscriber (VolumeItem, BackupButton,
  // SeriesView, catalog, etc.) shares ONE O(files) mapping pass instead of
  // cloning the entire cloud file map once per mounted component, without
  // touching `cacheManager.allFiles` at module import time.
  private cloudFilesStore: Readable<Map<string, CloudVolumeWithProvider[]>> | null = null;

  /**
   * Store containing cloud volumes from the current provider
   * Returns Map<seriesTitle, CloudVolumeWithProvider[]> for efficient series-based operations
   * Delegates to cacheManager and adds provider field to each file
   */
  get cloudFiles(): Readable<Map<string, CloudVolumeWithProvider[]>> {
    if (!this.cloudFilesStore) {
      this.cloudFilesStore = derived(
        cacheManager.allFiles,
        ($filesMap) => {
          const provider = this.getActiveProvider();
          if (!provider) return new Map();

          // Reading history (`history/<device>/…`) is not part of the catalog.
          // Leaving it out — and handing back the SAME map when nothing else
          // changed — matters: the catalog re-derives every placeholder whenever
          // this map's identity changes, and a history upload lands in the
          // listing cache on every sync. The signature is content, not array
          // identity: caches update their per-folder arrays in place.
          let signature = provider.type;
          for (const [seriesTitle, files] of $filesMap.entries()) {
            if (seriesTitle === HISTORY_FOLDER) continue;
            signature += `\n${seriesTitle}`;
            for (const f of files) {
              signature += `\t${f.fileId}|${f.path}|${f.modifiedTime}|${f.size}|${f.description ?? ''}`;
            }
          }
          if (this.lastCloudFiles?.signature === signature) return this.lastCloudFiles.map;

          // Add provider field to each file in the map
          const resultMap = new Map<string, CloudVolumeWithProvider[]>();
          for (const [seriesTitle, files] of $filesMap.entries()) {
            if (seriesTitle === HISTORY_FOLDER) continue;
            resultMap.set(
              seriesTitle,
              files.map((file) => ({
                ...file,
                provider: provider.type
              }))
            );
          }
          this.lastCloudFiles = { signature, map: resultMap };
          return resultMap;
        },
        new Map()
      );
    }
    return this.cloudFilesStore;
  }

  private lastCloudFiles: {
    signature: string;
    map: Map<string, CloudVolumeWithProvider[]>;
  } | null = null;

  /**
   * Store indicating whether a fetch is in progress
   * Delegates to cacheManager's reactive fetching state
   */
  get isFetching(): Readable<boolean> {
    return cacheManager.isFetchingState;
  }

  /**
   * Fetch all cloud volumes from the current provider
   * Delegates to cacheManager
   *
   * `refreshIndexes: false` suppresses the background `series.json` refresh for
   * listings that are about to be invalidated — the pre-flight fetch of a
   * rename, whose listing still shows the OLD folder. Refreshing from it would
   * race the rename and re-create the series' `series_metadata` row under the
   * old title (via `upsertFromSeriesFile`) after `moveSeriesMetadataKey` already
   * moved it, leaving a ghost series in the catalog that no cleanup owns.
   */
  async fetchAllCloudVolumes(options?: {
    refreshIndexes?: boolean;
    fromChangeFeed?: boolean;
  }): Promise<void> {
    if (!(options?.fromChangeFeed && (await this.refreshFromChangeFeed()))) {
      this.startQuickSync();
      await cacheManager.fetchAll();
    }
    if (options?.refreshIndexes === false) return;
    this.refreshSeriesIndexesInBackground();
  }

  /**
   * `fetchAllCloudVolumes({ fromChangeFeed: true })`: a caller that needs the
   * listing CURRENT (a metadata writer about to merge and prune against it),
   * not walked again, takes it from Google Drive's change feed when the
   * cache is loaded — one small request when nothing moved. False = no feed
   * here (another provider, or nothing listed yet): list in full.
   */
  private async refreshFromChangeFeed(): Promise<boolean> {
    const provider = this.getActiveProvider();
    if (provider?.type !== 'google-drive') return false;
    const cache = cacheManager.getCache(provider.type);
    if (!cache?.refreshFromChanges || !cache.isLoaded()) return false;
    await cache.refreshFromChanges();
    return true;
  }

  /**
   * The first listing of a session is the slow part of every cold start, and
   * nothing that reads the listing can run until it lands. The QUICK tier
   * (`quick-sync.ts`) fetches progress, positions and other devices' history
   * by known path now, beside the listing, read-only. Only when nothing is
   * loaded yet — a warm cache's re-listing has the ordinary sync for that.
   * Every caller lists after its login finished, so the provider's per-user
   * gates are settled. Fire-and-forget; never fails the listing.
   */
  private startQuickSync(): void {
    try {
      const provider = this.getActiveProvider();
      if (!provider?.readRootFileCopies) return;
      if (cacheManager.getCache(provider.type)?.isLoaded()) return;
      void import('./quick-sync')
        .then(({ runQuickSync }) => runQuickSync(provider))
        .catch((error) => console.warn('[quick-sync] could not start:', error));
    } catch (error) {
      console.warn('[quick-sync] could not start:', error);
    }
  }

  /**
   * Re-read the `series.json` sidecars the CURRENT listing shows as changed.
   *
   * Fire-and-forget by design: the listing itself is what the caller (catalog,
   * cloud screen, rename) is waiting on, while the index refresh is a cache
   * warm-up that may download files. Every failure path is swallowed — an index
   * that stays stale costs a placeholder its counts, nothing more.
   *
   * Public so a caller that had to suppress the automatic refresh (a listing it
   * was about to invalidate by writing sidecars — see `fetchAllCloudVolumes`)
   * can start it once its own writes are done.
   */
  refreshSeriesIndexesInBackground(): void {
    try {
      const provider = this.getActiveProvider();
      if (!provider) return;

      const files = (this.getAllCloudVolumes() ?? []) as CloudFileMetadata[];
      if (files.length === 0) return;

      const listing = new Map<string, CloudVolumeWithProvider[]>();
      for (const file of files) {
        const folder = normalizeCloudPath(file.path).split('/')[0];
        if (!folder) continue;
        const entry: CloudVolumeWithProvider = { ...file, provider: provider.type };
        const existing = listing.get(folder);
        if (existing) existing.push(entry);
        else listing.set(folder, [entry]);
      }

      // Bound to THIS provider: the run may start long after the switch that
      // makes these ids and paths meaningless. RETAINED (not just fired) so
      // `whenSeriesIndexesSettled` can hand it to the post-sync resolution.
      const refresh = Promise.resolve(refreshSeriesIndexes(listing, provider.type)).catch((error) =>
        console.warn('Series index refresh failed:', error)
      );
      this.seriesIndexRefresh = refresh;
      void refresh.finally(() => {
        if (this.seriesIndexRefresh === refresh) this.seriesIndexRefresh = null;
      });
      this.retainListingWork(refresh);
      // The root catalog rides the same listing: one download for the whole
      // library, skipped entirely when its size/mtime has not moved.
      this.retainListingWork(
        Promise.resolve(refreshCatalogIndex(listing, provider.type)).catch((error) =>
          console.warn('Catalog index refresh failed:', error)
        )
      );
      // The refreshes above READ the metadata files; everything below WRITES,
      // so it waits until a server that merged `one piece/` into `One Piece/`
      // has had its spelling adopted locally (`cloud-spelling-adoption.ts`, a
      // no-op on plain storage). Run first, the backfills would upload this
      // device's rows into the losing spelling in the same cycle. A failed
      // adoption only costs the rename; the writes still run.
      const adoption = Promise.resolve(adoptCloudSeriesSpellings(files, provider.type)).catch(
        (error) => console.warn('Cloud spelling adoption failed:', error)
      );
      this.retainListingWork(adoption);
      // This writes the metadata files that were never produced. A library
      // uploaded by an older build (or whose facts were set before it was ever
      // connected) has folders full of archives and no `series.json`, and no
      // other path fixes it: the backup run only publishes indexes when it
      // actually uploads something, and the facts listener only fires on a
      // fresh edit. The listing in hand is exactly what the backfill needs, so
      // it rides along here — stamped first, because the writes it queues are
      // 2 s out and would each open with a second whole-account fetch of the
      // listing already in hand.
      markListingFresh();
      this.retainListingWork(
        adoption.then(() =>
          Promise.resolve(reconcileMissingMetadataFiles(files)).catch((error) =>
            console.warn('Metadata backfill failed:', error)
          )
        )
      );
      // The per-VOLUME counterpart of the reconcile above: archives this
      // listing shows without their `.mokuro`/cover sidecars, for volumes
      // installed locally, get them uploaded from local data. Rides the same
      // settled listing for the same reason — the writes it queues must never
      // re-fetch the listing that scheduled them (see `sidecar-backfill.ts`).
      this.retainListingWork(
        adoption.then(() =>
          Promise.resolve(sweepInstalledVolumesForSidecarBackfill(files)).catch((error) =>
            console.warn('Volume sidecar backfill failed:', error)
          )
        )
      );
      // OCR layers (`<Volume>.<id>.mokuro`, the shape bunko's engines write)
      // for volumes this device holds rows for: pull the ones the listing
      // shows as changed, push the ones edited here since their last sync.
      this.retainListingWork(
        adoption.then(() =>
          Promise.resolve(syncLayersFromListing(listing, provider.type)).catch((error) =>
            console.warn('Layer sync failed:', error)
          )
        )
      );
    } catch (error) {
      console.warn('Series index refresh could not start:', error);
    }
  }

  /**
   * Get all cloud volumes (current cached value)
   */
  getAllCloudVolumes(): CloudFileMetadata[] {
    return cacheManager.getAllFiles() as CloudFileMetadata[];
  }

  /**
   * Get cloud volume by file ID
   */
  getCloudVolume(fileId: string): CloudFileMetadata | undefined {
    const volumes = this.getAllCloudVolumes();
    return volumes.find((v) => v.fileId === fileId);
  }

  /**
   * Get cloud volumes for a specific series
   */
  getCloudVolumesBySeries(seriesTitle: string): CloudFileMetadata[] {
    return cacheManager.getBySeries(seriesTitle) as CloudFileMetadata[];
  }

  /**
   * The files DIRECTLY in a series folder, as the cloud spells it.
   * {@link getCloudVolumesBySeries} answers with everything below the folder;
   * whatever pairs files with a volume by NAME must read this instead, or a
   * delete or rename reaches a namesake in a subfolder.
   */
  private filesInFolder(folderTitle: string): CloudFileMetadata[] {
    return this.getCloudVolumesBySeries(folderTitle).filter((file) =>
      isDirectlyInFolder(file.path, folderTitle)
    );
  }

  /**
   * Get the current provider
   */
  getActiveProvider(): SyncProvider | null {
    return providerManager.getActiveProvider();
  }

  /**
   * Upload a volume CBZ to the current provider
   */
  async uploadFile(
    path: string,
    blob: UploadPayload,
    description?: string,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<UploadFileResult> {
    return this.performUpload(path, blob, description, onProgress, false);
  }

  /**
   * Write-and-forget upload: same contract and same targeted cache add as
   * {@link uploadFile}, but routed through the provider's `blindUploadFile`
   * when it has one — the variant that skips any post-upload refresh work the
   * provider's ordinary upload performs. A provider without the method IS
   * already blind, so this falls back to `uploadFile` — which is every
   * provider today.
   *
   * WHO MAY USE THIS — the ruling, revised for #288 (2026-11-02). The old
   * ruling (2026-08-28) kept most callers on {@link uploadFile} because Google
   * Drive's ordinary upload refetched the whole account, and that refreshed
   * cache was taken to be how uploads are CONFIRMED and RENDERED. The audit
   * for #288 found it was not: every main-thread caller reads back only its
   * own write, which the targeted add below records from the receipt (server
   * id, mtime, size, version and, on Drive, folder and name); the worker
   * backups refetch once per run on their own (`finishBackupRun`); and the
   * one thing the refetch really did — show other devices' writes — is the
   * listing's job, done on Drive by the change feed at the top of every sync
   * and before every metadata write (`refreshFromChanges`). So Drive's upload
   * no longer refetches, the two paths are the same upload everywhere, and
   * either is fine for any caller. A provider that ever adds post-upload
   * refresh work must implement `blindUploadFile`, and nothing may depend on
   * that work: an upload records its own receipt, never other devices' state.
   */
  async blindUploadFile(
    path: string,
    blob: UploadPayload,
    description?: string,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<UploadFileResult> {
    return this.performUpload(path, blob, description, onProgress, true);
  }

  private async performUpload(
    path: string,
    blob: UploadPayload,
    description: string | undefined,
    onProgress: ((loaded: number, total: number) => void) | undefined,
    blind: boolean
  ): Promise<UploadFileResult> {
    const provider = this.getActiveProvider();
    if (!provider) {
      throw new Error('No cloud provider authenticated');
    }

    const uploaded =
      blind && provider.blindUploadFile
        ? await provider.blindUploadFile(path, blob, description, onProgress)
        : await provider.uploadFile(path, blob, description, onProgress);
    const uploadSize =
      blob instanceof Blob
        ? blob.size
        : blob instanceof ArrayBuffer
          ? blob.byteLength
          : blob.byteLength;

    // The targeted post-upload cache maintenance, blind or not: an entry
    // built from the upload response's own provenance (server mtime when
    // reported, marked provisional otherwise) — see `uploadCacheEntry`.
    const cache = cacheManager.getCache(provider.type);
    cache?.add?.(path, uploadCacheEntry(provider.type, path, uploadSize, uploaded, description));
    // A root file's own write seeds the read memo from the same receipt.
    await noteRootFileUpload(provider, path, blob, uploaded);

    return uploaded;
  }

  /**
   * Download a volume CBZ using the active provider
   */
  async downloadFile(
    file: CloudFileMetadata,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<Blob> {
    const provider = this.getActiveProvider();
    console.log('[Unified Cloud Manager] downloadFile:', {
      fileId: file.fileId,
      path: file.path,
      activeProvider: provider?.type,
      hasProvider: !!provider
    });

    if (!provider) {
      throw new Error(`No cloud provider authenticated`);
    }

    return await provider.downloadFile(file, onProgress);
  }

  /**
   * Delete a volume CBZ from the current provider
   */
  async deleteFile(file: CloudFileMetadata): Promise<void> {
    const provider = this.getActiveProvider();
    if (!provider) {
      throw new Error('No cloud provider authenticated');
    }

    await provider.deleteFile(file);

    // Remove from cache via cacheManager
    const cache = cacheManager.getCache(provider.type);
    if (cache && cache.removeById) {
      cache.removeById(file.fileId);
    }
  }

  /**
   * Delete a backed-up volume and ALL its managed cloud files (archive + sidecars).
   * deleteFile() removes only a single node, which leaves the .mokuro and thumbnail
   * sidecars orphaned. Layers and cover go first, then the main, and the .cbz archive
   * last. The first failure stops it, so the volume is still marked backed-up (and
   * retryable) rather than half-deleted; only a file beside the archive that the server
   * refuses to delete, perhaps somebody else's, is passed over. One that is gone when
   * asked again had its answer lost, and is no failure. While another volume here folds
   * alike, the main goes after the archive: it may be all that tells whose that is.
   * Returns how many files it deleted: none when the backup the folded lookup finds is
   * another volume's.
   */
  async deleteManagedVolume(
    seriesTitle: string,
    volumeTitle: string,
    volumeUuid?: string
  ): Promise<number> {
    const provider = this.getActiveProvider();
    if (!provider) {
      throw new Error('No cloud provider authenticated');
    }

    // Layer files are swept only when this device's layer rows vouch for them,
    // so callers removing the volume locally too must call this FIRST.
    const own = await this.ownFilesOf(seriesTitle, volumeTitle, volumeUuid);
    const layers = (own?.layers ?? []).map(({ file }) => file);
    const files = [...layers, ...(own?.files ?? [])];
    if (files.length === 0) return 0;

    const hasLookAlike =
      volumeUuid !== undefined &&
      (await this.othersLike(seriesTitle, volumeTitle, volumeUuid)).length > 0;
    const step = (file: CloudFileMetadata) => {
      if (layers.includes(file)) return 0;
      if (isCbzFile(file.path)) return 3;
      return isMokuroSidecarPath(file.path) ? (hasLookAlike ? 4 : 2) : 1;
    };
    const failures: string[] = [];
    let untried = files.length;
    for (const file of files.sort((a, b) => step(a) - step(b))) {
      untried--;
      try {
        await this.deleteFileIdempotent(file);
      } catch (error) {
        const isRefused = isLayerFileRefusal(error);
        if (!isRefused && (await this.isGone(file))) {
          cacheManager.getCache(provider.type)?.removeById?.(file.fileId);
          continue;
        }
        failures.push(`${file.path}: ${error instanceof Error ? error.message : 'error'}`);
        if (isCbzFile(file.path) || !isRefused) break;
      }
    }

    if (failures.length > 0) {
      throw new Error(
        `Failed to delete ${failures.length} of ${files.length} file(s)` +
          `${untried > 0 ? `, ${untried} not tried` : ''}: ${failures.join('; ')}`
      );
    }

    await this.cleanupSeriesFileIfFolderEmptied(seriesTitle);
    // When the folder still holds volumes, its series.json now lists one too
    // many; either way the catalog's counts and freshness moved.
    await this.scheduleMetadataMaintenance([seriesTitle]);
    return files.length;
  }

  /**
   * Drop `<Series>/series.json` (and its cached record) once the folder holds no
   * `.cbz` any more — after the last volume was deleted or moved out.
   *
   * An index for a series with no volumes is worse than no index: the refresh
   * pass ignores such folders, so the file would linger forever, and any device
   * that still had the cached record would keep showing a series that is gone.
   * Best-effort — an orphaned sidecar is harmless, so nothing here is allowed to
   * fail the delete/rename that triggered it.
   *
   * On a server that compiles `series.json` itself (`serverCompilesMetadata`)
   * only the cached record goes: that server refuses a client DELETE of the
   * file and retires an orphan on its own, and the refresh pass already
   * ignores a folder without archives meanwhile.
   *
   * CAVEAT (deferred): "no `.cbz` left" is read from the CACHED listing, which
   * the caller has just mutated locally. On plain storage, a cache that
   * under-reports the folder (a listing that predates another device's upload)
   * makes this delete a real remote `series.json` — recoverable, since the next
   * write republishes it from the cached index, but it is a destructive step
   * gated on local state.
   */
  /**
   * After a delete/rename mutated cloud files, bring the metadata files back
   * in line: every affected series' `series.json` gets the standard debounced
   * rewrite (self-gating — an emptied folder writes nothing, a bunko server
   * merges it as an update request), and one catalog write follows (its own
   * scheduler refuses on servers that compile their own). Best-effort: the
   * heal-by-review pass catches anything this loses.
   */
  private async scheduleMetadataMaintenance(
    seriesTitles: Array<string | undefined>
  ): Promise<void> {
    try {
      const [{ scheduleSeriesFileWrite }, { scheduleCatalogFileWrite }] = await Promise.all([
        import('#lib/metadata/series-file-sync.js'),
        import('#lib/metadata/catalog-file-sync.js')
      ]);
      for (const title of new Set(seriesTitles.filter((t): t is string => !!t))) {
        scheduleSeriesFileWrite(title);
      }
      scheduleCatalogFileWrite();
    } catch (error) {
      console.debug('Could not schedule metadata maintenance:', error);
    }
  }

  private async cleanupSeriesFileIfFolderEmptied(seriesTitle: string): Promise<void> {
    try {
      // Same folder the write path uses, and the same key it cached the record
      // under: a caller holding the local spelling of a decomposed folder must
      // still find the sidecar it is cleaning up after.
      const folderTitle = this.resolveCloudFolderTitle(seriesTitle);
      if (this.cloudVolumeTitles(folderTitle).size > 0) return;

      // A server that compiles `series.json` refuses a client DELETE of it and
      // retires the orphan itself; only the local cache is ours to drop.
      if (this.getActiveProvider()?.getStatus().serverCompilesMetadata !== true) {
        const sidecar = this.getCloudSeriesFile(folderTitle);
        if (sidecar) await this.deleteFileIdempotent(sidecar);
      }
      await deleteSeriesIndex(normalizeSeriesKey(folderTitle));
    } catch (error) {
      console.warn(`Failed to clean up series.json for '${seriesTitle}':`, error);
    }
  }

  private replaceCachedFile(oldFile: CloudFileMetadata, updatedFile: CloudFileMetadata): void {
    const provider = this.getActiveProvider();
    if (!provider) return;

    const cache = cacheManager.getCache(provider.type);
    cache?.removeById?.(oldFile.fileId);
    // `updatedFile` comes from `provider.renameFile`, which — like
    // `renameFolder` — already sets `modifiedTimeProvisional` correctly
    // per-provider; absent just isn't a `boolean` structurally, so make the
    // "absent means false" reading explicit (see the matching comment on the
    // `renameFolder` cache-replay loop above).
    cache?.add?.(updatedFile.path, {
      ...updatedFile,
      modifiedTimeProvisional: updatedFile.modifiedTimeProvisional ?? false
    });
  }

  /**
   * The cloud files belonging to ONE volume: `<Series>/<Volume Title>.<ext>`.
   * `<Series>/series.json` never matches — it is the series folder's own
   * sidecar, not any volume's (its basename is not a volume title, and `.json`
   * is not a managed volume extension).
   *
   * A VIEW, not a work list: its layer files are picked by filename shape
   * alone, so it answers "is anything backed up?" and "is that path taken?".
   * Anything that deletes or moves must go through
   * `getSweepableCloudFilesForVolume` instead.
   *
   * Only files directly in the series folder match by fold; the exact match is
   * on the whole path, so it reaches deeper only for a title that itself holds
   * a `/` (a legacy backup).
   */
  getManagedCloudFilesForVolume(seriesTitle: string, volumeTitle: string): CloudFileMetadata[] {
    const [nearest] = this.listedAs(seriesTitle, volumeTitle);
    return nearest ? this.sweepOf(seriesTitle, nearest).map(({ file }) => file) : [];
  }

  /**
   * The names a volume's files may be listed under, best first
   * (`nearestNameFirst`): the title itself, one the fold joins with it, one that
   * differs in spaces too. The title resolves the way the folder does: a backend
   * that decomposes a folder name decomposes the filenames too, so a byte-wise
   * lookup alone would find nothing to delete or move there.
   *
   * A name without a `.cbz` that a listed `.cbr`/`.zip`/`.rar` has too is that
   * volume's, which the reader does not show, and is left out (R2). With nothing
   * listed the title stands for itself: a layer file may be beside it.
   */
  private listedAs(seriesTitle: string, volumeTitle: string): ListedName[] {
    const folderTitle = this.resolveCloudFolderTitle(seriesTitle);
    const basePath = normalizeCloudPath(`${folderTitle}/${volumeTitle}`);
    const key = normalizeVolumeTitleKey(volumeTitle);
    const byStem = new Map<string, CloudFileMetadata[]>([[basePath, []]]);
    for (const file of this.getCloudVolumesBySeries(folderTitle)) {
      const stem = stripManagedFileExtension(normalizeCloudPath(file.path));
      const isNamedSo =
        stem === basePath ||
        (key !== '' &&
          isDirectlyInFolder(file.path, folderTitle) &&
          normalizeVolumeTitleKey(basenameOfPath(stem)) === key);
      if (!isNamedSo) continue;
      const group = byStem.get(stem);
      if (group) group.push(file);
      else byStem.set(stem, [file]);
    }
    const foreign = this.foreignStemsIn(folderTitle);
    return [...byStem.keys()]
      .filter((stem) => byStem.size === 1 || byStem.get(stem)!.length > 0)
      .sort(nearestNameFirst(basePath))
      .map((stem) => ({
        stem,
        name: stem === basePath ? volumeTitle : basenameOfPath(stem),
        files: byStem.get(stem)!
      }))
      .filter(
        ({ name, files }) =>
          !foreign.has(foldName(name)) || files.some((file) => isCbzFile(file.path))
      );
  }

  /**
   * What goes with a listed name by sidecar names rule 2 (`FolderNames.volumeFiles`,
   * Bunko's `sweep_set`): its own files, and those of every spelling the fold
   * joins with it while one archive of that fold is listed, or none. In a fold
   * group (`Vol 1.cbz` beside `VOL 1.cbz`) only what is spelled like it (R6).
   * Never another archive's file: `Vol 01.5.mokuro` stays beside `Vol 01.5.zip`
   * although it reads as layer `5` of `Vol 01`. The layer files come last.
   */
  private sweepOf(seriesTitle: string, { stem, name, files }: ListedName): SweptFile[] {
    const folderTitle = this.resolveCloudFolderTitle(seriesTitle);
    const folder = this.folderNames(folderTitle);
    const kinds = new Map(folder.volumeFiles(`${name}.cbz`).map((v) => [v.name, v.file]));
    const swept: SweptFile[] = files.map((file) => ({ file, stem }));
    const layers: SweptFile[] = [];
    for (const file of this.filesInFolder(folderTitle)) {
      if (files.includes(file)) continue;
      const basename = basenameOfPath(file.path);
      const kind = kinds.get(basename);
      const spelled = stripManagedFileExtension(normalizeCloudPath(file.path));
      if (kind?.kind === 'layer') {
        const { layerId, gz } = kind;
        layers.push({
          file,
          stem: spelled.slice(0, spelled.lastIndexOf('.')),
          layer: { layerId, gz }
        });
      } else if (
        kind ||
        (isCbzFile(basename) && isSameEntry(spelled, stem) && folder.isAlone(name))
      ) {
        swept.push({ file, stem: spelled });
      }
    }
    return [...swept, ...layers];
  }

  /** The listed names of a folder, with the archives no listing carries (`foreign-archives.ts`). */
  private folderNames(folderTitle: string): FolderNames {
    return new FolderNames([
      ...this.filesInFolder(folderTitle).map((file) => basenameOfPath(file.path)),
      ...this.foreignNamesIn(folderTitle)
    ]);
  }

  private foreignNamesIn(folderTitle: string): string[] {
    const providerType = this.getActiveProvider()?.type;
    return providerType ? foreignArchiveNamesIn(providerType, normalizeCloudPath(folderTitle)) : [];
  }

  /**
   * The folded stems of the `.cbr`/`.zip`/`.rar` archives in a series folder: a
   * file with one of them for its base is that volume's, which the reader never
   * lists (R2, `foreign-archives.ts`).
   */
  private foreignStemsIn(folderTitle: string): Set<string> {
    return new Set(
      this.foreignNamesIn(folderTitle).flatMap(
        (name) => stripFoldedSuffix(name, FOREIGN_ARCHIVE_SUFFIXES)?.fold ?? []
      )
    );
  }

  /**
   * The files a delete or rename of ONE volume may touch: its archive, primary
   * sidecar and cover, plus only those layer files this device's own sync state
   * corroborates (`layerFileIsCorroborated`). A file that merely looks like a
   * layer stays exactly where it is — as it did before layers existed.
   *
   * `volumeUuid` names the volume when the caller knows it; otherwise the rows
   * are found the way layer sync finds them, by folded series + volume title.
   * With it, the files are checked to be its own (`ownsFilesAt`), one name after
   * the other. Where nothing tells they are the volume's if it is one name and no
   * other volume here folds alike; else they are left out, or with `refuseUnclear`
   * the call throws `UNCLEAR_OWNER`. `newBasePath` is the name a rename moves the
   * files to.
   */
  async getSweepableCloudFilesForVolume(
    seriesTitle: string,
    volumeTitle: string,
    volumeUuid?: string,
    options?: { refuseUnclear?: boolean; newBasePath?: string }
  ): Promise<CloudFileMetadata[]> {
    const own = await this.ownFilesOf(seriesTitle, volumeTitle, volumeUuid, options);
    return own ? [...own.files, ...own.layers.map(({ file }) => file)] : [];
  }

  /** `getSweepableCloudFilesForVolume` with the name the files are listed under. */
  private async ownFilesOf(
    seriesTitle: string,
    volumeTitle: string,
    volumeUuid?: string,
    options?: { refuseUnclear?: boolean; newBasePath?: string }
  ): Promise<OwnFiles | undefined> {
    const ownsFilesAt = async (stem: string) =>
      volumeUuid ? this.ownsFilesAt(stem, seriesTitle, volumeTitle, volumeUuid) : true;
    const isAlone = async (stem: string) =>
      !volumeUuid ||
      ((await this.othersLike(seriesTitle, volumeTitle, volumeUuid)).length === 0 &&
        !(await this.isNamedElsewhere(stem, volumeUuid)));
    const names = this.listedAs(seriesTitle, volumeTitle);
    const folderTitle = this.resolveCloudFolderTitle(seriesTitle);
    const folder = this.folderNames(folderTitle);
    const exactStem = normalizeCloudPath(`${folderTitle}/${volumeTitle}`);
    const newStem = options?.newBasePath;
    const hasArchive = ({ files }: ListedName) => files.some((file) => isCbzFile(file.path));
    const isNewName = ({ stem }: ListedName) =>
      newStem !== undefined &&
      (stem === newStem || (isSamePlace(stem, newStem) && !isSamePlace(exactStem, newStem)));
    /** One entry of the library in two spellings, not two archives (R6). */
    const areOne = (a: ListedName, b: ListedName) =>
      isSameEntry(a.stem, b.stem) && folder.isAlone(a.name);
    // A rename cut short leaves the volume under two names. After its exact name, and one
    // the fold joins with it that has the archive, comes any other with the archive, for
    // that moves last; then one with a main, whose uuid tells. The new name itself comes
    // last: what stands there has moved, the rest is still at the old one.
    if (volumeUuid) {
      const rank = (listed: ListedName) => {
        const isExact = listed.stem === exactStem;
        const whole = hasArchive(listed);
        if (isExact && whole) return 0;
        return (
          (isNewName(listed) ? 16 : 0) +
          (isExact || (whole && isSameEntry(listed.stem, exactStem)) ? 0 : 8) +
          (whole ? 0 : 2) +
          (this.mainAt(listed.stem) ? 0 : 1)
        );
      };
      names.sort((a, b) => rank(a) - rank(b));
    }
    let own: ListedName | undefined;
    let unclear: ListedName | undefined;
    let candidates = 0;
    for (const listed of names) {
      // Of two archives the volume's is the one its main says. But a name without one
      // may hold only what had moved, and says nothing against the name before it.
      const rivals =
        !unclear ||
        areOne(listed, unclear) ||
        (hasArchive(listed) === hasArchive(unclear) && (hasArchive(listed) || !isNewName(listed)));
      if (!rivals) break;
      const owns = await ownsFilesAt(listed.stem);
      if (owns === undefined) {
        if (!unclear || !areOne(listed, unclear)) candidates++;
        unclear ??= listed;
      }
      if (!owns) continue;
      // Its main alone, beside the archive nothing tells about: that one is asked for
      // below. With the exact title the main is the volume's whatever the answer.
      const isBesideUnclear =
        unclear !== undefined &&
        listed.stem !== exactStem &&
        hasArchive(unclear) &&
        !this.mainAt(unclear.stem) &&
        areOne(listed, unclear);
      if (!isBesideUnclear) own = listed;
      break;
    }
    if (!own && unclear) {
      if (candidates < 2 && (await isAlone(unclear.stem))) own = unclear;
      else if (options?.refuseUnclear) throw this.unclearOwner(unclear.stem);
    }
    if (!own) return undefined;

    // What the fold joins with that name can still be another volume's: a main beside
    // it may name one, and where nothing tells, an archive is no part of files that have
    // none.
    const mine = own;
    const checked = new Map<string, boolean>([[mine.stem, true]]);
    const isOwn = async (stem: string) => {
      let answer = checked.get(stem);
      if (answer === undefined) {
        const other = names.find((listed) => listed.stem === stem);
        const isAnArchive = !hasArchive(mine) && other !== undefined && hasArchive(other);
        answer = (await ownsFilesAt(stem)) ?? (!isAnArchive && (await isAlone(stem)));
        checked.set(stem, answer);
      }
      return answer;
    };
    const files: CloudFileMetadata[] = [];
    const candidatesForLayers: SweptFile[] = [];
    for (const swept of this.sweepOf(seriesTitle, mine)) {
      if (swept.layer) candidatesForLayers.push(swept);
      else if (await isOwn(swept.stem)) files.push(swept.file);
    }

    // A rename stops at such an archive when it has no main of its own either: once the
    // rest had moved, a retry would take it for what has yet to come.
    let unclearArchive: string | undefined;
    if (files.length > 0 && !files.some((file) => isCbzFile(file.path))) {
      for (const other of names) {
        if (!hasArchive(other) || this.mainAt(other.stem) || isNewName(other)) continue;
        if ((await ownsFilesAt(other.stem)) === undefined) unclearArchive ??= other.stem;
      }
    }

    const providerType = this.getActiveProvider()?.type;
    let uuids: string[] = [];
    if (files.length === 0) {
      // A layer file with nothing of the volume beside it: every move and delete here
      // takes the layers before the archive, so it is another volume's leftover, and a
      // row with that id says nothing about it.
    } else if (volumeUuid) {
      uuids = [volumeUuid];
    } else if (candidatesForLayers.length > 0) {
      const key = normalizeVolumeTitleKey(volumeTitle);
      uuids = (await volumesForFoldedSeriesTitle(folderTitle, normalizeSeriesKey))
        .filter((row) => !row.isPlaceholder && normalizeVolumeTitleKey(row.volume_title) === key)
        .map((row) => row.volume_uuid);
    }

    // Corroboration is per LAYER, not per file: a layer can be listed as both
    // `.mokuro` and `.mokuro.gz` (the engine's original beside the plain file a
    // client pushed over it), and the stamp's size can only ever match one of
    // them. Sweeping just that one would strand its sibling — orphaned by a
    // delete, left behind under the old title by a rename. So one vouched-for
    // copy carries every copy of the same layer id along.
    //
    // With no archive listed (this backup's own sidecars-then-archive order with
    // the archive PUT failed) a layer can carry no cloud stamp: `stampLayersSynced`
    // runs once the archive is up. The layer ROW of that id on this device is what
    // vouches for it; a look-alike (`Foo.5.mokuro` of a removed `Foo.5`) has no row
    // called `5`.
    const archiveIsListed = folder.stems.has(foldName(mine.name));
    const corroboratedIds = new Set<string>();
    for (const { file, layer } of candidatesForLayers) {
      const { layerId } = layer!;
      if (corroboratedIds.has(layerId)) continue;
      for (const uuid of providerType ? uuids : []) {
        const row = await getLayerMeta(db, uuid, layerId);
        const vouched = archiveIsListed
          ? layerFileIsCorroborated(row, file, providerType!)
          : row !== undefined;
        if (vouched) {
          corroboratedIds.add(layerId);
          break;
        }
      }
    }

    const layers: SweptFile[] = [];
    const unvouched: CloudFileMetadata[] = [];
    for (const swept of candidatesForLayers) {
      if (!corroboratedIds.has(swept.layer!.layerId)) {
        console.debug(
          `[cloud] leaving '${swept.file.path}' alone: no synced layer '${swept.layer!.layerId}' ` +
            `of '${volumeTitle}' on this device vouches for it`
        );
        unvouched.push(swept.file);
      } else if (await isOwn(swept.stem)) {
        layers.push(swept);
      }
    }
    return { ...mine, files, layers, unvouched, unclearArchive };
  }

  /**
   * Are the files at `stem` (`<folder>/<name>`, as the cloud spells it) those of
   * the volume `volumeUuid`, which the folded lookup found there? The uuid in the
   * main beside them tells, when it is one of a volume here. When it is not (an
   * edited volume's newer main keeps the uuid a server gave it), or no main can be
   * read, the volume here that is spelled so owns them: folder and title, else the
   * title alone. When that is none, or two, nothing tells: `undefined`. The main is not
   * downloaded for a volume with exactly the title when no other one here folds alike.
   *
   * A main no archive is spelled like may have the spelling of a volume that was replaced,
   * on a store that ignores case: it is written over, and keeps its name. There the hash
   * filed here comes before the title. Beside an archive of its spelling it does not: the
   * upgrade pass files a main for every volume here that folds like it.
   */
  private async ownsFilesAt(
    stem: string,
    seriesTitle: string,
    volumeTitle: string,
    volumeUuid: string
  ): Promise<boolean | undefined> {
    const folderTitle = stem.slice(0, stem.lastIndexOf('/'));
    const isAt = (folder: string, title: string) =>
      normalizeCloudPath(`${folder}/${title}`) === stem;
    /** 2: folder and title, 1: the title in a folder that folds alike. */
    const spelledSo = (row: Pick<VolumeMetadata, 'series_title' | 'volume_title'>) => {
      if (isAt(row.series_title, row.volume_title)) return 2;
      const foldsAlike =
        normalizeVolumeTitleKey(row.series_title) === normalizeVolumeTitleKey(folderTitle);
      return foldsAlike && isAt(folderTitle, row.volume_title) ? 1 : 0;
    };
    // The row's own titles: a rename passes the folder the cloud has. A placeholder
    // has no row.
    const row = (await db.volumes.get(volumeUuid)) ?? {
      series_title: seriesTitle,
      volume_title: volumeTitle
    };
    const own = spelledSo(row);
    const others = await this.othersLike(seriesTitle, volumeTitle, volumeUuid);
    if (own > 0 && others.length === 0) return true;

    // A failed download stops the call: the main may name any volume here, for a
    // rename cut short leaves its files under a name its row does not have.
    const main = this.mainAt(stem);
    const { uuid, sha256 } = main ? await this.readMain(main) : {};
    if (uuid === volumeUuid) return true;
    if (uuid && (await db.volumes.get(uuid))) return false;
    const hasArchive = this.getCloudVolumesBySeries(folderTitle).some(
      ({ path }) => isCbzFile(path) && stripManagedFileExtension(normalizeCloudPath(path)) === stem
    );
    if (sha256 !== undefined && !hasArchive) {
      const isFiledBy = (r: Partial<VolumeMetadata>) =>
        [r.mokuro_sha256, r.updated_ocr_sha256].includes(sha256);
      const filedByOther = others.some(isFiledBy);
      if (isFiledBy(row) !== filedByOther) return !filedByOther;
    }
    const other = Math.max(0, ...others.map(spelledSo));
    // Two rows with one series and title: either may take the backup of both.
    const sameTitles = others.every(
      (o) => o.series_title === row.series_title && o.volume_title === row.volume_title
    );
    if (own === 2 || own > other || (own > 0 && sameTitles)) return true;
    return own < other ? false : undefined;
  }

  /**
   * Does a main in another spelling, the only one for the archive at `stem` (sidecar
   * names rule 2), name another volume here? Then no other may take that archive for
   * being alone with its name. It is no proof that the volume named has it: a main
   * alone (an upload or a delete cut short) may stand beside another volume's archive.
   */
  private async isNamedElsewhere(stem: string, volumeUuid: string): Promise<boolean> {
    const folderTitle = stem.slice(0, stem.lastIndexOf('/'));
    if (this.mainAt(stem) || !this.folderNames(folderTitle).isAlone(basenameOfPath(stem))) {
      return false;
    }
    const respelled = this.mainsAt(
      (listed) => listed.startsWith(`${folderTitle}/`) && isSameEntry(listed, stem)
    );
    for (const main of respelled) {
      const uuid = await this.uuidOfMain(main);
      if (uuid && uuid !== volumeUuid && (await db.volumes.get(uuid))) return true;
    }
    return false;
  }

  /** Nothing tells whose the files at `stem` are, so a rename moves none of them. */
  private unclearOwner(stem: string): ProviderError {
    return new ProviderError(
      `Couldn't rename: '${stem}' in the cloud may be the backup of this volume or of ` +
        `another one with almost the same name. Rename it there to the exact name its volume ` +
        `has here, then try again.`,
      this.getActiveProvider()!.type,
      'UNCLEAR_OWNER'
    );
  }

  /**
   * Refuse a name for a volume that has no files of its own to move there, when
   * the archive under it is, or may be, another volume's of this device: once the
   * volume had that name, its backup would read as done. Where nothing tells, it is
   * free when each volume that folds alike has its archive under another name: a
   * rename whose last answer was lost has moved the volume's own there.
   */
  private async assertNameIsFree(
    provider: SyncProvider,
    seriesTitle: string,
    volumeTitle: string,
    volumeUuid: string
  ): Promise<void> {
    const folderTitle = this.resolveCloudFolderTitle(seriesTitle);
    const basePath = normalizeCloudPath(`${folderTitle}/${volumeTitle}`);
    const [stem] = this.getCloudVolumesBySeries(folderTitle)
      .filter((file) => isCbzFile(file.path))
      .map((file) => stripManagedFileExtension(normalizeCloudPath(file.path)))
      .filter((base) => isSameEntry(base, basePath))
      .sort(nearestNameFirst(basePath));
    if (!stem) return;
    const isElsewhere = async (other: VolumeMetadata) =>
      (
        await this.getSweepableCloudFilesForVolume(
          other.series_title,
          other.volume_title,
          other.volume_uuid
        )
      ).some(
        ({ path }) =>
          isCbzFile(path) && stripManagedFileExtension(normalizeCloudPath(path)) !== stem
      );
    let isOwn = await this.ownsFilesAt(stem, seriesTitle, volumeTitle, volumeUuid);
    if (isOwn === undefined) {
      const others = await this.othersLike(seriesTitle, volumeTitle, volumeUuid);
      isOwn =
        !(await this.isNamedElsewhere(stem, volumeUuid)) &&
        (await Promise.all(others.map(isElsewhere))).every(Boolean);
    }
    if (isOwn) return;
    throw new ProviderError(
      `Couldn't rename: '${stem}' in the cloud is, or may be, the backup of another volume ` +
        `on this device. Choose another name, or rename that volume first.`,
      provider.type,
      'UNCLEAR_OWNER'
    );
  }

  /**
   * The other volumes of this device whose series and title fold like these. Not one
   * with its archive in another folder; without it there, a move cut short may have
   * brought it here.
   */
  private async othersLike(
    seriesTitle: string,
    volumeTitle: string,
    volumeUuid: string
  ): Promise<VolumeMetadata[]> {
    const key = normalizeVolumeTitleKey(volumeTitle);
    const folderTitle = this.resolveCloudFolderTitle(seriesTitle);
    const isInAnotherFolder = (archive: CloudFileMetadata | null) =>
      archive !== null && !normalizeCloudPath(archive.path).startsWith(`${folderTitle}/`);
    return (await volumesForFoldedSeriesTitle(seriesTitle, normalizeVolumeTitleKey)).filter(
      (other) =>
        !other.isPlaceholder &&
        other.volume_uuid !== volumeUuid &&
        normalizeVolumeTitleKey(other.volume_title) === key &&
        (this.resolveCloudFolderTitle(other.series_title) === folderTitle ||
          !isInAnotherFolder(this.getCloudFile(other.series_title, other.volume_title)))
    );
  }

  /**
   * The main sidecar listed at `stem`: the plain one, which every reader takes, before a
   * `.gz`.
   */
  private mainAt(stem: string): CloudFileMetadata | undefined {
    return this.mainsAt((listed) => listed === stem)[0];
  }

  /** The main sidecars whose `<folder>/<name>` is one asked for, the plain ones first. */
  private mainsAt(isAt: (listed: string) => boolean): CloudFileMetadata[] {
    return this.getAllCloudVolumes()
      .filter(
        ({ path }) =>
          isMokuroSidecarPath(path) && isAt(stripManagedFileExtension(normalizeCloudPath(path)))
      )
      .sort((a, b) => a.path.length - b.path.length || compareCodePoints(a.path, b.path));
  }

  /** The volume uuid in a listed main sidecar; undefined when it cannot be read as one. */
  private async uuidOfMain(main: CloudFileMetadata): Promise<string | undefined> {
    return (await this.readMain(main)).uuid;
  }

  /** What a listed main sidecar holds. A failed download throws. */
  private async readMain(main: CloudFileMetadata): Promise<MainContent> {
    // Lazily: the OCR-upgrade module sits on top of the sync stack.
    const { decodeMokuroSidecar } = await import('#lib/catalog/cloud-ocr-upgrade.js');
    const blob = await this.downloadFile(main);
    const decoded = await decodeMokuroSidecar(main.path, blob).catch(() => null);
    if (!decoded) return {};
    const text = await decoded.text();
    // The hash a volume's row keeps of a main (`mokuro_sha256`).
    const sha256 = (await sha256Hex(decoded)) ?? undefined;
    try {
      const json = JSON.parse(text);
      if (typeof json !== 'object' || json === null) return { text, sha256 };
      const uuid = typeof json.volume_uuid === 'string' ? json.volume_uuid : undefined;
      return { text, sha256, json, uuid };
    } catch {
      return { text, sha256 };
    }
  }

  /**
   * Rename or move a backed-up volume and its sidecars in the current provider.
   * Returns the number of remote files updated.
   */
  async renameVolume(
    oldSeriesTitle: string,
    oldVolumeTitle: string,
    newSeriesTitle: string,
    newVolumeTitle: string,
    volumeUuid?: string,
    options?: { overwrite?: boolean }
  ): Promise<number> {
    const provider = this.getActiveProvider();
    if (!provider) {
      return 0;
    }

    // Pre-rename listing: no index refresh (see fetchAllCloudVolumes).
    await this.fetchAllCloudVolumes({ refreshIndexes: false });

    // Nothing backed up → nothing remote to keep in sync. This must be
    // decided BEFORE the read-only gate so a read-only provider (anonymous
    // session, or auto-demoted after a write failure) never blocks a
    // purely-local rename.
    // The old folder as the CLOUD spells it, so every step below reads and
    // writes the folder that exists rather than the caller's local spelling of
    // it (see `resolveCloudFolderTitle`).
    const oldFolderTitle = this.resolveCloudFolderTitle(oldSeriesTitle);
    let changed = 0;
    if (this.getManagedCloudFilesForVolume(oldFolderTitle, oldVolumeTitle).length > 0) {
      // The remote rename GATES the local commit (caller updates the DB only if
      // this resolves). A read-only provider cannot perform it, so fail loudly
      // rather than let the caller commit a local rename that diverges from the
      // unchanged remote.
      this.assertWritable(provider);

      changed = await this.renameVolumeFiles(
        provider,
        oldFolderTitle,
        oldVolumeTitle,
        newSeriesTitle,
        newVolumeTitle,
        volumeUuid,
        options
      );
    }
    if (changed === 0) {
      const staysPut =
        newVolumeTitle === oldVolumeTitle &&
        this.resolveCloudFolderTitle(newSeriesTitle) === oldFolderTitle;
      if (volumeUuid && !staysPut) {
        await this.assertNameIsFree(provider, newSeriesTitle, newVolumeTitle, volumeUuid);
      }
      return 0;
    }

    if (oldFolderTitle !== newSeriesTitle) {
      // Sidecar first: while `series.json` is still there the old directory can
      // never be empty, so the prune below would always no-op.
      await this.cleanupSeriesFileIfFolderEmptied(oldFolderTitle);
      await this.pruneSeriesDirectoryIfEmpty(provider, oldFolderTitle);
    }

    // The old folder's series.json still lists the moved volume (when other
    // volumes kept the folder alive), the new folder's needs the arrival —
    // and a plain retitle stales the entry in place. Rewrite both sides.
    await this.scheduleMetadataMaintenance([oldFolderTitle, newSeriesTitle]);

    return changed;
  }

  private assertWritable(provider: SyncProvider): void {
    const status = provider.getStatus();
    if (status.isReadOnly) {
      throw new ProviderError(
        'Cannot rename: the cloud provider is read-only',
        provider.type,
        'READ_ONLY'
      );
    }
    // A rename is a MOVE, which mokuro-bunko allows only a modify/delete role
    // (ownership does not count): refuse up front, with the real reason, before
    // anything moved — never a mid-rename 403 read as a connection problem.
    if (!accountCanModifyDelete(status)) {
      throw new ProviderError(CANNOT_RENAME_MESSAGE, provider.type, 'NOT_PERMITTED');
    }
  }

  /**
   * Best-effort prune of a series directory a rename may have emptied.
   * The provider verifies emptiness against the SERVER; the local cache is
   * deliberately NOT consulted — a debounced provider-event rebuild can
   * transiently repopulate old-path entries mid-rename (e.g. MEGA's tree
   * lags a deletion until the sc packet lands), and gating on the cache made
   * real prunes get skipped.
   */
  private async pruneSeriesDirectoryIfEmpty(
    provider: SyncProvider,
    seriesTitle: string
  ): Promise<void> {
    if (!provider.removeDirectoryIfEmpty) return;
    try {
      await provider.removeDirectoryIfEmpty(seriesTitle);
    } catch {
      // Non-fatal: an orphaned empty directory is harmless.
    }
  }

  /**
   * Move/regenerate ONE volume's managed cloud files into a new series/volume
   * name. Assumes the caller already checked write access and refreshed the
   * cache, so a series rename can fan this out over many volumes on a single
   * fetch, and resolved `oldSeriesTitle` to the folder the cloud has.
   * Idempotent + destructive-last → converges on retry. Returns the number of
   * remote files changed. Provider-agnostic: only the SyncProvider interface
   * (uploadFile/renameFile/deleteFile + optional removeDirectoryIfEmpty).
   *
   * A name is taken by whatever is listed in any spelling the fold joins with it
   * (R1): an upload goes onto that file, and no provider moves another beside it.
   */
  private async renameVolumeFiles(
    provider: SyncProvider,
    oldSeriesTitle: string,
    oldVolumeTitle: string,
    newSeriesTitle: string,
    newVolumeTitle: string,
    volumeUuid?: string,
    options?: { overwrite?: boolean }
  ): Promise<number> {
    const oldBasePath = normalizeCloudPath(`${oldSeriesTitle}/${oldVolumeTitle}`);
    // The DESTINATION folder as the cloud spells it, for the same reason the
    // source resolves: on a normalizing backend the caller's composed spelling
    // and a decomposed folder already there are ONE folder. The collision gate
    // below compares against files found under the resolved name, so a raw
    // `newBasePath` could never match them — and the gate would wave through
    // exactly the case it exists for. Unresolvable (a folder that does not exist
    // yet) returns the caller's spelling untouched, which is the normal path.
    const newFolderTitle = this.resolveCloudFolderTitle(newSeriesTitle);
    const newBasePath = normalizeCloudPath(`${newFolderTitle}/${newVolumeTitle}`);
    if (oldBasePath === newBasePath) {
      return 0;
    }
    // The folder a series rename moves is empty once its last file has left. Looked
    // up again, its title would fold on to another folder (`s` to `S`).
    if (this.getCloudVolumesBySeries(oldSeriesTitle).length === 0) {
      return 0;
    }

    // Sweepable, not merely managed: a file that only LOOKS like one of this
    // volume's layers is neither moved nor mistaken for the stale `.mokuro`.
    const own = await this.ownFilesOf(oldSeriesTitle, oldVolumeTitle, volumeUuid, {
      refuseUnclear: true,
      newBasePath
    });
    if (!own) {
      return 0;
    }

    const pathOf = (file: CloudFileMetadata) => normalizeCloudPath(file.path);
    const isArchive = (file: CloudFileMetadata) => isCbzFile(file.path);
    const newMainPath = `${newBasePath}.mokuro`;
    const volumeRow = volumeUuid ? await db.volumes.get(volumeUuid) : undefined;

    // Read once, whatever is asked of it.
    const contents = new Map<CloudFileMetadata, Promise<MainContent>>();
    const read = (main: CloudFileMetadata) => {
      const content = contents.get(main) ?? this.readMain(main);
      contents.set(main, content);
      return content;
    };

    // A metadata-only volume has no OCR here to rebuild the sidecar from, so
    // there is nothing to read and a gate below turns it into a clear error.
    const volumeIsMetadataOnly = volumeUuid
      ? isMetadataOnly(volumeRow ?? ({} as VolumeMetadata))
      : false;
    let regenerated: Promise<Blob | null> | undefined;
    // Model output (D4): an edited volume's regenerated main sidecar comes
    // from its `original` snapshot; the primary only when it has none.
    const regenerateMain = () =>
      (regenerated ??=
        volumeUuid && !volumeIsMetadataOnly
          ? generateVolumeSidecarsFromDb(
              volumeUuid,
              { seriesTitle: newSeriesTitle, volumeTitle: newVolumeTitle },
              { cloud: true, editedFallbackToPrimary: true }
            ).then(({ mokuro }) => mokuro?.blob ?? null)
          : Promise.resolve(null));

    // `Vol 1.gcv.mokuro` is a layer of `Vol 1`, and the main of that volume once it is
    // renamed to `Vol 1.gcv`. A try that stopped after it wrote that main left it listed
    // as the layer. Both carry the volume's uuid, and a layer that moved with its volume
    // an older title, so only the bytes tell: by the hash filed here, or, when the answer
    // to that write was lost, by those this try would write.
    const isUploadedMain = async (file: CloudFileMetadata) => {
      const { sha256, text } = await read(file);
      const filed = [volumeRow?.mokuro_sha256, volumeRow?.updated_ocr_sha256];
      if (sha256 !== undefined && filed.includes(sha256)) return true;
      return text !== undefined && text === (await (await regenerateMain())?.text());
    };

    // OCR layer files (`<title>.<id>.mokuro`) are content-agnostic to the
    // rename (attachment is by filename) and are MOVED like the archive and
    // cover — never regenerated, never deleted as "the stale .mokuro".
    const layerDestinations = new Map<CloudFileMetadata, string>();
    for (const { file, layer } of own.layers) {
      const { layerId, gz } = layer!;
      if (isSamePlace(file.path, newMainPath) && (await isUploadedMain(file))) continue;
      layerDestinations.set(file, `${newBasePath}.${layerId}.mokuro${gz ? '.gz' : ''}`);
    }
    const isLayerFile = (file: CloudFileMetadata) => layerDestinations.has(file);
    const isPrimaryMokuro = (file: CloudFileMetadata) =>
      isMokuroSidecarPath(file.path) && !isLayerFile(file);
    const destinationOf = (file: CloudFileMetadata) =>
      layerDestinations.get(file) ?? `${newBasePath}${managedExtensionOf(file.path)}`;
    let managedFiles = [...own.files, ...layerDestinations.keys()];
    // A Local Folder that could not remove the original left a copy at the new
    // name. It is nothing to move, but in the way there.
    managedFiles = managedFiles.filter(
      (copy, _, all) =>
        isPrimaryMokuro(copy) ||
        pathOf(copy) !== destinationOf(copy) ||
        !all.some(
          (file) =>
            pathOf(file) !== pathOf(copy) &&
            destinationOf(file) === pathOf(copy) &&
            file.size === copy.size
        )
    );

    // What else stands in the new folder, by the entry it is.
    const ownIds = new Set(managedFiles.map((f) => f.fileId));
    const others = this.getCloudVolumesBySeries(newFolderTitle).filter(
      (file) => !ownIds.has(file.fileId)
    );
    const occupantsOf = (path: string) => others.filter((file) => isSameEntry(file.path, path));
    const nearestFirst = nearestNameFirst(newMainPath);
    const plainMainsThere = occupantsOf(newMainPath).sort((a, b) =>
      nearestFirst(pathOf(a), pathOf(b))
    );
    const mainsThere = [...plainMainsThere, ...occupantsOf(`${newMainPath}.gz`)];
    const stemsThere = this.folderNames(newFolderTitle).stems;
    const isLayerThere = (main: CloudFileMetadata) =>
      classifyMokuroSidecar(basenameOfPath(main.path), stemsThere).kind === 'layer';

    // An edited volume whose cloud main moved on past the OCR it was edited on
    // (the upgrade filed the newer one as `updated-ocr`): its `original`
    // snapshot is that older OCR, and rebuilt from it the main would put the
    // older OCR back over the newer for every account. The cloud's own main
    // is kept instead, under the new names.
    const newerOcr = volumeRow?.ocr_edited_at ? volumeRow.updated_ocr_sha256 : undefined;
    const newerMain = () =>
      newerOcr
        ? (managedFiles.find(
            (f) => isPrimaryMokuro(f) && managedExtensionOf(f.path).length === '.mokuro'.length
          ) ?? managedFiles.find(isPrimaryMokuro))
        : undefined;

    // Whose files are they? A rename writes the main first, so the uuid in it
    // tells: this volume's, and a rename that was cut short goes on. What stands
    // there is its own then, perhaps the only copy. Any other main, or one that
    // cannot be read, is another volume's.
    let ownMainThere: CloudFileMetadata | undefined;
    const archiveCame = occupantsOf(`${newBasePath}.cbz`).some(
      (there) => !managedFiles.some((f) => isArchive(f) && f.size === there.size)
    );
    if (volumeUuid && mainsThere.length > 0) {
      // An edited volume's newer cloud main keeps the uuid a server gave it. In another
      // spelling than the title's, only the hash filed here tells it from another volume's.
      const newer = newerMain();
      const isNewer =
        newer &&
        (stripManagedFileExtension(pathOf(newer)) === oldBasePath ||
          (await read(newer)).sha256 === newerOcr);
      const cloudUuid = isNewer ? (await read(newer)).uuid : undefined;
      const retitled = async (main: CloudFileMetadata | undefined) => {
        const json = main && (await read(main)).json;
        return json && this.retitledMain(json, newSeriesTitle, newVolumeTitle);
      };
      const isOwnThere = async (main: CloudFileMetadata) => {
        const { uuid, text, sha256 } = await read(main);
        // That newer main as an earlier try wrote it here: the hash filed is of this one
        // then, not of the old one, or of neither, when the answer to the write was lost.
        if (
          newerOcr &&
          text !== undefined &&
          (sha256 === newerOcr || text === (await retitled(newer)))
        ) {
          return true;
        }
        if (isLayerThere(main)) return isUploadedMain(main);
        return uuid !== undefined && (uuid === volumeUuid || uuid === cloudUuid);
      };
      for (const main of mainsThere) {
        if (!ownMainThere && (await isOwnThere(main))) ownMainThere = main;
      }
      if (ownMainThere) {
        // Its own files may have left the old name already. What the title still finds
        // there in another spelling then stood beside them, unless its main says it is
        // this volume's, or it has no main and the archive has yet to come. By that main
        // it is when it has the uuid of the one at the new name, or its OCR; but not a
        // second archive with that OCR, which is another copy of the same book.
        const there = await read(ownMainThere);
        const sealThere = sealOf(there.json?.ocr_engine);
        const isOwnOld = async (main: CloudFileMetadata, stem: string) => {
          const { uuid, json, sha256 } = await read(main);
          if (uuid !== undefined && (uuid === volumeUuid || uuid === there.uuid)) return true;
          const isSecondArchive =
            occupantsOf(`${newBasePath}.cbz`).length > 0 &&
            managedFiles.some((f) => isArchive(f) && stripManagedFileExtension(pathOf(f)) === stem);
          if (!json || isSecondArchive) return false;
          if (sealThere !== undefined && sealOf(json.ocr_engine) === sealThere) return true;
          if (!newerOcr) return false;
          return sha256 === newerOcr || (await retitled(main)) === there.text;
        };
        // The exact title needs no such look, in the folder this device calls the series.
        // In one spelled otherwise it does: the volume's own folder may be the one this
        // rename has emptied, whose name then folded on to another (`s` to `S`).
        const answers = new Map<string, boolean>();
        if (normalizeCloudPath(volumeRow?.series_title ?? oldSeriesTitle) === oldSeriesTitle) {
          answers.set(oldBasePath, true);
        }
        const kept: CloudFileMetadata[] = [];
        for (const file of managedFiles) {
          const stem =
            own.layers.find((layer) => layer.file === file)?.stem ??
            stripManagedFileExtension(pathOf(file));
          if (!answers.has(stem)) {
            const main = managedFiles.find(
              (f) => isPrimaryMokuro(f) && stripManagedFileExtension(pathOf(f)) === stem
            );
            answers.set(stem, main ? await isOwnOld(main, stem) : !archiveCame);
          }
          if (answers.get(stem)) kept.push(file);
          // With the archive yet to come these may be the volume's own files, or of one
          // that never was in the cloud. Not said to be done, and not moved either.
          else if (!archiveCame && !isPrimaryMokuro(file)) throw this.unclearOwner(stem);
        }
        managedFiles = kept;
      }
    }
    const continues = ownMainThere !== undefined;
    if (own.unclearArchive && !(continues && archiveCame)) {
      throw this.unclearOwner(own.unclearArchive);
    }
    if (managedFiles.length === 0) {
      return 0;
    }

    // Regenerate the fresh .mokuro FIRST (no remote mutation yet), built with
    // the new names (overrides — the DB still holds the old ones until this
    // gate clears). Only the .mokuro embeds the title, so it's the one file we
    // regenerate rather than move.
    // Only within one folder: from `s` to `S`, both listed, it is a move like any other.
    const isRespelling = isSamePlace(own.stem, newBasePath);
    const hasCloudMokuro = managedFiles.some(isPrimaryMokuro);
    let freshMokuroBlob: Blob | null = null;
    const cloudMain = newerMain();
    // The newer main stands at the new name already: nothing to write.
    const movedMain =
      newerOcr && ownMainThere && (await read(ownMainThere)).sha256 === newerOcr
        ? ownMainThere
        : undefined;
    // Only respelled (`Vol 1` to `vol 1`), it is moved as it is: the titles in it
    // name the same entry, and an upload would go onto that very file, which a
    // WebDAV server without verified PUTs has deleted before the new one is up.
    // No other copy of that OCR is in the cloud.
    const movesMain = !movedMain && cloudMain !== undefined && isRespelling;
    if (movedMain || movesMain) {
      // Nothing to generate.
    } else if (volumeUuid && cloudMain) {
      // Throws before any write: a main that cannot be read is not renamed.
      freshMokuroBlob = await this.retitledCloudMain(
        provider,
        cloudMain,
        newSeriesTitle,
        newVolumeTitle
      );
    } else {
      freshMokuroBlob = await regenerateMain();
    }

    // GATE (before any remote write): an OCR volume that already has a .mokuro
    // in the cloud but whose sidecar we COULDN'T regenerate (e.g. volume_ocr
    // row missing — a DB inconsistency, or a metadata-only volume whose OCR is
    // simply not on this device) must not be renamed. Moving its stale sidecar
    // would silently revert the rename on re-download — the exact bug this
    // fixes — so fail loudly while nothing has changed.
    if (volumeUuid && hasCloudMokuro && !freshMokuroBlob && !movedMain && !movesMain) {
      throw new ProviderError(
        volumeIsMetadataOnly
          ? 'Cannot rename: this volume is not on this device — download it first'
          : 'Cannot rename: the OCR sidecar could not be regenerated (volume_ocr data missing)',
        provider.type,
        'SIDECAR_REGEN_FAILED'
      );
    }

    let changed = 0;

    // GATE (before any remote write): two files that would get one name cannot both
    // take it: two copies of one path (Drive, MEGA), or two spellings of one cover.
    // Refused at the second move, the rename would be half done, and an overwrite
    // would then clear the files it had already moved.
    const replacesMains = freshMokuroBlob !== null || movedMain !== undefined;
    const moves = managedFiles.filter((f) => !replacesMains || !isPrimaryMokuro(f));
    this.refuseDuplicates(provider, moves, destinationOf, "Couldn't rename");

    const targetExists = (path: string) =>
      new ProviderError(
        `A file already exists at '${path}' in the cloud`,
        provider.type,
        'TARGET_EXISTS'
      );
    // GATE (before any remote write): a name one of the volume's OWN files has now and
    // leaves only later: the layer `Vol 1.gcv.mokuro`, for a volume renamed to
    // `Vol 1.gcv`. The new main would be written over it.
    const targets = [...(freshMokuroBlob ? [newMainPath] : []), ...moves.map(destinationOf)];
    const leavesLater = managedFiles.find(
      (file) =>
        !isSamePlace(destinationOf(file), file.path) &&
        targets.some((path) => isSamePlace(path, file.path))
    );
    if (leavesLater) throw targetExists(pathOf(leavesLater));

    // COLLISION GATE (before any remote write): if a managed source file still
    // exists while a file already occupies its destination, this rename would
    // land on ANOTHER volume's backup. Step 1's .mokuro upload is an overwrite
    // on every provider, so proceeding would corrupt that volume's sidecar
    // before the cbz move could fail with TARGET_EXISTS. A retry of a partial
    // rename does not trip this: see `continues`.
    //
    // Two views of the destination, on purpose. What an overwrite may CLEAR
    // is only the sweepable set. OCCUPANCY of a moved layer's destination is
    // read from the folder listing itself — a path is taken no matter whose
    // file sits on it, or whether any archive there gives it a meaning. So a
    // layer destination held by a file nothing here vouches for can be neither
    // overwritten nor deleted, and the rename refuses while nothing has
    // changed, overwrite or not. Nor can the name of a `.cbr`/`.zip`/`.rar`, which
    // no listing shows, or a main that is another archive's layer (R3-R5).
    const isSpelledNew = (file: CloudFileMetadata) =>
      isSameEntry(stripManagedFileExtension(pathOf(file)), newBasePath);
    const sweepableIds = new Set(
      (await this.getSweepableCloudFilesForVolume(newSeriesTitle, newVolumeTitle)).map(
        (f) => f.fileId
      )
    );
    const newStem = `${foldName(newBasePath)}.`;
    // The sweepable set is found by a wider fold (spaces too), so it is kept to
    // the files at the new name. A layer spelled like this volume that no row here
    // vouches for stays where it is, though the row of a volume that folds alike may.
    const destinationFiles = others.filter(
      (file) =>
        isSpelledNew(file) ||
        (sweepableIds.has(file.fileId) &&
          foldName(pathOf(file)).startsWith(newStem) &&
          !(own.unvouched.includes(file) && pathOf(file).startsWith(`${own.stem}.`)))
    );
    // With no main there, a file as large as the one to move may be its copy.
    const mayBeCopy = (there: CloudFileMetadata, file: CloudFileMetadata) =>
      mainsThere.length === 0 && there.size === file.size;
    if (!continues) {
      const blockedLayer = moves.find(
        (file) =>
          isLayerFile(file) &&
          occupantsOf(destinationOf(file)).some(
            (there) => !destinationFiles.includes(there) && !mayBeCopy(there, file)
          )
      );
      if (blockedLayer) throw targetExists(destinationOf(blockedLayer));
      const layerThere = mainsThere.find(isLayerThere);
      if (layerThere) throw targetExists(pathOf(layerThere));
      const isForeign = this.foreignStemsIn(newFolderTitle).has(foldName(newVolumeTitle));
      if (isForeign && !isRespelling) throw targetExists(newBasePath);
      // Two backups the fold joins: a yes to one is none to the other.
      const archivesThere = [...new Set(destinationFiles.filter(isArchive).map(pathOf))];
      if (archivesThere.length > 1) throw targetExists(archivesThere.sort(nearestFirst)[1]);
    }
    const toMove = moves.filter((file) => pathOf(file) !== destinationOf(file));
    const landsOn = (file: CloudFileMetadata) => occupantsOf(destinationOf(file));
    // Going on, a file as large as the one to move is its copy, whose original
    // could not be removed (Local Folder). Any other may be another volume's yet.
    const inTheWay = toMove.flatMap((file) =>
      landsOn(file).filter((there) => !continues || there.size !== file.size)
    );
    // An archive there is another volume's even when no file of this one lands on
    // it: a rename moves its own archive last, and a main alone would replace that
    // volume's OCR. Only with no main there may an archive under another spelling
    // of this volume's name be its own, for then the main moves last. A main alone
    // is written over, but for one this volume's own would have to stand beside.
    const archiveThere = destinationFiles.some(isArchive);
    const collision =
      inTheWay.length > 0 || (!continues && (isRespelling ? mainsThere.length > 0 : archiveThere));
    if (collision && !options?.overwrite) {
      throw new ProviderError(
        `A backup already exists at '${newBasePath}' in the cloud`,
        provider.type,
        'TARGET_EXISTS'
      );
    }
    // Clear the names the moves below take. Confirmed by the user, all of another
    // volume's backup goes, its archive last: while it stands there the name is still
    // that volume's. Of this volume's own only what is replaced. Its own it
    // is by the main, or with none there by a file as large as the one to move.
    //
    // The main there stays until the new one is written over it, when it has the new
    // spelling. In another one it goes too, for a store may not take the new spelling
    // later; but never as the last file of the folder. Emptied by an overwrite cut
    // short, its name would fold on to another folder (`s` to `S`) in the next try.
    const ownThere =
      continues || toMove.some((file) => landsOn(file).some((there) => mayBeCopy(there, file)));
    let mainThere = freshMokuroBlob
      ? (plainMainsThere.find((main) => main === ownMainThere) ?? plainMainsThere[0])
      : movedMain;
    if (collision && !ownThere && mainThere && pathOf(mainThere) !== newMainPath) {
      const staysListed =
        newFolderTitle === oldSeriesTitle ||
        others.some((file) => !destinationFiles.includes(file));
      if (staysListed) mainThere = undefined;
    }
    const cleared = new Set(
      ownThere
        ? toMove.flatMap(landsOn)
        : collision
          ? destinationFiles.filter((file) => file !== mainThere)
          : []
    );
    for (const file of [...cleared].sort((a, b) => Number(isArchive(a)) - Number(isArchive(b)))) {
      if (await this.deleteFileIdempotent(file)) changed++;
    }

    // 1. The MAIN first: PUT the regenerated .mokuro at the new path
    //    (idempotent overwrite on retry) — or, with no fresh one (legacy
    //    callers that pass no volumeUuid), MOVE the stale one, so OCR is never
    //    lost; the gate above already rejected the dangerous "had a UUID but
    //    couldn't regenerate" case.
    //
    //    The order of this whole sequence — main, layers, cover, archive LAST,
    //    then the stale main's delete — is so that an INTERRUPTED rename
    //    leaves inert leftovers. A sidecar with no archive beside it is inert:
    //    mokuro-bunko has no sweep for one. An archive without its main may be
    //    treated as owing OCR by a server that acts on what it finds (a cloud
    //    library waits 120 s before acting on arrivals; a local DAV library is
    //    not known to wait), so the archive moves only once every sidecar is
    //    in place at the new name.
    //
    //    The main goes onto the listed file of that entry (R9), in whatever
    //    spelling: the one at the new name, or for a volume that is only respelled
    //    (`Vol 1` to `vol 1`) its own. With no plain main listed, a respelled volume
    //    gets it beside its other files. Step 3 then gives it the new spelling.
    let writtenMain = movedMain;
    if (freshMokuroBlob) {
      const writtenOver =
        mainThere ??
        managedFiles
          .filter((f) => isPrimaryMokuro(f) && isSamePlace(f.path, newMainPath))
          .sort((a, b) => nearestFirst(pathOf(a), pathOf(b)))[0];
      const cache = cacheManager.getCache(provider.type);
      const mainPath = writtenOver
        ? pathOf(writtenOver)
        : listedPathOn(cache, isRespelling ? `${own.stem}.mokuro` : newMainPath);
      const uploaded = await this.uploadFile(mainPath, freshMokuroBlob);
      writtenMain = uploadCacheEntry(provider.type, mainPath, freshMokuroBlob.size, uploaded);
      if (
        writtenOver &&
        writtenOver.fileId !== uploaded.fileId &&
        provider.type !== 'google-drive'
      ) {
        // MEGA replaces a file by a new one: the old entry names nothing now.
        // On Drive another id is a second copy, still there until step 3.
        cache?.removeById?.(writtenOver.fileId);
      }
      changed++;
      if (volumeUuid && cloudMain) {
        // The cloud's newer main, retitled: not the base this device's
        // primary came from, but the file its `updated-ocr` already holds —
        // the next upgrade pass need not fetch it again.
        const sha256 = await sha256Hex(freshMokuroBlob);
        // Best-effort: at worst that pass downloads it once and finds it filed.
        if (sha256) {
          await db.volumes.update(volumeUuid, { updated_ocr_sha256: sha256 }).catch(() => {});
        }
      } else if (volumeUuid) {
        // The renamed sidecar embeds the new titles: new bytes, a new hash —
        // and the exact bytes the cloud now holds as this volume's primary.
        await recordUploadedPrimarySidecarBlob(
          volumeUuid,
          provider.type,
          freshMokuroBlob,
          undefined
        );
      }
    }

    // 2. Move the layers, then the cover, then the archive LAST. Their content
    //    is name-agnostic. Move errors PROPAGATE — the destructive step 3 must
    //    never run after a failed move. Retry convergence needs no
    //    error-swallowing here: a file moved by a prior attempt is simply
    //    absent from the old path after the fresh fetch, so it never
    //    re-enters these loops.
    const step = (file: CloudFileMetadata) =>
      isPrimaryMokuro(file) ? (movesMain ? 4 : 0) : isLayerFile(file) ? 1 : isArchive(file) ? 3 : 2;
    for (const file of [...toMove].sort((a, b) => step(a) - step(b))) {
      await this.moveFile(provider, file, destinationOf(file));
      changed++;
    }

    // 3. DESTRUCTIVE, LAST: drop the stale .mokuro now that the fresh one is
    //    up and everything else has moved, the one the fresh main was made from
    //    after the others: a retry must read that one again, not an older copy
    //    beside it (`.mokuro.gz`). Never the file step 1 wrote: by its path, since
    //    the upload kept that file's id or replaced it; on Drive by its id, which an
    //    upload keeps, since a second main can stand at the same path.
    //
    //    That one takes the new spelling at the very end, unless another main stands
    //    beside it in yet another one: no store moves it there, and every lookup folds.
    if (writtenMain) {
      const written = writtenMain;
      const stale = managedFiles.filter(
        (file) =>
          isPrimaryMokuro(file) &&
          (provider.type === 'google-drive'
            ? file.fileId !== written.fileId
            : pathOf(file) !== pathOf(written))
      );
      for (const file of stale.sort((a, b) => Number(a === cloudMain) - Number(b === cloudMain))) {
        if (await this.deleteFileIdempotent(file)) changed++;
      }
      const newPath = destinationOf(written);
      const isAloneThere = !occupantsOf(newPath).some(
        (file) => file !== mainThere && !cleared.has(file)
      );
      if (pathOf(written) !== newPath && isAloneThere) {
        await this.moveFile(provider, written, newPath);
      }
    }

    // (Old-directory pruning happens in the public entry points AFTER all of
    // a rename's volumes are processed — see pruneSeriesDirectoryIfEmpty.)

    return changed;
  }

  /**
   * Refuse a rename that gives two of a volume's files one name (R1): two copies of
   * one path, or two spellings the fold joins. `what`: what the message says is off.
   */
  private refuseDuplicates(
    provider: SyncProvider,
    files: CloudFileMetadata[],
    destinationOf: (file: CloudFileMetadata) => string,
    what: string
  ): void {
    files.forEach((file, index) => {
      const taken = files
        .slice(0, index)
        .find((other) => isSameEntry(destinationOf(other), destinationOf(file)));
      if (!taken) return;
      const name = basenameOfPath(file.path);
      const first = basenameOfPath(taken.path);
      throw new ProviderError(
        first === name
          ? `${what}: the cloud holds two copies of '${name}'. ` +
              `Remove one ("Clean Duplicates" in the series' list view), then rename again.`
          : `${what}: '${first}' and '${name}' in the cloud would get the same name. ` +
              `Remove one of them there, then rename again.`,
        provider.type,
        'DUPLICATE_FILES'
      );
    });
  }

  /**
   * The listed main sidecar with only its `title`/`volume` replaced: pages,
   * provenance and every other field as the cloud holds them. Throws when it
   * cannot be read or parsed.
   */
  private async retitledCloudMain(
    provider: SyncProvider,
    file: CloudFileMetadata,
    seriesTitle: string,
    volumeTitle: string
  ): Promise<Blob> {
    // Lazily: the OCR-upgrade module sits on top of the sync stack.
    const { decodeMokuroSidecar } = await import('#lib/catalog/cloud-ocr-upgrade.js');
    const decoded = await decodeMokuroSidecar(file.path, await provider.downloadFile(file));
    if (!decoded) {
      throw new ProviderError(
        'Cannot rename: the OCR sidecar in the cloud could not be read',
        provider.type,
        'SIDECAR_REGEN_FAILED'
      );
    }
    const json = JSON.parse(await decoded.text()) as Record<string, unknown>;
    return new Blob([this.retitledMain(json, seriesTitle, volumeTitle)], {
      type: 'application/json'
    });
  }

  /** The text of that main. The keys keep the order the file has. */
  private retitledMain(
    json: Record<string, unknown>,
    seriesTitle: string,
    volumeTitle: string
  ): string {
    return JSON.stringify({ ...json, title: seriesTitle, volume: volumeTitle });
  }

  /**
   * renameFile + cache update. Errors propagate untouched: a NOT_FOUND during
   * a move is a GENUINE failure on every provider (an already-moved file is
   * absent from the fresh source listing and never reaches here; WebDAV
   * additionally converges internally), so nothing may be swallowed — the
   * destructive delete step must never run after a failed move.
   *
   * One answer is no failure: TARGET_EXISTS for another spelling of the file's
   * own name (R1) from WebDAV, while the listing shows no file spelled so. What the
   * server found by that path is the file itself (it compares names without
   * case, as mokuro-bunko does). It keeps its listed spelling, which every lookup
   * folds. The other providers tell the file from an occupant, so their answer is a
   * refusal.
   */
  private async moveFile(
    provider: SyncProvider,
    file: CloudFileMetadata,
    newPath: string
  ): Promise<void> {
    let updated: CloudFileMetadata;
    try {
      updated = await provider.renameFile(file, newPath);
    } catch (error) {
      const foundItself =
        error instanceof ProviderError &&
        error.code === 'TARGET_EXISTS' &&
        provider.type === 'webdav' &&
        isSamePlace(file.path, newPath) &&
        !this.getAllCloudVolumes().some((other) => normalizeCloudPath(other.path) === newPath);
      if (foundItself) return;
      throw error;
    }
    this.replaceCachedFile(file, updated);
  }

  /**
   * deleteFile, treating an already-gone target as success — absence IS the
   * postcondition of a delete, which is why this is safe here and NOT for
   * moves. Only the provider's typed NOT_FOUND counts. Returns whether it
   * actually deleted.
   */
  private async deleteFileIdempotent(file: CloudFileMetadata): Promise<boolean> {
    try {
      await this.deleteFile(file);
      return true;
    } catch (error) {
      if (isAlreadyGoneError(error)) {
        // Already deleted by a prior attempt — drop the stale cache entry so
        // it stops advertising a file that no longer exists.
        const provider = this.getActiveProvider();
        const cache = provider ? cacheManager.getCache(provider.type) : null;
        cache?.removeById?.(file.fileId);
        return false;
      }
      throw error;
    }
  }

  /** Does the provider say that a listed file is no longer there? No answer is a no. */
  private async isGone(file: CloudFileMetadata): Promise<boolean> {
    try {
      return (await this.getActiveProvider()?.statFile?.(file)) === null;
    } catch {
      return false;
    }
  }

  /**
   * Rename or move a backed-up series folder in the current provider.
   *
   * With a volume list, this fans out per-volume and reports per-volume
   * outcomes instead of throwing mid-loop: each volume either fully renames
   * in the cloud (→ renamedVolumeUuids, safe to commit locally) or fails
   * (→ failures, must keep the old title locally). Volumes with nothing
   * backed up are trivially consistent and count as renamed. Throws ONLY on
   * pre-flight gates (read-only, cloud-only volumes), i.e. before any remote
   * write — a throw always means "nothing changed anywhere".
   */
  async renameSeries(
    oldSeriesTitle: string,
    newSeriesTitle: string,
    volumes?: Array<{ volumeUuid: string; volumeTitle: string }>,
    options?: { overwrite?: boolean }
  ): Promise<SeriesRenameResult> {
    const allRenamed = (): SeriesRenameResult => ({
      changed: 0,
      renamedVolumeUuids: (volumes ?? []).map((v) => v.volumeUuid),
      failures: []
    });

    const provider = this.getActiveProvider();
    if (!provider) {
      // No cloud connected: every volume is local-only and trivially in sync.
      return allRenamed();
    }

    const normalizedOldTitle = normalizeCloudPath(oldSeriesTitle);
    const normalizedNewTitle = normalizeCloudPath(newSeriesTitle);
    if (normalizedOldTitle === normalizedNewTitle) {
      return allRenamed();
    }

    // Pre-rename listing: no index refresh (see fetchAllCloudVolumes).
    await this.fetchAllCloudVolumes({ refreshIndexes: false });

    // The OLD folder as the cloud spells it. Everything below reads that folder
    // — the file list, the gates built from its paths, the per-volume renames,
    // the sidecar carry-over and the empty-directory prune — so it is resolved
    // once, here, and never re-derived from the caller's (local) spelling.
    const oldFolderTitle = this.resolveCloudFolderTitle(oldSeriesTitle);
    const existingFiles = this.getCloudVolumesBySeries(oldFolderTitle);
    if (existingFiles.length === 0) {
      // Nothing backed up under the old title — decided BEFORE the read-only
      // gate so a read-only provider never blocks a purely-local rename.
      for (const { volumeUuid, volumeTitle } of volumes ?? []) {
        await this.assertNameIsFree(provider, newSeriesTitle, volumeTitle, volumeUuid);
      }
      return allRenamed();
    }

    // Remote gates the local commit; a read-only provider can't rename.
    this.assertWritable(provider);

    // Each volume's .mokuro embeds the SERIES title, so a bulk folder move would
    // leave every sidecar stale — silently reverting the rename on re-download.
    // With the volume list, fan out the per-volume rename instead: it
    // regenerates each .mokuro with the new series title, moves cbz/cover, then
    // drops the stale sidecar — idempotent + destructive-last, so a partial
    // failure converges on retry. The single fetch above feeds the whole loop
    // (the in-memory cache updates as each volume moves). More requests than a
    // bulk folder rename, but series renames are rare and recovery matters.
    if (volumes && volumes.length > 0) {
      // GATE (before any remote write): refuse when the old series folder
      // holds managed files belonging to none of the volumes we can
      // regenerate — cloud-only volumes, or local titles that no longer match
      // their cloud filenames. Renaming around them would split the series
      // across two cloud folders and leave stale sidecars that resurrect the
      // old title on re-download.
      // TODO(data-update): the proper fix is downloading a volume's .mokuro/
      // metadata WITHOUT the full archive, so cloud-only volumes can be
      // regenerated and renamed too. That depends on the planned
      // metadata-persistence data update (metadata surviving volume deletion,
      // see PR #201). Until then we fail loudly and ask the user to download
      // the missing volumes first.
      //
      // Each volume's files are asked for as its own rename will ask for them, so the
      // gate and the renames never disagree: an unclear one would stop the series half
      // way. A layer file (`<Volume>.<id>.mokuro`) strips to `<Volume>.<id>`, which
      // names no volume: vouched for or not, it is its volume's, never a cloud-only one.
      const ownFiles = await Promise.all(
        volumes.map(async ({ volumeUuid, volumeTitle }) => {
          const own = await this.ownFilesOf(oldFolderTitle, volumeTitle, volumeUuid, {
            refuseUnclear: true
          });
          if (own?.unclearArchive) throw this.unclearOwner(own.unclearArchive);
          const isEmpty = !own || own.files.length + own.layers.length === 0;
          if (isEmpty && this.resolveCloudFolderTitle(newSeriesTitle) !== oldFolderTitle) {
            await this.assertNameIsFree(provider, newSeriesTitle, volumeTitle, volumeUuid);
          }
          return own;
        })
      );
      const knownFiles = new Set(
        ownFiles.flatMap((own) =>
          own ? [...own.files, ...own.layers.map(({ file }) => file), ...own.unvouched] : []
        )
      );
      const stemOf = (file: CloudFileMetadata) =>
        stripManagedFileExtension(normalizeCloudPath(file.path));
      // A layer an earlier try left behind is none either, since no row here vouches for
      // it: files of its volume stand in the new folder already. Nor is a sidecar of a
      // `.cbr`/`.zip`/`.rar` volume, which stays with its archive. Whether a local volume
      // has that name says nothing: an earlier try may have renamed its row already.
      const movedKeys = new Set(
        this.filesInFolder(this.resolveCloudFolderTitle(newSeriesTitle)).map((file) =>
          normalizeVolumeTitleKey(basenameOfPath(stemOf(file)))
        )
      );
      const foreignStems = this.foreignStemsIn(oldFolderTitle);
      const staysBehind = (file: CloudFileMetadata) => {
        if (isCbzFile(file.path)) return false;
        const layer = splitLayerSidecarName(basenameOfPath(file.path));
        if (layer && movedKeys.has(normalizeVolumeTitleKey(layer.stem))) return true;
        return (
          foreignStems.has(foldName(basenameOfPath(stemOf(file)))) ||
          (layer !== null && foreignStems.has(foldName(layer.stem)))
        );
      };
      const cloudOnlyStems = [
        ...new Set(
          existingFiles
            // The series' own sidecar belongs to no volume — it is rewritten at
            // the new title below, so it must not read as a cloud-only volume.
            .filter(
              (file) => !isSeriesFilePath(file.path) && !knownFiles.has(file) && !staysBehind(file)
            )
            .map(stemOf)
        )
      ];
      if (cloudOnlyStems.length > 0) {
        const names = cloudOnlyStems.map((stem) =>
          stem.slice(normalizeCloudPath(oldFolderTitle).length + 1)
        );
        const shown = names.slice(0, 3).join(', ') + (names.length > 3 ? ', …' : '');
        throw new ProviderError(
          `Series not renamed: ${names.length} backed-up volume(s) in this series ` +
            `are not in your local library (${shown}). Download them first, then rename the series.`,
          provider.type,
          'CLOUD_ONLY_VOLUMES'
        );
      }

      // GATE (before any remote write): two files of one volume that would get one name,
      // or two volumes whose titles are one name (R1). The second would be refused after
      // others had moved. Two volumes of one title pass when they share one backup.
      for (const own of ownFiles) {
        if (!own) continue;
        const layerNames = new Map(
          own.layers.map(({ file, layer }) => [
            file,
            `${layer!.layerId}.mokuro${layer!.gz ? '.gz' : ''}`
          ])
        );
        this.refuseDuplicates(
          provider,
          [...own.files.filter((file) => !isMokuroSidecarPath(file.path)), ...layerNames.keys()],
          (file) => layerNames.get(file) ?? managedExtensionOf(file.path),
          'Series not renamed'
        );
      }
      const backedUp = volumes
        .map(({ volumeTitle: title }, index) => ({ title, own: ownFiles[index] }))
        .filter(({ own }) => own && own.files.length > 0);
      const twin = backedUp.find(({ title, own }, index) =>
        backedUp
          .slice(0, index)
          .some(
            (other) =>
              (other.title !== title || other.own!.stem !== own!.stem) &&
              foldName(other.title) === foldName(title)
          )
      );
      if (twin) {
        throw new ProviderError(
          `Series not renamed: another of its volumes has almost the same name as ` +
            `'${twin.title}', and they can't be told apart. Rename one of them first, then ` +
            `rename the series.`,
          provider.type,
          'DUPLICATE_FILES'
        );
      }

      // GATE (before any remote write): a metadata-only volume that has OCR and
      // a `.mokuro` in the cloud cannot have that sidecar regenerated here —
      // its `volume_ocr` row is not on this device. Left to the fan-out it
      // would fail AFTER its siblings had already moved, splitting the series
      // across two cloud folders while `moveSeriesMetadataKey` carried the
      // series record to the new title, and no retry could ever converge. Same
      // answer as a cloud-only volume: download it first, nothing renamed.
      const localRows = await Promise.all(volumes.map((v) => db.volumes.get(v.volumeUuid)));
      const strandedTitles = volumes
        .filter((_, index) => {
          const row = localRows[index];
          if (!row || !isMetadataOnly(row)) return false;
          // Image-only volumes have no sidecar to regenerate — they move fine.
          if (!row.mokuro_version?.trim()) return false;
          return ownFiles[index]?.files.some((file) => isMokuroSidecarPath(file.path)) ?? false;
        })
        .map((volume) => volume.volumeTitle);
      if (strandedTitles.length > 0) {
        const shown =
          strandedTitles.slice(0, 3).join(', ') + (strandedTitles.length > 3 ? ', …' : '');
        throw new ProviderError(
          `Series not renamed: ${strandedTitles.length} volume(s) in this series are not on ` +
            `this device (${shown}), so their text data cannot be rewritten with the new name. ` +
            `Download them first, then rename the series.`,
          provider.type,
          'CLOUD_ONLY_VOLUMES'
        );
      }

      const result: SeriesRenameResult = { changed: 0, renamedVolumeUuids: [], failures: [] };
      for (const { volumeUuid, volumeTitle } of volumes) {
        try {
          result.changed += await this.renameVolumeFiles(
            provider,
            oldFolderTitle,
            volumeTitle,
            newSeriesTitle,
            volumeTitle,
            volumeUuid,
            options
          );
          result.renamedVolumeUuids.push(volumeUuid);
        } catch (error) {
          console.error(`Cloud rename failed for volume '${volumeTitle}':`, error);
          result.failures.push({ volumeUuid, volumeTitle, error });
        }
      }

      // The series sidecar follows the volumes, once, after the fan-out: it
      // describes the folder, not any single volume.
      if (result.renamedVolumeUuids.length > 0) {
        await this.moveSeriesFileAfterRename(oldFolderTitle, newSeriesTitle);
      }

      // ONE prune attempt after the whole fan-out (not per volume): the
      // provider server-checks emptiness, so this is safe even when some
      // volumes failed and their files still occupy the old directory.
      if (result.renamedVolumeUuids.length > 0) {
        await this.pruneSeriesDirectoryIfEmpty(provider, oldFolderTitle);
        // The moved series.json still says "series_title": old name inside it,
        // and the catalog still lists the old folder. Rewrite both.
        await this.scheduleMetadataMaintenance([oldFolderTitle, newSeriesTitle]);
      }

      return result;
    }

    // Legacy path (no volume list, e.g. an image-only series): no .mokuro to
    // regenerate, so a provider-optimized bulk folder move is correct.
    const renamedFiles = await provider.renameFolder(oldFolderTitle, newSeriesTitle);

    // A folder move carries `series.json` along with everything else — only the
    // cached index, which is keyed by series title, has to follow. Keyed off the
    // FOLDER, which is the key every writer here cached it under.
    try {
      await moveSeriesIndexKey(oldFolderTitle, newSeriesTitle);
      await moveCatalogIndexKey(oldFolderTitle, newSeriesTitle);
    } catch (error) {
      console.warn(`Failed to move the cached series index to '${newSeriesTitle}':`, error);
    }
    // The carried series.json still names the old series inside it, and the
    // catalog still lists the old folder. Rewrite both.
    await this.scheduleMetadataMaintenance([oldFolderTitle, newSeriesTitle]);

    const cache = cacheManager.getCache(provider.type);
    if (cache?.removeById && cache?.add) {
      for (const file of existingFiles) {
        cache.removeById(file.fileId);
      }
      for (const file of renamedFiles) {
        // `renameFolder` already sets `modifiedTimeProvisional` correctly
        // per-provider (true when it fabricated the mtime, absent/false when
        // the server reported one back) — absent just isn't a `boolean`
        // structurally, so make the "absent means false" reading explicit.
        cache.add(file.path, {
          ...file,
          modifiedTimeProvisional: file.modifiedTimeProvisional ?? false
        });
      }
    }

    return { changed: renamedFiles.length, renamedVolumeUuids: [], failures: [] };
  }

  /**
   * The `<Series>/series.json` entry of a series folder's cached listing, if any.
   * The NEWEST one when several are cached: providers whose overwrite is really
   * "delete + upload" (MEGA) mint a new file id, so the previous entry can
   * linger in the cache until the next full fetch.
   */
  private getCloudSeriesFile(seriesTitle: string): CloudFileMetadata | undefined {
    const candidates = this.filesInFolder(seriesTitle).filter((file) =>
      isSeriesFilePath(file.path)
    );
    return candidates.reduce<CloudFileMetadata | undefined>(
      (newest, file) =>
        !newest || (file.modifiedTime ?? '') > (newest.modifiedTime ?? '') ? file : newest,
      undefined
    );
  }

  /**
   * Download + validate a cloud `series.json`. Returns `undefined` for junk
   * content. `entryCollapse` reports that the RAW bytes carried doubled
   * entries the parse healed away — the callers persist it as
   * `SeriesIndexRecord.raw_entry_collapse` so the heal seam can schedule the
   * overwrite that repairs the published file (see that field's doc).
   */
  private async readCloudSeriesFile(
    file: CloudFileMetadata
  ): Promise<{ file: SeriesFile; entryCollapse: boolean } | undefined> {
    const blob = await this.downloadFile(file);
    try {
      const report = parseSeriesFileWithReport(JSON.parse(await blob.text()));
      if (!report.file) return undefined;
      return { file: report.file, entryCollapse: report.entryCollapse };
    } catch {
      // Not JSON at all (hand-edited, truncated upload). Same outcome as a file
      // that fails validation: it carries no usable state, so it gets replaced.
      return undefined;
    }
  }

  /**
   * The index copy to merge on top of: the cached one, unless the cloud listing
   * shows a different (size, modifiedTime) — then another device wrote it after
   * our last fetch and we re-read it first, so the union keeps that device's
   * volumes and its facts still get to win the newest-wins comparison.
   *
   * Throws when the re-read fails: writing on top of a copy we could not read
   * would silently clobber it.
   *
   * There is no way to switch the re-read off, and deliberately so: the stamp
   * check above already makes it free for every write of our own (our upload
   * stamped the cache with exactly what the listing shows), so the only time it
   * costs a GET is when ANOTHER device wrote the file — the one case where
   * skipping it would publish our stale copy over theirs. An earlier draft let
   * the mid-run per-volume write pass `skipRemoteRefresh` for a "zero network
   * reads" guarantee; it saved nothing on the paths it was aimed at and lost
   * exactly the writes it needed to keep.
   */
  private async resolveExistingSeriesFile(
    seriesKey: string,
    seriesTitle: string,
    providerType: ProviderType
  ): Promise<SeriesFile | undefined> {
    const cached = await getSeriesIndex(seriesKey);
    const cloudFile = this.getCloudSeriesFile(seriesTitle);
    if (!cloudFile) return cached?.file;

    const stamp = { size: cloudFile.size ?? 0, modifiedTime: cloudFile.modifiedTime ?? '' };
    if (!indexNeedsRefresh(cached, stamp, providerType)) return cached?.file;

    const fresh = await this.readCloudSeriesFile(cloudFile);
    if (!fresh) {
      // The cloud copy is junk (hand-edited, truncated, a proxy error page), so
      // this write replaces it — but the volumes another device published are
      // still known from the last good fetch. Merging on top of the CACHED copy
      // keeps them; starting from nothing would quietly delete them from the
      // index for everyone.
      return cached?.file;
    }
    await putSeriesIndex({
      series_key: seriesKey,
      series_title: seriesTitle,
      file: fresh.file,
      source: {
        provider: providerType,
        path: normalizeCloudPath(cloudFile.path),
        size: stamp.size,
        modifiedTime: stamp.modifiedTime
      },
      fetched_at: new Date().toISOString(),
      ...(fresh.entryCollapse ? { raw_entry_collapse: true } : {})
    });
    return fresh.file;
  }

  /**
   * The series record for a title that may be a cloud FOLDER name.
   *
   * The exact key first — `series_metadata` is keyed by `normalizeSeriesKey`, so
   * that already absorbs case and whitespace and is the answer for every
   * ordinary call, at one primary-key `get`. Only when it misses does this fall
   * back to the folded lookup, because the one difference the key cannot absorb
   * is the unicode form: a folder that came back decomposed from the filesystem,
   * or a record written from a decomposed title. That fallback is an index read
   * on `folded_key`, not the whole-table scan it used to be — this runs once per
   * downloaded series.
   *
   * Without the fallback `writeSeriesFile` publishes an index full of volumes
   * (its rows filter DOES fold) and empty of facts — a file that unlinks the
   * series for every device that reads it, while `catalog.json`, which folds its
   * own lookup, publishes the same series linked.
   */
  private async resolveSeriesMetadata(seriesTitle: string): Promise<SeriesMetadata | undefined> {
    const exact = await getSeriesMetadataForTitle(seriesTitle);
    if (exact) return exact;

    let best: SeriesMetadata | undefined;
    for (const meta of await getSeriesMetadataByFoldedTitle(seriesTitle)) {
      best = pickSeriesMetadata(best, meta);
    }
    return best;
  }

  /** Volume titles the cloud listing shows as `.cbz` archives DIRECTLY in a series folder. */
  private cloudVolumeTitles(seriesTitle: string): Set<string> {
    const titles = new Set<string>();
    for (const file of this.filesInFolder(seriesTitle)) {
      const path = normalizeCloudPath(file.path);
      const stem = cbzStemOf(path.split('/').pop() ?? '');
      if (stem !== null) titles.add(stem);
    }
    return titles;
  }

  /**
   * The folder name the CLOUD spells this series with.
   *
   * Every cache accessor keys the folder exactly (`path.startsWith(title + '/')`),
   * which is right — two folders that differ in case really are two folders on a
   * case-sensitive backend — but it cannot see through unicode form. A folder
   * that came back decomposed from the filesystem is reached by the reconcile
   * pass (which uses the listing's own spelling) and missed by every later
   * trigger, which carries the local composed title: the gate finds no archive,
   * the write is skipped, and the folder's facts never move again.
   *
   * Exact match first, and the answer is always the LISTING's spelling — the
   * folder name is the path a write goes to, and is never derived. Unresolvable
   * (a series the cloud does not hold) returns the title unchanged, so the gates
   * downstream skip exactly as they did before. Both halves read the memoised
   * {@link listingFolderIndex}: this runs once per volume in a backup enqueue.
   */
  resolveCloudFolderTitle(seriesTitle: string): string {
    const index = this.listingFolderIndex();
    // `getBySeries(t)` is non-empty exactly when a listed path starts `t/`, i.e.
    // has `t` as its first segment — unless `t` itself holds a `/`.
    const exact = seriesTitle.includes('/')
      ? this.getCloudVolumesBySeries(seriesTitle).length > 0
      : index.firstSegments.has(seriesTitle);
    if (exact) return seriesTitle;

    const key = normalizeVolumeTitleKey(seriesTitle);
    if (!key) return seriesTitle;
    const folders = index.foldedFolders.get(key) ?? [];
    return [...folders].sort(nearestNameFirst(seriesTitle))[0] ?? seriesTitle;
  }

  /**
   * Is the listed folder `folderTitle` the one the volumes of `seriesTitle` are
   * backed up to ({@link resolveCloudFolderTitle})? A store can list two folders
   * of one fold (`STRASSE` and `Straße`), each with its own OCR and layers for a
   * `Vol 1`: a row takes them from its own folder only, or every pass would put in
   * those of the folder it looked at last. A title no listed folder resolves for
   * is taken as it is. `keyOf`: what a caller tells folders apart by, when that is
   * not their name.
   */
  isFolderOf(
    seriesTitle: string,
    folderTitle: string,
    keyOf: (title: string) => string = (title) => title
  ): boolean {
    const own = this.resolveCloudFolderTitle(seriesTitle);
    return keyOf(own) === keyOf(folderTitle) || this.getCloudVolumesBySeries(own).length === 0;
  }

  /**
   * The volume title the cloud spells this volume's files with, in the folder
   * `folderTitle` (the listing's spelling, `resolveCloudFolderTitle`): the
   * title itself when nothing listed there folds like it, else the listed
   * spelling of its archive, primary sidecar or cover (R1, R6: an archive
   * first). A backup writes the volume's files under it, so a folder holding
   * `VOL 1.mokuro` gets `VOL 1.cbz` beside it, never a second spelling `Vol 1.*`
   * (sidecar names rule 2, R9).
   */
  resolveCloudVolumeTitle(folderTitle: string, volumeTitle: string): string {
    const folded = foldName(volumeTitle);
    const archives: string[] = [];
    const others: string[] = [];
    for (const file of this.getCloudVolumesBySeries(folderTitle)) {
      const path = normalizeCloudPath(file.path);
      const name = path.slice(path.lastIndexOf('/') + 1);
      if (path.slice(0, path.lastIndexOf('/')) !== normalizeCloudPath(folderTitle)) continue;
      const cut = stripFoldedSuffix(name, MANAGED_SUFFIXES);
      if (!cut || cut.fold !== folded) continue;
      (cut.suffix === '.cbz' ? archives : others).push(cut.raw);
    }
    const [nearest] = (archives.length > 0 ? archives : others).sort(nearestNameFirst(volumeTitle));
    return nearest ?? volumeTitle;
  }

  /** The {@link listingFolderIndex} of the cache revision it was built from. */
  private folderIndex: ListingFolderIndex | null = null;

  /**
   * The folder-level facts the folded lookups need, derived in ONE pass over
   * the listing and memoised on the active cache's revision (`cacheManager.
   * revision()`, replaced by every add/remove/install — never stale by a
   * coalesced emission). Without it, every `existsInCloud` miss and every
   * backup enqueue split every listed path: ~7 s for 1,000 volumes against a
   * 10k-file listing, on the main thread, inside a click handler.
   */
  private listingFolderIndex(): ListingFolderIndex {
    const revision = cacheManager.revision();
    if (revision !== null && this.folderIndex?.revision === revision) return this.folderIndex;

    const firstSegments = new Set<string>();
    const foldedFolders = new Map<string, string[]>();
    const foldedArchives = new Map<string, CloudFileMetadata[]>();
    for (const file of this.getAllCloudVolumes()) {
      const slash = file.path.indexOf('/');
      if (slash >= 0) firstSegments.add(file.path.slice(0, slash));

      const path = normalizeCloudPath(file.path);
      const parts = path.split('/');
      if (parts.length < 2 || !parts[0]) continue;
      const folderKey = normalizeVolumeTitleKey(parts[0]);
      // Every folder the listing shows a file in DIRECTLY — archives, sidecars,
      // covers alike. Wider than `cloudSeriesTitles` (which wants a `.cbz`)
      // because the callers of `resolveCloudFolderTitle` include the clean-up
      // paths: a folder whose last archive was just deleted still has a
      // `series.json` to retire, and it has to be findable by the title the
      // caller holds. Every gate downstream still asks for archives
      // separately, so this cannot make a write happen for an empty folder.
      if (parts.length === 2) {
        const folders = foldedFolders.get(folderKey);
        if (!folders) foldedFolders.set(folderKey, [parts[0]]);
        else if (!folders.includes(parts[0])) folders.push(parts[0]);
      }
      if (parts.length === 2 && isCbzFile(parts[1])) {
        const name = stripManagedFileExtension(parts[1]);
        const archiveKey = `${folderKey}\n${normalizeVolumeTitleKey(name)}`;
        const archives = foldedArchives.get(archiveKey);
        if (archives) archives.push(file);
        else foldedArchives.set(archiveKey, [file]);
      }
    }
    // Two folders CAN fold alike ("One Piece" beside "ONE  PIECE" on a
    // case-sensitive backend). Neither is more correct, but the pick must be
    // stable across listings — alternating would publish half an index to each —
    // so it is ordered, not first-seen.
    // Code-point order (R6): the pick among them is `nearestNameFirst`'s.
    for (const folders of foldedFolders.values()) folders.sort(compareCodePoints);

    this.folderIndex = { revision, firstSegments, foldedFolders, foldedArchives };
    return this.folderIndex;
  }

  /**
   * Volume titles the cloud listing shows as `.cbz` archives in a series folder,
   * found by {@link resolveCloudFolderTitle} so a caller holding the local
   * spelling of a decomposed folder still sees them.
   */
  cloudVolumeTitlesFor(seriesTitle: string): Set<string> {
    return this.cloudVolumeTitles(this.resolveCloudFolderTitle(seriesTitle));
  }

  /**
   * Re-read ONE series' `series.json`, event-driven.
   *
   * The listing-wide pass (`series-index-sync.ts`) is a background warm-up that
   * may be minutes behind; opening a series must not wait for it. Same gate
   * though — size/mtime against the cached record — so re-opening a series
   * costs nothing, and same best-effort contract: never rejects, and returns the
   * freshest copy this device has (the cached one when the cloud has not moved,
   * `undefined` when there is no readable file at all).
   */
  async refreshSeriesIndexForSeries(seriesTitle: string): Promise<SeriesFile | undefined> {
    const seriesKey = normalizeSeriesKey(seriesTitle);
    if (!seriesKey) return undefined;

    // Every read is inside the try, including the cache lookup: this is called
    // from a view's load path and its contract is that it never rejects.
    let cached: SeriesIndexRecord | undefined;
    try {
      // The caller opens the series by its LOCAL title; everything below —
      // the archive gate, the sidecar, the cache record and the facts it
      // applies — belongs to the folder the cloud actually spells (see
      // `resolveCloudFolderTitle`). Resolving once and using it throughout is
      // what keeps ONE cached record per folder: keying the record with the
      // local spelling while the listing-driven pass keys it with the folder's
      // leaves two records for one file, each re-downloading it in turn.
      const folderTitle = this.resolveCloudFolderTitle(seriesTitle);
      const folderKey = normalizeSeriesKey(folderTitle) || seriesKey;
      cached = await getSeriesIndex(folderKey);

      const provider = this.getActiveProvider();
      if (!provider) return cached?.file;

      // Same contract as the listing-wide pass (`series-index-sync.ts`): the
      // index belongs to a folder of volumes. An orphan sidecar left behind by
      // a deleted series must not seed a cache record or a series_metadata row
      // — and bailing before the stamp check also stops it being re-downloaded
      // on every single open, since nothing would ever cache its stamp.
      if (this.cloudVolumeTitles(folderTitle).size === 0) return cached?.file;

      const cloudFile = this.getCloudSeriesFile(folderTitle);
      if (!cloudFile) return cached?.file;

      const stamp = { size: cloudFile.size ?? 0, modifiedTime: cloudFile.modifiedTime ?? '' };
      if (!indexNeedsRefresh(cached, stamp, provider.type)) return cached?.file;

      const fresh = await this.readCloudSeriesFile(cloudFile);
      if (!fresh) return cached?.file;

      await putSeriesIndex({
        series_key: folderKey,
        series_title: folderTitle,
        file: fresh.file,
        source: {
          provider: provider.type,
          path: normalizeCloudPath(cloudFile.path),
          size: stamp.size,
          modifiedTime: stamp.modifiedTime
        },
        fetched_at: new Date().toISOString(),
        ...(fresh.entryCollapse ? { raw_entry_collapse: true } : {})
      });
      // Facts only, strictly-newer only, never a write trigger. The shelf
      // alignment is not applied to the record — the `series_index` row cached
      // just above is what carries it, joined at display time
      // (`getSpineOffsets`), so it stays the publishing device's value.
      await upsertFromSeriesFile(folderTitle, fresh.file);
      return fresh.file;
    } catch (error) {
      console.debug(`Could not refresh series.json for '${seriesTitle}':`, error);
      return cached?.file;
    }
  }

  /**
   * Bring ONE series folder's listing current, then its `series.json`: the
   * scoped pull after a Bunko finished OCR for volumes of that series (queue
   * file v2, §8.6). Never a whole-account listing:
   *
   * 1. Google Drive with a usable change feed reads the feed (one
   *    `changes.list` when nothing else moved). Otherwise the folder is
   *    listed on its own (`listFolder`: OneDrive, WebDAV and a Local Folder
   *    walk that folder; MEGA filters the tree it holds, no request) and
   *    ONLY the cached entries under `<folder>/` are replaced
   *    (`replaceFolderEntries`). The listing-wide `series.json` pass is never
   *    handed this partial view: it deletes the cached index of every folder
   *    missing from its map.
   * 2. `refreshSeriesIndexForSeries` re-reads `series.json` if its stamp moved.
   *
   * Null when nothing could be listed: no provider, no first listing yet (it
   * is coming, and it runs the same passes), or a provider without a scoped
   * listing. Otherwise the folder as the listing spells it, its files now,
   * and the paths under it that are new or changed since before the pull.
   * Rejects when the provider's listing does.
   */
  async refreshSeriesFolder(seriesTitle: string): Promise<{
    providerType: ProviderType;
    folder: string;
    files: CloudFileMetadata[];
    changed: string[];
  } | null> {
    const provider = this.getActiveProvider();
    if (!provider) return null;
    const cache = cacheManager.getCache(provider.type);
    if (!cache?.isLoaded()) return null;
    const folder = this.resolveCloudFolderTitle(seriesTitle);
    if (!folder) return null;
    const stampOf = (f: CloudFileMetadata) =>
      `${f.fileId}\u0000${f.size ?? ''}\u0000${f.modifiedTime ?? ''}`;
    const before = new Map<string, Set<string>>();
    for (const f of this.getCloudVolumesBySeries(folder)) {
      const stamps = before.get(f.path) ?? new Set<string>();
      stamps.add(stampOf(f));
      before.set(f.path, stamps);
    }

    if (cache.refreshFromChanges && cache.changeFeedUsable?.()) {
      await cache.refreshFromChanges();
    } else if (provider.listFolder && cache.replaceFolderEntries) {
      const list = provider.listFolder.bind(provider);
      if (!(await cache.replaceFolderEntries(folder, () => list(folder)))) return null;
    } else {
      return null;
    }
    // The account went away while it listed: nothing of it is ours to read.
    if (this.getActiveProvider() !== provider) return null;

    const files = this.getCloudVolumesBySeries(folder);
    const changed = files.filter((f) => !before.get(f.path)?.has(stampOf(f))).map((f) => f.path);
    await this.refreshSeriesIndexForSeries(folder);
    return { providerType: provider.type, folder, files, changed };
  }

  /**
   * Everything a `series.json` build needs besides the copy to merge on top
   * of, assembled the ONE way: the folded local rows, the series facts, the
   * folder as the LISTING spells it, the archive gate, and the current
   * listing's sidecar stamps.
   *
   * Shared by `writeSeriesFile` and `previewSeriesFileBuild` BY DESIGN, not
   * convenience: the heal seam (`series-backfill.ts`) compares a preview
   * build against the published copy to decide whether an overwrite is worth
   * scheduling, and the scheduled write then rebuilds through this same
   * assembly. If the two assemblies could drift, the heal predicate could
   * keep finding a "difference" the write never publishes — a write per
   * reconcile pass, forever. One assembly makes that structurally impossible.
   *
   * `undefined` = the write-side gates failed: the provider's listing cache
   * is not fully loaded (see the comment inline — pruning against a partial
   * listing deletes other devices' volumes), or the folder has no `.cbz` at
   * all (an index never describes an empty folder).
   */
  private async assembleSeriesBuildInputs(
    provider: SyncProvider,
    seriesTitle: string,
    localSeriesTitle: string | undefined,
    /**
     * How the local rows are read. `'scan'` (the write path) keeps
     * `writeSeriesFile`'s long-standing whole-table read; `'indexed'` (the
     * heal preview) answers off the `series_title` index instead —
     * `volumesForFoldedSeriesTitle`, the same read `runBackfill` and
     * `hasBackedUpVolume` use — because the preview runs once per
     * sidecar-bearing folder per reconcile pass, and a full table scan at
     * that frequency is exactly the per-series always-scan cost the
     * write-slot fix removed. Both sources feed the ONE filter below, so
     * they cannot disagree about which rows count.
     */
    rowSource: 'scan' | 'indexed'
  ): Promise<
    | {
        folderTitle: string;
        folderKey: string;
        meta: SeriesMetadata | undefined;
        localVolumes: VolumeMetadata[];
        cloudTitles: Set<string>;
        cloudSidecarStamps: Map<string, CloudSidecarStamp>;
      }
    | undefined
  > {
    // Folded with `normalizeVolumeTitleKey`, not the plain series key: this
    // matches a cloud FOLDER name against titles stored in IndexedDB, and a
    // folder that made the round trip through a filesystem can come back
    // decomposed (NFD) while the rows stay composed. Byte-wise the filter then
    // matches nothing and the index is published with no volumes at all.
    const localKey = normalizeVolumeTitleKey(localSeriesTitle ?? seriesTitle);
    const rows =
      rowSource === 'scan'
        ? ((await db.volumes.toArray()) as VolumeMetadata[])
        : await volumesForFoldedSeriesTitle(
            localSeriesTitle ?? seriesTitle,
            normalizeVolumeTitleKey
          );
    const localVolumes = rows.filter(
      (volume) => normalizeVolumeTitleKey(volume.series_title) === localKey && !volume.isPlaceholder
    );

    // Same reason as `localSeriesTitle` above: mid-rename the series_metadata
    // record is still filed under the old title, and dropping its facts here
    // would publish a file that unlinks the series everywhere else.
    const meta =
      (await this.resolveSeriesMetadata(seriesTitle)) ??
      (localSeriesTitle ? await this.resolveSeriesMetadata(localSeriesTitle) : undefined);

    // Both gates below need a COMPLETE listing, and only the cache knows it has
    // one: `uploadFile` adds every upload to it, so mid-`fetchAll()` the folder
    // lists this device's own uploads and nothing else — non-empty, and pruning
    // `buildSeriesFile` against it drops the volumes every other device
    // published. Callers prime the listing before writing, but priming is not
    // the same as finished.
    const cache = cacheManager.getCache(provider.type);
    if (!cache?.isLoaded()) return undefined;

    // From here on the CLOUD's spelling of the folder, and the key that goes
    // with it: the file is written into that folder, and its cached record must
    // be the one the listing-driven refresh reads back.
    const folderTitle = this.resolveCloudFolderTitle(seriesTitle);
    const folderKey = normalizeSeriesKey(folderTitle) || normalizeSeriesKey(seriesTitle);

    // The index describes a folder of volumes: with no `.cbz` in it there is
    // nothing to index, and writing would create `<Series>/series.json` (and
    // the folder itself) for a series the cloud does not hold — a local-only
    // series, or one whose volumes have all been deleted.
    const cloudTitles = this.cloudVolumeTitles(folderTitle);
    if (cloudTitles.size === 0) return undefined;

    // Cheap: the folder's listing is already fetched (the `cache?.isLoaded()`
    // gate above), so this is a local grouping pass, not a network call. Built
    // on every write, not just a backfill-triggered one — an ordinary install
    // or fact edit is exactly where an INSTALLED row picks up its own
    // `mokuro_size`/`cover_size` stamps (see `buildSeriesFile`).
    const cloudSidecarStamps = buildCloudSidecarStamps(
      this.getCloudVolumesBySeries(folderTitle),
      folderTitle
    );

    return { folderTitle, folderKey, meta, localVolumes, cloudTitles, cloudSidecarStamps };
  }

  /**
   * What `writeSeriesFile(seriesTitle)` WOULD publish, given `existing` as
   * the copy to merge on top of — built through the same
   * `assembleSeriesBuildInputs` a real write uses, with no network read and
   * no upload.
   *
   * For the heal seam only (`series-backfill.ts`'s
   * `maybeScheduleSeriesHealWrite`), which piggybacks on read cycles that
   * already hold the freshest cached copy of the published file — that is why
   * `existing` is an argument rather than re-resolved here: re-reading it
   * would add a network GET to a pure decision step, and the caller's copy
   * came through the stamp-gated `refreshSeriesIndexForSeries` moments
   * before. `undefined` when there is nothing a write could do: no provider,
   * a read-only provider, or the assembly gates (unloaded cache, archiveless
   * folder) say a write would be `'skipped'` anyway.
   */
  async previewSeriesFileBuild(
    seriesTitle: string,
    existing: SeriesFile | undefined
  ): Promise<{ built: SeriesFile | undefined; cloudTitleKeys: Set<string> } | undefined> {
    const provider = this.getActiveProvider();
    if (!provider) return undefined;
    if (provider.getStatus().isReadOnly) return undefined;
    if (!normalizeSeriesKey(seriesTitle)) return undefined;

    const inputs = await this.assembleSeriesBuildInputs(
      provider,
      seriesTitle,
      undefined,
      'indexed'
    );
    if (!inputs) return undefined;

    const built = buildSeriesFile({
      seriesTitle: inputs.folderTitle,
      meta: inputs.meta,
      localVolumes: inputs.localVolumes,
      existing,
      cloudVolumeTitles: inputs.cloudTitles,
      cloudSidecarStamps: inputs.cloudSidecarStamps,
      cloudProvider: provider.type
    });
    return {
      built,
      cloudTitleKeys: new Set([...inputs.cloudTitles].map(normalizeVolumeTitleKey))
    };
  }

  /**
   * Write `<Series Title>/series.json` — the shareable series facts plus the
   * unauthoritative index of the series' volumes.
   *
   * Merge before write (see `buildSeriesFile`): the copy already in the cloud
   * contributes the volumes of devices that are not this one, and its facts win
   * when they are newer. Local rows rank in three tiers, not two: INSTALLED
   * volumes override their index entry and are exempt from the listing prune;
   * metadata-only rows (including ones materialized from an index) only FILL an
   * entry the file lacks, never overriding and never exempting; placeholders
   * never contribute at all, their uuids and counts being derived.
   *
   * A folder the listing shows no `.cbz` in is `'skipped'`: the index belongs
   * to a folder of volumes, never to an empty one. A cloud copy we cannot read
   * is `'skipped'` too rather than overwritten blind; a failed upload throws to
   * the (background) caller, which logs it — a series.json write must never
   * surface in a reading flow.
   *
   * `options.localSeriesTitle` reads the installed volumes under a DIFFERENT
   * title than the one being written: during a series rename the cloud move
   * gates the local commit, so the DB still holds the old title while the file
   * must already be written under the new one.
   *
   * Everything CLOUD-facing here — the archive gate, the copy to merge on top
   * of, and the upload path itself — goes through the folder name the listing
   * actually shows (`resolveCloudFolderTitle`), because the path IS the folder:
   * writing under the caller's spelling of a decomposed folder would create a
   * second folder next to the real one. Everything LOCAL-facing keeps the
   * caller's title, folded where it has to meet the cloud.
   *
   * The only network READ this method can make is `resolveExistingSeriesFile`'s
   * re-read, and only when the listing shows a copy our cache has not seen (see
   * its doc comment). The `cache?.isLoaded()` and `cloudVolumeTitles` gates
   * below read the provider's already-fetched listing cache, and `uploadFile` at
   * the end is the write itself, not a read.
   */
  async writeSeriesFile(
    seriesTitle: string,
    options?: {
      localSeriesTitle?: string;
      /**
       * Entries a caller built by pulling sidecars straight from the cloud
       * folder for THIS write — see `buildSeriesFile`'s own doc for the rank
       * (above published, below installed). Two producers: `series-
       * backfill.ts`'s own direct call (a whole-series reconcile sweep) and
       * `series-file-sync.ts`'s debounced `performWrite`, which threads
       * through whatever `ScheduleOptions.cloudMeasuredVolumes` a caller
       * scheduled with — `cover-service.ts`'s render-demand bare-placeholder
       * resolution (decision-tree case 3) is that debounced path's own
       * producer. Every OTHER write publishes local state only.
       */
      cloudMeasuredVolumes?: SeriesFileVolume[];
    }
  ): Promise<'written' | 'skipped' | 'read-only'> {
    const provider = this.getActiveProvider();
    if (!provider) return 'skipped';
    if (provider.getStatus().isReadOnly) return 'read-only';

    const seriesKey = normalizeSeriesKey(seriesTitle);
    if (!seriesKey) return 'skipped';

    const inputs = await this.assembleSeriesBuildInputs(
      provider,
      seriesTitle,
      options?.localSeriesTitle,
      'scan'
    );
    if (!inputs) return 'skipped';
    const { folderTitle, folderKey, meta, localVolumes, cloudTitles, cloudSidecarStamps } = inputs;

    let existing: SeriesFile | undefined;
    try {
      existing = await this.resolveExistingSeriesFile(folderKey, folderTitle, provider.type);
    } catch (error) {
      console.warn(`Could not read the cloud series.json for '${folderTitle}':`, error);
      return 'skipped';
    }

    const file = buildSeriesFile({
      seriesTitle: folderTitle,
      meta,
      localVolumes,
      existing,
      cloudVolumeTitles: cloudTitles,
      cloudMeasuredVolumes: options?.cloudMeasuredVolumes,
      cloudSidecarStamps,
      cloudProvider: provider.type
    });
    if (!file) return 'skipped';

    // A server that compiles `series.json` itself (mokuro-bunko) takes a
    // client PUT only as an update REQUEST for the facts and the shelf
    // alignment; it computes counts, stamps and `mokuro_sha256` from the files
    // and ignores the client's. A file that changes neither is no request at
    // all — every unconditional schedule (a placeholder's measurement, a
    // download's recorded hash, a backup's drain, a delete's maintenance)
    // would otherwise PUT one per series, including series this account never
    // uploaded. Such a server also reads an absent `spine_offset` as "keep
    // yours", so a local reset goes up as an explicit 0 (`body`); the cache
    // keeps `file`, where a 0 is never written.
    const serverCompiles = provider.getStatus().serverCompilesMetadata === true;
    const body = serverCompiles ? withServerIndexClears(file, existing, meta) : file;
    if (serverCompiles && !seriesFileCarriesServerRequest(existing, body)) {
      console.debug(
        `[series.json] '${folderTitle}': nothing for the server to take (facts and offsets unchanged)`
      );
      return 'skipped';
    }

    // Plain storage: no content-equality skip here, unlike `writeCatalogFile`
    // (see `maybeScheduleSeriesHealWrite` for the read-side materiality rules
    // that keep identical rewrites from being scheduled in the first place).
    const path = normalizeCloudPath(`${folderTitle}/${SERIES_FILE_NAME}`);
    const blob = new Blob([stringifySeriesFile(body)], { type: 'application/json' });
    await this.uploadFile(path, blob);

    // Stamp the cache with EXACTLY what the file cache now holds for this path
    // (read back rather than re-derived): `indexNeedsRefresh` compares the
    // cached stamp against the listing, so a second `new Date()` here would
    // differ from the entry `uploadFile` just added and make the very next
    // listing re-download our own write. Providers that later report their own
    // modifiedTime still cost at most one extra refresh.
    const uploaded = this.getCloudSeriesFile(folderTitle);
    const now = new Date().toISOString();
    await putSeriesIndex({
      series_key: folderKey,
      series_title: folderTitle,
      file,
      source: {
        provider: provider.type,
        path,
        size: uploaded?.size ?? blob.size,
        modifiedTime: uploaded?.modifiedTime ?? now
      },
      fetched_at: now
    });
    return 'written';
  }

  /** The root `catalog.json` entry of the current listing, if any. */
  private getCloudCatalogFile(): CloudFileMetadata | undefined {
    const candidates = this.getAllCloudVolumes().filter((file) => isCatalogFilePath(file.path));
    return candidates.reduce<CloudFileMetadata | undefined>(
      (newest, file) =>
        !newest || (file.modifiedTime ?? '') > (newest.modifiedTime ?? '') ? file : newest,
      undefined
    );
  }

  /** Every series FOLDER the current listing shows (folder name, never derived). */
  private cloudSeriesTitles(): Set<string> {
    const titles = new Set<string>();
    for (const file of this.getAllCloudVolumes()) {
      const parts = normalizeCloudPath(file.path).split('/');
      if (parts.length !== 2) continue;
      if (!isCbzFile(parts[1])) continue;
      titles.add(parts[0]);
    }
    return titles;
  }

  /**
   * The catalog copy to merge on top of: the cached copy, unless the listing
   * shows a different (size, modifiedTime) — then another device wrote it after
   * our last fetch, so we re-read it first and the union keeps that device's
   * series. Throws when the re-read fails: writing on top of a copy we could not
   * read would silently clobber it.
   *
   * `faithful` says whether the returned copy is known to be what the cloud file
   * holds right now — true for a copy just downloaded, and for a cached copy the
   * listing stamp vouches for. It is false when there is no cloud file at all
   * and when the cloud copy was junk, which is exactly when an identical rebuild
   * must still be published rather than short-circuited as a no-op.
   */
  private async resolveExistingCatalogFile(
    providerType: ProviderType
  ): Promise<{ file: CatalogFile | undefined; faithful: boolean }> {
    const cached = await getCatalogIndex();

    const cloudFile = this.getCloudCatalogFile();
    if (!cloudFile) return { file: cached?.file, faithful: false };

    const stamp = { size: cloudFile.size ?? 0, modifiedTime: cloudFile.modifiedTime ?? '' };
    if (!catalogNeedsRefresh(cached, stamp, providerType))
      return { file: cached?.file, faithful: true };

    const blob = await this.downloadFile(cloudFile);
    let fresh: CatalogFile | undefined;
    try {
      fresh = parseCatalogFile(JSON.parse(await blob.text()));
    } catch {
      fresh = undefined;
    }
    // Junk in the cloud (hand-edited, truncated, a proxy error page): this write
    // replaces it, but the series other devices published are still known from
    // the last good fetch, so merge on top of the CACHE rather than nothing.
    return fresh ? { file: fresh, faithful: true } : { file: cached?.file, faithful: false };
  }

  /**
   * Write the root `catalog.json` — the name/mapping/search data for every
   * series folder the cloud holds.
   *
   * Union-by-key with the copy already in the cloud (newest facts stamp wins per
   * series, `buildCatalogFile`) so a device that only holds part of the library
   * cannot delete the rest, then pruned against the listing so a deleted folder
   * drops out. Never written when the listing is empty: that means "not fetched"
   * as often as "empty cloud", and publishing an empty catalog would blank every
   * other device's view.
   *
   * `'server-compiled'` on a bunko-backed provider: bunko is the sole producer of
   * this file, and a client write would race its regeneration.
   */
  async writeCatalogFile(): Promise<'written' | 'skipped' | 'read-only' | 'server-compiled'> {
    const provider = this.getActiveProvider();
    if (!provider) return 'skipped';
    const status = provider.getStatus();
    if (status.serverCompilesMetadata) return 'server-compiled';
    if (status.isReadOnly) return 'read-only';

    // The prune below is only sound against a COMPLETE listing, and a non-empty
    // one is no proof of that: `uploadFile` adds every upload to the cache, so a
    // backup running before `fetchAll()` finishes leaves a listing holding this
    // device's own uploads and nothing else. Publishing then prunes every series
    // this device has not seen out of the catalog — the whole library blanked
    // for everyone else. Only the cache itself knows it has been filled.
    const cache = cacheManager.getCache(provider.type);
    if (!cache?.isLoaded()) return 'skipped';

    const cloudTitles = this.cloudSeriesTitles();
    if (cloudTitles.size === 0) return 'skipped';

    let existing: CatalogFile | undefined;
    let faithful = false;
    try {
      ({ file: existing, faithful } = await this.resolveExistingCatalogFile(provider.type));
    } catch (error) {
      console.debug('Could not read the cloud catalog.json:', error);
      return 'skipped';
    }

    // Re-keyed with `normalizeVolumeTitleKey` on BOTH sides: `cloudTitles` are
    // folder names off a filesystem and can be decomposed (NFD) while the
    // records are keyed off the composed local title. A byte-wise lookup misses
    // and the series is published as a factless epoch entry — its links dropped
    // for every device that reads the catalog.
    // Read through the `folded_key` index for exactly the folders being
    // published, not the whole table: a library with series the cloud does not
    // hold never deserializes their records at all. `folded_key` is the stored
    // fold of `series_title`, so re-folding the row here would only be a chance
    // to disagree with the index that found it.
    const metaByFoldedKey = new Map(
      (await getSeriesMetadataByFoldedTitles(cloudTitles)).map((meta) => [meta.folded_key, meta])
    );
    const entries = [...cloudTitles].map((title) =>
      catalogEntryFromMeta(title, metaByFoldedKey.get(normalizeVolumeTitleKey(title)))
    );

    const file = buildCatalogFile({ entries, existing, cloudSeriesTitles: cloudTitles });
    if (!file) return 'skipped';

    // Nothing to say that the cloud copy does not already say. Publishing anyway
    // would change only the build stamp — new bytes, new mtime — and that flips
    // `catalogNeedsRefresh` on every other device, making them all re-download a
    // file that did not change. Only sound when the copy we compared against is
    // known to be the cloud's current content.
    if (faithful && catalogSeriesEqual(file.series, existing?.series)) {
      // Still stamp the cache. The content is known-good — freshly downloaded,
      // or a cached copy the listing stamp vouches for — and without the stamp
      // `catalogNeedsRefresh` stays true forever, so every later write would
      // re-download catalog.json just to reach this same conclusion.
      await this.stampCatalogCache(provider.type, file);
      return 'skipped';
    }

    const blob = new Blob([stringifyCatalogFile(file)], { type: 'application/json' });
    await this.uploadFile(CATALOG_FILE_NAME, blob);
    await this.stampCatalogCache(provider.type, file, blob.size);
    return 'written';
  }

  /**
   * Point the `catalog_index` cache at what the cloud's `catalog.json` holds
   * right now: `file`, stamped with the listing entry for that path.
   *
   * The stamp is read back from the file cache rather than re-derived, same
   * reason as `writeSeriesFile`: a second `new Date()` would differ from the
   * entry `uploadFile` just added and make the very next listing re-download our
   * own write. `fallbackSize` covers a provider whose cache has no entry yet.
   */
  private async stampCatalogCache(
    providerType: ProviderType,
    file: CatalogFile,
    fallbackSize = 0
  ): Promise<void> {
    const cloudFile = this.getCloudCatalogFile();
    const now = new Date().toISOString();
    const source = {
      provider: providerType,
      path: CATALOG_FILE_NAME,
      size: cloudFile?.size ?? fallbackSize,
      modifiedTime: cloudFile?.modifiedTime ?? now
    };
    // Same accessor the read half uses, so the cache has exactly one writer shape.
    await putCatalogIndex({ file, source, fetched_at: now });
  }

  /**
   * Carry a series' `series.json` to a renamed folder: write it at the new
   * title (merging whatever the old cached/cloud copy held) and drop the stale
   * file. `oldFolderTitle` is the folder as the cloud spells it, not looked up
   * again: emptied, it would fold on to another one and retire that one's file.
   * Best-effort — the volumes are already renamed at this point, and the index
   * is a rebuildable convenience.
   */
  private async moveSeriesFileAfterRename(
    oldFolderTitle: string,
    newSeriesTitle: string
  ): Promise<void> {
    const staleFile = this.getCloudSeriesFile(oldFolderTitle);
    try {
      // Move the cache first so the write below merges the OLD index instead of
      // starting from an empty one.
      await moveSeriesIndexKey(oldFolderTitle, newSeriesTitle);
      // Its own guard: the catalog cache is a disposable download cache, and an
      // abort while moving its key must not skip the series.json carry-over
      // below — the only step here that touches the cloud.
      try {
        await moveCatalogIndexKey(oldFolderTitle, newSeriesTitle);
      } catch (error) {
        console.debug(`Could not move the cached catalog entry to '${newSeriesTitle}':`, error);
      }
      const outcome = await this.writeSeriesFile(newSeriesTitle, {
        localSeriesTitle: oldFolderTitle
      });
      // Retire the old file once the new one exists — or when the old folder
      // holds no archive any more (a stale sidecar with nothing to index). A
      // skipped write while the old folder still lists archives means the
      // moved files have not surfaced under the new title yet; keeping the old
      // index beats leaving the series with none until the next backup. A
      // server that compiles `series.json` refuses the DELETE and retires the
      // old folder's copy itself (see `cleanupSeriesFileIfFolderEmptied`).
      if (this.getActiveProvider()?.getStatus().serverCompilesMetadata === true) return;
      const oldFolderStillHasArchive = this.getCloudVolumesBySeries(oldFolderTitle).some((file) =>
        isCbzFile(normalizeCloudPath(file.path))
      );
      // Another spelling of the title resolves to the SAME folder: the file
      // there is the one just written, not a stale one.
      const movedFolder = this.resolveCloudFolderTitle(newSeriesTitle) !== oldFolderTitle;
      if (movedFolder && staleFile && (outcome === 'written' || !oldFolderStillHasArchive)) {
        await this.deleteFileIdempotent(staleFile);
      }
    } catch (error) {
      console.warn(`Failed to move series.json to '${newSeriesTitle}':`, error);
    }
  }

  /**
   * Delete an entire series folder (all volumes in the series)
   */
  async deleteSeriesFolder(seriesTitle: string): Promise<{ succeeded: number; failed: number }> {
    // The folder as the CLOUD spells it: the files to delete live under that
    // name, and both cached records were written under its key.
    const folderTitle = this.resolveCloudFolderTitle(seriesTitle);
    const result = await this.deleteSeriesFolderFiles(folderTitle);
    // The cached index describes a folder that no longer exists. Dropping it is
    // safe either way: it is a download cache, re-fetched if the folder returns.
    try {
      await deleteSeriesIndex(normalizeSeriesKey(folderTitle));
    } catch (error) {
      console.warn(`Failed to drop the cached series index for '${folderTitle}':`, error);
    }
    try {
      await dropCatalogEntries([normalizeSeriesKey(folderTitle)]);
    } catch (error) {
      console.debug(`Could not drop the cached catalog entry for '${folderTitle}':`, error);
    }
    // The cloud catalog still lists the deleted series (client-produced
    // backends); the series write self-gates to nothing for a gone folder.
    await this.scheduleMetadataMaintenance([]);
    return result;
  }

  private async deleteSeriesFolderFiles(
    seriesTitle: string
  ): Promise<{ succeeded: number; failed: number }> {
    const provider = this.getActiveProvider();
    if (!provider) {
      throw new Error('No cloud provider authenticated');
    }

    // Get all volumes for this series from the current provider
    const seriesVolumes = this.getCloudVolumesBySeries(seriesTitle);

    if (seriesVolumes.length === 0) {
      return { succeeded: 0, failed: 0 };
    }

    const archives: CloudFileMetadata[] = [];
    const nonArchivesByBase = new Map<string, CloudFileMetadata[]>();
    // Keyed by the base's fold (R1): `VOL 1.mokuro` goes with `Vol 1.cbz`.
    for (const file of seriesVolumes) {
      if (isCbzFile(file.path)) {
        archives.push(file);
        continue;
      }
      const base = managedBaseFold(file.path);
      const existing = nonArchivesByBase.get(base);
      if (existing) {
        existing.push(file);
      } else {
        nonArchivesByBase.set(base, [file]);
      }
    }

    const orderedSeriesVolumes: CloudFileMetadata[] = [];
    for (const archive of archives) {
      orderedSeriesVolumes.push(archive);
      const base = managedBaseFold(archive.path);
      const related = nonArchivesByBase.get(base);
      if (related && related.length > 0) {
        orderedSeriesVolumes.push(...related);
        nonArchivesByBase.delete(base);
      }
    }
    for (const leftovers of nonArchivesByBase.values()) {
      orderedSeriesVolumes.push(...leftovers);
    }

    // The counts are VOLUMES, not files: a volume is its archive, and its
    // `.mokuro`, layer files (`<stem>.<layer>.mokuro`) and thumbnail belong to
    // it. Files no archive claims (`series.json`) are not volumes.
    const archiveBases = archives.map((archive) => managedBaseFold(archive.path));
    const volumeOf = (file: CloudFileMetadata): string | null => {
      const base = managedBaseFold(file.path);
      let owner: string | null = null;
      for (const archiveBase of archiveBases) {
        if (base === archiveBase) return archiveBase;
        if (base.startsWith(`${archiveBase}.`) && archiveBase.length > (owner?.length ?? -1)) {
          owner = archiveBase;
        }
      }
      return owner;
    };

    // Helper to delete files individually
    const deleteFilesIndividually = async (): Promise<{ succeeded: number; failed: number }> => {
      const failedVolumes = new Set<string>();

      for (const volume of orderedSeriesVolumes) {
        try {
          await this.deleteFile(volume);
        } catch (error) {
          console.error(`Failed to delete ${volume.path}:`, error);
          const owner = volumeOf(volume);
          if (owner !== null) failedVolumes.add(owner);
        }
      }

      return { succeeded: archiveBases.length - failedVolumes.size, failed: failedVolumes.size };
    };

    // Check if provider has a deleteSeriesFolder method
    if (provider.deleteSeriesFolder) {
      try {
        await provider.deleteSeriesFolder(seriesTitle);

        // Remove all volumes from cache
        const cache = cacheManager.getCache(provider.type);
        if (cache && cache.removeById) {
          for (const volume of orderedSeriesVolumes) {
            cache.removeById(volume.fileId);
          }
        }

        return { succeeded: archiveBases.length, failed: 0 };
      } catch (error: unknown) {
        // Check if this is a "folder not found" error - fall back to individual deletion
        if (
          typeof error === 'object' &&
          error !== null &&
          'errorType' in error &&
          (error as { errorType?: string }).errorType === 'FOLDER_NOT_FOUND'
        ) {
          console.log(`Series folder not found, falling back to individual file deletion`);
          return deleteFilesIndividually();
        }

        // The server refused the folder as a whole but may allow its files
        // (mokuro-bunko: an uploader may delete the files it owns, never a
        // top-level folder). Each volume is counted by what actually went;
        // the folder itself goes only if that left it empty.
        if (error instanceof ProviderError && error.code === 'FOLDER_DELETE_REFUSED') {
          console.log(`Series folder delete refused, deleting its files one by one`);
          const result = await deleteFilesIndividually();
          await this.pruneSeriesDirectoryIfEmpty(provider, seriesTitle);
          return result;
        }

        console.error(`Failed to delete series folder:`, error);
        return { succeeded: 0, failed: archiveBases.length };
      }
    } else {
      // Provider doesn't support folder deletion - delete files individually
      return deleteFilesIndividually();
    }
  }

  /**
   * Check if a volume exists in the current provider by path
   */
  existsInCloud(seriesTitle: string, volumeTitle: string): boolean {
    return this.getCloudFile(seriesTitle, volumeTitle) !== null;
  }

  /**
   * Get a volume's archive from the current provider's listing.
   *
   * The exact path first; failing that, the folder and the file are resolved
   * the way every other lookup resolves them (`getManagedCloudFilesForVolume`):
   * a server that merged `one piece/` into `One Piece/` must not read as "not
   * backed up" to a device still holding the old spelling, or a backup would
   * upload into the losing folder again.
   */
  getCloudFile(seriesTitle: string, volumeTitle: string): CloudFileMetadata | null {
    const path = `${seriesTitle}/${volumeTitle}.cbz`;
    const exact = cacheManager.get(path) as CloudFileMetadata | null;
    // The cache folds the whole path, so its answer may lie in another series' folder
    // (`s/` beside `S/`). Only the exact path is taken from it.
    if (exact && normalizeCloudPath(exact.path) === normalizeCloudPath(path)) return exact;
    // A title holding a `/` names a path the index does not key by its
    // segments; the full lookup still resolves it.
    if (seriesTitle.includes('/') || volumeTitle.includes('/')) {
      return (
        this.getManagedCloudFilesForVolume(seriesTitle, volumeTitle).find((file) =>
          isCbzFile(normalizeCloudPath(file.path))
        ) ?? null
      );
    }
    // Any archive this lookup can return sits in a folder folding onto the
    // series and carries a name folding onto the volume, so the index holds
    // every candidate: a miss (every volume not backed up yet) and a hit (a
    // whole library under a case-merged folder) both cost O(1), never a
    // series filter over the listing per volume. The picks among the
    // candidates are `getManagedCloudFilesForVolume`'s: the folder the cloud
    // spells this series with, then the nearest filename in it.
    const candidates = this.listingFolderIndex().foldedArchives.get(
      `${normalizeVolumeTitleKey(seriesTitle)}\n${normalizeVolumeTitleKey(volumeTitle)}`
    );
    if (!candidates) return null;
    const folderTitle = this.resolveCloudFolderTitle(seriesTitle);
    const basePath = normalizeCloudPath(`${folderTitle}/${volumeTitle}`);
    const nearestFirst = nearestNameFirst(basePath);
    const nameOf = (file: CloudFileMetadata) =>
      stripManagedFileExtension(normalizeCloudPath(file.path));
    const [nearest] = candidates
      .filter((file) => normalizeCloudPath(file.path).startsWith(`${folderTitle}/`))
      .sort((a, b) => nearestFirst(nameOf(a), nameOf(b)));
    if (!nearest || isSameEntry(nameOf(nearest), basePath)) return nearest ?? null;
    // One that only its spaces tell apart is another volume's while the folder lists
    // anything under the title itself. Asked only here: it reads the folder.
    const [listed] = this.listedAs(seriesTitle, volumeTitle);
    return listed && isSameEntry(listed.stem, basePath) ? null : nearest;
  }

  /**
   * Get the default provider for uploads (the current provider)
   */
  getDefaultProvider(): SyncProvider | null {
    return this.getActiveProvider();
  }

  /**
   * Clear all cached data
   */
  clearCache(): void {
    cacheManager.clearAll();
  }

  /**
   * Update cache entry (e.g., after modifying description)
   */
  updateCacheEntry(fileId: string, updates: Partial<CloudFileMetadata>): void {
    const provider = this.getActiveProvider();
    if (!provider) return;

    const cache = cacheManager.getCache(provider.type);
    if (cache && cache.update) {
      cache.update(fileId, updates);
    }
  }

  /**
   * Sync progress (volume data and optionally profiles) with the current provider
   */
  async syncProgress(options?: SyncOptions): Promise<SyncResult> {
    const provider = this.getActiveProvider();
    if (!provider) {
      return {
        totalProviders: 0,
        succeeded: 0,
        failed: 0,
        results: []
      };
    }

    const result = await unifiedSyncService.syncProvider(provider, options);
    // Synced progress may reference series this device has no rows for. THE
    // one trigger for resolving that — never a view mount — and started
    // behind the result: sync reports what it did, resolution continues.
    if (result.success) {
      this.startProgressResolution();
      // A record from a device still on the minute counter gets its
      // pre-history snapshot (a no-op once each record has one).
      void import('#lib/reading-history/stats-store.js')
        .then(({ freezeLegacyBaselines }) => freezeLegacyBaselines())
        .catch((error) => console.debug('[reading-history] baselines skipped:', error));
    }
    return {
      totalProviders: 1,
      succeeded: result.success ? 1 : 0,
      failed: result.success ? 0 : 1,
      results: [result]
    };
  }

  /** Never throws into a sync result: `resolveSyncedProgress` swallows its own failures, and so does this. */
  private startProgressResolution(): void {
    this.progressResolution = Promise.resolve()
      .then(() => resolveSyncedProgress())
      .catch((error) => console.debug('[sync] progress resolution failed to start:', error));
  }

  /**
   * Check if sync is currently in progress
   */
  get isSyncing(): Readable<boolean> {
    return unifiedSyncService.isSyncing;
  }
}

export const unifiedCloudManager = new UnifiedCloudManager();
