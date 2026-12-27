import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env', () => ({ browser: true }));
vi.mock('./mega-cache', () => ({ megaCache: { fetch: vi.fn(async () => {}) } }));
vi.mock('../../cache-manager', () => ({
  cacheManager: { clearAll: vi.fn(), registerCache: vi.fn() }
}));

import { Storage } from 'megajs';
import { MegaProvider } from './mega-provider';
import { folderDeduplicator } from '../../folder-deduplicator';
import { CLIENT_SID, FakeMegaServer } from './mega-fake-server';
import { megaCore } from '../../core/providers/mega-core';
import { getUploadWorkerCredentials } from '../../../upload-worker-credentials';

// Duplicate `mokuro-reader` roots on MEGA, reproduced against REAL megajs over
// a fake MEGA backend (mega-fake-server.ts): the library's own request, sc
// long-poll, reload and tree import all run; only the HTTP is fake. Every
// assertion is about what ends up on the server or in the listing — what the
// user sees in MEGA and in the reader — not about how the provider gets there.

const realReload = (Storage.prototype as any).reload;

let server: FakeMegaServer;
let providers: MegaProvider[] = [];

beforeEach(() => {
  localStorage.clear();
  server = new FakeMegaServer().install();
  providers = [];
});

afterEach(async () => {
  for (const provider of providers) await provider.logout();
  server.uninstall();
});

/**
 * This device's provider, restored from its stored session the way the app
 * does on load. `loginBorn` makes it the Storage a fresh interactive login
 * leaves behind (megajs only marks a Storage 'ready' from login()).
 */
async function restoredProvider({ loginBorn = false } = {}): Promise<MegaProvider> {
  localStorage.setItem('mega_session', JSON.stringify(server.sessionBlob()));
  const provider = new MegaProvider();
  providers.push(provider);
  await provider.whenReady();
  expect(provider.isAuthenticated()).toBe(true);
  if (loginBorn) (provider as any).storage.status = 'ready';
  return provider;
}

const bytes = (text = 'payload') => Uint8Array.from(new TextEncoder().encode(text));

/** The library as the reader lists it, without forcing a reload. */
async function listed(provider: MegaProvider): Promise<string[]> {
  return (await provider.listCloudVolumes(true)).map((f) => f.path).sort();
}

describe('fake MEGA backend (harness sanity)', () => {
  it('a restored session lists a library another device uploaded, and uploads land on the server', async () => {
    const other = await server.otherDevice();
    await other.put('mokuro-reader/Ippo/Ippo 01.cbz');
    await other.put('mokuro-reader/volume-data.json', '{}');

    const provider = await restoredProvider();
    expect(await listed(provider)).toEqual(['Ippo/Ippo 01.cbz', 'volume-data.json']);

    await provider.uploadFile('Ippo/Ippo 02.cbz', bytes());
    const tree = await server.tree();
    expect(tree.paths()).toEqual([
      'mokuro-reader',
      'mokuro-reader/Ippo',
      'mokuro-reader/Ippo/Ippo 01.cbz',
      'mokuro-reader/Ippo/Ippo 02.cbz',
      'mokuro-reader/volume-data.json'
    ]);
  });

  it('downloads a file another device uploaded, content intact', async () => {
    const other = await server.otherDevice();
    await other.put('mokuro-reader/volume-data.json', '{"vol":{"progress":7}}');
    const provider = await restoredProvider();

    const [file] = await provider.listCloudVolumes(true);
    const blob = await provider.downloadFile(file);

    expect(await blob.text()).toBe('{"vol":{"progress":7}}');
  });

  it("applies another device's changes through the sc stream", async () => {
    const other = await server.otherDevice();
    await other.put('mokuro-reader/Ippo/Ippo 01.cbz');
    const provider = await restoredProvider();

    await (await server.otherDevice()).put('mokuro-reader/Ippo/Ippo 02.cbz');
    await server.flush();

    expect(await listed(provider)).toEqual(['Ippo/Ippo 01.cbz', 'Ippo/Ippo 02.cbz']);
    expect(server.openPolls()).toBe(1);
  });
});

describe('T1 (V1): a tree reload must never leave a window where the library looks absent', () => {
  it('uploads made while the reload is in flight go into the existing library — one root, no duplicates', async () => {
    const other = await server.otherDevice();
    await other.put('mokuro-reader/SeriesA/a.cbz');
    const provider = await restoredProvider({ loginBorn: true });

    // A catalog refresh reloads the tree; MEGA answers slowly.
    const held = server.holdNextFullLoad();
    const listing = provider.listCloudVolumes(false);
    await held.arrived;

    // Meanwhile a backup run uploads progress and a new series.
    const progress = provider.uploadFile('volume-data.json', bytes('{}'));
    const volume = provider.uploadFile('SeriesB/x.cbz', bytes());
    await server.flush();
    held.release();
    await Promise.allSettled([listing, progress, volume]);

    const tree = await server.tree();
    expect(tree.paths()).toEqual([
      'mokuro-reader',
      'mokuro-reader/SeriesA',
      'mokuro-reader/SeriesA/a.cbz',
      'mokuro-reader/SeriesB',
      'mokuro-reader/SeriesB/x.cbz',
      'mokuro-reader/volume-data.json'
    ]);
  });
});

describe('T3 (V3): a restored session can create the library folder', () => {
  it('the first upload on an account with no mokuro-reader folder creates it and succeeds', async () => {
    // A page reload restores the session from the stored token (no login).
    const provider = await restoredProvider();

    await expect(provider.uploadFile('volume-data.json', bytes('{}'))).resolves.toMatchObject({
      fileId: expect.any(String)
    });

    const tree = await server.tree();
    expect(tree.paths()).toEqual(['mokuro-reader', 'mokuro-reader/volume-data.json']);
  });
});

describe('T4 (V4): reloading the tree does not multiply the server-change stream', () => {
  async function libraryReloadedTwice() {
    const other = await server.otherDevice();
    // 'Other' is a non-library folder beside the library at the Cloud Drive root.
    await other.mkdir(server.rootHandle, 'Other');
    await other.put('mokuro-reader/SeriesA/a.cbz');
    await other.put('mokuro-reader/SeriesB/b.cbz');
    await other.put('mokuro-reader/SeriesC/c.cbz');
    const provider = await restoredProvider({ loginBorn: true });
    // Two catalog refreshes, each a full tree reload.
    await provider.listCloudVolumes(false);
    await provider.listCloudVolumes(false);
    await server.flush();
    return { provider, other };
  }

  it('keeps at most one server-change long-poll open for the session', async () => {
    await libraryReloadedTwice();

    expect(server.openPolls()).toBeLessThanOrEqual(1);
  });

  it('another device deleting one series leaves every other series listed', async () => {
    const { provider, other } = await libraryReloadedTwice();

    await other.delete(other.node('mokuro-reader/SeriesA').nodeId);
    await server.flush();

    expect(await listed(provider)).toEqual(['SeriesB/b.cbz', 'SeriesC/c.cbz']);
  });

  it('another device deleting an unrelated folder does not make the library look gone (no second root)', async () => {
    const { provider, other } = await libraryReloadedTwice();

    await other.delete(other.node('Other').nodeId);
    await server.flush();
    await provider.uploadFile('volume-data.json', bytes('{}'));

    const tree = await server.tree();
    expect(tree.paths()).toEqual([
      'mokuro-reader',
      'mokuro-reader/SeriesA',
      'mokuro-reader/SeriesA/a.cbz',
      'mokuro-reader/SeriesB',
      'mokuro-reader/SeriesB/b.cbz',
      'mokuro-reader/SeriesC',
      'mokuro-reader/SeriesC/c.cbz',
      'mokuro-reader/volume-data.json'
    ]);
    expect(await listed(provider)).toEqual([
      'SeriesA/a.cbz',
      'SeriesB/b.cbz',
      'SeriesC/c.cbz',
      'volume-data.json'
    ]);
  });
});

