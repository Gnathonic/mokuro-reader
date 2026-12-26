import 'fake-indexeddb/auto';
import { get } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VolumeMetadata } from '#lib/types/index.js';
import type { CloudCache } from '#lib/util/sync/cloud-cache-interface.js';
import type {
  CloudFileMetadata,
  PageFolder,
  SyncProvider
} from '#lib/util/sync/provider-interface.js';

vi.mock('#lib/util/sync/unified-sync-service.js', () => ({
  unifiedSyncService: { isSyncing: { subscribe: vi.fn() }, syncProvider: vi.fn() }
}));
vi.mock('#lib/catalog/placeholders.js', async (original) => {
  const real = await original<typeof import('./placeholders')>();
  return { ...real, generatePlaceholders: vi.fn(real.generatePlaceholders) };
});

import { nav } from '#lib/util/hash-router.js';
import { isCatalogVisible } from '#lib/util/cloud-fields.js';
import { cacheManager } from '#lib/util/sync/cache-manager.js';
import {
  CACHE_MUTATION_COALESCE_MS,
  CoalescedCacheStore
} from '#lib/util/sync/coalesced-cache-store.js';
import { groupPageFolders } from '#lib/util/sync/page-folders.js';
import { providerManager } from '#lib/util/sync/provider-manager.js';
import { db } from './db';
import { currentVolumeData, forgetVolumeData, volumes, volumesWithPlaceholders } from './index';
import { generatePlaceholders } from './placeholders';
import { commitStreamOpen } from './stream-store';
import { forgetStreamScope, LAST_SCOPE_KEY } from './stream-scope';

const SCOPE = 'webdav:a';
const file = (path: string): CloudFileMetadata => ({
  provider: 'webdav',
  fileId: `/${path}`,
  path,
  modifiedTime: '2026-01-01T00:00:00Z',
  size: 10
});
const folder = (path: string): PageFolder => ({ provider: 'webdav', path, folderId: `/${path}/` });
const grouped = (...paths: string[]) => {
  const map = new Map<string, CloudFileMetadata[]>();
  for (const path of paths) {
    const series = path.split('/')[0];
    map.set(series, [...(map.get(series) ?? []), file(path)]);
  }
  return map;
};
const foldersOf = (...paths: string[]) => groupPageFolders(paths.map(folder));

let listing: CoalescedCacheStore<CloudFileMetadata[]>;
let scope = SCOPE;
let signedIn = true;
const provider = {
  type: 'webdav',
  name: 'WebDAV',
  isAuthenticated: () => signedIn,
  getStatus: () => ({ isAuthenticated: signedIn, accountScope: scope }),
  logout: async () => {
    signedIn = false;
  }
} as unknown as SyncProvider;

const stream = (path: string, account_scope = SCOPE) => ({
  account_scope,
  provider: 'webdav' as const,
  path
});
const row = (overrides: Partial<VolumeMetadata> = {}): VolumeMetadata => ({
  volume_uuid: 'row',
  series_uuid: 's',
  series_title: 'Series',
  volume_title: 'Vol 1',
  mokuro_version: '0.2.0',
  page_count: 1,
  character_count: 0,
  page_char_counts: [],
  metadata_only: true,
  ...overrides
});

let runs: Array<Record<string, VolumeMetadata> | undefined> = [];
let stop = () => {};
/** Subscribe, and wait until the rows are read; what comes after is counted. */
async function watch(rows: VolumeMetadata[] = []) {
  await db.volumes.bulkPut(rows);
  stop = volumesWithPlaceholders.subscribe((value) => runs.push(value));
  await vi.waitFor(() => expect(Object.keys(get(volumes) ?? {})).toHaveLength(rows.length));
  // The first emissions of the tables settle.
  for (let before = -1; before !== runs.length || !runs.at(-1);) {
    before = runs.length;
    await new Promise((done) => setTimeout(done, 200));
  }
  runs = [];
  vi.mocked(generatePlaceholders).mockClear();
}
const shown = () =>
  Object.values(runs.at(-1) ?? {})
    .filter(isCatalogVisible)
    .map((volume) => volume.volume_title);

