import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';

/**
 * The stats page lists and counts the volumes the progress tracker calls
 * completed. Rendered over the real `volume-data` store and compared with the
 * tracker's own `bucketVolumes`; only the catalog, Chart.js and IndexedDB are
 * doubled.
 */

const { catalogVolumes } = vi.hoisted(() => {
  const subs = new Set<(v: unknown) => void>();
  let current: unknown = {};
  return {
    catalogVolumes: {
      subscribe(fn: (v: unknown) => void) {
        subs.add(fn);
        fn(current);
        return () => subs.delete(fn);
      },
      set(v: unknown) {
        current = v;
        subs.forEach((fn) => fn(current));
      }
    }
  };
});
vi.mock('#lib/catalog/index.js', () => ({
  volumes: catalogVolumes,
  volumesWithPlaceholders: catalogVolumes
}));
vi.mock('#lib/catalog/db.js', () => ({
  db: { volumes: { get: async () => undefined, bulkGet: async () => [] } }
}));

const charted: number[][] = [];
vi.mock('chart.js/auto', () => ({
  default: class {
    constructor(_canvas: unknown, config: { data: { datasets: { data: number[] }[] } }) {
      charted.push(config.data.datasets[0].data);
    }
    destroy() {}
  }
}));

import ReadingSpeedView from '#lib/views/ReadingSpeedView.svelte';
import { VolumeData, volumesWithTrash } from '#lib/settings/volume-data.js';
import { bucketVolumes, computeVolumeStats } from '#lib/views/progress-tracker-helpers.js';

const PAGES = 180;
const YEAR_2026 = {
  goalType: 'year' as const,
  periodKey: '2026',
  label: '2026',
  start: new Date(2026, 0, 1),
  end: new Date(2027, 0, 1)
};
const NOW = Date.parse('2026-12-01T00:00:00.000Z');
const day = (month: number) => `2026-${String(month).padStart(2, '0')}-10T12:00:00.000Z`;
const read = (minutes: number, chars: number) => ({
  chars,
  legacyStats: { time_ms: minutes * 60_000, chars, before: 1 }
});

function record(title: string, over: Partial<VolumeData>) {
  return new VolumeData({
    series_uuid: 'series-a',
    series_title: 'Series A',
    volume_title: title,
    ...over
  });
}

/** Three volumes the page has always counted: 50, 100 and 200 chars/min. */
const tracked = () => ({
  t1: record('Tracked 1', {
    ...read(100, 5000),
    progress: PAGES,
    completed: true,
    completedAt: day(1),
    lastProgressUpdate: day(1)
  }),
  t2: record('Tracked 2', {
    ...read(100, 10_000),
    progress: PAGES,
    completed: true,
    completedAt: day(2),
    lastProgressUpdate: day(2)
  }),
  t3: record('Tracked 3', {
    ...read(100, 20_000),
    progress: PAGES,
    completed: true,
    completedAt: day(3),
    lastProgressUpdate: day(3)
  })
});

/** Completed, but nothing a speed can be taken from. */
const untracked = () => ({
  images: record('Images', {
    progress: PAGES,
    completed: true,
    completedAt: day(4),
    legacyStats: { time_ms: 30 * 60_000, chars: 0, before: 1 }
  }),
  marked: record('Marked', {
    ...read(0, 5000),
    progress: PAGES,
    completed: true,
    completedAt: day(5)
  }),
  fast: record('Fast', {
    ...read(2, 9000),
    progress: PAGES,
    completed: true,
    completedAt: day(6)
  }),
  bare: record('Bare', { progress: PAGES, completed: true, completedAt: day(7) })
});

function show(records: Record<string, VolumeData>) {
  volumesWithTrash.set(records);
  catalogVolumes.set(
    Object.fromEntries(
      Object.keys(records).map((id) => [id, { volume_uuid: id, page_count: PAGES }])
    )
  );
  render(ReadingSpeedView);
}

function trackerCompleted(records: Record<string, VolumeData>, period: typeof YEAR_2026 | null) {
  const entries = Object.entries(records);
  const stats = computeVolumeStats(
    entries,
    Object.fromEntries(entries.map(([id]) => [id, { page_count: PAGES }])),
    Object.fromEntries(entries.map(([id, data]) => [id, data.progress]))
  );
  return bucketVolumes(entries, stats, period, null, NOW)
    .completedVolumes.map(([, data]) => data.volume_title)
    .sort();
}

const cardText = () => screen.getByText('Volumes Completed').parentElement!.textContent;
const section = (heading: string) => screen.getByText(heading).parentElement!;
const rows = () => within(section('Completed Volumes')).getAllByRole('row').slice(1);
const listed = () => rows().map((row) => row.querySelectorAll('td')[1].textContent!.trim());
const rowOf = (title: string) =>
  rows().find((row) => row.querySelectorAll('td')[1].textContent!.trim() === title)!;

beforeEach(() => {
  charted.length = 0;
  volumesWithTrash.set({});
});
afterEach(() => {
  cleanup();
  volumesWithTrash.set({});
});

