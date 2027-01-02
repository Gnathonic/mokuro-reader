import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { flushSync, tick } from 'svelte';
import { get, writable } from 'svelte/store';
import { keepInPlace } from '#lib/reader/page-window.js';
import type { PageSource } from '#lib/reader/pages/types.js';
import { endedView, liveView, readingPaused } from '#lib/reading-history/live-view.js';
import {
  updateProgress,
  updateSetting,
  updateVolumeSetting,
  volumes
} from '#lib/settings/index.js';
import {
  clearVolumes,
  VolumeData as Progress,
  volumesWithTrash
} from '#lib/settings/volume-data.js';
import type { Page, VolumeData, VolumeMetadata } from '#lib/types/index.js';
import { isVolumeFinished } from '#lib/util/volume-helpers.js';
import { currentView, nav } from '#lib/util/hash-router.js';
import { FakePageSource } from '../__fixtures__/fake-page-source';

/** The reader on a volume whose pages come from a page folder, one by one. */

const h = vi.hoisted(() => {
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
    volume: createWritable<unknown>(undefined),
    data: createWritable<unknown>(undefined),
    series: createWritable<unknown[]>([]),
    source: undefined as unknown,
    opened: vi.fn(),
    queueVolume: vi.fn(),
    showSnackbar: vi.fn(),
    coverFromFirstPage: vi.fn(async () => {}),
    provider: null as null | { type: string; scope: string }
  };
});

vi.mock('dexie', () => ({
  liveQuery: () => ({ subscribe: () => ({ unsubscribe() {} }) })
}));
vi.mock('#lib/catalog/index.js', () => ({
  currentSeries: h.series,
  currentVolume: h.volume,
  currentVolumeData: h.data,
  // Read by the stats in the settings panel.
  volumesWithPlaceholders: {
    subscribe: (run: (value: object) => void) => {
      run({});
      return () => {};
    }
  }
}));
vi.mock('#lib/catalog/db.js', () => ({ db: { volumes: { get: async () => undefined } } }));
vi.mock('#lib/catalog/layer-store.js', () => ({ listLayerMetas: vi.fn(async () => []) }));
vi.mock('#lib/catalog/cover-service.js', () => ({ coverFromFirstPage: h.coverFromFirstPage }));
vi.mock('#lib/catalog/stream-scope.js', () => ({
  streamOf: ({ stream }: VolumeMetadata) =>
    stream && (h.provider?.scope ?? stream.account_scope) === stream.account_scope
      ? { scope: stream.account_scope, path: stream.path }
      : null,
  streamScopeOf: () => h.provider?.scope ?? null
}));
vi.mock('#lib/reader/pages/index.js', () => ({
  openPageSource: (volume: VolumeMetadata, data: VolumeData) => {
    h.opened(volume, data);
    return h.source as PageSource;
  }
}));
vi.mock('#lib/reader/page-window.js', async (original) => {
  const real = await original<typeof import('#lib/reader/page-window.js')>();
  return { ...real, keepInPlace: vi.fn(real.keepInPlace) };
});
vi.mock('#lib/metadata/store.js', () => ({
  getSeriesMetadataForTitle: vi.fn(async () => undefined)
}));
vi.mock('#lib/util/download-queue.js', () => ({ queueVolume: h.queueVolume }));
vi.mock('#lib/util/snackbar.js', () => ({ showSnackbar: h.showSnackbar }));
vi.mock('#lib/util/sync/active-provider-status.js', () => ({
  activeProviderStatus: writable(null)
}));
vi.mock('#lib/util/sync/provider-manager.js', async (original) => ({
  ...(await original<object>()),
  providerManager: { status: writable({}), getActiveProvider: () => h.provider }
}));

import Reader from '../Reader.svelte';

const UUID = 'vol-stream';
const SIZE = { width: 800, height: 1200 };
const stream = {
  provider: 'webdav',
  account_scope: 'webdav:a',
  path: 'S/V 2'
} as VolumeMetadata['stream'];

const row = (volume_uuid: string, more: Partial<VolumeMetadata> = {}) =>
  ({
    volume_uuid,
    series_uuid: 's',
    series_title: 'S',
    volume_title: volume_uuid,
    mokuro_version: '0.2.1',
    page_count: 6,
    character_count: 6,
    page_char_counts: [1, 2, 3, 4, 5, 6],
    ...more
  }) as VolumeMetadata;