beforeEach(async () => {
  localStorage.clear();
  await Promise.all(db.tables.map((table) => table.clear()));
  signedIn = true;
  scope = SCOPE;
  runs = [];
  listing = new CoalescedCacheStore();
  cacheManager.registerCache('webdav', {
    store: listing,
    listing,
    clear: () => listing.clear(),
    isLoaded: () => listing.hasListing(),
    isFetching: () => false
  } as unknown as CloudCache<CloudFileMetadata>);
  providerManager.registerProvider(provider);
  await providerManager.setCurrentProvider(provider);
});

afterEach(async () => {
  stop();
  await providerManager.logout();
});

describe('one listing is one pass over the catalog', () => {
  it('with page folders: files and folders arrive together', async () => {
    await watch();
    listing.set(grouped('Series/Vol 1.mokuro'), foldersOf('Series/Vol 1'));
    await Promise.resolve();
    expect(runs).toHaveLength(1);
    expect(generatePlaceholders).toHaveBeenCalledTimes(1);
    expect(shown()).toEqual(['Vol 1']);

    listing.set(
      grouped('Series/Vol 1.mokuro', 'Series/Vol 2.mokuro'),
      foldersOf('Series/Vol 1', 'Series/Vol 2')
    );
    await Promise.resolve();
    expect(runs).toHaveLength(2);
    expect(shown()).toEqual(['Vol 1', 'Vol 2']);
  });

  it('a change of folders only is one pass, and a listing that found the same makes no placeholders', async () => {
    await watch();
    const files = grouped('Series/Vol 1.cbz');
    listing.set(files, foldersOf('Series/Vol 1'));
    vi.mocked(generatePlaceholders).mockClear();
    runs = [];

    listing.addPageFolder(folder('Series/Vol 2'));
    await new Promise((done) => setTimeout(done, CACHE_MUTATION_COALESCE_MS + 50));
    expect(runs).toHaveLength(1);
    expect(shown()).toEqual(['Vol 1', 'Vol 2']);

    vi.mocked(generatePlaceholders).mockClear();
    listing.set(new Map(files), foldersOf('Series/Vol 1', 'Series/Vol 2'));
    expect(generatePlaceholders).not.toHaveBeenCalled();
  });

  it('without page folders: the calls and passes there always were', async () => {
    await watch([row()]);
    listing.set(grouped('Series/Vol 1.cbz', 'Series/Vol 2.cbz'));
    await Promise.resolve();
    expect(runs).toHaveLength(1);
    expect(vi.mocked(generatePlaceholders).mock.calls.map((call) => call.length)).toEqual([3]);
    providerManager.updateStatus();
    expect(runs).toHaveLength(1);
  });

  it('shows a library whose only content is page folders', async () => {
    await watch();
    listing.set(new Map(), foldersOf('Series/Vol 1'));
    expect(shown()).toEqual(['Vol 1']);
  });
});

