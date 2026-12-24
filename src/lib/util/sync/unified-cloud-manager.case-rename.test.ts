/**
 * Renaming a volume to another spelling of its own name (`Vol 1` to `vol 1`),
 * against stores that behave like each provider: what the store holds
 * afterwards, not which calls were made. The Local Folder provider and its
 * cache are the real ones, over a fake directory tree.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudFileMetadata, UploadFileResult } from './provider-interface';
import { ProviderError } from './provider-interface';
import type { CacheAddMetadata, CloudCache } from './cloud-cache-interface';
import { CoalescedCacheStore } from './coalesced-cache-store';
import { addMutations, removeMutations } from './listing-mutations';
import { FakeDirHandle, readTree, seedFile } from './providers/filesystem/__tests__/fake-directory';

/** The provider and listing cache the manager works on; `library()` sets them. */
const active = vi.hoisted(() => ({
  provider: null as unknown,
  cache: null as unknown,
  list: async () => {}
}));
const activeCache = () => active.cache as CloudCache<CloudFileMetadata>;

/** This device's volume `v`, which has a synced `gcv` layer. */
const device = vi.hoisted(() => ({ row: {} as Record<string, unknown> }));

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
  volumesForFoldedSeriesTitle: async () => [device.row]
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
  'onedrive',
  'webdav',
  'webdav, case-insensitive',
  'filesystem',
  'filesystem, case-insensitive'
] as const;
type Kind = (typeof KINDS)[number];
/** The stores that hold two spellings of one name side by side. */
const CASE_SENSITIVE: Kind[] = ['google-drive', 'mega', 'webdav', 'filesystem'];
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
  active.provider = new Proxy(filesystemProvider, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (['uploadFile', 'renameFile', 'deleteFile'].includes(String(key))) writes.next();
        return value.apply(target, args);
      };
    }
  });
  return { contents: () => readTree(root), failWrite: writes.failWrite };
}

async function library(kind: Kind, files: Record<string, string>): Promise<Library> {
  const lib = kind.startsWith('filesystem')
    ? await folderLibrary(kind, files)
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
