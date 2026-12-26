/**
 * Archives built to cost more than they weigh, and big honest ones that must
 * still import. Every archive here is written byte by byte, so its headers can
 * say anything; each bomb is a few MB at most to build.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FileEntry } from '@zip.js/zip.js';
import { InflateGate, inflateEntries, type InflateMessage } from './archive-inflate';
import {
  ArchiveBudget,
  ArchiveRefusedError,
  ENTRY_FLOOR,
  GROWTH_CEILING,
  GROWTH_FLOOR,
  LISTING_BYTES,
  MAX_ARCHIVE_DEPTH,
  entryByteLimit,
  isSizePossible,
  readEntryWithZipJs,
  smallFilesLimit
} from './archive-limits';
import { readArchive } from './archive-reader';
import { OCR_FILE_BYTES } from '#lib/util/bounded-inflate.js';
import { deflatedZeros as zeros, zipBytes, type RawEntry } from './__tests__/helpers/raw-zip';

const MiB = 2 ** 20;
const GiB = 2 ** 30;

const zipOf = (entries: RawEntry[], name = 'bomb.cbz') => new File([zipBytes(entries)], name);

let deflateRawSync: (data: Uint8Array, options?: object) => Uint8Array<ArrayBuffer>;
beforeAll(async () => {
  const module = 'node:zlib';
  const zlib = await import(/* @vite-ignore */ module);
  deflateRawSync = (data, options) => new Uint8Array(zlib.deflateRawSync(data, options));
  zeros16MiB = deflateRawSync(new Uint8Array(16 * MiB), {
    finishFlush: zlib.constants.Z_FULL_FLUSH
  });
});

let zeros16MiB: Uint8Array;
const deflatedZeros = (bytes: number) => zeros(bytes, zeros16MiB);

const noise = (length: number, seed: number) => {
  const out = new Uint8Array(length);
  let state = seed;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = state >>> 24;
  }
  return out;
};

const page = (i: number) => `vol/${String(i).padStart(4, '0')}.png`;
const bytesOf = async (file: Blob) => new Uint8Array(await file.arrayBuffer());

