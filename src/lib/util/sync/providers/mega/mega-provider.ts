import { browser } from '$app/env';
import type {
  SyncProvider,
  ProviderCredentials,
  ProviderStatus,
  CloudFileMetadata,
  FileStamp,
  StorageQuota,
  UploadPayload,
  UploadFileResult,
  ControlFileResult,
  LibraryListing,
  ListLibraryOptions,
  PageAccess,
  PageFile,
  PageFolder,
  RootListing,
  SeriesListing
} from '../../provider-interface';
import { PageAccessError, ProviderError } from '../../provider-interface';
import { PAGE_CONCURRENCY, reconnectProvider } from '../../library-access';
import { evidenceInside, isImageName, pagesOf } from '../../page-folders';
import { abortable, throwIfAborted } from '../../core/page-request';
import { MOKURO_FOLDER, megaFiles, megaFilesBelow, megaLibrary, megaRoot } from './mega-library';
import { downloadMegaPage, megaPageFailure } from './mega-page-download';
import { megaCache } from './mega-cache';
import { cacheManager } from '../../cache-manager';
import { setActiveProviderKey, clearActiveProviderKey } from '../../provider-detection';
import {
  isBunkoControlFile,
  foldFolderName,
  BUNKO_MARKER_NAME,
  QUEUE_FILE_NAME,
  SERIES_QUEUE_FILE_NAME
} from '../../syncable-file';
import {
  ControlNodeCache,
  controlReadKey,
  readControlNodes,
  type ListedControlNode
} from '../../control-file-read';
import { withCloudBunkoStatus } from '#lib/catalog/cloud-bunko-marker.js';
import { SERIES_FILE_NAME } from '#lib/metadata/series-file.js';
import type { FolderOperations, FolderInfo, FolderItem } from '../../folder-deduplicator';
import {
  isMfaRequiredError,
  isSessionExpiredError,
  isAuthRejectionError,
  sanitizeSessionBlob,
  encodeMegaKey,
  type MegaSessionBlob
} from './mega-session';
import { megaGatewayOption } from '../../cloud-test-hooks';
import { cancelProviderUploads } from '../../upload-cancellation';
import { storageFullMessage } from '../../core/storage-full';
import { rasterTypeForName } from '#lib/util/raster-image.js';
import { linkLateNodes, serverHasBinned } from '../../core/providers/mega-tree';

/**
 * How long an explicit logout waits for MEGA to end the session server-side
 * (`storage.close()`, which sends `{a:'sml'}`) before it gives up on that.
 * Local state is cleared either way; this only bounds the wait.
 */
export const LOGOUT_CLOSE_TIMEOUT_MS = 3000;

/** A tree the server confirmed longer ago is loaded again before a backup starts. */
const UPLOAD_TREE_MAX_AGE_MS = 5000;
/** The same while no server-change poll runs (a network that blocks it): every volume would load it. */
const UPLOAD_TREE_MAX_AGE_NO_POLL_MS = 60_000;
/** How long a load waits for one answer with the events its listing missed. */
const EVENTS_TIMEOUT_MS = 10_000;
/** "Try again" (-3) answers in a row before a load fails: waits of 0.25 s, doubled up to 4 s. */
const EVENTS_BUSY_TRIES = 8;

/**
 * End `storage`'s session on MEGA's servers, waiting at most
 * `LOGOUT_CLOSE_TIMEOUT_MS`. Never throws: a logout must succeed offline.
 */
async function closeSessionServerSide(storage: any): Promise<void> {
  if (typeof storage?.close !== 'function') return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const failed = (error: unknown) => {
    console.warn('[MEGA] Could not end the session on the server:', error);
    return 'failed' as const;
  };
  // Sent synchronously (megajs issues the request inside close()), so it is
  // on the wire before the caller moves on. Handled on its own promise, so a
  // close that fails after the timeout won is not an unhandled rejection.
  let closing: Promise<'closed' | 'failed'>;
  try {
    closing = Promise.resolve(storage.close()).then(() => 'closed' as const, failed);
  } catch (error) {
    closing = Promise.resolve(failed(error));
  }
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), LOGOUT_CLOSE_TIMEOUT_MS);
  });
  try {
    if ((await Promise.race([closing, timeout])) === 'timeout') {
      console.warn('[MEGA] Ending the session on the server timed out; logged out locally');
    }
  } finally {
    clearTimeout(timer);
  }
}

interface MegaCredentials {
  email: string;
  password: string;
  /** One-time TOTP code for 2FA-enabled accounts. Never persisted. */
  secondFactorCode?: string;
}

const STORAGE_KEYS = {
  /** Sanitized Storage.toJSON() blob (sid + master key). The only persisted secret. */
  SESSION: 'mega_session',
  // Legacy keys — read for migration, removed on first successful login.
  EMAIL: 'mega_email',
  PASSWORD: 'mega_password',
  FOLDER_PATH: 'mega_folder_path'
};

const VOLUME_DATA_FILE = 'volume-data.json';
const PROFILES_FILE = 'profiles.json';
function getUploadPayloadSize(payload: UploadPayload): number {
  if (payload instanceof Blob) return payload.size;
  if (payload instanceof ArrayBuffer) return payload.byteLength;
  return payload.byteLength;
}

/**
 * Exponential backoff with jitter for retrying MEGA API calls
 */
async function retryWithBackoff<T>(
  operation: () => Promise<T>,
  maxRetries: number = 8,
  baseDelay: number = 500,
  operationName: string = 'operation'
): Promise<T> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error as Error;

      // Check if error is retryable (EAGAIN, rate limit, temporary congestion)
      const errorMessage = error instanceof Error ? error.message : String(error);
      const isRetryable =
        errorMessage.includes('EAGAIN') ||
        errorMessage.includes('congestion') ||
        errorMessage.includes('rate') ||
        errorMessage.includes('429');

      if (!isRetryable || attempt === maxRetries) {
        // Non-retryable error or max retries reached
        throw error;
      }

      // Calculate exponential backoff with jitter
      // Formula: delay = baseDelay * 2^attempt + random(0, 1000)
      const exponentialDelay = baseDelay * Math.pow(2, attempt);
      const jitter = Math.random() * 1000;
      const delay = exponentialDelay + jitter;

      console.warn(
        `${operationName} failed (attempt ${attempt + 1}/${maxRetries + 1}): ${errorMessage}. Retrying in ${Math.round(delay)}ms...`
      );

      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  throw lastError;
}

/** megajs surfaces a server-side missing node as `ENOENT (-9)`. */
function isMegaNotFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('ENOENT') || message.includes('(-9)');
}

/** megajs surfaces a full account as `EOVERQUOTA (-17)`. */
function isMegaOverQuotaError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('EOVERQUOTA') || message.includes('(-17)');
}

/**
 * Oldest first by MEGA's own node stamp (missing counts as oldest), then by
 * handle. The same order FolderDeduplicator keeps the first of: it sorts each
 * group by age, stably, over the order listFolders() hands it — this one.
 */
function compareByAge(a: any, b: any): number {
  const age = (a?.timestamp || 0) - (b?.timestamp || 0);
  if (age !== 0) return age;
  const ha = String(a?.nodeId ?? '');
  const hb = String(b?.nodeId ?? '');
  return ha < hb ? -1 : ha > hb ? 1 : 0;
}

/** Same node, across tree loads: a load replaces every node object, handles stay. */
function sameNode(a: any, b: any): boolean {
  return a === b || (!!a?.nodeId && a.nodeId === b?.nodeId);
}

/**
 * The name of `folder` when it is a SERIES folder — a folder directly inside a
 * `mokuro-reader` folder — else null. Where a series queue file sits.
 */
function seriesFolderNameOf(folder: any): string | null {
  if (!folder?.directory || typeof folder.name !== 'string' || folder.name === '') return null;
  const root = folder.parent;
  return root?.directory && root.name === MOKURO_FOLDER ? folder.name : null;
}

/**
 * Above this many nodes a listing of a library with page folders answers from
 * the tree in hand while the server's changes keep it current: a load is about
 * 300 bytes and one key decryption per node, and there is no smaller request.
 */
export const LIVE_TREE_MIN_NODES = 20_000;
/** A tree older than this is loaded again whatever the change stream says. */
export const LIVE_TREE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** How often a dead server-change poll is retried (1 s, 2 s, 4 s, …) before waiting for the next load. */
const SC_RECOVERY_ATTEMPTS = 6;

/**
 * MEGA takes a new node for a folder that is gone without an error and puts it
 * in the Rubbish Bin. "not found", as every operation on a stale tree fails:
 * `retryWithCacheRefresh` loads the tree and tries again.
 */
const LANDED_IN_BIN = 'MEGA put it in the Rubbish Bin: the folder it was meant for was not found';

/**
 * Smart retry wrapper for MEGA operations that may fail due to stale cache
 * When two devices sync back and forth, file IDs change but local cache is stale
 * This wrapper detects ENOENT errors, refreshes the cache, and retries once
 */
async function retryWithCacheRefresh<T>(
  operation: () => Promise<T>,
  operationName: string = 'operation',
  forceReload?: () => Promise<void>
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    // Check if error is ENOENT (file/object not found)
    const isStaleCache =
      errorMessage.includes('ENOENT') ||
      errorMessage.includes('not found') ||
      errorMessage.includes('Object');

    if (isStaleCache) {
      console.warn(
        `${operationName} failed with ENOENT - cache may be stale. Waiting for MEGA to sync and retrying...`
      );

      // Give MEGA time to propagate server changes to storage.files
      // MEGA.js updates storage.files via events, but server changes take time
      await new Promise((resolve) => setTimeout(resolve, 2000));

      // Force reload of MEGA's storage.files if provided
      if (forceReload) {
        await forceReload();
      }

      // Refresh our app's cloud cache from MEGA's now-fresh storage.files
      // Skip reinitialize since forceReload already did that
      await megaCache.fetch(true);

      // Retry the operation once with fresh cache
      try {
        return await operation();
      } catch (retryError) {
        console.error(`${operationName} failed again after cache refresh:`, retryError);
        throw retryError;
      }
    }

    // Non-stale-cache error, throw immediately
    throw error;
  }
}

export class MegaProvider implements SyncProvider {
  readonly type = 'mega' as const;
  readonly name = 'MEGA';
  readonly supportsWorkerDownload = true; // Workers download owned nodes via sid + per-file key
  readonly supportsWorkerUpload = true;
  readonly uploadConcurrencyLimit = 6;
  readonly downloadConcurrencyLimit = 6;

  private storage: any = null;
  private mokuroFolder: any = null;
  private needsReconnect = false;
  /** The last restore of the stored session got no answer. */
  private unanswered = false;
  private resuming: Promise<void> | null = null;
  private reconnectEmail: string | null = null;
  private initPromise: Promise<void>;

  // Mutexes preventing concurrent uploads from racing to create the same folder.
  // Without these, N parallel uploads each find no folder and call mkdir N times.
  private mokuroFolderPromise: Promise<any> | null = null;
  private seriesFolderPromises = new Map<string, Promise<any>>();

  private cacheRefreshTimer: ReturnType<typeof setTimeout> | null = null;

  /** The full-tree load in flight; concurrent callers share it (see refreshTree). */
  private treeRefresh: Promise<void> | null = null;
  /** Stops the running server-change poll (see startServerChanges). */
  private stopServerChanges: (() => void) | null = null;
  /** Full tree loads that arrived, and when the last one did. */
  private treeLoads = 0;
  private treeLoadedAt = 0;
  /** Handles of the listed page folders that hold a page. */
  private listedPageFolders = new Set<string>();
  /** Bumped on logout/expiry so a load that lands afterwards starts no poll. */
  private sessionEpoch = 0;
  /**
   * Main-thread megajs requests in flight (see `raceLogout`), each by the
   * function that rejects it. A logout rejects them all before it closes the
   * session: megajs drops every response that arrives after `close()` without
   * calling back (and a -3 retry after it throws in a timer), so a request
   * still waiting on one would never settle, and neither would whatever
   * awaits it: the folder mutexes below, the metadata writers' write slots.
   */
  private logoutRejectors = new Set<() => void>();
  /**
   * The logout's server-side close, still running after `logout()` returned
   * (see there). Kept so tests can wait for it (`whenServerLogoutSettled`).
   */
  private serverLogout: Promise<void> | null = null;
  /**
   * Consecutive sc recoveries whose poll has not yet answered once. Only a
   * poll that delivers resets it, so a poll that dies straight after every
   * reload backs off (1 s, 2 s, … 32 s) and then stops, instead of reloading
   * the whole tree once a second forever.
   */
  private scRecoveryAttempt = 0;
  /** When the server last answered with a full tree or on the server-change poll. */
  private treeConfirmedAt = 0;

