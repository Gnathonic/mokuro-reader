/**
 * Sync Provider Interface
 *
 * Defines the contract that all sync providers (Google Drive, MEGA, WebDAV) must implement.
 * This allows for a unified sync experience across different cloud storage backends.
 */

export type ProviderType = 'google-drive' | 'mega' | 'webdav' | 'filesystem' | 'onedrive';

/**
 * Pseudo-provider for local browser downloads (not a real sync provider)
 * Used by backup-queue.ts to handle export-to-download operations
 *
 * IMPORTANT: This should NOT be used where real ProviderType is expected.
 * It doesn't implement SyncProvider interface and can't be used for sync operations.
 */
export type PseudoProviderType = 'export-for-download';

/**
 * Union type for backup queue operations (real providers + pseudo-providers)
 */
export type BackupProviderType = ProviderType | PseudoProviderType;

/**
 * Type guard to check if a provider is a real sync provider
 */
export function isRealProvider(provider: BackupProviderType): provider is ProviderType {
  return (
    provider === 'google-drive' ||
    provider === 'mega' ||
    provider === 'webdav' ||
    provider === 'filesystem' ||
    provider === 'onedrive'
  );
}

/**
 * Type guard to check if a provider is a pseudo-provider
 */
export function isPseudoProvider(provider: BackupProviderType): provider is PseudoProviderType {
  return provider === 'export-for-download';
}

/**
 * Export Provider - Pseudo-provider for local browser downloads
 * Implements minimal provider interface to work uniformly with backup queue
 */
class ExportProvider {
  readonly type = 'export-for-download' as const;
  readonly name = 'Local Export';
  readonly uploadConcurrencyLimit = 6; // No network, purely CPU/memory bound
  readonly downloadConcurrencyLimit = 0; // Not applicable for export

  // Export provider doesn't need most of these, but implements for interface compatibility
  isAuthenticated(): boolean {
    return true; // Always "ready"
  }

  getStatus(): ProviderStatus {
    return {
      isAuthenticated: true,
      hasStoredCredentials: true,
      needsAttention: false,
      statusMessage: 'Ready to export'
    };
  }

  // Not supported operations - throw errors
  async login(): Promise<void> {
    throw new Error('Export provider does not support login');
  }

  async logout(): Promise<void> {
    throw new Error('Export provider does not support logout');
  }

  async listCloudVolumes(): Promise<CloudFileMetadata[]> {
    throw new Error('Export provider does not support cloud operations');
  }

  async uploadFile(): Promise<UploadFileResult> {
    throw new Error('Export provider does not support cloud operations');
  }

  async downloadFile(_file: CloudFileMetadata): Promise<Blob> {
    throw new Error('Export provider does not support cloud operations');
  }

  async deleteFile(_file: CloudFileMetadata): Promise<void> {
    throw new Error('Export provider does not support cloud operations');
  }

  async renameFile(_file: CloudFileMetadata, _newPath: string): Promise<CloudFileMetadata> {
    throw new Error('Export provider does not support cloud operations');
  }

  async renameFolder(_oldPath: string, _newPath: string): Promise<CloudFileMetadata[]> {
    throw new Error('Export provider does not support cloud operations');
  }

  async getStorageQuota(): Promise<StorageQuota> {
    throw new Error('Export provider does not support cloud operations');
  }
}

/**
 * Singleton instance of export provider
 */
export const exportProvider = new ExportProvider();

