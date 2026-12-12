import { afterAll, describe, expect, it, vi } from 'vitest';
// @ts-expect-error no type declarations for node:child_process in this project
import { spawnSync } from 'node:child_process';
// @ts-expect-error no type declarations for node:fs in this project
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
// @ts-expect-error no type declarations for node:os in this project
import { tmpdir } from 'node:os';
// @ts-expect-error no type declarations for node:path in this project
import { join } from 'node:path';
import { imageSizeFromHead, readImageSize, type ImageSize } from './image-size';

// ---------------------------------------------------------------------------
// Byte-building helpers
// ---------------------------------------------------------------------------

function concat(...parts: Array<Uint8Array | number[]>): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function ascii(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i);
  return out;
}

function u16be(v: number): number[] {
  return [(v >>> 8) & 0xff, v & 0xff];
}

function u16le(v: number): number[] {
  return [v & 0xff, (v >>> 8) & 0xff];
}

function u32be(v: number): number[] {
  return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}

function u32le(v: number): number[] {
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
}

function i32le(v: number): number[] {
  return u32le(v >>> 0);
}

function u24le(v: number): number[] {
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff];
}

function toBlob(bytes: Uint8Array): Blob {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return new Blob([copy]);
}

function spyBlob(bytes: Uint8Array): {
  blob: Blob;
  sliceSpy: ReturnType<typeof vi.fn>;
  totalBytesRequested: () => number;
} {
  const real = toBlob(bytes);
  let requested = 0;
  const sliceSpy = vi.fn((start?: number, end?: number) => {
    const s = start ?? 0;
    const e = end ?? real.size;
    requested += Math.max(0, e - s);
    return real.slice(s, e);
  });
  const wrapper = {
    size: real.size,
    type: real.type,
    slice: sliceSpy
  } as unknown as Blob;
  return { blob: wrapper, sliceSpy, totalBytesRequested: () => requested };
}

// --- Format builders ---

function buildPng(width: number, height: number, extraChunks: Uint8Array[] = []): Uint8Array {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const ihdrData = concat(u32be(width), u32be(height), [8, 2, 0, 0, 0]);
  const ihdr = concat(u32be(13), ascii('IHDR'), ihdrData, [0, 0, 0, 0]);
  const iend = concat(u32be(0), ascii('IEND'), [0, 0, 0, 0]);
  return concat(sig, ihdr, ...extraChunks, iend);
}

function buildGif(width: number, height: number, version: '87a' | '89a' = '89a'): Uint8Array {
  return concat(ascii(`GIF${version}`), u16le(width), u16le(height), [0x00, 0x00, 0x00, 0x3b]);
}

function buildBmp(width: number, height: number, dibSize: 12 | 40 | 108 = 40): Uint8Array {
  if (dibSize === 12) {
    const header = concat(
      ascii('BM'),
      u32le(26),
      u32le(0),
      u32le(26),
      u32le(12),
      u16le(width),
      u16le(height),
      u16le(1),
      u16le(24)
    );
    return header;
  }
  const rest = new Uint8Array(dibSize - 12);
  return concat(
    ascii('BM'),
    u32le(14 + dibSize),
    u32le(0),
    u32le(14 + dibSize),
    u32le(dibSize),
    i32le(width),
    i32le(height),
    rest
  );
}

function buildWebpVp8(width: number, height: number): Uint8Array {
  const payload = concat([0x10, 0x00, 0x00, 0x9d, 0x01, 0x2a], u16le(width), u16le(height));
  return concat(
    ascii('RIFF'),
    u32le(4 + 8 + payload.length),
    ascii('WEBP'),
    ascii('VP8 '),
    u32le(payload.length),
    payload
  );
}

function buildWebpVp8l(width: number, height: number): Uint8Array {
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  const payload = concat([0x2f], u32le(bits), [0x00]);
  return concat(
    ascii('RIFF'),
    u32le(4 + 8 + payload.length),
    ascii('WEBP'),
    ascii('VP8L'),
    u32le(payload.length),
    payload
  );
}

function buildWebpVp8x(width: number, height: number, flags = 0): Uint8Array {
  const payload = concat([flags, 0, 0, 0], u24le(width - 1), u24le(height - 1));
  return concat(
    ascii('RIFF'),
    u32le(4 + 8 + payload.length),
    ascii('WEBP'),
    ascii('VP8X'),
    u32le(payload.length),
    payload
  );
}

function buildExifTiffPayload(orientation: number | null, littleEndian: boolean): Uint8Array {
  const u16 = littleEndian ? u16le : u16be;
  const u32 = littleEndian ? u32le : u32be;
  const header = concat(littleEndian ? ascii('II') : ascii('MM'), u16(42), u32(8));
  if (orientation === null) {
    // Valid IFD0 with 1 unrelated tag (XResolution = 0x011a)
    const entry = concat(u16(0x011a), u16(3), u32(1), u16(72), [0, 0]);
    return concat(header, u16(1), entry, u32(0));
  }
  const entry = concat(u16(0x0112), u16(3), u32(1), u16(orientation), [0, 0]);
  return concat(header, u16(1), entry, u32(0));
}

function buildJpegSegment(marker: number, payload: Uint8Array): Uint8Array {
  return concat([0xff, marker], u16be(payload.length + 2), payload);
}

function buildJpegSof(width: number, height: number, sofMarker = 0xc0): Uint8Array {
  const payload = concat([8], u16be(height), u16be(width), [3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return buildJpegSegment(sofMarker, payload);
}

function buildJpeg(
  width: number,
  height: number,
  opts: {
    sofMarker?: number;
    prefixSegments?: Uint8Array[];
    exifOrientation?: number | null;
    exifLittleEndian?: boolean;
  } = {}
): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array([0xff, 0xd8])];
  if (opts.exifOrientation !== undefined) {
    const exif = concat(
      ascii('Exif\0\0'),
      buildExifTiffPayload(opts.exifOrientation, opts.exifLittleEndian ?? true)
    );
    parts.push(buildJpegSegment(0xe1, exif));
  }
  if (opts.prefixSegments) {
    parts.push(...opts.prefixSegments);
  }
  parts.push(buildJpegSof(width, height, opts.sofMarker ?? 0xc0));
  parts.push(new Uint8Array([0xff, 0xd9]));
  return concat(...parts);
}

