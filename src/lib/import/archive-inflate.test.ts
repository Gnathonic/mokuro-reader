import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BlobReader, ZipReader, type FileEntry } from '@zip.js/zip.js';
import {
  InflateGate,
  discard,
  entryDataOffset,
  inflateEntries,
  inflateNatively,
  releaseBuffer,
  type InflateMessage
} from './archive-inflate';

// The app's tsconfig has no `@types/node` (browser globals only); load Node
// test helpers and `e2e/import/support/zip-writer.ts` dynamically so
// `svelte-check` stays clean while Vitest runs against real ZIP archives.
interface NodeProcess {
  pid: number;
  cwd(): string;
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
}
const nodeProcess = (globalThis as unknown as { process: NodeProcess }).process;

interface ZipEntryInput {
  name: string;
  data?: Uint8Array;
  method?: 'store' | 'deflate';
  dataDescriptor?: boolean;
  localExtra?: Uint8Array;
  centralExtra?: Uint8Array;
}
interface ZipWriterOptions {
  method?: 'store' | 'deflate';
  zip64?: 'auto' | 'always';
  comment?: string;
  prefixBytes?: number;
}
interface WrittenEntry {
  name: string;
  directory: boolean;
  size: number;
  compressedSize: number;
  localHeaderOffset: number;
  dataOffset: number;
}
interface ZipFileWriterInstance {
  add(entry: ZipEntryInput): Promise<WrittenEntry>;
  close(): Promise<{ path: string; size: number; entries: WrittenEntry[] }>;
}
type ZipFileWriterCtor = new (path: string, options?: ZipWriterOptions) => ZipFileWriterInstance;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

async function sha256(bytes: Uint8Array | ArrayBuffer): Promise<string> {
  const view = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function deflateRaw(input: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  const feeding = (async () => {
    if (copy.byteLength > 0) await writer.write(copy);
    await writer.close();
  })();
  const reader = cs.readable.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  await feeding;
  return concatBytes(...chunks);
}

/** Deterministic pseudo-random bytes so compressed ≈ uncompressed and every page is distinct. */
function pseudoRandom(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = state >>> 24;
  }
  return out;
}

/** Build a synthetic single-entry local header + payload Blob for low-level tests. */
function buildLocalEntryBlob(
  payload: Uint8Array,
  options: {
    prefix?: number;
    signature?: number;
    name?: string;
    extra?: Uint8Array;
    trailing?: Uint8Array;
  } = {}
): { blob: Blob; offset: number; dataStart: number } {
  const prefix = options.prefix ?? 0;
  const nameBuf = encoder.encode(options.name ?? 'page.bin');
  const extra = options.extra ?? new Uint8Array(0);
  const trailing = options.trailing ?? new Uint8Array(0);
  const header = new Uint8Array(30 + nameBuf.byteLength + extra.byteLength);
  const view = new DataView(header.buffer);
  view.setUint32(0, options.signature ?? 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, 8, true);
  view.setUint16(26, nameBuf.byteLength, true);
  view.setUint16(28, extra.byteLength, true);
  header.set(nameBuf, 30);
  if (extra.byteLength > 0) header.set(extra, 30 + nameBuf.byteLength);

  const parts: BlobPart[] = [];
  if (prefix > 0) parts.push(new Uint8Array(prefix).fill(0x4a));
  parts.push(header, new Uint8Array(payload));
  if (trailing.byteLength > 0) parts.push(new Uint8Array(trailing));
  return {
    blob: new Blob(parts),
    offset: prefix,
    dataStart: prefix + header.byteLength
  };
}

