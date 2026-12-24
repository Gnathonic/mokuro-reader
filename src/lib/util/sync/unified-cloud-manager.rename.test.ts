/**
 * Renames against stores that behave like each provider: what is in the store
 * afterwards, not which calls were made. The listing, its fold lookups and the
 * spelling an upload lands on are the real ones; the Local Folder provider and
 * its cache are real, over a fake directory tree.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudFileMetadata, UploadFileResult } from './provider-interface';
import { ProviderError } from './provider-interface';
import type { CacheAddMetadata, CloudCache } from './cloud-cache-interface';
import { CoalescedCacheStore } from './coalesced-cache-store';
import { addMutations, removeMutations } from './listing-mutations';
import { listedCopies, listedEntry, listedPathOn, resolveListedPath } from './listed-spelling';
import { noteSkippedListedFile, resetForeignArchivesForTest } from './foreign-archives';
import { foldName } from '#lib/util/names/fold.js';
import { FakeDirHandle, readTree, seedFile } from './providers/filesystem/__tests__/fake-directory';

/** The provider and listing cache the manager works on; `library()` sets them. */
const active = vi.hoisted(() => ({
  provider: null as unknown,
  cache: null as unknown,
  list: async () => {}
}));
const activeCache = () => active.cache as CloudCache<CloudFileMetadata>;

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
  generateVolumeSidecarsFromDb: async (
    uuid: string,
    names: { seriesTitle: string; volumeTitle: string }
  ) => ({
    mokuro: {
      filename: 'x.mokuro',
      blob: new Blob([rows.generated?.() ?? fresh(uuid, names.volumeTitle)])
    }
  })
}));
vi.mock('#lib/catalog/mokuro-upload-record.js', () => ({
  recordUploadedPrimarySidecarBlob: async (uuid: string, provider: string, blob: Blob) => {
    const { sha256Hex } = await import('#lib/catalog/mokuro-hash.js');
    const row = rows.volumes.find((r) => r.volume_uuid === uuid);
    if (!row) return;
    row.mokuro_sha256 = await sha256Hex(blob);
    row.mokuro_sha256_cloud = { provider, size: blob.size };
  }
}));
vi.mock('#lib/catalog/db.js', () => ({
  db: {
    volumes: {
      get: async (uuid: string) => rows.volumes.find((row) => row.volume_uuid === uuid),
      update: async (uuid: string, changes: object) => {
        const row = rows.volumes.find((r) => r.volume_uuid === uuid);
        if (row) Object.assign(row, changes);
        return row ? 1 : 0;
      },
      toArray: async () => rows.volumes
    }
  }
}));
/** The rows of this device, as the sweep looks them up: every layer named here is synced. */
const rows = vi.hoisted(() => ({
  volumes: [] as {
    volume_uuid: string;
    series_title: string;
    volume_title: string;
    ocr_edited_at?: string;
    updated_ocr_sha256?: string;
    mokuro_sha256?: string;
    mokuro_sha256_cloud?: { provider: string; size: number };
  }[],
  layers: [] as { uuid: string; layerId: string }[],
  /** What the sidecar generator writes instead of `fresh(…)`. */
  generated: undefined as (() => string) | undefined
}));
vi.mock('#lib/catalog/volumes-by-series.js', () => ({
  volumesForFoldedSeriesTitle: async () => rows.volumes
}));
vi.mock('#lib/catalog/layer-store.js', () => ({
  getLayerMeta: async (_db: unknown, uuid: string, layerId: string) =>
    rows.layers.some((l) => l.uuid === uuid && l.layerId === layerId)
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

/** A main as every reader writes it: the uuid in it tells whose it is. */
const mainOf = (volume_uuid: string, page: string) =>
  JSON.stringify({ volume_uuid, pages: [page] });
/** The regenerated main of volume `uuid` under its new title. */
const fresh = (uuid: string, title: string) => mainOf(uuid, `fresh main as ${title}`);

interface Library {
  /** What the store holds: `path → content` (two copies of one path: `path#2`). */
  contents(): Promise<Record<string, string>>;
  /** Make the `n`th write from now (0 = the next) fail once, before it does anything. */
  failWrite(n: number): void;
  /**
   * Make the next write of an existing file fail as a WebDAV server without
   * verified PUTs does (`webdav-core.ts`): the file is deleted, the PUT fails.
   */
  losePut(): void;
  /** Local Folder: copying the file ending in `suffix` works, removing the old one fails once. */
  lockArchive(suffix?: string): Promise<void>;
  /** Local Folder: the next copy to a name ending in `suffix` stops once the empty file is there. */
  stopCopy(suffix: string): Promise<void>;
}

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
/** Of those, the ones that move no file beside another spelling of its new name. */
const REFUSES_VARIANTS: Kind[] = ['google-drive', 'mega'];
/** The stores whose provider can give a listed file another case. */
const RESPELLS: Kind[] = [...CASE_SENSITIVE, 'onedrive'];

function failing(): { next(): void; failWrite(n: number): void } {
  let countdown = -1;
  return {
    failWrite: (n) => (countdown = n),
    next() {
      if (countdown >= 0 && countdown-- === 0) throw new Error('502 Bad Gateway');
    }
  };
}

/** A provider cache as every provider keeps it: grouped by folder, looked up by the fold. */
function listingCache(): CloudCache<CloudFileMetadata> & {
  install(files: CloudFileMetadata[]): void;
} {
  const store = new CoalescedCacheStore<CloudFileMetadata[]>();
  const all = () => [...store.read().values()].flat();
  const cache = {
    store,
    has: (path: string) => cache.get(path) !== null,
    get: (path: string) => listedEntry(store.read(), path, store.revision()),
    getAll: (path: string) => listedCopies(store.read(), path, store.revision()),
    listedPath: (path: string) => resolveListedPath(store.read(), path, store.revision()),
    getBySeries: (series: string) => all().filter((f) => f.path.startsWith(`${series}/`)),
    getAllFiles: all,
    revision: () => store.revision(),
    fetch: () => active.list(),
    clear: () => store.set(new Map()),
    isFetching: () => false,
    isLoaded: () => true,
    add(path: string, metadata: CacheAddMetadata<CloudFileMetadata>) {
      const listed = cache.listedPath(path);
      store.update(...addMutations(listed, { ...metadata, path: listed }));
    },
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
  return cache;
}

/** Drive, MEGA, OneDrive and WebDAV as their providers treat a path, an id and an occupant. */
function cloudLibrary(kind: Kind, files: [string, string][]): Library {
  const type = kind.split(',')[0] as 'google-drive' | 'mega' | 'onedrive' | 'webdav';
  const byPath = type === 'webdav';
  const insensitive = type === 'onedrive' || kind.endsWith('case-insensitive');
  let ids = 0;
  const idOf = (path: string) => (byPath ? `/mokuro-reader/${path}` : `node-${++ids}`);
  let nodes = files.map(([path, content]) => ({ id: idOf(path), path, content }));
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
  let losesPut = false;
  const targetExists = (path: string) =>
    new ProviderError(`Target file already exists at '${path}'`, type, 'TARGET_EXISTS');

  active.cache = cache;
  active.list = async () => cache.install(nodes.map(entry));
  active.provider = {
    type,
    getStatus: () => ({ isReadOnly: false }),
    async uploadFile(path: string, blob: Blob): Promise<UploadFileResult> {
      path = listedPathOn(cache, path);
      writes.next();
      const content = await blob.text();
      const held = at(path);
      if (losesPut) {
        losesPut = false;
        nodes = nodes.filter((n) => n !== held);
        throw new Error('502 Bad Gateway');
      }
      if (held && type !== 'mega') {
        held.content = content;
        return { fileId: held.id };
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
    async statFile({ fileId, modifiedTime }: CloudFileMetadata) {
      const node = byPath
        ? at(fileId.replace('/mokuro-reader/', ''))
        : nodes.find((n) => n.id === fileId);
      return node ? { size: node.content.length, modifiedTime } : null;
    },
    async renameFile(file: CloudFileMetadata, path: string): Promise<CloudFileMetadata> {
      if (file.path === path) return file;
      writes.next();
      const node = byId(file.fileId);
      // WebDAV asks the server whether the new path exists, which on a
      // case-insensitive one is the file itself.
      if (byPath && at(path)) throw targetExists(path);
      if (type === 'onedrive' && nodes.some((n) => n !== node && same(n.path, path))) {
        throw new Error('409 nameAlreadyExists');
      }
      if (
        (type === 'mega' && nodes.some((n) => n !== node && foldName(n.path) === foldName(path))) ||
        (type === 'google-drive' &&
          cache
            .getAll(path)
            .some((f) => f.fileId !== file.fileId && f.path.split('/')[0] === path.split('/')[0]))
      ) {
        throw targetExists(path);
      }
      node.path = path;
      if (byPath) node.id = idOf(path);
      return entry(node);
    },
    async deleteFile(file: CloudFileMetadata): Promise<void> {
      writes.next();
      const node = byId(file.fileId);
      nodes = nodes.filter((n) => n !== node);
    },
    async removeDirectoryIfEmpty() {}
  };
  return {
    async contents() {
      const out: Record<string, string> = {};
      for (const { path, content } of nodes) {
        out[path in out ? `${path}#2` : path] = content;
      }
      return out;
    },
    failWrite: writes.failWrite,
    losePut: () => (losesPut = true),
    lockArchive: () => Promise.reject(new Error('Local Folder only')),
    stopCopy: () => Promise.reject(new Error('Local Folder only'))
  };
}

/** The real Local Folder provider and cache over a fake tree. */
async function folderLibrary(insensitive: boolean, files: [string, string][]): Promise<Library> {
  const { filesystemProvider } = await import('./providers/filesystem/filesystem-provider');
  const { filesystemCache } = await import('./providers/filesystem/filesystem-cache');
  const root = new FakeDirHandle('', insensitive);
  for (const [path, content] of files) await seedFile(root, path, content);
  (filesystemProvider as unknown as { rootHandle: unknown }).rootHandle = root;
  filesystemCache.clear();
  const writes = failing();
  const guarded = ['uploadFile', 'renameFile', 'deleteFile'];
  active.cache = filesystemCache;
  active.list = () => filesystemCache.fetch();
  active.provider = new Proxy(filesystemProvider, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (guarded.includes(String(key))) writes.next();
        return value.apply(target, args);
      };
    }
  });
  return {
    contents: () => readTree(root),
    failWrite: writes.failWrite,
    losePut: () => {
      throw new Error('a cloud store only');
    },
    async lockArchive(suffix = '.cbz') {
      const series = await root.getDirectoryHandle('S');
      const remove = series.removeEntry.bind(series);
      series.removeEntry = async (name: string) => {
        if (!name.endsWith(suffix)) return remove(name);
        series.removeEntry = remove;
        const error = new Error('The file is locked');
        error.name = 'NoModificationAllowedError';
        throw error;
      };
    },
    async stopCopy(suffix) {
      const series = await root.getDirectoryHandle('S');
      const open = series.getFileHandle.bind(series);
      series.getFileHandle = async (name, opts) => {
        const handle = await open(name, opts);
        if (!opts?.create || !name.endsWith(suffix)) return handle;
        series.getFileHandle = open;
        throw new Error('The disk is full');
      };
    }
  };
}

/** `second`: a second file at a path of `files`, which Drive and MEGA can hold. */
async function library(
  kind: Kind,
  files: Record<string, string>,
  second: Record<string, string> = {}
): Promise<Library> {
  const list = [...Object.entries(files), ...Object.entries(second)];
  const lib = kind.startsWith('filesystem')
    ? await folderLibrary(kind.endsWith('case-insensitive'), list)
    : cloudLibrary(kind, list);
  await active.list();
  return lib;
}

async function manager() {
  return (await import('./unified-cloud-manager')).unifiedCloudManager;
}

/** Do the `n`th write from now (0 = the next), but lose its answer. */
function loseAnswer(n: number) {
  let left = n;
  active.provider = new Proxy(active.provider as object, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        const result = await value.apply(target, args);
        const isWrite = ['uploadFile', 'renameFile', 'deleteFile'].includes(String(key));
        if (isWrite && left-- === 0) throw new Error('504 Gateway Timeout');
        return result;
      };
    }
  });
}
/** The two ways a write fails: not done, or done with its answer lost. */
const FAILURES = [
  ['not done', (lib: Library, n: number) => lib.failWrite(n)],
  ['its answer lost', (_: Library, n: number) => loseAnswer(n)]
] as const;