function buildIccApp2Segments(totalPayloadBytes: number): Uint8Array[] {
  // Max data per ICC APP2 chunk: 65533 - 14 ("ICC_PROFILE\0" + seq + count)
  const maxChunkData = 60_000;
  const numChunks = Math.ceil(totalPayloadBytes / maxChunkData);
  const segs: Uint8Array[] = [];
  let remaining = totalPayloadBytes;
  for (let i = 1; i <= numChunks; i++) {
    const chunkLen = Math.min(maxChunkData, remaining);
    remaining -= chunkLen;
    const payload = concat(ascii('ICC_PROFILE\0'), [i, numChunks], new Uint8Array(chunkLen));
    segs.push(buildJpegSegment(0xe2, payload));
  }
  return segs;
}

// --- ISO-BMFF / AVIF builders ---

function box(type: string, payload: Uint8Array, use64Bit = false): Uint8Array {
  if (use64Bit) {
    const total = 16 + payload.length;
    return concat(u32be(1), ascii(type), u32be(0), u32be(total), payload);
  }
  return concat(u32be(8 + payload.length), ascii(type), payload);
}

function fullBox(
  type: string,
  version: number,
  flags: number,
  payload: Uint8Array,
  use64Bit = false
): Uint8Array {
  const vf = [version & 0xff, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff];
  return box(type, concat(vf, payload), use64Bit);
}

function buildAvif(opts: {
  primaryId?: number;
  pitmVersion?: 0 | 1;
  props: Uint8Array[];
  associations: Array<{ itemId: number; propIndices: number[] }>;
  ipmaVersion?: 0 | 1;
  ipma15Bit?: boolean;
  meta64Bit?: boolean;
  majorBrand?: string;
  compatibleBrands?: string[];
  extraTopBoxesBeforeMeta?: Uint8Array[];
}): Uint8Array {
  const major = opts.majorBrand ?? 'avif';
  const compat = opts.compatibleBrands ?? ['mif1', 'avif', 'miaf'];
  const ftyp = box('ftyp', concat(ascii(major), u32be(0), ...compat.map(ascii)));

  const pitmVer = opts.pitmVersion ?? 0;
  const primaryId = opts.primaryId ?? 1;
  const pitm = fullBox(
    'pitm',
    pitmVer,
    0,
    concat(pitmVer === 0 ? u16be(primaryId) : u32be(primaryId))
  );

  const ipco = box('ipco', concat(...opts.props));

  const ipmaVer = opts.ipmaVersion ?? 0;
  const ipmaFlags = opts.ipma15Bit ? 1 : 0;
  const ipmaEntries: Uint8Array[] = [concat(u32be(opts.associations.length))];
  for (const a of opts.associations) {
    const idBytes = ipmaVer === 0 ? u16be(a.itemId) : u32be(a.itemId);
    const assocBytes: number[] = [];
    for (const idx of a.propIndices) {
      if (opts.ipma15Bit) {
        assocBytes.push((idx >>> 8) & 0x7f, idx & 0xff);
      } else {
        assocBytes.push(idx & 0x7f);
      }
    }
    ipmaEntries.push(concat(idBytes, [a.propIndices.length], assocBytes));
  }
  const ipma = fullBox('ipma', ipmaVer, ipmaFlags, concat(...ipmaEntries));
  const iprp = box('iprp', concat(ipco, ipma));

  const meta = fullBox('meta', 0, 0, concat(pitm, iprp), opts.meta64Bit ?? false);
  const mdat = box('mdat', new Uint8Array([1, 2, 3, 4]));

  return concat(ftyp, ...(opts.extraTopBoxesBeforeMeta ?? []), meta, mdat);
}

function ispeBox(width: number, height: number): Uint8Array {
  return fullBox('ispe', 0, 0, concat(u32be(width), u32be(height)));
}

function irotBox(angle: number): Uint8Array {
  return box('irot', new Uint8Array([angle & 0x03]));
}

function imirBox(axis: number): Uint8Array {
  return box('imir', new Uint8Array([axis & 0x01]));
}

function clapBox(): Uint8Array {
  return box('clap', new Uint8Array(32));
}

// --- JXL bit-packing builder ---

class LsbBitWriter {
  private readonly bits: number[] = [];

  writeBits(value: number, count: number): void {
    for (let i = 0; i < count; i++) {
      this.bits.push((value >>> i) & 1);
    }
  }

  toBytes(): Uint8Array {
    const out = new Uint8Array(Math.ceil(this.bits.length / 8));
    for (let i = 0; i < this.bits.length; i++) {
      out[i >>> 3] |= this.bits[i] << (i & 7);
    }
    return out;
  }
}

function writeJxlNonSmallDim(w: LsbBitWriter, dim: number): void {
  const v = dim - 1;
  if (v < 1 << 9) {
    w.writeBits(0, 2);
    w.writeBits(v, 9);
  } else if (v < 1 << 13) {
    w.writeBits(1, 2);
    w.writeBits(v, 13);
  } else if (v < 1 << 18) {
    w.writeBits(2, 2);
    w.writeBits(v, 18);
  } else {
    w.writeBits(3, 2);
    w.writeBits(v, 30);
  }
}

