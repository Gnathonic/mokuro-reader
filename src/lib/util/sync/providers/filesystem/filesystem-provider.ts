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
  ControlFileResult
} from '../../provider-interface';
import { ProviderError } from '../../provider-interface';
import {
  ControlNodeCache,
  controlReadKey,
  isPathSafeFolderName,
  readControlNodes
} from '../../control-file-read';
import { foldName } from '#lib/util/names/fold.js';
import { clearCloudBunkoMarkers, withCloudBunkoStatus } from '#lib/catalog/cloud-bunko-marker.js';
import { folderTestHandle } from '../../cloud-test-hooks';
import { setActiveProviderKey, clearActiveProviderKey } from '../../provider-detection';
import { isFilesystemProviderSupported } from './feature-detect';
import { saveRootHandle, loadRootHandle, clearRootHandle } from './handle-store';
import { splitPathSegments, isSyncableFile, getBasename, getParentPath } from './filesystem-paths';
import { noteSkippedListedFile } from '../../foreign-archives';
import { listedPathOn } from '#lib/util/sync/listed-spelling.js';

export class FilesystemProvider implements SyncProvider {
  readonly type = 'filesystem' as const;
  readonly name = 'Local Folder';
  readonly supportsWorkerDownload = false;
  readonly supportsWorkerUpload = false;
  readonly uploadConcurrencyLimit = 4;
  readonly downloadConcurrencyLimit = 4;

  private rootHandle: FileSystemDirectoryHandle | null = null;
  private hasStoredHandle = false;
  private initPromise: Promise<void>;
  private controlCache = new ControlNodeCache();