/** A volume's files as a backup leaves them, each with content of its own. */
function volume(base: string, name = base): Record<string, string> {
  return {
    [`${base}.mokuro`]: `main of ${name}`,
    [`${base}.gcv.mokuro`]: `gcv layer of ${name}`,
    [`${base}.webp`]: `cover of ${name}`,
    [`${base}.cbz`]: `archive of ${name}`
  };
}

/** The entries of a store, whatever their spelling. */
const folds = (contents: Record<string, string>) =>
  Object.keys(contents)
    .map((path) => foldName(path))
    .sort();

/** This device holds the volumes `titles` of the series `S`, each with a synced `gcv` layer. */
function installed(titles: Record<string, string>) {
  rows.volumes = Object.entries(titles).map(([volume_uuid, volume_title]) => ({
    volume_uuid,
    series_title: 'S',
    volume_title
  }));
  rows.layers = Object.keys(titles).map((uuid) => ({ uuid, layerId: 'gcv' }));
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  resetForeignArchivesForTest();
  rows.volumes = [];
  rows.layers = [];
  rows.generated = undefined;
});

describe('renaming a volume to another spelling of its own name', () => {
  const SPELLINGS: [string, string, Kind[]][] = [
    ['Vol 1', 'vol 1', [...KINDS]],
    ['Straße', 'STRASSE', CASE_SENSITIVE],
    ['Vól 1'.normalize('NFD'), 'Vól 1'.normalize('NFC'), CASE_SENSITIVE]
  ];
  const cases = SPELLINGS.flatMap(([from, to, kinds]) =>
    kinds.map((kind) => [from, to, kind] as const)
  );

  it.each(cases)('%s -> %s keeps all four files (%s)', async (from, to, kind) => {
    const lib = await library(kind, volume(`S/${from}`));
    installed({ v: from });
    await (await manager()).renameVolume('S', from, 'S', to, 'v');

    const spelled = RESPELLS.includes(kind) ? to : from;
    expect(await lib.contents()).toEqual({
      ...Object.fromEntries(
        Object.entries(volume(`S/${from}`)).map(([path, content]) => [
          path.replace(from, spelled),
          content
        ])
      ),
      [`S/${spelled}.mokuro`]: fresh('v', to)
    });
    // And the listing the next step reads says the same.
    expect(
      activeCache()
        .getBySeries('S')
        .map((f) => f.path)
        .sort()
    ).toEqual(Object.keys(await lib.contents()).sort());
  });

  describe.each(KINDS)('interrupted, then tried again (%s)', (kind) => {
    // PUT, then a move of the main, the layer, the cover and the archive.
    it.each([0, 1, 2, 3, 4, 5])('write %i fails', async (n) => {
      const before = volume('S/Vol 1');
      const lib = await library(kind, before);
      installed({ v: 'Vol 1' });
      const rename = async () => (await manager()).renameVolume('S', 'Vol 1', 'S', 'vol 1', 'v');
      lib.failWrite(n);
      const failed = await rename().then(
        () => false,
        () => true
      );
      // Whatever happened, each of the four files is still there, one of each.
      expect(folds(await lib.contents())).toEqual(folds(before));
      if (failed) await rename();
      const after = await lib.contents();
      expect(folds(after)).toEqual(folds(before));
      expect(Object.values(after).sort()).toEqual(
        [
          ...Object.values(before).filter((c) => !c.startsWith('main of')),
          fresh('v', 'vol 1')
        ].sort()
      );
      if (RESPELLS.includes(kind)) {
        expect(Object.keys(after).sort()).toEqual(Object.keys(volume('S/vol 1')).sort());
      }
    });
  });

  it.each(KINDS)(
    'to the spelling its own files already have: nothing is taken (%s)',
    async (kind) => {
      // The row says `Vol 1`, the cloud spells it `VOL 1`; the user types `VOL 1`.
      const lib = await library(kind, volume('S/VOL 1'));
      installed({ v: 'Vol 1' });
      const cloud = await manager();
      await cloud.renameVolume('S', 'Vol 1', 'S', 'VOL 1', 'v');
      const want = { ...volume('S/VOL 1'), 'S/VOL 1.mokuro': fresh('v', 'VOL 1') };
      expect(await lib.contents()).toEqual(want);
      // Nor when the user already confirmed an overwrite.
      await cloud.renameVolume('S', 'Vol 1', 'S', 'VOL 1', 'v', { overwrite: true });
      expect(await lib.contents()).toEqual(want);
    }
  );

  it.each(CASE_SENSITIVE)('the other copies of the stale main still go (%s)', async (kind) => {
    const lib = await library(kind, {
      'S/Vol 1.mokuro.gz': 'old main, gzipped',
      'S/Vol 1.mokuro': 'old main',
      'S/VOL 1.mokuro': 'older main',
      'S/Vol 1.cbz': 'archive'
    });
    await (await manager()).renameVolume('S', 'Vol 1', 'S', 'vol 1', 'v');
    // Written onto the listed spelling the fold picks, which then takes the new one.
    expect(await lib.contents()).toEqual({
      'S/vol 1.mokuro': fresh('v', 'vol 1'),
      'S/vol 1.cbz': 'archive'
    });
  });

  it.each(CASE_SENSITIVE)(
    'two spellings of its cover cannot both take the name: refused, both kept (%s)',
    async (kind) => {
      const files = {
        'S/VOL 1.cbz': 'archive',
        'S/VOL 1.webp': 'cover A',
        'S/Vol 1.webp': 'the other cover'
      };
      const lib = await library(kind, files);
      for (const to of ['Vol 1', 'Vol 2']) {
        await expect((await manager()).renameVolume('S', 'VOL 1', 'S', to)).rejects.toMatchObject({
          code: 'DUPLICATE_FILES'
        });
        expect(await lib.contents()).toEqual(files);
      }
    }
  );
});