export interface ProviderStatus {
  isAuthenticated: boolean;
  /** Whether credentials are configured (even if not currently connected) */
  hasStoredCredentials: boolean;
  needsAttention: boolean;
  statusMessage: string;
  /** Whether the provider is in read-only mode (e.g., WebDAV without write permissions) */
  isReadOnly?: boolean;
  /**
   * The server compiles `series.json` and `catalog.json` itself (mokuro-bunko).
   * Clients must not produce those files for it: bunko is the sole producer, and
   * a client write would race its regeneration. Absent/false = a plain storage
   * backend, where the client is the producer.
   */
  serverCompilesMetadata?: boolean;
  /**
   * Can this server keep this user's reading history (`history/<device>/`)?
   * `false` = no: mokuro-bunko before 0.7.8 (or one that does not list
   * `history/` in `per_user_files`) files those paths into the SHARED
   * library, so the client neither uploads nor imports history there and keeps
   * page turns in `volume-data.json`. Absent = no restriction (plain storage).
   */
  historySync?: boolean;
  /**
   * Can this server keep `positions.json` per user? `false` = no (mokuro-bunko
   * not listing it in its identity's `per_user_files`): the path is a SHARED
   * library file there, so the client neither reads nor writes it. Absent =
   * plain storage.
   */
  positionsSync?: boolean;
  /**
   * May the account's own `edit` layer (`<Volume>.edit.mokuro`) go up here?
   * `push` = yes: mokuro-bunko lists `edit` in `per_user_layers`, so it keeps
   * that file per account. `local` = no: any other bunko (0.7.x, or one known
   * only by its verified PUTs) files it into the SHARED library, where it
   * would replace every account's corrections. Absent = plain storage or a
   * cloud-direct bunko, where the file is the user's own: push.
   */
  editLayerSync?: 'push' | 'local';
  /**
   * Who may publish the library's shared `curated` layer
   * (`canPublishCurated`): bunko's `permissions.curated.scope`, or `all` for
   * the owner of a cloud folder whose fresh bunko marker keeps one. Absent =
   * no curated layer here.
   */
  curatedPublish?: CuratedScope;
  /**
   * Under `curatedPublish` `owned`: the archives this account uploaded in
   * series folders it does NOT own (bunko >= 0.8 `permissions.curated.volumes`),
   * whose curated layer it may publish too. Absent = not reported (an older
   * bunko): only the owned series.
   */
  curatedVolumes?: CuratedVolume[];
  /**
   * Per-series metadata (names/links/tag/unit/spine offsets) edit scope, as reported by a
   * provider capable of restricting it (currently mokuro-bunko's identity endpoint, via
   * WebDAV). Absent = no restriction — an older server that doesn't report the field, or
   * any provider that doesn't support the concept at all.
   */
  metadataPermissions?: SeriesMetadataPermissions;
  /**
   * Whether this account may modify/delete existing server files, as reported by a
   * provider capable of restricting it (mokuro-bunko's identity endpoint). Absent =
   * no restriction — a server or provider without the concept.
   */
  canModifyDelete?: boolean;
  /**
   * Whether this account may add files to the shared library (upload archives,
   * sidecars, layer files, create folders), as reported by a provider capable of
   * restricting it (mokuro-bunko's identity endpoint). A progress-only account
   * is NOT read-only — its progress still syncs — but must not try to back up.
   * Absent = no restriction — a server or provider without the concept.
   */
  canAddFiles?: boolean;
  /**
   * Which series folders this account may add files to
   * (`accountCanAddToSeries`): bunko >= 0.8 records series owners, and an
   * uploader may add archives, sidecars and folders only to a series no other
   * account owns (`closedSeries` lists those). Absent = no series is closed
   * (older bunko, any other provider).
   */
  addFilesPermissions?: AddFilesPermissions;
  /**
   * Stable, non-secret identifier for the connected account, used to scope the
   * cloud metadata cache so switching accounts cannot cross-contaminate it.
   * Shape: `<provider>:<discriminator>`. NEVER include a password or token —
   * this is persisted to IndexedDB. Absent = the provider cannot identify an
   * account, and the cache is skipped entirely for it.
   */
  accountScope?: string;
  /** Local Folder: the picked folder's name, also while its permission is missing. */
  folderName?: string;
  /**
   * What this library's cloud-direct mokuro-bunko marker
   * (`mokuro-reader/.mokuro-bunko.json`) says, when one has been read for this
   * provider — see `catalog/cloud-bunko-marker.ts`. A fresh marker makes
   * `serverCompilesMetadata` true even on plain storage. Absent = no marker
   * seen (no Bunko manages this folder, or it has not been read yet).
   */
  cloudBunko?: CloudBunkoStatus;
}

/** The marker's verdict as the views and gates see it (`ProviderStatus.cloudBunko`). */
export interface CloudBunkoStatus {
  /** A fresh, active marker that compiles the library metadata exists right now. */
  fresh: boolean;
  /** The top-ranked fresh marker (the lease holder); null when none is fresh. */
  holder: {
    instanceId: string;
    instanceName: string;
    /** Bunko's own clock, ISO — for "last seen" wording only, never for freshness. */
    heartbeatAt: string;
    /** The holder's `bunko_version`; '' when its marker names none (pre-0.8). */
    bunkoVersion: string;
    /** Files the holder keeps per account (`history/` = a per-account tree); [] pre-0.8. */
    perUserFiles: string[];
    /** The holder merges duplicate folders and files itself. */
    dedup: boolean;
    /** The holder keeps a shared `curated` layer. */
    curated: boolean;
  } | null;
}

/**
 * One node of a control file. Providers that allow duplicate names (Drive,
 * MEGA, merged `mokuro-reader` roots) may hold several nodes of one name, and
 * every one of them is returned: the marker's rank is computed over all of
 * them, never over a single "winner".
 */
export interface ControlFileNode {
  /** The provider's node id (Drive file id, Graph item id, MEGA handle, WebDAV href). */
  id: string;
  /**
   * The node's VERSION: something that changes whenever its content does
   * (Drive md5Checksum + modifiedTime, Graph cTag, MEGA handle, WebDAV ETag).
   * Never a client clock.
   */
  etag: string;
  /** The provider's modification time (ISO), when it reports one. */
  modified?: string;
  blob: Blob;
}

export interface ControlFileRead {
  nodes: ControlFileNode[];
  /** Opaque version of the WHOLE node set: hand it back as `ifNoneMatch`. */
  etag: string;
}

