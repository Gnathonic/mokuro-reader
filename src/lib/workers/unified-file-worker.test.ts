/**
 * The Worker's backup wiring (`compress-from-db` to a cloud provider), driven
 * through its real message handler: WebDAV/bunko backups only ever take this
 * path, so the order the files go up in — and which layers the main thread
 * is told were sent — is pinned here, not only in `volume-upload-order.ts`.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fullDisk } from '#lib/import/__tests__/helpers/full-disk.js';
import { deflatedZeros, zipBytes, type RawEntry } from '#lib/import/__tests__/helpers/raw-zip.js';
import { failingAfter } from '#lib/import/__tests__/helpers/failing-file.js';

const uploadFile = vi.fn();
const downloadFile = vi.fn();
const generateVolumeSidecarsFromDb = vi.fn();

vi.mock('#lib/util/compress-volume.js', () => ({
  compressVolume: vi.fn(),
  compressVolumeFromDb: vi.fn(async () => new Blob(['zip'], { type: 'application/x-cbz' })),
  generateVolumeSidecarsFromDb: (...args: unknown[]) => generateVolumeSidecarsFromDb(...args)
}));

const createScratchWriter = vi.fn();
vi.mock('#lib/import/archive-scratch.js', async (original) => ({
  ...(await original<object>()),
  createScratchWriter: (...args: unknown[]) => createScratchWriter(...args)
}));

vi.mock('./cloud-providers', async (original) => {
  const real = await original<typeof import('./cloud-providers')>();
  return {
    getWorkerCloudProvider: (provider: 'filesystem' | 'webdav') =>
      provider === 'filesystem'
        ? real.getWorkerCloudProvider(provider)
        : { uploadFile, downloadFile }
  };
});

const layer = (layerId: string) => ({
  layerId,
  filename: `Vol 1.${layerId}.mokuro`,
  blob: new Blob([`{"${layerId}":1}`], { type: 'application/json' }),
  updatedAt: `t-${layerId}`
});

function sidecars() {
  return {
    mokuro: { filename: 'Vol 1.mokuro', blob: new Blob(['{}'], { type: 'application/json' }) },
    thumbnail: { filename: 'Vol 1.webp', blob: new Blob(['img'], { type: 'image/webp' }) },
    layers: [layer('gcv'), layer('edit')]
  };
}

const posted: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  vi.spyOn(self, 'postMessage').mockImplementation(((message: Record<string, unknown>) => {
    posted.push(message);
  }) as typeof self.postMessage);
  await import('./unified-file-worker');
});

beforeEach(() => {
  posted.length = 0;
  uploadFile.mockReset();
  uploadFile.mockImplementation(async ({ filename }: { filename: string }) => ({
    fileId: `id:${filename}`,
    modifiedTime: '2026-10-30T00:00:00.000Z'
  }));
  generateVolumeSidecarsFromDb.mockReset();
  generateVolumeSidecarsFromDb.mockResolvedValue(sidecars());
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.mocked(console.log).mockRestore();
  vi.mocked(console.warn).mockRestore();
});

async function backup(): Promise<Record<string, unknown>> {
  self.dispatchEvent(
    new MessageEvent('message', {
      data: {
        mode: 'compress-from-db',
        provider: 'webdav',
        volumeUuid: 'v1',
        volumeTitle: 'Vol 1',
        seriesTitle: 'Series',
        credentials: { serverUrl: 'https://host', username: 'a', password: 'p' },
        includeSidecars: true,
        serverCompilesMetadata: true,
        editLayerSync: 'push',
        accountScope: 'webdav:https://host|a'
      }
    })
  );
  await vi.waitFor(() => {
    expect(posted.some((m) => m.type === 'complete' || m.type === 'error')).toBe(true);
  });
  return posted.find((m) => m.type === 'complete' || m.type === 'error')!;
}

const sentNames = () => uploadFile.mock.calls.map(([args]) => args.filename);

describe('unified-file-worker compress-from-db backup', () => {
  it('sends the edit layer after the archive it is anchored on', async () => {
    const done = await backup();
    expect(done.type).toBe('complete');
    expect(sentNames()).toEqual([
      'Vol 1.mokuro',
      'Vol 1.gcv.mokuro',
      'Vol 1.webp',
      'Vol 1.cbz',
      'Vol 1.edit.mokuro'
    ]);
    expect(done.layerSnapshots).toEqual([
      { layerId: 'gcv', updatedAt: 't-gcv', size: layer('gcv').blob.size },
      { layerId: 'edit', updatedAt: 't-edit', size: layer('edit').blob.size }
    ]);
  });

  it('builds the layer sidecars for the provider it uploads to', async () => {
    // A server OCR pulled from bunko is kept off that provider by its
    // `cloud.server_compiled` mark, which only counts on the provider named.
    await backup();
    expect(generateVolumeSidecarsFromDb).toHaveBeenCalledWith(
      'v1',
      undefined,
      expect.objectContaining({ provider: 'webdav', cloud: true })
    );
  });

  it('reports only the layers that went up: a refused edit layer stays unstamped', async () => {
    uploadFile.mockImplementation(async ({ filename }: { filename: string }) => {
      if (filename === 'Vol 1.edit.mokuro') throw new Error('409 no-volume');
      return { fileId: `id:${filename}` };
    });
    const done = await backup();
    expect(done.type).toBe('complete');
    expect(done.fileId).toBe('id:Vol 1.cbz');
    expect(done.layerSnapshots).toEqual([
      { layerId: 'gcv', updatedAt: 't-gcv', size: layer('gcv').blob.size }
    ]);
  });

  it('a layer the server refuses (403) before the archive does not fail the backup', async () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    uploadFile.mockImplementation(async ({ filename }: { filename: string }) => {
      if (filename === 'Vol 1.gcv.mokuro') {
        throw Object.assign(new Error('WebDAV upload failed: 403 Forbidden'), { status: 403 });
      }
      return { fileId: `id:${filename}` };
    });
    const done = await backup();
    expect(done.type).toBe('complete');
    expect(sentNames()).toContain('Vol 1.cbz');
    expect(done.layerSnapshots).toEqual([
      { layerId: 'edit', updatedAt: 't-edit', size: layer('edit').blob.size }
    ]);
    vi.mocked(console.debug).mockRestore();
  });
});

/**
 * The download lanes that unpack in memory, where the browser gives no scratch
 * file (Safari and iOS, a private window) or has no room for one.
 */
