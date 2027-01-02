import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import { flushSync, tick } from 'svelte';
import { writable } from 'svelte/store';
import type { Page, VolumeData, VolumeMetadata, VolumeOcrLayer } from '#lib/types/index.js';
import { emitBrowserOcrPage } from '#lib/browser-ocr/state.js';
import { BROWSER_OCR_LAYER_ID } from '#lib/reader/edit/layer-names.js';
import { updateProgress, updateSetting } from '#lib/settings/index.js';
import { updateMiscSetting } from '#lib/settings/misc.js';

const {
  currentVolumeStore,
  currentVolumeDataStore,
  currentSeriesStore,
  liveQuerySubCalls,
  liveQueryUnsubCalls,
  loadLayerPagesMock
} = vi.hoisted(() => {
  const liveQuerySubCalls = { count: 0 };
  const liveQueryUnsubCalls = { count: 0 };
  const loadLayerPagesMock = vi.fn();

  function createWritable<T>(initial: T) {
    let value = initial;
    const subs = new Set<(v: T) => void>();
    return {
      subscribe(fn: (v: T) => void) {
        subs.add(fn);
        fn(value);
        return () => subs.delete(fn);
      },
      set(v: T) {
        value = v;
        subs.forEach((fn) => fn(value));
      }
    };
  }

  return {
    currentVolumeStore: createWritable<VolumeMetadata | undefined>(undefined),
    currentVolumeDataStore: createWritable<VolumeData | undefined>(undefined),
    currentSeriesStore: createWritable<VolumeMetadata[]>([]),
    liveQuerySubCalls,
    liveQueryUnsubCalls,
    loadLayerPagesMock
  };
});

const liveQuerySubscribers = new Set<{ next: (rows: VolumeOcrLayer[]) => void }>();
let latestLayerMetas: VolumeOcrLayer[] = [];

vi.mock('dexie', () => ({
  liveQuery: () => ({
    subscribe(observer: { next: (rows: VolumeOcrLayer[]) => void }) {
      liveQuerySubCalls.count++;
      liveQuerySubscribers.add(observer);
      queueMicrotask(() => {
        if (liveQuerySubscribers.has(observer)) observer.next(latestLayerMetas);
      });
      return {
        unsubscribe() {
          liveQueryUnsubCalls.count++;
          liveQuerySubscribers.delete(observer);
        }
      };
    }
  })
}));

vi.mock('#lib/catalog/index.js', () => ({
  currentSeries: currentSeriesStore,
  currentVolume: currentVolumeStore,
  currentVolumeData: currentVolumeDataStore,
  // Read by the stats in the settings panel.
  volumesWithPlaceholders: {
    subscribe: (run: (value: object) => void) => {
      run({});
      return () => {};
    }
  }
}));

vi.mock('#lib/catalog/db.js', () => ({
  db: {
    volumes: { get: vi.fn(async () => undefined) }
  }
}));

vi.mock('#lib/catalog/layer-store.js', () => ({
  listLayerMetas: vi.fn(async () => latestLayerMetas)
}));

vi.mock('#lib/reader/edit/layers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/reader/edit/layers.js')>();
  return {
    ...actual,
    loadLayerPages: (...args: unknown[]) => loadLayerPagesMock(...args)
  };
});

vi.mock('#lib/metadata/store.js', () => ({
  getSeriesMetadataForTitle: vi.fn(async () => undefined)
}));

vi.mock('#lib/util/sync/active-provider-status.js', () => ({
  activeProviderStatus: writable(null)
}));

import Reader from '../Reader.svelte';

function blankPage(imgPath: string): Page {
  return {
    version: '',
    img_width: 800,
    img_height: 1200,
    blocks: [],
    img_path: imgPath
  };
}

