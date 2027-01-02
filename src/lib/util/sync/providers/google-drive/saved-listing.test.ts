import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./api-client', () => ({
  driveApiClient: {
    listFiles: vi.fn(),
    getFileMetadata: vi.fn(),
    getStartPageToken: vi.fn(),
    listChanges: vi.fn(),
    getAccountId: vi.fn(),
    tokenLasts: vi.fn(() => true)
  },
  escapeNameForDriveQuery: (name: string) => name,
  isDriveAuthFailure: (error: unknown) => (error as { kind?: unknown })?.kind === 'auth'
}));

vi.mock('../../folder-deduplicator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../folder-deduplicator')>()),
  folderDeduplicator: { deduplicateAll: vi.fn(async () => ({ groupsMerged: 0 })) }
}));

vi.mock('./google-drive-provider', () => ({
  googleDriveProvider: {
    type: 'google-drive',
    isAuthenticated: () => false,
    adoptListedReaderFolder: vi.fn(),
    forgetAccount: vi.fn()
  }
}));

import { driveApiClient } from './api-client';
import { googleDriveProvider } from './google-drive-provider';
import type { DriveChange, DriveFile } from './constants';
import {
  LISTING_CHECK_AGE_MS,
  LISTING_CHECK_DELAY_MS,
  LOAD_SAVED_TIMEOUT_MS,
  MIN_CHANGE_PAGES,
  SECOND_LOOK_MS,
  changePageLimit,
  driveFilesCache
} from './drive-files-cache';
import {
  SAVED_LISTING_MAX_AGE_MS,
  applyChanges,
  forgetSavedListing,
  listingRow,
  loadSavedListing,
  noteSignOut,
  saveChanges,
  saveListing,
  unseenParents,
  type SavedListing
} from './saved-listing';

const api = vi.mocked(driveApiClient);
const FOLDER = 'application/vnd.google-apps.folder';

/** Repeatable random numbers (mulberry32). */
function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return {
    chance: (p: number) => next() < p,
    below,
    pick: <T>(list: T[]): T => list[below(list.length)]
  };
}
type Random = ReturnType<typeof random>;

interface Node extends DriveFile {
  /** Put in the trash itself, not along with a folder. */
  explicitlyTrashed?: boolean;
  /** In the trash, by itself or along with a folder. */
  inTrash?: boolean;
  mine: boolean;
}

/**
 * An account as Drive keeps it, as measured on the real one: trashing or
 * restoring a folder marks what is in it THEN, so a folder moved into a trashed
 * one is not trashed. Google names the children in the change log too; the
 * variant that names the folder alone is played as well, as nothing promises
 * the other.
 */
class Account {
  nodes = new Map<string, Node>();
  log: string[] = [];
  private ids = 0;
  private clock = Date.parse('2026-12-01T00:00:00Z');

  constructor(
    readonly id: string,
    readonly namesChildren: boolean
  ) {}

  private now = () => new Date((this.clock += 1000)).toISOString();

  isTrashed = (node: Node) => !!node.inTrash;

  isUnder(id: string | undefined, folder: string): boolean {
    for (let at = id; at; at = this.nodes.get(at)?.parents?.[0]) if (at === folder) return true;
    return false;
  }

  under = (folder: string) =>
    [...this.nodes.values()].filter((n) => n.id !== folder && this.isUnder(n.id, folder));

  create(name: string, parent: string | undefined, folder = false): string {
    const id = `${this.id}-${++this.ids}`;
    const at = this.now();
    this.nodes.set(id, {
      id,
      name,
      mimeType: folder ? FOLDER : 'application/octet-stream',
      mine: true,
      modifiedTime: at,
      createdTime: at,
      ...(folder ? {} : { size: '10' }),
      ...(parent ? { parents: [parent] } : {})
    });
    this.log.push(id);
    return id;
  }

  change(id: string, edit: Partial<Node>, touch = true): void {
    Object.assign(this.nodes.get(id)!, edit, touch ? { modifiedTime: this.now() } : {});
    this.log.push(id);
  }

  trash(id: string, trashed: boolean): void {
    this.change(id, { explicitlyTrashed: trashed, inTrash: trashed }, false);
    const along: string[] = [];
    const mark = (folder: string) => {
      for (const n of this.nodes.values()) {
        if (n.parents?.[0] !== folder || n.explicitlyTrashed || !!n.inTrash === trashed) continue;
        n.inTrash = trashed;
        along.push(n.id);
        mark(n.id);
      }
    };
    mark(id);
    if (this.namesChildren) this.log.push(...along);
  }

  delete(id: string): void {
    const along = this.under(id).map((n) => n.id);
    for (const gone of [id, ...along]) this.nodes.delete(gone);
    this.log.push(id, ...(this.namesChildren ? along : []));
  }

  private shown({ explicitlyTrashed: _, inTrash: __, mine: ___, ...file }: Node): DriveFile {
    return structuredClone(file);
  }

  /** `files.list`, in no particular order. */
  list(query: string, r: Random): DriveFile[] {
    const parents = [...query.matchAll(/'([^']+)' in parents/g)].map((m) => m[1]);
    // Google answers "in A or in B" with nothing at times.
    if (parents.length > 1 && r.chance(0.3)) return [];
    return [...this.nodes.values()]
      .filter((n) => n.mine && !this.isTrashed(n))
      .filter((n) => parents.length === 0 || parents.includes(n.parents?.[0] ?? ''))
      .map((n) => ({ n, key: r.below(1e6) }))
      .sort((a, b) => a.key - b.key)
      .map(({ n }) => this.shown(n));
  }