describe("renaming a volume onto another volume's name in another spelling", () => {
  const both = () => ({ ...volume('S/Vol 1', 'one'), ...volume('S/Vol 9', 'nine') });

  it.each(KINDS)('is refused with nothing changed (%s)', async (kind) => {
    const lib = await library(kind, both());
    installed({ one: 'Vol 1', nine: 'Vol 9' });
    await expect(
      (await manager()).renameVolume('S', 'Vol 9', 'S', 'vol 1', 'nine')
    ).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
    expect(await lib.contents()).toEqual(both());
  });

  it.each(KINDS)("overwriting leaves only the renamed volume's files (%s)", async (kind) => {
    const lib = await library(kind, both());
    installed({ one: 'Vol 1', nine: 'Vol 9' });
    await (await manager()).renameVolume('S', 'Vol 9', 'S', 'vol 1', 'nine', { overwrite: true });
    expect(await lib.contents()).toEqual({
      ...volume('S/vol 1', 'nine'),
      'S/vol 1.mokuro': fresh('nine', 'vol 1')
    });
  });

  it.each(KINDS)('a move into a series that holds it is refused too (%s)', async (kind) => {
    const files = { ...volume('S/VOL 1', 'mine'), ...volume('T/Vol 1', 'theirs') };
    const lib = await library(kind, files);
    installed({ mine: 'VOL 1' });
    await expect(
      (await manager()).renameVolume('S', 'VOL 1', 'T', 'VOL 1', 'mine')
    ).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
    expect(await lib.contents()).toEqual(files);
  });

  it.each(CASE_SENSITIVE)(
    'a third spelling, held by a volume the sweep did not pick, is refused even with overwrite (%s)',
    async (kind) => {
      // `VOL 1` is the spelling the fold picks for `vol 1` — the volume itself.
      const files = { ...volume('S/VOL 1', 'mine'), ...volume('S/Vol 1', 'other') };
      const lib = await library(kind, files);
      installed({ mine: 'VOL 1' });
      for (const overwrite of [false, true]) {
        await expect(
          (await manager()).renameVolume('S', 'VOL 1', 'S', 'vol 1', 'mine', { overwrite })
        ).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      }
      expect(await lib.contents()).toEqual(files);
    }
  );

  it.each([false, true])(
    'never lands on the main of a volume whose archive is a .zip (overwrite: %s)',
    async (overwrite) => {
      const files = { ...volume('S/Vol 9', 'nine'), 'S/VOL 1.mokuro': 'main of the .zip volume' };
      const lib = await library('webdav', files);
      noteSkippedListedFile('webdav', 'S/VOL 1.zip');
      installed({ nine: 'Vol 9' });
      await expect(
        (await manager()).renameVolume('S', 'Vol 9', 'S', 'Vol 1', 'nine', { overwrite })
      ).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      expect(await lib.contents()).toEqual(files);
    }
  );

  describe.each(KINDS)('overwrite interrupted, then tried again (%s)', (kind) => {
    // Four deletes, the PUT, three moves, the stale main's delete.
    it.each([4, 5, 6, 7, 8])('write %i fails', async (n) => {
      const lib = await library(kind, both());
      installed({ one: 'Vol 1', nine: 'Vol 9' });
      const rename = async (overwrite: boolean) =>
        (await manager()).renameVolume('S', 'Vol 9', 'S', 'vol 1', 'nine', { overwrite });
      lib.failWrite(n);
      await expect(rename(true)).rejects.toThrow('502');
      // Every file of the renamed volume is still in the cloud under one name or the other.
      const held = Object.values(await lib.contents());
      for (const content of ['gcv layer of nine', 'cover of nine', 'archive of nine']) {
        expect(held).toContain(content);
      }
      expect(held.some((c) => c === 'main of nine' || c === fresh('nine', 'vol 1'))).toBe(true);

      await rename(false);
      expect(await lib.contents()).toEqual({
        ...volume('S/vol 1', 'nine'),
        'S/vol 1.mokuro': fresh('nine', 'vol 1')
      });
    });
  });
});

describe('a volume and another whose name differs only in whitespace', () => {
  // `Vol 1`'s archive never went up after its sidecars; `Vol  1` is complete.
  const files = () => ({
    'S/Vol  1.cbz': 'archive of the other',
    'S/Vol  1.mokuro': 'main of the other',
    'S/Vol  1.gcv.mokuro': 'gcv layer of the other',
    'S/Vol 1.mokuro': 'main'
  });

  it("deleting the one takes none of the other's files", async () => {
    const lib = await library('webdav', files());
    installed({ v: 'Vol 1' });
    const cloud = await manager();
    // Not backed up either: the archive there is another volume's.
    expect(cloud.existsInCloud('S', 'Vol 1')).toBe(false);
    await cloud.deleteManagedVolume('S', 'Vol 1', 'v');
    const { 'S/Vol 1.mokuro': _own, ...other } = files();
    expect(await lib.contents()).toEqual(other);
  });

  it("renaming the one moves none of the other's files", async () => {
    const lib = await library('webdav', files());
    installed({ v: 'Vol 1' });
    await (await manager()).renameVolume('S', 'Vol 1', 'S', 'Vol 2', 'v');
    const { 'S/Vol 1.mokuro': _own, ...other } = files();
    expect(await lib.contents()).toEqual({ ...other, 'S/Vol 2.mokuro': fresh('v', 'Vol 2') });
  });

  it('an archive only whitespace tells apart is still the volume’s when nothing is spelled like it', async () => {
    const { 'S/Vol 1.mokuro': _own, ...only } = files();
    const lib = await library('webdav', only);
    installed({ v: 'Vol 1' });
    const cloud = await manager();
    expect(cloud.existsInCloud('S', 'Vol 1')).toBe(true);
    await cloud.deleteManagedVolume('S', 'Vol 1', 'v');
    expect(await lib.contents()).toEqual({});
  });

  it("a .zip volume's main spelled like it says nothing: the archive is still the volume's", async () => {
    await library('webdav', files());
    noteSkippedListedFile('webdav', 'S/Vol 1.zip');
    const cloud = await manager();
    expect(cloud.getManagedCloudFilesForVolume('S', 'Vol 1').map((f) => f.path)).toEqual([
      'S/Vol  1.cbz',
      'S/Vol  1.mokuro',
      'S/Vol  1.gcv.mokuro'
    ]);
  });
});

describe('a rename that stopped half-way, tried again', () => {
  const rename = async (to: string, overwrite = false) =>
    (await manager()).renameVolume('S', 'Vol 1', 'S', to, 'v', { overwrite });
  /** The four files under their new name. */
  const complete = (to: string) => ({
    ...volume(`S/${to}`, 'S/Vol 1'),
    [`S/${to}.mokuro`]: fresh('v', to)
  });

  // A second cover of the volume, for a new name its first cover takes.
  const SECOND_COVERS: [Kind, string, Record<string, string>, Record<string, string>][] = [
    ...CASE_SENSITIVE.map(
      (kind): [Kind, string, Record<string, string>, Record<string, string>] => [
        kind,
        'a second spelling',
        { 'S/Vol 1.WEBP': 'second cover' },
        {}
      ]
    ),
    ...REFUSES_VARIANTS.map(
      (kind): [Kind, string, Record<string, string>, Record<string, string>] => [
        kind,
        'a second copy',
        {},
        { 'S/Vol 1.webp': 'second cover' }
      ]
    )
  ];

  it.each(SECOND_COVERS)(
    'with a second cover, or a second archive, it never starts (%s, %s)',
    async (kind, _, spelled, copied) => {
      for (const [more, copies] of [
        [spelled, copied],
        [{}, { 'S/Vol 1.cbz': 'archive, copy two' }]
      ]) {
        if (!REFUSES_VARIANTS.includes(kind) && Object.keys(copies).length > 0) continue;
        const lib = await library(kind, { ...volume('S/Vol 1'), ...more }, copies);
        const before = await lib.contents();
        installed({ v: 'Vol 1' });
        for (const overwrite of [false, true]) {
          await expect(rename('Vol 2', overwrite)).rejects.toMatchObject({
            code: 'DUPLICATE_FILES'
          });
          expect(await lib.contents()).toEqual(before);
        }
      }
    }
  );

  // `vol 1` on a case-sensitive disk: both archives are listed, and the main, which moves
  // last there, is still at the old name. Nothing tells whose the one at the new name is.
  it.each(['Vol 2', 'vol 1'])(
    'a locked archive on a local folder: copied to %s, removed the second time',
    async (to) => {
      for (const overwrite of [false, true]) {
        const lib = await library('filesystem', volume('S/Vol 1'));
        installed({ v: 'Vol 1' });
        await lib.lockArchive();
        await expect(rename(to)).rejects.toThrow();
        expect((await lib.contents())['S/Vol 1.cbz']).toBe('archive of S/Vol 1');
        if (to === 'vol 1' && !overwrite) {
          await expect(rename(to)).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
          continue;
        }
        await rename(to, overwrite);
        expect(await lib.contents()).toEqual(complete(to));
      }
    }
  );

  it('a locked archive of a volume without OCR: an overwrite keeps the cover that moved', async () => {
    const lib = await library('filesystem', { 'S/Vol 1.cbz': 'archive', 'S/Vol 1.webp': 'cover' });
    const cloud = await manager();
    await lib.lockArchive();
    await expect(cloud.renameVolume('S', 'Vol 1', 'S', 'Vol 2')).rejects.toThrow();
    // No main tells whose the files at the new name are: the user is asked.
    await expect(cloud.renameVolume('S', 'Vol 1', 'S', 'Vol 2')).rejects.toMatchObject({
      code: 'TARGET_EXISTS'
    });
    await cloud.renameVolume('S', 'Vol 1', 'S', 'Vol 2', undefined, { overwrite: true });
    expect(await lib.contents()).toEqual({ 'S/Vol 2.cbz': 'archive', 'S/Vol 2.webp': 'cover' });
  });

  it.each(KINDS)(
    'its OCR replaced in between: goes on unasked, with the new OCR (%s)',
    async (kind) => {
      const main = (text: string) => JSON.stringify({ volume_uuid: 'v', pages: [text] });
      const lib = await library(kind, volume('S/Vol 1'));
      installed({ v: 'Vol 1' });
      rows.generated = () => main('before');
      // Everything moved; only the stale main is left to delete.
      lib.failWrite(4);
      await expect(rename('Vol 2')).rejects.toThrow('502');
      // As an import, an upgrade or a promoted layer does: other OCR, its own hash.
      rows.generated = () => main('replaced since');
      Object.assign(rows.volumes[0], {
        mokuro_sha256: 'f'.repeat(64),
        mokuro_sha256_cloud: undefined
      });
      // The main there names the volume, whatever OCR it holds.
      await rename('Vol 2');
      expect(await lib.contents()).toEqual({
        ...complete('Vol 2'),
        'S/Vol 2.mokuro': main('replaced since')
      });
    }
  );
});