/**
 * `readControlFile` result: the nodes, `'not-modified'` when `ifNoneMatch`
 * still names the current set, or null when no node of that name exists.
 */
export type ControlFileResult = ControlFileRead | 'not-modified' | null;

/** Scope of `ProviderStatus.curatedPublish`: every volume, the account's own uploads, or none. */
export type CuratedScope = 'all' | 'owned' | 'none';

/** One listed archive: its series FOLDER name and its stem (the `.cbz` name without `.cbz`). */
export interface CuratedVolume {
  series: string;
  volume: string;
}

/**
 * Scope of `ProviderStatus.addFilesPermissions`: every series, every series
 * but the `closedSeries` other accounts own, or none.
 */
export type AddFilesScope = 'all' | 'open' | 'none';

/** Where the server lets this account add files — see `ProviderStatus.addFilesPermissions`. */
export interface AddFilesPermissions {
  scope: AddFilesScope;
  /** Series FOLDER names another account owns; present only when scope === 'open'. */
  closedSeries?: string[];
}

/** Scope of a `metadataPermissions.scope` value — see `ProviderStatus.metadataPermissions`. */
export type SeriesMetadataScope = 'all' | 'owned' | 'none';

/**
 * Per-series metadata edit permissions reported by the server. `canEditSeriesMetadata` in
 * `$lib/util/sync/metadata-permissions.ts` is the single place that interprets this.
 */
export interface SeriesMetadataPermissions {
  scope: SeriesMetadataScope;
  /** Series FOLDER names this account may edit; present only when scope === 'owned'. */
  ownedSeries?: string[];
}

/**
 * Storage quota information from cloud provider
 */
export interface StorageQuota {
  /** Storage used in bytes */
  used: number;
  /** Total storage capacity in bytes (null if unlimited or unknown) */
  total: number | null;
  /** Remaining available storage in bytes (null if unknown) */
  available: number | null;
}

export interface ProviderCredentials {
  // Google Drive: not used (OAuth)
  // MEGA: { email: string, password: string }
  // WebDAV: { serverUrl: string, username: string, password: string }
  [key: string]: any;
}

export type UploadPayload = Blob | ArrayBuffer | Uint8Array;

/**
 * What a provider's `uploadFile` learned about the file it just wrote.
 *
 * `modifiedTime` is the SERVER's modification timestamp for the uploaded
 * file, captured from the upload response itself (Drive's file resource,
 * Graph's completed driveItem, a MEGA node, a filesystem stat) — never the
 * client clock, and never an extra round trip. When the upload response
 * carries no usable timestamp (a plain WebDAV PUT), the field stays absent
 * and the upload-time cache entry is marked `modifiedTimeProvisional` — see
 * `CloudFileMetadata`.
 */
/**
 * A server that OCRs what it receives (mokuro-bunko) queued the uploaded
 * archive: where its volume manifest is, and when it suggests looking again.
 */
export interface ServerOcrQueued {
  /** Absolute URL of the volume's manifest. */
  manifestUrl: string;
  /** Seconds until the earliest predicted finish; null when the server gave none usable. */
  recheckAfter: number | null;
}

export interface UploadFileResult {
  /** File ID in cloud storage (the value the old string-returning contract carried). */
  fileId: string;
  /** The server queued this upload for OCR (WebDAV to mokuro-bunko only). */
  serverOcr?: ServerOcrQueued;
  /** The response said the server stages and verifies PUTs (`X-Mokuro-Put: verified`). */
  serverPutVerified?: boolean;
  /** The server checked the body against our `Content-Digest` (`sha-256`): verified end to end. */
  serverDigestVerified?: string;
  /** Server-reported modification time (ISO 8601), when the upload response carried one. */
  modifiedTime?: string;
  /** Server-reported size in bytes, when the upload response carried one. */
  size?: number;
  /**
   * The server's change token for the file just written, when the upload
   * response carried one — the same token `statFile` reports as
   * {@link FileStamp.revision} (Drive `version`, OneDrive `cTag` else `eTag`,
   * a WebDAV `ETag`, a MEGA node id). Provider-opaque: compare, never parse.
   */
  revision?: string;
  /** Google Drive: the folder the file was written into. */
  parentId?: string;
  /** Google Drive: the file's name as Drive holds it. */
  name?: string;
}

/**
 * The server's current stamp of ONE known file, read without its body
 * (`SyncProvider.statFile`). `size` and `modifiedTime` are always filled;
 * `revision` is the strongest provider-opaque change token the provider has
 * (see {@link UploadFileResult.revision}) and is compared before them.
 */
export interface FileStamp {
  size: number;
  /** Server modification time; compare through `Date.parse` (WebDAV gives RFC 1123). */
  modifiedTime: string;
  revision?: string;
}

