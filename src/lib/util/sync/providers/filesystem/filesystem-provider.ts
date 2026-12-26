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
  PageAccess,
  PageAccessFailure,
  PageFile,
  PageFolder,
  RootListing,
  SeriesListing
} from '../../provider-interface';
import { PageAccessError, ProviderError } from '../../provider-interface';
import { PAGE_CONCURRENCY, reconnectProvider } from '../../library-access';
import {
  candidateOf,
  evidenceInside,
  isPagePath,
  pagesOf,
  recogniseTree,
  withoutPageImages
} from '../../page-folders';
import { abortable, otherFoldersOf, throwIfAborted } from '../../core/page-request';
import {
  ControlNodeCache,
  controlReadKey,
  isPathSafeFolderName,
  readControlNodes
} from '../../control-file-read';
import { foldFolderName } from '../../syncable-file';
import { clearCloudBunkoMarkers, withCloudBunkoStatus } from '#lib/catalog/cloud-bunko-marker.js';
import { folderTestHandle } from '../../cloud-test-hooks';
import {
  setActiveProviderKey,
  clearActiveProviderKey,
  getActiveProviderKey
} from '../../provider-detection';
import { isFilesystemProviderSupported } from './feature-detect';
import { FolderCalls, ROOT_PATIENCE_MS, worksCallsOffOneByOne } from './folder-calls';
import { saveRoot, loadRoot, clearRoot, type StoredRoot } from './handle-store';
import { splitPathSegments, isSyncableFile, getBasename, getParentPath } from './filesystem-paths';
import { KeptHandles } from './kept-handles';

/** What somebody waits for. `listLibrary` alone is background work, call by call (`FolderCalls`). */
const URGENT = [
  'listSeriesFolder',
  'listRoot',
  'listFolder',
  'uploadFile',
  'downloadFile',
  'statFile',
  'readRootFileCopies',
  'readControlFile',
  'deleteFile',
  'renameFile',
  'renameFolder',
  'deleteSeriesFolder',
  'removeDirectoryIfEmpty'
] as const satisfies (keyof SyncProvider)[];

/** Runs one call to the folder, now or when it is that call's turn. */
type Turn = <T>(call: () => Promise<T>, patienceMs?: number) => Promise<T>;
const atOnce: Turn = (call) => call();

/** Every file and folder below a directory: names only, nothing opened. */
interface FolderTree {
  files: { path: string; fileHandle: FileSystemFileHandle }[];
  folders: string[];
}

interface ReadOptions {
  turn?: Turn;
  /**
   * Told of what is not there any more when it is read; it is left out then. Without this it
   * is an error. So is a folder to start from that is missing, always.
   */
  onGone?: (path: string) => void;
}

export class FilesystemProvider implements SyncProvider {
  readonly type = 'filesystem' as const;
  readonly name = 'Local Folder';
  readonly supportsWorkerDownload = false;
  readonly supportsWorkerUpload = false;
  readonly uploadConcurrencyLimit = 4;
  readonly downloadConcurrencyLimit = 4;

  private rootHandle: FileSystemDirectoryHandle | null = null;
  /** As it was loaded or picked in this tab: another tab may have stored another folder since. */
  private rootId: string | null = null;
  private hasStoredHandle = false;
  private folderName: string | undefined;
  /** Until the folder in use is restored nobody knows whether it needs a reconnect. */
  private restoring = false;
  private initPromise: Promise<void>;
  private controlCache = new ControlNodeCache();
  /**
   * By the root they were found below. Every sign-in and every change of the folder brings
   * another root handle, so nothing of the one before can answer for it.
   */
  private readonly kept = new WeakMap<FileSystemDirectoryHandle, KeptHandles>();
  private readonly oneByOne = worksCallsOffOneByOne();
  readonly findsExactNames = this.oneByOne;
  private calls = new FolderCalls();

  readonly pages: PageAccess = {
    concurrency: this.oneByOne ? 1 : PAGE_CONCURRENCY.filesystem,
    oneByOne: this.oneByOne,
    listPages: (folder, opts) =>
      this.calls[opts?.namesOnly ? 'names' : 'urgent'](() => this.listPages(folder, opts)),
    readPage: (folder, page, opts) => this.calls.page(() => this.readPage(folder, page, opts)),
    reconnect: () => reconnectProvider(this)
  };

  constructor() {
    // Each as a whole: nothing of the listing comes between two of its steps.
    for (const name of URGENT) {
      const work = this[name] as (...args: unknown[]) => Promise<unknown>;
      const urgently = (...args: unknown[]) => this.calls.urgent(() => work.apply(this, args));
      Object.assign(this, { [name]: urgently });
    }
    if (browser && isFilesystemProviderSupported()) {
      this.restoring = getActiveProviderKey() === this.type;
      this.initPromise = this.restoreHandle().finally(() => (this.restoring = false));
    } else {
      this.initPromise = Promise.resolve();
    }
  }

  async whenReady(): Promise<void> {
    await this.initPromise;
  }

  isAuthenticated(): boolean {
    return this.rootHandle !== null;
  }

  libraryId(): string | null {
    return this.hasStoredHandle ? this.rootId : null;
  }

  /** For what nobody waits for. Where calls run side by side they do not stand in anybody's way. */
  private background(): Turn {
    const { calls } = this;
    return this.oneByOne ? (...call) => calls.background(...call) : atOnce;
  }

  whenIdle(): Promise<void> {
    return this.background()(async () => {});
  }

