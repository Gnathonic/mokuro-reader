import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderError } from '../../provider-interface';
import { fetchServerIdentity } from './identity';
import { WebdavUploadError } from './webdav-upload';
import {
  ingestMarkerRead,
  resetCloudBunkoMarkersForTest
} from '#lib/catalog/cloud-bunko-marker.js';

const { mockClient, mockCore, createClientMock } = vi.hoisted(() => {
  const mockClient = {
    getDirectoryContents: vi.fn(),
    exists: vi.fn(),
    createDirectory: vi.fn(),
    deleteFile: vi.fn(),
    moveFile: vi.fn(),
    putFileContents: vi.fn(),
    stat: vi.fn(),
    getQuota: vi.fn(),
    getHeaders: vi.fn(() => ({})),
    setHeaders: vi.fn()
  };
  const mockCore = {
    uploadFile: vi.fn(),
    downloadFile: vi.fn()
  };
  const createClientMock = vi.fn(() => mockClient);
  return { mockClient, mockCore, createClientMock };
});

vi.mock('$app/env', () => ({ browser: true }));
vi.mock('webdav', () => ({
  createClient: createClientMock,
  AuthType: { Auto: 'auto', Digest: 'digest', None: 'none', Password: 'password', Token: 'token' }
}));
vi.mock('./identity', async (importOriginal) => {
  const original = await importOriginal<typeof import('./identity')>();
  return { ...original, fetchServerIdentity: vi.fn() };
});
vi.mock('../../core/cloud-provider-core-registry', () => ({
  getCloudProviderCore: () => mockCore
}));
vi.mock('../../provider-manager', () => ({
  providerManager: { updateStatus: vi.fn() }
}));
vi.mock('../../cache-manager', () => ({
  cacheManager: { registerCache: vi.fn() }
}));
vi.mock('./webdav-cache', () => ({ webdavCache: {} }));

import { WebDAVProvider, allowHeaderPermitsCollectionWrite } from './webdav-provider';
import {
  clearRootFileMemo,
  noteRootFileUpload,
  readRootFile,
  rootFileMemoSize
} from '../../root-file-memo';
import { fetchWithRetryAfter } from './webdav-retry-after';

const identityMock = vi.mocked(fetchServerIdentity);
const fetchMock = vi.fn();

const REGISTERED_PERMS = { canWriteProgress: true, canAddFiles: false, canModifyDelete: false };

function authenticatedIdentity() {
  return {
    kind: 'authenticated' as const,
    username: 'alice',
    role: 'registered',
    permissions: { ...REGISTERED_PERMS }
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  resetCloudBunkoMarkersForTest();
  mockClient.getDirectoryContents.mockResolvedValue([]);
  mockClient.exists.mockResolvedValue(true);
  mockClient.createDirectory.mockResolvedValue(undefined);
  // checkWritePermissions probes via global fetch; an always-404 stub makes the
  // legacy heuristics conclude "writable" (fail-open), which is today's behavior
  fetchMock.mockResolvedValue(new Response('', { status: 404 }));
  vi.stubGlobal('fetch', fetchMock);
});

async function freshProvider(): Promise<WebDAVProvider> {
  const provider = new WebDAVProvider();
  await provider.whenReady();
  return provider;
}

describe('WebDAVProvider login()', () => {
  it('uses server-reported permissions and skips heuristics when identity is authenticated', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue(authenticatedIdentity());

    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pässwörd' });

    // registered (canWriteProgress) => NOT read-only
    expect(provider.isReadOnly).toBe(false);
    expect(provider.getStatus().needsAttention).toBe(false);
    // The endpoint answered in bunko's shape: bunko compiles the metadata files.
    expect(provider.getStatus().serverCompilesMetadata).toBe(true);
    // checkWritePermissions would have used PROPFIND - it must not run. (The
    // requests allowed are the token request and the OPTIONS asking whether
    // PUTs are staged and verified.)
    expect(
      fetchMock.mock.calls.every(
        (c) =>
          c[1]?.method === 'OPTIONS' ||
          (c[1]?.method === 'POST' && String(c[0]) === 'https://host/login/api/token')
      )
    ).toBe(true);
    // credentials persisted as plain strings (C6: format unchanged)
    expect(localStorage.getItem('webdav_server_url')).toBe('https://host');
    expect(localStorage.getItem('webdav_username')).toBe('alice');
    expect(localStorage.getItem('webdav_password')).toBe('pässwörd');
  });

  it('carries the identity endpoint’s metadata scope through to getStatus()', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({
      kind: 'authenticated' as const,
      username: 'alice',
      role: 'registered',
      permissions: {
        ...REGISTERED_PERMS,
        metadata: { scope: 'owned' as const, ownedSeries: ['One Piece'] }
      }
    });

    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });

    expect(provider.getStatus().metadataPermissions).toEqual({
      scope: 'owned',
      ownedSeries: ['One Piece']
    });
  });

  it('leaves getStatus().metadataPermissions undefined when the identity response omits it', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue(authenticatedIdentity());

    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });

    expect(provider.getStatus().metadataPermissions).toBeUndefined();
  });

  it('throws a typed auth error and does not persist credentials on invalid-credentials', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'invalid-credentials' });

    await expect(
      provider.login({ serverUrl: 'https://host', username: 'alice', password: 'wrong' })
    ).rejects.toMatchObject({
      name: 'ProviderError',
      code: 'AUTH_FAILED',
      webdavErrorType: 'auth',
      isAuthError: true
    });

    expect(localStorage.getItem('webdav_password')).toBeNull();
    expect(localStorage.getItem('webdav_server_url')).toBeNull();
    expect(provider.isAuthenticated()).toBe(false);
  });

  it('throws a retryable auth error when rate-limited', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'rate-limited' });

    await expect(
      provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' })
    ).rejects.toMatchObject({
      code: 'AUTH_FAILED',
      webdavErrorType: 'auth',
      isNetworkError: true
    });

    expect(localStorage.getItem('webdav_password')).toBeNull();
    // A rate-limited answer is not turned into a guess: no permission heuristics ran.
    expect(provider.isAuthenticated()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an authenticated account without write rights is read-only, whatever Allow says', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === 'OPTIONS'
        ? new Response('', { status: 200, headers: { Allow: 'GET, PUT, DELETE, MKCOL' } })
        : new Response('', { status: 404 })
    );
    const provider = await freshProvider();
    identityMock.mockResolvedValue({
      ...authenticatedIdentity(),
      permissions: { canWriteProgress: false, canAddFiles: false, canModifyDelete: false }
    });

    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });

    expect(provider.isReadOnly).toBe(true);
    // Neither the privilege PROPFIND nor the OPTIONS fallback ran.
    expect(
      fetchMock.mock.calls.some((c) => c[1]?.method === 'PROPFIND' || c[1]?.method === 'OPTIONS')
    ).toBe(false);
  });

  it('keeps the legacy heuristics path for unsupported (generic) servers', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });

    await provider.login({ serverUrl: 'https://host', username: 'u', password: 'pw' });

    // ensureMokuroFolder probed via client.exists
    expect(mockClient.exists).toHaveBeenCalledWith('/mokuro-reader');
    // checkWritePermissions heuristics ran (PROPFIND/OPTIONS via fetch)
    expect(fetchMock).toHaveBeenCalled();
    // fail-open heuristics => writable
    expect(provider.isReadOnly).toBe(false);
    // No identity endpoint (or an unreachable one): this client is the producer.
    expect(provider.getStatus().serverCompilesMetadata).toBe(false);
  });

  it('a server known to be bunko (verified PUTs recorded) stays a non-producer when identity fails', async () => {
    // The identity probe hit a flaky hop; this URL answered X-Mokuro-Put: verified before.
    localStorage.setItem('webdav_put_verified', 'https://host');
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });

    await provider.login({ serverUrl: 'https://host/', username: 'u', password: 'pw' });

    expect(provider.getStatus().serverCompilesMetadata).toBe(true);
  });

  it('the bunko record of ANOTHER server URL does not make this one a non-producer', async () => {
    localStorage.setItem('webdav_put_verified', 'https://bunko.example');
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });

    await provider.login({ serverUrl: 'https://host', username: 'u', password: 'pw' });

    expect(provider.getStatus().serverCompilesMetadata).toBe(false);
  });

  it('classifies a 401-bearing FOLDER_ERROR on the unsupported path as an auth-typed LOGIN_FAILED', async () => {
    // Anonymous-browse server: root PROPFIND succeeds, but the mokuro folder
    // probe rejects the credentials. Main classified this by message substring
    // (LOGIN_FAILED + webdavErrorType 'auth'); the AUTH_FAILED rethrow guard
    // must not bypass that classification (modal type + restore handling).
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    mockClient.exists.mockRejectedValue(new Error('Request failed with status 401 Unauthorized'));

    await expect(
      provider.login({ serverUrl: 'https://host', username: 'alice', password: 'bad' })
    ).rejects.toMatchObject({
      name: 'ProviderError',
      code: 'LOGIN_FAILED',
      webdavErrorType: 'auth',
      isAuthError: true
    });
  });

  it('connects read-only without attention flag for anonymous mokuro-bunko sessions', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'anonymous' });

    await provider.login({ serverUrl: 'https://host' });

    expect(identityMock).toHaveBeenCalledWith('https://host', undefined, undefined);
    expect(provider.isReadOnly).toBe(true);
    expect(provider.getStatus().needsAttention).toBe(false);
    // An anonymous answer still proves the endpoint spoke bunko's contract.
    expect(provider.getStatus().serverCompilesMetadata).toBe(true);
    // no folder creation / write attempts for read-only anonymous sessions
    expect(mockClient.exists).not.toHaveBeenCalled();
    expect(mockClient.createDirectory).not.toHaveBeenCalled();
    // no permission heuristics either
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a username with no password instead of connecting anonymously', async () => {
    // The only anonymous login is a fully blank one. A username with no
    // password is an incomplete credential, not a browse-only session — it
    // must not silently degrade to anonymous read-only.
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'anonymous' });

    await expect(
      provider.login({ serverUrl: 'https://host', username: 'alice' })
    ).rejects.toMatchObject({ name: 'ProviderError', code: 'INVALID_CREDENTIALS' });

    expect(identityMock).not.toHaveBeenCalled();
    expect(provider.isAuthenticated()).toBe(false);
  });
});