function buildJxlCodestream(opts: {
  small: boolean;
  height: number;
  width?: number;
  ratio?: number;
  orientation?: number; // 1..8
  haveIntrinsicSize?: boolean;
}): Uint8Array {
  const bw = new LsbBitWriter();
  const ratio = opts.ratio ?? 0;

  bw.writeBits(opts.small ? 1 : 0, 1);
  if (opts.small) {
    bw.writeBits(opts.height / 8 - 1, 5);
  } else {
    writeJxlNonSmallDim(bw, opts.height);
  }

  bw.writeBits(ratio, 3);
  if (ratio === 0) {
    const width = opts.width ?? opts.height;
    if (opts.small) {
      bw.writeBits(width / 8 - 1, 5);
    } else {
      writeJxlNonSmallDim(bw, width);
    }
  }

  if (opts.orientation === undefined && !opts.haveIntrinsicSize) {
    bw.writeBits(1, 1); // all_default = 1
  } else {
    bw.writeBits(0, 1); // all_default = 0
    bw.writeBits(1, 1); // extra_fields = 1
    bw.writeBits(((opts.orientation ?? 1) - 1) & 7, 3);
    bw.writeBits(opts.haveIntrinsicSize ? 1 : 0, 1);
  }

  return concat([0xff, 0x0a], bw.toBytes());
}

function buildJxlContainer(
  codestream: Uint8Array,
  mode: 'jxlc' | 'jxlp-split' = 'jxlc'
): Uint8Array {
  const sig = new Uint8Array([
    0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a
  ]);
  const ftyp = box('ftyp', concat(ascii('jxl '), u32be(0), ascii('jxl ')));
  if (mode === 'jxlc') {
    return concat(sig, ftyp, box('jxlc', codestream));
  }
  const part0 = box('jxlp', concat(u32be(0), codestream.subarray(0, 3)));
  const part1 = box('jxlp', concat(u32be(0x80000001), codestream.subarray(3)));
  return concat(sig, ftyp, part0, part1);
}

// --- TIFF builder ---

function buildTiff(
  width: number,
  height: number,
  opts: {
    littleEndian?: boolean;
    orientation?: number;
    ifdOffset?: number;
    useLongDims?: boolean;
  } = {}
): Uint8Array {
  const le = opts.littleEndian ?? true;
  const u16 = le ? u16le : u16be;
  const u32 = le ? u32le : u32be;
  const ifdOffset = opts.ifdOffset ?? 8;

  const entries: Uint8Array[] = [];
  const dimType = opts.useLongDims ? 4 : 3;
  const encodeDim = (v: number) => (opts.useLongDims ? u32(v) : concat(u16(v), [0, 0]));

  entries.push(concat(u16(0x0100), u16(dimType), u32(1), encodeDim(width)));
  entries.push(concat(u16(0x0101), u16(dimType), u32(1), encodeDim(height)));
  if (opts.orientation !== undefined) {
    entries.push(concat(u16(0x0112), u16(3), u32(1), u16(opts.orientation), [0, 0]));
  }

  const header = concat(le ? ascii('II') : ascii('MM'), u16(42), u32(ifdOffset));
  const padding = new Uint8Array(Math.max(0, ifdOffset - 8));
  const ifd = concat(u16(entries.length), ...entries, u32(0));
  return concat(header, padding, ifd);
}

// ---------------------------------------------------------------------------
// Happy-path tests
// ---------------------------------------------------------------------------