/** Every lane that hands out an entry's bytes, and what it made of `name`. */
async function throughEveryLane(archive: File, name: string) {
  const results: Record<string, 'read' | 'left out' | 'refused'> = {};
  const lane = async (label: string, run: () => Promise<boolean>) => {
    results[label] = await run().then(
      (read) => (read ? 'read' : 'left out'),
      () => 'refused'
    );
  };
  const reader = await readArchive(archive);
  await lane('read()', async () => (await reader.read([name])).has(name));
  await lane('files()', async () => (await reader.files([name])).files.has(name));
  await lane('files(careful)', async () =>
    (await reader.files([name], { careful: true })).files.has(name)
  );
  await lane('files(readOnly)', async () =>
    (await reader.files([name], { readOnly: true })).files.has(name)
  );
  vi.stubGlobal('Worker', undefined);
  await lane('files() without a worker', async () => (await reader.files([name])).files.has(name));
  vi.unstubAllGlobals();
  vi.stubGlobal('DecompressionStream', undefined);
  await lane('files() without a native inflater', async () =>
    (await reader.files([name])).files.has(name)
  );
  vi.unstubAllGlobals();
  return results;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('an entry against its own header', () => {
  const allUnread = {
    'read()': 'left out',
    'files()': 'refused',
    'files(careful)': 'refused',
    'files(readOnly)': 'left out',
    'files() without a worker': 'refused',
    'files() without a native inflater': 'refused'
  };

  it('yields nothing in any lane when it holds more than it declares', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const packed = deflateRawSync(noise(200_000, 1));
    const archive = zipOf([{ name: page(1), data: packed, method: 8, declared: 1000 }]);
    expect(await throughEveryLane(archive, page(1))).toEqual(allUnread);
  });

  it('stops a 2 GiB stream behind a 1000-byte header at once', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const data = deflatedZeros(2 * GiB);
    const archive = zipOf([{ name: page(1), data, method: 8, declared: 1000 }]);
    const started = performance.now();
    expect(await throughEveryLane(archive, page(1))).toEqual(allUnread);
    // Unpacking it even once takes longer than this for all six.
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it('gives an inflater little enough at once that a lie cannot fill the memory', async () => {
    const data = deflatedZeros(2 * GiB);
    // As WebKit hands out a file held in memory: all of it, in one chunk.
    const archive = zipOf([{ name: page(1), data, method: 8, declared: 20 * MiB }]);
    const given: number[] = [];
    const Native = DecompressionStream;
    vi.stubGlobal(
      'DecompressionStream',
      class {
        readable: ReadableStream;
        writable: WritableStream;
        constructor() {
          const input = new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              given.push(chunk.byteLength);
              controller.enqueue(chunk);
            }
          });
          this.writable = input.writable;
          this.readable = input.readable.pipeThrough(
            new Native('deflate-raw') as unknown as TransformStream<Uint8Array, Uint8Array>
          );
        }
      }
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await (await readArchive(archive)).read([page(1)])).size).toBe(0);
    expect(given.length).toBeGreaterThan(0);
    expect(Math.max(...given)).toBeLessThan(128 * 1024);
    // 20 MiB were declared: a handful of pieces settles it.
    expect(given.length).toBeLessThan(10);
  });

  it('is refused before a buffer is made when it declares more than its data can hold', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const data = deflateRawSync(noise(1000, 2));
    const archive = zipOf([{ name: page(1), data, method: 8, declared: 900 * GiB }]);
    expect(await throughEveryLane(archive, page(1))).toEqual(allUnread);
  });

  it('leaves its healthy neighbours alone', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const good = noise(50_000, 3);
    const packed = deflateRawSync(noise(200_000, 1));
    const reader = await readArchive(
      zipOf([
        { name: page(1), data: packed, method: 8, declared: 1000 },
        { name: page(2), data: deflateRawSync(good), method: 8, declared: good.byteLength },
        { name: page(3), data: packed, method: 8, declared: 900 * GiB }
      ])
    );
    const { files } = await reader.files([page(1), page(2), page(3)]);
    expect([...files.keys()]).toEqual([page(2)]);
    expect(await bytesOf(files.get(page(2))!)).toEqual(good);
  });

  it('is counted by us, not only by zip.js: a source that never ends is cut off', async () => {
    let produced = 0;
    const endless = {
      compressionMethod: 9,
      encrypted: false,
      compressedSize: 10,
      uncompressedSize: 100_000,
      async getData(to: WritableStream<Uint8Array>) {
        const writer = to.getWriter();
        for (;;) {
          await writer.write(new Uint8Array(16_384));
          produced += 16_384;
        }
      }
    } as unknown as FileEntry;
    await expect(readEntryWithZipJs(endless)).rejects.toThrow(/larger than its header/);
    expect(produced).toBeLessThanOrEqual(100_000);
  });

  it('is held to it by the worker too, whatever the main thread asked for', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const data = deflateRawSync(noise(1000, 2));
    const posted: InflateMessage[] = [];
    await inflateEntries(
      {
        fileId: 'x',
        blob: zipOf([{ name: page(1), data, method: 8, declared: 900 * GiB }]),
        scratch: null,
        entries: [{ filename: page(1), offset: 0 }]
      },
      (message) => posted.push(message),
      new InflateGate()
    );
    expect(posted.at(-1)).toMatchObject({ type: 'inflate-complete', failed: [page(1)] });
  });
});

describe('an archive against its size', () => {
  it('refuses 10 GB of zeros, by name, without unpacking any of it', async () => {
    const data = deflatedZeros(10 * GiB);
    const archive = zipOf([{ name: page(1), data, method: 8, declared: 10 * GiB }], 'zeros.cbz');
    expect(archive.size).toBeLessThan(11 * MiB);
    const inflater = vi.fn();
    vi.stubGlobal('DecompressionStream', inflater);
    await expect(readArchive(archive)).rejects.toThrow(ArchiveRefusedError);
    await expect(readArchive(archive)).rejects.toThrow(/^Unpacks to far too much: "zeros\.cbz"/);
    expect(inflater).not.toHaveBeenCalled();
  });

  it('refuses the same zeros spread over many pages', async () => {
    const data = deflatedZeros(32 * MiB);
    const entries = Array.from({ length: 320 }, (_, i) => ({
      name: page(i),
      data,
      method: 8,
      declared: 32 * MiB
    }));
    await expect(readArchive(zipOf(entries))).rejects.toThrow(ArchiveRefusedError);
  });

  it.each([
    ['packed', 8],
    ['stored', 0]
  ])('refuses overlapping entries that share one %s run of bytes', async (_, method) => {
    const data = method === 8 ? deflatedZeros(16 * MiB) : noise(4 * MiB, 4);
    const declared = method === 8 ? 16 * MiB : data.byteLength;
    const entries: RawEntry[] = [{ name: page(0), data, method, declared }];
    for (let i = 1; i < 400; i++) entries.push({ name: page(i), sameAs: 0 });
    const archive = zipOf(entries);
    expect(archive.size).toBeLessThan(5 * MiB);
    await expect(readArchive(archive)).rejects.toThrow(ArchiveRefusedError);
  });

  it('refuses a million empty entries', async () => {
    const archive = zipOf(Array.from({ length: 1_000_000 }, (_, i) => ({ name: `${i}.png` })));
    await expect(readArchive(archive)).rejects.toThrow(/^Too many files: "bomb\.cbz"/);
  }, 60_000);
});

