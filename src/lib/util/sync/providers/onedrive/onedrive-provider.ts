import { browser } from '$app/env';
import type {
  ControlFileResult,
  SyncProvider,
  ProviderCredentials,
  ProviderStatus,
  CloudFileMetadata,
  FileStamp,
  LibraryListing,
  ListLibraryOptions,
  PageAccess,
  PageFolder,
  RootListing,
  SeriesListing,
  StorageQuota,
  UploadPayload,
  UploadFileResult
} from '../../provider-interface';
import { ProviderError } from '../../provider-interface';
import { setActiveProviderKey, clearActiveProviderKey } from '../../provider-detection';
import { ONEDRIVE_CONFIG } from './constants';
import { onedriveTokenManager } from './token-manager';
import { cloudTestCredentials } from '../../cloud-test-hooks';
import {
  createFolder,
  deleteItem,
  downloadItemContent,
  getDriveQuota,
  getItemByPath,
  getItemStamp,
  listChildren,
  patchItem,
  type DriveItem
} from './graph-client';
import { oneDriveRevision } from '../../core/providers/onedrive-core';
import { getCloudProviderCore } from '../../core/cloud-provider-core-registry';
import { isSyncableFile } from '../../syncable-file';
import {
  candidateOf,
  evidenceBeside,
  evidenceInside,
  isPageFolderCandidate,
  recogniseFolder,
  storedVerdict,
  volumeNamesOf,
  withoutPageImages,
  type FolderRecognition
} from '../../page-folders';
import { reconnectProvider } from '../../library-access';
import { otherFoldersOf } from '../../core/page-request';
import { needsSignIn, onedrivePages } from './onedrive-pages';
import type { PageFolderRow } from '#lib/types/index.js';
import {
  ControlNodeCache,
  controlReadKey,
  isPathSafeFolderName,
  readControlNodes
} from '../../control-file-read';
import { withCloudBunkoStatus } from '#lib/catalog/cloud-bunko-marker.js';

/** Worth retrying later; a full drive (507) is not, so it is excluded. */
const RETRYABLE_MESSAGE = /network|timed out|\b429\b|\b5(?!07)\d\d\b/i;

/** A folder that may be a page folder, and what the walk finds inside it. */
interface Look {
  item: DriveItem;
  /** What lies beside it; the series folder is read before it is entered. */
  beside: ReturnType<typeof evidenceBeside>;
  stored: PageFolderRow | undefined;
  /** Every file inside, relative to it. */
  inside: string[];
}

/** Moves when a direct child of the folder was added or removed. */
function stampOf(item: DriveItem): string | undefined {
  const { childCount } = (item.folder ?? {}) as { childCount?: number };
  if (item.lastModifiedDateTime === undefined && childCount === undefined) return undefined;
  return `${item.lastModifiedDateTime ?? ''}|${childCount ?? ''}`;
}

function pageFolderOf(item: DriveItem, path: string, empty: boolean): PageFolder {
  const stamp = stampOf(item);
  return {
    provider: 'onedrive',
    folderId: item.id,
    path,
    ...(item.lastModifiedDateTime ? { modifiedTime: item.lastModifiedDateTime } : {}),
    ...(stamp ? { stamp } : {}),
    ...(empty ? { empty: true as const } : {})
  };
}

/** A listed file as the cache holds it; null for one the app does not list. */
function listedFile(item: DriveItem, path: string): CloudFileMetadata | null {
  if (!item.file || !isSyncableFile(path)) return null;
  return {
    provider: 'onedrive',
    fileId: item.id,
    path,
    modifiedTime: item.lastModifiedDateTime ?? new Date().toISOString(),
    size: item.size ?? 0
  };
}

function onDrive(relative: string): string {
  return relative ? `${ONEDRIVE_CONFIG.MOKURO_FOLDER}/${relative}` : ONEDRIVE_CONFIG.MOKURO_FOLDER;
}

const isMissing = (error: unknown) => error instanceof ProviderError && error.code === 'GRAPH_404';

export class OneDriveProvider implements SyncProvider {
  readonly type = 'onedrive' as const;
  readonly name = 'OneDrive';
  readonly supportsWorkerDownload = true;
  readonly supportsWorkerUpload = true;
  readonly uploadConcurrencyLimit = 4;
  readonly downloadConcurrencyLimit = 4;