describe('a row that streams', () => {
  it('shows with its folder, and before any listing for the account last seen', async () => {
    localStorage.setItem(LAST_SCOPE_KEY, SCOPE);
    await watch([row({ stream: stream('Series/Vol 1') })]);
    expect(isCatalogVisible(get(volumesWithPlaceholders)!.row)).toBe(true);

    listing.set(grouped('Series/Vol 1.mokuro'), foldersOf('Series/Vol 1'));
    expect(runs.at(-1)!.row).toMatchObject({
      stream: stream('Series/Vol 1'),
      cloudPageFolder: { path: 'Series/Vol 1' }
    });
  });

  it('loses a dead marker in the catalog, never in the database', async () => {
    const rows = [
      row({ stream: stream('Series/Gone') }),
      row({ volume_uuid: 'b', volume_title: 'B', stream: stream('Series/B', 'webdav:b') })
    ];
    await watch(rows);
    listing.set(grouped('Series/Vol 1.cbz'), foldersOf('Series/B'));
    const joined = runs.at(-1)!;
    // Its archive is still there: a download again, and no stream.
    expect(joined.row).toMatchObject({ cloudFileId: '/Series/Vol 1.cbz' });
    expect(joined.row).not.toHaveProperty('stream');
    // Another account's marker does not count, but this account has the folder too.
    expect(joined.b).not.toHaveProperty('stream');
    expect(joined.b.cloudPageFolder?.path).toBe('Series/B');
    expect(await db.volumes.bulkGet(['row', 'b'])).toEqual(rows);
  });

  it('of a Local Folder shows as soon as the app knows which folder that is, permission or not', async () => {
    await providerManager.logout();
    localStorage.setItem('active_cloud_provider', 'filesystem');
    localStorage.setItem(LAST_SCOPE_KEY, 'filesystem:B');
    let id: string | null = null;
    providerManager.registerProvider({
      ...provider,
      type: 'filesystem',
      isAuthenticated: () => false,
      getStatus: () => ({ hasStoredCredentials: true, needsAttention: true }),
      libraryId: () => id
    } as unknown as SyncProvider);
    const of = (name: string) =>
      row({
        volume_uuid: name,
        volume_title: name,
        stream: { ...stream(`Series/${name}`, `filesystem:${name}`), provider: 'filesystem' }
      });
    await watch([of('A'), of('B')]);
    id = 'A';
    providerManager.updateStatus();
    await vi.waitFor(() => expect(shown()).toEqual(['A']));
  });

  it('is not shown any more once its account signed out', async () => {
    localStorage.setItem(LAST_SCOPE_KEY, SCOPE);
    await watch([row({ stream: stream('Series/Vol 1') })]);
    providerManager.updateStatus();
    expect(runs).toEqual([]);
    expect(isCatalogVisible(get(volumesWithPlaceholders)!.row)).toBe(true);
    // No listing changes with it.
    signedIn = false;
    forgetStreamScope();
    providerManager.updateStatus();
    expect(shown()).toEqual([]);
  });
});

describe('the pages of a streamed volume', () => {
  const open = (ocr: boolean) =>
    commitStreamOpen({
      scope: SCOPE,
      folder: folder('Series/Vol 1'),
      listedAt: 1,
      pages: [
        { id: '1', name: '1.jpg', size: 1, width: 7, height: 9 },
        { id: '2', name: 'b/2.jpg', size: 1 }
      ],
      volume: {
        volume_uuid: 'v',
        volume_title: 'Vol 1',
        series_uuid: 's',
        series_title: 'Series',
        mokuro_version: ocr ? '0.2.0' : '',
        page_count: 2,
        character_count: 0,
        page_char_counts: [0, 0]
      },
      ocr: ocr
        ? [{ version: '0.2.0', img_path: 'x.jpg', img_width: 1, img_height: 2, blocks: [] }]
        : null
    });
  const read = async () => {
    forgetVolumeData('v');
    nav.toReader('Series', 'v');
    let latest: unknown;
    const end = currentVolumeData.subscribe((value) => (latest = value));
    stop = end;
    return async () => {
      await vi.waitFor(() => expect(latest).toBeDefined());
      return latest;
    };
  };

  it('are those of the text, without files', async () => {
    listing.set(new Map(), foldersOf('Series/Vol 1'));
    await open(true);
    expect(await (await read())()).toEqual({
      volume_uuid: 'v',
      pages: [{ version: '0.2.0', img_path: 'x.jpg', img_width: 1, img_height: 2, blocks: [] }]
    });
  });

  it('are the listed ones when there is no text', async () => {
    listing.set(new Map(), foldersOf('Series/Vol 1'));
    await open(false);
    expect(await (await read())()).toEqual({
      volume_uuid: 'v',
      pages: [
        { version: '', img_path: '1.jpg', img_width: 7, img_height: 9, blocks: [] },
        { version: '', img_path: 'b/2.jpg', img_width: 0, img_height: 0, blocks: [] }
      ]
    });
  });
});
