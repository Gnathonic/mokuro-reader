export interface ImageSize {
  /** Pixel width as a browser reports it after decoding (`createImageBitmap(blob).width`). */
  width: number;
  height: number;
  /** The container format the bytes are in (not the file extension). */
  format: 'png' | 'jpeg' | 'webp' | 'gif' | 'bmp' | 'avif' | 'jxl' | 'tiff';
}

export type ImageSizeResult = ImageSize | { needMore: number } | null;

const MAX_DIMENSION = 1_000_000;
const INITIAL_READ_BYTES = 4096;
const MAX_EXTRA_READS = 3;
const MAX_TOTAL_BYTES = 1024 * 1024; // 1 MiB
const JPEG_READ_GRANULARITY = 64 * 1024; // 64 KiB
const MAX_SAFE_BOX_SIZE = Number.MAX_SAFE_INTEGER;

// Signatures
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JXL_CONTAINER_SIG = [
  0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a
] as const;
const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00] as const; // "Exif\0\0"
const ICC_PROFILE_HEADER = [
  0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00
] as const; // "ICC_PROFILE\0"

function matchBytes(buf: Uint8Array, offset: number, sig: readonly number[]): boolean {
  if (offset < 0 || offset + sig.length > buf.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (buf[offset + i] !== sig[i]) return false;
  }
  return true;
}

function readFourCC(buf: Uint8Array, offset: number): string {
  return String.fromCharCode(buf[offset], buf[offset + 1], buf[offset + 2], buf[offset + 3]);
}

function validSize(width: number, height: number, format: ImageSize['format']): ImageSize | null {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_DIMENSION ||
    height > MAX_DIMENSION
  ) {
    return null;
  }
  return { width, height, format };
}

function askNeedMore(
  minNeeded: number,
  preferred: number,
  headLen: number,
  fileSize: number
): { needMore: number } | null {
  if (!Number.isFinite(minNeeded) || minNeeded > fileSize || headLen >= fileSize) {
    return null;
  }
  const target = Math.min(fileSize, Math.max(minNeeded, preferred));
  if (!Number.isSafeInteger(target) || target <= headLen) {
    return null;
  }
  return { needMore: target };
}

function roundUp(value: number, granularity: number): number {
  return Math.ceil(value / granularity) * granularity;
}

// ---------------------------------------------------------------------------
// PNG (and APNG)
// ---------------------------------------------------------------------------

function parsePng(head: Uint8Array, view: DataView, fileSize: number): ImageSizeResult {
  if (head.length < 24) {
    return askNeedMore(24, 24, head.length, fileSize);
  }
  const ihdrLen = view.getUint32(8, false);
  if (ihdrLen !== 13 || readFourCC(head, 12) !== 'IHDR') {
    return null;
  }
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return validSize(width, height, 'png');
}

// ---------------------------------------------------------------------------
// GIF (GIF87a / GIF89a)
// ---------------------------------------------------------------------------

function parseGif(head: Uint8Array, view: DataView, fileSize: number): ImageSizeResult {
  if (head.length < 10) {
    return askNeedMore(10, 10, head.length, fileSize);
  }
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  return validSize(width, height, 'gif');
}

// ---------------------------------------------------------------------------
// BMP
// ---------------------------------------------------------------------------

function parseBmp(head: Uint8Array, view: DataView, fileSize: number): ImageSizeResult {
  if (head.length < 18) {
    return askNeedMore(22, 26, head.length, fileSize);
  }
  const dibSize = view.getUint32(14, true);
  if (dibSize === 12) {
    if (head.length < 22) {
      return askNeedMore(22, 22, head.length, fileSize);
    }
    const width = view.getUint16(18, true);
    const height = view.getUint16(20, true);
    return validSize(width, height, 'bmp');
  }
  if (dibSize >= 40) {
    if (head.length < 26) {
      return askNeedMore(26, 26, head.length, fileSize);
    }
    const width = view.getInt32(18, true);
    const rawHeight = view.getInt32(22, true);
    // Negative height means top-down DIB; INT32_MIN has no positive int32 counterpart.
    if (rawHeight === -2147483648) return null;
    const height = Math.abs(rawHeight);
    return validSize(width, height, 'bmp');
  }
  return null;
}

// ---------------------------------------------------------------------------
// WebP (VP8 / VP8L / VP8X)
// ---------------------------------------------------------------------------

