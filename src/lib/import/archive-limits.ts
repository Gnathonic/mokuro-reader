/**
 * What an archive may cost to open: the import's defence against archive bombs.
 *
 * Every number in a ZIP's headers is a claim. These are the rules that hold
 * whatever the headers say:
 *
 *  - An entry never yields more bytes than it DECLARES. Every lane counts the
 *    bytes it really produced and stops at the first one too many.
 *  - An entry never declares more than its data can hold. A stored byte is one
 *    byte and a deflated one at most 1032 (`MAX_DEFLATE_RATIO`), so a header
 *    claiming more is refused before a buffer of that size is asked for.
 *  - An archive, with everything nested in it, may only GROW so much
 *    (`ArchiveBudget`). Because of the two rules above, what its entries can
 *    produce is known from the directory alone (`entryByteLimit`, summed): a
 *    bomb is refused before its first byte is unpacked.
 *
 * The first two are about ONE entry — a damaged page is left out and the rest
 * imports, as always. The last one refuses the archive (`ArchiveRefusedError`).
 * A file that cannot be READ is neither: it fails the import
 * (`ArchiveUnreadableError`).
 *
 * Growth, not size: a volume of JPEGs or PNGs barely grows whether it is packed
 * or stored, so a legitimate archive may be as large as it likes. Entries that
 * share the same bytes of the file (an overlap bomb) need no rule of their own:
 * together they yield more than the file holds, and that is growth.
 *
 * Free of worker globals and of the app: the worker's half uses it too.
 */
import {
  BlobReader,
  type CreateReadableOptions,
  type Entry,
  type FileEntry,
  type ZipReader
} from '@zip.js/zip.js';
import { inflaterPieces } from '#lib/util/bounded-inflate.js';

/**
 * An archive (or everything nested in it) is more than an import will unpack.
 * Its message puts the reason first: the task list shows one short line of it.
 */
export class ArchiveRefusedError extends Error {
  override name = 'ArchiveRefusedError';
}

/**
 * The archive FILE (or a picked page's) could not be read: changed, moved or locked since it was
 * picked, or its disk went away. Not a damaged entry, which is left out while
 * the rest imports: here whatever comes next cannot be read either, so the
 * whole import fails instead of saving a volume with most of its pages missing.
 */
export class ArchiveUnreadableError extends Error {
  override name = 'ArchiveUnreadableError';

  constructor(cause: unknown) {
    super('Could not read all pages, so the volume was not added. Try again.', { cause });
  }
}

/** The device is full, and says so: a save can fail of it by other names too. */
export function isQuotaError(error: unknown): boolean {
  // Dexie wraps what ended a transaction.
  const { name, inner } = (error ?? {}) as { name?: string; inner?: { name?: string } };
  return name === 'QuotaExceededError' || inner?.name === 'QuotaExceededError';
}

/** Why not one of `entries` of archive `name` can be read, when their headers already say so. */
export function whyUnreadable(name: string, entries: FileEntry[]): string | null {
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

/** Of `pages`, all that archive `name` has, not one could be unpacked: no volume of nothing. */
export function noReadablePages(name: string, pages: FileEntry[]): ArchiveRefusedError {
  return new ArchiveRefusedError(
    whyUnreadable(name, pages) ??
      `No readable pages: every page of "${name}" is damaged, or the file is gone`
  );
}

/** Bytes of the archive itself: a read that fails, or ends too soon, is the file's fault. */
export async function readSource(archive: Blob, start: number, end: number): Promise<ArrayBuffer> {
  let bytes: ArrayBuffer;
  try {
    bytes = await archive.slice(start, end).arrayBuffer();
  } catch (error) {
    throw new ArchiveUnreadableError(error);
  }
  if (bytes.byteLength < Math.min(end, archive.size) - start) {
    throw new ArchiveUnreadableError(new Error('the file ended early'));
  }
  return bytes;
}

/** `source` as it is, but failing (or ending before `expected` bytes) as `ArchiveUnreadableError`. */
function sourceStream(
  source: ReadableStream<Uint8Array>,
  expected: number
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let seen = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (!done) {
            seen += value.byteLength;
            controller.enqueue(value);
          } else if (seen < expected) {
            throw new Error('the file ended early');
          } else {
            controller.close();
          }
        } catch (error) {
          controller.error(new ArchiveUnreadableError(error));
        }
      },
      cancel: (reason) => reader.cancel(reason)
    },
    { highWaterMark: 0 }
  );
}

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

/** The most bytes one byte of deflate can stand for: 258 bytes from 2 bits. */
const MAX_DEFLATE_RATIO = 1032;

/** Any archive may grow by this much, however small it is. */
export const GROWTH_FLOOR = 2 ** 30;
/**
 * …and beyond that by this many times the size of the file picked. OCR text
 * packs 10–20 to one, uncompressed page scans less; zeros pack 1030 to one.
 */
export const GROWTH_RATIO = 200;
/** …but never by more than this, whatever its size. */
export const GROWTH_CEILING = 64 * 2 ** 30;