  private cloudCore = getCloudProviderCore('onedrive');
  /** Control-file bodies by item id + cTag, so an unchanged marker is never re-downloaded. */
  private controlCache = new ControlNodeCache();
  private initPromise: Promise<void>;
  private initError: Error | null = null;

  readonly pages: PageAccess = {
    ...onedrivePages,
    reconnect: () => void reconnectProvider(this)
  };

  constructor() {
    if (browser) {
      this.initPromise = onedriveTokenManager.initialize().catch((error) => {
        // A missing/invalid client id is a deployment misconfiguration, not
        // a "user never connected" state. Track it so getStatus() can say so.
        this.initError = error instanceof Error ? error : new Error(String(error));
        console.warn('OneDrive MSAL init failed:', error);
      });
    } else {
      this.initPromise = Promise.resolve();
    }
  }

  async whenReady(): Promise<void> {
    await this.initPromise;
  }

  isAuthenticated(): boolean {
    return onedriveTokenManager.isAuthenticated();
  }

  getStatus(): ProviderStatus {
    if (this.initError) {
      return {
        isAuthenticated: false,
        hasStoredCredentials: onedriveTokenManager.hasStoredCredentials(),
        needsAttention: false,
        statusMessage: `OneDrive initialization failed: ${this.initError.message}`
      };
    }
    const authenticated = this.isAuthenticated();
    const hasCredentials = onedriveTokenManager.hasStoredCredentials();
    let needsAttention = false;
    onedriveTokenManager.needsAttention.subscribe((value) => {
      needsAttention = value;
    })();
    const name = onedriveTokenManager.getActiveAccountName();
    const statusMessage = authenticated
      ? needsAttention
        ? 'Session expired — re-authentication required'
        : name
          ? `Connected to OneDrive (${name})`
          : 'Connected to OneDrive'
      : hasCredentials
        ? 'Configured (not connected)'
        : 'Not configured';
    const accountId = onedriveTokenManager.getActiveAccountId();
    return withCloudBunkoStatus(this.type, {
      isAuthenticated: authenticated,
      hasStoredCredentials: hasCredentials,
      needsAttention,
      statusMessage,
      accountScope: accountId ? `onedrive:${accountId}` : undefined
    });
  }