/** Hints for `SyncProvider.downloadFile`. */
export interface DownloadOptions {
  /**
   * The file's size as the server reported it just now (a `statFile` taken
   * before this download): a provider may skip its own size probe (WebDAV's
   * HEAD). Never a listing's size, which can be hours old.
   */
  knownSize?: number;
}

/**
 * Base metadata for a cloud-stored file (CBZ file)
 * This is the common interface - use provider-specific types when possible
 */
export interface CloudFileMetadata {
  /** Provider type discriminator for type-safe narrowing */
  provider: ProviderType;
  /** Provider-specific file ID (opaque - use full metadata object for operations) */
  fileId: string;
  /** Path in format "SeriesTitle/VolumeTitle.cbz" */
  path: string;
  /** File modification timestamp */
  modifiedTime: string;
  /**
   * True when `modifiedTime` was fabricated from the CLIENT clock — an
   * upload-time cache entry whose provider response carried no server
   * timestamp — rather than reported by the server. Consumers that PUBLISH a
   * timestamp (`cloud-sidecar-stamps.ts`) must skip flagged entries: a
   * client-clock stamp written into `series.json` makes the next real
   * listing's server mtime look "newer" and re-pulls a file that never
   * changed. Absent/false = `modifiedTime` came from the provider (a
   * listing, a rename response, or an upload response). The next full
   * listing replaces flagged entries wholesale with server-stamped ones.
   */
  modifiedTimeProvisional?: boolean;
  /** File size in bytes */
  size: number;
  /**
   * The provider's change token for this revision of the file, when the
   * listing or upload response carried one (see {@link FileStamp.revision}).
   * Optional and never a substitute for `size` + `modifiedTime`.
   */
  revision?: string;
  /** Optional description/metadata */
  description?: string;
}

/**
 * A volume stored as a plain folder of page images (`docs/agents/streaming.md`).
 *
 * NOT a `CloudFileMetadata`, and never in a file cache: whatever takes a file
 * (`deleteFile`, `renameFile`, `downloadFile`, `getCloudFile`) cannot be handed
 * one, so the type checker keeps the delete and rename paths away from it.
 */
export interface PageFolder {
  provider: ProviderType;
  /**
   * Opaque to everybody but its provider: the Drive / OneDrive item id, the MEGA
   * handle, and for WebDAV and Local Folder the folder's path in the form their
   * own `CloudFileMetadata.fileId`s have (WebDAV: the full path on the server;
   * Local Folder: relative to the library). For the library path use `path`.
   */
  folderId: string;
  /** `<Series>/<Volume>`, spelled as the provider spells it. */
  path: string;
  /** The folder it lies in, where that one's name does not tell which it is (Drive). */
  parentId?: string;
  modifiedTime?: string;
  /** Opaque; moves when a direct child was added or removed, where the provider tells. */
  stamp?: string;
  /** The listing saw that no page is inside. Absent: there is one, or nobody looked. */
  empty?: true;
}

/** One image of a page folder. */
export interface PageFile {
  /** Path inside the page folder, forward slashes. */
  name: string;
  /** Provider id, or the path. */
  id: string;
  /** 0 = empty, or not told (`namesOnly`). */
  size: number;
  modifiedTime?: string;
  /** Drive md5Checksum, OneDrive cTag, WebDAV etag, MEGA handle; Local Folder: none. */
  revision?: string;
  /** When the provider's listing tells (Drive, OneDrive), or learnt from the bytes. */
  width?: number;
  height?: number;
}

/** A listing of the whole library (`listLibrary`). */
export interface LibraryListing {
  /** What `listCloudVolumes()` returns (`isSyncableFile`), minus the images inside page folders. */
  files: CloudFileMetadata[];
  pageFolders: PageFolder[];
}

/** A listing of one series folder (`listSeriesFolder`). */
export interface SeriesListing extends LibraryListing {
  /**
   * Names of the direct subfolders that hold a file neither `files` nor
   * `pageFolders` tells about, or may hold one (a hidden folder nobody looked
   * into, perhaps empty): never delete over them. Decided by
   * `isOtherFolder` (`page-folders.ts`) alone: known junk (`@eaDir`, `_ocr`) and
   * folders seen to be empty are not in here.
   */
  otherFolders: string[];
  /**
   * The folder is not this series' alone: never delete it whole. It is the library's
   * own, or volumes lie deeper in it that the user sees as another series. Told by a
   * provider that names a series after the folder its files lie in, however deep
   * (Drive); everywhere else what lies in a series folder is that series'.
   */
  shared?: true;
  /**
   * What the cache holds of the series, where that is not `files`: a provider that
   * names a series after the folder its files lie in (Drive) has files of it anywhere.
   */
  filed?: CloudFileMetadata[];
}

/** The direct children of `mokuro-reader` (`listRoot`). */
export interface RootListing {
  /** Only what a listing of the library would hold too (`isSyncableFile`). */
  files: CloudFileMetadata[];
  /** Folder names, `history` included when it is there. */
  folders: string[];
}

