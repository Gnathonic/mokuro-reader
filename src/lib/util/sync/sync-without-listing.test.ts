// A sync whose listing FAILED, through each provider's real cache. None of them
// rejects: the error stays inside, and the fetch resolves with nothing listed.
// A stand-in cache that rejects would not show what the sync makes of that.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudCache } from './cloud-cache-interface';
import type { CloudFileMetadata, ProviderType, SyncProvider } from './provider-interface';

const h = vi.hoisted(() => {
  const list = vi.fn<() => Promise<unknown[]>>();
  return {
    list,
    changes: vi.fn<() => Promise<unknown>>(),
    provider: {
      isAuthenticated: () => true,
      listCloudVolumes: list,
      getFolderOperations: () => ({}),
      adoptListedReaderFolder: () => {},
      readControlFile: async () => null
    }
  };
});
vi.mock('./providers/onedrive/onedrive-provider', () => ({ onedriveProvider: h.provider }));
vi.mock('./providers/webdav/webdav-provider', () => ({ webdavProvider: h.provider }));
vi.mock('./providers/filesystem/filesystem-provider', () => ({ filesystemProvider: h.provider }));
vi.mock('./providers/mega/mega-provider', () => ({ megaProvider: h.provider }));
vi.mock('./providers/google-drive/google-drive-provider', () => ({
  googleDriveProvider: h.provider
}));
// Drive's own listing code runs in full: what fails under it is its request.
vi.mock('./providers/google-drive/api-client', () => ({
  driveApiClient: {
    listFiles: h.list,
    getFileMetadata: vi.fn(async () => {
      throw new Error('not mocked');
    }),
    getStartPageToken: vi.fn(async () => 'token-1'),
    listChanges: h.changes
  },
  escapeNameForDriveQuery: (name: string) => name,
  isDriveAuthFailure: () => false
}));
vi.mock('./folder-deduplicator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./folder-deduplicator')>()),
  folderDeduplicator: { deduplicateAll: async () => ({ groupsMerged: 0 }) }
}));

const active = vi.hoisted(() => ({ cache: null as unknown }));
vi.mock('./cache-manager', () => ({ cacheManager: { getCache: () => active.cache } }));
vi.mock('../snackbar', () => ({ showSnackbar: vi.fn() }));
vi.mock('#lib/settings/index.js', async () => {
  const { writable } = await import('svelte/store');
  const seriesData = await vi.importActual<typeof import('#lib/settings/series-data.js')>(
    '#lib/settings/series-data.js'
  );
  return {
    ...seriesData,
    volumesWithTrash: writable({}),
    profiles: writable({}),
    profilesWithTrash: writable({}),
    migrateProfiles: (p: unknown) => p,
    parseVolumesFromJson: (json: string) =>
      Object.fromEntries(
        Object.entries(JSON.parse(json)).filter(
          ([key]) => key !== seriesData.SERIES_SECTION_KEY && key !== 'tracking'
        )
      )
  };
});
vi.mock('#lib/settings/volume-data.js', async () => {
  const { writable } = await import('svelte/store');
  return { volumes: writable({}), archiveAndResetVolumes: vi.fn() };
});
vi.mock('#lib/metadata/progress-tracker.js', () => ({ onSeriesRestarted: vi.fn() }));
vi.mock('#lib/reading-history/history-db.js', () => ({ historyDb: vi.fn(() => ({})) }));
vi.mock('#lib/reading-history/cut-over.js', () => ({
  cutOverLegacyTurns: vi.fn(async () => ({ volumes: 0, events: 0 })),
  attachProjectedTurns: vi.fn(async (records: unknown) => records)
}));
vi.mock('#lib/reading-history/history-sync.js', () => ({
  syncHistory: vi.fn(async () => ({ imported: 0, uploaded: [], failed: [] })),
  legacyCarriedBy: vi.fn(async () => true),
  historySyncAllowed: () => false
}));
vi.mock('#lib/positions/positions-sync.js', () => ({
  syncPositions: vi.fn(async () => ({ adopted: [], deferred: [], uploaded: false }))
}));
vi.mock('#lib/positions/positions-local.js', () => ({ changedMark: () => undefined }));

import { get } from 'svelte/store';
import { notListed } from './not-listed';
import { unifiedSyncService } from './unified-sync-service';
import { driveFilesCache } from './providers/google-drive/drive-files-cache';
import { filesystemCache } from './providers/filesystem/filesystem-cache';
import { megaCache } from './providers/mega/mega-cache';
import { onedriveCache } from './providers/onedrive/onedrive-cache';
import { webdavCache } from './providers/webdav/webdav-cache';
import { profilesWithTrash, volumesWithTrash } from '#lib/settings/index.js';
import { setGoalSections } from '#lib/goals/goals-data.js';