describe('imageSizeFromHead & readImageSize', () => {
  describe('PNG & APNG', () => {
    it('reads standard PNG dimensions', async () => {
      const png = buildPng(1280, 720);
      expect(imageSizeFromHead(png, png.length)).toEqual({
        width: 1280,
        height: 720,
        format: 'png'
      });
      expect(await readImageSize(toBlob(png))).toEqual({ width: 1280, height: 720, format: 'png' });
    });

    it('reads APNG dimensions (acTL chunk after IHDR)', () => {
      const actl = concat(u32be(8), ascii('acTL'), u32be(10), u32be(0), [0, 0, 0, 0]);
      const apng = buildPng(640, 480, [actl]);
      expect(imageSizeFromHead(apng, apng.length)).toEqual({
        width: 640,
        height: 480,
        format: 'png'
      });
    });

    it('rejects zero dimensions and non-IHDR first chunk', () => {
      expect(imageSizeFromHead(buildPng(0, 100), 100)).toBeNull();
      expect(imageSizeFromHead(buildPng(100, 0), 100)).toBeNull();
      const badChunk = buildPng(100, 100);
      badChunk[12] = 0x58; // 'XHDR'
      expect(imageSizeFromHead(badChunk, badChunk.length)).toBeNull();
    });
  });

  describe('JPEG', () => {
    it('reads baseline (SOF0) and progressive (SOF2) JPEG', () => {
      const baseline = buildJpeg(800, 1200, { sofMarker: 0xc0 });
      expect(imageSizeFromHead(baseline, baseline.length)).toEqual({
        width: 800,
        height: 1200,
        format: 'jpeg'
      });

      const progressive = buildJpeg(1024, 768, { sofMarker: 0xc2 });
      expect(imageSizeFromHead(progressive, progressive.length)).toEqual({
        width: 1024,
        height: 768,
        format: 'jpeg'
      });
    });

    it('skips fill bytes (0xFF 0xFF) and standalone markers (RSTn, TEM)', () => {
      const extra = concat(
        [0xff, 0xff, 0xff, 0x01], // fill bytes + TEM
        [0xff, 0xd0], // RST0
        [0xff, 0xd7], // RST7
        buildJpegSegment(0xfe, ascii('comment'))
      );
      const jpg = buildJpeg(321, 654, { prefixSegments: [extra] });
      expect(imageSizeFromHead(jpg, jpg.length)).toEqual({
        width: 321,
        height: 654,
        format: 'jpeg'
      });
    });

    it('handles a 300 KiB APP2 (ICC profile) before SOF in at most 2 reads', async () => {
      const app2Segs = buildIccApp2Segments(300 * 1024);
      const jpg = buildJpeg(900, 1400, { prefixSegments: app2Segs });

      const head4k = jpg.subarray(0, 4096);
      const first = imageSizeFromHead(head4k, jpg.length);
      expect(first).not.toBeNull();
      expect(first && 'needMore' in first).toBe(true);
      if (first && 'needMore' in first) {
        expect(first.needMore).toBeGreaterThan(4096);
        expect(first.needMore).toBeLessThanOrEqual(jpg.length);
      }

      const { blob, sliceSpy } = spyBlob(jpg);
      const result = await readImageSize(blob);
      expect(result).toEqual({ width: 900, height: 1400, format: 'jpeg' });
      expect(sliceSpy.mock.calls.length).toBeLessThanOrEqual(2);
    });

    it.each([
      { orientation: 1, littleEndian: true, expectedW: 400, expectedH: 600 },
      { orientation: 3, littleEndian: true, expectedW: 400, expectedH: 600 },
      { orientation: 6, littleEndian: true, expectedW: 600, expectedH: 400 },
      { orientation: 8, littleEndian: true, expectedW: 600, expectedH: 400 },
      { orientation: 1, littleEndian: false, expectedW: 400, expectedH: 600 },
      { orientation: 3, littleEndian: false, expectedW: 400, expectedH: 600 },
      { orientation: 6, littleEndian: false, expectedW: 600, expectedH: 400 },
      { orientation: 8, littleEndian: false, expectedW: 600, expectedH: 400 }
    ])(
      'applies EXIF orientation $orientation ($littleEndian LE) correctly',
      ({ orientation, littleEndian, expectedW, expectedH }) => {
        const jpg = buildJpeg(400, 600, {
          exifOrientation: orientation,
          exifLittleEndian: littleEndian
        });
        expect(imageSizeFromHead(jpg, jpg.length)).toEqual({
          width: expectedW,
          height: expectedH,
          format: 'jpeg'
        });
      }
    );

    it('handles XMP APP1 before EXIF APP1, missing/invalid orientation tag, malformed EXIF, and DNL height 0', () => {
      // XMP APP1 before EXIF APP1 with orientation 6
      const xmp = buildJpegSegment(0xe1, ascii('http://ns.adobe.com/xap/1.0/\0<xmp/>'));
      const exif = buildJpegSegment(0xe1, concat(ascii('Exif\0\0'), buildExifTiffPayload(6, true)));
      const withXmp = buildJpeg(200, 300, { prefixSegments: [xmp, exif] });
      expect(imageSizeFromHead(withXmp, withXmp.length)).toEqual({
        width: 300,
        height: 200,
        format: 'jpeg'
      });

      // Missing orientation tag -> no swap
      const missingTag = buildJpeg(200, 300, { exifOrientation: null });
      expect(imageSizeFromHead(missingTag, missingTag.length)).toEqual({
        width: 200,
        height: 300,
        format: 'jpeg'
      });

      // Out-of-range orientation value (9) -> no swap
      const invalidTag = buildJpeg(200, 300, { exifOrientation: 9 });
      expect(imageSizeFromHead(invalidTag, invalidTag.length)).toEqual({
        width: 200,
        height: 300,
        format: 'jpeg'
      });

      // Malformed EXIF APP1 -> null
      const badExif = buildJpeg(200, 300, {
        prefixSegments: [buildJpegSegment(0xe1, concat(ascii('Exif\0\0'), ascii('BAD!BAD!')))]
      });
      expect(imageSizeFromHead(badExif, badExif.length)).toBeNull();

      // DNL height 0 -> null
      const dnl = buildJpeg(200, 0);
      expect(imageSizeFromHead(dnl, dnl.length)).toBeNull();
    });
  });

  describe('GIF', () => {
    it('reads GIF87a and GIF89a', () => {
      const g87 = buildGif(320, 240, '87a');
      expect(imageSizeFromHead(g87, g87.length)).toEqual({
        width: 320,
        height: 240,
        format: 'gif'
      });
      const g89 = buildGif(640, 480, '89a');
      expect(imageSizeFromHead(g89, g89.length)).toEqual({
        width: 640,
        height: 480,
        format: 'gif'
      });
    });
  });

  describe('BMP', () => {
    it('reads 40-byte DIB header, negative height, and OS/2 12-byte header', () => {
      const bmp40 = buildBmp(500, 700, 40);
      expect(imageSizeFromHead(bmp40, bmp40.length)).toEqual({
        width: 500,
        height: 700,
        format: 'bmp'
      });

      const topDown = buildBmp(500, -700, 40);
      expect(imageSizeFromHead(topDown, topDown.length)).toEqual({
        width: 500,
        height: 700,
        format: 'bmp'
      });

      const os2 = buildBmp(123, 456, 12);
      expect(imageSizeFromHead(os2, os2.length)).toEqual({
        width: 123,
        height: 456,
        format: 'bmp'
      });
    });

    it('rejects unsupported DIB header sizes', () => {
      const bad = buildBmp(100, 100, 40);
      bad[14] = 16; // invalid DIB header size
      expect(imageSizeFromHead(bad, bad.length)).toBeNull();
    });
  });

  describe('WebP', () => {
    it('reads VP8, VP8L, VP8X and returns null for VP8X with EXIF flag', () => {
      const vp8 = buildWebpVp8(800, 600);
      expect(imageSizeFromHead(vp8, vp8.length)).toEqual({
        width: 800,
        height: 600,
        format: 'webp'
      });

      const vp8l = buildWebpVp8l(1024, 768);
      expect(imageSizeFromHead(vp8l, vp8l.length)).toEqual({
        width: 1024,
        height: 768,
        format: 'webp'
      });

      const vp8x = buildWebpVp8x(2048, 1536, 0x10); // alpha flag, no EXIF
      expect(imageSizeFromHead(vp8x, vp8x.length)).toEqual({
        width: 2048,
        height: 1536,
        format: 'webp'
      });

      const vp8xExif = buildWebpVp8x(2048, 1536, 0x08); // EXIF flag set
      expect(imageSizeFromHead(vp8xExif, vp8xExif.length)).toBeNull();
    });
  });

  describe('AVIF', () => {
    it('reads single-item AVIF', () => {
      const avif = buildAvif({
        props: [box('av1C', new Uint8Array([0x81, 0x00, 0x0c, 0x00])), ispeBox(1200, 1800)],
        associations: [{ itemId: 1, propIndices: [1, 2] }]
      });
      expect(imageSizeFromHead(avif, avif.length)).toEqual({
        width: 1200,
        height: 1800,
        format: 'avif'
      });
    });

    it('resolves primary item in a grid AVIF with several ispe boxes', () => {
      const avif = buildAvif({
        primaryId: 10,
        pitmVersion: 1,
        ipmaVersion: 1,
        ipma15Bit: true,
        props: [
          ispeBox(512, 512), // 1: grid tile
          ispeBox(2048, 1536), // 2: primary grid canvas
          ispeBox(256, 192), // 3: thumbnail
          clapBox() // 4: clap on thumbnail only
        ],
        associations: [
          { itemId: 1, propIndices: [1] },
          { itemId: 2, propIndices: [1] },
          { itemId: 10, propIndices: [2] },
          { itemId: 99, propIndices: [3, 4] }
        ]
      });
      expect(imageSizeFromHead(avif, avif.length)).toEqual({
        width: 2048,
        height: 1536,
        format: 'avif'
      });
    });

    it('leaves a quarter-turned image (irot 1 or 3) to the decoder: engines disagree', () => {
      for (const angle of [1, 3]) {
        const avif = buildAvif({
          props: [ispeBox(600, 900), irotBox(angle), imirBox(0)],
          associations: [{ itemId: 1, propIndices: [1, 2, 3] }]
        });
        expect(imageSizeFromHead(avif, avif.length)).toBeNull();
      }
    });

    it('keeps the coded size for a half turn (irot 2) and ignores imir', () => {
      const avif = buildAvif({
        props: [ispeBox(600, 900), irotBox(2), imirBox(0)],
        associations: [{ itemId: 1, propIndices: [1, 2, 3] }]
      });
      expect(imageSizeFromHead(avif, avif.length)).toEqual({
        width: 600,
        height: 900,
        format: 'avif'
      });
    });

    it('returns null when primary item has clap', () => {
      const avif = buildAvif({
        props: [ispeBox(600, 900), clapBox()],
        associations: [{ itemId: 1, propIndices: [1, 2] }]
      });
      expect(imageSizeFromHead(avif, avif.length)).toBeNull();
    });

    it('handles a 64-bit meta box size and needMore when meta extends past 4 KiB', async () => {
      const freeBox = box('free', new Uint8Array(6000));
      const avif = buildAvif({
        meta64Bit: true,
        extraTopBoxesBeforeMeta: [freeBox],
        props: [ispeBox(777, 888)],
        associations: [{ itemId: 1, propIndices: [1] }]
      });
      const first = imageSizeFromHead(avif.subarray(0, 4096), avif.length);
      expect(first && 'needMore' in first).toBe(true);
      expect(await readImageSize(toBlob(avif))).toEqual({
        width: 777,
        height: 888,
        format: 'avif'
      });
    });
  });

  describe('JPEG XL', () => {
    it('reads bare codestream small and non-small, ratio 0 and non-zero ratios', () => {
      const smallRatio0 = buildJxlCodestream({ small: true, width: 64, height: 96, ratio: 0 });
      expect(imageSizeFromHead(smallRatio0, smallRatio0.length)).toEqual({
        width: 64,
        height: 96,
        format: 'jxl'
      });

      const smallRatio43 = buildJxlCodestream({ small: true, height: 72, ratio: 3 }); // 4:3 -> 96x72
      expect(imageSizeFromHead(smallRatio43, smallRatio43.length)).toEqual({
        width: 96,
        height: 72,
        format: 'jxl'
      });

      const nonSmallRatio0 = buildJxlCodestream({
        small: false,
        width: 1920,
        height: 1080,
        ratio: 0
      });
      expect(imageSizeFromHead(nonSmallRatio0, nonSmallRatio0.length)).toEqual({
        width: 1920,
        height: 1080,
        format: 'jxl'
      });

      const nonSmallRatio169 = buildJxlCodestream({ small: false, height: 1080, ratio: 5 }); // 16:9 -> 1920x1080
      expect(imageSizeFromHead(nonSmallRatio169, nonSmallRatio169.length)).toEqual({
        width: 1920,
        height: 1080,
        format: 'jxl'
      });
    });

    it('applies JXL orientation and rejects explicit intrinsic_size', () => {
      const rot6 = buildJxlCodestream({ small: false, width: 300, height: 500, orientation: 6 });
      expect(imageSizeFromHead(rot6, rot6.length)).toEqual({
        width: 500,
        height: 300,
        format: 'jxl'
      });

      const intrinsic = buildJxlCodestream({
        small: false,
        width: 300,
        height: 500,
        haveIntrinsicSize: true
      });
      expect(imageSizeFromHead(intrinsic, intrinsic.length)).toBeNull();
    });

    it('reads JXL in ISO-BMFF container (jxlc and split jxlp)', () => {
      const cs = buildJxlCodestream({ small: false, width: 1234, height: 567 });
      const jxlc = buildJxlContainer(cs, 'jxlc');
      expect(imageSizeFromHead(jxlc, jxlc.length)).toEqual({
        width: 1234,
        height: 567,
        format: 'jxl'
      });

      const jxlp = buildJxlContainer(cs, 'jxlp-split');
      expect(imageSizeFromHead(jxlp, jxlp.length)).toEqual({
        width: 1234,
        height: 567,
        format: 'jxl'
      });
    });
  });

  describe('TIFF', () => {
    it('reads II and MM TIFFs with orientation 6 and deferred IFD', async () => {
      const tiffII = buildTiff(300, 500, { littleEndian: true, orientation: 6 });
      expect(imageSizeFromHead(tiffII, tiffII.length)).toEqual({
        width: 500,
        height: 300,
        format: 'tiff'
      });

      const tiffMM = buildTiff(300, 500, {
        littleEndian: false,
        orientation: 6,
        useLongDims: true
      });
      expect(imageSizeFromHead(tiffMM, tiffMM.length)).toEqual({
        width: 500,
        height: 300,
        format: 'tiff'
      });

      // IFD past 4096 bytes -> needMore, resolved by readImageSize
      const deferred = buildTiff(400, 600, { littleEndian: true, ifdOffset: 12_000 });
      const first = imageSizeFromHead(deferred.subarray(0, 4096), deferred.length);
      expect(first && 'needMore' in first).toBe(true);
      expect(await readImageSize(toBlob(deferred))).toEqual({
        width: 400,
        height: 600,
        format: 'tiff'
      });

      // BigTIFF (magic 43) -> null
      const bigTiff = new Uint8Array([0x49, 0x49, 0x2b, 0x00, 0x08, 0x00, 0x00, 0x00, 0, 0, 0, 0]);
      expect(imageSizeFromHead(bigTiff, bigTiff.length)).toBeNull();
    });
  });

  it('respects non-zero Uint8Array byteOffset and byteLength', () => {
    const png = buildPng(42, 99);
    const padded = new Uint8Array(png.length + 23);
    padded.fill(0xaa);
    padded.set(png, 11);
    const slice = padded.subarray(11, 11 + png.length);
    expect(imageSizeFromHead(slice, slice.length)).toEqual({
      width: 42,
      height: 99,
      format: 'png'
    });
  });
});

