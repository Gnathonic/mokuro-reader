import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync } from 'svelte';
import { LocalPageSource } from '#lib/reader/pages/local-source.js';
import type { Page } from '#lib/types/index.js';
import { FakePageSource } from '../__fixtures__/fake-page-source';
import { PageSourceView, type StripPlace } from '../page-source-view.svelte';

const page = (width = 0, height = 0, text = ''): Page => ({
  version: '',
  img_path: '',
  img_width: width,
  img_height: height,
  blocks: text ? [{ box: [0, 0, 1, 1], vertical: true, font_size: 1, lines: [text] }] : []
});
const sizes = (pages: Page[]) => pages.map((p) => [p.img_width, p.img_height]);

/** Counts how often something that reads the view runs. */
function follow<T>(read: () => T) {
  const seen: T[] = [];
  const stop = $effect.root(() => {
    $effect(() => {
      seen.push(read());
    });
  });
  flushSync();
  return { seen, stop };
}

describe('PageSourceView', () => {
  let frames: (() => void)[] = [];
  const frame = () => {
    const due = frames;
    frames = [];
    due.forEach((run) => run());
    flushSync();
  };
  beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (run: () => void) => frames.push(run));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => (frames[id - 1] = () => {}));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('hands an installed volume its own pages, whatever their sizes', () => {
    const file = new File(['x'], '1.jpg');
    const text = [{ ...page(0, 0), img_path: '1.jpg' }];
    const view = new PageSourceView(new LocalPageSource({ '1.jpg': file }, text));
    expect(view.layout(text).pages).toBe(text);
    expect(view.layout(text).measured).toBe(text);
    expect(view.file(0)).toBe(file);
  });

  it('tells whoever reads a page that it arrived, failed or waits', () => {
    const source = new FakePageSource(3);
    const view = new PageSourceView(source, 'webdav');
    const { seen, stop } = follow(() => [view.file(1)?.name, view.state(1).kind]);
    source.set(1, { kind: 'waiting', reason: 'unreachable' });
    flushSync();
    source.arrive(1);
    flushSync();
    expect(seen).toEqual([
      [undefined, 'loading'],
      [undefined, 'waiting'],
      ['2.jpg', 'ready']
    ]);
    stop();
  });

  it('keeps an unknown size unknown, and lays the page out with the usual one', () => {
    const source = new FakePageSource(3);
    const view = new PageSourceView(source);
    const text = [page(), page(), page()];
    expect(sizes(view.layout(text).measured)).toEqual(Array(3).fill([0, 0]));
    expect(sizes(view.layout(text).pages)).toEqual(Array(3).fill([1000, 1400]));

    source.arrive(0, { width: 800, height: 1200 });
    source.arrive(1, { width: 1600, height: 1200 });
    source.arrive(2, { width: 900, height: 1300 });
    expect(sizes(view.layout(text).measured)).toEqual([
      [800, 1200],
      [1600, 1200],
      [900, 1300]
    ]);
  });

  it('guesses the median of what is known', () => {
    const known = [800, 1600, 820].map((width) => ({ width, height: 1200 }));
    const view = new PageSourceView(new FakePageSource(4, known));
    expect(sizes(view.layout([]).pages)[3]).toEqual([820, 1200]);
  });

  it('has as many pages as the source, which can get more', () => {
    const source = new FakePageSource(2);
    const view = new PageSourceView(source);
    const { seen, stop } = follow(() => view.layout([page(), page()]).pages.length);
    source.count = 4;
    source.changed(2);
    flushSync();
    expect(seen).toEqual([2, 4]);
    stop();
  });

  it('leaves a page with text the size its boxes are placed in', () => {
    const view = new PageSourceView(
      new FakePageSource(2, Array(2).fill({ width: 50, height: 70 }))
    );
    const text = [page(800, 1200, 'a'), page(800, 1200)];
    const { pages } = view.layout(text);
    expect(pages[0]).toBe(text[0]);
    expect(sizes(pages)[1]).toEqual([50, 70]);
  });

  describe('in a strip', () => {
    const size = { width: 800, height: 1200 };
    let moving = false;
    const keep = vi.fn((change: () => void) => change());
    const place: StripPlace = { isMoving: () => moving, keep };
    beforeEach(() => {
      moving = false;
      keep.mockClear();
    });

    it('takes all sizes of a frame at once, and lets the strip keep its place', () => {
      const source = new FakePageSource(3);
      const view = new PageSourceView(source);
      view.setPlace(place);
      const { seen, stop } = follow(() => sizes(view.layout([]).measured).map(([w]) => w));
      source.arrive(0, size);
      source.arrive(1, size);
      flushSync();
      expect(view.file(0)).toBeDefined();
      expect(seen).toEqual([[0, 0, 0]]);
      expect(frames).toHaveLength(1);
      frame();
      expect(seen).toEqual([
        [0, 0, 0],
        [800, 800, 0]
      ]);
      expect(keep).toHaveBeenCalledOnce();
      stop();
    });

    it('waits while the strip moves', () => {
      const source = new FakePageSource(1);
      const view = new PageSourceView(source);
      view.setPlace(place);
      moving = true;
      source.arrive(0, size);
      frame();
      frame();
      expect(sizes(view.layout([]).measured)).toEqual([[0, 0]]);
      expect(keep).not.toHaveBeenCalled();
      moving = false;
      frame();
      expect(sizes(view.layout([]).measured)).toEqual([[800, 1200]]);
      expect(frames).toHaveLength(0);
    });

    it('does nothing for a page whose size was known', () => {
      const source = new FakePageSource(1, [size]);
      const view = new PageSourceView(source);
      view.setPlace(place);
      source.arrive(0, size);
      expect(frames).toHaveLength(0);
    });

    it('takes them when the strip is gone, and nothing after the volume closed', () => {
      const source = new FakePageSource(2);
      const view = new PageSourceView(source);
      view.setPlace(place);
      source.arrive(0, size);
      view.setPlace(null);
      frame();
      expect(sizes(view.layout([]).measured)[0]).toEqual([800, 1200]);
      expect(keep).not.toHaveBeenCalled();

      view.setPlace(place);
      source.arrive(1, size);
      view.dispose();
      frame();
      expect(sizes(view.layout([]).measured)[1]).toEqual([0, 0]);
      expect(source.disposed).toBe(1);
      expect(source.listeners).toBe(0);
    });
  });
});
