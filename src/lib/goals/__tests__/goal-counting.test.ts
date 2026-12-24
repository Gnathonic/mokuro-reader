import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env', () => ({ browser: true }));
vi.mock('#lib/catalog/db.js', () => ({
  db: { volumes: { get: vi.fn().mockResolvedValue(undefined), bulkGet: vi.fn(async () => []) } }
}));

import { VolumeData } from '#lib/settings/volume-data.js';
import {
  completionOf,
  completionsByVolume,
  isCompletedInPeriod,
  partialProgressInPeriod
} from '../goal-counting';
import { hasFreshPassSince } from '#lib/util/volume-helpers.js';
import { mergeSnapshotEntries, type GoalSnapshotEntry } from '../goals-file';

const START = new Date(2026, 0, 1);
const END = new Date(2027, 0, 1);
const NOW = new Date(2026, 7, 30).getTime();

describe('isCompletedInPeriod', () => {
  it('counts a volume ONCE however many times it was finished in the period', () => {
    // The live header used to count EVENTS while the snapshot and the Completed
    // list counted VOLUMES, so a series read twice in a year showed 20 in the
    // header over 10 cards — and then dropped to 10 permanently the moment the
    // period closed and the header switched to the snapshot.
    const twice = new VolumeData({
      completed: true,
      completedAt: '2026-11-01T00:00:00.000Z',
      archivedReads: [
        {
          at: new Date(2026, 5, 1).getTime(),
          pages: 200,
          chars: 5000,
          completed: true,
          completedAt: '2026-02-01T00:00:00.000Z'
        }
      ]
    });

    expect(isCompletedInPeriod(twice, START, END, NOW)).toBe(true);
    // A boolean, not a count — that IS the guarantee.
    expect(typeof isCompletedInPeriod(twice, START, END, NOW)).toBe('boolean');
  });

  it('is false when every completion falls outside the period', () => {
    const lastYear = new VolumeData({ completed: true, completedAt: '2025-06-01T00:00:00.000Z' });
    expect(isCompletedInPeriod(lastYear, START, END, NOW)).toBe(false);
  });
});

describe('partialProgressInPeriod', () => {
  const turnsIn2026 = [
    [new Date(2026, 2, 1).getTime(), 10, 100],
    [new Date(2026, 2, 2).getTime(), 20, 200]
  ] as [number, number, number][];

  it('grants credit for an unfinished volume read inside the period', () => {
    const partway = new VolumeData({ progress: 20, recentPageTurns: turnsIn2026 });
    expect(partialProgressInPeriod(partway, 200, START, END)).toBeGreaterThan(0);
  });

  it('grants nothing while the volume sits finished at the end of the period', () => {
    // `bucketVolumes` puts a finished volume in no section, so credit here
    // would show in the header with nothing on screen accounting for it.
    // `progress` tracks the last turn — a fixture where they disagree is not a
    // state `updateProgress` can produce.
    const finishedAndIdle = new VolumeData({
      progress: 199,
      completed: true,
      completedAt: '2025-06-01T00:00:00.000Z',
      recentPageTurns: [
        [new Date(2026, 2, 1).getTime(), 198, 1980],
        [new Date(2026, 2, 2).getTime(), 199, 1990]
      ]
    });
    expect(partialProgressInPeriod(finishedAndIdle, 200, START, END)).toBe(0);
  });

  it('grants nothing when the volume length is unknown', () => {
    const cloudOnly = new VolumeData({ progress: 20, recentPageTurns: turnsIn2026 });
    expect(partialProgressInPeriod(cloudOnly, 0, START, END)).toBe(0);
  });
});

describe('mergeSnapshotEntries — completion beats a fraction', () => {
  const snap = (over: Partial<GoalSnapshotEntry> = {}): GoalSnapshotEntry => ({
    goalType: 'year',
    periodKey: '2026',
    startDate: '2026-01-01',
    endDate: '2026-12-31',
    closedAt: '2027-01-01T00:00:00.000Z',
    completed: {},
    partialProgress: {},
    lastUpdated: '2027-01-01T00:00:00.000Z',
    ...over
  });

  it('never leaves one volume in both maps, in either merge order', () => {
    // The laptop last synced in December and froze the year with the volume at
    // 40%; the phone froze it as finished. Unioned naively, the closed year
    // counted that single volume as 1.4 volumes — forever, since nothing
    // rewrites a snapshot.
    const laptop = snap({ partialProgress: { v: 0.4 } });
    const phone = snap({ completed: { v: '2026-12-28T00:00:00.000Z' } });

    for (const merged of [
      mergeSnapshotEntries(laptop, phone),
      mergeSnapshotEntries(phone, laptop)
    ]) {
      expect(Object.keys(merged.completed)).toEqual(['v']);
      expect(merged.partialProgress).toEqual({});
    }
  });

  it('keeps a fraction for a volume nobody finished', () => {
    const a = snap({ partialProgress: { v: 0.4 } });
    const b = snap({ partialProgress: { v: 0.9 } });
    expect(mergeSnapshotEntries(a, b).partialProgress).toEqual({ v: 0.9 });
  });

  it('picks period bounds deterministically, so two devices stop re-uploading at each other', () => {
    const a = snap({ startDate: '2026-01-01', endDate: '2026-12-31' });
    const b = snap({ startDate: '2026-01-01', endDate: '2027-01-01' });

    const ab = mergeSnapshotEntries(a, b);
    const ba = mergeSnapshotEntries(b, a);
    expect(ab.startDate).toBe(ba.startDate);
    expect(ab.endDate).toBe(ba.endDate);
  });
});