describe('WebDAVProvider write-permission fallback (OPTIONS Allow on the library folder)', () => {
  // The PROPFIND privilege probe finds nothing (404), so the OPTIONS Allow decides.
  function allowAnswer(allow: string | null) {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'OPTIONS') {
        return new Response('', { status: 200, headers: allow === null ? {} : { Allow: allow } });
      }
      return new Response('', { status: 404 });
    });
  }
  const check = async (allow: string | null) => {
    allowAnswer(allow);
    const provider = await freshProvider();
    return (provider as any).checkWritePermissions('https://host') as Promise<boolean>;
  };

  it('reads an Allow of only read methods as read-only', async () => {
    expect(await check('OPTIONS, GET, HEAD, PROPFIND')).toBe(false);
    // COPY only reads its source, and LOCK/UNLOCK come with class 2: still read-only.
    expect(await check('OPTIONS, GET, HEAD, PROPFIND, COPY, LOCK, UNLOCK')).toBe(false);
    // PROPPATCH changes only properties: a server lets a read-only account
    // keep dead properties, and no upload can follow from it.
    expect(await check('GET, HEAD, PROPFIND, PROPPATCH')).toBe(false);
  });

  it('reads a collection Allow without PUT or MKCOL (as Bunko sends) as writable', async () => {
    expect(
      await check('OPTIONS, HEAD, GET, PROPFIND, DELETE, COPY, MOVE, PROPPATCH, LOCK, UNLOCK')
    ).toBe(true);
  });

  it('reads a generic server’s Allow with PUT and MKCOL as writable', async () => {
    expect(await check('OPTIONS, GET, HEAD, POST, PUT, DELETE, MKCOL, PROPFIND')).toBe(true);
  });

  it('keeps assuming write access when Allow is absent or empty', async () => {
    expect(await check(null)).toBe(true);
    expect(await check('  ')).toBe(true);
    expect(await check(' , ')).toBe(true);
  });

  it('any single collection write method is enough, in any case', () => {
    for (const m of ['put', 'MKCOL', 'Delete', 'MOVE']) {
      expect(allowHeaderPermitsCollectionWrite(`GET, ${m}`)).toBe(true);
    }
    expect(allowHeaderPermitsCollectionWrite('GET, HEAD')).toBe(false);
    expect(allowHeaderPermitsCollectionWrite('GET, PROPPATCH')).toBe(false);
    expect(allowHeaderPermitsCollectionWrite(null)).toBeNull();
  });

  it('a generic server whose Allow lists only read methods connects read-only', async () => {
    allowAnswer('OPTIONS, GET, HEAD, PROPFIND');
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });

    await provider.login({ serverUrl: 'https://host', username: 'u', password: 'pw' });

    expect(provider.isReadOnly).toBe(true);
  });
});

describe('WebDAVProvider write-permission probe (PROPFIND current-user-privilege-set)', () => {
  const privileges = (...names: string[]) =>
    `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response>` +
    `<D:href>/mokuro-reader/</D:href><D:propstat><D:prop><D:current-user-privilege-set>` +
    names.map((n) => `<D:privilege><D:${n}/></D:privilege>`).join('') +
    `</D:current-user-privilege-set></D:prop><D:status>HTTP/1.1 200 OK</D:status>` +
    `</D:propstat></D:response></D:multistatus>`;
  const check = async (...names: string[]) => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === 'PROPFIND'
        ? new Response(privileges(...names), { status: 207 })
        : new Response('', { status: 404 })
    );
    const provider = await freshProvider();
    return (provider as any).checkWritePermissions('https://host') as Promise<boolean>;
  };

  it('read alone is read-only; write or all is writable', async () => {
    expect(await check('read', 'read-current-user-privilege-set')).toBe(false);
    expect(await check('read', 'write')).toBe(true);
    expect(await check('all')).toBe(true);
  });

  it('bind or unbind on the folder (add or remove members) is writable', async () => {
    expect(await check('read', 'bind')).toBe(true);
    expect(await check('read', 'unbind')).toBe(true);
  });

  it('write-content is writable; privileges that only share a prefix with write are not', async () => {
    expect(await check('read', 'write-content')).toBe(true);
    // Properties and the ACL are no upload (RFC 3744 §3.3, §3.8).
    expect(await check('read', 'write-properties')).toBe(false);
    expect(await check('read', 'write-acl')).toBe(false);
    expect(await check('read', 'write-properties', 'write-acl')).toBe(false);
  });
});

describe('WebDAVProvider getStatus().accountScope', () => {
  it('is undefined before any connection', async () => {
    const provider = await freshProvider();
    expect(provider.getStatus().accountScope).toBeUndefined();
  });

  it('is `webdav:<serverUrl>|<username>` after login', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue(authenticatedIdentity());

    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });

    expect(provider.getStatus().accountScope).toBe('webdav:https://host/|alice');
  });

  it('omits the username segment for a password-only (no-username) session', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'anonymous' });

    await provider.login({ serverUrl: 'https://host' });

    expect(provider.getStatus().accountScope).toBe('webdav:https://host/');
  });

  it('strips embedded userinfo from a credentialed URL so no password reaches the persisted scope', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue(authenticatedIdentity());

    await provider.login({
      serverUrl: 'https://sneaky:hunter2@host/dav',
      username: 'alice',
      password: 'pw'
    });

    const scope = provider.getStatus().accountScope;
    expect(scope).not.toContain('hunter2');
    expect(scope).not.toContain('sneaky');
    expect(scope).toBe('webdav:https://host/dav|alice');
  });
});

describe('WebDAVProvider session restore', () => {
  it('clears only the password and flags attention when stored credentials are rejected', async () => {
    localStorage.setItem('webdav_server_url', 'https://host');
    localStorage.setItem('webdav_username', 'alice');
    localStorage.setItem('webdav_password', 'stale');
    localStorage.setItem('active_cloud_provider', 'webdav');

    identityMock.mockResolvedValueOnce({ kind: 'invalid-credentials' }); // restore with creds

    const provider = await freshProvider();

    expect(localStorage.getItem('webdav_password')).toBeNull();
    expect(localStorage.getItem('webdav_server_url')).toBe('https://host');
    expect(localStorage.getItem('webdav_username')).toBe('alice');
    expect(localStorage.getItem('active_cloud_provider')).toBe('webdav');
    expect(provider.getStatus().needsAttention).toBe(true);
    // No silent anonymous fallback: the session is logged out, prompting a
    // re-login rather than quietly browsing read-only.
    expect(provider.isAuthenticated()).toBe(false);
    // only ONE identity check (the rejected one) — no anonymous reconnect
    expect(identityMock).toHaveBeenCalledTimes(1);
  });

  it('flags attention without reconnecting when restoring a username-without-password session', async () => {
    localStorage.setItem('webdav_server_url', 'https://host');
    localStorage.setItem('webdav_username', 'alice');
    localStorage.setItem('active_cloud_provider', 'webdav');

    const provider = await freshProvider();

    expect(provider.getStatus().needsAttention).toBe(true);
    // logged out, not anonymously browsing
    expect(provider.isAuthenticated()).toBe(false);
    // username preserved for login-form pre-fill
    expect(localStorage.getItem('webdav_username')).toBe('alice');
    // no connection attempt at all — nothing to silently fall back to
    expect(identityMock).not.toHaveBeenCalled();
  });

  it('keeps the stored password when restore hits a rate-limited (429) identity check (M-6)', async () => {
    // A hot server-side limiter (shared NAT being brute-forced, the user's own
    // other tab) must NOT be treated as credential rejection during startup
    // restore - the password is still valid and must survive for retry.
    localStorage.setItem('webdav_server_url', 'https://host');
    localStorage.setItem('webdav_username', 'alice');
    localStorage.setItem('webdav_password', 'pw');
    localStorage.setItem('active_cloud_provider', 'webdav');

    identityMock.mockResolvedValue({ kind: 'rate-limited' });

    const provider = await freshProvider();

    expect(localStorage.getItem('webdav_password')).toBe('pw');
    expect(localStorage.getItem('webdav_username')).toBe('alice');
    expect(localStorage.getItem('webdav_server_url')).toBe('https://host');
    expect(provider.getStatus().needsAttention).toBe(false);
  });

  it('keeps credentials on temporary (non-auth) restore failures', async () => {
    localStorage.setItem('webdav_server_url', 'https://host');
    localStorage.setItem('webdav_username', 'alice');
    localStorage.setItem('webdav_password', 'pw');
    localStorage.setItem('active_cloud_provider', 'webdav');

    mockClient.getDirectoryContents.mockRejectedValue(new Error('Failed to fetch'));

    const provider = await freshProvider();

    expect(localStorage.getItem('webdav_password')).toBe('pw');
    expect(localStorage.getItem('webdav_username')).toBe('alice');
    expect(provider.getStatus().needsAttention).toBe(false);
  });

  describe('after a start without an answer', () => {
    async function unanswered() {
      localStorage.setItem('webdav_server_url', 'https://host');
      localStorage.setItem('webdav_username', 'alice');
      localStorage.setItem('webdav_password', 'pw');
      localStorage.setItem('active_cloud_provider', 'webdav');
      mockClient.getDirectoryContents.mockRejectedValue(new Error('Failed to fetch'));
      identityMock.mockReset().mockResolvedValue({ kind: 'unsupported' });
      return freshProvider();
    }

    it('signs in when it is asked again, with one attempt at a time', async () => {
      const provider = await unanswered();
      expect(provider.sessionPending).toBe(true);
      await provider.resumeSession();
      expect(provider.sessionPending).toBe(true);
      expect(provider.isAuthenticated()).toBe(false);

      mockClient.getDirectoryContents.mockReset().mockResolvedValue([]);
      await Promise.all([provider.resumeSession(), provider.resumeSession()]);
      expect(mockClient.getDirectoryContents).toHaveBeenCalledTimes(1);
      expect(provider.isAuthenticated()).toBe(true);
      expect(provider.sessionPending).toBe(false);
      await provider.resumeSession();
      expect(mockClient.getDirectoryContents).toHaveBeenCalledTimes(1);
    });

    it('asks for a sign-in when the password was refused meanwhile', async () => {
      const provider = await unanswered();
      mockClient.getDirectoryContents.mockReset().mockResolvedValue([]);
      identityMock.mockResolvedValueOnce({ kind: 'invalid-credentials' });
      await provider.resumeSession();
      expect(provider.sessionPending).toBe(false);
      expect(provider.getStatus().needsAttention).toBe(true);
    });

    it('stays signed out when the user signs out during the attempt', async () => {
      const provider = await unanswered();
      let answer!: (files: never[]) => void;
      mockClient.getDirectoryContents
        .mockReset()
        .mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const attempt = provider.resumeSession();
      await vi.waitFor(() => expect(mockClient.getDirectoryContents).toHaveBeenCalled());
      await provider.logout();
      answer([]);
      await attempt;
      expect(provider.isAuthenticated()).toBe(false);
      expect(provider.sessionPending).toBe(false);
      expect(localStorage.getItem('webdav_password')).toBeNull();
      expect(localStorage.getItem('active_cloud_provider')).toBeNull();
    });
  });
});