describe('a copy that stopped in a Local Folder, tried again', () => {
  const FOLDERS = ['filesystem', 'filesystem, case-insensitive'] as const;

  it.each(
    FOLDERS.flatMap((kind) =>
      ['.mokuro', '.gcv.mokuro', '.webp', '.cbz'].map((suffix) => [suffix, kind] as const)
    )
  )('the empty %s at the new name takes nobody’s place (%s)', async (suffix, kind) => {
    const lib = await library(kind, volume('S/Vol 1'));
    installed({ v: 'Vol 1' });
    const rename = async () => (await manager()).renameVolume('S', 'Vol 1', 'S', 'Vol 2', 'v');
    await lib.stopCopy(`Vol 2${suffix}`);
    await expect(rename()).rejects.toThrow('disk is full');
    expect((await lib.contents())[`S/Vol 2${suffix}`]).toBe('');
    await rename();
    expect(await lib.contents()).toEqual({
      ...volume('S/Vol 2', 'S/Vol 1'),
      'S/Vol 2.mokuro': fresh('v', 'Vol 2')
    });
  });

  it.each(['.gcv.mokuro', '.webp', '.cbz'])(
    'nor does an empty %s in another spelling of the volume’s own name',
    async (suffix) => {
      const lib = await library('filesystem', volume('S/Vol 1'));
      installed({ v: 'Vol 1' });
      const rename = async () => (await manager()).renameVolume('S', 'Vol 1', 'S', 'vol 1', 'v');
      await lib.stopCopy(`vol 1${suffix}`);
      await expect(rename()).rejects.toThrow('disk is full');
      await rename();
      expect(await lib.contents()).toEqual({
        ...volume('S/vol 1', 'S/Vol 1'),
        'S/vol 1.mokuro': fresh('v', 'vol 1')
      });
    }
  );

  it.each(FOLDERS)('a volume without OCR is not asked about its own archive (%s)', async (kind) => {
    const lib = await library(kind, { 'S/Vol 1.cbz': 'archive', 'S/Vol 1.webp': 'cover' });
    const rename = async () => (await manager()).renameVolume('S', 'Vol 1', 'S', 'Vol 2');
    await lib.stopCopy('.cbz');
    await expect(rename()).rejects.toThrow('disk is full');
    await rename();
    expect(await lib.contents()).toEqual({ 'S/Vol 2.cbz': 'archive', 'S/Vol 2.webp': 'cover' });
  });
});

/** A volume's files with a main that names the volume `uuid`, as a real one does. */
function volumeOf(uuid: string, base: string, name = base): Record<string, string> {
  return {
    ...volume(base, name),
    [`${base}.mokuro`]: JSON.stringify({ volume_uuid: uuid, pages: [name] })
  };
}

describe('a retry beside a backup only case or whitespace tells apart from the old title', () => {
  const rename = async (from: string, overwrite = false) =>
    (await manager()).renameVolume('S', from, 'S', 'Vol 9', 'v', { overwrite });
  const moved = (from: string) => ({
    ...volume('S/Vol 9', `S/${from}`),
    'S/Vol 9.mokuro': fresh('v', 'Vol 9')
  });
  const SIBLINGS: [string, string, Kind[]][] = [
    ['Straße', 'STRASSE', CASE_SENSITIVE],
    ['Vol 1', 'vol 1', CASE_SENSITIVE],
    ['Vol 1', 'Vol  1', [...KINDS]]
  ];
  const cases = SIBLINGS.flatMap(([title, sibling, kinds]) =>
    kinds.map((kind) => [title, sibling, kind] as const)
  );

  it.each(cases)(
    '%s beside %s: that backup is left alone, unasked (%s)',
    async (title, sibling, kind) => {
      const other = volumeOf('w', `S/${sibling}`, 'another volume');
      const { [`S/${sibling}.mokuro`]: _main, ...imageOnly } = other;
      // The old main is still there, or gone; the other volume has OCR, or none.
      for (const left of [{ [`S/${title}.mokuro`]: `main of S/${title}` }, {}]) {
        for (const theirs of [other, imageOnly]) {
          for (const overwrite of [false, true]) {
            const lib = await library(kind, { ...theirs, ...moved(title), ...left });
            installed({ v: title });
            await rename(title, overwrite);
            expect(await lib.contents()).toEqual({ ...theirs, ...moved(title) });
          }
        }
      }
    }
  );

  // `v` never had an archive in the cloud, or has yet to move that one: its main at the
  // new name says neither, nor does the uuid in the main there.
  it.each(cases)(
    '%s beside %s, no archive at the new name: neither moved nor taken for done (%s)',
    async (title, sibling, kind) => {
      const other = volumeOf('w', `S/${sibling}`, 'another volume');
      const files = { ...other, 'S/Vol 9.mokuro': fresh('v', 'Vol 9') };
      const lib = await library(kind, files);
      installed({ v: title });
      for (const overwrite of [false, true]) {
        await expect(rename(title, overwrite)).rejects.toMatchObject({
          code: 'UNCLEAR_OWNER',
          message: expect.stringContaining(`'S/${sibling}'`)
        });
      }
      expect(await lib.contents()).toEqual(files);
    }
  );

  it.each(CASE_SENSITIVE)(
    'nor does its main replace the newer one of an edited volume (%s)',
    async (kind) => {
      const newer = (title: string) =>
        JSON.stringify({ title: 'S', volume: title, volume_uuid: 'v', pages: ['newer'] });
      // The volume's own old main is there still, or gone.
      const oldMain: Record<string, string>[] = [{ 'S/Vol 1.mokuro': newer('Vol 1') }, {}];
      for (const left of oldMain) {
        const files = {
          ...volumeOf('w', 'S/VOL 1', 'another volume'),
          ...left,
          ...volume('S/Vol 9', 'S/Vol 1'),
          'S/Vol 9.mokuro': newer('Vol 9')
        };
        const lib = await library(kind, files);
        installed({ v: 'Vol 1' });
        const { sha256Hex } = await import('#lib/catalog/mokuro-hash.js');
        Object.assign(rows.volumes[0], {
          ocr_edited_at: '2026-10-01T00:00:00.000Z',
          updated_ocr_sha256: await sha256Hex(new Blob([newer('Vol 9')]))
        });
        await rename('Vol 1');
        const { 'S/Vol 1.mokuro': _stale, ...rest } = files as Record<string, string>;
        expect(await lib.contents()).toEqual(rest);
      }
    }
  );

  // The PUT, the layer, the cover, the archive, the stale main's delete.
  it.each(KINDS.flatMap((kind) => [1, 2, 3, 4].map((n) => [n, kind] as const)))(
    'its own backup in another spelling still moves: write %i fails (%s)',
    async (n, kind) => {
      for (const spelled of ['VOL 1', 'Vol  1']) {
        const lib = await library(kind, volumeOf('v', `S/${spelled}`));
        installed({ v: 'Vol 1' });
        lib.failWrite(n);
        await expect(rename('Vol 1')).rejects.toThrow('502');
        await rename('Vol 1');
        expect(await lib.contents()).toEqual(moved(spelled));
      }
    }
  );
});

describe('a retry with a main of another volume at the new name in another spelling', () => {
  it.each(CASE_SENSITIVE)('knows its own, listed first or last (%s)', async (kind) => {
    const own = {
      ...volume('S/Vol 2', 'S/Vol 1'),
      'S/Vol 2.mokuro': fresh('v', 'Vol 2'),
      'S/Vol 1.mokuro': 'main of S/Vol 1'
    };
    const whole = volumeOf('w', 'S/vol 2', 'another volume');
    const { 'S/vol 2.cbz': _archive, ...sidecars } = whole;
    for (const other of [whole, sidecars]) {
      for (const files of [
        { ...other, ...own },
        { ...own, ...other }
      ]) {
        for (const overwrite of [false, true]) {
          const lib = await library(kind, files);
          installed({ v: 'Vol 1' });
          await (await manager()).renameVolume('S', 'Vol 1', 'S', 'Vol 2', 'v', { overwrite });
          const { 'S/Vol 1.mokuro': _stale, ...rest } = files;
          expect(await lib.contents()).toEqual(rest);
        }
      }
    }
  });
});

it.each(CASE_SENSITIVE)(
  'a retry writes its main onto its own, not onto another spelled like the new title (%s)',
  async (kind) => {
    const files = {
      'S/Vol 2.mokuro': JSON.stringify({ volume_uuid: 'w' }),
      'S/vol 2.mokuro': mainOf('v', 'the main uploaded before'),
      'S/Vol 1.mokuro': 'main'
    };
    const lib = await library(kind, files);
    installed({ v: 'Vol 1' });
    await (await manager()).renameVolume('S', 'Vol 1', 'S', 'Vol 2', 'v');
    expect(await lib.contents()).toEqual({
      'S/Vol 2.mokuro': files['S/Vol 2.mokuro'],
      'S/vol 2.mokuro': fresh('v', 'Vol 2')
    });
  }
);

describe('a new spelling for a volume whose backup differs from its title in whitespace', () => {
  // The PUT, the layer, the cover, the archive, the stale main's delete.
  it.each(KINDS.flatMap((kind) => [0, 1, 2, 3, 4].map((n) => [n, kind] as const)))(
    'write %i fails: the retry moves the rest (%s)',
    async (n, kind) => {
      const lib = await library(kind, volumeOf('v', 'S/VOL  1'));
      installed({ v: 'VOL 1' });
      const rename = async () => (await manager()).renameVolume('S', 'VOL 1', 'S', 'vol 1', 'v');
      lib.failWrite(n);
      await expect(rename()).rejects.toThrow('502');
      await rename();
      expect(await lib.contents()).toEqual({
        ...volume('S/vol 1', 'S/VOL  1'),
        'S/vol 1.mokuro': fresh('v', 'vol 1')
      });
    }
  );
});

describe('a main that names the one before it (an edited volume without a snapshot)', () => {
  // The PUT, the layer, the cover, the archive, the stale main's delete.
  it.each([1, 2, 3, 4])('write %i fails: the retry knows the main it uploaded', async (n) => {
    const lib = await library('webdav', volume('S/Vol 1'));
    installed({ v: 'Vol 1' });
    rows.generated = () =>
      mainOf('v', `edited main, base ${rows.volumes[0].mokuro_sha256 ?? 'x'.repeat(64)}`);
    const rename = async () => (await manager()).renameVolume('S', 'Vol 1', 'S', 'Vol 2', 'v');
    lib.failWrite(n);
    await expect(rename()).rejects.toThrow('502');
    const main = rows.generated();
    await rename();
    expect(await lib.contents()).toEqual({
      ...volume('S/Vol 2', 'S/Vol 1'),
      'S/Vol 2.mokuro': main
    });
  });
});

