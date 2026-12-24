/**
 * Renaming a volume to another spelling of a name: its own (`Vol 1` to
 * `vol 1`), or another volume's. Against stores that behave like each provider:
 * what the store holds afterwards, not which calls were made. The Local Folder
 * provider and its cache are the real ones, over a fake directory tree; so are
 * MEGA's (`mega, megajs`), over real megajs and a fake server.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudFileMetadata, UploadFileResult } from './provider-interface';
import { ProviderError } from './provider-interface';
import type { CacheAddMetadata, CloudCache } from './cloud-cache-interface';
import { CoalescedCacheStore } from './coalesced-cache-store';
import { addMutations, removeMutations } from './listing-mutations';
import { FakeDirHandle, readTree, seedFile } from './providers/filesystem/__tests__/fake-directory';
import { FakeMegaServer } from './providers/mega/mega-fake-server';

/** The provider and listing cache the manager works on; `library()` sets them. */
const active = vi.hoisted(() => ({
  provider: null as unknown,
  cache: null as unknown,
  list: async () => {}
}));
const activeCache = () => active.cache as CloudCache<CloudFileMetadata>;

/** This device's volume `v` and any others; each has a synced `gcv` layer. */
const device = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  others: [] as Record<string, unknown>[]
}));

vi.mock('$app/env', () => ({ browser: true }));

vi.mock('#lib/util/sync/cache-manager.js', () => ({
  cacheManager: {
    fetchAll: () => active.list(),
    get: (path: string) => activeCache().get(path),
    getBySeries: (series: string) => activeCache().getBySeries(series),
    getAllFiles: () => activeCache().getAllFiles(),
    getCache: () => activeCache(),
    revision: () => activeCache().revision?.() ?? null,
    registerCache: vi.fn(),
    allFiles: { subscribe: vi.fn() },
    isFetchingState: { subscribe: vi.fn() }
  }
}));
vi.mock('#lib/util/sync/provider-manager.js', () => ({
  providerManager: { getActiveProvider: () => active.provider, updateStatus: vi.fn() }
}));
vi.mock('#lib/util/sync/unified-sync-service.js', () => ({
  unifiedSyncService: { isSyncing: { subscribe: vi.fn() }, syncProvider: vi.fn() }
}));
vi.mock('#lib/util/compress-volume.js', () => ({
  generateVolumeSidecarsFromDb: async (_uuid: string, names: { volumeTitle: string }) => ({
    mokuro: { filename: 'x.mokuro', blob: new Blob([fresh(names.volumeTitle)]) }
  })
}));
vi.mock('#lib/catalog/mokuro-upload-record.js', () => ({
  recordUploadedPrimarySidecarBlob: vi.fn(async () => {})
}));
vi.mock('#lib/catalog/db.js', () => ({
  db: {
    volumes: {
      get: async () => device.row,
      update: async (_uuid: string, changes: object) => Object.assign(device.row, changes),
      toArray: async () => [device.row]
    }
  }
}));
vi.mock('#lib/catalog/volumes-by-series.js', () => ({
  volumesForFoldedSeriesTitle: async () => [device.row, ...device.others]
}));
vi.mock('#lib/catalog/layer-store.js', () => ({
  getLayerMeta: async (_db: unknown, _uuid: string, layerId: string) =>
    layerId === 'gcv'
      ? { cloud: { provider: (active.provider as { type: string }).type } }
      : undefined
}));
vi.mock('#lib/metadata/series-file-sync.js', () => ({
  reconcileMissingMetadataFiles: vi.fn(async () => {}),
  markListingFresh: vi.fn(),
  scheduleSeriesFileWrite: vi.fn()
}));
vi.mock('#lib/metadata/catalog-file-sync.js', () => ({ scheduleCatalogFileWrite: vi.fn() }));
vi.mock('#lib/metadata/series-index-sync.js', () => ({ refreshSeriesIndexes: vi.fn() }));
vi.mock('#lib/metadata/catalog-index-sync.js', () => ({ refreshCatalogIndex: vi.fn() }));
vi.mock('#lib/metadata/hole-patch.js', () => ({ resolveSyncedProgress: vi.fn() }));
vi.mock('#lib/util/sync/sidecar-backfill.js', () => ({
  sweepInstalledVolumesForSidecarBackfill: vi.fn()
}));
vi.mock('#lib/util/sync/cloud-spelling-adoption.js', () => ({
  adoptCloudSeriesSpellings: vi.fn(async () => [])
}));
vi.mock('#lib/metadata/layer-sync.js', () => ({ syncLayersFromListing: vi.fn() }));

