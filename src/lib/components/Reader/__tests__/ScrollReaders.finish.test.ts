import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import type { Page, VolumeMetadata } from '#lib/types/index.js';

/**
 * #304: continuous mode reports a volume's end where paged mode does
 * (`recordPagedPageView`): on the last page and on the one before it, no sooner.
 */

vi.mock('dexie', () => ({
  liveQuery: () => ({ subscribe: () => ({ unsubscribe() {} }) })
}));
vi.mock('#lib/catalog/db.js', () => ({ db: { volumes: { get: vi.fn(async () => undefined) } } }));
vi.mock('../MangaPage.svelte', () => ({ default: () => ({}) }));

import HorizontalScrollReader from '../HorizontalScrollReader.svelte';
import VerticalScrollReader from '../VerticalScrollReader.svelte';

const COUNT = 5;
const pages = Array.from({ length: COUNT }, (_, i) => ({
  version: '0.2.5',
  img_width: 100,
  img_height: 100,
  img_path: `${i + 1}.png`,
  blocks: []
})) as unknown as Page[];

/** 1-based page the fake layout centres in the view. */
let centred = 1;

beforeEach(() => {
  centred = 1;
  vi.useFakeTimers();
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const index = [...document.querySelectorAll('.relative.overflow-hidden')].indexOf(this);
    const offset = index < 0 ? 0 : (index + 1 - centred) * 100;
    return new DOMRect(offset, offset, 100, 100);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe.each([
  ['VerticalScrollReader', VerticalScrollReader],
  ['HorizontalScrollReader', HorizontalScrollReader]
])('%s', (_name, Reader) => {
  it('reports the end on the last two pages only', async () => {
    const onPageChange = vi.fn();
    const { container } = render(Reader, {
      pages,
      source: { file: () => new File([], ''), setPlace() {} } as never,
      volume: { volume_uuid: 'vol', page_count: COUNT } as VolumeMetadata,
      volumeSettings: { rightToLeft: true, hasCover: false, singlePageView: 'single' } as never,
      currentPage: 1,
      onPageChange,
      onVolumeNav: vi.fn()
    });
    const strip = container.querySelector('.scrollbar-hide')!;

    // Page 1 first: the opening placement's own scroll is not a page change.
    for (let page = 1; page <= COUNT; page++) {
      centred = page;
      await fireEvent.scroll(strip);
      vi.advanceTimersByTime(200);
    }

    expect(onPageChange.mock.calls.map(([page, , end]) => [page, end])).toEqual([
      [2, false],
      [3, false],
      [4, true],
      [5, true]
    ]);
  });
});