  getStatus(): ProviderStatus {
    return withCloudBunkoStatus(this.type, {
      isAuthenticated: this.isAuthenticated(),
      hasStoredCredentials: this.hasStoredHandle || this.restoring,
      needsAttention: this.hasStoredHandle && !this.restoring && !this.isAuthenticated(),
      // Stated rather than omitted: the `series.json` / `catalog.json` writers
      // gate on both, and an absent flag would pass those gates by accident
      // instead of by decision. A connected folder is writable by construction
      // — the picker asks for `readwrite` and `restoreHandle` only adopts a
      // stored handle whose `readwrite` permission is already granted. This
      // client compiles the metadata files itself, unless a cloud-direct Bunko
      // holds the folder's lease: then `withCloudBunkoStatus` turns
      // `serverCompilesMetadata` on from its fresh marker, as on Drive.
      isReadOnly: false,
      serverCompilesMetadata: false,
      statusMessage: this.isAuthenticated()
        ? `Connected to folder "${this.rootHandle?.name ?? ''}"`
        : this.hasStoredHandle
          ? 'Folder permission needs to be reconnected'
          : 'Not configured',
      // Two folders can share this name, unlike `libraryId`. But personal
      // layers and covers are stored under it by released versions.
      accountScope: this.rootHandle?.name ? `filesystem:${this.rootHandle.name}` : undefined,
      folderName: this.hasStoredHandle ? this.folderName : undefined
    });
  }

  async login(_credentials?: ProviderCredentials): Promise<void> {
    if (!browser || !isFilesystemProviderSupported()) {
      throw new ProviderError(
        'File System Access API is not available in this browser',
        'filesystem',
        'UNSUPPORTED'
      );
    }

    // A test build may be handed the folder instead (the interop rig, which
    // cannot answer the picker); never in a production build.
    const given = folderTestHandle();
    let handle: FileSystemDirectoryHandle;
    if (given) {
      handle = given;
    } else {
      try {
        // @ts-expect-error — File System Access API is Chromium-only, no lib.dom typing in all TS targets
        handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      } catch (error) {
        // User cancelled the picker or permission dismissed
        const message = error instanceof Error ? error.message : 'Folder selection cancelled';
        throw new ProviderError(message, 'filesystem', 'PICKER_CANCELLED');
      }
    }

    // @ts-expect-error — requestPermission is Chromium-only, not in all TS lib.dom targets
    const permission = await handle.requestPermission({ mode: 'readwrite' });
    if (permission !== 'granted') {
      throw new ProviderError(
        'Read-write permission was not granted for the selected folder',
        'filesystem',
        'PERMISSION_DENIED'
      );
    }

    const id = await this.idOf(handle);
    this.useRoot({ handle, id });
    // What hangs in the folder before holds up nothing in this one.
    this.calls = new FolderCalls();
    this.hasStoredHandle = true;
    try {
      await saveRoot({ handle, id });
    } catch (error) {
      // Without space for it the folder can still be read until the next start.
      console.warn('The Local Folder could not be stored:', error);
    }
    setActiveProviderKey('filesystem');
    console.log(`✅ Filesystem provider connected to folder "${handle.name}"`);
  }

  async logout(): Promise<void> {
    this.rootHandle = null;
    this.calls = new FolderCalls();
    this.hasStoredHandle = false;
    this.forgetControlFiles();
    await clearRoot();
    clearActiveProviderKey();
    console.log('Filesystem provider logged out');
  }

  /**
   * Re-attempt to acquire read-write permission on the previously stored handle.
   * Must be called from a user-gesture event handler (button click).
   * Returns true on success, false if the user denied or the handle is invalid.
   */
  async reauthenticate(): Promise<void> {
    if (!this.hasStoredHandle) {
      throw new ProviderError('No stored folder to reconnect', 'filesystem', 'NOT_CONFIGURED');
    }
    const stored = await loadRoot();
    if (!stored) {
      this.hasStoredHandle = false;
      throw new ProviderError('Stored folder reference is missing', 'filesystem', 'NOT_CONFIGURED');
    }
    let permission: string;
    try {
      // @ts-expect-error — requestPermission is Chromium-only, not in all TS lib.dom targets
      permission = await stored.handle.requestPermission({ mode: 'readwrite' });
    } catch (error) {
      // Handle is dead (folder deleted/moved) — clear it so login() offers a fresh picker.
      console.warn('Stored filesystem handle is unusable; clearing:', error);
      this.hasStoredHandle = false;
      await clearRoot().catch(() => {});
      clearActiveProviderKey();
      throw new ProviderError(
        'The previously chosen folder no longer exists — choose a folder again',
        'filesystem',
        'NOT_CONFIGURED'
      );
    }
    if (permission !== 'granted') {
      // Keep the stored handle — user may grant on a later attempt
      throw new ProviderError('Permission was not granted', 'filesystem', 'PERMISSION_DENIED');
    }
    this.useRoot(stored);
    setActiveProviderKey('filesystem');
    console.log(`✅ Filesystem provider reconnected to folder "${stored.handle.name}"`);
  }

  private async restoreHandle(): Promise<void> {
    let root: StoredRoot | null = null;
    try {
      root = await loadRoot();
    } catch (error) {
      // IndexedDB read failed (transient) — keep config; a reload can retry.
      console.warn('Failed to load stored filesystem handle:', error);
      return;
    }
    if (!root) return;
    const { handle: stored, id } = root;
    this.hasStoredHandle = true;
    this.rootId = id;
    this.folderName = stored.name;
    try {
      // @ts-expect-error — queryPermission is Chromium-only, not in all TS lib.dom targets
      const permission = await stored.queryPermission({ mode: 'readwrite' });
      if (permission === 'granted') {
        this.rootHandle = stored;
        console.log(`✅ Filesystem provider restored folder "${stored.name}"`);
      } else if (permission === 'denied') {
        // Clear on outright denial
        this.hasStoredHandle = false;
        await clearRoot();
        clearActiveProviderKey();
      }
      // 'prompt' → leave rootHandle null; UI will show "Reconnect"
    } catch (error) {
      // queryPermission threw: the handle itself is dead (folder deleted or
      // moved). Clear it so the user gets a fresh picker instead of a
      // Reconnect button that can never succeed.
      console.warn('Stored filesystem handle is unusable; clearing:', error);
      this.hasStoredHandle = false;
      await clearRoot().catch(() => {});
      clearActiveProviderKey();
    }
  }

