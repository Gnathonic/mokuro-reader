import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { flushSync, tick } from 'svelte';
import { get, writable, type Writable } from 'svelte/store';
import type { StreamOpening } from '#lib/catalog/open-volume.js';
import { volumes as progress } from '#lib/settings/index.js';
import type { VolumeMetadata } from '#lib/types/index.js';
import { currentView, nav } from '#lib/util/hash-router.js';

/** The reader's route: a volume whose pages are not here is opened before anything starts. */

const h = vi.hoisted(() => ({
  opens: [] as {
    uuid: string;
    signal: AbortSignal;
    notHere: () => void;
    resolve: (opened: { uuid: string; installed?: true } | 'not-streamable') => void;
    reject: (error: unknown) => void;
  }[],
  checked: vi.fn(async (_uuid: string) => {}),
  started: vi.fn(),
  signInAgain: vi.fn(),
  watched: [] as { uuid: string; tell: () => void; ended: boolean }[],
  catalog: undefined as unknown as Writable<Record<string, VolumeMetadata> | undefined>,
  opening: undefined as unknown as Writable<StreamOpening | null>,
  status: undefined as unknown as Writable<{ needsAttention: boolean } | null>,
  provider: undefined as unknown as Writable<string>
}));

vi.mock('#lib/catalog/index.js', () => ({
  get volumes() {
    return (h.catalog ??= writable());
  }
}));
vi.mock('#lib/catalog/open-volume.js', () => ({
  get streamOpening() {
    return (h.opening ??= writable(null));
  },
  ensureStreamOpen: (uuid: string, signal: AbortSignal, notHere: () => void) => {
    h.opening.set({ uuid, state: 'opening' });
    return new Promise((resolve, reject) => {
      h.opens.push({ uuid, signal, notHere, resolve, reject });
      signal.addEventListener('abort', () => {
        h.opening.set(null);
        reject(signal.reason);
      });
    });
  },
  whenOutdated: (uuid: string, tell: () => void) => {
    const watch = { uuid, tell, ended: false };
    h.watched.push(watch);
    return () => (watch.ended = true);
  }
}));
vi.mock(
  '#lib/components/Reader/Reader.svelte',
  () => import('#lib/components/Reader/__fixtures__/ReaderStub.svelte')
);
vi.mock(
  '#lib/components/Reader/Timer.svelte',
  () => import('#lib/components/Reader/__fixtures__/ReaderStub.svelte')
);
vi.mock('#lib/components/Reader/sign-in.js', () => ({ signInAgain: h.signInAgain }));
vi.mock('#lib/positions/positions-sync.js', () => ({ checkPositionsOnOpen: h.checked }));
vi.mock('#lib/positions/visit.js', () => ({ startVisit: h.started, endVisit: vi.fn() }));
vi.mock('#lib/util/sync/foreground-sync.js', () => ({ foregroundSync: { request: vi.fn() } }));
vi.mock('#lib/util/sync/unified-cloud-manager.js', () => ({
  unifiedCloudManager: { getActiveProvider: () => null }
}));
vi.mock('#lib/util/sync/provider-manager.js', () => ({
  get activeProviderType() {
    return (h.provider ??= writable('webdav'));
  }
}));
vi.mock('#lib/util/sync/active-provider-status.js', () => ({
  get activeProviderStatus() {
    return (h.status ??= writable(null));
  }
}));

import ReaderView from '../ReaderView.svelte';

let id = 0;
/** Each test its own volume: progress is kept for the whole file. */
let routed = '';
const installed = (uuid: string) => ({ [uuid]: { volume_uuid: uuid } as VolumeMetadata });
const reader = () => screen.queryAllByTestId('reader').at(-1);
const begun = () => ({
  progress: Object.keys(get(progress)).filter((uuid) => uuid.startsWith(routed)),
  checked: h.checked.mock.calls.map(([uuid]) => uuid),
  started: h.started.mock.calls.map(([uuid]) => uuid)
});

async function settle() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
    await tick();
  }
}
async function open() {
  nav.toReader('S', routed);
  const rendered = render(ReaderView);
  await settle();
  return rendered;
}
function fail(error: string) {
  h.opening.set({ uuid: routed, state: 'failed', error });
  h.opens.at(-1)!.reject(new Error(error));
  return settle();
}

