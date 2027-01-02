/**
 * A sign-out removes what streaming keeps of the account, on both ways out of
 * the provider manager. The account is known only before the provider's own
 * logout.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env', () => ({ browser: true }));

const h = vi.hoisted(() => ({
  purgeStreams: vi.fn(async (_scopes: string[]) => {}),
  loadError: null as Error | null
}));
vi.mock('#lib/reader/pages/index.js', () => ({
  get purgeStreams() {
    if (h.loadError) throw h.loadError;
    return h.purgeStreams;
  }
}));

import { get } from 'svelte/store';
import { LAST_SCOPE_KEY, lastStreamScope } from '#lib/catalog/stream-scope.js';
import type { ProviderStatus, ProviderType, SyncProvider } from './provider-interface';
import { providerManager } from './provider-manager';
import { registerUploadCanceller } from './upload-cancellation';

/** Forgets its account when it signs out, as the real ones do. */
function fakeProvider(type: ProviderType, accountScope?: string) {
  let signedIn = true;
  return {
    type,
    name: `Fake ${type}`,
    isAuthenticated: () => signedIn,
    getStatus: (): ProviderStatus => ({
      isAuthenticated: signedIn,
      hasStoredCredentials: signedIn,
      needsAttention: false,
      statusMessage: '',
      isReadOnly: false,
      ...(signedIn && accountScope ? { accountScope } : {})
    }),
    logout: vi.fn(async () => {
      signedIn = false;
    }),
    expire: () => (signedIn = false)
  };
}
const asProvider = (fake: ReturnType<typeof fakeProvider>) => fake as unknown as SyncProvider;
const remember = (scope: string) => localStorage.setItem(LAST_SCOPE_KEY, scope);
const owed = () => localStorage.getItem('stream_purge_owed');

beforeEach(async () => {
  localStorage.clear();
  h.loadError = null;
  h.purgeStreams.mockReset().mockResolvedValue(undefined);
  await providerManager.logout();
  localStorage.clear();
  h.purgeStreams.mockClear();
});
afterEach(() => vi.useRealTimers());

describe('logout()', () => {
  it('purges the account the provider was signed in to, and the last one', async () => {
    const webdav = fakeProvider('webdav', 'webdav:a');
    await providerManager.setCurrentProvider(asProvider(webdav));
    remember('mega:b');
    h.purgeStreams.mockImplementation(async () => {
      // Nobody is signed in any more, and no stored marker counts, while it runs.
      expect(webdav.logout).toHaveBeenCalled();
      expect(lastStreamScope()).toBeNull();
      expect(get(providerManager.status).hasAnyAuthenticated).toBe(false);
      expect(JSON.parse(owed()!)).toEqual(['webdav:a', 'mega:b']);
    });

    await providerManager.logout();

    expect(h.purgeStreams.mock.calls).toEqual([[['webdav:a', 'mega:b']]]);
  });

  it('purges the last account when no provider is connected', async () => {
    remember('google-drive:ROOT');
    await providerManager.logout();
    expect(h.purgeStreams.mock.calls).toEqual([[['google-drive:ROOT']]]);
    expect(lastStreamScope()).toBeNull();
  });

  it('asks for nothing when no account is known', async () => {
    await providerManager.logout();
    expect(h.purgeStreams).not.toHaveBeenCalled();
    expect(owed()).toBeNull();
  });

  it('does not fail, nor wait for ever, because of the purge', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    remember('webdav:a');
    h.loadError = new Error('chunk not found');
    await providerManager.logout();
    expect(owed()).toBe('["webdav:a"]');

    h.loadError = null;
    vi.useFakeTimers();
    h.purgeStreams.mockReturnValue(new Promise(() => {}));
    remember('webdav:a');
    let done = false;
    const logout = providerManager.logout().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(9000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    await logout;
  });
});

describe('uploads that outlive a click', () => {
  it('are cancelled before either way out signs the provider out', async () => {
    const order: string[] = [];
    const off = registerUploadCanceller((type) => void order.push(`cancel ${type}`), {
      atEverySignOut: true
    });
    const connect = async (type: ProviderType) => {
      const provider = fakeProvider(type, `${type}:a`);
      provider.logout.mockImplementation(async () => void order.push(`logout ${type}`));
      await providerManager.setCurrentProvider(asProvider(provider));
    };
    await connect('webdav');
    await connect('onedrive');
    await providerManager.logout();
    off();
    expect(order).toEqual(['cancel webdav', 'logout webdav', 'cancel onedrive', 'logout onedrive']);
  });
});

describe('a switch to another provider', () => {
  it('purges the account of the previous one only', async () => {
    const webdav = fakeProvider('webdav', 'webdav:a');
    await providerManager.setCurrentProvider(asProvider(webdav));
    remember('webdav:older');
    await providerManager.setCurrentProvider(asProvider(fakeProvider('mega', 'mega:b')));
    await vi.waitFor(() =>
      expect(h.purgeStreams.mock.calls).toEqual([[['webdav:a', 'webdav:older']]])
    );
    expect(lastStreamScope()).toBeNull();
  });

  it('leaves the streams of the account that is being connected', async () => {
    await providerManager.setCurrentProvider(asProvider(fakeProvider('webdav', 'webdav:a')));
    // A start: Drive has not named its account yet.
    remember('google-drive:ROOT');
    await providerManager.setCurrentProvider(asProvider(fakeProvider('google-drive')));
    await vi.waitFor(() => expect(h.purgeStreams.mock.calls).toEqual([[['webdav:a']]]));
    expect(lastStreamScope()).toBe('google-drive:ROOT');
  });

  it('purges nothing when the same provider connects again or its session ends', async () => {
    const webdav = fakeProvider('webdav', 'webdav:a');
    remember('webdav:a');
    await providerManager.setCurrentProvider(asProvider(webdav));
    webdav.expire();
    providerManager.updateStatus();
    await providerManager.setCurrentProvider(asProvider(fakeProvider('webdav', 'webdav:a')));
    await new Promise((resolve) => setTimeout(resolve));
    expect(h.purgeStreams).not.toHaveBeenCalled();
    expect(lastStreamScope()).toBe('webdav:a');
  });
});