// ---------------------------------------------------------------------------
// ImageMagick ground-truth tests
// ---------------------------------------------------------------------------

const hasMagick = spawnSync('magick', ['-version']).status === 0;
const magickDir = hasMagick ? mkdtempSync(join(tmpdir(), 'image-size-test-')) : '';

interface MagickCase {
  label: string;
  filename: string;
  extraArgs: string[];
  expected: ImageSize | null;
}

const seedExifPath = hasMagick ? join(magickDir, 'seed.exif') : '';
if (hasMagick) {
  // ImageMagick's JPEG encoder only writes an EXIF orientation tag when an APP1 EXIF profile
  // already exists; seed orientation=1 so `-orient RightTop` rewrites it to 6.
  const seedExif = concat(ascii('Exif\0\0'), buildExifTiffPayload(1, true));
  writeFileSync(seedExifPath, seedExif);
}

const magickCases: MagickCase[] = [
  {
    label: 'png',
    filename: 'img.png',
    extraArgs: [],
    expected: { width: 37, height: 53, format: 'png' }
  },
  {
    label: 'jpg',
    filename: 'img.jpg',
    extraArgs: [],
    expected: { width: 37, height: 53, format: 'jpeg' }
  },
  {
    label: 'jpg with -orient RightTop',
    filename: 'img-orient.jpg',
    extraArgs: ['-profile', `APP1:${seedExifPath}`, '-orient', 'RightTop'],
    expected: { width: 53, height: 37, format: 'jpeg' }
  },
  {
    label: 'webp (lossy)',
    filename: 'img-lossy.webp',
    extraArgs: [],
    expected: { width: 37, height: 53, format: 'webp' }
  },
  {
    label: 'webp (lossless)',
    filename: 'img-lossless.webp',
    extraArgs: ['-define', 'webp:lossless=true'],
    expected: { width: 37, height: 53, format: 'webp' }
  },
  {
    label: 'gif',
    filename: 'img.gif',
    extraArgs: [],
    expected: { width: 37, height: 53, format: 'gif' }
  },
  {
    label: 'bmp',
    filename: 'img.bmp',
    extraArgs: [],
    expected: { width: 37, height: 53, format: 'bmp' }
  },
  {
    label: 'tiff',
    filename: 'img.tiff',
    extraArgs: [],
    expected: { width: 37, height: 53, format: 'tiff' }
  },
  {
    label: 'avif',
    filename: 'img.avif',
    extraArgs: [],
    expected: { width: 37, height: 53, format: 'avif' }
  },
  {
    label: 'avif with -orient RightTop',
    filename: 'img-orient.avif',
    extraArgs: ['-orient', 'RightTop'],
    // A quarter turn: left to the decoder (WebKit does not apply it).
    expected: null
  },
  {
    label: 'jxl',
    filename: 'img.jxl',
    extraArgs: [],
    expected: { width: 37, height: 53, format: 'jxl' }
  },
  {
    label: 'jxl with -orient RightTop',
    filename: 'img-orient.jxl',
    extraArgs: ['-orient', 'RightTop'],
    expected: { width: 53, height: 37, format: 'jxl' }
  }
];

