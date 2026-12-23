import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { get, writable, type Writable } from 'svelte/store';
import { tick } from 'svelte';

const h = vi.hoisted(() => ({
  cachedPages: null as never as Writable<Map<string, { pages: number; bytes: number }>>,
  freeStreamedPages: vi.fn(async () => 0),
  showSnackbar: vi.fn()
}));
vi.mock('#lib/reader/pages/index.js', () => ({
  cachedPages: (h.cachedPages = writable(new Map())),
  freeStreamedPages: h.freeStreamedPages
}));
vi.mock('#lib/util/index.js', () => ({ showSnackbar: h.showSnackbar }));

import StreamingSettingsInAccordion from './StreamingSettingsInAccordion.svelte';
import { miscSettings } from '#lib/settings/misc.js';

const options = (c: HTMLElement, id: string) =>
  [...c.querySelectorAll<HTMLOptionElement>(`#${id} option`)]
    .filter((o) => !o.disabled)
    .map((o) => o.textContent?.trim());

/** Shown with its accordion open: a closed one renders nothing. */
async function show() {
  const shown = render(StreamingSettingsInAccordion);
  await fireEvent.click(shown.getByRole('button', { name: 'Streaming' }));
  await waitFor(() => expect(shown.container.querySelector('#stream-cache')).toBeTruthy());
  return shown;
}

describe('Streaming settings', () => {
  beforeEach(() => {
    h.cachedPages.set(new Map());
    miscSettings.update((s) => ({
      ...s,
      streamOpenMode: 'open',
      streamAhead: 'auto',
      streamCacheMB: 'auto'
    }));
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('offers every choice, the default first', async () => {
    const { container } = await show();
    expect(options(container, 'stream-open-mode')).toEqual(['Open right away', 'Download first']);
    expect(options(container, 'stream-ahead')).toEqual([
      'Auto (recommended)',
      '3 pages',
      '25 pages'
    ]);
    expect(options(container, 'stream-cache')).toEqual([
      'Auto (up to 2 GB)',
      '500 MB',
      '1 GB',
      '5 GB',
      '10 GB',
      'Do not keep pages'
    ]);
    expect(container.textContent).toMatch(/Archives \(\.cbz\)\s+are always downloaded\./);
  });

  it('stores numbers as numbers, which is all the settings accept', async () => {
    const { container } = await show();
    const pick = (id: string, value: string) =>
      fireEvent.change(container.querySelector(`#${id}`)!, { target: { value } });
    await pick('stream-ahead', '25');
    await pick('stream-cache', '5120');
    await pick('stream-open-mode', 'download');
    expect(get(miscSettings)).toMatchObject({
      streamAhead: 25,
      streamCacheMB: 5120,
      streamOpenMode: 'download'
    });
    await pick('stream-cache', 'off');
    await pick('stream-ahead', 'auto');
    expect(get(miscSettings)).toMatchObject({ streamAhead: 'auto', streamCacheMB: 'off' });
  });

  it('shows what is kept, and frees it', async () => {
    const { container, getByRole } = await show();
    const kept = () => container.querySelector('[data-testid="streamed-pages"]')!.textContent;
    const button = getByRole('button', { name: 'Free space' }) as HTMLButtonElement;
    expect(kept()).toBe('None on this device');
    expect(button.disabled).toBe(true);

    const mb = 1024 * 1024;
    h.cachedPages.set(
      new Map([
        ['A/1', { pages: 3, bytes: 300 * mb }],
        ['A/2', { pages: 1, bytes: 12 * mb }]
      ])
    );
    await tick();
    expect(kept()).toBe('312 MB, 2 volumes');

    h.freeStreamedPages.mockResolvedValueOnce(312 * mb);
    await fireEvent.click(button);
    await waitFor(() => expect(h.showSnackbar).toHaveBeenCalledWith('Freed 312 MB'));
  });
});
