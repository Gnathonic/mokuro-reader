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

  it('an upload whose folder was binned before it started goes to a live folder', async () => {
    const provider = await restoredProvider();
    const worker = uploadWorker(provider);
    const credentials = await worker.credentials('Ippo');
    await provider.deleteSeriesFolder('Ippo');

    await worker.upload('Ippo', 'Ippo 01.cbz', credentials);

    expect((await server.tree()).paths()).toContain('mokuro-reader/Ippo/Ippo 01.cbz');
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

    await worker.upload('Ippo', 'Ippo 01.cbz', credentials);

    server.listChildrenFirst = false;
    const paths = (await server.tree()).paths();
    expect(paths.filter((p) => p === 'mokuro-reader')).toHaveLength(1);
    expect(paths).toContain('mokuro-reader/Ippo/Ippo 01.cbz');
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

    it('a folder binned during its upload: the page knows, the listing does not', async () => {
      const provider = await restoredProvider();
      const worker = uploadWorker(provider);
      const credentials = await worker.credentials('Ippo');
      const landed = await worker.upload('Ippo', 'Ippo 01.cbz', credentials);
      await provider.confirmWorkerUpload(landed.fileId);
      const thaw = server.freezeListings();
      await provider.deleteSeriesFolder('Ippo');
      server.pollLatencyMs = 50;

      const lost = await worker.upload('Ippo', 'Ippo 02.cbz', credentials);

      await expect(provider.confirmWorkerUpload(lost.fileId)).rejects.toThrow(/Rubbish Bin/);
      thaw();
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

    it('a server-change poll that never answers does not hold up a backup for good', async () => {
      const provider = await restoredProvider();
      const poll = vi.spyOn(server as any, 'handleSc').mockReturnValue(new Promise(() => {}));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        (provider as any).treeConfirmedAt = 0;
        const target = provider.prepareUploadTarget('Ippo');
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await target).toHaveProperty('megaSeriesFolderNodeId');
        // Nor does each volume after it wait, or load the tree, again.
        const load = vi.spyOn(provider as any, 'loadTree');
        (provider as any).treeConfirmedAt = Date.now() - 20_000;
        expect(await provider.prepareUploadTarget('Hajime')).toHaveProperty(
          'megaSeriesFolderNodeId'
        );
        expect(load).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        poll.mockRestore();
      }
    });
  });

  // MEGA takes an upload or a new folder for a folder that is gone for good, and
  // puts it in the Rubbish Bin.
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