describe('partial credit is MONOTONE in pages read', () => {
  const pageCount = 200;
  const feb = new Date(2026, 1, 1).getTime();

  /** A volume finished last year, re-read this year from `from` up to `to`. */
  const reread = (from: number, to: number) =>
    new VolumeData({
      progress: to,
      completed: to >= pageCount - 1,
      completedAt: '2025-06-01T00:00:00.000Z',
      // 20 s a page: read, not flipped through (`hasFreshPassSince`).
      recentPageTurns: Array.from({ length: to - from + 1 }, (_, i) => [
        feb + i * 20_000,
        from + i,
        (from + i) * 10
      ]) as [number, number, number][]
    });

  it('never lets reading more pages lower the credit', () => {
    // Rules keyed to where the reader is STANDING gave two different answers
    // about the same reading: a re-read begun past the halfway mark accrued
    // credit while in progress and lost all of it at the final page turn.
    // 89 more pages read, and the goal went down.
    for (const from of [10, 60, 110, 170]) {
      let previous = -1;
      for (const to of [from + 5, 120, 150, 180, 199]) {
        if (to <= from) continue;
        const credit = partialProgressInPeriod(reread(from, to), pageCount, START, END);
        if (previous >= 0) {
          expect(
            credit,
            `credit fell reading from page ${from} onward, at page ${to}`
          ).toBeGreaterThanOrEqual(previous);
        }
        previous = credit;
      }
    }
  });

  it('credits a re-read that started at the beginning, at every point', () => {
    expect(partialProgressInPeriod(reread(5, 100), pageCount, START, END)).toBeGreaterThan(0);
    expect(partialProgressInPeriod(reread(5, 199), pageCount, START, END)).toBeGreaterThan(0);
  });

  it('credits a revisit near the end nothing, at every point', () => {
    expect(partialProgressInPeriod(reread(170, 180), pageCount, START, END)).toBe(0);
    expect(partialProgressInPeriod(reread(170, 199), pageCount, START, END)).toBe(0);
  });
});

describe('partialProgressInPeriod judges completion AS OF the period end', () => {
  const dec = new Date(2026, 11, 20).getTime();
  const turns = (pages: number[]) =>
    pages.map((p, i) => [dec + i * 1000, p, p * 10]) as [number, number, number][];

  it('keeps in-period reading when the volume is finished AFTER the period ends', () => {
    // 160 pages into a 200-page volume on 31 December, finished on 2 January.
    // "Is it finished right now" is evaluated when the snapshot is BUILT, which
    // is after the period closed — so it erased December's reading from the
    // frozen 2026 record, permanently.
    const finishedInJanuary = new VolumeData({
      progress: 200,
      completed: true,
      completedAt: '2027-01-02T00:00:00.000Z',
      recentPageTurns: [
        ...turns([100, 160]),
        [new Date(2027, 0, 2).getTime(), 200, 2000] as [number, number, number]
      ]
    });

    expect(partialProgressInPeriod(finishedInJanuary, 200, START, END)).toBeGreaterThan(0);
  });

  it('credits a restarted volume the user is actively re-reading', () => {
    // "Has it ever been finished" excluded every volume with an older
    // completion, so a restarted series read to 80% showed 0.00 in the header
    // above a list rendering that same book at 80%.
    const restarted = new VolumeData({
      progress: 160,
      archivedReads: [
        {
          at: new Date(2026, 0, 15).getTime(),
          pages: 200,
          chars: 5000,
          completed: true,
          completedAt: '2025-06-10T00:00:00.000Z'
        }
      ],
      recentPageTurns: turns([20, 90, 160])
    });

    expect(partialProgressInPeriod(restarted, 200, START, END)).toBeGreaterThan(0);
  });

  it('still refuses credit for paging around near the end of a finished volume', () => {
    // Finished, and still sitting at the end at the period's close: the reading
    // is a revisit, and bucketVolumes shows the volume in no section, so credit
    // here would appear in the header with nothing to account for it.
    const revisited = new VolumeData({
      progress: 199,
      completed: true,
      completedAt: '2025-06-01T00:00:00.000Z',
      recentPageTurns: turns([198, 199])
    });

    expect(partialProgressInPeriod(revisited, 200, START, END)).toBe(0);
  });

  it('falls back to stored progress when no turn precedes the instant', () => {
    const noTurns = new VolumeData({ progress: 200, completed: true });
    expect(partialProgressInPeriod(noTurns, 200, START, END)).toBe(0);
  });
});