function parseWebp(head: Uint8Array, view: DataView, fileSize: number): ImageSizeResult {
  if (head.length < 20) {
    return askNeedMore(20, 30, head.length, fileSize);
  }
  const chunkType = readFourCC(head, 12);
  const chunkSize = view.getUint32(16, true);

  if (chunkType === 'VP8 ') {
    if (chunkSize < 10) return null;
    if (head.length < 30) {
      return askNeedMore(30, 30, head.length, fileSize);
    }
    // Bit 0 of the 3-byte frame tag must be 0 (keyframe).
    if ((head[20] & 0x01) !== 0) return null;
    // VP8 keyframe start code: 0x9d 0x01 0x2a at chunk data +3 (bytes 23..25).
    if (head[23] !== 0x9d || head[24] !== 0x01 || head[25] !== 0x2a) return null;
    const width = view.getUint16(26, true) & 0x3fff;
    const height = view.getUint16(28, true) & 0x3fff;
    return validSize(width, height, 'webp');
  }

  if (chunkType === 'VP8L') {
    if (chunkSize < 5) return null;
    if (head.length < 25) {
      return askNeedMore(25, 25, head.length, fileSize);
    }
    if (head[20] !== 0x2f) return null;
    const bits = view.getUint32(21, true);
    // Top 3 bits (bits 29..31) are version_number, which must be 0 per RFC 9649.
    if (bits >>> 29 !== 0) return null;
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return validSize(width, height, 'webp');
  }

  if (chunkType === 'VP8X') {
    if (chunkSize < 10) return null;
    if (head.length < 30) {
      return askNeedMore(30, 30, head.length, fileSize);
    }
    const flags = head[20];
    // Bit 3 (0x08) is the EXIF flag: browser orientation handling varies, so fall back to decode.
    if ((flags & 0x08) !== 0) return null;
    const width = (head[24] | (head[25] << 8) | (head[26] << 16)) + 1;
    const height = (head[27] | (head[28] << 8) | (head[29] << 16)) + 1;
    return validSize(width, height, 'webp');
  }

  return null;
}

// ---------------------------------------------------------------------------
// EXIF orientation helper (used by JPEG APP1)
// ---------------------------------------------------------------------------

type ExifOrientationResult =
  { kind: 'ok'; swap: boolean } | { kind: 'needMore'; needed: number } | { kind: 'invalid' };

function parseExifOrientation(
  head: Uint8Array,
  view: DataView,
  tiffStart: number,
  segEnd: number
): ExifOrientationResult {
  const tiffLen = segEnd - tiffStart;
  if (tiffLen < 8) return { kind: 'invalid' };
  if (tiffStart + 8 > head.length) {
    return { kind: 'needMore', needed: tiffStart + 8 };
  }

  let littleEndian: boolean;
  if (head[tiffStart] === 0x49 && head[tiffStart + 1] === 0x49) {
    littleEndian = true;
  } else if (head[tiffStart] === 0x4d && head[tiffStart + 1] === 0x4d) {
    littleEndian = false;
  } else {
    return { kind: 'invalid' };
  }

  const magic = view.getUint16(tiffStart + 2, littleEndian);
  if (magic !== 42) return { kind: 'invalid' };

  const ifd0Offset = view.getUint32(tiffStart + 4, littleEndian);
  if (ifd0Offset < 8 || ifd0Offset + 2 > tiffLen) {
    return { kind: 'invalid' };
  }
  if (tiffStart + ifd0Offset + 2 > head.length) {
    return { kind: 'needMore', needed: tiffStart + ifd0Offset + 2 };
  }

  const entryCount = view.getUint16(tiffStart + ifd0Offset, littleEndian);
  const entriesStart = ifd0Offset + 2;
  const entriesEnd = entriesStart + entryCount * 12;
  if (entriesEnd > tiffLen) {
    return { kind: 'invalid' };
  }
  if (tiffStart + entriesEnd > head.length) {
    return { kind: 'needMore', needed: tiffStart + entriesEnd };
  }

  for (let i = 0; i < entryCount; i++) {
    const e = tiffStart + entriesStart + i * 12;
    const tag = view.getUint16(e, littleEndian);
    if (tag === 0x0112) {
      const type = view.getUint16(e + 2, littleEndian);
      const count = view.getUint32(e + 4, littleEndian);
      if (type === 3 && count === 1) {
        // TIFF SHORT with count 1 is always stored in the first 2 bytes of the 4-byte value field.
        const orientation = view.getUint16(e + 8, littleEndian);
        return { kind: 'ok', swap: orientation >= 5 && orientation <= 8 };
      }
      return { kind: 'ok', swap: false };
    }
  }

  return { kind: 'ok', swap: false };
}

// ---------------------------------------------------------------------------
// JPEG
// ---------------------------------------------------------------------------

function isSofMarker(marker: number): boolean {
  return (
    marker >= 0xc0 &&
    marker <= 0xcf &&
    marker !== 0xc4 && // DHT
    marker !== 0xc8 && // JPG (reserved)
    marker !== 0xcc // DAC
  );
}

function jpegNeedMore(
  minNeeded: number,
  preferred: number,
  headLen: number,
  fileSize: number
): { needMore: number } | null {
  return askNeedMore(minNeeded, roundUp(preferred, JPEG_READ_GRANULARITY), headLen, fileSize);
}