describe('WebDAVProvider write-failure policy', () => {
  async function loggedInProvider(opts: {
    capabilities?: typeof REGISTERED_PERMS | null;
    hasPassword: boolean;
  }): Promise<WebDAVProvider> {
    const provider = await freshProvider();
    if (opts.capabilities) {
      identityMock.mockResolvedValue({
        kind: 'authenticated',
        username: 'alice',
        role: 'registered',
        permissions: { ...opts.capabilities }
      });
    } else {
      identityMock.mockResolvedValue({ kind: 'unsupported' });
    }
    // A credential-less session is a fully blank (anonymous) login — username
    // is only sent alongside a password now.
    await provider.login({
      serverUrl: 'https://host',
      username: opts.hasPassword ? 'alice' : undefined,
      password: opts.hasPassword ? 'pw' : undefined
    });
    return provider;
  }

  it('does NOT demote to read-only on 403 when the server reports canWriteProgress', async () => {
    const provider = await loggedInProvider({ capabilities: REGISTERED_PERMS, hasPassword: true });
    mockCore.uploadFile.mockRejectedValue(new Error('Request failed with status 403 Forbidden'));

    await expect(provider.uploadFile('Series/v1.cbz', new Blob(['x']))).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      webdavErrorType: 'permission'
    });

    expect(provider.isReadOnly).toBe(false);
    expect(provider.getStatus().needsAttention).toBe(false);
  });

  it('demotes to read-only on 403 when capabilities are unknown (generic server)', async () => {
    const provider = await loggedInProvider({ capabilities: null, hasPassword: true });
    mockCore.uploadFile.mockRejectedValue(new Error('Request failed with status 403 Forbidden'));

    await expect(provider.uploadFile('Series/v1.cbz', new Blob(['x']))).rejects.toMatchObject({
      code: 'PERMISSION_DENIED'
    });

    expect(provider.isReadOnly).toBe(true);
  });

  it('treats 401 as auth failure (not read-only) when the session has a password', async () => {
    const provider = await loggedInProvider({ capabilities: REGISTERED_PERMS, hasPassword: true });
    expect(localStorage.getItem('webdav_password')).toBe('pw');
    mockCore.uploadFile.mockRejectedValue(new Error('Request failed with status 401'));

    await expect(provider.uploadFile('Series/v1.cbz', new Blob(['x']))).rejects.toMatchObject({
      code: 'AUTH_FAILED',
      webdavErrorType: 'auth',
      isAuthError: true
    });

    expect(provider.isReadOnly).toBe(false);
    expect(provider.getStatus().needsAttention).toBe(true);
    // password cleared, URL + username kept
    expect(localStorage.getItem('webdav_password')).toBeNull();
    expect(localStorage.getItem('webdav_server_url')).toBe('https://host');
    expect(localStorage.getItem('webdav_username')).toBe('alice');
  });

  it('falls back to read-only demotion on 401 for credential-less sessions', async () => {
    const provider = await loggedInProvider({ capabilities: null, hasPassword: false });
    mockCore.uploadFile.mockRejectedValue(new Error('Request failed with status 401'));

    await expect(provider.uploadFile('Series/v1.cbz', new Blob(['x']))).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      webdavErrorType: 'permission'
    });

    expect(provider.isReadOnly).toBe(true);
    expect(provider.getStatus().needsAttention).toBe(false);
  });

  it('still treats 405 as a read-only server', async () => {
    const provider = await loggedInProvider({ capabilities: null, hasPassword: true });
    mockCore.uploadFile.mockRejectedValue(new Error('405 Method Not Allowed'));

    await expect(provider.uploadFile('Series/v1.cbz', new Blob(['x']))).rejects.toMatchObject({
      code: 'PERMISSION_DENIED'
    });

    expect(provider.isReadOnly).toBe(true);
    expect(provider.getStatus().needsAttention).toBe(false);
    expect(localStorage.getItem('webdav_password')).toBe('pw');
  });

  it('routes deleteFile 401 failures through the auth policy', async () => {
    const provider = await loggedInProvider({ capabilities: REGISTERED_PERMS, hasPassword: true });
    mockClient.deleteFile.mockRejectedValue(new Error('Request failed with status 401'));

    await expect(
      provider.deleteFile({
        provider: 'webdav',
        fileId: '/mokuro-reader/Series/v1.cbz',
        path: 'Series/v1.cbz',
        modifiedTime: '2026-01-01',
        size: 1
      })
    ).rejects.toMatchObject({ code: 'AUTH_FAILED', webdavErrorType: 'auth' });

    expect(provider.getStatus().needsAttention).toBe(true);
  });

  it('a 403 on the series COLLECTION delete asks for per-file deletion, without demotion', async () => {
    // mokuro-bunko: an uploader may delete its own files, never a top-level folder.
    const provider = await loggedInProvider({ capabilities: REGISTERED_PERMS, hasPassword: true });
    mockClient.exists.mockResolvedValue(true);
    mockClient.deleteFile.mockRejectedValue(
      Object.assign(new Error('Invalid response: 403 Forbidden'), { status: 403 })
    );

    await expect(provider.deleteSeriesFolder('Series')).rejects.toMatchObject({
      code: 'FOLDER_DELETE_REFUSED'
    });
    expect(provider.isReadOnly).toBe(false);
    expect(provider.getStatus().needsAttention).toBe(false);
  });

  it('reports canAddFiles from identity, and absent for a generic server', async () => {
    const registered = await loggedInProvider({
      capabilities: REGISTERED_PERMS,
      hasPassword: true
    });
    expect(registered.getStatus().canAddFiles).toBe(false);
    expect(registered.isReadOnly).toBe(false); // progress still syncs
    const generic = await loggedInProvider({ capabilities: null, hasPassword: true });
    expect(generic.getStatus().canAddFiles).toBeUndefined();
  });

  it('a 403 on a rename MOVE says the account cannot rename, without demotion', async () => {
    const provider = await loggedInProvider({ capabilities: REGISTERED_PERMS, hasPassword: true });
    mockClient.exists.mockImplementation(async (path: string) => !path.includes('New'));
    mockClient.moveFile.mockRejectedValue(new Error('Invalid response: 403 Forbidden'));

    await expect(
      provider.renameFile(
        {
          provider: 'webdav',
          fileId: '/mokuro-reader/S/Old.cbz',
          path: 'S/Old.cbz',
          modifiedTime: '2026-01-01',
          size: 1
        },
        'S/New.cbz'
      )
    ).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: "This account can't rename on this server"
    });
    expect(provider.isReadOnly).toBe(false);
  });

  it('errors thrown by the policy are ProviderError instances', async () => {
    const provider = await loggedInProvider({ capabilities: REGISTERED_PERMS, hasPassword: true });
    mockCore.uploadFile.mockRejectedValue(new Error('Request failed with status 401'));

    await expect(provider.uploadFile('Series/v1.cbz', new Blob(['x']))).rejects.toBeInstanceOf(
      ProviderError
    );
  });
});

// A server that stops taking the password mid-session (changed elsewhere, an app
// password revoked) refuses the reads first: a sync downloads volume-data.json before
// it writes anything. Those reads must ask for a new sign-in as a refused write does,
// or an idle device fails every sync with a retryable "download failed" forever.
describe('WebDAVProvider read-failure policy', () => {
  const VOLUME_DATA = {
    provider: 'webdav' as const,
    fileId: '/mokuro-reader/volume-data.json',
    path: 'volume-data.json',
    modifiedTime: '2026-10-29T00:00:00.000Z',
    size: 2
  };

  async function connected(hasPassword: boolean): Promise<WebDAVProvider> {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    await provider.login({
      serverUrl: 'https://host',
      username: hasPassword ? 'alice' : undefined,
      password: hasPassword ? 'pw' : undefined
    });
    return provider;
  }

  it('a download refused 401 with a password-backed session asks for a new sign-in', async () => {
    const provider = await connected(true);
    mockCore.downloadFile.mockRejectedValue(new Error('WebDAV download failed: 401 Unauthorized'));

    await expect(provider.downloadFile(VOLUME_DATA)).rejects.toMatchObject({
      code: 'AUTH_FAILED',
      webdavErrorType: 'auth',
      isAuthError: true,
      isNetworkError: false
    });
    expect(provider.getStatus().needsAttention).toBe(true);
    expect(provider.isReadOnly).toBe(false);
    // password cleared, URL + username kept for the pre-filled form
    expect(localStorage.getItem('webdav_password')).toBeNull();
    expect(localStorage.getItem('webdav_server_url')).toBe('https://host');
    expect(localStorage.getItem('webdav_username')).toBe('alice');
  });

  it('a listing refused 401 with a password-backed session asks for a new sign-in', async () => {
    const provider = await connected(true);
    mockClient.getDirectoryContents.mockRejectedValue(
      Object.assign(new Error('Invalid response: 401 Unauthorized'), { status: 401 })
    );

    await expect(provider.listCloudVolumes()).rejects.toMatchObject({
      code: 'AUTH_FAILED',
      isAuthError: true
    });
    expect(provider.getStatus().needsAttention).toBe(true);
  });

  it('a control file refused 401 with a password-backed session asks for a new sign-in', async () => {
    const provider = await connected(true);
    fetchMock.mockResolvedValueOnce(new Response('', { status: 401 }));

    await expect(provider.readControlFile('volume-data.json')).rejects.toMatchObject({
      code: 'AUTH_FAILED',
      isAuthError: true
    });
    expect(provider.getStatus().needsAttention).toBe(true);
  });

  it('a credential-less session keeps a refused download a download failure', async () => {
    const provider = await connected(false);
    mockCore.downloadFile.mockRejectedValue(new Error('WebDAV download failed: 401 Unauthorized'));

    await expect(provider.downloadFile(VOLUME_DATA)).rejects.toMatchObject({
      code: 'DOWNLOAD_FAILED'
    });
    expect(provider.getStatus().needsAttention).toBe(false);
  });

  it('any other refused download stays a retryable download failure', async () => {
    const provider = await connected(true);
    mockCore.downloadFile.mockRejectedValue(
      new Error('WebDAV download failed: 503 Service Unavailable')
    );

    await expect(provider.downloadFile(VOLUME_DATA)).rejects.toMatchObject({
      code: 'DOWNLOAD_FAILED',
      isNetworkError: true
    });
    expect(provider.getStatus().needsAttention).toBe(false);
    expect(localStorage.getItem('webdav_password')).toBe('pw');
  });
});