/** Create a Blob-like archive whose `.slice().stream()` uses a custom ReadableStream factory. */
function blobWithCustomStream(
  backing: Blob,
  makeStream: (start: number, end: number) => ReadableStream<Uint8Array>
): Blob {
  const origSlice = backing.slice.bind(backing);
  return new Proxy(backing, {
    get(target, prop) {
      if (prop === 'slice') {
        return (start?: number, end?: number, contentType?: string) => {
          const sliced = origSlice(start, end, contentType);
          const s = start ?? 0;
          const e = end ?? target.size;
          return new Proxy(sliced, {
            get(sTarget, sProp) {
              if (sProp === 'stream') return () => makeStream(s, e);
              const val = Reflect.get(sTarget, sProp, sTarget);
              return typeof val === 'function' ? val.bind(sTarget) : val;
            }
          });
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    }
  });
}

let tempDir: string;
let ZipFileWriter: ZipFileWriterCtor;
let nodeFs: {
  mkdirSync(path: string, options: { recursive: boolean }): void;
  readFileSync(path: string): Uint8Array;
  rmSync(path: string, options: { recursive: boolean; force: boolean }): void;
};
let nodePath: {
  join(...paths: string[]): string;
  resolve(...paths: string[]): string;
};

beforeAll(async () => {
  const fsMod = 'node:fs';
  const pathMod = 'node:path';
  const zipWriterMod = '../../../e2e/import/support/zip-writer';
  nodeFs = await import(/* @vite-ignore */ fsMod);
  nodePath = await import(/* @vite-ignore */ pathMod);
  const zw = (await import(/* @vite-ignore */ zipWriterMod)) as {
    ZipFileWriter: ZipFileWriterCtor;
  };
  ZipFileWriter = zw.ZipFileWriter;
  // Keep scratch archives on the worktree disk, never /tmp (tmpfs).
  tempDir = nodePath.resolve(
    nodeProcess.cwd(),
    'test-results',
    `archive-inflate-unit-${nodeProcess.pid}`
  );
  nodeFs.mkdirSync(tempDir, { recursive: true });
});

afterAll(() => {
  if (tempDir && nodeFs) {
    nodeFs.rmSync(tempDir, { recursive: true, force: true });
  }
});

let archiveCounter = 0;

async function writeZipBlob(
  entries: ZipEntryInput[],
  options: ZipWriterOptions = {}
): Promise<{ blob: Blob; written: { path: string; size: number; entries: WrittenEntry[] } }> {
  const path = nodePath.join(tempDir, `case-${++archiveCounter}.zip`);
  const writer = new ZipFileWriter(path, options);
  for (const entry of entries) await writer.add(entry);
  const written = await writer.close();
  const bytes = nodeFs.readFileSync(path);
  return { blob: new Blob([new Uint8Array(bytes)]), written };
}

describe('releaseBuffer & discard', () => {
  it('detaches an owned ArrayBuffer and ignores empty or already-detached buffers', () => {
    const buf = new ArrayBuffer(1024);
    releaseBuffer(buf);
    expect(buf.byteLength).toBe(0);
    expect(buf.detached).toBe(true);
    // Calling again on an already-detached or empty buffer must not throw.
    expect(() => releaseBuffer(buf)).not.toThrow();
    expect(() => releaseBuffer(new ArrayBuffer(0))).not.toThrow();
  });

  it('discard detaches a full-buffer Uint8Array but never detaches a sub-view into a larger buffer', () => {
    const owned = new Uint8Array(4096);
    discard(owned);
    expect(owned.buffer.byteLength).toBe(0);

    const shared = new ArrayBuffer(4096);
    const full = new Uint8Array(shared);
    full.fill(0xab);
    const headView = new Uint8Array(shared, 0, 1024);
    const midView = new Uint8Array(shared, 1024, 1024);
    const tailView = new Uint8Array(shared, 3072, 1024);

    discard(headView);
    discard(midView);
    discard(tailView);
    expect(shared.detached).toBe(false);
    expect(shared.byteLength).toBe(4096);
    expect(full[0]).toBe(0xab);
    expect(full[4095]).toBe(0xab);
  });

  it('discard ignores zero-length views and SharedArrayBuffer views', () => {
    expect(() => discard(new Uint8Array(0))).not.toThrow();
    if (typeof SharedArrayBuffer !== 'undefined') {
      const sab = new SharedArrayBuffer(128);
      const view = new Uint8Array(sab);
      view[0] = 7;
      expect(() => discard(view)).not.toThrow();
      expect(view[0]).toBe(7);
    }
  });
});

describe('InflateGate', () => {
  it('blocks once the window is full and resumes waiters when acknowledged', async () => {
    const gate = new InflateGate(1000);
    await gate.room(600);
    gate.sent(600);
    await gate.room(400);
    gate.sent(400);

    // Exactly at window: room() and room(1) both block.
    let wokeA = false;
    let wokeB = false;
    const waitA = gate.room(200).then(() => {
      wokeA = true;
    });
    const waitB = gate.room().then(() => {
      wokeB = true;
    });

    await Promise.resolve();
    expect(wokeA).toBe(false);
    expect(wokeB).toBe(false);

    // Free 100 bytes: room() can wake (900 < 1000), room(200) still waits (900 + 200 > 1000).
    gate.acknowledged(100);
    await waitB;
    expect(wokeB).toBe(true);
    expect(wokeA).toBe(false);

    // Free another 100 bytes: 800 + 200 <= 1000 -> wakes waitA.
    gate.acknowledged(100);
    await waitA;
    expect(wokeA).toBe(true);
  });

  it('allows a single entry larger than the window once nothing else is outstanding', async () => {
    const gate = new InflateGate(1000);
    await gate.reserve(5000);

    // While the oversized entry is outstanding, even a tiny entry waits.
    let tinyWoke = false;
    const tinyWait = gate.reserve(10).then(() => {
      tinyWoke = true;
    });
    await Promise.resolve();
    expect(tinyWoke).toBe(false);

    gate.acknowledged(5000);
    await tinyWait;
    expect(tinyWoke).toBe(true);
  });

  it('reserve is atomic across concurrent callers in the same tick', async () => {
    const gate = new InflateGate(1000);
    let secondWoke = false;
    const p1 = gate.reserve(600);
    const p2 = gate.reserve(600).then(() => {
      secondWoke = true;
    });
    await p1;
    await Promise.resolve();
    expect(secondWoke).toBe(false);
    gate.acknowledged(600);
    await p2;
    expect(secondWoke).toBe(true);
  });

  it('clamps acknowledged bytes at zero', async () => {
    const gate = new InflateGate(100);
    gate.sent(50);
    gate.acknowledged(200);
    gate.sent(100);
    let woke = false;
    const p = gate.room(1).then(() => {
      woke = true;
    });
    await Promise.resolve();
    expect(woke).toBe(false);
    gate.acknowledged(1);
    await p;
    expect(woke).toBe(true);
  });
});

describe('entryDataOffset', () => {
  it('computes the exact data start across local/central extra mismatches, prefix bytes, descriptors, and zip64', async () => {
    const localExtra = new Uint8Array([0x55, 0x54, 0x09, 0x00, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const centralExtra = new Uint8Array([0x55, 0x54, 0x05, 0x00, 1, 2, 3, 4, 5]);
    const payload = pseudoRandom(4096, 11);
    const { blob, written } = await writeZipBlob(
      [
        {
          name: 'dir/0001.png',
          data: payload,
          method: 'deflate',
          dataDescriptor: true,
          localExtra,
          centralExtra
        }
      ],
      { zip64: 'always', prefixBytes: 4096, comment: 'unit-test' }
    );
    const zip = new ZipReader(new BlobReader(blob));
    try {
      const [entry] = (await zip.getEntries()) as FileEntry[];
      const start = await entryDataOffset(blob, entry);
      expect(start).toBe(written.entries[0].dataOffset);
    } finally {
      await zip.close();
    }
  });

  it('returns null for bad signatures, negative/invalid bounds, truncated headers, or overflow past EOF', async () => {
    const valid = buildLocalEntryBlob(new Uint8Array([1, 2, 3, 4]));
    expect(await entryDataOffset(valid.blob, { offset: 0, compressedSize: 4 })).toBe(
      valid.dataStart
    );

    const badSig = buildLocalEntryBlob(new Uint8Array([1, 2, 3, 4]), { signature: 0xdeadbeef });
    expect(await entryDataOffset(badSig.blob, { offset: 0, compressedSize: 4 })).toBeNull();

    // Negative offset must not wrap around Blob.slice.
    expect(
      await entryDataOffset(valid.blob, { offset: -valid.blob.size, compressedSize: 4 })
    ).toBeNull();
    expect(await entryDataOffset(valid.blob, { offset: 0, compressedSize: -1 })).toBeNull();

    expect(await entryDataOffset(valid.blob, { offset: Number.NaN, compressedSize: 4 })).toBeNull();
    expect(
      await entryDataOffset(valid.blob, { offset: 0, compressedSize: Number.POSITIVE_INFINITY })
    ).toBeNull();

    // Truncated local header
    expect(
      await entryDataOffset(valid.blob, { offset: valid.blob.size - 10, compressedSize: 0 })
    ).toBeNull();

    // Compressed payload runs past archive EOF
    expect(await entryDataOffset(valid.blob, { offset: 0, compressedSize: 5 })).toBeNull();
  });
});

describe('inflateNatively', () => {
  const trackUnhandled = () => {
    const reasons: unknown[] = [];
    const onUnhandled = (reason: unknown) => reasons.push(reason);
    nodeProcess.on('unhandledRejection', onUnhandled);
    return {
      reasons,
      stop: async () => {
        await new Promise((r) => setTimeout(r, 20));
        nodeProcess.off('unhandledRejection', onUnhandled);
      }
    };
  };

  it('refuses non-deflate, encrypted, untrusted headers, and missing platform APIs without calling write', async () => {
    const raw = pseudoRandom(1024, 1);
    const packed = await deflateRaw(raw);
    const { blob, offset } = buildLocalEntryBlob(packed);
    let writes = 0;
    const write = () => {
      writes++;
    };

    expect(
      await inflateNatively(
        blob,
        { compressionMethod: 0, encrypted: false, offset, compressedSize: packed.byteLength },
        write
      )
    ).toBe(false);

    expect(
      await inflateNatively(
        blob,
        { compressionMethod: 9, encrypted: false, offset, compressedSize: packed.byteLength },
        write
      )
    ).toBe(false);

    expect(
      await inflateNatively(
        blob,
        { compressionMethod: 8, encrypted: true, offset, compressedSize: packed.byteLength },
        write
      )
    ).toBe(false);

    const badSig = buildLocalEntryBlob(packed, { signature: 0x12345678 });
    expect(
      await inflateNatively(
        badSig.blob,
        {
          compressionMethod: 8,
          encrypted: false,
          offset: badSig.offset,
          compressedSize: packed.byteLength
        },
        write
      )
    ).toBe(false);

    const origDS = globalThis.DecompressionStream;
    try {
      (globalThis as unknown as { DecompressionStream: unknown }).DecompressionStream = undefined;
      expect(
        await inflateNatively(
          blob,
          { compressionMethod: 8, encrypted: false, offset, compressedSize: packed.byteLength },
          write
        )
      ).toBe(false);
    } finally {
      (globalThis as unknown as { DecompressionStream: unknown }).DecompressionStream = origDS;
    }

    expect(writes).toBe(0);
  });

  it('inflates valid multi-chunk streams and zero-length deflated entries accurately', async () => {
    const plain = pseudoRandom(256 * 1024, 99);
    const packed = await deflateRaw(plain);
    const { blob, offset } = buildLocalEntryBlob(packed);
    const out = new Uint8Array(plain.byteLength);
    let at = 0;
    const ok = await inflateNatively(
      blob,
      { compressionMethod: 8, encrypted: false, offset, compressedSize: packed.byteLength },
      (chunk) => {
        out.set(chunk, at);
        at += chunk.byteLength;
      }
    );
    expect(ok).toBe(true);
    expect(at).toBe(plain.byteLength);
    expect(await sha256(out)).toBe(await sha256(plain));

    // Valid empty deflate-raw (0x03 0x00)
    const emptyPacked = await deflateRaw(new Uint8Array(0));
    expect(emptyPacked.byteLength).toBe(2);
    const emptyEntry = buildLocalEntryBlob(emptyPacked);
    let emptyWrites = 0;
    const emptyOk = await inflateNatively(
      emptyEntry.blob,
      {
        compressionMethod: 8,
        encrypted: false,
        offset: emptyEntry.offset,
        compressedSize: emptyPacked.byteLength
      },
      () => {
        emptyWrites++;
      }
    );
    expect(emptyOk).toBe(true);
    expect(emptyWrites).toBe(0);
  });

  it('rejects compressedSize of 0, truncated streams, and trailing bytes with no unhandled rejections', async () => {
    const tracker = trackUnhandled();
    try {
      const zeroEntry = buildLocalEntryBlob(new Uint8Array(0));
      await expect(
        inflateNatively(
          zeroEntry.blob,
          { compressionMethod: 8, encrypted: false, offset: 0, compressedSize: 0 },
          () => {}
        )
      ).rejects.toThrow();

      const plain = pseudoRandom(64 * 1024, 7);
      const packed = await deflateRaw(plain);
      const truncated = packed.subarray(0, packed.byteLength - 16);
      const truncEntry = buildLocalEntryBlob(truncated);
      await expect(
        inflateNatively(
          truncEntry.blob,
          {
            compressionMethod: 8,
            encrypted: false,
            offset: 0,
            compressedSize: truncated.byteLength
          },
          () => {}
        )
      ).rejects.toThrow();

      const withTrailing = concatBytes(packed, new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
      const trailEntry = buildLocalEntryBlob(withTrailing);
      await expect(
        inflateNatively(
          trailEntry.blob,
          {
            compressionMethod: 8,
            encrypted: false,
            offset: 0,
            compressedSize: withTrailing.byteLength
          },
          () => {}
        )
      ).rejects.toThrow();

      const splitTrailing = blobWithCustomStream(
        trailEntry.blob,
        () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(packed));
              controller.enqueue(new Uint8Array([0x42]));
              controller.close();
            }
          })
      );
      await expect(
        inflateNatively(
          splitTrailing,
          {
            compressionMethod: 8,
            encrypted: false,
            offset: 0,
            compressedSize: withTrailing.byteLength
          },
          () => {}
        )
      ).rejects.toThrow();
    } finally {
      await tracker.stop();
    }
    expect(tracker.reasons).toEqual([]);
  });

  it('handles mid-stream unreadable Blob errors cleanly with no unhandled rejections or hangs', async () => {
    const tracker = trackUnhandled();
    try {
      const plain = pseudoRandom(128 * 1024, 13);
      const packed = await deflateRaw(plain);
      const { blob } = buildLocalEntryBlob(packed);
      const boom = new DOMException('file disappeared', 'NotReadableError');
      let sent = 0;
      const flaky = blobWithCustomStream(
        blob,
        () =>
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent === 0) {
                sent++;
                controller.enqueue(new Uint8Array(packed.subarray(0, 16 * 1024)));
              } else {
                controller.error(boom);
              }
            }
          })
      );

      await expect(
        inflateNatively(
          flaky,
          { compressionMethod: 8, encrypted: false, offset: 0, compressedSize: packed.byteLength },
          () => {}
        )
      ).rejects.toMatchObject({ name: 'ArchiveUnreadableError', cause: boom });
    } finally {
      await tracker.stop();
    }
    expect(tracker.reasons).toEqual([]);
  });

  it('cancels a slow/hanging source stream when write() throws mid-stream, with no unhandled rejections', async () => {
    const tracker = trackUnhandled();
    try {
      const plain = pseudoRandom(128 * 1024, 21);
      const packed = await deflateRaw(plain);
      const { blob } = buildLocalEntryBlob(packed);
      let cancelled = false;
      let pulls = 0;

      const stallingSource = blobWithCustomStream(
        blob,
        () =>
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls++;
              if (pulls === 1) {
                controller.enqueue(new Uint8Array(packed.subarray(0, 64 * 1024)));
              }
              // Second pull intentionally never enqueues or closes: would hang if not cancelled.
            },
            cancel() {
              cancelled = true;
            }
          })
      );

      const writeErr = new Error('entry is larger than its header says');
      await expect(
        inflateNatively(
          stallingSource,
          { compressionMethod: 8, encrypted: false, offset: 0, compressedSize: packed.byteLength },
          () => {
            throw writeErr;
          }
        )
      ).rejects.toBe(writeErr);
      expect(cancelled).toBe(true);
    } finally {
      await tracker.stop();
    }
    expect(tracker.reasons).toEqual([]);
  });

  it('does not detach a shared backing buffer when source yields a sub-view', async () => {
    const plain = encoder.encode('hello shared buffer world '.repeat(200));
    const packed = await deflateRaw(plain);
    const { blob } = buildLocalEntryBlob(packed);

    const big = new ArrayBuffer(packed.byteLength + 128);
    const full = new Uint8Array(big);
    full.fill(0x55);
    full.set(packed, 64);
    const view = new Uint8Array(big, 64, packed.byteLength);

    const pooledBlob = blobWithCustomStream(
      blob,
      () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(view);
            controller.close();
          }
        })
    );

    const chunks: Uint8Array[] = [];
    const ok = await inflateNatively(
      pooledBlob,
      { compressionMethod: 8, encrypted: false, offset: 0, compressedSize: packed.byteLength },
      (chunk) => {
        chunks.push(new Uint8Array(chunk));
      }
    );
    expect(ok).toBe(true);
    expect(await sha256(concatBytes(...chunks))).toBe(await sha256(plain));
    expect(big.detached).toBe(false);
    expect(full[0]).toBe(0x55);
    expect(full[big.byteLength - 1]).toBe(0x55);
  });
});