/** Any archive may hold this many entries (some hundred volumes)… */
export const ENTRY_FLOOR = 100_000;
/** …and a larger file one for each this many of its bytes: pages are larger than that. */
export const BYTES_PER_ENTRY = 8 * 2 ** 10;
/** One listing never goes further: each entry takes about 6 KB of memory to list. */
export const LISTING_CEILING = 500_000;
/** An archive inside the archive counts as this many entries: each is an import of its own. */
export const NESTED_ARCHIVE_ENTRIES = 25;
/** Archives inside archives: a library of series packs of volumes is three. */
export const MAX_ARCHIVE_DEPTH = 8;

/** The most bytes a listing of `LISTING_CEILING` entries needs, long names included. */
export const LISTING_BYTES = 128 * 2 ** 20;

/**
 * The archive as zip.js reads it: entry data in pieces its inflater may be
 * given, and nothing of any length at once. Only the listing is read whole, and
 * zip.js does not go by the size the archive declares for it: one said to be
 * empty is read from its start to the end of the file, whatever lies between.
 */
export class ArchiveBlobReader extends BlobReader {
  override async readUint8Array(offset: number, length: number): Promise<Uint8Array> {
    if (Math.min(length, this.size - offset) > LISTING_BYTES) {
      throw new ArchiveRefusedError('Not a usable archive: its list of files is far too long.');
    }
    let bytes: Uint8Array;
    try {
      bytes = await super.readUint8Array(offset, length);
    } catch (error) {
      throw new ArchiveUnreadableError(error);
    }
    // A damaged directory can point before the start: that is no read of the file.
    if (offset >= 0 && bytes.byteLength < Math.min(length, this.size - offset)) {
      throw new ArchiveUnreadableError(new Error('the file ended early'));
    }
    return bytes;
  }

  override createReadable(options?: CreateReadableOptions): ReadableStream<Uint8Array> {
    const { offset = 0, size = this.size - offset } = options ?? {};
    const expected = Math.min(size, this.size - offset);
    return sourceStream(super.createReadable(options), expected).pipeThrough(inflaterPieces());
  }
}

/**
 * The most bytes of an archive's SMALL files (OCR, `series.json`, covers) held
 * in memory at once (`ArchiveReader.read`); `OCR_FILE_BYTES` is the most for one
 * of them. OCR text packs up to 20 to one, and beside its pages it is a small
 * part of the archive, so no honest archive comes near — while `GROWTH_RATIO`,
 * which is about what goes to disk, would let 25 MB fill 5 GB of memory.
 */
export function smallFilesLimit(archiveSize: number): number {
  return Math.min(Math.max(256 * 2 ** 20, archiveSize * 20), 2 ** 30);
}

/**
 * The most bytes an archive may unpack to where ALL of it is held in memory: a
 * download without scratch space. `ArchiveBudget` is about what goes to disk.
 * Pages barely grow, so what is added to the archive's own size is for the OCR.
 */
export function inMemoryLimit(archiveSize: number): number {
  return archiveSize + smallFilesLimit(archiveSize);
}

type SizedEntry = Pick<
  Entry,
  'compressionMethod' | 'encrypted' | 'compressedSize' | 'uncompressedSize'
>;

/**
 * The most bytes this entry can yield: what it declares, or what its data can
 * hold when that is less. `archiveSize` bounds a compressed size that is itself
 * nonsense.
 */
export function entryByteLimit(entry: SizedEntry, archiveSize = Infinity): number {
  const packed = Math.min(entry.compressedSize, archiveSize);
  if (entry.compressionMethod === METHOD_STORE) return Math.min(entry.uncompressedSize, packed);
  if (entry.compressionMethod === METHOD_DEFLATE) {
    return Math.min(entry.uncompressedSize, packed * MAX_DEFLATE_RATIO);
  }
  return entry.uncompressedSize;
}

/** Could this entry's data be as large as its header says? */
export function isSizePossible(entry: SizedEntry): boolean {
  return entry.uncompressedSize <= entryByteLimit(entry);
}

/** The bytes of one entry, gathered up to its declared size and not one further. */
export class EntryBytes {
  private out: Uint8Array<ArrayBuffer> | null = null;
  private at = 0;

  constructor(private readonly entry: SizedEntry) {
    if (!isSizePossible(entry)) {
      throw new Error('entry declares more than its data can hold');
    }
  }

  readonly write = (chunk: Uint8Array): void => {
    if (this.at + chunk.byteLength > this.entry.uncompressedSize) {
      throw new Error('entry is larger than its header says');
    }
    this.out ??= new Uint8Array(this.entry.uncompressedSize);
    this.out.set(chunk, this.at);
    this.at += chunk.byteLength;
  };

  /** All of it. Throws when bytes are missing. */
  finish(): ArrayBuffer {
    if (this.at !== this.entry.uncompressedSize) {
      throw new Error('entry is smaller than its header says');
    }
    return this.out?.buffer ?? new ArrayBuffer(0);
  }

