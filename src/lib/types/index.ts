import type { PageFile, PageFolder, ProviderType } from '#lib/util/sync/provider-interface.js';

export type Block = {
  box: number[];
  vertical: boolean;
  font_size: number;
  lines: string[];
  /** Per-line quadrilaterals (4 corner points each) from mokuro; present in
   * standard .mokuro output and stored verbatim, but optional because
   * image-only volumes and older imports may lack it. */
  lines_coords?: number[][][];
};

export type Page = {
  version: string;
  img_width: number;
  img_height: number;
  blocks: Block[];
  img_path: string;
};

export interface VolumeMetadata {
  mokuro_version: string; // Empty string '' indicates image-only volume without OCR
  series_title: string;
  series_uuid: string;
  volume_title: string;
  volume_uuid: string;
  page_count: number;
  character_count: number;
  // Cumulative character counts per page: [50, 120, 200] means page 3 has 200 total chars through it
  page_char_counts: number[];

  // Thumbnail (small ~10-20KB file) and dimensions for synchronous layout
  thumbnail?: File;
  thumbnail_width?: number;
  thumbnail_height?: number;

  // Number of missing pages that were replaced with placeholders during import
  missing_pages?: number;
  // Paths of pages that were replaced with placeholders (for forced OCR visibility)
  missing_page_paths?: string[];

  // Placeholder fields for cloud-only volumes (not yet downloaded locally)
  isPlaceholder?: boolean;

  /**
   * Placeholders only, and never stored: this placeholder was built from a
   * `series.json` entry, so its uuid and counts are the volume's real ones
   * rather than derived from its path. Set at construction
   * (`createPlaceholder`) because it is a fact about where the data came from,
   * which no later inspection of the values can recover. Read it through
   * `isIndexedPlaceholder` (`$lib/catalog/placeholders`).
   */
  indexed?: true;

  /**
   * ISO stamp of the last in-reader OCR edit (`persistPageEdit`). The sidecar
   * backfill re-uploads the `.mokuro` when the listed one is older than this
   * (`sidecar-backfill.ts`, TRIGGER 3). Indexed on `volumes` (schema v3, a
   * sparse index). Absent until the first edit.
   */
  ocr_edited_at?: string;

  /**
   * Lowercase hex SHA-256 of the `.mokuro` bytes (after gunzip) the installed
   * PRIMARY OCR came from — its BASE revision (`$lib/catalog/mokuro-hash`).
   * Set by every path that installs the primary from sidecar bytes (import,
   * cloud download, deep link, OCR upgrade) and by this device's own upload of
   * the primary sidecar (the exact uploaded bytes); absent = unknown (every
   * volume installed before this field existed), which the OCR upgrade pass
   * settles with a one-time baseline.
   *
   * A hand edit does NOT clear it: the primary is still that revision plus
   * local edits (`ocr_edited_at`), so a cloud copy with the same hash is
   * "nothing new from the server", and a different one is filed as a layer
   * rather than over the edits. Promoting the `updated-ocr` layer moves it to
   * that layer's source hash. Not indexed (no schema version).
   */
  mokuro_sha256?: string;

  /**
   * Where {@link mokuro_sha256} is KNOWN to describe a cloud file: this device
   * uploaded exactly those bytes as the primary sidecar, or installed the
   * primary from a download of that listed file. Only then may
   * `buildSeriesFile` publish the hash, and only while the listing's sidecar
   * stamps still match this one. Cleared whenever the hash is set from bytes
   * that did not come from a listed cloud file.
   */
  mokuro_sha256_cloud?: import('#lib/catalog/mokuro-hash.js').MokuroCloudAttestation;

  /**
   * The provenance blocks (`ocr_engine`, or an EDITED file's `edited`) of the
   * files this volume's primary was installed or learned from, each with a
   * digest of THAT file's pages
   * (`$lib/catalog/ocr-provenance`), newest first, at most 4. Every primary
   * install records its file's block (or clears the list); the OCR upgrade
   * also learns one when a file only re-serializes OCR the volume has
   * (`recorded`) or is filed as the `updated-ocr` layer (`layered`). A
   * regenerated primary carries a block only while its pages reproduce that
   * entry's digest — the reader never mints one. Not indexed (no schema version).
   */
  ocr_provenance?: import('#lib/catalog/ocr-provenance.js').OcrProvenance[];
  /**
   * What made the CURRENT main OCR (engine id, parts, version): set when a
   * main is installed, replaced by the OCR upgrade or promoted from a layer;
   * an edit keeps it. Names the primary (`primaryLayerName`). Absent on rows
   * from before it was recorded, and after installing an EDITED main (its
   * maker is unknown). Unindexed.
   */
  ocr_maker?: import('#lib/reader/edit/ocr-label.js').MainOcrMaker;

