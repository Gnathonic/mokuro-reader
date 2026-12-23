/**
 * #304, between devices: a finish and its date survive the volume merge, and an
 * explicit un-read still wins it. The records are what the real writers leave
 * behind on each device; the merge is the one every sync runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

vi.mock('$app/env', () => ({ browser: true }));
vi.mock('#lib/catalog/db.js', () => ({
  db: {
    volumes: {
      get: vi.fn().mockResolvedValue(undefined),
      bulkGet: vi.fn(async (uuids: string[]) => uuids.map(() => undefined))
    }
  }
}));
vi.mock('./cache-manager', () => ({ cacheManager: { getCache: () => null } }));

import {
  VolumeData,
  adoptPosition,
  applyMissedRestart,
  archiveAndResetVolumes,
  deleteVolume,
  initializeVolume,
  jumpToPosition,
  markVolumeAsUnread,
  restoreVolumePosition,
  updateProgress,
  volumesWithTrash
} from '#lib/settings/volume-data.js';
import { updateVolumeStats } from '#lib/util/volume-editor.js';
import { _resetHistoryTurns, _setHistoryTurnsForTest } from '#lib/reading-history/turns-store.js';
import { unifiedSyncService } from './unified-sync-service';
import { mergeFinish, type FinishLike } from './volume-record-merge';

const PAGES = 200;
const at = (minute: number) => Date.parse('2026-10-05T10:00:00.000Z') + minute * 60_000;
const iso = (minute: number) => new Date(at(minute)).toISOString();

/** The device's record after `act`, done at `minute`. */
function on(record: VolumeData | undefined, minute: number, act: () => void): VolumeData {
  vi.setSystemTime(at(minute));
  volumesWithTrash.set(record ? { v: record } : {});
  act();
  return get(volumesWithTrash).v;
}

const turn = (record: VolumeData | undefined, minute: number, page: number) =>
  on(record, minute, () => updateProgress('v', page, page * 10, page >= PAGES - 1, PAGES));

/** A record as an older client would write it: only the fields it knows. */
const older = (fields: ConstructorParameters<typeof VolumeData>[0]) => new VolumeData(fields);

const bytes = (record: VolumeData) => JSON.stringify(record);

function mergeOnce(a: VolumeData, b: VolumeData): VolumeData {
  return (unifiedSyncService as any).mergeVolumeData({ v: a }, { v: b }).v;
}

/** Merged whichever side is local, and again with either copy: always the same bytes. */
function merge(a: VolumeData, b: VolumeData): VolumeData {
  const merged = mergeOnce(a, b);
  expect(bytes(mergeOnce(b, a))).toBe(bytes(merged));
  for (const copy of [a, b, merged]) {
    expect(bytes(mergeOnce(merged, copy))).toBe(bytes(merged));
    expect(bytes(mergeOnce(copy, merged))).toBe(bytes(merged));
  }
  return merged;
}

/** Three copies, met in every order: always the same finish. */
function mergeAll(a: VolumeData, b: VolumeData, c: VolumeData): VolumeData {
  const orders = [
    [a, b, c],
    [a, c, b],
    [b, c, a]
  ].map(([x, y, z]) => merge(merge(x, y), z));
  for (const other of orders) expect(bytes(other)).toBe(bytes(orders[0]));
  return orders[0];
}

/** Page 40, synced to every device; then one of them reads to the end. */
let synced: VolumeData;
let finished: VolumeData;

beforeEach(() => {
  vi.useFakeTimers();
  const opened = on(undefined, -10, () => initializeVolume('v'));
  synced = turn(turn(opened, 0, 39), 1, 40);
  finished = turn(turn(synced, 9, 198), 10, PAGES);
  expect(finished).toMatchObject({ completed: true, completedAt: iso(10) });
});

afterEach(() => {
  vi.useRealTimers();
  _resetHistoryTurns();
});

