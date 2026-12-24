import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CACHE_MUTATION_COALESCE_MS, CoalescedCacheStore } from './coalesced-cache-store';
import { addMutations, replaceFolderInStore, replaceRootInStore } from './listing-mutations';
import type { CloudFileMetadata } from './provider-interface';

/**
 * The state/emission split, pinned at the primitive. Every test here is
 * paired with the mutation that would fake it:
 *
 * - "one emission per burst" fails if `update()` publishes per mutation
 *   (the pre-fix behavior) — the burst then emits N times, not once;
 * - "read() is immediate" fails if `read()` returns the published side —
 *   the entry is then invisible until the flush;
 * - "final map, not a snapshot" fails if the flush captures the map when the
 *   timer is ARMED instead of when it fires;
 * - the supersede/cancel tests fail if `set()` stops cancelling the timer —
 *   the stale flush then lands as an extra emission.
 */
describe('CoalescedCacheStore', () => {
  let store: CoalescedCacheStore<string[]>;
  /** Every emission a subscriber saw AFTER the initial replay. */
  let seen: Map<string, string[]>[];
  let unsubscribe: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    store = new CoalescedCacheStore<string[]>();
    seen = [];
    unsubscribe = store.subscribe((map) => {
      seen.push(map);
    });
    // Drop the subscribe-time replay of the initial value; only real
    // emissions count.
    seen.length = 0;
  });

  afterEach(() => {
    unsubscribe();
    vi.useRealTimers();
  });

  const addEntry = (key: string) =>
    store.update((map) => new Map(map).set(key, [`${key}/file.cbz`]));

  it('counts the listings that arrive, one that changed nothing included', () => {
    expect(store.listingsArrived()).toBe(0);
    store.beginListing().abandon();
    addEntry('A');
    store.clear();
    expect(store.listingsArrived()).toBe(0);
    store.beginListing().install(new Map());
    expect(store.listingsArrived()).toBe(1);
    addEntry('A');
    seen.length = 0;
    store.confirm();
    expect(store.listingsArrived()).toBe(2);
    expect(seen).toHaveLength(1);
  });

  it('is as old as the moment its listing was asked for', () => {
    expect(store.listedAt()).toBe(0);
    const listing = store.beginListing();
    const asked = Date.now();
    vi.advanceTimersByTime(5000);
    listing.install(new Map());
    expect(store.listedAt()).toBe(asked);
    store.clear();
    expect(store.listedAt()).toBe(0);
  });

  it('moves its revision on every update and set at once — never on a read or a flush', () => {
    // Whole-listing derivations are memoised on this token
    // (`unifiedCloudManager`'s folder index), so it must track the STATE —
    // a just-added file is visible to the very next lookup — not the
    // coalesced emission.
    const first = store.revision();
    store.read();
    expect(store.revision()).toBe(first);

    addEntry('series-a');
    const second = store.revision();
    expect(second).not.toBe(first);

    store.flush();
    expect(store.revision()).toBe(second);

    store.set(new Map());
    expect(store.revision()).not.toBe(second);
  });

  it('publishes a burst of updates ONCE, carrying the final map — not per mutation, not an arm-time snapshot', () => {
    for (let i = 0; i < 10; i++) addEntry(`series-${i}`);

    // Nothing on the leading edge: subscribers re-derive at most once per
    // window, never once per file.
    expect(seen).toHaveLength(0);

    vi.advanceTimersByTime(CACHE_MUTATION_COALESCE_MS);

    expect(seen).toHaveLength(1);
    // All ten mutations rode the one emission. A flush that snapshotted the
    // map when the FIRST update armed the timer would publish size 1 here.
    expect(seen[0].size).toBe(10);
    expect(seen[0].get('series-9')).toEqual(['series-9/file.cbz']);

    // ...and the window really closed: quiet afterwards.
    vi.advanceTimersByTime(10 * CACHE_MUTATION_COALESCE_MS);
    expect(seen).toHaveLength(1);
  });

  it('makes an update() visible to read() IMMEDIATELY while the emission is still pending', () => {
    addEntry('series-a');

    // The synchronous side sees it before any timer fires.
    expect(store.read().get('series-a')).toEqual(['series-a/file.cbz']);

    // And it genuinely is still pending — without these two lines the
    // assertion above would also hold for publish-per-add and prove nothing.
    expect(seen).toHaveLength(0);
    expect(store.hasPendingPublish()).toBe(true);

    vi.advanceTimersByTime(CACHE_MUTATION_COALESCE_MS);
    expect(seen).toHaveLength(1);
    expect(seen[0].get('series-a')).toEqual(['series-a/file.cbz']);
  });

  it('set() supersedes a pending emission: the fresh map publishes now, the stale flush never fires', () => {
    addEntry('pre-fetch-entry');
    expect(store.hasPendingPublish()).toBe(true);

    const listing = new Map<string, string[]>([['listed-series', ['listed-series/vol.cbz']]]);
    store.set(listing);

    // The install published immediately — consumers wait on full listings.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(listing);
    expect(store.read()).toBe(listing);
    expect(store.hasPendingPublish()).toBe(false);

    // The pre-set timer is dead: nothing later clobbers the install with the
    // pre-fetch map.
    vi.advanceTimersByTime(10 * CACHE_MUTATION_COALESCE_MS);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(listing);
  });

  it('set() with nothing pending publishes immediately and arms no timer', () => {
    const listing = new Map<string, string[]>([['s', ['s/v.cbz']]]);
    store.set(listing);

    expect(seen).toHaveLength(1);
    expect(store.hasPendingPublish()).toBe(false);

    vi.advanceTimersByTime(10 * CACHE_MUTATION_COALESCE_MS);
    expect(seen).toHaveLength(1);
  });

  it('flush() publishes a pending mutation NOW, and is an identity-preserving no-op when idle', () => {
    addEntry('series-a');
    store.flush();

    expect(seen).toHaveLength(1);
    expect(seen[0].get('series-a')).toEqual(['series-a/file.cbz']);
    expect(store.hasPendingPublish()).toBe(false);

    // Idle flush spends nothing: no emission, no identity churn. This is the
    // arm the sameCacheMap skip leans on when no mutations are pending.
    store.flush();
    expect(seen).toHaveLength(1);

    vi.advanceTimersByTime(10 * CACHE_MUTATION_COALESCE_MS);
    expect(seen).toHaveLength(1);
  });

  it('a clear-shaped set() cancels the pending emission: the dead map never reaches subscribers', () => {
    addEntry('dead-account-series');
    expect(store.hasPendingPublish()).toBe(true);

    // What clearCache()/logout/account switch do.
    store.set(new Map());

    expect(store.hasPendingPublish()).toBe(false);
    vi.advanceTimersByTime(10 * CACHE_MUTATION_COALESCE_MS);

    // Exactly the clear's own (empty) publish, and no emission — before or
    // after it — ever carried the dead account's entry.
    expect(seen).toHaveLength(1);
    expect(seen[0].size).toBe(0);
    expect(seen.some((map) => map.has('dead-account-series'))).toBe(false);
  });
});