describe('unified-file-worker unpacking a download in memory', { timeout: 30_000 }, () => {
  const MiB = 2 ** 20;
  const GiB = 2 ** 30;
  let deflateRawSync: (data: Uint8Array, options?: object) => Uint8Array<ArrayBuffer>;
  let run: Uint8Array;

  beforeAll(async () => {
    const module = 'node:zlib';
    const zlib = await import(/* @vite-ignore */ module);
    deflateRawSync = (data, options) => new Uint8Array(zlib.deflateRawSync(data, options));
    run = deflateRawSync(new Uint8Array(16 * MiB), {
      finishFlush: zlib.constants.Z_FULL_FLUSH
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    downloadFile.mockReset();
  });

  type Done = {
    type: string;
    error?: string;
    archiveSize?: number;
    entries: { filename: string; data: ArrayBuffer }[];
  };

  async function send(data: Record<string, unknown>): Promise<Done> {
    posted.length = 0;
    self.dispatchEvent(new MessageEvent('message', { data }));
    const end = () => posted.find((m) => m.type === 'complete' || m.type === 'error');
    await vi.waitFor(() => expect(end()).toBeDefined(), { timeout: 20_000 });
    return end() as unknown as Done;
  }

  const sendFile = (file: Blob, rest = {}) =>
    send({
      mode: 'download-and-decompress',
      provider: 'filesystem',
      fileId: 'f',
      fileName: 'x.cbz',
      credentials: { file },
      ...rest
    });

  const LANES: [string, (bytes: Uint8Array<ArrayBuffer>) => Promise<Done>][] = [
    ['Local Folder', (bytes) => sendFile(new File([bytes], 'x.cbz'))],
    [
      'a cloud provider',
      (bytes) => {
        downloadFile.mockResolvedValue(bytes.buffer);
        return send({
          mode: 'download-and-decompress',
          provider: 'webdav',
          fileId: 'f',
          fileName: 'x.cbz',
          credentials: {}
        });
      }
    ]
  ];

  const text = (value: string) => new TextEncoder().encode(value) as Uint8Array<ArrayBuffer>;
  const good: RawEntry[] = [
    { name: 'a/001.png', data: text('stored page') },
    {
      name: 'a/002.png',
      get data() {
        return deflateRawSync(text('packed page'));
      },
      method: 8,
      declared: 'packed page'.length
    }
  ];

  it.each([
    ['fails', 'NotReadableError'],
    ['ends early', undefined]
  ])(
    'Local Folder: an archive whose reading %s part-way is refused, not handed over in part',
    async (_, error) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const pages = Array.from({ length: 12 }, (_, i) => ({
        name: `a/${String(i).padStart(3, '0')}.png`,
        data: new Uint8Array(5000).fill(i)
      }));
      const bytes = zipBytes(pages);
      expect(await sendFile(failingAfter(bytes, bytes.length / 2, error))).toMatchObject({
        type: 'error',
        unreadable: true,
        error: expect.stringMatching(/^Could not read all pages/)
      });
      vi.mocked(console.error).mockRestore();
    }
  );

  it.each(LANES)('%s: hands over what the archive holds', async (_, unpack) => {
    const bytes = zipBytes([...good, { name: '__MACOSX/a/._001.png', data: text('x') }]);
    const done = await unpack(bytes);
    expect(done.type).toBe('complete');
    expect(done.archiveSize).toBe(bytes.byteLength);
    expect(done.entries.map((e) => [e.filename, new TextDecoder().decode(e.data)])).toEqual([
      ['a/001.png', 'stored page'],
      ['a/002.png', 'packed page']
    ]);
  });

  it.each(LANES)('%s: counts the files it unpacks', async (_, unpack) => {
    await unpack(zipBytes(good));
    const told = posted.filter((m) => m.type === 'progress' && m.phase === 'unpacking');
    expect(told.at(-1)).toMatchObject({ fileId: 'f', loaded: 2, total: 2 });
  });

  it('Local Folder: is unpacked from the file itself, of which no copy is held', async () => {
    // A small file is read whole for its listing.
    const page = { name: 'a/003.png', data: new Uint8Array(200_000) };
    const file = new File([zipBytes([...good, page])], 'x.cbz');
    const whole = { stream: vi.spyOn(file, 'stream'), arrayBuffer: vi.spyOn(file, 'arrayBuffer') };
    expect((await sendFile(file)).entries).toHaveLength(3);
    expect(whole.stream).not.toHaveBeenCalled();
    expect(whole.arrayBuffer).not.toHaveBeenCalled();
    // Nothing was read ahead of the unpacking, so nothing says so.
    expect(posted.filter((m) => m.type === 'progress' && !m.phase)).toEqual([]);
  });

  describe('Local Folder, with scratch space', () => {
    const scratch = { scratch: { directory: 'd', file: 'archive' }, expectedSize: 1 };
    const discard = vi.fn(async () => {});
    const writer = (write: (chunk: Uint8Array, at: number) => void) =>
      createScratchWriter.mockResolvedValue({
        create: async () => ({ write, close: () => {} }),
        discard
      });
    beforeEach(() => {
      discard.mockClear();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('is copied there and not unpacked here', async () => {
      let size = 0;
      writer((chunk) => (size += chunk.byteLength));
      const bytes = zipBytes(good);
      const done = await sendFile(new File([bytes], 'x.cbz'), scratch);
      expect(done).toMatchObject({ archiveOnDisk: true, entries: [], archiveSize: bytes.length });
      expect(size).toBe(bytes.length);
    });

    it('says so when there is no room for the copy, and unpacks nothing here', async () => {
      // The browser had said that there is room: it goes by the size of the disk.
      writer(() => {
        throw new DOMException('No space available for this operation', 'QuotaExceededError');
      });
      const file = new File([zipBytes(good)], 'x.cbz');
      expect(await sendFile(file, scratch)).toMatchObject({ type: 'error', kind: 'no-room' });
      expect(discard).toHaveBeenCalledTimes(1);

      createScratchWriter.mockRejectedValue(new Error('no scratch files here'));
      expect(await sendFile(file, scratch)).toMatchObject({ type: 'error', kind: 'no-room' });
    });

    it('fails with any other fault of the copy', async () => {
      writer(() => {
        throw new Error('the file changed');
      });
      const done = await sendFile(new File([zipBytes(good)], 'x.cbz'), scratch);
      expect(done).toMatchObject({ type: 'error', error: 'the file changed' });
      expect(done).not.toHaveProperty('kind');
      expect(discard).toHaveBeenCalled();
    });
  });

  it('a cloud provider: a full disk ends the download, there is no file to go back to', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    downloadFile.mockRejectedValue(new DOMException('No space', 'QuotaExceededError'));
    createScratchWriter.mockResolvedValue({
      create: async () => ({ write: () => {}, close: () => {} }),
      discard: async () => {}
    });
    const done = await send({
      mode: 'download-and-decompress',
      provider: 'webdav',
      fileId: 'f',
      fileName: 'x.cbz',
      credentials: {},
      scratch: { directory: 'd', file: 'archive' }
    });
    expect(done).toMatchObject({ type: 'error', kind: 'no-room' });
    expect(downloadFile).toHaveBeenCalledTimes(1);
    vi.mocked(console.error).mockRestore();
  });

  it('a cloud provider: is unpacked in memory where no scratch file can be made', async () => {
    downloadFile.mockResolvedValue(zipBytes(good).buffer);
    createScratchWriter.mockRejectedValue(new Error('no scratch files here'));
    const done = await send({
      mode: 'download-and-decompress',
      provider: 'webdav',
      fileId: 'f',
      fileName: 'x.cbz',
      credentials: {},
      scratch: { directory: 'd', file: 'archive' }
    });
    expect(done.entries).toHaveLength(2);
  });

  it.each([
    ['goes away', 'stored', 0, 0],
    ['goes away', 'packed', 8, 0],
    ['is cut short', 'stored', 0, 20_000],
    ['is cut short', 'packed', 8, 20_000]
  ])('Local Folder: no part of an archive that %s (%s pages)', async (_, __, method, left) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const pages = Array.from({ length: 12 }, (_, i) => {
      const data = crypto.getRandomValues(new Uint8Array(5000));
      return method === 0
        ? { name: `${i}.png`, data }
        : { name: `${i}.png`, data: deflateRawSync(data), method, declared: data.length };
    });
    const bytes = zipBytes(pages);
    const file = new File([bytes], 'x.cbz');
    const unreadable = failingAfter(bytes, 0, 'NotReadableError').slice(1, 2);
    const { slice } = file;
    let reads = 0;
    // The listing and the first pages were read by then. What is left of it can still be.
    file.slice = (start = 0, end = bytes.length) =>
      reads++ < 6 || end <= left ? slice.call(file, start, end) : unreadable;
    const done = await sendFile(file);
    expect(done).toMatchObject({
      type: 'error',
      error: 'Could not read all pages, so the volume was not added. Try again.'
    });
    vi.mocked(console.error).mockRestore();
  });

  it.each(LANES)('%s: refuses what a disk has room for and memory has not', async (_, unpack) => {
    // Within what an import may unpack to scratch space: this lane keeps it all in memory.
    const pages = Array.from({ length: 4 }, (_, i) => ({
      name: `${i}.png`,
      data: deflatedZeros(128 * MiB, run),
      method: 8,
      declared: 128 * MiB
    }));
    const inflater = vi.fn();
    vi.stubGlobal('DecompressionStream', inflater);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const done = await unpack(zipBytes(pages));
    expect(done.type).toBe('error');
    expect(done.error).toContain('x.cbz');
    expect(inflater).not.toHaveBeenCalled();
  });

  it.each(LANES)('%s: refuses 3 GiB of zeros, by name and unread', async (_, unpack) => {
    const bytes = zipBytes([
      { name: '1.png', data: deflatedZeros(3 * GiB, run), method: 8, declared: 3 * GiB }
    ]);
    const inflater = vi.fn();
    vi.stubGlobal('DecompressionStream', inflater);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const done = await unpack(bytes);
    expect(done.type).toBe('error');
    expect(done.error).toMatch(/^Unpacks to far too much: "x\.cbz"/);
    expect(inflater).not.toHaveBeenCalled();
    vi.mocked(console.error).mockRestore();
  });

  it.each(LANES)('%s: refuses an archive of which no page can be unpacked', async (_, unpack) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const data = new Uint8Array(1000).fill(7);
    const damaged = { name: 'a/001.png', data, method: 8, declared: 5000 };
    const words = { type: 'error', error: expect.stringMatching(/^No readable pages: .*"x\.cbz"/) };
    expect(await unpack(zipBytes([damaged]))).toMatchObject(words);
    // Its text alone is no volume.
    expect(await unpack(zipBytes([damaged, { name: 'a.mokuro', data }]))).toMatchObject(words);
    expect(await unpack(zipBytes([{ ...damaged, encrypted: true }]))).toMatchObject({
      type: 'error',
      error: expect.stringMatching(/^Protected with a password: "x\.cbz"/)
    });
    // One page that can be, or none in it at all: as ever.
    expect((await unpack(zipBytes([damaged, ...good.slice(1)]))).entries).toHaveLength(1);
    expect((await unpack(zipBytes([{ name: 'a.mokuro', data }]))).entries).toHaveLength(1);
    vi.mocked(console.error).mockRestore();
  });

  it.each(LANES)('%s: leaves out a page that lies about its size', async (_, unpack) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const data = deflatedZeros(2 * GiB, run);
    let given = 0;
    const Native = DecompressionStream;
    vi.stubGlobal(
      'DecompressionStream',
      class {
        readable: ReadableStream;
        writable: WritableStream;
        constructor(format: CompressionFormat) {
          const input = new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              given += chunk.byteLength;
              controller.enqueue(chunk);
            }
          });
          this.writable = input.writable;
          this.readable = input.readable.pipeThrough(
            new Native(format) as unknown as TransformStream<Uint8Array, Uint8Array>
          );
        }
      }
    );
    const done = await unpack(
      zipBytes([...good, { name: 'a/003.png', data, method: 8, declared: 1000 }])
    );
    expect(done.entries.map((e) => e.filename)).toEqual(['a/001.png', 'a/002.png']);
    // A few pieces of the 2 MB settle it; the rest is never unpacked.
    expect(given).toBeGreaterThan(0);
    expect(given).toBeLessThan(data.byteLength / 4);
    vi.mocked(console.error).mockRestore();
  });
});