describe('a series rename that failed for one volume, tried again', () => {
  const both = [
    { volumeUuid: 'one', volumeTitle: 'Vol 1' },
    { volumeUuid: 'two', volumeTitle: 'Vol 2' }
  ];
  /** The first try moves volume one and fails for volume two; the row of one is `T`'s then. */
  async function retried(lib: Library, failingWrite: number) {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    installed({ one: 'Vol 1', two: 'Vol 2' });
    const cloud = await manager();
    lib.failWrite(failingWrite);
    const first = await cloud.renameSeries('S', 'T', both);
    expect(first.renamedVolumeUuids).toEqual(['one']);
    installed({ two: 'Vol 2' });
    return cloud.renameSeries('S', 'T', [both[1]]);
  }
  const files = () => ({ ...volume('S/Vol 1', 'one'), ...volume('S/Vol 2', 'two') });

  it.each(REFUSES_VARIANTS)(
    'second copies of a cover and a layer refuse the whole series, before anything moved (%s)',
    async (kind) => {
      const secondCopies: Record<string, string>[] = [
        { 'S/Vol 2.webp': 'second cover' },
        { 'S/Vol 2.gcv.mokuro': 'second layer' }
      ];
      for (const copies of secondCopies) {
        const lib = await library(kind, files(), copies);
        const before = await lib.contents();
        installed({ one: 'Vol 1', two: 'Vol 2' });
        await expect((await manager()).renameSeries('S', 'T', both)).rejects.toMatchObject({
          code: 'DUPLICATE_FILES'
        });
        expect(await lib.contents()).toEqual(before);
      }
    }
  );

  it.each(CASE_SENSITIVE)('and so does a second spelling of a cover (%s)', async (kind) => {
    const before = { ...files(), 'S/Vol 2.WEBP': 'second cover' };
    const lib = await library(kind, before);
    installed({ one: 'Vol 1', two: 'Vol 2' });
    await expect((await manager()).renameSeries('S', 'T', both)).rejects.toMatchObject({
      code: 'DUPLICATE_FILES'
    });
    expect(await lib.contents()).toEqual(before);
  });

  it('a layer of the other volume this device never synced refuses nothing', async () => {
    const lib = await library('webdav', { ...files(), 'S/Vol 1.hayai.mokuro': 'their layer' });
    const result = await retried(lib, 5);
    expect(result).toMatchObject({ renamedVolumeUuids: ['two'], failures: [] });
    expect((await lib.contents())['S/Vol 1.hayai.mokuro']).toBe('their layer');
  });

  it('a volume only the cloud has still refuses, archive or main alone', async () => {
    for (const [path, content] of [
      ['S/Vol 3.cbz', 'archive'],
      ['S/Vol 3.mokuro', 'main']
    ]) {
      const lib = await library('webdav', { ...files(), [path]: content });
      installed({ one: 'Vol 1', two: 'Vol 2' });
      await expect((await manager()).renameSeries('S', 'T', both)).rejects.toMatchObject({
        code: 'CLOUD_ONLY_VOLUMES'
      });
      expect(await lib.contents()).toEqual({ ...files(), [path]: content });
    }
  });
});

describe('renaming a volume to the name of a .zip, .cbr or .rar', () => {
  it.each([false, true])('is refused with nothing changed (overwrite: %s)', async (overwrite) => {
    const lib = await library('webdav', volume('S/Vol 9', 'nine'));
    noteSkippedListedFile('webdav', 'S/VOL 1.zip');
    installed({ nine: 'Vol 9' });
    await expect(
      (await manager()).renameVolume('S', 'Vol 9', 'S', 'Vol 1', 'nine', { overwrite })
    ).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
    expect(await lib.contents()).toEqual(volume('S/Vol 9', 'nine'));
  });

  // The PUT, the layer, the cover, the archive, the stale main's delete.
  it.each([1, 2, 3, 4])(
    'one that turns up after write %i failed does not stop the retry',
    async (n) => {
      const lib = await library('webdav', volume('S/Vol 9', 'nine'));
      installed({ nine: 'Vol 9' });
      const rename = async () => (await manager()).renameVolume('S', 'Vol 9', 'S', 'Vol 1', 'nine');
      lib.failWrite(n);
      await expect(rename()).rejects.toThrow('502');
      noteSkippedListedFile('webdav', 'S/Vol 1.zip');
      await rename();
      expect(await lib.contents()).toEqual({
        ...volume('S/Vol 1', 'nine'),
        'S/Vol 1.mokuro': fresh('nine', 'Vol 1')
      });
    }
  );

  // Its main and cover are listed, its archive never is.
  it.each([false, true])(
    'nor from `s` to `S`, where the .zip has the very name (overwrite: %s)',
    async (overwrite) => {
      const files = {
        ...volume('s/Vol 1'),
        'S/Vol 1.mokuro': 'main of the zip',
        'S/Vol 1.webp': 'cover of the zip'
      };
      const lib = await library('webdav', files);
      noteSkippedListedFile('webdav', 'S/Vol 1.zip');
      rows.volumes = [{ volume_uuid: 'v', series_title: 's', volume_title: 'Vol 1' }];
      rows.layers = [{ uuid: 'v', layerId: 'gcv' }];
      await expect(
        (await manager()).renameVolume('s', 'Vol 1', 'S', 'Vol 1', 'v', { overwrite })
      ).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      expect(await lib.contents()).toEqual(files);
    }
  );

  it('a volume beside a .zip of its own name can still be respelled', async () => {
    const lib = await library('webdav', volume('S/Vol 1'));
    noteSkippedListedFile('webdav', 'S/Vol 1.zip');
    installed({ v: 'Vol 1' });
    await (await manager()).renameVolume('S', 'Vol 1', 'S', 'vol 1', 'v');
    expect(Object.keys(await lib.contents()).sort()).toEqual(Object.keys(volume('S/vol 1')).sort());
  });
});

describe('a volume with only a main in the cloud', () => {
  const nine = { 'S/Vol 9.mokuro': 'main of nine' };

  it.each(KINDS)('never takes the name of another backup unasked (%s)', async (kind) => {
    const files = { ...volume('S/Vol 1', 'one'), ...nine };
    for (const to of ['Vol 1', 'vol 1']) {
      const lib = await library(kind, files);
      installed({ one: 'Vol 1', nine: 'Vol 9' });
      const rename = async (overwrite: boolean) =>
        (await manager()).renameVolume('S', 'Vol 9', 'S', to, 'nine', { overwrite });
      await expect(rename(false)).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      expect(await lib.contents()).toEqual(files);
      await rename(true);
      expect(await lib.contents()).toEqual({ [`S/${to}.mokuro`]: fresh('nine', to) });
    }
  });

  it.each([
    ['of the same size', { 'S/Vol 1.mokuro': fresh('NINE', 'Vol 1') }],
    ['gzipped', { 'S/Vol 1.mokuro.gz': 'gzipped main of one' }]
  ])('nor when the main there is %s', async (_, main) => {
    const files = { 'S/Vol 1.cbz': 'archive of one', ...main, ...nine };
    const lib = await library('webdav', files);
    installed({ nine: 'Vol 9' });
    await expect(
      (await manager()).renameVolume('S', 'Vol 9', 'S', 'Vol 1', 'nine')
    ).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
    expect(await lib.contents()).toEqual(files);
  });

  it.each([0, 1, 2, 3])(
    'an overwrite interrupted at delete %i: what is left of the other backup still asks',
    async (n) => {
      const lib = await library('webdav', { ...volume('S/Vol 1', 'one'), ...nine });
      installed({ one: 'Vol 1', nine: 'Vol 9' });
      const rename = async (overwrite: boolean) =>
        (await manager()).renameVolume('S', 'Vol 9', 'S', 'Vol 1', 'nine', { overwrite });
      lib.failWrite(n);
      await expect(rename(true)).rejects.toThrow('502');
      // Its archive goes last. The main stays to be written over, and alone it asks nothing.
      if (n < 3) await expect(rename(false)).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      await rename(n < 3);
      expect(await lib.contents()).toEqual({ 'S/Vol 1.mokuro': fresh('nine', 'Vol 1') });
    }
  );

  it.each(KINDS)('its own retry is not asked about the main it uploaded (%s)', async (kind) => {
    const lib = await library(kind, nine);
    installed({ nine: 'Vol 9' });
    const rename = async () => (await manager()).renameVolume('S', 'Vol 9', 'S', 'Vol 1', 'nine');
    lib.failWrite(1);
    await expect(rename()).rejects.toThrow('502');
    await rename();
    expect(await lib.contents()).toEqual({ 'S/Vol 1.mokuro': fresh('nine', 'Vol 1') });
  });
});

describe('a volume never backed up, beside a backup only whitespace tells apart from it', () => {
  it.each(KINDS)('renaming or deleting it leaves that backup alone (%s)', async (kind) => {
    const lib = await library(kind, volume('S/Vol 1', 'one'));
    installed({ one: 'Vol 1', two: 'Vol  1' });
    const cloud = await manager();
    expect(await cloud.renameVolume('S', 'Vol  1', 'S', 'Vol 2', 'two')).toBe(0);
    await cloud.deleteManagedVolume('S', 'Vol  1', 'two');
    expect(await lib.contents()).toEqual(volume('S/Vol 1', 'one'));
  });

  it('a series rename moves that backup under its own name', async () => {
    const lib = await library('webdav', volume('S/Vol 1', 'one'));
    installed({ two: 'Vol  1', one: 'Vol 1' });
    const result = await (
      await manager()
    ).renameSeries('S', 'T', [
      { volumeUuid: 'two', volumeTitle: 'Vol  1' },
      { volumeUuid: 'one', volumeTitle: 'Vol 1' }
    ]);
    expect(result.failures).toEqual([]);
    expect(await lib.contents()).toEqual({
      ...volume('T/Vol 1', 'one'),
      'T/Vol 1.mokuro': fresh('one', 'Vol 1')
    });
  });
});