describe('WebDAVProvider renameFile idempotency & typed NOT_FOUND', () => {
  async function loggedInProvider(): Promise<WebDAVProvider> {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({
      kind: 'authenticated',
      username: 'alice',
      role: 'registered',
      permissions: { ...REGISTERED_PERMS }
    });
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    return provider;
  }

  const sourceFile = {
    provider: 'webdav' as const,
    fileId: '/mokuro-reader/Old Series/Volume 1.cbz',
    path: 'Old Series/Volume 1.cbz',
    modifiedTime: 't',
    size: 100
  };
  const DEST = '/mokuro-reader/New Series/Volume 1.cbz';

  it('treats an occupied destination as OUR prior move only when the source is gone AND sizes match', async () => {
    const provider = await loggedInProvider();
    mockClient.exists.mockImplementation(
      async (path: string) => path !== sourceFile.fileId // dest + folders exist, source gone
    );
    mockClient.stat.mockResolvedValue({ size: 100 });

    const result = await provider.renameFile(sourceFile, 'New Series/Volume 1.cbz');

    expect(result.path).toBe('New Series/Volume 1.cbz');
    expect(mockClient.moveFile).not.toHaveBeenCalled();
    expect(mockClient.stat).toHaveBeenCalledWith(DEST);
    // The idempotent-retry branch is a second fabrication site: it must also
    // carry the ORIGINAL file's real modifiedTime, not the wall clock.
    expect(result.modifiedTime).toBe(sourceFile.modifiedTime);
  });

  it('throws TARGET_EXISTS when the source is gone but the occupant has a different size', async () => {
    // A different file at the destination (another volume's backup) must not
    // be silently adopted — the pre-PR loud conflict is the safe behavior.
    const provider = await loggedInProvider();
    mockClient.exists.mockImplementation(async (path: string) => path !== sourceFile.fileId);
    mockClient.stat.mockResolvedValue({ size: 999 });

    await expect(provider.renameFile(sourceFile, 'New Series/Volume 1.cbz')).rejects.toMatchObject({
      code: 'TARGET_EXISTS'
    });
  });

  it('throws TARGET_EXISTS on a genuine collision (source still present)', async () => {
    const provider = await loggedInProvider();
    mockClient.exists.mockResolvedValue(true); // source AND destination exist

    await expect(provider.renameFile(sourceFile, 'New Series/Volume 1.cbz')).rejects.toMatchObject({
      code: 'TARGET_EXISTS'
    });
    expect(mockClient.moveFile).not.toHaveBeenCalled();
  });

  it('maps a 404 from the MOVE to typed NOT_FOUND (source vanished)', async () => {
    const provider = await loggedInProvider();
    mockClient.exists.mockImplementation(
      async (path: string) => path.startsWith('/mokuro-reader') && !path.endsWith('.cbz')
    );
    mockClient.moveFile.mockRejectedValue(
      Object.assign(new Error('Request failed with status 404 Not Found'), { status: 404 })
    );

    await expect(provider.renameFile(sourceFile, 'New Series/Volume 1.cbz')).rejects.toMatchObject({
      code: 'NOT_FOUND'
    });
  });

  it('maps a 404 delete to typed NOT_FOUND so the shared layer can treat it as converged', async () => {
    const provider = await loggedInProvider();
    mockClient.deleteFile.mockRejectedValue(
      Object.assign(new Error('Request failed with status 404 Not Found'), { status: 404 })
    );

    await expect(provider.deleteFile(sourceFile)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(provider.isReadOnly).toBe(false); // 404 is not a permission signal
  });

  it('preserves the source file’s real modifiedTime through a normal rename (never fabricates from the client clock)', async () => {
    const provider = await loggedInProvider();
    mockClient.exists.mockResolvedValue(false); // no collision anywhere along the path
    mockClient.moveFile.mockResolvedValue(undefined);

    const result = await provider.renameFile(sourceFile, 'New Series/Volume 1.cbz');

    expect(mockClient.moveFile).toHaveBeenCalled();
    expect(result.path).toBe('New Series/Volume 1.cbz');
    // MUST equal the ORIGINAL exactly — not "close to now".
    expect(result.modifiedTime).toBe(sourceFile.modifiedTime);
    expect(result.modifiedTimeProvisional).toBeUndefined();
  });

  it('keeps modifiedTimeProvisional through a rename when the source was only ever a client-clock guess', async () => {
    const provider = await loggedInProvider();
    mockClient.exists.mockResolvedValue(false);
    mockClient.moveFile.mockResolvedValue(undefined);
    const provisionalSource = { ...sourceFile, modifiedTimeProvisional: true };

    const result = await provider.renameFile(provisionalSource, 'New Series/Volume 1.cbz');

    expect(result.modifiedTime).toBe(sourceFile.modifiedTime);
    expect(result.modifiedTimeProvisional).toBe(true);
  });
});

describe('WebDAVProvider staged, verified PUTs (X-Mokuro-Put)', () => {
  function optionsAnswer(put: string | null) {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'OPTIONS') {
        return new Response('', {
          status: 200,
          headers: {
            Allow: 'OPTIONS, GET, PUT, DELETE, MKCOL, PROPFIND',
            ...(put ? { 'X-Mokuro-Put': put } : {})
          }
        });
      }
      return new Response('', { status: 404 });
    });
  }

  it('records the header from the OPTIONS probe of a mokuro-bunko server', async () => {
    optionsAnswer('verified');
    const provider = await freshProvider();
    identityMock.mockResolvedValue(authenticatedIdentity());
    await provider.login({ serverUrl: 'https://host/', username: 'alice', password: 'pw' });
    expect(await provider.getWorkerUploadCredentials()).toMatchObject({
      webdavPutVerified: true
    });
  });

  it('records it from the permissions probe of a generic-path server too', async () => {
    optionsAnswer('verified');
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    await provider.login({ serverUrl: 'https://host', username: 'u', password: 'pw' });
    expect((await provider.getWorkerUploadCredentials()).webdavPutVerified).toBe(true);
  });

  it('is off for a server that does not send it', async () => {
    optionsAnswer(null);
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    await provider.login({ serverUrl: 'https://host', username: 'u', password: 'pw' });
    expect((await provider.getWorkerUploadCredentials()).webdavPutVerified).toBe(false);
  });

  it('records it from a PUT response, and forgets it for another server', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    await provider.login({ serverUrl: 'https://host', username: 'u', password: 'pw' });
    expect((await provider.getWorkerUploadCredentials()).webdavPutVerified).toBe(false);

    mockCore.uploadFile.mockResolvedValue({ fileId: '/x', serverPutVerified: true });
    await provider.uploadFile('Series/Vol 1.cbz', new Blob(['x']));
    expect((await provider.getWorkerUploadCredentials()).webdavPutVerified).toBe(true);

    await provider.login({ serverUrl: 'https://other', username: 'u', password: 'pw' });
    expect((await provider.getWorkerUploadCredentials()).webdavPutVerified).toBe(false);
  });

  it('notePutVerified records it for the connected server (worker-driven uploads)', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    await provider.login({ serverUrl: 'https://host', username: 'u', password: 'pw' });
    provider.notePutVerified();
    expect((await provider.getWorkerUploadCredentials()).webdavPutVerified).toBe(true);
  });

  it('a mokuro-bunko that does not send it replaces files in place all the same', async () => {
    optionsAnswer(null);
    const provider = await freshProvider();
    identityMock.mockResolvedValue(authenticatedIdentity());
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    expect(await provider.getWorkerUploadCredentials()).toMatchObject({
      webdavPutVerified: false,
      webdavReplacesInPlace: true
    });
  });
});
/** A `webdav`-library failure: the status, and the Response it came from. */
function davError(status: number, headers: Record<string, string> = {}) {
  return Object.assign(new Error(`Invalid response: ${status} Service Unavailable`), {
    status,
    response: new Response(null, { status, headers })
  });
}

