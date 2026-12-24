import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { VolumeMetadata } from '#lib/types/index.js';
import type { CloudFileMetadata } from './sync/provider-interface';

/**
 * Which listed files a download takes as the volume's sidecars. The whole queue
 * runs on a provider without worker downloads; only the pool, the cloud and the
 * import are stubbed, and what `processVolume` receives is the answer.
 */
const { processVolume, addTask, listed, provider } = vi.hoisted(() => {
  const listed: { files: CloudFileMetadata[] } = { files: [] };
  return {
    listed,
    processVolume: vi.fn(),
    addTask: vi.fn(),
    provider: {
      type: 'filesystem',
      supportsWorkerDownload: false,
      downloadConcurrencyLimit: 1,
      // The bytes say which file they came from.
      downloadFile: vi.fn(async (file: CloudFileMetadata) => new Blob([file.path]))
    }
  };
});

vi.mock('#lib/catalog/db.js', () => ({
  db: {
    volumes: { get: vi.fn(async () => undefined), update: vi.fn(async () => 1) },
    volume_ocr: { get: vi.fn(async () => undefined) },
    volume_files: { get: vi.fn(async () => undefined) }
  }
}));
vi.mock('./upload', () => ({ requestPersistentStorage: vi.fn(async () => true) }));
vi.mock('./progress-tracker', () => ({
  progressTrackerStore: {
    subscribe: (fn: (v: { processes: unknown[] }) => void) => (fn({ processes: [] }), () => {}),
    addProcess: vi.fn(),
    updateProcess: vi.fn(),
    removeProcess: vi.fn()
  }
}));
vi.mock('./worker-pool', () => ({}));
vi.mock('./file-processing-pool', () => ({
  getFileProcessingPool: vi.fn(async () => ({ addTask })),
  incrementPoolUsers: vi.fn(),
  decrementPoolUsers: vi.fn()
}));
vi.mock('./sync/providers/google-drive/api-client', () => ({ driveApiClient: {} }));
vi.mock('./sync/providers/google-drive/drive-files-cache', () => ({ driveFilesCache: {} }));
vi.mock('./sync/unified-cloud-manager', () => ({
  unifiedCloudManager: {
    getActiveProvider: () => provider,
    getCloudVolume: vi.fn(),
    getAllCloudVolumes: () => listed.files
  }
}));
vi.mock('./sync/sidecar-backfill', () => ({
  queueSidecarBackfillForVolume: vi.fn(),
  queueSidecarBackfillFromImport: vi.fn()
}));
vi.mock('#lib/import/index.js', () => ({
  processVolume,
  saveVolume: vi.fn(async () => {}),
  deleteVolumeCompletely: vi.fn(async () => {}),
  isSystemFile: () => false,
  isImageExtension: (ext: string) => ['jpg', 'webp'].includes(ext),
  getImageMimeType: () => 'image/webp'
}));
vi.mock('#lib/catalog/stranded-rows.js', () => ({
  dropStrandedMetadataOnlyRow: vi.fn(async () => {})
}));
vi.mock('#lib/metadata/series-backfill.js', () => ({ hasWritableNonServerProvider: () => false }));
vi.mock('#lib/metadata/series-file-sync.js', () => ({ scheduleSeriesFileWrite: vi.fn() }));
vi.mock('#lib/metadata/layer-sync.js', () => ({ pullLayersForVolume: vi.fn(async () => 0) }));

import { queueVolume } from './download-queue';

/** Download `S/<title>.cbz` against a listing; what the import was handed. */
async function download(title: string, paths: string[], cloudPath = `S/${title}.cbz`) {
  listed.files = paths.map((path) => ({
    provider: 'filesystem',
    fileId: path,
    path,
    modifiedTime: '',
    size: 1
  }));
  queueVolume({
    volume_uuid: cloudPath,
    series_uuid: 's',
    series_title: 'S',
    volume_title: title,
    mokuro_version: 'unknown',
    page_count: 0,
    character_count: 0,
    page_char_counts: [],
    isPlaceholder: true,
    cloudProvider: 'filesystem',
    cloudFileId: cloudPath,
    cloudPath
  } as unknown as VolumeMetadata);
  await vi.waitFor(() => expect(addTask).toHaveBeenCalledTimes(1));
  const encode = (text: string) => new TextEncoder().encode(text);
  await addTask.mock.calls[0][0].onComplete(
    {
      entries: [
        { filename: `${title}.mokuro`, data: encode('embedded') },
        { filename: 'p1.jpg', data: encode('p') }
      ],
      archiveSize: 10
    },
    () => {}
  );
  expect(processVolume).toHaveBeenCalledTimes(1);
  const { mokuroFile, thumbnailSidecar } = processVolume.mock.calls[0][0] as {
    mokuroFile: File;
    thumbnailSidecar: File | null;
  };
  return { ocr: await mokuroFile.text(), cover: await thumbnailSidecar?.text() };
}