describe('a new title that makes one of the volume’s own files stand in the way', () => {
  it.each([false, true])(
    'the main on its own layer is refused (overwrite: %s)',
    async (overwrite) => {
      const lib = await library('webdav', volume('S/Vol 1'));
      installed({ v: 'Vol 1' });
      await expect(
        (await manager()).renameVolume('S', 'Vol 1', 'S', 'Vol 1.gcv', 'v', { overwrite })
      ).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      expect(await lib.contents()).toEqual(volume('S/Vol 1'));
    }
  );

  it('and a layer on its own main', async () => {
    const lib = await library('webdav', volume('S/Vol 1.gcv'));
    installed({ v: 'Vol 1.gcv' });
    await expect(
      (await manager()).renameVolume('S', 'Vol 1.gcv', 'S', 'Vol 1', 'v')
    ).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
    expect(await lib.contents()).toEqual(volume('S/Vol 1.gcv'));
  });

  // The PUT is write 0: the main is at the new name, and reads like the layer `gcv`
  // of the old one, which this device has and the cloud does not.
  it.each(KINDS.flatMap((kind) => [1, 2, 3].map((n) => [n, kind] as const)))(
    'stopped at write %i, the retry knows its main from a layer of that name (%s)',
    async (n, kind) => {
      const files = volume('S/Vol 1');
      delete files['S/Vol 1.gcv.mokuro'];
      const lib = await library(kind, files);
      installed({ v: 'Vol 1' });
      const rename = async () =>
        (await manager()).renameVolume('S', 'Vol 1', 'S', 'Vol 1.gcv', 'v');
      lib.failWrite(n);
      await expect(rename()).rejects.toThrow('502');
      await rename();
      expect(await lib.contents()).toEqual({
        'S/Vol 1.gcv.mokuro': fresh('v', 'Vol 1.gcv'),
        'S/Vol 1.gcv.webp': 'cover of S/Vol 1',
        'S/Vol 1.gcv.cbz': 'archive of S/Vol 1'
      });
    }
  );
});

describe('an edited volume whose cloud main is newer than the OCR it was edited on', () => {
  const NEWER = JSON.stringify({ title: 'S', volume: 'Vol 1', volume_uuid: 'v', pages: ['newer'] });
  const retitled = (to: string) => JSON.stringify({ ...JSON.parse(NEWER), volume: to });
  async function edited(kind: Kind, extra: Record<string, string> = {}) {
    const lib = await library(kind, { ...volume('S/Vol 1'), 'S/Vol 1.mokuro': NEWER, ...extra });
    installed({ v: 'Vol 1' });
    const { sha256Hex } = await import('#lib/catalog/mokuro-hash.js');
    Object.assign(rows.volumes[0], {
      ocr_edited_at: '2026-10-01T00:00:00.000Z',
      updated_ocr_sha256: await sha256Hex(new Blob([NEWER]))
    });
    return lib;
  }
  const rename = async (to: string, overwrite = false) =>
    (await manager()).renameVolume('S', 'Vol 1', 'S', to, 'v', { overwrite });

  it.each(KINDS)('respelled, that main is moved as it is (%s)', async (kind) => {
    const lib = await edited(kind);
    await rename('vol 1');
    const spelled = RESPELLS.includes(kind) ? 'vol 1' : 'Vol 1';
    expect(await lib.contents()).toEqual({
      ...volume(`S/${spelled}`, 'S/Vol 1'),
      [`S/${spelled}.mokuro`]: NEWER
    });
  });

  it('respelled on a server that deletes before it uploads, no failure loses it', async () => {
    const lib = await edited('webdav');
    lib.losePut();
    await rename('vol 1').catch(() => {});
    await rename('vol 1').catch(() => {});
    expect(Object.values(await lib.contents())).toContain(NEWER);
  });

  // The PUT, the layer, the cover, the archive, the deletes of the two old mains.
  it.each([0, 1, 2, 3, 4, 5])(
    'renamed with an older .mokuro.gz beside it: write %i fails, the retry keeps the newer',
    async (n) => {
      const lib = await edited('webdav', { 'S/Vol 1.mokuro.gz': 'older main, gzipped' });
      lib.failWrite(n);
      await expect(rename('Vol 2')).rejects.toThrow('502');
      await rename('Vol 2');
      expect(await lib.contents()).toEqual({
        ...volume('S/Vol 2', 'S/Vol 1'),
        'S/Vol 2.mokuro': retitled('Vol 2')
      });
    }
  );

  it.each(['Vol 2', 'vol 1'])(
    'a locked archive on a local folder: the retry to %s keeps the newer',
    async (to) => {
      const lib = await edited('filesystem');
      await lib.lockArchive();
      await expect(rename(to)).rejects.toThrow();
      // With the main still at the old name, the archive at the new one asks.
      await rename(to, to === 'vol 1');
      expect(await lib.contents()).toEqual({
        ...volume(`S/${to}`, 'S/Vol 1'),
        [`S/${to}.mokuro`]: to === 'vol 1' ? NEWER : retitled(to)
      });
    }
  );
});

describe('a retry for an edited volume whose backup is spelled unlike its title', () => {
  const newer = (title: string, uuid?: string, series = 'S') =>
    JSON.stringify({ title: series, volume: title, volume_uuid: uuid, pages: ['newer'] });
  /** The cloud holds `vol 1` with a newer main than the row `Vol 1` was edited on. */
  async function edited(kind: Kind, uuid?: string) {
    const lib = await library(kind, {
      ...volume('S/vol 1'),
      'S/vol 1.mokuro': newer('vol 1', uuid)
    });
    installed({ v: 'Vol 1' });
    const { sha256Hex } = await import('#lib/catalog/mokuro-hash.js');
    Object.assign(rows.volumes[0], {
      ocr_edited_at: '2026-10-01T00:00:00.000Z',
      updated_ocr_sha256: await sha256Hex(new Blob([newer('vol 1', uuid)]))
    });
    return lib;
  }
  const rename = async (overwrite = false) =>
    (await manager()).renameVolume('S', 'Vol 1', 'S', 'Vol 2', 'v', { overwrite });
  const moved = (base: string, uuid?: string, series = 'S') => ({
    ...volume(base, 'S/vol 1'),
    [`${base}.mokuro`]: newer(base.split('/')[1], uuid, series)
  });

  describe.each(KINDS)('%s', (kind) => {
    // The PUT, the layer, the cover, the archive, the stale main's delete.
    it.each(
      FAILURES.flatMap(([how, fail]) =>
        ['of the server', undefined].flatMap((uuid) =>
          [0, 1, 2, 3, 4].map((n) => ({ how, fail, uuid, n }))
        )
      )
    )('write $n fails ($how, uuid $uuid): it goes on unasked', async ({ fail, uuid, n }) => {
      const lib = await edited(kind, uuid);
      fail(lib, n);
      await expect(rename()).rejects.toThrow(/50[24]/);
      await rename();
      expect(await lib.contents()).toEqual(moved('S/Vol 2', uuid));
    });

    it.each([0, 1, 2, 3, 4])('a series rename, which cannot ask, write %i fails', async (n) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const lib = await edited(kind, 'of the server');
      const toT = async () =>
        (await manager()).renameSeries('S', 'T', [{ volumeUuid: 'v', volumeTitle: 'Vol 1' }]);
      loseAnswer(n);
      expect((await toT()).failures).toHaveLength(1);
      expect((await toT()).failures).toEqual([]);
      expect(await lib.contents()).toEqual(moved('T/Vol 1', 'of the server', 'T'));
    });
  });

  it.each(
    ['filesystem', 'filesystem, case-insensitive'].flatMap((kind) =>
      ['.gcv.mokuro', '.webp', '.cbz'].map((suffix) => [suffix, kind as Kind] as const)
    )
  )('a locked %s on a local folder is replaced by itself (%s)', async (suffix, kind) => {
    const lib = await edited(kind, 'of the server');
    await lib.lockArchive(suffix);
    await expect(rename()).rejects.toThrow('locked');
    await rename();
    expect(await lib.contents()).toEqual(moved('S/Vol 2', 'of the server'));
  });

  it('another volume at the new name still asks, whatever uuid the newer main has', async () => {
    const lib = await edited('webdav', 'of the server');
    const theirs = volumeOf('w', 'S/Vol 2', 'another volume');
    const before = { ...(await lib.contents()), ...theirs };
    const again = await library('webdav', before);
    await expect(rename()).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
    expect(await again.contents()).toEqual(before);
  });
});

