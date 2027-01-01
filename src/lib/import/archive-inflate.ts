/**
 * The worker's half of `archive-reader.ts`: get a set of archive entries out of
 * the archive without the main thread ever holding their bytes.
 *
 * Into a scratch file when one can be had (`archive-scratch.ts`): every entry
 * at its own byte range, chunk by chunk, so no entry is ever whole in memory.
 * Into memory otherwise, one transferred ArrayBuffer per entry, and then never
 * more than a window's worth ahead of what the main thread has taken: the
 * worker waits for `inflate-ack` before it produces more.
 *
 * Free of worker globals (messages leave through `post`), so the same code
 * runs under test.
 */
import { ZipReader, type FileEntry } from '@zip.js/zip.js';
import {
  ArchiveBlobReader,
  ArchiveUnreadableError,
  EntryBytes,
  isSizePossible,
  readEntryWithZipJs,
  readSource
} from './archive-limits';
import { createScratchWriter, NoSpaceError, type ScratchWriter } from './archive-scratch';
import { inflaterInput } from '#lib/util/bounded-inflate.js';

export interface InflateRequest {
  fileId: string;
  blob: Blob;
  /** The scratch directory to put the bytes in, or null to hand them over in memory. */
  scratch: string | null;
  /** The entries wanted: path and local header offset, as the reader listed them. */
  entries: { filename: string; offset: number }[];
}

/** Where one entry ended up: bytes `start`…`end` of the scratch file. */
export interface PlacedEntry {
  filename: string;
  start: number;
  end: number;
}

export type InflateMessage =
  | { type: 'inflate-progress'; fileId: string; done: number; total: number }
  /** Memory mode: one entry's bytes (transferred). Answer with `inflate-ack`. */
  | { type: 'inflate-entry'; fileId: string; filename: string; data: ArrayBuffer }
  /** Everything wanted was handled. `scratch` names the directory `placed` is in. */
  | {
      type: 'inflate-complete';
      fileId: string;
      scratch: string | null;
      placed: PlacedEntry[];
      /** Entries that could not be read (corrupt, or not in the archive). */
      failed: string[];
    }
  /** `unreadable`: the archive file itself could not be read (`ArchiveUnreadableError`). */
  | { type: 'error'; fileId?: string; error: string; unreadable?: true };

/** The one file of a scratch directory. */
export const SCRATCH_FILE = 'data';
/**
 * Entries written at once into the scratch file. On one worker thread, deflate
 * is CPU-bound; 2 lanes overlap the async local-header / stream start of one
 * entry with the decompression of another while bounding live stream state.
 */
const SCRATCH_CONCURRENCY = 2;
/** Entries inflated at once into memory (each is whole in memory until it is taken). */
const MEMORY_CONCURRENCY = 2;
/** Bytes that may be posted (or reserved in flight) and not yet acknowledged before the worker waits. */
export const MEMORY_WINDOW = 16 * 2 ** 20;
/**
 * Staging buffer size per scratch lane: batches 16–64 KiB inflate chunks into
 * 256 KiB sequential OPFS writes (cutting Firefox OPFS write syscalls 16x and
 * Chromium's 4x).
 */
const SCRATCH_STAGE_BYTES = 256 * 2 ** 10;

/** Counts bytes handed to the main thread (or reserved in flight) and not yet taken. */
export class InflateGate {
  private outstanding = 0;
  private waiters: (() => void)[] = [];

  constructor(private readonly window = MEMORY_WINDOW) {}

  sent(bytes: number): void {
    this.outstanding += bytes;
  }

  acknowledged(bytes: number): void {
    this.outstanding = Math.max(0, this.outstanding - bytes);
    if (this.waiters.length > 0) {
      const waiting = this.waiters;
      this.waiters = [];
      for (const wake of waiting) wake();
    }
  }

  /**
   * Resolves once there is room in the window for `bytes` (0 = any room below
   * the window). An entry larger than the window still proceeds once nothing
   * else is outstanding, so a single oversized entry cannot deadlock.
   */
  async room(bytes = 0): Promise<void> {
    while (
      this.outstanding > 0 &&
      (bytes > 0 ? this.outstanding + bytes > this.window : this.outstanding >= this.window)
    ) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  /**
   * Wait until `bytes` fits in the window and reserve it atomically before
   * returning, so concurrent lanes cannot race between checking and sending.
   */
  async reserve(bytes: number): Promise<void> {
    while (
      this.outstanding > 0 &&
      (bytes > 0 ? this.outstanding + bytes > this.window : this.outstanding >= this.window)
    ) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.outstanding += bytes;
  }
}

async function mapLimit<T>(
  items: T[],
  limit: number,
  run: (item: T, lane: number) => Promise<void>
): Promise<void> {
  let next = 0;
  const lane = async (laneIndex: number) => {
    while (next < items.length) await run(items[next++], laneIndex);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, (_, i) => lane(i)));
}