  /** `changes.list`: each file once, at its last change, as it is now. */
  changes(position: string): { changes: DriveChange[]; newStartPageToken: string } {
    const from = Number(position);
    const since = this.log.slice(from);
    const last = since.filter((id, i) => since.lastIndexOf(id) === i);
    return {
      changes: last.map((id) => {
        const n = this.nodes.get(id);
        if (!n) return { fileId: id, removed: true };
        const file = { ...this.shown(n), trashed: this.isTrashed(n), ownedByMe: n.mine };
        return { fileId: id, removed: false, file: { ...file, version: String(from) } };
      }),
      newStartPageToken: String(this.log.length)
    };
  }

  /** One thing another device, or this one, may do to the account. */
  step(r: Random): void {
    const all = [...this.nodes.values()];
    const folders = all.filter((n) => n.mimeType === FOLDER);
    const files = all.filter((n) => n.mimeType !== FOLDER);
    const parent = () => (folders.length && !r.chance(0.05) ? r.pick(folders).id : undefined);
    const names = ['Vol 1.cbz', 'Vol 2.cbz', 'Vol 1.mokuro.gz', 'Vol 1.webp', 'series.json'];
    const others = ['volume-data.json', '2026-12.events', 'notes.txt'];
    const what = r.below(100);
    if (what < 25 || all.length < 5) this.create(r.pick([...names, ...others]), parent());
    else if (what < 35) {
      this.create(
        r.pick(['mokuro-reader', 'Series A', 'Series B', 'history', 'dev']),
        parent(),
        true
      );
    } else if (what < 45 && files.length)
      this.change(r.pick(files).id, { size: String(r.below(99)) });
    else if (what < 50 && files.length)
      this.change(r.pick(files).id, { name: r.pick(names) }, false);
    else if (what < 55)
      this.change(r.pick(all).id, { description: `d${r.below(9)}` }, r.chance(0.5));
    else if (what < 60 && folders.length) {
      this.change(r.pick(folders).id, { name: r.pick(['Series A', 'Series C', 'history']) }, false);
    } else if (what < 72) {
      const moved = r.pick(all);
      const to = parent();
      if (!to || !this.isUnder(to, moved.id))
        this.change(moved.id, { parents: to ? [to] : undefined }, false);
    } else if (what < 82) this.trash(r.pick(all).id, true);
    else if (what < 92) {
      const trashed = all.filter((n) => n.explicitlyTrashed);
      if (trashed.length) this.trash(r.pick(trashed).id, false);
    } else if (what < 96) this.delete(r.pick(all).id);
    else {
      // Of a folder that is not ours, and whose files the log would not name
      // either, nothing could be known.
      const given = this.namesChildren || !files.length ? all : files;
      this.change(r.pick(given).id, { mine: r.chance(0.5) }, false);
    }
  }
}

const byId = (rows: Iterable<DriveFile>) =>
  new Map([...rows].map((row) => [row.id, listingRow(row)] as const));
/** What the cache can place: a file in a folder that is not listed is nowhere to it. */
const sorted = (rows: Map<string, DriveFile>) =>
  [...rows.values()]
    .filter((row) => !row.parents || rows.has(row.parents[0]))
    .sort((a, b) => (a.id < b.id ? -1 : 1));

let signedIn: Account;
let order: Random;
/** Serve the cache from `signedIn`. */
function serveAccount(): void {
  api.listFiles.mockImplementation(async (query) => signedIn.list(query, order));
  api.getStartPageToken.mockImplementation(async () => String(signedIn.log.length));
  api.listChanges.mockImplementation(async (position) => signedIn.changes(position));
  api.getAccountId.mockImplementation(async () => signedIn.id);
  api.getFileMetadata.mockImplementation(async (id) => {
    const node = signedIn.nodes.get(id);
    if (!node) throw Object.assign(new Error('not found'), { status: 404 });
    return { ...node, trashed: signedIn.isTrashed(node), ownedByMe: node.mine };
  });
}

/** Everything the app can see of the cache, order included. */
const seen = () => ({
  files: driveFilesCache.getAllFiles(),
  groups: [...driveFilesCache.store.read().keys()].sort(),
  roots: driveFilesCache.getListedReaderFolderIds()?.sort()
});
const inGroups = (s: ReturnType<typeof seen>) => ({
  ...s,
  files: Object.fromEntries(s.groups.map((g) => [g, driveFilesCache.store.read().get(g)]))
});

/** Close the app and open it again; waits for what it saves. */
async function reopen(remembered: boolean) {
  await saved();
  driveFilesCache.clear();
  await (remembered ? driveFilesCache.fetchRemembered() : driveFilesCache.fetch());
  const view = inGroups(seen());
  const root = await driveFilesCache.getReaderFolderId();
  await saved();
  return { ...view, root };
}
/** Saving goes on after the listing is there. */
const saved = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  await (driveFilesCache as unknown as { saving: Promise<unknown> }).saving;
};
const walks = () => api.listFiles.mock.calls.filter(([q]) => !q.includes('in parents')).length;

