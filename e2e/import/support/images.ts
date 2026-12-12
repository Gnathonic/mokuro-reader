import * as zlib from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_FIXED_OVERHEAD = 8 + 25 + 12 + 12; // signature + IHDR + IDAT framing + IEND
const MIN_PNG_SIZE = 72; // 1x1 RGB PNG with level-0 deflate

function initXorshift32(seed: number): number {
  // Mix seed so adjacent seeds diverge immediately and state is never 0.
  let x = ((seed | 0) ^ 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  return x === 0 ? 0x6d2b79f5 : x;
}

/** A small deterministic PRNG-filled buffer (xorshift32 over a Uint32Array view is fine). Must be FAST: ~1 GiB/s. */
export function noiseBytes(length: number, seed: number): Buffer {
  if (!Number.isInteger(length) || length < 0) {
    throw new RangeError(`length must be a non-negative integer, got ${length}`);
  }
  if (length === 0) {
    return Buffer.alloc(0);
  }

  // Buffer.allocUnsafeSlow guarantees byteOffset === 0 (always 4-byte aligned for Uint32Array)
  // without paying the zero-initialization cost of Buffer.alloc / new ArrayBuffer.
  const buf = Buffer.allocUnsafeSlow(length);
  const words = length >>> 2;
  const view = new Uint32Array(buf.buffer, buf.byteOffset, words);

  let x = initXorshift32(seed);
  for (let i = 0; i < words; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    view[i] = x;
  }

  const rem = length & 3;
  if (rem > 0) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    const base = words << 2;
    for (let j = 0; j < rem; j++) {
      buf[base + j] = (x >>> (j * 8)) & 0xff;
    }
  }

  return buf;
}

/**
 * A VALID, browser-decodable truecolour (8-bit RGB, colour type 2) PNG of width x height whose
 * pixels are deterministic noise, so the file is incompressible. Use `zlib.deflateSync(raw, { level: 0 })`
 * for IDAT (stored blocks: fast, and the size is predictable). Filter byte 0 on every row.
 */
export function noisePng(width: number, height: number, seed: number): Buffer {
  if (!Number.isInteger(width) || width < 1 || width > 0x7fffffff) {
    throw new RangeError(`width must be a positive 32-bit integer, got ${width}`);
  }
  if (!Number.isInteger(height) || height < 1 || height > 0x7fffffff) {
    throw new RangeError(`height must be a positive 32-bit integer, got ${height}`);
  }

  const rowStride = 1 + width * 3;
  const raw = noiseBytes(height * rowStride, seed);
  // Set filter byte 0 (None) at the start of every scanline.
  for (let y = 0; y < height; y++) {
    raw[y * rowStride] = 0;
  }

  const idatData = zlib.deflateSync(raw, { level: 0 });
  const totalLen = PNG_FIXED_OVERHEAD + idatData.length;
  const out = Buffer.allocUnsafe(totalLen);

  let pos = 0;
  PNG_SIGNATURE.copy(out, pos);
  pos += 8;

  // IHDR chunk (length 13)
  out.writeUInt32BE(13, pos);
  pos += 4;
  const ihdrStart = pos;
  out.write('IHDR', pos, 4, 'ascii');
  out.writeUInt32BE(width, pos + 4);
  out.writeUInt32BE(height, pos + 8);
  out[pos + 12] = 8; // bit depth: 8
  out[pos + 13] = 2; // colour type: truecolour RGB
  out[pos + 14] = 0; // compression method: deflate
  out[pos + 15] = 0; // filter method: adaptive
  out[pos + 16] = 0; // interlace method: none
  pos += 17;
  out.writeUInt32BE(zlib.crc32(out.subarray(ihdrStart, pos)) >>> 0, pos);
  pos += 4;

  // IDAT chunk
  out.writeUInt32BE(idatData.length, pos);
  pos += 4;
  const idatStart = pos;
  out.write('IDAT', pos, 4, 'ascii');
  pos += 4;
  idatData.copy(out, pos);
  pos += idatData.length;
  out.writeUInt32BE(zlib.crc32(out.subarray(idatStart, pos)) >>> 0, pos);
  pos += 4;

  // IEND chunk (length 0)
  out.writeUInt32BE(0, pos);
  pos += 4;
  const iendStart = pos;
  out.write('IEND', pos, 4, 'ascii');
  pos += 4;
  out.writeUInt32BE(zlib.crc32(out.subarray(iendStart, pos)) >>> 0, pos);

  return out;
}

