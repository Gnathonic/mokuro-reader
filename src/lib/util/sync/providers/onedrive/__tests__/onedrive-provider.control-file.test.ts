import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('$app/env', () => ({ browser: false }));
vi.mock('../../../core/cloud-provider-core-registry', () => ({
  getCloudProviderCore: vi.fn(() => ({}))
}));
vi.mock('../token-manager', () => ({
  onedriveTokenManager: {
    initialize: vi.fn().mockResolvedValue(undefined),
    isAuthenticated: vi.fn().mockReturnValue(true),
    getAccessToken: vi.fn().mockResolvedValue('TOKEN'),
    hasStoredCredentials: vi.fn().mockReturnValue(true),
    getActiveAccountName: vi.fn().mockReturnValue('me'),
    getActiveAccountId: vi.fn().mockReturnValue('acct'),
    needsAttention: { subscribe: (cb: (v: boolean) => void) => (cb(false), () => {}) },
    logout: vi.fn().mockResolvedValue(undefined)
  }
}));
vi.mock('../graph-client', () => ({
  getItemByPath: vi.fn(),
  downloadItemContent: vi.fn(),
  listChildren: vi.fn(),
  createFolder: vi.fn(),
  deleteItem: vi.fn(),
  getDriveQuota: vi.fn(),
  patchItem: vi.fn()
}));

import { OneDriveProvider } from '../onedrive-provider';
import { getItemByPath, downloadItemContent, createFolder, listChildren } from '../graph-client';
import { onedriveTokenManager } from '../token-manager';
import { ProviderError } from '../../../provider-interface';
import type { ControlFileRead } from '../../../provider-interface';
import { BUNKO_MARKER_NAME, SERIES_QUEUE_FILE_NAME } from '../../../syncable-file';
import {
  ingestMarkerRead,
  resetCloudBunkoMarkersForTest
} from '#lib/catalog/cloud-bunko-marker.js';