/** The main this device regenerates for the volume under the title `title`. */
const fresh = (title: string) => `{"volume":"${title}","ocr":"this device"}`;

const KINDS = [
  'google-drive',
  'mega',
  'mega, megajs',
  'onedrive',
  'webdav',
  'webdav, case-insensitive',
  'filesystem',
  'filesystem, case-insensitive'
] as const;
type Kind = (typeof KINDS)[number];
/** The stores that hold two spellings of one name side by side. */
const CASE_SENSITIVE: Kind[] = ['google-drive', 'mega', 'mega, megajs', 'webdav', 'filesystem'];
/** The stores where they are one file. */
const CASE_INSENSITIVE = KINDS.filter((kind) => !CASE_SENSITIVE.includes(kind));
/** The stores whose provider can give a listed file another case. */
const RESPELLS: Kind[] = [...CASE_SENSITIVE, 'onedrive'];

interface Library {
  /** What the store holds: `path → content`. */
  contents(): Promise<Record<string, string>>;
  /** Make the `n`th write from now (0 = the next) fail once, before it does anything. */
  failWrite(n: number): void;
}

function failing(): { next(): void; failWrite(n: number): void } {
  let countdown = -1;
  return {
    failWrite: (n) => (countdown = n),
    next() {
      if (countdown >= 0 && countdown-- === 0) throw new Error('502 Bad Gateway');
    }
  };
}

/** A provider cache as MEGA, OneDrive and WebDAV keep it: grouped by folder, exact paths. */
function listingCache() {
  const store = new CoalescedCacheStore<CloudFileMetadata[]>();
  const all = () => [...store.read().values()].flat();
  return {
    store,
    has: (path: string) => all().some((f) => f.path === path),
    get: (path: string) => all().find((f) => f.path === path) ?? null,
    getAll: (path: string) => all().filter((f) => f.path === path),
    getBySeries: (series: string) => all().filter((f) => f.path.startsWith(`${series}/`)),
    getAllFiles: all,
    revision: () => store.revision(),
    fetch: () => active.list(),
    clear: () => store.set(new Map()),
    isFetching: () => false,
    isLoaded: () => true,
    add: (path: string, metadata: CacheAddMetadata<CloudFileMetadata>) =>
      store.update(...addMutations(path, metadata)),
    removeById: (id: string) => store.update(...removeMutations(id)),
    install(files: CloudFileMetadata[]) {
      const map = new Map<string, CloudFileMetadata[]>();
      for (const file of files) {
        const series = file.path.split('/')[0];
        map.set(series, [...(map.get(series) ?? []), file]);
      }
      store.set(map);
    }
  };
}

