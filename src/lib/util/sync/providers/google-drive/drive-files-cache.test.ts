import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./api-client', () => ({
  driveApiClient: {
    listFiles: vi.fn(),
    getFileMetadata: vi.fn(async () => ({ id: 'MY_DRIVE' })),
    getStartPageToken: vi.fn(async () => 'start-token')
  },
  escapeNameForDriveQuery: vi.fn((name: string) => name),
  isDriveAuthFailure: (error: unknown) => (error as { kind?: unknown })?.kind === 'auth'
}));

vi.mock('../../folder-deduplicator', async (importOriginal) => ({
  // The real compareByAge: the root choice must order exactly as dedup keeps.
  ...(await importOriginal<typeof import('../../folder-deduplicator')>()),
  folderDeduplicator: {
    deduplicateAll: vi.fn().mockResolvedValue({ groupsMerged: 0 })
  }
}));

vi.mock('./google-drive-provider', () => ({
  googleDriveProvider: {
    type: 'google-drive',
    isAuthenticated: vi.fn(() => false),
    getFolderOperations: vi.fn(() => ({})),
    adoptListedReaderFolder: vi.fn(),
    // No marker in the library unless a test serves one.
    readControlFile: vi.fn(async () => null)
  }
}));

import { driveApiClient, escapeNameForDriveQuery } from './api-client';
import { folderDeduplicator } from '../../folder-deduplicator';
import { googleDriveProvider } from './google-drive-provider';
import { driveFilesCache } from './drive-files-cache';
import { CACHE_MUTATION_COALESCE_MS } from '../../coalesced-cache-store';
import {
  COLD_START_GRACE_S,
  resetCloudBunkoMarkersForTest
} from '#lib/catalog/cloud-bunko-marker.js';
import { servedMarker } from '#lib/catalog/__fixtures__/bunko-marker.js';

describe('driveFilesCache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    driveFilesCache.clear();
  });

  it('caches Drive sidecar files needed for downloads', async () => {
    (driveApiClient.listFiles as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: 'folder-1',
        name: 'Series',
        mimeType: 'application/vnd.google-apps.folder'
      },
      {
        id: 'cbz-1',
        name: 'Volume 1.cbz',
        mimeType: 'application/x-cbz',
        parents: ['folder-1'],
        modifiedTime: '2026-03-09T00:00:00.000Z',
        size: '100'
      },
      {
        id: 'mokuro-1',
        name: 'Volume 1.mokuro',
        mimeType: 'application/json',
        parents: ['folder-1'],
        modifiedTime: '2026-03-09T00:00:00.000Z',
        size: '20'
      },
      {
        id: 'mokurogz-1',
        name: 'Volume 1.mokuro.gz',
        mimeType: 'application/gzip',
        parents: ['folder-1'],
        modifiedTime: '2026-03-09T00:00:00.000Z',
        size: '10'
      },
      {
        id: 'webp-1',
        name: 'Volume 1.webp',
        mimeType: 'image/webp',
        parents: ['folder-1'],
        modifiedTime: '2026-03-09T00:00:00.000Z',
        size: '5'
      }
    ]);

    await driveFilesCache.fetch();

    expect(
      driveFilesCache
        .getAllFiles()
        .map((file) => file.path)
        .sort()
    ).toEqual([
      'Series/Volume 1.cbz',
      'Series/Volume 1.mokuro',
      'Series/Volume 1.mokuro.gz',
      'Series/Volume 1.webp'
    ]);
  });

  it('names the listed ids of every folder spelled like a series, from its files alone', async () => {
    const FOLDER = 'application/vnd.google-apps.folder';
    const file = (id: string, name: string, parent: string) => ({
      id,
      name,
      mimeType: 'application/octet-stream',
      parents: [parent],
      modifiedTime: '2026-03-09T00:00:00.000Z',
      size: '1'
    });
    (driveApiClient.listFiles as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'root', name: 'mokuro-reader', mimeType: FOLDER, parents: ['MY_DRIVE'] },
      { id: 'saga-1', name: 'Example Saga', mimeType: FOLDER, parents: ['root'] },
      { id: 'saga-2', name: 'example saga', mimeType: FOLDER, parents: ['root'] },
      { id: 'other', name: 'Other Saga', mimeType: FOLDER, parents: ['root'] },
      { id: 'hist', name: 'history', mimeType: FOLDER, parents: ['root'] },
      { id: 'dev', name: 'device-1', mimeType: FOLDER, parents: ['hist'] },
      file('a', 'Vol 1.cbz', 'saga-1'),
      file('b', 'Vol 2.cbz', 'saga-1'),
      file('c', 'Vol 1.mokuro', 'saga-2'),
      file('d', 'Vol 1.cbz', 'other'),
      file('e', 'volume-data.json', 'root')
    ]);

    await driveFilesCache.fetch();

    expect(driveFilesCache.getListedSeriesFolderIds('EXAMPLE SAGA')).toEqual(['saga-1', 'saga-2']);
    expect(driveFilesCache.getListedSeriesFolderIds('Other Saga')).toEqual(['other']);
    // A folder with no listed file, and a root config's bare key, name no folder.
    expect(driveFilesCache.getListedSeriesFolderIds('Missing')).toEqual([]);
    expect(driveFilesCache.getListedSeriesFolderIds('volume-data.json')).toEqual([]);
  });
});

/**
 * The cache — NOT `GoogleDriveProvider.listCloudVolumes()` — is Drive's real
 * sync path (`cacheManager.registerCache('google-drive', driveFilesCache)`), so
 * the root-config classification has to be right HERE.
 *
 * Root config files are keyed by BASENAME, and `get()/has()` resolve a key from
 * `path.split('/')[0]`. A `<Series>/catalog.json` cached at the bare name would
 * therefore shadow the real root catalog and readers would fetch the wrong file.
 */