  constructor() {
    if (browser && isFilesystemProviderSupported()) {
      this.initPromise = this.restoreHandle();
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

  getStatus(): ProviderStatus {
    return withCloudBunkoStatus(this.type, {
      isAuthenticated: this.isAuthenticated(),
      hasStoredCredentials: this.hasStoredHandle,
      needsAttention: this.hasStoredHandle && !this.isAuthenticated(),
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
      // The picked folder's own name is the only non-secret discriminator the
      // File System Access API exposes; two different folders that happen to
      // share a basename would collide, but that's an acceptable rough edge
      // versus never scoping this provider's cache at all.
      accountScope: this.rootHandle?.name ? `filesystem:${this.rootHandle.name}` : undefined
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

    // A different folder is a different library: what was read of the old
    // one's Bunko marker must not speak for the new one.
    if (!(await this.isPreviousRoot(handle))) this.forgetControlFiles();

    this.rootHandle = handle;
    this.hasStoredHandle = true;
    await saveRootHandle(handle);
    setActiveProviderKey('filesystem');
    console.log(`✅ Filesystem provider connected to folder "${handle.name}"`);
  }

  async logout(): Promise<void> {
    this.rootHandle = null;
    this.hasStoredHandle = false;
    this.forgetControlFiles();
    await clearRootHandle();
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
    const stored = await loadRootHandle();
    if (!stored) {
      this.hasStoredHandle = false;
      throw new ProviderError('Stored folder reference is missing', 'filesystem', 'NOT_CONFIGURED');
    }
    let permission: string;
    try {
      // @ts-expect-error — requestPermission is Chromium-only, not in all TS lib.dom targets
      permission = await stored.requestPermission({ mode: 'readwrite' });
    } catch (error) {
      // Handle is dead (folder deleted/moved) — clear it so login() offers a fresh picker.
      console.warn('Stored filesystem handle is unusable; clearing:', error);
      this.hasStoredHandle = false;
      await clearRootHandle().catch(() => {});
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
    this.rootHandle = stored;
    setActiveProviderKey('filesystem');
    console.log(`✅ Filesystem provider reconnected to folder "${stored.name}"`);
  }

  private async restoreHandle(): Promise<void> {
    let stored: FileSystemDirectoryHandle | null = null;
    try {
      stored = await loadRootHandle();
    } catch (error) {
      // IndexedDB read failed (transient) — keep config; a reload can retry.
      console.warn('Failed to load stored filesystem handle:', error);
      return;
    }
    if (!stored) return;
    this.hasStoredHandle = true;
    try {
      // @ts-expect-error — queryPermission is Chromium-only, not in all TS lib.dom targets
      const permission = await stored.queryPermission({ mode: 'readwrite' });
      if (permission === 'granted') {
        this.rootHandle = stored;
        console.log(`✅ Filesystem provider restored folder "${stored.name}"`);
      } else if (permission === 'denied') {
        // Clear on outright denial
        this.hasStoredHandle = false;
        await clearRootHandle();
        clearActiveProviderKey();
      }
      // 'prompt' → leave rootHandle null; UI will show "Reconnect"
    } catch (error) {
      // queryPermission threw: the handle itself is dead (folder deleted or
      // moved). Clear it so the user gets a fresh picker instead of a
      // Reconnect button that can never succeed.
      console.warn('Stored filesystem handle is unusable; clearing:', error);
      this.hasStoredHandle = false;
      await clearRootHandle().catch(() => {});
      clearActiveProviderKey();
    }
  }

  /**
   * Is `handle` the folder this provider had before (connected, or stored and
   * waiting for a reconnect)? False when there was none, or the old handle is
   * dead.
   */
  private async isPreviousRoot(handle: FileSystemDirectoryHandle): Promise<boolean> {
    let prev: FileSystemDirectoryHandle | null = this.rootHandle;
    if (!prev) {
      try {
        prev = await loadRootHandle();
      } catch {
        prev = null;
      }
    }
    if (!prev) return false;
    try {
      return await prev.isSameEntry(handle);
    } catch {
      return false;
    }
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

  private async resolveDirectoryHandle(
    relativePath: string,
    options: { create: boolean }
  ): Promise<FileSystemDirectoryHandle> {
    const segments = splitPathSegments(relativePath);
    let handle: FileSystemDirectoryHandle = this.requireRoot();
    for (const segment of segments) {
      handle = await handle.getDirectoryHandle(segment, { create: options.create });
    }
    return handle;
  }

  private async resolveFileHandle(
    relativePath: string,
    options: { create: boolean }
  ): Promise<FileSystemFileHandle> {
    const parentPath = getParentPath(relativePath);
    const filename = getBasename(relativePath);
    if (!filename) {
      throw new ProviderError(`Invalid file path '${relativePath}'`, 'filesystem', 'INVALID_PATH');
    }
    const parent = parentPath
      ? await this.resolveDirectoryHandle(parentPath, { create: options.create })
      : this.requireRoot();
    return parent.getFileHandle(filename, { create: options.create });
  }

  private async listDirectoryTree(
    startDir: FileSystemDirectoryHandle,
    startPrefix: string
  ): Promise<CloudFileMetadata[]> {
    // Collect syncable (path, fileHandle) pairs with bounded-concurrency
    // directory traversal, then resolve `fileHandle.getFile()` in parallel
    // batches instead of N sequential IPC round-trips.
    const pendingFiles: Array<{ path: string; fileHandle: FileSystemFileHandle }> = [];
    const dirQueue: Array<{ dir: FileSystemDirectoryHandle; prefix: string }> = [
      { dir: startDir, prefix: startPrefix }
    ];
    const DIR_CONCURRENCY = 8;
    let activeDirs = 0;
    let dirError: unknown = null;

    await new Promise<void>((resolve, reject) => {
      const pump = () => {
        if (dirError) {
          if (activeDirs === 0) reject(dirError);
          return;
        }
        while (activeDirs < DIR_CONCURRENCY && dirQueue.length > 0) {
          const { dir, prefix } = dirQueue.shift()!;
          activeDirs++;
          (async () => {
            for await (const entry of dir.values()) {
              const entryPath = prefix ? `${prefix}/${entry.name}` : entry.name;
              if (entry.kind === 'directory') {
                dirQueue.push({ dir: entry as FileSystemDirectoryHandle, prefix: entryPath });
              } else if (entry.kind === 'file') {
                if (!isSyncableFile(entryPath)) {
                  noteSkippedListedFile('filesystem', entryPath);
                  continue;
                }
                pendingFiles.push({
                  path: entryPath,
                  fileHandle: entry as FileSystemFileHandle
                });
              }
            }
          })()
            .catch((err) => {
              if (!dirError) dirError = err;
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

    const FILE_CONCURRENCY = 16;
    const results: CloudFileMetadata[] = new Array(pendingFiles.length);
    let nextIdx = 0;

    const worker = async () => {
      while (nextIdx < pendingFiles.length) {
        const i = nextIdx++;
        const { path, fileHandle } = pendingFiles[i];
        const file = await fileHandle.getFile();
        // A new file has its name before its bytes: an empty one is a write that
        // stopped (disk full, tab closed), and nothing is there yet.
        if (file.size === 0) continue;
        results[i] = {
          provider: 'filesystem',
          fileId: path,
          path,
          modifiedTime: new Date(file.lastModified).toISOString(),
          size: file.size
        };
      }
    };

    const workerCount = Math.min(FILE_CONCURRENCY, pendingFiles.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results.filter(Boolean);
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

  async uploadFile(
    path: string,
    blob: UploadPayload,
    _description?: string,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<UploadFileResult> {
    // Onto the listed spelling of the path's fold: never a second spelling of
    // a listed entry (sidecar names rule 2, R9; `listed-spelling.ts`).
    path = listedPathOn(filesystemCache, path);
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
      throw this.toProviderError(error, 'Upload', path);
    }
  }

  async downloadFile(
    file: CloudFileMetadata,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<Blob> {
    try {
      this.requireRoot();
      const fileHandle = await this.resolveFileHandle(file.fileId, { create: false });
      const data = await fileHandle.getFile();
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
   * folded name (`foldName`) — every match. Never creates anything; a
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
    const want = foldName(folder);
    const dirs: { prefix: string; dir: FileSystemDirectoryHandle }[] = [];
    for await (const entry of root.values()) {
      if (entry.kind === 'directory' && foldName(entry.name) === want) {
        dirs.push({ prefix: `${entry.name}/`, dir: entry as FileSystemDirectoryHandle });
      }
    }
    return dirs;
  }

  async deleteFile(file: CloudFileMetadata): Promise<void> {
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
    }
  }

  async renameFile(file: CloudFileMetadata, newPath: string): Promise<CloudFileMetadata> {
    const normalizedNewPath = newPath.replace(/^\/+|\/+$/g, '');
    try {
      this.requireRoot();
      if (file.path === normalizedNewPath) {
        return file;
      }

      // Read source
      let sourceFile: File;
      try {
        const sourceHandle = await this.resolveFileHandle(file.fileId, { create: false });
        sourceFile = await sourceHandle.getFile();
      } catch (error) {
        if (error instanceof Error && error.name === 'NotFoundError') {
          // Idempotent retry: copy-then-delete isn't atomic, so a prior attempt
          // may have completed. Source gone + destination matching the source's
          // recorded size = already renamed (same convergence rule as WebDAV).
          const converged = await this.findConvergedRename(file, normalizedNewPath);
          if (converged) return converged;
        }
        throw error;
      }

      // Guard against clobbering an unrelated file already at the destination.
      // A same-size occupant is treated as a prior partial-retry artifact
      // (copy succeeded, source-delete didn't) and is safe to overwrite —
      // mirrors WebDAV's exists()+size-match convergence check. So is an empty
      // one: a copy that stopped before its bytes were in.
      let existingDestFile: File | null = null;
      try {
        const existingDestHandle = await this.resolveFileHandle(normalizedNewPath, {
          create: false
        });
        existingDestFile = await existingDestHandle.getFile();
      } catch (error) {
        if (!(error instanceof Error && error.name === 'NotFoundError')) {
          throw error;
        }
      }
      // The occupant may be the source itself under another spelling (a
      // case-insensitive disk): copy-then-delete would delete the one file.
      if (existingDestFile && foldName(file.path) === foldName(normalizedNewPath)) {
        // Both spelled exactly so are two files (a case-sensitive disk).
        if (!(await this.isListedExactly(normalizedNewPath))) return file;
        if (!(await this.isListedExactly(file.path))) {
          return {
            provider: 'filesystem',
            fileId: normalizedNewPath,
            path: normalizedNewPath,
            modifiedTime: new Date(existingDestFile.lastModified).toISOString(),
            size: existingDestFile.size
          };
        }
      }
      if (existingDestFile?.size && existingDestFile.size !== sourceFile.size) {
        throw new ProviderError(
          `Destination '${normalizedNewPath}' already exists and does not match the source`,
          'filesystem',
          'TARGET_EXISTS'
        );
      }

      // Write to destination
      const destHandle = await this.resolveFileHandle(normalizedNewPath, { create: true });
      const writable = await destHandle.createWritable();
      try {
        await writable.write(sourceFile);
      } finally {
        await writable.close();
      }

      // Delete source
      const sourceParentPath = getParentPath(file.fileId);
      const sourceParent = sourceParentPath
        ? await this.resolveDirectoryHandle(sourceParentPath, { create: false })
        : this.requireRoot();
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
    }
  }

  /**
   * Is every segment of `path` listed with exactly this spelling? A lookup by
   * name cannot tell: a case-insensitive disk answers it for any spelling.
   */
  private async isListedExactly(path: string): Promise<boolean> {
    let dir = this.requireRoot();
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
    file: CloudFileMetadata,
    normalizedNewPath: string
  ): Promise<CloudFileMetadata | null> {
    try {
      const destHandle = await this.resolveFileHandle(normalizedNewPath, { create: false });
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
    this.requireRoot();
    const normalizedOld = oldPath.replace(/^\/+|\/+$/g, '');
    const normalizedNew = newPath.replace(/^\/+|\/+$/g, '');
    if (normalizedOld === normalizedNew) {
      const all = await this.listCloudVolumes();
      return all.filter((f) => f.path.startsWith(`${normalizedOld}/`));
    }

    // List all files currently under the old folder and rename each one
    const all = await this.listCloudVolumes();
    const affected = all.filter((f) => f.path.startsWith(`${normalizedOld}/`));
    const renamed: CloudFileMetadata[] = [];
    for (const file of affected) {
      const suffix = file.path.slice(normalizedOld.length);
      const target = `${normalizedNew}${suffix}`;
      renamed.push(await this.renameFile(file, target));
    }

    // Best-effort cleanup of the now-empty old folder. Only `affected` (the
    // syncable files) were moved above, so a recursive delete here would
    // destroy any other file the user happens to have stored under this path
    // — prune only if the folder is verifiably empty, same as removeDirectoryIfEmpty.
    // Skip entirely when the new path nests inside the old folder (e.g. "Series" ->
    // "Series/Archive"): the renamed files now live under the old folder.
    const newNestsUnderOld = normalizedNew.startsWith(`${normalizedOld}/`);
    if (!newNestsUnderOld) {
      await this.removeDirectoryIfEmpty(normalizedOld);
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
    }
  }

  /**
   * Remove a directory only if it is verifiably empty — never recursive.
   * Best-effort: an orphaned empty directory is harmless.
   */
  async removeDirectoryIfEmpty(relativePath: string): Promise<void> {
    if (!this.isAuthenticated()) return;
    const normalized = relativePath.replace(/^\/+|\/+$/g, '');
    if (!normalized) return;
    try {
      const dir = await this.resolveDirectoryHandle(normalized, { create: false });
      for await (const _entry of dir.values()) {
        void _entry;
        return; // any entry → not empty → keep
      }
      const parentPath = getParentPath(normalized);
      const parent = parentPath
        ? await this.resolveDirectoryHandle(parentPath, { create: false })
        : this.requireRoot();
      await parent.removeEntry(getBasename(normalized));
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

/** No entry of that name, or one of the other kind: either way, not there. */
function isAbsentEntry(error: unknown): boolean {
  const name = (error as { name?: string })?.name;
  return name === 'NotFoundError' || name === 'TypeMismatchError';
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
