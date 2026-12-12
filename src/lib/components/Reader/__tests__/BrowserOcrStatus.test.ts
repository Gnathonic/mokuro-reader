import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/svelte';
import { tick } from 'svelte';
import { setBrowserOcrStatus } from '#lib/browser-ocr/state.js';
import { updateSetting } from '#lib/settings/index.js';

const stopSpy = vi.fn();
vi.mock('#lib/browser-ocr/run-action.js', () => ({
  stopBrowserOcr: (uuid: string) => stopSpy(uuid)
}));

import BrowserOcrStatus from '../BrowserOcrStatus.svelte';

describe('BrowserOcrStatus', () => {
  afterEach(() => {
    setBrowserOcrStatus('vol-1', null);
    updateSetting('quickActions', true);
    stopSpy.mockReset();
    cleanup();
  });

  it('sits bottom-right clear of QuickActions, caps incomplete progress at 99%, and toggles minimized chip', async () => {
    setBrowserOcrStatus('vol-1', {
      volumeUuid: 'vol-1',
      phase: 'running',
      backend: 'wasm',
      workers: 1,
      donePages: 202,
      totalPages: 203,
      failedPages: 0,
      activePages: new Set([0]),
      queuedPages: new Set(),
      anchorPage: 0
    });

    const { getByTestId, getByLabelText, queryByTestId } = render(BrowserOcrStatus, {
      props: { volumeUuid: 'vol-1', visiblePageIndices: [0] }
    });
    await tick();

    expect(getByTestId('browser-ocr-status').className).toContain('right-[4.5rem]');
    expect(getByTestId('browser-ocr-status').className).toContain('bottom-5');
    expect(getByTestId('browser-ocr-page-status').textContent?.trim()).toBe('OCR p.1');
    expect(getByTestId('browser-ocr-volume-status').textContent?.trim()).toBe('· 202/203');

    // Tap pill body to minimize into compact percentage chip (202/203 -> 99%, not 100%).
    await fireEvent.click(getByLabelText('Minimize OCR status'));
    expect(queryByTestId('browser-ocr-page-status')).toBeNull();
    expect(getByTestId('browser-ocr-volume-status').textContent?.trim()).toBe('99%');

    // Tap again to expand back to full pill.
    await fireEvent.click(getByLabelText('Expand OCR status'));
    expect(getByTestId('browser-ocr-page-status').textContent?.trim()).toBe('OCR p.1');

    // Stop button triggers stopBrowserOcr.
    await fireEvent.click(getByLabelText('Stop OCR'));
    expect(stopSpy).toHaveBeenCalledWith('vol-1');
  });

  it('hides when reader overlays are toggled off', async () => {
    setBrowserOcrStatus('vol-1', {
      volumeUuid: 'vol-1',
      phase: 'running',
      backend: 'wasm',
      workers: 1,
      donePages: 1,
      totalPages: 10,
      failedPages: 0,
      activePages: new Set([0]),
      queuedPages: new Set([1]),
      anchorPage: 0
    });

    const { queryByTestId } = render(BrowserOcrStatus, {
      props: { volumeUuid: 'vol-1', visiblePageIndices: [0], visible: false }
    });
    await tick();

    expect(queryByTestId('browser-ocr-status')).toBeNull();
  });
});