describe('driveFilesCache root config classification', () => {
  const FOLDER_MIME = 'application/vnd.google-apps.folder';

  beforeEach(() => {
    (driveApiClient.listFiles as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'reader-root', name: 'mokuro-reader', mimeType: FOLDER_MIME },
      { id: 'series-1', name: 'Dr Stone', mimeType: FOLDER_MIME, parents: ['reader-root'] },
      {
        id: 'root-catalog',
        name: 'catalog.json',
        mimeType: 'application/json',
        parents: ['reader-root'],
        modifiedTime: '2026-08-23T00:00:00.000Z',
        size: '30'
      },
      {
        id: 'nested-catalog',
        name: 'catalog.json',
        mimeType: 'application/json',
        parents: ['series-1'],
        modifiedTime: '2026-08-23T00:00:00.000Z',
        size: '40'
      },
      {
        id: 'root-progress',
        name: 'volume-data.json',
        mimeType: 'application/json',
        parents: ['reader-root'],
        modifiedTime: '2026-08-23T00:00:00.000Z',
        size: '50'
      }
    ]);
  });

  it('caches the ROOT catalog.json at its bare name', async () => {
    await driveFilesCache.fetch();

    expect(driveFilesCache.getAll('catalog.json').map((f) => f.fileId)).toEqual(['root-catalog']);
  });

  it('never lets a NESTED catalog.json shadow the root one', async () => {
    await driveFilesCache.fetch();

    // Grouped under its series, addressable by its full path — never at the root key.
    expect(driveFilesCache.get('Dr Stone/catalog.json')?.fileId).toBe('nested-catalog');
    expect(driveFilesCache.getAllFiles().filter((f) => f.path === 'catalog.json')).toHaveLength(1);
  });

  it('still caches volume-data.json for the progress sync path', async () => {
    await driveFilesCache.fetch();

    expect(driveFilesCache.getVolumeDataFileId()).toBe('root-progress');
  });
});

/**
 * `<Series>/series.json` is a sidecar of the SERIES FOLDER. Drive's cache is the
 * only listing that hand-rolled its sidecar test, so the file was invisible here
 * while every other provider listed it through the shared allowlist — the whole
 * series-index read/refresh path was dead against Drive.
 */
describe('driveFilesCache series.json sidecar', () => {
  const FOLDER_MIME = 'application/vnd.google-apps.folder';

  function listing(files: Array<Record<string, unknown>>) {
    (driveApiClient.listFiles as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'reader-root', name: 'mokuro-reader', mimeType: FOLDER_MIME },
      { id: 'series-1', name: 'Dr Stone', mimeType: FOLDER_MIME, parents: ['reader-root'] },
      ...files
    ]);
  }

  it('caches <Series>/series.json under its series folder', async () => {
    listing([
      {
        id: 'series-file-1',
        name: 'series.json',
        mimeType: 'application/json',
        parents: ['series-1'],
        modifiedTime: '2026-08-23T00:00:00.000Z',
        size: '60'
      }
    ]);

    await driveFilesCache.fetch();

    expect(driveFilesCache.get('Dr Stone/series.json')?.fileId).toBe('series-file-1');
    expect(driveFilesCache.getBySeries('Dr Stone').map((f) => f.path)).toEqual([
      'Dr Stone/series.json'
    ]);
  });

  it('still ignores a .json that merely ENDS with series.json', async () => {
    listing([
      {
        id: 'not-ours',
        name: 'my-series.json',
        mimeType: 'application/json',
        parents: ['series-1'],
        modifiedTime: '2026-08-23T00:00:00.000Z',
        size: '60'
      }
    ]);

    await driveFilesCache.fetch();

    expect(driveFilesCache.getAllFiles()).toEqual([]);
  });
});

/**
 * A whole-account fetch takes a snapshot when it starts paging and publishes
 * it much later — thirteen `files.list` round trips on a 12,500-file library.
 * What happens to everything that changed in between is not a detail: the app
 * records its OWN uploads here (`uploadFile` → `cache.add`) so a just-written
 * `<Series>/series.json` is visible before the next listing, and erasing those
 * records does not merely lose information, it feeds a loop — the reconcile
 * pass reads the cache, sees archives with no `series.json`, schedules the
 * write again, the write uploads and re-adds, the next fetch erases it again.
 */
