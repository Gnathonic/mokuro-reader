import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import { flushSync, tick } from 'svelte';
import { writable } from 'svelte/store';
import type { Page, VolumeData, VolumeMetadata } from '#lib/types/index.js';
import { updateProgress, updateSetting } from '#lib/settings/index.js';

/**
 * A page image that finishes loading after the reader turned the page must not
 * be shown under the page now open: its number and text are another page's.
 */

const { currentVolumeStore, currentVolumeDataStore, currentSeriesStore } = vi.hoisted(() => {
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
    currentSeriesStore: createWritable<VolumeMetadata[]>([])
  };
});

vi.mock('dexie', () => ({
  liveQuery: () => ({ subscribe: () => ({ unsubscribe() {} }) })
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
vi.mock('#lib/catalog/db.js', () => ({ db: { volumes: { get: vi.fn(async () => undefined) } } }));
vi.mock('#lib/catalog/layer-store.js', () => ({ listLayerMetas: vi.fn(async () => []) }));
vi.mock('#lib/metadata/store.js', () => ({
  getSeriesMetadataForTitle: vi.fn(async () => undefined)
}));
vi.mock('#lib/util/sync/active-provider-status.js', () => ({
  activeProviderStatus: writable(null)
}));

import Reader from '../Reader.svelte';

const UUID = 'vol-race';
const NAMES = ['001.jpg', '002.jpg', '003.jpg', '004.jpg'];

/** Every `new Image()` of the preload cache, by the URL it was given. */
class FakeImage {
  static byUrl = new Map<string, FakeImage>();
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  #src = '';
  get src() {
    return this.#src;
  }
  set src(url: string) {
    this.#src = url;
    FakeImage.byUrl.set(url, this);
  }
  decode() {
    return Promise.resolve();
  }
}

const urlOf = new Map<string, string>();

async function settle() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
    await tick();
  }
}

/** The page images on screen, as the names of the files behind them. */
function shown(container: HTMLElement): string[] {
  const styles = [...container.querySelectorAll<HTMLElement>('#manga-panel [style]')].map(
    (el) => el.getAttribute('style') ?? ''
  );
  return NAMES.filter((name) => styles.some((style) => style.includes(urlOf.get(name)!)));
}

async function open(singlePageView: 'single' | 'dual') {
  updateSetting('singlePageView', singlePageView);
  updateProgress(UUID, 1);
  const volume = {
    volume_uuid: UUID,
    series_uuid: 's',
    series_title: 'S',
    volume_title: 'V',
    mokuro_version: '',
    page_count: NAMES.length,
    character_count: 0,
    page_char_counts: NAMES.map(() => 0)
  } as VolumeMetadata;
  currentVolumeStore.set(volume);
  currentSeriesStore.set([volume]);
  currentVolumeDataStore.set({
    volume_uuid: UUID,
    pages: NAMES.map(
      (img_path) =>
        ({ version: '', img_width: 800, img_height: 1200, blocks: [], img_path }) as Page
    ),
    files: Object.fromEntries(
      NAMES.map((name) => [name, new File([new Uint8Array(4)], name, { type: 'image/jpeg' })])
    )
  });
  const { container } = render(Reader, {
    props: { volumeSettings: { rightToLeft: true, hasCover: false } }
  });
  await settle();
  return container;
}

async function finish(name: string) {
  FakeImage.byUrl.get(urlOf.get(name)!)!.onload!();
  await settle();
}

describe('Reader — a page image that loads late', () => {
  beforeEach(() => {
    FakeImage.byUrl.clear();
    urlOf.clear();
    vi.stubGlobal('Image', FakeImage);
    let seq = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      const url = `blob:page-${++seq}-`;
      urlOf.set((blob as File).name, url);
      return url;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    updateSetting('continuousScroll', false);
    updateSetting('disableAnimations', true);
  });
  afterEach(() => {
    cleanup();
    currentVolumeStore.set(undefined);
    currentVolumeDataStore.set(undefined);
    currentSeriesStore.set([]);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('single page: page 1 finishing after a turn does not replace page 2', async () => {
    const container = await open('single');
    updateProgress(UUID, 2);
    flushSync();
    await settle();
    await finish('002.jpg');
    expect(shown(container)).toEqual(['002.jpg']);

    await finish('001.jpg');
    expect(shown(container)).toEqual(['002.jpg']);
  });

  it('two pages: neither slot takes an image of the spread before', async () => {
    const container = await open('dual');
    updateProgress(UUID, 3);
    flushSync();
    await settle();
    await finish('003.jpg');
    await finish('004.jpg');
    expect(shown(container)).toEqual(['003.jpg', '004.jpg']);

    await finish('001.jpg');
    await finish('002.jpg');
    expect(shown(container)).toEqual(['003.jpg', '004.jpg']);
  });
});