/** Drive, MEGA, OneDrive and WebDAV as their providers treat a path, an id and an occupant. */
function cloudLibrary(kind: Kind, files: Record<string, string>): Library {
  const type = kind.split(',')[0] as 'google-drive' | 'mega' | 'onedrive' | 'webdav';
  const byPath = type === 'webdav';
  const insensitive = type === 'onedrive' || kind.endsWith('case-insensitive');
  let ids = 0;
  const idOf = (path: string) => (byPath ? `/mokuro-reader/${path}` : `node-${++ids}`);
  let nodes = Object.entries(files).map(([path, content]) => ({ id: idOf(path), path, content }));
  const same = (a: string, b: string) =>
    insensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
  const at = (path: string) => nodes.find((n) => same(n.path, path));
  const byId = (id: string) => {
    const node = byPath ? at(id.replace('/mokuro-reader/', '')) : nodes.find((n) => n.id === id);
    if (!node) throw new ProviderError(`File not found: ${id}`, type, 'NOT_FOUND');
    return node;
  };
  const entry = (node: (typeof nodes)[number]): CloudFileMetadata => ({
    provider: type,
    fileId: node.id,
    path: node.path,
    modifiedTime: '2026-01-01T00:00:00.000Z',
    size: node.content.length
  });
  const cache = listingCache();
  const writes = failing();

  active.cache = cache;
  active.list = async () => cache.install(nodes.map(entry));
  active.provider = {
    type,
    getStatus: () => ({ isReadOnly: false }),
    async uploadFile(path: string, blob: Blob): Promise<UploadFileResult> {
      writes.next();
      const content = await blob.text();
      const held = at(path);
      if (held && type !== 'mega') {
        held.content = content;
        return { fileId: byPath ? idOf(path) : held.id };
      }
      // MEGA uploads a new node, then removes every copy of that exact name.
      nodes = nodes.filter((n) => n.path !== path);
      const node = { id: idOf(path), path, content };
      nodes.push(node);
      return { fileId: node.id };
    },
    async downloadFile(file: CloudFileMetadata): Promise<Blob> {
      return new Blob([byId(file.fileId).content]);
    },
    async statFile(file: CloudFileMetadata) {
      const { fileId } = file;
      const node = byPath
        ? at(fileId.replace('/mokuro-reader/', ''))
        : nodes.find((n) => n.id === fileId);
      return node ? { size: node.content.length, modifiedTime: file.modifiedTime } : null;
    },
    async renameFile(file: CloudFileMetadata, path: string): Promise<CloudFileMetadata> {
      if (file.path === path) return file;
      writes.next();
      const node = byId(file.fileId);
      // WebDAV asks the server whether the new path exists, which on a
      // case-insensitive one is the file itself. The others compare ids.
      const occupant = byPath ? at(path) : nodes.find((n) => n !== node && same(n.path, path));
      if (occupant) {
        throw new ProviderError(
          `Target file already exists at '${path}'`,
          type,
          type === 'onedrive' ? 'RENAME_FAILED' : 'TARGET_EXISTS'
        );
      }
      node.path = path;
      if (byPath) node.id = idOf(path);
      return entry(node);
    },
    async deleteFile(file: CloudFileMetadata): Promise<void> {
      writes.next();
      const node = byId(file.fileId);
      nodes = nodes.filter((n) => n !== node);
      cache.removeById(file.fileId);
    },
    async removeDirectoryIfEmpty() {}
  };
  return {
    contents: async () => Object.fromEntries(nodes.map((n) => [n.path, n.content])),
    failWrite: writes.failWrite
  };
}

/** `provider`, asking `writes` before each write. */
function countingWrites<T extends object>(provider: T, writes: { next(): void }): T {
  return new Proxy(provider, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (['uploadFile', 'renameFile', 'deleteFile'].includes(String(key))) writes.next();
        return value.apply(target, args);
      };
    }
  });
}

/** The real MEGA provider, cache and megajs against a fake server. */
let megaServer: FakeMegaServer | undefined;
async function megaLibrary(files: Record<string, string>): Promise<Library> {
  const { megaProvider } = await import('./providers/mega/mega-provider');
  const { megaCache } = await import('./providers/mega/mega-cache');
  const server = (megaServer = new FakeMegaServer().install());
  const other = await server.otherDevice();
  for (const [path, content] of Object.entries(files)) {
    await other.put(`mokuro-reader/${path}`, content);
  }
  localStorage.setItem('mega_session', JSON.stringify(server.sessionBlob()));
  await megaProvider.restorePersistedSession();
  const writes = failing();
  active.cache = megaCache;
  active.list = () => megaCache.fetch();
  active.provider = countingWrites(megaProvider, writes);
  return {
    async contents() {
      const { nodes } = await server.tree();
      const { files: byHandle } = await server.freshStorage();
      const out: Record<string, string> = {};
      for (const node of nodes) {
        if (node.directory) continue;
        let path = node.path.replace('mokuro-reader/', '');
        while (path in out) path += ' (again)';
        out[path] = new TextDecoder().decode(await byHandle[node.handle].downloadBuffer({}));
      }
      return out;
    },
    failWrite: writes.failWrite
  };
}
afterEach(async () => {
  if (!megaServer) return;
  const { megaProvider } = await import('./providers/mega/mega-provider');
  await megaProvider.logout();
  megaServer.uninstall();
  megaServer = undefined;
});