beforeEach(async () => {
  vi.clearAllMocks();
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  localStorage.setItem('gdrive_has_authenticated', 'true');
  localStorage.removeItem('gdrive_listing_sign_outs');
  localStorage.removeItem('active_cloud_provider');
  driveFilesCache.clear();
  await forgetSavedListing();
  order = random(7);
  signedIn = new Account('me', false);
  const reader = signedIn.create('mokuro-reader', undefined, true);
  const series = signedIn.create('Series A', reader, true);
  signedIn.create('Vol 1.cbz', series);
  signedIn.create('volume-data.json', reader);
  serveAccount();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('saved rows plus changes are a fresh listing', () => {
  it.each([
    ['only the folder is reported', false],
    ['its children are reported too', true]
  ])(
    'over random histories (%s)',
    async (_, namesChildren) => {
      let compared = 0;
      for (let seed = 1; seed <= 400; seed++) {
        const r = random(seed);
        const account = new Account('a', namesChildren);
        for (let i = r.below(40); i > 0; i--) account.step(r);
        let rows = byId(account.list('', r));
        let position = String(account.log.length);
        for (let visit = 0; visit < 4; visit++) {
          // Such a listing is not saved, or not used: the account is walked.
          const usable = unseenParents(rows).size === 0;
          for (let i = r.below(25); i > 0; i--) account.step(r);
          const feed = account.changes(position);
          const result = await applyChanges(rows, feed.changes, async (ids) =>
            account.list(ids.map((id) => `'${id}' in parents`).join(), r)
          );
          position = feed.newStartPageToken;
          rows = byId(account.list('', r));
          if (!usable || unseenParents(result).size > 0) continue;
          compared++;
          expect(sorted(result), `seed ${seed}, visit ${visit}`).toEqual(sorted(rows));
          rows = result;
        }
      }
      expect(compared).toBeGreaterThan(800);
    },
    30_000
  );

  it('does not touch the rows it was given', async () => {
    const before = new Map([['f', { id: 'f', name: 'A', mimeType: FOLDER }]]);
    await applyChanges(before, [{ fileId: 'f', removed: true }], async () => []);
    expect(before.size).toBe(1);
  });
});

describe('opening the app again', () => {
  it('shows the same as a walk, over random histories, without walking', async () => {
    let caughtUp = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const r = random(seed * 1000);
      signedIn = new Account(`me${seed}`, seed % 2 === 0);
      for (let i = 10 + r.below(30); i > 0; i--) signedIn.step(r);
      await reopen(false);
      for (let visit = 0; visit < 3; visit++) {
        for (let i = r.below(20); i > 0; i--) signedIn.step(r);
        const before = walks();
        const had = await loadSavedListing();
        const remembered = await reopen(true);
        // Walked only when a folder sits in one the listing does not have.
        const unseen = unseenParents(byId(signedIn.list('', r)));
        if (walks() === before) caughtUp++;
        else expect(!had || unseen.size > 0, `seed ${seed}, visit ${visit}`).toBe(true);
        // A walk that saves nothing: the saved rows go on from the visit before.
        const own = await loadSavedListing();
        const walked = await reopen(false);
        expect(remembered, `seed ${seed}, visit ${visit}`).toEqual(walked);
        if (own) await saveListing(own);
      }
    }
    expect(caughtUp).toBeGreaterThan(60);
  }, 30_000);

  it('asks for the changes and nothing else when nothing changed', async () => {
    await reopen(false);
    api.listFiles.mockClear();
    api.getStartPageToken.mockClear();
    api.listChanges.mockClear();
    await reopen(true);
    expect(api.listFiles).not.toHaveBeenCalled();
    expect(api.getStartPageToken).not.toHaveBeenCalled();
    expect(api.listChanges).toHaveBeenCalledTimes(1);
  });

  it('shows nothing, and is not loaded, before the changes are in', async () => {
    await reopen(false);
    await saved();
    driveFilesCache.clear();
    let answer!: () => void;
    api.listChanges.mockImplementationOnce(async (position) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return signedIn.changes(position);
    });
    const opening = driveFilesCache.fetchRemembered();
    await vi.waitFor(() => expect(answer).toBeDefined());
    expect(driveFilesCache.isLoaded()).toBe(false);
    expect(driveFilesCache.getAllFiles()).toEqual([]);
    expect(driveFilesCache.isFetching()).toBe(true);
    answer();
    await opening;
    expect(driveFilesCache.isLoaded()).toBe(true);
  });

  it('keeps an upload made while the changes are read', async () => {
    await reopen(false);
    await saved();
    driveFilesCache.clear();
    api.listChanges.mockImplementationOnce(async (position) => {
      driveFilesCache.add('Series A/Vol 9.cbz', {
        provider: 'google-drive',
        fileId: 'own',
        path: 'Series A/Vol 9.cbz',
        modifiedTime: '2027-01-01T00:00:00Z',
        modifiedTimeProvisional: false,
        size: 1
      });
      return signedIn.changes(position);
    });
    await driveFilesCache.fetchRemembered();
    expect(driveFilesCache.has('Series A/Vol 9.cbz')).toBe(true);
    expect(driveFilesCache.has('Series A/Vol 1.cbz')).toBe(true);
  });
});

describe('a re-auth in a running session', () => {
  it('keeps what this app just wrote, which Google does not report yet', async () => {
    await reopen(false);
    const at = String(signedIn.log.length);
    const volume = [...signedIn.nodes.values()][2].id;
    driveFilesCache.add('Series A/Vol 2.cbz', {
      provider: 'google-drive',
      fileId: signedIn.create('Vol 2.cbz', [...signedIn.nodes.values()][1].id),
      path: 'Series A/Vol 2.cbz',
      modifiedTime: '2026-12-01T00:01:00Z',
      modifiedTimeProvisional: false,
      size: 10
    });
    signedIn.delete(volume);
    driveFilesCache.removeById(volume);
    api.listChanges.mockResolvedValueOnce({ changes: [], newStartPageToken: at });
    await driveFilesCache.fetchRemembered();
    expect(driveFilesCache.has('Series A/Vol 2.cbz')).toBe(true);
    expect(driveFilesCache.has('Series A/Vol 1.cbz')).toBe(false);
  });

  it('to another account: its files, saved under its own position', async () => {
    await reopen(false);
    await reopen(true);
    signedIn = new Account('someone else', false);
    const reader = signedIn.create('mokuro-reader', undefined, true);
    signedIn.create('profiles.json', reader);
    await driveFilesCache.fetchRemembered();
    await saved();
    expect(driveFilesCache.getAllFiles().map((f) => f.path)).toEqual(['profiles.json']);
    const own = (await loadSavedListing())!;
    expect(own.account).toBe('someone else');
    expect(Number(own.position)).toBeLessThanOrEqual(signedIn.log.length);
  });
});

