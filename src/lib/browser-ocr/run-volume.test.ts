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
import {
  clearAllLayers,
  getLayerMeta,
  getLayerWithPages,
  listLayerIds,
  putLayerWithPages
} from '#lib/catalog/layer-store.js';
import { scheduleLayerPush } from '#lib/metadata/layer-sync.js';
import { persistLayerPageEdit } from '#lib/reader/edit/layers.js';
import { BrowserOcrScheduler, runBrowserOcr, type BrowserOcrRunOptions } from './run-volume';
import { setActiveReadingVolume, setBrowserOcrAnchor, subscribeBrowserOcrPages } from './state';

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
function fakeEngine(read: (name: string) => string | null | Error) {
  return {
    currentBackend: 'webgpu' as const,
    start: vi.fn(async () => 'webgpu' as const),
    stop: vi.fn(),
    readPage: vi.fn(async (file: Blob) => {
      const got = read((file as File).name);
      if (got instanceof Error) throw got;
      return {
        version: '0.2.5',
        img_width: 100,
        img_height: 200,
        blocks: got === null ? [] : [engineBlock(got)]
      };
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
  vi.mocked(scheduleLayerPush).mockClear();
  setActiveReadingVolume(null);
  setBrowserOcrAnchor('v1', 0);
  setBrowserOcrAnchor('v2', 0);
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
  it('writes directly to the ppocr-manga layer, marks it incomplete while running, and schedules upload when complete', async () => {
    let sawIncompleteMidRun = false;
    const engine = fakeEngine((name) => `あ${name}`);
    const origReadPage = engine.readPage;
    engine.readPage = vi.fn(async (file: Blob) => {
      const meta = await getLayerMeta(db, 'v1', 'ppocr-manga');
      if (meta?.name === 'PP-OCR Manga' && meta.incomplete === true) {
        sawIncompleteMidRun = true;
      }
      return origReadPage(file);
    });
    const onPage = vi.fn();
    const liveEvents: { layerId: string; pageIndex: number }[] = [];
    const unsub = subscribeBrowserOcrPages('v1', (ev) =>
      liveEvents.push({ layerId: ev.layerId, pageIndex: ev.pageIndex })
    );

    const update = vi.spyOn(db.volumes, 'update');
    const result = await runBrowserOcr('v1', { engine, locks: freeLock, onPage });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('v1', { character_count: 3, page_char_counts: [1, 2, 3] });
    update.mockRestore();
    unsub();

    expect(result).toEqual({
      status: 'done',
      pages: 3,
      failed: 0,
      backend: 'webgpu'
    });
    expect(sawIncompleteMidRun).toBe(true);
    expect(liveEvents).toEqual([
      { layerId: 'ppocr-manga', pageIndex: 0 },
      { layerId: 'ppocr-manga', pageIndex: 1 },
      { layerId: 'ppocr-manga', pageIndex: 2 }
    ]);

    // Legacy primary stays untouched (uncoupled from primary).
    expect((await db.volume_ocr.get('v1'))!.pages.every((p) => p.blocks.length === 0)).toBe(true);
    expect(await listLayerIds(db, 'v1')).toEqual(['ppocr-manga']);

    const layer = (await getLayerWithPages(db, 'v1', 'ppocr-manga'))!;
    expect(layer.name).toBe('PP-OCR Manga');
    expect(layer.kind).toBe('ocr');
    expect(layer.engine).toBe('ppocr-manga');
    expect(layer.incomplete).toBeUndefined();
    // Stamped passive_at === updated_at so layer-sync uploads if absent on cloud,
    // or yields to bunko's own ppocr-manga copy if already present.
    expect(layer.passive_at).toBe(layer.updated_at);
    expect(layer.pages.map((p) => [p.img_path, p.version, p.blocks[0].lines[0]])).toEqual([
      ['a.jpg', '0.2.5', 'あa.jpg'],
      ['b.jpg', '0.2.5', 'あb.jpg'],
      ['c.jpg', '0.2.5', 'あc.jpg']
    ]);
    expect(onPage).toHaveBeenLastCalledWith(3, 3);
    expect(engine.stop).toHaveBeenCalled();
    // Wait a microtask for lazy dynamic import of scheduleLayerPush.
    await new Promise((r) => setTimeout(r, 10));
    expect(scheduleLayerPush).toHaveBeenCalled();
  });

  it('skips re-running when bunko already synced a complete ppocr-manga layer', async () => {
    await putLayerWithPages(db, {
      volume_uuid: 'v1',
      layer_id: 'ppocr-manga',
      name: 'PP-OCR Manga',
      kind: 'ocr',
      engine: 'ppocr-manga',
      cloud: { provider: 'webdav', synced_at: '2026-12-01T00:00:00Z' },
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
      pages: ['a.jpg', 'b.jpg', 'c.jpg'].map((p) => ({
        ...blank(p),
        version: '0.2.5',
        blocks: [engineBlock('from-bunko')]
      }))
    });
    const engine = fakeEngine(() => 'x');
    const result = await runBrowserOcr('v1', { engine, locks: freeLock });
    expect(result).toMatchObject({ status: 'done', pages: 3, failed: 0, alreadyComplete: true });
    expect(engine.start).not.toHaveBeenCalled();
    expect(engine.readPage).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 10));
    expect(scheduleLayerPush).not.toHaveBeenCalled();
  });

  it('keeps a volume’s own primary OCR untouched while adding ppocr-manga', async () => {
    await db.volumes.update('v1', { mokuro_version: '0.2.1' });
    const result = await runBrowserOcr('v1', {
      engine: fakeEngine(() => 'x'),
      locks: freeLock
    });
    expect(result).toMatchObject({ status: 'done', failed: 0 });
    expect((await db.volume_ocr.get('v1'))?.pages[0].blocks).toEqual([]);
    const layer = await getLayerWithPages(db, 'v1', 'ppocr-manga');
    expect(layer?.kind).toBe('ocr');
    expect(layer?.engine).toBe('ppocr-manga');
    expect(layer?.incomplete).toBeUndefined();
    expect(layer?.pages[0].blocks[0].lines).toEqual(['x']);
  });

  it('counts a failed page, leaves the layer flagged incomplete, and does not schedule upload', async () => {
    const result = await runBrowserOcr('v1', {
      engine: fakeEngine((n) => (n === 'b.jpg' ? new Error('boom') : 'ok')),
      locks: freeLock
    });
    expect(result).toMatchObject({ status: 'done', failed: 1 });
    const layer = (await getLayerWithPages(db, 'v1', 'ppocr-manga'))!;
    expect(layer.incomplete).toBe(true);
    expect(layer.pages[1].blocks).toEqual([]);
    await new Promise((r) => setTimeout(r, 10));
    expect(scheduleLayerPush).not.toHaveBeenCalled();
  });

  it('does not throw when every page fails', async () => {
    const result = await runBrowserOcr('v1', {
      engine: fakeEngine(() => new Error('corrupt')),
      locks: freeLock
    });
    expect(result).toMatchObject({ status: 'done', failed: 3 });
    expect((await getLayerMeta(db, 'v1', 'ppocr-manga'))?.incomplete).toBe(true);
  });

  it('resumes an incomplete layer without re-reading textless pages that were already OCR’d', async () => {
    // Run 1: page 0 is a blank cover (0 blocks), page 1 has text, then stop before page 2
    const abort = new AbortController();
    const firstEngine = fakeEngine((n) => (n === 'a.jpg' ? null : `first ${n}`));
    await runBrowserOcr('v1', {
      engine: firstEngine,
      locks: freeLock,
      signal: abort.signal,
      onPage: (n) => n === 2 && abort.abort()
    });
    expect(firstEngine.readPage).toHaveBeenCalledTimes(2);
    expect((await getLayerMeta(db, 'v1', 'ppocr-manga'))?.incomplete).toBe(true);

    // Run 2: only page 2 (c.jpg) should be read; blank a.jpg must NOT be re-read!
    const secondEngine = fakeEngine((n) => `second ${n}`);
    await runBrowserOcr('v1', { engine: secondEngine, locks: freeLock });
    expect(secondEngine.readPage).toHaveBeenCalledTimes(1);
    const layer = (await getLayerWithPages(db, 'v1', 'ppocr-manga'))!;
    expect(layer.incomplete).toBeUndefined();
    expect(layer.pages.map((p) => p.blocks[0]?.lines[0] ?? null)).toEqual([
      null,
      'first b.jpg',
      'second c.jpg'
    ]);
  });

  it('starts from startPage and dynamically reorders when the reader anchor moves', async () => {
    const names = ['p0.jpg', 'p1.jpg', 'p2.jpg', 'p3.jpg', 'p4.jpg', 'p5.jpg'];
    await db.volumes.update('v1', { page_count: 6, page_char_counts: [0, 0, 0, 0, 0, 0] });
    await db.volume_ocr.put({ volume_uuid: 'v1', pages: names.map(blank) });
    await db.volume_files.put({
      volume_uuid: 'v1',
      files: Object.fromEntries(names.map((n) => [n, new File([n], n, { type: 'image/jpeg' })]))
    });

    const visited: string[] = [];
    const engine = fakeEngine((name) => {
      visited.push(name);
      // After reading p2, user jumps to p5!
      if (name === 'p2.jpg') setBrowserOcrAnchor('v1', 5);
      return name;
    });

    await runBrowserOcr('v1', { engine, locks: freeLock, startPage: 2 });
    // Started at p2, then jumped to p5 and radiated back (p4, p3, p1, p0)
    expect(visited).toEqual(['p2.jpg', 'p5.jpg', 'p4.jpg', 'p3.jpg', 'p1.jpg', 'p0.jpg']);
  });

  it('stops when asked, keeping what it read flagged incomplete and local-only', async () => {
    const abort = new AbortController();
    const engine = fakeEngine(() => '猫');
    const result = await runBrowserOcr('v1', {
      engine,
      locks: freeLock,
      signal: abort.signal,
      onPage: (n) => n === 1 && abort.abort()
    });
    expect(result).toEqual({ status: 'stopped', pages: 1 });
    expect((await db.volumes.get('v1'))?.character_count).toBe(1);
    const layer = (await getLayerWithPages(db, 'v1', 'ppocr-manga'))!;
    expect(layer.incomplete).toBe(true);
    expect(layer.pages[0].blocks).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(scheduleLayerPush).not.toHaveBeenCalled();
  });

  it('a page corrected by hand before the layer finished keeps the edit', async () => {
    const abort = new AbortController();
    await runBrowserOcr('v1', {
      engine: fakeEngine((n) => n),
      locks: freeLock,
      signal: abort.signal,
      onPage: (n) => n === 2 && abort.abort()
    });
    const layer = (await getLayerWithPages(db, 'v1', 'ppocr-manga'))!;
    const corrected = structuredClone(layer.pages[0]);
    corrected.blocks[0].lines = ['corrected'];
    await persistLayerPageEdit('v1', 'ppocr-manga', 0, corrected);

    const result = await runBrowserOcr('v1', { engine: fakeEngine((n) => n), locks: freeLock });
    expect(result).toMatchObject({ status: 'done', failed: 0 });
    const finished = (await getLayerWithPages(db, 'v1', 'ppocr-manga'))!;
    expect(finished.pages[0].blocks[0].lines).toEqual(['corrected']);
    expect(finished.incomplete).toBeUndefined();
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

  it('universal pool shares one engine across queued volumes and prioritizes the active reading volume', async () => {
    await db.volumes.put({
      volume_uuid: 'v2',
      series_uuid: 's1',
      series_title: 'S',
      volume_title: 'Vol 2',
      mokuro_version: '',
      page_count: 3,
      character_count: 0,
      page_char_counts: [0, 0, 0]
    });
    await db.volume_ocr.put({
      volume_uuid: 'v2',
      pages: ['v2-a.jpg', 'v2-b.jpg', 'v2-c.jpg'].map(blank)
    });
    await db.volume_files.put({
      volume_uuid: 'v2',
      files: Object.fromEntries(
        ['v2-a.jpg', 'v2-b.jpg', 'v2-c.jpg'].map((n) => [
          n,
          new File([n], n, { type: 'image/jpeg' })
        ])
      )
    });

    const visited: string[] = [];
    const sharedEngine = fakeEngine((name) => {
      visited.push(name);
      // Right after the first page of v1 starts, the user opens v2 in the reader!
      if (name === 'a.jpg') setActiveReadingVolume('v2');
      return `あ${name}`;
    });
    const scheduler = new BrowserOcrScheduler(() => sharedEngine, freeLock);

    const p1 = scheduler.enqueue('v1');
    const p2 = scheduler.enqueue('v2');
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toMatchObject({ status: 'done', pages: 3, failed: 0 });
    expect(r2).toMatchObject({ status: 'done', pages: 3, failed: 0 });
    // Only ONE engine instance started for both volumes!
    expect(sharedEngine.start).toHaveBeenCalledTimes(1);
    // Once v2 became active, all of v2 finished ahead of v1's remaining pages.
    expect(visited).toEqual(['a.jpg', 'v2-a.jpg', 'v2-b.jpg', 'v2-c.jpg', 'b.jpg', 'c.jpg']);
  });

  it('stamps paused: true when manually stopped mid-run and clears it on resume', async () => {
    const controller = new AbortController();
    const res1 = await runBrowserOcr('v1', {
      engine: fakeEngine((name) => {
        if (name === 'b.jpg') controller.abort();
        return `あ${name}`;
      }),
      locks: freeLock,
      signal: controller.signal
    });
    expect(res1.status).toBe('stopped');

    const pausedMeta = await getLayerMeta(db, 'v1', 'ppocr-manga');
    expect(pausedMeta?.incomplete).toBe(true);
    expect(pausedMeta?.paused).toBe(true);

    const res2 = await runBrowserOcr('v1', {
      engine: fakeEngine((name) => `い${name}`),
      locks: freeLock
    });
    expect(res2).toMatchObject({ status: 'done', failed: 0 });
    const doneMeta = await getLayerMeta(db, 'v1', 'ppocr-manga');
    expect(doneMeta?.incomplete).toBeUndefined();
    expect(doneMeta?.paused).toBeUndefined();
  });
});
