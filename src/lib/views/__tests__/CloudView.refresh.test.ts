/**
 * "Refresh file list" on the cloud page: it lists the library with every folder
 * looked into again, and says what came of it. A listing that failed keeps its
 * error to itself, so the page has to find out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { Writable } from 'svelte/store';

const mocks = vi.hoisted(() => ({
  showSnackbar: vi.fn(),
  fetchAllCloudVolumes: vi.fn(async (_options?: unknown) => {}),
  driveListedAt: 1
}));

vi.mock('$app/env', () => ({ browser: true, dev: false, building: false }));
vi.mock('#lib/util/index.js', () => ({
  promptConfirmation: vi.fn(),
  showSnackbar: mocks.showSnackbar,
  showWebDAVError: vi.fn()
}));
vi.mock('#lib/util/sync/index.js', async () => {
  const { writable } = await import('svelte/store');
  return {
    providerManager: {
      status: writable({ currentProviderType: null, providers: {} }),
      getActiveProvider: () => ({ getStorageQuota: async () => null }),
      getProviderInstance: () => undefined
    }
  };
});
vi.mock('#lib/util/sync/unified-cloud-manager.js', () => ({
  unifiedCloudManager: { fetchAllCloudVolumes: mocks.fetchAllCloudVolumes }
}));
vi.mock('#lib/util/sync/cache-manager.js', async () => {
  const { writable } = await import('svelte/store');
  return {
    cacheManager: {
      isFetchingState: writable(false),
      library: writable({ files: new Map(), pageFolders: new Map() })
    }
  };
});
vi.mock('#lib/util/sync/providers/google-drive/drive-files-cache.js', () => ({
  driveFilesCache: { getLastFetchTime: () => mocks.driveListedAt }
}));
vi.mock('#lib/util/page-folder-controls.js', () => ({ isInCloudAsPages: () => false }));
vi.mock('#lib/catalog/index.js', async () => {
  const { writable } = await import('svelte/store');
  return { catalog: writable([]) };
});
vi.mock('#lib/catalog/volume-state.js', () => ({ isVolumeInstalled: () => true }));
vi.mock('#lib/util/backup-queue.js', () => ({
  backupQueue: { queueSeriesVolumesForBackup: vi.fn() }
}));
vi.mock('#lib/util/download-queue.js', () => ({ queueVolumesFromCloudFiles: vi.fn() }));
vi.mock('#lib/metadata/series-file-sync.js', () => ({ reconcileMissingMetadataFiles: vi.fn() }));
vi.mock('#lib/util/sync/providers/filesystem/feature-detect.js', () => ({
  isFilesystemProviderSupported: () => false
}));

import CloudView from '../CloudView.svelte';
import { cacheManager } from '#lib/util/sync/cache-manager.js';
import { providerManager } from '#lib/util/sync/index.js';

const library = cacheManager.library as unknown as Writable<unknown>;
const fetching = cacheManager.isFetchingState as unknown as Writable<boolean>;
const publishes = async () => library.set({ files: new Map(), pageFolders: new Map() });

function connectedTo(type: string, status = {}) {
  (providerManager.status as unknown as Writable<unknown>).set({
    currentProviderType: type,
    providers: {
      [type]: { isAuthenticated: true, hasStoredCredentials: true, isReadOnly: false, ...status }
    }
  });
}
const button = (name: string | RegExp) => screen.queryByRole('button', { name });
async function refresh() {
  render(CloudView);
  await fireEvent.click(button('Refresh file list')!);
  await waitFor(() => expect(mocks.showSnackbar).toHaveBeenCalledTimes(1));
  return mocks.showSnackbar.mock.calls[0][0] as string;
}

beforeEach(() => {
  connectedTo('webdav');
  vi.clearAllMocks();
  mocks.fetchAllCloudVolumes.mockImplementation(publishes);
  fetching.set(false);
  // The view clears the service worker's download cache on mount.
  vi.stubGlobal('caches', { keys: async () => [], delete: async () => true });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Refresh file list', () => {
  it('looks into every folder again, and says so', async () => {
    expect(await refresh()).toBe('File list refreshed');
    expect(mocks.fetchAllCloudVolumes).toHaveBeenCalledWith({ lookAgain: true });
  });

  it('says that it failed when nothing was listed', async () => {
    mocks.fetchAllCloudVolumes.mockImplementation(async () => {});
    expect(await refresh()).toMatch(/^Could not refresh the file list\./);
  });

  it('on Google Drive, a listing that found nothing new is no failure', async () => {
    connectedTo('google-drive');
    mocks.fetchAllCloudVolumes.mockImplementation(async () => void mocks.driveListedAt++);
    expect(await refresh()).toBe('File list refreshed');
  });

  it('on Google Drive, a listing that failed is one', async () => {
    connectedTo('google-drive');
    mocks.fetchAllCloudVolumes.mockImplementation(async () => {});
    expect(await refresh()).toMatch(/^Could not refresh the file list\./);
  });

  it('leaves the buttons where they are while it runs', async () => {
    let done = () => {};
    mocks.fetchAllCloudVolumes.mockImplementation(async () => {
      fetching.set(true);
      await new Promise<void>((resolve) => (done = resolve));
      await publishes();
      fetching.set(false);
    });
    render(CloudView);
    await fireEvent.click(button('Refresh file list')!);
    await waitFor(() => expect(button('Refreshing file list…')).toBeTruthy());
    await waitFor(() => expect(mocks.fetchAllCloudVolumes).toHaveBeenCalled());
    expect(button('Sync read progress')).toBeTruthy();
    expect(screen.queryByText('Loading cloud data...')).toBeNull();
    done();
    await waitFor(() => expect(button('Refresh file list')).toBeTruthy());
  });

  it('is there for an account that may only read', () => {
    connectedTo('webdav', { isReadOnly: true });
    render(CloudView);
    expect(button('Refresh file list')).toBeTruthy();
    expect(button('Sync read progress')).toBeNull();
  });
});
