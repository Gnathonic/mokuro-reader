/**
 * Scratch space for imports: where bytes that have to be produced (inflated
 * entries, a download) wait, on disk, until IndexedDB has copied them.
 *
 * It lives in the origin-private file system, under one directory this module
 * owns; every import that needs scratch space gets a subdirectory of its own.
 * A scratch file is written by a worker through a synchronous access handle —
 * the one way to write such a file that every engine has — and read on the main
 * thread as an ordinary `File`.
 *
 * Two rules follow from how browsers treat those Files:
 *  - A `File` from `getFile()` is a snapshot, unreadable once the file changes.
 *    So a scratch file is written completely, closed, and only then opened.
 *  - It is removed only after everything made from it was saved or abandoned
 *    (`ScratchLease.release`), and a tab holds a Web Lock on its directory
 *    until then, so another tab's start-up sweep leaves it alone.
 */

const SCRATCH_ROOT = 'import-scratch';
const lockName = (directory: string) => `mokuro-import-scratch:${directory}`;

async function scratchRoot(create: boolean): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(SCRATCH_ROOT, { create });
}

let supported: Promise<boolean> | undefined;

/**
 * Can this browser, in this session, keep scratch files? False where the
 * origin-private file system or Web Locks are missing, and in private browsing
 * on engines that refuse the file system there. Asked once.
 */
export function scratchFilesSupported(): Promise<boolean> {
  supported ??= (async () => {
    try {
      if (typeof navigator === 'undefined') return false;
      if (!navigator.storage?.getDirectory || !navigator.locks?.request) return false;
      await scratchRoot(true);
      return true;
    } catch {
      return false;
    }
  })();
  return supported;
}

let outlive: Promise<boolean> | undefined;

/**
 * Does a Blob stored in IndexedDB keep its bytes once the file it was cut from
 * is gone? Asked of this browser profile once per page load, by doing it: a
 * slice of a small scratch file is stored, the file removed, the slice read back.
 *
 * The engine alone does not say. Chromium in a normal profile copies a stored
 * file-backed Blob into its own storage; in an INCOGNITO window it keeps only a
 * reference, so a page stored that way dies with its source — a downloaded
 * volume at once (its scratch file is released after the save), a picked
 * archive or folder when the user moves or deletes it. Where this cannot be
 * asked (no scratch files), the answer is no: every page is then a copy.
 */
export function storedBlobsOutliveSources(): Promise<boolean> {
  outlive ??= probeStoredBlobs().catch(() => false);
  return outlive;
}

async function probeStoredBlobs(): Promise<boolean> {
  if (typeof indexedDB === 'undefined' || !(await scratchFilesSupported())) return false;
  const id = `blob-probe-${Math.random().toString(36).slice(2, 10)}`;
  const lease = await leaseScratchDirectory(id);
  const dbName = `mokuro-${id}`;
  let db: IDBDatabase | undefined;
  const settle = <T>(request: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  const done = (tx: IDBTransaction) =>
    new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('aborted'));
    });
  const work = async () => {
    const bytes = new Uint8Array(4096);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 0xff;
    const dir = await (await scratchRoot(true)).getDirectoryHandle(id, { create: true });
    const handle = await dir.getFileHandle('probe.bin', { create: true });
    const writable = await (
      handle as unknown as {
        createWritable(): Promise<{
          write(data: BufferSource): Promise<void>;
          close(): Promise<void>;
        }>;
      }
    ).createWritable();
    await writable.write(bytes);
    await writable.close();
    const file = await handle.getFile();

    const open = indexedDB.open(dbName, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('b');
    db = await settle(open);
    const put = db.transaction('b', 'readwrite');
    put.objectStore('b').put(file.slice(100, 3000), 'slice');
    await done(put);

    await dir.removeEntry('probe.bin');
    const stored = await settle<Blob | undefined>(
      db.transaction('b').objectStore('b').get('slice')
    );
    if (!stored) return false;
    const back = new Uint8Array(await stored.arrayBuffer());
    if (back.length !== 2900) return false;
    for (let i = 0; i < back.length; i++) if (back[i] !== bytes[100 + i]) return false;
    return true;
  };
  try {
    // A probe that hangs (a blocked database, a stuck file system) answers no.
    return await Promise.race([
      work(),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000))
    ]);
  } catch {
    return false;
  } finally {
    db?.close();
    try {
      indexedDB.deleteDatabase(dbName);
    } catch {
      // nothing to delete
    }
    await lease.release();
  }
}

/** A scratch directory held by this tab. */
export interface ScratchLease {
  readonly directory: string;
  /** A finished scratch file, for reading. */
  open(file: string): Promise<File>;
  /** Remove the directory and let go of it. Safe to call twice; never throws. */
  release(): Promise<void>;
}

/**
 * Reserve scratch directory `directory` for this tab until `release()`. The
 * directory itself is created by whoever writes to it.
 */