/** The real Local Folder provider and cache over a fake tree. */
async function folderLibrary(kind: Kind, files: Record<string, string>): Promise<Library> {
  const { filesystemProvider } = await import('./providers/filesystem/filesystem-provider');
  const { filesystemCache } = await import('./providers/filesystem/filesystem-cache');
  const root = new FakeDirHandle('', kind.endsWith('case-insensitive'));
  for (const [path, content] of Object.entries(files)) await seedFile(root, path, content);
  (filesystemProvider as unknown as { rootHandle: unknown }).rootHandle = root;
  filesystemCache.clear();
  const writes = failing();
  active.cache = filesystemCache;
  active.list = () => filesystemCache.fetch();
  active.provider = countingWrites(filesystemProvider, writes);
  return { contents: () => readTree(root), failWrite: writes.failWrite };
}

async function library(kind: Kind, files: Record<string, string>): Promise<Library> {
  const lib = kind.startsWith('filesystem')
    ? await folderLibrary(kind, files)
    : kind === 'mega, megajs'
      ? await megaLibrary(files)
      : cloudLibrary(kind, files);
  await active.list();
  return lib;
}

/** Rename the volume this device calls `Vol 1` in the series `S`. */
async function rename(to: string, options?: { overwrite?: boolean }): Promise<number> {
  const { unifiedCloudManager } = await import('./unified-cloud-manager');
  return unifiedCloudManager.renameVolume('S', 'Vol 1', 'S', to, 'v', options);
}

/** A volume's files as a backup leaves them, each with content of its own. */
function volume(title: string, main = `{"volume":"${title}","ocr":"the cloud"}`) {
  return {
    [`S/${title}.mokuro`]: main,
    [`S/${title}.gcv.mokuro`]: 'gcv layer',
    [`S/${title}.webp`]: 'cover',
    [`S/${title}.cbz`]: 'the archive'
  };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  device.row = { volume_uuid: 'v', series_title: 'S', volume_title: 'Vol 1' };
  device.others = [];
});

