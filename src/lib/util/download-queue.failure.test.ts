import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import type { VolumeMetadata } from '#lib/types/index.js';

/** A download that fails says why on screen: the task list it also writes to is usually folded. */
type Task = {
  onError: (data: { error: string }) => Promise<void>;
  onComplete: (data: { entries: []; archiveSize: number }, release: () => void) => Promise<void>;
};
const { tasks } = vi.hoisted(() => ({ tasks: [] as Task[] }));

vi.mock('#lib/catalog/db.js', () => ({
  db: {
    volumes: { get: vi.fn(async () => undefined), update: vi.fn(async () => 1) },
    volume_ocr: { get: vi.fn(async () => undefined) },
    volume_files: { get: vi.fn(async () => undefined) }
  }
}));
vi.mock('./upload', () => ({ requestPersistentStorage: vi.fn(async () => true) }));
vi.mock('./worker-pool', () => ({}));
vi.mock('./file-processing-pool', () => ({
  getFileProcessingPool: vi.fn(async () => ({ addTask: (task: Task) => tasks.push(task) })),
  incrementPoolUsers: vi.fn(),
  decrementPoolUsers: vi.fn()
}));
vi.mock('./sync/providers/google-drive/api-client', () => ({ driveApiClient: {} }));
vi.mock('./sync/providers/google-drive/drive-files-cache', () => ({ driveFilesCache: {} }));
vi.mock('./sync/unified-cloud-manager', () => ({
  unifiedCloudManager: {
    getActiveProvider: () => ({
      type: 'webdav',
      supportsWorkerDownload: true,
      downloadConcurrencyLimit: 2
    }),
    getAllCloudVolumes: () => [],
    getCloudVolume: vi.fn()
  }
}));
vi.mock('#lib/import/index.js', () => ({
  processVolume: vi.fn(async () => {
    throw new Error('One page of this volume could not be read.');
  }),
  saveVolume: vi.fn(),
  deleteVolumeCompletely: vi.fn(async () => {}),
  isSystemFile: () => false,
  isImageExtension: () => true,
  getImageMimeType: () => 'image/jpeg'
}));
vi.mock('#lib/catalog/stranded-rows.js', () => ({
  dropStrandedMetadataOnlyRow: vi.fn(async () => {})
}));

import { downloadQueue, queueVolume } from './download-queue';
import { snackbarStore } from './snackbar';

function volume(n: number): VolumeMetadata {
  return {
    volume_uuid: `uuid-${n}`,
    series_uuid: 'series-uuid',
    series_title: 'One Piece',
    volume_title: `Vol ${n}`,
    mokuro_version: '',
    page_count: 0,
    character_count: 0,
    page_char_counts: [],
    isPlaceholder: true,
    cloudProvider: 'webdav',
    cloudFileId: `file-${n}`
  } as VolumeMetadata;
}

beforeEach(() => {
  tasks.length = 0;
  snackbarStore.set(undefined);
});
afterEach(() => snackbarStore.set(undefined));

it('names the volume and the reason when the worker fails', async () => {
  queueVolume(volume(1));
  await vi.waitFor(() => expect(tasks).toHaveLength(1));
  await tasks[0].onError({
    error: 'Not enough space on this device, so the volume was not added.'
  });
  expect(get(snackbarStore)?.message).toBe(
    'Download failed: Vol 1 — Not enough space on this device, so the volume was not added.'
  );
  expect(get(downloadQueue)).toEqual([]);
});

it('does the same when the downloaded volume cannot be added', async () => {
  queueVolume(volume(2));
  await vi.waitFor(() => expect(tasks).toHaveLength(1));
  await tasks[0].onComplete({ entries: [], archiveSize: 1 }, () => {});
  expect(get(snackbarStore)?.message).toMatch(/^Download failed: Vol 2 — \S/);
});
