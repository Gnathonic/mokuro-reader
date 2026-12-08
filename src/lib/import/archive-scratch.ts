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

/** One scratch file open for writing. */
export interface ScratchFileWriter {
  /** Write `bytes` at byte offset `at`. Synchronous: nothing interleaves. */
  write(bytes: Uint8Array, at: number): void;
  /** Flush and close. After this the file can be opened for reading. */
  close(): void;
}

/** A scratch directory open for writing. */
export interface ScratchWriter {
  /** Create file `name`; `size`, when given, is reserved up front. */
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
          access.truncate(size);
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
            const n = access.write(written === 0 ? chunk : chunk.subarray(written), {
              at: at + written
            });
            if (!(n > 0)) throw new Error('scratch file write failed');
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