describe('renaming a volume to another spelling of its own name', () => {
  it.each(KINDS)('Vol 1 to vol 1 keeps all four files (%s)', async (kind) => {
    const lib = await library(kind, volume('Vol 1'));
    const outcome = await rename('vol 1').then(
      () => 'renamed',
      (error) => error.message
    );
    // A store with one file for both spellings, and no way to respell it, keeps the listed one.
    const spelled = RESPELLS.includes(kind) ? 'vol 1' : 'Vol 1';
    expect(await lib.contents()).toEqual(volume(spelled, fresh('vol 1')));
    expect(outcome).toBe('renamed');
    // And the listing the next step reads says the same.
    expect(
      activeCache()
        .getBySeries('S')
        .map((f) => f.path)
        .sort()
    ).toEqual(Object.keys(await lib.contents()).sort());
  });

  describe.each(KINDS)('to the spelling its files already have (%s)', (kind) => {
    // The row says `Vol 1`, the cloud spells it `VOL 1`; the user types `VOL 1`.
    it('is no collision with its own files', async () => {
      const lib = await library(kind, volume('VOL 1'));
      await expect(rename('VOL 1')).resolves.toBeGreaterThan(0);
      expect(await lib.contents()).toEqual(volume('VOL 1', fresh('VOL 1')));
    });

    it('with overwrite, deletes none of them', async () => {
      const lib = await library(kind, volume('VOL 1'));
      await rename('VOL 1', { overwrite: true });
      expect(await lib.contents()).toEqual(volume('VOL 1', fresh('VOL 1')));
    });
  });

  describe.each(KINDS)('interrupted, then tried again (%s)', (kind) => {
    // The PUT, then a move of the layer, the cover, the archive and the main.
    it.each([0, 1, 2, 3, 4])('write %i fails', async (n) => {
      const lib = await library(kind, volume('Vol 1'));
      lib.failWrite(n);
      await expect(rename('vol 1')).rejects.toThrow('502');
      // Whatever happened, a main and the three others are there under one name or the other.
      const held = Object.entries(await lib.contents());
      expect(held.map(([, content]) => content)).toEqual(
        expect.arrayContaining(['gcv layer', 'cover', 'the archive'])
      );
      expect(held.some(([path]) => /^S\/vol 1\.mokuro$/i.test(path))).toBe(true);
      await rename('vol 1');
      const spelled = RESPELLS.includes(kind) ? 'vol 1' : 'Vol 1';
      expect(await lib.contents()).toEqual(volume(spelled, fresh('vol 1')));
    });
  });

  it.each(KINDS)('a gzipped older main beside the plain one still goes (%s)', async (kind) => {
    const lib = await library(kind, { ...volume('Vol 1'), 'S/Vol 1.mokuro.gz': 'older main' });
    await rename('vol 1');
    const spelled = RESPELLS.includes(kind) ? 'vol 1' : 'Vol 1';
    expect(await lib.contents()).toEqual(volume(spelled, fresh('vol 1')));
  });

  describe.each(KINDS)('an edited volume whose cloud main moved on (%s)', (kind) => {
    const newer = '{"volume":"Vol 1","ocr":"newer, from the cloud"}';
    beforeEach(() => Object.assign(device.row, { ocr_edited_at: 'then', updated_ocr_sha256: 'x' }));

    it.each([0, 1, 2, 3, 4])('keeps that main, retitled, when write %i fails', async (n) => {
      const lib = await library(kind, volume('Vol 1', newer));
      lib.failWrite(n);
      await expect(rename('vol 1')).rejects.toThrow('502');
      await rename('vol 1');
      const spelled = RESPELLS.includes(kind) ? 'vol 1' : 'Vol 1';
      const retitled = '{"volume":"vol 1","ocr":"newer, from the cloud","title":"S"}';
      expect(await lib.contents()).toEqual(volume(spelled, retitled));
    });
  });

  it.each(KINDS)('its archive already has that spelling, its cover not (%s)', async (kind) => {
    const { 'S/vol 1.webp': cover, ...rest } = volume('vol 1');
    const lib = await library(kind, { ...rest, 'S/Vol 1.webp': cover });
    await rename('vol 1');
    const spelled = RESPELLS.includes(kind) ? 'vol 1' : 'Vol 1';
    expect(await lib.contents()).toEqual({
      ...rest,
      'S/vol 1.mokuro': fresh('vol 1'),
      [`S/${spelled}.webp`]: cover
    });
  });

  describe.each(CASE_SENSITIVE)('beside another volume spelled like the new name (%s)', (kind) => {
    const other = { 'S/vol 1.cbz': 'an archive of another volume' };

    it('is refused with nothing changed', async () => {
      const lib = await library(kind, { ...volume('Vol 1'), ...other });
      await expect(rename('vol 1')).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      expect(await lib.contents()).toEqual({ ...volume('Vol 1'), ...other });
    });

    it('with overwrite, replaces that one', async () => {
      const lib = await library(kind, { ...volume('Vol 1'), ...other });
      await rename('vol 1', { overwrite: true });
      expect(await lib.contents()).toEqual(volume('vol 1', fresh('vol 1')));
    });

    it('a lone main there is replaced by the renamed one', async () => {
      const lib = await library(kind, { ...volume('Vol 1'), 'S/vol 1.mokuro': 'a leftover' });
      await rename('vol 1');
      expect(await lib.contents()).toEqual(volume('vol 1', fresh('vol 1')));
    });
  });
});

/** The files of another volume: `title`'s archive, main and cover. */
const another = (title: string, folder = 'S') => ({
  [`${folder}/${title}.mokuro`]: `main of ${title}`,
  [`${folder}/${title}.webp`]: `cover of ${title}`,
  [`${folder}/${title}.cbz`]: `archive of ${title}`
});

/** The names that find `Vol 2` in each store: every spelling only where it ignores case. */
const TAKEN = KINDS.flatMap((kind) =>
  (CASE_INSENSITIVE.includes(kind) ? ['Vol 2', 'vol 2'] : ['Vol 2']).map((to) => ({ kind, to }))
);