const generatedMagickFiles = new Map<string, Uint8Array>();
if (hasMagick) {
  for (const c of magickCases) {
    const outPath = join(magickDir, c.filename);
    const res = spawnSync('magick', ['-size', '37x53', 'xc:red', ...c.extraArgs, outPath]);
    if (res.status === 0) {
      generatedMagickFiles.set(c.label, new Uint8Array(readFileSync(outPath)));
    }
  }
}

afterAll(() => {
  if (magickDir) {
    rmSync(magickDir, { recursive: true, force: true });
  }
});

describe('ImageMagick real-encoder ground truth', () => {
  for (const c of magickCases) {
    const bytes = generatedMagickFiles.get(c.label);
    it.skipIf(!hasMagick || !bytes)(`parses real ImageMagick ${c.label}`, async () => {
      const size = await readImageSize(toBlob(bytes!));
      expect(size).toEqual(c.expected);
    });
  }
});

// ---------------------------------------------------------------------------
// Hostile inputs, truncation exhaustiveness, and fuzzing
// ---------------------------------------------------------------------------

describe('hostile and malformed inputs', () => {
  it('returns null for empty, 1-byte, and signature-only inputs', () => {
    expect(imageSizeFromHead(new Uint8Array(0), 0)).toBeNull();
    expect(imageSizeFromHead(new Uint8Array([0xff]), 1)).toBeNull();

    const signatures: Uint8Array[] = [
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      new Uint8Array([0xff, 0xd8]),
      ascii('GIF87a'),
      ascii('GIF89a'),
      ascii('BM'),
      concat(ascii('RIFF'), u32le(4), ascii('WEBP')),
      box('ftyp', concat(ascii('avif'), u32be(0))),
      new Uint8Array([0xff, 0x0a]),
      new Uint8Array([0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]),
      new Uint8Array([0x49, 0x49, 0x2a, 0x00]),
      new Uint8Array([0x4d, 0x4d, 0x00, 0x2a])
    ];

    for (const sig of signatures) {
      expect(imageSizeFromHead(sig, sig.length)).toBeNull();
    }
  });

  it('survives truncating every happy-path fixture at every length from 0 to full', () => {
    const fixtures: Array<{ name: string; bytes: Uint8Array; expected: ImageSize }> = [
      {
        name: 'png',
        bytes: buildPng(100, 200),
        expected: { width: 100, height: 200, format: 'png' }
      },
      {
        name: 'jpeg-sof0',
        bytes: buildJpeg(100, 200),
        expected: { width: 100, height: 200, format: 'jpeg' }
      },
      {
        name: 'jpeg-exif-mm',
        bytes: buildJpeg(100, 200, { exifOrientation: 6, exifLittleEndian: false }),
        expected: { width: 200, height: 100, format: 'jpeg' }
      },
      {
        name: 'gif89a',
        bytes: buildGif(100, 200),
        expected: { width: 100, height: 200, format: 'gif' }
      },
      {
        name: 'bmp-40',
        bytes: buildBmp(100, -200, 40),
        expected: { width: 100, height: 200, format: 'bmp' }
      },
      {
        name: 'bmp-12',
        bytes: buildBmp(100, 200, 12),
        expected: { width: 100, height: 200, format: 'bmp' }
      },
      {
        name: 'webp-vp8',
        bytes: buildWebpVp8(100, 200),
        expected: { width: 100, height: 200, format: 'webp' }
      },
      {
        name: 'webp-vp8l',
        bytes: buildWebpVp8l(100, 200),
        expected: { width: 100, height: 200, format: 'webp' }
      },
      {
        name: 'webp-vp8x',
        bytes: buildWebpVp8x(100, 200),
        expected: { width: 100, height: 200, format: 'webp' }
      },
      {
        name: 'avif',
        bytes: buildAvif({
          props: [ispeBox(100, 200), irotBox(2)],
          associations: [{ itemId: 1, propIndices: [1, 2] }]
        }),
        expected: { width: 100, height: 200, format: 'avif' }
      },
      {
        name: 'jxl-bare',
        bytes: buildJxlCodestream({ small: false, width: 100, height: 200, orientation: 6 }),
        expected: { width: 200, height: 100, format: 'jxl' }
      },
      {
        name: 'jxl-container',
        bytes: buildJxlContainer(
          buildJxlCodestream({ small: true, width: 64, height: 96 }),
          'jxlc'
        ),
        expected: { width: 64, height: 96, format: 'jxl' }
      },
      {
        name: 'tiff-ii',
        bytes: buildTiff(100, 200, { littleEndian: true, orientation: 6 }),
        expected: { width: 200, height: 100, format: 'tiff' }
      }
    ];

    for (const { bytes, expected } of fixtures) {
      for (let len = 0; len <= bytes.length; len++) {
        const prefix = bytes.subarray(0, len);

        // Case 1: file itself is truncated to `len` (never returns needMore)
        const truncatedRes = imageSizeFromHead(prefix, len);
        if (truncatedRes !== null) {
          expect('needMore' in truncatedRes).toBe(false);
          expect(truncatedRes).toEqual(expected);
        }

        // Case 2: prefix of full-sized file (may return null, valid needMore, or expected)
        const prefixRes = imageSizeFromHead(prefix, bytes.length);
        if (prefixRes !== null) {
          if ('needMore' in prefixRes) {
            expect(prefixRes.needMore).toBeGreaterThan(len);
            expect(prefixRes.needMore).toBeLessThanOrEqual(bytes.length);
          } else {
            expect(prefixRes).toEqual(expected);
          }
        }
      }
    }
  });

  it('rejects JPEG segment whose length points past end of file', () => {
    const badJpeg = concat([0xff, 0xd8, 0xff, 0xe2], u16be(5000), new Uint8Array(20));
    expect(imageSizeFromHead(badJpeg, badJpeg.length)).toBeNull();
  });

  it('handles hostile AVIF box sizes (0, huge 64-bit, smaller than header)', () => {
    // ftyp box size = 0 (extends to EOF -> no meta)
    const sizeZeroFtyp = concat(u32be(0), ascii('ftyp'), ascii('avif'), u32be(0), ascii('mif1'));
    expect(imageSizeFromHead(sizeZeroFtyp, sizeZeroFtyp.length)).toBeNull();

    // meta box with size = 0 and corrupt empty payload
    const validFtyp = box('ftyp', concat(ascii('avif'), u32be(0)));
    const sizeZeroMeta = concat(validFtyp, u32be(0), ascii('meta'), [0, 0, 0, 0]);
    expect(imageSizeFromHead(sizeZeroMeta, sizeZeroMeta.length)).toBeNull();

    // size = 1 with huge 64-bit size (0xFFFFFFFFFFFFFFFF)
    const huge64 = concat(
      validFtyp,
      u32be(1),
      ascii('meta'),
      u32be(0xffffffff),
      u32be(0xffffffff),
      new Uint8Array(16)
    );
    expect(imageSizeFromHead(huge64, huge64.length)).toBeNull();

    // size smaller than 8-byte header (size = 4)
    const tooSmall8 = concat(validFtyp, u32be(4), ascii('meta'), new Uint8Array(16));
    expect(imageSizeFromHead(tooSmall8, tooSmall8.length)).toBeNull();

    // size = 1 with 64-bit size smaller than 16-byte header (size = 12)
    const tooSmall16 = concat(
      validFtyp,
      u32be(1),
      ascii('meta'),
      u32be(0),
      u32be(12),
      new Uint8Array(16)
    );
    expect(imageSizeFromHead(tooSmall16, tooSmall16.length)).toBeNull();
  });

  it('never throws on 1000 random 64-byte buffers (fixed seed)', () => {
    // Mulberry32 deterministic PRNG
    let state = 0x12345678;
    const nextByte = (): number => {
      state |= 0;
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) & 0xff;
    };

    for (let i = 0; i < 1000; i++) {
      const buf = new Uint8Array(64);
      for (let j = 0; j < 64; j++) buf[j] = nextByte();
      const res = imageSizeFromHead(buf, buf.length);
      if (res !== null) {
        expect('needMore' in res).toBe(false);
        if (!('needMore' in res)) {
          expect(res.width).toBeGreaterThan(0);
          expect(res.height).toBeGreaterThan(0);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// readImageSize read-count, byte-budget, and error-resilience guarantees
// ---------------------------------------------------------------------------

describe('readImageSize bounds and resilience', () => {
  it('rejects absurd dimensions (> 1_000_000) across formats with >16-bit dimensions', () => {
    const bigPng = buildPng(1_000_001, 100);
    expect(imageSizeFromHead(bigPng, bigPng.length)).toBeNull();

    const bigBmp = buildBmp(100, 1_000_001, 40);
    expect(imageSizeFromHead(bigBmp, bigBmp.length)).toBeNull();

    const bigVp8x = buildWebpVp8x(1_000_001, 100);
    expect(imageSizeFromHead(bigVp8x, bigVp8x.length)).toBeNull();

    const bigAvif = buildAvif({
      props: [ispeBox(1_000_001, 100)],
      associations: [{ itemId: 1, propIndices: [1] }]
    });
    expect(imageSizeFromHead(bigAvif, bigAvif.length)).toBeNull();

    const bigJxl = buildJxlCodestream({ small: false, width: 1_000_001, height: 100 });
    expect(imageSizeFromHead(bigJxl, bigJxl.length)).toBeNull();

    const bigTiff = buildTiff(1_000_001, 100, { useLongDims: true });
    expect(imageSizeFromHead(bigTiff, bigTiff.length)).toBeNull();
  });

  it('never exceeds 4 reads or 1 MiB for a 3 MiB JPEG whose SOF is 2 MiB in', async () => {
    // Build 35 plain 60 KiB APP2 segments (~2.1 MiB) before SOF, plus ~1 MiB trailing data.
    const app2Chunk = buildJpegSegment(0xe2, new Uint8Array(60 * 1024));
    const segments: Uint8Array[] = [];
    for (let i = 0; i < 35; i++) segments.push(app2Chunk);
    const trailing = new Uint8Array(1024 * 1024);
    const hugeJpeg = concat(buildJpeg(800, 1200, { prefixSegments: segments }), trailing);
    expect(hugeJpeg.length).toBeGreaterThan(3 * 1024 * 1024);

    const { blob, sliceSpy, totalBytesRequested } = spyBlob(hugeJpeg);
    const result = await readImageSize(blob);
    expect(result).toBeNull();
    expect(sliceSpy.mock.calls.length).toBeLessThanOrEqual(4);
    expect(totalBytesRequested()).toBeLessThanOrEqual(1024 * 1024);
  });

  it('never exceeds 4 reads or 1 MiB for a 3 MiB TIFF whose IFD0 is 2 MiB in', async () => {
    const hugeTiff = concat(
      buildTiff(800, 1200, { ifdOffset: 2 * 1024 * 1024 }),
      new Uint8Array(1024 * 1024)
    );
    expect(hugeTiff.length).toBeGreaterThan(3 * 1024 * 1024);

    const { blob, sliceSpy, totalBytesRequested } = spyBlob(hugeTiff);
    const result = await readImageSize(blob);
    expect(result).toBeNull();
    expect(sliceSpy.mock.calls.length).toBeLessThanOrEqual(4);
    expect(totalBytesRequested()).toBeLessThanOrEqual(1024 * 1024);
  });

  it('never exceeds 4 reads or 1 MiB for a 3 MiB ICC-profile JPEG whose SOF is 2 MiB in', async () => {
    const iccSegs = buildIccApp2Segments(2 * 1024 * 1024 + 64 * 1024);
    const hugeJpeg = concat(
      buildJpeg(800, 1200, { prefixSegments: iccSegs }),
      new Uint8Array(1024 * 1024)
    );

    const { blob, sliceSpy, totalBytesRequested } = spyBlob(hugeJpeg);
    const result = await readImageSize(blob);
    expect(result).toBeNull();
    expect(sliceSpy.mock.calls.length).toBeLessThanOrEqual(4);
    expect(totalBytesRequested()).toBeLessThanOrEqual(1024 * 1024);
  });

  it('returns null and never throws when Blob cannot be read', async () => {
    const throwingSlice = {
      size: 1024,
      slice() {
        throw new Error('disk gone');
      }
    } as unknown as Blob;
    expect(await readImageSize(throwingSlice)).toBeNull();

    const rejectingRead = {
      size: 1024,
      slice() {
        return {
          arrayBuffer: () => Promise.reject(new Error('I/O failure'))
        };
      }
    } as unknown as Blob;
    expect(await readImageSize(rejectingRead)).toBeNull();
  });
});
