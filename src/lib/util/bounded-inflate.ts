/**
 * Unpacking bytes somebody else packed, without letting them say how much memory
 * that takes. The one gunzip of the app (a `.mokuro.gz` from a link, a cloud
 * folder or an archive), and what it shares with the archive import
 * (`import/archive-limits.ts`). Free of imports: workers use it too.
 */

/**
 * The largest OCR file (`.mokuro`, unpacked) the app reads. A page is 5–20 KB of
 * it, so this is a volume of six thousand pages at the very least.
 */
export const OCR_FILE_BYTES = 128 * 2 ** 20;

/**
 * Packed bytes given to an inflater at once. An inflater unpacks everything it
 * is given before anybody can look at the result, so this — not a declared
 * size, nor a limit checked afterwards — is what bounds the memory a lying file
 * gets hold of: about 1032 times this, twice that for the last piece of a chunk.
 * (Browsers hand out a file in pieces of up to 2 MiB, WebKit one in memory
 * whole: two pages of zeros behind honest-looking headers took 4.4 GB.)
 */
const INFLATE_INPUT_BYTES = 64 * 2 ** 10;

/**
 * `chunk` as the pieces an inflater may be given: views, no copies. A short
 * rest goes with the piece before it: Node's inflater reports a small write
 * done while it is still queued, and the caller then frees the chunk under it.
 */
export function* inflaterInput(chunk: Uint8Array<ArrayBuffer>) {
  let at = 0;
  for (; chunk.byteLength - at >= 2 * INFLATE_INPUT_BYTES; at += INFLATE_INPUT_BYTES) {
    yield chunk.subarray(at, at + INFLATE_INPUT_BYTES);
  }
  if (at < chunk.byteLength) yield chunk.subarray(at);
}

/** A pass-through that hands `readable`'s bytes on in pieces an inflater may be given. */
export function inflaterPieces(): TransformStream<Uint8Array, Uint8Array<ArrayBuffer>> {
  return new TransformStream({
    transform(chunk, controller) {
      for (const piece of inflaterInput(chunk as Uint8Array<ArrayBuffer>)) {
        controller.enqueue(piece);
      }
    }
  });
}

/** A file that unpacks past its limit: refused as a whole, never one bad entry to skip. */
export class UnpackedTooLargeError extends Error {
  constructor(limit: number) {
    super(
      `The file unpacks to more than ${Math.round(limit / 2 ** 20)} MB, far more than such a file holds`
    );
    this.name = 'UnpackedTooLargeError';
  }
}

/** The gzip file `blob` (OCR), unpacked. See `inflate`. */
export function gunzip(blob: Blob, limit = OCR_FILE_BYTES): Promise<Blob> {
  return inflate(blob, 'gzip', limit);
}

/**
 * `blob`, unpacked. Throws when it is not of that format, when it is damaged,
 * and (`UnpackedTooLargeError`) as soon as it yields more than `limit` bytes. The caller checks that the
 * browser has a `DecompressionStream`.
 */
export async function inflate(blob: Blob, format: CompressionFormat, limit: number): Promise<Blob> {
  let bytes = 0;
  let tooLarge: Error | null = null;
  const counted = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > limit) {
        tooLarge = new UnpackedTooLargeError(limit);
        throw tooLarge;
      }
      controller.enqueue(chunk);
    }
  });
  try {
    return await new Response(
      blob
        .stream()
        .pipeThrough(inflaterPieces())
        .pipeThrough(new DecompressionStream(format))
        .pipeThrough(counted)
    ).blob();
  } catch (error) {
    // Some engines replace a stream's error with one of their own.
    throw tooLarge ?? error;
  }
}
