import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageDemand, PageWindow, keepInPlace, nearestFirst, seedPageWindow } from './page-window';

type Callback = (entries: Partial<IntersectionObserverEntry>[]) => void;

function stubObserver() {
  const created: { cb: Callback; options: IntersectionObserverInit; observed: Element[] }[] = [];
  class FakeObserver {
    observed: Element[] = [];
    constructor(cb: Callback, options: IntersectionObserverInit) {
      created.push({ cb, options, observed: this.observed });
    }
    observe(el: Element) {
      this.observed.push(el);
    }
    disconnect() {
      this.observed.length = 0;
    }
  }
  vi.stubGlobal('IntersectionObserver', FakeObserver);
  return created;
}

describe('seedPageWindow', () => {
  it('covers the page and its neighbours, clamped to the volume', () => {
    expect([...seedPageWindow(0, 10)]).toEqual([0, 1, 2]);
    expect([...seedPageWindow(5, 10)]).toEqual([3, 4, 5, 6, 7]);
    expect([...seedPageWindow(9, 10)]).toEqual([7, 8, 9]);
  });
});

describe('PageWindow', () => {
  afterEach(() => vi.unstubAllGlobals());

  const els = () => Array.from({ length: 5 }, () => document.createElement('div'));

  it('observes every page against the scroll root with a strip-axis margin', () => {
    const created = stubObserver();
    const root = document.createElement('div');
    const pages = els();
    new PageWindow({ axis: 'y', onChange: () => {} }).attach(root, pages);
    expect(created[0].options.root).toBe(root);
    expect(created[0].options.rootMargin).toBe('200% 0px');
    expect(created[0].observed).toEqual(pages);

    new PageWindow({ axis: 'x', marginViewports: 1, onChange: () => {} }).attach(root, pages);
    expect(created[1].options.rootMargin).toBe('0px 100%');
  });

  it('drops a page at once and adds one after it has stayed near', () => {
    vi.useFakeTimers();
    const created = stubObserver();
    const pages = els();
    const seen: number[][] = [];
    const w = new PageWindow({ axis: 'y', onChange: (s) => seen.push([...s].sort()) }, [0, 1]);
    w.attach(document.createElement('div'), pages);
    created[0].cb([
      { target: pages[0], isIntersecting: false },
      { target: pages[2], isIntersecting: true },
      { target: pages[3], isIntersecting: true }
    ]);
    expect(seen).toEqual([[1]]);
    vi.advanceTimersByTime(100);
    expect(seen.at(-1)).toEqual([1, 2, 3]);
    // nothing changed → no emission
    const count = seen.length;
    created[0].cb([{ target: pages[2], isIntersecting: true }]);
    vi.advanceTimersByTime(100);
    expect(seen).toHaveLength(count);
    vi.useRealTimers();
  });

  it('never mounts a page that only flew past (an animated jump)', () => {
    vi.useFakeTimers();
    const created = stubObserver();
    const pages = els();
    const seen: number[][] = [];
    const w = new PageWindow({ axis: 'y', onChange: (s) => seen.push([...s].sort()) }, [0]);
    w.attach(document.createElement('div'), pages);
    for (const i of [1, 2, 3]) {
      created[0].cb([{ target: pages[i], isIntersecting: true }]);
      vi.advanceTimersByTime(10);
      created[0].cb([{ target: pages[i], isIntersecting: false }]);
    }
    created[0].cb([{ target: pages[4], isIntersecting: true }]);
    vi.advanceTimersByTime(100);
    expect(seen.flat()).not.toContain(1);
    expect(seen.flat()).not.toContain(2);
    expect(seen.flat()).not.toContain(3);
    expect(seen.at(-1)).toEqual([0, 4]);
    w.detach();
    vi.useRealTimers();
  });

  it('mounts every page when there is no IntersectionObserver', () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const seen: number[][] = [];
    new PageWindow({ axis: 'y', onChange: (s) => seen.push([...s]) }).attach(
      document.createElement('div'),
      els()
    );
    expect(seen).toEqual([[0, 1, 2, 3, 4]]);
  });
});

describe('nearestFirst', () => {
  it('orders the near pages by their distance to the page read', () => {
    expect(nearestFirst(new Set([3, 4, 5, 6, 7]), 5)).toEqual([5, 4, 6, 3, 7]);
    expect(nearestFirst(new Set([0, 1, 2]), 0)).toEqual([0, 1, 2]);
    expect(nearestFirst(new Set(), 3)).toEqual([]);
  });
});

