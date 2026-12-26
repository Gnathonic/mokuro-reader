import { get } from 'svelte/store';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { VolumeMetadata } from '#lib/types/index.js';

/**
 * An archive taken from Local Folder into the app: what the worker is handed, and
 * what the row in the progress tracker says while it works. The pool, the
 * scratch space and the import are fakes.
 */
const h = vi.hoisted(() => ({
  addTask: vi.fn(),
  saveVolume: vi.fn(async () => {}),
  readArchive: vi.fn(),
  scratch: true,
  /** What `reader.files()` tells while it unpacks. */
  unpack: vi.fn(),
  /** What lies in the library beside the archive. */
  listed: [] as { provider: string; fileId: string; path: string }[],
  release: vi.fn(async () => {}),
  provider: {
    type: 'filesystem',
    supportsWorkerDownload: false,
    downloadConcurrencyLimit: 4,
    downloadFile: vi.fn()
  }
}));

vi.mock('#lib/catalog/db.js', () => ({
  db: {
    volumes: { get: vi.fn(async () => undefined), update: vi.fn(async () => 1) },
    volume_ocr: { get: vi.fn(async () => undefined) },
    volume_files: { get: vi.fn(async () => undefined) }
  }
}));
vi.mock('./upload', () => ({ requestPersistentStorage: vi.fn(async () => true) }));
vi.mock('./file-processing-pool', () => ({
  getFileProcessingPool: vi.fn(async () => ({ addTask: h.addTask })),
  incrementPoolUsers: vi.fn(),
  decrementPoolUsers: vi.fn()
}));
vi.mock('./sync/providers/google-drive/api-client', () => ({ driveApiClient: {} }));
vi.mock('./sync/providers/google-drive/drive-files-cache', () => ({ driveFilesCache: {} }));
vi.mock('./sync/unified-cloud-manager', () => ({
  unifiedCloudManager: {
    getActiveProvider: () => h.provider,
    getCloudVolume: (path: string) => ({ provider: 'filesystem', fileId: path, path }),
    getAllCloudVolumes: () => h.listed
  }
}));
vi.mock('./sync/sidecar-backfill', () => ({
  queueSidecarBackfillForVolume: vi.fn(),
  queueSidecarBackfillFromImport: vi.fn()
}));
vi.mock('#lib/import/index.js', () => ({
  processVolume: vi.fn(async () => ({
    metadata: { volumeUuid: 'u', series: 'S', seriesUuid: 's', volume: 'V' },
    ocrData: { volume_uuid: 'u', pages: [] },
    fileData: { volume_uuid: 'u', files: {} }
  })),
  saveVolume: h.saveVolume,
  deleteVolumeCompletely: vi.fn(async () => {}),
  isSystemFile: () => false,
  isImageExtension: (ext: string) => ext === 'jpg',
  getImageMimeType: () => 'image/jpeg'
}));
vi.mock('#lib/import/archive-reader.js', () => ({
  storesBlobsFaithfully: async () => h.scratch,
  readArchive: h.readArchive
}));
vi.mock('#lib/import/archive-scratch.js', () => ({
  scratchFilesSupported: async () => h.scratch,
  leaseScratchDirectory: async (directory: string) => ({
    directory,
    open: async () => new File(['zip'], 'archive'),
    release: h.release
  })
}));
vi.mock('#lib/catalog/stranded-rows.js', () => ({
  dropStrandedMetadataOnlyRow: vi.fn(async () => {})
}));
vi.mock('#lib/metadata/series-backfill.js', () => ({ hasWritableNonServerProvider: () => false }));
vi.mock('#lib/metadata/series-file-sync.js', () => ({ scheduleSeriesFileWrite: vi.fn() }));
vi.mock('#lib/metadata/layer-sync.js', () => ({ pullLayersForVolume: vi.fn(async () => 0) }));

import { goneWhen } from '#lib/import/__tests__/helpers/failing-file.js';
import { ArchiveRefusedError, ArchiveUnreadableError } from '#lib/import/archive-limits.js';
import { downloadQueue } from './download-queue';
import { progressTrackerStore } from './progress-tracker';

const MiB = 2 ** 20;
const PATH = 'S/Vol 1.cbz';
/** 500 MB that nobody may read here. */
const picked = Object.assign(new File([], 'Vol 1.cbz'), {
  stream: vi.fn(),
  arrayBuffer: vi.fn(),
  slice: vi.fn()
});
Object.defineProperty(picked, 'size', { value: 500 * MiB });

