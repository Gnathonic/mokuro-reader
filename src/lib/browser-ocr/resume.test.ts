import { beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { get } from 'svelte/store';
import type { Page } from '#lib/types/index.js';

vi.mock('#lib/catalog/db.js', async () => {
  const { CatalogDexieV3 } =
    await vi.importActual<typeof import('#lib/catalog/db-v3.js')>('#lib/catalog/db-v3.js');
  return { db: new CatalogDexieV3('mokuro_v3_browser_ocr_resume_test') };
});

const startBrowserOcrMock = vi.fn();

vi.mock('./run-action', async () => {
  const { writable } = await import('svelte/store');
  return {
    browserOcrRuns: writable<ReadonlyMap<string, AbortController>>(new Map()),
    startBrowserOcr: (...args: unknown[]) => startBrowserOcrMock(...args)
  };
});

import { db } from '#lib/catalog/db.js';
import { clearAllLayers, putLayerWithPages } from '#lib/catalog/layer-store.js';
import { updateMiscSetting } from '#lib/settings/misc.js';
import { browserOcrRuns } from './run-action';
import {
  checkInterruptedBrowserOcr,
  findInterruptedBrowserOcr,
  interruptedBrowserOcr,
  markBrowserOcrPaused
} from './resume';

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

const now = '2026-12-11T00:00:00.000Z';

async function seedVolume(
  uuid: string,
  series: string,
  title: string,
  pages: Page[],
  opts: { incomplete?: true; paused?: true; metadata_only?: true } = {}
) {
  await db.volumes.put({
    volume_uuid: uuid,
    series_uuid: 's1',
    series_title: series,
    volume_title: title,
    mokuro_version: '',
    page_count: pages.length,
    character_count: 0,
    page_char_counts: pages.map(() => 0),
    ...(opts.metadata_only ? { metadata_only: true } : {})
  });
  await putLayerWithPages(db, {
    volume_uuid: uuid,
    layer_id: 'ppocr-manga',
    name: 'PP-OCR Manga',
    kind: 'ocr',
    engine: 'ppocr-manga',
    created_at: now,
    updated_at: now,
    ...(opts.incomplete ? { incomplete: true } : {}),
    ...(opts.paused ? { paused: true } : {}),
    pages
  });
}

beforeEach(async () => {
  startBrowserOcrMock.mockReset();
  interruptedBrowserOcr.set([]);
  browserOcrRuns.set(new Map());
  updateMiscSetting('browserOcrAutoResume', 'ask');
  await Promise.all([db.volumes.clear(), clearAllLayers(db)]);
});

describe('findInterruptedBrowserOcr', () => {
  it('returns incomplete unpaused installed volumes in natural order with page counts', async () => {
    await seedVolume('v17', 'Ajin', 'Ajin 17', [blank('1.jpg'), blank('2.jpg')], {
      incomplete: true
    });
    await seedVolume('v15', 'Ajin', 'Ajin 15', [readPage('1.jpg', 'あ'), blank('2.jpg')], {
      incomplete: true
    });
    await seedVolume('v16', 'Ajin', 'Ajin 16', [readPage('1.jpg', 'い'), blank('2.jpg')], {
      incomplete: true,
      paused: true
    });
    await seedVolume('v14', 'Ajin', 'Ajin 14', [readPage('1.jpg', 'う'), readPage('2.jpg', 'え')]);
    await seedVolume('v18', 'Ajin', 'Ajin 18', [blank('1.jpg')], {
      incomplete: true,
      metadata_only: true
    });

    const found = await findInterruptedBrowserOcr();
    expect(found).toEqual([
      {
        volume_uuid: 'v15',
        series_title: 'Ajin',
        volume_title: 'Ajin 15',
        donePages: 1,
        totalPages: 2
      },
      {
        volume_uuid: 'v17',
        series_title: 'Ajin',
        volume_title: 'Ajin 17',
        donePages: 0,
        totalPages: 2
      }
    ]);
  });

  it('skips volumes already running in this tab and volumes marked paused', async () => {
    await seedVolume('v1', 'Ajin', 'Ajin 1', [readPage('1.jpg', 'あ'), blank('2.jpg')], {
      incomplete: true
    });
    await seedVolume('v2', 'Ajin', 'Ajin 2', [blank('1.jpg'), blank('2.jpg')], {
      incomplete: true
    });
    browserOcrRuns.set(new Map([['v1', new AbortController()]]));

    expect((await findInterruptedBrowserOcr()).map((v) => v.volume_uuid)).toEqual(['v2']);

    await markBrowserOcrPaused(['v2']);
    expect(await findInterruptedBrowserOcr()).toEqual([]);
  });
});

describe('checkInterruptedBrowserOcr', () => {
  it('populates the modal store in ask mode', async () => {
    await seedVolume('v1', 'Ajin', 'Ajin 1', [readPage('1.jpg', 'あ'), blank('2.jpg')], {
      incomplete: true
    });

    const items = await checkInterruptedBrowserOcr();
    expect(items).toHaveLength(1);
    expect(get(interruptedBrowserOcr)).toEqual(items);
    expect(startBrowserOcrMock).not.toHaveBeenCalled();
  });

  it('auto-starts all interrupted volumes without opening modal in always mode', async () => {
    updateMiscSetting('browserOcrAutoResume', 'always');
    await seedVolume('v1', 'Ajin', 'Ajin 1', [readPage('1.jpg', 'あ'), blank('2.jpg')], {
      incomplete: true
    });
    await seedVolume('v2', 'Ajin', 'Ajin 2', [blank('1.jpg'), blank('2.jpg')], {
      incomplete: true
    });

    const items = await checkInterruptedBrowserOcr();
    expect(items).toHaveLength(2);
    expect(get(interruptedBrowserOcr)).toEqual([]);
    expect(startBrowserOcrMock).toHaveBeenCalledTimes(2);
    expect(startBrowserOcrMock).toHaveBeenCalledWith(items[0], {
      skipConfirm: true,
      silentIfComplete: true
    });
    expect(startBrowserOcrMock).toHaveBeenCalledWith(items[1], {
      skipConfirm: true,
      silentIfComplete: true
    });
  });

  it('does nothing in never mode', async () => {
    updateMiscSetting('browserOcrAutoResume', 'never');
    await seedVolume('v1', 'Ajin', 'Ajin 1', [blank('1.jpg')], { incomplete: true });

    const items = await checkInterruptedBrowserOcr();
    expect(items).toEqual([]);
    expect(get(interruptedBrowserOcr)).toEqual([]);
    expect(startBrowserOcrMock).not.toHaveBeenCalled();
  });
});
