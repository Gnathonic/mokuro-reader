import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Restore tests exercise the real constructor path (browser + supported API),
// unlike filesystem-provider.test.ts which pins browser:false to skip it.
vi.mock('$app/env', () => ({ browser: true }));

vi.mock('../feature-detect', () => ({
  isFilesystemProviderSupported: vi.fn(() => true)
}));

vi.mock('../handle-store', () => ({
  loadRoot: vi.fn(),
  saveRoot: vi.fn(),
  clearRoot: vi.fn(async () => {})
}));

vi.mock('../../../provider-detection', () => ({
  setActiveProviderKey: vi.fn(),
  clearActiveProviderKey: vi.fn(),
  getActiveProviderKey: vi.fn(() => 'filesystem')
}));

import { FilesystemProvider } from '../filesystem-provider';
import { filesystemCache } from '../filesystem-cache';
import { loadRoot, clearRoot, saveRoot, type StoredRoot } from '../handle-store';
import type { SyncProvider } from '../../../provider-interface';
import {
  cloudBunkoStatus,
  refreshCloudBunkoMarker,
  resetCloudBunkoMarkersForTest
} from '#lib/catalog/cloud-bunko-marker.js';
import { servedMarker } from '#lib/catalog/__fixtures__/bunko-marker.js';
import { clearActiveProviderKey, getActiveProviderKey } from '../../../provider-detection';

const stored = (handle: unknown, id = 'id-of-it') => ({
  handle: handle as FileSystemDirectoryHandle,
  id
});

describe('FilesystemProvider.restoreHandle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('clears a stored handle whose queryPermission throws (folder deleted/moved)', async () => {
    const brokenError = new Error('The object is in an invalid state');
    brokenError.name = 'InvalidStateError';
    const broken = {
      name: 'gone',
      queryPermission: vi.fn().mockRejectedValue(brokenError)
    };
    vi.mocked(loadRoot).mockResolvedValue(stored(broken));

    const provider = new FilesystemProvider();
    await provider.whenReady();

    expect(clearRoot).toHaveBeenCalled();
    expect(clearActiveProviderKey).toHaveBeenCalled();
    expect(provider.getStatus().hasStoredCredentials).toBe(false);
    expect(provider.getStatus().needsAttention).toBe(false);
  });

  it('keeps config when the IndexedDB read itself fails (transient)', async () => {
    vi.mocked(loadRoot).mockRejectedValue(new Error('idb unavailable'));

    const provider = new FilesystemProvider();
    await provider.whenReady();

    expect(clearRoot).not.toHaveBeenCalled();
  });

  it('restores the handle when permission is still granted', async () => {
    const good = {
      name: 'manga',
      queryPermission: vi.fn().mockResolvedValue('granted')
    };
    vi.mocked(loadRoot).mockResolvedValue(stored(good));

    const provider = new FilesystemProvider();
    await provider.whenReady();

    expect(provider.isAuthenticated()).toBe(true);
    expect(provider.getStatus().statusMessage).toContain('manga');
  });

  // A volume opened by a reload asks the status at once: "sign in" would be final.
  it('asks for no sign-in while the folder is still being restored', async () => {
    let found = (_: StoredRoot) => {};
    let allowed = (_: string) => {};
    vi.mocked(loadRoot).mockReturnValue(new Promise((resolve) => (found = resolve)));
    const queryPermission = vi.fn(() => new Promise<string>((resolve) => (allowed = resolve)));

    const provider = new FilesystemProvider();
    const waiting = { isAuthenticated: false, hasStoredCredentials: true, needsAttention: false };
    expect(provider.getStatus()).toMatchObject(waiting);
    found(stored({ name: 'manga', queryPermission }));
    await vi.waitFor(() => expect(queryPermission).toHaveBeenCalled());
    expect(provider.getStatus()).toMatchObject(waiting);
    allowed('granted');
    await provider.whenReady();
    expect(provider.getStatus()).toMatchObject({ isAuthenticated: true, needsAttention: false });
  });

  it('claims no stored folder while it looks for one that nobody uses', async () => {
    vi.mocked(getActiveProviderKey).mockReturnValueOnce(null);
    vi.mocked(loadRoot).mockResolvedValue(null);
    expect(new FilesystemProvider().getStatus().hasStoredCredentials).toBe(false);
  });

  it('leaves the reconnect state when permission is "prompt"', async () => {
    const prompt = {
      name: 'manga',
      queryPermission: vi.fn().mockResolvedValue('prompt')
    };
    vi.mocked(loadRoot).mockResolvedValue(stored(prompt));

    const provider = new FilesystemProvider();
    await provider.whenReady();

    expect(provider.isAuthenticated()).toBe(false);
    expect(provider.getStatus().needsAttention).toBe(true);
    expect(clearRoot).not.toHaveBeenCalled();
  });
});

