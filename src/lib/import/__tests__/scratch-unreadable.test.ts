/**
 * Pages that were unpacked into scratch space and cannot be read there again (a
 * full disk) are the browser's fault, not the picked file's: the import copies
 * them from the archive once more. A page that points into the picked file has
 * nothing to be copied from.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { get } from 'svelte/store';

const h = vi.hoisted(() => ({
  files: vi.fn<(paths: Iterable<string>, options?: { careful?: boolean }) => unknown>()
}));
vi.mock('#lib/catalog/db.js', async () => {
  const { CatalogDexieV3 } =
    await vi.importActual<typeof import('#lib/catalog/db-v3.js')>('#lib/catalog/db-v3.js');
  const db = new CatalogDexieV3('scratch-unreadable-test');
  db.processThumbnails = async () => undefined as never;
  return { db };
});
vi.mock('#lib/catalog/thumbnails.js', () => ({
  generateThumbnail: async () => ({ file: new File(['t'], 't.webp'), width: 10, height: 14 })
}));
vi.mock('#lib/util/snackbar.js', () => ({ showSnackbar: vi.fn() }));
vi.mock('#lib/util/progress-tracker.js', () => ({
  progressTrackerStore: { addProcess: vi.fn(), updateProcess: vi.fn(), removeProcess: vi.fn() }
}));
vi.mock('#lib/metadata/series-file-sync.js', () => ({ scheduleSeriesFileWrite: vi.fn() }));
vi.mock('../archive-reader', async (original) => {
  const real = await original<typeof import('../archive-reader')>();
  return {
    ...real,
    readArchive: async (archive: Blob) => ({ ...(await real.readArchive(archive)), files: h.files })
  };
});

import { db } from '#lib/catalog/db.js';
import { importFiles, importQueue, isImporting } from '../import-service';
import { goneWhen } from './helpers/failing-file';
import { zipBytes } from './helpers/raw-zip';

const JPEG = new Uint8Array(500).fill(7);
JPEG.set([0xff, 0xd8, 0xff]);
const MOKURO = JSON.stringify({
  version: '0.2.1',
  title: 'Series',
  title_uuid: 'series',
  volume: 'A',
  volume_uuid: 'A',
  pages: [{ version: '0.2.1', img_width: 1, img_height: 1, img_path: '1.jpg', blocks: [] }]
});
const BYTES = zipBytes([
  { name: 'A.mokuro', data: new TextEncoder().encode(MOKURO) as Uint8Array<ArrayBuffer> },
  { name: 'A/1.jpg', data: JPEG }
]);
const page = (gone: boolean) => ({
  files: new Map([['A/1.jpg', goneWhen(() => gone, JPEG, '1.jpg')]]),
  release: vi.fn(async () => {})
});

async function importArchive(file: File): Promise<string[]> {
  const result = await importFiles([file]);
  await vi.waitFor(() => expect(get(isImporting)).toBe(false));
  return [...result.errors, ...get(importQueue).map((item) => item.errorMessage ?? '')];
}
const MESSAGE = 'Could not read all pages, so the volume was not added. Try again.';
const careful = () => h.files.mock.calls.map(([, options]) => options?.careful === true);

describe('a page that cannot be read when it is saved', () => {
  beforeEach(async () => {
    importQueue.set([]);
    h.files.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await Promise.all(db.tables.map((table) => table.clear()));
  });

  it('is copied from the archive once more when it was in scratch space', async () => {
    const first = page(true);
    h.files
      .mockResolvedValueOnce({ ...first, retryable: true, scratch: true })
      .mockResolvedValueOnce({ ...page(false), retryable: false, scratch: false });
    expect(await importArchive(new File([BYTES], 'x.cbz'))).toEqual([]);
    expect(careful()).toEqual([false, true]);
    expect(first.release).toHaveBeenCalledTimes(1);
    expect(await db.volumes.get('A')).toMatchObject({ page_count: 1 });
    expect((await db.volumes.get('A'))?.missing_pages).toBeUndefined();
  });

  it('fails the import when it points into the picked file', async () => {
    h.files.mockResolvedValue({ ...page(true), retryable: true, scratch: false });
    expect(await importArchive(new File([BYTES], 'x.cbz'))).toEqual([MESSAGE]);
    expect(careful()).toEqual([false]);
    expect(await db.volumes.count()).toBe(0);
  });

  it('fails the import when the picked file is gone as well', async () => {
    let gone = false;
    h.files.mockImplementation(async () => {
      gone = true;
      return { ...page(true), retryable: true, scratch: true };
    });
    expect(await importArchive(goneWhen(() => gone, BYTES, 'x.cbz'))).toEqual([MESSAGE]);
    expect(careful()).toEqual([false]);
    expect(await db.volumes.count()).toBe(0);
  });
});