  /**
   * Edited volumes only: the newest cloud primary OCR (by `mokuro_sha256`) the
   * upgrade pass filed as the `updated-ocr` LAYER instead of installing over
   * the user's edits. Lets the next pass skip that same file without a
   * download — even after the user deleted the layer.
   */
  updated_ocr_sha256?: string;

  /**
   * This row is metadata only: the volume's OCR and image rows are not on this
   * device (the user removed them to save space). Everything else — thumbnail,
   * counts, and above all the `volume_uuid` the read history is keyed by —
   * stays, so the volume still shows and still counts; it just cannot be
   * opened until it is downloaded again. Absent on installed volumes, and
   * never set on placeholders, which have no row at all.
   *
   * A state, like `mokuro_version === ''` for image-only volumes, not an event.
   * Read it through `isVolumeInstalled`/`needsDownload`
   * (`$lib/catalog/volume-state`) rather than testing the flag directly.
   */
  metadata_only?: true;

  /**
   * This volume was opened from its page folder, and streams again from there.
   * Only on `metadata_only` rows; an install drops it. The marker of another
   * account, or of a folder that is gone, does not count: ask `streamOf`
   * (`$lib/catalog/stream-scope`), never this field. Not indexed.
   */
  stream?: StreamMarker;

  /**
   * The page folder the ACTIVE listing holds for this volume. Set by the
   * listing join on its in-memory copy, never stored. See `isStreamable`.
   */
  cloudPageFolder?: PageFolder;

  // Generic cloud storage fields (new multi-provider format)
  cloudProvider?: ProviderType;
  cloudFileId?: string;
  cloudModifiedTime?: string;
  cloudSize?: number;
  cloudPath?: string; // Full path for series extraction during download
  cloudThumbnailFileId?: string; // Provider-specific file ID for cloud thumbnail sidecar
  cloudThumbnailPath?: string; // Full path to the thumbnail sidecar (e.g. "Series/Volume.webp" or "Series/Volume.jpg")
  /**
   * The cloud LISTING's own size/mtime for `cloudThumbnailFileId`, decorated
   * onto a placeholder or a metadata-only row's in-memory copy alongside the
   * other `cloudThumbnail*` fields — never stored on the row itself. This is
   * the DECISION-TIME snapshot a cover fetch is committed against: see
   * `cover_size`/`cover_modified` below for the PERSISTED counterpart derived
   * from it once a fetch actually lands.
   */
  cloudThumbnailSize?: number;
  cloudThumbnailModifiedTime?: string;

  // Legacy Drive-specific fields (kept for backward compatibility)
  // When present without cloudProvider, assumed to be google-drive
  driveFileId?: string;
  driveModifiedTime?: string;
  driveSize?: number;

  // Spine width in pixels (from mokuro metadata, used for catalog stacking)
  spine_width?: number;

  /**
   * Bytes of this volume's `.cbz`.
   *
   * A permanent fact about the archive, like `spine_width` — not per-user state
   * and not a cloud field: it is recorded wherever the size is cheaply known
   * (backup upload, cloud download, a cloud listing, a `series.json` entry) and
   * kept afterwards, so a volume whose pages are not on this device can still
   * say how big the download is even with no provider connected.
   *
   * Absent means "nobody has told us yet", never "zero bytes". Read it through
   * `getArchiveSize` (`$lib/util/cloud-fields`), which prefers a live listing.
   */
  archive_size?: number;