describe('another account signs in without a sign-out', () => {
  /** Someone else's Drive, with as long a log as the first one's or longer. */
  function someoneElse(): Account {
    const other = new Account('someone else', false);
    const reader = other.create('mokuro-reader', undefined, true);
    other.create('profiles.json', reader);
    for (let i = 0; i < 20; i++) other.create('x.txt', undefined);
    return other;
  }
  const paths = () => driveFilesCache.getAllFiles().map((f) => f.path);
  /** Hold the next whole listing until `go`. */
  function holdWalk() {
    const held: { go?: () => void } = {};
    api.listFiles.mockImplementationOnce(async (query) => {
      const early = signedIn.list(query, order);
      await new Promise<void>((resolve) => (held.go = resolve));
      return early;
    });
    return held;
  }

  it('while a listing of the first one runs', async () => {
    await reopen(false);
    const held = holdWalk();
    const walk = driveFilesCache.fetch();
    await vi.waitFor(() => expect(held.go).toBeDefined());
    signedIn = someoneElse();
    const signIn = driveFilesCache.fetchRemembered();
    held.go!();
    await Promise.all([walk, signIn]);
    await saved();
    expect(paths()).toEqual(['profiles.json']);
    expect(googleDriveProvider.forgetAccount).toHaveBeenCalled();
    expect((await loadSavedListing())?.account).toBe('someone else');
  });

  it('while the very first listing runs', async () => {
    const held = holdWalk();
    const walk = driveFilesCache.fetch();
    await vi.waitFor(() => expect(held.go).toBeDefined());
    signedIn = someoneElse();
    held.go!();
    await walk;
    expect(driveFilesCache.isLoaded()).toBe(false);
    await driveFilesCache.fetchRemembered();
    expect(paths()).toEqual(['profiles.json']);
  });

  it('and cannot be listed: nothing is left of the first one', async () => {
    await reopen(false);
    signedIn = someoneElse();
    api.listFiles.mockRejectedValueOnce(new Error('offline'));
    await driveFilesCache.fetchRemembered();
    expect(driveFilesCache.isLoaded()).toBe(false);
    expect(paths()).toEqual([]);
    await expect(driveFilesCache.refreshFromChanges()).resolves.toBe('reset');
    expect(paths()).toEqual(['profiles.json']);
  });

  it("and only the change list is asked: its answer is not taken for the first one's", async () => {
    await reopen(false);
    signedIn = someoneElse();
    await expect(driveFilesCache.refreshFromChanges()).resolves.toBe('reset');
    expect(paths()).toEqual(['profiles.json']);
  });

  it('and nothing but the account can be asked: nothing is left of the first one', async () => {
    await reopen(false);
    signedIn = someoneElse();
    api.listFiles.mockRejectedValueOnce(new Error('offline'));
    await expect(driveFilesCache.refreshFromChanges()).resolves.toBe('failed');
    expect(driveFilesCache.isLoaded()).toBe(false);
    expect(paths()).toEqual([]);
  });

  it('without a reader folder, and Drive does not say who it is: the last one is forgotten', async () => {
    await reopen(false);
    const first = await driveFilesCache.getReaderFolderId();
    expect(first).not.toBeNull();
    signedIn = new Account('someone else', false);
    signedIn.create('x.txt', undefined);
    api.getAccountId
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'));
    await driveFilesCache.fetchRemembered();
    expect(await driveFilesCache.getReaderFolderId()).toBeNull();
    expect(googleDriveProvider.forgetAccount).toHaveBeenCalled();
  });

  it('while the saved listing is brought up to date: it is listed once', async () => {
    await reopen(false);
    await saved();
    driveFilesCache.clear();
    let go!: () => void;
    api.listChanges.mockImplementationOnce(async (position) => {
      await new Promise<void>((resolve) => (go = resolve));
      return signedIn.changes(position);
    });
    const opening = driveFilesCache.fetchRemembered();
    await vi.waitFor(() => expect(go).toBeDefined());
    signedIn = someoneElse();
    driveFilesCache.clear(); // Connect
    const before = walks();
    const signIn = driveFilesCache.fetchRemembered();
    go();
    await Promise.all([opening, signIn]);
    expect(walks()).toBe(before + 1);
    expect(paths()).toEqual(['profiles.json']);
  });

  it('and a plain refresh lists it', async () => {
    await reopen(false);
    signedIn = someoneElse();
    await driveFilesCache.fetch();
    expect(paths()).toEqual(['profiles.json']);
    expect(googleDriveProvider.forgetAccount).toHaveBeenCalled();
  });

  it.each(['fetchRemembered', 'fetch'] as const)(
    'its reader folder is chosen by its own My Drive (%s)',
    async (way) => {
      const inMyDrive = (account: string) => {
        const a = new Account(account, false);
        const top = a.create('My Drive', undefined, true);
        a.nodes.get(top)!.mine = false;
        return { a, top };
      };
      const first = inMyDrive('first');
      first.a.create('mokuro-reader', first.top, true);
      const second = inMyDrive('second');
      const backup = second.a.create('Backup', second.top, true);
      second.a.create('mokuro-reader', backup, true);
      const own = second.a.create('mokuro-reader', second.top, true);
      const tops = new Map([
        [first.a, first.top],
        [second.a, second.top]
      ]);
      api.listFiles.mockImplementation(async (query) =>
        query.includes("'root' in parents")
          ? signedIn
              .list('', order)
              .filter((n) => n.name === 'mokuro-reader' && n.parents?.[0] === tops.get(signedIn))
          : signedIn.list(query, order)
      );
      signedIn = first.a;
      await reopen(false);
      signedIn = second.a;
      await driveFilesCache[way]();
      expect(await driveFilesCache.getReaderFolderId()).toBe(own);
      await saved();
      expect((await loadSavedListing())?.account).toBe('second');
    }
  );

  it('when Drive does not say whose account it is, it is listed anew', async () => {
    await reopen(false);
    signedIn = someoneElse();
    api.getAccountId.mockRejectedValue(new Error('offline'));
    await expect(driveFilesCache.refreshFromChanges()).resolves.toBe('reset');
    expect(paths()).toEqual(['profiles.json']);
    // Once, not at every look.
    await expect(driveFilesCache.refreshFromChanges()).resolves.toBe('unchanged');
  });
});