/**
 * Give an ArrayBuffer's memory back NOW rather than waiting for GC. Two ways,
 * and which one works is the engine's business:
 *
 *  - `ArrayBuffer.prototype.transfer(0)` detaches the buffer in place. Enough
 *    in Gecko and WebKit.
 *  - Transferring it into a MessagePort whose other end is closed. What Blink
 *    needs, as measured: with `transfer(0)` the memory of a stream's chunks
 *    came back soon enough on desktop, but on Chrome 138 for Android (32-bit —
 *    the low-memory tablet this exists for) not before the worker ended. A
 *    1 GiB packed archive cost +540 MiB that way and +72 MiB this way
 *    (`e2e/import/memory.spec.ts`, on the device). Presumably the buffer's DOM
 *    wrapper keeps the memory until it is collected, and a transfer through
 *    the browser's own machinery is what tells it.
 *
 * Elsewhere the port is only the fallback, for engines without `transfer`.
 */
export const releaseBuffer: (buffer: ArrayBuffer) => void = (() => {
  const detach =
    typeof ArrayBuffer.prototype.transfer === 'function'
      ? (buffer: ArrayBuffer) => void buffer.transfer(0)
      : null;
  let send: ((buffer: ArrayBuffer) => void) | null = null;
  if (typeof MessageChannel === 'function') {
    const { port1, port2 } = new MessageChannel();
    port2.close();
    send = (buffer) => port1.postMessage(null, [buffer]);
  }
  const blink =
    typeof navigator !== 'undefined' && /Chrom(e|ium)\/\d/.test(navigator.userAgent ?? '');
  const release = blink ? (send ?? detach) : (detach ?? send);
  if (!release) return () => {};
  return (buffer) => {
    if (buffer.byteLength === 0) return;
    try {
      release(buffer);
    } catch {
      // already detached or non-transferable: nothing to give back
    }
  };
})();

/**
 * Release a chunk's backing ArrayBuffer only when `chunk` owns the entire
 * buffer: never detach a buffer that another view (or a shared pool) can still read.
 */
export function discard(chunk: Uint8Array): void {
  const buffer = chunk.buffer;
  if (
    !(buffer instanceof ArrayBuffer) ||
    chunk.byteOffset !== 0 ||
    chunk.byteLength !== buffer.byteLength ||
    buffer.byteLength === 0
  ) {
    return;
  }
  releaseBuffer(buffer);
}

const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const LOCAL_HEADER_SIZE = 30;

/**
 * Where an entry's bytes start in the archive: after its LOCAL header, whose
 * name and extra field lengths are its own (an archiver may write a different
 * extra field there than in the central directory). Null when the header is
 * not where the directory says, or the bytes would not fit in the archive.
 */
export async function entryDataOffset(
  archive: Blob,
  entry: { offset: number; compressedSize: number }
): Promise<number | null> {
  if (
    !Number.isSafeInteger(entry.offset) ||
    !Number.isSafeInteger(entry.compressedSize) ||
    entry.offset < 0 ||
    entry.compressedSize < 0 ||
    entry.offset + LOCAL_HEADER_SIZE > archive.size
  ) {
    return null;
  }
  const buf = await readSource(archive, entry.offset, entry.offset + LOCAL_HEADER_SIZE);
  const header = new DataView(buf);
  if (header.getUint32(0, true) !== LOCAL_HEADER_SIGNATURE) return null;
  const start =
    entry.offset + LOCAL_HEADER_SIZE + header.getUint16(26, true) + header.getUint16(28, true);
  return start + entry.compressedSize <= archive.size ? start : null;
}

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

export interface NativeInflateEntry {
  compressionMethod: number;
  encrypted: boolean;
  offset: number;
  compressedSize: number;
}

/**
 * Inflate a deflated entry with the browser's own inflater, fed straight from
 * the archive, handing each piece to `write` — and releasing every buffer, in
 * and out, as soon as it has been consumed. Returns false, having written
 * nothing, when this entry is not one it can do (the caller then goes through
 * zip.js): another method, encryption, no native inflater, a header it cannot
 * trust.
 */