  /**
   * The cloud LISTING's size (bytes) / mtime (epoch seconds, truncated) for
   * the cover sidecar a PERSISTED `thumbnail` on this row came from — set
   * only when the thumbnail was fetched from the cloud with a decision-time
   * listing snapshot in hand (the catalog card's cover-persist path, or a
   * backfill's stale-cover refresh); absent for a thumbnail measured from the
   * volume's own pages (an installed volume) or installed by older code that
   * predates this scheme.
   *
   * Mirrors `SeriesFileVolume.cover_size`/`cover_modified`
   * (`$lib/metadata/series-file`) in name and exact semantics — same guards
   * (`isArchiveSize`/epoch-seconds), same staleness rule
   * (`isSidecarStale`/`$lib/metadata/cloud-sidecar-stamps`): ABSENT is never
   * treated as stale on its own (a stampless thumbnail adopts the listing as
   * baseline rather than being re-fetched — the same migration-safety
   * inversion as the series-index entry stamps). Never read as a source of
   * truth by anything other than the staleness check that decides whether to
   * re-fetch — the reader always prefers the row's OWN `thumbnail` file.
   */
  cover_size?: number;
  cover_modified?: number;
}

/** Where a streamed volume streams from (`VolumeMetadata.stream`). */
export interface StreamMarker {
  /** `streamScopeOf(provider)`, never the status scope. */
  account_scope: string;
  provider: ProviderType;
  /** `<Series>/<Volume>`, spelled as the provider spells it. */
  path: string;
}

/** What a look found: a page folder, or a folder of archives. "No image" is never stored. */
export type PageFolderVerdict = 'pages' | 'nested';

/** `page_folders`: the verdict of one look. Never written for Local Folder. */
export interface PageFolderRow {
  account_scope: string;
  path: string;
  /** `PageFolder.stamp` when it was looked at. */
  stamp?: string;
  verdict: PageFolderVerdict;
  /** ms epoch */
  looked_at: number;
}

/** `page_locations`: where the pages of one page folder live. */
export interface PageLocationsRow {
  account_scope: string;
  path: string;
  folder_id: string;
  provider: ProviderType;
  /** ms epoch */
  listed_at: number;
  /** In reading order (`pagesOf`). */
  pages: PageFile[];
}

/** One page whose bytes are in Cache Storage. */
export interface CachedPage {
  /** Its opaque Cache Storage key. */
  key: string;
  size: number;
  /** The date the LISTING gave when the bytes were fetched. */
  modified?: string;
  revision?: string;
  /** ms epoch */
  cached_at: number;
}

/** `page_cache`: which pages of one volume are kept here. The bytes are not in the database. */
export interface PageCacheRow {
  account_scope: string;
  path: string;
  bytes: number;
  /** ms epoch; indexed */
  last_opened_at: number;
  /** ms epoch; an install in progress protects the pages for 24 hours. */
  installing_at?: number;
  /** By `PageFile.name`. */
  pages: Record<string, CachedPage>;
}

// v3 table: volume_ocr
export interface VolumeOCR {
  volume_uuid: string;
  pages: Page[];
}

// v3 table: volume_files
export interface VolumeFiles {
  volume_uuid: string;
  files: Record<string, File>;
}

// v3 tables: volume_ocr_layers + volume_ocr_layer_pages — alternate OCR page
// sets beside the primary `volume_ocr` row. 'original' is the pre-edit
// snapshot the editor reverts to.
//
// One layer is TWO rows under the same `[volume_uuid+layer_id]` key, because
// IndexedDB can only hand back whole rows: everything that lists, compares or
// stamps layers (the picker's liveQuery, the cloud listing's pull/push plan)
// would otherwise deserialize every page of every layer — megabytes each — to
// read a name or a timestamp. All access goes through
// `$lib/catalog/layer-store.ts`, which keeps the two rows in step.
export type VolumeOcrLayerKind = 'original' | 'edit' | 'ocr' | 'translation';