describe('a scoped listing replaces one folder (queue file v2: the scoped pull)', () => {
  const file = (path: string, fileId = path): CloudFileMetadata => ({
    provider: 'webdav',
    fileId,
    path,
    modifiedTime: '2026-10-12T10:00:00.000Z',
    size: 1
  });
  const page = (path: string) => ({ provider: 'webdav' as const, folderId: path, path });
  let store: CoalescedCacheStore<CloudFileMetadata[]>;

  beforeEach(() => {
    store = new CoalescedCacheStore<CloudFileMetadata[]>(
      new Map([
        ['Saga', [file('Saga/Saga 01.cbz'), file('Saga/Saga 02.cbz')]],
        ['Other', [file('Other/Other 01.cbz')]]
      ])
    );
  });

  const paths = () =>
    [...store.read().values()]
      .flat()
      .map((f) => f.path)
      .sort();

  it("replaces that folder's entries and nothing else", async () => {
    const ok = await replaceFolderInStore(store, true, 'Saga', async () => [
      file('Saga/Saga 01.cbz'),
      file('Saga/Saga 01.mokuro')
    ]);
    expect(ok).toBe(true);
    expect(paths()).toEqual(['Other/Other 01.cbz', 'Saga/Saga 01.cbz', 'Saga/Saga 01.mokuro']);
  });

  it('replaces a folder inside a series where the series is filed: no file is held twice', async () => {
    const inside = [file('Saga/Side/1.cbz'), file('Saga/Side/2.cbz')];
    await replaceFolderInStore(store, true, 'Saga', async () => [file('Saga/3.cbz'), ...inside]);
    const held = store.read();
    await replaceFolderInStore(store, true, 'Saga/Side', async () => inside);
    expect(store.read()).toBe(held);
    await replaceFolderInStore(store, true, 'Saga/Side', async () => inside.slice(1));
    expect([...store.read().keys()].sort()).toEqual(['Other', 'Saga']);
    expect(paths()).toEqual(['Other/Other 01.cbz', 'Saga/3.cbz', 'Saga/Side/2.cbz']);
  });

  it('an empty folder listing removes the folder', async () => {
    await replaceFolderInStore(store, true, 'Saga', async () => []);
    expect([...store.read().keys()]).toEqual(['Other']);
  });

  it('keeps a write this device made while the folder was listed', async () => {
    let release: (files: CloudFileMetadata[]) => void = () => {};
    const pending = replaceFolderInStore(
      store,
      true,
      'Saga',
      () => new Promise<CloudFileMetadata[]>((resolve) => (release = resolve))
    );
    // An upload lands after the provider read the folder, before the replace.
    store.update(...addMutations('Saga/Saga 02.mokuro', file('Saga/Saga 02.mokuro')));
    release([file('Saga/Saga 01.cbz')]);
    expect(await pending).toBe(true);
    expect(paths()).toEqual(['Other/Other 01.cbz', 'Saga/Saga 01.cbz', 'Saga/Saga 02.mokuro']);
  });

  it('a whole install or a clear meanwhile wins: nothing is replaced', async () => {
    let release: (files: CloudFileMetadata[]) => void = () => {};
    const pending = replaceFolderInStore(
      store,
      true,
      'Saga',
      () => new Promise<CloudFileMetadata[]>((resolve) => (release = resolve))
    );
    store.set(new Map());
    release([file('Saga/Saga 01.cbz')]);
    expect(await pending).toBe(false);
    expect(store.read().size).toBe(0);
  });

  it('a listing that shows what is held publishes nothing and keeps the Map', async () => {
    vi.useFakeTimers();
    try {
      store.set(store.read(), new Map([['Saga', [page('Saga/Vol 1')]]]));
      const held = store.read();
      const revision = store.revision();
      const seen = vi.fn();
      const stop = store.library.subscribe(seen);
      seen.mockClear();

      // The same entries as new objects, in another order.
      const same = async () => ({
        files: [file('Saga/Saga 02.cbz'), file('Saga/Saga 01.cbz')],
        pageFolders: [page('Saga/Vol 1')]
      });
      expect(await replaceFolderInStore(store, true, 'Saga', same)).toBe(true);
      const root = async () => ({ files: [], folders: ['Saga', 'Other'] });
      expect(await replaceRootInStore(store, true, root)).toBe(true);
      store.addPageFolder(page('Saga/Vol 1'));
      store.removePageFolder('Saga/Vol 9');

      expect(store.hasPendingPublish()).toBe(false);
      vi.advanceTimersByTime(CACHE_MUTATION_COALESCE_MS);
      expect(seen).not.toHaveBeenCalled();
      expect(store.read()).toBe(held);
      expect(store.revision()).toBe(revision);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a listing where only page folders moved leaves the files Map alone', async () => {
    const held = store.read();
    await replaceFolderInStore(store, true, 'Saga', async () => ({
      files: [file('Saga/Saga 01.cbz'), file('Saga/Saga 02.cbz')],
      pageFolders: [page('Saga/Vol 1')]
    }));
    expect(store.read()).toBe(held);
    expect(store.getPageFolders()).toEqual([page('Saga/Vol 1')]);
    await replaceRootInStore(store, true, async () => ({
      files: [],
      folders: ['Saga', 'Other']
    }));
    expect(store.read()).toBe(held);
  });

  it.each([
    ['a new revision', { size: 2 }],
    ['another provisional flag', { modifiedTimeProvisional: true }]
  ])('sees %s of a held file', async (_name, change) => {
    const held = store.read();
    const changed = { ...file('Saga/Saga 01.cbz'), ...change };
    await replaceFolderInStore(store, true, 'Saga', async () => [
      changed,
      file('Saga/Saga 02.cbz')
    ]);
    expect(store.read()).not.toBe(held);
    expect(store.read().get('Saga')).toContainEqual(changed);
  });

  it('sees a root file that changed, came or went', async () => {
    const root = (files: CloudFileMetadata[]) =>
      replaceRootInStore(store, true, async () => ({ files, folders: ['Saga', 'Other'] }));
    await root([file('catalog.json')]);
    expect(paths()).toContain('catalog.json');
    const held = store.read();
    await root([file('catalog.json')]);
    expect(store.read()).toBe(held);
    await root([{ ...file('catalog.json'), size: 9 }]);
    expect(store.read().get('catalog.json')).toMatchObject([{ size: 9 }]);
    await root([]);
    expect(paths()).not.toContain('catalog.json');
  });

  it('nothing before the first listing', async () => {
    const list = vi.fn(async () => []);
    expect(await replaceFolderInStore(store, false, 'Saga', list)).toBe(false);
    expect(list).not.toHaveBeenCalled();
  });

  it('a whole listing open meanwhile replays the replacement onto its map', async () => {
    const listing = store.beginListing();
    await replaceFolderInStore(store, true, 'Saga', async () => [file('Saga/Saga 03.mokuro')]);
    listing.install(
      new Map([
        ['Saga', [file('Saga/Saga 01.cbz')]],
        ['Other', [file('Other/Other 01.cbz')]]
      ])
    );
    expect(paths()).toEqual(['Other/Other 01.cbz', 'Saga/Saga 03.mokuro']);
  });
});

describe('several scoped listings open at once', () => {
  const file = (path: string, size = 1): CloudFileMetadata => ({
    provider: 'webdav',
    fileId: path,
    path,
    modifiedTime: '2026-10-12T10:00:00.000Z',
    size
  });
  const S1 = 'S/Vol 1.cbz';
  const S2 = 'S/Vol 2.cbz';
  let store: CoalescedCacheStore<CloudFileMetadata[]>;

  beforeEach(() => {
    store = new CoalescedCacheStore<CloudFileMetadata[]>(new Map([['S', [file(S1)]]]));
  });

  /** A listing that answers when told to. */
  function open(folder: string) {
    let answer: (paths: string[]) => void = () => {};
    const done = replaceFolderInStore(
      store,
      true,
      folder,
      () => new Promise((resolve) => (answer = (paths) => resolve(paths.map((p) => file(p)))))
    );
    return async (...paths: string[]) => {
      answer(paths);
      return done;
    };
  }
  function openRoot() {
    let answer: (folders: string[]) => void = () => {};
    const done = replaceRootInStore(
      store,
      true,
      () => new Promise((resolve) => (answer = (folders) => resolve({ files: [], folders })))
    );
    return async (...folders: string[]) => {
      answer(folders);
      return done;
    };
  }
  const paths = () =>
    [...store.read().values()]
      .flat()
      .map((f) => f.path)
      .sort();

  it('the work does not multiply with every folder listed', async () => {
    let looks = 0;
    const tapped = (path: string) =>
      Object.defineProperty(file(path), 'path', { enumerable: true, get: () => (looks++, path) });
    const waiting = Array.from({ length: 16 }, (_, i) => `F${i}`);
    const worker = async (steps: number) => {
      for (let folder = waiting.shift(); folder; folder = waiting.shift()) {
        const name = folder;
        await replaceFolderInStore(store, true, name, async () => {
          for (let i = 0; i < steps; i++) await Promise.resolve();
          return [tapped(`${name}/Vol 1.cbz`)];
        });
      }
    };
    // Never all four at the same moment: each finishes while others are open.
    await Promise.all([3, 5, 7, 11].map(worker));
    expect(store.read().size).toBe(17);
    expect(looks).toBeLessThan(1000);
  });

  it.each(['the older', 'the newer'])(
    'the newer of two of one folder counts (%s ends last)',
    async (last) => {
      const older = open('S');
      const newer = open('S');
      if (last === 'the older') {
        expect(await newer(S1, S2)).toBe(true);
        expect(await older(S1)).toBe(true);
      } else {
        expect(await older(S1)).toBe(true);
        expect(await newer(S1, S2)).toBe(true);
      }
      expect(paths()).toEqual([S1, S2]);
    }
  );

  it('a root asked before a new folder was listed does not drop it', async () => {
    const root = openRoot();
    const folder = open('New');
    await folder('New/Vol 1.cbz');
    await root('S');
    expect(paths()).toEqual(['New/Vol 1.cbz', S1]);
  });

  it('a folder asked before the root found it gone stays gone', async () => {
    const folder = open('S');
    const root = openRoot();
    await root();
    await folder(S1);
    expect(paths()).toEqual([]);
  });

  it('a write made meanwhile survives every one of them', async () => {
    const [older, root, newer, other] = [open('S'), openRoot(), open('S'), open('T')];
    store.update(...addMutations(S2, file(S2)));
    await other('T/Vol 1.cbz');
    await newer(S1);
    await root('S', 'T');
    await older(S1);
    expect(paths()).toEqual([S1, S2, 'T/Vol 1.cbz']);
  });

  it('a folder asked before a whole listing began does not overrule it', async () => {
    const folder = open('S');
    const listing = store.beginListing();
    await folder(S1);
    listing.install(new Map([['S', [file(S1), file(S2)]]]));
    expect(paths()).toEqual([S1, S2]);
  });
});

describe('CoalescedCacheStore: page folders', () => {
  const folder = (path: string, folderId = path) => ({
    provider: 'webdav' as const,
    folderId,
    path
  });
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('publishes a folder change to the library, and nothing to the files view', () => {
    const store = new CoalescedCacheStore<string[]>();
    const files = new Map([['S', ['a']]]);
    store.set(files);
    const filesSeen = vi.fn();
    const librarySeen = vi.fn();
    store.subscribe(filesSeen);
    store.library.subscribe(librarySeen);

    store.addPageFolder(folder('S/Vol 1'));
    store.addPageFolder(folder('S/Vol 2'));
    expect(store.getPageFolder('S/Vol 1')).toEqual(folder('S/Vol 1'));
    expect(librarySeen).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(CACHE_MUTATION_COALESCE_MS);

    expect(librarySeen).toHaveBeenCalledTimes(2);
    expect(librarySeen.mock.lastCall![0].files).toBe(files);
    expect(librarySeen.mock.lastCall![0].pageFolders.get('S')).toHaveLength(2);
    expect(filesSeen).toHaveBeenCalledTimes(1);

    // The files view goes on as before after it.
    store.update((map) => new Map(map).set('T', ['b']));
    vi.advanceTimersByTime(CACHE_MUTATION_COALESCE_MS);
    expect(filesSeen).toHaveBeenCalledTimes(2);
    expect(librarySeen).toHaveBeenCalledTimes(3);
  });

  it('replays folder changes made during a listing, and yields to what the listing saw', () => {
    const store = new CoalescedCacheStore<string[]>();
    store.set(new Map(), new Map([['S', [folder('S/Gone')]]]));
    const listing = store.beginListing();
    store.addPageFolder(folder('S/Mine'));
    store.addPageFolder(folder('S/Both', 'mine'));
    store.removePageFolder('S/Gone');
    const listed = [folder('S/Gone'), folder('S/Both', 'listed')];
    listing.install(new Map(), new Map([['S', listed]]));
    expect(store.getPageFolders('S')).toEqual([folder('S/Both', 'listed'), folder('S/Mine')]);
  });
});
