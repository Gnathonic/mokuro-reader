// @vitest-environment node
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BlobReader, Reader, Uint8ArrayWriter, ZipReader, configure } from '@zip.js/zip.js';
import {
  ZipFileWriter,
  writeZip,
  type WrittenArchive,
  type WrittenEntry,
  type ZipEntryInput,
  type ZipWriterOptions
} from './zip-writer.js';
import { noiseBytes } from './images.js';

configure({ useWebWorkers: false });

const HAS_UNZIP = spawnSync('unzip', ['-v'], { stdio: 'ignore' }).status === 0;

function sha256Hex(data: Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * File-descriptor Reader for @zip.js/zip.js. Used for >4 GiB archives because Node 26's
 * `fs.openAsBlob` truncates `blob.size` to uint32 (modulo 2^32) for files >= 4 GiB.
 */
class FileFdReader extends Reader<string> {
  private fd: number | null = null;
  private readonly filePath: string;

  constructor(filePath: string) {
    super(filePath);
    this.filePath = filePath;
  }

  override async init(): Promise<void> {
    this.size = fs.statSync(this.filePath).size;
    this.fd = fs.openSync(this.filePath, 'r');
  }

  override async readUint8Array(index: number, length: number): Promise<Uint8Array> {
    if (this.fd === null) {
      throw new Error('Reader not initialized');
    }
    const clampedLen = Math.max(0, Math.min(length, this.size - index));
    if (clampedLen === 0) return new Uint8Array(0);
    const buf = Buffer.allocUnsafe(clampedLen);
    let total = 0;
    while (total < clampedLen) {
      const n = fs.readSync(this.fd, buf, total, clampedLen - total, index + total);
      if (n === 0) break;
      total += n;
    }
    return total === clampedLen ? buf : buf.subarray(0, total);
  }

  closeFd(): void {
    if (this.fd !== null) {
      fs.closeSync(this.fd);
      this.fd = null;
    }
  }
}

function makeExtendedTimestampLocal(mtimeSec: number, atimeSec: number): Buffer {
  // 0x5455 Extended Timestamp: local header with 9-byte payload (flags + mtime + atime) -> 13 bytes total
  const buf = Buffer.alloc(13);
  buf.writeUInt16LE(0x5455, 0);
  buf.writeUInt16LE(9, 2);
  buf[4] = 0x03; // mtime + atime present
  buf.writeUInt32LE(mtimeSec >>> 0, 5);
  buf.writeUInt32LE(atimeSec >>> 0, 9);
  return buf;
}

function makeExtendedTimestampCentral(mtimeSec: number): Buffer {
  // 0x5455 Extended Timestamp: central header with 5-byte payload (flags + mtime) -> 9 bytes total
  const buf = Buffer.alloc(9);
  buf.writeUInt16LE(0x5455, 0);
  buf.writeUInt16LE(5, 2);
  buf[4] = 0x03;
  buf.writeUInt32LE(mtimeSec >>> 0, 5);
  return buf;
}

function assertUnzipPasses(zipPath: string): void {
  if (!HAS_UNZIP) return;
  const res = spawnSync('unzip', ['-tq', zipPath], { encoding: 'utf8' });
  expect(res.status, `unzip -tq failed:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`).toBe(0);
}

function readRangeSync(fd: number, offset: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, total, length - total, offset + total);
    if (n === 0) {
      throw new Error(`Unexpected EOF reading ${length} bytes at offset ${offset}`);
    }
    total += n;
  }
  return buf;
}