/** The `volume_ocr_layers` row: everything about a layer EXCEPT its pages. */
export interface VolumeOcrLayer {
  volume_uuid: string;
  /** slug [a-z0-9-]{1,32}; 'original' is reserved */
  layer_id: string;
  name: string;
  kind: VolumeOcrLayerKind;
  engine?: string;
  /**
   * The `ocr_engine.parts` of the file the row was last read from (each tool
   * a server's OCR was made with): what the layer is called while nobody
   * renamed it (`ocr-label.ts`). Unindexed; absent on older rows.
   */
  ocr_parts?: import('#lib/reader/edit/ocr-label.js').OcrPart[];
  /**
   * That file's own `version`: names a set-aside main sidecar mokuro made
   * (`pre-upgrade…`, `previous-ocr…` → "mokuro 0.2.2"). Unindexed; absent on
   * older rows.
   */
  mokuro_version?: string;
  /**
   * The engine the file named, kept for naming only: set on `updated-ocr`,
   * which is never filed by its engine (`engine` would make it server model
   * output). Unindexed.
   */
  maker_engine?: string;
  /**
   * The user typed this row's name (a rename, or a layer made by name): it is
   * never replaced by the label a file gives (`ocr-label.ts`). Unindexed.
   */
  named_by_user?: true;
  /**
   * True while in-browser OCR is still running on this layer (or stopped
   * before every page was read). Keeps the layer local-only (never pushed or
   * backed up while incomplete) and marks it as incomplete in the UI.
   */
  incomplete?: true;
  /**
   * True when the user explicitly stopped/dismissed an incomplete in-browser
   * OCR run. Distinguishes deliberate pauses from runs interrupted by a page
   * refresh or crash so startup only prompts to resume unexpected interruptions.
   */
  paused?: true;
  created_at: string;
  /** Moves on every write of the layer's pages (the pages row carries no stamp). */
  updated_at: string;
  /**
   * The cloud copy this row was last synced with (`layer-sync.ts`): the
   * listing's size / mtime (epoch s; absent when the server gave none) and
   * when the sync happened. `updated_at > cloud.synced_at` = edited since.
   * `account` (personal `edit` layers only): the provider's `accountScope`
   * the file belongs to — bunko serves each account its own copy at one path,
   * so a row of another account is never pushed (`layer-sync.ts`).
   * `server_compiled`: the copy was pulled while the provider said the server
   * compiles its metadata (bunko) — a server's OCR edited in place here then
   * stays kept against its rewrite even if the status later reads plain
   * storage (a stale marker, a failed identity probe) — on `provider` only,
   * never in an export or toward another provider
   * (`pulledFromCompilingServer`). Unindexed.
   */
  cloud?: {
    provider: string;
    account?: string;
    server_compiled?: true;
    size?: number;
    modified?: number;
    synced_at: string;
  };
  /**
   * Set (equal to `updated_at`) on a row attached from INSIDE a downloaded
   * archive: a snapshot of what the cloud held, not an edit, so any real cloud
   * sidecar of the layer outranks it (`layer-sync.ts`). Compared rather than
   * cleared — the mark dies the moment anything moves `updated_at`, without
   * every writer of the row having to know about it.
   */
  passive_at?: string;
  /**
   * Set on the layer the OCR upgrade writes (`cloud-ocr-upgrade.ts`),
   * `updated-ocr` (an EDITED volume's copy of the cloud's newer primary): the
   * `mokuro_sha256` of the cloud primary sidecar these pages are.
   */
  source_sha256?: string;
  /**
   * Equal to `updated_at` while the row is untouched since the upgrade wrote
   * it — compared, never cleared, exactly like `passive_at`. While it holds
   * (`isUntouchedUpgradeLayer`), the row is never pushed as a layer file
   * (`layer-sync.ts`, the backup's layer sidecars), never exported, and is
   * replaced in place by a later upgrade. A user edit moves `updated_at`, the
   * mark dies, and the row is the user's own layer from then on.
   */
  source_at?: string;
  /**
   * Equal to `updated_at` while every page of the row is as an OCR run wrote
   * it (`upsertLayerPages`) — compared, never cleared, like `passive_at`. A
   * hand edit moves `updated_at` and the mark dies for good: promoting the row
   * then stamps the volume as edited (`promoteLayer`), so a server's OCR does
   * not replace the corrections. Absent on rows no run of this kind wrote.
   */
  machine_at?: string;
}

/** The `volume_ocr_layer_pages` row: a layer's pages and nothing else. */
export interface VolumeOcrLayerPages {
  volume_uuid: string;
  layer_id: string;
  /** DB-shaped pages (no cumulativeChars), same shape as `volume_ocr.pages` */
  pages: Page[];
}

/** Both rows joined — for the callers that render, serialize or rewrite a layer. */
export type VolumeOcrLayerWithPages = VolumeOcrLayer & Pick<VolumeOcrLayerPages, 'pages'>;

// Combined view for API compatibility (assembled from volume_ocr + volume_files)
export interface VolumeData {
  volume_uuid: string;
  pages: Page[];
  files?: Record<string, File>;
}
