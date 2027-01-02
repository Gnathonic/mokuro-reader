import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env', () => ({ browser: true }));

import { get } from 'svelte/store';
import {
  VolumeData,
  adoptPosition,
  applyMissedRestart,
  archiveAndResetVolumes,
  clearVolumes,
  deleteVolume,
  initializeVolume,
  jumpToPosition,
  markVolumeAsComplete,
  markVolumeAsUnread,
  parseVolumesFromJson,
  updateProgress,
  volumesWithTrash
} from '#lib/settings/volume-data.js';
import { updateVolumeStats } from '#lib/util/volume-editor.js';
import { historyDb } from './history-db';
import { recordEvent } from './record';
import {
  _resetReadingStatsForTests,
  figuresFor,
  flushReadingStats,
  initReadingStats,
  readingStats
} from './stats-store';
import { _resetHistoryTurns, loadHistoryTurns } from './turns-store';

/**
 * What a page edit in the volume editor does to the characters read (#224), on
 * the real history database and stats: 100 pages of 100 characters.
 */
const VOL = 'vol-a';
const PAGES = 100;
const CHARS = 100;
const MIN = 60_000;
const OLD = '2026-01-01T00:00:00.000Z';
let clock = 0;

/** A finish whose record does not say where its characters came from. */
const FINISHED = { progress: PAGES, chars: PAGES * CHARS, completed: true };

const record = () => get(volumesWithTrash)[VOL] ?? new VolumeData();

/** The reader showing pages `from`..`to`. */
async function read(from: number, to = from) {
  for (let p = from; p <= to; p++) {
    await recordEvent(
      {
        kind: 'page',
        volume: VOL,
        first_page: p,
        last_page: p,
        page_chars: [CHARS],
        chars_before: (p - 1) * CHARS,
        dwell_ms: MIN,
        layout: 'single',
        orientation: 'portrait',
        viewport: null
      },
      (clock += MIN)
    );
    updateProgress(VOL, p, p * CHARS, false, PAGES);
  }
}

const markRead = () => markVolumeAsComplete(VOL, PAGES, PAGES * CHARS);
const markUnread = () => markVolumeAsUnread(VOL);

/** The editor opened and saved, as the modal does it. */
async function setPage(progress: number, loadedProgress = record().progress) {
  const charsRead = (await figures()).read;
  updateVolumeStats(VOL, { progress, chars: progress * CHARS, loadedProgress, charsRead });
}
async function resetAll() {
  updateVolumeStats(VOL, { progress: 0, chars: 0, charsRead: (await figures()).read });
}

/** The characters read, and the page edits' share of them, once history holds everything. */
async function figures() {
  // `recordEvent` is fire-and-forget: another write on the same store comes after it.
  await recordEvent({ kind: 'adjust', volume: 'other', time_delta_ms: 0, chars_delta: 0 });
  await Promise.resolve();
  flushReadingStats();
  const events = await historyDb().reading_events.where('volume').equals(VOL).sortBy('seq');
  return {
    read: figuresFor(get(readingStats), VOL, record()).chars,
    edits: events.flatMap((e) => (e.kind === 'adjust' ? [e.chars_delta] : []))
  };
}

async function startOver() {
  clearVolumes();
  window.localStorage.clear();
  window.localStorage.setItem('reading-stats:baselines', 'done');
  _resetHistoryTurns();
  _resetReadingStatsForTests();
  await historyDb().reading_events.clear();
  await loadHistoryTurns();
  initReadingStats();
  flushReadingStats();
  clock = Date.now() - 1000 * MIN;
}

beforeEach(startOver);