describe('T5 (V4): one unexpected server-change packet does not freeze the tree', () => {
  it('a delete notice for a node this device never had does not stop later changes from arriving', async () => {
    const other = await server.otherDevice();
    await other.put('mokuro-reader/Ippo/Ippo 01.cbz');
    const provider = await restoredProvider();

    // E.g. another device's short-lived temp file, or a node already dropped here.
    server.pushPackets([{ a: 'd', n: 'NEVERSEEN' }]);
    await server.flush();
    await (await server.otherDevice()).put('mokuro-reader/Ippo/Ippo 02.cbz');
    await server.flush();

    expect(await listed(provider)).toEqual(['Ippo/Ippo 01.cbz', 'Ippo/Ippo 02.cbz']);
  });

  it('a dropped server-change poll is restarted, so later changes still arrive', async () => {
    await (await server.otherDevice()).put('mokuro-reader/Ippo/Ippo 01.cbz');
    const provider = await restoredProvider();

    server.failPolls(); // e.g. the connection dropped
    await (await server.otherDevice()).put('mokuro-reader/Ippo/Ippo 02.cbz');
    await vi.waitFor(() => expect(server.openPolls()).toBe(1), { timeout: 4000 });
    await (await server.otherDevice()).put('mokuro-reader/Ippo/Ippo 03.cbz');
    await server.flush();

    expect(await listed(provider)).toEqual([
      'Ippo/Ippo 01.cbz',
      'Ippo/Ippo 02.cbz',
      'Ippo/Ippo 03.cbz'
    ]);
  });

  it('a poll that dies after every reload backs off and stops, instead of reloading forever', async () => {
    await (await server.otherDevice()).put('mokuro-reader/Ippo/Ippo 01.cbz');
    const provider = await restoredProvider();
    const fullLoads = () =>
      server.requests.filter((r) => r.sid === CLIENT_SID && r.body.a === 'f' && !r.body.n).length;
    const before = fullLoads();

    vi.useFakeTimers();
    try {
      server.rejectPollsOf = CLIENT_SID; // /sc rejected, /cs fine
      server.failPolls();
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    } finally {
      vi.useRealTimers();
    }

    // 1 + 2 + 4 + 8 + 16 + 32 s of backoff: six reloads, then it waits for
    // the next load. Unbounded, it reloaded about once a second.
    expect(fullLoads() - before).toBe(6);
    expect(server.openPolls()).toBe(0);

    // The next load restarts the poll; once it answers, a later drop is
    // recovered from the start of the backoff again.
    server.rejectPollsOf = null;
    await provider.listCloudVolumes(false);
    await server.flush();
    expect(server.openPolls()).toBe(1);
    await (await server.otherDevice()).put('mokuro-reader/Ippo/Ippo 02.cbz');
    await server.flush();
    server.failPolls();
    await vi.waitFor(() => expect(server.openPolls()).toBe(1), { timeout: 4000 });
    expect(await listed(provider)).toEqual(['Ippo/Ippo 01.cbz', 'Ippo/Ippo 02.cbz']);
  });

  it('logging out stops the server-change poll', async () => {
    const provider = await restoredProvider();
    expect(server.openPolls()).toBe(1);

    await provider.logout();

    expect(server.openPolls()).toBe(0);
  });

  it('logging out ends the session on the server (real megajs sends sml for its sid)', async () => {
    const provider = await restoredProvider();
    const before = server.requests.length;

    await provider.logout();
    await provider.whenServerLogoutSettled();

    const sent = server.requests.slice(before);
    expect(sent.filter((req) => req.body.a === 'sml').map((req) => req.sid)).toEqual([CLIENT_SID]);
    expect(localStorage.getItem('mega_session')).toBeNull();
  });

  it('a tree refresh on the live session never ends it', async () => {
    const provider = await restoredProvider();

    await (provider as any).reinitialize();

    expect(server.requests.some((req) => req.body.a === 'sml')).toBe(false);
    expect(provider.isAuthenticated()).toBe(true);
  });
});

describe('a logout with requests in flight (megajs never answers them after close)', () => {
  /** The client session's next mkdir (a `p` creating a folder). */
  const holdNextMkdir = () =>
    server.hold((req) => req.sid === CLIENT_SID && req.body.a === 'p' && req.body.n?.[0]?.t === 1);

  it('a series mkdir in flight fails, and the next login uploads to that series', async () => {
    const provider = await restoredProvider();
    const held = holdNextMkdir();
    // The first upload of a new series: the backup creates its folder.
    const preparing = provider.prepareUploadTarget('Ippo');
    await held.arrived;

    await provider.logout();
    await expect(preparing).rejects.toMatchObject({ code: 'LOGGED_OUT' });

    // Back in on the same page: the ended session's mkdir is not joined.
    localStorage.setItem('mega_session', JSON.stringify(server.sessionBlob()));
    await provider.restorePersistedSession();
    expect(provider.isAuthenticated()).toBe(true);
    await provider.uploadFile('Ippo/Ippo 01.cbz', bytes());

    const tree = await server.tree();
    expect(tree.count('mokuro-reader/Ippo')).toBe(1);
    expect(tree.count('mokuro-reader/Ippo/Ippo 01.cbz')).toBe(1);
    held.release();
  });

  it('a library mkdir in flight does not hang the next login', async () => {
    // An empty drive: the startup restore creates the library folder.
    localStorage.setItem('mega_session', JSON.stringify(server.sessionBlob()));
    const held = holdNextMkdir();
    const provider = new MegaProvider();
    providers.push(provider);
    await held.arrived;

    await provider.logout();
    await provider.whenReady();
    // That mkdir never answered here; let the server forget it too, so the
    // next login's tree has no library either and must create one itself.
    for (const [handle, node] of server.nodes) {
      if (node.t === 1 && node.p === server.rootHandle) server.nodes.delete(handle);
    }

    localStorage.setItem('mega_session', JSON.stringify(server.sessionBlob()));
    await provider.restorePersistedSession();
    expect(provider.isAuthenticated()).toBe(true);
    expect((await server.tree()).count('mokuro-reader')).toBe(1);
    held.release();
  });

  it('a download in flight rejects instead of hanging', async () => {
    const other = await server.otherDevice();
    await other.put('mokuro-reader/volume-data.json', '{}');
    const provider = await restoredProvider();
    const [file] = await provider.listCloudVolumes(true);
    const held = server.hold((req) => req.sid === CLIENT_SID && req.body.a === 'g');
    const downloading = provider.downloadFile(file);
    await held.arrived;

    await provider.logout();

    await expect(downloading).rejects.toMatchObject({ code: 'LOGGED_OUT' });
    held.release();
  });

  it('a tree load in flight rejects instead of hanging', async () => {
    const provider = await restoredProvider();
    const held = server.holdNextFullLoad();
    const listing = provider.listCloudVolumes(false);
    await held.arrived;

    await provider.logout();

    await expect(listing).rejects.toMatchObject({ code: 'LIST_FAILED' });
    held.release();
  });

  it('a logout during the startup restore is a clean logout, not an expired session', async () => {
    localStorage.setItem('mega_session', JSON.stringify(server.sessionBlob()));
    const held = server.holdNextFullLoad();
    const provider = new MegaProvider();
    providers.push(provider);
    await held.arrived;

    await provider.logout();
    await provider.whenReady();
    held.release();
    await server.flush();

    expect(provider.isAuthenticated()).toBe(false);
    expect(provider.getStatus().needsAttention).toBe(false);
    expect(provider.getLastUsername()).toBeNull();
    expect(localStorage.getItem('active_cloud_provider')).toBeNull();
  });
});

describe('T6 (V5): writers and the deduplicator agree on which root is the library', () => {
  it('with two live roots, uploads go to the root the deduplicator keeps (the oldest)', async () => {
    const other = await server.otherDevice();
    // The server lists the newer root first.
    server.clock = 1_790_000_000;
    const newer = await other.mkdir(server.rootHandle, 'mokuro-reader');
    server.clock = 1_780_000_000;
    const older = await other.mkdir(server.rootHandle, 'mokuro-reader');
    await other.upload(await other.mkdir(older, 'SeriesA'), 'a.cbz');
    expect(newer).not.toBe(older);
    const provider = await restoredProvider({ loginBorn: true });

    await provider.uploadFile('volume-data.json', bytes('{}'));

    const tree = await server.tree();
    const [uploaded] = tree.find('mokuro-reader/volume-data.json');
    expect(uploaded.parent).toBe(older);
  });
});

