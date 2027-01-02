import { accountCanModifyDelete, CANNOT_RENAME_MESSAGE } from './account-capabilities';
import { derived, type Readable } from 'svelte/store';
import {
  ProviderError,
  type SyncProvider,
  type CloudFileMetadata,
  type PageFolder,
  type ProviderType,
  type SeriesListing,
  type UploadFileResult,
  type UploadPayload
} from './provider-interface';
import { unifiedSyncService, type SyncOptions, type SyncResult } from './unified-sync-service';
import { cacheManager } from './cache-manager';
import type { CloudCopy, LibraryManager } from './library-access';
import { ListingRefresh, listSeriesNow, sidecarListingMaxAge } from './listing-refresh';
import {
  filesNotIn,
  isRefusal,
  pageFolderHarmedByUpload,
  pageFolderOfVolume,
  pageFolderRefusal,
  pageFolderTitle,
  pageFolderUsing,
  serverWouldTakeFromPageFolder
} from './page-folder-guard';
import { HISTORY_FOLDER } from '#lib/reading-history/paths.js';
import { uploadCacheEntry, type ChangeFeedResult } from './cloud-cache-interface';
import { noteRootFileUpload } from './root-file-memo';
import { providerManager } from './provider-manager';
import { generateVolumeSidecarsFromDb } from '#lib/util/compress-volume.js';
import { isMetadataOnly } from '#lib/catalog/volume-state.js';
import { streamScopeOf } from '#lib/catalog/stream-scope.js';
import { volumesForFoldedSeriesTitle } from '#lib/catalog/volumes-by-series.js';
import { naturalSort } from '#lib/util/natural-sort.js';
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
import {
  cbzStemsOf,
  classifyMokuroSidecar,
  foldStem,
  isCbzFile,
  isDirectlyInFolder,
  layerOwnerArchive,
  namesItself,
  nearestNameFirst,
  splitLayerSidecarName
} from './syncable-file';

/**
 * The order the files of a volume are deleted in: layers, cover, main, archive. By the
 * archive the next delete finds the rest, and the main may be all that tells whose they
 * are (`ownsFilesAt`). Of a file and its `.gz` the plain one, which everybody reads,
 * goes last.
 */
function inDeleteOrder(files: CloudFileMetadata[]): CloudFileMetadata[] {
  const keyOf = ({ path }: CloudFileMetadata) => [
    Number(isCbzFile(path)),
    -foldStem(stripManagedFileExtension(path)).length, // a layer's has its id too
    Number(isMokuroSidecarPath(path)),
    -path.length
  ];
  return files
    .map((file) => ({ file, key: keyOf(file) }))
    .sort((a, b) => a.key.map((n, i) => n - b.key[i]).find(Boolean) ?? 0)
    .map(({ file }) => file);
}

/**
 * Does this server delete an archive's sidecars with it? mokuro-bunko does, over WebDAV,
 * and only there is `editLayerSync` reported: the marker of a Bunko that works on a plain
 * store turns `serverCompilesMetadata` on too, and that store deletes one file at a time.
 */
function deletesSidecarsWithArchive(provider: SyncProvider): boolean {
  if (provider.type !== 'webdav') return false;
  const { serverCompilesMetadata, editLayerSync } = provider.getStatus();
  return serverCompilesMetadata === true && editLayerSync !== undefined;
}

/** A managed sidecar whose CONTENT embeds the volume's title/series. */
function isMokuroSidecarPath(path: string): boolean {
  const lower = normalizeCloudPath(path).toLowerCase();
  return lower.endsWith('.mokuro') || lower.endsWith('.mokuro.gz');
}

/** `<Series>/<name>` with a name a cover, a `.mokuro` or a layer can have. */
const VOLUME_SIDECAR_RE = /^\/*[^/]+\/[^/]+\.(webp|jpe?g|mokuro(\.gz)?)$/i;

/**
 * Do two paths name one file on a store that compares names without case (or
 * without unicode form)? On any other store they are two, or one respelled.
 */
function isSameNameFolded(a: string, b: string): boolean {
  return foldStem(normalizeCloudPath(a)) === foldStem(normalizeCloudPath(b));
}

/** The files listed under one volume name. */
interface ListedVolume {
  /** `<folder>/<name>`, as the cloud spells it. */
  stem: string;
  name: string;
  /** Archive, main and cover first, then the layer files. */
  files: CloudFileMetadata[];
  /** Those of `files` that are layers: a listing that lands later has other records. */
  layers: ReadonlySet<CloudFileMetadata>;
}

/** One listed layer file of a volume, with the id a rename rebuilds its name from. */
interface VolumeLayerFile {
  file: CloudFileMetadata;
  layerId: string;
  gz: boolean;
  /**
   * Placed by the volume's LOCAL title, not by a listed archive — the folder
   * lists no archive folding to the volume (see `layerFilesOfVolume`). Such a
   * file is corroborated by a layer ROW of that id, not by a cloud stamp.
   */
  byLocalTitle?: true;
}

/**
 * The OCR LAYER files (`<Volume>.<id>.mokuro[.gz]`) among a folder's listing
 * that belong to ONE volume, decided by archive presence exactly as every
 * other site does (`classifyMokuroSidecar`): `Vol 1.5.mokuro` is a layer of
 * `Vol 1` only when `Vol 1.5.cbz` is not listed. Returned with their ids so a
 * rename can rebuild the destination name.
 *
 * When NO listed archive folds to the volume, the volume's own title stands
 * in for it. A backup sends the sidecars before the archive
 * (`volume-upload-order.ts`), so a folder can hold `<Volume>.mokuro`,
 * `<Volume>.<id>.mokuro` and the cover with the archive PUT failed; by archive
 * presence alone the layer file is then an orphan — and stripped, it names a
 * phantom volume `<Volume>.<id>` the series rename gate would refuse over,
 * while the per-volume rename would leave it behind in the old folder. A
 * layer-shaped file whose stem folds to the LOCAL title is that volume's,
 * unless the listing says its whole base is another volume's primary
 * (`<Volume>.<id>.cbz` listed).
 *
 * `folderFiles` are the files DIRECTLY in the series folder (`filesInFolder`):
 * names are compared by basename, so a subfolder's would read as this one's.
 */
function layerFilesOfVolume(
  folderFiles: CloudFileMetadata[],
  volumeBaseName: string
): VolumeLayerFile[] {
  const names = folderFiles.map((f) => basenameOfPath(f.path));
  const stems = cbzStemsOf(names);
  // Archive stems as spelled: a layer whose stem is EXACTLY another archive's
  // belongs to that volume, however it folds (sidecar names rule v1 #6).
  const spelled = new Set(names.filter(isCbzFile).map((name) => name.slice(0, -4)));
  const key = normalizeVolumeTitleKey(volumeBaseName);
  // The volume's OWN archive as the cloud spells it. Callers pass the DB title,
  // which may differ from the listing (decomposed, another case); measured
  // against that, the volume's own layers would read as another archive's and
  // a rename would delete them as "the stale .mokuro". Same pick as
  // `getManagedCloudFilesForVolume` and layer sync's `ownArchiveOfRow`: exact
  // first, else the nearest folded match.
  const own = spelled.has(volumeBaseName)
    ? volumeBaseName
    : [...spelled]
        .filter((stem) => normalizeVolumeTitleKey(stem) === key)
        .sort(nearestNameFirst(volumeBaseName))[0];
  const out: VolumeLayerFile[] = [];
  if (own === undefined) {
    for (const file of folderFiles) {
      const name = basenameOfPath(file.path);
      if (classifyMokuroSidecar(name, stems).kind === 'primary') continue;
      const split = splitLayerSidecarName(name);
      if (!split || normalizeVolumeTitleKey(split.stem) !== key) continue;
      out.push({ file, layerId: split.layerId, gz: split.gz, byLocalTitle: true });
    }
    return out;
  }
  for (const file of folderFiles) {
    const cls = classifyMokuroSidecar(basenameOfPath(file.path), stems);
    if (cls.kind !== 'layer') continue;
    // The ONE archive that owns this layer file — the rule layer sync files
    // it under (`layerOwnerArchive`), so a layer spelled like neither of two
    // folded-alike archives is exactly one volume's, whatever the listing order.
    if (layerOwnerArchive(cls.stem, spelled) !== own) continue;
    out.push({ file, layerId: cls.layerId, gz: cls.gz });
  }
  return out;
}

/** What a card calls the archive at `path`; any other file has its whole name. */
function volumeTitleOfPath(path: string): string {
  return basenameOfPath(path).replace(/\.cbz$/i, '');
}

function basenameOfPath(path: string): string {
  return normalizeCloudPath(path).split('/').pop() ?? '';
}

/**
 * Does this device's own sync state say `file` IS that layer row's cloud copy?
 *
 * `layerFilesOfVolume` classifies by filename shape alone, which is fine for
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

/** What a series delete did, in volumes. */
export interface SeriesDeleteResult {
  succeeded: number;
  failed: number;
  /** Page folders of the series, which stay in the cloud. Absent when it has none. */
  pageFoldersKept?: number;
  /** The folder stays for a subfolder that may hold other files (`SeriesListing.otherFolders`). */
  otherFoldersKept?: true;
}

/** The file that ended the delete of a volume ({@link UnifiedCloudManager.deleteVolumeFiles}). */
interface FileLeft {
  file: CloudFileMetadata;
  error: unknown;
  /** What became of the archive it belongs to. Null: it is one, or there is none. */
  archive: 'stayed' | 'went' | null;
}

/** The library something was decided about, and whether the app still has it. */
interface OpenLibrary {
  provider: SyncProvider;
  /**
   * False once another provider or account is signed in, or this one was meanwhile
   * signed out: the paths and ids of the old list may be other files there.
   */
  isOpen(): boolean;
}

/** See `UnifiedCloudManager.listingFolderIndex`. */
interface ListingFolderIndex {
  /** The cache revision it was built from; `null` is never reused. */
  revision: object | null;
  /** The first segment of every listed path — the exact-folder test. */
  firstSegments: Set<string>;
  /** Folded name → the folders holding a file or a page folder directly, naturally sorted. */
  foldedFolders: Map<string, string[]>;
  /**
   * `<folded folder>\n<folded volume>` → every listed `.cbz` folding onto that
   * pair, directly in the folder, in listing order. The records themselves, so a folded
   * HIT is answered from here too (`getCloudFile`), not by a series filter.
   */
  foldedArchives: Map<string, CloudFileMetadata[]>;
  /** The same for page folders. */
  foldedPageFolders: Map<string, PageFolder[]>;
}

function normalizeCloudPath(path: string): string {
  return path.replace(/^\/+|\/+$/g, '');
}