const T1 = '2026-08-19T00:00:00.000Z';
const T2 = '2026-08-20T00:00:00.000Z';
const goal = (periodKey: string) => ({
  goalType: 'year',
  periodKey,
  targetVolumes: 5,
  createdAt: T1,
  lastUpdated: T2
});
/** What another device left there. */
const CLOUD: Record<string, unknown> = {
  'volume-data.json': { 'vol-2': { lastProgressUpdate: T2, progress: 9 } },
  'profiles.json': { Desktop: { lastUpdated: T1 }, Tablet: { lastUpdated: T2 } },
  'goals.json': { version: 1, targets: { 'year:2027': goal('2027') } }
};
const NAMES = Object.keys(CLOUD).sort();

describe.each([
  ['google-drive', driveFilesCache],
  ['onedrive', onedriveCache],
  ['webdav', webdavCache],
  ['mega', megaCache],
  ['filesystem', filesystemCache]
] as unknown as [ProviderType, CloudCache<CloudFileMetadata>][])('%s', (type, cache) => {
  const written: Record<string, any> = {};
  const provider = {
    type,
    name: 'The cloud',
    isAuthenticated: () => true,
    downloadFile: vi.fn(async (file: CloudFileMetadata) => {
      const name = file.path.split('/').pop()!;
      return { text: async () => JSON.stringify(CLOUD[name]) } as unknown as Blob;
    }),
    uploadFile: vi.fn(async (path: string, blob: Blob) => {
      written[path] = JSON.parse(await blob.text());
      return { fileId: path };
    })
  } as unknown as SyncProvider;

  /** The listing as the provider answers it: Drive's raw items, or files. */
  const listing = (names: string[]) =>
    type === 'google-drive'
      ? [
          { id: 'reader', name: 'mokuro-reader', mimeType: 'application/vnd.google-apps.folder' },
          ...names.map((name) => ({
            id: name,
            name,
            mimeType: 'application/json',
            parents: ['reader'],
            modifiedTime: T1,
            size: '50'
          }))
        ]
      : names.map((name) => ({
          provider: type,
          fileId: name,
          path: name,
          modifiedTime: T1,
          size: 50
        }));

  beforeEach(() => {
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation(() => {});
    }
    for (const path of Object.keys(written)) delete written[path];
    active.cache = cache;
    cache.clear();
    notListed.set(null);
    h.list.mockReset();
    h.changes.mockReset().mockResolvedValue({ changes: [], newStartPageToken: 'token-1' });
    volumesWithTrash.set({ 'vol-1': { lastProgressUpdate: T2, progress: 5 } } as any);
    profilesWithTrash.set({ Desktop: { lastUpdated: T1 }, Phone: { lastUpdated: T2 } } as any);
    setGoalSections({ 'year:2026': goal('2026') as any }, {});
  });
  afterEach(() => {
    cache.clear();
    vi.restoreAllMocks();
  });

  it('writes nothing and reports a failure; the next sync keeps what others wrote', async () => {
    h.list.mockRejectedValue(new Error('Failed to fetch'));
    await cache.fetch(); // the one of the connect
    const asked = h.list.mock.calls.length;
    expect(asked).toBeGreaterThan(0);

    expect(await unifiedSyncService.syncProvider(provider)).toMatchObject({
      success: false,
      error: 'The cloud could not be listed'
    });
    expect(h.list.mock.calls.length).toBeGreaterThan(asked);
    expect(written).toEqual({});
    expect(get(notListed)).toBe(type);

    h.list.mockResolvedValue(listing(NAMES));
    expect(await unifiedSyncService.syncProvider(provider)).toMatchObject({ success: true });
    expect(get(notListed)).toBeNull();
    expect(written['volume-data.json']).toMatchObject({
      'vol-1': { progress: 5 },
      'vol-2': { progress: 9 }
    });
    expect(Object.keys(written['profiles.json']).sort()).toEqual(['Desktop', 'Phone', 'Tablet']);
    expect(Object.keys(written['goals.json'].targets).sort()).toEqual(['year:2026', 'year:2027']);
  });

  it('still fills a library that is really empty', async () => {
    h.list.mockResolvedValue(listing([]));
    expect(await unifiedSyncService.syncProvider(provider)).toMatchObject({ success: true });
    expect(Object.keys(written).sort()).toEqual(NAMES);
  });

  it.runIf(type === 'google-drive')(
    'makes no file that another device may have made since the last listing, when that is not refreshed',
    async () => {
      h.list.mockResolvedValue(listing(['volume-data.json']));
      await cache.fetch();
      h.list.mockRejectedValue(new Error('Failed to fetch'));
      h.changes.mockRejectedValue(new Error('Failed to fetch'));

      expect(await unifiedSyncService.syncProvider(provider)).toMatchObject({ success: false });
      expect(written).toEqual({});
    }
  );

  it.runIf(type === 'google-drive')(
    'goes on without a refresh where every file is known',
    async () => {
      h.list.mockResolvedValue(listing(NAMES));
      await cache.fetch();
      h.list.mockRejectedValue(new Error('Failed to fetch'));
      h.changes.mockRejectedValue(new Error('Failed to fetch'));

      expect(await unifiedSyncService.syncProvider(provider)).toMatchObject({ success: true });
      expect(Object.keys(written['profiles.json']).sort()).toEqual(['Desktop', 'Phone', 'Tablet']);
    }
  );
});
