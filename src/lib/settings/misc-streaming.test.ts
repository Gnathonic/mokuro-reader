import { afterEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

async function load(stored?: object) {
  vi.resetModules();
  localStorage.clear();
  if (stored) localStorage.setItem('miscSettings', JSON.stringify(stored));
  const { streamOpenMode, streamAhead, streamCacheMB } = get((await import('./misc')).miscSettings);
  return { streamOpenMode, streamAhead, streamCacheMB };
}

describe('streaming settings', () => {
  const defaults = { streamOpenMode: 'open', streamAhead: 'auto', streamCacheMB: 'auto' };
  afterEach(() => localStorage.clear());

  it('default to Auto, for a new user and for one who stored settings before', async () => {
    expect(await load()).toEqual(defaults);
    expect(await load({ turboMode: true })).toEqual(defaults);
  });

  it('keep a choice the page offers and drop any other value', async () => {
    const chosen = { streamOpenMode: 'download', streamAhead: 25, streamCacheMB: 'off' };
    expect(await load(chosen)).toEqual(chosen);
    expect(await load({ streamOpenMode: 'x', streamAhead: 26, streamCacheMB: 99_999 })).toEqual(
      defaults
    );
  });
});