it('signing out and in again during a listing: the new one is not held up', async () => {
  let go!: () => void;
  api.listFiles.mockImplementationOnce(async (query) => {
    await new Promise<void>((resolve) => (go = resolve));
    return signedIn.list(query, order);
  });
  const first = driveFilesCache.fetch();
  await vi.waitFor(() => expect(go).toBeDefined());
  driveFilesCache.clear();
  expect(driveFilesCache.isFetching()).toBe(false);
  const second = driveFilesCache.fetch();
  go();
  await first;
  await second;
  expect(driveFilesCache.isLoaded()).toBe(true);
  expect(driveFilesCache.isFetching()).toBe(false);
  expect(driveFilesCache.has('Series A/Vol 1.cbz')).toBe(true);
});

it('a live folder moved into a trashed one stays, as in a listing', async () => {
  const [reader, series] = [...signedIn.nodes.keys()];
  const old = signedIn.create('Old', reader, true);
  await reopen(false);
  signedIn.trash(old, true);
  signedIn.change(series, { parents: [old] }, false);
  await driveFilesCache.refreshFromChanges();
  const now = seen();
  expect(now.files.map((f) => f.path)).toContain('Series A/Vol 1.cbz');
  // Also when the folder in the trash is reported once more.
  signedIn.change(old, { name: 'Older' }, false);
  await driveFilesCache.refreshFromChanges();
  expect(seen().files.map((f) => f.path)).toContain('Series A/Vol 1.cbz');
  expect((await reopen(false)).files['Series A']).toHaveLength(1);
});

describe('what must not get lost between two visits', () => {
  it('a write that the listing right after it did not show yet', async () => {
    for (let i = 0; i < 60; i++) signedIn.create('x.txt', undefined);
    await reopen(false);
    // As at the end of a backup run: upload, then list at once.
    const series = [...signedIn.nodes.values()][1].id;
    const early = signedIn.list('', order);
    signedIn.create('Vol 9.cbz', series);
    api.listFiles.mockResolvedValueOnce(early);
    await driveFilesCache.fetch();
    expect((await reopen(true)).files['Series A']).toHaveLength(2);
    expect((await reopen(true)).files['Series A']).toHaveLength(2);
  });

  it("another device's newer version of a file this app uploaded meanwhile", async () => {
    await reopen(false);
    const volume = [...signedIn.nodes.values()][2].id;
    await saved();
    driveFilesCache.clear();
    api.listChanges.mockImplementationOnce(async (position) => {
      driveFilesCache.add('Series A/Vol 1.cbz', {
        provider: 'google-drive',
        fileId: volume,
        path: 'Series A/Vol 1.cbz',
        modifiedTime: '2026-12-01T00:00:04Z',
        modifiedTimeProvisional: false,
        size: 11
      });
      signedIn.change(volume, { size: '22' });
      return signedIn.changes(position);
    });
    await driveFilesCache.fetchRemembered();
    await driveFilesCache.refreshFromChanges();
    expect(driveFilesCache.get('Series A/Vol 1.cbz')?.size).toBe(22);
  });

  it('a change Google had not reported yet at the start: one more look', async () => {
    await reopen(false);
    await saved();
    driveFilesCache.clear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await driveFilesCache.fetchRemembered();
    signedIn.create('Vol 9.cbz', [...signedIn.nodes.values()][1].id);
    await vi.advanceTimersByTimeAsync(SECOND_LOOK_MS);
    vi.useRealTimers();
    await vi.waitFor(() => expect(driveFilesCache.has('Series A/Vol 9.cbz')).toBe(true));
  });
});

