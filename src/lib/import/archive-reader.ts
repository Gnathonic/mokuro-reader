/**
 * Reading a ZIP/CBZ without carrying it through memory.
 *
 * An imported page ends up as a `File` in IndexedDB. The browser copies that
 * File's bytes from disk to disk by itself, so the import never needs to hold
 * them — as long as every page File it stores is a REFERENCE to bytes on disk.
 * `ArchiveReader.files()` makes such Files:
 *
 *  - A STORED entry (method 0) is already a contiguous run of bytes in the
 *    archive: its File is `archive.slice(start, end)`. Nothing is read, nothing
 *    is written.
 *  - Any other entry is inflated by a worker into scratch space on disk
 *    (`archive-scratch.ts`) and its File points there.
 *
 * So memory does not depend on the size of the archive, of a volume or of a
 * page: a page's bytes never exist as an ArrayBuffer on the main thread, and no
 * in-memory Blob is made of them (those count against the browser's blob
 * store, which on Android is a few percent of the disk — where
 * "NotReadableError" on large imports comes from).
 *
 * Three things bend that, all decided here:
 *
 *  - Not every engine stores what a Blob designates (`storesBlobsFaithfully`).
 *    One that does not gets neither slices nor scratch space: there every
 *    entry is handed over in memory, as every version before this did — but a
 *    volume at a time, and no faster than it is taken.
 *  - A small set of entries (`SMALL_SET_BYTES`) is cheaper to hand over in
 *    memory than to write to disk twice, and a constant is not a size that
 *    matters.
 *  - Memory is also what is left where scratch space cannot be had (private
 *    browsing, no quota, no worker).
 *
 * The central directory is read once per archive however many passes an import
 * makes over it (`readArchive` caches per Blob).
 */
import { ZipReader, type Entry, type FileEntry } from '@zip.js/zip.js';
import { OCR_FILE_BYTES } from '#lib/util/bounded-inflate.js';
import { generateUUID } from '#lib/util/uuid.js';
import {
  SCRATCH_FILE,
  entryDataOffset,
  inflateToBuffer,
  releaseBuffer,
  type InflateMessage,
  type InflateRequest
} from './archive-inflate';
import {
  ArchiveBlobReader,
  ArchiveBudget,
  ArchiveRefusedError,
  ArchiveUnreadableError,
  entryByteLimit,
  isSizePossible,
  listWithinLimits,
  nestedKey,
  readSource,
  smallFilesLimit,
  type ArchiveOrigin
} from './archive-limits';
import {
  leaseScratchDirectory,
  scratchFilesSupported,
  storedBlobsOutliveSources,
  type ScratchLease
} from './archive-scratch';
import { isArchiveExtension } from './types';

export interface ArchiveEntry {
  /** The entry's path inside the archive, forward slashes. */
  filename: string;
  /** Uncompressed size in bytes. */
  size: number;
}

export interface ArchiveFiles {
  /** Entry path → a File of its bytes. A damaged entry is absent. */
  files: Map<string, File>;
  /**
   * True when the Files lean on something the browser could let down — a
   * reference into the archive, scratch space — so a storage failure is worth
   * one retry with `careful`.
   */
  retryable: boolean;
  /**
   * Call once the Files are no longer needed AS REFERENCES — after they were
   * saved to IndexedDB (which copies them), or the import gave up. Removes the
   * scratch files behind them. Safe to call twice; never throws.
   */
  release: () => Promise<void>;
}

export interface ArchiveFilesOptions {
  onProgress?: (done: number, total: number) => void;
  /** The path every version before this took: every entry copied into memory, a few at a time. */
  careful?: boolean;
  /**
   * The caller only READS these Files while it holds them and stores none of
   * them (an archive found inside the archive, to be read in its turn). Then a
   * reference is as good as a copy on every engine — what
   * `storesBlobsFaithfully` rules out is storing one — so the entry is never
   * brought into memory just to be read again.
   */
  readOnly?: boolean;
}