describe('WebDAVProvider and a 503 that names its wait (Retry-After)', () => {
  async function connected(): Promise<WebDAVProvider> {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    vi.useFakeTimers();
    return provider;
  }

  afterEach(() => vi.useRealTimers());

  function volumeFile(name: string) {
    return {
      provider: 'webdav' as const,
      fileId: `/mokuro-reader/Series/${name}`,
      path: `Series/${name}`,
      modifiedTime: 't',
      size: 10
    };
  }

  it('a volume delete recovers from one 503 + Retry-After on one of its files', async () => {
    const provider = await connected();
    // The rig's case: the lease fence (or a file changed behind the index)
    // answered one DELETE 503 + Retry-After; the server did not apply it.
    mockClient.deleteFile.mockReset().mockImplementation(async (path: string) => {
      if (path.endsWith('.mokuro') && mockClient.deleteFile.mock.calls.length === 2) {
        throw davError(503, { 'Retry-After': '1' });
      }
    });
    const files = [
      'Vol 1 renamed.webp',
      'Vol 1 renamed.mokuro',
      'Vol 1 renamed.edit.mokuro',
      'Vol 1 renamed.tr-en.mokuro',
      'Vol 1 renamed.cbz'
    ].map(volumeFile);
    const done = (async () => {
      for (const file of files) await provider.deleteFile(file);
    })();
    await vi.advanceTimersByTimeAsync(999);
    expect(mockClient.deleteFile).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(done).resolves.toBeUndefined();
    expect(mockClient.deleteFile.mock.calls.map((c) => c[0])).toEqual([
      '/mokuro-reader/Series/Vol 1 renamed.webp',
      '/mokuro-reader/Series/Vol 1 renamed.mokuro',
      '/mokuro-reader/Series/Vol 1 renamed.mokuro',
      '/mokuro-reader/Series/Vol 1 renamed.edit.mokuro',
      '/mokuro-reader/Series/Vol 1 renamed.tr-en.mokuro',
      '/mokuro-reader/Series/Vol 1 renamed.cbz'
    ]);
    expect(provider.getStatus().isReadOnly).toBe(false);
  });

  it('retries at most twice, then fails as before', async () => {
    const provider = await connected();
    mockClient.deleteFile.mockReset().mockRejectedValue(davError(503, { 'Retry-After': '1' }));
    const done = provider.deleteFile(volumeFile('V.cbz')).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await done).toMatchObject({ code: 'DELETE_FAILED' });
    expect(mockClient.deleteFile).toHaveBeenCalledTimes(3);
  });

  it('a 503 without a readable Retry-After, or one over 30 s, is not retried', async () => {
    const provider = await connected();
    for (const headers of [{}, { 'Retry-After': '31' }, { 'Retry-After': 'later' }] as Array<
      Record<string, string>
    >) {
      mockClient.deleteFile.mockReset().mockRejectedValue(davError(503, headers));
      await expect(provider.deleteFile(volumeFile('V.cbz'))).rejects.toMatchObject({
        code: 'DELETE_FAILED'
      });
      expect(mockClient.deleteFile).toHaveBeenCalledTimes(1);
    }
  });

  it('waits out a 429 that names its wait, as a 503', async () => {
    const provider = await connected();
    mockClient.deleteFile
      .mockReset()
      .mockRejectedValueOnce(davError(429, { 'Retry-After': '1' }))
      .mockResolvedValue(undefined);
    const done = provider.deleteFile(volumeFile('V.cbz')).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await done).toBeUndefined();
    expect(mockClient.deleteFile).toHaveBeenCalledTimes(2);

    mockClient.deleteFile.mockReset().mockRejectedValue(davError(429));
    await expect(provider.deleteFile(volumeFile('V.cbz'))).rejects.toMatchObject({
      code: 'DELETE_FAILED'
    });
    expect(mockClient.deleteFile).toHaveBeenCalledTimes(1);
  });

  it('a MOVE refused 503 + Retry-After is sent again (a 503 is not applied)', async () => {
    const provider = await connected();
    mockClient.exists.mockImplementation(
      async (path: string) => !path.startsWith('/mokuro-reader/New')
    );
    mockClient.moveFile
      .mockReset()
      .mockRejectedValueOnce(davError(503, { 'Retry-After': '2' }))
      .mockResolvedValue(undefined);
    const done = provider.renameFile(volumeFile('V.cbz'), 'New/V.cbz');
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(done).resolves.toMatchObject({ path: 'New/V.cbz' });
    expect(mockClient.moveFile).toHaveBeenCalledTimes(2);
  });

  it('re-sends a PUT body it can read again, never a stream', async () => {
    const provider = await connected();
    const client = (provider as unknown as { client: typeof mockClient }).client;
    mockClient.putFileContents
      .mockReset()
      .mockRejectedValueOnce(davError(503, { 'Retry-After': '1' }))
      .mockResolvedValue(true);
    const done = client.putFileContents('/mokuro-reader/x.json', '{}');
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(done).resolves.toBe(true);
    expect(mockClient.putFileContents.mock.calls.map((c) => c[1])).toEqual(['{}', '{}']);

    mockClient.putFileContents
      .mockReset()
      .mockRejectedValueOnce(davError(503, { 'Retry-After': '1' }))
      .mockResolvedValue(true);
    const stream = new ReadableStream();
    await expect(client.putFileContents('/mokuro-reader/x.json', stream)).rejects.toMatchObject({
      status: 503
    });
    expect(mockClient.putFileContents).toHaveBeenCalledTimes(1);
  });

  it("an abort stops the wait: login's 10 s connection timeout still ends it", async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    vi.useFakeTimers();
    mockClient.getDirectoryContents
      .mockReset()
      .mockRejectedValue(davError(503, { 'Retry-After': '30' }));
    const done = provider
      .login({ serverUrl: 'https://host', username: 'alice', password: 'pw' })
      .catch((e: unknown) => e);
    let settled = false;
    void done.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toBe(true);
    // The server said busy, not unreachable: the 503 is what the user is told.
    const error = (await done) as ProviderError;
    expect(error.message).toContain('503');
    expect(error.webdavErrorType).not.toBe('connection');
    expect(mockClient.getDirectoryContents).toHaveBeenCalledTimes(1);
  });

  it('fetchWithRetryAfter: an abort ends the wait and returns the 503 it got', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(
      async () => new Response('busy', { status: 503, headers: { 'Retry-After': '30' } })
    );
    const controller = new AbortController();
    const done = fetchWithRetryAfter(fetchImpl as unknown as typeof fetch, 'https://host/x', {
      signal: controller.signal
    });
    await vi.advanceTimersByTimeAsync(5_000);
    controller.abort();
    const response = await done;
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('busy');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('WebDAVProvider.readControlFile()', () => {
  const MARKER = '.mokuro-bunko.json';
  const URL_OF_MARKER = 'https://host/mokuro-reader/.mokuro-bunko.json';

  function freshMarkerBody() {
    return JSON.stringify({
      version: 1,
      kind: 'mokuro-bunko',
      instance_id: 'aaa',
      instance_name: 'nas',
      epoch: 1,
      claimed_at: '2026-10-12T09:00:00Z',
      heartbeat_at: new Date().toISOString(),
      ttl_s: 900,
      state: 'active',
      compiles: ['series.json', 'catalog.json'],
      ocr: true,
      queue: '.mokuro-queue.json'
    });
  }

  /** A plain (non-bunko) WebDAV: no identity endpoint, no PUT_VERIFIED. */
  async function plainConnected(): Promise<WebDAVProvider> {
    resetCloudBunkoMarkersForTest();
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' } as any);
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    fetchMock.mockReset();
    return provider;
  }

  function lastGet() {
    const call = fetchMock.mock.calls.at(-1)!;
    return { url: String(call[0]), init: call[1] as RequestInit };
  }

  it('reads one node with a no-store GET carrying the account Authorization', async () => {
    const provider = await plainConnected();
    fetchMock.mockResolvedValueOnce(
      new Response(freshMarkerBody(), {
        status: 200,
        headers: { ETag: '"v1"', 'Last-Modified': 'Mon, 12 Oct 2026 09:00:00 GMT' }
      })
    );

    const result = (await provider.readControlFile(MARKER)) as any;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { url, init } = lastGet();
    expect(url).toBe(URL_OF_MARKER);
    expect(init.method).toBe('GET');
    expect(init.cache).toBe('no-store');
    const auth = (init.headers as Record<string, string>).Authorization;
    expect(auth).toBeTruthy();
    expect(auth).toBe(provider.authorizationHeader());
    expect((init.headers as Record<string, string>)['If-None-Match']).toBeUndefined();
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]).toMatchObject({
      id: URL_OF_MARKER,
      etag: '"v1"',
      modified: '2026-10-12T09:00:00.000Z'
    });
    expect(JSON.parse(await result.nodes[0].blob.text()).instance_id).toBe('aaa');
  });

  it('sends If-None-Match with the server ETag and maps 304 to not-modified', async () => {
    const provider = await plainConnected();
    fetchMock.mockResolvedValueOnce(
      new Response(freshMarkerBody(), { status: 200, headers: { ETag: '"v1"' } })
    );
    const first = (await provider.readControlFile(MARKER)) as any;

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 304 }));
    const second = await provider.readControlFile(MARKER, { ifNoneMatch: first.etag });

    expect(second).toBe('not-modified');
    expect((lastGet().init.headers as Record<string, string>)['If-None-Match']).toBe('"v1"');
  });

  it('does not send If-None-Match for an unknown set etag, and reads the new version', async () => {
    const provider = await plainConnected();
    fetchMock.mockResolvedValueOnce(
      new Response(freshMarkerBody(), { status: 200, headers: { ETag: '"v1"' } })
    );
    await provider.readControlFile(MARKER);

    fetchMock.mockResolvedValueOnce(
      new Response(freshMarkerBody(), { status: 200, headers: { ETag: '"v2"' } })
    );
    const next = (await provider.readControlFile(MARKER, { ifNoneMatch: 'something-else' })) as any;

    expect((lastGet().init.headers as Record<string, string>)['If-None-Match']).toBeUndefined();
    expect(next.nodes[0].etag).toBe('"v2"');
  });

  it('falls back to Last-Modified, then a body fingerprint, when there is no ETag', async () => {
    const provider = await plainConnected();
    fetchMock.mockResolvedValueOnce(
      new Response('{}', {
        status: 200,
        headers: { 'Last-Modified': 'Mon, 12 Oct 2026 09:00:00 GMT' }
      })
    );
    const byDate = (await provider.readControlFile(MARKER)) as any;
    expect(byDate.nodes[0].etag).toMatch(/^Mon, 12 Oct 2026 09:00:00 GMT len2-[0-9a-f]+$/);
    expect(byDate.nodes[0].modified).toBe('2026-10-12T09:00:00.000Z');

    fetchMock.mockResolvedValueOnce(new Response('{"a":1}', { status: 200 }));
    const byBody = (await provider.readControlFile(MARKER)) as any;
    expect(byBody.nodes[0].etag).toMatch(/^len7-[0-9a-f]+$/);
    expect(byBody.nodes[0].modified).toBeUndefined();
  });

  describe('a server that hides ETag from the page', () => {
    const SAME_SECOND = 'Mon, 12 Oct 2026 09:00:00 GMT';
    const hidden = (body: string) =>
      new Response(body, { status: 200, headers: { 'Last-Modified': SAME_SECOND } });

    it('reads a second body written in the same second of Last-Modified', async () => {
      const provider = await plainConnected();
      fetchMock.mockResolvedValueOnce(hidden('{"state":"active"}'));
      const first = (await provider.readControlFile(MARKER)) as any;

      fetchMock.mockResolvedValueOnce(hidden('{"state":"released"}'));
      const second = (await provider.readControlFile(MARKER, { ifNoneMatch: first.etag })) as any;

      expect(second).not.toBe('not-modified');
      expect(await second.nodes[0].blob.text()).toBe('{"state":"released"}');
      expect(second.etag).not.toBe(first.etag);
    });

    it('still says not-modified for the same body and Last-Modified', async () => {
      const provider = await plainConnected();
      fetchMock.mockResolvedValueOnce(hidden('{"state":"active"}'));
      const first = (await provider.readControlFile(MARKER)) as any;

      fetchMock.mockResolvedValueOnce(hidden('{"state":"active"}'));
      expect(await provider.readControlFile(MARKER, { ifNoneMatch: first.etag })).toBe(
        'not-modified'
      );
    });

    it('never sends a derived version back as If-None-Match', async () => {
      const provider = await plainConnected();
      fetchMock.mockResolvedValueOnce(hidden('{"state":"active"}'));
      const first = (await provider.readControlFile(MARKER)) as any;

      fetchMock.mockResolvedValueOnce(hidden('{"state":"active"}'));
      await provider.readControlFile(MARKER, { ifNoneMatch: first.etag });
      expect((lastGet().init.headers as Record<string, string>)['If-None-Match']).toBeUndefined();
    });

    it('a marker released within the second of its heartbeat reads as released', async () => {
      const provider = await plainConnected();
      const active = JSON.parse(freshMarkerBody());
      fetchMock.mockResolvedValueOnce(hidden(JSON.stringify(active)));
      const first = await provider.readControlFile(MARKER);
      await ingestMarkerRead('webdav', first);
      expect(provider.getStatus().cloudBunko?.fresh).toBe(true);

      fetchMock.mockResolvedValueOnce(hidden(JSON.stringify({ ...active, state: 'released' })));
      const second = await provider.readControlFile(MARKER, {
        ifNoneMatch: (first as any).etag
      });
      await ingestMarkerRead('webdav', second);
      expect(provider.getStatus().cloudBunko?.fresh).toBe(false);
    });

    it('an exposed ETag still wins over Last-Modified and the body', async () => {
      const provider = await plainConnected();
      const withEtag = (body: string) =>
        new Response(body, {
          status: 200,
          headers: { ETag: '"v1"', 'Last-Modified': SAME_SECOND }
        });
      fetchMock.mockResolvedValueOnce(withEtag('a'));
      const first = (await provider.readControlFile(MARKER)) as any;
      expect(first.nodes[0].etag).toBe('"v1"');
      fetchMock.mockResolvedValueOnce(withEtag('b'));
      expect(await provider.readControlFile(MARKER, { ifNoneMatch: first.etag })).toBe(
        'not-modified'
      );
      expect((lastGet().init.headers as Record<string, string>)['If-None-Match']).toBe('"v1"');
    });
  });

  it('returns null for 404', async () => {
    const provider = await plainConnected();
    fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
    expect(await provider.readControlFile(MARKER)).toBeNull();
  });

  describe('in a series folder ({ folder })', () => {
    const SERIES_QUEUE = '.mokuro-series-queue.json';

    it('GETs <base>/mokuro-reader/<folder>/<name>, each segment encoded on its own', async () => {
      const provider = await plainConnected();
      fetchMock.mockResolvedValueOnce(
        new Response('{"v":2}', { status: 200, headers: { ETag: '"s1"' } })
      );

      const result = (await provider.readControlFile(SERIES_QUEUE, {
        folder: 'Example Saga #2: 50% ?'
      })) as any;

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const { url, init } = lastGet();
      // `#`, `?`, `%` and `:` inside the folder name are its own characters,
      // never a fragment, a query, an escape or a scheme — and the `/` between
      // folder and file is the only separator.
      expect(url).toBe(
        'https://host/mokuro-reader/Example%20Saga%20%232%3A%2050%25%20%3F/.mokuro-series-queue.json'
      );
      expect(init.cache).toBe('no-store');
      expect(result.nodes).toHaveLength(1);
      expect(result.nodes[0]).toMatchObject({ id: url, etag: '"s1"' });
    });

    it('keeps versions per folder: one folder’s ETag is never sent for another', async () => {
      const provider = await plainConnected();
      fetchMock.mockResolvedValueOnce(
        new Response('{"v":2}', { status: 200, headers: { ETag: '"a1"' } })
      );
      const a = (await provider.readControlFile(SERIES_QUEUE, { folder: 'Saga A' })) as any;

      fetchMock.mockResolvedValueOnce(
        new Response('{"v":2}', { status: 200, headers: { ETag: '"b1"' } })
      );
      const b = (await provider.readControlFile(SERIES_QUEUE, {
        folder: 'Saga B',
        ifNoneMatch: a.etag
      })) as any;
      expect((lastGet().init.headers as Record<string, string>)['If-None-Match']).toBeUndefined();
      expect(b.nodes[0].etag).toBe('"b1"');

      // Folder A still revalidates with its own tag.
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 304 }));
      expect(
        await provider.readControlFile(SERIES_QUEUE, { folder: 'Saga A', ifNoneMatch: a.etag })
      ).toBe('not-modified');
      expect(lastGet().url).toBe('https://host/mokuro-reader/Saga%20A/.mokuro-series-queue.json');
      expect((lastGet().init.headers as Record<string, string>)['If-None-Match']).toBe('"a1"');
    });

    it('maps 404 to null (no such series, or a Bunko that serves no series files)', async () => {
      const provider = await plainConnected();
      fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
      expect(await provider.readControlFile(SERIES_QUEUE, { folder: 'Saga A' })).toBeNull();
    });

    it('answers null without a request for a folder that is no one series folder', async () => {
      const provider = await plainConnected();
      for (const folder of ['', '.', '..', 'Saga/..', '../mokuro-reader']) {
        expect(await provider.readControlFile(SERIES_QUEUE, { folder })).toBeNull();
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('throws an auth ProviderError for 401', async () => {
    const provider = await plainConnected();
    fetchMock.mockResolvedValueOnce(new Response('', { status: 401 }));
    const err = await provider.readControlFile(MARKER).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.isAuthError).toBe(true);
  });

  it('throws an auth ProviderError when not connected', async () => {
    const provider = await freshProvider();
    await expect(provider.readControlFile(MARKER)).rejects.toMatchObject({
      code: 'NOT_AUTHENTICATED',
      isAuthError: true
    });
  });

  it('throws a network ProviderError when the request fails', async () => {
    const provider = await plainConnected();
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(provider.readControlFile(MARKER)).rejects.toMatchObject({
      isAuthError: false,
      isNetworkError: true
    });
  });

  // bunko's lease fence answers the marker itself 503 + Retry-After while it
  // confirms its claim; the read waits that out like every other WebDAV request.
  it('waits out a 503 that names a short Retry-After, then reads the marker', async () => {
    const provider = await plainConnected();
    vi.useFakeTimers();
    try {
      fetchMock
        .mockResolvedValueOnce(
          new Response('busy', { status: 503, headers: { 'Retry-After': '2' } })
        )
        .mockResolvedValueOnce(
          new Response(freshMarkerBody(), { status: 200, headers: { ETag: '"v1"' } })
        );

      const done = provider.readControlFile(MARKER);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      const result = (await done) as any;

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1][0])).toBe(URL_OF_MARKER);
      expect(result.nodes[0].etag).toBe('"v1"');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a fresh marker makes serverCompilesMetadata true on a plain WebDAV (false before)', async () => {
    const provider = await plainConnected();
    expect(provider.getStatus().serverCompilesMetadata).toBeFalsy();

    fetchMock.mockResolvedValueOnce(
      new Response(freshMarkerBody(), { status: 200, headers: { ETag: '"v1"' } })
    );
    await ingestMarkerRead('webdav', await provider.readControlFile(MARKER));

    const status = provider.getStatus();
    expect(status.serverCompilesMetadata).toBe(true);
    expect(status.cloudBunko?.fresh).toBe(true);
    // It says nothing of the server it lies on, which need not replace a file in place.
    expect((await provider.getWorkerUploadCredentials()).webdavReplacesInPlace).toBe(false);
  });
});

