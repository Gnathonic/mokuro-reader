import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  toCloud: vi.fn(),
  active: null as unknown,
  updateStatus: vi.fn(),
  setCurrentProvider: vi.fn(async () => {})
}));
vi.mock('#lib/util/hash-router.js', () => ({ nav: { toCloud: h.toCloud } }));
vi.mock('./provider-manager', () => ({
  providerManager: {
    getActiveProvider: () => h.active,
    updateStatus: h.updateStatus,
    setCurrentProvider: h.setCurrentProvider
  }
}));

import { libraryOf, reconnectProvider } from './library-access';
import {
  PageAccessError,
  ProviderError,
  type CloudFileMetadata,
  type SyncProvider
} from './provider-interface';

const files = ['catalog.json', 'S/a.cbz', 'S/Box/b.cbz', 'S/Notes/c.jpg', 'ST/d.cbz'].map(
  (path) => ({ path, fileId: path }) as CloudFileMetadata
);
const double = (extra: object = {}) =>
  ({
    type: 'webdav',
    name: 'WebDAV',
    listCloudVolumes: vi.fn(async () => files),
    isAuthenticated: () => false,
    ...extra
  }) as unknown as SyncProvider;

describe('libraryOf a provider without page folders', () => {
  it('lists what listCloudVolumes lists, and no page folder', async () => {
    const listing = await libraryOf(double()).listLibrary({ lookAgain: true });
    expect(listing.files).toBe(files);
    expect(listing.pageFolders).toEqual([]);
  });

  it('lists one series through listFolder, else from the whole listing', async () => {
    const expected = { pageFolders: [], otherFolders: ['Notes'], files: files.slice(1, 4) };
    const listFolder = vi.fn(async () => files.slice(1, 4));
    const provider = double({ listFolder });
    expect(await libraryOf(provider).listSeriesFolder('S')).toEqual(expected);
    expect(listFolder).toHaveBeenCalledWith('S');
    expect(provider.listCloudVolumes).not.toHaveBeenCalled();
    expect(await libraryOf(double()).listSeriesFolder('S')).toEqual(expected);
  });

  it('lists the root, from the tree a provider already holds', async () => {
    const provider = double();
    expect(await libraryOf(provider).listRoot()).toEqual({
      files: [files[0]],
      folders: ['S', 'ST']
    });
    expect(provider.listCloudVolumes).toHaveBeenCalledWith(true);
  });

  it('passes on whether the tree may be reused', async () => {
    const provider = double();
    await libraryOf(provider).listLibrary({ reuseTree: true });
    await libraryOf(provider).listLibrary();
    expect(vi.mocked(provider.listCloudVolumes).mock.calls.map(([reuse]) => !!reuse)).toEqual([
      true,
      false
    ]);
  });

  it('counts no junk and no folder of archives among the other folders', async () => {
    const listed = ['S/@eaDir/a.jpg', 'S/_ocr/b.jpg', 'S/Box/Vol 1.mokuro', 'S/Notes/c.jpg'].map(
      (path) => ({ path, fileId: path }) as CloudFileMetadata
    );
    const provider = double({ listFolder: async () => listed });
    expect((await libraryOf(provider).listSeriesFolder('S')).otherFolders).toEqual(['Notes']);
  });

  it('refuses pages, and reconnects the way the provider already does', async () => {
    const reauthenticate = vi.fn(async () => {});
    const { pages } = libraryOf(double({ reauthenticate }));
    const folder = { provider: 'webdav' as const, folderId: 'S/V', path: 'S/V' };
    await expect(pages.listPages(folder)).rejects.toMatchObject({ code: 'PAGES_NOT_SUPPORTED' });
    expect(pages.concurrency).toBe(5);
    pages.reconnect();
    expect(reauthenticate).toHaveBeenCalledTimes(1);
  });
});

describe('reconnectProvider: what "Sign in" on a page does', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.active = null;
  });

  it('opens the cloud page for a provider that needs its form (MEGA, WebDAV)', async () => {
    libraryOf(double()).pages.reconnect();
    await vi.waitFor(() => expect(h.toCloud).toHaveBeenCalledTimes(1));
  });

  it('asks inside the click, then tells the status store', async () => {
    const provider = double({ reauthenticate: vi.fn(async () => {}), isAuthenticated: () => true });
    h.active = provider;
    const done = reconnectProvider(provider);
    expect(provider.reauthenticate).toHaveBeenCalledTimes(1); // before any await
    await done;
    expect(h.updateStatus).toHaveBeenCalledTimes(1);
    expect(h.setCurrentProvider).not.toHaveBeenCalled();
    expect(h.toCloud).not.toHaveBeenCalled();
  });

  it('makes a provider current that lost its permission before the start', async () => {
    const provider = double({ reauthenticate: async () => {}, isAuthenticated: () => true });
    await reconnectProvider(provider);
    expect(h.setCurrentProvider).toHaveBeenCalledWith(provider);
  });

  it('opens the cloud page when there is nothing left to reconnect, and stays after a refusal', async () => {
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failing = (code: string) =>
      double({
        reauthenticate: async () => {
          throw new ProviderError('x', 'filesystem', code);
        }
      });
    await reconnectProvider(failing('PERMISSION_DENIED'));
    expect(h.toCloud).not.toHaveBeenCalled();
    await reconnectProvider(failing('NOT_CONFIGURED'));
    expect(h.toCloud).toHaveBeenCalledTimes(1);
    quiet.mockRestore();
  });
});

describe('libraryOf a provider with them', () => {
  it('asks the provider, as itself', async () => {
    const pages = { concurrency: 2 };
    const provider = double({
      pages,
      listRoot(this: SyncProvider) {
        return Promise.resolve({ files: [], folders: [this.name] });
      }
    });
    expect((await libraryOf(provider).listRoot()).folders).toEqual(['WebDAV']);
    expect(libraryOf(provider).pages).toBe(pages);
    expect(libraryOf(provider)).toBe(libraryOf(provider));
  });
});

describe('PageAccessError', () => {
  it('reads as the ProviderError older code knows', () => {
    expect(new PageAccessError('x', 'mega', 'sign-in')).toMatchObject({
      code: 'PAGE_SIGN_IN',
      isAuthError: true,
      isNetworkError: false
    });
    expect(new PageAccessError('x', 'mega', 'no-answer').isNetworkError).toBe(true);
    expect(new PageAccessError('x', 'mega', 'rate-limit', 3000).retryAfterMs).toBe(3000);
  });
});
