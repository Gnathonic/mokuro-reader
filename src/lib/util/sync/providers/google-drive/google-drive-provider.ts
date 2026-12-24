import { browser } from '$app/env';
import type {
  ControlFileResult,
  SyncProvider,
  ProviderStatus,
  CloudFileMetadata,
  DriveFileMetadata,
  FileStamp,
  LibraryListing,
  ListLibraryOptions,
  LogoutOptions,
  LogoutResult,
  PageAccess,
  PageFolder,
  RootListing,
  StorageQuota,
  UploadFileResult
} from '../../provider-interface';
import { isLoginCancelled, LOGIN_CANCELLED, ProviderError } from '../../provider-interface';
import {
  isCbzFile,
  isDirectlyInFolder,
  isRootConfigFile,
  isSidecarFile,
  isSyncableFile
} from '../../syncable-file';
import { reconnectProvider } from '../../library-access';
import { PAGE_FOLDER_CODE, pageFolderRefusal } from '../../page-folder-guard';
import { isImageName } from '../../page-folders';
import { getImageMimeType } from '#lib/import/types.js';
import { drivePages } from './drive-pages';
import { isHistoryFileName } from '#lib/reading-history/paths.js';
import { driveHistoryPath } from './drive-history-path';
import { tokenManager } from '#lib/util/sync/providers/google-drive/token-manager.js';
import {
  registerWorkerAuthRefresher,
  TransientAuthRefreshError
} from '#lib/util/worker-auth-refresh.js';
import { waitFor } from '#lib/util/store-wait.js';
import {
  driveApiClient,
  escapeNameForDriveQuery
} from '#lib/util/sync/providers/google-drive/api-client.js';
import { driveFilesCache } from '#lib/util/sync/providers/google-drive/drive-files-cache.js';
import type { DriveSeriesListing } from './drive-listing';
import {
  GOOGLE_DRIVE_CONFIG,
  type DriveFile
} from '#lib/util/sync/providers/google-drive/constants.js';
import { findFile } from '#lib/util/backup.js';
import { cacheManager } from '../../cache-manager';
import { providerManager } from '../../provider-manager';
import { setActiveProviderKey, clearActiveProviderKey } from '../../provider-detection';
import {
  compareByAge,
  type FolderOperations,
  type FolderInfo,
  type FolderItem
} from '../../folder-deduplicator';
import { getCloudProviderCore } from '../../core/cloud-provider-core-registry';
import { ControlNodeCache, controlReadKey, readControlNodes } from '../../control-file-read';
import { withCloudBunkoStatus } from '#lib/catalog/cloud-bunko-marker.js';
import { cloudTestCredentials } from '../../cloud-test-hooks';
import {
  classifyDriveFailure,
  driveFailureOf,
  isDriveRateLimit,
  isQuotaExceededError,
  withDriveRetry,
  type DriveFailureKind
} from '../../core/providers/drive-http';

/** How long a resolved list of `mokuro-reader` root ids is trusted by `readControlFile`. */
const CONTROL_ROOTS_TTL_MS = 10 * 60 * 1000;
/** A cached root set that yields no file is re-resolved, at most this often. */
const CONTROL_ROOTS_RECHECK_MS = 60 * 1000;
/** Roots named in one control-file `files.list` (`'<id>' in parents or …`). */
const CONTROL_ROOTS_PER_QUERY = 25;
/**
 * A worker's transfer outlives the call that started it, so its token must too:
 * credentials handed to a worker are good for at least this long (backend mode
 * renews the token first when not). A worker that still meets a 401 asks the
 * main thread for a fresh one (`refreshedWorkerCredentials`).
 */
const WORKER_TOKEN_MIN_VALIDITY_MS = 15 * 60 * 1000;

/**
 * Has the user interacted with this page at all (sticky activation)? A
 * sign-in that leaves the page must never start before that: not at boot, not
 * from code that runs on its own. Sticky rather than transient on purpose: the
 * provider chunk a click loads first can outlast the few seconds a click's
 * transient activation lasts. Unknown (no User Activation API) counts as yes.
 */
function userHasActed(): boolean {
  const activation = (globalThis.navigator as { userActivation?: { hasBeenActive: boolean } })
    ?.userActivation;
  return activation ? activation.hasBeenActive : true;
}

/**
 * Metadata for a file selected from the Google Drive file picker
 */
interface PickedFile {
  /** File ID in Google Drive */
  id: string;
  /** File name */
  name: string | undefined;
  /** MIME type */
  mimeType: string | undefined;
}

/**
 * Google Drive Provider
 *
 * Wraps existing Google Drive integration into the unified SyncProvider interface.
 * This allows Drive to work alongside MEGA and WebDAV providers.
 */

/** How long a sign-in redirect may take to leave the page before it counts as failed. */
const REDIRECT_TIMEOUT_MS = 30_000;

/**
 * After starting the full-page sign-in: true if this page is shown again from
 * the back/forward cache (the user pressed Back on Google's page), false if it
 * is still here after REDIRECT_TIMEOUT_MS without having left.
 */
function signInPageReturned(): Promise<boolean> {
  return new Promise((resolve) => {
    const onShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      done(true);
    };
    const timer = setTimeout(() => done(false), REDIRECT_TIMEOUT_MS);
    function done(returned: boolean) {
      clearTimeout(timer);
      window.removeEventListener('pageshow', onShow);
      resolve(returned);
    }
    window.addEventListener('pageshow', onShow);
  });
}

class GoogleDriveProvider implements SyncProvider {
  readonly type = 'google-drive' as const;
  readonly name = 'Google Drive';
  readonly supportsWorkerDownload = true; // Workers can download directly with access token
  readonly supportsWorkerUpload = true;
  readonly uploadConcurrencyLimit = 4;
  readonly downloadConcurrencyLimit = 4;
  readonly pages: PageAccess = { ...drivePages, reconnect: () => void reconnectProvider(this) };

  private readerFolderId: string | null = null;
  private initializePromise: Promise<void> | null = null;
  private readerFolderPromise: Promise<string> | null = null; // Mutex for folder creation
  private cloudCore = getCloudProviderCore('google-drive');

  /** Control-file bodies by file id + version, so an unchanged marker is never re-downloaded. */
  private controlCache = new ControlNodeCache();
  /** Every exact-name `mokuro-reader` folder in My Drive root (one merged root), with when it was resolved. */
  private controlRoots: { ids: string[]; at: number } | null = null;

  /**
   * Assign the reader-folder id AND tell the status store about it.
   *
   * `getStatus().accountScope` is a function of this field, and the app has
   * TWO readers of that scope: `cloud-cache-key.ts`'s `activeAccountScope()`,
   * which calls `getStatus()` live, and `account-scope-store.ts`'s
   * `activeAccountScopeStore`, which is derived from the status STORE. Every
   * cover-drawing surface joins the store into its claim key, while
   * `acquireCover`, `refreshCoverKeys` and `cover-persist.ts` all use the live
   * read.
   *
   * Setting this field silently makes the two disagree: the live read starts
   * saying `google-drive:<folderId>` while the store still says
   * `google-drive:default`, so covers are WRITTEN and REFRESHED under the new
   * scope while every already-mounted card is still holding a handle under
   * the old one — a permanently blank cover that no re-request can repair,
   * because `refreshCoverKeys` cannot even find the holder's entry. Drive is
   * the only provider whose scope resolves lazily like this; every other one
   * has its discriminator at login.
   *
   * So the field is never assigned directly. Notifying only on a real change
   * keeps this off the hot path — `ensureReaderFolder` short-circuits on the
   * cached id long before it gets here.
   */
  private setReaderFolderId(folderId: string | null): void {
    if (this.readerFolderId === folderId) return;
    this.readerFolderId = folderId;
    providerManager.updateStatus();
  }

  /** A token to send now (backend mode renews one about to expire). */
  private getAccessToken(minValidityMs?: number): Promise<string> {
    return tokenManager.getAccessToken(minValidityMs);
  }

  /**
   * Fresh credentials for a transfer whose token Drive refused (a worker's,
   * through `worker-auth-refresh.ts`, or this thread's core call): a token
   * another request already renewed, else one renewed now through the auth
   * backend. Null when there is none (the 401 stands, as it always did);
   * transient when the backend cannot renew right now.
   */
  async refreshedWorkerCredentials(
    staleAuthorization: string
  ): Promise<Record<string, unknown> | null> {
    const stale = staleAuthorization.replace(/^Bearer\s+/i, '');
    const renewal = await tokenManager.renewRejectedToken(stale);
    if (renewal.kind === 'transient') {
      throw new TransientAuthRefreshError(
        'Google Drive sign-in renewal is temporarily unavailable - will retry later'
      );
    }
    if (renewal.kind !== 'renewed') return null;
    return {
      accessToken: renewal.token,
      ...(__MOKURO_TEST_HOOKS__ ? cloudTestCredentials() : {})
    };
  }