describe('a saved listing that cannot be relied on: the account is walked', () => {
  const walksInstead = async () => {
    signedIn.create('Vol 2.cbz', [...signedIn.nodes.values()][1].id);
    const before = walks();
    const view = await reopen(true);
    expect(walks()).toBe(before + 1);
    expect(view.files['Series A']).toHaveLength(2);
  };
  const walksAgain = async () => {
    const before = walks();
    await reopen(true);
    expect(walks()).toBe(before + 1);
  };
  const edit = async (table: string, key: string | undefined, change: (row: any) => void) => {
    const open = indexedDB.open('mokuro_drive_listing');
    await new Promise((resolve) => (open.onsuccess = resolve));
    const store = open.result.transaction(table, 'readwrite').objectStore(table);
    if (key === undefined) store.clear();
    else {
      const get = store.get(key);
      await new Promise((resolve) => (get.onsuccess = resolve));
      change(get.result);
      store.put(get.result);
    }
    await new Promise((resolve) => (store.transaction.oncomplete = resolve));
    open.result.close();
  };

  beforeEach(async () => {
    await reopen(false);
  });

  it('none saved', async () => {
    await forgetSavedListing();
    await walksInstead();
  });
  it('the position is gone', async () => {
    await edit('meta', 'listing', (m) => (m.position = ''));
    await walksInstead();
  });
  it('the rows are gone but the position is not', async () => {
    await edit('items', undefined, () => {});
    await walksInstead();
  });
  it('another format', async () => {
    await edit('meta', 'listing', (m) => (m.format = 0));
    await walksInstead();
  });
  it('the last walk is too old, or in the future', async () => {
    await edit('meta', 'listing', (m) => (m.walkedAt = Date.now() - SAVED_LISTING_MAX_AGE_MS - 1));
    await walksInstead();
    await edit('meta', 'listing', (m) => (m.walkedAt = Date.now() + 60_000));
    signedIn.create('x.txt', undefined);
    const before = walks();
    await reopen(true);
    expect(walks()).toBe(before + 1);
  });
  it('a damaged position, which Drive would answer without an error', async () => {
    await edit('meta', 'listing', (m) => (m.position = '1'));
    await walksInstead();
  });
  it('a position from beyond the end of the log', async () => {
    const own = (await loadSavedListing())!;
    await saveListing({ ...own, position: '999999' });
    await walksInstead();
  });
  it('a folder in one this app cannot see: not saved either', async () => {
    const hidden = signedIn.create('Manga', undefined, true);
    signedIn.change(hidden, { mine: false });
    signedIn.create('Series B', hidden, true);
    await walksInstead();
    expect(await loadSavedListing()).toBeNull();
    await walksAgain();
  });
  it('storage that never answers', async () => {
    const transaction = vi
      .spyOn(Dexie.prototype, 'transaction')
      .mockReturnValue(new Dexie.Promise(() => {}) as never);
    await saved();
    driveFilesCache.clear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const before = walks();
    const opening = driveFilesCache.fetchRemembered();
    await vi.advanceTimersByTimeAsync(LOAD_SAVED_TIMEOUT_MS);
    await opening;
    expect(walks()).toBe(before + 1);
    expect(driveFilesCache.isLoaded()).toBe(true);
    transaction.mockRestore();
    (driveFilesCache as unknown as { saving: Promise<unknown> }).saving = Promise.resolve();
  });
  it('a position Drive refuses', async () => {
    api.listChanges.mockRejectedValueOnce(Object.assign(new Error('bad token'), { status: 400 }));
    await walksInstead();
  });
  it('more changes than a walk would cost', async () => {
    api.listChanges.mockResolvedValueOnce(null);
    await walksInstead();
  });
  it('Drive does not say whose account it is', async () => {
    api.getAccountId.mockRejectedValueOnce(new Error('offline'));
    await walksInstead();
  });
  it('a folder that appeared cannot be looked into', async () => {
    const reader = [...signedIn.nodes.keys()][0];
    const hidden = signedIn.create('Series B', reader, true);
    signedIn.create('Vol 1.cbz', hidden);
    const list = api.listFiles.getMockImplementation()!;
    api.listFiles.mockImplementationOnce(async () => {
      throw Object.assign(new Error('not found'), { status: 404 });
    });
    const before = walks();
    const view = await reopen(true);
    expect(list).toBeDefined();
    expect(walks()).toBe(before + 1);
    expect(view.files['Series B']).toHaveLength(1);
  });
  it('storage that does not work', async () => {
    const open = vi.spyOn(indexedDB, 'open').mockImplementation(() => {
      throw new Error('no storage');
    });
    await forgetSavedListing();
    await walksInstead();
    open.mockRestore();
  });

  it('another account: never its files, and its own listing replaces the saved one', async () => {
    const first = signedIn;
    signedIn = new Account('someone else', false);
    const theirs = signedIn.create('mokuro-reader', undefined, true);
    signedIn.create('volume-data.json', theirs);
    const view = await reopen(true);
    expect(view.groups).toEqual(['volume-data.json']);
    expect(view.root).toBe(theirs);
    expect((await loadSavedListing())?.account).toBe('someone else');
    signedIn = first;
    expect((await reopen(true)).groups).toContain('Series A');
  });

  it('the account changes while the changes are read', async () => {
    const other = new Account('someone else', false);
    other.create('mokuro-reader', undefined, true);
    api.listChanges.mockImplementationOnce(async (position) => {
      const answer = signedIn.changes(position);
      signedIn = other;
      return answer;
    });
    expect((await reopen(true)).groups).toEqual([]);
  });

  it('the account changes while the position is asked: nothing is saved', async () => {
    await forgetSavedListing();
    const other = new Account('someone else', false);
    other.create('mokuro-reader', undefined, true);
    api.getStartPageToken.mockImplementationOnce(async () => {
      const position = String(signedIn.log.length);
      signedIn = other;
      return position;
    });
    await reopen(false);
    expect(await loadSavedListing()).toBeNull();
  });

  it('an auth failure lists nothing and signs in once', async () => {
    api.getAccountId.mockRejectedValueOnce(Object.assign(new Error('401'), { kind: 'auth' }));
    await saved();
    driveFilesCache.clear();
    const before = walks();
    await driveFilesCache.fetchRemembered();
    expect(walks()).toBe(before);
    expect(driveFilesCache.isLoaded()).toBe(false);
  });

  it('signing out drops it, also when a walk ends just then', async () => {
    let end!: () => void;
    api.listFiles.mockImplementationOnce(async (query) => {
      await new Promise<void>((resolve) => (end = resolve));
      return signedIn.list(query, order);
    });
    const walk = driveFilesCache.fetch();
    await vi.waitFor(() => expect(end).toBeDefined());
    const forgotten = driveFilesCache.forgetSaved();
    end();
    await Promise.all([walk, forgotten]);
    await saved();
    expect(await loadSavedListing()).toBeNull();
  });
  it.each([
    ['signed out', () => localStorage.removeItem('gdrive_has_authenticated')],
    ['chose another provider', () => localStorage.setItem('active_cloud_provider', 'mega')],
    ['signed out and somebody else in', () => noteSignOut()]
  ])('another tab %s: this one does not save it again', async (_, elsewhere) => {
    const own = (await loadSavedListing())!;
    elsewhere();
    await saveChanges(own, { position: '999', items: own.items }, '0');
    expect((await loadSavedListing())?.position).toBe(own.position);
    await forgetSavedListing();
    await driveFilesCache.fetch();
    await saved();
    expect(await loadSavedListing()).toBeNull();
  });
  it('after the sign-out and a new sign-in it is saved again', async () => {
    await driveFilesCache.forgetSaved();
    await driveFilesCache.fetch();
    await saved();
    expect(await loadSavedListing()).toBeNull();
    await reopen(false); // Connect clears the cache first
    expect((await loadSavedListing())?.account).toBe('me');
  });
  it('signing out does not wait for storage that hangs', async () => {
    const cache = driveFilesCache as unknown as { saving: Promise<unknown> };
    await saved();
    cache.saving = new Promise(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const out = driveFilesCache.forgetSaved();
    await vi.advanceTimersByTimeAsync(LOAD_SAVED_TIMEOUT_MS);
    await out;
    cache.saving = Promise.resolve();
  });
});

describe('saving', () => {
  const listing = (position: string, ids: string[]): SavedListing => ({
    account: 'me',
    position,
    walkedAt: 1000 + Date.now() - 5000,
    root: null,
    items: new Map(ids.map((id) => [id, { id, name: id, mimeType: 'x' }]))
  });

  it('changes go only onto the listing they were read for (two tabs)', async () => {
    const base = listing('10', ['a', 'b']);
    await saveListing(base);
    const mine = (await loadSavedListing())!;
    const theirs = (await loadSavedListing())!;
    const rows = (from: SavedListing, id: string) =>
      new Map([...from.items, ['b', { id: 'b', name: id, mimeType: 'x' }]]);
    await saveChanges(mine, { position: '20', items: rows(mine, 'c') });
    await saveChanges(theirs, { position: '15', items: rows(theirs, 'd') });
    const now = (await loadSavedListing())!;
    expect(now.position).toBe('20');
    expect(now.items.get('b')?.name).toBe('c');
  });

  it('a save that breaks off leaves the older listing whole', async () => {
    const base = listing('10', ['a', 'b']);
    await saveListing(base);
    const broken = listing('20', ['c']);
    broken.items.set('bad', { id: 'bad', name: (() => {}) as unknown as string, mimeType: 'x' });
    await saveListing(broken);
    const now = (await loadSavedListing())!;
    expect(now.position).toBe('10');
    expect([...now.items.keys()].sort()).toEqual(['a', 'b']);
  });

  it('two tabs in any order of reads and saves never end wrong', async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = random(seed * 77);
      const account = new Account('a', seed % 2 === 0);
      for (let i = 20; i > 0; i--) account.step(r);
      const walk = (): SavedListing => ({
        account: 'a',
        walkedAt: Date.now() - r.below(1000),
        root: null,
        position: String(account.log.length),
        items: byId(account.list('', r))
      });
      const first = walk();
      if (unseenParents(first.items).size > 0) continue;
      await saveListing(first);
      const tabs: (SavedListing | null)[] = [null, null];
      for (let i = 0; i < 25; i++) {
        for (let n = r.below(4); n > 0; n--) account.step(r);
        const tab = r.below(2);
        const held = tabs[tab];
        if (!held) tabs[tab] = r.chance(0.2) ? walk() : await loadSavedListing();
        else if (r.chance(0.2)) {
          await saveListing(held);
          tabs[tab] = null;
        } else {
          const feed = account.changes(held.position);
          const items = await applyChanges(held.items, feed.changes, async (ids) =>
            account.list(ids.map((id) => `'${id}' in parents`).join(), r)
          );
          await saveChanges(held, { position: feed.newStartPageToken, items });
          tabs[tab] = null;
        }
      }
      const end = (await loadSavedListing())!;
      const feed = account.changes(end.position);
      const items = await applyChanges(end.items, feed.changes, async (ids) =>
        account.list(ids.map((id) => `'${id}' in parents`).join(), r)
      );
      expect(sorted(items), `seed ${seed}`).toEqual(sorted(byId(account.list('', r))));
    }
  }, 30_000);
});