describe('WebDAVProvider Allow verdict on a known mokuro-bunko', () => {
  // bunko <= 0.7 answers a collection OPTIONS with no PUT or MKCOL in Allow;
  // its permissions are decided per request, so Allow must not demote it.
  const BUNKO_COLLECTION_ALLOW =
    'OPTIONS, HEAD, GET, PROPFIND, DELETE, COPY, MOVE, PROPPATCH, LOCK, UNLOCK';
  // No collection write method at all: the generic verdict reads it as read-only,
  // so only a skipped verdict can leave the account writable.
  const READ_ONLY_ALLOW = 'OPTIONS, HEAD, GET, PROPFIND, COPY, LOCK, UNLOCK';

  function optionsAnswer(allow: string, put: string | null) {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'OPTIONS') {
        return new Response('', {
          status: 200,
          headers: { Allow: allow, ...(put ? { 'X-Mokuro-Put': put } : {}) }
        });
      }
      return new Response('', { status: 404 });
    });
  }

  it('an OPTIONS answering X-Mokuro-Put: verified skips the Allow verdict', async () => {
    optionsAnswer(READ_ONLY_ALLOW, 'verified');
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });

    await provider.login({ serverUrl: 'https://host', username: 'u', password: 'pw' });

    expect(provider.isReadOnly).toBe(false);
    expect(provider.getStatus().serverCompilesMetadata).toBe(true);
  });

  it('a recorded PUT_VERIFIED skips the PROPFIND and OPTIONS probes entirely', async () => {
    localStorage.setItem('webdav_put_verified', 'https://host');
    optionsAnswer(BUNKO_COLLECTION_ALLOW, null);
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });

    await provider.login({ serverUrl: 'https://host', username: 'u', password: 'pw' });

    const methods = fetchMock.mock.calls.map((c) => c[1]?.method);
    expect(methods).not.toContain('PROPFIND');
    expect(methods).not.toContain('OPTIONS');
    expect(provider.isReadOnly).toBe(false);
    expect(provider.getStatus().serverCompilesMetadata).toBe(true);
  });

  it('a generic server whose Allow lists no write method is still read-only', async () => {
    optionsAnswer(READ_ONLY_ALLOW, null);
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });

    await provider.login({ serverUrl: 'https://host', username: 'u', password: 'pw' });

    expect(provider.isReadOnly).toBe(true);
    expect(provider.getStatus().serverCompilesMetadata).toBe(false);
  });
});

describe('WebDAVProvider listing of reading history', () => {
  it('lists history/<device>/ files by relative path and ignores look-alikes elsewhere', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    await provider.login({ serverUrl: 'https://host' });
    const lastmod = 'Mon, 05 Oct 2026 00:00:00 GMT';
    mockClient.getDirectoryContents.mockResolvedValue([
      {
        type: 'file',
        filename: '/mokuro-reader/history/dev-a/2026-10.events',
        basename: '2026-10.events',
        lastmod,
        size: 10
      },
      {
        type: 'file',
        filename: '/mokuro-reader/Series/device.json',
        basename: 'device.json',
        lastmod,
        size: 5
      },
      {
        type: 'file',
        filename: '/mokuro-reader/Series/2026-10.events',
        basename: '2026-10.events',
        lastmod,
        size: 5
      }
    ]);

    const files = await provider.listCloudVolumes();

    expect(files.map((f) => f.path)).toEqual(['history/dev-a/2026-10.events']);
  });
});

describe('WebDAVProvider getStatus().historySync (per-user reading history)', () => {
  const PER_USER = ['volume-data.json', 'profiles.json', 'goals.json', 'history/'];

  it.each([
    ['0.7.1', PER_USER, false],
    ['0.7.3', PER_USER, false],
    ['0.7.7', PER_USER, false],
    ['0.7.8', PER_USER, true],
    ['0.8.0', PER_USER, true],
    ['0.8.0-beta.1', PER_USER, true],
    ['0.7.8', ['volume-data.json', 'profiles.json', 'goals.json', 'positions.json'], false],
    ['0.8.0', ['volume-data.json', 'profiles.json', 'goals.json'], false],
    ['0.8.0', undefined, false],
    [undefined, PER_USER, false],
    [undefined, undefined, false]
  ])(
    'bunko reporting version %s, per_user_files %j -> %s',
    async (version, perUserFiles, expected) => {
      const provider = await freshProvider();
      identityMock.mockResolvedValue({
        ...authenticatedIdentity(),
        ...(version ? { serverVersion: version } : {}),
        ...(perUserFiles ? { perUserFiles } : {})
      });
      await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
      expect(provider.getStatus().historySync).toBe(expected);
    }
  );

  it('anonymous bunko follows its reported version and per-user files too', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({
      kind: 'anonymous',
      serverVersion: '0.8.0',
      perUserFiles: PER_USER
    });
    await provider.login({ serverUrl: 'https://host' });
    expect(provider.getStatus().historySync).toBe(true);
  });

  it('anonymous bunko 0.7.1 does not', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({
      kind: 'anonymous',
      serverVersion: '0.7.1',
      perUserFiles: PER_USER
    });
    await provider.login({ serverUrl: 'https://host' });
    expect(provider.getStatus().historySync).toBe(false);
  });

  it('a plain WebDAV server is not restricted (history files are just files there)', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    await provider.login({ serverUrl: 'https://host' });
    expect(provider.getStatus().historySync).toBeUndefined();
  });
});

describe('WebDAVProvider getStatus().positionsSync (per-user positions.json)', () => {
  it('bunko listing positions.json in per_user_files -> true', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({
      ...authenticatedIdentity(),
      perUserFiles: ['volume-data.json', 'positions.json']
    });
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    expect(provider.getStatus().positionsSync).toBe(true);
  });

  it('bunko not listing it, or listing nothing -> false', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ ...authenticatedIdentity(), perUserFiles: ['goals.json'] });
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    expect(provider.getStatus().positionsSync).toBe(false);

    const old = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'anonymous' });
    await old.login({ serverUrl: 'https://host' });
    expect(old.getStatus().positionsSync).toBe(false);
  });

  // Unlike historySync, no version floor: the per-user mapping alone decides.
  it.each([['0.7.3'], ['0.8.0'], [undefined]])(
    'bunko reporting version %s and listing it -> true, whatever historySync says',
    async (version) => {
      const provider = await freshProvider();
      identityMock.mockResolvedValue({
        ...authenticatedIdentity(),
        ...(version ? { serverVersion: version } : {}),
        perUserFiles: ['volume-data.json', 'positions.json']
      });
      await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
      expect(provider.getStatus().positionsSync).toBe(true);
      expect(provider.getStatus().historySync).toBe(false);
    }
  );

  it('anonymous bunko listing it -> true', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'anonymous', perUserFiles: ['positions.json'] });
    await provider.login({ serverUrl: 'https://host' });
    expect(provider.getStatus().positionsSync).toBe(true);
  });

  it('a plain WebDAV server -> undefined', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    await provider.login({ serverUrl: 'https://host' });
    expect(provider.getStatus().positionsSync).toBeUndefined();
  });
});