function stripManagedFileExtension(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.cbz')) return path.slice(0, -4);
  if (lower.endsWith('.mokuro.gz')) return path.slice(0, -10);
  if (lower.endsWith('.mokuro')) return path.slice(0, -7);
  if (lower.endsWith('.jpeg')) return path.slice(0, -5);
  if (lower.endsWith('.webp')) return path.slice(0, -5);
  if (lower.endsWith('.jpg')) return path.slice(0, -4);
  return path;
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

class UnifiedCloudManager implements LibraryManager {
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
   *
   * `lookAgain`: the user asked ("Refresh file list"), so the provider looks
   * into every folder again instead of trusting what it found before. Only a
   * whole listing does that, never the change feed.
   */
  async fetchAllCloudVolumes(options?: {
    refreshIndexes?: boolean;
    fromChangeFeed?: boolean;
    lookAgain?: boolean;
  }): Promise<void> {
    if (options?.lookAgain) {
      this.startQuickSync();
      await cacheManager.fetchAll({ lookAgain: true });
    } else if (!(options?.fromChangeFeed && (await this.refreshFromChangeFeed()))) {
      this.startQuickSync();
      await cacheManager.fetchAll();
    }
    if (options?.refreshIndexes === false) return;
    this.refreshSeriesIndexesInBackground();
  }

  private listingRefresh = new ListingRefresh();

  /**
   * Can the listing be brought up to date for one series alone? Only while the
   * library holds a page folder, and not on Google Drive, whose change feed is
   * cheaper still: everywhere else a caller lists as it always did.
   */
  refreshesSeriesAlone(): boolean {
    const provider = this.getActiveProvider();
    return !!provider && this.listingRefresh.canRefresh(provider);
  }

  /**
   * See `LibraryManager`. False = the listing is as old as it was.
   *
   * `maxAgeMs`: how old an answer may be that is used again. By default none
   * is: a caller that just changed the cloud, or is about to rename in it, has
   * to see it as it is now. The metadata writers pass their 30 seconds.
   */
  async refreshListingFor(
    seriesTitles: string[],
    options?: { maxAgeMs?: number }
  ): Promise<boolean> {
    const provider = this.getActiveProvider();
    if (!provider) return false;
    if (this.listingRefresh.canRefresh(provider)) {
      const fresh = await this.listingRefresh.refresh(
        provider,
        seriesTitles,
        options?.maxAgeMs ?? 0
      );
      return fresh && this.getActiveProvider() === provider;
    }
    const fresh = await this.listLibraryAnew(provider, true);
    return fresh && this.getActiveProvider() === provider;
  }

  /**
   * The library's listing brought up to date as a whole, by Google Drive's change
   * feed where the caller takes its word. False = it did not arrive: a cache keeps
   * the error of a failed listing to itself, and goes on showing the one before.
   */
  private async listLibraryAnew(provider: SyncProvider, fromChangeFeed: boolean): Promise<boolean> {
    try {
      const fed = fromChangeFeed && (await this.refreshFromChangeFeed());
      if (fed) return fed !== 'failed';
      const listing = cacheManager.getCache(provider.type)?.listing;
      const before = listing?.listingsArrived();
      await this.fetchAllCloudVolumes({ refreshIndexes: false });
      return !listing || listing.listingsArrived() !== before;
    } catch (error) {
      console.warn('[cloud] could not refresh the listing:', error);
      return false;
    }
  }

  /** See `LibraryManager`: found as {@link getCloudFile} finds the archive. */
  cloudCopyOf(volume: { series_title: string; volume_title: string }): CloudCopy {
    const archive = this.getCloudFile(volume.series_title, volume.volume_title);
    const pageFolder = this.pageFolderOf(volume.series_title, volume.volume_title);
    return { ...(archive ? { archive } : {}), ...(pageFolder ? { pageFolder } : {}) };
  }

  /** The active provider's page folders, or those of one folder as the cloud spells it. */
  private pageFoldersIn(folderTitle?: string): PageFolder[] {
    const provider = this.getActiveProvider();
    if (!provider) return [];
    return cacheManager.getCache(provider.type)?.listing?.getPageFolders(folderTitle) ?? [];
  }

  /** One volume's page folder, from the index: asked once per card. */
  private pageFolderOf(seriesTitle: string, volumeTitle: string): PageFolder | null {
    const alike = this.listingFolderIndex().foldedPageFolders.get(
      `${normalizeVolumeTitleKey(seriesTitle)}\n${normalizeVolumeTitleKey(volumeTitle)}`
    );
    if (!alike) return null;
    const prefix = `${this.resolveCloudFolderTitle(seriesTitle)}/`;
    return pageFolderOfVolume(
      alike.filter((folder) => folder.path.startsWith(prefix)),
      volumeTitle
    );
  }

  /**
   * The series folder as it is now, before anything in it is deleted: a page
   * folder made on another device since the last listing must be seen, or its
   * text goes with the archive. `shown`: what the user was shown and agreed to
   * delete ({@link assertListed}). Throws too when the folder cannot be listed, when
   * another account is signed in by the time it is, and when the cache did not take a
   * page folder of it (a whole listing came between): what goes is read from there. Null
   * for a provider that cannot list one series.
   */
  private async checkBeforeDelete(
    { provider, isOpen }: OpenLibrary,
    folderTitle: string,
    shown: CloudFileMetadata[]
  ): Promise<SeriesListing | null> {
    if (!provider.listSeriesFolder) return null;
    let listing: SeriesListing;
    try {
      listing = await listSeriesNow(provider, folderTitle);
    } catch (error) {
      console.warn(`[cloud] could not check '${folderTitle}' before a delete:`, error);
      throw pageFolderRefusal.notChecked(provider, 'deleted there');
    }
    const held = new Set(this.pageFoldersIn(folderTitle).map(({ path }) => path));
    if (!isOpen() || listing.pageFolders.some(({ path }) => !held.has(path))) {
      throw pageFolderRefusal.notChecked(provider, 'deleted there');
    }
    this.assertListed(provider, shown, listing.filed ?? listing.files);
    return listing;
  }

  /**
   * The user agreed to delete what the list showed. One of `files` that `list` does not
   * have at its place: that is not what is there. Nothing goes, and the list is made anew.
   */
  private assertListed(
    provider: SyncProvider,
    files: CloudFileMetadata[],
    list: CloudFileMetadata[]
  ): void {
    const [other] = filesNotIn(files, list);
    if (!other) return;
    void this.listAfterRefusal(provider);
    throw pageFolderRefusal.listChanged(provider, volumeTitleOfPath(other.path));
  }

  /**
   * The series is as new in the list, but what left it has its new name anywhere. A
   * listing under way may have read the old one.
   */
  private async listAfterRefusal(provider: SyncProvider): Promise<void> {
    const cache = cacheManager.getCache(provider.type);
    if (cache?.isFetching()) await cache.fetch().catch(() => {});
    if (this.getActiveProvider() === provider) await this.listLibraryAnew(provider, true);
  }

  /**
   * Before a cover or a `.mokuro` goes up: another device may have made a page
   * folder of that name since the listing, and its text would be replaced, in a
   * library that shows others as in one without any. One request per series, at most
   * every 30 seconds, or `maxAgeMs`. Answers the series when no cache took it; throws when it
   * cannot be listed: then nothing may go up.
   */
  async lookForPageFolders(
    provider: SyncProvider,
    seriesTitle: string,
    maxAgeMs = sidecarListingMaxAge(provider)
  ): Promise<SeriesListing | null> {
    try {
      return await this.listingRefresh.look(provider, seriesTitle, maxAgeMs);
    } catch (error) {
      console.warn(`[cloud] could not check '${seriesTitle}' before an upload:`, error);
      throw pageFolderRefusal.notChecked(provider, 'uploaded');
    }
  }

  /**
   * `fetchAllCloudVolumes({ fromChangeFeed: true })`: a caller that needs the
   * listing CURRENT (a metadata writer about to merge and prune against it),
   * not walked again, takes it from Google Drive's change feed when the
   * cache is loaded — one small request when nothing moved. False = no feed
   * here (another provider, or nothing listed yet): list in full.
   */
  private async refreshFromChangeFeed(): Promise<false | ChangeFeedResult> {
    const provider = this.getActiveProvider();
    if (provider?.type !== 'google-drive') return false;
    const cache = cacheManager.getCache(provider.type);
    if (!cache?.refreshFromChanges || !cache.isLoaded()) return false;
    return cache.refreshFromChanges();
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
      const refresh = Promise.resolve(
        refreshSeriesIndexes(listing, provider.type, this.pageFoldersIn())
      ).catch((error) => console.warn('Series index refresh failed:', error));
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
   * Those of `files`, listed in this series folder, that can be a volume's to rename or
   * delete: not what a page folder there uses (`page-folder-guard.ts`). Every rule about
   * whose a file is reads this, so none of them meets such a file.
   */
  private volumeFilesIn(
    folderTitle: string,
    files = this.filesInFolder(folderTitle)
  ): CloudFileMetadata[] {
    const pageFolders = this.pageFoldersIn(folderTitle);
    if (pageFolders.length === 0) return files;
    const listed = this.getCloudVolumesBySeries(folderTitle);
    return files.filter((file) => !pageFolderUsing(file.path, listed, pageFolders));
  }

  /**
   * Get the current provider
   */
  getActiveProvider(): SyncProvider | null {
    return providerManager.getActiveProvider();
  }

  /**
   * The library `provider` has open now. Taken BEFORE the first request of a delete
   * or rename, and asked after each one: a sign-in can fall into any of them.
   *
   * Google Drive names its account only once a listing has landed (its scope is null
   * until then): the first name it gives is this library's. A sign-out before that
   * ends the session.
   */
  private openLibrary(provider: SyncProvider): OpenLibrary {
    const listing = cacheManager.getCache(provider.type)?.listing;
    const session = listing?.session();
    let scope = streamScopeOf(provider);
    return {
      provider,
      isOpen: () => {
        const now = streamScopeOf(provider);
        scope ??= now;
        return (
          this.getActiveProvider() === provider && now === scope && listing?.session() === session
        );
      }
    };
  }

  private openActiveLibrary(): OpenLibrary {
    const provider = this.getActiveProvider();
    if (!provider) throw new Error('No cloud provider authenticated');
    return this.openLibrary(provider);
  }

  private assertOpen({ provider, isOpen }: OpenLibrary): void {
    if (!isOpen()) throw pageFolderRefusal.signedOut(provider);
  }

  /** Where what was done to it is written down: nowhere, once another one is open. */
  private cacheOf({ provider, isOpen }: OpenLibrary) {
    return isOpen() ? cacheManager.getCache(provider.type) : undefined;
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
    const library = this.openActiveLibrary();
    const { provider } = library;
    const folderTitle = normalizeCloudPath(path).split('/')[0];
    let seen: SeriesListing | null = null;
    if (VOLUME_SIDECAR_RE.test(path)) {
      seen = await this.lookForPageFolders(provider, folderTitle);
      if (!library.isOpen()) throw pageFolderRefusal.notChecked(provider, 'uploaded');
    }
    // A look answers with its listing where no cache took it.
    const pageFolders = [...this.pageFoldersIn(folderTitle), ...(seen?.pageFolders ?? [])];
    if (pageFolders.length > 0) {
      const listed = [...this.getCloudVolumesBySeries(folderTitle), ...(seen?.files ?? [])];
      if (pageFolderHarmedByUpload(path, listed, pageFolders)) {
        throw pageFolderRefusal.upload(provider);
      }
    }
    return this.sendFile(library, path, blob, description, onProgress, blind);
  }

  /** The upload itself. For a rename, which has looked at the page folders before. */
  private async sendFile(
    library: OpenLibrary,
    path: string,
    blob: UploadPayload,
    description?: string,
    onProgress?: (loaded: number, total: number) => void,
    blind = false
  ): Promise<UploadFileResult> {
    const { provider } = library;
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
    this.cacheOf(library)?.add?.(
      path,
      uploadCacheEntry(provider.type, path, uploadSize, uploaded, description)
    );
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

  /** Delete ONE file from the current provider, as it was listed: a placeholder's archive. */
  async deleteFile(file: CloudFileMetadata): Promise<void> {
    const library = this.openActiveLibrary();
    for (const listed of await this.checkFiles(library, [file])) {
      await this.deleteListed(library, listed);
    }
  }

  /**
   * Delete the duplicates of one series, as they were listed. All of them, or a refusal:
   * another file of each path has to stay.
   */
  async deleteFiles(files: CloudFileMetadata[]): Promise<{ succeeded: number; failed: number }> {
    if (files.length === 0) return { succeeded: 0, failed: 0 };
    const library = this.openActiveLibrary();
    let [succeeded, failed] = [0, 0];
    for (const file of await this.checkFiles(library, files, { copiesStay: true })) {
      try {
        await this.deleteListed(library, file);
        succeeded += 1;
      } catch (error) {
        if (isRefusal(error)) throw error;
        console.error(`Failed to delete ${file.path}:`, error);
        failed += 1;
      }
    }
    return { succeeded, failed };
  }

  /**
   * `files`, all of one series, as they are listed now. Throws unless each of them may
   * go: none when one is not at its place any more, or another file of its path, the copy
   * that is to stay. `copiesStay`: and there has to be such a copy.
   */
  private async checkFiles(
    library: OpenLibrary,
    files: CloudFileMetadata[],
    { copiesStay = false } = {}
  ): Promise<CloudFileMetadata[]> {
    const { provider } = library;
    const folderTitle = this.seriesFolderOf(files[0]);
    const paths = new Set(files.map(({ path }) => path));
    const held = this.getCloudVolumesBySeries(folderTitle).filter(({ path }) => paths.has(path));
    await this.checkBeforeDelete(library, folderTitle, [...files, ...held]);
    const pageFolders = this.pageFoldersIn(folderTitle);
    const listed = this.getCloudVolumesBySeries(folderTitle);
    const going = new Set(files.map(({ fileId }) => fileId));
    for (const { fileId, path } of files) {
      if (pageFolderUsing(path, listed, pageFolders)) {
        throw pageFolderRefusal.deleteSidecar(provider);
      }
      // A spare copy is not the only whole one, whatever a page folder lacks.
      const copyStays = listed.some((other) => other.path === path && !going.has(other.fileId));
      if (copiesStay && !copyStays) {
        throw pageFolderRefusal.listChanged(provider, volumeTitleOfPath(path));
      }
      const archive = this.getCloudVolume(fileId);
      if (!archive || !isCbzFile(path)) continue;
      await this.assertArchiveMayGo(provider, archive, { copyStays });
    }
    return files.map((file) => this.getCloudVolume(file.fileId) ?? file);
  }

  /**
   * The series folder a listed file is filed under: the outermost that has it. A name in
   * Google Drive may hold a `/`.
   */
  private seriesFolderOf({ fileId, path }: CloudFileMetadata): string {
    const names = path.split('/').slice(0, -1);
    const folders = names.map((_name, i) => names.slice(0, i + 1).join('/'));
    return (
      folders.find((folder) =>
        this.getCloudVolumesBySeries(folder).some((held) => held.fileId === fileId)
      ) ?? path.split('/')[0]
    );
  }

  /**
   * Throws unless the page folders beside an archive lose nothing with it. mokuro-bunko
   * over WebDAV deletes an archive's sidecars itself, so there none may be in use. And the
   * volume's own page folder must have every page: one whose upload stopped half-way looks
   * like any other in a listing, and the archive may be the only whole copy (unless
   * `copyStays`).
   */
  private async assertArchiveMayGo(
    provider: SyncProvider,
    archive: CloudFileMetadata,
    { copyStays = false, volumeUuid }: { copyStays?: boolean; volumeUuid?: string } = {}
  ): Promise<void> {
    const [folderTitle] = archive.path.split('/');
    const pageFolders = this.pageFoldersIn(folderTitle);
    if (pageFolders.length === 0) return;
    const files = this.getCloudVolumesBySeries(folderTitle);
    if (
      provider.type === 'webdav' &&
      provider.getStatus().serverCompilesMetadata === true &&
      serverWouldTakeFromPageFolder(archive.path, files, pageFolders)
    ) {
      throw pageFolderRefusal.deleteArchiveOnBunko(provider);
    }
    const folder = isDirectlyInFolder(archive.path, folderTitle)
      ? pageFolderOfVolume(pageFolders, volumeTitleOfPath(archive.path))
      : null;
    if (!folder || copyStays) return;
    let answer: 'yes' | 'no' | 'unknown';
    try {
      const { holdsEveryPage } = await import('./page-folder-complete');
      answer = await holdsEveryPage(provider, folder, archive, { files, pageFolders }, volumeUuid);
    } catch (error) {
      if (isRefusal(error)) throw error;
      console.warn(`[cloud] could not count the pages of '${folder.path}':`, error);
      throw pageFolderRefusal.notChecked(provider, 'deleted there');
    }
    if (answer !== 'yes') {
      throw pageFolderRefusal.deleteArchiveWithPagesOwed(provider, answer === 'no');
    }
  }

  /** The one place this manager deletes a file: none once another account is signed in. */
  private async deleteListed(library: OpenLibrary, file: CloudFileMetadata): Promise<void> {
    this.assertOpen(library);
    await library.provider.deleteFile(file);
    this.cacheOf(library)?.removeById?.(file.fileId);
  }

  /**
   * Delete the files of ONE volume, `inDeleteOrder`. The first that will not go ends it and
   * is answered: the archive goes only when every sidecar in `files` is gone, or no later
   * delete would find that one. A file that is gone already is no failure. `gone` takes in
   * what went, for two archives of one name share their sidecars.
   *
   * A mokuro-bunko may refuse this account a sidecar and not the archive
   * ({@link deletesSidecarsWithArchive}). Such a refusal lasts, so it doesn't hold the
   * archive, which takes the sidecar along. One the server left is answered too.
   */
  private async deleteVolumeFiles(
    library: OpenLibrary,
    folderTitle: string,
    files: CloudFileMetadata[],
    gone = new Set<CloudFileMetadata>()
  ): Promise<FileLeft | null> {
    const { provider } = library;
    const hasArchive = files.some(({ path }) => isCbzFile(path));
    const refused: FileLeft[] = [];
    for (const file of inDeleteOrder(files)) {
      try {
        await this.deleteFileIdempotent(library, file);
        gone.add(file);
      } catch (error) {
        console.error(`Failed to delete ${file.path}:`, error);
        const isSidecar = hasArchive && !isCbzFile(file.path);
        const isDenied = error instanceof ProviderError && error.code === 'PERMISSION_DENIED';
        if (!isSidecar || !isDenied || !deletesSidecarsWithArchive(provider)) {
          return { file, error, archive: isSidecar ? 'stayed' : null };
        }
        refused.push({ file, error, archive: 'went' });
      }
    }
    if (refused.length === 0) return null;
    const listing = await listSeriesNow(provider, folderTitle).catch(() => null);
    if (!listing || !library.isOpen()) return null;
    const left = new Set((listing.filed ?? listing.files).map(({ fileId }) => fileId));
    return refused.find(({ file }) => left.has(file.fileId)) ?? null;
  }

  /**
   * Delete a backed-up volume and its managed cloud files (archive + sidecars).
   * deleteFile() removes only a single node, which leaves the .mokuro and thumbnail
   * sidecars orphaned. The archive goes last, and stays when a sidecar will not go
   * ({@link deleteVolumeFiles}): the volume still counts as backed up, and the same delete
   * can be tried again. That throws, and the message says what is still there. A layer
   * that no row of this device vouches for is left, and holds nothing. Returns how many
   * files went: none when the backup the folded lookup finds is another volume's.
   *
   * What it deletes is looked up twice, in the list the user saw and in a fresh one
   * ({@link checkBeforeDelete}). Unless both find the same archives (without one, every file
   * of the first), it is not what the user agreed to, and nothing goes. Beside a
   * page folder only the `.cbz` goes ({@link volumeFilesIn}, {@link assertArchiveMayGo}).
   */
  async deleteManagedVolume(
    seriesTitle: string,
    volumeTitle: string,
    volumeUuid?: string
  ): Promise<number> {
    const library = this.openActiveLibrary();
    const { provider } = library;
    const folderTitle = this.resolveCloudFolderTitle(seriesTitle);
    // Layer files are swept only when this device's layer rows vouch for them,
    // so callers removing the volume locally too must call this FIRST.
    const ownFiles = () =>
      this.getSweepableCloudFilesForVolume(folderTitle, volumeTitle, volumeUuid);
    const shown = await ownFiles().catch(async (error: unknown) => {
      // It asks the listed main whose the files are: that one may be gone since.
      const alike = this.listedAs(folderTitle, volumeTitle).flatMap(({ files }) => files);
      await this.checkBeforeDelete(library, folderTitle, alike);
      throw error;
    });
    if (shown.length === 0) {
      if (!this.pageFolderOf(folderTitle, volumeTitle)) return 0;
      throw pageFolderRefusal.deleteFolder(provider);
    }
    const archivesOf = (files: CloudFileMetadata[]) => files.filter((file) => isCbzFile(file.path));
    const agreed = archivesOf(shown).length > 0 ? archivesOf(shown) : shown;
    const listing = await this.checkBeforeDelete(library, folderTitle, agreed);
    const files = listing ? await ownFiles() : shown;
    // The archives that go are the ones that were shown: none of them is missing, and
    // none came since, which Google Drive and MEGA take under the same name.
    this.assertListed(provider, agreed, files);
    this.assertListed(provider, archivesOf(files), agreed);
    for (const archive of archivesOf(files)) {
      await this.assertArchiveMayGo(provider, archive, { volumeUuid });
    }

    const left = await this.deleteVolumeFiles(library, folderTitle, files);
    const refusal =
      left &&
      (isRefusal(left.error)
        ? left.error
        : pageFolderRefusal.fileLeft(provider, basenameOfPath(left.file.path), left.archive));
    if (refusal && left?.archive !== 'went') throw refusal;

    await this.cleanupSeriesFileIfFolderEmptied(library, folderTitle);
    // When the folder still holds volumes, its series.json now lists one too
    // many; either way the catalog's counts and freshness moved.
    await this.scheduleMetadataMaintenance([seriesTitle]);
    if (refusal) throw refusal;
    return files.length;
  }

  /**
   * Drop `<Series>/series.json` (and its cached record) once the folder holds no
   * volume any more, neither a `.cbz` nor a page folder — after the last one was
   * deleted or moved out.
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

  /** `folderTitle` is the CLOUD's spelling: emptied, it would fold onto another folder. */
  private async cleanupSeriesFileIfFolderEmptied(
    library: OpenLibrary,
    folderTitle: string
  ): Promise<void> {
    try {
      if (!library.isOpen() || this.cloudVolumeTitles(folderTitle).size > 0) return;

      // A server that compiles `series.json` refuses a client DELETE of it and
      // retires the orphan itself; only the local cache is ours to drop.
      if (library.provider.getStatus().serverCompilesMetadata !== true) {
        const sidecar = this.getCloudSeriesFile(folderTitle);
        if (sidecar) await this.deleteFileIdempotent(library, sidecar);
      }
      await deleteSeriesIndex(normalizeSeriesKey(folderTitle));
    } catch (error) {
      console.warn(`Failed to clean up series.json for '${folderTitle}':`, error);
    }
  }

  private replaceCachedFile(
    library: OpenLibrary,
    oldFile: CloudFileMetadata,
    updatedFile: CloudFileMetadata
  ): void {
    const cache = this.cacheOf(library);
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
    return this.listedAs(seriesTitle, volumeTitle)[0]?.files ?? [];
  }

  /** The names a volume's files may be listed under, best first (`nearestNameFirst`). */
  private listedAs(seriesTitle: string, volumeTitle: string): ListedVolume[] {
    // Both halves resolve the same way the folder does: byte-exact first, then a
    // folded match. A backend that decomposes a folder name decomposes the
    // FILENAMES too, so a byte-wise lookup finds nothing to delete or move there —
    // a silent no-op the UI reports as success.
    const folderTitle = this.resolveCloudFolderTitle(seriesTitle);
    const files = this.volumeFilesIn(folderTitle);

    const basePath = normalizeCloudPath(`${folderTitle}/${volumeTitle}`);
    const byBase = new Map<string, CloudFileMetadata[]>();
    const exact = this.volumeFilesIn(folderTitle, this.getCloudVolumesBySeries(folderTitle)).filter(
      (file) => stripManagedFileExtension(normalizeCloudPath(file.path)) === basePath
    );
    if (exact.length > 0) byBase.set(basePath, exact);
    const key = normalizeVolumeTitleKey(volumeTitle);
    for (const file of key ? files : []) {
      const base = stripManagedFileExtension(normalizeCloudPath(file.path));
      const name = base.slice(base.lastIndexOf('/') + 1);
      if (base === basePath || normalizeVolumeTitleKey(name) !== key) continue;
      const group = byBase.get(base);
      if (group) group.push(file);
      else byBase.set(base, [file]);
    }
    // Each is ONE volume's files: two filenames that fold alike are two volumes,
    // and the pick between them is ordered rather than first-seen so it cannot
    // depend on listing order (same rule as `resolveCloudFolderTitle`).
    return [...byBase.keys()].sort(nearestNameFirst(basePath)).map((stem) => {
      const name = stem === basePath ? volumeTitle : stem.slice(stem.lastIndexOf('/') + 1);
      // The volume's OCR layer files ride with it: moved on rename, removed
      // on delete. They are never in `byBase` — their stripped base is
      // `<title>.<id>`, not `<title>` — so they are joined here by
      // classification against the folder's archives.
      const layers = layerFilesOfVolume(files, name).map((l) => l.file);
      return { stem, name, files: [...byBase.get(stem)!, ...layers], layers: new Set(layers) };
    });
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
   * files to. A main of a volume elsewhere tells against it (`isOfNoVolumeHere`),
   * but not when no file is to move (`stays`).
   */
  async getSweepableCloudFilesForVolume(
    seriesTitle: string,
    volumeTitle: string,
    volumeUuid?: string,
    options?: { refuseUnclear?: boolean; newBasePath?: string; stays?: boolean }
  ): Promise<CloudFileMetadata[]> {
    const ownsFilesAt = (stem: string) =>
      volumeUuid ? this.ownsFilesAt(stem, seriesTitle, volumeTitle, volumeUuid) : true;
    const isAlone = async () =>
      !volumeUuid || (await this.othersLike(seriesTitle, volumeTitle, volumeUuid)).length === 0;
    const isForeign = async (stem: string) =>
      volumeUuid !== undefined &&
      !options?.stays &&
      (await this.isOfNoVolumeHere(stem, volumeTitle, volumeUuid, options?.newBasePath));
    const names = this.listedAs(seriesTitle, volumeTitle);
    const folderTitle = this.resolveCloudFolderTitle(seriesTitle);
    const exactStem = normalizeCloudPath(`${folderTitle}/${volumeTitle}`);
    const hasArchive = ({ files }: ListedVolume) => files.some((file) => isCbzFile(file.path));
    const isNewName = ({ stem }: ListedVolume) => stem === options?.newBasePath;
    // A rename cut short leaves the volume under two names. After its exact name the
    // one with the archive, for that moves last; then one with a main, whose uuid tells.
    // The new name itself comes last: what stands there has moved, the rest is still at
    // the old one.
    if (volumeUuid) {
      const rank = (listed: ListedVolume) =>
        (listed.stem === exactStem ? 0 : 8) +
        (isNewName(listed) ? 4 : 0) +
        (hasArchive(listed) ? 0 : 2) +
        (this.mainAt(listed.stem) ? 0 : 1);
      names.sort((a, b) => rank(a) - rank(b));
    }
    let own: ListedVolume | undefined;
    let unclear: ListedVolume | undefined;
    let candidates = 0;
    for (const listed of names) {
      // Of two archives the volume's is the one its main says. But a name without one
      // may hold only what had moved, and says nothing against the name before it.
      const rivals =
        !unclear ||
        (hasArchive(listed) === hasArchive(unclear) && (hasArchive(listed) || !isNewName(listed)));
      if (!rivals) break;
      const owns = await ownsFilesAt(listed.stem);
      if (owns === undefined) {
        unclear ??= listed;
        candidates++;
      }
      if (!owns) continue;
      own = listed;
      break;
    }
    if (!own && unclear) {
      const hasMoved = await this.hasMovedTo(options?.newBasePath, volumeUuid);
      // Once the volume stands at the new name, files without a main are not its own.
      const mayBeOwn = candidates < 2 && (!hasMoved || !!this.mainAt(unclear.stem));
      if (mayBeOwn && (await isAlone()) && !(await isForeign(unclear.stem))) {
        own = unclear;
      } else if (options?.refuseUnclear && !hasMoved) {
        throw new ProviderError(
          `Couldn't rename: '${unclear.stem}' in the cloud may be the backup of this volume or of ` +
            `another one with almost the same name. Rename it there to the exact name its volume ` +
            `has here, or to a clearly different one if that volume is not here, then try again.`,
          this.getActiveProvider()!.type,
          'UNCLEAR_OWNER'
        );
      }
    }
    if (!own) return [];
    const { stem, name } = own;
    const swept = own.files.filter((file) => !own.layers.has(file));

    // The same classification `listedAs` joined them by, of the files listed now.
    const layers = layerFilesOfVolume(this.volumeFilesIn(folderTitle), name);

    const providerType = this.getActiveProvider()?.type;
    let uuids: string[] = [];
    if (volumeUuid) {
      uuids = [volumeUuid];
    } else if (layers.length > 0) {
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
    // A layer placed by the volume's LOCAL title (no archive listed — this
    // backup's own sidecars-then-archive order with the archive PUT failed) can
    // carry no cloud stamp: `stampLayersSynced` runs once the archive is up.
    // The layer ROW of that id on this device is what vouches for it; a
    // look-alike (`Foo.5.mokuro` of a removed `Foo.5`) has no row called `5`.
    const corroboratedIds = new Set<string>();
    for (const layer of layers) {
      if (corroboratedIds.has(layer.layerId)) continue;
      for (const uuid of providerType ? uuids : []) {
        const row = await getLayerMeta(db, uuid, layer.layerId);
        const vouched = layer.byLocalTitle
          ? row !== undefined
          : layerFileIsCorroborated(row, layer.file, providerType!);
        if (vouched) {
          corroboratedIds.add(layer.layerId);
          break;
        }
      }
    }

    for (const layer of layers) {
      const { path } = layer.file;
      if (!corroboratedIds.has(layer.layerId)) {
        console.debug(
          `[cloud] leaving '${path}' alone: no synced layer '${layer.layerId}' of ` +
            `'${volumeTitle}' on this device vouches for it`
        );
        continue;
      }
      // It can be spelled like the archive of another volume. Unclear, it stays: a
      // change of case cut short has moved it already.
      const layerStem = stripManagedFileExtension(normalizeCloudPath(path)).slice(
        0,
        -layer.layerId.length - 1
      );
      if (layerStem === stem || ((await ownsFilesAt(layerStem)) ?? (await isAlone()))) {
        // What stands at the new name does not move.
        const moves = layerStem !== stem && layerStem !== options?.newBasePath;
        if (moves && (await isForeign(layerStem))) {
          // When the volume has moved already, only its old main is left here.
          const left = own.files.filter((f) => normalizeCloudPath(f.path).startsWith(`${stem}.`));
          const hasMoved = left.length < 2 && this.hasMovedTo(options?.newBasePath, volumeUuid);
          if (!options?.refuseUnclear || (await hasMoved)) continue;
          throw new ProviderError(
            `Couldn't rename: the OCR layer '${path}' in the cloud may be of another volume. ` +
              `Rename all files of that name there to a clearly different one, then try again.`,
            providerType!,
            'UNCLEAR_OWNER'
          );
        }
        swept.push(layer.file);
      }
    }
    return swept;
  }

  /**
   * Are the files at `stem` (`<folder>/<name>`, as the cloud spells it) those of
   * the volume `volumeUuid`, which the folded lookup found there? The uuid in the
   * main beside them tells, when it is one of a volume here. When it is not (an
   * edited volume's newer main keeps the uuid a server gave it), or no main can be
   * read, the volume here that is spelled so owns them: folder and title, else the
   * title alone. `undefined` when that is none, or two. The main is not downloaded
   * for a volume with exactly the title when no other one here folds alike.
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

    const main = this.mainAt(stem);
    // A failed download stops the call: the main may name any volume here, for a
    // rename cut short leaves its files under a name its row does not have.
    const uuid = main && (await this.uuidOfMain(main));
    if (uuid === volumeUuid) return true;
    if (uuid && (await db.volumes.get(uuid))) return false;
    const other = Math.max(0, ...others.map(spelledSo));
    // Two rows with one series and title: either may take the backup of both.
    const sameTitles = others.every(
      (o) => o.series_title === row.series_title && o.volume_title === row.volume_title
    );
    if (own === 2 || own > other || (own > 0 && sameTitles)) return true;
    return own < other ? false : undefined;
  }

  /**
   * Are the files at `stem`, which no row here owns by `ownsFilesAt`, those of a volume
   * that is not on this device? So says a uuid in the main there. But an edited volume's
   * newer main keeps the uuid a server gave it: it is the volume's by its name or the title
   * in it. Or by what a rename cut short left: the title that one gives (to `newBasePath`),
   * which a change of case writes first, or without an archive the hash it filed.
   */
  private async isOfNoVolumeHere(
    stem: string,
    volumeTitle: string,
    volumeUuid: string,
    newBasePath = ''
  ): Promise<boolean> {
    const main = this.mainAt(stem);
    if (!main) return false;
    const blob = await this.downloadFile(main);
    const { uuid, title = '' } = await this.volumeInSidecar(main.path, blob);
    if (!uuid || uuid === volumeUuid) return false;
    const isSame = (a: string, b: string) => a.normalize('NFC') === b.normalize('NFC');
    if (isSame(basenameOfPath(stem), volumeTitle) || isSame(title, volumeTitle)) return false;
    const row = await db.volumes.get(volumeUuid);
    if (!row?.ocr_edited_at || !row.updated_ocr_sha256) return true;
    const isRespelled = stem !== newBasePath && isSameNameFolded(stem, newBasePath);
    if (isRespelled && isSame(title, basenameOfPath(newBasePath))) return false;
    return this.hasArchiveAt(stem) || row.updated_ocr_sha256 !== (await sha256Hex(blob));
  }

  /**
   * Did a rename to `newBasePath` move the volume there, though its last answer was lost?
   * The archive is there then, and a main with the volume's uuid, or with the hash filed
   * for it. That is the hash from before when the lost answer was the main's own: then it
   * is the one of this main with the titles the row still has.
   */
  private async hasMovedTo(newBasePath = '', volumeUuid = ''): Promise<boolean> {
    const main = this.mainAt(newBasePath);
    if (!main || !this.hasArchiveAt(newBasePath)) return false;
    const blob = await this.downloadFile(main);
    const { uuid } = await this.volumeInSidecar(main.path, blob);
    const row = await db.volumes.get(volumeUuid);
    if (!uuid || uuid === volumeUuid || !row?.updated_ocr_sha256) return uuid === volumeUuid;
    const { series_title, volume_title, updated_ocr_sha256 } = row;
    const provider = this.getActiveProvider()!;
    const before = await this.retitledCloudMain(provider, main, series_title, volume_title);
    return [await sha256Hex(blob), await sha256Hex(before)].includes(updated_ocr_sha256);
  }

  private hasArchiveAt(stem: string): boolean {
    return this.getAllCloudVolumes().some(
      ({ path }) => isCbzFile(path) && stripManagedFileExtension(normalizeCloudPath(path)) === stem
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
    const files = this.getCloudVolumesBySeries(folderTitle);
    const nameOf = await this.nameFoldAt(provider, basePath, files);
    const stem = files
      .filter((file) => isCbzFile(file.path))
      .map((file) => stripManagedFileExtension(normalizeCloudPath(file.path)))
      .find((base) => nameOf(base) === nameOf(basePath));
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
      isOwn = (await Promise.all(others.map(isElsewhere))).every(Boolean);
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
    return (await volumesForFoldedSeriesTitle(seriesTitle, normalizeVolumeTitleKey)).filter(
      (other) =>
        !other.isPlaceholder &&
        other.volume_uuid !== volumeUuid &&
        normalizeVolumeTitleKey(other.volume_title) === key &&
        (this.resolveCloudFolderTitle(other.series_title) === folderTitle ||
          !this.existsInCloud(other.series_title, other.volume_title))
    );
  }

  /** The main sidecar listed at `stem`: the plain one, which every reader takes, before a `.gz`. */
  private mainAt(stem: string): CloudFileMetadata | undefined {
    return this.getAllCloudVolumes()
      .filter(
        ({ path }) =>
          isMokuroSidecarPath(path) && stripManagedFileExtension(normalizeCloudPath(path)) === stem
      )
      .sort((a, b) => a.path.length - b.path.length)[0];
  }

  /** The volume uuid in a listed main sidecar; undefined when it cannot be read as one. */
  private async uuidOfMain(main: CloudFileMetadata): Promise<string | undefined> {
    return (await this.volumeInSidecar(main.path, await this.downloadFile(main))).uuid;
  }

  /** The volume a `.mokuro` file names; nothing when it cannot be read as one. */
  private async volumeInSidecar(
    path: string,
    blob: Blob
  ): Promise<{ uuid?: string; title?: string }> {
    // Lazily: the OCR-upgrade module sits on top of the sync stack.
    const { decodeMokuroSidecar } = await import('#lib/catalog/cloud-ocr-upgrade.js');
    try {
      const json = JSON.parse((await (await decodeMokuroSidecar(path, blob))?.text()) ?? '');
      const asString = (value: unknown) => (typeof value === 'string' ? value : undefined);
      return { uuid: asString(json?.volume_uuid), title: asString(json?.volume) };
    } catch {
      return {};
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

    const library = this.openLibrary(provider);
    const listed = await this.listBeforeRename(library, [oldSeriesTitle, newSeriesTitle]);

    // Nothing backed up → nothing remote to keep in sync. This must be
    // decided BEFORE the read-only gate so a read-only provider (anonymous
    // session, or auto-demoted after a write failure) never blocks a
    // purely-local rename.
    // The old folder as the CLOUD spells it, so every step below reads and
    // writes the folder that exists rather than the caller's local spelling of
    // it (see `resolveCloudFolderTitle`).
    const oldFolderTitle = this.resolveCloudFolderTitle(oldSeriesTitle);
    const staysPut =
      newVolumeTitle === oldVolumeTitle &&
      this.resolveCloudFolderTitle(newSeriesTitle) === oldFolderTitle;
    if (!staysPut && this.pageFolderOf(oldFolderTitle, oldVolumeTitle)) {
      throw pageFolderRefusal.renameVolume(provider);
    }
    let changed = 0;
    if (this.getManagedCloudFilesForVolume(oldFolderTitle, oldVolumeTitle).length > 0) {
      if (!listed) throw pageFolderRefusal.notChecked(provider, 'renamed');
      // The remote rename GATES the local commit (caller updates the DB only if
      // this resolves). A read-only provider cannot perform it, so fail loudly
      // rather than let the caller commit a local rename that diverges from the
      // unchanged remote.
      this.assertWritable(provider);

      changed = await this.renameVolumeFiles(
        library,
        oldFolderTitle,
        oldVolumeTitle,
        newSeriesTitle,
        newVolumeTitle,
        volumeUuid,
        options
      );
    }
    if (changed === 0) {
      if (volumeUuid && !staysPut) {
        await this.assertNameIsFree(provider, newSeriesTitle, newVolumeTitle, volumeUuid);
      }
      return 0;
    }

    if (oldFolderTitle !== newSeriesTitle) {
      // Sidecar first: while `series.json` is still there the old directory can
      // never be empty, so the prune below would always no-op.
      await this.cleanupSeriesFileIfFolderEmptied(library, oldFolderTitle);
      await this.pruneSeriesDirectoryIfEmpty(library, oldFolderTitle);
    }

    // The old folder's series.json still lists the moved volume (when other
    // volumes kept the folder alive), the new folder's needs the arrival —
    // and a plain retitle stales the entry in place. Rewrite both sides.
    await this.scheduleMetadataMaintenance([oldFolderTitle, newSeriesTitle]);

    return changed;
  }

  /**
   * The listing a rename goes by, without an index refresh (see `fetchAllCloudVolumes`).
   * While no page folder is known it lists the whole library. False = nothing in the
   * cloud may be renamed: no listing arrived, so a page folder may be there that this
   * device does not know of, or it is another account's by now.
   */
  private async listBeforeRename(
    { provider, isOpen }: OpenLibrary,
    seriesTitles: string[]
  ): Promise<boolean> {
    const listed =
      this.pageFoldersIn().length > 0
        ? await this.refreshListingFor(seriesTitles)
        : await this.listLibraryAnew(provider, false);
    return listed && isOpen();
  }

  /**
   * Refuse a new name for `files`, those of one volume, where a page folder has its own:
   * the folder itself, or a file it uses, which may be a layer: `Vol 1.5.mokuro` beside
   * the page folder `Vol 1`. Before the first write, and whatever `overwrite` says: that
   * answer was about a backup, not about a page folder. A main of the volume itself there is
   * what a rename that was cut short wrote.
   */
  private async assertNoPageFolderAt(
    provider: SyncProvider,
    files: CloudFileMetadata[],
    newFolderTitle: string,
    newVolumeTitle: string,
    volumeUuid?: string
  ): Promise<void> {
    const pageFolders = this.pageFoldersIn(newFolderTitle);
    if (pageFolders.length === 0) return;
    const baseOf = (file: CloudFileMetadata) => stripManagedFileExtension(file.path);
    const layerIds = files
      .filter((file) => baseOf(file) !== baseOf(files[0]))
      .map((file) => splitLayerSidecarName(basenameOfPath(file.path))?.layerId);
    const names = [newVolumeTitle, ...layerIds.map((id) => `${newVolumeTitle}.${id}`)];
    const listed = this.getCloudVolumesBySeries(newFolderTitle);
    const isUsed = (path: string) => pageFolderUsing(path, listed, pageFolders) !== null;
    for (const name of names) {
      const path = `${newFolderTitle}/${name}`;
      if (isUsed(path)) throw pageFolderRefusal.renameOnto(provider, name);
      const key = normalizeVolumeTitleKey(path);
      for (const file of listed) {
        if (normalizeVolumeTitleKey(baseOf(file)) !== key || !isUsed(file.path)) continue;
        if (volumeUuid && (await this.uuidOfMain(file)) === volumeUuid) continue;
        throw pageFolderRefusal.renameOnto(provider, name);
      }
    }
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
    { provider, isOpen }: OpenLibrary,
    seriesTitle: string
  ): Promise<void> {
    if (!provider.removeDirectoryIfEmpty || !isOpen()) return;
    // Google Drive cannot see files this app did not make: to it, a folder of
    // page folders can look empty.
    if (this.pageFoldersIn(seriesTitle).length > 0) return;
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
   */
  private async renameVolumeFiles(
    library: OpenLibrary,
    oldSeriesTitle: string,
    oldVolumeTitle: string,
    newSeriesTitle: string,
    newVolumeTitle: string,
    volumeUuid?: string,
    options?: { overwrite?: boolean }
  ): Promise<number> {
    const { provider } = library;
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
    const managedFiles = await this.getSweepableCloudFilesForVolume(
      oldSeriesTitle,
      oldVolumeTitle,
      volumeUuid,
      { refuseUnclear: true, newBasePath }
    );
    if (managedFiles.length === 0) {
      return 0;
    }
    await this.assertNoPageFolderAt(
      provider,
      managedFiles,
      newFolderTitle,
      newVolumeTitle,
      volumeUuid
    );

    // OCR layer files (`<title>.<id>.mokuro`) are content-agnostic to the
    // rename (attachment is by filename) and are MOVED like the archive and
    // cover — never regenerated, never deleted as "the stale .mokuro".
    //
    // They are found by the name the cloud has: another volume's may fold alike.
    const pathOf = (file: CloudFileMetadata) => normalizeCloudPath(file.path);
    const listedBase = stripManagedFileExtension(pathOf(managedFiles[0]));
    const listedName = listedBase.slice(normalizeCloudPath(oldSeriesTitle).length + 1);
    // Which of the managed files are layers their names say, never the list: one that
    // landed since has other records, and a layer missing there would pass for a main.
    const layerDestinations = new Map<CloudFileMetadata, string>();
    for (const file of managedFiles) {
      const layer = splitLayerSidecarName(basenameOfPath(file.path));
      if (!layer || stripManagedFileExtension(pathOf(file)) === listedBase) continue;
      layerDestinations.set(file, `${newBasePath}.${layer.layerId}.mokuro${layer.gz ? '.gz' : ''}`);
    }
    const managedIds = new Set(managedFiles.map((file) => file.fileId));
    const unvouched = layerFilesOfVolume(this.volumeFilesIn(oldSeriesTitle), listedName)
      .map(({ file }) => file)
      .filter((file) => !managedIds.has(file.fileId));
    const unvouchedLayers = new Set(unvouched.map((file) => file.fileId));
    // A Local Folder that could not remove the original left a layer's copy at the new
    // name. It is nothing to move, but in the way there, as the copy of a cover is.
    for (const [copy, path] of layerDestinations) {
      const isCopy =
        pathOf(copy) === path &&
        [...layerDestinations].some(
          ([file, to]) => to === path && pathOf(file) !== path && file.size === copy.size
        );
      if (!isCopy) continue;
      layerDestinations.delete(copy);
      managedFiles.splice(managedFiles.indexOf(copy), 1);
    }
    const isLayerFile = (file: CloudFileMetadata) => layerDestinations.has(file);
    const isPrimaryMokuro = (file: CloudFileMetadata) =>
      isMokuroSidecarPath(file.path) && !isLayerFile(file);

    // Regenerate the fresh .mokuro FIRST (no remote mutation yet), built with
    // the new names (overrides — the DB still holds the old ones until this
    // gate clears). Only the .mokuro embeds the title, so it's the one file we
    // regenerate rather than move.
    const hasCloudMokuro = managedFiles.some(isPrimaryMokuro);
    let freshMokuroBlob: Blob | null = null;
    // A metadata-only volume has no OCR here to rebuild the sidecar from, so
    // there is nothing to read and the gate below turns it into a clear error.
    const volumeRow = volumeUuid ? await db.volumes.get(volumeUuid) : undefined;
    const volumeIsMetadataOnly = volumeUuid
      ? isMetadataOnly(volumeRow ?? ({} as VolumeMetadata))
      : false;
    // An edited volume whose cloud main moved on past the OCR it was edited on
    // (the upgrade filed the newer one as `updated-ocr`): its `original`
    // snapshot is that older OCR, and rebuilt from it the main would put the
    // older OCR back over the newer for every account. The cloud's own main
    // is kept instead, under the new names.
    const cloudMain =
      volumeRow?.ocr_edited_at && volumeRow.updated_ocr_sha256
        ? (managedFiles.find((f) => isPrimaryMokuro(f) && !/\.gz$/i.test(f.path)) ??
          managedFiles.find(isPrimaryMokuro))
        : undefined;
    if (volumeUuid && cloudMain) {
      // Throws before any write: a main that cannot be read is not renamed.
      freshMokuroBlob = await this.retitledCloudMain(
        provider,
        cloudMain,
        newSeriesTitle,
        newVolumeTitle
      );
    } else if (volumeUuid && !volumeIsMetadataOnly) {
      // Model output (D4): an edited volume's regenerated main sidecar comes
      // from its `original` snapshot; the primary only when it has none.
      const sidecars = await generateVolumeSidecarsFromDb(
        volumeUuid,
        { seriesTitle: newSeriesTitle, volumeTitle: newVolumeTitle },
        { cloud: true, editedFallbackToPrimary: true }
      );
      freshMokuroBlob = sidecars.mokuro?.blob ?? null;
    }

    // GATE (before any remote write): an OCR volume that already has a .mokuro
    // in the cloud but whose sidecar we COULDN'T regenerate (e.g. volume_ocr
    // row missing — a DB inconsistency, or a metadata-only volume whose OCR is
    // simply not on this device) must not be renamed. Moving its stale sidecar
    // would silently revert the rename on re-download — the exact bug this
    // fixes — so fail loudly while nothing has changed.
    if (volumeUuid && hasCloudMokuro && !freshMokuroBlob) {
      throw new ProviderError(
        volumeIsMetadataOnly
          ? 'Cannot rename: this volume is not on this device — download it first'
          : 'Cannot rename: the OCR sidecar could not be regenerated (volume_ocr data missing)',
        provider.type,
        'SIDECAR_REGEN_FAILED'
      );
    }

    const newMainPath = `${newBasePath}.mokuro`;
    const isOwnUuid = async (uuid: string | undefined): Promise<boolean> => {
      if (!volumeUuid || uuid === undefined) return false;
      if (uuid === volumeUuid) return true;
      // An edited volume's newer cloud main keeps the uuid a server gave it.
      return (
        !!freshMokuroBlob &&
        uuid === (await this.volumeInSidecar(newMainPath, freshMokuroBlob)).uuid
      );
    };

    // GATE (before any remote write): `Vol 1.5` is a title, and what layer `5` of `Vol 1`
    // is called. So `Vol 1.5.mokuro` reads as that layer while no `Vol 1.5.cbz` is listed,
    // as after a rename to `Vol 1.5` that was cut short. The title in it tells: a main is
    // no layer to move, whatever row here vouches for it, and the gate below decides about
    // it. A layer there would be lost under the new main.
    for (const file of [...layerDestinations.keys(), ...unvouched]) {
      if (!isSameNameFolded(stripManagedFileExtension(file.path), newBasePath)) continue;
      const name = basenameOfPath(file.path);
      const { uuid, title } = await this.volumeInSidecar(file.path, await this.downloadFile(file));
      const isMain = namesItself(name, title);
      if (unvouchedLayers.has(file.fileId)) {
        if (isMain) continue;
        throw new ProviderError(
          `Couldn't rename: '${name}' in the cloud has the name this volume's text would get, ` +
            `and it may be an OCR layer from another device. ` +
            `Choose another title, or remove that file first.`,
          provider.type,
          'DUPLICATE_FILES'
        );
      }
      // With the uuid of no volume here it may be a layer some tool made: refused below.
      if (isMain && uuid && ((await isOwnUuid(uuid)) || (await db.volumes.get(uuid)))) {
        layerDestinations.delete(file);
        managedFiles.splice(managedFiles.indexOf(file), 1);
      }
    }
    // A layer whose id ends the old or the new title would take the name of a main, now or
    // at a later rename, when the title in it reads as a main's too. The `original` snapshot
    // of an edited volume cannot be deleted, so it is refused only where the names meet now.
    if (normalizeVolumeTitleKey(listedName) !== normalizeVolumeTitleKey(newVolumeTitle)) {
      for (const [file, path] of layerDestinations) {
        const name = basenameOfPath(file.path);
        const { layerId } = splitLayerSidecarName(name)!;
        const ending = `.${layerId}`;
        const endsOldTitle = foldStem(listedName).endsWith(ending);
        if (!endsOldTitle && !foldStem(newVolumeTitle).endsWith(ending)) continue;
        const isOriginal = layerId === 'original';
        const namesMeet =
          isSameNameFolded(stripManagedFileExtension(file.path), newBasePath) ||
          isSameNameFolded(stripManagedFileExtension(path), listedBase);
        if (isOriginal && !namesMeet) continue;
        const wayOut = isOriginal
          ? 'Choose another title.'
          : `${endsOldTitle ? 'Delete' : 'Choose another title, or delete'} that layer first.`;
        throw new ProviderError(
          `Couldn't rename: the OCR layer '${name}' in the cloud can't be told apart from ` +
            `the text of a volume whose title ends in '${ending}'. ${wayOut}`,
          provider.type,
          'DUPLICATE_FILES'
        );
      }
    }

    let changed = 0;

    // GATE (before any remote write): Drive and MEGA can hold two files of one
    // name, and they cannot both take the new one. Refused at the second move,
    // the rename would be half done, and an overwrite would then clear the
    // files it had already moved.
    const destinationOf = (file: CloudFileMetadata) =>
      layerDestinations.get(file) ?? `${newBasePath}${managedExtensionOf(file.path)}`;
    const moves = managedFiles.filter((f) => !freshMokuroBlob || !isPrimaryMokuro(f));
    const destinations = moves.map(destinationOf);
    const duplicate = moves.find((file, i) => destinations.indexOf(destinationOf(file)) !== i);
    if (duplicate) {
      const name = basenameOfPath(duplicate.path);
      const first = basenameOfPath(moves[destinations.indexOf(destinationOf(duplicate))].path);
      throw new ProviderError(
        first === name
          ? `Couldn't rename: the cloud holds two copies of '${name}'. ` +
              `Remove one ("Clean Duplicates" in the series' list view), then rename again.`
          : `Couldn't rename: '${first}' and '${name}' in the cloud would get the same name. ` +
              `Remove one of them there, then rename again.`,
        provider.type,
        'DUPLICATE_FILES'
      );
    }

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
    // changed, overwrite or not.
    //
    // Neither view holds the volume's OWN files: the destination is looked up
    // by the folded title too, so a volume renamed to another spelling of its
    // name finds itself there.
    //
    // Both compare names as the store does: where it ignores case, `Vol 2.cbz`
    // is the file a rename to `vol 2` lands on, elsewhere it is not in the way.
    // Two unicode forms of one name are the same name everywhere.
    const ownIds = new Set(managedFiles.map((f) => f.fileId));
    const others = this.getCloudVolumesBySeries(newFolderTitle).filter(
      (file) => !ownIds.has(file.fileId)
    );
    const newStem = `${newBasePath}.`;
    const nameOf = await this.nameFoldAt(provider, newBasePath, others);

    // The sweepable set is found by a wider fold (spaces too), so it is kept to
    // the files at the new name. A layer of this volume no row here vouches for
    // stays where it is, though the row of a volume that folds alike may.
    const sweepablePaths = new Set(
      (await this.getSweepableCloudFilesForVolume(newSeriesTitle, newVolumeTitle)).map(pathOf)
    );
    const destinationFiles = others.filter(
      (file) =>
        nameOf(stripManagedFileExtension(pathOf(file))) === nameOf(newBasePath) ||
        (sweepablePaths.has(pathOf(file)) &&
          nameOf(pathOf(file)).startsWith(nameOf(newStem)) &&
          !(unvouchedLayers.has(file.fileId) && pathOf(file).startsWith(`${listedBase}.`)))
    );
    const occupantsOf = (path: string) =>
      others.filter((file) => nameOf(pathOf(file)) === nameOf(path));

    // Whose files are they? A rename writes the main first, so the uuid in it
    // tells: this volume's, and a rename that was cut short goes on. What stands
    // there is its own then, perhaps the only copy. Any other main, or one that
    // cannot be read, is another volume's.
    const mainsThere = [newMainPath, `${newMainPath}.gz`].flatMap(occupantsOf);
    let continues = false;
    for (const main of volumeUuid ? mainsThere : []) {
      if (await isOwnUuid(await this.uuidOfMain(main))) continues = true;
    }

    // With no main there, a file as large as the one to move may be its copy.
    const mayBeCopy = (there: CloudFileMetadata, file: CloudFileMetadata) =>
      mainsThere.length === 0 && there.size === file.size;
    const blockedLayer = [...layerDestinations].find(([layer, path]) =>
      occupantsOf(path).some((file) => !destinationFiles.includes(file) && !mayBeCopy(file, layer))
    );
    if (blockedLayer && !continues) {
      throw new ProviderError(
        `A file already exists at '${blockedLayer[1]}' in the cloud`,
        provider.type,
        'TARGET_EXISTS'
      );
    }
    const toMove = managedFiles.filter(
      (file) => !isPrimaryMokuro(file) && pathOf(file) !== destinationOf(file)
    );
    const landsOn = (file: CloudFileMetadata) => occupantsOf(destinationOf(file));
    // Going on, a file as large as the one to move is its copy, whose original
    // could not be removed (Local Folder). Any other may be another volume's yet.
    const inTheWay = toMove.flatMap((file) =>
      landsOn(file).filter((there) => !continues || there.size !== file.size)
    );
    const archiveThere = destinationFiles.some((file) => isCbzFile(file.path));
    if (continues && archiveThere && inTheWay.length > 0) {
      // This volume's archive has moved already. Files its title only folds onto
      // stood beside it, unless the main there names this volume too.
      const localStem = `${volumeRow?.series_title}/${volumeRow?.volume_title}.`;
      const main = managedFiles.find(isPrimaryMokuro);
      if (
        !managedFiles.some((file) => pathOf(file).startsWith(localStem)) &&
        (main && (await this.uuidOfMain(main))) !== volumeUuid
      ) {
        return 0;
      }
    }
    // An archive there is another volume's even when no file of this one lands on
    // it: a rename moves its own archive last, and a main alone would replace that
    // volume's OCR. Only with no main there may an archive under another spelling
    // of this volume's name be its own, for then the main moves last.
    const isRespelling = isSameNameFolded(listedBase, newBasePath);
    const collision =
      inTheWay.length > 0 ||
      (archiveThere && !continues && !(mainsThere.length === 0 && isRespelling));
    if (collision && !options?.overwrite) {
      throw new ProviderError(
        `A backup already exists at '${newBasePath}' in the cloud`,
        provider.type,
        'TARGET_EXISTS'
      );
    }
    // Clear the names the moves below take. Confirmed by the user, all of another
    // volume's backup goes; of this volume's own only what is replaced. Its own it
    // is by the main, or with none there by a file as large as the one to move.
    //
    // The main there stays until the new one is written over it. Else an overwrite
    // cut short can leave the folder empty, and the next try would fold its name on
    // to another folder (`s` to `S`) and ask to replace a volume of that one.
    const mainThere = freshMokuroBlob && others.find((file) => pathOf(file) === newMainPath);
    const ownThere =
      continues || toMove.some((file) => landsOn(file).some((there) => mayBeCopy(there, file)));
    const cleared = ownThere
      ? toMove.flatMap(landsOn)
      : collision
        ? destinationFiles.filter((file) => file !== mainThere)
        : [];
    for (const file of cleared) {
      if (await this.deleteFileIdempotent(library, file)) changed++;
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
    //    A main the new name only respells (`Vol 1` to `vol 1`) is written
    //    over where it is listed, and step 3 moves it instead of deleting it:
    //    a case-insensitive store has ONE file for both names. Unless the
    //    store lists another file at the new name, so holds both. With no plain
    //    main listed it is written beside the other files, which such a store
    //    leaves at the old spelling: apart, no lookup finds both.
    const respells = isRespelling && !mainThere;
    const respelledMain =
      freshMokuroBlob && respells
        ? managedFiles.find((f) => isPrimaryMokuro(f) && isSameNameFolded(f.path, newMainPath))
        : undefined;
    let writtenMain: CloudFileMetadata | undefined;
    if (freshMokuroBlob) {
      const mainPath = respelledMain
        ? normalizeCloudPath(respelledMain.path)
        : respells
          ? `${listedBase}.mokuro`
          : newMainPath;
      this.assertOpen(library);
      const uploaded = await this.sendFile(library, mainPath, freshMokuroBlob);
      writtenMain = uploadCacheEntry(provider.type, mainPath, freshMokuroBlob.size, uploaded);
      const writtenOver = respelledMain ?? mainThere;
      if (
        writtenOver &&
        writtenOver.fileId !== uploaded.fileId &&
        provider.type !== 'google-drive'
      ) {
        // MEGA replaces a file by a new one: the old entry names nothing now.
        // On Drive another id is a second copy, still there until step 3.
        this.cacheOf(library)?.removeById?.(writtenOver.fileId);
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
    } else {
      for (const file of managedFiles) {
        if (!isPrimaryMokuro(file)) continue;
        await this.moveFile(library, file, `${newBasePath}${managedExtensionOf(file.path)}`);
        changed++;
      }
    }

    // 2. Move the layers, then the cover, then the archive LAST. Their content
    //    is name-agnostic. Move errors PROPAGATE — the destructive step 3 must
    //    never run after a failed move. Retry convergence needs no
    //    error-swallowing here: a file moved by a prior attempt is simply
    //    absent from the old path after the fresh fetch, so it never
    //    re-enters these loops.
    for (const file of managedFiles) {
      if (!isLayerFile(file)) continue;
      await this.moveFile(library, file, layerDestinations.get(file)!);
      changed++;
    }
    const movedByName = managedFiles.filter(
      (file) => !isLayerFile(file) && !isMokuroSidecarPath(file.path)
    );
    const archivesLast = [
      ...movedByName.filter((file) => !isCbzFile(file.path)),
      ...movedByName.filter((file) => isCbzFile(file.path))
    ];
    for (const file of archivesLast) {
      await this.moveFile(library, file, `${newBasePath}${managedExtensionOf(file.path)}`);
      changed++;
    }

    // 3. DESTRUCTIVE, LAST: drop the stale .mokuro now that the fresh one is
    //    up and everything else has moved. Never the file step 1 wrote: that
    //    one takes the new spelling. By its path, since the upload kept that
    //    file's id or replaced it; on Drive by its id, which an upload keeps,
    //    since a second main can stand at the same path.
    if (writtenMain) {
      for (const file of managedFiles) {
        if (!isPrimaryMokuro(file)) continue;
        const isWritten =
          provider.type === 'google-drive'
            ? file.fileId === writtenMain.fileId
            : normalizeCloudPath(file.path) === writtenMain.path;
        if (isWritten) continue;
        if (await this.deleteFileIdempotent(library, file)) changed++;
      }
      if (writtenMain.path !== newMainPath) {
        await this.moveFile(library, writtenMain, newMainPath);
      }
    }

    // (Old-directory pruning happens in the public entry points AFTER all of
    // a rename's volumes are processed — see pruneSeriesDirectoryIfEmpty.)

    return changed;
  }

  /**
   * How the store compares names, for one volume name among `files`. It is asked only
   * when a file there has that name in another case. Two unicode forms are one name
   * everywhere.
   */
  private async nameFoldAt(
    provider: SyncProvider,
    basePath: string,
    files: CloudFileMetadata[]
  ): Promise<(path: string) => string> {
    const stem = `${basePath}.`;
    const respelled = files
      .map((file) => ({ file, path: normalizeCloudPath(file.path) }))
      .find(({ path }) => !path.startsWith(stem) && foldStem(path).startsWith(foldStem(stem)));
    return respelled && (await this.ignoresCase(provider, respelled.file))
      ? foldStem
      : (path) => path.normalize('NFC');
  }

  /**
   * Is `Vol 1.cbz` also `vol 1.cbz` to the store? Drive and MEGA go by id, and
   * OneDrive ignores case. A WebDAV server or a disk may do either, so it is
   * asked for `listed`, a file of its listing, by another spelling. Never read
   * off the listing: two spellings there prove it only while both are there.
   */
  private async ignoresCase(provider: SyncProvider, listed: CloudFileMetadata): Promise<boolean> {
    if (provider.type === 'google-drive' || provider.type === 'mega') return false;
    if (provider.type === 'onedrive' || !provider.statFile) return true;
    const respelled = listed.fileId.replace(/[^.]+$/, (extension) => {
      const upper = extension.toUpperCase();
      return extension === upper ? extension.toLowerCase() : upper;
    });
    return (await provider.statFile({ ...listed, fileId: respelled })) !== null;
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
    // Assigned in place, so the keys keep the order the file has.
    json.title = seriesTitle;
    json.volume = volumeTitle;
    return new Blob([JSON.stringify(json)], { type: 'application/json' });
  }

  /**
   * renameFile + cache update. Errors propagate untouched: a NOT_FOUND during
   * a move is a GENUINE failure on every provider (an already-moved file is
   * absent from the fresh source listing and never reaches here; WebDAV
   * additionally converges internally), so nothing may be swallowed — the
   * destructive delete step must never run after a failed move.
   *
   * One answer is no failure: TARGET_EXISTS for another spelling of the file's
   * own name from WebDAV, while the listing shows no file spelled so. What the
   * server found by that path is the file itself (it compares names without
   * case). It keeps its listed spelling, which every lookup folds. The other
   * providers tell the file from an occupant, so their answer is a refusal.
   */
  private async moveFile(
    library: OpenLibrary,
    file: CloudFileMetadata,
    newPath: string
  ): Promise<void> {
    this.assertOpen(library);
    const { provider } = library;
    let updated: CloudFileMetadata;
    try {
      updated = await provider.renameFile(file, newPath);
    } catch (error) {
      const foundItself =
        error instanceof ProviderError &&
        error.code === 'TARGET_EXISTS' &&
        provider.type === 'webdav' &&
        isSameNameFolded(file.path, newPath) &&
        !this.getAllCloudVolumes().some((other) => normalizeCloudPath(other.path) === newPath);
      if (foundItself) return;
      throw error;
    }
    this.replaceCachedFile(library, file, updated);
  }

  /**
   * deleteFile, treating an already-gone target as success — absence IS the
   * postcondition of a delete, which is why this is safe here and NOT for
   * moves. Only the provider's typed NOT_FOUND counts. Returns whether it
   * actually deleted.
   */
  private async deleteFileIdempotent(
    library: OpenLibrary,
    file: CloudFileMetadata
  ): Promise<boolean> {
    try {
      await this.deleteListed(library, file);
      return true;
    } catch (error) {
      if (isAlreadyGoneError(error)) {
        // Already deleted by a prior attempt — drop the stale cache entry so
        // it stops advertising a file that no longer exists.
        this.cacheOf(library)?.removeById?.(file.fileId);
        return false;
      }
      throw error;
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

    const library = this.openLibrary(provider);
    const listed = await this.listBeforeRename(library, [oldSeriesTitle, newSeriesTitle]);

    // The OLD folder as the cloud spells it. Everything below reads that folder
    // — the file list, the gates built from its paths, the per-volume renames,
    // the sidecar carry-over and the empty-directory prune — so it is resolved
    // once, here, and never re-derived from the caller's (local) spelling.
    const oldFolderTitle = this.resolveCloudFolderTitle(oldSeriesTitle);
    if (this.pageFoldersIn(oldFolderTitle).length > 0) {
      throw pageFolderRefusal.renameSeries(provider);
    }
    const existingFiles = this.getCloudVolumesBySeries(oldFolderTitle);
    if (existingFiles.length === 0) {
      // Nothing backed up under the old title — decided BEFORE the read-only
      // gate so a read-only provider never blocks a purely-local rename.
      for (const { volumeUuid, volumeTitle } of volumes ?? []) {
        await this.assertNameIsFree(provider, newSeriesTitle, volumeTitle, volumeUuid);
      }
      return allRenamed();
    }
    if (!listed) throw pageFolderRefusal.notChecked(provider, 'renamed');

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
      // Each volume is known by the name its own rename will find it under, which
      // is asked here: an unclear one would stop the series half way. A store that
      // ignores case keeps the listed spelling when a volume is renamed.
      const baseOf = (file: CloudFileMetadata) =>
        stripManagedFileExtension(normalizeCloudPath(file.path));
      const newFolderTitle = this.resolveCloudFolderTitle(newSeriesTitle);
      const stays = newFolderTitle === oldFolderTitle;
      const ownBases = await Promise.all(
        volumes.map(async ({ volumeUuid, volumeTitle }) => {
          const own = await this.getSweepableCloudFilesForVolume(
            oldFolderTitle,
            volumeTitle,
            volumeUuid,
            { refuseUnclear: true, stays }
          );
          if (own.length > 0) {
            await this.assertNoPageFolderAt(provider, own, newFolderTitle, volumeTitle, volumeUuid);
            return baseOf(own[0]);
          }
          if (newFolderTitle !== oldFolderTitle) {
            await this.assertNameIsFree(provider, newSeriesTitle, volumeTitle, volumeUuid);
          }
        })
      );
      const cloudBases = ownBases.map(
        (own, index) => own ?? normalizeCloudPath(`${oldFolderTitle}/${volumes[index].volumeTitle}`)
      );
      const knownBases = new Set(cloudBases);
      const nameAt = (base: string) => base.slice(normalizeCloudPath(oldFolderTitle).length + 1);
      // A layer file (`<Volume>.<id>.mokuro`) strips to `<Volume>.<id>`, which
      // names no volume: placed by the folder's archives — or, with its
      // archive unlisted, by the LOCAL title — as the per-volume rename places
      // it, it is its volume's, never a cloud-only one.
      const directFiles = this.filesInFolder(oldFolderTitle);
      const knownLayerFiles = new Set(
        cloudBases.flatMap((base) =>
          layerFilesOfVolume(directFiles, nameAt(base)).map((l) => l.file.fileId)
        )
      );
      // Nor is one that an earlier try left behind, since no row here vouches for it:
      // files of its volume stand in the new folder already.
      const movedKeys = new Set(
        this.filesInFolder(newFolderTitle).map((file) =>
          normalizeVolumeTitleKey(stripManagedFileExtension(basenameOfPath(file.path)))
        )
      );
      const wasLeftBehind = (file: CloudFileMetadata) => {
        const layer = splitLayerSidecarName(basenameOfPath(file.path));
        return layer !== null && movedKeys.has(normalizeVolumeTitleKey(layer.stem));
      };
      const cloudOnlyBases = [
        ...new Set(
          existingFiles
            // The series' own sidecar belongs to no volume — it is rewritten at
            // the new title below, so it must not read as a cloud-only volume.
            .filter(
              (file) =>
                !isSeriesFilePath(file.path) &&
                !knownLayerFiles.has(file.fileId) &&
                !wasLeftBehind(file)
            )
            .map(baseOf)
            .filter((base) => !knownBases.has(base))
        )
      ];
      if (cloudOnlyBases.length > 0) {
        const names = cloudOnlyBases.map(nameAt);
        const shown = names.slice(0, 3).join(', ') + (names.length > 3 ? ', …' : '');
        throw new ProviderError(
          `Series not renamed: ${names.length} backed-up volume(s) in this series ` +
            `are not in your local library (${shown}). Download them first, then rename the series.`,
          provider.type,
          'CLOUD_ONLY_VOLUMES'
        );
      }

      // GATE (before any remote write): Drive and MEGA can hold two files of one name.
      // Their volume would be refused (`renameVolumeFiles`) after others had moved.
      const listedOnce = new Set<string>();
      for (const file of existingFiles) {
        if (isMokuroSidecarPath(file.path) || isSeriesFilePath(file.path)) continue;
        const path = normalizeCloudPath(file.path);
        if (listedOnce.has(path)) {
          throw new ProviderError(
            `Series not renamed: the cloud holds two copies of '${basenameOfPath(path)}'. ` +
              `Remove one ("Clean Duplicates" in the series' list view), then rename again.`,
            provider.type,
            'DUPLICATE_FILES'
          );
        }
        listedOnce.add(path);
      }

      // GATE (before any remote write): two volumes whose titles are one name to the
      // store, or differ only in unicode form (see `nameOf` in `renameVolumeFiles`).
      // The second would be refused after the first had moved. Two of one title pass
      // when they share one backup.
      const backedUp = volumes
        .map(({ volumeTitle: title }, index) => ({ title, base: ownBases[index] }))
        .filter(({ base }) => base !== undefined);
      const twinBy = (nameOf: (title: string) => string) =>
        backedUp.find(({ title, base }, index) =>
          backedUp
            .slice(0, index)
            .some(
              (other) =>
                (other.title !== title || other.base !== base) &&
                nameOf(other.title) === nameOf(title)
            )
        )?.title;
      let twin = twinBy((title) => title.normalize('NFC'));
      if (!twin && twinBy(foldStem) && (await this.ignoresCase(provider, existingFiles[0]))) {
        twin = twinBy(foldStem);
      }
      if (twin) {
        throw new ProviderError(
          `Series not renamed: another of its volumes has almost the same name as '${twin}', ` +
            `and they can't be told apart. Rename one of them first, then rename the series.`,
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
        .filter((volume, index) => {
          const row = localRows[index];
          if (!row || !isMetadataOnly(row)) return false;
          // Image-only volumes have no sidecar to regenerate — they move fine.
          if (!row.mokuro_version?.trim()) return false;
          return existingFiles.some(
            (file) => isMokuroSidecarPath(file.path) && baseOf(file) === ownBases[index]
          );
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
            library,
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
        await this.moveSeriesFileAfterRename(library, oldFolderTitle, newSeriesTitle);
      }

      // ONE prune attempt after the whole fan-out (not per volume): the
      // provider server-checks emptiness, so this is safe even when some
      // volumes failed and their files still occupy the old directory.
      if (result.renamedVolumeUuids.length > 0) {
        await this.pruneSeriesDirectoryIfEmpty(library, oldFolderTitle);
        // The moved series.json still says "series_title": old name inside it,
        // and the catalog still lists the old folder. Rewrite both.
        await this.scheduleMetadataMaintenance([oldFolderTitle, newSeriesTitle]);
      }

      return result;
    }

    // A folder moved as a whole says nothing about which of its files land on
    // what a page folder over there uses.
    const [held] = this.pageFoldersIn(this.resolveCloudFolderTitle(newSeriesTitle));
    if (held) throw pageFolderRefusal.renameOnto(provider, pageFolderTitle(held));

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

    const cache = this.cacheOf(library);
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

  /**
   * Volume titles the cloud listing shows DIRECTLY in a series folder: its
   * archives and its page folders. What an index may keep an entry for.
   */
  private cloudVolumeTitles(seriesTitle: string): Set<string> {
    const titles = this.archiveTitles(seriesTitle);
    for (const folder of this.pageFoldersIn(seriesTitle)) titles.add(pageFolderTitle(folder));
    return titles;
  }

  /** The `.cbz` archives among them. */
  private archiveTitles(seriesTitle: string): Set<string> {
    const titles = new Set<string>();
    for (const file of this.filesInFolder(seriesTitle)) {
      const path = normalizeCloudPath(file.path);
      if (!path.toLowerCase().endsWith('.cbz')) continue;
      const basename = path.split('/').pop();
      if (basename) titles.add(basename.slice(0, -4));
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
    return index.foldedFolders.get(key)?.[0] ?? seriesTitle;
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
    const foldedPageFolders = new Map<string, PageFolder[]>();
    const addFolder = (folderKey: string, folder: string) => {
      const folders = foldedFolders.get(folderKey);
      if (!folders) foldedFolders.set(folderKey, [folder]);
      else if (!folders.includes(folder)) folders.push(folder);
    };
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
      if (parts.length === 2) addFolder(folderKey, parts[0]);
      if (parts.length === 2 && path.toLowerCase().endsWith('.cbz')) {
        const name = stripManagedFileExtension(parts[1]);
        const archiveKey = `${folderKey}\n${normalizeVolumeTitleKey(name)}`;
        const archives = foldedArchives.get(archiveKey);
        if (archives) archives.push(file);
        else foldedArchives.set(archiveKey, [file]);
      }
    }
    // A page folder is a volume of its series like an archive, and a series may
    // hold nothing else: its images are not in the file listing.
    for (const pageFolder of this.pageFoldersIn()) {
      const [folder] = pageFolder.path.split('/');
      const folderKey = normalizeVolumeTitleKey(folder);
      firstSegments.add(folder);
      addFolder(folderKey, folder);
      const key = `${folderKey}\n${normalizeVolumeTitleKey(pageFolderTitle(pageFolder))}`;
      foldedPageFolders.set(key, [...(foldedPageFolders.get(key) ?? []), pageFolder]);
    }
    // Two folders CAN fold alike ("One Piece" beside "ONE  PIECE" on a
    // case-sensitive backend). Neither is more correct, but the pick must be
    // stable across listings — alternating would publish half an index to each —
    // so it is ordered, not first-seen.
    for (const folders of foldedFolders.values()) folders.sort(naturalSort);

    this.folderIndex = {
      revision,
      firstSegments,
      foldedFolders,
      foldedArchives,
      foldedPageFolders
    };
    return this.folderIndex;
  }

  /**
   * Volume titles the cloud listing shows in a series folder, as archives or as
   * page folders, found by {@link resolveCloudFolderTitle} so a caller holding
   * the local spelling of a decomposed folder still sees them. For "is it still
   * in the cloud"; a reason to WRITE needs an archive ({@link archiveTitles}).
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
   *    listed on its own (`listSeriesFolder`: OneDrive, WebDAV and a Local
   *    Folder list that folder; MEGA filters the tree it holds, no request) and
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
    } else if (cache.replaceFolderEntries && (provider.listSeriesFolder || provider.listFolder)) {
      // With its page folders where the provider can tell them.
      const list = async () =>
        provider.listSeriesFolder
          ? provider.listSeriesFolder(folder)
          : await provider.listFolder!(folder);
      if (!(await cache.replaceFolderEntries(folder, list))) return null;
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
   * listing deletes other devices' volumes), or the folder has no volume at
   * all, archive or page folder (an index never describes an empty folder).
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

    // The index describes a folder of volumes: with none in it there is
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
      folderTitle,
      this.pageFoldersIn(folderTitle)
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
   * a read-only provider, or the assembly gates (unloaded cache, a folder
   * without volumes) say a write would be `'skipped'` anyway.
   *
   * `cloudTitleKeys` are the volumes with an ARCHIVE, `pageFolderTitleKeys`
   * (when there are any) those with a page folder alone: a write keeps them,
   * but they are never a reason for one (an older reader prunes them, and the
   * two would rewrite the file against each other for ever).
   */
  async previewSeriesFileBuild(
    seriesTitle: string,
    existing: SeriesFile | undefined
  ): Promise<
    | {
        built: SeriesFile | undefined;
        cloudTitleKeys: Set<string>;
        pageFolderTitleKeys?: Set<string>;
      }
    | undefined
  > {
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
    const cloudTitleKeys = new Set(
      [...this.archiveTitles(inputs.folderTitle)].map(normalizeVolumeTitleKey)
    );
    const pageFolderKeys = [...inputs.cloudTitles]
      .map(normalizeVolumeTitleKey)
      .filter((key) => !cloudTitleKeys.has(key));
    return {
      built,
      cloudTitleKeys,
      ...(pageFolderKeys.length > 0 ? { pageFolderTitleKeys: new Set(pageFolderKeys) } : {})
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
   * A folder the listing shows no volume in is `'skipped'`: the index belongs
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
    const library = this.openLibrary(provider);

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
    // Put together from one account's listing: nothing for another.
    if (!library.isOpen()) return 'skipped';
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

  /** Every FOLDER the current listing shows a volume in, archive or page folder (never derived). */
  private cloudSeriesTitles(): Set<string> {
    const titles = new Set<string>();
    for (const file of this.getAllCloudVolumes()) {
      const parts = normalizeCloudPath(file.path).split('/');
      if (parts.length !== 2) continue;
      if (!parts[1].toLowerCase().endsWith('.cbz')) continue;
      titles.add(parts[0]);
    }
    for (const folder of this.pageFoldersIn()) titles.add(folder.path.split('/')[0]);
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
    library: OpenLibrary,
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
      // The index of this library is nothing to the account that is signed in by now.
      if (!library.isOpen()) return;
      const outcome = await this.writeSeriesFile(newSeriesTitle, {
        localSeriesTitle: oldFolderTitle
      });
      // Retire the old file once the new one exists — or when the old folder
      // holds no archive any more (a stale sidecar with nothing to index). A
      // skipped write while the old folder still lists archives means the
      // moved files have not surfaced under the new title yet; keeping the old
      // index beats leaving the series with none until the next backup. A
      // server that compiles `series.json` refuses the DELETE and retires the
      // old folder's copy itself (see `cleanupSeriesFileIfFolderEmptied`), and
      // a page folder that stayed behind still needs it.
      if (this.getActiveProvider()?.getStatus().serverCompilesMetadata === true) return;
      if (this.pageFoldersIn(oldFolderTitle).length > 0) return;
      const oldFolderStillHasArchive = this.getCloudVolumesBySeries(oldFolderTitle).some((file) =>
        normalizeCloudPath(file.path).toLowerCase().endsWith('.cbz')
      );
      // Another spelling of the title resolves to the SAME folder: the file
      // there is the one just written, not a stale one.
      const movedFolder = this.resolveCloudFolderTitle(newSeriesTitle) !== oldFolderTitle;
      if (movedFolder && staleFile && (outcome === 'written' || !oldFolderStillHasArchive)) {
        await this.deleteFileIdempotent(library, staleFile);
      }
    } catch (error) {
      console.warn(`Failed to move series.json to '${newSeriesTitle}':`, error);
    }
  }

  /**
   * Delete an entire series folder (all volumes in the series), after listing
   * it afresh ({@link checkBeforeDelete}): with a page folder in it, a folder whose
   * content nobody was told about, or volumes of other series, only its archives go
   * ({@link deleteArchivesOnly}). A refusal of the provider is thrown, not counted: it
   * says what the user has to know.
   */
  async deleteSeriesFolder(seriesTitle: string): Promise<SeriesDeleteResult> {
    // The folder as the CLOUD spells it: the files to delete live under that
    // name, and both cached records were written under its key.
    const folderTitle = this.resolveCloudFolderTitle(seriesTitle);
    const library = this.openActiveLibrary();
    const shown = this.getCloudVolumesBySeries(folderTitle);
    const holdsPages = () => this.pageFoldersIn(folderTitle).length > 0;
    if (shown.length > 0 || holdsPages()) {
      const archives = shown.filter((file) => isCbzFile(file.path));
      const listing = await this.checkBeforeDelete(library, folderTitle, archives);
      if (holdsPages() || listing?.otherFolders.length || listing?.shared) {
        const result = await this.deleteArchivesOnly(library, folderTitle, listing?.shared);
        return listing?.otherFolders.length ? { ...result, otherFoldersKept: true } : result;
      }
    }
    const result = await this.deleteSeriesFolderFiles(library, folderTitle);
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

  /**
   * A series delete that may not take the folder: its archives, each with its
   * own sidecars and last ({@link deleteVolumeFiles}). A volume with a page folder stays
   * whole, archive included, and so does every file no archive claims. `shared`:
   * see `SeriesListing`; what lies deeper is another series'.
   */
  private async deleteArchivesOnly(
    library: OpenLibrary,
    folderTitle: string,
    shared = false
  ): Promise<SeriesDeleteResult> {
    const { provider } = library;
    const pageFolders = this.pageFoldersIn(folderTitle);
    const direct = this.volumeFilesIn(folderTitle);
    const files = shared
      ? direct
      : this.volumeFilesIn(folderTitle, this.getCloudVolumesBySeries(folderTitle));
    let succeeded = 0;
    let failed = 0;
    let refusal: ProviderError | null = null;
    // Two archives of one name share their sidecars, which went with the first.
    const gone = new Set<CloudFileMetadata>();
    for (const archive of files.filter((file) => isCbzFile(file.path))) {
      const base = stripManagedFileExtension(archive.path);
      const isDirect = direct.includes(archive);
      // This volume has both copies.
      if (isDirect && pageFolderOfVolume(pageFolders, basenameOfPath(base))) continue;
      const folder = base.slice(0, base.lastIndexOf('/'));
      const beside = files.filter((file) => isDirectlyInFolder(file.path, folder));
      const layers = layerFilesOfVolume(beside, basenameOfPath(base));
      const key = normalizeVolumeTitleKey(base);
      const sidecars = files.filter(
        (file) =>
          !gone.has(file) &&
          !isCbzFile(file.path) &&
          (normalizeVolumeTitleKey(stripManagedFileExtension(file.path)) === key ||
            layers.some((l) => l.file === file))
      );
      try {
        await this.assertArchiveMayGo(provider, archive);
        const left = await this.deleteVolumeFiles(
          library,
          folderTitle,
          [...sidecars, archive],
          gone
        );
        if (left) throw left.error;
        succeeded += 1;
      } catch (error) {
        console.error(`Failed to delete ${archive.path}:`, error);
        if (isRefusal(error)) refusal ??= error;
        failed += 1;
      }
    }
    await this.cleanupSeriesFileIfFolderEmptied(library, folderTitle);
    await this.scheduleMetadataMaintenance([folderTitle]);
    if (refusal) throw refusal;
    return {
      succeeded,
      failed,
      ...(pageFolders.length > 0 ? { pageFoldersKept: pageFolders.length } : {})
    };
  }

  private async deleteSeriesFolderFiles(
    library: OpenLibrary,
    seriesTitle: string
  ): Promise<{ succeeded: number; failed: number }> {
    const { provider } = library;

    // Get all volumes for this series from the current provider
    const seriesVolumes = this.getCloudVolumesBySeries(seriesTitle);

    if (seriesVolumes.length === 0) {
      return { succeeded: 0, failed: 0 };
    }

    // The counts are VOLUMES, not files: a volume is its archive, and its
    // `.mokuro`, layer files (`<stem>.<layer>.mokuro`) and thumbnail belong to
    // it. Files no archive claims (`series.json`) are not volumes.
    const archives = seriesVolumes.filter((file) => isCbzFile(file.path));
    const keyOf = ({ path }: CloudFileMetadata) =>
      normalizeVolumeTitleKey(stripManagedFileExtension(path));
    const archiveKeys = archives.map(keyOf);
    /** Of the archives it may belong to the one with the longest name. */
    const ownerOf = (file: CloudFileMetadata): string | null => {
      const key = keyOf(file);
      let owner: string | null = null;
      for (const archiveKey of archiveKeys) {
        if (key !== archiveKey && !key.startsWith(`${archiveKey}.`)) continue;
        if (archiveKey.length > (owner?.length ?? -1)) owner = archiveKey;
      }
      return owner;
    };

    // Helper to delete files individually
    const deleteFilesIndividually = async (): Promise<{ succeeded: number; failed: number }> => {
      let failed = 0;
      let refusal: ProviderError | null = null;
      const others = seriesVolumes.filter((file) => !isCbzFile(file.path));
      const owners = new Map(others.map((file) => [file, ownerOf(file)]));
      // Two archives of one name share their sidecars, which went with the first.
      const gone = new Set<CloudFileMetadata>();
      const remove = async (files: CloudFileMetadata[]) => {
        const left = await this.deleteVolumeFiles(library, seriesTitle, files, gone);
        if (left && isRefusal(left.error)) refusal ??= left.error;
        return !left;
      };

      for (const archive of archives) {
        const key = keyOf(archive);
        const sidecars = others.filter((file) => owners.get(file) === key && !gone.has(file));
        if (!(await remove([...sidecars, archive]))) failed += 1;
      }
      for (const file of others) if (owners.get(file) === null) await remove([file]);

      if (refusal) throw refusal;
      return { succeeded: archives.length - failed, failed };
    };

    // Check if provider has a deleteSeriesFolder method
    if (provider.deleteSeriesFolder) {
      try {
        await provider.deleteSeriesFolder(seriesTitle);

        // Remove all volumes from cache
        const cache = this.cacheOf(library);
        if (cache && cache.removeById) {
          for (const volume of seriesVolumes) {
            cache.removeById(volume.fileId);
          }
        }

        return { succeeded: archives.length, failed: 0 };
      } catch (error: unknown) {
        // No one folder is this series: its files go, and no folder does.
        if (error instanceof ProviderError && error.code === 'FOLDER_NOT_FOUND') {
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
          await this.pruneSeriesDirectoryIfEmpty(library, seriesTitle);
          return result;
        }

        console.error(`Failed to delete series folder:`, error);
        if (isRefusal(error)) throw error;
        return { succeeded: 0, failed: archives.length };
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
    const exact = cacheManager.get(`${seriesTitle}/${volumeTitle}.cbz`) as CloudFileMetadata | null;
    if (exact) return exact;
    // A title holding a `/` names a path the index does not key by its
    // segments; the full lookup still resolves it.
    if (seriesTitle.includes('/') || volumeTitle.includes('/')) {
      return (
        this.getManagedCloudFilesForVolume(seriesTitle, volumeTitle).find((file) =>
          normalizeCloudPath(file.path).toLowerCase().endsWith('.cbz')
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
    const inFolder = candidates.filter((file) =>
      normalizeCloudPath(file.path).startsWith(`${folderTitle}/`)
    );
    const nearest = nearestNameFirst(normalizeCloudPath(`${folderTitle}/${volumeTitle}`));
    const nameOf = (file: CloudFileMetadata) =>
      stripManagedFileExtension(normalizeCloudPath(file.path));
    return inFolder.sort((a, b) => nearest(nameOf(a), nameOf(b)))[0] ?? null;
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
