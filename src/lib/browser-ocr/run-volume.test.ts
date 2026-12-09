import { beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import type { Page } from '#lib/types/index.js';

vi.mock('#lib/catalog/db.js', async () => {
  const { CatalogDexieV3 } =
    await vi.importActual<typeof import('#lib/catalog/db-v3.js')>('#lib/catalog/db-v3.js');
  return { db: new CatalogDexieV3('mokuro_v3_browser_ocr_test') };
});
vi.mock('#lib/metadata/layer-sync.js', () => ({ scheduleLayerPush: vi.fn() }));

import { db } from '#lib/catalog/db.js';
import { clearAllLayers, getLayerWithPages, putLayerWithPages } from '#lib/catalog/layer-store.js';
import { persistLayerPageEdit } from '#lib/reader/edit/layers.js';
import { runBrowserOcr, type BrowserOcrRunOptions } from './run-volume';

const blank = (img_path: string): Page => ({
  version: '',
  img_width: 100,
  img_height: 200,
  img_path,
  blocks: []
});
const engineBlock = (text: string) => ({
  box: [1, 2, 3, 4],
  vertical: true,
  font_size: 12,
  lines_coords: [],
  lines: [text]
});

/** The engine as the worker answers: bunko's page dict, no `img_path`. */
function fakeEngine(read: (name: string) => string | Error) {
  return {
    currentBackend: 'webgpu' as const,
    start: vi.fn(async () => 'webgpu' as const),
    stop: vi.fn(),
    readPage: vi.fn(async (file: Blob) => {
      const got = read((file as File).name);
      if (got instanceof Error) throw got;
      return { version: '0.2.5', img_width: 100, img_height: 200, blocks: [engineBlock(got)] };
    })
  };
}

const freeLock: BrowserOcrRunOptions['locks'] = {
  request: (async (_name: string, _opts: unknown, cb: (lock: Lock | null) => unknown) =>
    cb({ name: 'x', mode: 'exclusive' } as Lock)) as LockManager['request']
};
const heldLock: BrowserOcrRunOptions['locks'] = {
  request: (async (_name: string, _opts: unknown, cb: (lock: Lock | null) => unknown) =>
    cb(null)) as LockManager['request']
};

beforeEach(async () => {
  await Promise.all([
    db.volumes.clear(),
    db.volume_ocr.clear(),
    db.volume_files.clear(),
    clearAllLayers(db)
  ]);
  await db.volumes.put({
    volume_uuid: 'v1',
    series_uuid: 's1',
    series_title: 'S',
    volume_title: 'Vol 1',
    mokuro_version: '',
    page_count: 3,
    character_count: 0,
    page_char_counts: [0, 0, 0]
  });
  await db.volume_ocr.put({ volume_uuid: 'v1', pages: ['a.jpg', 'b.jpg', 'c.jpg'].map(blank) });
  await db.volume_files.put({
    volume_uuid: 'v1',
    files: Object.fromEntries(
      ['a.jpg', 'b.jpg', 'c.jpg'].map((n) => [n, new File([n], n, { type: 'image/jpeg' })])
    )
  });
});

describe('runBrowserOcr', () => {
  it('writes every page into the ppocr-web layer and promotes it on an image-only volume', async () => {
    const engine = fakeEngine((name) => `text of ${name}`);
    const onPage = vi.fn();
    const result = await runBrowserOcr('v1', { engine, locks: freeLock, onPage });
    expect(result).toEqual({
      status: 'done',
      pages: 3,
      failed: 0,
      promoted: true,
      backend: 'webgpu'
    });
    const layer = await getLayerWithPages(db, 'v1', 'ppocr-web');
    expect(layer?.kind).toBe('ocr');
    expect(layer?.engine).toBe('ppocr-web');
    // On the volume's own image names, with bunko's version.
    expect(layer?.pages.map((p) => [p.img_path, p.version, p.blocks[0].lines[0]])).toEqual([
      ['a.jpg', '0.2.5', 'text of a.jpg'],
      ['b.jpg', '0.2.5', 'text of b.jpg'],
      ['c.jpg', '0.2.5', 'text of c.jpg']
    ]);
    expect((await db.volume_ocr.get('v1'))?.pages[1].blocks[0].lines).toEqual(['text of b.jpg']);
    const row = (await db.volumes.get('v1'))!;
    expect(row.ocr_edited_at).toBeUndefined(); // a server's OCR may still replace it
    expect(row.mokuro_version).toBe('');
    expect(onPage).toHaveBeenLastCalledWith(3, 3);
    expect(engine.stop).toHaveBeenCalled();
  });

  it('keeps a volume’s own OCR primary: the layer is only added', async () => {
    await db.volumes.update('v1', { mokuro_version: '0.2.1' });
    const result = await runBrowserOcr('v1', {
      engine: fakeEngine(() => 'x'),
      locks: freeLock
    });
    expect(result).toMatchObject({ status: 'done', promoted: false });
    expect((await db.volume_ocr.get('v1'))?.pages[0].blocks).toEqual([]);
  });

  it('counts a failed page and goes on', async () => {
    const result = await runBrowserOcr('v1', {
      engine: fakeEngine((n) => (n === 'b.jpg' ? new Error('boom') : 'ok')),
      locks: freeLock
    });
    expect(result).toMatchObject({ status: 'done', failed: 1 });
    const layer = await getLayerWithPages(db, 'v1', 'ppocr-web');
    expect(layer?.pages[1].blocks).toEqual([]);
  });

  it('resumes: pages the layer already holds text for are not read again', async () => {
    const done = { ...blank('a.jpg'), blocks: [engineBlock('kept')] } as unknown as Page;
    await putLayerWithPages(db, {
      volume_uuid: 'v1',
      layer_id: 'ppocr-web',
      name: 'PP-OCR Manga (this browser)',
      kind: 'ocr',
      engine: 'ppocr-web',
      created_at: 't',
      updated_at: 't',
      pages: [done, blank('b.jpg'), blank('c.jpg')]
    });
    const engine = fakeEngine(() => 'new');
    await runBrowserOcr('v1', { engine, locks: freeLock });
    expect(engine.readPage).toHaveBeenCalledTimes(2);
    expect((await getLayerWithPages(db, 'v1', 'ppocr-web'))?.pages[0].blocks[0].lines).toEqual([
      'kept'
    ]);
  });

  it('stops when asked, keeping what it read', async () => {
    const abort = new AbortController();
    const engine = fakeEngine(() => 'x');
    const result = await runBrowserOcr('v1', {
      engine,
      locks: freeLock,
      signal: abort.signal,
      onPage: (n) => n === 1 && abort.abort()
    });
    expect(result).toEqual({ status: 'stopped', pages: 1 });
    expect((await getLayerWithPages(db, 'v1', 'ppocr-web'))?.pages[0].blocks).toHaveLength(1);
    expect((await db.volumes.get('v1'))!.character_count).toBe(0); // not promoted
  });

  it('a page corrected by hand before the volume finished makes the text the user’s', async () => {
    // Read the first pages, correct one, then finish.
    const abort = new AbortController();
    await runBrowserOcr('v1', {
      engine: fakeEngine((n) => n),
      locks: freeLock,
      signal: abort.signal,
      onPage: (n) => n === 2 && abort.abort()
    });
    const layer = (await getLayerWithPages(db, 'v1', 'ppocr-web'))!;
    const corrected = structuredClone(layer.pages[0]);
    corrected.blocks[0].lines = ['corrected'];
    await persistLayerPageEdit('v1', 'ppocr-web', 0, corrected);

    const result = await runBrowserOcr('v1', { engine: fakeEngine((n) => n), locks: freeLock });
    expect(result).toMatchObject({ status: 'done', promoted: true });
    expect((await db.volume_ocr.get('v1'))?.pages[0].blocks[0].lines).toEqual(['corrected']);
    // Stamped as edited: a server's OCR must not replace it.
    expect((await db.volumes.get('v1'))!.ocr_edited_at).toBeTypeOf('string');
  });

  it('runs one engine per browser: a held lock is "busy", and nothing loads', async () => {
    const engine = fakeEngine(() => 'x');
    expect(await runBrowserOcr('v1', { engine, locks: heldLock })).toEqual({ status: 'busy' });
    expect(engine.start).not.toHaveBeenCalled();
  });

  it('a volume that is not installed is "gone"', async () => {
    await db.volumes.update('v1', { metadata_only: true });
    expect(await runBrowserOcr('v1', { engine: fakeEngine(() => 'x'), locks: freeLock })).toEqual({
      status: 'gone'
    });
  });
});
