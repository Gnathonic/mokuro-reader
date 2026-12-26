import { get } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadRow } from './download-progress';
import { progressTrackerStore } from './progress-tracker';

const seen: { progress: number; status?: string }[] = [];
let stop: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  seen.length = 0;
  progressTrackerStore.addProcess({ id: 'd', description: 'Downloading Vol 1', progress: 0 });
  stop = progressTrackerStore.subscribe(({ processes: [row] }) => {
    if (row) seen.push({ progress: row.progress, status: row.status });
  });
  seen.length = 0;
});
afterEach(() => {
  stop();
  progressTrackerStore.clearAll();
  vi.useRealTimers();
});

/** Longer than two things said one after the other have between them. */
const later = () => vi.advanceTimersByTime(500);
const bars = () => seen.map(({ progress }) => progress);
const words = () => seen.map(({ status }) => status);

const MB = 2 ** 20;

describe.each([
  ['a cloud provider', false, 'Downloading...', ['0%', '50%', '75%', '80%', '100%']],
  [
    'Local Folder',
    true,
    'Reading file...',
    [
      '0 KB of 200 MB',
      '100 MB of 200 MB',
      '150 MB of 200 MB',
      '160 MB of 200 MB',
      '200 MB of 200 MB'
    ]
  ]
])('the row of a volume from %s', (_, local, verb, [none, half, most, more, all]) => {
  it('says what is going on, part after part, and only goes forward', () => {
    const row = downloadRow('d', local);
    row.arrived(0, 200 * MB);
    later();
    row.arrived(100 * MB, 200 * MB);
    row.arrived(200 * MB, 200 * MB);
    later();
    row.unpacked(1, 4);
    row.unpacked(4, 4);
    row.besides();
    row.saving();
    row.done();
    expect(words()).toEqual([
      `${verb} ${none}`,
      `${verb} ${half}`,
      `${verb} ${all}`,
      'Unpacking... 1 of 4 files',
      'Unpacking... 4 of 4 files',
      'Loading text and cover...',
      'Saving...',
      'Download complete'
    ]);
    expect(bars()).toEqual(bars().sort((a, b) => a - b));
    expect(new Set(bars()).size).toBe(bars().length - 1);
    expect(bars()[0]).toBe(0);
    expect(bars().at(-1)).toBe(100);
  });

  it('waits where it was when the transfer starts over', () => {
    const row = downloadRow('d', local);
    row.arrived(150 * MB, 200 * MB);
    later();
    row.arrived(10 * MB, 200 * MB);
    later();
    row.arrived(160 * MB, 200 * MB);
    expect(words()).toEqual([`${verb} ${most}`, `${verb} ${most}`, `${verb} ${more}`]);
    expect(bars()).toEqual(bars().sort((a, b) => a - b));
  });

  it('waits where it was when the unpacking starts over, for want of room on the disk', () => {
    const row = downloadRow('d', local);
    for (const files of [140, 30, 150]) {
      row.unpacked(files, 200);
      later();
    }
    expect(words().map((said) => said!.match(/\d+/)![0])).toEqual(['140', '140', '150']);
    expect(bars()).toEqual(bars().sort((a, b) => a - b));
  });

  it('gives no percentage of a size nobody knows', () => {
    downloadRow('d', local).arrived(150, 0);
    expect(seen).toEqual([{ progress: 0, status: verb }]);
  });
});

it('fills the bar while it unpacks when nothing was read beforehand', () => {
  const row = downloadRow('d', true);
  row.unpacked(1, 4);
  later();
  row.unpacked(2, 4);
  row.unpacked(4, 4);
  expect(bars()).toEqual([75 / 4, 75 / 2, 75]);
});

it('does not stop for each page: a few times a second, and the last one always', () => {
  const row = downloadRow('d', true);
  for (let page = 1; page <= 100; page++) {
    row.pages(page, 100);
    vi.advanceTimersByTime(20);
  }
  const counted = words().map((said) => Number(/\d+/.exec(said!)![0]));
  expect(counted[0]).toBe(1);
  expect(counted.at(-1)).toBe(100);
  // Two seconds.
  expect(counted.length).toBeGreaterThanOrEqual(7);
  expect(counted.length).toBeLessThanOrEqual(10);
});

it('counts the seconds of a part that cannot be measured, until it is over', () => {
  const row = downloadRow('d', true);
  row.saving();
  vi.advanceTimersByTime(3000);
  expect(words()).toEqual(['Saving...', 'Saving... (1 s)', 'Saving... (2 s)', 'Saving... (3 s)']);
  expect(new Set(bars()).size).toBe(1);
  row.done();
  vi.advanceTimersByTime(3000);
  expect(words().at(-1)).toBe('Download complete');

  const failing = downloadRow('d', true);
  failing.saving();
  failing.stop();
  progressTrackerStore.updateProcess('d', { status: 'Error: no room' });
  vi.advanceTimersByTime(3000);
  expect(get(progressTrackerStore).processes[0].status).toBe('Error: no room');
});

it('counts the seconds until a second try begins, and goes on from there', () => {
  const row = downloadRow('d', true);
  row.arrived(100 * MB, 200 * MB);
  later();
  row.unpacked(3, 4);
  row.waiting();
  vi.advanceTimersByTime(1000);
  row.unpacked(1, 4);
  vi.advanceTimersByTime(3000);
  expect(words().slice(2)).toEqual([
    'Waiting to try again...',
    'Waiting to try again... (1 s)',
    'Unpacking... 1 of 4 files'
  ]);
  expect(bars()).toEqual([15, 60, 60, 60, 60]);
});