export async function leaseScratchDirectory(directory: string): Promise<ScratchLease> {
  let unlock: () => void = () => {};
  const held = new Promise<void>((resolve) => (unlock = resolve));
  await new Promise<void>((locked, failed) => {
    navigator.locks
      .request(lockName(directory), () => {
        locked();
        return held;
      })
      .catch(failed);
  });
  let handle: Promise<FileSystemDirectoryHandle> | undefined;
  let released = false;
  return {
    directory,
    async open(file) {
      handle ??= scratchRoot(false).then((root) => root.getDirectoryHandle(directory));
      return (await (await handle).getFileHandle(file)).getFile();
    },
    async release() {
      if (released) return;
      released = true;
      try {
        await (await scratchRoot(false)).removeEntry(directory, { recursive: true });
      } catch {
        // never created, already gone, or a writer still holds a file: the sweep gets it
      }
      unlock();
    }
  };
}

/**
 * Remove every scratch directory no tab is holding: what a crashed or closed
 * tab left behind. For app start; never throws.
 */
export async function sweepScratchFiles(): Promise<void> {
  try {
    if (!(await scratchFilesSupported())) return;
    const root = await scratchRoot(false);
    const names: string[] = [];
    // `keys()` is the async iterator of directory entries (not in every TS DOM lib yet).
    const keys = (root as unknown as { keys(): AsyncIterable<string> }).keys();
    for await (const name of keys) names.push(name);
    for (const name of names) {
      await navigator.locks.request(lockName(name), { ifAvailable: true }, async (lock) => {
        if (!lock) return; // an import in another tab is using it
        await root.removeEntry(name, { recursive: true }).catch(() => {});
      });
    }
  } catch {
    // nothing to sweep
  }
}

// ---------------------------------------------------------------------------
// Writing — worker threads only (`createSyncAccessHandle` exists nowhere else)
// ---------------------------------------------------------------------------

interface SyncAccessHandle {
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

/** The disk, or the browser's share of it, is full: what does not fit here could not be saved either. */
export class NoSpaceError extends Error {
  override name = 'QuotaExceededError';
  constructor(cause?: unknown) {
    super('Not enough space on this device, so the volume was not added.', { cause });
  }
}

/** What to throw for `error`: a full disk is named by {@link NoSpaceError}, all else is as it was. */
export function namingNoSpace(error: unknown): unknown {
  // Dexie wraps the database's error: as its own of that name, or inside the abort it caused.
  const { name, inner } = (error ?? {}) as { name?: string; inner?: { name?: string } | null };
  const full = name === 'QuotaExceededError' || inner?.name === 'QuotaExceededError';
  return full && !(error instanceof NoSpaceError) ? new NoSpaceError(error) : error;
}

/** Run a call on a scratch file, naming a full disk. */
function withSpace<T>(call: () => T): T {
  try {
    return call();
  } catch (error) {
    throw namingNoSpace(error);
  }
}

/** One scratch file open for writing. */
export interface ScratchFileWriter {
  /** Write `bytes` at byte offset `at`, all of them or throw. Synchronous: nothing interleaves. */
  write(bytes: Uint8Array, at: number): void;
  /** Flush and close. After this the file can be opened for reading. */
  close(): void;
}

/** A scratch directory open for writing. */
export interface ScratchWriter {
  /** Create file `name`; `size`, when given, is reserved up front (`NoSpaceError`: no room). */
  create(name: string, size?: number): Promise<ScratchFileWriter>;
  /** Close whatever is still open and delete the directory: the import failed. */
  discard(): Promise<void>;
}

/**
 * Open scratch directory `directory` for writing `bytes` in total. Rejects when
 * the browser cannot provide it or there is no room — the caller then keeps the
 * bytes in memory instead.
 */
export async function createScratchWriter(
  directory: string,
  bytes: number
): Promise<ScratchWriter> {
  // The scratch copy AND IndexedDB's own copy of the same bytes must both fit.
  const estimate = await navigator.storage.estimate?.().catch(() => undefined);
  if (estimate?.quota !== undefined && estimate.usage !== undefined) {
    if (estimate.quota - estimate.usage < bytes * 2 + 64 * 2 ** 20) {
      throw new Error('not enough storage quota for scratch files');
    }
  }
  const root = await scratchRoot(true);
  const handle = await root.getDirectoryHandle(directory, { create: true });
  const open = new Set<SyncAccessHandle>();
  return {
    async create(name, size) {
      const file = await handle.getFileHandle(name, { create: true });
      const access = await (
        file as unknown as { createSyncAccessHandle(): Promise<SyncAccessHandle> }
      ).createSyncAccessHandle();
      open.add(access);
      if (size) {
        try {
          withSpace(() => access.truncate(size));
        } catch (error) {
          open.delete(access);
          try {
            access.close();
          } catch {
            // already unusable
          }
          throw error;
        }
      }
      return {
        write(chunk, at) {
          let written = 0;
          // A short write is legal; finish it.
          while (written < chunk.byteLength) {
            const n = withSpace(() =>
              access.write(written === 0 ? chunk : chunk.subarray(written), { at: at + written })
            );
            // Chrome on Android does not throw on a full disk: it returns its error
            // code, as an unsigned number (4294967288).
            if (!(n > 0 && n <= chunk.byteLength - written)) throw new NoSpaceError();
            written += n;
          }
        },
        close() {
          if (!open.delete(access)) return;
          try {
            access.flush();
          } finally {
            access.close();
          }
        }
      };
    },
    async discard() {
      for (const access of open) {
        try {
          access.close();
        } catch {
          // already unusable
        }
      }
      open.clear();
      await root.removeEntry(directory, { recursive: true }).catch(() => {});
    }
  };
}