describe('T7 (V6): merging duplicate roots never destroys content the server still has', () => {
  it('a file another device put in the duplicate root, not yet known here, survives the merge', async () => {
    const other = await server.otherDevice();
    server.clock = 1_780_000_000;
    const older = await other.mkdir(server.rootHandle, 'mokuro-reader');
    await other.upload(await other.mkdir(older, 'SeriesA'), 'a.cbz');
    server.clock = 1_790_000_000;
    const newer = await other.mkdir(server.rootHandle, 'mokuro-reader');
    await other.upload(await other.mkdir(newer, 'SeriesB'), 'b.cbz');
    const provider = await restoredProvider({ loginBorn: true });

    // Another device's backup lands in the duplicate root; its sc packet has
    // not reached this device yet.
    await server.withholdSc(async () => {
      const late = await server.otherDevice();
      await late.upload(await late.mkdir(newer, 'SeriesC'), 'c.cbz');
    });

    await folderDeduplicator.deduplicateAll('mega', provider.getFolderOperations());
    await server.flush();

    // One library holding all three series, whichever root survived.
    const tree = await server.tree();
    expect(tree.paths()).toEqual([
      'mokuro-reader',
      'mokuro-reader/SeriesA',
      'mokuro-reader/SeriesA/a.cbz',
      'mokuro-reader/SeriesB',
      'mokuro-reader/SeriesB/b.cbz',
      'mokuro-reader/SeriesC',
      'mokuro-reader/SeriesC/c.cbz'
    ]);
  });
});

describe('T7b (V6): the merge is decided by the server, whatever it answers', () => {
  async function twoRoots() {
    const other = await server.otherDevice();
    server.clock = 1_780_000_000;
    const older = await other.mkdir(server.rootHandle, 'mokuro-reader');
    await other.upload(await other.mkdir(older, 'SeriesA'), 'a.cbz');
    server.clock = 1_790_000_000;
    const newer = await other.mkdir(server.rootHandle, 'mokuro-reader');
    await other.upload(await other.mkdir(newer, 'SeriesB'), 'b.cbz');
    return { older, newer };
  }
  const fullLoads = () =>
    server.requests.filter((r) => r.sid === CLIENT_SID && r.body.a === 'f' && !r.body.n).length;

  it('a server that answers a subtree query with the whole tree still gets its duplicate root merged away', async () => {
    await twoRoots();
    server.subtreeFetchReturnsAll = true;
    const provider = await restoredProvider({ loginBorn: true });

    await folderDeduplicator.deduplicateAll('mega', provider.getFolderOperations());
    await server.flush();

    const tree = await server.tree();
    expect(tree.paths()).toEqual([
      'mokuro-reader',
      'mokuro-reader/SeriesA',
      'mokuro-reader/SeriesA/a.cbz',
      'mokuro-reader/SeriesB',
      'mokuro-reader/SeriesB/b.cbz'
    ]);
  });

  it('a duplicate the server never reports empty is kept, and the run stops after one reload', async () => {
    const { newer } = await twoRoots();
    const provider = await restoredProvider({ loginBorn: true });
    // E.g. another device keeps writing into it.
    vi.spyOn(provider as any, 'serverFolderContentCount').mockResolvedValue(1);
    const before = fullLoads();

    await folderDeduplicator.deduplicateAll('mega', provider.getFolderOperations());

    expect(fullLoads() - before).toBe(1);
    expect((await server.tree()).byHandle(newer)).toBeDefined();
  });
});

describe('T8 (V7): a series folder resolved before a tree rebuild is still recognised after it', () => {
  it('a re-upload that straddles a rebuild replaces the existing copy in the same series folder', async () => {
    const other = await server.otherDevice();
    await other.put('mokuro-reader/Ippo/Ippo 01.cbz', 'old');
    const provider = await restoredProvider({ loginBorn: true });

    // The payload is read after the target folder is resolved; hold it there.
    let reached!: () => void;
    let open!: () => void;
    const atGate = new Promise<void>((r) => (reached = r));
    const gate = new Promise<void>((r) => (open = r));
    class GatedBlob extends Blob {
      async arrayBuffer(): Promise<ArrayBuffer> {
        reached();
        await gate;
        return super.arrayBuffer();
      }
    }
    const upload = provider.uploadFile('Ippo/Ippo 01.cbz', new GatedBlob(['new']));
    await atGate;

    // A catalog refresh rebuilds the tree to completion meanwhile.
    await provider.listCloudVolumes(false);
    open();
    await upload;

    const tree = await server.tree();
    expect(tree.paths()).toEqual([
      'mokuro-reader',
      'mokuro-reader/Ippo',
      'mokuro-reader/Ippo/Ippo 01.cbz'
    ]);
  });
});

describe('T9 (V4): an sc batch is sanitized in order, as megajs applies it', () => {
  // Real MEGA answers a poll that fell behind (a sleeping device, the first
  // poll after a snapshot) with every action since its sequence number in ONE
  // batch; later packets there depend on earlier ones.

  it('a volume moved into a folder created earlier in the same batch stays listed, in its new folder', async () => {
    const other = await server.otherDevice();
    const volume = await other.put('mokuro-reader/Old/v1.cbz');
    const provider = await restoredProvider();
    expect(await listed(provider)).toEqual(['Old/v1.cbz']);

    const release = await server.withholdSc(
      async () => {
        const renamed = await other.mkdir(other.node('mokuro-reader').nodeId, 'New');
        await other.move(volume, renamed);
      },
      { oneBatch: true }
    );
    release();
    await server.flush();

    expect(await listed(provider)).toEqual(['New/v1.cbz']);
  });

  it('a folder and a node moved into it, delivered in one packet, are both applied', async () => {
    const other = await server.otherDevice();
    const volume = await other.put('mokuro-reader/Old/v1.cbz');
    const provider = await restoredProvider();

    let renamed = '';
    await server.withholdSc(async () => {
      renamed = await other.mkdir(other.node('mokuro-reader').nodeId, 'New');
      await other.move(volume, renamed);
    });
    server.pushPackets([
      { a: 'd', n: volume, m: 1 },
      { a: 't', t: { f: [server.nodes.get(renamed), server.nodes.get(volume)] } }
    ]);
    await server.flush();

    expect(await listed(provider)).toEqual(['New/v1.cbz']);
  });

  it('a file created and deleted within one batch is not listed as live', async () => {
    const other = await server.otherDevice();
    await other.put('mokuro-reader/Ippo/Ippo 01.cbz');
    const provider = await restoredProvider();

    let kept = '';
    const release = await server.withholdSc(
      async () => {
        const library = other.node('mokuro-reader').nodeId;
        // Another device rewrites its progress file twice (replace-uploads).
        const first = await other.upload(library, 'volume-data.json', '1');
        await other.delete(first);
        kept = await other.upload(library, 'volume-data.json', '2');
      },
      { oneBatch: true }
    );
    release();
    await server.flush();

    const volumes = await provider.listCloudVolumes(true);
    expect(volumes.map((f) => f.path).sort()).toEqual(['Ippo/Ippo 01.cbz', 'volume-data.json']);
    expect(volumes.find((f) => f.path === 'volume-data.json')?.fileId).toBe(kept);
  });
});