describe('driveFilesCache fetch/mutation interleaving', () => {
  const FOLDER_MIME = 'application/vnd.google-apps.folder';

  beforeEach(() => {
    vi.clearAllMocks();
    driveFilesCache.clear();
  });

  /** The listing as it stood when this fetch started paging — no series.json. */
  const LISTING_WITHOUT_SIDECAR = [
    { id: 'reader-root', name: 'mokuro-reader', mimeType: FOLDER_MIME },
    { id: 'series-1', name: 'Dr Stone', mimeType: FOLDER_MIME, parents: ['reader-root'] },
    {
      id: 'cbz-1',
      name: 'Volume 1.cbz',
      mimeType: 'application/x-cbz',
      parents: ['series-1'],
      modifiedTime: '2026-08-25T00:00:00.000Z',
      size: '100'
    }
  ];

  /**
   * A fetch whose paging is still in flight, so a test can mutate the cache
   * at exactly the moment the real hazard occurs.
   */
  function pendingFetch(): { finish: (files: unknown[]) => void; done: Promise<void> } {
    let release!: (files: unknown[]) => void;
    const paged = new Promise<unknown[]>((resolve) => {
      release = resolve;
    });
    (driveApiClient.listFiles as unknown as ReturnType<typeof vi.fn>).mockReturnValue(paged);
    const done = driveFilesCache.fetch();
    return { finish: release, done };
  }

  it('keeps an upload that landed while the fetch was paging', async () => {
    const { finish, done } = pendingFetch();

    // The write this app made itself, mid-fetch — the exact thing
    // `uploadFile` records so the reconcile pass can see it.
    driveFilesCache.add('Dr Stone/series.json', {
      provider: 'google-drive',
      fileId: 'series-file-1',
      name: 'series.json',
      path: 'Dr Stone/series.json',
      modifiedTime: '2026-08-25T01:00:00.000Z',
      modifiedTimeProvisional: false,
      size: 60
    });

    finish(LISTING_WITHOUT_SIDECAR);
    await done;

    expect(driveFilesCache.get('Dr Stone/series.json')?.fileId).toBe('series-file-1');
    // ...and the listing's own files are still there: the replay adds, it does
    // not replace.
    expect(driveFilesCache.get('Dr Stone/Volume 1.cbz')?.fileId).toBe('cbz-1');
  });

  it('TYPE PIN: add() requires modifiedTimeProvisional to be stated, not omitted', () => {
    // `CloudCache['add']`'s metadata parameter is `CacheAddMetadata<T>` —
    // `T` with `modifiedTimeProvisional` promoted from optional to required
    // — specifically so a call site cannot silently default to
    // "server-truth" by leaving it out. This omits it on purpose: if a
    // future change ever loosens `add()`'s signature back to accepting the
    // plain (optional-flag) metadata type, this line stops producing a type
    // error and the unused `@ts-expect-error` directive itself becomes a
    // compile error (TS2578) under `npm run check` — the loosening cannot
    // land silently.
    // @ts-expect-error modifiedTimeProvisional omitted — see comment above
    driveFilesCache.add('Dr Stone/series.json', {
      provider: 'google-drive',
      fileId: 'series-file-1',
      name: 'series.json',
      path: 'Dr Stone/series.json',
      modifiedTime: '2026-08-25T01:00:00.000Z',
      size: 60
    });
  });

  it('discards a listing whose account was cleared mid-fetch', async () => {
    const { finish, done } = pendingFetch();

    // Logout / provider switch, both of which go through `clear()`.
    driveFilesCache.clear();

    finish(LISTING_WITHOUT_SIDECAR);
    await done;

    expect(driveFilesCache.getAllFiles()).toEqual([]);
  });

  it('publishes the SAME map identity when the listing has not changed', async () => {
    (driveApiClient.listFiles as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
      LISTING_WITHOUT_SIDECAR
    );

    await driveFilesCache.fetch();
    let first: unknown;
    driveFilesCache.store.subscribe((value) => {
      first = value;
    })();

    await driveFilesCache.fetch();
    let second: unknown;
    driveFilesCache.store.subscribe((value) => {
      second = value;
    })();

    // Identity IS the signal `catalog/index.ts` re-mints every placeholder on.
    expect(second).toBe(first);
  });

  it('publishes a NEW map identity when the listing really moved', async () => {
    (driveApiClient.listFiles as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
      LISTING_WITHOUT_SIDECAR
    );
    await driveFilesCache.fetch();
    let first: unknown;
    driveFilesCache.store.subscribe((value) => {
      first = value;
    })();

    (driveApiClient.listFiles as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      ...LISTING_WITHOUT_SIDECAR,
      {
        id: 'cbz-2',
        name: 'Volume 2.cbz',
        mimeType: 'application/x-cbz',
        parents: ['series-1'],
        modifiedTime: '2026-08-25T00:00:00.000Z',
        size: '200'
      }
    ]);
    await driveFilesCache.fetch();
    let second: unknown;
    driveFilesCache.store.subscribe((value) => {
      second = value;
    })();

    expect(second).not.toBe(first);
    expect(driveFilesCache.get('Dr Stone/Volume 2.cbz')?.fileId).toBe('cbz-2');
  });
});

/**
 * The state/emission split, at Drive's own cache — the one with the
 * mutation-replay machinery and the `sameCacheMap` identity skip, both of
 * which the coalescing has to coexist with. (The primitive itself is pinned
 * in `coalesced-cache-store.test.ts`; the cross-provider path in
 * `cache-emission-coalescing.test.ts`.)
 */
