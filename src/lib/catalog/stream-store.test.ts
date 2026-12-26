import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Page, VolumeMetadata } from '#lib/types/index.js';
import type { PageFile, PageFolder, SyncProvider } from '#lib/util/sync/provider-interface.js';

const h = vi.hoisted(() => ({
  provider: null as unknown,
  folders: new Set<string>(),
  dropped: vi.fn(async (_scope: string, _path: string) => {})
}));
vi.mock('#lib/util/sync/provider-manager.js', () => ({
  providerManager: { getActiveProvider: () => h.provider }
}));
vi.mock('#lib/util/sync/cache-manager.js', () => ({
  cacheManager: {
    getCache: () => undefined,
    hasListing: () => true,
    getPageFolder: (path: string) => (h.folders.has(path) ? { path } : null)
  }
}));
vi.mock('#lib/reader/pages/index.js', () => ({ dropStreamedPages: h.dropped }));

import type { ProcessedVolume } from '#lib/import/types.js';
import { deleteVolumeCompletely, removeVolumeFiles, saveVolume } from '#lib/import/database.js';
import { generateDeterministicUUID } from '#lib/util/series-extraction.js';
import { db } from './db';
import {
  commitStreamOpen,
  dropStreamText,
  saveLocations,
  type StreamOpenInput
} from './stream-store';

const SCOPE = 'webdav:a';
const PATH = 'Series/Vol 1';
const folder = (path = PATH): PageFolder => ({
  provider: 'webdav',
  path,
  folderId: `/${path}/`,
  modifiedTime: '2026-01-01T00:00:00Z'
});
const page = (name: string, extra: Partial<PageFile> = {}): PageFile => ({
  id: `id-${name}`,
  name,
  size: 100,
  modifiedTime: '2026-01-01T00:00:00Z',
  ...extra
});
const ocrPage = (text: string): Page => ({
  version: '0.2.0',
  img_width: 10,
  img_height: 20,
  img_path: '001.jpg',
  blocks: [{ box: [0, 0, 1, 1], vertical: true, font_size: 1, lines: [text] }]
});

function input(overrides: Partial<StreamOpenInput> = {}): StreamOpenInput {
  return {
    scope: SCOPE,
    folder: folder(),
    pages: [page('001.jpg')],
    listedAt: 1000,
    volume: {
      volume_uuid: 'from-mokuro',
      volume_title: 'Vol 1',
      series_uuid: 'series',
      series_title: 'Series',
      mokuro_version: '0.2.0',
      page_count: 1,
      character_count: 2,
      page_char_counts: [2],
      mokuro_sha256: 'a'.repeat(64)
    },
    ocr: [ocrPage('new')],
    ...overrides
  };
}

const row = (overrides: Partial<VolumeMetadata> = {}): VolumeMetadata => ({
  volume_uuid: 'held',
  volume_title: 'Vol 1',
  series_uuid: 'series',
  series_title: 'Series',
  mokuro_version: '0.2.0',
  page_count: 9,
  character_count: 9,
  page_char_counts: [9],
  ...overrides
});

const install = (volumeUuid: string): ProcessedVolume => ({
  metadata: {
    volumeUuid,
    seriesUuid: 'series',
    series: 'Series',
    volume: 'Vol 1',
    mokuroVersion: '0.2.0',
    pageCount: 1,
    chars: 4,
    thumbnail: new File(['t'], 't.webp', { type: 'image/webp' }),
    thumbnailWidth: 1,
    thumbnailHeight: 1
  } as ProcessedVolume['metadata'],
  ocrData: {
    volume_uuid: volumeUuid,
    pages: [{ ...ocrPage('disk'), cumulativeChars: 4 }]
  } as unknown as ProcessedVolume['ocrData'],
  fileData: {
    volume_uuid: volumeUuid,
    files: { '001.jpg': new File(['x'], '001.jpg', { type: 'image/jpeg' }) }
  } as unknown as ProcessedVolume['fileData'],
  nestedSources: []
});

/** Everything an installed volume is, to compare before and after. */
async function snapshot() {
  const [volumes, ocr, files] = await Promise.all([
    db.volumes.toArray(),
    db.volume_ocr.toArray(),
    db.volume_files.toCollection().primaryKeys()
  ]);
  return JSON.stringify({ volumes, ocr, files });
}

beforeEach(async () => {
  localStorage.clear();
  h.dropped.mockClear();
  h.folders = new Set([PATH]);
  h.provider = {
    type: 'webdav',
    getStatus: () => ({ accountScope: SCOPE })
  } as unknown as SyncProvider;
  await Promise.all(db.tables.map((table) => table.clear()));
});

