/**
 * #304: going back to check something in a volume already finished must not
 * un-finish it, re-date it, or count it again — only a real re-read does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

vi.mock('$app/env', () => ({ browser: true }));
vi.mock('#lib/catalog/db.js', () => ({
  db: {
    volumes: {
      get: vi.fn().mockResolvedValue(undefined),
      bulkGet: vi.fn(async (uuids: string[]) => uuids.map(() => undefined)),
      toArray: vi.fn(async () => [])
    }
  }
}));

import {
  VolumeData,
  clearVolumes,
  markVolumeAsComplete,
  adoptPosition,
  jumpToPosition,
  registerCompletionListener,
  reopenGrownVolume,
  updateProgress,
  volumes,
  volumesWithTrash
} from './volume-data';
import { _resetHistoryTurns, _setHistoryTurnsForTest } from '#lib/reading-history/turns-store.js';
import { isVolumeFinished } from '#lib/util/volume-helpers.js';
import { isCompletedInPeriod, partialProgressInPeriod } from '#lib/goals/goal-counting.js';
import type { PageTotal } from '#lib/catalog/volume-state.js';
import type { PageTurn } from './volume-data';

const PAGES = 200;
const FINISHED = '2025-06-01T00:00:00.000Z';
const REVISIT = Date.parse('2026-03-01T10:00:00.000Z');
const YEAR_START = new Date(2026, 0, 1);
const YEAR_END = new Date(2027, 0, 1);

/** Characters through `page` at 10 per page. */
const charsAt = (page: number) => page * 10;

/** A volume read to its last page in 2025. */
function finishedLastYear(): void {
  volumesWithTrash.set({
    v: new VolumeData({
      progress: PAGES,
      chars: charsAt(PAGES),
      completed: true,
      completedAt: FINISHED,
      lastProgressUpdate: FINISHED
    })
  });
}