  isAuthenticated(): boolean {
    return tokenManager.isAuthenticated();
  }

  /**
   * Ensure Drive API is initialized when we have auth credentials
   * This handles the case where app restarts with existing auth - we need to
   * initialize the API clients (gapi, tokenClient) even though we're already "authenticated"
   */
  private async ensureInitialized(): Promise<void> {
    // If we're already initializing, wait for that to complete
    if (this.initializePromise) {
      return this.initializePromise;
    }

    // If not authenticated, don't initialize
    if (!this.isAuthenticated()) {
      return;
    }

    // Check if already initialized by testing if gapi.client.drive exists
    if (typeof gapi !== 'undefined' && gapi.client?.drive) {
      return; // Already initialized
    }

    // Need to initialize - create promise and store it to prevent concurrent inits
    this.initializePromise = (async () => {
      try {
        console.log('🔧 Initializing Drive API for existing auth...');
        await driveApiClient.initialize();
        console.log('✅ Drive API initialized');
      } catch (error) {
        console.error('Failed to initialize Drive API:', error);
        this.initializePromise = null;
        throw error;
      }
    })();

    return this.initializePromise;
  }

  getStatus(): ProviderStatus {
    const authenticated = this.isAuthenticated();
    const hasCredentials =
      browser &&
      localStorage.getItem(GOOGLE_DRIVE_CONFIG.STORAGE_KEYS.HAS_AUTHENTICATED) === 'true';

    // Get needsAttention from token manager (set when token expires/expiring)
    let needsAttention = false;
    tokenManager.needsAttention.subscribe((value) => {
      needsAttention = value;
    })();

    let statusMessage = 'Not connected';
    if (authenticated) {
      statusMessage = needsAttention
        ? 'Session expired - re-authentication required'
        : 'Connected to Google Drive';
    } else if (hasCredentials) {
      statusMessage = 'Configured (not connected)';
    } else {
      statusMessage = 'Not configured';
    }

    return withCloudBunkoStatus(this.type, {
      isAuthenticated: authenticated,
      hasStoredCredentials: hasCredentials,
      needsAttention,
      statusMessage,
      // this.readerFolderId is per-account (the mokuro-reader folder Drive
      // resolves/creates for the connected account) and non-secret, so it's a
      // real per-account discriminator once ensureReaderFolder() has resolved
      // it at least once. Before that first resolution (e.g. immediately
      // after login, before any operation has called ensureReaderFolder()),
      // there is nothing to key on yet, so this narrow window falls back to
      // the coarse 'default' scope — which does NOT distinguish between two
      // different Google accounts used in sequence in that window.
      accountScope: authenticated
        ? this.readerFolderId
          ? `google-drive:${this.readerFolderId}`
          : 'google-drive:default'
        : undefined
    });
  }

  async login(): Promise<void> {
    // A sign-in may leave the page only once the user has acted on it.
    const interactive = userHasActed();
    try {
      if (!browser) {
        throw new Error('Google Drive auth only works in browser');
      }

      // The consent-screen OAuth flow below lets the user pick a DIFFERENT
      // Google account without an explicit logout first. Drop any previous
      // account's cached reader-folder id up front — on both this instance
      // and driveFilesCache — so a fresh authorization always re-resolves
      // the folder for whichever account just authorized, and getStatus()
      // never reports a stale account's folder id as this account's scope.
      // driveFilesCache.clear() is the same reset logout's cacheManager.clearAll()
      // performs on this cache; reused directly here rather than adding a
      // second way to clear the same state. readerFolderPromise is cleared
      // too: otherwise a resolution still in flight from the previous
      // account is handed straight to the next ensureReaderFolder() caller
      // via the mutex check below (a resolution issued right after login()
      // routinely races this).
      this.setReaderFolderId(null);
      driveFilesCache.clear();
      this.readerFolderPromise = null;
      this.resetControlFileState();

      // Initialize Drive API if needed (this also initializes the token client)
      await driveApiClient.initialize();

      // The auth backend: a live session cookie reconnects at once; otherwise
      // the page leaves for Google's consent screen and the next load
      // finishes the sign-in (`tokenManager.restoreSession`).
      if (tokenManager.isBackendMode()) {
        const outcome = await tokenManager.connectViaBackend(interactive);
        if (outcome === 'connected') {
          setActiveProviderKey('google-drive');
          console.log('✅ Google Drive reconnected through its session');
          return;
        }
        if (outcome === 'redirecting') {
          // The page is navigating away; this settles only if it did not, or
          // if the user came BACK to this very page (Back on Google's screen
          // restores it from the back/forward cache): that is a cancel, not a
          // failure to report.
          if (await signInPageReturned()) {
            throw new ProviderError(
              'Google Drive sign-in cancelled',
              'google-drive',
              LOGIN_CANCELLED
            );
          }
          throw new Error('Google sign-in did not open');
        }
        // 'popup': the backend is not there: the implicit sign-in below.
      }

      // Request OAuth token with full consent screen (initial login)
      tokenManager.requestNewToken(true);

      // Wait for the token to be set — possibly already (a token client that
      // answered synchronously): `waitFor` takes the current value too.
      await waitFor(tokenManager.token, (token) => !!token, {
        timeoutMs: 60_000,
        timeoutMessage: 'Login timeout'
      });

      // Set the active provider key for lazy loading on next startup
      setActiveProviderKey('google-drive');
      console.log('✅ Google Drive login successful');
    } catch (error) {
      if (isLoginCancelled(error)) throw error;
      throw new ProviderError(
        `Google Drive login failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'google-drive',
        'LOGIN_FAILED',
        true
      );
    }
  }

  /**
   * This device only, unless `everywhere` (see `tokenManager.logout`): a
   * provider switch or the plain Log out must never revoke the Google grant
   * that other devices and a mokuro-bunko server may share.
   */
  async logout(options?: LogoutOptions): Promise<LogoutResult> {
    // Use full logout (clears token + auth history) not just clearToken
    const result = await tokenManager.logout(options);
    this.setReaderFolderId(null);
    this.resetControlFileState();
    this.initializePromise = null; // Reset initialization state
    // Clear the active provider key
    clearActiveProviderKey();
    console.log('Google Drive logged out');
    return result;
  }

  /** The user asked to reconnect (a cloud-page button). */
  async reauthenticate(): Promise<void> {
    tokenManager.reconnect();
  }

  // CONTROL FILES (cloud-direct Bunko marker, queue)

  /** Forget everything learned about one account's folders (logout, account change). */
  private resetControlFileState(): void {
    this.quickReaderIds = null;
    this.controlRoots = null;
    this.controlCache.clear();
  }

  /**
   * Every live `mokuro-reader` folder — top-level AND nested (`Backup/
   * mokuro-reader`): every root is read, and `pickReaderFolder` makes a
   * nested one the write root when no top-level one exists, so Bunko's
   * marker may live in any of them. Taken from the files cache's last
   * listing when it has one (no request), else one folder query. The ids
   * are cached for CONTROL_ROOTS_TTL_MS; an EMPTY answer is never cached
   * (the folder may be created any moment), and `readControlFile`
   * re-resolves FROM DRIVE (`force`, never the cache's possibly older
   * listing) when a cached set older than CONTROL_ROOTS_RECHECK_MS yields no
   * file, so a trashed/replaced root or a newly appeared one heals within a
   * minute. Never creates a folder.
   */
  private async resolveControlRoots(force: boolean): Promise<string[]> {
    const cached = this.controlRoots;
    if (!force && cached && Date.now() - cached.at < CONTROL_ROOTS_TTL_MS) return cached.ids;
    const listed = force ? null : driveFilesCache.getListedReaderFolderIds();
    const ids = (
      listed && listed.length > 0
        ? listed
        : (
            await driveApiClient.listFiles(
              `name='${escapeNameForDriveQuery(GOOGLE_DRIVE_CONFIG.FOLDER_NAMES.READER)}' and mimeType='${GOOGLE_DRIVE_CONFIG.MIME_TYPES.FOLDER}' and 'me' in owners and trashed=false`,
              'files(id)'
            )
          ).map((f) => f.id)
    ).sort();
    this.controlRoots = ids.length > 0 ? { ids, at: Date.now() } : null;
    return ids;
  }

  /**
   * The control-file nodes named `name` in any of the folders `rootIds` (the
   * library roots, or every copy of one series folder): ONE `files.list` per
   * CONTROL_ROOTS_PER_QUERY folders (in practice one), so the query string
   * and the request count stay bounded however many copies an account holds.
   */
  private async listControlNodes(name: string, rootIds: string[]) {
    const files = [];
    for (let i = 0; i < rootIds.length; i += CONTROL_ROOTS_PER_QUERY) {
      const parents = rootIds
        .slice(i, i + CONTROL_ROOTS_PER_QUERY)
        .map((id) => `'${escapeNameForDriveQuery(id)}' in parents`)
        .join(' or ');
      files.push(
        ...(await driveApiClient.listFiles(
          `name='${escapeNameForDriveQuery(name)}' and trashed=false and (${parents})`,
          'files(id,name,md5Checksum,modifiedTime,parents)'
        ))
      );
    }
    return files.map((f) => ({
      id: f.id,
      // md5Checksum is the content test; modifiedTime has no sub-second
      // precision, so on its own it can miss two writes inside one second.
      etag: `${f.md5Checksum ?? ''}:${f.modifiedTime ?? ''}`,
      ...(f.modifiedTime ? { modified: f.modifiedTime } : {})
    }));
  }

  /**
   * A series folder's control file: the folders are every listed folder named
   * like `folder` (the parents of its files in the files cache, no lookup),
   * so a read is ONE `files.list` for the nodes plus one `alt=media` per node
   * whose md5 + modifiedTime changed. A folder the listing does not hold has
   * no file: null, with no request.
   */
  private async readSeriesControlFile(
    name: string,
    folder: string,
    ifNoneMatch: string | undefined
  ): Promise<ControlFileResult> {
    const key = controlReadKey(name, folder);
    const folderIds = folder === '' ? [] : driveFilesCache.getListedSeriesFolderIds(folder);
    const listed = folderIds.length > 0 ? await this.listControlNodes(name, folderIds) : [];
    return readControlNodes(
      key,
      listed,
      (node) => driveApiClient.downloadFile(node.id),
      this.controlCache,
      ifNoneMatch
    );
  }

  /**
   * Read a control file from the library root. Requests per read: one
   * `files.list` for the file (plus one for the root folder ids when the
   * cached set is older than 10 minutes, empty, or just yielded no file), and
   * one `alt=media` download per node whose md5 + modifiedTime changed.
   */
  async readControlFile(
    name: string,
    opts?: { ifNoneMatch?: string; folder?: string }
  ): Promise<ControlFileResult> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }
    try {
      await this.ensureInitialized();
      if (opts?.folder !== undefined) {
        return await this.readSeriesControlFile(name, opts.folder, opts.ifNoneMatch);
      }
      let rootIds = await this.resolveControlRoots(false);
      if (rootIds.length === 0) {
        this.controlCache.retain(name, []);
        return null;
      }
      let listed = await this.listControlNodes(name, rootIds);
      if (
        listed.length === 0 &&
        this.controlRoots &&
        Date.now() - this.controlRoots.at >= CONTROL_ROOTS_RECHECK_MS
      ) {
        // The cached roots found nothing: they may be stale (trashed, or a
        // sibling root appeared). Re-resolve before answering "none".
        const fresh = await this.resolveControlRoots(true);
        if (fresh.join() !== rootIds.join()) {
          rootIds = fresh;
          listed = fresh.length > 0 ? await this.listControlNodes(name, fresh) : [];
        }
      }
      return await readControlNodes(
        name,
        listed,
        (node) => driveApiClient.downloadFile(node.id),
        this.controlCache,
        opts?.ifNoneMatch
      );
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      // api-client surfaces failures as a DriveApiError / DriveHttpError
      // carrying `status` and, when classified, `kind` (after its own auto
      // re-auth / token clearing). A classified kind wins: a full account or
      // a rate limit answers 403 too, and is no auth failure. An unclassified
      // error falls back to the status, where a 403 rate limit that outlasted
      // the retries is still no auth failure.
      const { status, kind } = (error ?? {}) as { status?: number; kind?: DriveFailureKind };
      const isAuth = kind
        ? kind === 'auth'
        : status === 401 || (status === 403 && !isDriveRateLimit(driveFailureOf(error)));
      const isNetwork =
        (error as { isNetworkError?: boolean } | null)?.isNetworkError === true || status === 0;
      throw new ProviderError(
        `Failed to read control file ${name}: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'google-drive',
        isAuth ? 'AUTH_EXPIRED' : 'CONTROL_READ_FAILED',
        isAuth,
        isNetwork
      );
    }
  }

