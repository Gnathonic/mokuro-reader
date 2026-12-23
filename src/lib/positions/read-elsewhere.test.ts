/**
 * A streamed volume left on its last page on another device, whose finish has not come
 * with the place: the finish made here when that page shows is of that reading.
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
  adoptPosition,
  clearVolumes,
  jumpToPosition,
  registerCompletionListener,
  registerPositionListener,
  updateProgress,
  volumesWithTrash
} from '#lib/settings/volume-data.js';
import type { SyncProvider } from '#lib/util/sync/provider-interface.js';
import { unifiedSyncService } from '#lib/util/sync/unified-sync-service.js';
import { _resetReadElsewhereForTests } from './read-elsewhere';

const PAGES = 7;
const THERE = '2025-12-31T22:00:00.000Z';
const HERE = Date.parse('2026-01-01T09:00:00.000Z');
const LEFT = '2025-12-01T00:00:00.000Z';

const record = () => get(volumesWithTrash).v;
const adopt = (page = PAGES) => adoptPosition('v', page, 700, undefined, Date.parse(THERE));
const finish = () => updateProgress('v', PAGES, 690, true, PAGES);
/** The first device's `volume-data.json`, read by path as before any listing. */
const merge = (v: Partial<VolumeData>) =>
  unifiedSyncService.quickMergeVolumeData({
    type: 'webdav',
    getStatus: () => ({}),
    readRootFileCopies: async () => [
      { text: async () => JSON.stringify({ v: new VolumeData({ progress: PAGES, ...v }) }) }
    ]
  } as unknown as SyncProvider);
const finishedThere = { completed: true, completedAt: THERE, lastProgressUpdate: THERE };

let notices: string[] = [];
let stops: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(HERE);
  localStorage.clear();
  _resetReadElsewhereForTests();
  clearVolumes();
  notices = [];
  stops = [
    registerCompletionListener(() => notices.push('finished')),
    registerPositionListener(() => notices.push('moved'))
  ];
  volumesWithTrash.set({
    v: new VolumeData({ progress: 3, addedOn: LEFT, lastProgressUpdate: LEFT })
  });
});
afterEach(() => {
  stops.forEach((stop) => stop());
  vi.useRealTimers();
});

describe('a finish on a place that another device reached', () => {
  it('is dated and stamped with that reading, and is no news', () => {
    adopt();
    finish();
    expect(record()).toMatchObject({ progress: PAGES, chars: 700, ...finishedThere });
    expect(notices).toEqual([]);
    vi.setSystemTime(HERE + 60_000);
    finish();
    expect(record()).toMatchObject(finishedThere);
    expect(notices).toEqual([]);
  });

  it('is so after the app was closed in between', () => {
    adopt();
    _resetReadElsewhereForTests({ keepStorage: true });
    finish();
    expect(record()).toMatchObject(finishedThere);
  });

  it('counts for that day after a Jump too, which has moved the record itself', () => {
    updateProgress('v', 4, 0, false, PAGES);
    vi.setSystemTime(HERE + 60_000);
    jumpToPosition('v', PAGES, 700, undefined, Date.parse(THERE));
    const { lastProgressUpdate } = record();
    notices = [];
    finish();
    expect(record()).toMatchObject({ completed: true, completedAt: THERE, lastProgressUpdate });
    expect(notices).toEqual([]);
  });

  it.each([
    ['is this device’s own', 'showed page 6 alone', PAGES - 1],
    ['is of that reading', 'showed pages 6 and 7', PAGES]
  ])('%s after a Jump to page 6, which is a spread here, when that one %s', (_, _shown, last) => {
    updateProgress('v', 4, 0, false, PAGES);
    vi.setSystemTime(HERE + 60_000);
    jumpToPosition('v', PAGES - 1, 600, undefined, Date.parse(THERE), last);
    notices = [];
    vi.setSystemTime(HERE + 61_000);
    updateProgress('v', PAGES - 1, 600, true, PAGES);
    const own = last < PAGES;
    expect(record()).toMatchObject({
      completed: true,
      completedAt: own ? new Date(HERE + 61_000).toISOString() : THERE
    });
    expect(notices).toEqual(own ? ['moved', 'finished'] : []);
  });

  it('is this device’s own once a page was turned here', () => {
    adopt(PAGES - 1);
    finish();
    const now = new Date(HERE).toISOString();
    expect(record()).toMatchObject({ completedAt: now, lastProgressUpdate: now });
    expect(notices).toEqual(['moved', 'finished']);
  });

  it('is so as well when it was left there unfinished: its last page came later', async () => {
    adopt();
    await merge({ addedOn: LEFT, lastProgressUpdate: THERE });
    finish();
    expect(record().completedAt).toBe(new Date(HERE).toISOString());
    expect(notices).toEqual(['moved', 'finished']);
  });
});

describe('the record of the device that finished it', () => {
  it.each([
    ['before', LEFT],
    ['after', LEFT],
    ['before', '2025-12-02T00:00:00.000Z'],
    ['after', '2025-12-02T00:00:00.000Z'],
    ['before', '2025-11-02T00:00:00.000Z'],
    ['after', '2025-11-02T00:00:00.000Z']
  ])('says the same when it comes %s the finish here (added %s)', async (when, addedOn) => {
    adopt();
    if (when === 'after') finish();
    await merge({ chars: 700, addedOn, ...finishedThere });
    expect(record()).toMatchObject(finishedThere);
    finish();
    expect(record()).toMatchObject({ progress: PAGES, ...finishedThere });
    expect(notices).toEqual([]);
  });
});