describe('renaming a volume to a name another volume has', () => {
  describe.each(TAKEN)('Vol 1 to $to beside Vol 2 ($kind)', ({ kind, to }) => {
    it('asks first, with nothing changed', async () => {
      const files = { ...volume('Vol 1'), ...another('Vol 2') };
      const lib = await library(kind, files);
      await expect(rename(to)).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      expect(await lib.contents()).toEqual(files);
    });

    it('with overwrite, replaces every file of Vol 2 and keeps its own', async () => {
      const lib = await library(kind, { ...volume('Vol 1'), ...another('Vol 2') });
      await rename(to, { overwrite: true });
      expect(await lib.contents()).toEqual(volume(to, fresh(to)));
    });

    // Three deletes, the PUT, three moves, the delete of the old main.
    it.each([0, 1, 2, 3, 4, 5, 6, 7])(
      'with overwrite, interrupted at write %i, then tried again',
      async (n) => {
        const lib = await library(kind, { ...volume('Vol 1'), ...another('Vol 2') });
        lib.failWrite(n);
        await expect(rename(to, { overwrite: true })).rejects.toThrow('502');
        expect(Object.values(await lib.contents())).toEqual(
          expect.arrayContaining(['gcv layer', 'cover', 'the archive'])
        );
        await rename(to, { overwrite: true });
        expect(await lib.contents()).toEqual(volume(to, fresh(to)));
      }
    );

    it('a layer of Vol 2 goes with it when this device knows it, else blocks the rename', async () => {
      const files = {
        ...volume('Vol 1'),
        ...another('Vol 2'),
        'S/Vol 2.gcv.mokuro': 'layer of Vol 2'
      };
      const lib = await library(kind, files);
      await expect(rename(to, { overwrite: true })).rejects.toMatchObject({
        code: 'TARGET_EXISTS'
      });
      expect(await lib.contents()).toEqual(files);

      device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: 'Vol 2' }];
      await rename(to, { overwrite: true });
      expect(await lib.contents()).toEqual(volume(to, fresh(to)));
    });

    it('asks for a volume moved to another series too', async () => {
      const files = { ...volume('Vol 1'), ...another(to === 'Vol 2' ? 'Vol 1' : 'VOL 1', 'T') };
      const lib = await library(kind, files);
      const { unifiedCloudManager } = await import('./unified-cloud-manager');
      await expect(
        unifiedCloudManager.renameVolume('S', 'Vol 1', 'T', 'Vol 1', 'v')
      ).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      expect(await lib.contents()).toEqual(files);
    });
  });

  it.each(CASE_INSENSITIVE)(
    'with overwrite, replaces files of Vol 2 that are not all spelled alike (%s)',
    async (kind) => {
      const lib = await library(kind, {
        ...volume('Vol 1'),
        'S/VOL 2.webp': 'cover of Vol 2',
        'S/VOL 2.jpg': 'older cover of Vol 2',
        'S/Vol 2.mokuro': 'main of Vol 2',
        'S/Vol 2.cbz': 'archive of Vol 2'
      });
      await expect(rename('vol 2')).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      await rename('vol 2', { overwrite: true });
      expect(await lib.contents()).toEqual(volume('vol 2', fresh('vol 2')));
    }
  );

  it.each(KINDS)('asks when the two names differ only in unicode form (%s)', async (kind) => {
    const files = { ...volume('Vol 1'), ...another('ガ 2'.normalize('NFD')) };
    const lib = await library(kind, files);
    await expect(rename('ガ 2'.normalize('NFC'))).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
    expect(await lib.contents()).toEqual(files);
  });

  it.each(KINDS)(
    'with overwrite, leaves a volume whose name differs in spaces (%s)',
    async (kind) => {
      const lib = await library(kind, {
        ...volume('Vol 1'),
        ...another('Vol 2'),
        ...another('Vol  2')
      });
      await rename('vol 2', { overwrite: true });
      expect(await lib.contents()).toEqual({
        ...volume('vol 2', fresh('vol 2')),
        ...(CASE_SENSITIVE.includes(kind) ? another('Vol 2') : {}),
        ...another('Vol  2')
      });
    }
  );

  describe.each(KINDS)('a volume without its archive in the cloud (%s)', (kind) => {
    const { 'S/Vol 1.cbz': _, ...own } = volume('Vol 1');
    const { 'S/Vol 2.webp': __, ...occupant } = another('Vol 2');

    it('asks before it takes the name of an archive', async () => {
      const lib = await library(kind, { ...own, ...occupant });
      await expect(rename('Vol 2')).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      expect(await lib.contents()).toEqual({ ...own, ...occupant });
    });

    it('with overwrite, replaces that volume', async () => {
      const lib = await library(kind, { ...own, ...occupant });
      await rename('Vol 2', { overwrite: true });
      const { 'S/Vol 2.cbz': _, ...renamed } = volume('Vol 2', fresh('Vol 2'));
      expect(await lib.contents()).toEqual(renamed);
    });
  });

  // The PUT, three moves, the delete of the old main.
  it.each(KINDS.flatMap((kind) => [0, 1, 2, 3, 4].map((n) => ({ kind, n }))))(
    'the files it moved before write $n failed are no other volume ($kind)',
    async ({ kind, n }) => {
      const lib = await library(kind, volume('Vol 1'));
      lib.failWrite(n);
      await expect(rename('Vol 3')).rejects.toThrow('502');
      await rename('Vol 3');
      expect(await lib.contents()).toEqual(volume('Vol 3', fresh('Vol 3')));
    }
  );

  it.each(['webdav', 'filesystem'] as Kind[])(
    'asks the store about spellings only when one is in question, and before any write (%s)',
    async (kind) => {
      const files = { ...volume('Vol 1'), ...another('Vol 2') };
      const lib = await library(kind, files);
      active.provider = new Proxy(active.provider as object, {
        get: (target, key) =>
          key === 'statFile'
            ? async () => Promise.reject(new Error('503 on the stat'))
            : Reflect.get(target, key)
      });
      await expect(rename('vol 2')).rejects.toThrow('503 on the stat');
      expect(await lib.contents()).toEqual(files);
      await rename('Vol 3');
      expect(await lib.contents()).toEqual({
        ...volume('Vol 3', fresh('Vol 3')),
        ...another('Vol 2')
      });
    }
  );

  describe.each(CASE_SENSITIVE)('a store that keeps spellings apart (%s)', (kind) => {
    it('has room for vol 2 beside Vol 2', async () => {
      const others = { ...another('Vol 2'), 'S/Vol 2.gcv.mokuro': 'layer of Vol 2' };
      const lib = await library(kind, { ...volume('Vol 1'), ...others });
      await rename('vol 2');
      expect(await lib.contents()).toEqual({ ...volume('vol 2', fresh('vol 2')), ...others });
    });

    // Three deletes, the PUT, three moves, the delete of the old main.
    it.each([0, 1, 2, 3, 4, 5, 6, 7])(
      'an overwrite of VOL 2 interrupted at write %i, then tried again, leaves Vol 2',
      async (n) => {
        const lib = await library(kind, {
          ...volume('Vol 1'),
          ...another('Vol 2'),
          ...another('VOL 2')
        });
        lib.failWrite(n);
        await expect(rename('VOL 2', { overwrite: true })).rejects.toThrow('502');
        await rename('VOL 2', { overwrite: true });
        expect(await lib.contents()).toEqual({
          ...volume('VOL 2', fresh('VOL 2')),
          ...another('Vol 2')
        });
      }
    );

    // Four writes and the delete of the old main for each volume; -1 is none.
    it.each([-1, 0, 4, 5, 9])(
      'a series with Vol 1 and vol 1 moves whole, write %i failing',
      async (n) => {
        const lib = await library(kind, { ...volume('Vol 1'), ...volume('vol 1') });
        const { unifiedCloudManager } = await import('./unified-cloud-manager');
        const volumes = [
          { volumeUuid: 'v', volumeTitle: 'Vol 1' },
          { volumeUuid: 'v2', volumeTitle: 'vol 1' }
        ];
        device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: 'vol 1' }];
        vi.spyOn(console, 'error').mockImplementation(() => {});
        lib.failWrite(n);
        const { failures } = await unifiedCloudManager.renameSeries('S', 'New', volumes);
        expect(failures).toHaveLength(n < 0 ? 0 : 1);
        if (failures.length > 0) {
          const again = await unifiedCloudManager.renameSeries('S', 'New', failures);
          expect(again.failures).toEqual([]);
        }
        const inNew = (files: Record<string, string>) =>
          Object.fromEntries(Object.entries(files).map(([p, c]) => [p.replace('S/', 'New/'), c]));
        expect(await lib.contents()).toEqual({
          ...inNew(volume('Vol 1', fresh('Vol 1'))),
          ...inNew(volume('vol 1', fresh('vol 1')))
        });
      }
    );
    it('overwrites the volume spelled like the new name, no other', async () => {
      const lib = await library(kind, {
        ...volume('Vol 1'),
        ...another('Vol 2'),
        'S/vol 2.cbz': 'archive of vol 2'
      });
      await expect(rename('vol 2')).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      await rename('vol 2', { overwrite: true });
      expect(await lib.contents()).toEqual({
        ...volume('vol 2', fresh('vol 2')),
        ...another('Vol 2')
      });
    });

    it('does not ask for a change of case beside a third spelling', async () => {
      const lib = await library(kind, { ...volume('Vol 1'), ...another('VOL 1') });
      await rename('vol 1');
      expect(await lib.contents()).toEqual({
        ...volume('vol 1', fresh('vol 1')),
        ...another('VOL 1')
      });
    });
  });
});