  // VOLUME STORAGE METHODS

  async listCloudVolumes(): Promise<CloudFileMetadata[]> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }

    // Ensure API is initialized before using it
    await this.ensureInitialized();

    try {
      console.log('Querying Google Drive for files...');

      // Query Drive API directly for all files owned by user
      const allItems = await driveApiClient.listFiles(
        `'me' in owners and trashed=false`,
        'files(id,name,mimeType,modifiedTime,size,parents,description)'
      );

      // Build folder map (folder ID -> folder name)
      const READER_FOLDER_NAME = GOOGLE_DRIVE_CONFIG.FOLDER_NAMES.READER;
      const folderNames = new Map<string, string>();
      const folders = new Map<string, { name: string; parent?: string }>();
      const cbzFiles: any[] = [];
      const sidecarFiles: any[] = [];
      const jsonFiles: any[] = [];
      const historyFiles: any[] = [];

      for (const item of allItems) {
        if (item.mimeType === GOOGLE_DRIVE_CONFIG.MIME_TYPES.FOLDER) {
          folderNames.set(item.id, item.name);
          folders.set(item.id, { name: item.name, parent: item.parents?.[0] });
        } else if (isCbzFile(item.name)) {
          cbzFiles.push(item);
        } else if (isHistoryFileName(item.name)) {
          historyFiles.push(item);
        } else if (isSidecarFile(item.name)) {
          sidecarFiles.push(item);
        } else if (isRootConfigFile(item.name)) {
          jsonFiles.push(item);
        }
      }

      console.log(
        `Found ${cbzFiles.length} CBZ files, ${sidecarFiles.length} sidecar files, ${jsonFiles.length} JSON files, and ${folderNames.size} folders`
      );

      // Transform all files to DriveFileMetadata format with paths
      const cloudVolumes: DriveFileMetadata[] = [];

      // Add CBZ files (with parent folder in path)
      for (const file of cbzFiles) {
        const parentId = file.parents?.[0];
        const parentName = parentId ? folderNames.get(parentId) : null;

        // Only include files that have a parent folder (series folder)
        if (parentName) {
          const path = `${parentName}/${file.name}`;
          cloudVolumes.push({
            provider: 'google-drive',
            fileId: file.id,
            path: path,
            modifiedTime: file.modifiedTime || new Date().toISOString(),
            size: file.size ? parseInt(file.size) : 0,
            description: file.description,
            parentId: parentId,
            name: file.name
          });
        }
      }

      // Add sidecar files (same parent-path resolution as CBZ files)
      for (const file of sidecarFiles) {
        const parentId = file.parents?.[0];
        const parentName = parentId ? folderNames.get(parentId) : null;
        if (!parentName) continue;

        const path = `${parentName}/${file.name}`;
        cloudVolumes.push({
          provider: 'google-drive',
          fileId: file.id,
          path,
          modifiedTime: file.modifiedTime || new Date().toISOString(),
          size: file.size ? parseInt(file.size) : 0,
          description: file.description,
          parentId,
          name: file.name
        });
      }

      // Add JSON files. Root config files are keyed by BASENAME alone, so one
      // living in a SERIES folder (a nested catalog.json, say) must keep its
      // full path — cached at the bare name it would shadow the real root file
      // and readers would fetch the wrong one. Matches MEGA's
      // `isJson && pathParts.length === 0` guard.
      for (const file of jsonFiles) {
        const parentId = file.parents?.[0];
        const parentName = parentId ? folderNames.get(parentId) : undefined;
        const isInSeriesFolder = !!parentName && parentName !== READER_FOLDER_NAME;

        cloudVolumes.push({
          provider: 'google-drive',
          fileId: file.id,
          path: isInSeriesFolder ? `${parentName}/${file.name}` : file.name,
          modifiedTime: file.modifiedTime || new Date().toISOString(),
          size: file.size ? parseInt(file.size) : 0,
          description: file.description,
          parentId,
          name: file.name
        });
      }

      // Reading history: mokuro-reader/history/<device>/<file>, by its full path.
      for (const file of historyFiles) {
        const path = driveHistoryPath(file, folders, READER_FOLDER_NAME);
        if (!path) continue;
        cloudVolumes.push({
          provider: 'google-drive',
          fileId: file.id,
          path,
          modifiedTime: file.modifiedTime || new Date().toISOString(),
          size: file.size ? parseInt(file.size) : 0,
          description: file.description,
          parentId: file.parents?.[0],
          name: file.name
        });
      }

      console.log(
        `✅ Listed ${cloudVolumes.length} files from Google Drive (${cbzFiles.length} CBZ, ${sidecarFiles.length} sidecars, ${jsonFiles.length} JSON)`
      );
      return cloudVolumes;
    } catch (error) {
      throw new ProviderError(
        `Failed to list cloud volumes: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'google-drive',
        'LIST_FAILED',
        false,
        true
      );
    }
  }

  async listLibrary(opts?: ListLibraryOptions): Promise<LibraryListing> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }
    await this.ensureInitialized();
    try {
      return await driveFilesCache.listLibrary(opts);
    } catch (error) {
      throw new ProviderError(
        `Failed to list cloud volumes: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'google-drive',
        'LIST_FAILED',
        false,
        true
      );
    }
  }

  async listSeriesFolder(series: string): Promise<DriveSeriesListing> {
    const readers = await this.ownReaderFolderIds();
    return driveFilesCache.listSeriesFolder(series.replace(/^\/+|\/+$/g, ''), readers);
  }

  async listRoot(): Promise<RootListing> {
    const readers = await this.ownReaderFolderIds();
    return readers.length === 0 ? { files: [], folders: [] } : driveFilesCache.listRoot(readers);
  }

  private async ownReaderFolderIds(): Promise<string[]> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }
    return this.quickReaderFolderIds();
  }

  /**
   * The page folders of one series, as listed. By the exact name: two folders whose
   * names only fold alike are two series.
   */
  private pageFoldersIn(series: string): PageFolder[] {
    return driveFilesCache.listing?.getPageFolders(series) ?? [];
  }

  /** The listed page folder this path lies in. */
  private pageFolderAround(path: string): PageFolder | undefined {
    const trimmed = path.replace(/^\/+|\/+$/g, '');
    return this.pageFoldersIn(trimmed.split('/')[0]).find((folder) =>
      trimmed.startsWith(`${folder.path}/`)
    );
  }

  /**
   * One upload and its receipt — nothing more. It used to end with a
   * whole-account refetch (13+ `files.list` pages on a 12,500-file library)
   * per upload, so every progress sync that wrote `volume-data.json` paid a
   * full listing (#288). Nothing needs it: every caller records the upload in
   * the cache from the receipt (`uploadCacheEntry`: id, server stamps,
   * version, and where the file now lives), and other devices' writes reach
   * the cache through the change feed at the top of each sync
   * (`driveFilesCache.refreshFromChanges`). So there is no `blindUploadFile`
   * here: this one already is.
   */
  async uploadFile(
    path: string,
    blob: Blob,
    description?: string,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<UploadFileResult> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }

    // Ensure API is initialized before using it
    await this.ensureInitialized();

    try {
      // Parse path: "SeriesTitle/VolumeTitle.cbz" or "volume-data.json"
      const pathParts = path.split('/');
      const fileName = pathParts.pop() || path;
      const seriesTitle = pathParts.join('/');

      // Determine MIME type from extension
      const lowerFileName = fileName.toLowerCase();
      // The listing leaves images out by the type stored with them.
      const mimeType = lowerFileName.endsWith('.json')
        ? 'application/json'
        : isImageName(fileName)
          ? getImageMimeType(fileName.slice(fileName.lastIndexOf('.') + 1))
          : lowerFileName.endsWith('.events')
            ? 'application/octet-stream'
            : 'application/x-cbz';

      // Ensure folder structure exists
      const rootFolderId = await this.ensureReaderFolder();
      let targetFolderId = rootFolderId;

      if (seriesTitle) {
        targetFolderId = await this.ensureSeriesFolder(seriesTitle);
      }

      // Find existing file for replacement
      const existingFileId = await findFile(fileName, targetFolderId);
      if (existingFileId && this.pageFolderAround(path)) {
        throw new ProviderError(`'${path}' is there already`, 'google-drive', 'TARGET_EXISTS');
      }

      // Upload (create or update) via shared provider core.
      const token = await this.getAccessToken();
      if (!token) {
        throw new Error('No access token available');
      }
      const uploaded = await this.cloudCore.uploadFile({
        seriesTitle,
        filename: fileName,
        blob,
        credentials: {
          accessToken: token,
          seriesFolderId: targetFolderId
        },
        mimeType,
        existingFileId: existingFileId || undefined,
        onProgress,
        refreshAuth: (stale) => this.refreshedWorkerCredentials(stale)
      });

      // Update file description if provided
      if (description) {
        await driveApiClient.updateFileDescription(uploaded.fileId, description);
      }

      console.log(`✅ Uploaded ${fileName} to Google Drive (${uploaded.fileId})`);
      // Where the file lives, so the cache entry carries it (the response
      // names it; the folder we wrote into and the name we gave otherwise).
      // A description update is a second change: the upload's `version` no
      // longer names the file's current revision.
      const { revision, ...receipt } = uploaded;
      return {
        ...receipt,
        ...(revision && !description ? { revision } : {}),
        parentId: uploaded.parentId ?? targetFolderId,
        name: uploaded.name ?? fileName
      };
    } catch (error) {
      // A full drive keeps its own code and message (the transports throw
      // the storage-full error), for the UI to show as is.
      if (isQuotaExceededError(error)) throw error;
      if (error instanceof ProviderError && error.code === 'TARGET_EXISTS') throw error;
      throw new ProviderError(
        `Failed to upload file: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'google-drive',
        'UPLOAD_FAILED',
        false,
        true
      );
    }
  }

  private quickReaderIds: { at: number; ids: Promise<string[]> } | null = null;

  /**
   * Every live reader folder's id this account OWNS (duplicates included, as
   * the listing sees them — it lists `'me' in owners` only). The quick tier's
   * three reads start together: one lookup serves them all (30 s). A failed one
   * is not kept, nor one that found none: the first upload makes the folder.
   */
  private quickReaderFolderIds(): Promise<string[]> {
    if (this.quickReaderIds && Date.now() - this.quickReaderIds.at < 30_000) {
      return this.quickReaderIds.ids;
    }
    const ids = (async () => {
      await this.ensureInitialized();
      const folders = await driveApiClient.listFiles(
        `name='${escapeNameForDriveQuery(GOOGLE_DRIVE_CONFIG.FOLDER_NAMES.READER)}' and ` +
          `mimeType='${GOOGLE_DRIVE_CONFIG.MIME_TYPES.FOLDER}' and trashed=false and 'me' in owners`,
        'files(id)'
      );
      return folders.map((folder) => folder.id);
    })();
    const entry = { at: Date.now(), ids };
    this.quickReaderIds = entry;
    const forget = () => {
      if (this.quickReaderIds === entry) this.quickReaderIds = null;
    };
    ids.then((found) => found.length === 0 && forget(), forget);
    return ids;
  }

  /**
   * `files.list` over children of `parentIds`, chunked so the query stays
   * short. Owned files only — the full listing's own filter (`'me' in owners`),
   * so a folder someone shared can never feed the quick tier what the listing
   * would refuse.
   */
  private async childrenOf(parentIds: string[], clause: string, fields: string) {
    const out: DriveFile[] = [];
    for (let i = 0; i < parentIds.length; i += 40) {
      const parents = parentIds
        .slice(i, i + 40)
        .map((id) => `'${id}' in parents`)
        .join(' or ');
      out.push(
        ...(await driveApiClient.listFiles(
          `(${parents}) and trashed=false and 'me' in owners${clause}`,
          fields
        ))
      );
    }
    return out;
  }

  /**
   * The cold probe's read, no listing: every reader folder (duplicates
   * included, as the listing would), then the file of that name in any of
   * them — two `files.list` calls.
   */
  async readRootFileCopies(name: string): Promise<Blob[]> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }
    const readers = await this.quickReaderFolderIds();
    if (readers.length === 0) return [];
    const files = await this.childrenOf(
      readers,
      ` and name='${escapeNameForDriveQuery(name)}' and ` +
        `mimeType!='${GOOGLE_DRIVE_CONFIG.MIME_TYPES.FOLDER}'`,
      'files(id, name)'
    );
    return Promise.all(
      files.map((file) =>
        this.downloadFile({
          provider: 'google-drive',
          fileId: file.id,
          path: name,
          modifiedTime: '',
          size: 0
        })
      )
    );
  }

  /**
   * The quick tier's listing of `<reader>/<folder>/…` without the account-wide
   * listing: one `files.list` per folder level (reader folders, the folder,
   * then each level below), entries shaped exactly as the Drive files cache
   * shapes them (`drive-files-cache.ts`), so stamps recorded from them hold.
   */
  async listFolder(folder: string): Promise<CloudFileMetadata[]> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }
    const FOLDER = GOOGLE_DRIVE_CONFIG.MIME_TYPES.FOLDER;
    const fields = 'files(id,name,mimeType,modifiedTime,size,parents,description)';
    const readers = await this.quickReaderFolderIds();
    if (readers.length === 0) return [];
    const tops = await this.childrenOf(
      readers,
      ` and name='${escapeNameForDriveQuery(folder)}' and mimeType='${FOLDER}'`,
      'files(id,name)'
    );
    const out: DriveFileMetadata[] = [];
    // folder id -> its path below the reader root
    let level = new Map<string, string>(tops.map((top) => [top.id, folder]));
    for (let depth = 0; level.size > 0 && depth < 8; depth++) {
      const next = new Map<string, string>();
      const items = await this.childrenOf([...level.keys()], '', fields);
      for (const item of items) {
        const parentId = item.parents?.find((id) => level.has(id));
        if (!parentId) continue;
        const path = `${level.get(parentId)}/${item.name}`;
        if (item.mimeType === FOLDER) {
          next.set(item.id, path);
          continue;
        }
        if (!isSyncableFile(path)) continue;
        out.push({
          provider: 'google-drive',
          fileId: item.id,
          name: item.name,
          modifiedTime: item.modifiedTime || new Date().toISOString(),
          size: item.size ? parseInt(String(item.size)) : 0,
          path,
          description: item.description,
          parentId
        });
      }
      level = next;
    }
    return out;
  }

  /**
   * `SyncProvider.statFile`: `files.get` with only the stamp fields (one small
   * metadata request through the retrying client). `version` is the revision
   * — monotonic, any change bumps it. A 404 or a trashed file is gone.
   */
  async statFile(file: CloudFileMetadata): Promise<FileStamp | null> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }
    await this.ensureInitialized();
    let meta: {
      size?: string | number;
      modifiedTime?: string;
      version?: string | number;
      trashed?: boolean;
    };
    try {
      meta = await driveApiClient.getFileMetadata(
        file.fileId,
        'id,size,modifiedTime,version,md5Checksum,trashed'
      );
    } catch (error) {
      if ((error as { status?: number })?.status === 404) return null;
      throw error;
    }
    if (!meta || meta.trashed) return null;
    const size = Number(meta.size);
    return {
      size: Number.isFinite(size) ? size : 0,
      modifiedTime: typeof meta.modifiedTime === 'string' ? meta.modifiedTime : '',
      ...(meta.version !== undefined && meta.version !== null
        ? { revision: String(meta.version) }
        : {})
    };
  }

  async downloadFile(
    file: CloudFileMetadata,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<Blob> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }

    // Ensure API is initialized before using it
    await this.ensureInitialized();

    // Extract file ID from metadata
    const fileId = file.fileId;

    try {
      const token = await this.getAccessToken();
      if (!token) {
        throw new Error('No access token available');
      }
      const data = await this.cloudCore.downloadFile({
        fileId,
        credentials: { accessToken: token },
        expectedSize: file.size && file.size > 0 ? file.size : undefined,
        onProgress,
        refreshAuth: (stale) => this.refreshedWorkerCredentials(stale)
      });
      const blob = new Blob([data], { type: 'application/zip' });
      console.log(`✅ Downloaded file from Google Drive (${fileId})`);
      return blob;
    } catch (error) {
      throw new ProviderError(
        `Failed to download file: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'google-drive',
        'DOWNLOAD_FAILED',
        false,
        true
      );
    }
  }

  async deleteFile(file: CloudFileMetadata): Promise<void> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }
    if (this.pageFolderAround(file.path)) throw pageFolderRefusal.deleteFolder(this);

    // Ensure API is initialized before using it
    await this.ensureInitialized();

    // Extract file ID from metadata
    const fileId = file.fileId;

    try {
      // Delete from Drive
      await driveApiClient.deleteFile(fileId);

      // Update cache
      const { driveFilesCache } =
        await import('#lib/util/sync/providers/google-drive/drive-files-cache.js');
      driveFilesCache.removeById(fileId);

      console.log(`✅ Deleted file from Google Drive (${fileId})`);
    } catch (error) {
      // Typed NOT_FOUND: DriveApiError carries the HTTP status; a 404 on a
      // fileId-based delete means the file is already gone. The shared layer
      // treats that as converged — by code only, never message text.
      if ((error as { status?: number })?.status === 404) {
        throw new ProviderError(`File not found: ${file.path}`, 'google-drive', 'NOT_FOUND');
      }
      throw new ProviderError(
        `Failed to delete volume CBZ: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'google-drive',
        'DELETE_FAILED',
        false,
        true
      );
    }
  }

  async renameFile(file: CloudFileMetadata, newPath: string): Promise<DriveFileMetadata> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }

    await this.ensureInitialized();

    const normalizedNewPath = newPath.replace(/^\/+|\/+$/g, '');
    if (file.path === normalizedNewPath) {
      return file as DriveFileMetadata;
    }
    if (this.pageFolderAround(file.path)) throw pageFolderRefusal.renameVolume(this);

    try {
      const pathParts = normalizedNewPath.split('/');
      const newFileName = pathParts.pop() || normalizedNewPath;
      const newSeriesTitle = pathParts.join('/');
      const targetFolderId = newSeriesTitle
        ? await this.ensureSeriesFolder(newSeriesTitle)
        : await this.ensureReaderFolder();

      const existingTargetId = await findFile(newFileName, targetFolderId);
      if (existingTargetId && existingTargetId !== file.fileId) {
        throw new ProviderError(
          `Target file already exists at '${normalizedNewPath}'`,
          'google-drive',
          'TARGET_EXISTS'
        );
      }

      const driveFile = file as DriveFileMetadata;
      const oldParentId =
        driveFile.parentId ||
        (file.path.includes('/')
          ? (await this.findFolderByPath(file.path.split('/').slice(0, -1).join('/')))?.id
          : null);

      const updated = await driveApiClient.updateFileMetadata(
        file.fileId,
        { name: newFileName },
        {
          addParents: oldParentId && oldParentId !== targetFolderId ? targetFolderId : undefined,
          removeParents: oldParentId && oldParentId !== targetFolderId ? oldParentId : undefined,
          fields: 'id,name,parents,modifiedTime,size,description'
        }
      );

      return {
        provider: 'google-drive',
        fileId: updated.id || file.fileId,
        path: normalizedNewPath,
        // `fields=` above asks for modifiedTime explicitly, so the fallback is
        // near-unreachable — but a fallback that fabricates a client time MUST
        // carry the provisional flag, or a stamp built from it would publish a
        // clock we invented (the exact defect the rename door closed).
        modifiedTime: updated.modifiedTime || file.modifiedTime || new Date().toISOString(),
        ...(updated.modifiedTime || file.modifiedTime ? {} : { modifiedTimeProvisional: true }),
        size: updated.size ? parseInt(updated.size, 10) : file.size,
        description: updated.description ?? file.description,
        parentId: updated.parents?.[0] || targetFolderId,
        name: updated.name || newFileName
      };
    } catch (error) {
      if (error instanceof ProviderError) {
        throw error;
      }
      // Typed NOT_FOUND: a 404 on the fileId-based move means the source is
      // gone (deleted elsewhere / stale cached id). The shared rename layer
      // treats this as a GENUINE failure — never "already moved".
      if ((error as { status?: number })?.status === 404) {
        throw new ProviderError(`File not found: ${file.path}`, 'google-drive', 'NOT_FOUND');
      }
      throw new ProviderError(
        `Failed to rename file: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'google-drive',
        'RENAME_FAILED',
        false,
        true
      );
    }
  }

  async renameFolder(oldPath: string, newPath: string): Promise<DriveFileMetadata[]> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }

    await this.ensureInitialized();

    const normalizedOldPath = oldPath.replace(/^\/+|\/+$/g, '');
    const normalizedNewPath = newPath.replace(/^\/+|\/+$/g, '');
    if (normalizedOldPath === normalizedNewPath) {
      return driveFilesCache.getDriveFilesBySeries(normalizedOldPath);
    }
    if (this.pageFoldersIn(normalizedOldPath.split('/')[0]).length > 0) {
      throw pageFolderRefusal.renameSeries(this);
    }

    try {
      const existingFiles = driveFilesCache.getDriveFilesBySeries(normalizedOldPath);
      if (existingFiles.length === 0) {
        return [];
      }

      const folder = await this.findFolderByPath(normalizedOldPath);
      if (!folder) {
        throw new ProviderError(
          `Series folder '${normalizedOldPath}' not found`,
          'google-drive',
          'FOLDER_NOT_FOUND'
        );
      }

      const targetFolder = await this.findFolderByPath(normalizedNewPath);
      if (targetFolder && targetFolder.id !== folder.id) {
        throw new ProviderError(
          `Target series folder already exists at '${normalizedNewPath}'`,
          'google-drive',
          'TARGET_EXISTS'
        );
      }

      const pathParts = normalizedNewPath.split('/');
      const newFolderName = pathParts.pop() || normalizedNewPath;
      const newParentPath = pathParts.join('/');
      const targetParentId = newParentPath
        ? await this.ensureSeriesFolder(newParentPath)
        : await this.ensureReaderFolder();

      await driveApiClient.updateFileMetadata(
        folder.id,
        { name: newFolderName },
        {
          addParents:
            folder.parentId && folder.parentId !== targetParentId ? targetParentId : undefined,
          removeParents:
            folder.parentId && folder.parentId !== targetParentId ? folder.parentId : undefined,
          fields: 'id,name,parents'
        }
      );

      return existingFiles.map((existingFile) => ({
        ...existingFile,
        path: `${normalizedNewPath}${existingFile.path.slice(normalizedOldPath.length)}`
      }));
    } catch (error) {
      if (error instanceof ProviderError) {
        throw error;
      }
      throw new ProviderError(
        `Failed to rename series folder: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'google-drive',
        'RENAME_FAILED',
        false,
        true
      );
    }
  }

  /**
   * Remove a series directory only if the SERVER confirms it is empty — never
   * a blind recursive delete (Drive folder deletion is recursive). Emptiness
   * is checked with a live files.list query for the folder's children, NOT
   * the cached listing, which can lag behind a just-completed rename.
   *
   * To the trash, never files.delete: under `drive.file` that query leaves
   * out files the app did not create, and they go with the folder.
   */
  async removeDirectoryIfEmpty(relativePath: string): Promise<void> {
    if (!this.isAuthenticated()) return;

    const normalized = relativePath.replace(/^\/+|\/+$/g, '');
    if (!normalized) return;
    // One without pages yet is an upload that has begun.
    const [series] = normalized.split('/');
    if (this.pageFoldersIn(series).some(({ path }) => path === normalized)) return;

    try {
      await this.ensureInitialized();

      const folder = await this.findFolderByPath(normalized);
      if (!folder) return;

      // Server-side emptiness check: live children query against the folder id.
      const children = await driveApiClient.listFiles(
        `'${folder.id}' in parents and trashed=false`,
        'files(id)'
      );
      if (children.length > 0) return;

      await driveApiClient.updateFileMetadata(folder.id, { trashed: true }, { fields: 'id' });
      console.log(`✅ Pruned empty series folder '${normalized}' from Google Drive`);
    } catch (error) {
      // Best-effort: an orphaned empty directory is harmless.
      console.warn(`Could not prune Google Drive folder '${normalized}':`, error);
    }
  }

  /**
   * Remove an entire series folder, to Drive's trash (never files.delete: it
   * may hold files the app cannot see, see removeDirectoryIfEmpty).
   */
  async deleteSeriesFolder(seriesTitle: string): Promise<void> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }

    // The folder takes its page folders to the trash, which nobody asked for.
    // Never `FOLDER_DELETE_REFUSED`: that has the listed files deleted one by one,
    // and with them the `.mokuro` beside a page folder.
    if (this.pageFoldersIn(seriesTitle).length > 0) {
      throw new ProviderError(
        `This series has page folders in ${this.name}. Delete the folder there.`,
        'google-drive',
        PAGE_FOLDER_CODE
      );
    }

    // Ensure API is initialized before using it
    await this.ensureInitialized();

    try {
      // Get the folder ID from cache - files store their parent folder ID
      const seriesFiles = driveFilesCache.getDriveFilesBySeries(seriesTitle);

      if (seriesFiles.length === 0) {
        console.log(`No files found for series '${seriesTitle}' in cache`);
        return; // Nothing to delete
      }

      // Only a file directly in the folder names it: one that lies deeper names a
      // subfolder.
      const direct = seriesFiles.filter((f) => isDirectlyInFolder(f.path, seriesTitle));
      const [folderId, another] = new Set(direct.map((f) => f.parentId));

      // The library's own folder never goes, and of a series in two folders neither
      // does: what else they hold, nobody was shown. Its files go one by one.
      if (
        !folderId ||
        another !== undefined ||
        seriesTitle === GOOGLE_DRIVE_CONFIG.FOLDER_NAMES.READER
      ) {
        throw new ProviderError(
          `No one folder is the series '${seriesTitle}'`,
          'google-drive',
          'FOLDER_NOT_FOUND',
          false,
          false
        );
      }

      // The contents go to the trash with the folder.
      await driveApiClient.updateFileMetadata(folderId, { trashed: true }, { fields: 'id' });

      console.log(`✅ Moved series folder '${seriesTitle}' to Google Drive's trash`);
    } catch (error) {
      if (error instanceof ProviderError) {
        throw error;
      }
      throw new ProviderError(
        `Failed to delete series folder: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'google-drive',
        'DELETE_FAILED',
        false,
        true
      );
    }
  }

  /**
   * Show Google Drive file picker for selecting CBZ/ZIP files or folders
   * Opens the Google Picker UI, expands any selected folders, and returns all files
   */
  async showFilePicker(): Promise<PickedFile[]> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }

    // Ensure API is initialized before using it
    await this.ensureInitialized();

    return new Promise((resolve, reject) => {
      const showPicker = async () => {
        try {
          // Ensure reader folder exists first
          const readerFolderId = await this.ensureReaderFolder();

          // Get access token
          const token = await this.getAccessToken();

          if (!token) {
            throw new Error('No access token available');
          }

          // Create a view for ZIP/CBZ files
          const docsView = new google.picker.DocsView(google.picker.ViewId.DOCS)
            .setMimeTypes(
              'application/zip,application/x-zip-compressed,application/vnd.comicbook+zip,application/x-cbz'
            )
            .setMode(google.picker.DocsViewMode.LIST)
            .setIncludeFolders(true)
            .setSelectFolderEnabled(true);

          // Set parent folder if we have one
          if (readerFolderId) {
            docsView.setParent(readerFolderId);
          }

          // Create a view specifically for folders
          const folderView = new google.picker.DocsView(
            google.picker.ViewId.FOLDERS
          ).setSelectFolderEnabled(true);

          if (readerFolderId) {
            folderView.setParent(readerFolderId);
          }

          // Create picker with callback
          const picker = new google.picker.PickerBuilder()
            .addView(docsView)
            .addView(folderView)
            .setOAuthToken(token)
            .setAppId(GOOGLE_DRIVE_CONFIG.CLIENT_ID)
            .setDeveloperKey(GOOGLE_DRIVE_CONFIG.API_KEY)
            .enableFeature(google.picker.Feature.MULTISELECT_ENABLED)
            .setCallback(async (data: google.picker.ResponseObject) => {
              try {
                if (data[google.picker.Response.ACTION] === google.picker.Action.PICKED) {
                  const docs = data[google.picker.Response.DOCUMENTS];
                  if (!docs) return;

                  // Expand folders and collect all files
                  const allFiles: PickedFile[] = [];

                  for (const doc of docs) {
                    const pickedFile = {
                      id: doc[google.picker.Document.ID],
                      name: doc[google.picker.Document.NAME],
                      mimeType: doc[google.picker.Document.MIME_TYPE]
                    };

                    if (pickedFile.mimeType === 'application/vnd.google-apps.folder') {
                      // Recursively process folder
                      const folderFiles = await this.listFilesInFolder(pickedFile.id);
                      allFiles.push(...folderFiles);
                    } else {
                      // Add regular file
                      allFiles.push(pickedFile);
                    }
                  }

                  // Filter to only ZIP/CBZ files
                  const zipFiles = allFiles.filter((file) => {
                    const mimeType = (file.mimeType || '').toLowerCase();
                    return mimeType.includes('zip') || mimeType.includes('cbz');
                  });

                  resolve(zipFiles);
                } else if (data[google.picker.Response.ACTION] === google.picker.Action.CANCEL) {
                  resolve([]); // User cancelled
                }
              } catch (error) {
                reject(
                  new ProviderError(
                    `Failed to process selected files: ${error instanceof Error ? error.message : 'Unknown error'}`,
                    'google-drive',
                    'PICKER_PROCESSING_FAILED',
                    false,
                    false
                  )
                );
              }
            })
            .build();

          picker.setVisible(true);
        } catch (error) {
          reject(
            new ProviderError(
              `Failed to show file picker: ${error instanceof Error ? error.message : 'Unknown error'}`,
              'google-drive',
              'PICKER_FAILED',
              false,
              false
            )
          );
        }
      };

      showPicker();
    });
  }

  /**
   * List all files in a folder recursively
   * Expands subfolders and returns all ZIP/CBZ files
   * Note: ensureInitialized() is already called by showFilePicker() before this is invoked
   */
  private async listFilesInFolder(folderId: string): Promise<PickedFile[]> {
    try {
      const files = await driveApiClient.listFiles(
        `'${folderId}' in parents and (mimeType='application/zip' or mimeType='application/x-zip-compressed' or mimeType='application/vnd.comicbook+zip' or mimeType='application/x-cbz' or mimeType='application/vnd.google-apps.folder') and trashed=false`,
        'files(id, name, mimeType)'
      );

      const allFiles: PickedFile[] = [];

      for (const file of files) {
        if (file.mimeType === 'application/vnd.google-apps.folder') {
          // Recursively process subfolder
          const subfolderFiles = await this.listFilesInFolder(file.id);
          allFiles.push(...subfolderFiles);
        } else {
          // Add file
          allFiles.push({
            id: file.id,
            name: file.name,
            mimeType: file.mimeType
          });
        }
      }

      return allFiles;
    } catch (error) {
      console.error('Error listing files in folder:', error);
      return [];
    }
  }

  /**
   * Convert picked files from file picker to full CloudFileMetadata objects
   * Fetches size and modifiedTime from Drive API for each file
   */
  async getCloudFileMetadata(
    pickedFiles: PickedFile[]
  ): Promise<import('../../provider-interface').CloudFileMetadata[]> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }

    // Ensure API is initialized before using it
    await this.ensureInitialized();

    try {
      // Fetch full metadata for each file in parallel
      const metadataPromises = pickedFiles.map(async (picked) => {
        const metadata = await driveApiClient.getFileMetadata(picked.id, 'name,size,modifiedTime');

        return {
          provider: 'google-drive' as const,
          fileId: picked.id,
          path: metadata.name, // Use filename as path (no folders for sideloaded files)
          modifiedTime: metadata.modifiedTime || new Date().toISOString(),
          size: parseInt(metadata.size || '0', 10)
        };
      });

      return await Promise.all(metadataPromises);
    } catch (error) {
      throw new ProviderError(
        `Failed to fetch file metadata: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'google-drive',
        'METADATA_FETCH_FAILED',
        false,
        false
      );
    }
  }

  /**
   * Get storage quota information from Google Drive
   * Returns used, total, and available storage in bytes
   */
  async getStorageQuota(): Promise<StorageQuota> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }

    await this.ensureInitialized();

    try {
      // A raw gapi call, outside `driveApiClient`: it gets that client's token
      // handling here — a token with time left first (backend mode renews one
      // about to expire), and a 401 renewed and sent once more.
      const aboutGet = () =>
        withDriveRetry(() =>
          gapi.client.drive.about.get({
            fields: 'storageQuota'
          })
        );
      const sentWith = await this.getAccessToken();
      let response: Awaited<ReturnType<typeof aboutGet>>;
      try {
        response = await aboutGet();
      } catch (error) {
        const failure = driveFailureOf(error);
        if (failure?.status === undefined) throw error;
        if (classifyDriveFailure(failure.status, failure.reason) !== 'auth') throw error;
        const renewal = await tokenManager.renewRejectedToken(sentWith);
        if (renewal.kind !== 'renewed') throw error;
        response = await aboutGet();
      }

      const quota = response.result.storageQuota;
      if (!quota) {
        throw new Error('No storage quota information available');
      }

      const used = parseInt(quota.usage || '0', 10);
      const total = quota.limit ? parseInt(quota.limit, 10) : null;

      return {
        used,
        total,
        available: total !== null ? total - used : null
      };
    } catch (error) {
      throw new ProviderError(
        `Failed to get storage quota: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'google-drive',
        'QUOTA_FETCH_FAILED',
        false,
        true
      );
    }
  }

  /**
   * Find or create a folder with the given name in the given parent
   * Returns the first matching folder if multiple exist (dedup handled separately by FolderDeduplicator)
   *
   * @param parentId The parent folder ID, or 'root' for Drive root
   * @param folderName The folder name to find/create
   * @returns The folder ID
   */
  async findOrCreateFolder(parentId: string, folderName: string): Promise<string> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'google-drive', 'NOT_AUTHENTICATED', true);
    }

    await this.ensureInitialized();

    const folders = await this.listFoldersNamed(parentId, folderName, 'files(id,name,createdTime)');

    if (folders.length === 0) {
      // No folder exists - create one
      console.log(`📁 Creating folder: ${folderName}`);
      return await driveApiClient.createFolder(
        folderName,
        parentId === 'root' ? undefined : parentId
      );
    }

    // The folder FolderDeduplicator keeps (oldest, then id), so writes never
    // go to the copy the next merge empties.
    if (folders.length > 1) {
      folders.sort(compareByAge);
      console.log(
        `⚠️ Found ${folders.length} folders named '${folderName}', using oldest (dedup will run later)`
      );
    }

    return folders[0].id;
  }

  /**
   * Every folder in `parentId` whose name IS `folderName` — with "is"
   * meaning the same unicode text, not the same bytes.
   *
   * THIS IS THE DUPLICATE-FOLDER FAUCET, so it is worth being explicit about.
   * Its only caller that can write is `findOrCreateFolder`, which CREATES a
   * folder when this returns nothing. A name query that misses a folder which
   * really is there therefore does not fail — it silently forks the series
   * into two folders, and everything downstream that keys on the folder name
   * (the reconcile pass's `hasSidecar`, the series index, the cover
   * resolution) then sees a folder full of archives with no `series.json`
   * next to an empty folder holding only the `series.json`, forever, because
   * the writes keep landing in the wrong one.
   *
   * Two ways the old inline query could miss:
   *
   * 1. ESCAPING. It hand-rolled the quote/backslash escape that
   *    `escapeNameForDriveQuery` exists for (and that `util/backup.ts` uses).
   *    Now it calls the shared helper — one definition, not three.
   * 2. UNICODE FORM, which the escape never covered. `name='…'` is a
   *    byte-wise comparison, and a folder name that has been through a
   *    decomposing filesystem comes back NFD while the local title stays NFC.
   *    Japanese titles with dakuten/handakuten are the common case: が is one
   *    code point in NFC and two in NFD, and the two never match each other.
   *
   * So the exact query stays as the FAST path — one cheap indexed query, the
   * normal answer — and a miss falls back to listing the parent's folders and
   * comparing NFC-folded. That fallback costs one query per parent and only
   * runs when the alternative was to create a duplicate. Case is deliberately
   * NOT folded: cloud storage is case-sensitive, and `Berserk/` and
   * `berserk/` really are two folders.
   */
  private async listFoldersNamed(
    parentId: string,
    folderName: string,
    fields: string
  ): Promise<DriveFile[]> {
    const parentClause = parentId === 'root' ? "'root' in parents" : `'${parentId}' in parents`;
    const folderClause = `${parentClause} and mimeType='${GOOGLE_DRIVE_CONFIG.MIME_TYPES.FOLDER}' and trashed=false`;

    const exact = await driveApiClient.listFiles(
      `name='${escapeNameForDriveQuery(folderName)}' and ${folderClause}`,
      fields
    );
    if (exact.length > 0) return exact;

    const wanted = folderName.normalize('NFC');
    const all = await driveApiClient.listFiles(folderClause, fields);
    const matches = all.filter((folder) => (folder.name ?? '').normalize('NFC') === wanted);
    if (matches.length > 0) {
      console.log(
        `[GoogleDrive] '${folderName}' is stored under a different unicode form; reusing the existing folder`
      );
    }
    return matches;
  }

  private async findFolder(
    parentId: string,
    folderName: string
  ): Promise<{ id: string; parentId: string | null; name: string } | null> {
    const folders = await this.listFoldersNamed(
      parentId,
      folderName,
      'files(id,name,parents,createdTime)'
    );

    if (folders.length === 0) {
      return null;
    }

    folders.sort(compareByAge);

    const folder = folders[0];
    return {
      id: folder.id,
      name: folder.name,
      parentId: folder.parents?.[0] || null
    };
  }

  private async findFolderByPath(
    folderPath: string
  ): Promise<{ id: string; parentId: string | null; name: string } | null> {
    const normalizedPath = folderPath.replace(/^\/+|\/+$/g, '');
    if (!normalizedPath) {
      const rootFolderId = await this.ensureReaderFolder();
      return {
        id: rootFolderId,
        name: GOOGLE_DRIVE_CONFIG.FOLDER_NAMES.READER,
        parentId: 'root'
      };
    }

    const rootFolderId = await this.ensureReaderFolder();
    let currentFolder: { id: string; parentId: string | null; name: string } | null = {
      id: rootFolderId,
      name: GOOGLE_DRIVE_CONFIG.FOLDER_NAMES.READER,
      parentId: 'root'
    };

    for (const part of normalizedPath.split('/').filter(Boolean)) {
      currentFolder = await this.findFolder(currentFolder.id, part);
      if (!currentFolder) {
        return null;
      }
    }

    return currentFolder;
  }

  private async ensureFolderPath(folderPath: string): Promise<string> {
    const normalizedPath = folderPath.replace(/^\/+|\/+$/g, '');
    const rootFolderId = await this.ensureReaderFolder();
    if (!normalizedPath) {
      return rootFolderId;
    }

    let currentParentId = rootFolderId;
    for (const part of normalizedPath.split('/').filter(Boolean)) {
      currentParentId = await this.findOrCreateFolder(currentParentId, part);
    }

    return currentParentId;
  }

  /**
   * Get folder operations interface for the FolderDeduplicator
   * Returns an object that implements FolderOperations
   */
  getFolderOperations(): FolderOperations {
    const READER = GOOGLE_DRIVE_CONFIG.FOLDER_NAMES.READER;
    // Duplicates this run already kept once because the server still listed
    // children in them (see deleteFolder).
    const keptOnce = new Set<string>();
    // May a merged root group's canonical become the write root? From the
    // cache's pick over the last listFolders' roots: only that same folder,
    // and no folder at all while Drive could not be asked which roots are
    // top-level. Before any listing, any root, as before.
    let confirmable = (_folderId: string): boolean => true;
    return {
      rootFolderName: READER,

      listFolders: async (): Promise<FolderInfo[]> => {
        await this.ensureInitialized();
        const items = await driveApiClient.listFiles(
          `mimeType='${GOOGLE_DRIVE_CONFIG.MIME_TYPES.FOLDER}' and 'me' in owners and trashed=false`,
          'files(id,name,parents,createdTime)'
        );
        // The listing is account-wide: two same-named folders the user keeps
        // for anything else are not ours to merge. Only `mokuro-reader`
        // folders and what is inside them, as MEGA's isInLibrary.
        const byId = new Map(items.map((item) => [item.id, item]));
        const inLibrary = (item: DriveFile): boolean => {
          const seen = new Set<string>();
          for (
            let current: DriveFile | undefined = item;
            current && !seen.has(current.id);
            current = current.parents?.[0] ? byId.get(current.parents[0]) : undefined
          ) {
            if (current.name === READER) return true;
            seen.add(current.id);
          }
          return false;
        };
        const library = items.filter(inLibrary);

        const pick = await driveFilesCache.pickReaderFolder(
          library.filter((item) => item.name === READER),
          new Set(items.map((item) => item.id))
        );
        confirmable = pick.topLevelKnown ? (folderId) => folderId === pick.id : () => false;

        return library.map((item) => ({
          id: item.id,
          name: item.name,
          parentId: item.parents?.[0] || null,
          createdTime: item.createdTime
        }));
      },

      listFolderContents: async (folderId: string): Promise<FolderItem[]> => {
        await this.ensureInitialized();
        const items = await driveApiClient.listFiles(
          `'${folderId}' in parents and trashed=false`,
          'files(id,name,mimeType,modifiedTime)'
        );
        return items.map((item) => ({
          id: item.id,
          name: item.name,
          isFolder: item.mimeType === GOOGLE_DRIVE_CONFIG.MIME_TYPES.FOLDER,
          modifiedTime: item.modifiedTime
        }));
      },

      moveItem: async (itemId: string, newParentId: string, oldParentId: string): Promise<void> => {
        await this.ensureInitialized();
        await driveApiClient.moveFile(itemId, newParentId, oldParentId);
      },

      // Both to Drive's trash, never files.delete: the folder was judged empty
      // from a listing a moment old, and a trashed folder takes its contents.
      deleteFolder: async (folderId: string): Promise<boolean> => {
        await this.ensureInitialized();
        // So ask the server again, and trash only what it lists empty: another
        // device's upload may have landed since. The next pass moves it.
        if (await driveApiClient.folderHasChildren(folderId)) {
          // Still not empty after a second merge (another device keeps
          // writing there): give this group up for the run rather than loop.
          if (keptOnce.has(folderId)) {
            throw new Error(
              `Drive dedup: duplicate folder ${folderId} still holds item(s) after a second merge; giving up on it this run`
            );
          }
          keptOnce.add(folderId);
          console.warn(
            `[GoogleDrive] duplicate folder ${folderId} kept: server still lists item(s) in it`
          );
          return false;
        }
        await driveApiClient.updateFileMetadata(folderId, { trashed: true }, { fields: 'id' });
        return true;
      },

      trashFile: async (fileId: string): Promise<void> => {
        await this.ensureInitialized();
        await driveApiClient.updateFileMetadata(fileId, { trashed: true }, { fields: 'id' });
      },

      onRootFolderConfirmed: (folderId: string): void => {
        // A merged group of nested roots (`Backup/mokuro-reader` twice) has a
        // canonical folder too: it is read, never the write root while the
        // cache's choice (top-level first) is another folder, or unsure.
        if (!confirmable(folderId)) return;
        this.setReaderFolderId(folderId);
        driveFilesCache.setReaderFolderId(folderId);
      }
    };
  }

  /**
   * Follow the write root a fresh listing chose (`pickReaderFolder`). The
   * session pins its root on first use, and only a merge THIS device runs
   * re-points it (`onRootFolderConfirmed`). When another merger empties the
   * pinned root and trashes it — a cloud-direct Bunko that merges duplicates,
   * which this device then steps aside for, or another device — the listing
   * no longer shows it, and writes would keep landing under a trashed folder.
   * Nothing is pinned before the session resolved a root of its own.
   */
  adoptListedReaderFolder(folderId: string): void {
    if (!this.readerFolderId || this.readerFolderId === folderId) return;
    this.setReaderFolderId(folderId);
  }

  /**
   * Ensure the mokuro-reader folder exists in Google Drive
   * Uses mutex to prevent race conditions from simultaneous calls
   * Public so backup-queue can use it instead of duplicating folder creation logic
   */
  async ensureReaderFolder(): Promise<string> {
    // Check local cache first (fast path for repeated calls within this provider)
    if (this.readerFolderId) {
      return this.readerFolderId;
    }

    // Get folder ID from shared cache (waits if fetch is in progress)
    const cachedFolderId = await driveFilesCache.getReaderFolderId();

    if (cachedFolderId) {
      // Found in cache
      this.setReaderFolderId(cachedFolderId);
      return cachedFolderId;
    }

    // If folder creation is already in progress, wait for it
    if (this.readerFolderPromise) {
      return this.readerFolderPromise;
    }

    // Folder doesn't exist or need to check for duplicates
    this.readerFolderPromise = (async () => {
      // Double-check cache after acquiring "lock" (another call might have finished)
      const recheckFolderId = await driveFilesCache.getReaderFolderId();
      if (recheckFolderId) {
        this.setReaderFolderId(recheckFolderId);
        return recheckFolderId;
      }

      // Find or create the folder (dedup handled separately by FolderDeduplicator)
      const folderId = await this.findOrCreateFolder(
        'root',
        GOOGLE_DRIVE_CONFIG.FOLDER_NAMES.READER
      );

      // Store in both caches
      this.setReaderFolderId(folderId);
      driveFilesCache.setReaderFolderId(folderId);

      return folderId;
    })();

    try {
      return await this.readerFolderPromise;
    } finally {
      // Clear promise after completion so future calls can retry if needed
      this.readerFolderPromise = null;
    }
  }

  /**
   * Ensure a series folder exists uniquely within the mokuro-reader folder
   * Handles deduplication if multiple folders with the same name exist
   * Public so backup-queue can use it instead of duplicating logic
   */
  async ensureSeriesFolder(seriesTitle: string): Promise<string> {
    return this.ensureFolderPath(seriesTitle);
  }

  async getWorkerUploadCredentials(): Promise<Record<string, any>> {
    const token = await this.getAccessToken(WORKER_TOKEN_MIN_VALIDITY_MS);
    return {
      accessToken: token,
      ...(__MOKURO_TEST_HOOKS__ ? cloudTestCredentials() : {})
    };
  }

  async prepareUploadTarget(seriesTitle: string, parentId?: string): Promise<Record<string, any>> {
    const seriesFolderId = parentId
      ? await this.findOrCreateFolder(parentId, seriesTitle)
      : await this.ensureSeriesFolder(seriesTitle);
    return { seriesFolderId };
  }

  async getWorkerDownloadCredentials(_fileId: string): Promise<Record<string, any>> {
    const token = await this.getAccessToken(WORKER_TOKEN_MIN_VALIDITY_MS);
    return {
      accessToken: token,
      ...(__MOKURO_TEST_HOOKS__ ? cloudTestCredentials() : {})
    };
  }
}

export const googleDriveProvider = new GoogleDriveProvider();

// Workers never renew a token themselves: a 401 in any of them comes here.
registerWorkerAuthRefresher('google-drive', (stale) =>
  googleDriveProvider.refreshedWorkerCredentials(stale)
);

// Self-register cache when module is loaded
cacheManager.registerCache('google-drive', driveFilesCache);