const streamed = row(UUID, { metadata_only: true, stream });

const text = (count: number, { width, height } = SIZE): Page[] =>
  Array.from({ length: count }, () => ({
    version: '0.2.1',
    img_path: '',
    img_width: width,
    img_height: height,
    blocks: [{ box: [0, 0, 9, 9], vertical: true, font_size: 9, lines: ['字'] }]
  }));

async function settle() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
    await tick();
  }
}

interface Open {
  source?: FakePageSource;
  pages?: Page[];
  /** null: where the record has it. */
  at?: number | null;
  view?: 'single' | 'dual' | 'auto';
  series?: VolumeMetadata[];
  volume?: VolumeMetadata;
}
async function open({
  source = new FakePageSource(6, Array(6).fill(SIZE)),
  pages = text(source.count),
  at = 1,
  view = 'dual',
  series = [streamed],
  volume = streamed
}: Open = {}) {
  h.source = source;
  updateSetting('singlePageView', view);
  if (at !== null) updateProgress(UUID, at);
  updateVolumeSetting(UUID, 'hasCover', false);
  nav.toReader('s', UUID);
  h.volume.set(volume);
  h.series.set(series);
  h.data.set({ volume_uuid: UUID, pages });
  const rendered = render(Reader, {
    props: { volumeSettings: { rightToLeft: true, hasCover: false }, opened: true }
  });
  await settle();
  return { ...rendered, source };
}
async function turnTo(page: number) {
  updateProgress(UUID, page);
  flushSync();
  await settle();
}
async function press(key: string) {
  await fireEvent.keyDown(window, { key, code: key });
  await settle();
}
const states = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>('[data-page-state]')].map((el) => [
    Number(el.dataset.pageIndex),
    el.dataset.pageState
  ]);