describe('the list of files', () => {
  it.each([0, 1])(
    'is not read to the end of the file because it says it is empty (%i files)',
    async (count) => {
      const small = zipBytes([{ name: 'a.jpg', data: new Uint8Array(1) }]);
      const end = new DataView(small.buffer, small.length - 22);
      end.setUint16(10, count, true);
      end.setUint32(12, 0, true);
      end.setUint32(16, 0, true);
      const bomb = new File([new Uint8Array(LISTING_BYTES + 1), small], 'bomb.cbz');
      const slice = vi.spyOn(bomb, 'slice');
      const whole = vi.spyOn(bomb, 'arrayBuffer');
      const opened = readArchive(bomb);
      if (count > 0) await expect(opened).rejects.toBeInstanceOf(ArchiveRefusedError);
      else expect((await opened).entries).toEqual([]);
      expect(whole).not.toHaveBeenCalled();
      const longest = Math.max(...slice.mock.calls.map(([from = 0, to = bomb.size]) => to - from));
      expect(longest).toBeLessThan(MiB);
    }
  );
});

describe('archives inside archives', () => {
  /** Open the one archive in `outer`, as the import does. */
  async function inner(outer: File, name = 'inner.zip') {
    const { files } = await (await readArchive(outer)).files([name], { readOnly: true });
    return files.get(name)!;
  }

  it('share one budget: what is harmless once is refused when it adds up', async () => {
    const data = deflatedZeros(256 * MiB);
    const small = zipOf([{ name: page(1), data, method: 8, declared: 256 * MiB }]);
    await expect(readArchive(small)).resolves.toBeDefined();

    const bytes = await bytesOf(small);
    const names = Array.from({ length: 6 }, (_, i) => `${i}.zip`);
    const outer = zipOf(names.map((name) => ({ name, data: bytes })));
    const results = [];
    for (const name of names) {
      results.push(
        await readArchive(await inner(outer, name)).then(
          () => 'opened',
          (error) => (error instanceof ArchiveRefusedError ? 'refused' : error)
        )
      );
    }
    expect(results).toEqual(['opened', 'opened', 'opened', 'opened', 'refused', 'refused']);
  });

  it('cost nothing more when the same import is tried again', async () => {
    const data = deflatedZeros(256 * MiB);
    const small = zipOf([{ name: page(1), data, method: 8, declared: 256 * MiB }]);
    const outer = zipOf([{ name: 'inner.zip', data: await bytesOf(small) }]);
    for (let i = 0; i < 8; i++) {
      await expect(readArchive(await inner(outer))).resolves.toBeDefined();
    }
  });

  it('are told apart by where they are, whatever their names hold', async () => {
    const data = deflatedZeros(608 * MiB);
    const volume = await bytesOf(
      zipOf([{ name: page(1), data, method: 8, declared: 608 * MiB }], 'b.zip')
    );
    const outer = zipOf([
      { name: 'a.zip', data: await bytesOf(zipOf([{ name: 'b.zip', data: volume }])) },
      // One entry whose NAME spells the path of the other, with every separator tried.
      { name: 'a.zip\0b.zip', data: volume },
      { name: '5:a.zip5:b.zip', data: volume }
    ]);
    await expect(
      readArchive(await inner(await inner(outer, 'a.zip'), 'b.zip'))
    ).resolves.toBeDefined();
    for (const name of ['a.zip\0b.zip', '5:a.zip5:b.zip']) {
      await expect(readArchive(await inner(outer, name))).rejects.toThrow(ArchiveRefusedError);
    }
  });

  it('end somewhere', async () => {
    let archive = zipOf([{ name: page(1), data: noise(100, 5) }]);
    for (let i = 0; i < MAX_ARCHIVE_DEPTH + 1; i++) {
      archive = zipOf([{ name: 'inner.zip', data: await bytesOf(archive) }]);
    }
    for (let i = 0; i < MAX_ARCHIVE_DEPTH; i++) archive = await inner(archive);
    await expect(readArchive(archive)).resolves.toBeDefined();
    await expect(readArchive(await inner(archive))).rejects.toThrow(/inside more than/);
  });

  it('count for more than a page: each is an import of its own', async () => {
    const entries = Array.from({ length: 5000 }, (_, i) => ({ name: `${i}.zip` }));
    await expect(readArchive(zipOf(entries.slice(0, 3000)))).resolves.toBeDefined();
    await expect(readArchive(zipOf(entries))).rejects.toThrow(/^Too many files/);
  });
});