/** The lane that leaves a download on disk, when the disk fills up on the way. */
describe('unified-file-worker saving a download to a full disk', () => {
  beforeEach(async () => {
    const real = await vi.importActual<typeof import('#lib/import/archive-scratch.js')>(
      '#lib/import/archive-scratch.js'
    );
    createScratchWriter.mockImplementation(
      real.createScratchWriter as (...args: unknown[]) => unknown
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    downloadFile.mockReset();
  });

  const pieces = [new Uint8Array(4).fill(1), new Uint8Array(4).fill(2), new Uint8Array(4).fill(3)];

  it.each([
    [
      'piece by piece',
      async ({ sink }: { sink: { write(chunk: Uint8Array, at: number): void } }) => {
        pieces.forEach((piece, i) => sink.write(piece, i * 4));
        return new ArrayBuffer(0);
      }
    ],
    ['in one piece', async () => new ArrayBuffer(12)]
  ])('fails, and leaves nothing behind: %s', async (_, download) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { directory, removed } = fullDisk();
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => directory } });
    downloadFile.mockImplementation(download);
    posted.length = 0;
    self.dispatchEvent(
      new MessageEvent('message', {
        data: {
          mode: 'download-and-decompress',
          provider: 'webdav',
          fileId: 'f',
          fileName: 'x.cbz',
          credentials: {},
          scratch: { directory: 'download-1', file: 'archive' }
        }
      })
    );
    const end = () => posted.find((m) => m.type === 'complete' || m.type === 'error');
    await vi.waitFor(() => expect(end()).toBeDefined());
    expect(end()).toMatchObject({
      type: 'error',
      error: 'Not enough space on this device, so the volume was not added.'
    });
    expect(removed).toEqual(['download-1']);
    vi.mocked(console.error).mockRestore();
  });
});