  /** The id `handle` has when it is the folder in use, or the stored one; else a new one. */
  private async idOf(handle: FileSystemDirectoryHandle): Promise<string> {
    const inUse = this.rootHandle && this.rootId && { handle: this.rootHandle, id: this.rootId };
    for (const known of [inUse, await loadRoot().catch(() => null)]) {
      // It throws for a dead handle: whatever that one was, it is not this folder.
      if (known && (await known.handle.isSameEntry(handle).catch(() => false))) return known.id;
    }
    return crypto.randomUUID();
  }

  private useRoot({ handle, id }: StoredRoot): void {
    // A different folder is a different library: what was read of the old
    // one's Bunko marker must not speak for the new one, nor may its listing.
    if (id !== this.rootId) {
      this.forgetControlFiles();
      cacheManager.forgetLibrary(this.type);
    }
    this.rootHandle = handle;
    this.rootId = id;
    this.folderName = handle.name;
  }

  /** Forget the folder's control files: the cached bodies and its Bunko marker. */
  private forgetControlFiles(): void {
    this.controlCache.clear();
    clearCloudBunkoMarkers(this.type);
  }

  private requireRoot(): FileSystemDirectoryHandle {
    if (!this.rootHandle) {
      throw new ProviderError(
        'Filesystem provider is not connected',
        'filesystem',
        'NOT_AUTHENTICATED',
        true
      );
    }
    return this.rootHandle;
  }

  /** Refresh provider-manager status after an in-provider state change
   *  (dynamic import avoids a circular dependency — same as WebDAV). */
  private notifyStatusChanged(): void {
    import('../../provider-manager').then(({ providerManager }) => {
      providerManager.updateStatus();
    });
  }

