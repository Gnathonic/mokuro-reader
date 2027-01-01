import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { get, readable } from 'svelte/store';
import { render, screen } from '@testing-library/svelte';

vi.mock('$app/env', () => ({ browser: true }));
vi.mock('#lib/catalog/index.js', () => ({
  volumes: readable({}),
  volumesWithPlaceholders: readable({})
}));
vi.mock('#lib/catalog/db.js', () => ({
  db: {
    volumes: { get: async () => undefined, bulkGet: async () => [] },
    volume_ocr: { get: async () => undefined }
  }
}));

import ReadingSpeedView from '#lib/views/ReadingSpeedView.svelte';
import { HistoryDexie } from '#lib/reading-history/history-db.js';
import { loadHistoryTurns } from '#lib/reading-history/turns-store.js';
import {
  flushReadingStats,
  initReadingStats,
  readingStats
} from '#lib/reading-history/stats-store.js';
import type { ReadingEvent } from '#lib/reading-history/types.js';
import { VolumeData, volumesWithTrash } from '#lib/settings/volume-data.js';

it('says in whole minutes how much more reading a speed needs', async () => {
  const DWELL = 7_313;
  const db = new HistoryDexie('minutes-needed');
  await db.reading_events.bulkAdd(
    Array.from({ length: 40 }, (_, i): ReadingEvent => ({
      device: 'dev-a',
      seq: i + 1,
      t: Date.UTC(2026, 9, 5) + i * DWELL,
      kind: 'page',
      volume: 'v',
      first_page: i + 1,
      last_page: i + 1,
      page_chars: [20],
      chars_before: i * 20,
      dwell_ms: DWELL,
      layout: 'single',
      orientation: 'portrait',
      viewport: null
    }))
  );
  await loadHistoryTurns(db);
  initReadingStats();
  flushReadingStats();
  volumesWithTrash.set({ v: new VolumeData({ progress: 40, chars: 800 }) });

  const minutes = get(readingStats).byVolume.get('v')!.timeMs / 60_000;
  expect(minutes % 1).toBeGreaterThan(0);
  render(ReadingSpeedView);
  expect(screen.getByText(/Keep reading!/).textContent).toContain(
    `Keep reading! ${Math.ceil(30 - minutes)} more minutes needed`
  );
});