describe('PageDemand', () => {
  /** A strip that a test moves by hand, and the views its source was given. */
  function strip(near: number[], heading: number) {
    const state = { near, heading, gliding: false };
    const views: { visible: number[]; direction: 1 | -1 }[] = [];
    const source = { setView: (view: (typeof views)[number]) => void views.push(view) };
    const demand = new PageDemand({
      near: () => state.near,
      heading: () => state.heading,
      isGliding: () => state.gliding
    });
    return { state, views, ask: () => demand.ask(source), demand };
  }

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('asks for the pages near a resting strip, nearest to the page read first', () => {
    const { state, views, ask } = strip([3, 4, 5, 6], 4);
    ask();
    Object.assign(state, { near: [2, 3, 4, 5], heading: 3 });
    ask();
    expect(views).toEqual([
      { visible: [4, 3, 5, 6], direction: 1 },
      { visible: [3, 2, 4, 5], direction: -1 }
    ]);
    vi.advanceTimersByTime(1000);
    expect(views).toHaveLength(2);
  });

  it('asks for the page a jump leads to, and for none that it only passes', () => {
    const { state, views, ask } = strip([0, 1, 2], 0);
    ask();
    Object.assign(state, { near: [], heading: 29, gliding: true });
    ask();
    for (const near of [
      [21, 22],
      [24, 25, 26],
      [27, 28, 29]
    ]) {
      state.near = near;
      ask();
    }
    expect(views.slice(1)).toEqual([{ visible: [29], direction: 1 }]);
    // It rests, and nothing else changes any more.
    state.gliding = false;
    vi.advanceTimersByTime(200);
    expect(views.slice(2)).toEqual([{ visible: [29, 28, 27], direction: 1 }]);
    vi.advanceTimersByTime(1000);
    expect(views).toHaveLength(3);
  });

  it('leaves the view as it is while the strip glides within it', () => {
    const { state, views, ask } = strip([3, 4, 5], 4);
    ask();
    Object.assign(state, { near: [4, 5], heading: 5, gliding: true });
    ask();
    expect(views).toHaveLength(1);
  });

  it('asks nothing more once the strip is gone', () => {
    const { state, views, ask, demand } = strip([0, 1], 0);
    state.gliding = true;
    ask();
    demand.stop();
    state.gliding = false;
    vi.advanceTimersByTime(1000);
    expect(views).toHaveLength(1);
  });
});

describe('keepInPlace', () => {
  /** A strip of pages along one axis, laid out from `lengths` and the scroll position. */
  function strip(axis: 'y' | 'x', lengths: number[], rtl = false) {
    const container = document.createElement('div');
    const pages = lengths.map((_, index) => {
      const page = document.createElement('div');
      page.getBoundingClientRect = () => {
        const before = lengths.slice(0, index).reduce((sum, length) => sum + length, 0);
        if (axis === 'y') {
          const top = before - container.scrollTop;
          return new DOMRect(0, top, 100, lengths[index]);
        }
        // Right to left the first page is rightmost and scrolling on is negative.
        const start = rtl ? 1000 - before - lengths[index] : before;
        return new DOMRect(start - container.scrollLeft, 0, lengths[index], 100);
      };
      return page;
    });
    return { container, pages };
  }

  it.each([
    ['top', 'left', 'y', false, 250],
    ['left', 'left', 'x', false, 250],
    ['right', 'right', 'x', true, -250]
  ] as const)(
    'keeps the %s of the page read when the ones before it change',
    (edge, start, axis, rtl, at) => {
      const lengths = [100, 100, 100, 100];
      const { container, pages } = strip(axis, lengths, rtl);
      if (axis === 'y') container.scrollTop = at;
      else container.scrollLeft = at;
      const before = pages[2].getBoundingClientRect()[edge];

      keepInPlace(container, pages[2], start, () => {
        lengths[0] = 180;
        lengths[1] = 70;
        lengths[2] = 140;
        lengths[3] = 300;
      });
      expect(pages[2].getBoundingClientRect()[edge]).toBe(before);
      expect(axis === 'y' ? container.scrollTop : container.scrollLeft).toBe(at + (rtl ? -50 : 50));
    }
  );

  it('makes up for whole-pixel scrolling the next time', () => {
    const lengths = [100, 100];
    const { container, pages } = strip('y', lengths);
    let top = 60;
    Object.defineProperty(container, 'scrollTop', {
      get: () => top,
      set: (value: number) => {
        top = Math.trunc(value);
      }
    });
    const before = pages[1].getBoundingClientRect().top;
    let off = { x: 0, y: 0 };
    for (let i = 0; i < 20; i++) {
      off = keepInPlace(container, pages[1], 'left', () => (lengths[0] += 1.7), off);
      expect(pages[1].getBoundingClientRect().top - before).toBeCloseTo(off.y);
      expect(Math.abs(off.y)).toBeLessThan(1);
    }
  });

  it('scrolls nothing when only pages behind it change, or it is not there', () => {
    const lengths = [100, 100, 100];
    const { container, pages } = strip('y', lengths);
    container.scrollTop = 120;
    keepInPlace(container, pages[1], 'left', () => (lengths[2] = 500));
    expect(container.scrollTop).toBe(120);
    const change = vi.fn();
    keepInPlace(container, undefined, 'left', change);
    expect(change).toHaveBeenCalledOnce();
    expect(container.scrollTop).toBe(120);
  });

  it('keeps the page where it is across the strip too: a wide page made the strip wider', () => {
    const container = document.createElement('div');
    const page = document.createElement('div');
    let width = 1000;
    page.getBoundingClientRect = () =>
      new DOMRect((width - 600) / 2 - container.scrollLeft, 0, 600, 900);
    container.scrollLeft = 80;
    const before = page.getBoundingClientRect().left;
    keepInPlace(container, page, 'left', () => (width = 2400));
    expect(page.getBoundingClientRect().left).toBe(before);
    expect(container.scrollLeft).toBe(780);
  });

  it('gives up a way that the strip cannot scroll', () => {
    const container = document.createElement('div');
    Object.defineProperty(container, 'scrollLeft', { get: () => 0, set: () => {} });
    const page = document.createElement('div');
    let left = 300;
    page.getBoundingClientRect = () => new DOMRect(left, 0, 600, 900);
    expect(keepInPlace(container, page, 'left', () => (left = 100))).toEqual({ x: 0, y: 0 });
  });
});
