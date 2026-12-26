import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { showBackgroundNotice, showErrorNotice } from './error-notice';
import { snackbarStore } from './snackbar';

beforeEach(() => {
  vi.useFakeTimers();
  snackbarStore.set(undefined);
});
afterEach(() => {
  vi.advanceTimersByTime(60_000);
  vi.useRealTimers();
});

const shown = () => get(snackbarStore)?.message;

it('a failure stays up for ten seconds, and a success waits it out', () => {
  showErrorNotice('Import failed: Vol 1 — no space');
  showBackgroundNotice('Import complete!');
  vi.advanceTimersByTime(9_900);
  expect(shown()).toBe('Import failed: Vol 1 — no space');
  vi.advanceTimersByTime(200);
  expect(shown()).toBeUndefined();
  showBackgroundNotice('Import complete!');
  expect(shown()).toBe('Import complete!');
});

it('the newest failure is the one shown, for its own ten seconds', () => {
  showErrorNotice('first');
  vi.advanceTimersByTime(6_000);
  showErrorNotice('second');
  vi.advanceTimersByTime(9_900);
  expect(shown()).toBe('second');
});