export async function inflateNatively(
  archive: Blob,
  entry: NativeInflateEntry,
  write: (chunk: Uint8Array) => void
): Promise<boolean> {
  if (entry.compressionMethod !== METHOD_DEFLATE || entry.encrypted) return false;
  if (typeof DecompressionStream !== 'function' || typeof archive.stream !== 'function')
    return false;
  const start = await entryDataOffset(archive, entry);
  if (start === null) return false;
  // A valid raw deflate stream is at least 2 bytes (empty final block 0x03 0x00).
  if (entry.compressedSize === 0) {
    throw new Error('deflate entry has zero compressed bytes');
  }

  const source = archive
    .slice(start, start + entry.compressedSize)
    .stream()
    .getReader();
  const inflater = new DecompressionStream('deflate-raw');
  const sink = inflater.writable.getWriter();
  const inflated = inflater.readable.getReader();

  // The feeding side. Nothing below waits for it: whatever goes wrong here
  // reaches the reading side — a source that fails aborts the inflater, which
  // errors what is being read — and the output ending means all of it went in.
  // Above all nothing waits for `close()`: in WebKit that promise sometimes
  // never settles although the output has already ended (8 imports in 12
  // stalled on it, on a 240 KiB entry), and by then there is nothing left to
  // wait for.
  let feedError: unknown = null;
  let feedFailed = false;
  void (async () => {
    try {
      let fed = 0;
      for (;;) {
        const { done, value } = await source.read().catch((error) => {
          throw new ArchiveUnreadableError(error);
        });
        if (done) break;
        fed += value.byteLength;
        try {
          // Resolved once the inflater has taken the piece in, and room was made
          // for what came out of the one before: after the last, the chunk is ours to free.
          for (const piece of inflaterInput(value)) await sink.write(piece);
        } finally {
          discard(value);
        }
      }
      if (fed < entry.compressedSize) {
        throw new ArchiveUnreadableError(new Error('the file ended early'));
      }
      // A stream that ends too early fails here and errors the output with it.
      void sink.close().catch(() => {});
    } catch (error) {
      feedError = error;
      feedFailed = true;
      void source.cancel(error).catch(() => {});
      void sink.abort(error).catch(() => {});
    }
  })();

  try {
    for (;;) {
      const { done, value } = await inflated.read();
      if (done) break;
      try {
        write(value);
      } finally {
        discard(value);
      }
    }
  } catch (error) {
    // Stop both sides so neither is left waiting on the other.
    void inflated.cancel(error).catch(() => {});
    void source.cancel(error).catch(() => {});
    // The cause, when the output only failed because the input did.
    throw feedFailed ? feedError : error;
  }
  return true;
}

/** The scratch space itself failed: not one entry's fault. */
class ScratchFailure extends Error {}

type Post = (message: InflateMessage, transfer?: Transferable[]) => void;

/** Write `wanted` into the scratch file. Throws `NoSpaceError` or `ScratchFailure` when the scratch space gives out. */
async function toScratch(
  archive: Blob,
  wanted: FileEntry[],
  scratch: ScratchWriter,
  failed: string[],
  entryDone: () => void
): Promise<PlacedEntry[]> {
  const placed: PlacedEntry[] = [];
  let cursor = 0;
  const plan = wanted.map((entry) => {
    const start = cursor;
    cursor += entry.uncompressedSize;
    return { entry, start, end: cursor };
  });
  const out = await scratch.create(SCRATCH_FILE, cursor);
  let broken: unknown = null;
  let unreadable: ArchiveUnreadableError | null = null;

  const stages = Array.from(
    { length: Math.min(SCRATCH_CONCURRENCY, plan.length) },
    () => new Uint8Array(SCRATCH_STAGE_BYTES)
  );

  await mapLimit(plan, SCRATCH_CONCURRENCY, async ({ entry, start, end }, lane) => {
    if (broken || unreadable) return;
    let at = start;
    const stage = stages[lane];
    let staged = 0;

    const writeOut = (bytes: Uint8Array) => {
      try {
        out.write(bytes, at);
      } catch (error) {
        broken = error;
        throw error;
      }
      at += bytes.byteLength;
    };

    const flushStage = () => {
      if (staged === 0) return;
      const view = staged === stage.byteLength ? stage : stage.subarray(0, staged);
      staged = 0;
      writeOut(view);
    };

    const write = (chunk: Uint8Array) => {
      // An entry that inflates past its declared size would run into its neighbour.
      if (at + staged + chunk.byteLength > end) {
        throw new Error('entry is larger than its header says');
      }
      if (chunk.byteLength >= stage.byteLength) {
        flushStage();
        writeOut(chunk);
        return;
      }
      if (staged + chunk.byteLength > stage.byteLength) {
        flushStage();
      }
      stage.set(chunk, staged);
      staged += chunk.byteLength;
    };

    try {
      if (!(await inflateNatively(archive, entry, write))) {
        // On this thread: a codec worker per core is a garbage heap per core.
        // Never discard chunks from zip.js: it may pass views into internal buffers.
        await entry.getData(new WritableStream<Uint8Array>({ write }), { useWebWorkers: false });
      }
      flushStage();
      if (at !== end) throw new Error('entry is smaller than its header says');
      placed.push({ filename: entry.filename, start, end });
    } catch (error) {
      staged = 0;
      if (broken) return;
      if (error instanceof ArchiveUnreadableError) {
        unreadable = error;
        return;
      }
      console.error(`Worker: Error extracting ${entry.filename}:`, error);
      failed.push(entry.filename);
    }
    entryDone();
  });

  for (const stage of stages) discard(stage);
  if (unreadable) throw unreadable;
  if (broken) throw broken instanceof NoSpaceError ? broken : new ScratchFailure(String(broken));
  out.close();
  return placed;
}