describe('the sidecars a download takes from the listing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    processVolume.mockImplementation(async () => ({
      metadata: { volumeUuid: 'u', series: 'S', seriesUuid: 's', volume: 'V' },
      ocrData: { volume_uuid: 'u', pages: [] },
      fileData: { volume_uuid: 'u', files: {} }
    }));
  });

  it('a page image in a subfolder is not the cover', async () => {
    const got = await download('001', ['S/001.cbz', 'S/Volume 2/001.webp']);
    expect(got.cover).toBeUndefined();
  });

  it('OCR in a subfolder never replaces the copy inside the archive', async () => {
    const got = await download('Vol 1', ['S/Vol 1.cbz', 'S/Extras/Vol 1.mokuro']);
    expect(got.ocr).toBe('embedded');
  });

  it('sidecars in the series folder are still found when the archive is spelled otherwise', async () => {
    const got = await download(
      'Vol 1',
      ['S/Vol_1.cbz', 'S/Extras/Vol 1.mokuro', 'S/Vol 1.mokuro', 'S/Vol 1.webp'],
      'S/Vol_1.cbz'
    );
    expect(got.ocr).toBe('S/Vol 1.mokuro');
    expect(provider.downloadFile.mock.calls.map(([file]) => file.path)).toEqual([
      'S/Vol 1.mokuro',
      'S/Vol 1.webp'
    ]);
  });

  describe('one file per kind when several spellings are listed', () => {
    const taken = () => provider.downloadFile.mock.calls.map(([file]) => file.path);
    const spellings = [
      ['Vol 1', 'VOL 1'],
      ['Straße 1', 'STRASSE 1']
    ];

    it.each(spellings)(
      'beside another archive: only its own files (%s, %s)',
      async (own, other) => {
        const files = (title: string) =>
          ['cbz', 'mokuro', 'webp'].map((ext) => `S/${title}.${ext}`);
        const got = await download(own, [...files(own), ...files(other)]);
        expect(got).toEqual({ ocr: `S/${own}.mokuro`, cover: `S/${own}.webp` });
        expect(taken()).toEqual(files(own).slice(1));
      }
    );

    it('beside another archive, a variant spelling is not its file', async () => {
      const got = await download('Vol 1', [
        'S/Vol 1.cbz',
        'S/VOL 1.cbz',
        'S/VOL 1.mokuro',
        'S/VOL 1.webp'
      ]);
      expect(got).toEqual({ ocr: 'embedded', cover: undefined });
      expect(taken()).toEqual([]);
    });

    it('alone, the exact spelling wins, wherever it is listed', async () => {
      const got = await download('Vol 1', [
        'S/Vol 1.cbz',
        'S/VOL 1.mokuro',
        'S/Vol 1.mokuro',
        'S/vol 1.mokuro'
      ]);
      expect(got.ocr).toBe('S/Vol 1.mokuro');
      expect(taken()).toEqual(['S/Vol 1.mokuro']);
    });

    it('alone with no exact spelling, the smallest by code points', async () => {
      const got = await download('Vol 1', ['S/Vol 1.cbz', 'S/VOL 1.mokuro', 'S/vol 1.mokuro']);
      expect(got.ocr).toBe('S/VOL 1.mokuro');
      expect(taken()).toEqual(['S/VOL 1.mokuro']);
    });

    it('the same when the archive is spelled unlike the title', async () => {
      const got = await download(
        'Vol 1',
        ['S/Vol_1.cbz', 'S/Vol 1.mokuro', 'S/VOL 1.mokuro'],
        'S/Vol_1.cbz'
      );
      expect(got.ocr).toBe('S/Vol 1.mokuro');
      expect(taken()).toEqual(['S/Vol 1.mokuro']);
    });
  });
});
