import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { gunzip } from './bounded-inflate';
import { readLayerFile } from '#lib/reader/edit/layer-import.js';
import { decodeMokuroSidecar } from '#lib/catalog/cloud-ocr-upgrade.js';

const MiB = 2 ** 20;

let gzipSync: (data: Uint8Array) => Uint8Array<ArrayBuffer>;
/** 512 MiB of zeros in a few megabytes. */
let bomb: Blob;

beforeAll(async () => {
  const module = 'node:zlib';
  const zlib = await import(/* @vite-ignore */ module);
  gzipSync = (data) => new Uint8Array(zlib.gzipSync(data, { level: 1 }));
  bomb = new Blob([gzipSync(new Uint8Array(512 * MiB))]);
}, 60_000);

/** The native inflater, watched: what it was given and what it gave. */
function watchInflater() {
  const seen = { given: [] as number[], produced: 0 };
  const Native = DecompressionStream;
  vi.stubGlobal(
    'DecompressionStream',
    class {
      readable: ReadableStream;
      writable: WritableStream;
      constructor(format: CompressionFormat) {
        const input = new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            seen.given.push(chunk.byteLength);
            controller.enqueue(chunk);
          }
        });
        const output = new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            seen.produced += chunk.byteLength;
            controller.enqueue(chunk);
          }
        });
        this.writable = input.writable;
        this.readable = input.readable
          .pipeThrough(new Native(format) as unknown as TransformStream<Uint8Array, Uint8Array>)
          .pipeThrough(output);
      }
    }
  );
  return seen;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('gunzip', { timeout: 30_000 }, () => {
  it('gives back what was packed', async () => {
    const text = JSON.stringify({ pages: Array.from({ length: 5000 }, (_, i) => `ページ${i}`) });
    const packed = new Blob([gzipSync(new TextEncoder().encode(text))]);
    expect(await (await gunzip(packed)).text()).toBe(text);
  });

  it('takes a file of exactly the limit, and not one byte more', async () => {
    const packed = new Blob([gzipSync(new Uint8Array(1000))]);
    expect((await gunzip(packed, 1000)).size).toBe(1000);
    await expect(gunzip(packed, 999)).rejects.toThrow(/unpacks to more than/i);
  });

  it('stops at the limit instead of unpacking the rest', async () => {
    const seen = watchInflater();
    await expect(gunzip(bomb, MiB)).rejects.toThrow(/unpacks to more than/i);
    // An inflater unpacks all it is given before anyone can look.
    expect(Math.max(...seen.given)).toBeLessThan(128 * 1024);
    expect(seen.produced).toBeLessThan(200 * MiB);
  });

  it('still fails on bytes that are not gzip, and on a truncated file', async () => {
    await expect(gunzip(new Blob(['{"pages":[]}']))).rejects.toThrow();
    const packed = gzipSync(new TextEncoder().encode('x'.repeat(5000)));
    await expect(gunzip(new Blob([packed.slice(0, packed.length - 12)]))).rejects.toThrow();
  });
});

describe('a gzip bomb posing as an OCR file', { timeout: 30_000 }, () => {
  it('is not read as a layer', async () => {
    const seen = watchInflater();
    expect(await readLayerFile(bomb, true)).toBeNull();
    expect(seen.produced).toBeLessThan(400 * MiB);
  });

  it('is not decoded as a cloud sidecar', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(decodeMokuroSidecar('Series/Vol 1.mokuro.gz', bomb)).rejects.toThrow(
      /unpacks to more than/i
    );
  });
});

it('nothing in the app unpacks in any other way', async () => {
  const modules = import.meta.glob('/src/**/*.{ts,js,svelte}', {
    query: '?raw',
    import: 'default'
  });
  const offenders: string[] = [];
  await Promise.all(
    Object.entries(modules).map(async ([path, load]) => {
      // The archive import counts each entry itself (`archive-limits.ts`).
      if (/\.test\.ts$|\/(bounded|archive)-inflate\.ts$/.test(path)) return;
      if (((await load()) as string).includes('new DecompressionStream(')) offenders.push(path);
    })
  );
  expect(Object.keys(modules).length).toBeGreaterThan(300);
  expect(offenders).toEqual([]);
}, 60_000);