const MARKER = JSON.stringify({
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

const item = (cTag: string | undefined, extra: Record<string, unknown> = {}) => ({
  id: 'item-1',
  name: BUNKO_MARKER_NAME,
  file: {},
  cTag,
  eTag: 'etag-1',
  lastModifiedDateTime: '2026-10-12T09:00:00Z',
  ...extra
});

describe('OneDriveProvider.readControlFile()', () => {
  let provider: OneDriveProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(onedriveTokenManager.isAuthenticated).mockReturnValue(true);
    vi.mocked(onedriveTokenManager.getAccessToken).mockResolvedValue('TOKEN');
    vi.mocked(downloadItemContent).mockImplementation(async () => new Blob([MARKER]));
    resetCloudBunkoMarkersForTest();
    localStorage.clear();
    provider = new OneDriveProvider();
  });

  it('reads the one node by path: id, cTag version, modified time, body', async () => {
    vi.mocked(getItemByPath).mockResolvedValue(item('ctag-1'));

    const result = (await provider.readControlFile(BUNKO_MARKER_NAME)) as ControlFileRead;

    expect(getItemByPath).toHaveBeenCalledTimes(1);
    expect(getItemByPath).toHaveBeenCalledWith('TOKEN', `mokuro-reader/${BUNKO_MARKER_NAME}`);
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]).toMatchObject({
      id: 'item-1',
      etag: 'ctag-1',
      modified: '2026-10-12T09:00:00Z'
    });
    expect(await result.nodes[0].blob.text()).toBe(MARKER);
    expect(downloadItemContent).toHaveBeenCalledWith('TOKEN', 'item-1');
  });

  it('falls back to eTag when the item has no cTag', async () => {
    vi.mocked(getItemByPath).mockResolvedValue(item(undefined));

    const result = (await provider.readControlFile(BUNKO_MARKER_NAME)) as ControlFileRead;

    expect(result.nodes[0].etag).toBe('etag-1');
  });

  it('answers not-modified with no content download when the cTag is unchanged', async () => {
    vi.mocked(getItemByPath).mockResolvedValue(item('ctag-1'));
    const first = (await provider.readControlFile(BUNKO_MARKER_NAME)) as ControlFileRead;
    vi.mocked(downloadItemContent).mockClear();

    const second = await provider.readControlFile(BUNKO_MARKER_NAME, { ifNoneMatch: first.etag });

    expect(second).toBe('not-modified');
    expect(downloadItemContent).not.toHaveBeenCalled();
  });

  it('re-downloads when the cTag changed, and reuses the body when only the caller lost its etag', async () => {
    vi.mocked(getItemByPath).mockResolvedValue(item('ctag-1'));
    const first = (await provider.readControlFile(BUNKO_MARKER_NAME)) as ControlFileRead;
    vi.mocked(downloadItemContent).mockClear();

    // Caller has no etag: same version, served from the cache.
    await provider.readControlFile(BUNKO_MARKER_NAME);
    expect(downloadItemContent).not.toHaveBeenCalled();

    vi.mocked(getItemByPath).mockResolvedValue(item('ctag-2'));
    const second = (await provider.readControlFile(BUNKO_MARKER_NAME, {
      ifNoneMatch: first.etag
    })) as ControlFileRead;

    expect(second.etag).not.toBe(first.etag);
    expect(downloadItemContent).toHaveBeenCalledTimes(1);
  });

  it('returns null when the file (or the folder) does not exist, and creates nothing', async () => {
    vi.mocked(getItemByPath).mockResolvedValue(null);

    await expect(provider.readControlFile(BUNKO_MARKER_NAME)).resolves.toBeNull();

    expect(downloadItemContent).not.toHaveBeenCalled();
    expect(createFolder).not.toHaveBeenCalled();
  });

  describe('in a series folder ({ folder })', () => {
    it('reads mokuro-reader/<folder>/<name> by path, one request', async () => {
      vi.mocked(getItemByPath).mockResolvedValue(item('ctag-s', { id: 'item-s' }));
      vi.mocked(downloadItemContent).mockImplementation(async () => new Blob(['{"v":2}']));

      const result = (await provider.readControlFile(SERIES_QUEUE_FILE_NAME, {
        folder: 'Example Saga #1'
      })) as ControlFileRead;

      expect(getItemByPath).toHaveBeenCalledTimes(1);
      expect(getItemByPath).toHaveBeenCalledWith(
        'TOKEN',
        `mokuro-reader/Example Saga #1/${SERIES_QUEUE_FILE_NAME}`
      );
      expect(result.nodes.map((n) => n.id)).toEqual(['item-s']);
      expect(await result.nodes[0].blob.text()).toBe('{"v":2}');
    });

    it('keeps the folder’s version apart from the root file of the same name', async () => {
      vi.mocked(getItemByPath).mockResolvedValue(item('ctag-s', { id: 'item-s' }));
      const inFolder = (await provider.readControlFile(SERIES_QUEUE_FILE_NAME, {
        folder: 'Saga'
      })) as ControlFileRead;
      vi.mocked(getItemByPath).mockResolvedValue(null);
      expect(await provider.readControlFile(SERIES_QUEUE_FILE_NAME)).toBeNull();

      vi.mocked(getItemByPath).mockResolvedValue(item('ctag-s', { id: 'item-s' }));
      vi.mocked(downloadItemContent).mockClear();
      // Another spelling of the folder is the same folder on OneDrive.
      expect(
        await provider.readControlFile(SERIES_QUEUE_FILE_NAME, {
          folder: 'SAGA',
          ifNoneMatch: inFolder.etag
        })
      ).toBe('not-modified');
      expect(downloadItemContent).not.toHaveBeenCalled();
    });

    it('answers null without a request for a folder that is no one series folder', async () => {
      for (const folder of ['', '.', '..', 'Saga/Sub']) {
        expect(await provider.readControlFile(SERIES_QUEUE_FILE_NAME, { folder })).toBeNull();
      }
      expect(getItemByPath).not.toHaveBeenCalled();
    });
  });

  it('rejects with an auth ProviderError when not authenticated', async () => {
    vi.mocked(onedriveTokenManager.isAuthenticated).mockReturnValue(false);

    const error = await provider.readControlFile(BUNKO_MARKER_NAME).catch((e) => e);

    expect(error).toBeInstanceOf(ProviderError);
    expect(error.isAuthError).toBe(true);
  });

  it('propagates a Graph 401 as an auth ProviderError', async () => {
    vi.mocked(getItemByPath).mockRejectedValue(
      new ProviderError('Graph 401 Unauthorized', 'onedrive', 'GRAPH_401', true)
    );

    const error = await provider.readControlFile(BUNKO_MARKER_NAME).catch((e) => e);

    expect(error).toBeInstanceOf(ProviderError);
    expect(error.isAuthError).toBe(true);
  });

  it('maps an MSAL interaction-required token failure to an auth ProviderError', async () => {
    const msalError = Object.assign(new Error('interaction_required'), {
      name: 'InteractionRequiredAuthError'
    });
    vi.mocked(onedriveTokenManager.getAccessToken).mockRejectedValue(msalError);

    const error = await provider.readControlFile(BUNKO_MARKER_NAME).catch((e) => e);

    expect(error).toBeInstanceOf(ProviderError);
    expect(error.isAuthError).toBe(true);
  });

  it('wraps other failures as non-auth ProviderErrors', async () => {
    vi.mocked(getItemByPath).mockRejectedValue(new Error('boom'));

    const error = await provider.readControlFile(BUNKO_MARKER_NAME).catch((e) => e);

    expect(error).toBeInstanceOf(ProviderError);
    expect(error.isAuthError).toBe(false);
  });

  it('turns serverCompilesMetadata true after a fresh marker read', async () => {
    expect(provider.getStatus().serverCompilesMetadata).toBeFalsy();
    vi.mocked(getItemByPath).mockResolvedValue(item('ctag-1'));

    await ingestMarkerRead('onedrive', await provider.readControlFile(BUNKO_MARKER_NAME));

    const status = provider.getStatus();
    expect(status.serverCompilesMetadata).toBe(true);
    expect(status.cloudBunko?.fresh).toBe(true);
    expect(status.cloudBunko?.holder?.instanceId).toBe('aaa');
  });
});

describe('OneDriveProvider listing of foreign archives', () => {
  it('lists no .zip, and notes it so a sweep keeps off its files (rule 2, R2)', async () => {
    const { foreignArchiveNamesIn, resetForeignArchivesForTest } =
      await import('../../../foreign-archives');
    resetForeignArchivesForTest();
    vi.mocked(listChildren).mockImplementation(async (_token, path) =>
      path.endsWith('/Series')
        ? ['Vol 01.cbz', 'Vol 01.5.zip', 'notes.txt'].map((name) => ({ id: name, name, file: {} }))
        : [{ id: 'series', name: 'Series', folder: {} }]
    );

    const files = await new OneDriveProvider().listCloudVolumes();

    expect(files.map((f) => f.path)).toEqual(['Series/Vol 01.cbz']);
    expect(foreignArchiveNamesIn('onedrive', 'series')).toEqual(['Vol 01.5.zip']);
  });
});
