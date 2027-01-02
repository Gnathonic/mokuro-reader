/**
 * "Sign in" on a page in the reader leads to the cloud page. WebDAV and MEGA
 * sign in with a form there, and an account whose session was refused is
 * otherwise shown as connected, with "Log out" as its only way on: that would
 * delete the pages kept here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import type { Writable } from 'svelte/store';

vi.mock('$app/env', () => ({ browser: true, dev: false, building: false }));
vi.mock('#lib/util/index.js', () => ({
  promptConfirmation: vi.fn(),
  showSnackbar: vi.fn(),
  showWebDAVError: vi.fn()
}));
vi.mock('#lib/util/sync/index.js', async () => {
  const { writable } = await import('svelte/store');
  return {
    providerManager: {
      status: writable({ currentProviderType: null, providers: {} }),
      getActiveProvider: () => null,
      getProviderInstance: () => ({ getLastUsername: () => 'reader@example.com' })
    }
  };
});
vi.mock('#lib/util/sync/unified-cloud-manager.js', () => ({ unifiedCloudManager: {} }));
vi.mock('#lib/util/sync/cache-manager.js', async () => {
  const { writable } = await import('svelte/store');
  return {
    cacheManager: {
      isFetchingState: writable(false),
      library: writable({ files: new Map(), pageFolders: new Map() })
    }
  };
});
vi.mock('#lib/util/page-folder-controls.js', () => ({ isInCloudAsPages: () => false }));
vi.mock('#lib/catalog/index.js', async () => {
  const { writable } = await import('svelte/store');
  return { catalog: writable([]) };
});
vi.mock('#lib/catalog/volume-state.js', () => ({ isVolumeInstalled: () => true }));
vi.mock('#lib/util/backup-queue.js', () => ({ backupQueue: {} }));
vi.mock('#lib/util/download-queue.js', () => ({ queueVolumesFromCloudFiles: vi.fn() }));
vi.mock('#lib/metadata/series-file-sync.js', () => ({ reconcileMissingMetadataFiles: vi.fn() }));
vi.mock('#lib/util/sync/providers/filesystem/feature-detect.js', () => ({
  isFilesystemProviderSupported: () => false
}));

import CloudView from '../CloudView.svelte';
import { providerManager } from '#lib/util/sync/index.js';
import { signInAsked } from '#lib/util/sync/library-access.js';

function connectedTo(type: string, status = {}) {
  (providerManager.status as unknown as Writable<unknown>).set({
    currentProviderType: type,
    providers: {
      [type]: { isAuthenticated: true, hasStoredCredentials: true, isReadOnly: false, ...status }
    }
  });
}
const formOf = (id: string) => {
  const form = document.getElementById(id);
  return form && !form.classList.contains('hidden') ? form : null;
};

beforeEach(() => {
  signInAsked.set(null);
  vi.stubGlobal('caches', { keys: async () => [], delete: async () => true });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('a sign-in asked for in the reader', () => {
  it.each([
    // The session is still there, its password is not good any more.
    ['webdav', 'webdav-login-form', { needsAttention: true }],
    ['mega', 'mega-login-form', { needsAttention: true, isAuthenticated: false }]
  ] as const)('opens the form of %s', async (type, form, status) => {
    connectedTo(type, status);
    signInAsked.set(type);
    render(CloudView);
    await vi.waitFor(() => expect(formOf(form)).not.toBeNull());
    expect(formOf(form)!.textContent).toMatch(/sign in again/);
    expect(screen.queryByRole('button', { name: 'Log out' })).toBeNull();
    if (type === 'mega') {
      expect(formOf(form)!.querySelector<HTMLInputElement>('input[type=email]')!.value).toBe(
        'reader@example.com'
      );
    }

    // Signed in again: the page of a connected provider.
    connectedTo(type);
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Log out' })).toBeTruthy());
  });

  it.each(['webdav', 'mega'])('changes nothing for %s when nobody asked', async (type) => {
    connectedTo(type, { needsAttention: true });
    render(CloudView);
    expect(screen.getByText('Action Required')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Log out' })).toBeTruthy();
    expect(formOf(`${type}-login-form`)).toBeNull();
  });
});