  // Control files (`.mokuro-bunko.json`, `.mokuro-queue.json` at the root, a
  // series folder's `.mokuro-series-queue.json`) are read from the live tree:
  // bodies cached per node handle, change listeners fed by the same sc events
  // as the reactive cache (provider-level, so they survive reinitialize() and
  // re-attachment), and handles whose download hit ENOENT.
  private controlCache = new ControlNodeCache();
  private controlListeners = new Set<(name: string, folder?: string) => void>();
  /** Pending notifications, one per (name, folder), coalesced over 500 ms. */
  private controlPending = new Map<string, { name: string; folder?: string }>();
  private controlNotifyTimer: ReturnType<typeof setTimeout> | null = null;
  private vanishedControlHandles = new Set<string>();

  readonly pages: PageAccess = {
    concurrency: PAGE_CONCURRENCY.mega,
    listPages: (folder, opts) => this.listPages(folder, opts),
    readPage: (_folder, page, opts) => this.readPage(page, opts),
    reconnect: () => void reconnectProvider(this)
  };

  /**
   * Reactive cache: megajs's sc stream applies every change (ours AND other
   * devices') to storage.files and emits these events. A debounced rebuild
   * from that now-authoritative tree keeps the UI cache — and therefore the
   * GUI, which subscribes to it — in sync without any forced refreshes.
   * The unified manager's incremental cache updates still give instant
   * feedback for our own operations; this converges everything shortly after.
   */
  private attachChangeListeners(storage: any): void {
    const schedule = () => {
      if (this.cacheRefreshTimer) clearTimeout(this.cacheRefreshTimer);
      this.cacheRefreshTimer = setTimeout(() => {
        this.cacheRefreshTimer = null;
        if (this.storage !== storage) return; // logged out / replaced
        megaCache.fetch(true).catch((err) => {
          console.error('[MEGA] reactive cache refresh failed:', err);
        });
      }, 500);
    };
    // Control-file changes (add/update/delete/move of a node named like one):
    // the live tree already holds the new state, so subscribers just re-read.
    // A series queue file names its series folder — both folders, for a move
    // between two — so a subscriber re-reads only the series it shows.
    const onNode = (node: any, oldParent?: any) => {
      const name = typeof node?.name === 'string' ? node.name : '';
      if (isBunkoControlFile(name)) {
        this.vanishedControlHandles.clear(); // give a skipped node another chance
        this.scheduleControlNotify(name, undefined, storage);
        return;
      }
      if (name !== SERIES_QUEUE_FILE_NAME) return;
      const folders = new Set<string>();
      for (const parent of [node?.parent, oldParent]) {
        const folder = seriesFolderNameOf(parent);
        if (folder !== null) folders.add(folder);
      }
      if (folders.size === 0) return;
      this.vanishedControlHandles.clear();
      for (const folder of folders) this.scheduleControlNotify(name, folder, storage);
    };
    for (const event of ['add', 'move', 'delete', 'update']) {
      storage.on(event, (node: any) => {
        // One more page of a listed page folder changes no listing. Uploading a
        // volume is 200 of these, here or on another device, and each refresh
        // is a pass over the whole tree and the whole catalog.
        if (event !== 'add' || !this.isListedPage(node)) schedule();
      });
      storage.on(event, onNode);
    }
  }

  private isListedPage(node: any): boolean {
    if (this.listedPageFolders.size === 0 || !node || node.directory) return false;
    if (!isImageName(node.name || '')) return false;
    for (let folder = node.parent; folder; folder = folder.parent) {
      if (this.listedPageFolders.has(folder.nodeId)) return true;
    }
    return false;
  }

  private scheduleControlNotify(name: string, folder: string | undefined, storage: any): void {
    if (this.controlListeners.size === 0) return;
    this.controlPending.set(`${name}\u0000${folder ?? ''}`, {
      name,
      ...(folder !== undefined ? { folder } : {})
    });
    if (this.controlNotifyTimer) clearTimeout(this.controlNotifyTimer);
    this.controlNotifyTimer = setTimeout(() => {
      this.controlNotifyTimer = null;
      const pending = [...this.controlPending.values()];
      this.controlPending.clear();
      if (this.storage !== storage) return; // logged out / replaced
      for (const n of pending) {
        for (const listener of [...this.controlListeners]) {
          try {
            if (n.folder === undefined) listener(n.name);
            else listener(n.name, n.folder);
          } catch (err) {
            console.error('[MEGA] control-file listener failed:', err);
          }
        }
      }
    }, 500);
  }

  /**
   * Subscribe to changes of control files in the live tree (MEGA's sc stream) —
   * the push feed that replaces polling. A series folder's queue file comes
   * with that folder's name as the tree spells it. Returns the unsubscribe.
   */
  onControlFileChange(listener: (name: string, folder?: string) => void): () => void {
    this.controlListeners.add(listener);
    return () => {
      this.controlListeners.delete(listener);
    };
  }

  /**
   * `work`, unless this provider is logged out first: then it rejects at once
   * with a `ProviderError` of `code` (default `LOGGED_OUT`). Every main-thread
   * wait on a megajs callback goes through here, because after the logout's
   * `close()` megajs never calls it back (see `logoutRejectors`).
   */
  private raceLogout<T>(
    work: Promise<T>,
    code = 'LOGGED_OUT',
    message = 'Cancelled: logged out of MEGA'
  ): Promise<T> {
    let rejector!: () => void;
    const loggedOut = new Promise<never>((_, reject) => {
      rejector = () => reject(new ProviderError(message, 'mega', code));
    });
    this.logoutRejectors.add(rejector);
    return Promise.race([work, loggedOut]).finally(() => {
      this.logoutRejectors.delete(rejector);
    });
  }

  constructor() {
    if (browser) {
      this.initPromise = this.restorePersistedSession();
    } else {
      this.initPromise = Promise.resolve();
    }
  }

  /**
   * Wait for provider initialization to complete
   * Use this to ensure credentials have been restored before checking authentication
   */
  async whenReady(): Promise<void> {
    await this.initPromise;
  }

  get sessionPending(): boolean {
    return this.unanswered && !this.storage && !this.needsReconnect;
  }

  resumeSession(): Promise<void> {
    if (this.resuming) return this.resuming;
    if (!this.sessionPending) return this.initPromise;
    this.initPromise = this.restorePersistedSession();
    return (this.resuming = this.initPromise.finally(() => (this.resuming = null)));
  }

  isAuthenticated(): boolean {
    return this.storage !== null;
  }

  getStatus(): ProviderStatus {
    const hasSession = !!(browser && localStorage.getItem(STORAGE_KEYS.SESSION));
    const hasLegacy = !!(
      browser &&
      localStorage.getItem(STORAGE_KEYS.EMAIL) &&
      localStorage.getItem(STORAGE_KEYS.PASSWORD)
    );
    const isConnected = this.isAuthenticated();

    return withCloudBunkoStatus(this.type, {
      isAuthenticated: isConnected,
      hasStoredCredentials: hasSession || hasLegacy,
      needsAttention: this.needsReconnect,
      statusMessage: isConnected
        ? 'Connected to MEGA'
        : this.needsReconnect
          ? 'MEGA session expired — please reconnect'
          : hasSession || hasLegacy
            ? 'Configured (not connected)'
            : 'Not configured',
      // Lowercased: MEGA email login is case-insensitive, so 'A@B.com' and
      // 'a@b.com' authenticate the same account and must not split the cache.
      accountScope: this.reconnectEmail ? `mega:${this.reconnectEmail.toLowerCase()}` : undefined
    });
  }

  /** Forget the live Storage and stop its server-change poll. */
  private endSession(): void {
    this.startSessionEpoch();
    this.stopServerChanges?.();
    this.storage = null;
    this.mokuroFolder = null;
    // A mkdir of the ended session must not be joined by the next one: after
    // a logout it never answers (its waiters reject through raceLogout, and
    // the identity checks in the mutexes' finally keep them from clearing a
    // newer entry).
    this.mokuroFolderPromise = null;
    this.seriesFolderPromises.clear();
    this.listedPageFolders.clear();
    // Control-file bodies and pending notifications belong to this session's
    // tree; logout and expiry both end here, so neither leaks into the next.
    this.controlCache.clear();
    this.vanishedControlHandles.clear();
    this.controlPending.clear();
    if (this.controlNotifyTimer) clearTimeout(this.controlNotifyTimer);
    this.controlNotifyTimer = null;
  }

  /**
   * A new session (or none) from here on: a load still running for the
   * previous Storage must not start its poll over this one's, nor be joined.
   */
  private startSessionEpoch(): void {
    this.sessionEpoch++;
    this.treeRefresh = null;
    this.scRecoveryAttempt = 0;
  }

  /** Drop the stored session and flag the UI to prompt for reconnect (password never stored). */
  private markSessionExpired(): void {
    // Capture email for reconnect pre-fill before clearing.
    if (browser && !this.reconnectEmail) {
      const sessionRaw = localStorage.getItem(STORAGE_KEYS.SESSION);
      if (sessionRaw) {
        try {
          this.reconnectEmail = JSON.parse(sessionRaw)?.options?.email ?? null;
        } catch {
          /* ignore */
        }
      }
      this.reconnectEmail = this.reconnectEmail ?? localStorage.getItem(STORAGE_KEYS.EMAIL);
    }

    this.endSession();
    this.needsReconnect = true;

    if (browser) {
      localStorage.removeItem(STORAGE_KEYS.SESSION);
      // Keep active_cloud_provider so the UI still shows MEGA in a needs-attention state.
    }
    // The navbar's banner and the cloud screen read the provider manager's
    // status, which moves only when asked. Imported late: it imports us.
    void import('../../provider-manager').then(({ providerManager }) =>
      providerManager.updateStatus()
    );
  }

  /** Email captured for reconnect pre-fill (mirrors WebDAV's getLastUsername). */
  getLastUsername(): string | null {
    if (this.reconnectEmail) return this.reconnectEmail;
    if (!browser) return null;
    const sessionRaw = localStorage.getItem(STORAGE_KEYS.SESSION);
    if (sessionRaw) {
      try {
        return JSON.parse(sessionRaw)?.options?.email ?? null;
      } catch {
        return null;
      }
    }
    return localStorage.getItem(STORAGE_KEYS.EMAIL);
  }

