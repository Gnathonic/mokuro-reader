import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env', () => ({ browser: true }));
vi.mock('../../../provider-manager', () => ({ providerManager: { updateStatus: vi.fn() } }));

class InteractionRequired extends Error {}
const acquire = vi.fn(async (_request: { forceRefresh?: boolean }) => ({ accessToken: 'old' }));
const instance = {
  initialize: async () => {},
  handleRedirectPromise: async () => null,
  getAllAccounts: () => [{ name: 'Test User', username: 'test@example.com' }],
  setActiveAccount: () => {},
  acquireTokenSilent: acquire
};
vi.mock('@azure/msal-browser', () => ({
  PublicClientApplication: vi.fn(function () {
    return instance;
  }),
  BrowserAuthError: class extends Error {},
  InteractionRequiredAuthError: InteractionRequired
}));

async function freshManager() {
  vi.resetModules();
  vi.stubEnv('VITE_ONEDRIVE_CLIENT_ID', 'test-client-id');
  return (await import('../token-manager')).onedriveTokenManager;
}

const forced = () => acquire.mock.calls.filter(([request]) => request.forceRefresh).length;
const answers = (renewed: () => Promise<{ accessToken: string }>) =>
  acquire.mockImplementation((request) =>
    request.forceRefresh ? renewed() : Promise.resolve({ accessToken: 'old' })
  );

describe('renewAccessToken', () => {
  beforeEach(() => {
    localStorage.clear();
    acquire.mockReset();
  });

  it('refreshes once per refused token, however many requests it was refused to', async () => {
    answers(async () => ({ accessToken: 'new' }));
    const manager = await freshManager();
    const renewed = await Promise.all([1, 2, 3].map(() => manager.renewAccessToken('old')));
    expect(renewed).toEqual(['new', 'new', 'new']);
    expect(await manager.renewAccessToken('old')).toBe('new');
    expect(forced()).toBe(1);
  });

  it('uses the token held now when that is another one', async () => {
    answers(async () => ({ accessToken: 'new' }));
    const manager = await freshManager();
    expect(await manager.renewAccessToken('older')).toBe('old');
    expect(forced()).toBe(0);
  });

  it('a refresh that needs the user stays failed; one without network is tried again', async () => {
    answers(async () => Promise.reject(new InteractionRequired()));
    let manager = await freshManager();
    await expect(manager.renewAccessToken('old')).rejects.toBeInstanceOf(InteractionRequired);
    await expect(manager.renewAccessToken('old')).rejects.toBeInstanceOf(InteractionRequired);
    expect(forced()).toBe(1);

    acquire.mockReset();
    answers(async () => Promise.reject(new Error('no network')));
    manager = await freshManager();
    await expect(manager.renewAccessToken('old')).rejects.toThrow('no network');
    answers(async () => ({ accessToken: 'new' }));
    expect(await manager.renewAccessToken('old')).toBe('new');
  });

  it('a refused token handed out again does not clear the need for a sign-in', async () => {
    answers(async () => Promise.reject(new InteractionRequired()));
    const manager = await freshManager();
    await expect(manager.renewAccessToken('old')).rejects.toBeInstanceOf(InteractionRequired);
    await manager.getAccessToken();
    let needs = false;
    manager.needsAttention.subscribe((value) => (needs = value))();
    expect(needs).toBe(true);
  });
});