describe('commitStreamOpen', () => {
  it('writes the row, the text and the locations of a volume without a row', async () => {
    expect(await commitStreamOpen(input())).toEqual({ uuid: 'from-mokuro', installed: false });

    expect(await db.volumes.get('from-mokuro')).toMatchObject({
      metadata_only: true,
      stream: { account_scope: SCOPE, provider: 'webdav', path: PATH },
      page_count: 1,
      character_count: 2,
      mokuro_sha256: 'a'.repeat(64)
    });
    expect((await db.volume_ocr.get('from-mokuro'))?.pages[0].blocks[0].lines).toEqual(['new']);
    expect(await db.page_locations.get([SCOPE, PATH])).toEqual({
      account_scope: SCOPE,
      path: PATH,
      folder_id: `/${PATH}/`,
      provider: 'webdav',
      listed_at: 1000,
      pages: [page('001.jpg')]
    });
    expect(await db.volume_files.count()).toBe(0);
  });

  it('writes no text for an image-only folder, and drops an older one', async () => {
    await db.volumes.put(row({ metadata_only: true }));
    await db.volume_ocr.put({ volume_uuid: 'held', pages: [ocrPage('old')] });
    const imageOnly = input({ existingUuid: 'held', ocr: null });
    imageOnly.volume = { ...imageOnly.volume, mokuro_version: '', mokuro_sha256: undefined };

    await commitStreamOpen(imageOnly);

    expect(await db.volume_ocr.count()).toBe(0);
    expect((await db.volumes.get('held'))?.mokuro_version).toBe('');
  });

  it('keeps the uuid, cover and spine of the row the volume has', async () => {
    const thumbnail = new File(['cover'], 'c.webp', { type: 'image/webp' });
    await db.volumes.put(
      row({
        metadata_only: true,
        thumbnail,
        thumbnail_width: 3,
        thumbnail_height: 4,
        spine_width: 5,
        archive_size: 6,
        mokuro_version: '',
        ocr_edited_at: '2026-01-01T00:00:00Z',
        updated_ocr_sha256: 'b'.repeat(64),
        mokuro_sha256_cloud: { provider: 'webdav', size: 1 },
        missing_pages: 1,
        missing_page_paths: ['x.jpg']
      })
    );

    expect(await commitStreamOpen(input({ existingUuid: 'held' }))).toEqual({
      uuid: 'held',
      installed: false
    });

    const held = (await db.volumes.get('held'))!;
    expect(held).toMatchObject({
      volume_uuid: 'held',
      thumbnail_width: 3,
      thumbnail_height: 4,
      spine_width: 5,
      archive_size: 6,
      mokuro_version: '0.2.0',
      character_count: 2,
      metadata_only: true
    });
    expect(held.thumbnail).toBeDefined();
    for (const cleared of [
      'ocr_edited_at',
      'updated_ocr_sha256',
      'mokuro_sha256_cloud',
      'missing_pages',
      'missing_page_paths'
    ]) {
      expect(held).not.toHaveProperty(cleared);
    }
    expect(await db.volumes.count()).toBe(1);
    expect((await db.volume_ocr.get('held'))?.pages).toHaveLength(1);
  });

  it('uses a row of the same volume it was not told about, instead of a second one', async () => {
    // The cover pass or another tab made it while the `.mokuro` loaded.
    await db.volumes.put(row({ series_title: 'series', metadata_only: true }));
    expect((await commitStreamOpen(input())).uuid).toBe('held');
    expect(await db.volumes.count()).toBe(1);
  });

  it('takes a path uuid when the uuid is a volume of another series', async () => {
    const other = row({ volume_uuid: 'from-mokuro', series_title: 'Other' });
    await db.volumes.put(other);
    const { uuid, installed } = await commitStreamOpen(input());
    expect(installed).toBe(false);
    expect(uuid).toBe(generateDeterministicUUID(PATH));
    expect(await db.volumes.get('from-mokuro')).toEqual(other);
  });

  it('never merges two page folders that carry one uuid', async () => {
    h.folders.add('Series/Vol 2');
    await commitStreamOpen(input());
    const second = input({ folder: folder('Series/Vol 2') });
    second.volume = { ...second.volume, volume_title: 'Vol 2' };
    const { uuid } = await commitStreamOpen(second);
    expect(uuid).toBe(generateDeterministicUUID('Series/Vol 2'));
    expect((await db.volumes.get('from-mokuro'))?.volume_title).toBe('Vol 1');
  });

  it('follows a folder that was renamed: its uuid says it is the same volume', async () => {
    await commitStreamOpen(input());
    h.folders = new Set(['Series/Volume 01']);
    const renamed = input({ folder: folder('Series/Volume 01') });
    renamed.volume = { ...renamed.volume, volume_title: 'Volume 01' };
    expect((await commitStreamOpen(renamed)).uuid).toBe('from-mokuro');
    expect((await db.volumes.toArray()).map((v) => v.volume_title)).toEqual(['Volume 01']);
  });

  it('keeps the page sizes it knows for pages that did not change', async () => {
    const known = { width: 700, height: 1000 };
    await db.page_locations.put({
      account_scope: SCOPE,
      path: PATH,
      folder_id: 'f',
      provider: 'webdav',
      listed_at: 1,
      pages: [page('001.jpg', known), page('002.jpg', known), page('003.jpg', known)]
    });
    await commitStreamOpen(
      input({ pages: [page('001.jpg'), page('002.jpg', { size: 101 }), page('004.jpg')] })
    );
    const pages = (await db.page_locations.get([SCOPE, PATH]))!.pages;
    expect(pages.map((p) => p.width)).toEqual([700, undefined, undefined]);
  });
});