describe('a delete that failed half-way beside a backup of almost the same name', () => {
  const without = (files: Record<string, string>, ...suffixes: string[]) =>
    Object.fromEntries(
      Object.entries(files).filter(([path]) => !suffixes.some((suffix) => path.endsWith(suffix)))
    );
  const NAMES = [
    ['Vol 1', 'VOL 1'],
    ['vol 1', 'Vol 1'],
    ['Vol 1', 'Vol  1'],
    ['Straße', 'STRASSE']
  ];
  const del = async (title: string) => (await manager()).deleteManagedVolume('S', title, 'b');
  /** What the volume of no row here has: an archive and a cover, and no main. */
  const theirs = (title: string) =>
    without(volume(`S/${title}`, 'the other'), '.gcv.mokuro', '.mokuro');

  describe.each(CASE_SENSITIVE)('%s', (kind) => {
    // The cover, the main and the archive of the volume, in that order; without a main two.
    it.each(
      NAMES.flatMap(([title, other]) =>
        FAILURES.flatMap(([how, fail]) =>
          ['a main', 'no main'].flatMap((main) =>
            [0, 1, 2].map((n) => ({ title, other, how, fail, main, n }))
          )
        )
      )
    )('$title beside $other, $main, delete $n fails ($how)', async (names) => {
      const { title, other, fail, main, n } = names;
      const own = without(volumeOf('b', `S/${title}`), '.gcv.mokuro');
      const lib = await library(kind, {
        ...(main === 'a main' ? own : without(own, '.mokuro')),
        ...theirs(other)
      });
      installed({ b: title });
      fail(lib, n);
      const failed = await del(title).then(
        () => false,
        () => true
      );
      lib.failWrite(-1);
      // As the user would: again, while the listing shows the volume's own backup.
      await active.list();
      const left = Object.keys(await lib.contents()).some((path) => path.startsWith(`S/${title}.`));
      if (failed && left) await del(title);
      expect(await lib.contents()).toEqual(theirs(other));
    });

    it('a sidecar that cannot be deleted keeps the archive, so the volume stays backed up', async () => {
      const lib = await library(kind, volumeOf('b', 'S/Vol 1'));
      installed({ b: 'Vol 1' });
      lib.failWrite(1);
      await expect(del('Vol 1')).rejects.toThrow('502');
      expect(Object.keys(await lib.contents())).toEqual(
        expect.arrayContaining(['S/Vol 1.cbz', 'S/Vol 1.mokuro'])
      );
      await del('Vol 1');
      expect(await lib.contents()).toEqual({});
    });
  });

  describe.each(
    CASE_SENSITIVE.flatMap((kind) => NAMES.map(([title, other]) => ({ kind, title, other })))
  )('only $title without its archive is left, $other has one ($kind)', ({ kind, title, other }) => {
    const LEFT: [string, () => Record<string, string>][] = [
      ['its main', () => ({ [`S/${title}.mokuro`]: mainOf('b', 'own') })],
      ['its cover', () => ({ [`S/${title}.webp`]: 'own cover' })]
    ];

    it.each(LEFT)('%s: a delete takes nothing else', async (_, left) => {
      const lib = await library(kind, { ...left(), ...theirs(other) });
      installed({ b: title });
      await del(title);
      expect(await lib.contents()).toEqual(theirs(other));
    });

    it.each(LEFT)('%s: a rename, or that of the series, is refused', async (_, left) => {
      const files = { ...left(), ...theirs(other) };
      const lib = await library(kind, files);
      installed({ b: title });
      const cloud = await manager();
      const refusal = {
        code: 'UNCLEAR_OWNER',
        message: expect.stringContaining(`'S/${other}'`)
      };
      await expect(cloud.renameVolume('S', title, 'S', 'Vol 5', 'b')).rejects.toMatchObject(
        refusal
      );
      await expect(
        cloud.renameSeries('S', 'T', [{ volumeUuid: 'b', volumeTitle: title }])
      ).rejects.toMatchObject(refusal);
      expect(await lib.contents()).toEqual(files);
    });

    // Spelled `other` in the cloud, the volume has a title of its own here.
    it.each(LEFT)('%s: nor when a volume here folds like both', async (_, left) => {
      const third = [...title].map((c, i) => (i % 2 ? c.toLowerCase() : c.toUpperCase())).join('');
      const lib = await library(kind, { ...left(), ...theirs(other) });
      installed({ b: title, o: third === title || third === other ? title.toUpperCase() : third });
      await del(title);
      expect(await lib.contents()).toEqual(theirs(other));
    });
  });

  it.each(CASE_SENSITIVE)(
    'nor does the main left behind keep the other volume here from its own archive unsaid (%s)',
    async (kind) => {
      const files = { 'S/Vol 1.mokuro': mainOf('b', 'own'), ...theirs('VOL 1') };
      const lib = await library(kind, files);
      installed({ b: 'Vol 1', o: 'vol 1' });
      const cloud = await manager();
      // It may be the archive of either: `o` is told so, not renamed past it.
      await expect(cloud.renameVolume('S', 'vol 1', 'S', 'Vol 5', 'o')).rejects.toMatchObject({
        code: 'UNCLEAR_OWNER'
      });
      await expect(cloud.deleteManagedVolume('S', 'vol 1', 'o')).resolves.toBe(0);
      expect(await lib.contents()).toEqual(files);
    }
  );
});

// Spelled like no volume here, a backup is known by the uuid in its main alone.
describe('a delete of a volume only its main tells from another', () => {
  const own = () => {
    const { 'S/VOL 1.gcv.mokuro': _layer, ...files } = volumeOf('v', 'S/VOL 1');
    return files;
  };
  const theirs = { 'S/vol 1.cbz': 'archive of another', 'S/vol 1.webp': 'cover of another' };
  const del = async (title: string) => (await manager()).deleteManagedVolume('S', title, 'v');

  const CASES = KINDS.flatMap((kind) =>
    FAILURES.flatMap(([how, fail]) => [0, 1, 2].map((n) => ({ kind, how, fail, n })))
  );
  /** Deletes the volume, again if that failed, as the user would. */
  async function delTwice(lib: Library, title: string) {
    const failed = await del(title).then(
      () => false,
      () => true
    );
    lib.failWrite(-1);
    await active.list();
    if (failed) await del(title);
  }

  // The cover, the archive, the main.
  it.each(CASES)(
    'from one here: write $n fails ($how), all of it goes ($kind)',
    async ({ kind, fail, n }) => {
      const lib = await library(kind, own());
      installed({ v: 'Vol  1', w: 'vol 1' });
      fail(lib, n);
      await delTwice(lib, 'Vol  1');
      expect(await lib.contents()).toEqual({});
    }
  );

  // The cover, the main, the archive: a main left alone would vouch for `vol 1.cbz`.
  it.each(CASES.filter(({ kind }) => CASE_SENSITIVE.includes(kind)))(
    'from one in the cloud: write $n fails ($how), that one stays whole ($kind)',
    async ({ kind, how, fail, n }) => {
      const lib = await library(kind, { ...own(), ...theirs });
      installed({ v: 'Vol 1' });
      fail(lib, n);
      await delTwice(lib, 'Vol 1');
      // Without the main nothing tells which of two archives is the volume's.
      const isUnclear = n === 2 && how === 'not done';
      const left = isUnclear ? { 'S/VOL 1.cbz': own()['S/VOL 1.cbz'] } : {};
      expect(await lib.contents()).toEqual({ ...left, ...theirs });
    }
  );

  it.each(KINDS)('an archive the server refuses to delete keeps its main (%s)', async (kind) => {
    const lib = await library(kind, own());
    installed({ v: 'Vol  1', w: 'vol 1' });
    const provider = active.provider as { deleteFile(file: CloudFileMetadata): Promise<void> };
    active.provider = new Proxy(provider, {
      get: (target, key) => {
        const value = Reflect.get(target, key, target);
        if (key !== 'deleteFile') return typeof value === 'function' ? value.bind(target) : value;
        return async (file: CloudFileMetadata) => {
          if (file.path.endsWith('.cbz')) throw Object.assign(new Error('403'), { status: 403 });
          return target.deleteFile(file);
        };
      }
    });
    await expect(del('Vol  1')).rejects.toThrow('S/VOL 1.cbz: 403');
    expect(Object.keys(await lib.contents()).sort()).toEqual(['S/VOL 1.cbz', 'S/VOL 1.mokuro']);
  });
});

describe('a retry whose old main names no volume here, spelled unlike the title', () => {
  const SEAL = `v1:${'a'.repeat(64)}`;
  const sealed = (uuid: string, seal: string) =>
    JSON.stringify({ volume_uuid: uuid, ocr_engine: { id: 'hayai', seal }, pages: [uuid] });
  const MAINS = [
    ['a uuid of no volume here', mainOf('of the server', 'main')],
    ['no uuid', JSON.stringify({ pages: ['main'] })],
    ['nothing that can be read', 'main']
  ];
  const files = (main: string) => ({ ...volume('S/vol 1'), 'S/vol 1.mokuro': main });
  const rename = async (overwrite = false) =>
    (await manager()).renameVolume('S', 'Vol 1', 'S', 'Vol 2', 'v', { overwrite });

  describe.each(KINDS)('%s', (kind) => {
    // The PUT, the layer, the cover, the archive.
    it.each(MAINS.flatMap(([what, main]) => [1, 2, 3].map((n) => ({ what, main, n }))))(
      '$what, write $n fails: refused, not taken for done',
      async ({ main, n }) => {
        const lib = await library(kind, files(main));
        installed({ v: 'Vol 1' });
        lib.failWrite(n);
        await expect(rename()).rejects.toThrow('502');
        const half = await lib.contents();
        for (const overwrite of [false, true]) {
          await expect(rename(overwrite)).rejects.toMatchObject({
            code: 'UNCLEAR_OWNER',
            message: expect.stringContaining("'S/vol 1'")
          });
        }
        expect(await lib.contents()).toEqual(half);
        // As the message says: under its title the backup is the volume's.
        const respelled = Object.fromEntries(
          Object.entries(half).map(([path, content]) => [path.replace('vol 1', 'Vol 1'), content])
        );
        const again = await library(kind, respelled);
        await rename();
        expect(await again.contents()).toEqual({
          ...volume('S/Vol 2', 'S/vol 1'),
          'S/Vol 2.mokuro': fresh('v', 'Vol 2')
        });
      }
    );

    it('and in a series rename the volume counts as failed', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const lib = await library(kind, files(MAINS[0][1]));
      installed({ v: 'Vol 1' });
      const toT = async () =>
        (await manager()).renameSeries('S', 'T', [{ volumeUuid: 'v', volumeTitle: 'Vol 1' }]);
      lib.failWrite(2);
      expect((await toT()).failures).toHaveLength(1);
      expect(await toT()).toMatchObject({
        renamedVolumeUuids: [],
        failures: [{ volumeUuid: 'v', error: { code: 'UNCLEAR_OWNER' } }]
      });
    });

    // A server read the images: the uuid is its own, the seal is that of the OCR here.
    it.each([1, 2, 3, 4])('the seal of the OCR here tells, write %i fails', async (n) => {
      const lib = await library(kind, files(sealed('of the server', SEAL)));
      installed({ v: 'Vol 1' });
      rows.generated = () => sealed('v', SEAL);
      lib.failWrite(n);
      await expect(rename()).rejects.toThrow('502');
      await rename();
      expect(await lib.contents()).toEqual({
        ...volume('S/Vol 2', 'S/vol 1'),
        'S/Vol 2.mokuro': sealed('v', SEAL)
      });
    });

    it('but not once the archive has come: another copy of the book stays', async () => {
      const both = {
        ...files(sealed('of the server', SEAL)),
        ...volume('S/Vol 2', 'the volume renamed'),
        'S/Vol 2.mokuro': sealed('v', SEAL)
      };
      const lib = await library(kind, both);
      installed({ v: 'Vol 1' });
      rows.generated = () => sealed('v', SEAL);
      for (const overwrite of [false, true]) {
        await expect(rename(overwrite)).resolves.toBe(0);
        expect(await lib.contents()).toEqual(both);
      }
    });

    it('another seal does not', async () => {
      const half = {
        ...files(sealed('elsewhere', `v1:${'b'.repeat(64)}`)),
        'S/Vol 2.mokuro': sealed('v', SEAL)
      };
      const lib = await library(kind, half);
      installed({ v: 'Vol 1' });
      rows.generated = () => sealed('v', SEAL);
      await expect(rename()).rejects.toMatchObject({ code: 'UNCLEAR_OWNER' });
      expect(await lib.contents()).toEqual(half);
    });
  });
});