  /**
   * Convert raw File System Access API failures into typed ProviderErrors.
   * NOT_FOUND code + "not found" message are load-bearing: unified-cloud-manager
   * keys idempotent deletes off the code, and unified-sync-service sniffs the
   * message for missing-file-is-fine paths. Matches on error.name (not
   * instanceof DOMException) so cross-realm exceptions classify too.
   */
  private toProviderError(error: unknown, operation: string, path: string): ProviderError {
    if (error instanceof ProviderError) return error;
    const name = error instanceof Error ? error.name : '';
    if (name === 'NotFoundError') {
      return new ProviderError(
        `${operation} failed: '${path}' not found`,
        'filesystem',
        'NOT_FOUND'
      );
    }
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      // Permission revoked mid-session — flip to needs-reconnect so the UI
      // stops pretending we're connected.
      this.rootHandle = null;
      this.notifyStatusChanged();
      return new ProviderError(
        `${operation} failed: folder permission was revoked`,
        'filesystem',
        'PERMISSION_REVOKED',
        true
      );
    }
    const message = error instanceof Error ? error.message : 'Unknown error';
    return new ProviderError(`${operation} failed: ${message}`, 'filesystem', 'OPERATION_FAILED');
  }

  private keptHandles(): KeptHandles {
    const root = this.requireRoot();
    let kept = this.kept.get(root);
    if (!kept) this.kept.set(root, (kept = new KeptHandles(root)));
    return kept;
  }

  /** What is at `path` was changed here. */
  private forgetHandles(path: string, root = this.rootHandle): void {
    if (root) this.kept.get(root)?.forget(path);
  }

  /**
   * `work` with what is kept of the way to `path`. When that fails, another program may have
   * moved or deleted something: then once more, looked up from the root, and that answer counts.
   */
  private async viaKept<T>(path: string, work: (kept: KeptHandles) => Promise<T>): Promise<T> {
    const kept = this.keptHandles();
    const mayBeStale = kept.leadsTo(path);
    try {
      return await work(kept);
    } catch (error) {
      if (!mayBeStale || error instanceof PageAccessError || isRefusedOrAborted(error)) throw error;
      kept.forgetWayTo(path);
      return work(kept);
    }
  }

  /** `root`: of a run of several steps, for another folder can be picked between two of them. */
  private async resolveDirectoryHandle(
    relativePath: string,
    options: { create: boolean; root?: FileSystemDirectoryHandle }
  ): Promise<FileSystemDirectoryHandle> {
    const segments = splitPathSegments(relativePath);
    let handle: FileSystemDirectoryHandle = options.root ?? this.requireRoot();
    for (const segment of segments) {
      handle = await handle.getDirectoryHandle(segment, { create: options.create });
    }
    return handle;
  }

  private async resolveFileHandle(
    relativePath: string,
    options: { create: boolean; root?: FileSystemDirectoryHandle }
  ): Promise<FileSystemFileHandle> {
    const parentPath = getParentPath(relativePath);
    const filename = getBasename(relativePath);
    if (!filename) {
      throw new ProviderError(`Invalid file path '${relativePath}'`, 'filesystem', 'INVALID_PATH');
    }
    const parent = await this.resolveDirectoryHandle(parentPath, options);
    return parent.getFileHandle(filename, { create: options.create });
  }

  /** The listed files below `startDir`; paths start with `startPrefix`. */
  private async listDirectoryTree(
    startDir: FileSystemDirectoryHandle,
    startPrefix: string
  ): Promise<CloudFileMetadata[]> {
    const { files } = await this.readTree(startDir, startPrefix, { wanted: isSyncableFile });
    return this.describeFiles(files);
  }

  /**
   * The listed files below the folder of exactly this spelling. A lookup by name cannot find
   * it: a case-insensitive disk answers it for any spelling.
   */
  private async listExactly(
    root: FileSystemDirectoryHandle,
    folder: string
  ): Promise<CloudFileMetadata[]> {
    let dir = root;
    for (const segment of folder.split('/')) {
      let found: FileSystemDirectoryHandle | undefined;
      for await (const entry of dir.values()) {
        if (entry.name !== segment || entry.kind !== 'directory') continue;
        found = entry as FileSystemDirectoryHandle;
        break;
      }
      if (!found) return [];
      dir = found;
    }
    return this.listDirectoryTree(dir, folder);
  }

  /** `wanted`: which files to keep a handle of. `onEntry`: told of everything that is found. */
  private async readTree(
    startDir: FileSystemDirectoryHandle,
    startPrefix: string,
    {
      wanted = () => true,
      onEntry,
      turn = atOnce,
      onGone
    }: ReadOptions & {
      wanted?: (path: string) => boolean;
      onEntry?: (path: string, entry: FileSystemHandle) => void;
    } = {}
  ): Promise<FolderTree> {
    const tree: FolderTree = { files: [], folders: startPrefix ? [startPrefix] : [] };
    const dirQueue: Array<{ dir: FileSystemDirectoryHandle; prefix: string }> = [
      { dir: startDir, prefix: startPrefix }
    ];
    const DIR_CONCURRENCY = 8;
    let activeDirs = 0;
    let dirError: unknown = null;
    const gone: string[] = [];

    await new Promise<void>((resolve, reject) => {
      const pump = () => {
        if (dirError) {
          if (activeDirs === 0) reject(dirError);
          return;
        }
        while (activeDirs < DIR_CONCURRENCY && dirQueue.length > 0) {
          const { dir, prefix } = dirQueue.shift()!;
          activeDirs++;
          const read = async () => {
            for await (const entry of dir.values()) {
              const entryPath = prefix ? `${prefix}/${entry.name}` : entry.name;
              onEntry?.(entryPath, entry);
              if (entry.kind === 'directory') {
                tree.folders.push(entryPath);
                dirQueue.push({ dir: entry as FileSystemDirectoryHandle, prefix: entryPath });
              } else if (entry.kind === 'file' && wanted(entryPath)) {
                tree.files.push({ path: entryPath, fileHandle: entry as FileSystemFileHandle });
              }
            }
          };
          turn(read, prefix ? undefined : ROOT_PATIENCE_MS)
            .catch((err) => {
              if (onGone && dir !== startDir && isNotFound(err)) gone.push(prefix);
              else if (!dirError) dirError = err;
            })
            .finally(() => {
              activeDirs--;
              if (dirError) {
                if (activeDirs === 0) reject(dirError);
                return;
              }
              if (dirQueue.length > 0) {
                pump();
              } else if (activeDirs === 0) {
                resolve();
              }
            });
        }
      };
      pump();
    });
    if (gone.length === 0) return tree;
    gone.forEach((folder) => onGone?.(folder));
    const isLeft = (path: string) =>
      !gone.some((folder) => path === folder || path.startsWith(`${folder}/`));
    return {
      files: tree.files.filter(({ path }) => isLeft(path)),
      folders: tree.folders.filter(isLeft)
    };
  }

  /** A `getFile()` for each, a few at a time instead of one round trip after another. */
  private async describeFiles(
    files: FolderTree['files'],
    { turn = atOnce, onGone }: ReadOptions = {}
  ): Promise<CloudFileMetadata[]> {
    const described = await inParallel(files, async ({ path, fileHandle }) => {
      let file: File;
      try {
        file = await turn(() => fileHandle.getFile());
      } catch (error) {
        if (!onGone || !isNotFound(error)) throw error;
        onGone(path);
        return [];
      }
      const modifiedTime = new Date(file.lastModified).toISOString();
      return [{ provider: this.type, fileId: path, path, modifiedTime, size: file.size }];
    });
    return described.flat();
  }

  async listCloudVolumes(): Promise<CloudFileMetadata[]> {
    try {
      const root = this.requireRoot();
      const results = await this.listDirectoryTree(root, '');
      console.log(`✅ Listed ${results.length} files from filesystem provider`);
      return results;
    } catch (error) {
      throw this.toProviderError(error, 'List', '');
    }
  }

  /**
   * Reads every name on every listing and stores no verdict: a folder tells no date that
   * would show that one is old. Files are opened for their size and date, so the pages of
   * page folders are not. It takes long enough for another program to delete something meanwhile.
   */
  async listLibrary(): Promise<LibraryListing> {
    try {
      const kept = this.keptHandles();
      const keep = (path: string, entry: FileSystemHandle) => {
        if (entry.kind !== 'directory' || path.split('/').length > 2) return;
        kept.keepFolder(path, entry as FileSystemDirectoryHandle);
      };
      const root = this.requireRoot();
      const gone: string[] = [];
      const reading = { turn: this.background(), onGone: (path: string) => void gone.push(path) };
      const tree = await this.readTree(root, '', { ...reading, onEntry: keep });
      const { files, pageFolders } = await this.recognised(tree, reading);
      if (gone.length > 0) {
        // An unplugged disk has none of its folders either, and is no empty library. An
        // empty folder can be left where it was.
        const { done } = await reading.turn(() => root.values().next());
        if (done) throw new ProviderError('The folder is empty now', this.type, 'NOT_FOUND');
        console.log(`Left out of the listing, deleted meanwhile: ${gone.join(', ')}`);
      }
      console.log(
        `✅ Listed ${files.length} files and ${pageFolders.length} page folders from filesystem provider`
      );
      return { files, pageFolders };
    } catch (error) {
      throw this.toProviderError(error, 'List', '');
    }
  }

  async listSeriesFolder(series: string): Promise<SeriesListing> {
    const start = splitPathSegments(series).join('/');
    if (!start) throw new ProviderError('No series folder named', 'filesystem', 'INVALID_PATH');
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await this.resolveDirectoryHandle(start, { create: false });
    } catch (error) {
      if ((error as { name?: string })?.name === 'NotFoundError') {
        return { files: [], pageFolders: [], otherFolders: [] };
      }
      throw this.toProviderError(error, 'List', start);
    }
    try {
      const tree = await this.readTree(dir, start);
      const { files, pageFolders, verdicts } = await this.recognised(tree);
      const paths = tree.files.map(({ path }) => path);
      return {
        files,
        pageFolders,
        otherFolders: otherFoldersOf(start, paths, (path) => verdicts.get(path))
      };
    } catch (error) {
      throw this.toProviderError(error, 'List', start);
    }
  }

  async listRoot(): Promise<RootListing> {
    try {
      const files: FolderTree['files'] = [];
      const folders: string[] = [];
      for await (const entry of this.requireRoot().values()) {
        if (entry.kind === 'directory') folders.push(entry.name);
        else if (isSyncableFile(entry.name)) {
          files.push({ path: entry.name, fileHandle: entry as FileSystemFileHandle });
        }
      }
      return { files: await this.describeFiles(files), folders };
    } catch (error) {
      throw this.toProviderError(error, 'List', '');
    }
  }

  private async recognised({ files, folders }: FolderTree, reading?: ReadOptions) {
    const paths = files.map(({ path }) => path);
    const verdicts = recogniseTree(paths, folders);
    const withPages = new Set<string>();
    for (const path of paths) {
      const folder = candidateOf(path);
      if (folder && isPagePath(path.slice(folder.length + 1))) withPages.add(folder);
    }
    const pageFolders = [...verdicts]
      .filter(([, verdict]) => verdict === 'pages')
      .map(([path]): PageFolder => ({
        provider: 'filesystem',
        folderId: path,
        path,
        ...(withPages.has(path) ? {} : { empty: true as const })
      }));
    const listed = withoutPageImages(files, new Set(pageFolders.map(({ path }) => path))).filter(
      ({ path }) => isSyncableFile(path)
    );
    return { files: await this.describeFiles(listed, reading), pageFolders, verdicts };
  }

  /** The names cost one look into the folder; sizes and dates a `getFile()` for every page. */
  private async listPages(
    { folderId }: PageFolder,
    { signal, onBytes, namesOnly }: Parameters<PageAccess['listPages']>[1] = {}
  ): Promise<PageFile[]> {
    throwIfAborted(signal);
    const list = async (kept: KeptHandles) => {
      const dir = await kept.folderAt(folderId, onBytes);
      const { files } = await this.readTree(dir, '', { onEntry: () => onBytes?.() });
      const handles = new Map(files.map(({ path, fileHandle }) => [path, fileHandle]));
      if (evidenceInside(handles.keys()).archiveInside) {
        throw new PageAccessError('This folder holds archives', 'filesystem', 'nested');
      }
      const pages = pagesOf(
        [...handles.keys()].map((name) => ({ name, id: `${folderId}/${name}`, size: 0 }))
      );
      kept.keepPages(folderId, new Map(pages.map(({ id, name }) => [id, handles.get(name)!])));
      if (namesOnly) return pages;
      return inParallel(pages, async (page): Promise<PageFile> => {
        throwIfAborted(signal);
        const { size, lastModified } = await handles.get(page.name)!.getFile();
        onBytes?.();
        return { ...page, size, modifiedTime: new Date(lastModified).toISOString() };
      });
    };
    return this.pageRequest(() => this.viaKept(folderId, list), signal);
  }

  private async readPage(
    { folderId }: PageFolder,
    { id }: PageFile,
    { signal, onBytes, again, whole = this.oneByOne }: Parameters<PageAccess['readPage']>[2] = {}
  ): Promise<Blob> {
    throwIfAborted(signal);
    if (again && this.rootHandle) this.keptHandles().forgetWayTo(id);
    const read = async (kept: KeptHandles) => {
      const file = await (await kept.pageAt(folderId, id, onBytes)).getFile();
      if (!whole) return file;
      // Read later, the bytes would come after what the listing asks for meanwhile.
      const { name, type, lastModified } = file;
      return new File([await file.arrayBuffer()], name, { type, lastModified });
    };
    return this.pageRequest(() => this.viaKept(id, read), signal);
  }

  private async pageRequest<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    try {
      return await abortable(signal, work());
    } catch (error) {
      throwIfAborted(signal);
      if (error instanceof PageAccessError) throw error;
      const reason: PageAccessFailure = isAbsentEntry(error)
        ? 'gone'
        : this.toProviderError(error, 'Read', 'page').isAuthError
          ? 'sign-in'
          : 'server';
      throw new PageAccessError(`Local folder: ${reason}`, 'filesystem', reason);
    }
  }

  async uploadFile(
    path: string,
    blob: UploadPayload,
    _description?: string,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<UploadFileResult> {
    const root = this.rootHandle;
    try {
      this.requireRoot();
      const fileHandle = await this.resolveFileHandle(path, { create: true });
      const writable = await fileHandle.createWritable();
      try {
        const payload =
          blob instanceof Blob
            ? blob
            : blob instanceof ArrayBuffer
              ? new Blob([blob])
              : new Blob([new Uint8Array(blob).buffer as ArrayBuffer]);
        await writable.write(payload);
        onProgress?.(payload.size, payload.size);
      } finally {
        await writable.close();
      }
      console.log(`✅ Uploaded ${path} to filesystem`);
      // A local stat, not a round trip: `lastModified` here is the SAME field
      // `listCloudVolumes` reports for this file, so the upload-time cache
      // entry can carry the real listing-visible mtime instead of a
      // provisional client-clock one.
      let modifiedTime: string | undefined;
      let size: number | undefined;
      try {
        const written = await fileHandle.getFile();
        modifiedTime = new Date(written.lastModified).toISOString();
        size = written.size;
      } catch {
        // Stat failed: return no mtime and let the cache entry stay provisional.
      }
      return { fileId: path, modifiedTime, size };
    } catch (error) {
      if (root) await this.removeIfEmpty(root, path).catch(() => {});
      throw this.toProviderError(error, 'Upload', path);
    } finally {
      this.forgetHandles(path, root);
    }
  }

  /**
   * A write that failed (a full disk) leaves the file that was made for it, empty.
   * In the next listing that would be the volume's backup.
   */
  private async removeIfEmpty(root: FileSystemDirectoryHandle, path: string): Promise<void> {
    const parent = await this.resolveDirectoryHandle(getParentPath(path), { create: false, root });
    const file = await (await parent.getFileHandle(getBasename(path))).getFile();
    if (file.size === 0) await parent.removeEntry(getBasename(path));
  }

  async downloadFile(
    file: CloudFileMetadata,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<Blob> {
    try {
      const data = await this.viaKept(file.fileId, async (kept) =>
        (await kept.fileAt(file.fileId, () => onProgress?.(0, file.size))).getFile()
      );
      onProgress?.(data.size, data.size);
      console.log(`✅ Downloaded ${file.path} from filesystem`);
      return data;
    } catch (error) {
      throw this.toProviderError(error, 'Download', file.path);
    }
  }

  /** `SyncProvider.statFile`: a local `getFile()` stat — `lastModified` and `size`, no read. */
  async statFile(file: CloudFileMetadata): Promise<FileStamp | null> {
    try {
      this.requireRoot();
      const fileHandle = await this.resolveFileHandle(file.fileId, { create: false });
      const data = await fileHandle.getFile();
      return { size: data.size, modifiedTime: new Date(data.lastModified).toISOString() };
    } catch (error) {
      const name = (error as { name?: string })?.name;
      if (name === 'NotFoundError' || name === 'TypeMismatchError') return null;
      throw this.toProviderError(error, 'Stat', file.path);
    }
  }

  /** The quick tier's listing of one subtree, entries as `listCloudVolumes` makes them. */
  async listFolder(folder: string): Promise<CloudFileMetadata[]> {
    const prefix = folder.replace(/^\/+|\/+$/g, '');
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await this.resolveDirectoryHandle(prefix, { create: false });
    } catch (error) {
      if ((error as { name?: string })?.name === 'NotFoundError') return [];
      throw this.toProviderError(error, 'List', prefix);
    }
    try {
      return await this.listDirectoryTree(dir, prefix);
    } catch (error) {
      throw this.toProviderError(error, 'List', prefix);
    }
  }

  /** The cold probe's read: the root folder's file of that name, no walk. */
  async readRootFileCopies(name: string): Promise<Blob[]> {
    try {
      const fileHandle = await this.requireRoot().getFileHandle(name, { create: false });
      return [await fileHandle.getFile()];
    } catch (error) {
      if ((error as { name?: string })?.name === 'NotFoundError') return [];
      throw this.toProviderError(error, 'Download', name);
    }
  }

  // CONTROL FILES (cloud-direct Bunko marker, queue; a series folder's queue)

  /**
   * Read a control file at the library root — the picked folder, which plays
   * the part of Drive's `mokuro-reader` folder — or, with `opts.folder`, in
   * that series folder. No network: one local stat per node, versioned by
   * `lastModified:size`, so an unchanged file answers without reading its
   * bytes. The series folder is found by name (`getDirectoryHandle`), and
   * only when no folder has that exact name, among the root's entries by
   * folded name (`foldFolderName`) — every match. Never creates anything; a
   * missing file (or a folder of that name) is null.
   */
  async readControlFile(
    name: string,
    opts?: { ifNoneMatch?: string; folder?: string }
  ): Promise<ControlFileResult> {
    const folder = opts?.folder;
    const key = controlReadKey(name, folder);
    try {
      const root = this.requireRoot();
      const dirs: { prefix: string; dir: FileSystemDirectoryHandle }[] =
        folder === undefined
          ? [{ prefix: '', dir: root }]
          : isPathSafeFolderName(folder)
            ? await this.seriesFolderHandles(root, folder)
            : [];
      const found: { id: string; file: File }[] = [];
      for (const { prefix, dir } of dirs) {
        const file = await controlFileIn(dir, name);
        if (file) found.push({ id: `${prefix}${name}`, file });
      }
      const files = new Map(found.map((f) => [f.id, f.file]));
      const listed = found.map(({ id, file }) => ({
        id,
        etag: `${file.lastModified}:${file.size}`,
        modified: new Date(file.lastModified).toISOString()
      }));
      // A copy of the bytes, not the `File`: a cached `File` becomes
      // unreadable once Bunko renames its next version over it.
      return await readControlNodes(
        key,
        listed,
        async (node) => new Blob([await files.get(node.id)!.arrayBuffer()]),
        this.controlCache,
        opts?.ifNoneMatch
      );
    } catch (error) {
      throw this.toProviderError(error, 'Read', folder === undefined ? name : `${folder}/${name}`);
    }
  }

  /**
   * The root's folders named `folder`: the exact name when there is one (the
   * one lookup a case-insensitive disk ever needs), else every entry whose
   * name folds equal to it.
   */
  private async seriesFolderHandles(
    root: FileSystemDirectoryHandle,
    folder: string
  ): Promise<{ prefix: string; dir: FileSystemDirectoryHandle }[]> {
    try {
      return [
        { prefix: `${folder}/`, dir: await root.getDirectoryHandle(folder, { create: false }) }
      ];
    } catch (error) {
      // A TypeError: a name this browser will not look up (`\\` on Windows);
      // a listed folder of that spelling can still turn up in the scan.
      if (!isAbsentEntry(error) && !(error instanceof TypeError)) throw error;
    }
    const want = foldFolderName(folder);
    const dirs: { prefix: string; dir: FileSystemDirectoryHandle }[] = [];
    for await (const entry of root.values()) {
      if (entry.kind === 'directory' && foldFolderName(entry.name) === want) {
        dirs.push({ prefix: `${entry.name}/`, dir: entry as FileSystemDirectoryHandle });
      }
    }
    return dirs;
  }

  async deleteFile(file: CloudFileMetadata): Promise<void> {
    const root = this.rootHandle;
    try {
      this.requireRoot();
      const parentPath = getParentPath(file.fileId);
      const filename = getBasename(file.fileId);
      const parent = parentPath
        ? await this.resolveDirectoryHandle(parentPath, { create: false })
        : this.requireRoot();
      await parent.removeEntry(filename);
      console.log(`✅ Deleted ${file.path} from filesystem`);
    } catch (error) {
      throw this.toProviderError(error, 'Delete', file.path);
    } finally {
      this.forgetHandles(file.fileId, root);
    }
  }

  /** Every step in one folder, `within` or the one picked now: the last deletes the old file. */
  async renameFile(
    file: CloudFileMetadata,
    newPath: string,
    within?: FileSystemDirectoryHandle
  ): Promise<CloudFileMetadata> {
    const normalizedNewPath = newPath.replace(/^\/+|\/+$/g, '');
    const inUse = within ?? this.rootHandle;
    try {
      const root = inUse ?? this.requireRoot();
      if (file.path === normalizedNewPath) {
        return file;
      }

      // Read source
      let sourceFile: File;
      try {
        const sourceHandle = await this.resolveFileHandle(file.fileId, { create: false, root });
        sourceFile = await sourceHandle.getFile();
      } catch (error) {
        if (error instanceof Error && error.name === 'NotFoundError') {
          // Idempotent retry: copy-then-delete isn't atomic, so a prior attempt
          // may have completed. Source gone + destination matching the source's
          // recorded size = already renamed (same convergence rule as WebDAV).
          const converged = await this.findConvergedRename(root, file, normalizedNewPath);
          if (converged) return converged;
        }
        throw error;
      }

      // Guard against clobbering an unrelated file already at the destination.
      // A same-size occupant is treated as a prior partial-retry artifact
      // (copy succeeded, source-delete didn't) and is safe to overwrite —
      // mirrors WebDAV's exists()+size-match convergence check.
      let existingDestFile: File | null = null;
      try {
        const existingDestHandle = await this.resolveFileHandle(normalizedNewPath, {
          create: false,
          root
        });
        existingDestFile = await existingDestHandle.getFile();
      } catch (error) {
        if (!(error instanceof Error && error.name === 'NotFoundError')) {
          throw error;
        }
      }
      // The occupant may be the source itself under another spelling (a
      // case-insensitive disk): copy-then-delete would delete the one file.
      if (existingDestFile && foldFolderName(file.path) === foldFolderName(normalizedNewPath)) {
        // Both spelled exactly so are two files (a case-sensitive disk).
        if (!(await this.isListedExactly(root, normalizedNewPath))) return file;
        if (!(await this.isListedExactly(root, file.path))) {
          return {
            provider: 'filesystem',
            fileId: normalizedNewPath,
            path: normalizedNewPath,
            modifiedTime: new Date(existingDestFile.lastModified).toISOString(),
            size: existingDestFile.size
          };
        }
      }
      if (existingDestFile && existingDestFile.size !== sourceFile.size) {
        throw new ProviderError(
          `Destination '${normalizedNewPath}' already exists and does not match the source`,
          'filesystem',
          'TARGET_EXISTS'
        );
      }

      // Write to destination
      const destHandle = await this.resolveFileHandle(normalizedNewPath, { create: true, root });
      const writable = await destHandle.createWritable();
      try {
        await writable.write(sourceFile);
      } finally {
        await writable.close();
      }

      // Delete source
      const sourceParent = await this.resolveDirectoryHandle(getParentPath(file.fileId), {
        create: false,
        root
      });
      await sourceParent.removeEntry(getBasename(file.fileId));

      console.log(`✅ Renamed ${file.path} → ${normalizedNewPath} in filesystem`);
      const destFile = await destHandle.getFile();
      return {
        provider: 'filesystem',
        fileId: normalizedNewPath,
        path: normalizedNewPath,
        modifiedTime: new Date(destFile.lastModified).toISOString(),
        size: destFile.size
      };
    } catch (error) {
      throw this.toProviderError(error, 'Rename', file.path);
    } finally {
      this.forgetHandles(file.fileId, inUse);
      this.forgetHandles(normalizedNewPath, inUse);
    }
  }

  /**
   * Is every segment of `path` listed with exactly this spelling? A lookup by
   * name cannot tell: a case-insensitive disk answers it for any spelling.
   */
  private async isListedExactly(root: FileSystemDirectoryHandle, path: string): Promise<boolean> {
    let dir = root;
    const segments = splitPathSegments(path);
    for (const [i, segment] of segments.entries()) {
      let listed = false;
      for await (const entry of dir.values()) {
        if (entry.name === segment) {
          listed = true;
          break;
        }
      }
      if (!listed) return false;
      if (i < segments.length - 1) {
        dir = await dir.getDirectoryHandle(segment, { create: false });
      }
    }
    return true;
  }

  /**
   * Check whether a rename already completed in a prior attempt: destination
   * exists and its size matches the source's recorded size. Returns its
   * metadata, or null when there is no matching destination.
   */
  private async findConvergedRename(
    root: FileSystemDirectoryHandle,
    file: CloudFileMetadata,
    normalizedNewPath: string
  ): Promise<CloudFileMetadata | null> {
    try {
      const destHandle = await this.resolveFileHandle(normalizedNewPath, { create: false, root });
      const destFile = await destHandle.getFile();
      if (typeof file.size === 'number' && destFile.size === file.size) {
        console.log(`↩️ ${normalizedNewPath} already at destination (idempotent retry)`);
        return {
          provider: 'filesystem',
          fileId: normalizedNewPath,
          path: normalizedNewPath,
          modifiedTime: new Date(destFile.lastModified).toISOString(),
          size: destFile.size
        };
      }
    } catch {
      // No destination either — caller falls through to the typed NOT_FOUND.
    }
    return null;
  }

  async renameFolder(oldPath: string, newPath: string): Promise<CloudFileMetadata[]> {
    try {
      return await this.renameFolderInner(oldPath, newPath);
    } catch (error) {
      throw this.toProviderError(error, 'Rename folder', oldPath);
    }
  }

  private async renameFolderInner(oldPath: string, newPath: string): Promise<CloudFileMetadata[]> {
    const root = this.requireRoot();
    const normalizedOld = oldPath.replace(/^\/+|\/+$/g, '');
    const normalizedNew = newPath.replace(/^\/+|\/+$/g, '');
    const affected = await this.listExactly(root, normalizedOld);
    if (normalizedOld === normalizedNew) return affected;

    const renamed: CloudFileMetadata[] = [];
    for (const file of affected) {
      const suffix = file.path.slice(normalizedOld.length);
      const target = `${normalizedNew}${suffix}`;
      renamed.push(await this.renameFile(file, target, root));
    }

    // Best-effort cleanup of the now-empty old folder. Only `affected` (the
    // syncable files) were moved above, so a recursive delete here would
    // destroy any other file the user happens to have stored under this path
    // — prune only if the folder is verifiably empty, same as removeDirectoryIfEmpty.
    // Skip entirely when the new path nests inside the old folder (e.g. "Series" ->
    // "Series/Archive"): the renamed files now live under the old folder.
    const newNestsUnderOld = normalizedNew.startsWith(`${normalizedOld}/`);
    if (!newNestsUnderOld) {
      await this.removeDirectoryIfEmpty(normalizedOld, root);
    }

    console.log(`✅ Renamed folder ${normalizedOld} → ${normalizedNew} in filesystem`);
    return renamed;
  }

  async deleteSeriesFolder(seriesTitle: string): Promise<void> {
    const root = this.requireRoot();
    const normalized = seriesTitle.replace(/^\/+|\/+$/g, '');
    if (!normalized) return;
    try {
      await root.removeEntry(normalized, { recursive: true });
      console.log(`✅ Deleted series folder '${seriesTitle}' from filesystem`);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') {
        console.log(`Series folder '${seriesTitle}' not found in filesystem`);
        return;
      }
      const message = error instanceof Error ? error.message : 'Unknown error';
      throw new ProviderError(
        `Failed to delete series folder: ${message}`,
        'filesystem',
        'DELETE_FAILED'
      );
    } finally {
      this.forgetHandles(normalized, root);
    }
  }

  /**
   * Remove a directory only if it is verifiably empty — never recursive.
   * Best-effort: an orphaned empty directory is harmless.
   */
  async removeDirectoryIfEmpty(
    relativePath: string,
    root: FileSystemDirectoryHandle | null = this.rootHandle
  ): Promise<void> {
    if (!root) return;
    const normalized = relativePath.replace(/^\/+|\/+$/g, '');
    if (!normalized) return;
    try {
      const dir = await this.resolveDirectoryHandle(normalized, { create: false, root });
      for await (const _entry of dir.values()) {
        void _entry;
        return; // any entry → not empty → keep
      }
      const parent = await this.resolveDirectoryHandle(getParentPath(normalized), {
        create: false,
        root
      });
      await parent.removeEntry(getBasename(normalized));
      this.forgetHandles(normalized, root);
      console.log(`✅ Pruned empty folder '${normalized}' from filesystem`);
    } catch {
      // Already gone or unreadable — harmless.
    }
  }

  async getStorageQuota(): Promise<StorageQuota> {
    // navigator.storage.estimate() reports the browser-origin quota, which has
    // nothing to do with the chosen folder's free disk space. Report "unknown"
    // rather than a misleading number; the UI hides bars for null totals.
    return { used: 0, total: null, available: null };
  }
}

