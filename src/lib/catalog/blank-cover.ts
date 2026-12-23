import { sniffRasterImageType } from '#lib/util/raster-image.js';

/**
 * A blank cover: a wholly transparent WebP, drawn as a black box (#422). Some browsers read
 * an accelerated canvas back as zeros, and every cover they made is one. A page that is
 * really black is opaque.
 *
 * Decided from the file's bytes, NEVER from a canvas: a browser with the fault reads zeros
 * for every image, and would condemn the good covers too.
 */

/**
 * The sizes a blank cover can have. The largest a browser makes, 250×350 with a colour
 * profile, is 752 bytes; under 29 a file does not hold the bytes looked at.
 */
const MIN_BYTES = 29;
const MAX_BYTES = 800;

/**
 * How the stream of an all-zero picture starts, whatever its dimensions: one palette, of one
 * colour, zero in every channel. Any index past a palette decodes to zero as well, so no
 * pixel after it can be anything else. Alpha 1 of 255 already changes the second byte.
 */
const ZERO_PALETTE = [0x07, 0x10, 0x11, 0x11];

/** Can a file of this size be a blank cover? The free half of {@link isBlankCover}. */
export function mayBeBlankCover(size: number | undefined): boolean {
  return size !== undefined && size >= MIN_BYTES && size <= MAX_BYTES;
}

function isTransparentWebP(bytes: Uint8Array): boolean {
  if (sniffRasterImageType(bytes) !== 'image/webp') return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 12; at + 8 <= bytes.length;) {
    const tag = String.fromCharCode(...bytes.subarray(at, at + 4));
    const size = view.getUint32(at + 4, true);
    const data = bytes.subarray(at + 8, at + 8 + size);
    const zeroFrom = (start: number) => ZERO_PALETTE.every((byte, i) => data[start + i] === byte);
    // The alpha plane of a lossy picture, itself lossless (method 1).
    if (tag === 'ALPH') return (data[0] & 3) === 1 && zeroFrom(1);
    // A lossless picture: signature, dimensions, and the bit that says it has alpha.
    if (tag === 'VP8L') return data[0] === 0x2f && (data[4] & 0x10) !== 0 && zeroFrom(5);
    at += 8 + size + (size % 2);
  }
  return false;
}

/** Is this a blank cover? A file that cannot be read is not known to be one. */
export async function isBlankCover(cover: Blob | null | undefined): Promise<boolean> {
  if (!cover || !mayBeBlankCover(cover.size)) return false;
  try {
    return isTransparentWebP(new Uint8Array(await cover.arrayBuffer()));
  } catch {
    return false;
  }
}
