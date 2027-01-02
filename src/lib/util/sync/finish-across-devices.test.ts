/**
 * #304, between devices: a finish survives a device that never heard of it, and
 * what was un-read stays un-read. The records are what the real writers leave
 * behind on each device; the merge is the one every sync runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

vi.mock('$app/env', () => ({ browser: true }));
vi.mock('#lib/catalog/db.js', () => ({
  db: { volumes: { get: vi.fn().mockResolvedValue(undefined), bulkGet: vi.fn(async () => []) } }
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
  markVolumeAsComplete,
  markVolumeAsUnread,
  reopenGrownVolume,
  updateProgress,
  updateVolumeSetting,
  volumesWithTrash
} from '#lib/settings/volume-data.js';
import type { PageTotal } from '#lib/catalog/volume-state.js';
import { updateVolumeStats } from '#lib/util/volume-editor.js';
import { _resetHistoryTurns, _setHistoryTurnsForTest } from '#lib/reading-history/turns-store.js';
import { unifiedSyncService } from './unified-sync-service';

const PAGES = 200;
const at = (minute: number) => Date.parse('2026-10-05T10:00:00.000Z') + minute * 60_000;
const iso = (minute: number) => new Date(at(minute)).toISOString();

type Copy = VolumeData | undefined;

/** The device's record after `act`, done at `minute`. */
function on(record: Copy, minute: number, act: () => void): VolumeData {
  vi.setSystemTime(at(minute));
  volumesWithTrash.set(record ? { v: record } : {});
  act();
  return get(volumesWithTrash).v;
}
const turn = (record: Copy, minute: number, page: number, mayGrow = false) =>
  on(record, minute, () => {
    const total = mayGrow ? { soFar: PAGES } : PAGES;
    updateProgress('v', page, page * 10, page >= PAGES - 1, total);
  });
/** "Jump" to the volume's end, where another device was at `readAt`. */
const jumpToEnd = (record: Copy, minute: number, readAt: number) =>
  on(record, minute, () => jumpToPosition('v', PAGES, 2000, true, at(readAt), PAGES));
const adopt = (record: Copy, from: VolumeData, completed?: boolean) =>
  on(record, 500, () =>
    adoptPosition('v', from.progress, from.chars, completed, Date.parse(from.lastProgressUpdate))
  );
const unread = (record: Copy, minute: number) => on(record, minute, () => markVolumeAsUnread('v'));
/** What an older client leaves of a record: every field but the new ones. */
const older = (record: VolumeData) =>
  new VolumeData({
    ...record,
    finishClearedAt: undefined,
    finishedPages: undefined,
    beforeMark: undefined
  } as object);

const bytes = (record: VolumeData) => JSON.stringify(record);
const mergeInto = (local: VolumeData, cloud: VolumeData): VolumeData =>
  (unifiedSyncService as any).mergeVolumeData({ v: local }, { v: cloud }).v;

/** Merged, the same whichever side is local, and settled at once on both. */
function merge(a: VolumeData, b: VolumeData): VolumeData {
  const merged = mergeInto(a, b);
  expect(bytes(mergeInto(b, a))).toBe(bytes(merged));
  for (const side of [a, b]) expect(bytes(mergeInto(side, merged))).toBe(bytes(merged));
  return merged;
}

/** Page 40, synced to every device; then one of them reads to the end. */
let synced: VolumeData;
let finished: VolumeData;
const FINISH = { completed: true, completedAt: iso(10) };
const NONE = { completed: false, completedAt: undefined };

beforeEach(() => {
  vi.useFakeTimers();
  synced = turn(
    on(undefined, 0, () => initializeVolume('v')),
    1,
    40
  );
  finished = turn(synced, 10, PAGES);
  expect(finished).toMatchObject(FINISH);
});
afterEach(() => {
  vi.useRealTimers();
  _resetHistoryTurns();
});