function estimatePngSize(width: number, height: number): number {
  const raw = height * (1 + width * 3);
  // zlib level-0 stored-block framing: 2-byte header + 4-byte adler32 + 5 bytes per stored block.
  const blocks = Math.max(1, Math.ceil(raw / 32768));
  return PNG_FIXED_OVERHEAD + raw + 6 + blocks * 5;
}

/**
 * A noise PNG whose FILE SIZE is as close as possible to `targetBytes` (within 1%) with roughly a
 * 2:3 width:height ratio. Returns the bytes and the chosen dimensions.
 */
export function noisePngOfSize(
  targetBytes: number,
  seed: number
): { data: Buffer; width: number; height: number } {
  if (!Number.isFinite(targetBytes) || targetBytes <= 0) {
    throw new RangeError(`targetBytes must be a positive finite number, got ${targetBytes}`);
  }
  if (targetBytes <= MIN_PNG_SIZE) {
    return { data: noisePng(1, 1, seed), width: 1, height: 1 };
  }

  // raw ≈ height * (1 + 3 * (2/3 * height)) ≈ 2 * height^2
  const approxRaw = Math.max(4, (targetBytes - PNG_FIXED_OVERHEAD - 6) / (1 + 5 / 32768));
  const baseH = Math.max(1, Math.round(Math.sqrt(approxRaw / 2)));

  let bestW = 1;
  let bestH = 1;
  let bestErr = Infinity;
  let bestRatioDiff = Infinity;

  const hMin = Math.max(1, baseH - 4);
  const hMax = baseH + 4;
  for (let h = hMin; h <= hMax; h++) {
    const idealW = Math.max(1, Math.round((approxRaw / h - 1) / 3));
    for (let dw = -1; dw <= 1; dw++) {
      const w = idealW + dw;
      if (w < 1) continue;
      const err = Math.abs(estimatePngSize(w, h) - targetBytes);
      const ratioDiff = Math.abs(w / h - 2 / 3);
      if (err < bestErr || (err === bestErr && ratioDiff < bestRatioDiff)) {
        bestErr = err;
        bestRatioDiff = ratioDiff;
        bestW = w;
        bestH = h;
      }
    }
  }

  let data = noisePng(bestW, bestH, seed);

  // If zlib stored-block framing differed slightly from our estimate, nudge height by up to ±1 row.
  const actualDiff = targetBytes - data.length;
  const rowBytes = 1 + bestW * 3;
  if (Math.abs(actualDiff) > rowBytes * 0.6) {
    const adjustedH = Math.max(1, bestH + Math.round(actualDiff / rowBytes));
    if (adjustedH !== bestH) {
      const candidate = noisePng(bestW, adjustedH, seed);
      if (Math.abs(candidate.length - targetBytes) < Math.abs(data.length - targetBytes)) {
        data = candidate;
        bestH = adjustedH;
      }
    }
  }

  return { data, width: bestW, height: bestH };
}

/** Parse width/height back out of a PNG's IHDR (used by tests). Throws on a bad signature. */
export function pngSize(png: Uint8Array): { width: number; height: number } {
  if (png.byteLength < 33) {
    throw new Error(`Invalid PNG: buffer too short (${png.byteLength} bytes)`);
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (png[i] !== PNG_SIGNATURE[i]) {
      throw new Error('Invalid PNG signature');
    }
  }

  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const ihdrLen = view.getUint32(8, false);
  const ihdrType = png[12] === 0x49 && png[13] === 0x48 && png[14] === 0x44 && png[15] === 0x52;
  if (ihdrLen !== 13 || !ihdrType) {
    throw new Error('Invalid PNG: missing or malformed IHDR chunk');
  }

  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width === 0 || height === 0) {
    throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
  }
  return { width, height };
}
