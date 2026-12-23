// @vitest-environment node
import * as zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { noiseBytes, noisePng, noisePngOfSize, pngSize } from './images.js';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface ParsedChunk {
  type: string;
  data: Buffer;
  crcStored: number;
  crcComputed: number;
}

function parsePngChunks(png: Buffer): ParsedChunk[] {
  expect(Buffer.compare(png.subarray(0, 8), PNG_SIGNATURE)).toBe(0);
  const chunks: ParsedChunk[] = [];
  let offset = 8;
  while (offset < png.length) {
    const len = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    const crcStored = png.readUInt32BE(dataEnd);
    const crcComputed = zlib.crc32(png.subarray(offset + 4, dataEnd)) >>> 0;
    chunks.push({
      type,
      data: png.subarray(dataStart, dataEnd),
      crcStored,
      crcComputed
    });
    offset = dataEnd + 4;
  }
  expect(offset).toBe(png.length);
  return chunks;
}

describe('images', () => {
  it('noisePng produces a valid PNG with exact dimensions, CRCs, and raw scanlines', () => {
    const width = 173;
    const height = 259;
    const png = noisePng(width, height, 42);

    expect(Buffer.compare(png.subarray(0, 8), PNG_SIGNATURE)).toBe(0);
    expect(pngSize(png)).toEqual({ width, height });

    const chunks = parsePngChunks(png);
    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    for (const chunk of chunks) {
      expect(chunk.crcStored).toBe(chunk.crcComputed);
    }

    // Verify IHDR bit depth (8) and colour type (2 = truecolour RGB).
    const ihdr = chunks[0].data;
    expect(ihdr.length).toBe(13);
    expect(ihdr[8]).toBe(8);
    expect(ihdr[9]).toBe(2);
    expect(ihdr[10]).toBe(0);
    expect(ihdr[11]).toBe(0);
    expect(ihdr[12]).toBe(0);

    // Inflate IDAT and check exact scanline size and filter bytes.
    const raw = zlib.inflateSync(chunks[1].data);
    const rowStride = 1 + width * 3;
    expect(raw.length).toBe(height * rowStride);
    for (let y = 0; y < height; y++) {
      expect(raw[y * rowStride]).toBe(0);
    }
  });

  it('noisePng is deterministic per seed and differs across seeds', () => {
    const a1 = noisePng(64, 96, 123);
    const a2 = noisePng(64, 96, 123);
    const b = noisePng(64, 96, 124);

    expect(Buffer.compare(a1, a2)).toBe(0);
    expect(Buffer.compare(a1, b)).not.toBe(0);
  });

  it('noisePngOfSize hits target within 1% with roughly 2:3 aspect ratio', () => {
    const target = 1_000_000;
    const { data, width, height } = noisePngOfSize(target, 7);

    expect(pngSize(data)).toEqual({ width, height });
    const relErr = Math.abs(data.length - target) / target;
    expect(relErr).toBeLessThan(0.01);

    const ratio = width / height;
    expect(ratio).toBeGreaterThan(0.6);
    expect(ratio).toBeLessThan(0.74);

    // Also verify smaller and larger targets stay within 1%.
    for (const t of [20_000, 250_000]) {
      const res = noisePngOfSize(t, 99);
      expect(Math.abs(res.data.length - t) / t).toBeLessThan(0.01);
      expect(pngSize(res.data)).toEqual({ width: res.width, height: res.height });
    }
  });

  it('pngSize throws on invalid signature or malformed header', () => {
    expect(() => pngSize(new Uint8Array(10))).toThrow();
    const bad = Buffer.from(noisePng(4, 4, 1));
    bad[0] = 0x00;
    expect(() => pngSize(bad)).toThrow(/signature/i);
  });

  it('noiseBytes handles edge lengths, determinism, and achieves fast throughput (64 MiB < 500 ms)', () => {
    expect(noiseBytes(0, 1).length).toBe(0);
    for (const len of [1, 2, 3, 4, 5, 7, 17, 1025]) {
      const a = noiseBytes(len, 5);
      const b = noiseBytes(len, 5);
      const c = noiseBytes(len, 6);
      expect(a.length).toBe(len);
      expect(Buffer.compare(a, b)).toBe(0);
      expect(Buffer.compare(a, c)).not.toBe(0);
    }

    const size = 64 * 2 ** 20;
    const t0 = performance.now();
    const buf = noiseBytes(size, 1);
    const elapsedMs = performance.now() - t0;

    expect(buf.length).toBe(size);
    expect(elapsedMs).toBeLessThan(500);
  });
});