describe('an open that races', () => {
  for (const [name, uuid, existingUuid] of [
    ['under the row uuid', 'held', 'held'],
    ['under the uuid of the .mokuro', 'from-mokuro', undefined],
    ['under another uuid', 'other', undefined],
    ['under another uuid, after its old row was dropped', 'other', 'held']
  ] as const) {
    it(`an install ${name} leaves the installed volume untouched`, async () => {
      if (uuid === 'held') await db.volumes.put(row({ metadata_only: true }));
      await saveVolume(install(uuid), { preserveTitles: true });
      const before = await snapshot();

      expect(await commitStreamOpen(input({ existingUuid }))).toEqual({ uuid, installed: true });

      expect(await snapshot()).toBe(before);
      expect(await db.page_locations.count()).toBe(0);
    });
  }

  it('an install that lands after it replaces the stream and drops its pages', async () => {
    const { uuid } = await commitStreamOpen(input());
    await saveVolume(install(uuid), { preserveTitles: true });

    const saved = (await db.volumes.get(uuid))!;
    expect(saved.metadata_only).toBeUndefined();
    expect(saved.stream).toBeUndefined();
    expect((await db.volume_ocr.get(uuid))?.pages[0].blocks[0].lines).toEqual(['disk']);
    expect(h.dropped).toHaveBeenCalledWith(SCOPE, PATH);
  });

  it('an install at the same moment: whoever is first, the installed copy stays', async () => {
    for (const order of ['open first', 'install first']) {
      await Promise.all(db.tables.map((table) => table.clear()));
      await db.volumes.put(row({ metadata_only: true }));
      const open = () => commitStreamOpen(input({ existingUuid: 'held' }));
      const save = () => saveVolume(install('held'), { preserveTitles: true });
      await Promise.all(order === 'open first' ? [open(), save()] : [save(), open()]);

      expect((await db.volumes.get('held'))?.metadata_only, order).toBeUndefined();
      expect((await db.volume_ocr.get('held'))?.pages[0].blocks[0].lines, order).toEqual(['disk']);
      expect(await db.volume_files.count(), order).toBe(1);
    }
  });

  it('a delete that took the row: it becomes a new one', async () => {
    await db.volumes.put(row({ metadata_only: true }));
    await deleteVolumeCompletely('held');
    expect((await commitStreamOpen(input({ existingUuid: 'held' }))).uuid).toBe('from-mokuro');
  });

  it('a removal of the files: the row streams from then on', async () => {
    await saveVolume(install('held'), { preserveTitles: true });
    await removeVolumeFiles('held');
    expect(await commitStreamOpen(input({ existingUuid: 'held' }))).toEqual({
      uuid: 'held',
      installed: false
    });
    expect((await db.volumes.get('held'))?.stream?.path).toBe(PATH);
  });
});

describe('saveLocations', () => {
  const scans = input({ ocr: null });
  scans.volume = { ...scans.volume, mokuro_version: '', mokuro_sha256: undefined };
  scans.volume.page_char_counts = [2];
  const three = [page('001.jpg'), page('002.jpg'), page('003.jpg')];
  const save = (pages = three) =>
    saveLocations({ scope: SCOPE, path: PATH, volumeUuid: 'from-mokuro' }, { pages });
  const stored = () => db.volumes.get('from-mokuro');

  it('a volume that is only images has the pages its folder has', async () => {
    await commitStreamOpen(scans);
    await save();
    expect((await db.page_locations.get([SCOPE, PATH]))?.pages).toHaveLength(3);
    // The characters of an OCR layer stay those of the pages it was made of.
    expect(await stored()).toMatchObject({ page_count: 3, page_char_counts: [2, 2, 2] });
    await save([page('001.jpg'), page('002.jpg')]);
    expect(await stored()).toMatchObject({ page_count: 2, page_char_counts: [2, 2] });
  });

  it('a volume with text has the pages of its text', async () => {
    await commitStreamOpen(input());
    await save();
    expect(await stored()).toMatchObject({ page_count: 1, page_char_counts: [2] });
  });

  it.each([
    ['installed since', { metadata_only: undefined, stream: undefined }],
    ['of another folder', { stream: { account_scope: SCOPE, provider: 'webdav', path: 'S/V' } }],
    ['of another account', { stream: { account_scope: 'b', provider: 'webdav', path: PATH } }]
  ] as [string, Partial<VolumeMetadata>][])('a row that is %s stays as it is', async (_, is) => {
    await commitStreamOpen(scans);
    await db.volumes.update('from-mokuro', is);
    const before = await snapshot();
    await save();
    expect(await snapshot()).toBe(before);
  });

  it('brings no row back', async () => {
    await save();
    expect(await db.volumes.count()).toBe(0);
    expect(await db.page_locations.count()).toBe(0);
  });
});