/** The reading history the reader records for views shown at `pages`, from `start`. */
function viewed(pages: number[], start = REVISIT, stepMs = 20_000): void {
  const turns: PageTurn[] = pages.map((page, i) => [start + i * stepMs, page, charsAt(page)]);
  _setHistoryTurnsForTest(new Map([['v', turns]]));
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

beforeEach(() => {
  clearVolumes();
  vi.useFakeTimers();
  vi.setSystemTime(REVISIT);
});

afterEach(() => {
  vi.useRealTimers();
  _resetHistoryTurns();
});

describe('#304 revisiting a finished volume', () => {
  it('stays finished when left on an earlier page', () => {
    finishedLastYear();
    // Open at the end, flip back to chapter 2 to check a scene, close there.
    updateProgress('v', 30, charsAt(30), false, PAGES);
    viewed([30]);

    const record = get(volumes).v;
    expect(record.progress).toBe(30); // the reader stands where the user left it
    expect(record.completed).toBe(true);
    expect(isVolumeFinished({ volume_uuid: 'v', page_count: PAGES }, record)).toBe(true);
    // The pass's characters are not taken back by a look at an earlier page.
    expect(record.chars).toBe(charsAt(PAGES));
    expect(record.completedAt).toBe(FINISHED);
  });

  it('stays finished after paging back through half the volume to find a scene', () => {
    finishedLastYear();
    const back = Array.from({ length: 181 }, (_, i) => PAGES - i); // 200 → 20, a page at a time
    viewed(back, REVISIT, 1_500);
    updateProgress('v', 20, charsAt(20), false, PAGES);
    expect(get(volumes).v.completed).toBe(true);
    expect(get(volumes).v.completedAt).toBe(FINISHED);
  });

  it('keeps its completion date when the check ends back at the last page', () => {
    finishedLastYear();
    updateProgress('v', 30, charsAt(30), false, PAGES);
    viewed([30, 31, 32]);
    vi.setSystemTime(REVISIT + 120_000);
    updateProgress('v', PAGES, charsAt(PAGES), true, PAGES);

    expect(get(volumes).v.completedAt).toBe(FINISHED);
    expect(isCompletedInPeriod(get(volumes).v, YEAR_START, YEAR_END)).toBe(false);
  });

  it('keeps its completion date when marked as read again after a check', () => {
    finishedLastYear();
    updateProgress('v', 30, charsAt(30), false, PAGES);
    viewed([30]);
    vi.setSystemTime(REVISIT + 60_000);
    markVolumeAsComplete('v', PAGES, charsAt(PAGES));

    expect(get(volumes).v.completedAt).toBe(FINISHED);
  });

  it('earns no goal credit for the pages looked at', () => {
    finishedLastYear();
    updateProgress('v', 30, charsAt(30), false, PAGES);
    viewed(range(28, 36));
    expect(partialProgressInPeriod(get(volumes).v, PAGES, YEAR_START, YEAR_END)).toBe(0);
  });

  it('announces no new completion when the check returns to the end', () => {
    finishedLastYear();
    const announced: string[] = [];
    const stop = registerCompletionListener((volume) => announced.push(volume));
    try {
      updateProgress('v', 30, charsAt(30), false, PAGES);
      viewed([30]);
      updateProgress('v', PAGES, charsAt(PAGES), true, PAGES);
      expect(announced).toEqual([]);
    } finally {
      stop();
    }
  });
});

describe('#304 coming back to a finished volume again and again', () => {
  const DAY = 24 * 60 * 60_000;
  /** One sitting's views at 20 s a page, `days` after the revisit day. */
  const sittingAt = (pages: number[], days: number): PageTurn[] =>
    pages.map((page, i) => [REVISIT + days * DAY + i * 20_000, page, charsAt(page)]);

  it('separate look-ups never un-finish, credit or re-date it', () => {
    finishedLastYear();
    const announced: string[] = [];
    const stop = registerCompletionListener((volume) => announced.push(volume));
    try {
      // February, April, June: each opens where the last one stopped, jumps to
      // a scene and reads there — 20 + 30 + 12 pages, more than a quarter in all.
      const turns = [
        ...sittingAt([PAGES, ...range(30, 50)], 0),
        ...sittingAt([50, ...range(100, 130)], 60),
        ...sittingAt([130, ...range(60, 72)], 120)
      ];
      _setHistoryTurnsForTest(new Map([['v', turns]]));
      vi.setSystemTime(REVISIT + 120 * DAY + turns.length * 20_000);
      updateProgress('v', 73, charsAt(73), false, PAGES);

      const record = get(volumes).v;
      expect(record.completed).toBe(true);
      expect(record.chars).toBe(charsAt(PAGES));
      expect(partialProgressInPeriod(record, PAGES, YEAR_START, YEAR_END)).toBe(0);

      // And flipped forward to the end again: the old finish, not announced.
      vi.setSystemTime(Date.now() + 60_000);
      updateProgress('v', PAGES, charsAt(PAGES), true, PAGES);
      expect(get(volumes).v.completedAt).toBe(FINISHED);
      expect(announced).toEqual([]);
    } finally {
      stop();
    }
  });
});

describe('#304 one rule against the page count', () => {
  it('a finish held on the way is not re-dated on the second-to-last page', () => {
    // 201 pages: a quarter is 51. 50 pages read since the finish hold the flag,
    // and must not re-date it when the reader lands on page 200 (= the end).
    const pages = 201;
    volumesWithTrash.set({
      v: new VolumeData({
        progress: pages,
        chars: charsAt(pages),
        completed: true,
        completedAt: FINISHED,
        lastProgressUpdate: FINISHED
      })
    });
    viewed(range(1, 51));
    vi.setSystemTime(REVISIT + 51 * 20_000);
    updateProgress('v', 52, charsAt(52), false, pages);
    expect(get(volumes).v.completed).toBe(true);
    expect(partialProgressInPeriod(get(volumes).v, pages, YEAR_START, YEAR_END)).toBe(0);

    updateProgress('v', 200, charsAt(200), true, pages);
    expect(get(volumes).v.completedAt).toBe(FINISHED);
  });
});

describe('#304 a finish with no date', () => {
  it('is not dated today by flipping to the end again', () => {
    // Finished before completion dates, after this device's one-time backfill.
    volumesWithTrash.set({
      v: new VolumeData({ progress: PAGES, chars: charsAt(PAGES), completed: true })
    });
    const announced: string[] = [];
    const stop = registerCompletionListener((volume) => announced.push(volume));
    try {
      updateProgress('v', 30, charsAt(30), false, PAGES);
      viewed([30, 31]);
      vi.setSystemTime(REVISIT + 60_000);
      updateProgress('v', PAGES, charsAt(PAGES), true, PAGES);
      expect(get(volumes).v.completed).toBe(true);
      expect(get(volumes).v.completedAt).toBeUndefined();
      expect(announced).toEqual([]);
    } finally {
      stop();
    }
  });

  it('a first finish is still dated', () => {
    updateProgress('v', PAGES, charsAt(PAGES), true, PAGES);
    expect(get(volumes).v.completedAt).toBe(new Date(REVISIT).toISOString());
  });
});

describe('#304 a finish that has not settled yet', () => {
  it('is taken back by paging away from the end within minutes, keeping its date', () => {
    // A slip of the slider to the end, or the end of a look-up the visit may
    // still restore: as it always was.
    updateProgress('v', PAGES, charsAt(PAGES), true, PAGES);
    const dated = get(volumes).v.completedAt;
    vi.setSystemTime(REVISIT + 60_000);
    updateProgress('v', 150, charsAt(150), false, PAGES);
    expect(get(volumes).v.completed).toBe(false);
    expect(get(volumes).v.completedAt).toBe(dated);
  });

  it('holds once settled', () => {
    updateProgress('v', PAGES, charsAt(PAGES), true, PAGES);
    vi.setSystemTime(REVISIT + 11 * 60_000);
    updateProgress('v', 150, charsAt(150), false, PAGES);
    expect(get(volumes).v.completed).toBe(true);
  });
});

describe('#304 a genuine re-read of a finished volume', () => {
  it('is reading again once a quarter of the volume has been read from the start', () => {
    finishedLastYear();
    updateProgress('v', 1, charsAt(1), false, PAGES);
    viewed(range(1, 60));
    updateProgress('v', 61, charsAt(61), false, PAGES);

    const record = get(volumes).v;
    expect(record.completed).toBe(false);
    expect(record.chars).toBe(charsAt(61));
    // Its earlier finish keeps its date until the re-read finishes.
    expect(record.completedAt).toBe(FINISHED);
    expect(partialProgressInPeriod(record, PAGES, YEAR_START, YEAR_END)).toBeGreaterThan(0);
  });

  it('is dated when the re-read reaches the end, and announced', () => {
    finishedLastYear();
    const announced: string[] = [];
    const stop = registerCompletionListener((volume) => announced.push(volume));
    try {
      updateProgress('v', 1, charsAt(1), false, PAGES);
      viewed(range(1, 199));
      const end = REVISIT + 199 * 20_000;
      vi.setSystemTime(end);
      updateProgress('v', PAGES, charsAt(PAGES), true, PAGES);

      expect(get(volumes).v.completedAt).toBe(new Date(end).toISOString());
      expect(isCompletedInPeriod(get(volumes).v, YEAR_START, YEAR_END)).toBe(true);
      expect(announced).toEqual(['v']);
    } finally {
      stop();
    }
  });

  it('is dated at the end even when the reader never reported the page count', () => {
    // Callers that only move the page (cover toggle, page input) pass no page
    // count, so the flag cannot fall there; the finish still re-dates.
    finishedLastYear();
    updateProgress('v', 1, charsAt(1));
    viewed(range(1, 199));
    const end = REVISIT + 199 * 20_000;
    vi.setSystemTime(end);
    updateProgress('v', PAGES, charsAt(PAGES), true);
    expect(get(volumes).v.completedAt).toBe(new Date(end).toISOString());
  });
});

describe('#304 the explicit un-read still un-reads', () => {
  it('Mark as unread clears the flag, the page and the date', async () => {
    const { markVolumeAsUnread } = await import('./volume-data');
    finishedLastYear();
    markVolumeAsUnread('v');
    const record = get(volumes).v;
    expect(record.completed).toBe(false);
    expect(record.progress).toBe(0);
    expect(record.completedAt).toBeUndefined();
  });
});

describe('a folder that was still being filled when its last page was read', () => {
  const record = () => get(volumesWithTrash).v;
  const finishAt = (page: number, pageCount: number) =>
    updateProgress('v', page, 0, true, { soFar: pageCount });

  it('is not finished once it has more pages, and says so to other devices', () => {
    finishAt(5, 5);
    reopenGrownVolume('v', 5);
    expect(record().completed).toBe(true);
    vi.setSystemTime(REVISIT + 30 * 86_400_000);
    // As a device reads it that got the record by sync.
    volumesWithTrash.set({ v: VolumeData.fromJSON(JSON.stringify(record())) });

    reopenGrownVolume('v', 40);
    expect(record()).toMatchObject({ completed: false, progress: 5 });
    expect(record().completedAt).toBeUndefined();
    // Newer than the finish, and than nothing else: nobody read on here.
    expect(Date.parse(record().lastProgressUpdate)).toBe(REVISIT + 1);
  });

  it('is finished for good, and dated, at its real end', () => {
    const finished = vi.fn();
    const stop = registerCompletionListener(finished);
    finishAt(5, 5);
    reopenGrownVolume('v', 40);
    const end = REVISIT + 86_400_000;
    vi.setSystemTime(end);
    updateProgress('v', 6, 0, false, { soFar: 40 });
    finishAt(40, 40);
    reopenGrownVolume('v', 40);
    expect(record()).toMatchObject({
      completed: true,
      completedAt: new Date(end).toISOString()
    });
    expect(finished).toHaveBeenCalledTimes(2);
    if (typeof stop === 'function') stop();
  });

  it('is dated by its real end also when it was paged back in at once', async () => {
    const { completionOf } = await import('#lib/goals/goal-counting.js');
    finishAt(10, 10);
    vi.setSystemTime(REVISIT + 2 * 60_000);
    updateProgress('v', 7, 0, false, { soFar: 10 });
    const paged = record();
    expect(paged).toMatchObject({ completed: false, completedAt: expect.any(String) });

    const later = REVISIT + 40 * 86_400_000;
    vi.setSystemTime(later);
    expect(reopenGrownVolume('v', { soFar: 14 })).toBe(true);
    expect(completionOf('v', record(), 14)).toBeNull();
    // What was taken back stays taken back.
    expect(record().finishClearedAt).toBe(paged.finishClearedAt);
    finishAt(14, 14);
    expect(record()).toMatchObject({ completedAt: new Date(later).toISOString() });

    // Also when it grew while it was open: the turn itself knows its pages.
    volumesWithTrash.set({ v: paged });
    finishAt(14, 14);
    expect(record()).toMatchObject({
      completedAt: new Date(later).toISOString(),
      finishedPages: 14
    });
  });

  it('keeps its finish and the date of it while the page it ended on is still at the end', () => {
    finishAt(5, 5);
    vi.setSystemTime(REVISIT + 86_400_000);
    updateProgress('v', 3, 0, false, { soFar: 5 });
    finishAt(5, 5);
    const stored = record();
    expect(reopenGrownVolume('v', { soFar: 6 })).toBe(false);
    expect(record()).toEqual(stored);
    expect(record()).toMatchObject({ completedAt: new Date(REVISIT).toISOString() });
    reopenGrownVolume('v', { soFar: 7 });
    expect(record().completed).toBe(false);
  });

  it('says nothing about any other volume, or one another device finished', () => {
    updateProgress('v', 5, 0, true, 5);
    expect(JSON.stringify(record())).not.toContain('finishedPages');
    reopenGrownVolume('v', 40);
    expect(record().completed).toBe(true);

    clearVolumes();
    finishAt(5, 5);
    adoptPosition('v', 40, 0, true, REVISIT + 1000);
    reopenGrownVolume('v', 40);
    expect(record().completed).toBe(true);
  });

  it('takes back no finish that was the whole volume, on this device or as a copy of it', () => {
    for (const marked of [undefined, 5]) {
      // Read here from an archive, or marked as read; the folder has 5 pages so far.
      finishedLastYear();
      if (marked) markVolumeAsComplete('v', marked);
      updateProgress('v', 3, 0, false, { soFar: 5 });
      finishAt(5, 5);
      expect(JSON.stringify(record())).not.toContain('finishedPages');
      reopenGrownVolume('v', 200);
      expect(record()).toMatchObject({ completed: true, completedAt: FINISHED });
    }
  });

  it('nor one of more pages, for the end of an earlier listing', () => {
    finishAt(40, 40);
    finishAt(5, 5);
    expect(record()).toMatchObject({ progress: 5, completed: true, finishedPages: 40 });
    reopenGrownVolume('v', { soFar: 40 });
    expect(record().completed).toBe(true);
  });

  it('nor one whose place is at the end now, as another device brings it', () => {
    finishAt(5, 5);
    adoptPosition('v', 200, 0, undefined, REVISIT + 1000);
    expect(record().completed).toBe(true);
    // It was read to there on that device: not on the day this one finished the part.
    reopenGrownVolume('v', 201);
    expect(record()).toMatchObject({
      completed: true,
      completedAt: new Date(REVISIT + 1000).toISOString()
    });
    expect(JSON.stringify(record())).not.toContain('finishedPages');
  });

  it('is not finished by a place beyond it, and that one short of the end', () => {
    for (const completed of [undefined, false]) {
      clearVolumes();
      finishAt(5, 5);
      adoptPosition('v', 7, 0, completed, REVISIT + 1000);
      reopenGrownVolume('v', 40);
      expect(record()).toMatchObject({ progress: 7, completed: false });
    }
  });

  it.each([
    ['adopted', (total: PageTotal) => adoptPosition('v', 5, 0, true, REVISIT + 1000, total)],
    ['jumped to', (total: PageTotal) => jumpToPosition('v', 5, 0, true, REVISIT - 1000, total)]
  ])('is finished by a place %s at its end only until it has more', (_what, move) => {
    move({ soFar: 5 });
    expect(record()).toMatchObject({ completed: true, completedAt: expect.any(String) });
    reopenGrownVolume('v', 40);
    expect(record()).toMatchObject({ progress: 5, completed: false });

    // An archive's end, or a finish of the whole, is no such one.
    clearVolumes();
    move(5);
    reopenGrownVolume('v', 40);
    expect(record().completed).toBe(true);
    finishedLastYear();
    move({ soFar: 5 });
    reopenGrownVolume('v', 200);
    expect(record()).toMatchObject({ completed: true, completedAt: FINISHED });
  });

  // Whatever the merge goes by, the taking back must be newer than the finish,
  // and the count must stay with the finish it belongs to.
  it('stays reopened when it meets the copy of a device that has not looked', async () => {
    const { unifiedSyncService } = await import('#lib/util/sync/unified-sync-service.js');
    const merge = (a: VolumeData, b: VolumeData): VolumeData =>
      (unifiedSyncService as any).mergeVolumeData({ v: a }, { v: b }).v;
    finishAt(5, 5);
    const elsewhere = record();
    expect(merge(elsewhere, new VolumeData({})).finishedPages).toBe(5);
    reopenGrownVolume('v', 40);
    for (const merged of [merge(record(), elsewhere), merge(elsewhere, record())]) {
      expect(merged.completed).toBeFalsy();
      expect(merged.completedAt).toBeUndefined();
    }
    // One who read on there meanwhile is newer, page and all, and looks for itself.
    vi.setSystemTime(REVISIT + 60_000);
    volumesWithTrash.set({ v: elsewhere });
    updateProgress('v', 6, 0, false, { soFar: 40 });
    expect(merge(elsewhere, record()).progress).toBe(6);
  });

  it('stays finished when the user marks it as read', () => {
    finishAt(5, 5);
    markVolumeAsComplete('v', 5);
    updateProgress('v', 4, 0, false, 5);
    markVolumeAsComplete('v', 5);
    reopenGrownVolume('v', 40);
    expect(record().completed).toBe(true);
  });
});
