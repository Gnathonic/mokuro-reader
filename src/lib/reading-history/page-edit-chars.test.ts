import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env', () => ({ browser: true }));

import { get } from 'svelte/store';
import {
  VolumeData,
  archiveAndResetVolumes,
  clearVolumes,
  markVolumeAsComplete,
  markVolumeAsUnread,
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
 * What a page edit in the volume editor does to the characters read, on the
 * real history database and stats: 100 pages of 100 characters.
 */
const VOL = 'vol-a';
const PAGES = 100;
const CHARS = 100;
const MIN = 60_000;
let clock = 0;

/** The reader showing pages `from`..`to`; `dwell` under 4 s a page is a skim. */
async function read(from: number, to: number, dwell = MIN) {
  for (let p = from; p <= to; p++) {
    await recordEvent(
      {
        kind: 'page',
        volume: VOL,
        first_page: p,
        last_page: p,
        page_chars: [CHARS],
        chars_before: (p - 1) * CHARS,
        dwell_ms: dwell,
        layout: 'single',
        orientation: 'portrait',
        viewport: null
      },
      (clock += MIN)
    );
    updateProgress(VOL, p, p * CHARS, false, PAGES);
  }
  flushReadingStats();
}

const markRead = () => markVolumeAsComplete(VOL, PAGES, PAGES * CHARS);

async function settle() {
  // `recordEvent` is fire-and-forget: another write on the same store comes after it.
  await recordEvent({ kind: 'adjust', volume: 'other', time_delta_ms: 0, chars_delta: 0 });
  await Promise.resolve();
  flushReadingStats();
}

/** The editor's save of a new page, as the modal sends it. */
async function setPage(progress: number, extra: { resetChars?: boolean } = {}) {
  await settle();
  updateVolumeStats(VOL, { progress, chars: progress * CHARS, ...extra });
  await settle();
}

const record = () => get(volumesWithTrash)[VOL];
const charsRead = () => figuresFor(get(readingStats), VOL, record()).chars;
const adjusts = async () =>
  (await historyDb().reading_events.where('volume').equals(VOL).toArray()).flatMap((e) =>
    e.kind === 'adjust' ? [e.chars_delta] : []
  );

beforeEach(async () => {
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
});

describe('a page edit after Mark as read / unread', () => {
  it('putting the old page back after read + unread adds nothing', async () => {
    await read(1, 20);
    markRead();
    markVolumeAsUnread(VOL);
    await setPage(20);
    expect(charsRead()).toBe(2000);
    expect(await adjusts()).toEqual([]);
    expect(record()).toMatchObject({ progress: 20, chars: 2000 });
  });

  it.each([1, 10, 20, 50])('lowering a volume marked read to page %i takes nothing', async (p) => {
    await read(1, 20);
    markRead();
    await setPage(p);
    expect(charsRead()).toBe(2000);
    expect(await adjusts()).toEqual([]);
    expect(record()).toMatchObject({ progress: p, completed: true });
  });

  it('a second edit after the mark is no different', async () => {
    await read(1, 20);
    markRead();
    await setPage(50);
    await setPage(20);
    markVolumeAsUnread(VOL);
    await setPage(50);
    await setPage(20);
    expect(charsRead()).toBe(2000);
  });

  it('adds nothing for pages history saw skimmed or jumped over', async () => {
    await read(1, 5);
    await read(6, 10, 500);
    await read(20, 20);
    markRead();
    markVolumeAsUnread(VOL);
    await setPage(20);
    expect(charsRead()).toBe(600);
  });

  it('adds nothing when every page seen was skimmed', async () => {
    await read(1, 20, 500);
    markRead();
    markVolumeAsUnread(VOL);
    await setPage(20);
    expect(charsRead()).toBe(0);
  });

  it('adds nothing when the volume was opened again before the edit', async () => {
    await read(1, 20);
    markRead();
    markVolumeAsUnread(VOL);
    await read(1, 1);
    await setPage(20);
    expect(charsRead()).toBe(2000);
  });

  it('a finished volume keeps its reading after a look back', async () => {
    await read(1, PAGES);
    volumesWithTrash.update((all) => ({
      ...all,
      [VOL]: new VolumeData({ ...all[VOL], completed: true, progress: 5 })
    }));
    await setPage(4);
    expect(charsRead()).toBe(PAGES * CHARS);
  });
});

describe('a deliberate correction', () => {
  it('straight after reading moves the characters by the pages between, both ways', async () => {
    await read(1, 20);
    await setPage(30);
    expect(charsRead()).toBe(3000);
    await setPage(10);
    expect(charsRead()).toBe(1000);
    expect(await adjusts()).toEqual([1000, -2000]);
  });

  it('works again after a mark was undone and the page put back', async () => {
    await read(1, 20);
    markRead();
    markVolumeAsUnread(VOL);
    await setPage(20);
    await setPage(25);
    expect(charsRead()).toBe(2500);
  });

  it('credits a volume read elsewhere', async () => {
    await setPage(20);
    expect(charsRead()).toBe(2000);
  });

  it('counts in the current read-through only, after "Restart series"', async () => {
    await read(1, 20);
    archiveAndResetVolumes([VOL]);
    await setPage(10);
    expect(charsRead()).toBe(3000);
    await setPage(5);
    expect(charsRead()).toBe(2500);
  });

  it('applies to reading from before history (the frozen snapshot)', async () => {
    volumesWithTrash.set({
      [VOL]: new VolumeData({
        progress: 20,
        chars: 2000,
        archivedReads: [{ at: 1000, pages: 100, chars: 10_000, completed: true }],
        legacyStats: { time_ms: MIN, chars: 12_000, before: clock }
      })
    });
    await setPage(10);
    expect(charsRead()).toBe(11_000);
    markRead();
    markVolumeAsUnread(VOL);
    await setPage(10);
    expect(charsRead()).toBe(11_000);
  });
});

describe('Reset All', () => {
  it.each([
    ['straight after reading', () => {}],
    ['after Mark as read', markRead],
    [
      'after Mark as unread',
      () => {
        markRead();
        markVolumeAsUnread(VOL);
      }
    ]
  ])('takes the characters read to zero %s, and no further', async (_name, mark) => {
    await read(1, 20);
    mark();
    await setPage(0, { resetChars: true });
    expect(charsRead()).toBe(0);
    expect(await adjusts()).toEqual([-2000]);
    await read(21, 22);
    expect(charsRead()).toBe(200);
  });

  it('keeps earlier read-throughs', async () => {
    await read(1, 20);
    archiveAndResetVolumes([VOL]);
    clock = Date.now() + MIN;
    await read(1, 5);
    await setPage(0, { resetChars: true });
    expect(charsRead()).toBe(2000);
  });
});