describe('positions.json arrives before volume-data.json', () => {
  it('the record made from the position does not take the finish away', () => {
    const adopted = on(undefined, 11, () => adoptPosition('v', PAGES, 2000, undefined, at(10)));
    expect(adopted.completed).toBe(false);
    expect(merge(adopted, finished)).toMatchObject({ completed: true, completedAt: iso(10) });
  });

  it('nor when an older client made that record', () => {
    const adopted = older({ progress: PAGES, chars: 2000, lastProgressUpdate: iso(10) });
    expect(merge(adopted, finished)).toMatchObject({ completed: true, completedAt: iso(10) });
  });

  it('nor when the finisher has since looked back, and the file still holds the finish', () => {
    // Mid-session the position goes up, volume-data.json waits.
    const lookedBack = turn(finished, 40, 30);
    const adopted = on(synced, 41, () => adoptPosition('v', 30, 300, undefined, at(40)));
    expect(merge(adopted, finished)).toMatchObject({
      progress: 30,
      completed: true,
      completedAt: iso(10)
    });
    expect(mergeAll(adopted, finished, lookedBack)).toMatchObject({ completedAt: iso(10) });
  });

  it('nor when a page is turned before it arrives', () => {
    const adopted = on(undefined, 41, () => adoptPosition('v', 30, 300, undefined, at(40)));
    const readOn = turn(adopted, 42, 31);
    expect(merge(readOn, finished)).toMatchObject({
      progress: 31,
      completed: true,
      completedAt: iso(10)
    });
  });

  it('a date worked out from a position gives way to the real one', () => {
    // The finisher looked back and went to the end again; this device adopts that
    // last page in the open reader, with only the position's time to date it by.
    const again = turn(turn(finished, 40, 30), 41, PAGES);
    const adopted = on(synced, 42, () => adoptPosition('v', PAGES, 2000, true, at(41)));
    expect(merge(adopted, again)).toMatchObject({ completed: true, completedAt: iso(10) });
  });
});

describe('a device that missed the finish turns a page', () => {
  it('moves the page and keeps the finish and its date', () => {
    const stale = turn(synced, 60, 41);
    expect(merge(stale, finished)).toMatchObject({
      progress: 41,
      completed: true,
      completedAt: iso(10),
      lastProgressUpdate: iso(60)
    });
  });

  it('also when its record is from an older client', () => {
    const stale = turn(older({ progress: 40, chars: 400, lastProgressUpdate: iso(1) }), 60, 41);
    const read = older({
      progress: PAGES,
      chars: 2000,
      completed: true,
      completedAt: iso(10),
      lastProgressUpdate: iso(10)
    });
    expect(merge(stale, read)).toMatchObject({ completed: true, completedAt: iso(10) });
  });

  it('or takes the "Jump" answer to a page before the end', () => {
    const stale = on(synced, 60, () => jumpToPosition('v', 120, 1200, false, at(5)));
    expect(merge(stale, finished)).toMatchObject({
      progress: 120,
      completed: true,
      completedAt: iso(10)
    });
  });

  it('keeps the date of a finish whose re-read is under way', () => {
    _setHistoryTurnsForTest(
      new Map([['v', Array.from({ length: 60 }, (_, i) => [at(20) + i * 20_000, i + 1, 0])]]) as any
    );
    const rereading = turn(finished, 45, 61);
    expect(rereading).toMatchObject({ completed: false, completedAt: iso(10) });
    const stale = turn(synced, 60, 41);
    expect(mergeAll(stale, rereading, finished)).toMatchObject({
      progress: 41,
      completed: false,
      completedAt: iso(10)
    });
  });

  it('keeps the date of a finish read again to the end, or corrected in the editor', () => {
    // One stale device never saw any finish, the other still has the first.
    const stales = [turn(synced, 60, 41), turn(finished, 60, 150)];
    _setHistoryTurnsForTest(
      new Map([['v', Array.from({ length: 60 }, (_, i) => [at(20) + i * 20_000, i + 1, 0])]]) as any
    );
    const reread = turn(turn(finished, 45, 61), 50, PAGES);
    expect(reread.completedAt).toBe(iso(50));
    const corrected = on(finished, 50, () =>
      updateVolumeStats('v', { completedAt: '2025-07-15T12:00:00.000Z' })
    );
    for (const stale of stales) {
      expect(merge(stale, reread).completedAt).toBe(iso(50));
      expect(merge(stale, corrected).completedAt).toBe('2025-07-15T12:00:00.000Z');
    }
  });
});