beforeEach(() => {
  routed = `volume-${++id}-`;
  h.opens.length = 0;
  h.watched.length = 0;
  h.checked.mockClear();
  h.started.mockClear();
  h.signInAgain.mockClear();
  h.catalog?.set({});
  h.opening?.set(null);
  h.status?.set(null);
  h.provider?.set('webdav');
});
afterEach(cleanup);

describe('ReaderView', () => {
  it('opens an installed volume as ever', async () => {
    h.catalog ??= writable();
    h.catalog.set(installed(routed));
    await open();
    expect(h.opens).toHaveLength(0);
    expect(begun()).toEqual({ progress: [routed], checked: [routed], started: [routed] });
    expect(reader()?.dataset.opened).toBe('false');
  });

  it('starts nothing while a volume opens, then once', async () => {
    await open();
    expect(h.opens.map(({ uuid }) => uuid)).toEqual([routed]);
    expect(begun()).toEqual({ progress: [], checked: [], started: [] });
    expect(reader()).toBeUndefined();

    h.catalog.set(installed(routed));
    h.opens[0].resolve({ uuid: routed });
    await settle();
    expect(begun()).toEqual({ progress: [routed], checked: [routed], started: [routed] });
    expect(reader()?.dataset.opened).toBe('true');
    expect(h.opens).toHaveLength(1);
  });

  it.each(['before', 'after'] as const)(
    'begins only under the final uuid, when the route moves %s the open ends',
    async (order) => {
      await open();
      const final = `${routed}final`;
      const move = () => nav.toReader('S', final, { replaceState: true });
      if (order === 'before') move();
      h.opens[0].resolve({ uuid: final });
      await settle();
      if (order === 'after') move();
      await settle();
      // Asked again for the uuid it has now: that one is here.
      h.opens[1]?.resolve({ uuid: final });
      await settle();
      expect(begun()).toEqual({ progress: [final], checked: [final], started: [final] });
      expect(reader()).toBeDefined();
    }
  );

  it('opens again what turns out to be another volume by now, and nothing that was not opened', async () => {
    await open();
    expect(h.watched).toEqual([]);
    h.catalog.set({ [routed]: { volume_uuid: routed, metadata_only: true } as VolumeMetadata });
    h.opens[0].resolve({ uuid: routed });
    await settle();
    expect(h.watched.map(({ uuid, ended }) => [uuid, ended])).toEqual([[routed, false]]);
    h.watched[0].tell();
    await settle();
    expect(reader()).toBeUndefined();
    expect(h.watched[0].ended).toBe(true);
    expect(h.opens).toHaveLength(2);
    h.opens[1].resolve({ uuid: routed });
    await settle();
    expect(reader()?.dataset.opened).toBe('true');

    cleanup();
    expect(h.watched[1].ended).toBe(true);
    h.catalog.set(installed(routed));
    await open();
    expect(h.watched).toHaveLength(2);
  });

  it('leaves the screens of a volume that cannot be streamed to the reader', async () => {
    await open();
    h.opens[0].resolve('not-streamable');
    await settle();
    expect(reader()?.dataset.opened).toBe('false');
    expect(begun().progress).toEqual([routed]);
  });

  it('shows the screen of an archive before the listing, and leaves it standing when that has nothing', async () => {
    await open();
    h.opens[0].notHere();
    await settle();
    const shown = reader();
    expect(shown?.dataset.opened).toBe('false');
    h.opens[0].resolve('not-streamable');
    await settle();
    expect(reader()).toBe(shown);
    expect(begun()).toEqual({ progress: [routed], checked: [routed], started: [routed] });
    expect(h.opens).toHaveLength(1);
  });

  it('goes on from that screen when the listing has the pages, or says why it cannot', async () => {
    await open();
    h.opens[0].notHere();
    await settle();
    h.catalog.set(installed(routed));
    h.opens[0].resolve({ uuid: routed });
    await settle();
    expect(reader()?.dataset.opened).toBe('true');

    cleanup();
    h.catalog.set({});
    await open();
    h.opens[1].notHere();
    await settle();
    await fail('Cannot reach WebDAV.');
    expect(screen.getByText('Cannot reach WebDAV.')).toBeTruthy();
  });

  it('opens again when the catalog said "installed" of what had just been removed', async () => {
    h.catalog.set(installed(routed));
    await open();
    expect(h.opens).toHaveLength(0);
    h.catalog.set({ [routed]: { volume_uuid: routed, metadata_only: true } as VolumeMetadata });
    await settle();
    expect(h.opens.map(({ uuid }) => uuid)).toEqual([routed]);
    expect(reader()).toBeUndefined();
    h.opens[0].resolve('not-streamable');
    await settle();
    expect(reader()?.dataset.opened).toBe('false');
    expect(h.opens).toHaveLength(1);
  });

  it('says what it opens from, and goes back on Cancel', async () => {
    await open();
    expect(document.querySelector('.slow')?.textContent).toContain('Opening from WebDAV…');
    const { signal } = h.opens[0];
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await settle();
    expect(get(currentView)).toEqual({ type: 'series', seriesId: 'S' });
    expect(signal.aborted).toBe(true);
    expect(begun()).toEqual({ progress: [], checked: [], started: [] });
  });

  it('ends an open when the reader is left or another volume is routed', async () => {
    const { unmount } = await open();
    nav.toReader('S', `${routed}other`);
    flushSync();
    await settle();
    expect(h.opens.map(({ uuid, signal }) => [uuid, signal.aborted])).toEqual([
      [routed, true],
      [`${routed}other`, false]
    ]);
    unmount();
    expect(h.opens[1].signal.aborted).toBe(true);
    expect(begun()).toEqual({ progress: [], checked: [], started: [] });
  });

  it('shows why a volume did not open, and tries again when asked', async () => {
    await open();
    await fail('Cannot reach WebDAV.');
    expect(screen.getByText('Cannot reach WebDAV.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    expect(begun().progress).toEqual([]);

    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await settle();
    expect(h.opens).toHaveLength(2);
    expect(screen.queryByText('Cannot reach WebDAV.')).toBeNull();
    h.opens[1].resolve({ uuid: routed });
    await settle();
    expect(begun().started).toEqual([routed]);

    cleanup();
    await open();
    await fail('Cannot reach WebDAV.');
    await fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
    expect(get(currentView).type).toBe('series');
  });

  it('offers the sign-in it needs, and opens after it', async () => {
    h.status.set({ needsAttention: true });
    await open();
    await fail('Sign in to WebDAV to open this volume.');
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(h.signInAgain).toHaveBeenCalledExactlyOnceWith('webdav');
    expect(h.opens).toHaveLength(1);
    h.status.set({ needsAttention: false });
    await settle();
    expect(h.opens).toHaveLength(2);
  });

  it('asks for access to a folder, not for a sign-in: there is no account', async () => {
    h.provider.set('filesystem');
    h.status.set({ needsAttention: true });
    await open();
    await fail('Chrome needs your permission again to read the folder “Manga”.');
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Allow access' }));
    expect(h.signInAgain).toHaveBeenCalledExactlyOnceWith('filesystem');
    h.status.set({ needsAttention: false });
    await settle();
    // Shown at once now: the user has just tapped, and waits for something to happen.
    expect(document.querySelector('.slow')).toBeNull();
    expect(screen.getByText('Opening from Local Folder…')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    h.opens[1].resolve({ uuid: routed });
    await settle();
    expect(begun().started).toEqual([routed]);
  });

  it('opens again, once, when that sign-in was over before it failed', async () => {
    h.status.set({ needsAttention: true });
    await open();
    h.status.set({ needsAttention: false });
    await settle();
    await fail('Sign in to WebDAV to open this volume.');
    await settle();
    expect(h.opens).toHaveLength(2);
    h.opens[1].reject(new Error('no'));
    h.opening.set({ uuid: routed, state: 'failed', error: 'Cannot reach WebDAV.' });
    await settle();
    expect(h.opens).toHaveLength(2);
    expect(screen.getByText('Cannot reach WebDAV.')).toBeTruthy();
  });
});