describe('a finish outlives a device that never heard of it', () => {
  it('whose record was made from positions.json', () => {
    expect(merge(adopt(undefined, finished), finished)).toMatchObject(FINISH);
    // Also from a look back whose own record is still to come.
    const back = turn(finished, 40, 30);
    const adopted = adopt(synced, back);
    expect(merge(adopted, finished)).toMatchObject({ ...FINISH, progress: 30 });
    expect(merge(turn(adopted, 501, 31), finished)).toMatchObject({ ...FINISH, progress: 31 });
  });

  it('that turns a page, and the next one within minutes', () => {
    const merged = merge(turn(synced, 12, 41), finished);
    expect(merged).toMatchObject({ ...FINISH, progress: 41, lastProgressUpdate: iso(12) });
    expect(turn(merged, 13, 42)).toMatchObject({ ...FINISH, progress: 42 });
    // The cover toggle moves the page without a page count.
    expect(on(merged, 13, () => updateProgress('v', 40))).toMatchObject(FINISH);
    expect(on(merged, 13, () => jumpToPosition('v', 30, 300, false, at(1), PAGES))).toMatchObject(
      FINISH
    );
    // A second such device.
    expect(merge(turn(synced, 60, 43), merged)).toMatchObject({ ...FINISH, progress: 43 });
  });

  it('and the finish is its own once it reads to the end', () => {
    const readOn = turn(merge(turn(synced, 12, 41), finished), 90, PAGES);
    const missed = unread(finished, 20);
    expect(merge(readOn, missed)).toMatchObject(FINISH);
  });

  it('that answers "Jump", or adopts a page before the end', () => {
    const jumped = on(finished, 60, () => jumpToPosition('v', 120, 1200, false, at(1), PAGES));
    expect(jumped).toMatchObject({ ...FINISH, progress: 120 });
    const elsewhere = turn(synced, 60, 120);
    expect(adopt(finished, elsewhere, false)).toMatchObject({ ...FINISH, progress: 120 });
    expect(merge(adopt(finished, elsewhere, false), elsewhere)).toMatchObject(FINISH);
  });

  it('nor is it lost to a "Jump" to the end, which only guesses its date', () => {
    const jumped = on(synced, 60, () => jumpToPosition('v', PAGES, 2000, true, at(10), PAGES));
    expect(jumped).toMatchObject(FINISH);
    const merged = merge(jumped, finished);
    expect(merged).toMatchObject({ ...FINISH, lastProgressUpdate: iso(60) });
    expect(merge(turn(synced, 70, 41), merged)).toMatchObject({ ...FINISH, progress: 41 });
    // Nor to an older client's copy from before the "Jump".
    expect(merge(merged, older(turn(synced, 50, 41)))).toMatchObject(FINISH);
    // Nor to a page turn of an older version on the device that jumps.
    const jumpedFrom = jumpToEnd(older(turn(synced, 30, 41)), 60, 10);
    expect(merge(jumpedFrom, adopt(synced, jumpedFrom))).toMatchObject(FINISH);
    expect(merge(turn(synced, 70, 41), merge(jumpedFrom, finished))).toMatchObject(FINISH);
  });

  it('nor to a "Jump" to a later look at the end: the date is the one of the finish', () => {
    const lookedAgain = turn(turn(finished, 40, 150), 45, PAGES);
    expect(lookedAgain).toMatchObject({ ...FINISH, lastProgressUpdate: iso(45) });
    const jumped = jumpToEnd(synced, 60, 45);
    expect(jumped).toMatchObject({ completed: true, completedAt: iso(45) });
    const merged = merge(jumped, lookedAgain);
    expect(merged).toMatchObject({ ...FINISH, lastProgressUpdate: iso(60) });
    // A device that missed all of it.
    expect(merge(turn(synced, 70, 41), merged)).toMatchObject({ ...FINISH, progress: 41 });
    // It is borrowed: where it was taken back since, the later look at the end remains.
    const unreadThere = unread(finished, 30);
    const guessed = { completed: true, completedAt: iso(45) };
    expect(merge(merged, unreadThere)).toMatchObject(guessed);
    // Also where the device that jumps knows of that.
    const jumpedSince = jumpToEnd(unreadThere, 60, 45);
    expect(merge(jumpedSince, lookedAgain)).toMatchObject(guessed);
    expect(merge(turn(synced, 70, 41), merge(jumpedSince, finished))).toMatchObject(NONE);
  });

  it('but not an older client that turned the last page: its word stands', () => {
    const stale = older(turn(synced, 60, 41));
    expect(merge(adopt(finished, stale), stale)).toMatchObject({ ...NONE, progress: 41 });
    // Also where the page it went on to was adopted in the open reader.
    const adopted = adopt(finished, turn(stale, 65, 42), false);
    expect(merge(adopted, stale)).toMatchObject({ ...NONE, progress: 42 });
    // It may have un-read the volume, so a turn made here since brings nothing back.
    expect(merge(turn(stale, 70, 42), finished)).toMatchObject(NONE);
    expect(merge(merge(turn(synced, 70, 42), stale), finished)).toMatchObject(NONE);
  });
});