describe('removing a series folder: the Rubbish Bin, never a permanent delete', () => {
  /** Names of what sits directly in the account's Rubbish Bin, and in `folder` there. */
  async function binned(folder?: string): Promise<string[]> {
    const { trash } = await server.freshStorage();
    const holder = folder ? trash.children?.find((c: any) => c.name === folder) : trash;
    return (holder?.children ?? []).map((c: any) => c.name).sort();
  }

  it("deleteSeriesFolder keeps the user's own files recoverable, and a new backup gets a live folder", async () => {
    const other = await server.otherDevice();
    await other.put('mokuro-reader/Ippo/Ippo 01.cbz');
    await other.put('mokuro-reader/Ippo/my notes.txt');
    const provider = await restoredProvider();

    await provider.deleteSeriesFolder('Ippo');

    expect(await binned()).toEqual(['Ippo']);
    expect(await binned('Ippo')).toEqual(['Ippo 01.cbz', 'my notes.txt']);
    expect(await listed(provider)).toEqual([]);

    await provider.uploadFile('Ippo/Ippo 02.cbz', bytes());
    expect((await server.tree()).paths()).toEqual([
      'mokuro-reader',
      'mokuro-reader/Ippo',
      'mokuro-reader/Ippo/Ippo 02.cbz'
    ]);
    expect(await binned('Ippo')).toEqual(['Ippo 01.cbz', 'my notes.txt']);
  });

  it('says so when the series lies in another library folder: its files are deleted one by one then', async () => {
    const other = await server.otherDevice();
    await other.put('mokuro-reader/Ippo/Ippo 01.cbz');
    await other.put('Old/mokuro-reader/Fate/Vol 1.cbz');
    const provider = await restoredProvider();
    expect(await listed(provider)).toEqual(['Fate/Vol 1.cbz', 'Ippo/Ippo 01.cbz']);

    await expect(provider.deleteSeriesFolder('Fate')).rejects.toMatchObject({
      code: 'FOLDER_NOT_FOUND'
    });

    expect(await binned()).toEqual([]);
  });

  it('removeDirectoryIfEmpty bins the emptied folder', async () => {
    const other = await server.otherDevice();
    await other.put('mokuro-reader/Ippo/Ippo 01.cbz');
    const provider = await restoredProvider();
    const [file] = await provider.listCloudVolumes(true);
    await provider.renameFile(file, 'Hajime/Ippo 01.cbz');

    await provider.removeDirectoryIfEmpty('Ippo');

    expect(await binned()).toEqual(['Ippo']);
    expect(await listed(provider)).toEqual(['Hajime/Ippo 01.cbz']);
  });

  // A backup as the queue sends it: credentials from the main thread, then the
  // upload worker with its own MEGA session and tree (one per `sid`).
  let workers = 0;
  function uploadWorker(provider: MegaProvider) {
    const sid = `upload-worker-${++workers}`;
    return {
      credentials: async (seriesTitle: string) => {
        const target = await getUploadWorkerCredentials(provider, seriesTitle);
        const session = { ...JSON.parse(target.megaSession), sid };
        return { ...target, megaSession: JSON.stringify(session) };
      },
      upload: (seriesTitle: string, filename: string, credentials: Record<string, unknown>) =>
        megaCore.uploadFile({ seriesTitle, filename, blob: new Blob(['payload']), credentials })
    };
  }

  it('a backup after a series delete, in the same session, goes to a live folder', async () => {
    const provider = await restoredProvider();
    const worker = uploadWorker(provider);
    await worker.upload('Ippo', 'Ippo 01.cbz', await worker.credentials('Ippo'));
    await server.flush();

    await provider.deleteSeriesFolder('Ippo');
    await worker.upload('Ippo', 'Ippo 02.cbz', await worker.credentials('Ippo'));

    expect((await server.tree()).paths()).toContain('mokuro-reader/Ippo/Ippo 02.cbz');
    expect(await binned('Ippo')).toEqual(['Ippo 01.cbz']);
  });

  it('an upload whose folder was binned before it started fails, and the retry goes to a live folder', async () => {
    const provider = await restoredProvider();
    const worker = uploadWorker(provider);
    const credentials = await worker.credentials('Ippo');
    await provider.deleteSeriesFolder('Ippo');

    await expect(worker.upload('Ippo', 'Ippo 01.cbz', credentials)).rejects.toThrow(/Rubbish Bin/);
    await worker.upload('Ippo', 'Ippo 01.cbz', await worker.credentials('Ippo'));

    expect((await server.tree()).paths()).toEqual([
      'mokuro-reader',
      'mokuro-reader/Ippo',
      'mokuro-reader/Ippo/Ippo 01.cbz'
    ]);
    expect(await binned('Ippo')).toEqual([]);
  });

  it('an upload that landed in the bin (the worker tree is older) fails, never reported as backed up', async () => {
    const provider = await restoredProvider();
    const worker = uploadWorker(provider);
    await worker.upload('Ippo', 'Ippo 01.cbz', await worker.credentials('Ippo'));
    await server.flush();
    const credentials = await worker.credentials('Ippo');
    await provider.deleteSeriesFolder('Ippo');

    await expect(worker.upload('Ippo', 'Ippo 02.cbz', credentials)).rejects.toThrow(/Rubbish Bin/);

    // The retry asks for the folder again and lands.
    await worker.upload('Ippo', 'Ippo 02.cbz', await worker.credentials('Ippo'));
    expect((await server.tree()).paths()).toContain('mokuro-reader/Ippo/Ippo 02.cbz');
  });

  /** Another device (MEGA's own app) bins a folder, and this device hears nothing of it. */
  async function binUnheard(path: string): Promise<void> {
    const app = await server.otherDevice();
    await server.withholdSc(() => app.move(app.node(path).nodeId, server.trashHandle));
  }

  // A page that slept while MEGA's own app deleted the folder: the server-change
  // poll is open but nothing came through it, so this device's tree is older.
  describe('a backup after a sleep in which another device binned the folder', () => {
    const SLEPT_MS = 20_000;
    let now: ReturnType<typeof vi.spyOn>;

    async function slept(path: string) {
      const other = await server.otherDevice();
      await other.put('mokuro-reader/Ippo/Ippo 01.cbz');
      const provider = await restoredProvider();
      // Its worker is still running, with a tree from before the sleep.
      const worker = uploadWorker(provider);
      await worker.upload('Berserk', 'Berserk 01.cbz', await worker.credentials('Berserk'));
      await server.flush();
      await binUnheard(path);
      const woke = Date.now() + SLEPT_MS;
      now = vi.spyOn(Date, 'now').mockImplementation(() => woke);
      server.listChildrenFirst = true;
      return { provider, worker };
    }

    afterEach(() => now.mockRestore());

    async function serverPaths(): Promise<string[]> {
      server.listChildrenFirst = false; // the observer needs its parents first
      return (await server.tree()).paths();
    }

    it.each(['mokuro-reader/Ippo', 'mokuro-reader'])(
      '%s in the bin: the upload lands in a live folder at the first try',
      async (path) => {
        const { worker } = await slept(path);

        const credentials: Record<string, any> = await worker.credentials('Ippo');
        await worker.upload('Ippo', 'Ippo 02.cbz', credentials);

        const paths = await serverPaths();
        const given = (await server.tree()).byHandle(credentials.megaSeriesFolderNodeId);
        expect(given?.path).toBe('mokuro-reader/Ippo');
        expect(paths.filter((p) => !p.includes('Berserk'))).toEqual([
          'mokuro-reader',
          'mokuro-reader/Ippo',
          'mokuro-reader/Ippo/Ippo 02.cbz'
        ]);
      }
    );

    describe('and it holds a page folder', () => {
      async function sleptWithPages(binned?: string) {
        await (await server.otherDevice()).put('mokuro-reader/Ippo/Ippo 02/001.jpg');
        const provider = await restoredProvider();
        await server.flush();
        if (binned) await binUnheard(binned);
        const woke = Date.now() + SLEPT_MS;
        now = vi.spyOn(Date, 'now').mockImplementation(() => woke);
        const [folder] = (await provider.listSeriesFolder('Ippo')).pageFolders;
        return { provider, folder };
      }
      const ofClient = () =>
        server.requests.filter((r) => r.sid === CLIENT_SID && r.body.a === 'f');

      it.each(['mokuro-reader/Ippo/Ippo 02', 'mokuro-reader/Ippo', 'mokuro-reader'])(
        '%s in the bin: who deletes or reports by its pages hears that it is gone',
        async (path) => {
          const { provider, folder } = await sleptWithPages(path);
          expect(folder.path).toBe('Ippo/Ippo 02');
          await expect(provider.pages.listPages(folder, { confirm: true })).rejects.toMatchObject({
            reason: 'gone'
          });
          // The tree is a new one: the next try does not find it.
          expect((await provider.listSeriesFolder('Ippo')).pageFolders).toEqual([]);
        }
      );

      it('one that is still there costs a few small requests, and a reader none', async () => {
        const { provider, folder } = await sleptWithPages();
        const before = ofClient().length;
        expect(await provider.pages.listPages(folder)).toHaveLength(1);
        expect(ofClient()).toHaveLength(before);
        expect(await provider.pages.listPages(folder, { confirm: true })).toHaveLength(1);
        const asked = ofClient().slice(before);
        expect(asked.length).toBeGreaterThan(0);
        expect(asked.filter((r) => !r.body.n)).toEqual([]);
      });
    });

    it('volumes prepared together load the tree once', async () => {
      const { provider } = await slept('mokuro-reader/Ippo');
      const fullLoads = () =>
        server.requests.filter((r) => r.sid === CLIENT_SID && r.body.a === 'f' && !r.body.n).length;
      const before = fullLoads();

      await Promise.all(['Ippo', 'Hajime', 'Berserk'].map((s) => provider.prepareUploadTarget(s)));

      expect(fullLoads() - before).toBe(1);
      expect((await serverPaths()).filter((p) => p === 'mokuro-reader')).toHaveLength(1);
    });
  });

  it('a tree the server confirmed a moment ago is not loaded again', async () => {
    const provider = await restoredProvider();
    await provider.prepareUploadTarget('Ippo');
    const before = server.requests.filter((r) => r.body.a === 'f').length;

    await provider.prepareUploadTarget('Ippo');

    expect(server.requests.filter((r) => r.body.a === 'f').length).toBe(before);
  });

  it('a tree the poll confirmed a moment ago is not loaded again', async () => {
    const provider = await restoredProvider();
    await server.flush();
    (provider as any).treeConfirmedAt = 0;
    await (await server.otherDevice()).put('mokuro-reader/Ippo/Ippo 01.cbz');
    await server.flush();
    const load = vi.spyOn(provider as any, 'loadTree');

    await provider.prepareUploadTarget('Ippo');

    expect(load).not.toHaveBeenCalled();
  });

  it('an upload into a library that was binned as a whole meanwhile fails when the server names the whole tree', async () => {
    const provider = await restoredProvider();
    const worker = uploadWorker(provider);
    await worker.upload('Ippo', 'Ippo 01.cbz', await worker.credentials('Ippo'));
    const credentials = await worker.credentials('Ippo');
    await binUnheard('mokuro-reader');
    server.subtreeFetchReturnsAll = true;

    await expect(worker.upload('Ippo', 'Ippo 02.cbz', credentials)).rejects.toThrow(/Rubbish Bin/);
  });

  it('a session that ended during the sleep fails as that, not as a missing folder', async () => {
    const provider = await restoredProvider();
    const load = vi.spyOn(provider as any, 'loadTree').mockRejectedValue(new Error('ESID (-15)'));
    (provider as any).treeConfirmedAt = 0;

    await expect(provider.prepareUploadTarget('Ippo')).rejects.toMatchObject({
      code: 'SESSION_EXPIRED'
    });
    load.mockRestore();
  });

  it('without a server-change poll, a run does not load the tree for each volume', async () => {
    const provider = await restoredProvider();
    (provider as any).stopServerChanges();
    const load = vi.spyOn(provider as any, 'loadTree');

    (provider as any).treeConfirmedAt = Date.now() - 20_000;
    await provider.prepareUploadTarget('Ippo');
    expect(load).not.toHaveBeenCalled();

    (provider as any).treeConfirmedAt = Date.now() - 90_000;
    await provider.prepareUploadTarget('Ippo');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('a listing that names folders before their parents still shows the worker what is in the bin', async () => {
    const provider = await restoredProvider();
    const worker = uploadWorker(provider);
    const credentials = await worker.credentials('Ippo');
    await provider.deleteSeriesFolder('Ippo');
    server.listChildrenFirst = true;

    // Refused before a byte is sent, so nothing of it is in the bin.
    await expect(worker.upload('Ippo', 'Ippo 01.cbz', credentials)).rejects.toThrow(/Rubbish Bin/);

    server.listChildrenFirst = false;
    expect(await binned('Ippo')).toEqual([]);
    expect((await server.tree()).paths()).toEqual(['mokuro-reader']);
  });

  it('a series restored from the bin takes uploads again, not a second folder of its name', async () => {
    const app = await server.otherDevice();
    await app.put('mokuro-reader/Ippo/Ippo 01.cbz');
    const ippo = app.node('mokuro-reader/Ippo').nodeId;
    const provider = await restoredProvider();
    const worker = uploadWorker(provider);
    await app.move(ippo, server.trashHandle);
    await server.flush();
    // The worker's tree is loaded while Ippo is in the bin.
    await worker.upload('Berserk', 'Berserk 01.cbz', await worker.credentials('Berserk'));
    await app.move(ippo, app.node('mokuro-reader').nodeId);
    await server.flush();

    await worker.upload('Ippo', 'Ippo 02.cbz', await worker.credentials('Ippo'));

    const paths = (await server.tree()).paths().filter((p) => p.startsWith('mokuro-reader/Ippo'));
    expect(paths).toEqual([
      'mokuro-reader/Ippo',
      'mokuro-reader/Ippo/Ippo 01.cbz',
      'mokuro-reader/Ippo/Ippo 02.cbz'
    ]);
  });

  // MEGA's listing may be older than its events: a folder made a moment ago is
  // missing, and one binned a moment ago still shows at its old place.
  describe('while the listing lags behind', () => {
    /** `Ippo` was deleted in MEGA's own app, and listings do not show that yet. */
    async function binnedButListed(provider?: MegaProvider): Promise<() => void> {
      const app = await server.otherDevice();
      await app.put('mokuro-reader/Ippo/Ippo 01.cbz');
      await server.flush();
      const thaw = server.freezeListings();
      await app.move(app.node('mokuro-reader/Ippo').nodeId, server.trashHandle);
      if (provider) await server.flush();
      server.pollLatencyMs = 50;
      return thaw;
    }

    async function expectLive(): Promise<void> {
      expect((await server.tree()).paths()).toEqual([
        'mokuro-reader',
        'mokuro-reader/Ippo',
        'mokuro-reader/Ippo/Ippo 02.cbz'
      ]);
      expect(await binned('Ippo')).toEqual(['Ippo 01.cbz']);
    }

    it('the worker uploads into the folder it was given, not the old one of that name', async () => {
      const provider = await restoredProvider();
      const thaw = await binnedButListed(provider);
      const worker = uploadWorker(provider);

      await worker.upload('Ippo', 'Ippo 02.cbz', await worker.credentials('Ippo'));

      thaw();
      await expectLive();
    });

    it('a page loaded just now waits for the events its listing missed', async () => {
      const thaw = await binnedButListed();
      const provider = await restoredProvider();
      const worker = uploadWorker(provider);

      await worker.upload('Ippo', 'Ippo 02.cbz', await worker.credentials('Ippo'));

      thaw();
      await expectLive();
    });

    it('a page that slept reloads its tree and still knows what it knew before', async () => {
      const provider = await restoredProvider();
      const thaw = await binnedButListed(provider);
      const worker = uploadWorker(provider);
      (provider as any).treeConfirmedAt = 0;

      await worker.upload('Ippo', 'Ippo 02.cbz', await worker.credentials('Ippo'));

      thaw();
      await expectLive();
    });

    it('a tree loaded again during that wait is waited for too', async () => {
      const provider = await restoredProvider();
      const thaw = await binnedButListed(provider);
      const worker = uploadWorker(provider);
      (provider as any).treeConfirmedAt = 0;

      const preparing = worker.credentials('Ippo');
      await new Promise((resolve) => setTimeout(resolve, 25));
      await provider.listCloudVolumes(false);
      const started = Date.now();
      const credentials = await preparing;
      expect(Date.now() - started).toBeLessThan(1000);
      await worker.upload('Ippo', 'Ippo 02.cbz', credentials);

      thaw();
      await expectLive();
    });

    it('a file the page uploads itself goes to a live folder', async () => {
      const thaw = await binnedButListed();
      const provider = await restoredProvider();

      await provider.uploadFile('Ippo/Ippo 02.cbz', bytes());

      thaw();
      await expectLive();
    });

    it('a file for a shared library carries its share key', async () => {
      const provider = await restoredProvider();
      const thaw = server.freezeListings();
      const worker = uploadWorker(provider);
      await provider.prepareUploadTarget('Berserk');
      thaw();
      const refreeze = server.freezeListings(); // has the library, not the new series
      const library = (await server.tree()).find('mokuro-reader')[0].handle;
      const reload = vi
        .spyOn(Storage.prototype as any, 'reload')
        .mockImplementation(async function (this: any, ...args: any[]) {
          await realReload.apply(this, args);
          this.shareKeys = { [library]: Buffer.alloc(16) };
        } as any);

      await worker.upload('Ippo', 'Ippo 01.cbz', await worker.credentials('Ippo'));

      reload.mockRestore();
      refreeze();
      const put = server.requests.filter((r) => r.body.a === 'p').at(-1)!;
      expect(put.body.cr?.[0]).toEqual([library]);
    });

    it('a page that slept, and MEGA does not say what changed: no backup into a guess', async () => {
      const provider = await restoredProvider();
      await provider.prepareUploadTarget('Ippo');
      server.refuseDrive = true;
      const feed = vi.spyOn(server as any, 'handleSc').mockReturnValue(new Promise(() => {}));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        (provider as any).treeConfirmedAt = 0;
        const target = expect(provider.prepareUploadTarget('Ippo')).rejects.toThrow(/try again/);
        await vi.advanceTimersByTimeAsync(10_000);
        await target;
      } finally {
        vi.useRealTimers();
        feed.mockRestore();
      }
      expect(provider.isAuthenticated()).toBe(true);
      expect((await server.tree()).count('mokuro-reader')).toBe(1);
    });
  });

  // MEGA takes an upload or a new folder for a folder that is gone for good, and
  // puts it in the Rubbish Bin.
  describe("another device deletes a series, and this one writes the series' files", () => {
    async function deleted(how: 'to the bin' | 'for good', heard: boolean): Promise<MegaProvider> {
      const app = await server.otherDevice();
      await app.put('mokuro-reader/Ippo/Ippo 01.cbz');
      await app.put('mokuro-reader/Berserk/Berserk 01.cbz');
      const provider = await restoredProvider();
      const { nodeId } = app.node('mokuro-reader/Ippo');
      const remove = () =>
        how === 'for good' ? app.delete(nodeId) : app.move(nodeId, server.trashHandle);
      await (heard ? remove() : server.withholdSc(remove));
      await server.flush();
      return provider;
    }
    const REST = ['mokuro-reader', 'mokuro-reader/Berserk', 'mokuro-reader/Berserk/Berserk 01.cbz'];

    it.each([
      ['to the bin', false],
      ['to the bin', true],
      ['for good', false],
      ['for good', true]
    ] as const)(
      'its series.json does not bring the folder back (%s, heard: %s)',
      async (how, heard) => {
        const provider = await deleted(how, heard);

        await expect(provider.uploadFile('Ippo/series.json', bytes())).rejects.toThrow(/not found/);

        expect((await server.tree()).paths()).toEqual(REST);
      }
    );

    it('a volume does: somebody backed it up', async () => {
      const provider = await deleted('to the bin', false);

      await provider.uploadFile('Ippo/Ippo 01.cbz', bytes());

      expect((await server.tree()).paths()).toEqual([
        ...REST,
        'mokuro-reader/Ippo',
        'mokuro-reader/Ippo/Ippo 01.cbz'
      ]);
    });

    it('a series in another library folder still gets its series.json, once', async () => {
      const provider = await deleted('to the bin', false);
      const app = await server.otherDevice();
      await app.put('Backup/mokuro-reader/Vinland/Vinland 01.cbz');
      await server.flush();
      const loads = vi.spyOn(provider as any, 'reinitialize');

      await provider.uploadFile('Vinland/series.json', bytes());

      expect(loads).not.toHaveBeenCalled();
      expect(await listed(provider)).toContain('Vinland/series.json');
    });

    it('a series that is there takes its series.json', async () => {
      const provider = await deleted('to the bin', false);

      await provider.uploadFile('Berserk/series.json', bytes());

      expect((await server.tree()).paths()).toContain('mokuro-reader/Berserk/series.json');
    });
  });

  describe('a folder deleted for good while this device has not heard of it', () => {
    async function deleteUnheard(path: string): Promise<void> {
      const app = await server.otherDevice();
      await server.withholdSc(() => app.delete(app.node(path).nodeId));
    }

    it('an upload into it fails, never reported as backed up, and the retry lands', async () => {
      const provider = await restoredProvider();
      const worker = uploadWorker(provider);
      const credentials = await worker.credentials('Ippo');
      await provider.deleteSeriesFolder('Ippo');
      const [gone] = (await server.freshStorage()).trash.children;
      await (await server.otherDevice()).delete(gone.nodeId);
      await server.flush();

      await expect(worker.upload('Ippo', 'Ippo 01.cbz', credentials)).rejects.toThrow(
        /Rubbish Bin/
      );

      await worker.upload('Ippo', 'Ippo 01.cbz', await worker.credentials('Ippo'));
      expect((await server.tree()).paths()).toContain('mokuro-reader/Ippo/Ippo 01.cbz');
    });

    it('a series folder made in the deleted library is made again in a live one', async () => {
      const provider = await restoredProvider();
      const worker = uploadWorker(provider);
      await provider.prepareUploadTarget('Berserk');
      await deleteUnheard('mokuro-reader');

      const credentials: Record<string, any> = await worker.credentials('Ippo');
      const given = (await server.tree()).byHandle(credentials.megaSeriesFolderNodeId);
      expect(given?.path).toBe('mokuro-reader/Ippo');

      await worker.upload('Ippo', 'Ippo 01.cbz', credentials);

      expect((await server.tree()).paths()).toEqual([
        'mokuro-reader',
        'mokuro-reader/Ippo',
        'mokuro-reader/Ippo/Ippo 01.cbz'
      ]);
    });

    it('a series folder that lands in the bin twice is an error', async () => {
      const provider = await restoredProvider();
      await provider.prepareUploadTarget('Berserk');
      vi.spyOn(provider as any, 'isLiveNode').mockReturnValue(false);

      await expect(provider.prepareUploadTarget('Berserk')).rejects.toThrow(/Rubbish Bin/);
      vi.restoreAllMocks();
    });

    it('a file the page uploads itself is sent again to a live library', async () => {
      const provider = await restoredProvider();
      await provider.uploadFile('volume-data.json', bytes('old'));
      await server.flush();
      await deleteUnheard('mokuro-reader');

      await provider.uploadFile('volume-data.json', bytes('new'));

      expect((await server.tree()).paths()).toEqual([
        'mokuro-reader',
        'mokuro-reader/volume-data.json'
      ]);
    });
  });
});

// Measured on real MEGA: a browser's full listing is a saved copy that can be
// older than the library itself. The events since its `sn` are the rest of it.
describe('the full listing is a saved copy from before', () => {
  const madeFolders = () =>
    server.requests.filter((r) => r.sid === CLIENT_SID && r.body.a === 'p' && r.body.n[0].t === 1)
      .length;
  const roots = async () => (await server.tree()).count('mokuro-reader');

  it('the library was made: loading the tree again and again makes no other one', async () => {
    server.freezeListings();
    const provider = await restoredProvider();
    await provider.uploadFile('Ippo/Ippo 01.cbz', bytes());

    for (let i = 0; i < 3; i++) {
      expect((await provider.listCloudVolumes(false)).map((f) => f.path)).toEqual([
        'Ippo/Ippo 01.cbz'
      ]);
    }
    await provider.uploadFile('Ippo/Ippo 02.cbz', bytes());

    expect(madeFolders()).toBe(2); // the library and Ippo
    expect(await roots()).toBe(1);
  });

  it('a page opened later finds the library, its volumes and its newest progress file at once', async () => {
    const other = await server.otherDevice();
    await other.put('mokuro-reader/Ippo/Ippo 01.cbz');
    const old = await other.put('mokuro-reader/volume-data.json', '{"old":1}');
    server.freezeListings();
    await other.delete(old);
    await other.put('mokuro-reader/volume-data.json', '{"new":1}');
    await other.put('mokuro-reader/Berserk/Berserk 01.cbz');
    await other.move(other.node('mokuro-reader/Ippo').nodeId, server.trashHandle);

    const provider = await restoredProvider();

    const files = await provider.listCloudVolumes(true);
    expect(files.map((f) => f.path).sort()).toEqual(['Berserk/Berserk 01.cbz', 'volume-data.json']);
    const progress = files.find((f) => f.path === 'volume-data.json')!;
    expect(await (await provider.downloadFile(progress)).text()).toBe('{"new":1}');
    expect(madeFolders()).toBe(0);
  });

  it('MEGA answers "try again" first: the tree waits for the events', async () => {
    server.freezeListings();
    await (await server.otherDevice()).put('mokuro-reader/Ippo/Ippo 01.cbz');
    server.busyPolls = 2;

    const provider = await restoredProvider();

    expect(await listed(provider)).toEqual(['Ippo/Ippo 01.cbz']);
    expect(await roots()).toBe(1);
    // Asked again, not given up on for the far heavier listing of the whole drive.
    expect(server.requests.filter((req) => req.body.part)).toEqual([]);
  });

  it('nobody sees the old tree while the events are on their way', async () => {
    server.freezeListings();
    const provider = await restoredProvider();
    await provider.uploadFile('Ippo/Ippo 01.cbz', bytes());
    server.pollLatencyMs = 50;

    const listing = provider.listCloudVolumes(false);
    let done = false;
    void listing.then(() => (done = true));
    while (!done) {
      expect(await listed(provider)).toEqual(['Ippo/Ippo 01.cbz']);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    expect(await roots()).toBe(1);
  });

  it('a series made during a load stays, also when the feed does not tell of it yet', async () => {
    const provider = await restoredProvider();
    await provider.uploadFile('Ippo/Ippo 01.cbz', bytes());
    await server.flush();
    const held = server.holdNextFullLoad();
    const loading = provider.listCloudVolumes(false);
    await held.arrived;
    const tell = await server.withholdSc(async () => {
      await provider.uploadFile('Berserk/Berserk 01.cbz', bytes());
    });
    held.release();

    expect((await loading).map((f) => f.path).sort()).toEqual([
      'Berserk/Berserk 01.cbz',
      'Ippo/Ippo 01.cbz'
    ]);
    await provider.uploadFile('Berserk/Berserk 02.cbz', bytes());
    tell();
    await server.flush();
    expect((await server.tree()).count('mokuro-reader/Berserk')).toBe(1);
  });

  it('one poll runs after a load, from where the events ended', async () => {
    server.freezeListings();
    const provider = await restoredProvider();
    await provider.uploadFile('Ippo/Ippo 01.cbz', bytes());
    await server.flush();
    const savedAt = server.polledFrom[0];
    const before = server.polledFrom.filter((seq) => seq === savedAt).length;
    await provider.listCloudVolumes(false);
    await server.flush();

    // The load read them once; the poll does not read them all again.
    expect(server.polledFrom.filter((seq) => seq === savedAt)).toHaveLength(before + 1);
    expect(server.openPolls()).toBe(1);
    await (await server.otherDevice()).put('mokuro-reader/Ippo/Ippo 02.cbz');
    await server.flush();
    expect(await listed(provider)).toEqual(['Ippo/Ippo 01.cbz', 'Ippo/Ippo 02.cbz']);
  });

  it('the worker loads the tree once, not again for each file of a new series', async () => {
    server.freezeListings();
    const provider = await restoredProvider();
    const target = await provider.prepareUploadTarget('Ippo');
    const session = JSON.stringify({ ...server.sessionBlob(), sid: 'upload-worker-saved-copy' });
    for (const name of ['1', '2', '3']) {
      await megaCore.uploadFile({
        seriesTitle: 'Ippo',
        filename: `Ippo 0${name}.cbz`,
        blob: new Blob(['payload']),
        credentials: { megaSession: session, ...target }
      });
    }
    const loads = server.requests.filter(
      (r) => r.sid === 'upload-worker-saved-copy' && r.body.a === 'f' && !r.body.n
    );
    expect(loads).toHaveLength(1);
    expect((await server.tree()).paths()).toHaveLength(5);
  });
});

describe('a saved copy, and the event feed or the network fails', () => {
  /** What `/sc` answers in place of events or `w`: a bare error code. */
  const scError = (code = -4) => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => code
  });

  function uploadFrom(sid: string, name: string, credentials: Record<string, any>) {
    return megaCore.uploadFile({
      seriesTitle: 'Ippo',
      filename: name,
      blob: new Blob(['payload']),
      credentials: { megaSession: JSON.stringify({ ...server.sessionBlob(), sid }), ...credentials }
    });
  }

  const brokenFeeds: [string, () => unknown][] = [
    ['cannot be reached', () => (server.rejectPollsOf = CLIENT_SID)],
    [
      'never answers',
      () => vi.spyOn(server as any, 'handleSc').mockReturnValue(new Promise(() => {}))
    ],
    ['stays busy', () => (server.busyPolls = 1000)],
    [
      'says "too many" (-6)',
      () => vi.spyOn(server as any, 'handleSc').mockResolvedValue(scError(-6))
    ]
  ];

  async function listWithoutEvents(provider: MegaProvider): Promise<string[]> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const listing = provider.listCloudVolumes(false);
      await vi.advanceTimersByTimeAsync(30_000);
      return (await listing).map((f) => f.path).sort();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  }

  it.each(brokenFeeds)('the event feed %s: the whole drive is asked for', async (_, breakFeed) => {
    server.freezeListings();
    const provider = await restoredProvider();
    await provider.uploadFile('Ippo/Ippo 01.cbz', bytes());
    await server.flush();
    const other = await server.otherDevice();
    // Unheard, and in no saved copy: only a current answer has it.
    await server.withholdSc(async () => {
      await other.put('mokuro-reader/Akira/Akira 01.cbz');
    });
    breakFeed();

    expect(await listWithoutEvents(provider)).toEqual(['Akira/Akira 01.cbz', 'Ippo/Ippo 01.cbz']);
    expect((await server.tree()).count('mokuro-reader')).toBe(1);
  });

  it.each(brokenFeeds)(
    'the event feed %s, and the drive is refused too: the good tree stays',
    async (_, breakFeed) => {
      server.freezeListings();
      const provider = await restoredProvider();
      await provider.uploadFile('Ippo/Ippo 01.cbz', bytes());
      await server.flush();
      breakFeed();
      server.refuseDrive = true;

      expect(await listWithoutEvents(provider)).toEqual(['Ippo/Ippo 01.cbz']);
    }
  );

  it('a drive listed without its keys is no tree: no name in it can be read', async () => {
    server.freezeListings();
    const provider = await restoredProvider();
    await provider.uploadFile('Ippo/Ippo 01.cbz', bytes());
    await server.flush();
    server.rejectPollsOf = CLIENT_SID;
    const dispatch = (server as any).dispatch.bind(server);
    vi.spyOn(server as any, 'dispatch').mockImplementation((req: any) =>
      dispatch({ ...req, body: { ...req.body, part: undefined } })
    );

    expect(await listWithoutEvents(provider)).toEqual(['Ippo/Ippo 01.cbz']);
  });

  /** MEGA has too much to tell about everything before now, each time it is asked. */
  function tooManySince(): void {
    const handleSc = (server as any).handleSc.bind(server);
    const now = (server as any).seq;
    vi.spyOn(server as any, 'handleSc').mockImplementation((url: any) =>
      Number(url.searchParams.get('sn').slice(2)) < now
        ? Promise.resolve(scError(-6))
        : handleSc(url)
    );
  }

  it('after "too many" the changes are followed from the new listing on', async () => {
    const other = await server.otherDevice();
    server.freezeListings();
    const provider = await restoredProvider();
    await provider.uploadFile('Ippo/Ippo 01.cbz', bytes());
    await server.flush();
    tooManySince();
    await provider.listCloudVolumes(false);
    await server.flush();
    expect(server.openPolls()).toBe(1);
    expect(server.requests.filter((req) => req.body.part)).toHaveLength(1);

    await other.put('mokuro-reader/Ippo/Ippo 02.cbz');
    await server.flush();

    expect(await listed(provider)).toEqual(['Ippo/Ippo 01.cbz', 'Ippo/Ippo 02.cbz']);
    vi.restoreAllMocks();
  });

  it('a page opened after "too many" can bin a series, and sees it restored', async () => {
    const other = await server.otherDevice();
    server.freezeListings();
    await other.put('mokuro-reader/Akira/Akira 01.cbz');
    await other.put('mokuro-reader/Ippo/Ippo 01.cbz');
    const library = other.node('mokuro-reader').nodeId;
    const akira = other.node('mokuro-reader/Akira').nodeId;
    await other.move(akira, server.trashHandle);
    tooManySince();
    const provider = await restoredProvider();
    await server.flush();
    expect(await listed(provider)).toEqual(['Ippo/Ippo 01.cbz']);

    await provider.deleteSeriesFolder('Ippo');
    await other.move(akira, library);
    await server.flush();

    expect(await listed(provider)).toEqual(['Akira/Akira 01.cbz']);
    expect((await server.tree()).paths()).toEqual([
      'mokuro-reader',
      'mokuro-reader/Akira',
      'mokuro-reader/Akira/Akira 01.cbz'
    ]);
    vi.restoreAllMocks();
  });

  it('a page opened while the feed is down finds the library there is, and makes no other', async () => {
    const other = await server.otherDevice();
    server.freezeListings();
    await other.put('mokuro-reader/Ippo/Ippo 01.cbz');
    server.rejectPollsOf = CLIENT_SID;
    const provider = await restoredProvider();

    await provider.uploadFile('Ippo/Ippo 02.cbz', bytes());

    expect(await listed(provider)).toEqual(['Ippo/Ippo 01.cbz', 'Ippo/Ippo 02.cbz']);
    expect((await server.tree()).count('mokuro-reader')).toBe(1);
  });

  it('a page opened while neither can be had stays signed in on the device and makes nothing', async () => {
    server.rejectPollsOf = CLIENT_SID;
    server.refuseDrive = true;
    localStorage.setItem('mega_session', JSON.stringify(server.sessionBlob()));
    const provider = new MegaProvider();
    providers.push(provider);
    await provider.whenReady();

    expect(provider.isAuthenticated()).toBe(false);
    expect(localStorage.getItem('mega_session')).not.toBeNull();
    expect((await server.tree()).paths()).toEqual([]);
  });

  it('a session that ended is reported as that by the event feed too', async () => {
    const provider = await restoredProvider();
    vi.spyOn(server as any, 'handleSc').mockResolvedValue(scError(-15));

    await (provider as any).reinitialize();

    vi.restoreAllMocks();
    expect(provider.isAuthenticated()).toBe(false);
  });

  it('a library binned while nobody told this device: neither the worker nor the page calls it a backup', async () => {
    const provider = await restoredProvider();
    const credentials = (await provider.prepareUploadTarget('Ippo')) as Record<string, any>;
    server.freezeListings();
    const app = await server.otherDevice();
    await server.withholdSc(() => app.move(app.node('mokuro-reader').nodeId, server.trashHandle));

    await expect(uploadFrom('upload-worker-binned', 'Ippo 01.cbz', credentials)).rejects.toThrow(
      /Rubbish Bin/
    );
  });

  it('no answer on where an upload landed: it is not held up for good, and the old copy stays', async () => {
    const provider = await restoredProvider();
    await provider.uploadFile('Ippo/Ippo 01.cbz', bytes('old'));
    await server.flush();
    const { api } = (provider as any).storage;
    const request = api.request.bind(api);
    vi.spyOn(api, 'request').mockImplementation((asked: any, cb: any) => {
      if (!(asked.a === 'f' && asked.n)) request(asked, cb);
    });
    let done = false;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const uploading = provider
        .uploadFile('Ippo/Ippo 01.cbz', bytes('new'))
        .then(() => (done = true));
      for (let i = 0; i < 60 && !done; i++) await vi.advanceTimersByTimeAsync(1000);
      expect(done).toBe(true);
      await uploading;
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
    expect((await server.tree()).count('mokuro-reader/Ippo/Ippo 01.cbz')).toBe(2);
  });

  it('only a page that is new is not looked for: three requests each would triple a volume of pages', async () => {
    await (await server.otherDevice()).put('mokuro-reader/Ippo/Ippo 01/001.jpg', 'old');
    const provider = await restoredProvider();
    const looksFor = async (path: string) => {
      const looks = () =>
        server.requests.filter((r) => r.sid === CLIENT_SID && r.body.a === 'f' && r.body.n).length;
      const before = looks();
      await provider.uploadFile(path, bytes('new'));
      return looks() - before;
    };
    await looksFor('Ippo/Ippo 01/000.jpg');
    expect(await looksFor('Ippo/Ippo 01/002.jpg')).toBe(0);
    expect(await looksFor('Ippo/Ippo 01/001.jpg')).toBeGreaterThan(0);
    expect(await looksFor('Ippo/Ippo 01.webp')).toBeGreaterThan(0);
    expect(await looksFor('Ippo/Ippo 01.cbz')).toBeGreaterThan(0);
  });

  it('a progress file written right after a sleep replaces nothing from the bin, and goes to a live library', async () => {
    const provider = await restoredProvider();
    await provider.uploadFile('volume-data.json', bytes('old'));
    await server.flush();
    const app = await server.otherDevice();
    const library = app.node('mokuro-reader').nodeId;
    const tell = await server.withholdSc(() => app.move(library, server.trashHandle));
    const uploading = provider.uploadFile('volume-data.json', bytes('new'));
    setTimeout(tell, 500);

    await uploading;

    expect((await server.tree()).paths()).toEqual([
      'mokuro-reader',
      'mokuro-reader/volume-data.json'
    ]);
    const { trash } = await server.freshStorage();
    expect(trash.children[0].children.map((c: any) => c.name)).toEqual([
      'volume-data.json',
      'volume-data.json'
    ]);
  });

  it.each(['mokuro-reader/Ippo', 'mokuro-reader'])(
    '%s was in the bin when the copy was saved: workers still use the restored one',
    async (path) => {
      const other = await server.otherDevice();
      await other.put('mokuro-reader/Ippo/Ippo 01.cbz');
      const node = other.node(path);
      const [handle, parent] = [node.nodeId, node.parent.nodeId];
      await other.move(handle, server.trashHandle);
      server.freezeListings();
      await other.move(handle, parent);
      const provider = await restoredProvider();
      const credentials = (await provider.prepareUploadTarget('Ippo')) as Record<string, any>;

      await Promise.all(
        [2, 3].map((n) => uploadFrom(`upload-worker-${path}-${n}`, `Ippo 0${n}.cbz`, credentials))
      );

      expect((await server.tree()).paths()).toEqual([
        'mokuro-reader',
        'mokuro-reader/Ippo',
        'mokuro-reader/Ippo/Ippo 01.cbz',
        'mokuro-reader/Ippo/Ippo 02.cbz',
        'mokuro-reader/Ippo/Ippo 03.cbz'
      ]);
    }
  );

  it('events that cannot be applied fail the load, and the old tree stays', async () => {
    const provider = await restoredProvider();
    await provider.uploadFile('Ippo/Ippo 01.cbz', bytes());
    server.freezeListings();
    vi.spyOn(provider as any, 'applyServerChanges').mockImplementation(() => {
      throw new Error('cannot apply');
    });
    await server.withholdSc(async () => {});
    server.pushPackets([{ a: 'ua' }]);

    await expect((provider as any).refreshTree()).rejects.toThrow('cannot apply');

    vi.restoreAllMocks();
    expect(await listed(provider)).toEqual(['Ippo/Ippo 01.cbz']);
  });
});