/**
 * Produce one entry's uncompressed bytes in a single ArrayBuffer without
 * spawning zip.js codec workers or allocating an extra concatenation copy.
 * Never more of them than the entry declares.
 */
export async function inflateToBuffer(archive: Blob, entry: FileEntry): Promise<ArrayBuffer> {
  if (
    entry.compressionMethod === METHOD_STORE &&
    !entry.encrypted &&
    entry.compressedSize === entry.uncompressedSize
  ) {
    if (entry.uncompressedSize === 0) return new ArrayBuffer(0);
    const start = await entryDataOffset(archive, entry);
    if (start !== null) {
      return readSource(archive, start, start + entry.uncompressedSize);
    }
  }

  const bytes = new EntryBytes(entry);
  try {
    if (await inflateNatively(archive, entry, bytes.write)) return bytes.finish();
  } catch (error) {
    if (bytes.partial) releaseBuffer(bytes.partial);
    throw error;
  }

  // Another compression method, encryption, an untrusted local header, no DecompressionStream.
  return readEntryWithZipJs(entry);
}

export async function inflateEntries(
  request: InflateRequest,
  post: Post,
  gate: InflateGate
): Promise<void> {
  const { fileId, blob } = request;
  const zip = new ZipReader(new ArchiveBlobReader(blob));
  try {
    const byPlace = new Map<string, FileEntry>();
    for (const entry of await zip.getEntries()) {
      if (!entry.directory) byPlace.set(`${entry.offset}:${entry.filename}`, entry as FileEntry);
    }
    const missing: string[] = [];
    const wanted: FileEntry[] = [];
    for (const { filename, offset } of request.entries) {
      const entry = byPlace.get(`${offset}:${filename}`);
      // One that cannot be the size it claims is left out here, before room is
      // reserved for that size.
      if (entry && isSizePossible(entry)) wanted.push(entry);
      else missing.push(filename);
    }

    let done = 0;
    let lastReport = 0;
    const progress = (force = false) => {
      const now = Date.now();
      if (!force && now - lastReport < 100) return;
      lastReport = now;
      post({ type: 'inflate-progress', fileId, done, total: wanted.length });
    };

    if (request.scratch) {
      const total = wanted.reduce((sum, entry) => sum + entry.uncompressedSize, 0);
      let scratch: ScratchWriter | null = null;
      try {
        scratch = await createScratchWriter(request.scratch, total);
        const failed = [...missing];
        const placed = await toScratch(blob, wanted, scratch, failed, () => {
          done++;
          progress();
        });
        progress(true);
        post({ type: 'inflate-complete', fileId, scratch: request.scratch, placed, failed });
        return;
      } catch (error) {
        await scratch?.discard();
        if (error instanceof ArchiveUnreadableError) throw error;
        // Nor could the save find room for these pages. In memory they only seem
        // to fit: Chrome moves them to the same disk, and cannot read them back.
        if (error instanceof NoSpaceError) throw error;
        // No scratch space, or it broke part-way: start over, in memory.
        console.warn('Worker: scratch files unavailable, extracting to memory:', error);
        done = 0;
      }
    }

    const failed = [...missing];
    await mapLimit(wanted, MEMORY_CONCURRENCY, async (entry) => {
      const reserved =
        Number.isSafeInteger(entry.uncompressedSize) && entry.uncompressedSize > 0
          ? entry.uncompressedSize
          : 0;
      await gate.reserve(reserved);
      let held = reserved;
      let posted = false;
      try {
        const data = await inflateToBuffer(blob, entry);
        // Reconcile the reservation against the exact transferred byteLength,
        // which is what the main thread echoes back in `inflate-ack`.
        const diff = data.byteLength - held;
        if (diff > 0) gate.sent(diff);
        else if (diff < 0) gate.acknowledged(-diff);
        held = data.byteLength;
        post({ type: 'inflate-entry', fileId, filename: entry.filename, data }, [data]);
        posted = true;
      } catch (error) {
        if (!posted) gate.acknowledged(held);
        if (error instanceof ArchiveUnreadableError) throw error;
        console.error(`Worker: Error extracting ${entry.filename}:`, error);
        failed.push(entry.filename);
      }
      done++;
      progress();
    });
    progress(true);
    post({ type: 'inflate-complete', fileId, scratch: null, placed: [], failed });
  } finally {
    await zip.close().catch(() => {});
  }
}