describe('an explicit un-read wins, and stays won', () => {
  const unreads: Array<[string, (minute: number, record: VolumeData) => VolumeData]> = [
    ['Mark as unread', (minute, r) => on(r, minute, () => markVolumeAsUnread('v'))],
    ['Restart series', (minute, r) => on(r, minute, () => archiveAndResetVolumes(['v']))],
    [
      'a missed restart',
      (minute, r) => on(r, minute, () => applyMissedRestart('v', at(minute - 1)))
    ],
    [
      'the volume editor',
      (minute, r) => on(r, minute, () => updateVolumeStats('v', { completed: false, progress: 0 }))
    ],
    [
      'forget, then opened again',
      (minute, r) =>
        on(r, minute, () => {
          deleteVolume('v');
          initializeVolume('v');
        })
    ]
  ];

  it.each(unreads)('%s, then read again to page 20', (_name, unread) => {
    const readAgain = turn(turn(unread(20, finished), 25, 1), 30, 20);
    const gone = { progress: 20, completed: false, completedAt: undefined };
    expect(merge(readAgain, finished)).toMatchObject(gone);

    // The other device looked at a page of its finished copy, before or after.
    const lookedBefore = turn(finished, 28, 150);
    expect(merge(readAgain, lookedBefore)).toMatchObject(gone);
    const lookedAfter = turn(finished, 35, 150);
    expect(lookedAfter.completed).toBe(true);
    expect(merge(readAgain, lookedAfter)).toMatchObject({
      progress: 150,
      completed: false,
      completedAt: undefined
    });

    // A third device that missed both turned a page last.
    const stale = turn(synced, 40, 41);
    expect(mergeAll(readAgain, finished, stale)).toMatchObject({
      progress: 41,
      completed: false,
      completedAt: undefined
    });

    // And the next page turn after the merge does not bring it back.
    const next = turn(merge(readAgain, finished), 50, 21);
    expect(merge(next, finished)).toMatchObject({ completed: false, completedAt: undefined });
  });

  it('a forget that was not followed by an opening', () => {
    const forgotten = on(finished, 20, () => deleteVolume('v'));
    const lookedAfter = turn(finished, 35, 150);
    expect(merge(forgotten, lookedAfter)).toMatchObject({
      progress: 150,
      completed: false,
      completedAt: undefined
    });
    const stale = turn(synced, 40, 41);
    expect(mergeAll(forgotten, finished, stale)).toMatchObject({
      progress: 41,
      completed: false,
      completedAt: undefined
    });
  });

  it('on a device that never saw the finish', () => {
    const readAgain = turn(
      on(synced, 20, () => markVolumeAsUnread('v')),
      30,
      20
    );
    expect(merge(readAgain, finished)).toMatchObject({ completed: false, completedAt: undefined });
  });

  it('a finish after the un-read is a finish again', () => {
    const unread = on(finished, 20, () => markVolumeAsUnread('v'));
    const again = turn(turn(unread, 25, 1), 90, PAGES);
    const stale = turn(turn(unread, 26, 2), 95, 3);
    expect(mergeAll(stale, again, finished)).toMatchObject({
      progress: 3,
      completed: true,
      completedAt: iso(90)
    });
  });

  it('by an older client: its record cannot be told from a stale one, so the un-read is kept', () => {
    const readAgain = older({ progress: 20, chars: 200, lastProgressUpdate: iso(30) });
    expect(merge(readAgain, finished)).toMatchObject({ completed: false, completedAt: undefined });
    // Updated since, and read on.
    expect(merge(turn(readAgain, 40, 21), finished)).toMatchObject({
      completed: false,
      completedAt: undefined
    });
  });
});