describe('the background check', () => {
  const MINUTE = 60_000;
  /** Open with a walk `age` old. */
  async function openWithWalk(age: number) {
    await reopen(false);
    const own = (await loadSavedListing())!;
    await saveListing({ ...own, walkedAt: Date.now() - age });
    driveFilesCache.clear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await driveFilesCache.fetchRemembered();
  }

  it('walks a day-old account again after the start, and nothing waits for it', async () => {
    await openWithWalk(LISTING_CHECK_AGE_MS + MINUTE);
    // Something the change list never told.
    const lost = signedIn.create('Vol 7.cbz', [...signedIn.nodes.values()][1].id);
    signedIn.log.pop();
    const before = walks();
    expect(driveFilesCache.has('Series A/Vol 7.cbz')).toBe(false);
    vi.advanceTimersByTime(LISTING_CHECK_DELAY_MS);
    expect(driveFilesCache.isFetching()).toBe(false);
    vi.useRealTimers();
    await vi.waitFor(() => expect(driveFilesCache.has('Series A/Vol 7.cbz')).toBe(true));
    expect(walks()).toBe(before + 1);
    await vi.waitFor(async () => expect((await loadSavedListing())?.items.has(lost)).toBe(true));
  });

  it('leaves the cache alone when Drive gives the walk no position', async () => {
    await openWithWalk(LISTING_CHECK_AGE_MS + MINUTE);
    signedIn.create('Vol 7.cbz', [...signedIn.nodes.values()][1].id);
    await driveFilesCache.refreshFromChanges();
    api.getStartPageToken.mockRejectedValueOnce(Object.assign(new Error('503'), { status: 503 }));
    api.listFiles.mockResolvedValueOnce([]);
    vi.advanceTimersByTime(LISTING_CHECK_DELAY_MS);
    vi.useRealTimers();
    await saved();
    await saved();
    expect(driveFilesCache.has('Series A/Vol 7.cbz')).toBe(true);
    expect(driveFilesCache.changeFeedUsable()).toBe(true);
  });

  it('takes back nothing the change list has brought, also when Drive is then gone', async () => {
    await openWithWalk(LISTING_CHECK_AGE_MS + MINUTE);
    let go!: () => void;
    api.listFiles.mockImplementationOnce(async (query) => {
      const early = signedIn.list(query, order);
      await new Promise<void>((resolve) => (go = resolve));
      return early;
    });
    vi.advanceTimersByTime(LISTING_CHECK_DELAY_MS);
    vi.useRealTimers();
    await vi.waitFor(() => expect(go).toBeDefined());
    signedIn.create('Vol 7.cbz', [...signedIn.nodes.values()][1].id);
    await driveFilesCache.refreshFromChanges();
    const shown: boolean[] = [];
    const stop = driveFilesCache.store.subscribe(() =>
      shown.push(driveFilesCache.has('Series A/Vol 7.cbz'))
    );
    api.listChanges.mockRejectedValue(new Error('offline'));
    go();
    for (let i = 0; i < 4; i++) await saved();
    stop();
    expect(shown).not.toContain(false);
    expect(driveFilesCache.has('Series A/Vol 7.cbz')).toBe(true);
  });

  it.each([
    ['once: the check reads again', 1, true],
    ['each time: the check gives up', 9, false]
  ])('the feed is read past the check %s', async (_, times, installed) => {
    await openWithWalk(LISTING_CHECK_AGE_MS + MINUTE);
    await vi.advanceTimersByTimeAsync(SECOND_LOOK_MS);
    await driveFilesCache.refreshFromChanges();
    const series = [...signedIn.nodes.values()][1].id;
    signedIn.create('lost.cbz', series); // the change list never told
    signedIn.log.pop();
    const from = Number((await loadSavedListing())!.position);
    let left = times;
    let inner = false;
    // The check's own read answers, then another device writes and the feed brings it.
    api.listChanges.mockImplementation(async (position) => {
      const early = signedIn.changes(position);
      if (inner || left === 0) return early;
      left--;
      inner = true;
      signedIn.create(`Vol 8${left}.cbz`, series);
      await driveFilesCache.refreshFromChanges();
      inner = false;
      return early;
    });
    const shown: number[] = [];
    vi.advanceTimersByTime(LISTING_CHECK_DELAY_MS);
    vi.useRealTimers();
    const stop = driveFilesCache.store.subscribe(() =>
      shown.push(driveFilesCache.getBySeries('Series A').length)
    );
    for (let i = 0; i < 12; i++) await saved();
    stop();
    expect(signedIn.log.length).toBeGreaterThan(from);
    expect([...shown].sort((a, b) => a - b)).toEqual(shown); // nothing was taken back
    expect(driveFilesCache.has('Series A/lost.cbz')).toBe(installed);
    expect(driveFilesCache.getBySeries('Series A').length).toBe(
      signedIn.list('', order).filter((f) => f.name.endsWith('.cbz')).length - (installed ? 0 : 1)
    );
  });

  it('leaves a younger listing alone', async () => {
    await openWithWalk(LISTING_CHECK_AGE_MS / 2);
    const before = walks();
    vi.advanceTimersByTime(LISTING_CHECK_DELAY_MS);
    vi.useRealTimers();
    await saved();
    expect(walks()).toBe(before);
  });

  it('a folder renamed twice while it walks ends with its last name', async () => {
    await openWithWalk(LISTING_CHECK_AGE_MS + MINUTE);
    const series = [...signedIn.nodes.values()][1].id;
    let go!: () => void;
    api.listFiles.mockImplementationOnce(async (query) => {
      await new Promise<void>((resolve) => (go = resolve));
      return signedIn.list(query, order);
    });
    vi.advanceTimersByTime(LISTING_CHECK_DELAY_MS);
    vi.useRealTimers();
    await vi.waitFor(() => expect(go).toBeDefined());
    signedIn.change(series, { name: 'Series B' });
    await driveFilesCache.refreshFromChanges();
    signedIn.change(series, { name: 'Series C' });
    go();
    await vi.waitFor(() => expect(driveFilesCache.has('Series C/Vol 1.cbz')).toBe(true));
    await saved();
    expect(driveFilesCache.getBySeries('Series B')).toEqual([]);
  });

  it('never runs on an expired token: nobody asked for a sign-in', async () => {
    await openWithWalk(LISTING_CHECK_AGE_MS + MINUTE);
    api.tokenLasts.mockReturnValue(false);
    api.listFiles.mockClear();
    api.getStartPageToken.mockClear();
    api.listChanges.mockClear();
    await vi.advanceTimersByTimeAsync(LISTING_CHECK_DELAY_MS);
    vi.useRealTimers();
    await saved();
    expect(api.listFiles).not.toHaveBeenCalled();
    expect(api.getStartPageToken).not.toHaveBeenCalled();
    expect(api.listChanges).not.toHaveBeenCalled();
    api.tokenLasts.mockReturnValue(true);
  });

  it('keeps what this app and the change list did while it walked', async () => {
    await openWithWalk(LISTING_CHECK_AGE_MS + MINUTE);
    const series = [...signedIn.nodes.values()][1].id;
    const old = [...signedIn.nodes.values()][2].id;
    let go!: () => void;
    api.listFiles.mockImplementationOnce(async (query) => {
      const early = signedIn.list(query, order);
      await new Promise<void>((resolve) => (go = resolve));
      return early;
    });
    vi.advanceTimersByTime(LISTING_CHECK_DELAY_MS);
    vi.useRealTimers();
    await vi.waitFor(() => expect(go).toBeDefined());
    signedIn.create('Vol 2.cbz', series);
    signedIn.delete(old);
    await expect(driveFilesCache.refreshFromChanges()).resolves.toBe('applied');
    go();
    await vi.waitFor(() => expect(api.getStartPageToken).toHaveBeenCalledTimes(2));
    await saved();
    await saved();
    expect(driveFilesCache.has('Series A/Vol 2.cbz')).toBe(true);
    expect(driveFilesCache.has('Series A/Vol 1.cbz')).toBe(false);
  });
});

it('reads more pages of changes for a larger library', () => {
  expect(changePageLimit(0)).toBe(MIN_CHANGE_PAGES);
  expect(changePageLimit(4600)).toBe(MIN_CHANGE_PAGES);
  expect(changePageLimit(46_000)).toBe(130);
});