describe('dropStreamText', () => {
  it('takes the text of streams of that account and those paths, and keeps their rows', async () => {
    await commitStreamOpen(input());
    await db.volumes.bulkPut([
      row({
        volume_uuid: 'other-account',
        volume_title: 'Vol 2',
        metadata_only: true,
        stream: { account_scope: 'webdav:b', provider: 'webdav', path: PATH }
      }),
      row({
        volume_uuid: 'other-path',
        volume_title: 'Vol 3',
        metadata_only: true,
        stream: { account_scope: SCOPE, provider: 'webdav', path: 'Series/Vol 3' }
      })
    ]);
    for (const volume_uuid of ['other-account', 'other-path']) {
      await db.volume_ocr.put({ volume_uuid, pages: [ocrPage('kept')] });
    }

    await dropStreamText(SCOPE, [PATH]);

    const left = await db.volume_ocr.toCollection().primaryKeys();
    expect(left.sort()).toEqual(['other-account', 'other-path']);
    expect((await db.volumes.get('from-mokuro'))?.stream?.path).toBe(PATH);
  });

  it('never touches an installed volume, whatever its row still says', async () => {
    await saveVolume(install('held'), { preserveTitles: true });
    await db.volumes.update('held', {
      stream: { account_scope: SCOPE, provider: 'webdav', path: PATH }
    });
    const before = await snapshot();
    await dropStreamText(SCOPE, [PATH]);
    expect(await snapshot()).toBe(before);
  });

  it('survives an install that lands while it looks', async () => {
    await commitStreamOpen(input());
    await Promise.all([
      dropStreamText(SCOPE, [PATH]),
      saveVolume(install('from-mokuro'), { preserveTitles: true })
    ]);
    expect((await db.volume_ocr.get('from-mokuro'))?.pages[0].blocks[0].lines).toEqual(['disk']);
  });
});

describe('what ends a stream drops the pages kept of it', () => {
  it('a delete and a removal do, and a volume that never streamed asks for nothing', async () => {
    await commitStreamOpen(input());
    await removeVolumeFiles('from-mokuro');
    expect(h.dropped).toHaveBeenCalledTimes(1);
    expect((await db.volumes.get('from-mokuro'))?.stream).toBeUndefined();
    expect(await db.volume_ocr.count()).toBe(0);

    await commitStreamOpen(input({ existingUuid: 'from-mokuro' }));
    await deleteVolumeCompletely('from-mokuro');
    expect(h.dropped).toHaveBeenCalledTimes(2);

    await saveVolume(install('plain'), { preserveTitles: true });
    await removeVolumeFiles('plain');
    await deleteVolumeCompletely('plain');
    expect(h.dropped).toHaveBeenCalledTimes(2);
  });

  it('a download that replaces an installed volume does, once that is saved', async () => {
    await saveVolume(install('held'), { preserveTitles: true });
    const stream = { account_scope: SCOPE, provider: 'webdav' as const, path: PATH };
    await db.volumes.update('held', { stream });
    // Within the save only the database may be waited for.
    h.dropped.mockImplementationOnce(async () => {
      expect((await db.volumes.get('held'))?.stream).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await saveVolume(install('held'), { preserveTitles: true, replaceInstalled: true });
    expect(h.dropped.mock.calls).toEqual([[SCOPE, PATH]]);
    expect(await db.volume_files.count()).toBe(1);
  });

  it('a page store that fails does not fail the save', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.dropped.mockRejectedValueOnce(new Error('no cache'));
    await commitStreamOpen(input());
    await saveVolume(install('from-mokuro'), { preserveTitles: true });
    expect((await db.volumes.get('from-mokuro'))?.metadata_only).toBeUndefined();
    warn.mockRestore();
  });
});