describe('the small files, which are held in memory', () => {
  const ocr = (i: number) => `vol ${i}.mokuro`;

  it('leaves out one larger than any OCR file, and reads its neighbour', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const good = noise(50_000, 11);
    const size = OCR_FILE_BYTES + 16 * MiB;
    const reader = await readArchive(
      zipOf([
        { name: ocr(1), data: deflatedZeros(size), method: 8, declared: size },
        { name: ocr(2), data: good }
      ])
    );
    const inflater = vi.fn();
    vi.stubGlobal('DecompressionStream', inflater);
    const read = await reader.read([ocr(1), ocr(2)]);
    expect([...read.keys()]).toEqual([ocr(2)]);
    expect(new Uint8Array(read.get(ocr(2))!)).toEqual(good);
    expect(inflater).not.toHaveBeenCalled();
    expect(String(error.mock.calls[0])).toContain(ocr(1));
  });

  it('refuses, by name and unread, an archive whose OCR files add up to too much', async () => {
    const data = deflatedZeros(96 * MiB);
    const names = Array.from({ length: 10 }, (_, i) => ocr(i));
    const reader = await readArchive(
      zipOf(
        names.map((name) => ({ name, data, method: 8, declared: 96 * MiB })),
        'ocr.cbz'
      )
    );
    const inflater = vi.fn();
    vi.stubGlobal('DecompressionStream', inflater);
    await expect(reader.read(names)).rejects.toThrow(ArchiveRefusedError);
    await expect(reader.read(names)).rejects.toThrow(/^Too much text: "ocr\.cbz"/);
    expect(inflater).not.toHaveBeenCalled();
  });

  it('lets through what real libraries hold', () => {
    // [bytes of the archive, bytes of OCR in it]
    const libraries = [
      [40 * MiB, 800 * MiB], // OCR files alone, packed twenty to one
      [5 * MiB, 100 * MiB],
      [6 * GiB, 600 * MiB], // two hundred volumes with their pages
      [300 * MiB, 60 * MiB]
    ];
    for (const [size, held] of libraries) expect(held).toBeLessThanOrEqual(smallFilesLimit(size));
    expect(smallFilesLimit(1)).toBe(256 * MiB);
    expect(smallFilesLimit(200 * GiB)).toBe(GiB);
  });
});

describe('archives that cannot be read', () => {
  it('names a password-protected one and says so', async () => {
    const archive = zipOf([{ name: page(1), data: noise(1000, 6), encrypted: true }], 'secret.cbz');
    await expect(readArchive(archive)).rejects.toThrow(/^Protected with a password: "secret\.cbz"/);
  });

  it('names one packed with a method nobody here reads', async () => {
    const archive = zipOf(
      [{ name: page(1), data: noise(1000, 7), method: 14, declared: 5000 }],
      'lzma.cbz'
    );
    await expect(readArchive(archive)).rejects.toThrow(/^Unsupported compression: "lzma\.cbz"/);
  });

  // The download queue tries everything else once more, in a way that leaves such pages out.
  it('refuses for good when no page can be unpacked', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const damaged = { name: page(1), data: noise(1000, 9), method: 8, declared: 5000 };
    const reader = await readArchive(zipOf([damaged], 'broken.cbz'));
    const files = reader.files([page(1)]);
    await expect(files).rejects.toThrow(/^No readable pages: every page of "broken\.cbz"/);
    await expect(files).rejects.toBeInstanceOf(ArchiveRefusedError);
  });

  it('still reads the rest when only some entries are like that', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const good = noise(1000, 8);
    const reader = await readArchive(
      zipOf([
        { name: page(1), data: noise(1000, 6), encrypted: true },
        { name: page(2), data: noise(1000, 7), method: 14, declared: 5000 },
        { name: page(3), data: good }
      ])
    );
    const { files } = await reader.files([page(1), page(2), page(3)]);
    expect([...files.keys()]).toEqual([page(3)]);
    expect((await reader.read([page(1), page(2), page(3)])).size).toBe(1);
    await expect(reader.files([page(1)])).rejects.toThrow(/password/);
  });

  it('names a truncated one, wherever it was cut', async () => {
    const whole = await bytesOf(
      zipOf(Array.from({ length: 20 }, (_, i) => ({ name: page(i), data: noise(5000, i) })))
    );
    for (const share of [0, 0.01, 0.5, 0.97, 0.999]) {
      const cut = new File([whole.slice(0, Math.floor(whole.length * share))], 'cut.cbz');
      await expect(readArchive(cut)).rejects.toThrow(/^Damaged or not a ZIP archive: "cut\.cbz"/);
    }
  });
});