/**
 * The Bunko marker read from a Local Folder belongs to THAT folder: picking
 * another folder, or signing out, forgets it (the poller reads it again from
 * scratch); picking the same folder again keeps it.
 */
describe('FilesystemProvider: the Bunko marker follows the folder', () => {
  /** A picked folder: `isSameEntry` compares the `id` both handles carry. */
  function folder(id: string, name = id) {
    const handle = {
      id,
      name,
      kind: 'directory',
      requestPermission: vi.fn(async () => 'granted'),
      queryPermission: vi.fn(async () => 'granted'),
      isSameEntry: vi.fn(async (other: { id?: string }) => other.id === id)
    };
    return handle as unknown as FileSystemDirectoryHandle;
  }

  async function connectedTo(handle: FileSystemDirectoryHandle) {
    vi.mocked(loadRoot).mockResolvedValue(stored(handle));
    const provider = new FilesystemProvider();
    await provider.whenReady();
    expect(provider.isAuthenticated()).toBe(true);
    return provider;
  }

  async function recordFreshMarker() {
    const body = new Blob([JSON.stringify(servedMarker(Date.now()))]);
    const stub = {
      type: 'filesystem',
      readControlFile: vi.fn(async () => ({
        etag: 'm=1',
        nodes: [{ id: '.mokuro-bunko.json', etag: '1', blob: body }]
      }))
    } as unknown as SyncProvider;
    expect(await refreshCloudBunkoMarker(stub)).toBe(true);
    expect(cloudBunkoStatus('filesystem')?.fresh).toBe(true);
  }

  function pickNext(handle: FileSystemDirectoryHandle) {
    (window as unknown as { showDirectoryPicker: () => Promise<unknown> }).showDirectoryPicker =
      vi.fn(async () => handle);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    resetCloudBunkoMarkersForTest();
  });

  afterEach(() => {
    delete (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker;
  });

  it('picking another folder forgets the old folder’s marker', async () => {
    const provider = await connectedTo(folder('a'));
    await recordFreshMarker();
    expect(provider.getStatus().serverCompilesMetadata).toBe(true);

    pickNext(folder('b'));
    await provider.login();

    expect(cloudBunkoStatus('filesystem')).toBeUndefined();
    expect(provider.getStatus().serverCompilesMetadata).toBe(false);
  });

  it('picking the same folder again keeps it', async () => {
    const provider = await connectedTo(folder('a'));
    await recordFreshMarker();

    pickNext(folder('a'));
    await provider.login();

    expect(cloudBunkoStatus('filesystem')?.fresh).toBe(true);
    expect(provider.getStatus().serverCompilesMetadata).toBe(true);
  });

  it('a stored folder waiting for a reconnect counts as the previous one', async () => {
    const waiting = folder('a');
    (waiting as unknown as { queryPermission: () => Promise<string> }).queryPermission = vi.fn(
      async () => 'prompt'
    );
    vi.mocked(loadRoot).mockResolvedValue(stored(waiting));
    const provider = new FilesystemProvider();
    await provider.whenReady();
    expect(provider.isAuthenticated()).toBe(false);
    await recordFreshMarker();

    pickNext(folder('b'));
    await provider.login();
    expect(cloudBunkoStatus('filesystem')).toBeUndefined();
  });

  it('signing out forgets the marker', async () => {
    const provider = await connectedTo(folder('a'));
    await recordFreshMarker();

    await provider.logout();

    expect(cloudBunkoStatus('filesystem')).toBeUndefined();
    expect(provider.getStatus().serverCompilesMetadata).toBe(false);
  });
});