describe('driveFilesCache emission coalescing', () => {
  const FOLDER_MIME = 'application/vnd.google-apps.folder';

  const LISTING_WITHOUT_SIDECAR = [
    { id: 'reader-root', name: 'mokuro-reader', mimeType: FOLDER_MIME },
    { id: 'series-1', name: 'Dr Stone', mimeType: FOLDER_MIME, parents: ['reader-root'] },
    {
      id: 'cbz-1',
      name: 'Volume 1.cbz',
      mimeType: 'application/x-cbz',
      parents: ['series-1'],
      modifiedTime: '2026-08-25T00:00:00.000Z',
      size: '100'
    }
  ];

  /**
   * The same account WITH the sidecar this suite's `add()` writes — built so
   * the listing's entry tokenizes identically to the added one (`fileToken`
   * compares fileId, path, name, mtime, size, description, parentId), which
   * is exactly what a listing that has caught up with our own upload looks
   * like.
   */
  const LISTING_WITH_SIDECAR = [
    ...LISTING_WITHOUT_SIDECAR,
    {
      id: 'series-file-1',
      name: 'series.json',
      mimeType: 'application/json',
      parents: ['series-1'],
      modifiedTime: '2026-08-25T01:00:00.000Z',
      size: '60'
    }
  ];

  const SIDECAR_ADD = {
    provider: 'google-drive',
    fileId: 'series-file-1',
    name: 'series.json',
    path: 'Dr Stone/series.json',
    modifiedTime: '2026-08-25T01:00:00.000Z',
    modifiedTimeProvisional: false,
    size: 60,
    parentId: 'series-1'
  } as const;

  let seen: unknown[];
  let unsubscribe: () => void;

  function watchStore(): void {
    seen = [];
    unsubscribe = driveFilesCache.store.subscribe((map) => {
      seen.push(map);
    });
    seen.length = 0; // drop the subscribe-time replay
  }

  function pendingFetch(): { finish: (files: unknown[]) => void; done: Promise<void> } {
    let release!: (files: unknown[]) => void;
    const paged = new Promise<unknown[]>((resolve) => {
      release = resolve;
    });
    (driveApiClient.listFiles as unknown as ReturnType<typeof vi.fn>).mockReturnValue(paged);
    const done = driveFilesCache.fetch();
    return { finish: release, done };
  }

  function pathsIn(map: unknown): string[] {
    return [...(map as Map<string, { path: string }[]>).values()]
      .flat()
      .map((file) => file.path)
      .sort();
  }

  beforeEach(() => {
    vi.clearAllMocks();
    driveFilesCache.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    unsubscribe?.();
    vi.useRealTimers();
  });

  it('shows an add() to the synchronous readers IMMEDIATELY while the store emission is pending', () => {
    watchStore();

    driveFilesCache.add('Dr Stone/series.json', SIDECAR_ADD);

    // The reads the backfill drain and reconcile re-derive from at upload
    // time — un-lagged, or a just-uploaded sidecar would be re-uploaded.
    expect(driveFilesCache.get('Dr Stone/series.json')?.fileId).toBe('series-file-1');
    expect(driveFilesCache.getBySeries('Dr Stone').map((f) => f.path)).toEqual([
      'Dr Stone/series.json'
    ]);
    expect(driveFilesCache.has('Dr Stone/series.json')).toBe(true);

    // ...while the emission is GENUINELY still pending: without this line
    // the reads above would also pass under publish-per-add and pin nothing.
    expect(seen).toHaveLength(0);

    vi.advanceTimersByTime(CACHE_MUTATION_COALESCE_MS);
    expect(seen).toHaveLength(1);
    expect(pathsIn(seen[0])).toEqual(['Dr Stone/series.json']);
  });

  it('publishes a burst of adds ONCE, not once per file', () => {
    watchStore();

    for (let vol = 1; vol <= 5; vol++) {
      driveFilesCache.add(`Dr Stone/Volume ${vol}.mokuro`, {
        ...SIDECAR_ADD,
        fileId: `mokuro-${vol}`,
        name: `Volume ${vol}.mokuro`,
        path: `Dr Stone/Volume ${vol}.mokuro`
      });
    }

    expect(seen).toHaveLength(0);
    vi.advanceTimersByTime(CACHE_MUTATION_COALESCE_MS);

    expect(seen).toHaveLength(1);
    expect(pathsIn(seen[0])).toHaveLength(5);

    vi.advanceTimersByTime(10 * CACHE_MUTATION_COALESCE_MS);
    expect(seen).toHaveLength(1);
  });

  it('a coalesced add pending when a fetch installs a CHANGED listing is superseded — replayed into the install, never fired after it', async () => {
    const { finish, done } = pendingFetch();
    watchStore();

    // Mid-fetch upload: recorded for replay AND riding the coalescing timer.
    driveFilesCache.add('Dr Stone/series.json', SIDECAR_ADD);
    expect(seen).toHaveLength(0);

    finish(LISTING_WITHOUT_SIDECAR);
    await done;

    // ONE emission: the atomic swap, already carrying the replayed add.
    expect(seen).toHaveLength(1);
    expect(pathsIn(seen[0])).toEqual(['Dr Stone/Volume 1.cbz', 'Dr Stone/series.json']);

    // The pre-fetch timer is dead — nothing fires later to spend another Map
    // identity (or worse, publish the pre-fetch state) on top of the install.
    vi.advanceTimersByTime(10 * CACHE_MUTATION_COALESCE_MS);
    expect(seen).toHaveLength(1);
  });

  it('the sameCacheMap skip still delivers a pending add AT fetch completion (flush), preserving identity when nothing is pending', async () => {
    // Seed: the account as fetched once already.
    (driveApiClient.listFiles as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
      LISTING_WITHOUT_SIDECAR
    );
    await driveFilesCache.fetch();

    watchStore();

    // Second fetch in flight; our own upload lands mid-page.
    const { finish, done } = pendingFetch();
    driveFilesCache.add('Dr Stone/series.json', SIDECAR_ADD);
    expect(seen).toHaveLength(0);

    // The listing comes back already CONTAINING that upload — content-equal
    // to the state, so the identity-preserving skip refuses the set()...
    finish(LISTING_WITH_SIDECAR);
    await done;

    // ...but the pending add is flushed AT completion, not left to the
    // timer: consumers treat "the fetch resolved" as "the listing is
    // visible". No timer advance before this assertion, deliberately.
    expect(seen).toHaveLength(1);
    expect(pathsIn(seen[0])).toEqual(['Dr Stone/Volume 1.cbz', 'Dr Stone/series.json']);

    // And quiet afterwards: the flush consumed the pending emission.
    vi.advanceTimersByTime(10 * CACHE_MUTATION_COALESCE_MS);
    expect(seen).toHaveLength(1);
  });
});

/**
 * `runDeduplication` re-enters `fetchAllFiles` whenever a merge happened. That
 * is fine while dedup converges, and an unbounded whole-account refetch engine
 * when duplicate folders keep being created between passes. (MEGA's pass is
 * bounded the same way in mega-cache.)
 */