describe('a merge bins a folder only when the server shows that it is empty', () => {
  async function twoLibraries() {
    const other = await server.otherDevice();
    await other.put('mokuro-reader/Ippo/Ippo 01.cbz');
    const duplicate = await other.mkdir('', 'mokuro-reader');
    const provider = await restoredProvider();
    return { duplicate, other, ops: provider.getFolderOperations() };
  }

  it('an answer that does not name the folder is no proof', async () => {
    const { duplicate, ops } = await twoLibraries();
    const dispatch = (server as any).dispatch.bind(server);
    vi.spyOn(server as any, 'dispatch').mockImplementation((req: any) =>
      req.body.a === 'f' && req.body.n ? { f: [], ok: [] } : dispatch(req)
    );

    await expect(ops.deleteFolder(duplicate)).rejects.toThrow(/did not list/);

    vi.restoreAllMocks();
    expect((await server.tree()).count('mokuro-reader')).toBe(2);
  });

  it('a volume that lands between the check and the move brings the folder back', async () => {
    const { duplicate, other, ops } = await twoLibraries();
    const held = server.hold((r) => r.body.a === 'f' && r.body.n === duplicate);
    const removing = ops.deleteFolder(duplicate);
    await held.arrived;
    await other.upload(duplicate, 'Ippo 02.cbz');
    held.release();

    expect(await removing).toBe(false);

    expect((await server.tree()).byHandle(duplicate)?.path).toBe('mokuro-reader');
    expect((await server.tree()).paths()).toContain('mokuro-reader/Ippo 02.cbz');
  });

  it('no answer to the second look: the folder comes back', async () => {
    const { duplicate, ops } = await twoLibraries();
    const dispatch = (server as any).dispatch.bind(server);
    let looks = 0;
    vi.spyOn(server as any, 'dispatch').mockImplementation((req: any) =>
      req.body.a === 'f' && req.body.n === duplicate && ++looks === 2 ? -18 : dispatch(req)
    );

    expect(await ops.deleteFolder(duplicate)).toBe(false);

    vi.restoreAllMocks();
    expect((await server.tree()).count('mokuro-reader')).toBe(2);
  });
});