describe('completionOf', () => {
  const PAGES = 180;
  const march = '2026-03-01T00:00:00.000Z';
  const may = '2026-05-01T00:00:00.000Z';
  const of = (data: Partial<VolumeData>, pageCount = PAGES) =>
    completionOf('v', new VolumeData(data), pageCount, NOW);
  const archived = (completed: boolean, completedAt?: string) => ({
    at: Date.parse(may),
    pages: PAGES,
    chars: 0,
    completed,
    ...(completedAt ? { completedAt } : {})
  });

  it('is null for a volume never finished', () => {
    expect(of({})).toBeNull();
    expect(of({ progress: 178, lastProgressUpdate: march })).toBeNull();
    expect(of({ progress: 44, archivedReads: [archived(false)] })).toBeNull();
  });

  it('dates a finish by completedAt, else by the last write, else not at all', () => {
    const flagged = { progress: PAGES, completed: true };
    expect(of({ ...flagged, completedAt: march, lastProgressUpdate: may })).toEqual({
      at: Date.parse(march)
    });
    expect(of({ ...flagged, lastProgressUpdate: may })).toEqual({ at: Date.parse(may) });
    expect(of(flagged)).toEqual({ at: null });
  });

  it('keeps a finish whose flag was dropped by paging back', () => {
    expect(of({ progress: 44, completedAt: march, lastProgressUpdate: may })).toEqual({
      at: Date.parse(march)
    });
  });

  it('keeps the earlier finish once a genuine fresh pass has begun', () => {
    const recentPageTurns = Array.from({ length: 60 }, (_, i) => [
      Date.parse(may) + i * 20_000,
      i + 1,
      0
    ]) as [number, number, number][];
    expect(hasFreshPassSince(recentPageTurns, Date.parse(march), PAGES)).toBe(true);
    expect(of({ progress: 60, completedAt: march, recentPageTurns })).toEqual({
      at: Date.parse(march)
    });
  });

  it('keeps it, too, when "restart series" ends that pass before its end', () => {
    expect(of({ archivedReads: [archived(false, march)] })).toEqual({ at: Date.parse(march) });
  });

  it('finishes on either of the last two pages, only when the length is known', () => {
    for (const progress of [PAGES, PAGES - 1]) {
      expect(of({ progress, lastProgressUpdate: may })).toEqual({ at: Date.parse(may) });
      expect(of({ progress, lastProgressUpdate: may }, 0)).toBeNull();
    }
  });

  it('keeps a finished pass that was restarted, dated or not', () => {
    expect(of({ archivedReads: [archived(true, march)] })).toEqual({ at: Date.parse(march) });
    expect(of({ archivedReads: [archived(true)], lastProgressUpdate: may })).toEqual({ at: null });
  });

  it('reads a stamp from a broken clock as absent, like the tracker', () => {
    const completedAt = '2030-01-01T00:00:00.000Z';
    expect(of({ progress: 44, completedAt })).toBeNull();
    expect(of({ progress: PAGES, completed: true, completedAt, lastProgressUpdate: may })).toEqual({
      at: Date.parse(may)
    });
  });

  it('holds for everything the tracker counts in a period', () => {
    const records = {
      dropped: new VolumeData({ progress: 44, completedAt: march }),
      restarted: new VolumeData({ archivedReads: [archived(true, march)] }),
      unknownLength: new VolumeData({ completed: true, completedAt: march }),
      reading: new VolumeData({ progress: 44 }),
      '': new VolumeData({ completed: true, completedAt: march })
    };
    const completions = completionsByVolume(records, undefined, NOW);
    expect([...completions.keys()]).toEqual(['dropped', 'restarted', 'unknownLength']);
    for (const id of completions.keys()) {
      expect(isCompletedInPeriod(records[id as keyof typeof records], START, END, NOW)).toBe(true);
    }
  });
});