function assertRawLayout(archive: WrittenArchive, expectedInputs?: Map<string, Uint8Array>): void {
  const stat = fs.statSync(archive.path);
  expect(stat.size).toBe(archive.size);

  const fd = fs.openSync(archive.path, 'r');
  try {
    for (const entry of archive.entries) {
      const lfh = readRangeSync(fd, entry.localHeaderOffset, 30);
      // 50 4b 03 04
      expect(lfh[0]).toBe(0x50);
      expect(lfh[1]).toBe(0x4b);
      expect(lfh[2]).toBe(0x03);
      expect(lfh[3]).toBe(0x04);

      const nameLength = lfh.readUInt16LE(26);
      const localExtraLength = lfh.readUInt16LE(28);
      expect(entry.dataOffset).toBe(entry.localHeaderOffset + 30 + nameLength + localExtraLength);

      if (entry.dataDescriptor) {
        const ddSig = readRangeSync(fd, entry.dataOffset + entry.compressedSize, 4);
        expect(ddSig.readUInt32LE(0)).toBe(0x08074b50);
      }

      if (!entry.directory && expectedInputs?.has(entry.name)) {
        const expected = expectedInputs.get(entry.name)!;
        const rawPayload =
          entry.compressedSize > 0
            ? readRangeSync(fd, entry.dataOffset, entry.compressedSize)
            : Buffer.alloc(0);

        if (entry.method === 'store') {
          expect(
            Buffer.compare(
              rawPayload,
              Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength)
            )
          ).toBe(0);
        } else {
          const inflated = zlib.inflateRawSync(rawPayload);
          expect(
            Buffer.compare(
              inflated,
              Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength)
            )
          ).toBe(0);
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

async function assertRoundTripWithZipJs(
  archive: WrittenArchive,
  options?: { expectedComment?: string; verifyBytes?: boolean }
): Promise<void> {
  const verifyBytes = options?.verifyBytes ?? true;
  const blob = await fs.openAsBlob(archive.path);
  const reader = new ZipReader(new BlobReader(blob));
  try {
    const entries = await reader.getEntries();
    expect(entries.length).toBe(archive.entries.length);

    if (options?.expectedComment !== undefined) {
      expect(reader.comment).toEqual(new TextEncoder().encode(options.expectedComment));
    }

    const byName = new Map<string, WrittenEntry>();
    for (const written of archive.entries) {
      byName.set(written.name, written);
    }

    for (const zipEntry of entries) {
      const written = byName.get(zipEntry.filename);
      expect(written, `Unexpected entry "${zipEntry.filename}"`).toBeDefined();
      if (!written) continue;

      expect(zipEntry.directory).toBe(written.directory);
      expect(zipEntry.uncompressedSize).toBe(written.size);

      if (verifyBytes && !zipEntry.directory) {
        const data = await zipEntry.getData!(new Uint8ArrayWriter());
        expect(data.byteLength).toBe(written.size);
        expect(sha256Hex(data)).toBe(written.sha256);
      }
    }
  } finally {
    await reader.close();
  }
}

describe('zip-writer', () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipfx-'));
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const sampleFiles = (): { entries: ZipEntryInput[]; map: Map<string, Uint8Array> } => {
    const a = Buffer.from('Hello, streaming ZIP world!\n'.repeat(100), 'utf8');
    const b = noiseBytes(12_345, 42);
    const c = Buffer.from('tiny', 'utf8');
    const map = new Map<string, Uint8Array>([
      ['alpha.txt', a],
      ['bin/noise.bin', b],
      ['tiny.txt', c]
    ]);
    return {
      entries: [
        { name: 'alpha.txt', data: a },
        { name: 'bin/noise.bin', data: b },
        { name: 'tiny.txt', data: c }
      ],
      map
    };
  };

  async function verifyVariant(
    filename: string,
    entries: ZipEntryInput[],
    expectedMap: Map<string, Uint8Array>,
    writerOptions?: ZipWriterOptions,
    roundTripOptions?: { expectedComment?: string; skipUnzip?: boolean }
  ): Promise<WrittenArchive> {
    const zipPath = path.join(tmpDir, filename);
    const archive = await writeZip(zipPath, entries, writerOptions);
    assertRawLayout(archive, expectedMap);
    await assertRoundTripWithZipJs(archive, {
      expectedComment: roundTripOptions?.expectedComment
    });
    if (!roundTripOptions?.skipUnzip) {
      assertUnzipPasses(zipPath);
    }
    return archive;
  }

  it('round-trips store entries', async () => {
    const { entries, map } = sampleFiles();
    const archive = await verifyVariant('store.zip', entries, map, { method: 'store' });
    expect(
      archive.entries.every((e) => e.method === 'store' && !e.zip64 && !e.dataDescriptor)
    ).toBe(true);
  });

  it('round-trips deflate entries', async () => {
    const { entries, map } = sampleFiles();
    const archive = await verifyVariant('deflate.zip', entries, map, { method: 'deflate' });
    expect(archive.entries.every((e) => e.method === 'deflate')).toBe(true);
    // Repeated text should actually compress smaller.
    const alpha = archive.entries.find((e) => e.name === 'alpha.txt')!;
    expect(alpha.compressedSize).toBeLessThan(alpha.size);
  });

  it('round-trips mixed store and deflate methods', async () => {
    const { entries, map } = sampleFiles();
    entries[0].method = 'deflate';
    entries[1].method = 'store';
    entries[2].method = 'deflate';
    const archive = await verifyVariant('mixed.zip', entries, map, { method: 'store' });
    expect(archive.entries.map((e) => e.method)).toEqual(['deflate', 'store', 'deflate']);
  });

  it('round-trips dataDescriptor: true for both store and deflate', async () => {
    const { entries, map } = sampleFiles();
    entries[0].method = 'store';
    entries[0].dataDescriptor = true;
    entries[1].method = 'deflate';
    entries[1].dataDescriptor = true;
    entries[2].method = 'store';
    entries[2].dataDescriptor = true;
    const archive = await verifyVariant('data-descriptor.zip', entries, map);
    expect(archive.entries.every((e) => e.dataDescriptor && !e.zip64)).toBe(true);

    // Confirm local header CRC and 32-bit sizes are zeroed.
    const fd = fs.openSync(archive.path, 'r');
    try {
      for (const e of archive.entries) {
        const lfh = readRangeSync(fd, e.localHeaderOffset, 30);
        expect(lfh.readUInt16LE(6) & 0x0008).toBe(0x0008);
        expect(lfh.readUInt32LE(14)).toBe(0);
        expect(lfh.readUInt32LE(18)).toBe(0);
        expect(lfh.readUInt32LE(22)).toBe(0);
      }
    } finally {
      fs.closeSync(fd);
    }
  });

  it('round-trips zip64: always (both methods, without data descriptors)', async () => {
    const { entries, map } = sampleFiles();
    entries[0].method = 'store';
    entries[1].method = 'deflate';
    entries[2].method = 'deflate';
    const archive = await verifyVariant('zip64-always.zip', entries, map, { zip64: 'always' });
    expect(archive.entries.every((e) => e.zip64 && !e.dataDescriptor)).toBe(true);

    // Check 0xFFFFFFFF placeholders and 0x0001 extra field in local headers.
    const fd = fs.openSync(archive.path, 'r');
    try {
      for (const e of archive.entries) {
        const lfh = readRangeSync(fd, e.localHeaderOffset, 30);
        expect(lfh.readUInt16LE(4)).toBe(45);
        expect(lfh.readUInt32LE(18)).toBe(0xffffffff);
        expect(lfh.readUInt32LE(22)).toBe(0xffffffff);
        const nameLen = lfh.readUInt16LE(26);
        const extra = readRangeSync(fd, e.localHeaderOffset + 30 + nameLen, 20);
        expect(extra.readUInt16LE(0)).toBe(0x0001);
        expect(extra.readUInt16LE(2)).toBe(16);
        expect(Number(extra.readBigUInt64LE(4))).toBe(e.size);
        expect(Number(extra.readBigUInt64LE(12))).toBe(e.compressedSize);
      }
    } finally {
      fs.closeSync(fd);
    }
  });

  it('round-trips zip64: always with dataDescriptor: true (both methods)', async () => {
    const { entries, map } = sampleFiles();
    entries[0].method = 'store';
    entries[0].dataDescriptor = true;
    entries[1].method = 'deflate';
    entries[1].dataDescriptor = true;
    entries[2].method = 'store';
    entries[2].dataDescriptor = true;
    const archive = await verifyVariant('zip64-always-dd.zip', entries, map, { zip64: 'always' });
    expect(archive.entries.every((e) => e.zip64 && e.dataDescriptor)).toBe(true);

    // Verify 24-byte zip64 data descriptor follows each entry's data.
    const fd = fs.openSync(archive.path, 'r');
    try {
      for (const e of archive.entries) {
        const dd = readRangeSync(fd, e.dataOffset + e.compressedSize, 24);
        expect(dd.readUInt32LE(0)).toBe(0x08074b50);
        expect(dd.readUInt32LE(4)).toBe(e.crc32);
        expect(Number(dd.readBigUInt64LE(8))).toBe(e.compressedSize);
        expect(Number(dd.readBigUInt64LE(16))).toBe(e.size);
      }
    } finally {
      fs.closeSync(fd);
    }
  });

  it('supports localExtra differing in length from centralExtra (0x5455 extended timestamp)', async () => {
    const payload = Buffer.from('extended timestamp payload', 'utf8');
    const localExtra = makeExtendedTimestampLocal(1700000000, 1700000100); // 13 bytes (9-byte payload)
    const centralExtra = makeExtendedTimestampCentral(1700000000); // 9 bytes (5-byte payload)
    const entries: ZipEntryInput[] = [
      {
        name: 'stamped.txt',
        data: payload,
        localExtra,
        centralExtra
      }
    ];
    const archive = await verifyVariant(
      'extra-diff.zip',
      entries,
      new Map([['stamped.txt', payload]])
    );

    const fd = fs.openSync(archive.path, 'r');
    try {
      const lfh = readRangeSync(fd, archive.entries[0].localHeaderOffset, 30);
      expect(lfh.readUInt16LE(28)).toBe(localExtra.length);
    } finally {
      fs.closeSync(fd);
    }
  });

  it('supports prefixBytes: 1000 with absolute offsets', async () => {
    const { entries, map } = sampleFiles();
    const archive = await verifyVariant('prefix.zip', entries, map, {
      prefixBytes: 1000,
      method: 'deflate'
    });
    expect(archive.entries[0].localHeaderOffset).toBe(1000);
  });

  it('supports an archive comment', async () => {
    const { entries, map } = sampleFiles();
    const comment = 'Mokuro fixture archive — 日本語コメント';
    await verifyVariant('comment.zip', entries, map, { comment }, { expectedComment: comment });
  });

  it('supports unicode names (Japanese + emoji) and nested directory entries', async () => {
    const page1 = noiseBytes(4096, 101);
    const page2 = Buffer.from('{"blocks":[]}', 'utf8');
    const entries: ZipEntryInput[] = [
      { name: '漫画シリーズ/' },
      { name: '漫画シリーズ/第01巻 📚/' },
      { name: '漫画シリーズ/第01巻 📚/001_ページ.png', data: page1, method: 'store' },
      { name: '漫画シリーズ/第01巻 📚/001_ページ.json', data: page2, method: 'deflate' }
    ];
    const map = new Map<string, Uint8Array>([
      ['漫画シリーズ/第01巻 📚/001_ページ.png', page1],
      ['漫画シリーズ/第01巻 📚/001_ページ.json', page2]
    ]);
    const archive = await verifyVariant('unicode-dirs.zip', entries, map);
    expect(archive.entries[0].directory).toBe(true);
    expect(archive.entries[0].sha256).toBe('');
    expect(archive.entries[0].size).toBe(0);
    expect(archive.entries[1].directory).toBe(true);
    expect(archive.entries[2].directory).toBe(false);
    expect(archive.entries[3].directory).toBe(false);
  });

  it('streams ~3 MiB file sources for both store and deflate without forcing data descriptors', async () => {
    const srcSize = 3 * 1024 * 1024 + 137; // > 3 chunks of 1 MiB
    // Mix compressible and noise sections so deflate exercises multiple blocks cleanly.
    const srcData = Buffer.concat([
      noiseBytes(1024 * 1024, 77),
      Buffer.alloc(1024 * 1024, 0x61),
      noiseBytes(srcSize - 2 * 1024 * 1024, 88)
    ]);
    const srcPath = path.join(tmpDir, 'source-3mib.bin');
    fs.writeFileSync(srcPath, srcData);

    const entries: ZipEntryInput[] = [
      { name: 'streamed-store.bin', file: srcPath, method: 'store' },
      { name: 'streamed-deflate.bin', file: srcPath, method: 'deflate' },
      { name: 'streamed-deflate-dd.bin', file: srcPath, method: 'deflate', dataDescriptor: true }
    ];
    const map = new Map<string, Uint8Array>([
      ['streamed-store.bin', srcData],
      ['streamed-deflate.bin', srcData],
      ['streamed-deflate-dd.bin', srcData]
    ]);
    const archive = await verifyVariant('file-source.zip', entries, map);

    expect(archive.entries[0].dataDescriptor).toBe(false);
    expect(archive.entries[1].dataDescriptor).toBe(false);
    expect(archive.entries[2].dataDescriptor).toBe(true);
    expect(archive.entries[1].compressedSize).toBeLessThan(srcSize);

    // Verify local header was patched with real CRC/sizes for non-dataDescriptor file entries.
    const fd = fs.openSync(archive.path, 'r');
    try {
      for (const e of [archive.entries[0], archive.entries[1]]) {
        const lfh = readRangeSync(fd, e.localHeaderOffset, 30);
        expect(lfh.readUInt32LE(14)).toBe(e.crc32);
        expect(lfh.readUInt32LE(18)).toBe(e.compressedSize);
        expect(lfh.readUInt32LE(22)).toBe(e.size);
      }
    } finally {
      fs.closeSync(fd);
    }
  });

  it('handles zero-length file entries (memory and file source, store and deflate)', async () => {
    const emptyPath = path.join(tmpDir, 'empty.bin');
    fs.writeFileSync(emptyPath, Buffer.alloc(0));
    const empty = new Uint8Array(0);

    const entries: ZipEntryInput[] = [
      { name: 'empty-mem-store.txt', data: empty, method: 'store' },
      { name: 'empty-mem-deflate.txt', data: empty, method: 'deflate' },
      { name: 'empty-file-store.txt', file: emptyPath, method: 'store' },
      { name: 'empty-file-deflate.txt', file: emptyPath, method: 'deflate' }
    ];
    const map = new Map<string, Uint8Array>(entries.map((e) => [e.name, empty]));
    const archive = await verifyVariant('zero-length.zip', entries, map);
    const emptySha = sha256Hex(empty);
    for (const e of archive.entries) {
      expect(e.size).toBe(0);
      expect(e.crc32).toBe(0);
      expect(e.sha256).toBe(emptySha);
    }
  });

  it('writes 70,000 tiny entries forcing zip64 EOCD in auto mode', async () => {
    const count = 70_000;
    const zipPath = path.join(tmpDir, '70k-entries.zip');
    const tiny = Buffer.from('x', 'ascii');

    function* generateEntries(): Generator<ZipEntryInput> {
      for (let i = 0; i < count; i++) {
        yield { name: `f${i}`, data: tiny };
      }
    }

    const archive = await writeZip(zipPath, generateEntries(), { method: 'store', zip64: 'auto' });
    expect(archive.entries.length).toBe(count);
    // Individual entries don't need zip64; only the EOCD needs zip64.
    expect(archive.entries[0].zip64).toBe(false);

    const blob = await fs.openAsBlob(zipPath);
    const reader = new ZipReader(new BlobReader(blob));
    try {
      const readEntries = await reader.getEntries();
      expect(readEntries.length).toBe(count);
      // Spot-check first, middle, and last entries.
      for (const idx of [0, 35_000, count - 1]) {
        const entry = readEntries[idx];
        expect(entry.filename).toBe(`f${idx}`);
        expect(entry.directory).toBe(false);
        if (!entry.directory) {
          const bytes = await entry.getData(new Uint8ArrayWriter());
          expect(sha256Hex(bytes)).toBe(archive.entries[idx].sha256);
        }
      }
    } finally {
      await reader.close();
    }

    assertUnzipPasses(zipPath);
  }, 60_000);

  it('supports AsyncIterable input in writeZip and utf8: false for ASCII names', async () => {
    const zipPath = path.join(tmpDir, 'async-ascii.zip');
    const payload = Buffer.from('async entry', 'utf8');
    async function* gen(): AsyncGenerator<ZipEntryInput> {
      yield { name: 'ascii/file.txt', data: payload, utf8: false };
    }

    const archive = await writeZip(zipPath, gen());
    assertRawLayout(archive, new Map([['ascii/file.txt', payload]]));
    await assertRoundTripWithZipJs(archive);
    assertUnzipPasses(zipPath);

    // Bit 11 must be clear when utf8: false.
    const fd = fs.openSync(zipPath, 'r');
    try {
      const lfh = readRangeSync(fd, archive.entries[0].localHeaderOffset, 30);
      expect(lfh.readUInt16LE(6) & 0x0800).toBe(0);
    } finally {
      fs.closeSync(fd);
    }
  });

  it('throws clear errors on invalid usage', async () => {
    const zipPath = path.join(tmpDir, 'errors.zip');
    const writer = new ZipFileWriter(zipPath);

    // Missing data and file
    await expect(writer.add({ name: 'missing.txt' })).rejects.toThrow(/data or file/i);
    // Both data and file
    await expect(
      writer.add({ name: 'both.txt', data: Buffer.from('a'), file: zipPath })
    ).rejects.toThrow(/both data and file/i);
    // Non-ASCII with utf8: false
    await expect(
      writer.add({ name: '日本語.txt', data: Buffer.from('a'), utf8: false })
    ).rejects.toThrow(/ASCII/i);

    // Valid entry then duplicate
    await writer.add({ name: 'dup.txt', data: Buffer.from('first') });
    await expect(writer.add({ name: 'dup.txt', data: Buffer.from('second') })).rejects.toThrow(
      /duplicate/i
    );

    await writer.close();

    // add() after close()
    await expect(writer.add({ name: 'after.txt', data: Buffer.from('nope') })).rejects.toThrow(
      /closed/i
    );
  });

  it.skipIf(process.env.ZIPFX_HUGE !== '1')(
    'streams a 4.1 GiB sparse file in auto mode and writes valid zip64',
    async () => {
      const hugeSize = Math.floor(4.1 * 1024 * 1024 * 1024); // ~4.402 GiB (> 4 GiB)
      const hugeSrcPath = path.join(tmpDir, 'sparse-4.1gib.bin');
      const hugeZipPath = path.join(tmpDir, 'huge-4.1gib.zip');
      const tailData = Buffer.from('after-4gib-offset', 'utf8');

      try {
        const fd = fs.openSync(hugeSrcPath, 'w');
        fs.closeSync(fd);
        fs.truncateSync(hugeSrcPath, hugeSize);

        const archive = await writeZip(
          hugeZipPath,
          [
            { name: 'huge.bin', file: hugeSrcPath, method: 'store' },
            { name: 'tail.txt', data: tailData, method: 'store' }
          ],
          { zip64: 'auto' }
        );

        expect(archive.entries.length).toBe(2);
        const hugeEntry = archive.entries[0];
        const tailEntry = archive.entries[1];

        expect(hugeEntry.size).toBe(hugeSize);
        expect(hugeEntry.compressedSize).toBe(hugeSize);
        expect(hugeEntry.zip64).toBe(true);
        expect(tailEntry.localHeaderOffset).toBeGreaterThan(0xffffffff);
        expect(tailEntry.zip64).toBe(true);

        // Verify raw layout of both headers and the tail entry's payload.
        assertRawLayout(archive, new Map([['tail.txt', tailData]]));

        // Read back with @zip.js/zip.js (via FileFdReader since Node's fs.openAsBlob truncates
        // blob.size to 32 bits for files >= 4 GiB) and verify metadata + extract tail entry.
        const fdReader = new FileFdReader(hugeZipPath);
        const reader = new ZipReader(fdReader);
        try {
          const entries = await reader.getEntries();
          expect(entries.length).toBe(2);
          expect(entries[0].filename).toBe('huge.bin');
          expect(entries[0].uncompressedSize).toBe(hugeSize);
          expect(entries[1].filename).toBe('tail.txt');
          expect(entries[1].uncompressedSize).toBe(tailData.byteLength);
          const secondEntry = entries[1];
          expect(secondEntry.directory).toBe(false);
          if (!secondEntry.directory) {
            const extractedTail = await secondEntry.getData(new Uint8ArrayWriter());
            expect(sha256Hex(extractedTail)).toBe(tailEntry.sha256);
          }
        } finally {
          await reader.close();
          fdReader.closeFd();
        }

        assertUnzipPasses(hugeZipPath);
      } finally {
        fs.rmSync(hugeSrcPath, { force: true });
        fs.rmSync(hugeZipPath, { force: true });
      }
    },
    180_000
  );
});