describe('a page edit right after Mark as read / unread', () => {
  it.each([
    ['read', [markRead]],
    ['unread', [markUnread]],
    ['read, unread', [markRead, markUnread]],
    ['read, unread, read', [markRead, markUnread, markRead]]
  ])('%s: counts from the page before the mark', async (_name, marks) => {
    await read(1, 40);
    marks.forEach((mark) => mark());
    await setPage(40);
    expect(await figures()).toEqual({ read: 4000, edits: [] });
    expect(record()).toMatchObject({ progress: 40, chars: 4000 });

    marks.forEach((mark) => mark());
    await setPage(50);
    await setPage(40);
    expect(await figures()).toEqual({ read: 4000, edits: [1000, -1000] });
  });

  it('a volume never read counts from nothing, also after a reload', async () => {
    markRead();
    volumesWithTrash.set(parseVolumesFromJson(JSON.stringify(get(volumesWithTrash))));
    await setPage(10);
    expect(await figures()).toEqual({ read: 1000, edits: [1000] });
  });

  it('putting back the page of a look back in a finished volume takes nothing back', async () => {
    await read(1, PAGES);
    volumesWithTrash.set({ [VOL]: new VolumeData({ ...FINISHED, progress: 50 }) });
    markUnread();
    await setPage(50);
    expect(await figures()).toEqual({ read: 10_000, edits: [] });
    // Unfinished now, at page 50: the time left needs the characters up to it.
    expect(record()).toMatchObject({ progress: 50, chars: 5000, completed: false });
    // Nor does another page: all of it was read.
    await setPage(60);
    await setPage(50);
    expect(await figures()).toEqual({ read: 10_000, edits: [] });
  });

  it('Reset All takes back what was read, once', async () => {
    await read(1, 40);
    markRead();
    await resetAll();
    await setPage(10);
    expect(await figures()).toEqual({ read: 1000, edits: [-4000, 1000] });
  });

  it.each([
    ['Reset All', resetAll],
    ['a lower page', () => setPage(10)]
  ])(
    'once unread, %s leaves what was read, which reading again adds nothing to',
    async (_n, edit) => {
      await read(1, 40);
      markRead();
      markUnread();
      await edit();
      expect(await figures()).toEqual({ read: 4000, edits: [] });
      await setPage(30);
      expect(await figures()).toEqual({ read: 4000, edits: [] });
      await read(1, PAGES);
      expect(await figures()).toEqual({ read: 10_000, edits: [] });
    }
  );

  it('never counts twice what the stats have and the page before the mark did not show', async () => {
    await read(1, PAGES);
    await read(50);
    volumesWithTrash.set({ [VOL]: new VolumeData({ progress: 50, chars: 5000 }) });
    markRead();
    await setPage(80);
    expect(await figures()).toEqual({ read: 10_000, edits: [] });
    await setPage(90);
    expect(await figures()).toEqual({ read: 10_000, edits: [] });
  });

  it('a save that leaves the page alone keeps the mark', async () => {
    await read(1, 40);
    markRead();
    await setPage(PAGES);
    expect(record()).toMatchObject({ progress: PAGES, chars: PAGES * CHARS });
    await setPage(40);
    expect(await figures()).toEqual({ read: 4000, edits: [] });
  });

  it.each<[string, () => unknown, number]>([
    ['a page turn', () => updateProgress(VOL, 30, 3000), 3000],
    ['an adopted position', () => adoptPosition(VOL, 30, 3000, false, Date.now() + 1000), 3000],
    ['a Jump', () => jumpToPosition(VOL, 30, 3000, false), 3000],
    ['a restart', () => archiveAndResetVolumes([VOL]), 0],
    ['a missed restart', () => applyMissedRestart(VOL, Date.now()), 0],
    ['a restart once unread', () => (markUnread(), archiveAndResetVolumes([VOL])), 0],
    ['a forget', () => (deleteVolume(VOL), initializeVolume(VOL)), 0]
  ])('%s ends the mark', async (_name, move, from) => {
    await read(1, 20);
    markRead();
    move();
    await setPage(40);
    expect((await figures()).edits).toEqual([4000 - from]);
  });

  it('drops a malformed stored value', () => {
    for (const beforeMark of [40, null, { progress: 40 }, { progress: '40', chars: 4000 }]) {
      expect(VolumeData.fromJSON({ progress: 1, beforeMark }).beforeMark).toBeUndefined();
    }
  });
});

describe('Mark as unread takes back nothing, and counts only what the stats miss', () => {
  /** Marked read before `beforeMark` existed, or by an older client. */
  const oldMark = () => volumesWithTrash.set({ [VOL]: new VolumeData(FINISHED) });
  const adoptedMark = () => adoptPosition(VOL, PAGES, PAGES * CHARS, undefined, Date.now() + 1000);
  /** Marked read a day ago, then page 3 looked at: the finish and its characters hold. */
  async function markThenLook() {
    markRead();
    const completedAt = new Date(Date.now() - 1440 * MIN).toISOString();
    volumesWithTrash.set({ [VOL]: new VolumeData({ ...record(), completedAt }) });
    await read(3);
    expect(record()).toMatchObject({ progress: 3, chars: PAGES * CHARS, completed: true });
  }

  it.each<[string, () => unknown, number]>([
    ['an old mark', oldMark, 0],
    ['a mark adopted from another device', adoptedMark, 0],
    ['a mark, then a look at a page', markThenLook, 100],
    ['a volume really read', () => read(1, PAGES), 10_000]
  ])('%s', async (_name, finish, counted) => {
    await finish();
    markUnread();
    await setPage(40);
    const missing = Math.max(0, 4000 - counted);
    expect(await figures()).toEqual({ read: counted + missing, edits: missing ? [missing] : [] });

    await startOver();
    await finish();
    markUnread();
    await resetAll();
    expect(await figures()).toEqual({ read: counted, edits: [] });
  });

  it.each<[string, () => unknown]>([
    ['an old mark', oldMark],
    ['a mark adopted from another device', adoptedMark],
    ['a mark, then a look at a page', markThenLook],
    ['a volume really read', () => read(1, PAGES)]
  ])('%s: the last page set again counts what is missing', async (_name, finish) => {
    await finish();
    markUnread();
    await setPage(PAGES);
    expect((await figures()).read).toBe(10_000);
  });

  it('an old mark, Reset All, then the whole volume read counts all of it', async () => {
    oldMark();
    markUnread();
    await resetAll();
    await read(1, PAGES);
    expect(await figures()).toEqual({ read: 10_000, edits: [] });
  });

  it('an old mark after a restart leaves the pass before it alone', async () => {
    await read(1, PAGES);
    archiveAndResetVolumes([VOL]);
    volumesWithTrash.set({ [VOL]: new VolumeData({ ...record(), ...FINISHED }) });
    markUnread();
    await setPage(40);
    expect(await figures()).toEqual({ read: 14_000, edits: [4000] });
  });
});