describe('ReadingSpeedView completed volumes', () => {
  it('counts and lists what the tracker lists, whatever happened to the flag', () => {
    const records = {
      ...tracked(),
      ...untracked(),
      back: record('Paged back', {
        ...read(100, 10_000),
        progress: 44,
        completedAt: day(8),
        lastProgressUpdate: day(9)
      }),
      restarted: record('Restarted', {
        ...read(100, 10_000),
        chars: 0,
        lastProgressUpdate: day(9),
        archivedReads: [
          { at: Date.parse(day(9)), pages: 180, chars: 1, completed: true, completedAt: day(8) }
        ]
      }),
      reading: record('Reading', { ...read(50, 5000), progress: 44, lastProgressUpdate: day(9) })
    };
    show(records);

    expect(listed().sort()).toEqual(trackerCompleted(records, YEAR_2026));
    expect(cardText()).toMatch(/Volumes Completed\s*9\s*\(5 tracked\)/);
  });

  it('counts a volume standing on its last or second-to-last page without the flag', () => {
    // Undated, so the tracker calls these finished without a period to put them in.
    const records = {
      last: record('Last', { ...read(100, 10_000), progress: 180, lastProgressUpdate: day(2) }),
      second: record('Second', { ...read(100, 10_000), progress: 179, lastProgressUpdate: day(3) }),
      before: record('Before', { ...read(100, 10_000), progress: 178, lastProgressUpdate: day(4) })
    };
    show(records);

    expect(listed()).toEqual(['Second', 'Last']);
    expect(listed().sort()).toEqual(trackerCompleted(records, null));
    expect(cardText()).toMatch(/Volumes Completed\s*2\s*\(2 tracked\)/);
  });

  it('gives a volume with no usable speed a dash and the reason', () => {
    show({ ...tracked(), ...untracked() });

    const cells = (title: string) =>
      [...rowOf(title).querySelectorAll('td')].map((td) =>
        td.textContent!.replace(/\s+/g, ' ').trim()
      );
    expect(cells('Images').slice(2, 4)).toEqual(['- No characters recorded', '30 min']);
    expect(cells('Marked').slice(2, 4)).toEqual(['- No reading time recorded', '- 5,000 chars']);
    expect(cells('Fast').slice(2, 4)).toEqual(['- Too fast to count', '2 min 9,000 chars']);
    expect(cells('Bare').slice(2, 4)).toEqual(['- No reading recorded', '-']);
  });

  it('leaves every speed figure as it is without those volumes', () => {
    const figures = () => ({
      rows: ['Tracked 1', 'Tracked 2', 'Tracked 3'].map((title) => rowOf(title).textContent),
      series: section('Speed by Series').textContent,
      trend: screen.getByText('Total Time').parentElement!.textContent!.match(/\d+% \w+/)?.[0],
      chart: charted.at(-1)
    });
    show(tracked());
    const before = figures();
    expect(before.chart).toEqual([50, 100, 200]);
    expect(before.trend).toBeTruthy();
    cleanup();

    show({ ...tracked(), ...untracked() });
    expect(figures()).toEqual(before);
  });

  it('keeps unknown values last in both directions of every column', async () => {
    show({
      ...tracked(),
      ...untracked(),
      undated: record('Undated', { ...read(100, 10_000), progress: PAGES, completed: true })
    });
    const table = within(section('Completed Volumes'));
    const lastRows = async (column: RegExp, n: number) => {
      const both = [];
      for (let i = 0; i < 2; i++) {
        await fireEvent.click(table.getByText(column));
        both.push(listed().slice(-n).sort());
      }
      return both;
    };

    const noSpeed = ['Bare', 'Fast', 'Images', 'Marked'];
    expect(await lastRows(/^Speed/, 4)).toEqual([noSpeed, noSpeed]);
    expect(await lastRows(/^Duration/, 2)).toEqual([
      ['Bare', 'Marked'],
      ['Bare', 'Marked']
    ]);
    expect(await lastRows(/^Date Finished/, 1)).toEqual([['Undated'], ['Undated']]);
    await fireEvent.click(table.getByText(/^Volume/));
    expect(listed()[0]).toBe('Undated');
  });

  it('is not an empty page for a library that was only marked as read', () => {
    show({ bare: untracked().bare });

    expect(listed()).toEqual(['Bare']);
    expect(cardText()).toMatch(/Volumes Completed\s*1\s*\(0 tracked\)/);
    expect(screen.queryByText('No Reading History Yet')).toBeNull();
    expect(screen.getByText('First Volume')).toBeTruthy();
  });

  it('writes nothing to the reading records it reads', () => {
    const records = {
      back: new VolumeData({ ...read(100, 10_000), progress: 44, completedAt: day(8) }),
      bare: new VolumeData({ progress: PAGES, completed: true, completedAt: day(8) })
    };
    volumesWithTrash.set(records);
    catalogVolumes.set({
      back: { volume_uuid: 'back', page_count: PAGES, series_uuid: 's', series_title: 'S' },
      bare: { volume_uuid: 'bare', page_count: PAGES, series_uuid: 's', series_title: 'S' }
    });
    let writes = -1; // the subscription's own first call
    const stop = volumesWithTrash.subscribe(() => writes++);
    render(ReadingSpeedView);
    stop();

    expect(listed()).toHaveLength(2);
    expect(writes).toBe(0);
  });
});