export interface ListLibraryOptions {
  /** The user asked ("Refresh file list"): ignore every stored verdict. */
  lookAgain?: boolean;
  /**
   * After an operation of this app: a provider that holds the account's tree
   * (MEGA) answers from it instead of loading it again. Others ignore it.
   */
  reuseTree?: boolean;
}

/** Why a request of `PageAccess` failed. */
export type PageAccessFailure =
  /** No HTTP answer: refused, dropped, stalled. */
  | 'no-answer'
  /** 429, and any other status a provider uses for a rate limit (Drive's 403). */
  | 'rate-limit'
  /** 408 and 5xx. */
  | 'server'
  /** A 401 the provider's own refresh could not cure, or a lost folder permission. */
  | 'sign-in'
  /** A 403 that is not a rate limit. */
  | 'refused'
  /** The page or the folder is not there. */
  | 'gone'
  /**
   * `listPages` only: a `.cbz` or a `.mokuro` is inside (`evidenceInside`), so
   * this is no page folder after all. Whoever called hands it to
   * `noteNestedFolder` (`catalog/page-folder-verdicts.ts`).
   */
  | 'nested';

/**
 * Reads the pages of page folders. An abort rejects with the signal's
 * `AbortError`; every other failure is a {@link PageAccessError}. A refused
 * token is refreshed INSIDE the provider, once per token and not once per page,
 * and the request sent again once; all other retries are the caller's.
 */
export interface PageAccess {
  /** How many requests the page limiter may run at once. */
  readonly concurrency: number;
  /**
   * Every read of a page is slow and waits for the one before (Local Folder on Android):
   * whoever needs all of a page reads it once, whole.
   */
  readonly oneByOne?: boolean;
  /**
   * `pagesOf` what is inside; may be empty. Rejects with `nested` for a folder of archives.
   * `onBytes`: still at work; only Local Folder tells, whose calls can be slow.
   * `namesOnly`: for a reader. Sizes and dates that cost a call for every page (Local
   * Folder) stay out: `size` 0 and no `modifiedTime`. Where the listing has them they are in.
   */
  listPages(
    folder: PageFolder,
    opts?: { signal?: AbortSignal; onBytes?: () => void; namesOnly?: boolean }
  ): Promise<PageFile[]>;
  /**
   * `onBytes`: bytes arrived; resets the caller's stall timer. `again`: what came the last
   * time could not be used, so nothing remembered of where the page is may answer.
   * `whole` (Local Folder): a copy of the bytes, not the file on the disk, or never one.
   * Unsaid: a copy where {@link oneByOne}.
   */
  readPage(
    folder: PageFolder,
    page: PageFile,
    opts?: { signal?: AbortSignal; onBytes?: () => void; again?: boolean; whole?: boolean }
  ): Promise<Blob>;
  /** Called inside a click: `reconnectProvider` (`library-access.ts`) for every provider. */
  reconnect(): void | Promise<void>;
}

/** What a provider offers for libraries that hold page folders. */
export interface LibraryProvider {
  /** The whole library. Never lists the inside of a known page folder. */
  listLibrary(opts?: ListLibraryOptions): Promise<LibraryListing>;
  /** That series folder only: its direct children, plus the inside of `nested` folders. */
  listSeriesFolder(series: string): Promise<SeriesListing>;
  listRoot(): Promise<RootListing>;
  readonly pages: PageAccess;
}

/**
 * Google Drive specific metadata
 * Extends base with Drive-specific fields
 */
export interface DriveFileMetadata extends CloudFileMetadata {
  provider: 'google-drive';
  /** Parent folder ID for hierarchical operations */
  parentId?: string;
  /** Original file name from Drive */
  name?: string;
}

/**
 * MEGA specific metadata
 * Extends base with MEGA-specific fields
 */
export interface MegaFileMetadata extends CloudFileMetadata {
  provider: 'mega';
  /** MEGA node handle (currently unused but reserved for future) */
  nodeHandle?: string;
}

/**
 * WebDAV specific metadata
 * Extends base with WebDAV-specific fields
 */
export interface WebDAVFileMetadata extends CloudFileMetadata {
  provider: 'webdav';
  /** Entity tag for cache validation */
  etag?: string;
  /** Full WebDAV URL */
  url?: string;
}

/**
 * Filesystem (File System Access API) specific metadata
 * Extends base with no additional fields — path acts as the identifier.
 */
export interface FilesystemFileMetadata extends CloudFileMetadata {
  provider: 'filesystem';
}

/**
 * OneDrive (Microsoft Graph) specific metadata.
 * `fileId` holds the opaque Graph driveItem.id.
 */
export interface OneDriveFileMetadata extends CloudFileMetadata {
  provider: 'onedrive';
  /** Parent folder driveItem id (useful for move/rename) */
  parentId?: string;
  /** Entity tag for conditional updates */
  etag?: string;
}

/**
 * Discriminated union of all cloud file metadata types
 * Use this when you need to handle any provider's metadata
 */