function ocrPage(imgPath: string, text: string): Page {
  return {
    version: '0.2.5',
    img_width: 800,
    img_height: 1200,
    img_path: imgPath,
    blocks: [
      {
        box: [100, 100, 300, 260],
        vertical: true,
        font_size: 24,
        lines_coords: [
          [
            [100, 100],
            [300, 100],
            [300, 260],
            [100, 260]
          ]
        ],
        lines: [text]
      }
    ]
  };
}

function makeVolume(over: Partial<VolumeMetadata> = {}): VolumeMetadata {
  return {
    volume_uuid: 'vol-ocr-1',
    series_uuid: 'series-1',
    series_title: 'Test Series',
    volume_title: 'Vol 1',
    mokuro_version: '',
    page_count: 2,
    character_count: 0,
    page_char_counts: [0, 0],
    ...over
  } as VolumeMetadata;
}

const ppocrLayerMeta = (updatedAt: string): VolumeOcrLayer => ({
  volume_uuid: 'vol-ocr-1',
  layer_id: BROWSER_OCR_LAYER_ID,
  name: 'PP-OCR Manga',
  kind: 'ocr',
  engine: BROWSER_OCR_LAYER_ID,
  created_at: '2026-12-13T00:00:00Z',
  updated_at: updatedAt,
  incomplete: true
});