export interface ArchiveReader {
  /** Every file entry (no directories), in archive order. */
  readonly entries: readonly ArchiveEntry[];
  /**
   * The bytes of SMALL entries (OCR files, `series.json`, a cover), in memory.
   * One larger than any of those (`OCR_FILE_BYTES`) is left out like a damaged
   * one; when together they are too much (`smallFilesLimit`) the archive is
   * refused (`ArchiveRefusedError`) before any is unpacked.
   */
  read(filenames: Iterable<string>): Promise<Map<string, ArrayBuffer>>;
  /** Files for entries of any size, without their bytes passing through memory. */
  files(filenames: Iterable<string>, options?: ArchiveFilesOptions): Promise<ArchiveFiles>;
}

/**
 * Does this engine's IndexedDB store exactly the bytes a file-backed Blob
 * designates, as a copy of its own, by the time the transaction completes?
 *
 * Blink and Gecko do. WebKit (seen in 27.2) does not, three ways: a SLICE of a
 * file is stored as the whole file — and still reads back correctly until the
 * page is reloaded, so it cannot be probed at run time; the copy is made some
 * time AFTER the transaction reports complete, so a scratch file removed
 * straight after the save can take the stored page with it for good; and until
 * a reload a stored Blob is served from its source.
 *
 * Known per engine, from `e2e/import/platform.spec.ts`, which fails the day
 * this list is wrong. An engine not on it is given only Blobs that own their
 * bytes.
 *
 * And per profile, asked at run time (`storedBlobsOutliveSources`): Blink in an
 * incognito window stores only a reference, and a page stored that way dies
 * with its source.
 */
export async function storesBlobsFaithfully(): Promise<boolean> {
  return engineStoresBlobsFaithfully() && (await storedBlobsOutliveSources());
}

function engineStoresBlobsFaithfully(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent ?? '';
  // Every browser on iOS is WebKit, whatever it calls itself — but none of them
  // say "Chrome/" or "Firefox/" (they are CriOS, FxiOS, EdgiOS).
  if (/\b(iPhone|iPad|iPod)\b/.test(ua)) return false;
  // "Chrome/", "HeadlessChrome/", "Chromium/": no word boundary before it.
  return /Chrom(e|ium)\/\d/.test(ua) || /\bFirefox\/\d/.test(ua);
}

/** Picked files read at once when they must be copied: each is whole in memory while it is. */
const OWN_CONCURRENCY = 4;

/**
 * Files the user picked (a folder, loose pages), as this engine can safely
 * store them. Where a stored File is a faithful copy by the time the save
 * completes, the picked files themselves: nothing is read. Elsewhere Files
 * that own their bytes — the rule `storesBlobsFaithfully` states, for the one
 * import that never went through an archive: on WebKit a volume imported from
 * a folder lost its pages when the folder was deleted afterwards (seen in
 * every release; `durability.spec.ts`, "gone-folder").
 */
export async function storableFiles(files: Map<string, File>): Promise<Map<string, File>> {
  if (typeof navigator === 'undefined' || (await storesBlobsFaithfully())) return files;
  const owned = new Map<string, File>();
  const entries = Array.from(files);
  let next = 0;
  const lane = async () => {
    while (next < entries.length) {
      const [path, file] = entries[next++];
      const bytes = await readSource(file, 0, file.size);
      owned.set(
        path,
        new File([bytes], file.name, { type: file.type, lastModified: file.lastModified })
      );
      // The File holds its own copy now.
      releaseBuffer(bytes);
    }
  };
  await Promise.all(Array.from({ length: Math.min(OWN_CONCURRENCY, entries.length) }, lane));
  // In the order they were given: a Map's order is the pages' order in places.
  return new Map(entries.map(([path]) => [path, owned.get(path)!]));
}

/** Throws `ArchiveUnreadableError` when one of `files` can no longer be read to its end. */
export async function assertReadable(files: Iterable<File>): Promise<void> {
  for (const file of files) await readSource(file, Math.max(0, file.size - 1), file.size);
}

/**
 * Entries adding up to no more than this are handed over in memory: writing a
 * few megabytes to scratch space and copying them again costs more than it
 * saves, and what it bounds is already bounded.
 */
export const SMALL_SET_BYTES = 64 * 2 ** 20;

/** Local headers read at once: each is a round trip to the browser process. */
const LOCATE_CONCURRENCY = 24;
/** Entries inflated at once when there is no worker (tests, very old browsers). */
const INLINE_INFLATE_CONCURRENCY = 4;
/**
 * Max uncompressed bytes per scratch worker run. Terminating the worker
 * between batches deterministically frees V8/SpiderMonkey JS/DOM wrapper heaps
 * and Chromium browser-process Blob handles that otherwise grow linearly across
 * multi-GiB archives even when every ArrayBuffer backing store is detached.
 */