  async login(credentials?: ProviderCredentials): Promise<void> {
    if (!credentials || !credentials.email || !credentials.password) {
      throw new ProviderError('Email and password are required', 'mega', 'INVALID_CREDENTIALS');
    }

    const { email, password, secondFactorCode } = credentials as MegaCredentials;

    try {
      // Dynamically import megajs to reduce initial bundle size
      const { Storage } = await import('megajs');

      // Fresh interactive login (the constructor cb fires once logged in).
      // autoload:false: the tree loads through loadTree() like every later
      // load. keepalive:false: megajs would start a NEW server-change (sc)
      // long-poll for every response carrying `sn` and never stop the old
      // ones; the provider runs exactly one itself (startServerChanges).
      const storage: any = await new Promise((resolve, reject) => {
        const s = new Storage(
          {
            email,
            password,
            secondFactorCode,
            autoload: false,
            keepalive: false,
            ...(__MOKURO_TEST_HOOKS__ ? megaGatewayOption() : {})
          } as any,
          (error: Error | null) => (error ? reject(error) : resolve(s))
        );
      });
      this.startSessionEpoch();
      await this.loadTree(storage);

      this.storage = storage;
      this.attachChangeListeners(storage);
      await this.ensureMokuroFolder();
      this.persistSession();
      this.needsReconnect = false;
      this.reconnectEmail = email;
      setActiveProviderKey('mega');
      console.log('✅ MEGA login successful');
    } catch (error) {
      this.endSession();

      if (isMfaRequiredError(error)) {
        throw new ProviderError(
          'MEGA requires a two-factor authentication code',
          'mega',
          'MFA_REQUIRED',
          false
        );
      }

      throw new ProviderError(
        `MEGA login failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'mega',
        'LOGIN_FAILED',
        true
      );
    }
  }

  /** Persist the current session as a sanitized toJSON() blob; drop legacy keys. */
  private persistSession(): void {
    if (!browser || !this.storage) return;
    const blob: MegaSessionBlob = sanitizeSessionBlob(this.storage.toJSON());
    localStorage.setItem(STORAGE_KEYS.SESSION, JSON.stringify(blob));
    localStorage.removeItem(STORAGE_KEYS.EMAIL);
    localStorage.removeItem(STORAGE_KEYS.PASSWORD);
  }

  /**
   * Explicit logout: stop this account's uploads, forget the session here,
   * then end it on MEGA's servers too.
   *
   * Ending it server-side is what makes logging out mean something: the
   * session blob (sid + master key) used to stay valid at MEGA after a logout,
   * so a copy of it taken earlier (a copied browser profile, a backup) kept
   * full access. It happens ONLY here: `storage.close()` kills the sid that
   * every Storage of this session shares (login, restore, each upload
   * worker), which is why `reinitialize()` and session expiry never close.
   *
   * Order matters. The upload workers carry the same sid, so they are
   * cancelled first rather than left to fail mid-file. Every main-thread
   * request still waiting on megajs is rejected next (`raceLogout`), and
   * local state is cleared before any network, so the logout holds even if
   * the close never answers.
   *
   * The close itself, bounded by `LOGOUT_CLOSE_TIMEOUT_MS`, runs on after
   * this returns (`serverLogout`): the provider manager clears its caches and
   * the active-provider key once this resolves, and a wait of up to 3 s
   * there would show the old account's listing after Log out, and wipe the
   * key and cache of a login made meanwhile. It targets the old session's
   * sid only, so a new login is unaffected by it.
   */
  async logout(): Promise<void> {
    const liveStorage = this.storage;
    const storedSession = browser ? localStorage.getItem(STORAGE_KEYS.SESSION) : null;

    await cancelProviderUploads('mega', 'Upload cancelled: logged out of MEGA');
    for (const reject of [...this.logoutRejectors]) reject();
    this.logoutRejectors.clear();

    this.endSession();
    this.needsReconnect = false;
    this.unanswered = false;
    this.reconnectEmail = null;

    if (browser) {
      localStorage.removeItem(STORAGE_KEYS.SESSION);
      localStorage.removeItem(STORAGE_KEYS.EMAIL);
      localStorage.removeItem(STORAGE_KEYS.PASSWORD);
      localStorage.removeItem(STORAGE_KEYS.FOLDER_PATH);
    }

    clearActiveProviderKey();
    console.log('MEGA logged out');

    const closing = (async () => {
      // No live Storage (a restore that failed on a network error) can still
      // leave a valid stored session: rebuild it just to close it. fromJSON
      // does no network.
      const toClose = liveStorage ?? (await this.storageForClosing(storedSession));
      if (toClose) await closeSessionServerSide(toClose);
    })();
    this.serverLogout = closing;
    void closing.finally(() => {
      if (this.serverLogout === closing) this.serverLogout = null;
    });
  }

  /** Resolves once the last logout's server-side close finished or gave up. */
  whenServerLogoutSettled(): Promise<void> {
    return this.serverLogout ?? Promise.resolve();
  }

  /** A Storage for a stored session blob, only to end it (see logout). */
  private async storageForClosing(sessionRaw: string | null): Promise<any> {
    if (!sessionRaw) return null;
    try {
      const blob = JSON.parse(sessionRaw) as MegaSessionBlob;
      if (!blob?.sid) return null;
      const { Storage } = await import('megajs');
      return Storage.fromJSON({
        ...(blob as any),
        options: {
          ...((blob as any).options ?? {}),
          ...(__MOKURO_TEST_HOOKS__ ? megaGatewayOption() : {}),
          keepalive: false
        }
      });
    } catch (error) {
      console.warn('[MEGA] Could not read the stored session to end it:', error);
      return null;
    }
  }

  /**
   * Rebuild an authenticated Storage from a saved session blob (no password,
   * no login round-trip). Resolves false when the session ended (a logout, or
   * another login) while the tree was loading: the restore then leaves
   * everything to whatever ended it — it neither goes live on a Storage the
   * logout closed, nor reports the closed session as expired.
   */
  private async restoreSession(blob: MegaSessionBlob): Promise<boolean> {
    const { Storage } = await import('megajs');
    // keepalive:false whatever the blob says (blobs persisted before carry
    // true): the provider runs the one sc poll itself, see login().
    const storage: any = Storage.fromJSON({
      ...(blob as any),
      options: {
        ...((blob as any).options ?? {}),
        ...(__MOKURO_TEST_HOOKS__ ? megaGatewayOption() : {}),
        keepalive: false
      }
    });
    // fromJSON does no network and loads no tree. A dead session throws ESID here.
    this.startSessionEpoch();
    const epoch = this.sessionEpoch;
    const superseded = () => this.sessionEpoch !== epoch;
    try {
      await this.loadTree(storage);
      if (superseded()) return false;
      this.storage = storage;
      this.attachChangeListeners(storage);
      this.mokuroFolder = null;
      await this.ensureMokuroFolder();
    } catch (error) {
      if (superseded()) return false;
      throw error;
    }
    if (superseded()) return false;
    this.needsReconnect = false;
    this.reconnectEmail = (blob.options && (blob.options as any).email) || this.reconnectEmail;
    setActiveProviderKey('mega');
    return true;
  }

  /** Restore on app load: session blob first, then one-time legacy email/password migration. */
  async restorePersistedSession(): Promise<void> {
    if (!browser) return;
    this.unanswered = false;

    const sessionRaw = localStorage.getItem(STORAGE_KEYS.SESSION);
    if (sessionRaw) {
      try {
        if (await this.restoreSession(JSON.parse(sessionRaw) as MegaSessionBlob)) {
          console.log('Restored MEGA session from stored token');
        }
      } catch (error) {
        if (isSessionExpiredError(error) || isAuthRejectionError(error)) {
          console.error('Stored MEGA session invalid; reconnect required');
          this.markSessionExpired();
        } else {
          this.unanswered = true;
          console.warn('Failed to restore MEGA session (temporary error), will retry:', error);
        }
      }
      return;
    }

    // Legacy migration: log in with stored email/password, which persists a session blob
    // and removes the password (see login()/persistSession()).
    const email = localStorage.getItem(STORAGE_KEYS.EMAIL);
    const password = localStorage.getItem(STORAGE_KEYS.PASSWORD);
    if (email && password) {
      try {
        await this.login({ email, password });
        console.log('Migrated MEGA legacy credentials to session token');
      } catch (error) {
        if (isMfaRequiredError(error)) {
          // Account enabled 2FA after the password was stored — cannot migrate silently.
          this.reconnectEmail = email;
          this.markSessionExpired();
        } else if (isAuthRejectionError(error)) {
          this.reconnectEmail = email;
          this.markSessionExpired();
        } else {
          this.unanswered = true;
          console.warn('MEGA migration deferred (temporary error), keeping legacy creds:', error);
        }
      }
    }
  }

  /**
   * Refresh the file tree from the server. No password and no re-login
   * round-trip — one full-tree load on the live session.
   */
  private async reinitialize(): Promise<void> {
    if (!browser) return;

    // No live session to refresh — fall back to restoring from the stored token.
    if (!this.storage) {
      await this.restorePersistedSession();
      return;
    }

    try {
      // In place, on the EXISTING session. Never rebuild the storage and
      // close the old one: megajs `storage.close()` issues `{a:'sml'}`, which
      // TERMINATES the session sid server-side. Every storage (login, restore,
      // upload worker) reuses the one persisted sid, so closing any of them
      // makes every later request fail with ESID (-15).
      await this.refreshTree();
      this.mokuroFolder = null;
      console.log('✅ MEGA tree reloaded');
    } catch (error) {
      if (isSessionExpiredError(error)) {
        this.markSessionExpired();
        return;
      }
      // Logged out mid-load: the caller's operation is over, not stale.
      if (error instanceof ProviderError && error.code === 'LOGGED_OUT') throw error;
      // Transient error: keep the existing storage so we don't appear logged out.
      console.warn('Continuing with potentially stale MEGA cache:', error);
    }
  }

  /** One full-tree load at a time: concurrent callers share the one in flight. */
  private refreshTree(): Promise<void> {
    if (!this.treeRefresh) {
      const storage = this.storage;
      const controlBefore = this.controlHandleSets();
      const refresh: Promise<void> = this.loadTree(storage)
        .then(() => {
          if (this.storage === storage) this.notifyControlSwaps(controlBefore, storage);
        })
        .finally(() => {
          if (this.treeRefresh === refresh) this.treeRefresh = null;
        });
      this.treeRefresh = refresh;
    }
    return this.treeRefresh;
  }

  /**
   * The listed node handles of each control file: the root files keyed by
   * name, every series folder's queue file by `<name>\0<folded folder>` (with
   * the folder as the tree spells it).
   */
  private controlHandleSets(): Map<string, { name: string; folder?: string; ids: string }> {
    const sets = new Map<string, { name: string; folder?: string; ids: string }>();
    for (const name of [BUNKO_MARKER_NAME, QUEUE_FILE_NAME]) {
      const ids = this.listControlNodes(name).map((l) => l.listed.id);
      sets.set(name, { name, ids: ids.sort().join(',') });
    }
    const series = new Map<string, { folder: string; ids: string[] }>();
    for (const f of Object.values(this.storage?.files || {}) as any[]) {
      if (!f || f.directory || f.name !== SERIES_QUEUE_FILE_NAME) continue;
      const folder = seriesFolderNameOf(f.parent);
      if (folder === null || !this.isLiveNode(f)) continue;
      const id = this.getFileNodeId(f);
      if (!id) continue;
      const fold = foldFolderName(folder);
      const entry = series.get(fold) ?? { folder, ids: [] };
      entry.ids.push(id);
      series.set(fold, entry);
    }
    for (const [fold, { folder, ids }] of series) {
      sets.set(`${SERIES_QUEUE_FILE_NAME}\u0000${fold}`, {
        name: SERIES_QUEUE_FILE_NAME,
        folder,
        ids: ids.sort().join(',')
      });
    }
    return sets;
  }

  /**
   * A full load swaps the tree in without sc events (after an sc outage too),
   * so a control file rewritten meanwhile would never reach the listeners:
   * notify every control file whose handle set the load changed — appeared,
   * changed or gone.
   */
  private notifyControlSwaps(
    before: Map<string, { name: string; folder?: string; ids: string }>,
    storage: any
  ): void {
    const after = this.controlHandleSets();
    const changed = [...new Set([...before.keys(), ...after.keys()])]
      .filter((key) => before.get(key)?.ids !== after.get(key)?.ids)
      .map((key) => (after.get(key) ?? before.get(key))!);
    if (changed.length === 0) return;
    this.vanishedControlHandles.clear(); // give a skipped node another chance
    for (const { name, folder } of changed) this.scheduleControlNotify(name, folder, storage);
  }

  /**
   * Load the whole tree from one `{a:'f'}` snapshot and the events since it
   * (`eventsSince`), and swap it in at once.
   *
   * megajs's reload() imports ADDITIVELY (_importFile skips known handles)
   * and its sc delete handler only unlinks a node, so a node deleted while
   * this device missed the packet would survive every reload as a ghost that
   * fails every operation with ENOENT (-9). The import therefore runs into a
   * fresh map — but only once the snapshot has ARRIVED, synchronously inside
   * megajs's callback. Emptying storage.files for the round trip (seconds,
   * more with -3 retries) made the library look absent, and every upload in
   * that window created another mokuro-reader root. Readers only ever see the
   * old full tree or the new full tree; a failed load keeps the old one.
   */
  private async loadTree(storage: any): Promise<void> {
    const api = storage.api;
    const epoch = this.sessionEpoch;
    const knownBefore = new Set(Object.keys(storage.files || {}));
    let fail!: (error: unknown) => void;
    const failed = new Promise<never>((_, reject) => (fail = reject));
    let importError: unknown;

    // Intercept the one request reload() issues; megajs's -3 retries re-send
    // it with the callback given here.
    const hasOwnRequest = Object.prototype.hasOwnProperty.call(api, 'request');
    const request = api.request;
    const restoreRequest = () => {
      if (hasOwnRequest) api.request = request;
      else delete api.request;
    };
    api.request = (
      json: any,
      megajsCallback: (e: Error | null, r?: any) => void,
      retry?: number
    ) => {
      restoreRequest();
      return request.call(
        api,
        json,
        (error: Error | null, response?: any) => {
          if (error || !Array.isArray(response?.f)) return megajsCallback(error, response);
          const current = this.eventsSince(api, response.sn).then(
            (events) => ({ listing: response, ...events }),
            (reason) => this.driveNow(api, response, reason)
          );
          void current.then(({ listing, batches, sn }) => {
            const previous = {
              files: storage.files,
              root: storage.root,
              trash: storage.trash,
              inbox: storage.inbox
            };
            storage.files = {};
            try {
              megajsCallback(error, listing); // megajs imports the snapshot
              linkLateNodes(storage.files, listing.f);
              for (const batch of batches) api.emit('sc', batch);
            } catch (error) {
              // Keep the old tree, fail the load. megajs may have settled
              // reload() already, or never will: hence both ways.
              Object.assign(storage, previous);
              fail((importError = error));
              return;
            }
            this.graftNewerNodes(storage, previous.files, knownBefore);
            this.treeLoads++;
            this.treeLoadedAt = this.treeConfirmedAt = Date.now();
            if (sn && epoch === this.sessionEpoch) this.startServerChanges(storage, sn);
          }, fail);
        },
        retry
      );
    };
    let reloaded: Promise<unknown>;
    try {
      reloaded = storage.reload(true);
    } finally {
      restoreRequest();
    }
    this.guardServerChanges(storage);
    await this.raceLogout(Promise.race([reloaded, failed]));
    if (importError) throw importError;
  }

  /**
   * What happened since a listing's `sn`, from the server-change feed. MEGA gives
   * browsers a SAVED COPY of the full listing, seen over 40 minutes old: folders
   * made since are missing from it and deleted ones still there. Only copy and
   * events together are the tree (`driveNow` when the events cannot be had).
   */
  private async eventsSince(
    api: any,
    since: string | undefined
  ): Promise<{ batches: any[][]; sn: string | undefined }> {
    const batches: any[][] = [];
    let sn = since;
    for (let busy = 0; sn;) {
      const answer = await this.askForEvents(api, sn);
      if (answer?.w) break; // nothing more to tell
      if (answer === -3 && busy < EVENTS_BUSY_TRIES) {
        const wait = Math.min(250 * 2 ** busy++, 4000);
        await new Promise((resolve) => setTimeout(resolve, wait));
        continue;
      }
      if (!answer?.sn) {
        const code = answer === -15 ? 'ESID (-15)' : JSON.stringify(answer);
        throw new Error(`MEGA did not say what changed since its listing: ${code}`);
      }
      batches.push(answer.a ?? []);
      sn = answer.sn;
      busy = 0;
    }
    return { batches, sn };
  }

  /**
   * The whole drive as it is now, when the events cannot be had: the feed is
   * blocked, or answers "too many" (-6), which it would for the same copy every
   * time. Asked for by its id with `part` the drive is no saved copy, and `r`
   * brings all of it with its keys (measured on MEGA, 2026-12-26: without `part`
   * it is the copy again, without `r` one level without names). The bin comes
   * without its contents: what is in no tree is not live. When this fails too the
   * load fails, and the tree there was stays.
   */
  private async driveNow(
    api: any,
    copy: any,
    reason: unknown
  ): Promise<{ listing: any; batches: any[][]; sn: string | undefined }> {
    if (isSessionExpiredError(reason)) throw reason;
    console.warn('[MEGA] no events since the listing; asking for the whole drive:', reason);
    const drive = copy.f.find((node: any) => node?.t === 2)?.h;
    const now: any = await new Promise((resolve, reject) => {
      api.request({ a: 'f', c: 1, r: 1, part: 1, n: drive }, (error: unknown, answer: unknown) =>
        error ? reject(error) : resolve(answer)
      );
    });
    const nodes: any[] = Array.isArray(now?.f) ? now.f : [];
    if (!nodes.some((node) => node?.h === drive) || nodes.some((node) => node?.t < 2 && !node.k)) {
      throw new Error('MEGA did not list the whole drive');
    }
    const inboxAndBin = copy.f.filter((node: any) => node?.t === 3 || node?.t === 4);
    const ok = [...(copy.ok ?? []), ...(now.ok ?? [])];
    return { listing: { ...copy, f: [...nodes, ...inboxAndBin], ok }, batches: [], sn: now.sn };
  }

  private async askForEvents(api: any, sn: string): Promise<any> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('MEGA did not answer what changed since its listing'));
        abort.abort();
      }, EVENTS_TIMEOUT_MS);
    });
    const query = new URLSearchParams({ sn, ssl: '1', sid: api.sid });
    const asked = async () =>
      (
        await api.fetch(`${api.gateway}sc?${query}`, { method: 'POST', signal: abort.signal })
      ).json();
    try {
      return await Promise.race([asked(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Nodes this device created while the load was in flight (mkdir and upload
   * answers, sc packets of the previous poll) are newer than what it brought.
   * Graft them over so a folder made a moment ago is not made again; the new
   * poll replays their packets, which find them known. Runs in the same
   * synchronous turn as the import.
   */
  private graftNewerNodes(
    storage: any,
    previousFiles: Record<string, any>,
    knownBefore: Set<string>
  ): void {
    const files = storage.files;

    const grafts = Object.entries(previousFiles).filter(
      ([handle, node]) =>
        !knownBefore.has(handle) && !files[handle] && !!node.parent?.children?.includes(node)
    );
    for (const [handle, node] of grafts) {
      const parent = files[node.parent.nodeId];
      if (!parent?.children) continue;
      files[handle] = node;
      node.parent = parent;
      if (!parent.children.includes(node)) parent.children.push(node);
    }
    // A grafted folder keeps only children that made it into this tree.
    for (const [, node] of grafts) {
      if (node.children) node.children = node.children.filter((c: any) => files[c.nodeId] === c);
    }
  }

  /**
   * Keep exactly one 'sc' handler on the api, behind applyServerChanges.
   * reload() attaches a new handler on every call without removing the old
   * one, and stacked handlers apply every packet once per handler.
   */
  private guardServerChanges(storage: any): void {
    const api = storage.api;
    const handlers = api.listeners('sc');
    const megajsHandler = handlers[handlers.length - 1];
    api.removeAllListeners('sc');
    if (!megajsHandler) return;
    api.on('sc', (packets: any[]) => this.applyServerChanges(storage, packets, megajsHandler));
  }

  /**
   * Feed an sc batch to megajs's handler one step at a time, each step made
   * safe against the tree as it stands right then. megajs's handler assumes
   * every packet is new and every node it names is linked into this tree:
   * - a `d` for a node this tree lacks throws (`.parent` of undefined) and
   *   ends the poll; a `d` for a node already unlinked (a replayed packet)
   *   runs `splice(indexOf === -1, 1)`, silently dropping the parent's LAST
   *   child — a live sibling, possibly the library itself.
   * - a `t` for a known node linked nowhere throws on its old parent; one
   *   moving a node to a parent this tree lacks throws on the new one.
   *
   * A batch holds every action since the poll's sequence number, and later
   * actions depend on earlier ones (a folder created, then a node moved into
   * it; a node created, then deleted), so nothing is judged against the tree
   * as it was before the batch. megajs's own order is kept: `t` and `u`
   * apply in sequence, entry by entry; `d` waits for the end of the batch,
   * and a later `t` for the same node cancels it (a move).
   */
  private applyServerChanges(
    storage: any,
    packets: any[],
    megajsHandler: (packets: any[]) => void
  ): void {
    if (!Array.isArray(packets)) return;
    const linked = (node: any) => !!node?.parent?.children?.includes(node);
    const deletes = new Map<string, any>();

    for (const packet of packets) {
      if (packet?.a === 'd') {
        if (!deletes.has(packet.n)) deletes.set(packet.n, packet);
        continue;
      }
      if (packet?.a !== 't' || !Array.isArray(packet.t?.f)) {
        megajsHandler([packet]);
        continue;
      }
      for (const entry of packet.t.f) {
        const files = storage.files;
        const node = files[entry?.h];
        // A `t` after a `d` is a move, also of a node this tree did not know (from
        // the bin, after a load without it).
        deletes.delete(entry?.h);
        if (node) {
          if (!entry.p) continue; // a top-level node: nothing to link
          const parent = files[entry.p];
          if (!parent?.children) {
            // Moved out of this tree (e.g. into a share it cannot see): gone here.
            if (linked(node)) node.parent.children.splice(node.parent.children.indexOf(node), 1);
            node.emit('delete');
            storage.emit('delete', node);
            continue;
          }
          if (!linked(node)) {
            // The server says it lives under `parent`; re-link it, and megajs
            // then sees an unchanged parent.
            const oldParent = node.parent;
            node.parent = parent;
            if (!parent.children.includes(node)) parent.children.push(node);
            node.emit('move', oldParent);
            storage.emit('move', node, oldParent);
          }
        }
        // Unknown here: megajs imports it (under its parent, if known by now).
        megajsHandler([{ ...packet, t: { ...packet.t, f: [entry] } }]);
      }
    }

    const live = [...deletes.values()].filter((packet) => linked(storage.files[packet.n]));
    if (live.length > 0) megajsHandler(live);
  }

  /**
   * Run the ONE server-change (sc) long-poll, from a snapshot's sequence
   * number, superseding the previous one. megajs (keepalive:true) starts a
   * new poll for every response carrying `sn` — every full load — and never
   * stops the old ones, so each packet was applied once per poll. This drives
   * megajs's own pull/wait on a per-poll view of the api that goes inert once
   * superseded, and forwards its packets to the api's (single) sc handler.
   */
  private startServerChanges(storage: any, sn: string): void {
    this.stopServerChanges?.();
    const api = storage.api;
    const megajsApi = Object.getPrototypeOf(api);
    const poll = Object.create(api);
    let current = true;
    let lastSn = sn;
    const answered = () => {
      if (!current) return;
      this.scRecoveryAttempt = 0;
      this.treeConfirmedAt = Date.now();
    };
    const stop = () => {
      current = false;
      poll.sn?.abort?.(); // megajs keeps the open request's AbortController there
      if (this.stopServerChanges === stop) this.stopServerChanges = null;
    };
    // megajs pulls a NEW sequence number, or waits, only after a poll answered.
    poll.pull = function (...args: unknown[]) {
      if (!current) return;
      if (args[0] !== lastSn) {
        lastSn = args[0] as string;
        answered();
      }
      megajsApi.pull.apply(this, args);
    };
    poll.wait = function (...args: unknown[]) {
      if (!current) return;
      answered();
      megajsApi.wait.apply(this, args);
    };
    poll.emit = (event: string, ...args: unknown[]) => {
      if (!current) return false;
      if (event === 'sc') return api.emit('sc', ...args);
      if (event === 'error') {
        // megajs ends the poll here (and would throw with no listener):
        // reload instead of letting the tree silently stop updating.
        stop();
        this.recoverServerChanges(storage, args[0], this.scRecoveryAttempt);
      }
      return true;
    };
    this.stopServerChanges = stop;
    poll.pull(sn);
  }

  /**
   * Restart a dead sc poll through a fresh tree load, with bounded backoff.
   * `attempt` counts every recovery since a poll last answered — reloads that
   * failed AND reloads whose new poll died before answering.
   */
  private recoverServerChanges(storage: any, error: unknown, attempt: number): void {
    if (attempt >= SC_RECOVERY_ATTEMPTS) {
      console.error('[MEGA] server-change stream not restarted; next load will:', error);
      return;
    }
    if (attempt === 0) console.warn('[MEGA] server-change stream stopped; reloading:', error);
    setTimeout(
      () => {
        // Logged out, replaced, or another load already restarted the poll.
        if (this.storage !== storage || this.stopServerChanges) return;
        // The poll this reload starts has not answered yet.
        this.scRecoveryAttempt = attempt + 1;
        this.refreshTree().then(
          () => {
            megaCache.fetch(true).catch((err) => {
              console.error('[MEGA] cache refresh after reload failed:', err);
            });
          },
          (reloadError) => {
            if (isSessionExpiredError(reloadError)) {
              if (this.storage === storage) this.markSessionExpired();
            } else {
              this.recoverServerChanges(storage, reloadError, attempt + 1);
            }
          }
        );
      },
      1000 * 2 ** attempt
    );
  }

  private async ensureMokuroFolder(): Promise<any> {
    // Fast path: folder already exists in storage cache.
    const existing = this.findMokuroFolder();
    if (existing) {
      this.mokuroFolder = existing;
      return existing;
    }

    // Coalesce concurrent calls so only one mkdir runs.
    if (this.mokuroFolderPromise) {
      return this.mokuroFolderPromise;
    }

    // Started from a reaction, so `promise` is assigned before the body (and
    // its finally) can run, however soon it settles.
    const promise: Promise<any> = Promise.resolve().then(async () => {
      try {
        // Re-check after acquiring the mutex; another caller may have created it.
        const recheck = this.findMokuroFolder();
        if (recheck) {
          this.mokuroFolder = recheck;
          return recheck;
        }

        const folder = await this.createFolder(MOKURO_FOLDER);
        console.log('Created mokuro-reader folder in MEGA');
        this.mokuroFolder = folder;
        return folder;
      } catch (error) {
        if (error instanceof ProviderError && error.code === 'LOGGED_OUT') throw error;
        console.error('ensureMokuroFolder error:', error);
        throw new ProviderError(
          `Failed to ensure mokuro folder exists: ${error instanceof Error ? error.message : 'Unknown error'}`,
          'mega',
          'FOLDER_ERROR'
        );
      } finally {
        // Only our own entry: a logout may have replaced it meanwhile.
        if (this.mokuroFolderPromise === promise) this.mokuroFolderPromise = null;
      }
    });
    this.mokuroFolderPromise = promise;
    return promise;
  }

  /**
   * THE library folder, when there are several live `mokuro-reader` folders
   * (duplicates, or one the user moved): one directly in the Cloud Drive
   * first, then the oldest, then by handle — the folder FolderDeduplicator
   * keeps when it merges them (see compareByAge and listFolders), so writes
   * never go to the copy the next merge empties. Not the first in
   * storage.files order: that is the server's listing order, newest first
   * as often as not.
   */
  private findMokuroFolder(): any | null {
    return this.mokuroFolders()[0] ?? null;
  }

  /** Every live `mokuro-reader` folder, in that order. A listing shows the series of them all. */
  private mokuroFolders(): any[] {
    const root = this.storage.root;
    const atRoot = (f: any) => (root && f.parent === root ? 0 : 1);
    const candidates = Object.values(this.storage.files || {}).filter(
      (f: any) => f.name === MOKURO_FOLDER && f.directory && this.isLiveNode(f)
    );
    return candidates.sort((a: any, b: any) => atRoot(a) - atRoot(b) || compareByAge(a, b));
  }

  /** The node object the current tree holds for `node` (a full load replaces them all). */
  private current<T>(node: T): T {
    const handle = (node as any)?.nodeId;
    return (handle && this.storage?.files?.[handle]) || node;
  }

  /**
   * Is this node still in the user's drive? Between full loads megajs never
   * evicts a node from storage.files: the sc delete handler only splices it
   * out of parent.children, and a move to the Rubbish Bin only re-parents
   * it. So a node is gone when any link up its ancestry is broken, or the
   * chain ends in the Rubbish Bin — exactly the nodes MEGA's own apps no
   * longer show. (Every megajs create path — mkdir, upload, copy — links the
   * new node into its parent's children, and loadTree links nodes listed
   * before their parent, so a live node always passes.)
   */
  private isLiveNode(node: any): boolean {
    let current = node;
    while (current) {
      if (current === this.storage?.trash) return false;
      const parent = current.parent;
      if (parent && !parent.children?.includes(current)) return false;
      current = parent;
    }
    return true;
  }

  private childrenOfNode(folder: any): Promise<any[]> {
    return new Promise((resolve) => {
      // Get all files from storage
      const files = Object.values(this.storage.files || {});

      // Children by handle: `folder` may be an object from before a tree load.
      const children = files.filter((f: any) => sameNode(f.parent, folder) && this.isLiveNode(f));
      resolve(children);
    });
  }

  /** The live subfolder `name` of `folder` — the oldest, as the deduplicator keeps it. */
  private async findSubfolder(folder: any, name: string): Promise<any | null> {
    const children = await this.childrenOfNode(folder);
    const matches = children.filter((f: any) => f.name === name && f.directory);
    return matches.sort(compareByAge)[0] ?? null;
  }

  private async hasSeriesFolder(folderPath: string): Promise<boolean> {
    for (const library of this.mokuroFolders()) {
      if (await this.findFolderByPath(folderPath, library)) return true;
    }
    return false;
  }

  private createFolder(name: string): Promise<any> {
    return this.raceLogout(
      new Promise((resolve, reject) => {
        // The Cloud Drive node's own mkdir, not storage.mkdir: that one refuses
        // unless status is 'ready', which only login() sets — a session restored
        // from the stored token could never create the library folder.
        this.storage.root.mkdir(name, (error: Error | null, folder: any) => {
          if (error) {
            reject(error);
          } else {
            resolve(folder);
          }
        });
      })
    );
  }

  /** By `nodeId`: a megajs node has no `id`, which an entry without one would match. */
  private getNodeById(fileId: string): any | null {
    const files = Object.values(this.storage?.files || {});
    return files.find((f: any) => f.nodeId === fileId && !f.directory) || null;
  }

  private async findFolderByPath(folderPath: string, rootFolder: any): Promise<any | null> {
    const pathParts = folderPath.split('/').filter(Boolean);
    let currentFolder = rootFolder;

    for (const folderName of pathParts) {
      const nextFolder = await this.findSubfolder(currentFolder, folderName);
      if (!nextFolder) {
        return null;
      }
      currentFolder = nextFolder;
    }

    return currentFolder;
  }

  /**
   * A rename/move never changes file content, so the returned entry must
   * carry the ORIGINAL file's real `modifiedTime` (and provisional flag, if
   * it was never more than a client-clock guess) — never a freshly minted
   * `new Date()`. `modifiedTime`/`modifiedTimeProvisional` are REQUIRED
   * (not defaulted) so a caller can't silently fall through to fabrication;
   * every caller has them because it is renaming a known cached entry.
   *
   * NOTE the deliberate contrast with Google Drive: a Drive rename is a
   * metadata-only PATCH, and Drive's own server bumps that file's
   * `modifiedTime` in response to it — Drive's `renameFile`/`renameFolder`
   * therefore return the SERVER'S fresh timestamp, not the cached one. MEGA
   * has no such signal to read back, so preserving the cached `modifiedTime`
   * here (rather than fabricating a new one from the client clock) is the
   * correct trade: the cached record and the next real listing then disagree
   * by exactly one rename's worth of nothing, which self-corrects on the
   * next fetch instead of poisoning `series.json` with a client-clock stamp.
   */
  private buildRenamedCloudFile(
    file: CloudFileMetadata,
    nextPath: string,
    fileId: string,
    modifiedTime: string,
    modifiedTimeProvisional?: boolean
  ): CloudFileMetadata {
    const result: CloudFileMetadata = {
      ...file,
      fileId,
      path: nextPath,
      modifiedTime
    };
    if (modifiedTimeProvisional) {
      result.modifiedTimeProvisional = true;
    } else {
      delete result.modifiedTimeProvisional;
    }
    return result;
  }

  // VOLUME STORAGE METHODS

  async listCloudVolumes(
    skipReinitialize = false
  ): Promise<import('../../provider-interface').CloudFileMetadata[]> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'mega', 'NOT_AUTHENTICATED', true);
    }

    try {
      // Only reinitialize if needed (cache miss, initial load)
      // Skip for post-operation refreshes where storage.files is already fresh
      if (!skipReinitialize) {
        await this.reinitialize();
      }
      await this.ensureMokuroFolder();

      // Every live `mokuro-reader` folder counts: there may be several from
      // different sessions, and the drive's root differs by account and locale.
      const allFiles = megaFiles(this.storage);
      console.log(`✅ Listed ${allFiles.length} files from MEGA`);
      return allFiles;
    } catch (error) {
      throw this.listFailure(error);
    }
  }

  private listFailure(error: unknown): ProviderError {
    return new ProviderError(
      `Failed to list cloud volumes: ${error instanceof Error ? error.message : 'Unknown error'}`,
      'mega',
      'LIST_FAILED',
      false,
      true
    );
  }

  async listLibrary({ lookAgain, reuseTree }: ListLibraryOptions = {}): Promise<LibraryListing> {
    this.requireSession();
    try {
      let library = lookAgain || reuseTree ? null : this.followedLibrary();
      if (!library) {
        if (!reuseTree) await this.reinitialize();
        await this.ensureMokuroFolder();
        library = megaLibrary(this.storage);
      }
      const { files, pageFolders } = library;
      this.listedPageFolders = new Set(
        pageFolders.filter((folder) => !folder.empty).map((folder) => folder.folderId)
      );
      console.log(
        `✅ Listed ${files.length} files and ${pageFolders.length} page folders from MEGA`
      );
      return { files, pageFolders };
    } catch (error) {
      throw this.listFailure(error);
    }
  }

  /**
   * The library from the tree in hand, when loading that again would cost much
   * and tell nothing new. Null for a library without page folders: that one is
   * loaded afresh on every listing, however large the account.
   */
  private followedLibrary(): LibraryListing | null {
    if (!this.followsServer()) return null;
    if (Object.keys(this.storage.files || {}).length <= LIVE_TREE_MIN_NODES) return null;
    const library = megaLibrary(this.storage);
    return library.pageFolders.length > 0 ? library : null;
  }

  /** Do other devices' changes reach the tree, and is it recent enough to trust that? */
  private followsServer(): boolean {
    return !!this.stopServerChanges && Date.now() - this.treeLoadedAt < LIVE_TREE_MAX_AGE_MS;
  }

  /** From the tree in hand; one load when nothing kept that current. Rejects when it stays stale. */
  async listSeriesFolder(series: string): Promise<SeriesListing> {
    this.requireSession();
    await this.requireCurrentTree();
    return megaLibrary(this.storage, series.replace(/^\/+|\/+$/g, ''));
  }

  /** As {@link listSeriesFolder}. */
  async listRoot(): Promise<RootListing> {
    this.requireSession();
    await this.requireCurrentTree();
    return megaRoot(this.storage);
  }

  private requireSession(): void {
    if (this.isAuthenticated()) return;
    throw new ProviderError('Not authenticated', 'mega', 'NOT_AUTHENTICATED', true);
  }

  /**
   * A caller deletes and writes by what it reads next, so unlike a listing
   * this does not go on with a tree whose load failed (`reinitialize` does).
   */
  private async requireCurrentTree(): Promise<void> {
    if (this.followsServer()) return;
    const loads = this.treeLoads;
    await this.reinitialize();
    this.requireSession();
    if (this.treeLoads === loads) {
      throw new ProviderError(
        'MEGA did not answer; the tree may be stale',
        'mega',
        'STALE_TREE',
        false,
        true
      );
    }
  }

  private async listPages(
    { folderId }: PageFolder,
    { signal, confirm }: { signal?: AbortSignal; confirm?: boolean } = {}
  ): Promise<PageFile[]> {
    throwIfAborted(signal);
    this.requirePageSession();
    try {
      await abortable(signal, this.requireCurrentTree());
      if (confirm) await abortable(signal, this.confirmFolder(folderId));
    } catch (error) {
      throwIfAborted(signal);
      this.requirePageSession();
      throw megaPageFailure(error);
    }
    const node = this.storage.files?.[folderId];
    if (!node?.directory || !this.isLiveNode(node)) {
      throw new PageAccessError('The folder is not in MEGA any more', 'mega', 'gone');
    }
    const files = megaFilesBelow(node);
    if (evidenceInside(files.map((file) => file.name)).archiveInside) {
      throw new PageAccessError('This folder holds archives', 'mega', 'nested');
    }
    return pagesOf(files);
  }

  /**
   * After a sleep the tree may still show a folder that was binned meanwhile, and the poll
   * be open without a word of it. Three small requests, where a new tree may be 100 MB.
   */
  private async confirmFolder(folderId: string): Promise<void> {
    if (!this.isTreeUnconfirmed()) return;
    const binned = await serverHasBinned(this.storage, this.storage.files?.[folderId]);
    if (binned !== false) await this.confirmListings();
  }

  private async readPage(
    page: PageFile,
    { signal, onBytes }: { signal?: AbortSignal; onBytes?: () => void } = {}
  ): Promise<Blob> {
    throwIfAborted(signal);
    this.requirePageSession();
    const node = this.storage.files?.[page.id];
    if (!node || node.directory || !this.isLiveNode(node)) {
      throw new PageAccessError('The page is not in MEGA any more', 'mega', 'gone');
    }
    try {
      return await this.raceLogout(downloadMegaPage(node, { signal, onBytes }));
    } catch (error) {
      throwIfAborted(signal);
      if (isSessionExpiredError(error)) this.markSessionExpired();
      throw megaPageFailure(error);
    }
  }

  /** Signed out needs the user; a session that could not be restored yet needs the network. */
  private requirePageSession(): void {
    if (this.isAuthenticated()) return;
    const waits = !this.needsReconnect && this.getStatus().hasStoredCredentials;
    throw new PageAccessError('MEGA is not connected', 'mega', waits ? 'no-answer' : 'sign-in');
  }

  /**
   * Read a control file from the LIVE tree: no network listing, no
   * reinitialize/reload (the sc stream keeps `storage.files` current). A file
   * rewrite is a new node (new handle), so the handle is the version and a
   * download only happens for a handle not seen before. A node whose download
   * reports it vanished (a just-deleted node) is skipped, not fatal. With
   * `folder`, the nodes in every series folder whose name folds equal to it,
   * under every `mokuro-reader` folder: still zero requests until a body
   * changes.
   */
  async readControlFile(
    name: string,
    opts?: { ifNoneMatch?: string; folder?: string }
  ): Promise<ControlFileResult> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'mega', 'NOT_AUTHENTICATED', true);
    }

    const key = controlReadKey(name, opts?.folder);
    const listed = this.listControlNodes(name, opts?.folder);
    const handles = new Map<string, any>(listed.map((l) => [l.node.nodeId as string, l.node]));
    let nodes: ListedControlNode[] = listed.map((l) => l.listed);

    // Each pass either resolves or drops one vanished node and goes again;
    // already-downloaded bodies are served from the cache on later passes.
    for (;;) {
      const gone: { id: string | null } = { id: null };
      try {
        return await readControlNodes(
          key,
          nodes,
          async (n) => {
            try {
              return await this.downloadControlNode(handles.get(n.id));
            } catch (err) {
              if (isMegaNotFoundError(err) && !isSessionExpiredError(err)) {
                gone.id = n.id;
              }
              throw err;
            }
          },
          this.controlCache,
          opts?.ifNoneMatch
        );
      } catch (err) {
        const vanished = gone.id;
        if (vanished === null) {
          if (err instanceof ProviderError) throw err;
          if (isSessionExpiredError(err)) {
            this.markSessionExpired();
            throw new ProviderError(
              'MEGA session expired — please reconnect',
              'mega',
              'SESSION_EXPIRED',
              true
            );
          }
          throw new ProviderError(
            `Failed to read ${name}: ${err instanceof Error ? err.message : 'Unknown error'}`,
            'mega',
            'READ_FAILED',
            false,
            true
          );
        }
        // Retried on the next read, or sooner when an sc event touches a control file.
        this.vanishedControlHandles.add(vanished);
        nodes = nodes.filter((n) => n.id !== vanished);
      }
    }
  }

  /**
   * Control-file nodes of `name` directly inside any `mokuro-reader` folder —
   * or, with `folder`, inside any series folder of one whose name folds equal
   * to `folder` — newest first.
   */
  private listControlNodes(
    name: string,
    folder?: string
  ): { node: any; listed: ListedControlNode }[] {
    const files = Object.values(this.storage?.files || {}) as any[];
    const found: { node: any; listed: ListedControlNode; ts: number }[] = [];
    const want = folder === undefined ? null : foldFolderName(folder);
    if (want === '') return [];
    for (const f of files) {
      if (!f || f.directory || f.name !== name) continue;
      const parent = f.parent;
      if (want === null) {
        if (!parent || !parent.directory || parent.name !== MOKURO_FOLDER) continue;
      } else {
        const series = seriesFolderNameOf(parent);
        if (series === null || foldFolderName(series) !== want) continue;
      }
      // A deleted node lingers in storage.files (megajs only unlinks it), and a
      // library in the Rubbish Bin is not the library: both are gone.
      if (!this.isLiveNode(f)) continue;
      const id = this.getFileNodeId(f);
      if (!id || this.vanishedControlHandles.has(id)) continue;
      const ts = typeof f.timestamp === 'number' ? f.timestamp : 0;
      found.push({
        node: f,
        ts,
        listed: {
          id,
          etag: `${id}:${ts}`,
          ...(ts ? { modified: new Date(ts * 1000).toISOString() } : {})
        }
      });
    }
    found.sort((a, b) => b.ts - a.ts || (a.listed.id < b.listed.id ? -1 : 1));
    return found;
  }

  private downloadControlNode(node: any): Promise<Blob> {
    return this.raceLogout(
      new Promise<Blob>((resolve, reject) => {
        node.download((error: Error | null, data: Uint8Array) => {
          if (error) reject(error);
          else resolve(new Blob([new Uint8Array(data)], { type: 'application/json' }));
        });
      })
    );
  }

  async uploadFile(
    path: string,
    blob: UploadPayload,
    description?: string,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<UploadFileResult> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'mega', 'NOT_AUTHENTICATED', true);
    }

    const payloadSize = getUploadPayloadSize(blob);
    try {
      if (onProgress) {
        onProgress(0, payloadSize);
      }
      // Wrap upload in retry logic to handle stale cache
      const uploading = retryWithCacheRefresh(
        async () => {
          const mokuroFolder = await this.ensureMokuroFolder();

          // Parse path: "SeriesTitle/VolumeTitle.cbz"
          const pathParts = path.split('/');
          const fileName = pathParts.pop() || path;
          const seriesFolderName = pathParts.join('/');

          // Find or create series folder if path includes subfolder
          let targetFolder = mokuroFolder;
          // The index belongs to a folder of volumes, in whichever library folder. Without
          // one, another device has deleted the series: made anew, it would come back empty.
          if (fileName === SERIES_FILE_NAME && !(await this.hasSeriesFolder(seriesFolderName))) {
            throw new Error(`Series folder '${seriesFolderName}' not found`);
          }
          if (seriesFolderName) {
            targetFolder = await this.ensureSeriesFolder(seriesFolderName, mokuroFolder);
          }

          let buffer: Uint8Array;
          if (blob instanceof Uint8Array) {
            buffer = blob;
          } else if (blob instanceof ArrayBuffer) {
            buffer = new Uint8Array(blob);
          } else {
            const arrayBuffer = await blob.arrayBuffer();
            buffer = new Uint8Array(arrayBuffer);
          }

          // Reading the payload can take a while; a tree load meanwhile
          // replaces every node object, so look the folder up again.
          targetFolder = this.current(targetFolder);
          const children = await this.childrenOfNode(targetFolder);

          // Replace semantics: EVERY same-name copy goes (MEGA allows duplicate
          // names, so racing uploads can leave several) — but only once the new
          // one landed (below): a failed upload (a full account) must not cost
          // the cloud its only copy. MEGA keeps both meanwhile, and a reader
          // listing them merges or takes the newest.
          const existingFiles = children.filter((f: any) => f.name === fileName && !f.directory);

          // Upload new file. The completed node's `timestamp` is the SERVER's
          // epoch-seconds stamp — the same field `listCloudVolumes` maps to
          // `modifiedTime` — so the result can carry a real server mtime.
          const uploadResult = await new Promise<UploadFileResult>((resolve, reject) => {
            const uploadStream = targetFolder.upload(
              {
                name: fileName,
                size: buffer.length
              },
              buffer,
              (error: Error | null, file: any) => {
                if (error) {
                  reject(error);
                } else if (!this.isLiveNode(file)) {
                  // Before the old copies go (below): this one replaces nothing.
                  reject(new Error(LANDED_IN_BIN));
                } else {
                  const fileId = file?.nodeId || file?.id || '';
                  if (onProgress) {
                    onProgress(buffer.length, buffer.length);
                  }
                  console.log(`✅ Uploaded ${fileName} to MEGA (${fileId})`);
                  const ts = file?.timestamp;
                  const nodeSize = file?.size;
                  resolve({
                    fileId,
                    // Every upload mints a new node: its id IS the revision.
                    ...(fileId ? { revision: fileId } : {}),
                    modifiedTime:
                      typeof ts === 'number' && Number.isFinite(ts)
                        ? new Date(ts * 1000).toISOString()
                        : undefined,
                    size:
                      typeof nodeSize === 'number' && Number.isFinite(nodeSize)
                        ? nodeSize
                        : undefined
                  });
                }
              }
            );
            // A chunk megajs gave up on, after nine tries, ends in this event only. A
            // refusal (a full account) comes here too when somebody listens.
            uploadStream?.on?.('error', reject);
            if (onProgress && uploadStream && typeof uploadStream.on === 'function') {
              uploadStream.on('progress', (progress: any) => {
                const loaded = Number(progress?.bytesUploaded ?? progress?.bytesLoaded ?? 0);
                const total = Number(progress?.bytesTotal ?? buffer.length);
                onProgress(loaded, total > 0 ? total : buffer.length);
              });
            }
          });
          // Every page of a page folder would ask three times more. The listing that ends
          // its upload asks once for them all (`listPages` with `confirm`).
          const isPage = pathParts.length > 1 && rasterTypeForName(fileName) !== null;
          if (isPage && existingFiles.length === 0) return uploadResult;
          // Before the old copies go: a new one in the bin replaces nothing.
          const binned = await serverHasBinned(this.storage, targetFolder);
          if (binned) throw new Error(LANDED_IN_BIN);
          // No answer: a second copy does no harm, losing the old one might.
          if (binned === undefined) return uploadResult;
          // Do NOT remove the old copies from storage.files manually — the sc
          // stream delivers the delete and megajs applies it. A copy can also be
          // a ghost — deleted server-side but never evicted from storage.files
          // by megajs — so a server "already gone" answer means converged, not
          // failed. Any other refusal is not the upload's either: the new copy
          // landed, and a leftover old one is a duplicate a listing merges (or
          // takes the newest of) and the next upload removes. Thrown, it would
          // fail the caller's upload — whose retry only uploads a third copy.
          for (const existingFile of existingFiles) {
            try {
              await new Promise<void>((resolve, reject) => {
                existingFile.delete(true, (error: Error | null) => {
                  if (error && !isMegaNotFoundError(error)) reject(error);
                  else resolve();
                });
              });
            } catch (error) {
              console.warn(
                `MEGA kept an old copy of ${fileName} after the upload:`,
                error instanceof Error ? error.message : String(error)
              );
            }
          }
          return uploadResult;
        },
        `Upload ${path} to MEGA`,
        () => this.reinitialize()
      );
      // A logout rejects this upload at once (see `logoutRejectors`).
      const uploaded = await this.raceLogout(
        uploading,
        'UPLOAD_CANCELLED',
        'Upload cancelled: logged out of MEGA'
      );
      // No cache rebuild here: uploads emit a local 'add' event (megajs adds
      // the node from the API response), which the change listeners turn into
      // a debounced refresh. A mid-operation rebuild would clobber the
      // manager's incremental cache updates with a not-yet-synced tree.

      return uploaded;
    } catch (error) {
      if (error instanceof ProviderError && error.code === 'UPLOAD_CANCELLED') throw error;
      // Typed QUOTA_EXCEEDED with a message users can act on, instead of
      // megajs's raw "EOVERQUOTA (-17): Request over quota".
      if (isMegaOverQuotaError(error)) {
        throw new ProviderError(storageFullMessage('mega'), 'mega', 'QUOTA_EXCEEDED');
      }
      throw new ProviderError(
        `Failed to upload volume CBZ: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'mega',
        'UPLOAD_FAILED',
        false,
        true
      );
    }
  }