describe('what was taken back stays so', () => {
  const ways: Array<[string, () => void]> = [
    ['Mark as unread', () => markVolumeAsUnread('v')],
    ['Restart series', () => archiveAndResetVolumes(['v'])],
    ['a missed restart', () => applyMissedRestart('v', at(19))],
    ['the volume editor', () => updateVolumeStats('v', { completed: false, progress: 0 })],
    [
      'forget, then opened again',
      () => {
        deleteVolume('v');
        initializeVolume('v');
      }
    ]
  ];

  it.each(ways)('by %s', (_name, act) => {
    const taken = on(finished, 20, act);
    const readAgain = turn(taken, 30, 20);
    expect(merge(readAgain, finished)).toMatchObject({ ...NONE, progress: 20 });

    // A device that missed both, before and after it hears of the finish.
    const stale = turn(synced, 40, 41);
    expect(merge(merge(stale, readAgain), finished)).toMatchObject({ ...NONE, progress: 41 });
    expect(merge(merge(stale, finished), readAgain)).toMatchObject({ ...NONE, progress: 41 });

    // Its page adopted before the record: new here, or finished here, open or closed.
    for (const adopted of [
      adopt(undefined, readAgain),
      adopt(undefined, readAgain, false),
      adopt(finished, readAgain, false),
      adopt(finished, readAgain),
      adopt(adopt(finished, readAgain), turn(readAgain, 35, 21))
    ]) {
      expect(merge(adopted, readAgain)).toMatchObject(NONE);
      expect(merge(merge(adopted, finished), readAgain)).toMatchObject(NONE);
    }
  });

  it('by a device that never saw the finish', () => {
    expect(merge(turn(unread(synced, 20), 30, 5), finished)).toMatchObject(NONE);
  });

  it('by paging back within minutes, which keeps the date', () => {
    const back = turn(finished, 12, 150);
    expect(back).toMatchObject({ completed: false, completedAt: iso(10) });
    const stale = merge(turn(synced, 13, 41), finished);
    expect(merge(stale, back)).toMatchObject({ completed: false, completedAt: iso(10) });
    expect(merge(adopt(finished, back, false), back)).toMatchObject({ completed: false });
    const jumped = on(finished, 12, () => jumpToPosition('v', 150, 1500, false, at(1), PAGES));
    expect(jumped).toMatchObject({ completed: false, completedAt: iso(10) });
  });

  it('also a finish without a date, where another device moved to the page read since', () => {
    const undated = new VolumeData({ ...finished, completedAt: undefined } as object);
    const readAgain = turn(unread(undated, 20), 25, 20);
    const jumped = on(undated, 40, () => jumpToPosition('v', 20, 200, false, at(25), PAGES));
    const readOn = turn(adopt(undated, readAgain, false), 40, 21);
    for (const elsewhere of [jumped, readOn]) {
      expect(merge(elsewhere, readAgain)).toMatchObject(NONE);
    }
  });

  it('by reading on after a mark made by mistake and the page set back', () => {
    const marked = on(synced, 60, () => markVolumeAsComplete('v', PAGES, 2000));
    const setBack = on(marked, 61, () => updateVolumeStats('v', { progress: 40, chars: 400 }));
    expect(turn(setBack, 62, 41)).toMatchObject({ completed: false, progress: 41, chars: 410 });
    expect(merge(turn(setBack, 62, 41), marked)).toMatchObject({ completed: false });
  });

  it('also where "Jump" followed the volume to its end, and then the un-read back', () => {
    const jump = (record: Copy, minute: number, to: VolumeData) =>
      on(record, minute, () => {
        const { progress, chars, lastProgressUpdate } = to;
        jumpToPosition(
          'v',
          progress,
          chars,
          progress >= PAGES - 1,
          Date.parse(lastProgressUpdate),
          PAGES
        );
      });
    const readAgain = turn(unread(finished, 20), 30, 20);
    const jumped = jump(jump(synced, 15, finished), 40, readAgain);
    expect(merge(jumped, readAgain)).toMatchObject({ ...NONE, progress: 20 });
  });

  it('by a re-read under way, whatever finish turns up from before it', () => {
    const pages = Array.from({ length: PAGES / 2 }, (_, i) => i + 1);
    const minute = (page: number) => 1000 + page / 2;
    _setHistoryTurnsForTest(
      new Map([['v', pages.map((page) => [at(minute(page)), page, page * 10])]])
    );
    const reading = pages.reduce((record, page) => turn(record, minute(page), page), finished);
    expect(reading).toMatchObject({ completed: false, completedAt: iso(10) });
    expect(merge(reading, turn(synced, 14, PAGES))).toMatchObject({ completed: false });
  });

  it('by "Mark as unread" after a "Jump" to the end', () => {
    const taken = unread(jumpToEnd(synced, 60, 45), 70);
    expect(merge(taken, turn(turn(finished, 40, 150), 45, PAGES))).toMatchObject(NONE);
  });

  it('by a forget, where another device had gone to the end by "Jump"', () => {
    const jumped = jumpToEnd(synced, 15, 10);
    const forgotten = on(finished, 20, () => deleteVolume('v'));
    const readAgain = merge(turn(forgotten, 30, 20), jumped);
    expect(readAgain).toMatchObject({ ...NONE, progress: 20 });
    expect(merge(adopt(jumped, readAgain), readAgain)).toMatchObject(NONE);
  });

  it('by a forget, where another device knew of the finish from a position alone', () => {
    const forgotten = on(finished, 20, () => {
      deleteVolume('v');
      initializeVolume('v');
    });
    const readAgain = turn(forgotten, 30, 20);
    for (const guessed of [adopt(synced, finished, true), jumpToEnd(synced, 15, 10)]) {
      expect(guessed).toMatchObject(FINISH);
      expect(merge(adopt(guessed, readAgain), readAgain)).toMatchObject({ ...NONE, progress: 20 });
    }
  });

  it('also from a volume finished again under the old date, where another device missed that', () => {
    const back = turn(finished, 12, 150);
    const again = turn(back, 90, PAGES);
    expect(again).toMatchObject(FINISH);
    const elsewhere = turn(back, 100, 151);
    expect(merge(adopt(again, elsewhere), elsewhere)).toMatchObject({ completed: false });
  });

  it('by a second reading under way, which also dates the finish anew at its end', () => {
    _setHistoryTurnsForTest(
      new Map([
        [
          'v',
          Array.from({ length: 60 }, (_, i): [number, number, number] => [
            at(100 + i),
            i + 1,
            (i + 1) * 10
          ])
        ]
      ])
    );
    const reading = turn(finished, 160, 61);
    const underWay = { completed: false, progress: 61 };
    expect(reading).toMatchObject(underWay);
    expect(merge(adopt(finished, reading), reading)).toMatchObject(underWay);
    const again = turn(reading, 300, PAGES);
    const dated = { completed: true, completedAt: iso(300) };
    expect(merge(adopt(finished, again), again)).toMatchObject(dated);
  });

  it('and a finish made after it counts', () => {
    const again = turn(turn(unread(finished, 20), 25, 1), 90, PAGES);
    expect(merge(turn(unread(finished, 20), 95, 3), again)).toMatchObject({
      progress: 3,
      completed: true,
      completedAt: iso(90)
    });
  });

  it('nor does the last page of a device that missed it date a new finish', () => {
    const readAgain = turn(unread(finished, 20), 60, 20);
    const again = turn(turn(finished, 24, 190), 25, PAGES);
    expect(merge(readAgain, adopt(synced, again, true))).toMatchObject(NONE);
  });
});

