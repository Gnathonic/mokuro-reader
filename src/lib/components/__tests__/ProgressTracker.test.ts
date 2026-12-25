import { describe, it, expect, afterEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/svelte';
import { tick } from 'svelte';
import ProgressTracker from '../ProgressTracker.svelte';
import { progressTrackerStore, readerOverlaysVisible } from '#lib/util/progress-tracker.js';
import { currentView } from '#lib/util/hash-router.js';
import { setBrowserOcrStatus } from '#lib/browser-ocr/state.js';
import { updateSetting } from '#lib/settings/index.js';

describe('ProgressTracker', () => {
  afterEach(() => {
    progressTrackerStore.clearAll();
    currentView.set({ type: 'catalog' });
    readerOverlaysVisible.set(true);
    setBrowserOcrStatus('vol-1', null);
    updateSetting('quickActions', true);
    cleanup();
  });

  it('starts collapsed as a compact pill and expands to show task details on click', async () => {
    progressTrackerStore.addProcess({
      id: 'dl-1',
      description: 'Downloading Vol 1',
      status: 'Fetching archive…',
      progress: 42
    });
    const { getByRole, queryByText } = render(ProgressTracker);
    await tick();

    const toggle = getByRole('button');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('Downloading Vol 1');
    expect(toggle.textContent).toContain('42%');
    expect(queryByText('Fetching archive…')).toBeNull();

    await fireEvent.click(toggle);
    expect(getByRole('button').getAttribute('aria-expanded')).toBe('true');
    expect(queryByText('Fetching archive…')).not.toBeNull();
  });

  it('says how far the work is, whatever waits in a queue', async () => {
    const queue = { description: 'Download Queue', status: '3 in queue', progress: 0 };
    progressTrackerStore.addProcess({ id: 'download-queue-overall', ...queue });
    const { getByRole } = render(ProgressTracker);
    await tick();
    expect(getByRole('button').textContent).not.toContain('%');

    progressTrackerStore.addProcess({ id: 'dl-1', description: 'Downloading', progress: 61 });
    await tick();
    expect(getByRole('button').textContent).toContain('61%');
    progressTrackerStore.addProcess({ id: 'backup-queue-overall', ...queue });
    progressTrackerStore.addProcess({ id: 'up-1', description: 'Uploading', progress: 21 });
    await tick();
    expect(getByRole('button').textContent).toContain('41%');
  });

  it('stays bottom-right across views and slides left of QuickActions inside the reader', async () => {
    progressTrackerStore.addProcess({
      id: 'import-1',
      description: 'Importing Vol 2',
      progress: 25
    });
    const { container } = render(ProgressTracker);
    await tick();

    const tray = container.querySelector('[data-testid="progress-tracker"]')!;
    expect(tray.className).toContain('right-4');
    expect(tray.className).toContain('bottom-4');

    currentView.set({ type: 'reader', seriesId: 's1', volumeId: 'vol-1' });
    await tick();

    expect(tray.className).toContain('right-[4.5rem]');
    expect(tray.className).toContain('bottom-5');

    // When QuickActions is disabled, tucks back to the right edge.
    updateSetting('quickActions', false);
    await tick();
    expect(tray.className).toContain('right-3');

    // Hides when reader HUD overlays are toggled off.
    readerOverlaysVisible.set(false);
    await tick();
    expect(container.querySelector('[data-testid="progress-tracker"]')).toBeNull();
  });

  it('suppresses the open volume OCR entry in the reader and stacks other tasks above the OCR pill', async () => {
    currentView.set({ type: 'reader', seriesId: 's1', volumeId: 'vol-1' });
    progressTrackerStore.addProcess({
      id: 'browser-ocr-vol-1',
      description: 'OCR: Vol 1',
      progress: 50
    });
    setBrowserOcrStatus('vol-1', {
      volumeUuid: 'vol-1',
      phase: 'running',
      backend: 'wasm',
      workers: 1,
      donePages: 5,
      totalPages: 10,
      failedPages: 0,
      activePages: new Set([5]),
      queuedPages: new Set([6, 7, 8, 9]),
      anchorPage: 5
    });

    const { container } = render(ProgressTracker);
    await tick();

    // Only the open volume's OCR task is running -> BrowserOcrStatus handles it alone.
    expect(container.querySelector('[data-testid="progress-tracker"]')).toBeNull();

    // When a second task runs concurrently, stack it cleanly above the OCR pill on the bottom-right.
    progressTrackerStore.addProcess({
      id: 'dl-2',
      description: 'Downloading Vol 2',
      progress: 30
    });
    await tick();

    const tray = container.querySelector('[data-testid="progress-tracker"]')!;
    expect(tray).not.toBeNull();
    expect(tray.className).toContain('right-[4.5rem]');
    expect(tray.className).toContain('bottom-14');
    expect(tray.textContent).toContain('Downloading Vol 2');
    expect(tray.textContent).not.toContain('OCR: Vol 1');
  });
});
