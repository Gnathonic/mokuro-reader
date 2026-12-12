import { beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import type { Page, VolumeMetadata, VolumeOcrLayer } from '#lib/types/index.js';

vi.mock('#lib/catalog/db.js', async () => {
  const { CatalogDexieV3 } =
    await vi.importActual<typeof import('#lib/catalog/db-v3.js')>('#lib/catalog/db-v3.js');
  return { db: new CatalogDexieV3('mokuro_v3_layer_char_counts_test') };
});

import { db } from '#lib/catalog/db.js';
import { clearAllLayers, putLayerWithPages } from '#lib/catalog/layer-store.js';
import {
  hasPrimaryOcrMetadata,
  loadEffectiveVolumePages,
  pickStatsOcrLayer,
  syncLayerCharCounts
} from './layer-char-counts';

const page = (img_path: string, text?: string): Page => ({
  version: text ? '0.2.5' : '',
  img_width: 100,
  img_height: 200,
  img_path,
  blocks: text
    ? [{ box: [0, 0, 10, 10], vertical: true, font_size: 12, lines_coords: [], lines: [text] }]
    : []
});

const baseVolume = (overrides: Partial<VolumeMetadata> = {}): VolumeMetadata => ({
  volume_uuid: 'v1',
  series_uuid: 's1',
  series_title: 'Series',
  volume_title: 'Vol 1',
  mokuro_version: '',
  page_count: 2,
  character_count: 0,
  page_char_counts: [],
  ...overrides
});

beforeEach(async () => {
  await Promise.all([db.volumes.clear(), db.volume_ocr.clear(), clearAllLayers(db)]);
});

describe('hasPrimaryOcrMetadata', () => {
  it('treats character_count > 0 alone as NOT primary OCR', () => {
    expect(hasPrimaryOcrMetadata(baseVolume({ character_count: 5000 }))).toBe(false);
  });

  it('returns true when mokuro_version, ocr_edited_at, or ocr_maker.engine is set', () => {
    expect(hasPrimaryOcrMetadata(baseVolume({ mokuro_version: '0.2.5' }))).toBe(true);
    expect(hasPrimaryOcrMetadata(baseVolume({ ocr_edited_at: '2026-12-01T00:00:00Z' }))).toBe(true);
    expect(hasPrimaryOcrMetadata(baseVolume({ ocr_maker: { engine: 'ppocr-manga' } }))).toBe(true);
  });
});

describe('pickStatsOcrLayer', () => {
  const meta = (layer_id: string, overrides: Partial<VolumeOcrLayer> = {}): VolumeOcrLayer => ({
    volume_uuid: 'v1',
    layer_id,
    name: layer_id,
    kind: 'ocr',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides
  });

  it('ignores translation layers and prefers complete ppocr-manga over incomplete/other layers', () => {
    expect(pickStatsOcrLayer([meta('en', { kind: 'translation' })])).toBeNull();
    expect(
      pickStatsOcrLayer([
        meta('en', { kind: 'translation' }),
        meta('hayai-nova'),
        meta('ppocr-manga')
      ])?.layer_id
    ).toBe('ppocr-manga');
    expect(
      pickStatsOcrLayer([meta('ppocr-manga', { incomplete: true }), meta('hayai-nova')])?.layer_id
    ).toBe('hayai-nova');
    expect(pickStatsOcrLayer([meta('ppocr-manga', { incomplete: true })])?.layer_id).toBe(
      'ppocr-manga'
    );
  });
});

describe('syncLayerCharCounts', () => {
  it('updates character_count and page_char_counts from ppocr-manga for image-only volumes', async () => {
    await db.volumes.put(baseVolume());
    await db.volume_ocr.put({ volume_uuid: 'v1', pages: [page('1.jpg'), page('2.jpg')] });
    await putLayerWithPages(db, {
      volume_uuid: 'v1',
      layer_id: 'ppocr-manga',
      name: 'PP-OCR Manga',
      kind: 'ocr',
      engine: 'ppocr-manga',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
      pages: [page('1.jpg', 'あいう'), page('2.jpg', 'えお')]
    });

    await syncLayerCharCounts('v1');
    const row = (await db.volumes.get('v1'))!;
    expect(row.character_count).toBe(5);
    expect(row.page_char_counts).toEqual([3, 5]);
    expect(row.mokuro_version).toBe('');
  });

  it('resets counts back to 0 when the last OCR layer is removed', async () => {
    await db.volumes.put(baseVolume({ character_count: 5, page_char_counts: [3, 5] }));
    await db.volume_ocr.put({ volume_uuid: 'v1', pages: [page('1.jpg'), page('2.jpg')] });

    await syncLayerCharCounts('v1');
    const row = (await db.volumes.get('v1'))!;
    expect(row.character_count).toBe(0);
    expect(row.page_char_counts).toEqual([]);
  });

  it('never overwrites counts of a volume that has primary OCR', async () => {
    await db.volumes.put(
      baseVolume({ mokuro_version: '0.2.5', character_count: 99, page_char_counts: [50, 99] })
    );
    await putLayerWithPages(db, {
      volume_uuid: 'v1',
      layer_id: 'ppocr-manga',
      name: 'PP-OCR Manga',
      kind: 'ocr',
      engine: 'ppocr-manga',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
      pages: [page('1.jpg', 'あ'), page('2.jpg', 'い')]
    });

    await syncLayerCharCounts('v1');
    const row = (await db.volumes.get('v1'))!;
    expect(row.character_count).toBe(99);
    expect(row.page_char_counts).toEqual([50, 99]);
  });
});

describe('loadEffectiveVolumePages', () => {
  it('falls back to ppocr-manga layer pages when primary OCR is empty', async () => {
    const vol = baseVolume();
    await db.volumes.put(vol);
    await db.volume_ocr.put({ volume_uuid: 'v1', pages: [page('1.jpg'), page('2.jpg')] });
    await putLayerWithPages(db, {
      volume_uuid: 'v1',
      layer_id: 'ppocr-manga',
      name: 'PP-OCR Manga',
      kind: 'ocr',
      engine: 'ppocr-manga',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
      pages: [page('1.jpg', 'おはよう'), page('2.jpg', '世界')]
    });

    const pages = await loadEffectiveVolumePages(vol);
    expect(pages.map((p) => p.blocks[0]?.lines[0])).toEqual(['おはよう', '世界']);
  });
});
