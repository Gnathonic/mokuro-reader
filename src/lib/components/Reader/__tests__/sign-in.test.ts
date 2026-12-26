import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderType } from '#lib/util/sync/provider-interface.js';

const h = vi.hoisted(() => ({ provider: null as unknown, toCloud: vi.fn(), toggle: vi.fn() }));
vi.mock('#lib/util/sync/provider-manager.js', () => ({
  providerManager: { getActiveProvider: () => h.provider, getProviderInstance: () => h.provider }
}));
vi.mock('#lib/util/hash-router.js', () => ({ nav: { toCloud: h.toCloud } }));
vi.mock('#lib/util/fullscreen.js', () => ({ toggleFullScreen: h.toggle }));

import { updateSetting } from '#lib/settings/index.js';
import { signInAgain } from '../sign-in';

/** `allowed`: what the user answers. */
function connected(type: ProviderType, allowed = true) {
  let signedIn = false;
  const reconnect = vi.fn(async () => void (signedIn = allowed));
  h.provider = { type, pages: { reconnect }, isAuthenticated: () => signedIn };
  return reconnect;
}
const fullscreen = (element: Element | null) =>
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: element });

beforeEach(() => {
  vi.clearAllMocks();
  fullscreen(null);
  updateSetting('defaultFullscreen', true);
});
afterEach(() => void Reflect.deleteProperty(document, 'fullscreenElement'));

describe('signInAgain', () => {
  it('asks the provider of the pages, or opens the cloud page when another one is connected', () => {
    const reconnect = connected('webdav');
    void signInAgain('webdav');
    expect(reconnect).toHaveBeenCalledTimes(1);
    void signInAgain('mega');
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(h.toCloud).toHaveBeenCalledTimes(1);
  });

  it('makes up for the fullscreen a reload, or the browser’s question, took from the reader', async () => {
    connected('filesystem');
    await signInAgain('filesystem');
    expect(h.toggle).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['was refused', 'filesystem', () => connected('filesystem', false)],
    ['is there already', 'filesystem', () => fullscreen(document.body)],
    ['is not wanted', 'filesystem', () => updateSetting('defaultFullscreen', false)],
    ['would come long after the tap', 'webdav', () => connected('webdav')]
  ] as [string, ProviderType, () => unknown][])(
    'leaves it when it %s',
    async (_when, type, set) => {
      connected('filesystem');
      set();
      await signInAgain(type);
      expect(h.toggle).not.toHaveBeenCalled();
    }
  );
});