  /**
   * The quick tier's listing of one subtree: the listing itself, built from the
   * tree the session already holds (no reload — the reload is what makes the
   * full listing slow here), filtered to the folder.
   */
  async listFolder(folder: string): Promise<CloudFileMetadata[]> {
    this.requireSession();
    try {
      await this.ensureMokuroFolder();
      return megaFiles(this.storage, folder.replace(/^\/+|\/+$/g, ''));
    } catch (error) {
      throw this.listFailure(error);
    }
  }

  /**
   * `SyncProvider.statFile` from the tree the session holds — no request: the
   * `sc` long-poll applies every other device's change to it. Every upload
   * mints a new node, so the node id is the revision; a node that is gone, or
   * no longer live, is gone.
   *
   * Only while that poll RUNS. One that died and gave up recovering (offline
   * past its backoff, `recoverServerChanges`) leaves the tree frozen: another
   * device's replace deletes the node this tree still holds linked, and a
   * stat would vouch for it on every sync. So without a poll this throws, and
   * the root-file read downloads instead (`root-file-memo.ts`) — where a gone
   * node fails ENOENT, and the sync's not-found path reloads the tree.
   */
  async statFile(file: CloudFileMetadata): Promise<FileStamp | null> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'mega', 'NOT_AUTHENTICATED', true);
    }
    if (!this.stopServerChanges) {
      throw new ProviderError(
        'MEGA server-change stream is not running; the tree may be stale',
        'mega',
        'STALE_TREE'
      );
    }
    const node = this.getNodeById(file.fileId);
    if (!node || !this.isLiveNode(node)) return null;
    const ts = node.timestamp;
    return {
      size: node.size || 0,
      modifiedTime:
        typeof ts === 'number' && Number.isFinite(ts) ? new Date(ts * 1000).toISOString() : '',
      revision: node.nodeId ?? node.id ?? file.fileId
    };
  }

  /**
   * The cold probe's read: the file of that name directly inside any live
   * reader folder of the tree the session already holds — no reload.
   */
  async readRootFileCopies(name: string): Promise<Blob[]> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'mega', 'NOT_AUTHENTICATED', true);
    }
    const nodes = Object.values(this.storage?.files || {}) as any[];
    const copies = nodes.filter(
      (node) =>
        node.name === name &&
        !node.directory &&
        node.parent?.name === MOKURO_FOLDER &&
        node.parent?.directory &&
        this.isLiveNode(node)
    );
    return Promise.all(
      copies.map((node) =>
        this.downloadFile({
          provider: 'mega',
          fileId: node.nodeId ?? node.id,
          path: name,
          modifiedTime: '',
          size: node.size ?? 0
        })
      )
    );
  }

  async downloadFile(
    file: CloudFileMetadata,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<Blob> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'mega', 'NOT_AUTHENTICATED', true);
    }

    // Extract file ID from metadata
    const fileId = file.fileId;

    try {
      // Find the file by ID
      const megaFile = this.getNodeById(fileId);

      if (!megaFile) {
        throw new Error('File not found');
      }

      return await this.raceLogout(
        new Promise<Blob>((resolve, reject) => {
          const fileObj = megaFile as any;

          // Use download with progress callback if provided
          if (onProgress) {
            // MEGA.js download supports progress via stream options
            const stream = fileObj.download({ returnCiphertext: false });

            const chunks: Uint8Array[] = [];
            let loaded = 0;
            const total = fileObj.size || 0;

            stream.on('data', (chunk: Uint8Array) => {
              chunks.push(chunk);
              loaded += chunk.length;
              onProgress(loaded, total);
            });

            stream.on('end', () => {
              // Combine all chunks into a single Uint8Array
              const totalLength = chunks.reduce((acc, chunk) => acc + chunk.length, 0);
              const combined = new Uint8Array(totalLength);
              let offset = 0;
              for (const chunk of chunks) {
                combined.set(chunk, offset);
                offset += chunk.length;
              }

              const blob = new Blob([combined], { type: 'application/zip' });
              console.log(`✅ Downloaded ${fileObj.name} from MEGA`);
              resolve(blob);
            });

            stream.on('error', (error: Error) => {
              reject(error);
            });
          } else {
            // Simple download without progress
            fileObj.download((error: Error | null, data: Uint8Array) => {
              if (error) {
                reject(error);
              } else {
                // Convert to standard Uint8Array to satisfy TypeScript
                const standardArray = new Uint8Array(Array.from(data));
                const blob = new Blob([standardArray], { type: 'application/zip' });
                console.log(`✅ Downloaded ${fileObj.name} from MEGA`);
                resolve(blob);
              }
            });
          }
        })
      );
    } catch (error) {
      if (error instanceof ProviderError && error.code === 'LOGGED_OUT') throw error;
      throw new ProviderError(
        `Failed to download file: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'mega',
        'DOWNLOAD_FAILED',
        false,
        true
      );
    }
  }

  async deleteFile(file: CloudFileMetadata): Promise<void> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'mega', 'NOT_AUTHENTICATED', true);
    }

    // Extract file ID from metadata
    const fileId = file.fileId;

    try {
      // Wrap delete in retry logic to handle stale cache
      await retryWithCacheRefresh(
        async () => {
          // Find the file by ID
          const megaFile = this.getNodeById(fileId);

          if (!megaFile) {
            // Typed: the shared layer treats an already-gone DELETE target as
            // converged, and relies on this code (never message text).
            throw new ProviderError(`File not found: ${file.path}`, 'mega', 'NOT_FOUND');
          }

          await this.raceLogout(
            new Promise<void>((resolve, reject) => {
              (megaFile as any).delete(true, (error: Error | null) => {
                if (error) {
                  reject(error);
                } else {
                  console.log(`✅ Deleted file from MEGA (${fileId})`);
                  resolve();
                }
              });
            })
          );
          // megajs unlinks the node only when the sc packet arrives. Do it now,
          // as renameFile mirrors a move: a rename onto this name would find the
          // deleted file there. applyServerChanges then skips the packet, so its
          // event is sent here. The node stays in storage.files, as megajs
          // leaves it: the listing skips it via isLiveNode.
          const node = this.current(megaFile);
          const siblings = node.parent?.children;
          if (siblings?.includes(node)) {
            siblings.splice(siblings.indexOf(node), 1);
            this.storage.emit('delete', node);
          }
        },
        `Delete file ${fileId} from MEGA`,
        () => this.reinitialize()
      );
    } catch (error) {
      if (error instanceof ProviderError) {
        throw error;
      }
      throw new ProviderError(
        `Failed to delete volume CBZ: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'mega',
        'DELETE_FAILED',
        false,
        true
      );
    }
  }

  /**
   * megajs writes the new name into its tree before it asks, and leaves it there when
   * the request fails: the next listing has to load the tree, or the file looks renamed.
   */
  private async renameNode(node: any, name: string): Promise<void> {
    try {
      await this.raceLogout(node.rename(name));
    } catch (error) {
      this.treeLoadedAt = 0;
      throw error;
    }
  }

  async renameFile(file: CloudFileMetadata, newPath: string): Promise<CloudFileMetadata> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'mega', 'NOT_AUTHENTICATED', true);
    }

    const normalizedNewPath = newPath.replace(/^\/+|\/+$/g, '');
    if (file.path === normalizedNewPath) {
      return file;
    }

    try {
      return await retryWithCacheRefresh(
        async () => {
          const megaFile = this.getNodeById(file.fileId);
          if (!megaFile) {
            // Typed NOT_FOUND: the source node is gone (deleted elsewhere or a
            // stale cached id). The shared rename layer treats this as a
            // GENUINE failure — never "already moved" — so it must be
            // distinguishable from other rename errors by code, not message.
            throw new ProviderError(`File not found: ${file.path}`, 'mega', 'NOT_FOUND');
          }

          const pathParts = normalizedNewPath.split('/');
          const newFileName = pathParts.pop() || normalizedNewPath;
          const newSeriesPath = pathParts.join('/');
          const mokuroFolder = await this.ensureMokuroFolder();
          const targetFolder = newSeriesPath
            ? await this.ensureSeriesFolder(newSeriesPath, mokuroFolder)
            : mokuroFolder;

          const targetChildren = await this.childrenOfNode(targetFolder);
          const existingTarget = targetChildren.find(
            (child: any) =>
              !child.directory && child.name === newFileName && !sameNode(child, megaFile)
          );
          if (existingTarget) {
            throw new ProviderError(
              `Target file already exists at '${normalizedNewPath}'`,
              'mega',
              'TARGET_EXISTS'
            );
          }

          if (!sameNode(megaFile.parent, targetFolder)) {
            await this.raceLogout(megaFile.moveTo(targetFolder));
            // megajs applies moves to the local tree only when the sc packet
            // arrives (seconds later). Mirror it now so checks later in this
            // same operation — collision lookups, empty-folder pruning — see
            // the true state. Safe: the sc handler no-ops when the parent
            // already matches.
            const oldParent = megaFile.parent;
            if (oldParent?.children) {
              const idx = oldParent.children.indexOf(megaFile);
              if (idx >= 0) oldParent.children.splice(idx, 1);
            }
            megaFile.parent = targetFolder;
            if (Array.isArray(targetFolder.children)) {
              // The packet may already have landed: never link it twice.
              if (!targetFolder.children.includes(megaFile)) targetFolder.children.push(megaFile);
            } else {
              targetFolder.children = [megaFile];
            }
          }
          if (megaFile.name !== newFileName) {
            await this.renameNode(megaFile, newFileName);
          }

          const nextFileId = megaFile.nodeId || megaFile.id || file.fileId;
          return this.buildRenamedCloudFile(
            file,
            normalizedNewPath,
            nextFileId,
            file.modifiedTime,
            file.modifiedTimeProvisional
          );
        },
        `Rename file ${file.fileId} in MEGA`,
        () => this.reinitialize()
      );
    } catch (error) {
      if (error instanceof ProviderError) {
        throw error;
      }
      throw new ProviderError(
        `Failed to rename file: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'mega',
        'RENAME_FAILED',
        false,
        true
      );
    }
  }

  async renameFolder(oldPath: string, newPath: string): Promise<CloudFileMetadata[]> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'mega', 'NOT_AUTHENTICATED', true);
    }

    const normalizedOldPath = oldPath.replace(/^\/+|\/+$/g, '');
    const normalizedNewPath = newPath.replace(/^\/+|\/+$/g, '');
    if (normalizedOldPath === normalizedNewPath) {
      return megaCache.getBySeries(normalizedOldPath);
    }

    const existingFiles = megaCache.getBySeries(normalizedOldPath);
    if (existingFiles.length === 0) {
      return [];
    }

    try {
      await retryWithCacheRefresh(
        async () => {
          const mokuroFolder = await this.ensureMokuroFolder();
          const sourceFolder = await this.findFolderByPath(normalizedOldPath, mokuroFolder);
          if (!sourceFolder) {
            throw new ProviderError(
              `Series folder '${normalizedOldPath}' not found`,
              'mega',
              'FOLDER_NOT_FOUND'
            );
          }

          const existingTargetFolder = await this.findFolderByPath(normalizedNewPath, mokuroFolder);
          if (existingTargetFolder && !sameNode(existingTargetFolder, sourceFolder)) {
            throw new ProviderError(
              `Target series folder already exists at '${normalizedNewPath}'`,
              'mega',
              'TARGET_EXISTS'
            );
          }

          const pathParts = normalizedNewPath.split('/');
          const newFolderName = pathParts.pop() || normalizedNewPath;
          const newParentPath = pathParts.join('/');
          const targetParent = newParentPath
            ? await this.ensureSeriesFolder(newParentPath, mokuroFolder)
            : mokuroFolder;

          const targetChildren = await this.childrenOfNode(targetParent);
          const conflictingFolder = targetChildren.find(
            (child: any) =>
              child.directory && child.name === newFolderName && !sameNode(child, sourceFolder)
          );
          if (conflictingFolder) {
            throw new ProviderError(
              `Target series folder already exists at '${normalizedNewPath}'`,
              'mega',
              'TARGET_EXISTS'
            );
          }

          if (!sameNode(sourceFolder.parent, targetParent)) {
            await this.raceLogout(sourceFolder.moveTo(targetParent));
          }
          if (sourceFolder.name !== newFolderName) {
            await this.renameNode(sourceFolder, newFolderName);
          }
        },
        `Rename series folder '${normalizedOldPath}' in MEGA`,
        () => this.reinitialize()
      );

      return existingFiles.map((file) =>
        this.buildRenamedCloudFile(
          file,
          `${normalizedNewPath}${file.path.slice(normalizedOldPath.length)}`,
          file.fileId,
          file.modifiedTime,
          file.modifiedTimeProvisional
        )
      );
    } catch (error) {
      if (error instanceof ProviderError) {
        throw error;
      }
      throw new ProviderError(
        `Failed to rename series folder: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'mega',
        'RENAME_FAILED',
        false,
        true
      );
    }
  }

  /**
   * How many nodes the SERVER holds under a folder: a live `f` query, NOT the
   * local tree, which lags behind other devices and just-completed moves
   * until their sc packets land. `n` asks for the folder's subtree only, but
   * the count does not rely on the server honouring it: it counts just the
   * nodes whose parent chain reaches the folder, so a whole-account answer
   * gives the same number.
   */
  private async serverFolderContentCount(folderId: string): Promise<number> {
    const response: any = await this.raceLogout(
      new Promise((resolve, reject) => {
        this.storage.api.request(
          { a: 'f', c: 1, n: folderId },
          (error: Error | null, result: any) => (error ? reject(error) : resolve(result))
        );
      })
    );
    const nodes: any[] = Array.isArray(response?.f) ? response.f : [];
    // No word about the folder is no proof that it is empty.
    if (!nodes.some((n: any) => n?.h === folderId)) {
      throw new Error(`MEGA did not list folder ${folderId}`);
    }
    const parentOf = new Map<string, string | undefined>(nodes.map((n: any) => [n?.h, n?.p]));
    const inside = (handle: string): boolean => {
      const seen = new Set<string>();
      for (let p = parentOf.get(handle); p && !seen.has(p); p = parentOf.get(p)) {
        if (p === folderId) return true;
        seen.add(p);
      }
      return false;
    };
    return nodes.filter((n: any) => n?.h && n.h !== folderId && inside(n.h)).length;
  }

  /**
   * Remove a series directory only if the SERVER confirms it is empty — never
   * a blind recursive removal (a MEGA folder takes its contents along). Emptiness
   * is checked with a live `f` API query for the folder's nodes, NOT the local
   * tree, which can lag behind just-completed moves until the sc packet lands.
   */
  async removeDirectoryIfEmpty(relativePath: string): Promise<void> {
    if (!this.isAuthenticated()) return;

    const normalized = relativePath.replace(/^\/+|\/+$/g, '');
    if (!normalized) return;

    try {
      const mokuroFolder = await this.ensureMokuroFolder();
      const children = await this.childrenOfNode(mokuroFolder);
      const target = children.find((f: any) => f.directory && f.name === normalized);
      if (!target?.nodeId) return;

      const remaining = await this.serverFolderContentCount(target.nodeId);
      if (remaining > 0) {
        console.log(
          `MEGA folder '${normalized}' not pruned: server still reports ${remaining} node(s)`
        );
        return;
      }

      if (!(await this.binEmptyFolder(target))) return;
      console.log(`✅ Pruned empty series folder '${normalized}' from MEGA`);
    } catch (error) {
      // Best-effort: an orphaned empty directory is harmless.
      console.warn(`Could not prune MEGA folder '${normalized}':`, error);
    }
  }

  async deleteSeriesFolder(seriesTitle: string): Promise<void> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'mega', 'NOT_AUTHENTICATED', true);
    }

    let found = false;
    try {
      // Wrap delete in retry logic to handle stale cache
      await retryWithCacheRefresh(
        async () => {
          const mokuroFolder = await this.ensureMokuroFolder();

          // Find the series folder
          const children = await this.childrenOfNode(mokuroFolder);
          const seriesFolder = children.find((f: any) => f.name === seriesTitle && f.directory);

          found = !!seriesFolder;
          if (!seriesFolder) return;

          // With everything in it, files the reader never lists included.
          await this.moveToRubbishBin(seriesFolder);
          console.log(`✅ Moved series folder '${seriesTitle}' to MEGA's Rubbish Bin`);
        },
        `Delete series folder '${seriesTitle}' from MEGA`,
        () => this.reinitialize()
      );
      // Cache upkeep is the caller's incremental updates + the sc-driven
      // change listeners; a rebuild here races the not-yet-synced tree.
    } catch (error) {
      throw new ProviderError(
        `Failed to delete series folder: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'mega',
        'DELETE_FAILED',
        false,
        true
      );
    }
    // The series may lie in another `mokuro-reader` folder, whose files are listed too.
    if (!found) {
      throw new ProviderError(
        `Series folder '${seriesTitle}' not found`,
        'mega',
        'FOLDER_NOT_FOUND'
      );
    }
  }

  /**
   * Get storage quota information from MEGA
   * Returns used, total, and available storage in bytes
   */
  async getStorageQuota(): Promise<StorageQuota> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'mega', 'NOT_AUTHENTICATED', true);
    }

    try {
      // Use getAccountInfo() for accurate quota information
      const info = await this.raceLogout<any>(this.storage.getAccountInfo());

      const used = info.spaceUsed || 0;
      const total = info.spaceTotal || null;

      return {
        used,
        total,
        available: total !== null ? total - used : null
      };
    } catch (error) {
      throw new ProviderError(
        `Failed to get storage quota: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'mega',
        'QUOTA_FETCH_FAILED',
        false,
        true
      );
    }
  }

  async getWorkerUploadCredentials(): Promise<Record<string, any>> {
    if (!browser) return {};
    const session = localStorage.getItem(STORAGE_KEYS.SESSION);
    if (!session) return {};
    return {
      megaSession: session,
      ...(__MOKURO_TEST_HOOKS__ ? megaGatewayOption() : {})
    };
  }

  /** Has the server not confirmed the tree just now? */
  private isTreeUnconfirmed(): boolean {
    const maxAge = this.stopServerChanges ? UPLOAD_TREE_MAX_AGE_MS : UPLOAD_TREE_MAX_AGE_NO_POLL_MS;
    return Date.now() - this.treeConfirmedAt > maxAge;
  }

  /** Load a tree again that the server has not confirmed just now. Rejects when it stays old. */
  async confirmListings(): Promise<void> {
    if (!this.isTreeUnconfirmed()) return;
    await this.reinitialize();
    // It answers an ended session by signing out here, without a throw.
    if (!this.isAuthenticated()) {
      throw new ProviderError(
        'MEGA session expired — please reconnect',
        'mega',
        'SESSION_EXPIRED',
        true
      );
    }
    // It goes on with the old tree when MEGA does not answer; a backup must not.
    if (this.isTreeUnconfirmed()) {
      throw new Error('MEGA does not answer right now. Please try again later');
    }
  }

  async prepareUploadTarget(seriesTitle: string): Promise<Record<string, any>> {
    // Create the series folder once here (coalesced by ensureSeriesFolder's mutex) and pass
    // its node id to the upload workers. Workers must NOT mkdir — each worker has its own
    // Storage tree, so parallel mkdir would create duplicate series folders.
    //
    // MEGA takes uploads into a binned folder without an error. After a sleep the
    // tree may still show a folder live that MEGA's own app deleted meanwhile, so
    // one the server has not confirmed just now is loaded again first.
    await this.confirmListings();
    let seriesFolder = await this.seriesFolderNow(seriesTitle);
    if (!this.isLiveNode(this.current(seriesFolder))) {
      // Made in a library folder that is gone: MEGA put it in the bin.
      await this.reinitialize();
      seriesFolder = await this.seriesFolderNow(seriesTitle);
      if (!this.isLiveNode(this.current(seriesFolder))) throw new Error(LANDED_IN_BIN);
    }
    const nodeId = seriesFolder?.nodeId ?? seriesFolder?.id;
    return nodeId ? { megaSeriesFolderNodeId: nodeId } : {};
  }

  private async seriesFolderNow(seriesTitle: string): Promise<any> {
    return this.ensureSeriesFolder(seriesTitle, await this.ensureMokuroFolder());
  }

  async getWorkerDownloadCredentials(fileId: string): Promise<Record<string, any>> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'mega', 'NOT_AUTHENTICATED', true);
    }
    const node = this.getNodeById(fileId);
    if (!node || !node.key) {
      throw new ProviderError(
        `MEGA node not found or missing key: ${fileId}`,
        'mega',
        'NODE_NOT_FOUND',
        false,
        true
      );
    }
    // sid authorizes the owned-node download; the per-file key decrypts it.
    // The download worker never receives the account master key.
    return {
      sid: this.storage.sid,
      nodeId: node.nodeId,
      fileKey: encodeMegaKey(node.key as Uint8Array),
      ...(__MOKURO_TEST_HOOKS__ ? megaGatewayOption() : {})
    };
  }

  /**
   * Ensure a series folder exists (may be nested path like "Series/Subseries")
   */
  private async ensureSeriesFolder(folderPath: string, mokuroFolder: any): Promise<any> {
    // Coalesce concurrent ensureSeriesFolder calls for the same path so parallel
    // uploads to one series don't each mkdir the same intermediate folders.
    const key = folderPath;
    const inFlight = this.seriesFolderPromises.get(key);
    if (inFlight) {
      return inFlight;
    }

    // Started from a reaction: `promise` is assigned before the finally runs.
    const promise: Promise<any> = Promise.resolve().then(async () => {
      try {
        const pathParts = folderPath.split('/').filter(Boolean);
        // Held across awaits: re-resolve, a tree load may have replaced it.
        let currentFolder = this.current(mokuroFolder);

        for (const folderName of pathParts) {
          let subfolder = await this.findSubfolder(currentFolder, folderName);

          if (!subfolder) {
            subfolder = await this.raceLogout(
              new Promise((resolve, reject) => {
                currentFolder.mkdir(folderName, (error: Error | null, folder: any) => {
                  if (error) reject(error);
                  else resolve(folder);
                });
              })
            );
            console.log(`Created folder: ${folderName}`);
          }

          currentFolder = this.current(subfolder);
        }

        return currentFolder;
      } finally {
        // Only our own entry: a logout may have replaced it meanwhile.
        if (this.seriesFolderPromises.get(key) === promise) this.seriesFolderPromises.delete(key);
      }
    });

    this.seriesFolderPromises.set(key, promise);
    return promise;
  }

  private getFileNodeId(file: any): string | null {
    return file?.nodeId || file?.id || null;
  }

  /**
   * MEGA.js mutates node.parent only when the server's 'sc' (state-change) action
   * stream arrives — the API callback for moveTo/delete fires earlier. Without
   * waiting for the event, subsequent listFolders() reads stale parent refs and
   * dedup pass 2 fails to group the now-sibling duplicates.
   */
  private waitForNodeEvent(node: any, eventName: string, timeoutMs = 5000): Promise<void> {
    return new Promise<void>((resolve) => {
      let done = false;
      const handler = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        if (typeof node.off === 'function') node.off(eventName, handler);
        else if (typeof node.removeListener === 'function') node.removeListener(eventName, handler);
        console.warn(`[MEGA] '${eventName}' event timeout after ${timeoutMs}ms`);
        resolve();
      }, timeoutMs);
      node.once(eventName, handler);
    });
  }

  /**
   * To the Rubbish Bin, never a permanent delete; without one, stop. Resolves
   * once the local tree shows the move, so the next write cannot pick a folder
   * that is already in the bin.
   */
  private async moveToRubbishBin(node: any): Promise<void> {
    const trash = this.storage?.trash;
    if (!trash) throw new Error('MEGA: no Rubbish Bin in the tree');
    const stateSynced = this.waitForNodeEvent(node, 'move');
    await this.raceLogout(node.moveTo(trash));
    await stateSynced;
  }

  /**
   * Bin a folder the server just showed to be empty. An upload may land in
   * between, and its device would call it backed up: the folder comes back then,
   * and also when the server does not say. False when it did.
   */
  private async binEmptyFolder(folder: any): Promise<boolean> {
    const parent = folder.parent;
    await this.moveToRubbishBin(folder);
    const filled = await this.serverFolderContentCount(folder.nodeId).catch(() => true);
    if (!parent || !filled) return true;
    console.warn(
      `[MEGA] folder ${folder.nodeId} may have been filled while it was removed; put back`
    );
    const node = this.current(folder);
    const stateSynced = this.waitForNodeEvent(node, 'move');
    await this.raceLogout(node.moveTo(this.current(parent)));
    await stateSynced;
    return false;
  }

  /** A `mokuro-reader` folder, or anything inside one. */
  private isInLibrary(node: any): boolean {
    for (let current = node; current; current = current.parent) {
      if (current.directory && current.name === MOKURO_FOLDER) return true;
    }
    return false;
  }

  private findNodeById(id: string): any | null {
    const files = Object.values(this.storage?.files || {}) as any[];
    return files.find((f: any) => this.getFileNodeId(f) === id) || null;
  }

  /**
   * FolderOperations interface used by FolderDeduplicator to merge duplicate folders.
   */
  getFolderOperations(): FolderOperations {
    // Duplicates this run already kept once because the server still had
    // nodes in them (see deleteFolder).
    const keptOnce = new Set<string>();
    return {
      rootFolderName: MOKURO_FOLDER,

      listFolders: async (): Promise<FolderInfo[]> => {
        await this.initPromise;
        if (!this.storage) return [];
        // In age order: the deduplicator keeps the first of a group after a
        // STABLE sort by age, so ties fall to handle order here — the same
        // folder findMokuroFolder and findSubfolder write to.
        const directories = (Object.values(this.storage.files || {}) as any[])
          .filter((f) => f.directory)
          .sort(compareByAge);

        const folders: FolderInfo[] = [];
        for (const f of directories) {
          if (!this.isLiveNode(f)) continue;
          // The session sees the user's WHOLE drive: two same-named folders
          // of their own elsewhere are not ours to merge.
          if (!this.isInLibrary(f)) continue;
          const id = this.getFileNodeId(f);
          if (!id) continue;
          const parentId = f.parent ? this.getFileNodeId(f.parent) : null;
          folders.push({
            id,
            name: f.name,
            parentId,
            createdTime: f.timestamp ? new Date(f.timestamp * 1000).toISOString() : undefined
          });
        }
        return folders;
      },

      listFolderContents: async (folderId: string): Promise<FolderItem[]> => {
        await this.initPromise;
        if (!this.storage) return [];
        const target = this.findNodeById(folderId);
        if (!target) return [];

        const files = Object.values(this.storage.files || {}) as any[];
        const items: FolderItem[] = [];
        for (const f of files) {
          if (!sameNode(f.parent, target) || !this.isLiveNode(f)) continue;
          const id = this.getFileNodeId(f);
          if (!id) continue;
          items.push({
            id,
            name: f.name,
            isFolder: !!f.directory,
            modifiedTime: f.timestamp ? new Date(f.timestamp * 1000).toISOString() : undefined
          });
        }
        return items;
      },

      moveItem: async (itemId, newParentId, _oldParentId): Promise<void> => {
        const item = this.findNodeById(itemId);
        const newParent = this.findNodeById(newParentId);
        if (!item) throw new Error(`MEGA dedup: item ${itemId} not found`);
        if (!newParent) throw new Error(`MEGA dedup: parent ${newParentId} not found`);
        const stateSynced = this.waitForNodeEvent(item, 'move');
        await this.raceLogout(item.moveTo(newParent));
        await stateSynced;
      },

      deleteFolder: async (folderId): Promise<boolean> => {
        const folder = this.findNodeById(folderId);
        // Already gone from this tree (another device removed it): nothing
        // left to count as this run's removal.
        if (!folder) return false;
        // The deduplicator judged it empty from THIS tree, which lags other
        // devices' uploads and packets still in flight — and a MEGA folder
        // removal takes its contents with it. Remove only what the server says
        // is empty; otherwise reload, so the next pass moves what this tree missed.
        const remaining = await this.serverFolderContentCount(folderId);
        if (remaining > 0) {
          // Still not empty after a reload and a second merge (another
          // device keeps writing there): give this group up for the run
          // rather than reload the whole tree on each of the deduplicator's
          // passes.
          if (keptOnce.has(folderId)) {
            throw new Error(
              `MEGA dedup: duplicate folder ${folderId} still holds ${remaining} node(s) after a reload; giving up on it this run`
            );
          }
          keptOnce.add(folderId);
          console.warn(
            `[MEGA] duplicate folder ${folderId} kept: server still reports ${remaining} node(s)`
          );
          await this.refreshTree();
          return false;
        }
        // The Rubbish Bin, never a permanent delete, as Drive and Bunko do.
        return this.binEmptyFolder(folder);
      },

      trashFile: async (fileId): Promise<void> => {
        const file = this.findNodeById(fileId);
        if (!file) return;
        await this.moveToRubbishBin(file);
      },

      onRootFolderConfirmed: (folderId): void => {
        const canonical = this.findNodeById(folderId);
        if (canonical) {
          this.mokuroFolder = canonical;
        }
      }
    };
  }
}

export const megaProvider = new MegaProvider();

// Self-register cache when module is loaded
cacheManager.registerCache('mega', megaCache);