  /** The buffer so far, for the caller to give back after a failure. */
  get partial(): ArrayBuffer | null {
    return this.out?.buffer ?? null;
  }
}

/**
 * One entry's bytes through zip.js, on this thread (a codec worker costs more
 * to start than a small entry to inflate, and is a heap of its own).
 */
export async function readEntryWithZipJs(entry: FileEntry): Promise<ArrayBuffer> {
  const bytes = new EntryBytes(entry);
  await entry.getData(new WritableStream<Uint8Array>({ write: bytes.write }), {
    useWebWorkers: false
  });
  return bytes.finish();
}

const GIB = 2 ** 30;
const gib = (bytes: number) => `${Math.round((bytes / GIB) * 10) / 10} GB`;

/**
 * What one picked archive and everything nested in it may still cost. Charged
 * per archive (`key`: its path through the nesting), so opening one again — a
 * second attempt at the same import — costs nothing more.
 */
export class ArchiveBudget {
  readonly growthLimit: number;
  readonly entryLimit: number;
  private readonly charges = new Map<string, { growth: number; entries: number }>();
  private growth = 0;
  private entries = 0;

  /** @param size bytes of the archive that was picked (or downloaded) */
  constructor(size: number) {
    this.growthLimit = Math.max(GROWTH_FLOOR, Math.min(size * GROWTH_RATIO, GROWTH_CEILING));
    this.entryLimit = Math.max(ENTRY_FLOOR, Math.floor(size / BYTES_PER_ENTRY));
  }

  /** Forget what the archive at `key` cost before: it is being opened anew. */
  refund(key: string): void {
    const before = this.charges.get(key);
    if (!before) return;
    this.charges.delete(key);
    this.growth -= before.growth;
    this.entries -= before.entries;
  }

  /** How many entries the next archive may list. */
  get entriesLeft(): number {
    return Math.min(this.entryLimit - this.entries, LISTING_CEILING);
  }

  /** Charge the archive at `key`, or refuse it: `name` is what the error calls it. */
  charge(key: string, name: string, cost: { growth: number; entries: number }): void {
    if (cost.entries > this.entriesLeft) throw tooManyEntries(name);
    if (this.growth + cost.growth > this.growthLimit) {
      throw new ArchiveRefusedError(
        `Unpacks to far too much: "${name}" would take over ${gib(this.growthLimit)} more than ` +
          `the size of the file. That is how a damaged or malicious archive looks.`
      );
    }
    this.charges.set(key, cost);
    this.growth += cost.growth;
    this.entries += cost.entries;
  }
}

function tooManyEntries(name: string): ArchiveRefusedError {
  return new ArchiveRefusedError(
    `Too many files: "${name}" holds more than an import can take. Split it into smaller archives.`
  );
}

/** Where an archive sits: the budget it shares, and its place in the nesting. */
export interface ArchiveOrigin {
  budget: ArchiveBudget;
  /** 0 for the archive that was picked. */
  depth: number;
  /** Its path through the archives around it (`nestedKey`). */
  key: string;
}

/**
 * The key of the archive `filename` inside the one at `key`. Each name carries
 * its length: it may hold any character, so no separator keeps two paths apart,
 * and two archives with one key would refund each other's cost.
 */
export function nestedKey(key: string, filename: string): string {
  return `${key}${filename.length}:${filename}`;
}

/**
 * List an archive's file entries (no directories; of two with one name, the
 * last) and charge what they can cost to `origin`. Throws `ArchiveRefusedError`
 * when that is too much, having unpacked nothing.
 */
export async function listWithinLimits(
  zip: ZipReader<unknown>,
  archive: { name: string; size: number },
  origin: ArchiveOrigin,
  isArchive: (filename: string) => boolean
): Promise<Map<string, FileEntry>> {
  if (origin.depth > MAX_ARCHIVE_DEPTH) {
    throw new ArchiveRefusedError(
      `Nested too deeply: "${archive.name}" is an archive inside more than ` +
        `${MAX_ARCHIVE_DEPTH} others.`
    );
  }
  origin.budget.refund(origin.key);
  const most = origin.budget.entriesLeft;
  let entries = 0;
  const byName = new Map<string, FileEntry>();
  // Entry by entry: the end record's count is a claim too, and a list of
  // millions would take the memory it is here to protect.
  for await (const entry of zip.getEntriesGenerator()) {
    if (++entries > most) throw tooManyEntries(archive.name);
    if (!entry.directory) byName.set(entry.filename, entry as FileEntry);
  }
  let yields = 0;
  for (const entry of byName.values()) {
    yields += entryByteLimit(entry, archive.size);
    if (isArchive(entry.filename)) entries += NESTED_ARCHIVE_ENTRIES;
  }
  origin.budget.charge(origin.key, archive.name, {
    growth: Math.max(0, yields - archive.size),
    entries
  });
  return byName;
}