beforeEach(() => {
  h.opened.mockClear();
  h.queueVolume.mockClear();
  h.showSnackbar.mockClear();
  h.coverFromFirstPage.mockClear();
  h.provider = null;
  clearVolumes();
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  vi.stubGlobal(
    'Image',
    class {
      src = '';
      decode = () => Promise.resolve();
    }
  );
  // jsdom has none, and the strips place themselves with it a frame after they open.
  Element.prototype.scrollIntoView ??= () => {};
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => `blob:${(blob as File).name}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  updateSetting('continuousScroll', false);
  updateSetting('disableAnimations', true);
  readingPaused.set(false);
});
afterEach(() => {
  cleanup();
  h.volume.set(undefined);
  h.data.set(undefined);
  h.series.set([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Reader on a streamed volume, paged', () => {
  it('asks for the pages on screen, in the direction of reading', async () => {
    const { source } = await open();
    await turnTo(3);
    await turnTo(1);
    const asked = source.views.filter(
      (view, i, all) => JSON.stringify(view) !== JSON.stringify(all[i - 1])
    );
    expect(asked).toEqual([
      { visible: [0, 1], direction: 1 },
      { visible: [2, 3], direction: 1 },
      { visible: [0, 1], direction: -1 }
    ]);
    expect(source.loads).toBe(0);
  });

  it('says in place which page is not here, and shows it when it arrives', async () => {
    const { container, source } = await open();
    expect(states(container).sort()).toEqual([
      [0, 'loading'],
      [1, 'loading']
    ]);
    expect(container.querySelector('.textBox')).toBeNull();
    source.arrive(0);
    source.set(1, { kind: 'missing' });
    flushSync();
    await settle();
    expect(states(container)).toEqual([[1, 'missing']]);
    expect(container.innerHTML).toContain('blob:1.jpg');
  });

  it('lets an unknown size decide nothing, and settles the view when it is known', async () => {
    const source = new FakePageSource(6);
    const pages = text(6, { width: 0, height: 0 }).map((page) => ({ ...page, blocks: [] }));
    const { container } = await open({ source, pages, view: 'auto' });
    const alone = states(container);
    source.arrive(0, { width: 2400, height: 1200 });
    flushSync();
    await settle();
    expect(states(container)).toEqual([]);
    // jsdom's window is wide: two portrait pages would have been a spread.
    expect(alone.sort()).toEqual([
      [0, 'loading'],
      [1, 'loading']
    ]);
  });

  it('keeps one source however often the row and the text are read again', async () => {
    const { source, unmount } = await open();
    h.volume.set({ ...streamed });
    h.data.set({ volume_uuid: UUID, pages: text(6) });
    flushSync();
    await settle();
    expect(h.opened).toHaveBeenCalledOnce();
    expect(source.disposed).toBe(0);
    unmount();
    expect(source.disposed).toBe(1);
  });

  it('gives the volume a cover from its first page, once', async () => {
    const { source } = await open({ at: 3 });
    source.arrive(2);
    flushSync();
    expect(h.coverFromFirstPage).not.toHaveBeenCalled();
    const first = source.arrive(0);
    flushSync();
    source.arrive(1);
    flushSync();
    expect(h.coverFromFirstPage).toHaveBeenCalledExactlyOnceWith(UUID, first);
  });

  it('does not open an editor, however it is asked', async () => {
    const { source } = await open();
    source.arrive(0);
    source.arrive(1);
    flushSync();
    await fireEvent.keyDown(window, { key: 'e', code: 'KeyE' });
    await settle();
    expect(h.showSnackbar).toHaveBeenCalledExactlyOnceWith('Download this volume to edit its text');
    expect(document.querySelector('.editBlock')).toBeNull();
  });
});

describe('Reader on a folder without a .mokuro, whose pages may still be coming', () => {
  const scans = { ...streamed, mokuro_version: '' };
  const unread = (count: number) =>
    text(count, { width: 0, height: 0 }).map((page) => ({ ...page, blocks: [] }));
  const grow = async (source: FakePageSource, count: number) => {
    source.count = count;
    source.changed(count - 1);
    flushSync();
    await settle();
  };

  it.each([false, true])(
    'shows its last page when more were read elsewhere, and keeps what was read (strip: %s)',
    async (strip) => {
      updateSetting('continuousScroll', strip);
      const source = new FakePageSource(5);
      const { container } = await open({
        source,
        pages: unread(5),
        at: 20,
        view: 'single',
        volume: scans
      });
      expect(states(container)).toContainEqual([4, 'loading']);
      expect(container.textContent).toContain('5 / 5');
      expect(get(volumes)[UUID].progress).toBe(20);

      await grow(source, 40);
      await vi.waitFor(() => expect(container.textContent).toContain('20 / 40'));
      if (!strip) expect(states(container)).toEqual([[19, 'loading']]);
      expect(get(volumes)[UUID]).toMatchObject({ progress: 20, completed: false });
    }
  );

  it.each([false, true])('is not finished when it grows (strip: %s)', async (strip) => {
    const { source } = await open({
      source: new FakePageSource(5, Array(5).fill(SIZE)),
      pages: unread(5),
      at: 1,
      view: 'single',
      volume: scans
    });
    source.arrive(4);
    await press('End');
    expect(get(volumes)[UUID]).toMatchObject({ progress: 5, completed: true });
    if (strip) updateSetting('continuousScroll', true);
    await settle();
    await grow(source, 40);
    await vi.waitFor(() => expect(get(volumes)[UUID].completed).toBe(false));
    expect(get(volumes)[UUID].progress).toBe(5);
  });

  it('does not go on asking for a re-read of what turns out to have grown', async () => {
    sessionStorage.clear();
    const finished = {
      progress: 5,
      completed: true,
      completedAt: '2026-01-01T00:00:00.000Z',
      lastProgressUpdate: '2026-01-01T00:00:00.000Z',
      finishedPages: 5
    };
    volumesWithTrash.set({ [UUID]: new Progress(finished) });
    const { source } = await open({
      source: new FakePageSource(5, Array(5).fill(SIZE)),
      pages: unread(5),
      at: 5,
      view: 'single',
      volume: scans,
      series: [scans]
    });
    await vi.waitFor(() => expect(screen.getByText('Start a re-read?')).toBeTruthy());
    const dialog = screen.getByText('Start a re-read?').closest('dialog')!;
    await grow(source, 40);
    expect(get(volumes)[UUID].completed).toBe(false);
    // A browser tells that it has opened a task later: it can be closed again by then.
    dialog.dispatchEvent(Object.assign(new Event('toggle'), { newState: 'open' }));
    await settle();
    await vi.waitFor(() => expect(screen.queryByText('Start a re-read?')).toBeNull());
  });

  it('does not ask for a re-read of what had grown before it was opened', async () => {
    sessionStorage.clear();
    const at = '2026-01-01T00:00:00.000Z';
    const finished = { completed: true, completedAt: at, lastProgressUpdate: at, finishedPages: 5 };
    volumesWithTrash.set({ [UUID]: new Progress({ progress: 5, ...finished }) });
    await open({
      source: new FakePageSource(8, Array(8).fill(SIZE)),
      pages: unread(8),
      at: null,
      view: 'single',
      volume: scans,
      series: [scans]
    });
    expect(get(volumes)[UUID].completed).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText('Start a re-read?')).toBeNull();
  });

  it('is finished at the end of what is there so far, until there is more', async () => {
    const { source } = await open({
      source: new FakePageSource(5, Array(5).fill(SIZE)),
      pages: unread(5),
      at: 12,
      view: 'single',
      volume: scans
    });
    await press('PageUp');
    expect(get(volumes)[UUID]).toMatchObject({ progress: 4, completed: true, finishedPages: 5 });
    await grow(source, 40);
    expect(get(volumes)[UUID]).toMatchObject({ progress: 4, completed: false });
  });
});

describe('Reader: an install that ends while its volume is read', () => {
  const files = Object.fromEntries(
    Array.from({ length: 6 }, (_, i) => `${i + 1}.jpg`).map((name) => [
      name,
      new File(['x'], name, { type: 'image/jpeg' })
    ])
  );
  const local = {
    streamed: false,
    count: 6,
    peek: (index: number) => files[`${index + 1}.jpg`],
    state: (index: number) => ({ kind: 'ready', file: files[`${index + 1}.jpg`] }),
    size: () => SIZE,
    load: async (index: number) => files[`${index + 1}.jpg`],
    setView() {},
    retry() {},
    subscribe: () => () => {},
    dispose() {}
  };
  const install = () => {
    h.source = local;
    h.volume.set(row(UUID));
    h.data.set({ volume_uuid: UUID, pages: text(6), files });
    flushSync();
  };

  it.each(['vertical', 'horizontal'] as const)(
    '%s: the pages change where the strip keeps its place, once it rests',
    async (mode) => {
      updateSetting('continuousScroll', true);
      updateSetting('scrollMode', mode);
      const { container, source } = await open({ at: 3 });
      await vi.waitFor(() => expect(source.views.length).toBeGreaterThan(0));
      const loading: number[] = [];
      vi.mocked(keepInPlace).mockImplementation((_container, _page, _start, change) => {
        loading.push(states(container).length);
        change();
        loading.push(states(container).length);
        return { x: 0, y: 0 };
      });
      install();
      await vi.waitFor(() => expect(source.disposed).toBe(1));
      expect(loading.at(-2)).toBeGreaterThan(0);
      expect(loading.at(-1)).toBe(0);
      await vi.waitFor(() => expect(container.innerHTML).toContain('blob:3.jpg'));
      expect(get(volumes)[UUID].progress).toBe(3);
    }
  );

  it('gives a page nobody has measured its size only where the strip keeps its place', async () => {
    updateSetting('continuousScroll', true);
    updateSetting('scrollMode', 'horizontal');
    const unmeasured = text(6, { width: 0, height: 0 }).map((page) => ({ ...page, blocks: [] }));
    const { container } = await open({
      at: 3,
      source: new FakePageSource(6, [...Array(5).fill(SIZE), undefined]),
      pages: unmeasured,
      volume: row(UUID, { metadata_only: true, stream, mokuro_version: '' })
    });
    const widths = () =>
      [...container.querySelectorAll<HTMLElement>('.flex-shrink-0.overflow-hidden')].map(
        (el) => el.style.width
      );
    const seen: string[][] = [];
    vi.mocked(keepInPlace).mockImplementation((_container, _page, _start, change) => {
      seen.push(widths());
      change();
      seen.push(widths());
      return { x: 0, y: 0 };
    });
    const before = widths();
    expect(new Set(before).size).toBe(1);
    h.source = local;
    h.volume.set(row(UUID, { mokuro_version: '' }));
    const pages = text(6).map((page, i) => ({
      ...page,
      img_width: i === 5 ? 2400 : 800,
      blocks: []
    }));
    h.data.set({ volume_uuid: UUID, pages, files });
    flushSync();
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
    expect(seen.at(-2)).toEqual(before);
    expect(new Set(seen.at(-1)).size).toBe(2);
  });

  it('changes at once in paged mode, and when another volume is opened meanwhile', async () => {
    const paged = await open({ at: 3 });
    install();
    expect(paged.source.disposed).toBe(1);
    expect(states(paged.container)).toEqual([]);
    await vi.waitFor(() => expect(paged.container.innerHTML).toContain('blob:3.jpg'));
  });
});

describe('Reader: a page that never appeared was not read', () => {
  beforeEach(() => {
    liveView.set(null);
    endedView.set(null);
  });

  it('opens a view only when every page on screen is here', async () => {
    const { source } = await open();
    expect(get(liveView)).toBeNull();
    source.arrive(0);
    flushSync();
    expect(get(liveView)).toBeNull();
    source.arrive(1);
    flushSync();
    expect(get(liveView)?.view).toMatchObject({ volume: UUID, first_page: 1, last_page: 2 });
  });

  it.each([
    { kind: 'missing' },
    { kind: 'failed', reason: 'server' },
    { kind: 'waiting', reason: 'unreachable' }
  ] as const)('has none on a page that is $kind, and ends the one before', async (state) => {
    const { source } = await open();
    source.arrive(0);
    source.arrive(1);
    source.set(2, state);
    source.arrive(3);
    flushSync();
    expect(get(liveView)).not.toBeNull();
    await turnTo(3);
    expect(get(liveView)).toBeNull();
    expect(get(endedView)?.volume).toBe(UUID);
  });

  it('leaves a paused timer paused when a page arrives, and resumes it with a turn', async () => {
    const { source } = await open();
    readingPaused.set(true);
    source.arrive(0);
    source.arrive(1);
    flushSync();
    expect(get(readingPaused)).toBe(true);
    await turnTo(3);
    expect(get(readingPaused)).toBe(false);
  });

  it('still saves the position', async () => {
    await open();
    await fireEvent.keyDown(window, { key: 'PageDown', code: 'PageDown' });
    await settle();
    expect(get(volumes)[UUID].progress).toBe(3);
    expect(get(liveView)).toBeNull();
  });
});

/**
 * The rule of `docs/agents/streaming.md`: a streamed volume is finished as an installed
 * one is, by its place alone, on the last page or the one before it. Six pages.
 */
describe('when a streamed volume is finished', () => {
  /** `pair`, `stack`: the horizontal and the vertical strip where two pages fit on the screen. */
  const MODES = ['single', 'spread', 'vertical', 'stack', 'horizontal', 'pair'] as const;
  type Mode = (typeof MODES)[number];
  const isStrip = (mode: Mode) => mode !== 'single' && mode !== 'spread';
  const isVertical = (mode: Mode) => mode === 'vertical' || mode === 'stack';
  const showsTwo = (mode: Mode) => mode === 'pair' || mode === 'stack';
  const record = () => get(volumes)[UUID];

  /**
   * jsdom lays nothing out: how long each page is along the strip, of the screen, and how
   * far the end of the last one is past that of the screen. Null: `mode` at the page read.
   */
  let strip: { mode: Mode; lies: { page: number | number[]; past: number } | null };
  const [WIDTH, HEIGHT] = [1024, 768];
  function lieAt(mode: Mode, page: number) {
    // Two pages fill the screen, one does in `vertical`.
    const long = mode === 'vertical' ? 1 : 0.5;
    const middle = page + (showsTwo(mode) && page < 6 ? 0.5 : 0);
    return { page: long, past: (6 - middle + 0.5) * long - 0.5 };
  }
  function rectOf(this: Element): DOMRect {
    if (this.matches('.scrollbar-hide')) return new DOMRect(0, 0, WIDTH, HEIGHT);
    const pages = [...(this.parentElement?.children ?? [])].filter((el) =>
      el.matches('.scrollbar-hide > div > div > .relative')
    );
    const index = pages.indexOf(this);
    if (index < 0) return new DOMRect();
    const { page, past } = strip.lies ?? lieAt(strip.mode, record().progress || 1);
    const long = pages.map((_, i) => (typeof page === 'number' ? page : (page[i] ?? page[0])));
    // From the end of the screen, where 1 is all of it: `to` of this page.
    const to = past - long.slice(index + 1).reduce((sum, size) => sum + size, 0);
    return isVertical(strip.mode)
      ? new DOMRect(0, HEIGHT * (1 + to - long[index]), WIDTH, HEIGHT * long[index])
      : new DOMRect(-WIDTH * to, 0, WIDTH * long[index], HEIGHT);
  }
  beforeEach(() => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(rectOf);
  });

  /** How its pages are: not one here, all here, or installed. */
  const KINDS = ['no page here', 'every page here', 'installed'] as const;
  type Kind = (typeof KINDS)[number];
  async function start(mode: Mode, kind: Kind, at: number, lies: typeof strip.lies = null) {
    strip = { mode, lies };
    updateSetting('continuousScroll', isStrip(mode));
    if (isStrip(mode)) updateSetting('scrollMode', isVertical(mode) ? 'vertical' : 'horizontal');
    const source = new FakePageSource(6, Array(6).fill(SIZE));
    const view = mode === 'spread' ? 'dual' : 'single';
    if (kind !== 'installed') {
      const opened = await open({ source, at, view });
      await placed();
      if (kind === 'every page here') for (let i = 0; i < 6; i++) source.arrive(i);
      flushSync();
      await settle();
      return opened;
    }
    const files = Object.fromEntries(text(6).map((_, i) => [`${i}.jpg`, new File([], `${i}.jpg`)]));
    h.source = Object.assign(source, { streamed: false });
    updateSetting('singlePageView', view);
    updateProgress(UUID, at);
    nav.toReader('s', UUID);
    h.volume.set(row(UUID));
    h.series.set([row(UUID)]);
    h.data.set({ volume_uuid: UUID, pages: text(6), files });
    const props = { volumeSettings: { rightToLeft: true, hasCover: false } };
    const opened = { ...render(Reader, { props }), source };
    await placed();
    return opened;
  }
  /** A strip places itself a frame after it opened. */
  async function placed() {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await settle();
  }
  const HANDS = {
    wheel: () => new WheelEvent('wheel', { deltaY: 9, bubbles: true }),
    // A browser that scrolls by itself, as from a text box, tells of nothing else.
    touch: () => new Event('touchmove', { bubbles: true })
  };
  /** Scrolls a strip there, by hand or not (null), and until it rests. */
  async function scrollTo(lies: typeof strip.lies, by: keyof typeof HANDS | null = 'wheel') {
    strip.lies = lies;
    const element = document.querySelector<HTMLElement>('.scrollbar-hide')!;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    if (by) element.querySelector('.relative')!.dispatchEvent(HANDS[by]());
    element.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(150);
    vi.useRealTimers();
    flushSync();
    await settle();
  }
  async function turn(mode: Mode, to: number) {
    if (isStrip(mode)) {
      await scrollTo(lieAt(mode, to));
      strip.lies = null;
    } else {
      while (record().progress < to) await press('PageDown');
      while (record().progress > to) await press('PageUp');
    }
    expect(record().progress).toBe(to);
  }
  /** The strips' own settling event of the opening, which is no reading. */
  const opened = (mode: Mode) => (isStrip(mode) ? scrollTo(strip.lies, null) : settle());

  describe.each(MODES)('%s', (mode) => {
    // A spread shows 5 and 6 at once, and turns from 3 to them.
    const before = mode === 'spread' ? 3 : 4;

    it.each(KINDS)('by coming to the last page but one; %s', async (kind) => {
      await start(mode, kind, before);
      await opened(mode);
      expect(record()).toMatchObject({ progress: before, completed: false });
      await turn(mode, 5);
      expect(record()).toMatchObject({ completed: true, completedAt: expect.any(String) });
      expect(record().finishedPages).toBeUndefined();
    });

    it.each(KINDS)('it stays so between the last two, and not further back; %s', async (kind) => {
      await start(mode, kind, before);
      await opened(mode);
      if (mode !== 'spread') await turn(mode, 6);
      await turn(mode, 5);
      expect(record().completed).toBe(true);
      await turn(mode, before);
      expect(record().completed).toBe(false);
    });

    it.each([5, 6])(
      'opened and left at %i: the place says it, and nothing is stored',
      async (at) => {
        await start(mode, 'no page here', at);
        const stored = record();
        await opened(mode);
        cleanup();
        expect(record()).toEqual(stored);
        expect(isVolumeFinished(streamed, stored)).toBe(true);
      }
    );

    it('a page or a size that comes late moves nothing and finishes nothing', async () => {
      // In a strip five pages are on screen, the last one too, and 4 is in the middle.
      const lies = isStrip(mode) ? { page: 0.2, past: 0 } : null;
      const { source } = await start(mode, 'no page here', before, lies);
      await opened(mode);
      const stored = record();
      for (let i = 0; i < 6; i++) source.arrive(i, { width: 600 + i, height: 900 });
      flushSync();
      await opened(mode);
      expect(record()).toEqual(stored);
      expect(stored).toMatchObject({ progress: before, completed: false });
    });

    it('what was read further than its folder goes keeps its place', async () => {
      await start(mode, 'every page here', 12);
      const left = vi.spyOn(nav, 'toSeries').mockImplementation(() => cleanup());
      if (isStrip(mode)) await press('End');
      await press(isStrip(mode) && !isVertical(mode) ? 'ArrowLeft' : 'PageDown');
      expect(left).toHaveBeenCalled();
      left.mockRestore();
      expect(record()).toMatchObject({ progress: 12, completed: false });
    });
  });

  it('nor does the strip turn it back: a tall last page leaves the one before in the middle', async () => {
    // Opened at the top of the last page, which goes on for two more screens.
    const top = { page: [0.4, 0.4, 0.4, 0.4, 0.4, 3], past: 2 };
    await start('vertical', 'no page here', 12, top);
    const stored = record();
    await opened('vertical');
    expect(record()).toEqual(stored);
    // On through that page, and then back to a page before the last two.
    await scrollTo({ ...top, past: 0 });
    expect(record()).toEqual(stored);
    await scrollTo({ ...top, past: 3.2 });
    expect(record()).toMatchObject({ progress: 4, completed: false });
  });

  describe('a strip moved sideways by hand to the end of its last page', () => {
    // Of the screen: how long the pages are, and where the reader began.
    const SHAPES: [what: string, pages: number | number[], place: number][] = [
      ['a last page like the others', 1.5, 6],
      ['a last page wider than two screens', [1.5, 1.5, 1.5, 1.5, 1.5, 3], 6],
      ['every page wider than two screens', 2.5, 6],
      ['a last page that is short', [0.32, 0.32, 0.32, 0.32, 0.32, 0.14], 5],
      ['three pages on screen', 0.33, 5],
      ['five on screen', 0.2, 5],
      ['spreads', 0.5, 5]
    ];
    it.each(SHAPES)('%s', async (_what, page, place) => {
      await start('horizontal', 'no page here', 2);
      await opened('horizontal');
      await scrollTo({ page, past: 0 });
      expect(record()).toMatchObject({ progress: place, completed: true });
      // And on to where the strip itself ends, the last page in the middle.
      await scrollTo({ page, past: -0.5 });
      expect(record()).toMatchObject({ progress: 6, completed: true });
    });

    it.each(SHAPES)('%s; by touch, scrolled by the browser itself', async (_what, page, place) => {
      await start('horizontal', 'no page here', 2);
      await opened('horizontal');
      await scrollTo({ page, past: 0 }, 'touch');
      expect(record()).toMatchObject({ progress: place, completed: true });
    });

    it('by a touch that began on the button over the strip', async () => {
      const { container } = await start('horizontal', 'no page here', 2);
      await opened('horizontal');
      const button = container.querySelector('.fixed.end-3 button')!;
      expect(button.closest('.inset-0')).toBeNull();
      button.dispatchEvent(HANDS.touch());
      await scrollTo({ page: 0.2, past: 0 }, null);
      expect(record()).toMatchObject({ progress: 5, completed: true });
    });

    it('thrown past it, zoomed in, with no page left on screen', async () => {
      await start('horizontal', 'no page here', 2);
      await opened('horizontal');
      await scrollTo({ page: 3, past: -1.2 });
      expect(record()).toMatchObject({ progress: 6, completed: true });
    });

    it('nor is it a move by hand when the window turns after a touch that moved nothing', async () => {
      const lies = { page: 0.2, past: 0 };
      await start('horizontal', 'no page here', 4, lies);
      await opened('horizontal');
      document.querySelector('.scrollbar-hide')!.dispatchEvent(HANDS.touch());
      window.dispatchEvent(new Event('resize'));
      await settle();
      await scrollTo(lies, null);
      expect(record()).toMatchObject({ progress: 4, completed: false });
    });

    it('nor is it the end before that edge is on screen', async () => {
      await start('horizontal', 'no page here', 2);
      await opened('horizontal');
      await scrollTo({ page: 0.2, past: 0.1 });
      expect(record()).toMatchObject({ progress: 4, completed: false });
    });

    it('is where the reader is, although a key was pressed before', async () => {
      await start('horizontal', 'no page here', 2);
      await scrollTo({ page: 1.5, past: 0 });
      expect(record().progress).toBe(6);
    });

    it('an installed volume is where it always was', async () => {
      await start('horizontal', 'installed', 2);
      await opened('horizontal');
      await scrollTo({ page: 2.5, past: 0 });
      expect(record().progress).toBe(2);
      await scrollTo({ page: 0.2, past: 0 });
      expect(record().progress).toBe(4);
      await scrollTo({ page: 0.2, past: 0 }, 'touch');
      expect(record().progress).toBe(4);
    });
  });
});

describe('Reader: an edge never downloads', () => {
  const end = async (next: VolumeMetadata) => {
    await open({ at: 6, series: [streamed, next] });
    await fireEvent.keyDown(window, { key: 'PageDown', code: 'PageDown' });
    await settle();
    expect(h.queueVolume).not.toHaveBeenCalled();
    return get(currentView);
  };

  it('goes to the series page before a volume that has to be downloaded', async () => {
    expect(await end(row('next', { metadata_only: true }))).toEqual({
      type: 'series',
      seriesId: 's'
    });
  });

  it('opens the next volume when it streams or is installed', async () => {
    const reader = { type: 'reader', seriesId: 's', volumeId: 'next' };
    expect(await end(row('next', { metadata_only: true, stream }))).toEqual(reader);
    cleanup();
    expect(await end(row('next'))).toEqual(reader);
  });
});

describe('Reader on a streamed volume, continuous', () => {
  beforeEach(() => updateSetting('continuousScroll', true));

  it.each(['vertical', 'horizontal'] as const)(
    '%s: shows the pages near the one read, and asks for them nearest first',
    async (mode) => {
      updateSetting('scrollMode', mode);
      const { container, source } = await open({ at: 3 });
      expect(states(container)).toEqual([0, 1, 2, 3, 4].map((index) => [index, 'loading']));
      expect(source.views.at(-1)).toEqual({ visible: [2, 1, 3, 0, 4], direction: 1 });
      expect(source.loads).toBe(0);

      source.arrive(2);
      flushSync();
      await settle();
      expect(states(container).map(([index]) => index)).toEqual([0, 1, 3, 4]);
      expect(container.innerHTML).toContain('blob:3.jpg');
      expect(get(volumes)[UUID].progress).toBe(3);
    }
  );
});

describe('Reader without pages', () => {
  const reader = (opened: boolean) =>
    render(Reader, {
      props: { volumeSettings: { rightToLeft: true, hasCover: false }, opened }
    });

  it('waits for the row and the text of a volume the route has opened', async () => {
    updateProgress(UUID, 1);
    const { container } = reader(true);
    await settle();
    expect(container.textContent).not.toContain('not found');
    h.volume.set(streamed);
    flushSync();
    await settle();
    expect(container.textContent).not.toContain('not on this device');
  });

  it('says that an upload has only begun, and shows its pages when they come', async () => {
    const source = new FakePageSource(0);
    const { container } = await open({ source, pages: [] });
    expect(screen.getByText('This volume has no pages yet')).toBeTruthy();
    source.count = 1;
    source.arrive(0, SIZE);
    flushSync();
    await settle();
    expect(container.innerHTML).toContain('blob:1.jpg');
  });

  it('names the account of a volume that streams from another one', async () => {
    h.provider = { type: 'webdav', scope: 'webdav:b' };
    h.volume.set(streamed);
    const { container } = reader(false);
    await settle();
    expect(container.textContent).toContain('This volume streams from another account.');
    expect(container.textContent).toContain('Sign in to that WebDAV account to read it.');
  });

  it('keeps what it says about an archive', async () => {
    h.volume.set(row(UUID, { metadata_only: true }));
    const { container } = reader(false);
    await settle();
    expect(container.textContent).toContain('This volume is not on this device');
    expect(container.textContent).toContain('Download it again from the series page to read it.');
  });
});
