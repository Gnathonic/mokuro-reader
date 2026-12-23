/**
 * A Bunko server has no OCR queue for a series of page folders alone. Its 404
 * there must not be taken for the 404 of a server older than queue file v2,
 * which would put every series on the poller of the root file.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageFolder } from '#lib/util/sync/provider-interface.js';

const cloud = vi.hoisted(() => ({
  provider: null as unknown,
  files: [] as string[],
  folders: [] as string[]
}));

vi.mock('#lib/metadata/layer-sync.js', () => ({
  importFetchedLayers: vi.fn(),
  pullLayersForVolume: vi.fn()
}));
vi.mock('./ocr-upgrade-pass', () => ({ requestOcrUpgradePass: vi.fn() }));
vi.mock('#lib/util/sync/provider-manager.js', async () => {
  const { writable } = await import('svelte/store');
  return {
    providerManager: {
      getActiveProvider: () => cloud.provider,
      status: writable({ hasAnyAuthenticated: true, currentProviderType: 'webdav' })
    }
  };
});
vi.mock('#lib/util/sync/unified-cloud-manager.js', () => ({
  unifiedCloudManager: {
    resolveCloudFolderTitle: (title: string) => title,
    getCloudVolumesBySeries: () => cloud.files.map((path) => ({ path })),
    refreshSeriesFolder: vi.fn()
  }
}));

import { cacheManager } from '#lib/util/sync/cache-manager.js';
import {
  followSeriesQueue,
  resetServerOcrQueueForTest,
  startServerOcrQueue
} from './server-ocr-queue';

const ROOT_QUEUE = 'https://bunko.example.test/mokuro-reader/.mokuro-queue.json';
let fetchMock: ReturnType<typeof vi.fn>;
let readControlFile: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetServerOcrQueueForTest();
  localStorage.clear();
  readControlFile = vi.fn(async () => null);
  cloud.provider = {
    type: 'webdav',
    getStatus: () => ({ isAuthenticated: true }),
    getWorkerUploadCredentials: async () => ({
      webdavUrl: 'https://bunko.example.test',
      webdavUsername: 'reader',
      webdavPassword: 'pw',
      webdavPutVerified: true
    }),
    readControlFile
  };
  fetchMock = vi.fn(async () => new Response('', { status: 404 }));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(cacheManager, 'getPageFolders').mockImplementation(() =>
    cloud.folders.map((path): PageFolder => ({ provider: 'webdav', folderId: path, path }))
  );
});

afterEach(() => {
  resetServerOcrQueueForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  cloud.provider = null;
});

/** Opens the page of series S; did it fall back to the root queue file? */
async function readsTheRootQueue(files: string[], folders: string[]): Promise<boolean> {
  cloud.files = files;
  cloud.folders = folders;
  await startServerOcrQueue();
  const stop = await followSeriesQueue('S');
  await vi.waitFor(() => expect(readControlFile).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 50));
  stop();
  return fetchMock.mock.calls.some(([url]) => url === ROOT_QUEUE);
}

describe('a 404 for the queue file of a series', () => {
  it('says the server is old when the series holds an archive', async () => {
    expect(await readsTheRootQueue(['S/Vol 1.cbz'], [])).toBe(true);
  });

  it('says so too when page folders lie beside that archive', async () => {
    expect(await readsTheRootQueue(['S/Vol 1.cbz', 'S/Vol 2.mokuro'], ['S/Vol 2'])).toBe(true);
  });

  it('says nothing about a series of page folders alone', async () => {
    expect(await readsTheRootQueue(['S/Vol 2.mokuro', 'S/Vol 2/x/old.cbz'], ['S/Vol 2'])).toBe(
      false
    );
  });
});