async function start(cloudProvider = 'filesystem') {
  downloadQueue.queueVolume({
    volume_uuid: PATH,
    series_uuid: 's',
    series_title: 'S',
    volume_title: 'Vol 1',
    mokuro_version: 'unknown',
    page_count: 0,
    character_count: 0,
    page_char_counts: [],
    isPlaceholder: true,
    cloudProvider,
    cloudFileId: PATH,
    cloudPath: PATH,
    cloudSize: 500 * MiB
  } as unknown as VolumeMetadata);
  await vi.waitFor(() => expect(h.addTask).toHaveBeenCalledTimes(1));
  return h.addTask.mock.calls[0][0];
}

describe('an archive from Local Folder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.scratch = true;
    h.listed = [];
    h.provider.type = 'filesystem';
    h.provider.supportsWorkerDownload = false;
    h.provider.downloadFile.mockResolvedValue(picked);
    h.saveVolume.mockReset().mockResolvedValue(undefined);
    h.readArchive.mockResolvedValue({
      entries: [{ filename: '1.jpg', size: 1 }],
      read: async () => new Map(),
      files: h.unpack
    });
    h.unpack.mockImplementation(async (_, { onProgress }) => {
      onProgress(1, 2);
      onProgress(2, 2);
      return { files: new Map([['1.jpg', new File(['p'], '1.jpg')]]), release: async () => {} };
    });
    progressTrackerStore.clearAll();
  });

  it('is handed to the worker unread, to be copied to scratch space', async () => {
    const task = await start();
    expect(await task.prepareData()).toMatchObject({
      mode: 'download-and-decompress',
      provider: 'filesystem',
      credentials: { file: picked },
      scratch: { file: 'archive' },
      expectedSize: 500 * MiB
    });
    // The pieces in flight, not the archive.
    expect(task.memoryRequirement).toBe(64 * MiB);
    expect(h.provider.downloadFile).toHaveBeenCalledTimes(1);
    for (const read of [picked.stream, picked.arrayBuffer, picked.slice]) {
      expect(read).not.toHaveBeenCalled();
    }
    await task.onError({ error: 'end of this test' });
  });

  it('goes to the worker without scratch space where there is none', async () => {
    h.scratch = false;
    const task = await start();
    const data = await task.prepareData();
    expect(data.credentials.file).toBe(picked);
    expect(data).not.toHaveProperty('scratch');
    expect(task.memoryRequirement).toBe(2.8 * 500 * MiB);
    await task.onError({ error: 'end of this test' });
  });

  it('says what happens to it as it happens', async () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const task = await start();
    const seen: [number, string | undefined][] = [];
    const stop = progressTrackerStore.subscribe(({ processes }) => {
      const row = processes.find(({ id }) => id === `download-${PATH}`);
      if (row) seen.push([row.progress, row.status]);
    });
    await task.prepareData();
    // Nothing was read so far.
    expect(seen.at(-1)![0]).toBe(0);
    task.onProgress({ loaded: 250 * MiB, total: 500 * MiB });
    task.onProgress({ loaded: 500 * MiB, total: 500 * MiB });
    now += 1000;
    await task.onComplete({ entries: [], archiveOnDisk: true, archiveSize: 500 * MiB }, vi.fn());
    stop();
    const said = seen.map(([, status]) => status);
    expect(said.filter((status, i) => status !== said[i - 1])).toEqual([
      'Starting download...',
      'Reading file... 250 MB of 500 MB',
      'Reading file... 500 MB of 500 MB',
      'Unpacking... 1 of 2 files',
      'Unpacking... 2 of 2 files',
      'Loading text and cover...',
      'Saving...',
      'Download complete'
    ]);
    vi.mocked(performance.now).mockRestore();
    const bar = seen.map(([progress]) => progress);
    expect(bar).toEqual([...bar].sort((a, b) => a - b));
    expect(h.saveVolume).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('calls the copy what the archive is called, for what is said about it', async () => {
    const task = await start();
    await task.prepareData();
    await task.onComplete({ entries: [], archiveOnDisk: true, archiveSize: 1 }, vi.fn());
    expect(h.readArchive.mock.calls[0][0].name).toBe('Vol 1.cbz');
  });

  const said = () =>
    get(progressTrackerStore).processes.find(({ id }) => id === `download-${PATH}`);
  const onDisk = { entries: [], archiveOnDisk: true, archiveSize: 500 * MiB };
  /** What a save ends with on a full disk: Dexie's own error, with the browser's in it. */
  const full = () =>
    Object.assign(new Error('DataError Failed to write blobs (IOError)'), {
      name: 'AbortError',
      inner: new DOMException('Failed to write blobs (IOError)', 'DataError')
    });

  const inMemory = { entries: [], archiveSize: 500 * MiB };
  /** Ends the first try with `error` in the part named, and waits until the second is asked for. */
  async function failOnce(part: 'copy' | 'unpack' | 'save', error: Error) {
    if (part === 'unpack') h.unpack.mockRejectedValueOnce(error);
    if (part === 'save') h.saveVolume.mockRejectedValueOnce(error);
    const task = await start();
    await task.prepareData();
    vi.useFakeTimers();
    // The second is not asked for before the worker and the copy were let go of.
    const releaseMemory = vi.fn(() => expect(h.release).toHaveBeenCalledTimes(1));
    const ended =
      part === 'copy'
        ? task.onError({ error: error.message, kind: 'no-room' })
        : task.onComplete(onDisk, releaseMemory);
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(releaseMemory).toHaveBeenCalledTimes(part === 'copy' ? 0 : 1);
    return { task, ended };
  }

  const unreadable = () => new DOMException('The file could not be read', 'NotReadableError');
  const dexie = () =>
    Object.assign(new Error('UnknownError Connection is closing because of: IO error'), {
      name: 'UnknownError',
      inner: new DOMException('Connection is closing', 'UnknownError')
    });

  it.each([
    ['there is no room for the copy', 'copy', full()],
    ['the pages do not fit beside the copy', 'unpack', unreadable()],
    ['the volume does not fit beside the copy', 'save', full()],
    ['the database gives up', 'save', dexie()],
    ['the pages in memory cannot be read again', 'save', new ArchiveUnreadableError(null)],
    ['anything else goes wrong with it', 'save', new Error('no text in it')]
  ] as const)('is unpacked without a copy when %s', async (_, part, error) => {
    const seen: [number, string | undefined][] = [];
    const stop = progressTrackerStore.subscribe(({ processes }) => {
      const row = processes.find(({ id }) => id === `download-${PATH}`);
      if (row) seen.push([row.progress, row.status]);
    });
    const { task, ended } = await failOnce(part, error);
    expect(said()?.status).toBe('Waiting to try again... (2 s)');
    await vi.advanceTimersByTimeAsync(1000);
    await ended;
    expect(h.addTask.mock.calls.map(([again]) => again)).toEqual([task, task]);
    expect(get(downloadQueue)).toHaveLength(1);
    // Other downloads may go first.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(said()?.status).toBe('Waiting to try again... (23 s)');
    vi.useRealTimers();

    // The very file the first try was given: one written since then fails to be read.
    const data = await task.prepareData();
    expect(data.credentials.file).toBe(picked);
    expect(h.provider.downloadFile).toHaveBeenCalledTimes(1);
    expect(data).not.toHaveProperty('scratch');
    // It is all in memory this time.
    expect(task.memoryRequirement).toBe(2.8 * 500 * MiB);
    task.onProgress({ loaded: 1, total: 1, phase: 'unpacking' });
    expect(said()?.status).toBe('Unpacking... 1 of 1 files');
    await task.onComplete(inMemory, vi.fn());
    expect(h.addTask).toHaveBeenCalledTimes(2);
    expect(said()?.status).toBe('Download complete');
    expect(get(downloadQueue)).toEqual([]);
    const bar = seen.map(([progress]) => progress);
    expect(bar).toEqual([...bar].sort((a, b) => a - b));
    stop();
  });

  const NOT_SAVED = 'Error: The volume could not be saved. This device may be out of space.';

  it.each([
    [full(), NOT_SAVED],
    [dexie(), NOT_SAVED],
    [new ArchiveUnreadableError(null), NOT_SAVED],
    [
      new DOMException('full', 'QuotaExceededError'),
      'Error: Not enough space on this device, so the volume was not added.'
    ],
    [new Error('no text in it'), 'Error: no text in it']
  ])('is not tried a third time: %s', async (error, message) => {
    const { task, ended } = await failOnce('save', error);
    await vi.advanceTimersByTimeAsync(1000);
    await ended;
    vi.useRealTimers();
    await task.prepareData();
    h.saveVolume.mockRejectedValue(error);
    await task.onComplete(inMemory, vi.fn());
    expect(h.addTask).toHaveBeenCalledTimes(2);
    expect(said()?.status).toBe(message);
    expect(get(downloadQueue)).toEqual([]);
  });

  it('is not tried again for what the archive is, or for what lies beside it', async () => {
    const damaged = 'Damaged or not a ZIP archive: "Vol 1.cbz" could not be opened';
    h.readArchive.mockRejectedValueOnce(new Error(damaged));
    let task = await start();
    await task.prepareData();
    await task.onComplete(onDisk, vi.fn());
    expect(said()?.status).toBe(`Error: ${damaged}`);

    h.addTask.mockClear();
    h.unpack.mockRejectedValueOnce(new ArchiveRefusedError('Too much text'));
    task = await start();
    await task.prepareData();
    await task.onComplete(onDisk, vi.fn());
    expect(said()?.status).toBe('Error: Too much text');

    h.addTask.mockClear();
    h.listed = [{ provider: 'filesystem', fileId: 'm', path: 'S/Vol 1.mokuro' }];
    task = await start();
    await task.prepareData();
    h.provider.downloadFile.mockRejectedValueOnce(new DOMException('It is gone', 'NotFoundError'));
    await task.onComplete(onDisk, vi.fn());
    expect(said()?.status).toBe('Error: It is gone');
    expect(h.addTask).toHaveBeenCalledTimes(1);
    expect(h.saveVolume).not.toHaveBeenCalled();
  });

  const UNREADABLE = 'Could not read all pages, so the volume was not added. Try again.';

  it('ends when the second try finds the file changed', async () => {
    const { task, ended } = await failOnce('save', full());
    await vi.advanceTimersByTimeAsync(1000);
    await ended;
    vi.useRealTimers();
    await task.prepareData();
    await task.onError({ error: UNREADABLE });
    expect(said()?.status).toBe(`Error: ${UNREADABLE}`);
    expect(h.addTask).toHaveBeenCalledTimes(2);
    expect(get(downloadQueue)).toEqual([]);
  });

  it('ends when the text beside it cannot be read, without a word about space', async () => {
    h.listed = [{ provider: 'filesystem', fileId: 'm', path: 'S/Vol 1.mokuro' }];
    const task = await start();
    await task.prepareData();
    h.provider.downloadFile.mockResolvedValueOnce(goneWhen(() => true, '{}', 'Vol 1.mokuro'));
    await task.onComplete(onDisk, vi.fn());
    expect(said()?.status).toBe(`Error: ${UNREADABLE}`);
    expect(h.addTask).toHaveBeenCalledTimes(1);
    expect(h.saveVolume).not.toHaveBeenCalled();
  });

  it('says that the device is full, and downloads no cloud volume twice', async () => {
    Object.assign(h.provider, { type: 'webdav', supportsWorkerDownload: true });
    let task = await start('webdav');
    await task.prepareData();
    await task.onError({ error: 'No space available for this operation', kind: 'no-room' });
    expect(said()?.status).toBe(
      'Error: Not enough space on this device, so the volume was not added.'
    );

    h.addTask.mockClear();
    h.saveVolume.mockRejectedValue(dexie());
    task = await start('webdav');
    await task.prepareData();
    await task.onComplete(onDisk, vi.fn());
    expect(said()?.status).toBe(NOT_SAVED);
    expect(h.addTask).toHaveBeenCalledTimes(1);
  });

  it('counts the files of an archive unpacked in the worker', async () => {
    const task = await start();
    task.onProgress({ loaded: 3, total: 12, phase: 'unpacking' });
    expect(said()).toMatchObject({ status: 'Unpacking... 3 of 12 files', progress: 75 / 4 });
    await task.onError({ error: 'end of this test' });
  });

  it('installs nothing when the file could not be read to its end', async () => {
    const task = await start();
    await task.prepareData();
    await task.onError({ error: 'The file changed while it was read' });
    expect(h.saveVolume).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(get(downloadQueue)).toEqual([]);
    expect(said()?.status).toBe('Error: The file changed while it was read');
  });
});
