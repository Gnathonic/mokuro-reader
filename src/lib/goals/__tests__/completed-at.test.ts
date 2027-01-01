import { get } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VolumeData,
  archiveAndResetVolumes,
  clearVolumes,
  markVolumeAsUnread,
  updateProgress,
  volumes
} from '#lib/settings/volume-data.js';
import { _setHistoryTurnsForTest } from '#lib/reading-history/turns-store.js';
import { completionEventsFor } from '../completed-at';

const NOW = Date.parse('2026-08-30T12:00:00.000Z');

describe('completionEventsFor', () => {
  it('reports the current pass', () => {
    const v = new VolumeData({ completed: true, completedAt: '2026-03-01T00:00:00.000Z' });
    expect(completionEventsFor(v, NOW)).toEqual(['2026-03-01T00:00:00.000Z']);
  });

  it('reports nothing for a volume that was never finished', () => {
    expect(completionEventsFor(new VolumeData({ progress: 12 }), NOW)).toEqual([]);
  });

  it('counts each finished archived pass, dated when it FINISHED not when restart was pressed', () => {
    const v = new VolumeData({
      archivedReads: [
        {
          // Restart pressed in December...
          at: Date.parse('2026-12-20T00:00:00.000Z'),
          pages: 200,
          chars: 5000,
          completed: true,
          // ...for a pass that actually finished in March.
          completedAt: '2026-03-01T00:00:00.000Z'
        }
      ],
      completed: true,
      completedAt: '2026-08-01T00:00:00.000Z'
    });

    expect(completionEventsFor(v, NOW)).toEqual([
      '2026-03-01T00:00:00.000Z',
      '2026-08-01T00:00:00.000Z'
    ]);
  });

  it('ignores an archived pass with no date', () => {
    const v = new VolumeData({
      archivedReads: [
        { at: 1, pages: 10, chars: 1, completed: false },
        // Pre-existing entry from before the field existed: counts toward
        // lifetime totals elsewhere, but is never DATED into a goal period.
        { at: 2, pages: 200, chars: 5000, completed: true }
      ]
    });
    expect(completionEventsFor(v, NOW)).toEqual([]);
  });

  describe('"restart series" on a volume with a finish', () => {
    const PAGES = 40;
    const events = () => completionEventsFor(get(volumes).v, Date.now());
    let turns: [number, number, number][];
    const read = (from: number, to: number) => {
      for (let page = from; page <= to; page++) {
        vi.advanceTimersByTime(20_000);
        // As the reader does: the view goes to the reading history, then the page.
        turns = [...turns, [Date.now(), page, page * 10]];
        _setHistoryTurnsForTest(new Map([['v', turns]]));
        updateProgress('v', page, page * 10, page === PAGES, PAGES);
      }
    };

    beforeEach(() => {
      vi.useFakeTimers({ now: NOW });
      clearVolumes();
      turns = [];
      read(1, PAGES);
    });
    afterEach(() => {
      clearVolumes();
      _setHistoryTurnsForTest(new Map());
      vi.useRealTimers();
    });

    it('keeps the finish when the volume was being read again', () => {
      const finish = events();
      expect(finish).toHaveLength(1);

      vi.advanceTimersByTime(86_400_000);
      read(1, 20);
      expect(get(volumes).v.completed).toBe(false);
      expect(events(), 'while it is read again').toEqual(finish);

      archiveAndResetVolumes(['v']);
      expect(events(), 'after the restart').toEqual(finish);
    });

    it('but not a finish that was taken back', () => {
      markVolumeAsUnread('v');
      read(1, 20);
      archiveAndResetVolumes(['v']);
      expect(get(volumes).v.archivedReads).toHaveLength(1);
      expect(events()).toEqual([]);
    });
  });

  it('discards a stamp from a badly-skewed clock rather than parking the volume in a future period', () => {
    const v = new VolumeData({ completed: true, completedAt: '2027-01-01T00:00:00.000Z' });
    expect(completionEventsFor(v, NOW)).toEqual([]);
  });

  it('tolerates a stamp inside the clock-skew window', () => {
    const nearFuture = new Date(NOW + 60 * 1000).toISOString();
    const v = new VolumeData({ completed: true, completedAt: nearFuture });
    expect(completionEventsFor(v, NOW)).toEqual([nearFuture]);
  });
});