describe('a finish of a folder that was still being filled', () => {
  /** Read to the end of the 45 pages there were. */
  const soFar = () => on(synced, 10, () => updateProgress('v', 45, 0, true, { soFar: 45 }));
  const grown = (record: VolumeData, minute: number, total: PageTotal = PAGES) =>
    on(record, minute, () => reopenGrownVolume('v', total));

  it('brings its page count to a device that never heard of it, which takes both back', () => {
    const merged = merge(turn(synced, 12, 41), soFar());
    expect(merged).toMatchObject({ ...FINISH, progress: 41, finishedPages: 45 });
    const opened = grown(merged, 20);
    expect(opened).toMatchObject({ ...NONE, progress: 41 });
    expect(merge(opened, soFar())).toMatchObject(NONE);
  });

  it('once taken back stays so, also beside a finish that was borrowed', () => {
    const reopened = grown(soFar(), 60);
    expect(reopened).toMatchObject({ ...NONE, finishClearedAt: iso(10) });
    expect(bytes(reopened)).not.toContain('finishedPages');
    expect(merge(reopened, soFar())).toMatchObject(NONE);
    const borrowed = merge(turn(synced, 70, 44), soFar());
    expect(borrowed).toMatchObject({ ...FINISH, progress: 44 });
    expect(merge(borrowed, reopened)).toMatchObject({ ...NONE, progress: 44 });
    // The real end, read afterwards, is a finish like any other.
    expect(merge(turn(reopened, 90, PAGES), soFar())).toMatchObject({
      completed: true,
      completedAt: iso(90)
    });
  });

  it('takes back that finish alone, not one of the whole that it has not heard of', () => {
    const phone = turn(grown(soFar(), 20), 25, PAGES);
    expect(phone).toMatchObject({ completed: true, completedAt: iso(25) });
    // Its upload is still to come when the other device opens the volume and reads there.
    const tablet = turn(grown(soFar(), 60), 61, 44);
    expect(tablet).toMatchObject({ ...NONE, progress: 44 });
    expect(merge(tablet, phone)).toMatchObject({
      completed: true,
      completedAt: iso(25),
      progress: 44,
      lastProgressUpdate: iso(61)
    });
    // Turned back within minutes there, it was taken back by the reader: that stays so.
    const back = turn(phone, 27, 150);
    expect(merge(turn(tablet, 62, 45), back)).toMatchObject({ completed: false, progress: 45 });
  });

  it('gives way to the finish of the whole on the page that device went to since', () => {
    const phone = turn(turn(grown(soFar(), 20), 25, PAGES, true), 40, 9, true);
    expect(phone).toMatchObject({ completed: true, completedAt: iso(25), progress: 9 });
    // Moved there with the volume closed: nobody has counted its pages.
    const moved = adopt(soFar(), phone);
    expect(moved).toMatchObject({ ...FINISH, progress: 9, finishedPages: 45 });
    expect(merge(moved, phone)).toMatchObject({ completed: true, completedAt: iso(25) });
    expect(merge(grown(moved, 60), phone)).toMatchObject({ completed: true, completedAt: iso(25) });
  });

  it('is replaced by the finish of the whole where that device left its place', () => {
    const phone = turn(grown(soFar(), 20), 25, PAGES, true);
    const place = (record: Copy, completed?: boolean, total?: PageTotal) =>
      on(record, 60, () => adoptPosition('v', PAGES, 2000, completed, at(25), total));
    // The volume closed; open, its new pages not listed yet; open, with all of them.
    for (const moved of [
      place(soFar()),
      place(soFar(), false, { soFar: 45 }),
      place(soFar(), true, { soFar: PAGES })
    ]) {
      const opened = grown(moved, 61, { soFar: PAGES });
      expect(opened).toMatchObject({ completed: true, completedAt: iso(25), finishedPages: PAGES });
      expect(merge(opened, phone).completedAt).toBe(iso(25));
      expect(merge(turn(opened, 62, PAGES - 1, true), phone)).toMatchObject({
        completed: true,
        completedAt: iso(25),
        progress: PAGES - 1
      });
    }
  });

  it('is dropped beside a place at the real end, and only it is taken back', () => {
    const phone = turn(grown(soFar(), 20), 25, PAGES, true);
    const jumped = (total: PageTotal) =>
      on(synced, 60, () => jumpToPosition('v', PAGES, 2000, true, at(25), total));
    const counted = merge(jumped({ soFar: PAGES }), soFar());
    expect(counted).toMatchObject({ completedAt: iso(25), finishedPages: PAGES });

    // Without a count the place may be the end of the same pages: the finish stays.
    const unsure = merge(jumped(PAGES), soFar());
    expect(unsure).toMatchObject({ ...FINISH, finishGuessedAt: iso(25), finishedPages: 45 });
    const opened = grown(unsure, 70, { soFar: PAGES });
    expect(opened).toMatchObject({ completed: true, completedAt: iso(25), finishedPages: PAGES });
    // Paged back first, the place tells nothing; the finish made there is still to come.
    const paged = on(unsure, 61, () => updateProgress('v', 9, 90));
    expect(paged).toMatchObject({ ...FINISH, progress: 9, finishGuessedAt: iso(25) });
    const reopened = grown(paged, 70, { soFar: PAGES });
    expect(reopened).toMatchObject({ ...NONE, finishClearedAt: iso(10) });
    expect(merge(reopened, phone)).toMatchObject({ completed: true, completedAt: iso(25) });
  });

  it('leaves no count behind when it is un-read, reset or replaced', () => {
    for (const act of [
      () => markVolumeAsUnread('v'),
      () => archiveAndResetVolumes(['v']),
      () => updateVolumeStats('v', { completed: false })
    ]) {
      expect(bytes(on(soFar(), 60, act))).not.toContain('finishedPages');
    }
    const whole = on(synced, 80, () => updateProgress('v', PAGES, 2000, true, PAGES));
    expect(merge(whole, soFar()).finishedPages).toBeUndefined();
  });

  it('settles beside a copy on the same page whose count is gone or another', () => {
    const other = (finishedPages?: number) => new VolumeData({ ...soFar(), finishedPages });
    for (const copy of [older(soFar()), other(), other(46)]) merge(soFar(), copy);
    // Also where both say when a finish was taken back.
    const jumped = (soFar?: number, readAt = 10, timeReadInMinutes = 0) =>
      on(new VolumeData({ ...synced, timeReadInMinutes }), 60, () =>
        jumpToPosition('v', 45, 0, true, at(readAt), soFar === undefined ? 45 : { soFar })
      );
    expect(merge(jumped(45), jumped()).finishedPages).toBeUndefined();
    merge(jumped(45), jumped(46));
    // The later finish, and the record of either: its count picks neither.
    for (const minutes of [5, 9]) merge(jumped(45, 10, 7), jumped(undefined, 12, minutes));
    const back = on(soFar(), 12, () => updateProgress('v', 20, 200, false, { soFar: 45 }));
    expect(back).toMatchObject({ completed: false, finishedPages: 45 });
    merge(back, new VolumeData({ ...back, finishedPages: undefined }));
  });
});

