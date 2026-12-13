import { beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import type { Page } from '#lib/types/index.js';

vi.mock('#lib/catalog/db.js', async () => {
  const { CatalogDexieV3 } =
    await vi.importActual<typeof import('#lib/catalog/db-v3.js')>('#lib/catalog/db-v3.js');
  return { db: new CatalogDexieV3('mokuro_v3_browser_ocr_migrate_test') };
});

import { db } from '#lib/catalog/db.js';
import {
  clearAllLayers,
  getLayerWithPages,
  listLayerIds,
  putLayerWithPages
} from '#lib/catalog/layer-store.js';
import { migrateLegacyBrowserOcr, resetLegacyBrowserOcrMigrationForTest } from './migrate';

const blank = (img_path: string): Page => ({
  version: '',
  img_width: 100,
  img_height: 200,
  img_path,
  blocks: []
});
const readPage = (img_path: string, text: string): Page => ({
  version: '0.2.5',
  img_width: 100,
  img_height: 200,
  img_path,
  blocks: [{ box: [1, 2, 3, 4], vertical: true, font_size: 12, lines_coords: [], lines: [text] }]
});

beforeEach(async () => {
  resetLegacyBrowserOcrMigrationForTest();
  await Promise.all([db.volumes.clear(), db.volume_ocr.clear(), clearAllLayers(db)]);
});

describe('migrateLegacyBrowserOcr', () => {
  it('lifts a completed legacy browser-OCR primary into a complete uploadable ppocr-manga layer', async () => {
    await db.volumes.put({
      volume_uuid: 'v1',
      series_uuid: 's1',
      series_title: 'S',
      volume_title: 'Vol 1',
      mokuro_version: '',
      ocr_maker: { engine: 'ppocr-web' },
      page_count: 2,
      character_count: 4,
      page_char_counts: [2, 4]
    });
    await db.volume_ocr.put({
      volume_uuid: 'v1',
      pages: [readPage('a.jpg', 'あい'), readPage('b.jpg', 'うえ')]
    });

    const migrated = await migrateLegacyBrowserOcr();
    expect(migrated).toBe(1);

    const layer = (await getLayerWithPages(db, 'v1', 'ppocr-manga'))!;
    expect(layer.name).toBe('PP-OCR Manga');
    expect(layer.kind).toBe('ocr');
    expect(layer.engine).toBe('ppocr-manga');
    expect(layer.incomplete).toBeUndefined();
    expect(layer.passive_at).toBe(layer.updated_at);
    expect(layer.pages.map((p) => p.blocks[0].lines[0])).toEqual(['あい', 'うえ']);

    const vol = (await db.volumes.get('v1'))!;
    expect(vol.ocr_maker).toBeUndefined();
    expect(vol.character_count).toBe(4);
    expect(vol.page_char_counts).toEqual([2, 4]);
    expect((await db.volume_ocr.get('v1'))!.pages.every((p) => p.blocks.length === 0)).toBe(true);
  });

  it('marks partially-read legacy primaries as incomplete ppocr-manga layers', async () => {
    await db.volumes.put({
      volume_uuid: 'v2',
      series_uuid: 's1',
      series_title: 'S',
      volume_title: 'Vol 2',
      mokuro_version: '',
      page_count: 2,
      character_count: 0,
      page_char_counts: [0, 0]
    });
    await db.volume_ocr.put({
      volume_uuid: 'v2',
      pages: [readPage('a.jpg', 'あい'), blank('b.jpg')]
    });

    const migrated = await migrateLegacyBrowserOcr();
    expect(migrated).toBe(0);

    const layer = (await getLayerWithPages(db, 'v2', 'ppocr-manga'))!;
    expect(layer.incomplete).toBe(true);
    expect(layer.passive_at).toBeUndefined();
    expect(layer.pages[0].blocks[0].lines).toEqual(['あい']);
  });

  it('renames legacy ppocr-web layer rows to ppocr-manga', async () => {
    await db.volumes.put({
      volume_uuid: 'v3',
      series_uuid: 's1',
      series_title: 'S',
      volume_title: 'Vol 3',
      mokuro_version: '0.2.1',
      page_count: 1,
      character_count: 2,
      page_char_counts: [2]
    });
    await putLayerWithPages(db, {
      volume_uuid: 'v3',
      layer_id: 'ppocr-web',
      name: 'PP-OCR Manga (this browser)',
      kind: 'ocr',
      engine: 'ppocr-web',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
      pages: [readPage('a.jpg', 'かき')]
    });

    const migrated = await migrateLegacyBrowserOcr();
    expect(migrated).toBe(1);
    expect(await listLayerIds(db, 'v3')).toEqual(['ppocr-manga']);
    const layer = (await getLayerWithPages(db, 'v3', 'ppocr-manga'))!;
    expect(layer.name).toBe('PP-OCR Manga');
    expect(layer.engine).toBe('ppocr-manga');
    expect(layer.incomplete).toBeUndefined();
  });
});