export type AnyCloudFileMetadata =
  | DriveFileMetadata
  | MegaFileMetadata
  | WebDAVFileMetadata
  | FilesystemFileMetadata
  | OneDriveFileMetadata;

/** What a sign-out left behind (`SyncProvider.logout`), when the provider knows. */
export interface LogoutResult {
  /**
   * A copy of this device's session (e.g. Google Drive's refresh cookie,
   * copied off this machine before the sign-out) may still work: the
   * sign-out could not make it useless without ending access everywhere.
   */
  copyMayStillWork?: boolean;
  /**
   * An `everywhere` sign-out: the provider confirmed the account's access
   * ended on every device. Absent or false: it did not — never tell the user
   * it did.
   */
  revoked?: boolean;
  /**
   * An `everywhere` sign-out that never reached the provider (offline): it is
   * queued and finishes the next time this browser connects.
   */
  pendingEverywhere?: boolean;
}

/** How far a sign-out reaches (`SyncProvider.logout`). */
export interface LogoutOptions {
  /**
   * End this account's access on every device, not just this one. Only an
   * explicit, confirmed user action passes it — never a provider switch.
   */
  everywhere?: boolean;
}

/**
 * The {@link LibraryProvider} members are optional HERE only: call them through
 * `libraryOf(provider)` (`library-access.ts`), which fills in today's behaviour
 * for a provider, or a test double, that has none.
 */
export interface SyncProvider extends Partial<LibraryProvider> {
  /** Provider type identifier */
  readonly type: ProviderType;

  /** Human-readable provider name */
  readonly name: string;

  /**
   * Indicates if this provider supports direct downloads in web workers.
   * - true: Workers can download directly (Google Drive, WebDAV, MEGA)
   * - false: The worker is handed what `downloadFile` gives, unread (Local Folder)
   */
  readonly supportsWorkerDownload: boolean;

  /**
   * Indicates if this provider supports uploads in web workers.
   * - true: Workers compress + upload (Google Drive, MEGA, WebDAV)
   * - false: Main thread must compress + upload (filesystem: handle is window-bound)
   */
  readonly supportsWorkerUpload: boolean;

  /**
   * Maximum concurrent upload operations for this provider
   * Controls how many simultaneous uploads can run for this provider
   * Worker pool size is based on hardware (CPU cores), this is provider-specific
   */
  readonly uploadConcurrencyLimit: number;

  /**
   * Maximum concurrent download operations for this provider
   * Controls how many simultaneous downloads can run for this provider
   * Worker pool size is based on hardware (CPU cores), this is provider-specific
   */
  readonly downloadConcurrencyLimit: number;

  /** Check if user is currently authenticated */
  isAuthenticated(): boolean;

  /** Get current provider status */
  getStatus(): ProviderStatus;

  /**
   * Which library this is, where the account does not tell: two picked folders can share the
   * name in `accountScope`. Known without the permission too; null = no folder. Only Local
   * Folder has it, and its library takes long to list, so a volume opens without that.
   *
   * What is in the folder can have changed since. So this allows to show and to open, never
   * to write, delete or sync: that takes a listing.
   */
  libraryId?(): string | null;

  /**
   * A look by name finds that spelling alone, and is much cheaper than reading the names of
   * the library's root: Local Folder on Android, where each folder in it costs some 45 ms.
   */
  readonly findsExactNames?: boolean;

  /** Optional: resolves once what is stored of the last session has been read. */
  whenReady?(): Promise<void>;

  /**
   * Authenticate with the provider
   * @param credentials Provider-specific credentials
   */
  login(credentials?: ProviderCredentials): Promise<void>;

  /**
   * Logout and clear stored credentials. By default this signs out THIS
   * device only. `everywhere` asks the provider to end the account's access
   * for every device too — only Google Drive honours it (a revoke of the
   * whole grant); every other provider ignores it. A provider may answer
   * with what the sign-out left behind (`LogoutResult`).
   */
  logout(options?: LogoutOptions): Promise<LogoutResult | void>;

  // GENERIC FILE OPERATIONS (BLOB-BASED)
  /**
   * List all files in cloud storage
   * @param reuseTree MEGA: list the tree in hand instead of loading it again
   * @returns Array of cloud file metadata
   */
  listCloudVolumes(reuseTree?: boolean): Promise<CloudFileMetadata[]>;