const SCRATCH_BATCH_BYTES = 256 * 2 ** 20;

const basename = (path: string) => path.split('/').pop() || path;
const pageFile = (parts: BlobPart[], path: string) =>
  new File(parts, basename(path), { lastModified: Date.now() });

function isStored(entry: Entry): boolean {
  return (
    entry.compressionMethod === 0 &&
    !entry.encrypted &&
    entry.compressedSize === entry.uncompressedSize
  );
}

async function mapLimit<T>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length) await run(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

/** No worker (tests, very old browsers): inflate on this thread, a few at a time. */
async function inflateInline(
  archive: Blob,
  entries: FileEntry[],
  files: Map<string, File>,
  entryDone: () => void
): Promise<void> {
  await mapLimit(entries, INLINE_INFLATE_CONCURRENCY, async (entry) => {
    try {
      const bytes = await inflateToBuffer(archive, entry);
      files.set(entry.filename, pageFile([bytes], entry.filename));
    } catch (error) {
      if (error instanceof ArchiveUnreadableError) throw error;
      console.error(`Error extracting ${entry.filename}:`, error);
    }
    entryDone();
  });
}

/**
 * Run one worker pass over `entries`: into scratch space when `useScratch` and
 * a lease can be had (returns the lease), into memory otherwise (returns null).
 */
async function inflateBatchInWorker(
  archive: Blob,
  entries: FileEntry[],
  useScratch: boolean,
  files: Map<string, File>,
  progress: (done: number) => void
): Promise<ScratchLease | null> {
  const fileId = generateUUID();
  let lease: ScratchLease | null = null;
  if (useScratch) {
    lease = await leaseScratchDirectory(fileId).catch(() => null);
  }
  const worker = new Worker(new URL('../workers/unified-file-worker.ts', import.meta.url), {
    type: 'module'
  });
  try {
    const usedScratch = await new Promise<boolean>((resolve, reject) => {
      // No message: the worker's script did not load, as in a page still open from before an update.
      worker.onerror = ({ message }) =>
        reject(new Error(message ? `Worker error: ${message}` : 'Reload the page and try again.'));
      worker.onmessage = (event: MessageEvent<InflateMessage>) => {
        const message = event.data;
        if (message.type === 'inflate-progress') {
          progress(message.done);
        } else if (message.type === 'inflate-entry') {
          const bytes = message.data.byteLength;
          files.set(message.filename, pageFile([message.data], message.filename));
          // `new File([buffer])` copies the bytes into the browser's blob store
          // synchronously; detach the transferred buffer immediately so pages do
          // not sit twice in memory waiting for GC.
          releaseBuffer(message.data);
          worker.postMessage({ mode: 'inflate-ack', fileId, bytes });
        } else if (message.type === 'inflate-complete') {
          for (const name of message.failed) console.error(`Error extracting ${name}`);
          if (!message.scratch || !lease) return resolve(false);
          const held = lease;
          held.open(SCRATCH_FILE).then((scratch) => {
            for (const { filename, start, end } of message.placed) {
              files.set(filename, pageFile([scratch.slice(start, end)], filename));
            }
            resolve(true);
          }, reject);
        } else if (message.type === 'error') {
          reject(
            message.unreadable
              ? new ArchiveUnreadableError(message.error)
              : new Error(message.error || 'Archive extraction failed')
          );
        }
      };
      const request: InflateRequest & { mode: 'inflate-entries' } = {
        mode: 'inflate-entries',
        fileId,
        blob: archive,
        scratch: lease?.directory ?? null,
        entries: entries.map((entry) => ({ filename: entry.filename, offset: entry.offset }))
      };
      worker.postMessage(request);
    });
    if (!usedScratch) {
      await lease?.release();
      lease = null;
    }
    return lease;
  } catch (error) {
    await lease?.release();
    throw error;
  } finally {
    worker.terminate();
  }
}

/**
 * Have a worker produce `entries`: into scratch space (in bounded batches so
 * each worker isolate's wrapper heap is freed between batches) when asked to
 * and the browser has it, into memory otherwise. Returns a releaser for the
 * scratch leases held, or null when nothing is backed by scratch space.
 */
async function inflateInWorker(
  archive: Blob,
  entries: FileEntry[],
  useScratch: boolean,
  files: Map<string, File>,
  progress: (done: number) => void
): Promise<(() => Promise<void>) | null> {
  let scratchActive = useScratch && (await scratchFilesSupported());
  if (scratchActive) {
    // Check total quota up front so we do not write several batches to OPFS
    // only to run out of space partway through and fall back to memory.
    const totalBytes = entries.reduce((sum, entry) => sum + entry.uncompressedSize, 0);
    const estimate = await navigator.storage?.estimate?.().catch(() => undefined);
    if (estimate?.quota !== undefined && estimate.usage !== undefined) {
      if (estimate.quota - estimate.usage < totalBytes * 2 + 64 * 2 ** 20) {
        scratchActive = false;
      }
    }
  }

  const leases: ScratchLease[] = [];
  const releaseAll = async () => {
    const held = leases.splice(0);
    await Promise.all(held.map((lease) => lease.release()));
  };

  try {
    let index = 0;
    while (index < entries.length) {
      let batch: FileEntry[];
      if (scratchActive) {
        batch = [];
        let batchBytes = 0;
        while (index < entries.length) {
          const entry = entries[index];
          if (batch.length > 0 && batchBytes + entry.uncompressedSize > SCRATCH_BATCH_BYTES) break;
          batch.push(entry);
          batchBytes += entry.uncompressedSize;
          index++;
        }
      } else {
        batch = entries.slice(index);
        index = entries.length;
      }

      const base = index - batch.length;
      const lease = await inflateBatchInWorker(archive, batch, scratchActive, files, (done) => {
        progress(base + done);
      });
      if (lease) {
        leases.push(lease);
      } else {
        scratchActive = false;
      }
    }
    return leases.length > 0 ? releaseAll : null;
  } catch (error) {
    await releaseAll();
    throw error;
  }
}

const isArchivePath = (path: string) => isArchiveExtension(path.split('.').pop() || '');

/** Why not one of `entries` of archive `name` can be read, when their headers already say so. */
function whyUnreadable(name: string, entries: FileEntry[]): string | null {
  // Archivers leave empty files alone: they say nothing about the others.
  const filled = entries.filter((entry) => entry.uncompressedSize > 0);
  if (filled.length === 0) return null;
  if (filled.every((entry) => entry.encrypted)) {
    return `Protected with a password: "${name}" has to be unlocked before it can be imported`;
  }
  // Stored, deflate, deflate64: what zip.js reads.
  if (filled.every((entry) => ![0, 8, 9].includes(entry.compressionMethod))) {
    return `Unsupported compression: "${name}" has to be packed again as an ordinary ZIP`;
  }
  return null;
}

/**
 * Archives found inside archives (`ArchiveFilesOptions.readOnly`): they share
 * the budget of the one that was picked, so a bomb gains nothing by nesting.
 */
const origins = new WeakMap<Blob, ArchiveOrigin>();

async function openArchive(archive: Blob): Promise<ArchiveReader> {
  const name = archive instanceof File && archive.name ? archive.name : 'The archive';
  const origin = origins.get(archive) ?? {
    budget: new ArchiveBudget(archive.size),
    depth: 0,
    key: ''
  };
  let byName: Map<string, FileEntry>;
  try {
    byName = await listWithinLimits(
      new ZipReader(new ArchiveBlobReader(archive)),
      { name, size: archive.size },
      origin,
      isArchivePath
    );
  } catch (error) {
    if (error instanceof ArchiveRefusedError || error instanceof ArchiveUnreadableError) {
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Damaged or not a ZIP archive: "${name}" could not be opened (${reason})`, {
      cause: error
    });
  }
  const unreadable = whyUnreadable(name, [...byName.values()]);
  if (unreadable) throw new Error(unreadable);
  const entries: ArchiveEntry[] = Array.from(byName.values(), (entry) => ({
    filename: entry.filename,
    size: entry.uncompressedSize
  }));

  return {
    entries,

    async read(filenames) {
      const wanted: FileEntry[] = [];
      let total = 0;
      for (const filename of new Set(filenames)) {
        const entry = byName.get(filename);
        if (!entry) continue;
        const bytes = entryByteLimit(entry, archive.size);
        if (bytes > OCR_FILE_BYTES) {
          console.error(`Error reading ${filename}: far larger than an OCR file or a cover`);
          continue;
        }
        wanted.push(entry);
        total += bytes;
      }
      if (total > smallFilesLimit(archive.size)) {
        throw new ArchiveRefusedError(
          `Too much text: "${name}" holds more OCR than an import can keep in memory. ` +
            `Split it into smaller archives.`
        );
      }
      const out = new Map<string, ArrayBuffer>();
      for (const entry of wanted) {
        try {
          out.set(entry.filename, await inflateToBuffer(archive, entry));
        } catch (error) {
          if (error instanceof ArchiveUnreadableError) throw error;
          console.error(`Error reading ${entry.filename}:`, error);
        }
      }
      return out;
    },

    async files(filenames, options = {}) {
      const asked = [...new Set(filenames)]
        .map((filename) => byName.get(filename))
        .filter((entry): entry is FileEntry => entry !== undefined);
      // One that cannot be the size it claims must not count towards the space
      // the others need.
      const wanted = asked.filter((entry) => {
        if (isSizePossible(entry)) return true;
        console.error(`Error extracting ${entry.filename}: its header declares an impossible size`);
        return false;
      });
      const files = new Map<string, File>();
      const reference =
        !options.careful && (options.readOnly === true || (await storesBlobsFaithfully()));
      let done = 0;
      const report = () => options.onProgress?.(done, wanted.length);

      // Stored entries, by reference: one small read each, no bytes moved.
      const produce: FileEntry[] = [];
      if (reference) {
        await mapLimit(wanted, LOCATE_CONCURRENCY, async (entry) => {
          const start = !isStored(entry)
            ? null
            : entry.uncompressedSize === 0
              ? 0
              : await entryDataOffset(archive, entry);
          // Not stored, or a header that cannot be trusted: produced like the rest.
          if (start === null) {
            produce.push(entry);
            return;
          }
          files.set(
            entry.filename,
            pageFile([archive.slice(start, start + entry.uncompressedSize)], entry.filename)
          );
          done++;
        });
        report();
      } else {
        produce.push(...wanted);
      }
      const referenced = files.size > 0;

      let releaseScratch: (() => Promise<void>) | null = null;
      if (produce.length > 0) {
        const before = done;
        if (typeof Worker === 'undefined') {
          await inflateInline(archive, produce, files, () => {
            done++;
            report();
          });
        } else {
          const bytes = produce.reduce((sum, entry) => sum + entry.uncompressedSize, 0);
          releaseScratch = await inflateInWorker(
            archive,
            produce,
            reference && bytes > SMALL_SET_BYTES,
            files,
            (produced) => {
              done = before + produced;
              report();
            }
          );
          done = before + produce.length;
          report();
        }
      }

      if (options.readOnly) {
        for (const [filename, file] of files) {
          origins.set(file, {
            budget: origin.budget,
            depth: origin.depth + 1,
            key: nestedKey(origin.key, filename)
          });
        }
      } else if (files.size === 0 && asked.length > 0) {
        // Not one page: say why, rather than import a volume of nothing.
        await releaseScratch?.();
        throw new Error(
          whyUnreadable(name, asked) ??
            `No readable pages: every page of "${name}" is damaged, or the file is gone`
        );
      }

      return {
        files,
        retryable: referenced || releaseScratch !== null,
        release: async () => {
          await releaseScratch?.();
          releaseScratch = null;
        }
      };
    }
  };
}

const readers = new WeakMap<Blob, Promise<ArchiveReader>>();

/**
 * The reader for `archive`. Its central directory is read on the first call
 * and kept for as long as the Blob itself is alive, so the pre-import listing
 * and the import's own passes cost one read between them.
 */
export function readArchive(archive: Blob): Promise<ArchiveReader> {
  let reader = readers.get(archive);
  if (!reader) {
    reader = openArchive(archive);
    readers.set(archive, reader);
    // A failed open is not remembered: the next import of this file tries again.
    // A refusal is: it follows from the bytes, and listing them again is slow.
    reader.catch((error) => {
      if (!(error instanceof ArchiveRefusedError)) readers.delete(archive);
    });
  }
  return reader;
}