it('an un-read by an older client stands when its page was adopted here first', () => {
  const finished = turn(undefined, 10, PAGES);
  const adopted = on(finished, 31, () => adoptPosition('v', 20, 200, false, at(30)));
  expect(adopted).toMatchObject({ progress: 20, completed: true });
  const unread = older({
    progress: 20,
    chars: 200,
    addedOn: iso(0),
    lastProgressUpdate: iso(30)
  });
  const merged = merge(adopted, unread);
  expect(merged.completed).toBe(false);
  expect(merged.completedAt).toBeUndefined();
});

it('a look back made before the update does not move the finish past an un-read', () => {
  const lookedBack = older({
    progress: 50,
    chars: 500,
    completed: true,
    completedAt: iso(10),
    addedOn: iso(0),
    lastProgressUpdate: iso(40)
  });
  const turned = turn(lookedBack, 50, 51);
  const unread = on(older({ ...lookedBack, lastProgressUpdate: iso(10) }), 20, () =>
    markVolumeAsUnread('v')
  );
  expect(merge(turned, unread).completed).toBe(false);
});

it('a file an older client rewrote, without the stamps, gets them back', () => {
  const unread = turn(
    on(finished, 20, () => markVolumeAsUnread('v')),
    30,
    20
  );
  for (const record of [synced, finished, unread]) {
    const rewritten = older({ ...record, finishUpdate: undefined });
    expect(bytes(merge(rewritten, record))).toBe(bytes(record));
  }
});

describe('a finish taken back', () => {
  it('within minutes stays taken back, and keeps its date', () => {
    const back = turn(finished, 12, 150);
    const taken = { completed: false, completedAt: iso(10) };
    expect(merge(back, finished)).toMatchObject({ ...taken, progress: 150 });
    expect(mergeAll(back, finished, turn(synced, 60, 41))).toMatchObject({
      ...taken,
      progress: 41
    });
  });

  it('by a look-up visit whose last page had gone up leaves nothing behind', () => {
    const { progress, chars, completed, completedAt } = synced;
    const home = on(turn(synced, 10, PAGES), 11, () =>
      restoreVolumePosition('v', { progress, chars, completed, completedAt }, at(10) + 1, {
        announce: true
      })
    );
    expect(merge(home, finished)).toMatchObject({
      progress: 40,
      completed: false,
      completedAt: undefined
    });
    const next = turn(home, 20, 41);
    expect(merge(next, finished)).toMatchObject({ completed: false, completedAt: undefined });
  });
});

it('two copies of one position settle on one finish, whichever is merged into which', () => {
  const stamps = [undefined, iso(1), iso(2), iso(3)];
  const copies: FinishLike[] = [true, false].flatMap((completed) =>
    stamps.flatMap((completedAt) =>
      stamps.flatMap((finishUpdate) =>
        [undefined, iso(0)].map((addedOn) => ({
          completed,
          completedAt,
          finishUpdate,
          addedOn,
          lastProgressUpdate: iso(3)
        }))
      )
    )
  );
  const finish = (side: FinishLike) => `${side.completed} ${side.completedAt}`;
  const unsettled: unknown[] = [];
  for (const a of copies) {
    for (const b of copies) {
      const merged = { ...a, ...mergeFinish(a, b, true) };
      const others = [
        mergeFinish(b, a, true),
        ...[a, b].flatMap((side) => [
          mergeFinish(merged, side, true),
          mergeFinish(side, merged, true)
        ])
      ];
      if (others.some((other) => finish(other) !== finish(merged))) unsettled.push({ a, b });
    }
  }
  expect(unsettled).toEqual([]);
});