// bunko can be upgraded or rolled back while a tab stays open; the gates must
// follow what the server keeps per user NOW, or a rolled-back 0.7.x would take
// history, positions and edit layers into its SHARED library.
describe('WebDAVProvider refreshIdentity() (the server changed under an open session)', () => {
  const V08 = {
    ...authenticatedIdentity(),
    serverVersion: '0.8.0',
    perUserFiles: ['volume-data.json', 'positions.json', 'history/'],
    perUserLayers: ['edit']
  };
  const V073 = { ...authenticatedIdentity(), serverVersion: '0.7.3' };
  const gates = (provider: WebDAVProvider) => {
    const { historySync, positionsSync, editLayerSync } = provider.getStatus();
    return { historySync, positionsSync, editLayerSync };
  };

  it('a rollback to 0.7.3 turns history, positions and edit-layer sync off', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue(V08);
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    expect(gates(provider)).toEqual({
      historySync: true,
      positionsSync: true,
      editLayerSync: 'push'
    });

    identityMock.mockResolvedValue(V073);
    await provider.refreshIdentity();
    expect(gates(provider)).toEqual({
      historySync: false,
      positionsSync: false,
      editLayerSync: 'local'
    });
  });

  it('an upgrade to 0.8 turns them on without a reload', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue(V073);
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    identityMock.mockResolvedValue(V08);
    await provider.refreshIdentity();
    expect(gates(provider)).toEqual({
      historySync: true,
      positionsSync: true,
      editLayerSync: 'push'
    });
  });

  it('the curated scope and its per-volume list follow the server (an upload adds a volume)', async () => {
    const provider = await freshProvider();
    const curated = (volumes?: { series: string; volume: string }[]) => ({
      ...V08,
      permissions: {
        ...REGISTERED_PERMS,
        canAddFiles: true,
        curated: { scope: 'owned' as const, ...(volumes ? { volumes } : {}) }
      }
    });
    identityMock.mockResolvedValue(curated());
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    expect(provider.getStatus().curatedPublish).toBe('owned');
    expect(provider.getStatus().curatedVolumes).toBeUndefined();

    identityMock.mockResolvedValue(curated([{ series: 'Shared', volume: 'Vol 2' }]));
    await provider.refreshIdentity();
    expect(provider.getStatus().curatedVolumes).toEqual([{ series: 'Shared', volume: 'Vol 2' }]);
  });

  it('an anonymous session follows the server too', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'anonymous', perUserLayers: ['edit'] });
    await provider.login({ serverUrl: 'https://host' });
    expect(provider.getStatus().editLayerSync).toBe('push');
    identityMock.mockResolvedValue({ kind: 'anonymous', serverVersion: '0.7.3' });
    await provider.refreshIdentity();
    expect(provider.getStatus().editLayerSync).toBe('local');
    expect(provider.isReadOnly).toBe(true);
  });

  it('maxAgeMs skips an identity fresher than that, and asks once it is older', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const provider = await freshProvider();
      identityMock.mockResolvedValue(V08);
      await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
      identityMock.mockClear();
      identityMock.mockResolvedValue(V073);

      now.mockReturnValue(1_000_000 + 60_000);
      await provider.refreshIdentity({ maxAgeMs: 5 * 60_000 });
      expect(identityMock).not.toHaveBeenCalled();

      now.mockReturnValue(1_000_000 + 6 * 60_000);
      await provider.refreshIdentity({ maxAgeMs: 5 * 60_000 });
      expect(identityMock).toHaveBeenCalledTimes(1);
      expect(provider.getStatus().editLayerSync).toBe('local');
    } finally {
      now.mockRestore();
    }
  });

  it.each([
    ['plain WebDAV (unsupported)', { kind: 'unsupported' as const }],
    ['invalid credentials', { kind: 'invalid-credentials' as const }],
    ['rate limited', { kind: 'rate-limited' as const }]
  ])('maxAgeMs throttles a %s answer too', async (_label, answer) => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const provider = await freshProvider();
      identityMock.mockResolvedValue({ kind: 'unsupported' });
      await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
      identityMock.mockClear();
      identityMock.mockResolvedValue(answer);

      // The connect asked a moment ago: nothing to ask yet.
      now.mockReturnValue(1_000_000 + 60_000);
      await provider.refreshIdentity({ maxAgeMs: 5 * 60_000 });
      expect(identityMock).not.toHaveBeenCalled();

      now.mockReturnValue(1_000_000 + 6 * 60_000);
      await provider.refreshIdentity({ maxAgeMs: 5 * 60_000 });
      expect(identityMock).toHaveBeenCalledTimes(1);
      now.mockReturnValue(1_000_000 + 7 * 60_000);
      await provider.refreshIdentity({ maxAgeMs: 5 * 60_000 });
      expect(identityMock).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });

  it('a refresh that throws is throttled as well', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const provider = await freshProvider();
      identityMock.mockResolvedValue(V08);
      await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
      identityMock.mockReset();
      identityMock.mockRejectedValue(new Error('boom'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      now.mockReturnValue(1_000_000 + 6 * 60_000);
      await provider.refreshIdentity({ maxAgeMs: 5 * 60_000 });
      await provider.refreshIdentity({ maxAgeMs: 5 * 60_000 });
      expect(identityMock).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });

  it('concurrent refreshes share one request', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue(V08);
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    identityMock.mockClear();
    let answer!: (value: typeof V073) => void;
    identityMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const first = provider.refreshIdentity();
    const second = provider.refreshIdentity({ maxAgeMs: 0 });
    answer(V073);
    await Promise.all([first, second]);
    expect(identityMock).toHaveBeenCalledTimes(1);
    expect(provider.getStatus().editLayerSync).toBe('local');
  });

  it('a session that connected as plain storage (/me unreachable) becomes bunko once a refresh says so', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    expect(provider.getStatus().serverCompilesMetadata).toBe(false);
    expect(gates(provider)).toEqual({
      historySync: undefined,
      positionsSync: undefined,
      editLayerSync: undefined
    });

    identityMock.mockResolvedValue(V073);
    await provider.refreshIdentity();
    expect(provider.getStatus().serverCompilesMetadata).toBe(true);
    expect(gates(provider)).toEqual({
      historySync: false,
      positionsSync: false,
      editLayerSync: 'local'
    });

    // A failed refresh later never demotes it back.
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    await provider.refreshIdentity();
    expect(provider.getStatus().serverCompilesMetadata).toBe(true);
  });

  it("a refresh that answers after a logout never touches the next session's gates", async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue(V08);
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    let answer!: (value: typeof V08) => void;
    identityMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const late = provider.refreshIdentity();

    // Logged out and connected to a plain WebDAV server while it hangs.
    await provider.logout();
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    await provider.login({ serverUrl: 'https://plain', username: 'bob', password: 'pw2' });
    identityMock.mockClear();
    // The new session asks for itself rather than waiting on A's request.
    const own = provider.refreshIdentity();
    await vi.waitFor(() => expect(identityMock).toHaveBeenCalledTimes(1), { timeout: 500 });

    answer(V08);
    await Promise.all([late, own]);
    expect(provider.getStatus().serverCompilesMetadata).toBe(false);
    expect(gates(provider)).toEqual({
      historySync: undefined,
      positionsSync: undefined,
      editLayerSync: undefined
    });
  });

  it('a failed refresh keeps what the server said last', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue(V08);
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    await provider.refreshIdentity();
    expect(gates(provider)).toEqual({
      historySync: true,
      positionsSync: true,
      editLayerSync: 'push'
    });
  });
});

describe('WebDAVProvider getStatus().editLayerSync / curatedPublish (bunko 0.8 layers)', () => {
  it('a bunko listing `edit` in per_user_layers keeps edit layers per account -> push', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({
      ...authenticatedIdentity(),
      serverVersion: '0.8.0',
      perUserLayers: ['edit']
    });
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    expect(provider.getStatus().editLayerSync).toBe('push');
  });

  it('a 0.7.3 bunko (no per_user_layers) would share them with every account -> local', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ ...authenticatedIdentity(), serverVersion: '0.7.3' });
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    expect(provider.getStatus().editLayerSync).toBe('local');

    const other = await freshProvider();
    identityMock.mockResolvedValue({ ...authenticatedIdentity(), perUserLayers: ['notes'] });
    await other.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    expect(other.getStatus().editLayerSync).toBe('local');
  });

  it('anonymous bunko follows its per_user_layers too', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'anonymous', perUserLayers: ['edit'] });
    await provider.login({ serverUrl: 'https://host' });
    expect(provider.getStatus().editLayerSync).toBe('push');

    const old = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'anonymous' });
    await old.login({ serverUrl: 'https://host' });
    expect(old.getStatus().editLayerSync).toBe('local');
  });

  it('a bunko known only by its verified PUTs (identity failed) -> local', async () => {
    localStorage.setItem('webdav_put_verified', 'https://host');
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    await provider.login({ serverUrl: 'https://host/', username: 'u', password: 'pw' });
    expect(provider.getStatus().editLayerSync).toBe('local');
  });

  it('a plain WebDAV server -> undefined (its edit layer is the user’s own file)', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    await provider.login({ serverUrl: 'https://host' });
    expect(provider.getStatus().editLayerSync).toBeUndefined();
    expect(provider.getStatus().curatedPublish).toBeUndefined();
  });

  it.each(['all', 'owned', 'none'] as const)(
    'curatedPublish is the identity’s curated scope (%s)',
    async (scope) => {
      const provider = await freshProvider();
      identityMock.mockResolvedValue({
        ...authenticatedIdentity(),
        permissions: { ...REGISTERED_PERMS, curated: { scope } }
      });
      await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
      expect(provider.getStatus().curatedPublish).toBe(scope);
    }
  );

  it('a bunko that reports no curated scope -> undefined', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue(authenticatedIdentity());
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    expect(provider.getStatus().curatedPublish).toBeUndefined();
  });

  it('logout forgets both', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({
      ...authenticatedIdentity(),
      permissions: { ...REGISTERED_PERMS, curated: { scope: 'all' as const } },
      perUserLayers: ['edit']
    });
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    await provider.logout();
    expect(provider.getStatus().editLayerSync).toBeUndefined();
    expect(provider.getStatus().curatedPublish).toBeUndefined();
  });
});