it('Restart series leaves the stamp of a volume only marked unread alone', () => {
  markRead();
  markUnread();
  volumesWithTrash.set({ [VOL]: new VolumeData({ ...record(), lastProgressUpdate: OLD }) });
  archiveAndResetVolumes([VOL]);
  expect(record()).toMatchObject({ progress: 0, lastProgressUpdate: OLD, archivedReads: [] });
  expect(record().beforeMark).toBeUndefined();
});

it('a save that leaves the page alone never undoes a position synced meanwhile', async () => {
  await read(1, 20);
  adoptPosition(VOL, 30, 3000, false, Date.now() + 1000);
  const synced = record();
  await setPage(20, 20);
  expect((await figures()).edits).toEqual([]);
  expect(record()).toEqual(synced);
});

describe('any sequence', () => {
  type Step = ['read' | 'edit' | 'jump' | 'adopt', number] | ['reset' | 'restart', 0];
  /** Small seeded generator (mulberry32): a failure names its seed. */
  function random(seed: number) {
    return (below: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % below;
    };
  }
  function sequence(next: (below: number) => number): Step[] {
    const kinds = ['read', 'read', 'edit', 'edit', 'edit', 'jump', 'adopt', 'reset', 'restart'];
    return Array.from({ length: 8 }, () => {
      const kind = kinds[next(kinds.length)];
      return (kind === 'reset' || kind === 'restart' ? [kind, 0] : [kind, 1 + next(90)]) as Step;
    });
  }
  let adoptedAt = 0;
  async function apply([kind, page]: Step) {
    if (kind === 'read') await read(page);
    if (kind === 'edit') await setPage(page);
    if (kind === 'jump') jumpToPosition(VOL, page, page * CHARS, false);
    if (kind === 'adopt') {
      adoptedAt = Math.max(Date.now(), adoptedAt) + 1;
      adoptPosition(VOL, page, page * CHARS, false, adoptedAt);
    }
    if (kind === 'reset') await resetAll();
    if (kind === 'restart') archiveAndResetVolumes([VOL]);
  }
  const seeds = Array.from({ length: 40 }, (_, seed) => seed);

  it.each(seeds)('without a mark, an edit counts from the page it replaces (%i)', async (seed) => {
    let page = 0;
    const expected: number[] = [];
    for (const step of sequence(random(seed))) {
      const isEdit = step[0] === 'edit' || step[0] === 'reset';
      if (isEdit && step[1] !== page) expected.push((step[1] - page) * CHARS);
      page = step[1];
      await apply(step);
    }
    expect((await figures()).edits).toEqual(expected);
  });

  it.each(seeds)('after marks, an edit adds only what is missing (%i)', async (seed) => {
    const next = random(seed + 1000);
    for (const step of sequence(random(seed))) {
      const isEdit = step[0] === 'edit' || step[0] === 'reset';
      // Where the edit counts from: before the first mark still in force.
      const { progress, chars } = record().beforeMark ?? record();
      let last = record().completed ? markRead : markUnread;
      for (let left = isEdit ? next(4) : 0; left > 0; left--)
        (last = next(2) ? markRead : markUnread)();
      const mark = record().beforeMark; // none where the marks moved nothing
      const passes = record().archivedReads.reduce((sum, read) => sum + read.chars, 0);
      const before = (await figures()).read - passes;
      await apply(step);
      if (!isEdit || !mark) continue;

      const after = (await figures()).read - passes;
      const shown = step[1] * CHARS;
      expect(after).toBeLessThanOrEqual(Math.max(before, shown));
      const putBack = step[1] === progress;
      if (last === markUnread || (putBack && mark.unread)) {
        expect(after).toBeGreaterThanOrEqual(before);
      } else if (putBack) expect(after).toBe(before);
      // At 0 the sum may be below it: a page reached by "Jump", then reset.
      else if (before === chars && before > 0) expect(after).toBe(shown);
    }
  });
});