describe('driveFilesCache dedup refetch', () => {
  it('stops re-entering the fetch once the merge count refuses to settle', async () => {
    driveFilesCache.clear();
    const listFiles = driveApiClient.listFiles as unknown as ReturnType<typeof vi.fn>;
    listFiles.mockReset();
    let fetches = 0;
    listFiles.mockImplementation(async () => {
      fetches += 1;
      // Duplicate folders with the same `(parentId, name)` so the in-memory
      // duplicate check triggers `runDeduplication()`.
      return [
        {
          id: `dup-a-${fetches}`,
          name: 'One Piece',
          mimeType: 'application/vnd.google-apps.folder',
          parents: ['root']
        },
        {
          id: `dup-b-${fetches}`,
          name: 'One Piece',
          mimeType: 'application/vnd.google-apps.folder',
          parents: ['root']
        }
      ];
    });
    (googleDriveProvider.isAuthenticated as unknown as ReturnType<typeof vi.fn>).mockReturnValue(
      true
    );
    // Every pass reports a merge, exactly as an account whose duplicates are
    // recreated as fast as they are merged would — until a HARD CEILING well
    // above the bound lets the chain terminate. Without that ceiling an
    // unbounded chain does not fail this test, it hangs the whole suite
    // forever, which is a worse way to learn the same thing.
    const RUNAWAY_CEILING = 10;
    (folderDeduplicator.deduplicateAll as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async () => ({
        groupsMerged: fetches > RUNAWAY_CEILING ? 0 : 1,
        foldersDeleted: 1,
        itemsMoved: 1
      })
    );

    await driveFilesCache.fetch();
    // Drain the fire-and-forget dedup chain (dynamic imports + microtasks).
    for (let round = 0; round < RUNAWAY_CEILING + 5; round++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    // 1 initial + at most MAX_DEDUP_REFETCHES re-entries. Unbounded before —
    // this ran to the ceiling instead.
    expect(fetches).toBeLessThanOrEqual(3);
    // ...and the chain really did engage: a bound that never fired would
    // prove nothing.
    expect(fetches).toBeGreaterThan(1);
  });
});

/**
 * A cloud-direct Bunko holding the lease with `dedup: true` merges duplicate
 * folders itself (with the same keep-newer rule); a second merger racing it
 * on the same folders would only fight over the moves. The reader steps
 * aside while that holder is FRESH, and takes over again once it is not.
 */
describe('driveFilesCache dedup under a cloud-direct Bunko', () => {
  const marker = servedMarker(Date.parse('2026-10-29T12:00:00.000Z'));
  /** Bunko's clock at its last heartbeat: a cold read then sees a fresh holder. */
  const heartbeat = Date.parse(marker.heartbeat_at);
  let now = heartbeat;
  const readControlFile = googleDriveProvider.readControlFile as unknown as ReturnType<
    typeof vi.fn
  >;
  const deduplicateAll = folderDeduplicator.deduplicateAll as unknown as ReturnType<typeof vi.fn>;

  function serve(body: unknown) {
    readControlFile.mockResolvedValue({
      etag: 'm1',
      nodes: [{ id: 'marker', etag: 'm1', blob: new Blob([JSON.stringify(body)]) }]
    });
  }

  async function fetchAndSettle() {
    await driveFilesCache.fetch();
    // Drain the fire-and-forget dedup chain (dynamic imports + microtasks).
    for (let round = 0; round < 10; round++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  beforeEach(() => {
    localStorage.clear();
    now = heartbeat;
    resetCloudBunkoMarkersForTest(() => now);
    driveFilesCache.clear();
    // Seed a duplicate folder pair so the fast-path sees duplicates and enters
    // `runDeduplication()`, letting these tests exercise the Bunko lease gate.
    vi.mocked(driveApiClient.listFiles)
      .mockReset()
      .mockResolvedValue([
        {
          id: 'root',
          name: 'mokuro-reader',
          mimeType: 'application/vnd.google-apps.folder',
          parents: ['MY_DRIVE']
        },
        {
          id: 'dup-1',
          name: 'DupSeries',
          mimeType: 'application/vnd.google-apps.folder',
          parents: ['root']
        },
        {
          id: 'dup-2',
          name: 'DupSeries',
          mimeType: 'application/vnd.google-apps.folder',
          parents: ['root']
        }
      ] as never);
    vi.mocked(googleDriveProvider.isAuthenticated).mockReturnValue(true);
    deduplicateAll.mockReset().mockResolvedValue({ groupsMerged: 0 });
    readControlFile.mockReset().mockResolvedValue(null);
  });

  afterEach(() => {
    vi.mocked(googleDriveProvider.isAuthenticated).mockReturnValue(false);
    readControlFile.mockReset().mockResolvedValue(null);
    resetCloudBunkoMarkersForTest();
    localStorage.clear();
  });

  it("skips its own dedup while Bunko's fresh lease holder merges duplicates", async () => {
    expect(marker.dedup).toBe(true);
    serve(marker);

    await fetchAndSettle();

    expect(readControlFile).toHaveBeenCalled();
    expect(deduplicateAll).not.toHaveBeenCalled();
  });

  it('runs its own dedup when the holder does not merge duplicates', async () => {
    serve({ ...marker, dedup: false });

    await fetchAndSettle();

    expect(deduplicateAll).toHaveBeenCalledTimes(1);
  });

  it('runs its own dedup again once the holder went stale', async () => {
    serve(marker);
    await fetchAndSettle();
    expect(deduplicateAll).not.toHaveBeenCalled();

    // The marker never moved again. Read cold (no change seen), it is stale
    // once ttl + the cold-start grace has passed since its own heartbeat.
    const staleAt = heartbeat + (marker.ttl_s + COLD_START_GRACE_S) * 1000;
    now = staleAt - 1000;
    await fetchAndSettle();
    expect(deduplicateAll).not.toHaveBeenCalled();

    now = staleAt;
    await fetchAndSettle();

    expect(deduplicateAll).toHaveBeenCalledTimes(1);
  });

  it("writes under the listing's root once Bunko has merged away the one it pinned", async () => {
    // A missed lookup minted a second root and the provider pinned it; Bunko
    // merged it into the older one and trashed it, so the next listing shows
    // only the older. Skipping dedup also skips the merge's root confirmation,
    // so the listing itself must re-point the write root.
    serve(marker);
    vi.mocked(driveApiClient.listFiles).mockResolvedValue([
      {
        id: 'older-root',
        name: 'mokuro-reader',
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['MY_DRIVE'],
        createdTime: '2026-01-01T00:00:00.000Z'
      }
    ] as never);
    const adopt = vi.mocked(googleDriveProvider.adoptListedReaderFolder);
    adopt.mockClear();

    await fetchAndSettle();

    expect(deduplicateAll).not.toHaveBeenCalled();
    expect(adopt).toHaveBeenCalledWith('older-root');
  });

  it('runs its own dedup when there is no marker at all', async () => {
    await fetchAndSettle();

    expect(deduplicateAll).toHaveBeenCalledTimes(1);
  });
});

describe('add() for ROOT config files', () => {
  // This branch was missing entirely: `add()` only handled paths with a slash,
  // so every targeted post-upload add for a root file was a silent no-op on
  // Drive. A first-ever upload stayed invisible to get()/getAll() until the
  // next full account listing, and every sync in between re-uploaded identical
  // bytes because the cloud read as absent.
  it.each(['goals.json', 'volume-data.json', 'profiles.json'])(
    'makes a freshly uploaded %s visible without a listing',
    (name) => {
      driveFilesCache.clear();
      const cache = driveFilesCache;

      cache.add(name, {
        provider: 'google-drive',
        fileId: `${name}-1`,
        name,
        path: name,
        modifiedTime: '2026-08-30T00:00:00.000Z',
        size: 12
      } as never);

      expect(cache.get(name)?.fileId).toBe(`${name}-1`);
      expect(cache.getAll(name).map((f) => f.fileId)).toEqual([`${name}-1`]);
    }
  );

  it('still groups a path with a folder under its series', () => {
    driveFilesCache.clear();
    const cache = driveFilesCache;

    cache.add('Berserk/Vol 1.cbz', {
      provider: 'google-drive',
      fileId: 'cbz-1',
      name: 'Vol 1.cbz',
      path: 'Berserk/Vol 1.cbz',
      modifiedTime: '2026-08-30T00:00:00.000Z',
      size: 12
    } as never);

    expect(cache.get('Berserk/Vol 1.cbz')?.fileId).toBe('cbz-1');
    expect(cache.get('Vol 1.cbz')).toBeNull();
  });
});

/**
 * Which `mokuro-reader` folder is the write root when there are several: one
 * directly in My Drive first, then the oldest, then the smaller id — the same
 * folder FolderDeduplicator keeps, and the same order MEGA and bunko use. The
 * LAST one listed (the old rule) depends on Drive's paging order.
 */
describe('driveFilesCache reader folder choice', () => {
  const FOLDER_MIME = 'application/vnd.google-apps.folder';
  const roots = {
    nestedOlder: {
      id: 'nested-older',
      name: 'mokuro-reader',
      mimeType: FOLDER_MIME,
      parents: ['backup'],
      createdTime: '2026-01-01T00:00:00.000Z'
    },
    topNewer: {
      id: 'top-newer',
      name: 'mokuro-reader',
      mimeType: FOLDER_MIME,
      parents: ['MY_DRIVE'],
      createdTime: '2026-03-01T00:00:00.000Z'
    },
    topOldest: {
      id: 'top-oldest',
      name: 'mokuro-reader',
      mimeType: FOLDER_MIME,
      parents: ['MY_DRIVE'],
      createdTime: '2026-02-01T00:00:00.000Z'
    }
  };
  const TOP_LEVEL_QUERY =
    "'root' in parents and name='mokuro-reader' and mimeType='application/vnd.google-apps.folder' and trashed=false";
  type Fixture = (typeof roots)[keyof typeof roots];
  // The account listing answers everything; the 'root' in parents query
  // answers the folders directly in My Drive, as Drive would.
  const listing = (items: Fixture[]) =>
    vi
      .mocked(driveApiClient.listFiles)
      .mockImplementation(async (query: string) =>
        query === TOP_LEVEL_QUERY
          ? items.filter((item) => item.parents?.[0] === 'MY_DRIVE')
          : (items as never)
      );
  const topLevelQueries = () =>
    vi.mocked(driveApiClient.listFiles).mock.calls.filter(([query]) => query === TOP_LEVEL_QUERY);

  beforeEach(() => {
    vi.clearAllMocks();
    driveFilesCache.clear();
    // Under the app's drive.file scope, files.get('root') is a 404: the
    // choice must not depend on it.
    vi.mocked(driveApiClient.getFileMetadata).mockRejectedValue(
      Object.assign(new Error('File not found: root.'), { status: 404 })
    );
    // No dedup pass (and so no refetch) behind these fetches.
    vi.mocked(googleDriveProvider.isAuthenticated).mockReturnValue(false);
  });

  it('is the oldest top-level folder, whatever the listing order', async () => {
    const { nestedOlder, topNewer, topOldest } = roots;
    for (const order of [
      [nestedOlder, topNewer, topOldest],
      [topOldest, topNewer, nestedOlder],
      [topNewer, nestedOlder, topOldest]
    ]) {
      driveFilesCache.clear();
      listing(order);
      await driveFilesCache.fetch();
      expect(await driveFilesCache.getReaderFolderId()).toBe('top-oldest');
    }
    expect(driveApiClient.getFileMetadata).not.toHaveBeenCalled();
  });

  it('finds My Drive by query once per session, and only when there is a choice', async () => {
    listing([roots.topOldest]);
    await driveFilesCache.fetch();
    expect(topLevelQueries()).toHaveLength(0);

    listing([roots.nestedOlder, roots.topOldest]);
    await driveFilesCache.fetch();
    await driveFilesCache.fetch();
    // The second fetch knows My Drive's id from the first answer's parents.
    expect(topLevelQueries()).toHaveLength(1);
    expect(await driveFilesCache.getReaderFolderId()).toBe('top-oldest');
  });

  it("asks again while no top-level root has told it My Drive's id", async () => {
    listing([
      roots.nestedOlder,
      { ...roots.nestedOlder, id: 'nested-newer', createdTime: roots.topNewer.createdTime }
    ]);
    await driveFilesCache.fetch();
    expect(await driveFilesCache.getReaderFolderId()).toBe('nested-older');

    listing([roots.nestedOlder, roots.topNewer]);
    await driveFilesCache.fetch();
    expect(topLevelQueries()).toHaveLength(2);
    expect(await driveFilesCache.getReaderFolderId()).toBe('top-newer');
  });

  it('remembers that a listing has no top-level root instead of asking on every pick', async () => {
    listing([
      roots.nestedOlder,
      { ...roots.nestedOlder, id: 'nested-newer', createdTime: roots.topNewer.createdTime }
    ]);
    await driveFilesCache.fetch();
    await driveFilesCache.fetch();
    await driveFilesCache.pickReaderFolder([
      roots.nestedOlder,
      { ...roots.nestedOlder, id: 'nested-newer', createdTime: roots.topNewer.createdTime }
    ]);

    // The same roots under the same parents: the answer cannot have changed.
    expect(topLevelQueries()).toHaveLength(1);
    expect(await driveFilesCache.getReaderFolderId()).toBe('nested-older');
  });

  it('asks Drive for the reader folder by its ESCAPED name', async () => {
    listing([roots.nestedOlder, roots.topOldest]);
    await driveFilesCache.fetch();
    expect(escapeNameForDriveQuery).toHaveBeenCalledWith('mokuro-reader');
  });

  // When the 'root' in parents query fails, Drive could not be asked which
  // roots are top-level; the pick must not hand the session an older nested
  // root (GoogleDriveProvider copies the pick into its sticky readerFolderId).
  describe('when Drive cannot be asked which roots are top-level', () => {
    const failing = (items: Fixture[]) =>
      vi.mocked(driveApiClient.listFiles).mockImplementation(async (query: string) => {
        if (query === TOP_LEVEL_QUERY) throw new Error('offline');
        return items as never;
      });
    const backup = {
      id: 'backup',
      name: 'Backup',
      mimeType: FOLDER_MIME,
      parents: ['MY_DRIVE'],
      createdTime: '2025-01-01T00:00:00.000Z'
    };

    it('ranks a root whose parent the app can see as nested, then by age and id', async () => {
      failing([
        { ...roots.topOldest, id: 'b', createdTime: roots.nestedOlder.createdTime },
        { ...roots.nestedOlder, id: 'a' },
        backup,
        roots.topNewer
      ]);

      await driveFilesCache.fetch();

      // 'a' is older, but its parent is a listed folder: not top-level.
      expect(await driveFilesCache.getReaderFolderId()).toBe('b');
    });

    it('falls back to the oldest, then the smaller id, when no parent is listed', async () => {
      failing([
        { ...roots.topOldest, id: 'b', createdTime: roots.nestedOlder.createdTime },
        { ...roots.nestedOlder, id: 'a' },
        roots.topNewer
      ]);

      await driveFilesCache.fetch();

      expect(await driveFilesCache.getReaderFolderId()).toBe('a');
    });

    it("keeps the session's write root while it is still listed", async () => {
      listing([roots.topNewer]);
      await driveFilesCache.fetch();
      expect(await driveFilesCache.getReaderFolderId()).toBe('top-newer');

      // An older nested root appears (its parent unseen), and the query fails.
      failing([roots.nestedOlder, roots.topNewer]);
      await driveFilesCache.fetch();
      expect(await driveFilesCache.getReaderFolderId()).toBe('top-newer');

      // Gone from the listing: the pick starts over.
      failing([
        roots.nestedOlder,
        { ...roots.nestedOlder, id: 'nested-newer', createdTime: roots.topNewer.createdTime }
      ]);
      await driveFilesCache.fetch();
      expect(await driveFilesCache.getReaderFolderId()).toBe('nested-older');
    });

    it('reports the pick as unconfirmed, so dedup does not trust it', async () => {
      failing([roots.nestedOlder, roots.topNewer]);
      expect(await driveFilesCache.pickReaderFolder([roots.nestedOlder, roots.topNewer])).toEqual({
        id: 'nested-older',
        topLevelKnown: false
      });

      listing([roots.nestedOlder, roots.topNewer]);
      expect(await driveFilesCache.pickReaderFolder([roots.nestedOlder, roots.topNewer])).toEqual({
        id: 'top-newer',
        topLevelKnown: true
      });
    });
  });

  it('a clear() during the top-level query does not drop the next query in flight', async () => {
    const deferred = () => {
      let resolve!: (v: Fixture[]) => void;
      const promise = new Promise<Fixture[]>((r) => (resolve = r));
      return { promise, resolve };
    };
    const first = deferred();
    const second = deferred();
    const answers = [first.promise, second.promise];
    vi.mocked(driveApiClient.listFiles).mockImplementation(async (query: string) => {
      if (query === TOP_LEVEL_QUERY) return (await answers.shift()!) as never;
      return [] as never;
    });
    const pair = [roots.nestedOlder, roots.topNewer];

    const p1 = driveFilesCache.pickReaderFolder(pair);
    driveFilesCache.clear();
    const p2 = driveFilesCache.pickReaderFolder(pair);
    first.resolve([roots.topNewer]);
    await p1;
    // The second query is still in flight; a third pick must join it, not
    // start another because the first one's settlement wiped the field.
    const p3 = driveFilesCache.pickReaderFolder(pair);
    second.resolve([roots.topNewer]);
    await Promise.all([p2, p3]);

    expect(topLevelQueries()).toHaveLength(2);
  });

  it('uses a moved (nested) library when it is the only one', async () => {
    listing([roots.nestedOlder]);
    await driveFilesCache.fetch();
    expect(await driveFilesCache.getReaderFolderId()).toBe('nested-older');
  });
});

describe('driveFilesCache history segments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    driveFilesCache.clear();
  });

  it('caches history/<device>/<file> at its full path, and add() agrees', async () => {
    (driveApiClient.listFiles as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'reader', name: 'mokuro-reader', mimeType: 'application/vnd.google-apps.folder' },
      {
        id: 'hist',
        name: 'history',
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['reader']
      },
      {
        id: 'dev',
        name: 'dev-a',
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['hist']
      },
      {
        id: 'seg',
        name: '2026-10.events',
        mimeType: 'application/octet-stream',
        parents: ['dev'],
        modifiedTime: '2026-10-03T00:00:00.000Z',
        size: '42'
      }
    ]);
    await driveFilesCache.fetch();
    expect(driveFilesCache.get('history/dev-a/2026-10.events')?.fileId).toBe('seg');

    driveFilesCache.add('history/dev-b/2026-10.events', {
      provider: 'google-drive',
      fileId: 'up',
      name: '2026-10.events',
      path: 'history/dev-b/2026-10.events',
      modifiedTime: '2026-10-04T00:00:00.000Z',
      size: 7,
      modifiedTimeProvisional: true
    } as never);
    expect(driveFilesCache.get('history/dev-b/2026-10.events')?.fileId).toBe('up');
  });
});