describe.each(KINDS)('a volume whose name another volume here has in another case (%s)', (kind) => {
  beforeEach(() => {
    device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: 'vol 1' }];
  });

  it('is not taken for that one when the cloud has it under its new name already', async () => {
    const files = { ...volume('Vol 5'), ...volume('vol 1') };
    const lib = await library(kind, files);
    await expect(rename('Vol 5')).resolves.toBe(0);
    expect(await lib.contents()).toEqual(files);
  });

  it.runIf(CASE_SENSITIVE.includes(kind))(
    'leaves the layer of that one when only the old main is left to remove',
    async () => {
      const lib = await library(kind, {
        ...volume('Vol 5'),
        'S/Vol 1.mokuro': 'the old main',
        ...volume('vol 1')
      });
      await rename('Vol 5');
      expect(await lib.contents()).toEqual({
        ...volume('Vol 5', fresh('Vol 5')),
        ...volume('vol 1')
      });
    }
  );

  it('deletes no file of that one', async () => {
    const lib = await library(kind, volume('vol 1'));
    const { unifiedCloudManager } = await import('./unified-cloud-manager');
    await unifiedCloudManager.deleteManagedVolume('S', 'Vol 1', 'v');
    expect(await lib.contents()).toEqual(volume('vol 1'));
  });
});