describe('inflateEntries (memory mode end-to-end)', () => {
  type CompleteMessage = Extract<InflateMessage, { type: 'inflate-complete' }>;

  async function runMemoryInflate(
    blob: Blob,
    wanted: { filename: string; offset: number }[],
    options: { window?: number; ackDelayMs?: number } = {}
  ) {
    const gate = new InflateGate(options.window);
    const entries = new Map<string, Uint8Array>();
    const state: { complete: CompleteMessage | null } = { complete: null };
    let progressCount = 0;
    let outstanding = 0;
    let maxOutstanding = 0;
    let allTransferred = true;
    const pendingAcks: Promise<void>[] = [];

    const post = (message: InflateMessage, transfer?: Transferable[]) => {
      if (message.type === 'inflate-progress') {
        progressCount++;
      } else if (message.type === 'inflate-entry') {
        if (!transfer || !transfer.includes(message.data)) allTransferred = false;
        const size = message.data.byteLength;
        outstanding += size;
        if (outstanding > maxOutstanding) maxOutstanding = outstanding;
        entries.set(message.filename, new Uint8Array(message.data.slice(0)));
        releaseBuffer(message.data);
        const ack = () => {
          outstanding -= size;
          gate.acknowledged(size);
        };
        if (options.ackDelayMs && options.ackDelayMs > 0) {
          pendingAcks.push(
            new Promise<void>((resolve) =>
              setTimeout(() => {
                ack();
                resolve();
              }, options.ackDelayMs)
            )
          );
        } else {
          ack();
        }
      } else if (message.type === 'inflate-complete') {
        state.complete = message;
      }
    };

    await inflateEntries({ fileId: 'test-id', blob, scratch: null, entries: wanted }, post, gate);
    await Promise.all(pendingAcks);
    return { entries, complete: state.complete, progressCount, maxOutstanding, allTransferred };
  }

  it.each([
    { label: 'store', options: { method: 'store' as const }, entryQuirks: {} },
    { label: 'deflate', options: { method: 'deflate' as const }, entryQuirks: {} },
    {
      label: 'data descriptors (deflate)',
      options: { method: 'deflate' as const },
      entryQuirks: { dataDescriptor: true }
    },
    {
      label: 'data descriptors (store)',
      options: { method: 'store' as const },
      entryQuirks: { dataDescriptor: true }
    },
    {
      label: 'zip64 (deflate)',
      options: { method: 'deflate' as const, zip64: 'always' as const },
      entryQuirks: {}
    },
    {
      label: 'mismatched local/central extra fields + prefix bytes + comment',
      options: { method: 'deflate' as const, prefixBytes: 4096, comment: 'archive comment' },
      entryQuirks: {
        localExtra: new Uint8Array([0x55, 0x54, 0x09, 0x00, 1, 2, 3, 4, 5, 6, 7, 8, 9]),
        centralExtra: new Uint8Array([0x55, 0x54, 0x05, 0x00, 1, 2, 3, 4, 5])
      }
    },
    {
      label: 'all quirks combined (zip64 + descriptors + mismatched extra + prefix)',
      options: {
        method: 'deflate' as const,
        zip64: 'always' as const,
        prefixBytes: 1024,
        comment: 'all'
      },
      entryQuirks: {
        dataDescriptor: true,
        localExtra: new Uint8Array([0x55, 0x54, 0x09, 0x00, 9, 8, 7, 6, 5, 4, 3, 2, 1]),
        centralExtra: new Uint8Array([0x55, 0x54, 0x05, 0x00, 9, 8, 7, 6, 5])
      }
    }
  ])('extracts every entry byte-for-byte: $label', async ({ options, entryQuirks }) => {
    const pages: [string, Uint8Array][] = [
      ['vol/0001.png', pseudoRandom(64 * 1024, 1)],
      ['vol/0002.png', new Uint8Array(32 * 1024).fill(0x41)],
      ['vol/empty.png', new Uint8Array(0)],
      ['vol/0003.png', pseudoRandom(96 * 1024, 3)]
    ];
    const inputs: ZipEntryInput[] = [
      { name: 'vol/' },
      ...pages.map(([name, data]) => ({ name, data, ...entryQuirks }))
    ];
    const { blob, written } = await writeZipBlob(inputs, options);
    const wanted = written.entries
      .filter((e) => !e.directory)
      .map((e) => ({ filename: e.name, offset: e.localHeaderOffset }));

    const result = await runMemoryInflate(blob, wanted);
    expect(result.allTransferred).toBe(true);
    expect(result.complete).toEqual({
      type: 'inflate-complete',
      fileId: 'test-id',
      scratch: null,
      placed: [],
      failed: []
    });
    expect(result.progressCount).toBeGreaterThan(0);
    expect(result.entries.size).toBe(pages.length);
    for (const [name, expected] of pages) {
      const got = result.entries.get(name)!;
      expect(got.byteLength).toBe(expected.byteLength);
      expect(await sha256(got)).toBe(await sha256(expected));
    }
  });

  it('extracts mixed store + deflate entries and falls back cleanly when DecompressionStream is absent', async () => {
    const p1 = pseudoRandom(40 * 1024, 51);
    const p2 = pseudoRandom(40 * 1024, 52);
    const { blob, written } = await writeZipBlob([
      { name: 'a.png', data: p1, method: 'store' },
      { name: 'b.png', data: p2, method: 'deflate' }
    ]);
    const wanted = written.entries.map((e) => ({ filename: e.name, offset: e.localHeaderOffset }));

    const origDS = globalThis.DecompressionStream;
    try {
      (globalThis as unknown as { DecompressionStream: unknown }).DecompressionStream = undefined;
      const result = await runMemoryInflate(blob, wanted);
      expect(result.complete?.failed).toEqual([]);
      expect(await sha256(result.entries.get('a.png')!)).toBe(await sha256(p1));
      expect(await sha256(result.entries.get('b.png')!)).toBe(await sha256(p2));
    } finally {
      (globalThis as unknown as { DecompressionStream: unknown }).DecompressionStream = origDS;
    }
  });

  it('reports missing, corrupt, and size-mismatched entries in failed without losing healthy siblings', async () => {
    const good1 = pseudoRandom(32 * 1024, 61);
    // Compressible payload so deflate uses Huffman blocks rather than stored blocks.
    const badSrc = new Uint8Array(32 * 1024).fill(0x5a);
    const smallHeaderSrc = pseudoRandom(16 * 1024, 64);
    const largeHeaderSrc = pseudoRandom(16 * 1024, 65);
    const good2 = pseudoRandom(32 * 1024, 63);
    const { blob, written } = await writeZipBlob(
      [
        { name: 'good1.png', data: good1, method: 'deflate' },
        { name: 'corrupt.png', data: badSrc, method: 'deflate' },
        { name: 'too-big.png', data: smallHeaderSrc, method: 'deflate' },
        { name: 'too-small.png', data: largeHeaderSrc, method: 'deflate' },
        { name: 'good2.png', data: good2, method: 'deflate' }
      ],
      { method: 'deflate' }
    );

    const rawArchive = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(rawArchive.buffer);

    const corruptEntry = written.entries[1];
    for (let i = 0; i < Math.min(32, corruptEntry.compressedSize); i++) {
      rawArchive[corruptEntry.dataOffset + i] ^= 0xff;
    }

    for (let p = 0; p + 46 <= rawArchive.byteLength; p++) {
      if (view.getUint32(p, true) !== 0x02014b50) continue;
      const nameLen = view.getUint16(p + 28, true);
      const name = decoder.decode(rawArchive.subarray(p + 46, p + 46 + nameLen));
      if (name === 'too-big.png') {
        view.setUint32(p + 24, 4096, true);
      } else if (name === 'too-small.png') {
        view.setUint32(p + 24, 64 * 1024, true);
      }
    }

    const corruptedBlob = new Blob([rawArchive]);
    const wanted = [
      ...written.entries.map((e) => ({ filename: e.name, offset: e.localHeaderOffset })),
      { filename: 'does-not-exist.png', offset: 0 }
    ];

    const result = await runMemoryInflate(corruptedBlob, wanted);
    expect(result.complete?.failed.sort()).toEqual([
      'corrupt.png',
      'does-not-exist.png',
      'too-big.png',
      'too-small.png'
    ]);
    expect(await sha256(result.entries.get('good1.png')!)).toBe(await sha256(good1));
    expect(await sha256(result.entries.get('good2.png')!)).toBe(await sha256(good2));
    expect(result.entries.size).toBe(2);
  });

  it('never exceeds the gate window in outstanding posted bytes', async () => {
    const ENTRY_SIZE = 64 * 1024;
    const WINDOW = 256 * 1024;
    const COUNT = 20;
    const pages: [string, Uint8Array][] = Array.from({ length: COUNT }, (_, i) => [
      `p/${String(i + 1).padStart(4, '0')}.png`,
      pseudoRandom(ENTRY_SIZE, 100 + i)
    ]);
    const { blob, written } = await writeZipBlob(
      pages.map(([name, data]) => ({ name, data, method: 'deflate' }))
    );
    const wanted = written.entries.map((e) => ({ filename: e.name, offset: e.localHeaderOffset }));

    const result = await runMemoryInflate(blob, wanted, { window: WINDOW, ackDelayMs: 5 });
    expect(result.complete?.failed).toEqual([]);
    expect(result.entries.size).toBe(COUNT);
    expect(result.maxOutstanding).toBeLessThanOrEqual(WINDOW);
    expect(result.maxOutstanding).toBeGreaterThan(ENTRY_SIZE);
    for (const [name, expected] of pages) {
      expect(await sha256(result.entries.get(name)!)).toBe(await sha256(expected));
    }
  });

  it('allows an entry larger than the window alone without deadlocking or overlapping siblings', async () => {
    const WINDOW = 128 * 1024;
    const pages: [string, Uint8Array][] = [
      ['small1.png', pseudoRandom(64 * 1024, 201)],
      ['huge.png', pseudoRandom(300 * 1024, 202)],
      ['small2.png', pseudoRandom(64 * 1024, 203)]
    ];
    const { blob, written } = await writeZipBlob(
      pages.map(([name, data]) => ({ name, data, method: 'deflate' }))
    );
    const wanted = written.entries.map((e) => ({ filename: e.name, offset: e.localHeaderOffset }));

    const result = await runMemoryInflate(blob, wanted, { window: WINDOW, ackDelayMs: 5 });
    expect(result.complete?.failed).toEqual([]);
    expect(result.entries.size).toBe(3);
    expect(result.maxOutstanding).toBe(300 * 1024);
    for (const [name, expected] of pages) {
      expect(await sha256(result.entries.get(name)!)).toBe(await sha256(expected));
    }
  });
});