describe('Reader — local OCR live overlay stability', () => {
  let blobSeq = 0;

  beforeEach(() => {
    blobSeq = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++blobSeq}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    liveQuerySubCalls.count = 0;
    liveQueryUnsubCalls.count = 0;
    liveQuerySubscribers.clear();
    latestLayerMetas = [];
    loadLayerPagesMock.mockReset();
    updateMiscSetting('browserOcrAutoRun', 'never');
    updateSetting('continuousScroll', false);
    updateSetting('singlePageView', 'single');
    updateSetting('alwaysShowOCR', true);
    updateSetting('displayOCR', true);
    updateSetting('disableAnimations', true);
    updateProgress('vol-ocr-1', 1);
  });

  afterEach(() => {
    cleanup();
    currentVolumeStore.set(undefined);
    currentVolumeDataStore.set(undefined);
    currentSeriesStore.set([]);
    vi.restoreAllMocks();
  });

  it('keeps OCR overlays mounted without blinking when local OCR flushes update db.volumes and other pages', async () => {
    const initialLayerPages = [blankPage('001.jpg'), blankPage('002.jpg')];
    latestLayerMetas = [ppocrLayerMeta('2026-12-13T00:00:00Z')];
    loadLayerPagesMock.mockResolvedValue(initialLayerPages);

    const file1 = new File([new Uint8Array(4)], '001.jpg', { type: 'image/jpeg' });
    const file2 = new File([new Uint8Array(4)], '002.jpg', { type: 'image/jpeg' });

    const vol = makeVolume();
    currentVolumeStore.set(vol);
    currentSeriesStore.set([vol]);
    currentVolumeDataStore.set({
      volume_uuid: 'vol-ocr-1',
      pages: [blankPage('001.jpg'), blankPage('002.jpg')],
      files: { '001.jpg': file1, '002.jpg': file2 }
    });

    const { container } = render(Reader, {
      props: {
        volumeSettings: { rightToLeft: true, hasCover: false }
      }
    });

    // Wait for initial liveQuery + loadLayerPages to settle.
    await tick();
    await Promise.resolve();
    await tick();
    await Promise.resolve();
    await tick();

    expect(liveQuerySubCalls.count).toBe(1);
    expect(loadLayerPagesMock).toHaveBeenCalledTimes(1);

    // Local OCR finishes page 0 (visible page) and emits live event.
    emitBrowserOcrPage({
      volumeUuid: 'vol-ocr-1',
      layerId: BROWSER_OCR_LAYER_ID,
      pageIndex: 0,
      page: ocrPage('001.jpg', 'テスト')
    });
    flushSync();

    const initialBoxes = container.querySelectorAll('.textBox');
    expect(initialBoxes.length).toBe(1);
    expect(initialBoxes[0].textContent).toContain('テスト');
    const originalBoxNode = initialBoxes[0];

    // Simulate a local OCR flush:
    // 1. layer metadata updates in IndexedDB (liveQuery fires with new updated_at).
    latestLayerMetas = [ppocrLayerMeta('2026-12-13T00:00:02Z')];
    for (const sub of liveQuerySubscribers) sub.next(latestLayerMetas);
    // 2. syncLayerCharCounts updates db.volumes -> $currentVolume emits a fresh object
    //    for the SAME volume_uuid with new character_count / page_char_counts.
    currentVolumeStore.set(
      makeVolume({
        character_count: 3,
        page_char_counts: [3, 3]
      })
    );
    // Flush synchronously to catch any transient blink-out frame before async queries settle!
    flushSync();

    const boxesAfterVolumeEmission = container.querySelectorAll('.textBox');
    expect(boxesAfterVolumeEmission.length).toBe(1);
    expect(boxesAfterVolumeEmission[0]).toBe(originalBoxNode);
    expect(liveQuerySubCalls.count).toBe(1);
    expect(liveQueryUnsubCalls.count).toBe(0);
    expect(loadLayerPagesMock).toHaveBeenCalledTimes(1);

    // 3. Another page (page 1) finishes OCR and flushes.
    emitBrowserOcrPage({
      volumeUuid: 'vol-ocr-1',
      layerId: BROWSER_OCR_LAYER_ID,
      pageIndex: 1,
      page: ocrPage('002.jpg', '次ページ')
    });
    currentVolumeStore.set(
      makeVolume({
        character_count: 7,
        page_char_counts: [3, 7]
      })
    );
    flushSync();

    const boxesAfterPage2 = container.querySelectorAll('.textBox');
    expect(boxesAfterPage2.length).toBe(1);
    expect(boxesAfterPage2[0]).toBe(originalBoxNode);
    expect(boxesAfterPage2[0].textContent).toContain('テスト');
    expect(liveQuerySubCalls.count).toBe(1);
    expect(liveQueryUnsubCalls.count).toBe(0);
    expect(loadLayerPagesMock).toHaveBeenCalledTimes(1);
  });

  it('does not cancel an in-flight loadLayerPages when $currentVolume emits for the same volume', async () => {
    let resolvePages!: (pages: Page[] | null) => void;
    loadLayerPagesMock.mockImplementation(
      () =>
        new Promise<Page[] | null>((resolve) => {
          resolvePages = resolve;
        })
    );
    latestLayerMetas = [ppocrLayerMeta('2026-12-13T00:00:00Z')];

    const file1 = new File([new Uint8Array(4)], '001.jpg', { type: 'image/jpeg' });
    const vol = makeVolume();
    currentVolumeStore.set(vol);
    currentSeriesStore.set([vol]);
    currentVolumeDataStore.set({
      volume_uuid: 'vol-ocr-1',
      pages: [blankPage('001.jpg')],
      files: { '001.jpg': file1 }
    });

    const { container } = render(Reader, {
      props: {
        volumeSettings: { rightToLeft: true, hasCover: false }
      }
    });

    await tick();
    await Promise.resolve();
    await tick();

    expect(loadLayerPagesMock).toHaveBeenCalledTimes(1);

    // Emit a fresh VolumeMetadata for the same volume while loadLayerPages is still pending.
    currentVolumeStore.set(makeVolume({ character_count: 5, page_char_counts: [5] }));
    flushSync();

    // Now resolve the in-flight load — it must still populate the page overlays.
    resolvePages([ocrPage('001.jpg', '完了')]);
    await Promise.resolve();
    await tick();

    const boxes = container.querySelectorAll('.textBox');
    expect(boxes.length).toBe(1);
    expect(boxes[0].textContent).toContain('完了');
    expect(loadLayerPagesMock).toHaveBeenCalledTimes(1);
  });
});