export const filesystemProvider = new FilesystemProvider();

// Self-register cache when module is loaded (same pattern as MEGA/WebDAV)
import { cacheManager } from '../../cache-manager';
import { filesystemCache } from './filesystem-cache';
cacheManager.registerCache('filesystem', filesystemCache);

/** `work` for every item, 16 at a time; the results in the items' order. */
async function inParallel<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(16, items.length) }, worker));
  return results;
}

/** What another look at the disk would not change. */
function isRefusedOrAborted(error: unknown): boolean {
  const name = (error as { name?: string })?.name ?? '';
  return ['NotAllowedError', 'SecurityError', 'AbortError'].includes(name);
}

const isNotFound = (error: unknown) => (error as { name?: string })?.name === 'NotFoundError';

/** No entry of that name, or one of the other kind: either way, not there. */
function isAbsentEntry(error: unknown): boolean {
  return isNotFound(error) || (error as { name?: string })?.name === 'TypeMismatchError';
}

/** The file `name` directly in `dir`, or null when there is none. */
async function controlFileIn(dir: FileSystemDirectoryHandle, name: string): Promise<File | null> {
  try {
    return await (await dir.getFileHandle(name, { create: false })).getFile();
  } catch (error) {
    if (isAbsentEntry(error)) return null;
    throw error;
  }
}