  async login(_credentials?: ProviderCredentials): Promise<void> {
    if (!browser) {
      throw new ProviderError('OneDrive only works in browser', 'onedrive', 'BROWSER_ONLY');
    }
    // If the user just returned from a redirect-flow login, MSAL has already
    // populated the account during initialize(). Skip the redirect dance and
    // finalize the connection.
    await onedriveTokenManager.initialize();
    if (onedriveTokenManager.isAuthenticated()) {
      try {
        await this.ensureMokuroFolder();
        setActiveProviderKey('onedrive');
        console.log('✅ OneDrive login completed (post-redirect)');
        return;
      } catch (error) {
        throw new ProviderError(
          `OneDrive login failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
          'onedrive',
          'LOGIN_FAILED',
          true
        );
      }
    }
    // Set the active provider key BEFORE the redirect so on return the
    // provider lazy-loads via the active_cloud_provider key path and
    // initialize() (which calls handleRedirectPromise) runs to complete auth.
    setActiveProviderKey('onedrive');
    try {
      await onedriveTokenManager.login(); // Navigates the window away
    } catch (error) {
      // Roll back the active key if the redirect itself failed
      clearActiveProviderKey();
      throw new ProviderError(
        `OneDrive login failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'onedrive',
        'LOGIN_FAILED',
        true
      );
    }
  }

  async logout(): Promise<void> {
    // Clear the active-provider key BEFORE the token manager's logout —
    // logoutRedirect() navigates the window away and nothing after it runs.
    clearActiveProviderKey();
    this.controlCache.clear();
    this.foldersWithPages.clear();
    console.log('OneDrive logged out');
    await onedriveTokenManager.logout();
  }

  async reauthenticate(): Promise<void> {
    await onedriveTokenManager.reauthenticate();
  }

  // Coalesce concurrent folder creation (MEGA pattern): parallel uploads into
  // a new series must not each POST createFolder — Graph 409s on the losers.
  private mokuroFolderPromise: Promise<string> | null = null;
  private seriesFolderPromises = new Map<string, Promise<string>>();
  /** Folders a page went into. Emptied by any failed upload: the folder may be what failed. */
  private foldersWithPages = new Set<string>();

  /**
   * createFolder uses conflictBehavior 'fail'; if ANOTHER client (worker,
   * second tab) won the race, re-fetch and return the existing folder.
   */
  private async createFolderTolerant(
    token: string,
    parentPath: string,
    name: string
  ): Promise<string> {
    try {
      const created = await createFolder(token, parentPath, name);
      return created.id;
    } catch (error) {
      if (error instanceof ProviderError && error.code === 'GRAPH_409') {
        const fullPath = parentPath ? `${parentPath}/${name}` : name;
        const existing = await getItemByPath(token, fullPath);
        if (existing) return existing.id;
      }
      throw error;
    }
  }

  /** `held`: the token of an operation that has to stay in ONE account. */
  private async ensureMokuroFolder(held?: string): Promise<string> {
    const token = held ?? (await onedriveTokenManager.getAccessToken());
    const existing = await getItemByPath(token, ONEDRIVE_CONFIG.MOKURO_FOLDER);
    if (existing) return existing.id;

    if (this.mokuroFolderPromise) return this.mokuroFolderPromise;
    this.mokuroFolderPromise = (async () => {
      try {
        const id = await this.createFolderTolerant(token, '', ONEDRIVE_CONFIG.MOKURO_FOLDER);
        console.log(`Created ${ONEDRIVE_CONFIG.MOKURO_FOLDER} folder in OneDrive`);
        return id;
      } finally {
        this.mokuroFolderPromise = null;
      }
    })();
    return this.mokuroFolderPromise;
  }

  private async ensureSeriesFolder(seriesTitle: string, held?: string): Promise<string> {
    const token = held ?? (await onedriveTokenManager.getAccessToken());
    const path = `${ONEDRIVE_CONFIG.MOKURO_FOLDER}/${seriesTitle}`;
    const existing = await getItemByPath(token, path);
    if (existing) return existing.id;

    const inFlight = this.seriesFolderPromises.get(seriesTitle);
    if (inFlight) return inFlight;

    const promise = (async () => {
      try {
        await this.ensureMokuroFolder(token);
        // One folder per segment: Graph refuses a `/` in an item name, and
        // reading history lives two levels deep (history/<device>).
        let parent: string = ONEDRIVE_CONFIG.MOKURO_FOLDER;
        let id = '';
        for (const segment of seriesTitle.split('/')) {
          const here = `${parent}/${segment}`;
          const existingSegment = await getItemByPath(token, here);
          id = existingSegment
            ? existingSegment.id
            : await this.createFolderTolerant(token, parent, segment);
          parent = here;
        }
        return id;
      } finally {
        this.seriesFolderPromises.delete(seriesTitle);
      }
    })();
    this.seriesFolderPromises.set(seriesTitle, promise);
    return promise;
  }

  /**
   * Read a control file at the library root (`mokuro-reader/<name>`), or in a
   * series folder (`mokuro-reader/<folder>/<name>`): ONE
   * `GET /me/drive/root:/<path>` per read, each segment encoded on its own.
   * OneDrive names are unique within a folder and case-insensitive, so every
   * spelling of `folder` is the one folder and there is at most one node. Its
   * `cTag` (content tag; falls back to `eTag`) is the version: unchanged means
   * no content download. Never creates anything; a missing file (or folder)
   * is null.
   */
  async readControlFile(
    name: string,
    opts?: { ifNoneMatch?: string; folder?: string }
  ): Promise<ControlFileResult> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'onedrive', 'NOT_AUTHENTICATED', true);
    }
    const folder = opts?.folder;
    const key = controlReadKey(name, folder);
    if (folder !== undefined && !isPathSafeFolderName(folder)) {
      this.controlCache.retain(key, []);
      return null;
    }
    try {
      const token = await onedriveTokenManager.getAccessToken();
      const path =
        folder === undefined
          ? `${ONEDRIVE_CONFIG.MOKURO_FOLDER}/${name}`
          : `${ONEDRIVE_CONFIG.MOKURO_FOLDER}/${folder}/${name}`;
      const item = await getItemByPath(token, path);
      const version = item ? (item.cTag ?? item.eTag) : undefined;
      const listed =
        item && version
          ? [
              {
                id: item.id,
                etag: version,
                ...(item.lastModifiedDateTime ? { modified: item.lastModifiedDateTime } : {})
              }
            ]
          : [];
      return await readControlNodes(
        key,
        listed,
        async (node) => downloadItemContent(await onedriveTokenManager.getAccessToken(), node.id),
        this.controlCache,
        opts?.ifNoneMatch
      );
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      const message = error instanceof Error ? error.message : 'Unknown error';
      // MSAL asks for interaction when the refresh token is gone: that is an
      // auth failure the UI resolves with a reconnect (needsAttention is set
      // by the token manager).
      const isAuth = needsSignIn(error);
      throw new ProviderError(
        `OneDrive control file read failed: ${message}`,
        'onedrive',
        'CONTROL_READ_FAILED',
        isAuth,
        /network|failed to fetch|timed out/i.test(message)
      );
    }
  }

  async listCloudVolumes(): Promise<CloudFileMetadata[]> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'onedrive', 'NOT_AUTHENTICATED', true);
    }
    const token = await onedriveTokenManager.getAccessToken();

    const results: CloudFileMetadata[] = [];

    // If the root mokuro folder doesn't exist yet, there's nothing to list.
    // Probe it once here (getItemByPath cleanly returns null on 404) rather than
    // swallowing 404s inside the recursive walk — a 404 raised while listing a
    // deep subfolder means missing data, not "empty library", and must surface
    // so a later progress sync can't overwrite good data with a truncated set.
    const root = await getItemByPath(token, ONEDRIVE_CONFIG.MOKURO_FOLDER);
    if (!root) {
      console.log('OneDrive mokuro folder does not exist yet; nothing to list');
      return results;
    }

    await this.walkInto(token, '', results);
    console.log(`✅ Listed ${results.length} files from OneDrive`);
    return results;
  }

  async uploadFile(
    path: string,
    blob: UploadPayload,
    _description?: string,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<UploadFileResult> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'onedrive', 'NOT_AUTHENTICATED', true);
    }
    const seriesTitle = path.split('/').slice(0, -1).join('/');
    const filename = path.split('/').pop() ?? path;
    // First, and once: another account may be signed in after the folder's request.
    const credentials = await this.getWorkerUploadCredentials();
    // A volume is hundreds of pages, and its folder is asked for once.
    const isPage = candidateOf(path) !== null;
    if (seriesTitle) {
      if (!isPage || !this.foldersWithPages.has(seriesTitle)) {
        await this.ensureSeriesFolder(seriesTitle, credentials.accessToken);
      }
    } else await this.ensureMokuroFolder(credentials.accessToken);

    const blobToUpload =
      blob instanceof Blob
        ? blob
        : blob instanceof ArrayBuffer
          ? new Blob([blob])
          : new Blob([new Uint8Array(blob).buffer as ArrayBuffer]);
    let uploaded: UploadFileResult;
    try {
      uploaded = await this.cloudCore.uploadFile({
        // onedrive-core prefixes its own mokuro-reader root, so pass just the
        // bare series title here.
        seriesTitle,
        filename,
        blob: blobToUpload,
        credentials,
        onProgress
      });
    } catch (error) {
      this.foldersWithPages.clear();
      // The core throws a full drive as the storage-full error already.
      if (error instanceof ProviderError) throw error;
      const message = error instanceof Error ? error.message : 'Unknown error';
      throw new ProviderError(
        `OneDrive upload failed: ${message}`,
        'onedrive',
        'UPLOAD_FAILED',
        /\b401\b/.test(message),
        RETRYABLE_MESSAGE.test(message)
      );
    }
    if (isPage) this.foldersWithPages.add(seriesTitle);
    console.log(`✅ Uploaded ${path} to OneDrive`);
    return uploaded;
  }

  /** Every syncable file below `start` (relative to the mokuro folder), as listing entries. */
  private walkInto(token: string, start: string, results: CloudFileMetadata[]): Promise<void> {
    return this.walk(token, start, (folder, children) => {
      const subfolders: string[] = [];
      for (const item of children) {
        const path = folder ? `${folder}/${item.name}` : item.name;
        if (item.folder) subfolders.push(path);
        const file = item.folder ? null : listedFile(item, path);
        if (file) results.push(file);
      }
      return subfolders;
    });
  }

  /**
   * Read `start` and every folder `visit` answers with, a few at a time so that
   * a 100-series library does not pay 100 round trips one after another. All
   * paths are relative to the mokuro folder ('' = that folder).
   */
  private async walk(
    token: string,
    start: string,
    visit: (folder: string, children: DriveItem[]) => string[] | Promise<string[]>
  ): Promise<void> {
    const LIST_CONCURRENCY = 6;
    const queue: string[] = [start];
    let active = 0;
    let firstError: unknown = null;

    await new Promise<void>((resolve, reject) => {
      const pump = () => {
        if (firstError) {
          if (active === 0) reject(firstError);
          return;
        }
        while (active < LIST_CONCURRENCY && queue.length > 0) {
          const folder = queue.shift()!;
          active++;
          listChildren(token, onDrive(folder))
            .then((children) => (firstError ? [] : visit(folder, children)))
            .then((subfolders) => {
              queue.push(...subfolders);
            })
            .catch((err) => {
              if (!firstError) firstError = err;
            })
            .finally(() => {
              active--;
              if (firstError) {
                if (active === 0) reject(firstError);
                return;
              }
              if (queue.length > 0) {
                pump();
              } else if (active === 0) {
                resolve();
              }
            });
        }
      };
      pump();
    });
  }

  /** What earlier looks found, for a listing that met a folder in a series folder. */
  private async storedVerdicts() {
    // Imported late: both reach the provider manager and the catalog database.
    const [{ streamScopeOf }, { loadVerdicts, saveVerdicts }] = await Promise.all([
      import('#lib/catalog/stream-scope.js'),
      import('#lib/catalog/page-folder-verdicts.js')
    ]);
    const scope = streamScopeOf(this);
    return {
      rows: await loadVerdicts(scope),
      save: (found: Parameters<typeof saveVerdicts>[1]) => saveVerdicts(scope, found)
    };
  }

  /**
   * The walk of {@link listCloudVolumes} from `start`, without entering a
   * folder known to be a page folder: its `.mokuro` is beside it and no archive,
   * or an earlier look said so and its stamp stands. A folder once found to hold
   * archives is entered whatever its stamp: it is listed on every listing
   * anyway, and what is inside then tells what it is now.
   */
  private async listTree(
    token: string,
    start: string,
    {
      lookAgain = false,
      startItem,
      absent
    }: {
      lookAgain?: boolean;
      /** `start` itself, when it may be a page folder. */
      startItem?: DriveItem;
      /** The answer when `start` is not there; a folder gone below it still rejects. */
      absent?: SeriesListing;
    } = {}
  ): Promise<SeriesListing> {
    const files: CloudFileMetadata[] = [];
    const seen: string[] = [];
    const pageFolders: PageFolder[] = [];
    const looks = new Map<string, Look>();
    let stored: ReturnType<OneDriveProvider['storedVerdicts']> | undefined;
    let started = false;

    if (startItem && isPageFolderCandidate(start)) {
      const beside = evidenceBeside(startItem.name, volumeNamesOf([]));
      looks.set(start, { item: startItem, beside, stored: undefined, inside: [] });
    }

    const walked = this.walk(token, start, async (folder, children) => {
      started = true;
      const enter: string[] = [];
      const candidates: [string, DriveItem][] = [];
      for (const item of children) {
        const path = folder ? `${folder}/${item.name}` : item.name;
        if (item.folder) {
          if (isPageFolderCandidate(path)) candidates.push([path, item]);
          else enter.push(path);
          continue;
        }
        if (!item.file) continue;
        seen.push(path);
        const candidate = candidateOf(path);
        if (candidate) looks.get(candidate)?.inside.push(path.slice(candidate.length + 1));
        const file = listedFile(item, path);
        if (file) files.push(file);
      }
      if (candidates.length === 0) return enter;

      const { rows } = await (stored ??= this.storedVerdicts());
      const names = volumeNamesOf(children.filter((item) => item.file).map((item) => item.name));
      for (const [path, item] of candidates) {
        const row = rows.get(path);
        const beside = evidenceBeside(item.name, names);
        const verdict = storedVerdict(row, stampOf(item), lookAgain);
        if (
          row?.verdict !== 'nested' &&
          recogniseFolder({ ...beside, stored: verdict }) === 'pages'
        ) {
          pageFolders.push(pageFolderOf(item, path, false));
          continue;
        }
        looks.set(path, { item, beside, stored: row, inside: [] });
        enter.push(path);
      }
      return enter;
    });
    try {
      await walked;
    } catch (error) {
      if (absent && !started && isMissing(error)) return absent;
      throw error;
    }

    const recognised = new Map<string, FolderRecognition>();
    const found: { path: string; stamp?: string; verdict: 'pages' | 'nested' }[] = [];
    for (const [path, { item, beside, stored: row, inside }] of looks) {
      const evidence = evidenceInside(inside);
      const verdict = recogniseFolder({ ...beside, ...evidence });
      recognised.set(path, verdict);
      if (verdict === 'pages') pageFolders.push(pageFolderOf(item, path, !evidence.imageInside));
      const stamp = stampOf(item);
      const known = row?.verdict === verdict && row.stamp === stamp;
      if (known || stamp === undefined) continue;
      // A folder seen without a page is never stored as one, `.mokuro` or not.
      if (verdict === 'nested' || (verdict === 'pages' && evidence.imageInside)) {
        found.push({ path, stamp, verdict });
      }
    }
    if (found.length > 0) await (await (stored ??= this.storedVerdicts())).save(found);

    return {
      files: withoutPageImages(files, new Set(pageFolders.map((folder) => folder.path))),
      pageFolders,
      otherFolders: otherFoldersOf(start, seen, (path) => recognised.get(path))
    };
  }

  async listLibrary(opts?: ListLibraryOptions): Promise<LibraryListing> {
    const token = await this.signedInToken();
    // As in listCloudVolumes: only THIS 404 means "no library yet".
    const root = await getItemByPath(token, ONEDRIVE_CONFIG.MOKURO_FOLDER);
    if (!root) return { files: [], pageFolders: [] };
    const { files, pageFolders } = await this.listTree(token, '', opts);
    console.log(
      `✅ Listed ${files.length} files and ${pageFolders.length} page folders from OneDrive`
    );
    return { files, pageFolders };
  }

  /** One request, plus one per subfolder that is no known page folder. */
  async listSeriesFolder(series: string): Promise<SeriesListing> {
    const token = await this.signedInToken();
    const nothing: SeriesListing = { files: [], pageFolders: [], otherFolders: [] };
    // A title with a `/` is folders inside folders here, so it may name what
    // is a volume of another series: that has to be recognised as one.
    const startItem = series.includes('/')
      ? await getItemByPath(token, onDrive(series))
      : undefined;
    if (startItem === null) return nothing;
    return this.listTree(token, series, { startItem, absent: nothing });
  }

  async listRoot(): Promise<RootListing> {
    const token = await this.signedInToken();
    let children: DriveItem[];
    try {
      children = await listChildren(token, ONEDRIVE_CONFIG.MOKURO_FOLDER);
    } catch (error) {
      if (isMissing(error)) return { files: [], folders: [] };
      throw error;
    }
    return {
      files: children.flatMap((item) => (item.folder ? [] : (listedFile(item, item.name) ?? []))),
      folders: children.filter((item) => item.folder).map((item) => item.name)
    };
  }

  private async signedInToken(): Promise<string> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'onedrive', 'NOT_AUTHENTICATED', true);
    }
    return onedriveTokenManager.getAccessToken();
  }

  /** The quick tier's listing of one subtree — the listing's own walk, from there. */
  async listFolder(folder: string): Promise<CloudFileMetadata[]> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'onedrive', 'NOT_AUTHENTICATED', true);
    }
    const token = await onedriveTokenManager.getAccessToken();
    const start = folder.replace(/^\/+|\/+$/g, '');
    const root = await getItemByPath(token, onDrive(start));
    if (!root?.folder) return [];
    const results: CloudFileMetadata[] = [];
    await this.walkInto(token, start, results);
    return results;
  }

  /** The cold probe's read: the item by path, then its content — no walk. */
  async readRootFileCopies(name: string): Promise<Blob[]> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'onedrive', 'NOT_AUTHENTICATED', true);
    }
    const token = await onedriveTokenManager.getAccessToken();
    const item = await getItemByPath(token, `${ONEDRIVE_CONFIG.MOKURO_FOLDER}/${name}`);
    if (!item || !item.file) return [];
    return [
      await this.downloadFile({
        provider: 'onedrive',
        fileId: item.id,
        path: name,
        modifiedTime: item.lastModifiedDateTime ?? '',
        size: item.size ?? 0
      })
    ];
  }

  /**
   * `SyncProvider.statFile`: the item by id, `$select`ed to its stamp. The
   * revision is `cTag` (content only), else `eTag`.
   */
  async statFile(file: CloudFileMetadata): Promise<FileStamp | null> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'onedrive', 'NOT_AUTHENTICATED', true);
    }
    const token = await onedriveTokenManager.getAccessToken();
    const item = await getItemStamp(token, file.fileId);
    if (!item || item.folder) return null;
    const revision = oneDriveRevision(item);
    return {
      size: item.size ?? 0,
      modifiedTime: item.lastModifiedDateTime ?? '',
      ...(revision ? { revision } : {})
    };
  }

  async downloadFile(
    file: CloudFileMetadata,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<Blob> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'onedrive', 'NOT_AUTHENTICATED', true);
    }
    const credentials = await this.getWorkerDownloadCredentials(file.fileId);
    let buffer: ArrayBuffer;
    try {
      buffer = await this.cloudCore.downloadFile({
        fileId: file.fileId,
        credentials,
        onProgress: onProgress || (() => {})
      });
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      const message = error instanceof Error ? error.message : 'Unknown error';
      throw new ProviderError(
        `OneDrive download failed: ${message}`,
        'onedrive',
        'DOWNLOAD_FAILED',
        /\b401\b/.test(message),
        RETRYABLE_MESSAGE.test(message)
      );
    }
    return new Blob([buffer], { type: 'application/zip' });
  }

  async deleteFile(file: CloudFileMetadata): Promise<void> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'onedrive', 'NOT_AUTHENTICATED', true);
    }
    const token = await onedriveTokenManager.getAccessToken();
    await deleteItem(token, file.fileId);
    console.log(`✅ Deleted ${file.path} from OneDrive`);
  }

  async renameFile(file: CloudFileMetadata, newPath: string): Promise<CloudFileMetadata> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'onedrive', 'NOT_AUTHENTICATED', true);
    }
    const normalizedNew = newPath.replace(/^\/+|\/+$/g, '');
    if (file.path === normalizedNew) return file;

    const token = await onedriveTokenManager.getAccessToken();
    const newFilename = normalizedNew.split('/').pop() ?? normalizedNew;
    const newParent = normalizedNew.split('/').slice(0, -1).join('/');
    const destFolderPath = newParent
      ? `${ONEDRIVE_CONFIG.MOKURO_FOLDER}/${newParent}`
      : ONEDRIVE_CONFIG.MOKURO_FOLDER;

    if (newParent) {
      await this.ensureSeriesFolder(newParent);
    } else {
      await this.ensureMokuroFolder();
    }

    const destParentItem = await getItemByPath(token, destFolderPath);
    if (!destParentItem) {
      throw new ProviderError(
        `Destination folder '${destFolderPath}' could not be resolved`,
        'onedrive',
        'NOT_FOUND'
      );
    }

    const updated = await patchItem(token, file.fileId, {
      name: newFilename,
      parentReference: { id: destParentItem.id }
    });

    return {
      provider: 'onedrive',
      fileId: updated.id,
      path: normalizedNew,
      modifiedTime: updated.lastModifiedDateTime ?? new Date().toISOString(),
      size: updated.size ?? file.size
    };
  }

  async renameFolder(oldPath: string, newPath: string): Promise<CloudFileMetadata[]> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'onedrive', 'NOT_AUTHENTICATED', true);
    }
    const normalizedOld = oldPath.replace(/^\/+|\/+$/g, '');
    const normalizedNew = newPath.replace(/^\/+|\/+$/g, '');
    if (normalizedOld === normalizedNew) {
      return (await this.listCloudVolumes()).filter((f) => f.path.startsWith(`${normalizedOld}/`));
    }

    const token = await onedriveTokenManager.getAccessToken();
    const sourcePath = `${ONEDRIVE_CONFIG.MOKURO_FOLDER}/${normalizedOld}`;
    const sourceItem = await getItemByPath(token, sourcePath);
    if (!sourceItem) {
      throw new ProviderError(
        `Source folder '${normalizedOld}' not found`,
        'onedrive',
        'NOT_FOUND'
      );
    }

    const newParent = normalizedNew.split('/').slice(0, -1).join('/');
    const newName = normalizedNew.split('/').pop() ?? normalizedNew;
    const destParentPath = newParent
      ? `${ONEDRIVE_CONFIG.MOKURO_FOLDER}/${newParent}`
      : ONEDRIVE_CONFIG.MOKURO_FOLDER;
    if (newParent) await this.ensureSeriesFolder(newParent);
    const destParentItem = await getItemByPath(token, destParentPath);
    if (!destParentItem) {
      throw new ProviderError(
        `Destination parent '${destParentPath}' could not be resolved`,
        'onedrive',
        'NOT_FOUND'
      );
    }

    await patchItem(token, sourceItem.id, {
      name: newName,
      parentReference: { id: destParentItem.id }
    });

    const all = await this.listCloudVolumes();
    return all.filter((f) => f.path.startsWith(`${normalizedNew}/`));
  }

  async deleteSeriesFolder(seriesTitle: string): Promise<void> {
    if (!this.isAuthenticated()) {
      throw new ProviderError('Not authenticated', 'onedrive', 'NOT_AUTHENTICATED', true);
    }
    const normalized = seriesTitle.replace(/^\/+|\/+$/g, '');
    if (!normalized) return;
    const token = await onedriveTokenManager.getAccessToken();
    const path = `${ONEDRIVE_CONFIG.MOKURO_FOLDER}/${normalized}`;
    const item = await getItemByPath(token, path);
    if (!item) return;
    await deleteItem(token, item.id);
    console.log(`✅ Deleted series folder '${seriesTitle}' from OneDrive`);
  }

  /**
   * Remove a series directory only if the SERVER confirms it is empty — never
   * a blind recursive delete (Graph folder deletion is recursive). Best-effort:
   * an orphaned empty directory is harmless.
   */
  async removeDirectoryIfEmpty(relativePath: string): Promise<void> {
    if (!this.isAuthenticated()) return;
    const normalized = relativePath.replace(/^\/+|\/+$/g, '');
    if (!normalized) return;
    try {
      const token = await onedriveTokenManager.getAccessToken();
      const path = `${ONEDRIVE_CONFIG.MOKURO_FOLDER}/${normalized}`;
      const item = await getItemByPath(token, path);
      if (!item || !item.folder) return;
      const children = await listChildren(token, path);
      if (children.length > 0) return;
      await deleteItem(token, item.id);
      console.log(`✅ Pruned empty series folder '${normalized}' from OneDrive`);
    } catch (error) {
      console.warn(`Could not prune OneDrive folder '${normalized}':`, error);
    }
  }

  async getStorageQuota(): Promise<StorageQuota> {
    if (!this.isAuthenticated()) {
      return { used: 0, total: null, available: null };
    }
    const token = await onedriveTokenManager.getAccessToken();
    const quota = await getDriveQuota(token);
    return {
      used: quota.used,
      total: quota.total || null,
      available: quota.remaining ?? null
    };
  }

  /**
   * Called by backup-queue before worker upload starts. We ensure the
   * destination series folder exists so the worker's createUploadSession
   * call doesn't 404 on a missing parent.
   */
  async prepareUploadTarget(seriesTitle: string): Promise<void> {
    if (!this.isAuthenticated()) return;
    if (seriesTitle) {
      await this.ensureSeriesFolder(seriesTitle);
    } else {
      await this.ensureMokuroFolder();
    }
  }

  async getWorkerUploadCredentials(): Promise<Record<string, any>> {
    const accessToken = await onedriveTokenManager.getAccessToken();
    return { accessToken, ...(__MOKURO_TEST_HOOKS__ ? cloudTestCredentials() : {}) };
  }

  async getWorkerDownloadCredentials(_fileId: string): Promise<Record<string, any>> {
    const accessToken = await onedriveTokenManager.getAccessToken();
    return { accessToken, ...(__MOKURO_TEST_HOOKS__ ? cloudTestCredentials() : {}) };
  }
}

export const onedriveProvider = new OneDriveProvider();

// Self-register cache when module is loaded (same pattern as other providers)
import { cacheManager } from '../../cache-manager';
import { onedriveCache } from './onedrive-cache';
cacheManager.registerCache('onedrive', onedriveCache);