describe('two or three devices settle on one record', () => {
  /** Devices that sync through one file; those in `old` run an older client. */
  function fleet(devices: Copy[], old: number[] = []) {
    let cloud: Copy;
    let uploads = 0;
    const sync = (i: number) => {
      const [local, seen] = [devices[i], cloud].map((copy) =>
        copy && old.includes(i) ? older(copy) : copy
      );
      devices[i] = local && seen ? mergeInto(local, seen) : (local ?? seen);
      if (devices[i] && (!seen || bytes(devices[i]!) !== bytes(seen))) {
        cloud = devices[i];
        uploads++;
      }
    };
    const settle = () => {
      for (let round = 0; round < 3; round++) devices.forEach((_, i) => sync(i));
      uploads = 0;
      devices.forEach((_, i) => sync(i));
      expect(uploads).toBe(0);
      for (const copy of devices) {
        expect(old.length ? older(copy!) : copy).toEqual(
          old.length ? older(devices[0]!) : devices[0]
        );
      }
      return devices[0];
    };
    return { sync, settle };
  }

  /** Three devices settle on `expected` whoever syncs first. */
  function inAnyOrder(three: VolumeData[], expected: object) {
    for (const order of [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0]
    ]) {
      expect(fleet(order.map((i) => three[i])).settle(), `${order}`).toMatchObject(expected);
    }
  }

  it('on the same page, whatever each knows of its finish', () => {
    const other = turn(synced, 14, PAGES);
    const kept = adopt(merge(turn(synced, 12, 41), finished), other);
    const guessed = adopt(synced, other, true);
    expect(fleet([guessed, kept, other]).settle()).toMatchObject({
      completed: true,
      completedAt: iso(14)
    });
  });

  it('on the date of the finish, not the one a "Jump" guessed, whoever syncs first', () => {
    const lookedAgain = turn(turn(finished, 40, 150), 45, PAGES);
    const jumped = jumpToEnd(synced, 60, 45);
    const nothing = adopt(synced, jumped);
    expect(nothing).toMatchObject({ completed: false, finishClearedAt: new Date(0).toISOString() });
    inAnyOrder([jumped, lookedAgain, nothing], FINISH);
    // Beside a copy that knows of nothing, the guess is all there is.
    expect(merge(jumped, nothing)).toMatchObject({ completed: true, completedAt: iso(45) });
  });

  it('that stays finished where a "Jump" guessed so after the finish was taken back', () => {
    const guessed = { completed: true, completedAt: iso(45) };
    const lookedAgain = turn(turn(finished, 40, 150), 45, PAGES);
    const jumped = jumpToEnd(synced, 60, 45);
    // An older client's page turn may have taken the finish of minute 10 back.
    const olderTurn = older(turn(synced, 30, 41));
    inAnyOrder([lookedAgain, jumped, olderTurn], { completed: true });
    inAnyOrder([lookedAgain, jumped, adopt(olderTurn, jumped)], guessed);

    const unreadThere = unread(finished, 20);
    const jumpedSince = jumpToEnd(unreadThere, 60, 45);
    inAnyOrder([finished, unreadThere, jumpedSince], guessed);

    // In progress since before `finishClearedAt`: the page was adopted elsewhere.
    const inProgress = older(synced);
    const jumpedFrom = jumpToEnd(inProgress, 60, 45);
    expect(merge(jumpedFrom, adopt(inProgress, jumpedFrom))).toMatchObject(guessed);
  });

  it('that stays finished on a guess as 1.12.4 writes it: no field, both dates the same', () => {
    const guessed = { completed: true, completedAt: iso(45) };
    const { finishGuessedAt, ...rest } = jumpToEnd(synced, 60, 45);
    expect(finishGuessedAt).toBe(iso(45));
    const jumped = new VolumeData({ ...rest, finishClearedAt: iso(45) } as object);
    expect(jumped.finishGuessedAt).toBe(iso(45));
    inAnyOrder([jumped, turn(synced, 30, 41), adopt(synced, jumped)], guessed);
    inAnyOrder([jumped, unread(finished, 20), finished], guessed);
    // Un-read since: that goes with it, too.
    inAnyOrder([jumped, unread(jumped, 70), synced], NONE);
  });

  it('beside 1.12.4, which reads a guess as its own and drops what stands beside it', () => {
    const guessed = { completed: true, completedAt: iso(45) };
    const file = (record: VolumeData) => JSON.parse(bytes(record));
    const through1124 = (record: VolumeData) =>
      new VolumeData({ ...file(record), besideGuess: undefined });
    const lookedAgain = turn(turn(finished, 40, 150), 45, PAGES);
    const jumped = jumpToEnd(synced, 60, 45);
    const dated = merge(jumped, lookedAgain);
    expect(dated).toMatchObject(FINISH);
    for (const record of [jumped, dated]) {
      expect(file(record)).toMatchObject({ ...guessed, finishClearedAt: iso(45) });
      expect(file(record)).not.toHaveProperty('finishGuessedAt');
      expect(new VolumeData(file(record))).toEqual(record);
      expect(through1124(record)).toMatchObject({ ...guessed, finishGuessedAt: iso(45) });
    }
    // Nothing is taken back by it: the finish from before the guess gives its date.
    inAnyOrder([through1124(dated), dated, synced], FINISH);
    inAnyOrder([through1124(jumped), lookedAgain, turn(synced, 30, 41)], FINISH);
    expect(merge(turn(through1124(jumped), 46, 150), finished)).toMatchObject({ completed: false });
    // Of two copies of one page both versions pick the same one.
    for (const [mine, theirs] of [
      [3, 7],
      [7, 3]
    ]) {
      const a = new VolumeData({ ...dated, timeReadInMinutes: mine } as object);
      const b = new VolumeData({ ...jumped, timeReadInMinutes: theirs } as object);
      const picked = merge(through1124(a), through1124(b)).timeReadInMinutes;
      expect(merge(a, b)).toMatchObject({ ...FINISH, timeReadInMinutes: picked });
    }
    // Any other pair of dates stays as that version wrote it, or both would upload for ever.
    const other = { completed: true, completedAt: iso(10), finishClearedAt: iso(12) };
    expect(file(new VolumeData({ ...file(synced), ...other }))).toMatchObject(other);
  });

  it('on one page, where a finish, a guess and an un-read bear the same time', () => {
    const jumped = jumpToEnd(synced, 60, 45);
    const borrowed = merge(turn(synced, 50, 41), turn(synced, 45, PAGES));
    inAnyOrder([jumped, adopt(borrowed, jumped), adopt(unread(synced, 45), jumped)], NONE);
  });

  it('after a forget, on the last page a "Jump" went to since', () => {
    const forgotten = on(synced, 20, () => deleteVolume('v'));
    const jumped = on(synced, 60, () => jumpToPosition('v', PAGES, 2000, true, at(10), PAGES));
    const devices = [mergeInto(jumped, forgotten), mergeInto(jumped, forgotten), jumped];
    expect(fleet(devices).settle()).toMatchObject({ completed: true, progress: PAGES });
  });

  it('on a page all three adopted: finished, guessed finished and un-read since', () => {
    const borrowed = merge(turn(synced, 15, 41), finished);
    const guessed = adopt(
      synced,
      on(finished, 12, () => {}),
      true
    );
    const readAgain = turn(unread(finished, 30), 100, 3);
    const devices = [readAgain, adopt(guessed, readAgain), adopt(borrowed, readAgain)];
    for (const order of [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0]
    ]) {
      expect(fleet(order.map((i) => devices[i])).settle()).toMatchObject({ ...NONE, progress: 3 });
    }
  });

  it('un-read on one, whoever syncs first, where the others saw the page read since', () => {
    const readAgain = turn(unread(finished, 20), 30, 20);
    const adopted = adopt(finished, readAgain);
    // It looked at the end and paged back, before the un-read.
    const peeked = adopt(turn(turn(synced, 15, PAGES), 16, 41), readAgain);
    for (const other of [finished, adopted, adopt(synced, readAgain), peeked]) {
      inAnyOrder([adopted, readAgain, other], { completed: false });
    }
    // Finished on a third one since, which had not heard of it: on that date.
    inAnyOrder([adopted, readAgain, turn(synced, 25, PAGES)], {
      completed: true,
      completedAt: iso(25)
    });
  });

  const marks: [string, () => void][] = [
    ['read', () => markVolumeAsComplete('v', PAGES, 2000)],
    ['unread', () => markVolumeAsUnread('v')]
  ];

  // A setting moves no stamp, so only the content orders the two copies, and an
  // older client sees no `beforeMark` in it.
  it.each(
    marks.flatMap(([name, mark]) =>
      [true, false].flatMap((rightToLeft) =>
        [[], [0], [1]].map((old) => ({ name, mark, rightToLeft, old }))
      )
    )
  )(
    'after Mark as $name and rightToLeft=$rightToLeft elsewhere, older clients: $old',
    ({ mark, rightToLeft, old }) => {
      const before = on(synced, 15, () => updateVolumeSetting('v', 'rightToLeft', !rightToLeft));
      const marked = on(before, 20, mark);
      const elsewhere = on(old.includes(1) ? older(marked) : marked, 30, () =>
        updateVolumeSetting('v', 'rightToLeft', rightToLeft)
      );
      fleet([old.includes(0) ? older(marked) : marked, elsewhere], old).settle();
    }
  );

  it('after Mark as read of a volume that an older client finished before', () => {
    const marked = on(synced, 32, () => markVolumeAsComplete('v', PAGES, 2000));
    // It adopts the page of a volume it finished, closed too.
    const elsewhere = older(adopt(finished, marked, true));
    expect(elsewhere.lastProgressUpdate).toBe(marked.lastProgressUpdate);
    fleet([marked, elsewhere], [1]).settle();
  });

  it('that keeps the page it stood on before a mark, where nothing else differs', () => {
    const marked = on(synced, 20, () => markVolumeAsUnread('v'));
    expect(marked.beforeMark).toBeDefined();
    expect(merge(marked, older(marked)).beforeMark).toEqual(marked.beforeMark);
  });

  function random(seed: number) {
    let state = seed;
    return (n: number) => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return (state >>> 16) % n;
    };
  }

  /** What the devices end up with; `ended` if one of them reached the end. */
  function history(seed: number, takeBack: boolean, growing = false) {
    const pick = random(seed);
    const devices: Copy[] = new Array(2 + (seed % 2)).fill(undefined);
    const { sync, settle } = fleet(devices);
    let pushed: VolumeData | undefined;
    let ended = false;
    const taking = [
      () => markVolumeAsUnread('v'),
      () => archiveAndResetVolumes(['v']),
      () => deleteVolume('v'),
      () => markVolumeAsComplete('v', PAGES, 2000),
      // The app changes a setting only in an open volume.
      () => {
        if (!get(volumesWithTrash).v.deletedOn) updateVolumeSetting('v', 'rightToLeft', !!pick(2));
      }
    ];
    for (let step = 1; step <= 14; step++) {
      // Slower than a finish settles, unless finishes may be taken back.
      const minute = step * (takeBack ? 4 : 11);
      const i = pick(devices.length);
      const act = pick(takeBack ? 10 : 8);
      const page = pick(3) ? 1 + pick(190) : PAGES;
      if (act < 3) sync(i);
      else if (act < 5) devices[i] = turn(devices[i], minute, page);
      else if (act < 6) devices[i] = turn(devices[i], minute, PAGES, growing && !!pick(2));
      else if (act < 8 && pushed) {
        // Moved, silently or by "Jump", to the page another device pushed last.
        const { progress, chars, lastProgressUpdate } = pushed;
        const readAt = Date.parse(lastProgressUpdate);
        const atEnd = progress === PAGES;
        devices[i] = on(devices[i], minute, () => {
          if (act < 7) adoptPosition('v', progress, chars, pick(2) ? atEnd : undefined, readAt);
          else if (devices[i]) {
            const total = growing && pick(2) ? { soFar: PAGES } : PAGES;
            jumpToPosition('v', progress, chars, atEnd, readAt, total);
          }
        });
      } else if (act >= 8 && devices[i]) devices[i] = on(devices[i], minute, taking[pick(5)]);
      ended ||= devices.some((record) => record?.completed);
      if (devices[i]?.progress && pick(2)) pushed = devices[i];
    }
    return { settled: settle(), ended };
  }

  it('after any history, and lose no finish nobody took back', () => {
    for (let seed = 1; seed <= 400; seed++) {
      history(seed, true);
      history(seed, true, true);
      expect(!!history(seed, false, true).settled?.completed).toBe(
        history(seed, false, true).ended
      );
      const { settled, ended } = history(seed, false);
      expect(!!settled?.completed, `seed ${seed}`).toBe(ended);
    }
  });

  it('that keeps a finish of as many pages as a guess without a count', () => {
    const counted = turn(synced, 10, PAGES, true);
    const jumped = merge(jumpToEnd(synced, 23, 12), counted);
    expect(jumped).toMatchObject({ ...FINISH, finishGuessedAt: iso(12), finishedPages: PAGES });
    // The guess goes with the page; the finish does not.
    expect(merge(jumped, turn(synced, 34, 141))).toMatchObject({ ...FINISH, progress: 141 });
  });

  /** A folder of 45 pages gets the rest at `filled`; whoever opens it counts its pages then. */
  function fillingFolder(seed: number) {
    const pick = random(seed);
    const devices: Copy[] = new Array(2 + (seed % 2)).fill(undefined);
    const { sync, settle } = fleet(devices);
    const filled = 11 * (3 + pick(8));
    let pushed: VolumeData | undefined;
    let end: string | undefined;
    const open = (i: number, minute: number, act = () => {}) => {
      const soFar = minute < filled ? 45 : PAGES;
      devices[i] = on(devices[i], minute, () => {
        reopenGrownVolume('v', { soFar });
        act();
      });
    };
    for (let step = 1; step <= 16; step++) {
      const [minute, i, act] = [step * 11, pick(devices.length), pick(8)];
      const pages = minute < filled ? 45 : PAGES;
      const page = pick(2) ? pages - pick(2) : 1 + pick(pages);
      if (act < 3) sync(i);
      else if (act < 7) {
        open(i, minute, () =>
          updateProgress('v', page, page * 10, page >= pages - 1, { soFar: pages })
        );
        if (pages === PAGES && page >= PAGES - 1) end = iso(minute);
      } else if (pushed) {
        const { progress, chars, lastProgressUpdate } = pushed;
        const [readAt, how] = [Date.parse(lastProgressUpdate), pick(4)];
        const [atEnd, total] = [progress >= pages - 1, { soFar: pages }];
        if (how === 0 || !devices[i]) devices[i] = adopt(devices[i], pushed);
        else {
          const move = how === 1 ? adoptPosition : jumpToPosition;
          open(i, minute, () => void move('v', progress, chars, atEnd, readAt, total));
        }
      }
      if (devices[i]?.progress && pick(2)) pushed = devices[i];
    }
    settle();
    devices.forEach((_, i) => open(i, 300 + i));
    return { settled: settle(), filled: iso(filled), end };
  }

  it('after any history of a folder that fills up: finished once its real end was read', () => {
    // The last ones lost the real end beside a guess and the finish of the part.
    const found = [1028309, 2024152, 3027341, 4013763, 4014235, 6001229, 6011001, 8005527];
    for (const seed of [...Array(600).keys(), ...found]) {
      const { settled, filled, end } = fillingFolder(seed);
      const story = `seed ${seed}: ${bytes(settled!)}`;
      expect(!!settled?.completed, story).toBe(!!end);
      // Never under the date of the part.
      if (settled?.completedAt) expect(settled.completedAt >= filled, story).toBe(true);
    }
  });
});
