/**
 * A volume that is not added says so on screen, with the reason. The task list
 * alone is folded unless the user opens it, and a volume that fails inside a
 * larger archive was not even in there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { get } from 'svelte/store';
import { zipBytes } from './helpers/raw-zip';

vi.mock('#lib/catalog/db.js', async () => {
  const { default: Dexie } = await import('dexie');
  const db: any = new Dexie('failed-import-notice-test');
  db.version(1).stores({
    volumes: 'volume_uuid, series_uuid, series_title',
    volume_ocr: 'volume_uuid',
    volume_files: 'volume_uuid',
    series_metadata: 'series_key',
    series_index: 'series_key'
  });
  db.processThumbnails = async () => undefined;
  return { db };
});
vi.mock('#lib/catalog/thumbnails.js', () => ({
  generateThumbnail: async () => ({
    file: new File([new Uint8Array([1])], 'thumb.webp', { type: 'image/webp' }),
    width: 10,
    height: 14
  })
}));
vi.mock('#lib/metadata/series-file-sync.js', () => ({ scheduleSeriesFileWrite: vi.fn() }));
vi.mock('#lib/util/modals.js', () => ({
  promptMissingFiles: (_info: unknown, _onContinue: () => void, onCancel: () => void) => onCancel()
}));

/** Volumes whose save fails, by title, as a full device makes it fail. */
const { unsavable } = vi.hoisted(() => ({ unsavable: new Set<string>() }));
vi.mock('../series-file-import', async (original) => {
  const real = await original<typeof import('../series-file-import')>();
  return {
    ...real,
    saveLinkVolume: async (...args: Parameters<typeof real.saveLinkVolume>) => {
      if (unsavable.has(args[0].metadata.volume)) throw new Error('No space.');
      return real.saveLinkVolume(...args);
    }
  };
});

import { db } from '#lib/catalog/db.js';
import { snackbarStore } from '#lib/util/snackbar.js';
import { showBackgroundNotice } from '#lib/util/error-notice.js';
import { importArchiveWithOptionalMokuro, importFiles, importQueue } from '../import-service';

function volumeEntries(name: string, pages = ['001.jpg']) {
  const mokuro = {
    version: '0.2.1',
    title: 'Series',
    title_uuid: 'series',
    volume: name,
    volume_uuid: name,
    pages: pages.map((img_path) => ({
      version: '0.2.1',
      img_width: 1,
      img_height: 1,
      img_path,
      blocks: []
    }))
  };
  return [
    { name: `${name}.mokuro`, data: new TextEncoder().encode(JSON.stringify(mokuro)) },
    { name: `${name}/001.jpg`, data: new Uint8Array([1, 2, 3]) }
  ];
}

const archive = (name: string, ...entries: ReturnType<typeof volumeEntries>) =>
  new File([zipBytes(entries)], `${name}.cbz`, { lastModified: 1_700_000_000_000 });

const notice = () => get(snackbarStore)?.message;
const titles = async () => (await db.volumes.toArray()).map((row) => row.volume_title).sort();

let now = Date.now();
beforeEach(async () => {
  // Past any failure notice of the test before.
  vi.spyOn(Date, 'now').mockReturnValue((now += 60_000));
  unsavable.clear();
  importQueue.set([]);
  snackbarStore.set(undefined);
  await Promise.all([db.volumes.clear(), db.volume_ocr.clear(), db.volume_files.clear()]);
});
afterEach(() => {
  snackbarStore.set(undefined);
  vi.restoreAllMocks();
});

describe('an import that fails', () => {
  it('names the volume and the reason', async () => {
    unsavable.add('Vol 1');
    await importFiles([archive('Vol 1', ...volumeEntries('Vol 1'))]);
    expect(notice()).toBe('Import failed: Vol 1 — No space.');
    expect(await titles()).toEqual([]);
  });

  it('does so from the queue, where the others go on', async () => {
    unsavable.add('Vol 1');
    await importFiles([
      archive('Vol 1', ...volumeEntries('Vol 1')),
      archive('Vol 2', ...volumeEntries('Vol 2'))
    ]);
    await vi.waitFor(async () => expect(await titles()).toEqual(['Vol 2']));
    expect(notice()).toBe('Import failed: Vol 1 — No space.');
  });

  it('does so for an archive opened by a link', async () => {
    unsavable.add('Vol 1');
    await importArchiveWithOptionalMokuro(archive('Vol 1', ...volumeEntries('Vol 1')), null);
    expect(notice()).toBe('Import failed: Vol 1 — No space.');
  });
});

describe('an archive of several volumes', () => {
  const pack = () =>
    archive('Pack', ...['Vol 1', 'Vol 2', 'Vol 3'].flatMap((name) => volumeEntries(name)));

  it('names the volume that was not added, though the import as a whole succeeds', async () => {
    unsavable.add('Vol 2');
    const result = await importFiles([pack()]);
    expect(result.success).toBe(true);
    expect(await titles()).toEqual(['Vol 1', 'Vol 3']);
    expect(notice()).toBe('Import failed: Vol 2 — No space.');
    showBackgroundNotice('Import complete!');
    expect(notice()).toBe('Import failed: Vol 2 — No space.');
  });

  it('counts the rest when there are more', async () => {
    unsavable.add('Vol 2').add('Vol 3');
    await importFiles([pack()]);
    expect(notice()).toBe('Import failed: Vol 2 and 1 more — No space.');
  });

  it('says nothing about volumes that are already in the library', async () => {
    await importFiles([archive('Vol 1', ...volumeEntries('Vol 1'))]);
    await importFiles([pack()]);
    expect(await titles()).toEqual(['Vol 1', 'Vol 2', 'Vol 3']);
    expect(notice()).toBeUndefined();
  });
});

it('names an archive inside the picked one that cannot be read', async () => {
  // Said to be packed, but its bytes do not unpack.
  const damaged = { name: 'Vol 2.cbz', data: new Uint8Array(64).fill(255), method: 8 };
  await importFiles([archive('Pack', ...volumeEntries('Vol 1'), damaged)]);
  expect(await titles()).toEqual(['Vol 1']);
  expect(notice()).toBe('Import failed: Vol 2 — It could not be read from the archive.');
});

it('a volume that is already here says so, but never over a failure', async () => {
  const vol1 = () => archive('Vol 1', ...volumeEntries('Vol 1'));
  await importFiles([vol1()]);
  await importFiles([vol1()]);
  expect(notice()).toBe('Volume "Vol 1" already exists');

  unsavable.add('Vol 0');
  await importFiles([archive('Vol 0', ...volumeEntries('Vol 0')), vol1()]);
  await vi.waitFor(() =>
    expect(get(importQueue).filter((item) => item.status === 'error')).toHaveLength(2)
  );
  expect(notice()).toBe('Import failed: Vol 0 — No space.');
});

it('an import the user cancelled raises no notice', async () => {
  const result = await importFiles([
    archive('Vol 1', ...volumeEntries('Vol 1', ['001.jpg', '002.jpg']))
  ]);
  expect(result.success).toBe(false);
  expect(notice()).toBeUndefined();
});