describe('big honest archives', () => {
  /** Listing-only: a File that says it is `size` bytes, its headers all true. */
  const budgetFor = (size: number) => new ArchiveBudget(size);

  it('may grow as real ones do', () => {
    const shapes = [
      // A 6 GB library of packed PNGs; packed BMP scans (4:1); OCR text alone (20:1).
      { size: 6 * GiB, yields: 6.2 * GiB },
      { size: 3 * GiB, yields: 12 * GiB },
      { size: 40 * MiB, yields: 800 * MiB },
      // A small volume of nearly blank bitmaps.
      { size: 2 * MiB, yields: 900 * MiB },
      // Nothing about being big is suspicious.
      { size: 200 * GiB, yields: 201 * GiB }
    ];
    for (const { size, yields } of shapes) {
      expect(() =>
        budgetFor(size).charge('', 'x', { growth: yields - size, entries: 1 })
      ).not.toThrow();
    }
    expect(budgetFor(1).growthLimit).toBe(GROWTH_FLOOR);
    expect(budgetFor(200 * GiB).growthLimit).toBe(GROWTH_CEILING);
  });

  it('may hold as many files as real ones do', () => {
    expect(budgetFor(1).entriesLeft).toBe(ENTRY_FLOOR);
    // 3 GB of 30 KB pages, each with an OCR file and a macOS dropping.
    expect(budgetFor(3 * GiB).entriesLeft).toBeGreaterThan(3 * 100_000);
  });

  it('list and read back: 20 000 pages with their OCR files, one archive', async () => {
    const data = noise(200, 9);
    const packed = deflateRawSync(data);
    const entries: RawEntry[] = [];
    for (let i = 0; i < 20_000; i++) {
      entries.push({ name: page(i), data });
      entries.push({ name: `_ocr/${i}.json`, data: packed, method: 8, declared: data.byteLength });
    }
    const reader = await readArchive(zipOf(entries));
    expect(reader.entries).toHaveLength(40_000);
    expect(
      new Uint8Array((await reader.read(['_ocr/19999.json'])).get('_ocr/19999.json')!)
    ).toEqual(data);
  }, 30_000);

  it('read back whole from three archives deep, stored and packed', async () => {
    const pages = Array.from({ length: 12 }, (_, i) => noise(300_000, 100 + i));
    for (const method of [0, 8]) {
      const pack = (name: string, data: Uint8Array<ArrayBuffer>): RawEntry =>
        method === 8
          ? { name, data: deflateRawSync(data), method, declared: data.byteLength }
          : { name, data };
      const volume = zipOf(
        pages.map((data, i) => pack(page(i), data)),
        'volume.cbz'
      );
      const series = zipOf([pack('volume.cbz', await bytesOf(volume))]);
      const library = zipOf([pack('series.zip', await bytesOf(series))]);
      let archive = library;
      for (const name of ['series.zip', 'volume.cbz']) {
        const { files } = await (await readArchive(archive)).files([name], { readOnly: true });
        archive = files.get(name)!;
      }
      const { files } = await (await readArchive(archive)).files(pages.map((_, i) => page(i)));
      for (let i = 0; i < pages.length; i++) {
        expect(await bytesOf(files.get(page(i))!)).toEqual(pages[i]);
      }
    }
  });

  it('are measured by what deflate can really do', () => {
    const packed = deflatedZeros(16 * MiB);
    const entry = {
      compressionMethod: 8,
      encrypted: false,
      compressedSize: packed.byteLength,
      uncompressedSize: 16 * MiB
    };
    // The best zlib can do is possible; a tenth more is not.
    expect(isSizePossible(entry)).toBe(true);
    expect(isSizePossible({ ...entry, uncompressedSize: 17.6 * MiB })).toBe(false);
    expect(entryByteLimit({ ...entry, compressedSize: 2 ** 40 }, 10)).toBe(10_320);
  });
});