/** `accountScope` keeps the folder's name: layers and covers of released versions go by it. */
describe('FilesystemProvider.libraryId: which folder it is, not what it is called', () => {
  /** A folder of the disk: every pick makes another handle of it. */
  const folder = (place: string, permission = 'granted', name = 'Manga') =>
    ({
      place,
      name,
      kind: 'directory',
      requestPermission: async () => 'granted',
      queryPermission: async () => permission,
      isSameEntry: async (other: { place?: string }) => {
        if (place === 'dead') throw new Error('gone');
        return other.place === place;
      }
    }) as unknown as FileSystemDirectoryHandle;
  const pick = (provider: FilesystemProvider, handle: FileSystemDirectoryHandle) => {
    Object.assign(window, { showDirectoryPicker: async () => handle });
    return provider.login();
  };
  const started = async (root: StoredRoot | null) => {
    vi.mocked(loadRoot).mockResolvedValue(root);
    const provider = new FilesystemProvider();
    await provider.whenReady();
    return provider;
  };

  beforeEach(() => void vi.clearAllMocks());
  afterEach(() => void Reflect.deleteProperty(window, 'showDirectoryPicker'));

  it('is the stored one after a start, also while the permission is missing', async () => {
    expect((await started(stored(folder('/a'), 'A'))).libraryId()).toBe('A');
    const waiting = await started(stored(folder('/a', 'prompt'), 'A'));
    expect(waiting.isAuthenticated()).toBe(false);
    expect(waiting.libraryId()).toBe('A');
    await waiting.reauthenticate();
    expect(waiting.libraryId()).toBe('A');
    expect(waiting.getStatus().accountScope).toBe('filesystem:Manga');
  });

  it('is null without a folder, and after signing out', async () => {
    expect((await started(null)).libraryId()).toBeNull();
    const provider = await started(stored(folder('/a'), 'A'));
    await provider.logout();
    expect(provider.libraryId()).toBeNull();
  });

  it('is known, and the folder in use, when there is no space to store it', async () => {
    const provider = await started(null);
    vi.mocked(saveRoot).mockRejectedValueOnce(new DOMException('full', 'QuotaExceededError'));
    vi.spyOn(console, 'warn').mockImplementationOnce(() => {});
    await pick(provider, folder('/a'));
    expect(provider.isAuthenticated()).toBe(true);
    expect(provider.libraryId()).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('stays when the same folder is picked again', async () => {
    const provider = await started(stored(folder('/a', 'prompt'), 'A'));
    await pick(provider, folder('/a'));
    expect(provider.libraryId()).toBe('A');
    expect(vi.mocked(saveRoot).mock.lastCall?.[0].id).toBe('A');
  });

  it.each([
    ['another folder of the same name', '/a'],
    ['any folder once the old one is dead', 'dead']
  ])('is a new one for %s', async (_what, before) => {
    const provider = await started(stored(folder(before, 'prompt'), 'A'));
    await pick(provider, folder('/b'));
    const id = provider.libraryId();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(vi.mocked(saveRoot).mock.lastCall?.[0]).toMatchObject({ handle: { place: '/b' }, id });
    await pick(provider, folder('/a'));
    expect(provider.libraryId()).not.toBe(id);
  });

  it('is the one another tab gave the folder that is picked here as well', async () => {
    const provider = await started(stored(folder('/a'), 'A'));
    vi.mocked(loadRoot).mockResolvedValue(stored(folder('/b'), 'B'));
    expect(provider.libraryId()).toBe('A'); // this tab still reads the one it has
    await pick(provider, folder('/b'));
    expect(provider.libraryId()).toBe('B');
  });

  it('follows the folder when the permission is given for one that another tab picked', async () => {
    const provider = await started(stored(folder('/a', 'prompt'), 'A'));
    vi.mocked(loadRoot).mockResolvedValue(stored(folder('/b', 'prompt', 'Other'), 'B'));
    await provider.reauthenticate();
    expect(provider.libraryId()).toBe('B');
    expect(provider.getStatus().folderName).toBe('Other');
  });

  it.each([
    ['stays when the permission came back for the same folder', '/a', 'A', true],
    ['is forgotten when it came for another one', '/b', 'B', false]
  ])('the list of the library %s', async (_what, place, id, stays) => {
    const provider = await started(stored(folder('/a'), 'A'));
    filesystemCache.store.set(new Map([['Series', []]]));
    vi.mocked(loadRoot).mockResolvedValue(stored(folder(place, 'prompt'), id));
    await provider.reauthenticate();
    expect(filesystemCache.listing.hasListing()).toBe(stays);
    expect(filesystemCache.store.read().size).toBe(stays ? 1 : 0);
  });
});