describe('MEGA, which holds two files of one name', () => {
  const kind = 'mega, megajs';
  /** What another device adds to the series folder. */
  const uploadedElsewhere = async (name: string, content: string) => {
    await (await megaServer!.otherDevice()).upload('mokuro-reader/S', name, content);
    await megaServer!.flush();
  };

  it('an overwrite takes the names it just freed, before MEGA confirms the deletes', async () => {
    const lib = await library(kind, { ...volume('Vol 1'), ...another('Vol 2') });
    await megaServer!.withholdSc(async () => {
      await rename('Vol 2', { overwrite: true });
    });
    expect(await lib.contents()).toEqual(volume('Vol 2', fresh('Vol 2')));
  });

  it('a volume with two archives is refused before the first write, not half renamed', async () => {
    const lib = await library(kind, volume('Vol 1'));
    await uploadedElsewhere('Vol 1.cbz', 'a second archive');
    const before = await lib.contents();
    expect(Object.keys(before)).toHaveLength(5);

    await expect(rename('Vol 3')).rejects.toMatchObject({
      code: 'DUPLICATE_FILES',
      // The action of the series page that removes one.
      message: expect.stringContaining('Clean Duplicates')
    });
    expect(await lib.contents()).toEqual(before);
  });

  it('two mains are no obstacle: both make way for the regenerated one', async () => {
    const lib = await library(kind, volume('Vol 1'));
    await uploadedElsewhere('Vol 1.mokuro', 'a second main');
    await rename('Vol 3');
    expect(await lib.contents()).toEqual(volume('Vol 3', fresh('Vol 3')));
  });

  it('a change of case is not done while a file that came since the listing has the name', async () => {
    const lib = await library(kind, volume('Vol 1'));
    const { list } = active;
    active.list = async () => {
      await list();
      await uploadedElsewhere('vol 1.cbz', 'an archive of another volume');
    };
    await expect(rename('vol 1')).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
    expect(await lib.contents()).toMatchObject({
      'S/Vol 1.cbz': 'the archive',
      'S/vol 1.cbz': 'an archive of another volume'
    });
  });
});
