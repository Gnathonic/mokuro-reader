import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { VolumeMetadata } from '#lib/types/index.js';
import type { ProviderType, SyncProvider } from '#lib/util/sync/provider-interface.js';

const h = vi.hoisted(() => ({
  provider: null as unknown,
  /** Loaded, whether signed in or not. */
  loaded: null as { type: string } | null,
  listed: false,
  driveFolder: null as string | null,
  folders: new Set<string>()
}));
vi.mock('#lib/util/sync/provider-manager.js', () => ({
  providerManager: {
    getActiveProvider: () => h.provider,
    getProviderInstance: (type: string) => (h.loaded?.type === type ? h.loaded : undefined)
  }
}));
vi.mock('#lib/util/sync/cache-manager.js', () => ({
  cacheManager: {
    getCache: () => ({ listedAccountId: () => h.driveFolder }),
    hasListing: () => h.listed,
    getPageFolder: (path: string) => (h.folders.has(path) ? { path } : null)
  }
}));

import {
  driveStreamScope,
  forgetStreamScope,
  lastStreamScope,
  streamOf,
  streamScopeOf
} from './stream-scope';

const provider = (type: ProviderType, accountScope?: string) =>
  ({ type, getStatus: () => ({ accountScope }) }) as unknown as SyncProvider;
const streamed = (account_scope: string) =>
  ({
    stream: { account_scope, provider: account_scope.split(':')[0], path: 'S/V' }
  }) as VolumeMetadata;
const counts = { scope: 'webdav:a', path: 'S/V' };

beforeEach(() => {
  localStorage.clear();
  Object.assign(h, { provider: null, loaded: null, listed: false, driveFolder: null });
  h.folders.clear();
});

describe('streamScopeOf', () => {
  it('is the status scope, or null while the provider names no account', () => {
    expect(streamScopeOf(provider('webdav', 'webdav:a'))).toBe('webdav:a');
    expect(streamScopeOf(provider('mega'))).toBeNull();
  });

  it('is never `:default` on Google Drive: the listing names the account', () => {
    const drive = provider('google-drive', 'google-drive:default');
    expect(streamScopeOf(drive)).toBeNull();
    h.driveFolder = 'ROOT';
    expect(streamScopeOf(drive)).toBe('google-drive:ROOT');
    // Inside the first listing, which knows the folder before it is installed.
    expect(driveStreamScope('ROOT')).toBe(streamScopeOf(drive));
    expect(driveStreamScope(null)).toBeNull();
  });
});

describe('Local Folder: two folders can share a name', () => {
  const localFolder = (id: string | null) =>
    ({ ...provider('filesystem', 'filesystem:Manga'), libraryId: () => id }) as SyncProvider;

  it('has the id of the folder as its scope, never the name', () => {
    expect(streamScopeOf(localFolder('A'))).toBe('filesystem:A');
    expect(streamScopeOf(localFolder(null))).toBeNull();
  });

  it('counts a stream of this folder only, permission or not', () => {
    h.provider = localFolder('A');
    expect(streamOf(streamed('filesystem:A'))).toEqual({ scope: 'filesystem:A', path: 'S/V' });
    expect(streamOf(streamed('filesystem:B'))).toBeNull();
    expect(streamOf(streamed('filesystem:Manga'))).toBeNull(); // from before the ids

    // After a reload, before the user has allowed it again.
    Object.assign(h, { provider: null, loaded: localFolder('A') });
    localStorage.setItem('stream_last_scope', 'filesystem:A');
    expect(streamOf(streamed('filesystem:A'))).toEqual({ scope: 'filesystem:A', path: 'S/V' });
    // Another tab read B last, or picked it: what is stored here is the folder A.
    localStorage.setItem('stream_last_scope', 'filesystem:B');
    expect(streamOf(streamed('filesystem:B'))).toBeNull();
    expect(streamOf(streamed('filesystem:A'))).not.toBeNull();
  });

  it('goes by the last one until it is known which folder this is', () => {
    h.loaded = localFolder(null);
    localStorage.setItem('stream_last_scope', 'filesystem:A');
    expect(streamOf(streamed('filesystem:A'))).not.toBeNull();
    expect(streamOf(streamed('filesystem:B'))).toBeNull();
  });
});

describe('streamOf', () => {
  it('is null without a marker, and for another account', () => {
    h.provider = provider('webdav', 'webdav:a');
    expect(streamOf({} as VolumeMetadata)).toBeNull();
    expect(streamOf(streamed('webdav:b'))).toBeNull();
  });

  it('counts for the active account before the first listing, then only while listed', () => {
    h.provider = provider('webdav', 'webdav:a');
    expect(streamOf(streamed('webdav:a'))).toEqual(counts);
    h.listed = true;
    expect(streamOf(streamed('webdav:a'))).toBeNull();
    h.folders.add('S/V');
    expect(streamOf(streamed('webdav:a'))).toEqual(counts);
  });

  it('counts offline for the account a listing last named', () => {
    expect(streamOf(streamed('webdav:a'))).toBeNull();
    h.provider = provider('webdav', 'webdav:a');
    streamOf(streamed('webdav:a'));
    expect(lastStreamScope()).toBeNull(); // no listing named it yet
    h.listed = true;
    streamOf(streamed('webdav:a')); // the folder is gone; the account is still this one
    expect(lastStreamScope()).toBe('webdav:a');

    Object.assign(h, { provider: null, listed: false });
    expect(streamOf(streamed('webdav:a'))).toEqual(counts);
    expect(streamOf(streamed('webdav:b'))).toBeNull();
  });

  it('never counts for another provider, also when its scope was stored during the sign-in', () => {
    h.provider = provider('webdav', 'webdav:a');
    h.listed = true;
    forgetStreamScope();
    streamOf(streamed('webdav:a')); // a catalog update while the popup is open
    expect(lastStreamScope()).toBe('webdav:a');
    // Drive is signed in, its first listing still runs.
    Object.assign(h, {
      provider: provider('google-drive', 'google-drive:default'),
      listed: false
    });
    expect(streamOf(streamed('webdav:a'))).toBeNull();
  });

  it('counts for nobody once a sign-in started, until the listing names the account', () => {
    localStorage.setItem('stream_last_scope', 'google-drive:A');
    h.provider = provider('google-drive', 'google-drive:default');
    expect(streamOf(streamed('google-drive:A'))).not.toBeNull();
    forgetStreamScope();
    expect(streamOf(streamed('google-drive:A'))).toBeNull();
    Object.assign(h, { listed: true, driveFolder: 'A' });
    h.folders.add('S/V');
    expect(streamOf(streamed('google-drive:A'))).not.toBeNull();
  });
});