function parseJpeg(head: Uint8Array, view: DataView, fileSize: number): ImageSizeResult {
  let offset = 2; // Skip SOI (FF D8)
  let sawExifApp1 = false;
  let swapFromExif = false;

  while (offset < fileSize) {
    if (offset >= head.length) {
      return jpegNeedMore(offset + 2, offset + 20, head.length, fileSize);
    }

    const segmentStart = offset;
    if (head[offset] !== 0xff) {
      return null;
    }

    // Skip 0xFF marker prefix and any 0xFF fill bytes.
    while (offset < head.length && head[offset] === 0xff) {
      offset++;
    }
    if (offset >= head.length) {
      return jpegNeedMore(offset + 1, segmentStart + 20, head.length, fileSize);
    }

    const marker = head[offset];
    offset++;

    if (marker === 0x00) {
      // Byte-stuffed zero is invalid outside entropy-coded scan data.
      return null;
    }
    if (marker === 0xd9 || marker === 0xda) {
      // EOI or SOS reached without finding an SOF marker.
      return null;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      // Standalone markers (TEM, RST0..RST7) carry no length field.
      continue;
    }
    if (marker === 0xd8) {
      // Unexpected second SOI at top level.
      return null;
    }

    // Every other marker has a 2-byte big-endian length (including the 2 length bytes).
    if (offset + 2 > head.length) {
      return jpegNeedMore(offset + 2, segmentStart + 20, head.length, fileSize);
    }
    const segLen = view.getUint16(offset, false);
    if (segLen < 2) {
      return null;
    }
    const segEnd = offset + segLen;
    if (segEnd > fileSize) {
      return null;
    }

    if (isSofMarker(marker)) {
      // SOF layout from start of length field:
      // +0..+1: Lf (length), +2: P (precision), +3..+4: Y (height), +5..+6: X (width)
      if (segLen < 7) return null;
      if (offset + 7 > head.length) {
        return jpegNeedMore(offset + 7, segmentStart + 20, head.length, fileSize);
      }
      const height = view.getUint16(offset + 3, false);
      const width = view.getUint16(offset + 5, false);
      // Height 0 means DNL-defined height (determined later in the scan); fall back to decode.
      if (height === 0 || width === 0) return null;
      return swapFromExif ? validSize(height, width, 'jpeg') : validSize(width, height, 'jpeg');
    }

    // First APP1 segment starting with "Exif\0\0" carries EXIF orientation.
    if (marker === 0xe1 && !sawExifApp1 && segLen >= 8) {
      if (offset + 8 > head.length) {
        return jpegNeedMore(offset + 8, segEnd + 20, head.length, fileSize);
      }
      if (matchBytes(head, offset + 2, EXIF_HEADER)) {
        sawExifApp1 = true;
        const exif = parseExifOrientation(head, view, offset + 8, segEnd);
        if (exif.kind === 'invalid') {
          return null;
        }
        if (exif.kind === 'needMore') {
          return jpegNeedMore(
            exif.needed,
            Math.max(exif.needed, segEnd + 20),
            head.length,
            fileSize
          );
        }
        swapFromExif = exif.swap;
      }
    }

    // Multi-chunk ICC profiles in APP2 ("ICC_PROFILE\0" + chunkNo + totalChunks) can span
    // several 64 KiB segments (since JPEG segment lengths are 16-bit). Use totalChunks to
    // jump past all remaining ICC chunks in a single extra read.
    if (marker === 0xe2 && segEnd > head.length && segLen >= 16 && offset + 16 <= head.length) {
      if (matchBytes(head, offset + 2, ICC_PROFILE_HEADER)) {
        const chunkNo = head[offset + 14];
        const totalChunks = head[offset + 15];
        if (chunkNo >= 1 && totalChunks > chunkNo) {
          const remaining = totalChunks - chunkNo;
          const estimatedEnd = segEnd + remaining * segLen + 20;
          return jpegNeedMore(segEnd + 2, estimatedEnd, head.length, fileSize);
        }
      }
    }

    offset = segEnd;
    if (offset > head.length) {
      return jpegNeedMore(offset + 2, offset + 20, head.length, fileSize);
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// ISO-BMFF box helper (shared by AVIF and JXL container)
// ---------------------------------------------------------------------------

type BoxHeaderResult =
  | {
      kind: 'ok';
      type: string;
      headerSize: number;
      payloadStart: number;
      boxEnd: number;
    }
  | { kind: 'needMore'; minNeeded: number }
  | { kind: 'invalid' };

function readBoxHeader(
  head: Uint8Array,
  view: DataView,
  offset: number,
  containerEnd: number
): BoxHeaderResult {
  if (offset + 8 > containerEnd) return { kind: 'invalid' };
  if (offset + 8 > head.length) return { kind: 'needMore', minNeeded: offset + 8 };

  const rawSize = view.getUint32(offset, false);
  const type = readFourCC(head, offset + 4);
  let headerSize = 8;
  let boxSize: number;

  if (rawSize === 1) {
    if (offset + 16 > containerEnd) return { kind: 'invalid' };
    if (offset + 16 > head.length) return { kind: 'needMore', minNeeded: offset + 16 };
    const hi = view.getUint32(offset + 8, false);
    const lo = view.getUint32(offset + 12, false);
    // Guard against 64-bit sizes beyond JS safe integer range.
    if (hi > 0x001fffff) return { kind: 'invalid' };
    boxSize = hi * 0x100000000 + lo;
    headerSize = 16;
    if (boxSize < 16 || boxSize > MAX_SAFE_BOX_SIZE) return { kind: 'invalid' };
  } else if (rawSize === 0) {
    boxSize = containerEnd - offset;
    if (boxSize < 8) return { kind: 'invalid' };
  } else {
    if (rawSize < 8) return { kind: 'invalid' };
    boxSize = rawSize;
  }

  if (type === 'uuid') {
    headerSize += 16;
    if (boxSize < headerSize) return { kind: 'invalid' };
  }

  const boxEnd = offset + boxSize;
  if (boxEnd > containerEnd || boxEnd <= offset) {
    return { kind: 'invalid' };
  }

  return {
    kind: 'ok',
    type,
    headerSize,
    payloadStart: offset + headerSize,
    boxEnd
  };
}

// ---------------------------------------------------------------------------
// AVIF (ISO-BMFF with `avif` / `avis` brand)
// ---------------------------------------------------------------------------

type IpcoProp =
  | { kind: 'ispe'; width: number; height: number }
  | { kind: 'irot'; angle: number }
  | { kind: 'clap' }
  | { kind: 'other' };

function parseAvifMeta(
  head: Uint8Array,
  view: DataView,
  metaPayloadStart: number,
  metaEnd: number
): ImageSize | null {
  // `meta` is a FullBox: 4 bytes version/flags before child boxes.
  if (metaEnd - metaPayloadStart < 4) return null;
  if (head[metaPayloadStart] !== 0) return null;

  let primaryItemId: number | null = null;
  let iprpStart: number | null = null;
  let iprpEnd: number | null = null;

  let pos = metaPayloadStart + 4;
  while (pos < metaEnd) {
    const box = readBoxHeader(head, view, pos, metaEnd);
    if (box.kind !== 'ok') return null;

    if (box.type === 'pitm') {
      if (primaryItemId !== null) return null; // Duplicate pitm is ambiguous.
      const pLen = box.boxEnd - box.payloadStart;
      if (pLen < 6) return null;
      const version = head[box.payloadStart];
      if (version === 0) {
        primaryItemId = view.getUint16(box.payloadStart + 4, false);
      } else if (version === 1) {
        if (pLen < 8) return null;
        primaryItemId = view.getUint32(box.payloadStart + 4, false);
      } else {
        return null;
      }
    } else if (box.type === 'iprp') {
      if (iprpStart !== null) return null;
      iprpStart = box.payloadStart;
      iprpEnd = box.boxEnd;
    }

    pos = box.boxEnd;
  }

  if (primaryItemId === null || iprpStart === null || iprpEnd === null) {
    return null;
  }

  // Parse `iprp` children: one `ipco` and one or more `ipma` boxes.
  let props: IpcoProp[] | null = null;
  const ipmaRanges: Array<{ start: number; end: number }> = [];

  pos = iprpStart;
  while (pos < iprpEnd) {
    const box = readBoxHeader(head, view, pos, iprpEnd);
    if (box.kind !== 'ok') return null;

    if (box.type === 'ipco') {
      if (props !== null) return null;
      props = [];
      let pPos = box.payloadStart;
      while (pPos < box.boxEnd) {
        const propBox = readBoxHeader(head, view, pPos, box.boxEnd);
        if (propBox.kind !== 'ok') return null;

        const propLen = propBox.boxEnd - propBox.payloadStart;
        if (propBox.type === 'ispe') {
          // FullBox: 4 bytes version/flags + 4 bytes width + 4 bytes height.
          if (propLen < 12 || head[propBox.payloadStart] !== 0) return null;
          const width = view.getUint32(propBox.payloadStart + 4, false);
          const height = view.getUint32(propBox.payloadStart + 8, false);
          props.push({ kind: 'ispe', width, height });
        } else if (propBox.type === 'irot') {
          // ItemProperty (NOT a FullBox): 1 byte, angle in low 2 bits.
          if (propLen !== 1) return null;
          props.push({ kind: 'irot', angle: head[propBox.payloadStart] & 0x03 });
        } else if (propBox.type === 'clap') {
          props.push({ kind: 'clap' });
        } else {
          props.push({ kind: 'other' });
        }

        pPos = propBox.boxEnd;
      }
    } else if (box.type === 'ipma') {
      ipmaRanges.push({ start: box.payloadStart, end: box.boxEnd });
    }

    pos = box.boxEnd;
  }

  if (props === null || ipmaRanges.length === 0) {
    return null;
  }

  // Collect property indices associated with `primaryItemId` across all `ipma` boxes.
  const associatedIndices: number[] = [];
  for (const range of ipmaRanges) {
    if (range.end - range.start < 8) return null;
    const version = head[range.start];
    if (version > 1) return null;
    const flags =
      (head[range.start + 1] << 16) | (head[range.start + 2] << 8) | head[range.start + 3];
    const indexIs15Bit = (flags & 1) !== 0;
    const entryCount = view.getUint32(range.start + 4, false);

    let p = range.start + 8;
    for (let i = 0; i < entryCount; i++) {
      const idSize = version < 1 ? 2 : 4;
      if (p + idSize + 1 > range.end) return null;
      const itemId = version < 1 ? view.getUint16(p, false) : view.getUint32(p, false);
      p += idSize;
      const assocCount = head[p];
      p += 1;

      const bytesPerAssoc = indexIs15Bit ? 2 : 1;
      if (p + assocCount * bytesPerAssoc > range.end) return null;

      if (itemId === primaryItemId) {
        for (let j = 0; j < assocCount; j++) {
          const propIndex = indexIs15Bit
            ? view.getUint16(p + j * 2, false) & 0x7fff
            : head[p + j] & 0x7f;
          if (propIndex > 0) {
            associatedIndices.push(propIndex);
          }
        }
      }
      p += assocCount * bytesPerAssoc;
    }
  }

  let width: number | null = null;
  let height: number | null = null;
  let rotQuarterTurns = 0;

  for (const idx of associatedIndices) {
    // Property indices in `ipma` are 1-based into `ipco`.
    if (idx < 1 || idx > props.length) return null;
    const prop = props[idx - 1];
    if (prop.kind === 'clap') {
      // Clean aperture crops the displayed dimensions; fall back to decode.
      return null;
    }
    if (prop.kind === 'ispe') {
      if (width !== null) {
        // Multiple `ispe` properties on the primary item is ambiguous/invalid.
        return null;
      }
      width = prop.width;
      height = prop.height;
    } else if (prop.kind === 'irot') {
      rotQuarterTurns = (rotQuarterTurns + prop.angle) & 3;
    }
  }

  if (width === null || height === null) {
    return null;
  }

  if (rotQuarterTurns === 1 || rotQuarterTurns === 3) {
    // A quarter turn swaps the sides — in the engines that apply `irot`. WebKit's
    // `createImageBitmap` does not (e2e/import/image-size.spec.ts), so the answer
    // is the decoder's to give.
    return null;
  }
  return validSize(width, height, 'avif');
}

function parseAvif(head: Uint8Array, view: DataView, fileSize: number): ImageSizeResult {
  const ftyp = readBoxHeader(head, view, 0, fileSize);
  if (ftyp.kind === 'invalid') return null;
  if (ftyp.kind === 'needMore') {
    return askNeedMore(ftyp.minNeeded, ftyp.minNeeded, head.length, fileSize);
  }
  if (ftyp.type !== 'ftyp') return null;

  const ftypPayloadLen = ftyp.boxEnd - ftyp.payloadStart;
  if (ftypPayloadLen < 8) return null;
  if (ftyp.boxEnd > head.length) {
    // `ftyp` is normally tiny; only request more if it looks plausible.
    if (ftyp.boxEnd > MAX_TOTAL_BYTES) return null;
    return askNeedMore(ftyp.boxEnd, ftyp.boxEnd, head.length, fileSize);
  }

  // Check major brand and compatible brands for `avif` or `avis`.
  let isAvif = false;
  const majorBrand = readFourCC(head, ftyp.payloadStart);
  if (majorBrand === 'avif' || majorBrand === 'avis') {
    isAvif = true;
  } else {
    for (let p = ftyp.payloadStart + 8; p + 4 <= ftyp.boxEnd; p += 4) {
      const brand = readFourCC(head, p);
      if (brand === 'avif' || brand === 'avis') {
        isAvif = true;
        break;
      }
    }
  }
  if (!isAvif) return null;

  // Walk top-level boxes looking for `meta`.
  let pos = ftyp.boxEnd;
  while (pos < fileSize) {
    const box = readBoxHeader(head, view, pos, fileSize);
    if (box.kind === 'invalid') return null;
    if (box.kind === 'needMore') {
      return askNeedMore(
        box.minNeeded,
        Math.min(fileSize, roundUp(box.minNeeded + 64, 4096)),
        head.length,
        fileSize
      );
    }

    if (box.type === 'meta') {
      if (box.boxEnd > head.length) {
        return askNeedMore(box.boxEnd, box.boxEnd, head.length, fileSize);
      }
      return parseAvifMeta(head, view, box.payloadStart, box.boxEnd);
    }

    pos = box.boxEnd;
  }

  return null;
}

// ---------------------------------------------------------------------------
// JPEG XL (bare codestream & ISO-BMFF container)
// ---------------------------------------------------------------------------

const JXL_NON_SMALL_BITS = [9, 13, 18, 30] as const;
const JXL_RATIOS: Readonly<Record<number, readonly [number, number]>> = {
  1: [1, 1],
  2: [12, 10],
  3: [4, 3],
  4: [3, 2],
  5: [16, 9],
  6: [5, 4],
  7: [2, 1]
};

class LsbBitReader {
  private bitPos = 0;
  private readonly totalBits: number;

  constructor(
    private readonly bytes: Uint8Array,
    private readonly startOffset: number,
    endOffset: number
  ) {
    this.totalBits = (endOffset - startOffset) * 8;
  }

  readBits(count: number): number | null {
    if (this.bitPos + count > this.totalBits) return null;
    let value = 0;
    for (let i = 0; i < count; i++) {
      const absBit = this.bitPos + i;
      const byte = this.bytes[this.startOffset + (absBit >>> 3)];
      const bit = (byte >>> (absBit & 7)) & 1;
      // count <= 30, so (bit << i) never overflows signed 32-bit int.
      value += bit * (1 << i);
    }
    this.bitPos += count;
    return value;
  }
}

type JxlCodestreamResult =
  { kind: 'ok'; size: ImageSize } | { kind: 'needMore' } | { kind: 'invalid' };

function parseJxlCodestream(
  bytes: Uint8Array,
  startOffset: number,
  endOffset: number
): JxlCodestreamResult {
  if (endOffset - startOffset < 2) return { kind: 'needMore' };
  if (bytes[startOffset] !== 0xff || bytes[startOffset + 1] !== 0x0a) {
    return { kind: 'invalid' };
  }

  const reader = new LsbBitReader(bytes, startOffset + 2, endOffset);

  const small = reader.readBits(1);
  if (small === null) return { kind: 'needMore' };

  let height: number;
  if (small === 1) {
    const h5 = reader.readBits(5);
    if (h5 === null) return { kind: 'needMore' };
    height = (h5 + 1) * 8;
  } else {
    const sel = reader.readBits(2);
    if (sel === null) return { kind: 'needMore' };
    const rawH = reader.readBits(JXL_NON_SMALL_BITS[sel]);
    if (rawH === null) return { kind: 'needMore' };
    height = rawH + 1;
  }

  const ratio = reader.readBits(3);
  if (ratio === null) return { kind: 'needMore' };

  let width: number;
  if (ratio === 0) {
    if (small === 1) {
      const w5 = reader.readBits(5);
      if (w5 === null) return { kind: 'needMore' };
      width = (w5 + 1) * 8;
    } else {
      const sel = reader.readBits(2);
      if (sel === null) return { kind: 'needMore' };
      const rawW = reader.readBits(JXL_NON_SMALL_BITS[sel]);
      if (rawW === null) return { kind: 'needMore' };
      width = rawW + 1;
    }
  } else {
    const pair = JXL_RATIOS[ratio];
    if (!pair) return { kind: 'invalid' };
    width = Math.floor((height * pair[0]) / pair[1]);
  }

  // ImageMetadata header immediately follows SizeHeader.
  const allDefault = reader.readBits(1);
  if (allDefault === null) return { kind: 'needMore' };

  let swap = false;
  if (allDefault === 0) {
    const extraFields = reader.readBits(1);
    if (extraFields === null) return { kind: 'needMore' };
    if (extraFields === 1) {
      const orientationMinus1 = reader.readBits(3);
      if (orientationMinus1 === null) return { kind: 'needMore' };
      const orientation = orientationMinus1 + 1;
      swap = orientation >= 5 && orientation <= 8;

      const haveIntrinsicSize = reader.readBits(1);
      if (haveIntrinsicSize === null) return { kind: 'needMore' };
      if (haveIntrinsicSize === 1) {
        // An explicit intrinsic_size can differ from coded pixel dimensions; fall back to decode.
        return { kind: 'invalid' };
      }
    }
  }

  const size = swap ? validSize(height, width, 'jxl') : validSize(width, height, 'jxl');
  return size ? { kind: 'ok', size } : { kind: 'invalid' };
}

function parseJxlBare(head: Uint8Array, fileSize: number): ImageSizeResult {
  const res = parseJxlCodestream(head, 0, head.length);
  if (res.kind === 'ok') return res.size;
  if (res.kind === 'needMore') {
    // SizeHeader + orientation + have_intrinsic_size is at most 74 bits (~10 bytes) + 2 sig bytes.
    return askNeedMore(head.length + 1, 16, head.length, fileSize);
  }
  return null;
}

function parseJxlContainer(head: Uint8Array, view: DataView, fileSize: number): ImageSizeResult {
  // Collect up to 16 bytes of codestream if split across multiple `jxlp` boxes.
  const MAX_HEADER_BYTES = 16;
  let jxlpBuf: Uint8Array | null = null;
  let jxlpLen = 0;
  let expectedJxlpIndex = 0;

  let pos = 12; // Skip 12-byte JXL signature box.
  while (pos < fileSize) {
    const box = readBoxHeader(head, view, pos, fileSize);
    if (box.kind === 'invalid') return null;
    if (box.kind === 'needMore') {
      return askNeedMore(
        box.minNeeded,
        Math.min(fileSize, roundUp(box.minNeeded + 64, 4096)),
        head.length,
        fileSize
      );
    }

    if (box.type === 'jxlc') {
      if (jxlpBuf !== null) return null; // Mixing jxlp and jxlc is invalid.
      const availEnd = Math.min(box.boxEnd, head.length);
      if (availEnd <= box.payloadStart) {
        const want = Math.min(box.boxEnd, box.payloadStart + MAX_HEADER_BYTES);
        return askNeedMore(want, want, head.length, fileSize);
      }
      const res = parseJxlCodestream(head, box.payloadStart, availEnd);
      if (res.kind === 'ok') return res.size;
      if (res.kind === 'needMore' && availEnd < box.boxEnd) {
        const want = Math.min(box.boxEnd, box.payloadStart + MAX_HEADER_BYTES);
        return askNeedMore(want, want, head.length, fileSize);
      }
      return null;
    }

    if (box.type === 'jxlp') {
      if (box.boxEnd - box.payloadStart < 4) return null;
      if (box.payloadStart + 4 > head.length) {
        const want = Math.min(box.boxEnd, box.payloadStart + 4 + MAX_HEADER_BYTES);
        return askNeedMore(box.payloadStart + 4, want, head.length, fileSize);
      }
      const rawIndex = view.getUint32(box.payloadStart, false);
      const chunkIndex = rawIndex & 0x7fffffff;
      const isLast = (rawIndex & 0x80000000) !== 0;
      if (chunkIndex !== expectedJxlpIndex) return null;
      expectedJxlpIndex++;

      const dataStart = box.payloadStart + 4;
      const neededFromBox = Math.min(box.boxEnd - dataStart, MAX_HEADER_BYTES - jxlpLen);
      if (dataStart + neededFromBox > head.length) {
        return askNeedMore(
          dataStart + neededFromBox,
          dataStart + neededFromBox,
          head.length,
          fileSize
        );
      }

      if (jxlpBuf === null) {
        // Fast path: try parsing directly from the first jxlp chunk.
        const availEnd = Math.min(box.boxEnd, head.length);
        const res = parseJxlCodestream(head, dataStart, availEnd);
        if (res.kind === 'ok') return res.size;
        if (res.kind === 'invalid') return null;
        if (availEnd < box.boxEnd) {
          const want = Math.min(box.boxEnd, dataStart + MAX_HEADER_BYTES);
          return askNeedMore(want, want, head.length, fileSize);
        }
        if (isLast) return null;
        jxlpBuf = new Uint8Array(MAX_HEADER_BYTES);
      }

      const copyLen = Math.min(box.boxEnd - dataStart, MAX_HEADER_BYTES - jxlpLen);
      jxlpBuf.set(head.subarray(dataStart, dataStart + copyLen), jxlpLen);
      jxlpLen += copyLen;

      const res = parseJxlCodestream(jxlpBuf, 0, jxlpLen);
      if (res.kind === 'ok') return res.size;
      if (res.kind === 'invalid' || isLast || jxlpLen >= MAX_HEADER_BYTES) {
        return null;
      }
    }

    pos = box.boxEnd;
  }

  return null;
}

// ---------------------------------------------------------------------------
// TIFF (classic II*\0 / MM\0*; BigTIFF returns null)
// ---------------------------------------------------------------------------

function parseTiff(
  head: Uint8Array,
  view: DataView,
  fileSize: number,
  littleEndian: boolean
): ImageSizeResult {
  if (head.length < 8) {
    return askNeedMore(8, 8, head.length, fileSize);
  }
  const ifd0Offset = view.getUint32(4, littleEndian);
  if (ifd0Offset < 8 || ifd0Offset + 2 > fileSize) {
    return null;
  }
  if (ifd0Offset + 2 > head.length) {
    // Request enough past the IFD start to usually cover all IFD0 entries in one read.
    return askNeedMore(ifd0Offset + 2, ifd0Offset + 4096, head.length, fileSize);
  }

  const entryCount = view.getUint16(ifd0Offset, littleEndian);
  if (entryCount === 0) return null;

  const entriesStart = ifd0Offset + 2;
  const entriesEnd = entriesStart + entryCount * 12;
  if (entriesEnd > fileSize) return null;
  if (entriesEnd > head.length) {
    return askNeedMore(entriesEnd, entriesEnd, head.length, fileSize);
  }

  let width: number | null = null;
  let height: number | null = null;
  let swap = false;

  for (let i = 0; i < entryCount; i++) {
    const e = entriesStart + i * 12;
    const tag = view.getUint16(e, littleEndian);
    const type = view.getUint16(e + 2, littleEndian);
    const count = view.getUint32(e + 4, littleEndian);

    if (tag === 0x0100 || tag === 0x0101) {
      if (count !== 1) continue;
      let val: number | null = null;
      if (type === 3) {
        val = view.getUint16(e + 8, littleEndian);
      } else if (type === 4) {
        val = view.getUint32(e + 8, littleEndian);
      }
      if (val !== null) {
        if (tag === 0x0100) width = val;
        else height = val;
      }
    } else if (tag === 0x0112) {
      if (type === 3 && count === 1) {
        const orientation = view.getUint16(e + 8, littleEndian);
        swap = orientation >= 5 && orientation <= 8;
      }
    }
  }

  if (width === null || height === null) {
    return null;
  }

  return swap ? validSize(height, width, 'tiff') : validSize(width, height, 'tiff');
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Pure and synchronous: dimensions from the leading bytes of an image, or
 * - `null` when the bytes are not a format this function knows, are corrupt, or do not let it be
 *   CERTAIN (the caller then decodes the image instead, so a wrong answer is worse than no answer);
 * - `{ needMore: n }` when the format is recognised but the answer lies beyond `head`: the caller
 *   should call again with at least the first `n` bytes of the file (n > head.length).
 * `fileSize` is the size of the whole image, so the function never asks for bytes past its end.
 */
export function imageSizeFromHead(
  head: Uint8Array,
  fileSize: number
): ImageSize | { needMore: number } | null {
  if (
    !(head instanceof Uint8Array) ||
    !Number.isFinite(fileSize) ||
    fileSize <= 0 ||
    head.length === 0
  ) {
    return null;
  }
  const totalSize = Math.floor(fileSize);
  if (totalSize < head.length) {
    return null;
  }

  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (head.length >= 8 && matchBytes(head, 0, PNG_SIG)) {
    return parsePng(head, view, totalSize);
  }

  // JPEG: FF D8
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xd8) {
    return parseJpeg(head, view, totalSize);
  }

  // JPEG XL bare codestream: FF 0A
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0x0a) {
    return parseJxlBare(head, totalSize);
  }

  // JPEG XL ISO-BMFF container: 00 00 00 0C 4A 58 4C 20 0D 0A 87 0A
  if (head.length >= 12 && matchBytes(head, 0, JXL_CONTAINER_SIG)) {
    return parseJxlContainer(head, view, totalSize);
  }

  // GIF: GIF87a / GIF89a
  if (
    head.length >= 6 &&
    head[0] === 0x47 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x38 &&
    (head[4] === 0x37 || head[4] === 0x39) &&
    head[5] === 0x61
  ) {
    return parseGif(head, view, totalSize);
  }

  // BMP: BM
  if (head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) {
    return parseBmp(head, view, totalSize);
  }

  // WebP: RIFF .... WEBP
  if (head.length >= 12 && readFourCC(head, 0) === 'RIFF' && readFourCC(head, 8) === 'WEBP') {
    return parseWebp(head, view, totalSize);
  }

  // TIFF: II*\0 (little-endian) or MM\0* (big-endian); BigTIFF (magic 43) falls through to null.
  if (head.length >= 4) {
    if (head[0] === 0x49 && head[1] === 0x49 && head[2] === 0x2a && head[3] === 0x00) {
      return parseTiff(head, view, totalSize, true);
    }
    if (head[0] === 0x4d && head[1] === 0x4d && head[2] === 0x00 && head[3] === 0x2a) {
      return parseTiff(head, view, totalSize, false);
    }
  }

  // AVIF (ISO-BMFF starting with `ftyp`)
  if (head.length >= 8 && readFourCC(head, 4) === 'ftyp') {
    return parseAvif(head, view, totalSize);
  }

  return null;
}

/**
 * Dimensions of an image Blob without decoding it. Reads the first 4096 bytes; follows
 * `needMore` with at most THREE further reads, never more than 1 MiB in total; returns null
 * when still undetermined. Never throws: a Blob that cannot be read gives null.
 */
export async function readImageSize(blob: Blob): Promise<ImageSize | null> {
  try {
    const rawSize = blob?.size;
    if (typeof rawSize !== 'number' || !Number.isFinite(rawSize) || rawSize <= 0) {
      return null;
    }
    const totalSize = Math.floor(rawSize);

    const initialEnd = Math.min(INITIAL_READ_BYTES, totalSize);
    let totalRequested = initialEnd;
    const firstBuf = await blob.slice(0, initialEnd).arrayBuffer();
    let head = new Uint8Array(firstBuf);
    if (head.length === 0) return null;

    for (let extraRead = 0; extraRead <= MAX_EXTRA_READS; extraRead++) {
      const result = imageSizeFromHead(head, totalSize);
      if (result === null) return null;
      if (!('needMore' in result)) return result;

      if (extraRead === MAX_EXTRA_READS) return null;

      const needed = result.needMore;
      if (
        !Number.isSafeInteger(needed) ||
        needed <= head.length ||
        needed > totalSize ||
        needed > MAX_TOTAL_BYTES
      ) {
        return null;
      }

      const target =
        extraRead === 0
          ? needed
          : Math.min(totalSize, MAX_TOTAL_BYTES, Math.max(needed, head.length * 4));
      const toRequest = target - head.length;
      if (toRequest <= 0 || totalRequested + toRequest > MAX_TOTAL_BYTES) {
        return null;
      }

      totalRequested += toRequest;
      const nextBuf = await blob.slice(head.length, target).arrayBuffer();
      const chunk = new Uint8Array(nextBuf);
      if (chunk.length === 0) return null;

      const combined = new Uint8Array(head.length + chunk.length);
      combined.set(head, 0);
      combined.set(chunk, head.length);
      head = combined;
    }

    return null;
  } catch {
    return null;
  }
}
