import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { flushSync, tick } from 'svelte';
import { get, writable } from 'svelte/store';
import { keepInPlace } from '#lib/reader/page-window.js';
import { _resetReadElsewhereForTests } from '#lib/positions/read-elsewhere.js';
import {
  askingForOpen,
  noteReaderClosed,
  noteReaderOpened,
  type AskedFile
} from '#lib/positions/reader-open.js';
import type { PageSource } from '#lib/reader/pages/types.js';
import { endedView, liveView, readingPaused } from '#lib/reading-history/live-view.js';
import {
  updateProgress,
  updateSetting,
  updateVolumeSetting,
  volumes
} from '#lib/settings/index.js';
import {
  adoptPosition,
  clearVolumes,
  jumpToPosition,
  registerCompletionListener,
  VolumeData as Progress,
  volumesWithTrash
} from '#lib/settings/volume-data.js';
import type { Page, VolumeData, VolumeMetadata } from '#lib/types/index.js';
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
    askWhetherFinished: vi.fn(async () => {}),
    provider: null as null | { type: string; scope: string }
  };
});

vi.mock('dexie', () => ({
  liveQuery: () => ({ subscribe: () => ({ unsubscribe() {} }) })
}));
vi.mock('#lib/catalog/index.js', () => ({
  currentSeries: h.series,
  currentVolume: h.volume,
  currentVolumeData: h.data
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
vi.mock('#lib/positions/positions-sync.js', () => ({ askWhetherFinished: h.askWhetherFinished }));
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
  h.askWhetherFinished.mockClear();
  h.provider = null;
  clearVolumes();
  _resetReadElsewhereForTests();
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
    await grow(source, 40);
    expect(get(volumes)[UUID].completed).toBe(false);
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

  it('is not finished by turning back into what is left of it', async () => {
    const { source } = await open({
      source: new FakePageSource(5, Array(5).fill(SIZE)),
      pages: unread(5),
      at: 12,
      view: 'single',
      volume: scans
    });
    source.arrive(3);
    source.arrive(4);
    await press('PageUp');
    expect(get(volumes)[UUID]).toMatchObject({ progress: 4, completed: false });
    await press('PageDown');
    expect(get(volumes)[UUID]).toMatchObject({ progress: 5, completed: true });
    // Back from the end: it was read to there.
    await press('PageUp');
    expect(get(volumes)[UUID]).toMatchObject({ progress: 4, completed: true });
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
 * The rule of `docs/agents/streaming.md`: a streamed volume is finished while its place
 * shows its last page and that page is here, or when it is left past the end with that
 * page here. Six pages; what counts is where the reader is and what became of 5 and 6.
 */
describe('when a streamed volume is finished', () => {
  /** `pair`, `stack`: the horizontal and the vertical strip where two pages fit on the screen. */
  const MODES = ['single', 'spread', 'vertical', 'stack', 'horizontal', 'pair'] as const;
  type Mode = (typeof MODES)[number];
  const isStrip = (mode: Mode) => mode !== 'single' && mode !== 'spread';
  const isVertical = (mode: Mode) => mode === 'vertical' || mode === 'stack';
  const showsTwo = (mode: Mode) => mode === 'pair' || mode === 'stack';
  type Is = 'here' | 'missing' | 'failed' | 'loading';
  type Step = 'to 5' | 'to 6' | 'back' | '5 comes' | '6 comes' | 'reopen' | 'leave';
  const YES = [...MODES];
  const NO: Mode[] = [];
  const TWO: Mode[] = ['spread', 'pair', 'stack'];
  /** 5 and 6 at first, what happens, and in which modes that finishes the volume. */
  const TABLE: [five: Is, six: Is, steps: Step[], finishes: Mode[]][] = [
    // At 5 the last page shows only beside it.
    ['here', 'here', ['to 5'], TWO],
    ['here', 'loading', ['to 5'], NO],
    ['here', 'failed', ['to 5'], NO],
    ['here', 'missing', ['to 5'], TWO],
    ['loading', 'here', ['to 5'], TWO],
    ['loading', 'loading', ['to 5', '5 comes'], NO],
    ['loading', 'loading', ['to 5', '6 comes'], TWO],
    ['here', 'loading', ['to 5', 'reopen', '6 comes'], TWO],
    // At 6 every mode does.
    ['here', 'here', ['to 6'], YES],
    ['here', 'missing', ['to 6'], YES],
    ['loading', 'here', ['to 6'], YES],
    ['here', 'failed', ['to 6'], NO],
    ['here', 'loading', ['to 6'], NO],
    ['loading', 'loading', ['to 6', '5 comes'], NO],
    ['here', 'loading', ['to 6', '6 comes'], YES],
    ['here', 'failed', ['to 6', '6 comes'], YES],
    // It came only when the reader was away from it.
    ['here', 'loading', ['to 6', 'back', '6 comes'], NO],
    ['here', 'loading', ['to 6', 'back', '6 comes', 'to 6'], YES],
    // The place was kept, and the page came to it later.
    ['here', 'loading', ['to 6', 'reopen'], NO],
    ['here', 'loading', ['to 6', 'reopen', '6 comes'], YES],
    ['here', 'loading', ['to 6', 'reopen', '6 comes', 'leave'], YES],
    // On to the next volume.
    ['here', 'here', ['to 6', 'leave'], YES],
    ['here', 'loading', ['to 6', 'leave'], NO],
    ['here', 'failed', ['to 6', 'leave'], NO],
    ['here', 'loading', ['to 6', 'leave', 'reopen', '6 comes'], YES]
  ];
  const record = () => get(volumes)[UUID];

  async function start(mode: Mode, source: FakePageSource, at: number | null, more: Open = {}) {
    updateSetting('continuousScroll', isStrip(mode));
    if (isStrip(mode)) updateSetting('scrollMode', isVertical(mode) ? 'vertical' : 'horizontal');
    await open({ source, at, view: mode === 'spread' ? 'dual' : 'single', ...more });
  }
  /** Scrolls a strip to `page`, and until it rests; jsdom lays nothing out, so here is where all is. */
  async function lookAt(mode: Mode, page: number) {
    const [across, along] = [1024, 768];
    const strip = document.querySelector<HTMLElement>('.scrollbar-hide')!;
    strip.getBoundingClientRect = () => new DOMRect(0, 0, across, along);
    const middle = page - 1 + (showsTwo(mode) && page < 6 ? 0.5 : 0);
    // Two pages fill the screen, one does in `vertical`.
    const tall = mode === 'vertical' ? along : along / 2;
    [...strip.querySelectorAll<HTMLElement>(':scope > div > div > .relative')].forEach((el, i) => {
      const from = (i - middle) * (isVertical(mode) ? tall : across / 2);
      el.getBoundingClientRect = () =>
        isVertical(mode)
          ? new DOMRect(0, (along - tall) / 2 + from, across, tall)
          : new DOMRect(across / 4 + from, 0, across / 2, along);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // The first rest can be that of a key or of the opening, which says itself where it went.
    for (let i = 0; i < 2; i++) {
      strip.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(150);
    }
    vi.useRealTimers();
    flushSync();
    await settle();
    expect(record().progress).toBe(page);
  }
  /** `go` leaves the volume; the route changes at once, so by then it is finished or is not. */
  async function leaving(go: () => Promise<unknown>) {
    let finished: boolean | undefined;
    const left = vi.spyOn(nav, 'toSeries').mockImplementation(() => {
      finished = record().completed;
      cleanup();
    });
    await go();
    left.mockRestore();
    expect(finished).toBe(record().completed);
  }
  /** Past the end: a strip goes there from its last page, and jsdom scrolls none. */
  async function leave(mode: Mode) {
    if (isStrip(mode)) await press('End');
    await leaving(() => press(isStrip(mode) && !isVertical(mode) ? 'ArrowLeft' : 'PageDown'));
  }
  async function change(source: FakePageSource, index: number, is: Is) {
    if (is === 'here') source.arrive(index);
    else if (is === 'failed') source.set(index, { kind: 'failed', reason: 'server' });
    else source.set(index, { kind: is });
    flushSync();
    await settle();
  }

  for (const mode of MODES) {
    it.each(TABLE)(`${mode}: 5 %s, 6 %s: %j`, async (five, six, steps, finishes) => {
      const source = () => new FakePageSource(6, Array(6).fill(SIZE));
      let shown = source();
      const now: Record<number, Is> = { 4: five, 5: six };
      const fill = async () => {
        for (const index of [4, 5]) await change(shown, index, now[index]);
      };
      await fill();
      await start(mode, shown, mode === 'spread' ? 3 : 4);
      for (const step of steps) {
        if (step === 'to 5' || step === 'to 6') {
          const to = Number(step.slice(3));
          if (isStrip(mode)) await lookAt(mode, to);
          else while (record().progress < to) await press('PageDown');
          expect(record().progress).toBe(to);
        } else if (step === 'back') {
          if (isStrip(mode)) await lookAt(mode, showsTwo(mode) ? 4 : 5);
          else await press('PageUp');
          expect(record().progress).toBeLessThan(6);
        } else if (step === 'leave') await leave(mode);
        else if (step === 'reopen') {
          cleanup();
          shown = source();
          await start(mode, shown, null);
          if (showsTwo(mode)) await lookAt(mode, record().progress);
          await fill();
        } else {
          now[Number(step[0]) - 1] = 'here';
          await change(shown, Number(step[0]) - 1, 'here');
        }
      }
      expect(record().completed).toBe(finishes.includes(mode));
    });

    it(`${mode}: a volume of one page is finished when it is left`, async () => {
      const source = new FakePageSource(1, [SIZE]);
      source.arrive(0);
      await start(mode, source, 0, { pages: text(1) });
      expect(record().completed).toBe(false);
      await leave(mode);
      expect(record()).toMatchObject({ progress: 1, completed: true });
    });

    it(`${mode}: what was read further than its folder goes keeps its place`, async () => {
      const source = new FakePageSource(6, Array(6).fill(SIZE));
      source.arrive(5);
      await start(mode, source, 12);
      expect(record()).toMatchObject({ progress: 12, completed: false });
      await leave(mode);
      expect(record()).toMatchObject({ progress: 12, completed: false });
    });

    it(`${mode}: an install that brings the last page finishes it too`, async () => {
      await start(mode, new FakePageSource(6, Array(6).fill(SIZE)), 6);
      expect(record().completed).toBe(false);
      h.source = Object.assign(new FakePageSource(6), { streamed: false });
      h.volume.set(row(UUID));
      const files = Object.fromEntries(
        text(6).map((_, i) => [`${i}.jpg`, new File([], `${i}.jpg`)])
      );
      h.data.set({ volume_uuid: UUID, pages: text(6), files });
      await vi.waitFor(() => expect(record().completed).toBe(true));
    });
  }

  const STRIPS = ['vertical', 'stack', 'horizontal', 'pair'] as const;
  it.each(STRIPS)('%s: one page back from the end it stays finished', async (mode) => {
    for (const from of [1, 5]) {
      clearVolumes();
      const source = new FakePageSource(6, Array(6).fill(SIZE));
      source.arrive(4);
      source.arrive(5);
      await start(mode, source, 1);
      for (let page = from; page <= 6; page++) await lookAt(mode, page);
      const { completed, completedAt } = record();
      expect(completed).toBe(true);
      await lookAt(mode, 5);
      cleanup();
      expect(record()).toMatchObject({ progress: 5, completed: true, completedAt });
    }
  });

  it.each(MODES)('%s: shifting the spreads by a page takes no finish away', async (mode) => {
    const source = new FakePageSource(6, Array(6).fill(SIZE));
    source.arrive(5);
    await start(mode, source, 6);
    const { completed, completedAt } = record();
    expect(completed).toBe(true);
    await press('KeyO');
    cleanup();
    expect(record()).toMatchObject({ progress: 5, completed: true, completedAt });
  });

  it.each(STRIPS)('%s: two pages back it was not read to its end after all', async (mode) => {
    const source = new FakePageSource(6, Array(6).fill(SIZE));
    source.arrive(5);
    await start(mode, source, 5);
    await lookAt(mode, 6);
    expect(record().completed).toBe(true);
    await lookAt(mode, 4);
    expect(record().completed).toBe(false);
  });

  it.each(STRIPS)('%s: an installed volume is finished on its last page alone', async (mode) => {
    const source = Object.assign(new FakePageSource(6, Array(6).fill(SIZE)), { streamed: false });
    const files = Object.fromEntries(text(6).map((_, i) => [`${i}.jpg`, new File([], `${i}.jpg`)]));
    h.source = source;
    updateSetting('continuousScroll', true);
    updateSetting('scrollMode', isVertical(mode) ? 'vertical' : 'horizontal');
    updateProgress(UUID, 4);
    nav.toReader('s', UUID);
    h.volume.set(row(UUID));
    h.series.set([row(UUID)]);
    h.data.set({ volume_uuid: UUID, pages: text(6), files });
    render(Reader, { props: { volumeSettings: { rightToLeft: true, hasCover: false } } });
    await settle();
    await lookAt(mode, 5);
    expect(record().completed).toBe(false);
    await lookAt(mode, 6);
    expect(record().completed).toBe(true);
    await lookAt(mode, 5);
    expect(record().completed).toBe(false);
  });

  it.each(['here', 'loading'] as const)(
    'horizontal: a step over the last page, which is %s, is past it',
    async (six) => {
      const source = new FakePageSource(6, Array(6).fill(SIZE));
      await change(source, 5, six);
      await start('horizontal', source, 5);
      await leaving(() => press('PageDown'));
      expect(record()).toMatchObject({ progress: 6, completed: six === 'here' });
    }
  );

  describe('what other devices did is asked, and has not been answered', () => {
    const LEFT = '2026-10-01T00:00:00.000Z';
    let answers: Record<AskedFile, () => void>;
    /** Left at `at` long ago, and opened there again now; `here`: the pages that are. */
    async function reopened(mode: Mode, at = 6, here = [4, 5]) {
      volumesWithTrash.set({
        [UUID]: new Progress({ progress: at, lastProgressUpdate: LEFT })
      });
      noteReaderOpened(UUID);
      answers = { positions: askingForOpen('positions'), progress: askingForOpen('progress') };
      const source = new FakePageSource(6, Array(6).fill(SIZE));
      for (const index of here) source.arrive(index);
      await start(mode, source, null);
      return source;
    }
    const answer = async (...files: AskedFile[]) => {
      for (const file of files.length ? files : (['positions', 'progress'] as const)) {
        answers[file]();
      }
      flushSync();
      await settle();
    };
    afterEach(() => noteReaderClosed(UUID));

    it.each(MODES)('%s: opening alone finishes nothing before it is', async (mode) => {
      await reopened(mode);
      expect(record()).toMatchObject({ completed: false, lastProgressUpdate: LEFT });
      await answer('positions');
      expect(record()).toMatchObject({ completed: false, lastProgressUpdate: LEFT });
      await answer('progress');
      expect(record()).toMatchObject({ progress: 6, completed: true });
    });

    it('asks for the record of a finish itself, once it is all that is missing', async () => {
      const source = await reopened('single', 6, [4]);
      expect(h.askWhetherFinished).not.toHaveBeenCalled();
      await change(source, 5, 'here');
      expect(h.askWhetherFinished).toHaveBeenCalledTimes(1);
      await answer('positions');
      await answer('progress');
      expect(h.askWhetherFinished).toHaveBeenCalledTimes(1);
      // Finished now, and elsewhere in the volume: there is nothing to ask.
      cleanup();
      noteReaderOpened(UUID, Date.now() + 1000);
      await start('single', source, null);
      cleanup();
      await reopened('single', 3, [2, 3, 4, 5]);
      expect(h.askWhetherFinished).toHaveBeenCalledTimes(1);
    });

    describe('and another device has read it to its end', () => {
      const THERE = '2026-10-20T08:00:00.000Z';
      const finished = { progress: 6, completed: true, completedAt: THERE };
      let told = 0;
      let stop: () => void;
      beforeEach(() => {
        told = 0;
        stop = registerCompletionListener(() => told++);
      });
      afterEach(() => stop());

      it.each(MODES)('%s: that is when it was finished, and it is no news', async (mode) => {
        await reopened(mode, 3);
        adoptPosition(UUID, 6, 6, undefined, Date.parse(THERE));
        await answer('positions');
        expect(record()).toMatchObject({ progress: 6, completed: false });
        await answer('progress');
        expect(record()).toMatchObject({ ...finished, lastProgressUpdate: THERE });
        await leave(mode);
        expect(record()).toMatchObject({ ...finished, lastProgressUpdate: THERE });
        expect(told).toBe(0);
      });

      it.each(MODES)('%s: so it is after a Jump there', async (mode) => {
        await reopened(mode, 3);
        await answer();
        jumpToPosition(UUID, 6, 6, undefined, Date.parse(THERE));
        flushSync();
        await settle();
        expect(record()).toMatchObject(finished);
        expect(told).toBe(0);
      });
    });

    it('nor does the page that comes meanwhile', async () => {
      const source = await reopened('single', 6, [4]);
      await change(source, 5, 'here');
      expect(record().completed).toBe(false);
      await answer();
      expect(record().completed).toBe(true);
    });

    it('a newer page elsewhere is where the reader goes, unfinished', async () => {
      await reopened('single');
      const elsewhere = Date.now() - 60_000;
      expect(adoptPosition(UUID, 3, 6, undefined, elsewhere)).toBe(true);
      await answer();
      expect(record()).toMatchObject({
        progress: 3,
        completed: false,
        lastProgressUpdate: new Date(elsewhere).toISOString()
      });
    });

    it('a turn here needs no answer: the reader is this device’s from then on', async () => {
      await reopened('single', 5);
      await press('PageDown');
      expect(record()).toMatchObject({ progress: 6, completed: true });
    });

    it('nor does going on past the end', async () => {
      await reopened('single');
      await leave('single');
      expect(record()).toMatchObject({ progress: 6, completed: true });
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