describe('driveFilesCache and page folders', () => {
  const FOLDER = 'application/vnd.google-apps.folder';
  const list = driveApiClient.listFiles as unknown as ReturnType<typeof vi.fn>;
  const deduplicateAll = folderDeduplicator.deduplicateAll as unknown as ReturnType<typeof vi.fn>;
  const folder = (id: string, name: string, parent: string) => ({
    id,
    name,
    mimeType: FOLDER,
    parents: [parent]
  });
  const file = (id: string, name: string, parent: string) => ({
    id,
    name,
    mimeType: 'application/octet-stream',
    parents: [parent],
    modifiedTime: '2026-03-09T00:00:00.000Z',
    size: '1'
  });
  const library = [
    folder('root', 'mokuro-reader', 'MY_DRIVE'),
    folder('saga', 'Saga', 'root'),
    folder('a', 'Vol 1', 'saga'),
    folder('b', 'Vol 1', 'saga')
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    deduplicateAll.mockResolvedValue({ groupsMerged: 0 });
    (googleDriveProvider.isAuthenticated as ReturnType<typeof vi.fn>).mockReturnValue(true);
    driveFilesCache.clear();
  });
  afterEach(() => {
    (googleDriveProvider.isAuthenticated as ReturnType<typeof vi.fn>).mockReturnValue(false);
  });

  const listed = async (items: object[]) => {
    list.mockResolvedValue(items);
    await driveFilesCache.fetch();
    await new Promise((resolve) => setTimeout(resolve, 50));
  };

  it('starts no dedup run for two page folders of one name', async () => {
    await listed([...library, file('p1', '001.jpg', 'a'), file('p2', '001.png', 'b')]);
    expect(deduplicateAll).not.toHaveBeenCalled();
  });

  it('starts one for two folders of archives, and for two series folders', async () => {
    await listed([...library, file('p1', '001.jpg', 'a'), file('c', 'x.cbz', 'b')]);
    expect(deduplicateAll).toHaveBeenCalledTimes(1);

    await listed([library[0], library[1], folder('saga2', 'Saga', 'root')]);
    expect(deduplicateAll).toHaveBeenCalledTimes(2);
  });

  it('names the account only once a listing has, an empty library included', async () => {
    driveFilesCache.setReaderFolderId('made-here');
    expect(driveFilesCache.listedAccountId()).toBeNull();
    await listed([library[0]]);
    expect(driveFilesCache.listedAccountId()).toBe('root');
    driveFilesCache.clear();
    expect(driveFilesCache.listedAccountId()).toBeNull();
  });

  it('lists again for "look again" instead of joining a listing in flight', async () => {
    let finish!: (items: object[]) => void;
    list.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    list.mockResolvedValue(library.slice(0, 1));
    const plain = driveFilesCache.fetch();
    const again = driveFilesCache.fetch({ lookAgain: true });
    const joined = driveFilesCache.fetch();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    finish(library.slice(0, 1));
    await Promise.all([plain, joined]);
    await again;
    expect(list).toHaveBeenCalledTimes(2);

    // One that looks again already is joined; a sign-out ends the wait.
    list.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const looking = driveFilesCache.fetch({ lookAgain: true });
    const same = driveFilesCache.fetch({ lookAgain: true });
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    finish([]);
    await Promise.all([looking, same]);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it('drops a waiting "look again" when the account goes away', async () => {
    let finish!: (items: object[]) => void;
    list.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const plain = driveFilesCache.fetch();
    const again = driveFilesCache.fetch({ lookAgain: true });
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    driveFilesCache.clear();
    finish([]);
    await Promise.all([plain, again]);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('keeps a page folder added while the account is listed', async () => {
    let finish!: (items: object[]) => void;
    list.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const done = driveFilesCache.fetch();
    const added = { provider: 'google-drive' as const, folderId: 'a', path: 'Saga/Vol 1' };
    driveFilesCache.listing.addPageFolder(added);
    finish(library.slice(0, 3));
    await done;
    expect(driveFilesCache.listing.getPageFolder('Saga/Vol 1')).toEqual(added);
  });
});