  /**
   * Upload a file to cloud storage
   * @param path Target path (e.g., "SeriesTitle/VolumeTitle.cbz")
   * @param blob File data as Blob
   * @param description Optional file description
   * @param onProgress Optional progress callback (loaded, total)
   * @returns File ID plus, when the upload response carried one, the
   *          server's own modification time — see {@link UploadFileResult}
   */
  uploadFile(
    path: string,
    blob: UploadPayload,
    description?: string,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<UploadFileResult>;

  /**
   * Every copy of a ROOT file (beside `volume-data.json`), found by its known
   * path WITHOUT the library listing; [] = no such file. The cold probe reads
   * `positions.json` this way while the first, slow listing still runs.
   *
   * READ-ONLY by contract: a caller never writes from what this returns — it
   * cannot promise to have seen every copy the way a listing does. OPTIONAL:
   * absent = the probe waits for the listing, as before.
   */
  readRootFileCopies?(name: string): Promise<Blob[]>;

  /**
   * Resolves once the user waits for nothing that comes from this provider, or after a
   * few seconds. Whoever reads through a library in the background asks before each file.
   * Only Local Folder has it, whose calls stand in each other's way (`folder-calls.ts`).
   */
  whenIdle?(): Promise<void>;

  /**
   * Every syncable file under ONE folder of the reader root (e.g. `history`),
   * listed WITHOUT walking the library, as the same entries the full listing
   * would hold for them (same `path`, `size`, `modifiedTime`, `fileId`) —
   * stamps recorded from these must still match after the full listing.
   * [] = no such folder. The quick tier lists `history/` this way.
   *
   * READ-ONLY by contract, like `readRootFileCopies`. OPTIONAL.
   */
  listFolder?(folder: string): Promise<CloudFileMetadata[]>;

  /**
   * Upload WITHOUT any post-upload refresh work — the write-and-forget path
   * for callers that do not need to read the result back (the sidecar
   * backfill: it converges through the targeted cache add the unified layer
   * performs, never through a listing).
   *
   * OPTIONAL, and absent means `uploadFile` is already blind: implement this
   * only when the ordinary `uploadFile` performs extra refresh work worth
   * skipping. No provider does today: Google Drive's `uploadFile` ended with
   * a FULL paged listing refetch (13+ `files.list` calls on a 12,500-file
   * library) until #288, and was the one implementation. Callers go through
   * `unifiedCloudManager.blindUploadFile`, which handles the fallback and
   * documents which callers qualify.
   */
  blindUploadFile?(
    path: string,
    blob: UploadPayload,
    description?: string,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<UploadFileResult>;

  /**
   * The server's CURRENT stamp of one known file, without its body — one
   * small metadata request (MEGA and Local Folder: none). `null` = the file
   * is gone. Lets `readRootFile` (`root-file-memo.ts`) skip downloading a
   * root file this device already holds the bytes of. Must never send a
   * request header a plain server's CORS allow-list could refuse (WebDAV:
   * a PROPFIND Depth 0, no `If-None-Match`). OPTIONAL.
   */
  statFile?(file: CloudFileMetadata): Promise<FileStamp | null>;

  /**
   * Download a file from cloud storage
   * @param file Cloud file metadata (provider extracts internal ID)
   * @param onProgress Optional progress callback (loaded, total)
   * @param options Optional hints (see {@link DownloadOptions})
   * @returns File data as Blob
   */
  downloadFile(
    file: CloudFileMetadata,
    onProgress?: (loaded: number, total: number) => void,
    options?: DownloadOptions
  ): Promise<Blob>;

  /**
   * Delete a file from cloud storage
   * @param file Cloud file metadata (provider extracts internal ID)
   */
  deleteFile(file: CloudFileMetadata): Promise<void>;

  /**
   * Rename or move a file within cloud storage.
   * Returns refreshed metadata for cache replacement.
   */
  renameFile(file: CloudFileMetadata, newPath: string): Promise<CloudFileMetadata>;

  /**
   * Rename or move a folder within cloud storage.
   * Returns refreshed metadata for affected files so caches can be updated safely.
   */
  renameFolder(oldPath: string, newPath: string): Promise<CloudFileMetadata[]>;

  /**
   * Optional provider-optimized deletion of an entire series folder.
   * Implementations may fall back to deleting files individually.
   */
  deleteSeriesFolder?(seriesTitle: string): Promise<void>;

  /**
   * Re-run the provider's identity/permission check and publish the result via a
   * status update. Providers whose permissions can change server-side mid-session
   * (mokuro-bunko: `ownedSeries` grows as this account uploads) implement this so
   * the UI's gates track reality without a reconnect. Must fail quietly.
   * `maxAgeMs`: skip it while the last answer is younger than that.
   */
  refreshIdentity?(options?: { maxAgeMs?: number }): Promise<void>;

  /**
   * Optionally remove a directory ONLY if the provider confirms (server-side)
   * that it is empty. Used for best-effort cleanup after a rename moves a
   * volume out of its old series folder. Implementations MUST verify emptiness
   * against the backend before deleting — never a blind recursive delete — and
   * may no-op if they can't guarantee that. Providers without real directories
   * (or that auto-prune) can omit this.
   */
  removeDirectoryIfEmpty?(relativePath: string): Promise<void>;

  /**
   * Read a CONTROL file directly by name — these files are never listed.
   * Without `opts.folder` the file sits at the library root
   * (`mokuro-reader/<name>`, see `isBunkoControlFile`); with it, in that
   * SERIES folder (`mokuro-reader/<folder>/<name>`, see
   * `SERIES_QUEUE_FILE_NAME`), `folder` spelled as the listing spells it.
   * Returns EVERY node of that name (duplicates included) — for a folder, in
   * every folder whose name folds equal to `folder` (`foldFolderName`), under
   * every library root — `'not-modified'` when `opts.ifNoneMatch` equals the
   * current set's `etag`, or null when there is none (a `folder` that cannot
   * be one series-folder name on that store, `isPathSafeFolderName`, is null
   * too). Downloads
   * only nodes whose version changed since the last read; versions are kept
   * per `folder/name` (`controlReadKey`). Throws a `ProviderError` on failure
   * (auth expiry: `isAuthError`). Optional: a provider without it simply
   * never sees a cloud-direct Bunko.
   */
  readControlFile?(
    name: string,
    opts?: { ifNoneMatch?: string; folder?: string }
  ): Promise<ControlFileResult>;

  /**
   * Subscribe to changes of control files, called with the file's basename
   * and, for a series folder's file, that folder's name as the store spells
   * it (undefined for a root file). Subscribers filter: a root-file reader
   * ignores calls that carry a folder. MEGA: the live tree's change events;
   * providers without a push feed omit it. Returns the unsubscribe.
   */
  onControlFileChange?(listener: (name: string, folder?: string) => void): () => void;

  /**
   * Get storage quota information from the provider
   * @returns Storage quota with used, total, and available bytes
   */
  getStorageQuota(): Promise<StorageQuota>;

  /**
   * Optional: Return provider-specific credentials needed by upload workers.
   * Keep credential source/provider details encapsulated in the provider implementation.
   */
  getWorkerUploadCredentials?(): Promise<Record<string, any>>;

  /**
   * An upload response said the server stages and verifies its PUTs
   * (`UploadFileResult.serverPutVerified`): remember it, so later uploads can
   * replace a file in place instead of deleting it first. WebDAV only.
   */
  notePutVerified?(): void;

  /**
   * Optional: Ensure upload target (e.g., series folder) exists before worker upload starts.
   * Returns provider-specific fields that should be merged into worker credentials.
   * `parentId` (Google Drive): the folder is one in that folder, not a series.
   */
  prepareUploadTarget?(seriesTitle: string, parentId?: string): Promise<Record<string, any> | void>;

  /**
   * Optional: Return provider-specific credentials needed by download workers.
   */
  getWorkerDownloadCredentials?(fileId: string): Promise<Record<string, any>>;

  /**
   * Optional: Cleanup any temporary download credentials/resources (e.g., temporary share links).
   */
  cleanupWorkerDownload?(fileId: string): Promise<void>;

  /**
   * Optional: Trigger provider-specific re-authentication flow.
   */
  reauthenticate?(): Promise<void>;

  /**
   * Optional (WebDAV, MEGA): signing in at the app's start got no answer. Nothing
   * is wrong with what is stored, and nobody is signed in.
   */
  readonly sessionPending?: boolean;

  /**
   * Optional: sign in once more while {@link sessionPending}, one attempt at a
   * time. Resolves either way. Call `resumeSession` of `init-providers.ts`, which
   * also does what follows a sign-in.
   */
  resumeSession?(): Promise<void>;

  /**
   * Optional Google Drive picker integration.
   */
  showFilePicker?(): Promise<Array<{ id: string; name?: string; mimeType?: string }>>;

  /**
   * Optional WebDAV helpers for pre-filling login fields.
   */
  getLastServerUrl?(): string | null;
  getLastUsername?(): string | null;
}

// WebDAV-specific error types for detailed modal guidance
export type WebDAVErrorType = 'network' | 'auth' | 'connection' | 'permission' | 'unknown';

/**
 * `ProviderError.code` of a sign-in the user walked away from (Back on the
 * provider's own page): nothing failed, so nothing is shown.
 */
export const LOGIN_CANCELLED = 'LOGIN_CANCELLED';

/** The user cancelled the sign-in: say nothing. */
export function isLoginCancelled(error: unknown): boolean {
  return error instanceof ProviderError && error.code === LOGIN_CANCELLED;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly providerType: ProviderType,
    public readonly code?: string,
    public readonly isAuthError: boolean = false,
    public readonly isNetworkError: boolean = false,
    public readonly webdavErrorType?: WebDAVErrorType
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** A failed request of {@link PageAccess}. */
export class PageAccessError extends ProviderError {
  constructor(
    message: string,
    providerType: ProviderType,
    public readonly reason: PageAccessFailure,
    /** The server's `Retry-After`, in ms, when it gave one. */
    public readonly retryAfterMs?: number
  ) {
    super(
      message,
      providerType,
      `PAGE_${reason.toUpperCase().replace('-', '_')}`,
      reason === 'sign-in',
      reason === 'no-answer'
    );
    this.name = 'PageAccessError';
  }
}