// bunko 0.8 records series owners: an uploader's write into another account's
// series, or to a file of a volume it does not control, answers 403. That is
// that one file's refusal — never a read-only server, never a credential
// failure — and a sign the closed-series list this session holds is stale.
describe('WebDAVProvider: a 403 from a bunko that enforces series owners', () => {
  const UPLOADER_PERMS = { canWriteProgress: true, canAddFiles: true, canModifyDelete: false };
  const owners = (closedSeries: string[]) => ({
    kind: 'authenticated' as const,
    username: 'bob',
    role: 'uploader',
    serverVersion: '0.8.0',
    permissions: {
      ...UPLOADER_PERMS,
      addFiles: { scope: 'open' as const, closedSeries }
    }
  });
  const DETAIL = 'This file belongs to a volume another account uploaded.';
  const refused = () =>
    new WebdavUploadError(`WebDAV upload failed: 403 Forbidden (forbidden: ${DETAIL})`, {
      status: 403,
      reason: 'forbidden',
      detail: DETAIL,
      retryable: false
    });
  const cloudFile = (path: string) => ({
    provider: 'webdav' as const,
    fileId: `/mokuro-reader/${path}`,
    path,
    modifiedTime: '2026-10-01T00:00:00.000Z',
    size: 1
  });

  let now = 1_000_000;
  beforeEach(() => {
    now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => vi.restoreAllMocks());

  async function bunko08(closedSeries: string[] = []): Promise<WebDAVProvider> {
    const provider = await freshProvider();
    identityMock.mockResolvedValue(owners(closedSeries));
    await provider.login({ serverUrl: 'https://host', username: 'bob', password: 'pw' });
    localStorage.setItem('webdav_token', 'tok');
    return provider;
  }

  it('getStatus reports where the account may add files', async () => {
    const provider = await bunko08(['Admin Series']);
    expect(provider.getStatus().addFilesPermissions).toEqual({
      scope: 'open',
      closedSeries: ['Admin Series']
    });
  });

  it('an older bunko (no addFiles) reports none', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue(authenticatedIdentity());
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    expect(provider.getStatus().addFilesPermissions).toBeUndefined();
  });

  it('refreshIdentity swaps the closed series in', async () => {
    const provider = await bunko08([]);
    identityMock.mockResolvedValue(owners(['Admin Series']));
    await provider.refreshIdentity();
    expect(provider.getStatus().addFilesPermissions?.closedSeries).toEqual(['Admin Series']);
  });

  it.each([
    ['an archive', 'Admin Series/Volume 9.cbz'],
    ['a primary sidecar', 'Shared/Volume 1.mokuro'],
    ['a hand-made layer', 'Shared/Volume 1.my-fixes.mokuro'],
    ['a cover', 'Shared/Volume 1.webp']
  ])('a refused upload of %s is that file’s refusal, with the server’s reason', async (_, path) => {
    const provider = await bunko08();
    mockCore.uploadFile.mockRejectedValue(refused());
    identityMock.mockClear();
    now += 61_000;

    const error = await provider.uploadFile(path, new Blob(['x'])).catch((e) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      code: 'PERMISSION_DENIED',
      webdavErrorType: 'permission',
      isAuthError: false,
      isNetworkError: false
    });
    expect(error.message).toContain(DETAIL);
    expect(provider.isReadOnly).toBe(false);
    expect(provider.getStatus().needsAttention).toBe(false);
    expect(localStorage.getItem('webdav_password')).toBe('pw');
    expect(localStorage.getItem('webdav_token')).toBe('tok');
    // The closed-series list this session holds may be stale: ask again.
    await vi.waitFor(() => expect(identityMock).toHaveBeenCalledTimes(1));
  });

  // The safety of the ownership branch itself: the generic policy demotes a
  // 403 to read-only unless /me said canWriteProgress. An addFiles-reporting
  // identity without canWriteProgress must still get a per-file refusal.
  it('decides before the generic policy, which would have gone read-only', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({
      ...owners([]),
      permissions: {
        canWriteProgress: false,
        canAddFiles: true,
        canModifyDelete: false,
        addFiles: { scope: 'open' as const, closedSeries: [] }
      }
    });
    await provider.login({ serverUrl: 'https://host', username: 'bob', password: 'pw' });
    expect(provider.isReadOnly).toBe(false);
    mockCore.uploadFile.mockRejectedValue(refused());

    const error = await provider.uploadFile('S/V.webp', new Blob(['x'])).catch((e) => e);
    expect(error).toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(error.message).toContain(DETAIL);
    expect(provider.isReadOnly).toBe(false);
    expect(localStorage.getItem('webdav_password')).toBe('pw');
  });

  it('a burst of refusals asks the identity endpoint at most once a minute', async () => {
    const provider = await bunko08();
    mockCore.uploadFile.mockRejectedValue(refused());
    identityMock.mockClear();
    await provider.uploadFile('S/V.webp', new Blob(['x'])).catch(() => {});
    await provider.uploadFile('S/W.webp', new Blob(['x'])).catch(() => {});
    // Login answered moments ago: nothing to catch up on yet.
    expect(identityMock).not.toHaveBeenCalled();
  });

  it('a refused DELETE is that file’s refusal too', async () => {
    const provider = await bunko08();
    mockClient.deleteFile.mockRejectedValue(
      Object.assign(new Error('Invalid response: 403 Forbidden'), { status: 403 })
    );
    identityMock.mockClear();
    now += 61_000;

    const error = await provider.deleteFile(cloudFile('Shared/Volume 1.cbz')).catch((e) => e);
    expect(error).toMatchObject({ code: 'PERMISSION_DENIED', isAuthError: false });
    expect(provider.isReadOnly).toBe(false);
    expect(provider.getStatus().needsAttention).toBe(false);
    expect(localStorage.getItem('webdav_password')).toBe('pw');
    await vi.waitFor(() => expect(identityMock).toHaveBeenCalledTimes(1));
  });

  it('a 401 still means the credentials failed', async () => {
    const provider = await bunko08();
    mockCore.uploadFile.mockRejectedValue(new Error('Request failed with status 401'));
    await expect(provider.uploadFile('S/V.cbz', new Blob(['x']))).rejects.toMatchObject({
      code: 'AUTH_FAILED'
    });
  });

  it('an older bunko keeps the generic refusal and asks nothing', async () => {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({
      ...authenticatedIdentity(),
      permissions: { ...UPLOADER_PERMS }
    });
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    mockCore.uploadFile.mockRejectedValue(refused());
    identityMock.mockClear();
    now += 61_000;

    const error = await provider.uploadFile('S/V.webp', new Blob(['x'])).catch((e) => e);
    expect(error).toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(error.message).toBe(
      'Your account does not have permission for this operation on this server'
    );
    expect(provider.isReadOnly).toBe(false);
    expect(identityMock).not.toHaveBeenCalled();
  });
});

describe('WebDAVProvider conditional root-file reads (stat, receipts, etags)', () => {
  async function connected(): Promise<WebDAVProvider> {
    const provider = await freshProvider();
    identityMock.mockResolvedValue({ kind: 'unsupported' });
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    return provider;
  }

  const VOLUME_DATA = {
    provider: 'webdav' as const,
    fileId: '/mokuro-reader/volume-data.json',
    path: 'volume-data.json',
    modifiedTime: '',
    size: 0
  };
  const LASTMOD = 'Mon, 02 Nov 2026 10:00:00 GMT';

  it('statFile is one PROPFIND Depth 0 of the file: getetag is the revision', async () => {
    const provider = await connected();
    mockClient.stat.mockResolvedValueOnce({
      type: 'file',
      filename: VOLUME_DATA.fileId,
      lastmod: LASTMOD,
      size: 28542,
      etag: '1730541600.1-28542'
    });
    expect(await provider.statFile(VOLUME_DATA)).toEqual({
      size: 28542,
      modifiedTime: LASTMOD,
      revision: '1730541600.1-28542'
    });
    expect(mockClient.stat).toHaveBeenLastCalledWith(VOLUME_DATA.fileId);
  });

  it('statFile: a server without getetag still stamps size + lastmod; 404 or a folder is gone', async () => {
    const provider = await connected();
    mockClient.stat.mockResolvedValueOnce({ type: 'file', lastmod: LASTMOD, size: 2, etag: null });
    expect(await provider.statFile(VOLUME_DATA)).toEqual({ size: 2, modifiedTime: LASTMOD });
    mockClient.stat.mockRejectedValueOnce(davError(404));
    expect(await provider.statFile(VOLUME_DATA)).toBeNull();
    mockClient.stat.mockResolvedValueOnce({ type: 'directory', lastmod: LASTMOD, size: 0 });
    expect(await provider.statFile(VOLUME_DATA)).toBeNull();
  });

  it('listings keep getetag as etag and revision', async () => {
    const provider = await connected();
    mockClient.getDirectoryContents.mockResolvedValue([
      {
        type: 'file',
        filename: '/mokuro-reader/volume-data.json',
        basename: 'volume-data.json',
        lastmod: LASTMOD,
        size: 9,
        etag: 'tag-1'
      },
      {
        type: 'file',
        filename: '/mokuro-reader/profiles.json',
        basename: 'profiles.json',
        lastmod: LASTMOD,
        size: 4,
        etag: null
      }
    ]);
    const files = await provider.listCloudVolumes();
    expect(files.find((f) => f.path === 'volume-data.json')).toMatchObject({
      etag: 'tag-1',
      revision: 'tag-1'
    });
    expect(files.find((f) => f.path === 'profiles.json')).not.toHaveProperty('etag');
  });

  it("a root file's receipt is the PUT's ETag when the server sent one: no stat", async () => {
    const provider = await connected();
    mockClient.stat.mockClear();
    mockCore.uploadFile.mockResolvedValueOnce({ fileId: VOLUME_DATA.fileId, revision: 'put-tag' });
    expect(await provider.uploadFile('volume-data.json', new Blob(['{}']))).toEqual({
      fileId: VOLUME_DATA.fileId,
      revision: 'put-tag'
    });
    expect(mockClient.stat).not.toHaveBeenCalled();
  });

  it('a root file whose PUT carried no ETag gets no stat after it, and leaves no memo entry', async () => {
    // A stat after the PUT could see ANOTHER device's write that landed in
    // between, and bind our bytes to its revision: the memo would then call
    // that device's file "unchanged" and this device would never read it.
    const provider = await connected();
    clearRootFileMemo();
    // A read memoized the file under its getetag.
    mockClient.stat.mockResolvedValueOnce({
      type: 'file',
      lastmod: LASTMOD,
      size: 2,
      etag: 'read-tag'
    });
    mockCore.downloadFile.mockResolvedValueOnce(new TextEncoder().encode('{}').buffer);
    await readRootFile(provider, VOLUME_DATA);
    expect(rootFileMemoSize()).toBe(1);

    mockClient.stat.mockClear();
    mockCore.uploadFile.mockResolvedValueOnce({ fileId: VOLUME_DATA.fileId });
    const sent = new Blob(['{"a":1}']);
    const uploaded = await provider.uploadFile('volume-data.json', sent);
    expect(uploaded).toEqual({ fileId: VOLUME_DATA.fileId });
    expect(mockClient.stat).not.toHaveBeenCalled();

    await noteRootFileUpload(provider, 'volume-data.json', sent, uploaded);
    expect(rootFileMemoSize()).toBe(0);
  });

  it('an upload asks whether the reader folder exists once per session, again after a reconnect', async () => {
    const provider = await connected();
    const folderChecks = () =>
      mockClient.exists.mock.calls.filter(([path]) => path === '/mokuro-reader').length;
    // The connect itself made sure of it.
    expect(folderChecks()).toBe(1);
    mockCore.uploadFile.mockResolvedValue({ fileId: VOLUME_DATA.fileId, revision: 't' });
    await provider.uploadFile('volume-data.json', new Blob(['{}']));
    await provider.uploadFile('profiles.json', new Blob(['{}']));
    expect(folderChecks()).toBe(1);

    await provider.logout();
    await provider.login({ serverUrl: 'https://host', username: 'alice', password: 'pw' });
    expect(folderChecks()).toBe(2);
    // A failed upload may have been the folder: the next one asks again.
    mockCore.uploadFile.mockRejectedValueOnce(new Error('409 Conflict'));
    await expect(provider.uploadFile('volume-data.json', new Blob(['{}']))).rejects.toThrow();
    await provider.uploadFile('volume-data.json', new Blob(['{}']));
    expect(folderChecks()).toBe(3);
  });

  it('every listing checks the reader folder for real, and re-creates it when it went away', async () => {
    const provider = await connected();
    const folderChecks = () =>
      mockClient.exists.mock.calls.filter(([path]) => path === '/mokuro-reader').length;
    expect(folderChecks()).toBe(1);

    await provider.listCloudVolumes();
    expect(folderChecks()).toBe(2);

    // Someone deleted the folder on the server: the next listing makes it again.
    mockClient.createDirectory.mockClear();
    mockClient.exists.mockResolvedValueOnce(false);
    await provider.listCloudVolumes();
    expect(folderChecks()).toBe(3);
    expect(mockClient.createDirectory).toHaveBeenCalledWith('/mokuro-reader');
  });

  it('a download told the size by a fresh stat passes it on, so the core skips its HEAD', async () => {
    const provider = await connected();
    mockCore.downloadFile.mockResolvedValue(new ArrayBuffer(2));
    await provider.downloadFile(VOLUME_DATA, undefined, { knownSize: 2 });
    expect(mockCore.downloadFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ fileId: VOLUME_DATA.fileId, expectedSize: 2 })
    );
    await provider.downloadFile(VOLUME_DATA);
    expect(mockCore.downloadFile.mock.calls.at(-1)![0]).not.toHaveProperty('expectedSize');
  });
});