describe('a new title that reads as a layer of the volume beside it', () => {
  const TITLES = ['Vol 1.5', 'Vol 1.gcv'];
  /** A main as the app writes it, with the titles in it. */
  const titled = (uuid: string, title: string) =>
    JSON.stringify({ title: 'S', volume: title, volume_uuid: uuid, pages: [] });
  const rename = async (to: string, overwrite = false) =>
    (await manager()).renameVolume('S', 'Vol 2', 'S', to, 'v', { overwrite });

  // The PUT, the layer, the cover, the archive, the stale main's delete.
  it.each(
    KINDS.flatMap((kind) =>
      TITLES.flatMap((to) =>
        ['Vol 1', 'vol 1'].flatMap((beside) =>
          [0, 1, 2, 3, 4].map((n) => ({ kind, to, beside, n }))
        )
      )
    )
  )('$to beside $beside: the answer to write $n is lost ($kind)', async (names) => {
    const { kind, to, beside, n } = names;
    const other = { [`S/${beside}.cbz`]: 'archive of the other' };
    const lib = await library(kind, { ...volumeOf('v', 'S/Vol 2'), ...other });
    installed({ v: 'Vol 2' });
    rows.generated = () => titled('v', to);
    loseAnswer(n);
    await expect(rename(to)).rejects.toThrow('504');
    await rename(to);
    expect(await lib.contents()).toEqual({
      ...volume(`S/${to}`, 'S/Vol 2'),
      [`S/${to}.mokuro`]: titled('v', to),
      ...other
    });
  });

  it.each(KINDS.flatMap((kind) => [0, 1, 2, 3].map((n) => ({ kind, n }))))(
    'its own old name is the one before the dot: the answer to write $n is lost ($kind)',
    async ({ kind, n }) => {
      const { 'S/Vol 1.gcv.mokuro': _, ...files } = volumeOf('v', 'S/Vol 1');
      const lib = await library(kind, files);
      installed({ v: 'Vol 1' });
      rows.generated = () => titled('v', 'Vol 1.gcv');
      const own = async () => (await manager()).renameVolume('S', 'Vol 1', 'S', 'Vol 1.gcv', 'v');
      loseAnswer(n);
      await expect(own()).rejects.toThrow('504');
      await own();
      expect(await lib.contents()).toEqual({
        'S/Vol 1.gcv.mokuro': titled('v', 'Vol 1.gcv'),
        'S/Vol 1.gcv.webp': files['S/Vol 1.webp'],
        'S/Vol 1.gcv.cbz': files['S/Vol 1.cbz']
      });
    }
  );

  // Of the volume beside it, or of this one: a layer keeps the title it was written
  // with, so it may even hold the new one.
  it.each([
    ['w', 'Vol 1'],
    ['v', 'Vol 1'],
    ['v', 'the new title']
  ])('a layer there is no main of it, with the uuid %s and %s', async (uuid, held) => {
    for (const to of TITLES) {
      const files = {
        ...volumeOf('v', 'S/Vol 2'),
        'S/Vol 1.cbz': 'archive of the other',
        [`S/${to}.mokuro`]: JSON.stringify({
          ...JSON.parse(titled(uuid, held === 'Vol 1' ? held : to)),
          pages: ['of the layer']
        })
      };
      const lib = await library('webdav', files);
      installed({ v: 'Vol 2' });
      rows.generated = () => titled('v', to);
      for (const overwrite of [false, true]) {
        await expect(rename(to, overwrite)).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      }
      expect(await lib.contents()).toEqual(files);
    }
  });
});

describe('a layer file with nothing else at its name', () => {
  const layer = 'gcv layer of a volume that is gone';

  it.each(KINDS)('is not taken by a volume that comes to have the name (%s)', async (kind) => {
    const lib = await library(kind, { 'S/Vol 3.gcv.mokuro': layer });
    installed({ b: 'Vol 1' });
    const cloud = await manager();
    await expect(cloud.renameVolume('S', 'Vol 1', 'S', 'Vol 3', 'b')).resolves.toBe(0);
    installed({ b: 'Vol 3' });
    await expect(cloud.renameVolume('S', 'Vol 3', 'S', 'Vol 4', 'b')).resolves.toBe(0);
    await expect(cloud.deleteManagedVolume('S', 'Vol 3', 'b')).resolves.toBe(0);
    expect(await lib.contents()).toEqual({ 'S/Vol 3.gcv.mokuro': layer });
  });

  it.each(KINDS)('nor by a series rename (%s)', async (kind) => {
    const files = { 'S/Vol 3.gcv.mokuro': layer, ...volume('S/Vol 1', 'one') };
    const lib = await library(kind, files);
    installed({ b: 'Vol 3', one: 'Vol 1' });
    const result = await (
      await manager()
    ).renameSeries('S', 'T', [
      { volumeUuid: 'b', volumeTitle: 'Vol 3' },
      { volumeUuid: 'one', volumeTitle: 'Vol 1' }
    ]);
    expect(result.failures).toEqual([]);
    expect(await lib.contents()).toEqual({
      'S/Vol 3.gcv.mokuro': layer,
      ...volume('T/Vol 1', 'one'),
      'T/Vol 1.mokuro': fresh('one', 'Vol 1')
    });
  });
});

describe('a series rename beside a .zip volume, tried again', () => {
  const zip = {
    'S/Vol 1.webp': 'cover of the .zip',
    'S/Vol 1.mokuro': 'main of the .zip',
    'S/Vol 1.gcv.mokuro': 'layer of the .zip'
  };
  const both = [
    { volumeUuid: 'one', volumeTitle: 'Vol 1' },
    { volumeUuid: 'two', volumeTitle: 'Vol 2' }
  ];

  it.each(KINDS.flatMap((kind) => [0, 1, 2, 3, 4].map((n) => [n, kind] as const)))(
    'write %i fails: its files stay with it, and the rest moves (%s)',
    async (n, kind) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const lib = await library(kind, { ...zip, ...volume('S/Vol 2', 'two') });
      noteSkippedListedFile((active.provider as { type: string }).type, 'S/Vol 1.zip');
      installed({ one: 'Vol 1', two: 'Vol 2' });
      const cloud = await manager();
      lib.failWrite(n);
      const first = await cloud.renameSeries('S', 'T', both);
      expect(first.renamedVolumeUuids).toEqual(['one']);
      // Its row is `T`'s then.
      installed({ two: 'Vol 2' });
      const second = await cloud.renameSeries('S', 'T', [both[1]]);
      expect(second.failures).toEqual([]);
      expect(await lib.contents()).toEqual({
        ...zip,
        ...volume('T/Vol 2', 'two'),
        'T/Vol 2.mokuro': fresh('two', 'Vol 2')
      });
    }
  );

  it('a .cbz only the cloud has still refuses, beside a .zip of its name too', async () => {
    const files = { ...zip, 'S/Vol 1.cbz': 'archive', ...volume('S/Vol 2', 'two') };
    const lib = await library('webdav', files);
    noteSkippedListedFile('webdav', 'S/Vol 1.zip');
    installed({ two: 'Vol 2' });
    await expect((await manager()).renameSeries('S', 'T', [both[1]])).rejects.toMatchObject({
      code: 'CLOUD_ONLY_VOLUMES'
    });
    expect(await lib.contents()).toEqual(files);
  });
});

describe('a volume in one of two series folders the fold joins', () => {
  // `Vol 1` of `S` has no backup; `s` has one of that name.
  const theirs = volumeOf('w', 's/Vol 1', 'another volume');

  it.each(CASE_SENSITIVE)('the backup in the other folder is not its own (%s)', async (kind) => {
    const { 's/Vol 1.webp': _, ...rest } = theirs;
    for (const files of [theirs, rest]) {
      const lib = await library(kind, { ...files, ...volumeOf('x', 'S/Vol 2') });
      installed({ v: 'Vol 1' });
      const cloud = await manager();
      expect(cloud.resolveCloudFolderTitle('S')).toBe('S');
      for (const title of ['Vol 1', 'vol 1']) {
        expect(cloud.getCloudFile('S', title)).toBeNull();
        expect(cloud.existsInCloud('S', title)).toBe(false);
      }
      expect(cloud.getCloudFile('s', 'vol 1')?.path).toBe('s/Vol 1.cbz');
      // Where a changed cover goes then (`volume-editor.ts`).
      await cloud.uploadFile('S/Vol 1.webp', new Blob(['new cover']));
      expect(await lib.contents()).toEqual({
        ...files,
        ...volumeOf('x', 'S/Vol 2'),
        'S/Vol 1.webp': 'new cover'
      });
    }
  });

  it('of two spellings in its own folder the exact one is taken, by any spelling of the folder', async () => {
    const files = { ...volumeOf('a', 'S/VOL 1'), ...volumeOf('b', 'S/Vol 1') };
    await library('webdav', files);
    const cloud = await manager();
    expect(cloud.getCloudFile('s', 'Vol 1')?.path).toBe('S/Vol 1.cbz');
    expect(cloud.getCloudFile('s', 'vol 1')?.path).toBe('S/VOL 1.cbz');
  });
});
