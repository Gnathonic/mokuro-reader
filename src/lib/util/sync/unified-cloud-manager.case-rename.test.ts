/**
 * Renaming a volume to another spelling of a name: its own (`Vol 1` to
 * `vol 1`), or another volume's. Against stores that behave like each provider:
 * what the store holds afterwards, not which calls were made. The Local Folder
 * provider and its cache are the real ones, over a fake directory tree; so are
 * MEGA's (`mega, megajs`), over real megajs and a fake server.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudFileMetadata, SyncProvider, UploadFileResult } from './provider-interface';
import { ProviderError } from './provider-interface';
import type { CacheAddMetadata, CloudCache } from './cloud-cache-interface';
import { CoalescedCacheStore } from './coalesced-cache-store';
import { addMutations, removeMutations } from './listing-mutations';
import { FakeDirHandle, readTree, seedFile } from './providers/filesystem/__tests__/fake-directory';
import { FakeMegaServer } from './providers/mega/mega-fake-server';
import { sha256Hex } from '#lib/catalog/mokuro-hash.js';

/** The provider and listing cache the manager works on; `library()` sets them. */
const active = vi.hoisted(() => ({
  provider: null as unknown,
  cache: null as unknown,
  list: async () => {}
}));
const activeCache = () => active.cache as CloudCache<CloudFileMetadata>;

/** This device's volume `v` and any others; each has the synced `layers`, but for `layerless`. */
const device = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  others: [] as Record<string, unknown>[],
  layers: ['gcv'],
  layerless: '' as unknown,
  /** `v` has no OCR, so no main. */
  imageOnly: false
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
  generateVolumeSidecarsFromDb: async (uuid: string, names: { volumeTitle: string }) =>
    device.imageOnly && uuid === 'v'
      ? {}
      : { mokuro: { filename: 'x.mokuro', blob: new Blob([fresh(names.volumeTitle, uuid)]) } }
}));
vi.mock('#lib/catalog/mokuro-upload-record.js', () => ({
  recordUploadedPrimarySidecarBlob: vi.fn(async () => {})
}));
vi.mock('#lib/catalog/db.js', () => ({
  db: {
    volumes: {
      get: async (uuid: string) =>
        [device.row, ...device.others].find((row) => row.volume_uuid === uuid),
      update: async (_uuid: string, changes: object) => Object.assign(device.row, changes),
      toArray: async () => [device.row]
    }
  }
}));
vi.mock('#lib/catalog/volumes-by-series.js', () => ({
  volumesForFoldedSeriesTitle: async (series: string, fold: (title: string) => string) =>
    [device.row, ...device.others].filter((r) => fold(String(r.series_title)) === fold(series))
}));
vi.mock('#lib/catalog/layer-store.js', () => ({
  getLayerMeta: async (_db: unknown, uuid: string, layerId: string) =>
    device.layers.includes(layerId) && uuid !== device.layerless
      ? { cloud: { provider: (active.provider as { type: string }).type } }
      : undefined,
  putLayerWithPages: async (_db: unknown, layer: { layer_id: string }) =>
    void device.layers.push(layer.layer_id)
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

/** The OCR of a volume of one page. */
const pages = '"pages":[{"img_width":1,"blocks":[]}]';
/** The main this device regenerates for the volume under the title `title`. */
const fresh = (title: string, uuid = 'v') =>
  `{"volume":"${title}","volume_uuid":"${uuid}","ocr":"this device",${pages}}`;
/** The main another device uploaded for the volume. */
const cloudMain = (title: string, uuid = 'v') =>
  `{"volume":"${title}","volume_uuid":"${uuid}","ocr":"the cloud",${pages}}`;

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

/** The key of a second file of one name in a store's contents. */
const again = (path: string) => `${path} (again)`;

/** Drive, MEGA, OneDrive and WebDAV as their providers treat a path, an id and an occupant. */
function cloudLibrary(kind: Kind, files: Record<string, string>): Library {
  const type = kind.split(',')[0] as 'google-drive' | 'mega' | 'onedrive' | 'webdav';
  const byPath = type === 'webdav';
  const insensitive = type === 'onedrive' || kind.endsWith('case-insensitive');
  let ids = 0;
  const idOf = (path: string) => (byPath ? `/mokuro-reader/${path}` : `node-${++ids}`);
  let nodes = Object.entries(files).map(([key, content]) => {
    const path = key.replace(again(''), '');
    return { id: idOf(path), path, content };
  });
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
      // Of two files of one name Drive names either: here the one listed last.
      const held = type === 'google-drive' ? nodes.findLast((n) => n.path === path) : at(path);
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
    async contents() {
      const out: Record<string, string> = {};
      for (const { path, content } of nodes) out[path in out ? again(path) : path] = content;
      return out;
    },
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
        while (path in out) path = again(path);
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

/** Rename this device's volume `v`, `Vol 1` unless a test says otherwise, in the series `S`. */
async function rename(to: string, options?: { overwrite?: boolean }): Promise<number> {
  const { unifiedCloudManager } = await import('./unified-cloud-manager');
  const from = String(device.row.volume_title);
  return unifiedCloudManager.renameVolume('S', from, 'S', to, 'v', options);
}

/** `files` of the series `S`, in the folder `folder`. */
const inFolder = (folder: string, files: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(files).map(([path, content]) => [path.replace(/^S\//, `${folder}/`), content])
  );

/** The paths downloaded from now on. */
function downloads(): string[] {
  const paths: string[] = [];
  active.provider = new Proxy(active.provider as object, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (key === 'downloadFile') paths.push((args[0] as CloudFileMetadata).path);
        return value.apply(target, args);
      };
    }
  });
  return paths;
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
        if (isWrite && left-- === 0) throw new Error('502 Bad Gateway');
        return result;
      };
    }
  });
}

/** A volume's files as a backup leaves them, each with content of its own. */
function volume(title: string, main = cloudMain(title)) {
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
  device.row = { volume_uuid: 'v', series_title: 'S', volume_title: 'Vol 1', page_count: 1 };
  device.others = [];
  device.layers = ['gcv'];
  device.layerless = '';
  device.imageOnly = false;
  localStorage.clear();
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

  // The row says `Vol 1`, so once a file has moved two names in the cloud fold like it.
  describe.each(
    KINDS.flatMap((kind) =>
      [
        ['vol 1', 'VOL 1'],
        ['VOL 1', 'vol 1']
      ].map(([from, to]) => ({ kind, from, to }))
    )
  )('interrupted from $from to $to, then tried again ($kind)', ({ kind, from, to }) => {
    const spelled = RESPELLS.includes(kind) ? to : from;
    const newer = '{"volume":"Vol 1","ocr":"newer, from the cloud"}';

    it.each([0, 1, 2, 3, 4])('write %i fails', async (n) => {
      const { [`S/${from}.mokuro`]: _, ...files } = volume(from);
      const lib = await library(kind, files);
      lib.failWrite(n);
      await expect(rename(to)).rejects.toThrow('502');
      await rename(to);
      expect(await lib.contents()).toEqual(volume(spelled, fresh(to)));
    });

    it.each([0, 1, 2, 3, 4])('write %i fails, the cloud main a newer one', async (n) => {
      Object.assign(device.row, { ocr_edited_at: 'then', updated_ocr_sha256: 'x' });
      const lib = await library(kind, volume(from, newer));
      lib.failWrite(n);
      await expect(rename(to)).rejects.toThrow('502');
      await rename(to);
      const retitled = `{"volume":"${to}","ocr":"newer, from the cloud","title":"S"}`;
      expect(await lib.contents()).toEqual(volume(spelled, retitled));
    });
  });

  // The cloud's `vol 1` folds like the row in case and spaces, and so does the new name.
  describe.each(
    KINDS.flatMap((kind) =>
      [
        { row: 'Vol  1', to: 'Vol 1', spelled: RESPELLS.includes(kind) ? 'Vol 1' : 'vol 1' },
        { row: 'Vol 1', to: 'Vol  1', spelled: 'Vol  1' }
      ].map((names) => ({ kind, ...names }))
    )
  )(
    '$row, `vol 1` in the cloud, to $to, then tried again ($kind)',
    ({ kind, row, to, spelled }) => {
      beforeEach(() => void (device.row.volume_title = row));

      it.each(['a main', 'no main'].flatMap((main) => [0, 1, 2, 3, 4].map((n) => ({ main, n }))))(
        'with $main, write $n fails',
        async ({ main, n }) => {
          const { 'S/vol 1.mokuro': listed, ...rest } = volume('vol 1');
          const lib = await library(kind, main === 'no main' ? rest : volume('vol 1', listed));
          lib.failWrite(n);
          // A new name takes four writes when there is no old main to remove.
          await rename(to).catch((error) => expect(error.message).toContain('502'));
          lib.failWrite(-1);
          await rename(to);
          expect(await lib.contents()).toEqual(volume(spelled, fresh(to)));
        }
      );

      // Not every file: what had moved can stay at the name given up.
      it.each([1, 2, 3, 4])(
        'write %i fails, and a third name or a delete takes the archive along',
        async (n) => {
          const { unifiedCloudManager } = await import('./unified-cloud-manager');
          for (const next of ['rename', 'delete']) {
            const lib = await library(kind, volume('vol 1'));
            lib.failWrite(n);
            await expect(rename(to)).rejects.toThrow('502');
            if (next === 'rename') await rename('Vol 5');
            else await unifiedCloudManager.deleteManagedVolume('S', row, 'v');
            const archives = Object.keys(await lib.contents()).filter((f) => f.endsWith('.cbz'));
            expect(archives).toEqual(next === 'rename' ? ['S/Vol 5.cbz'] : []);
          }
        }
      );
    }
  );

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

  describe.each(
    KINDS.flatMap((kind) => ['no main', 'only a gzipped main'].map((main) => ({ kind, main })))
  )('a backup with $main ($kind)', ({ kind, main }) => {
    const { 'S/Vol 1.mokuro': _, ...rest } = volume('Vol 1');
    const files = main === 'no main' ? rest : { ...rest, 'S/Vol 1.mokuro.gz': 'the main' };
    const spelled = RESPELLS.includes(kind) ? 'vol 1' : 'Vol 1';

    it('is whole for the rename or delete that comes next', async () => {
      const { unifiedCloudManager } = await import('./unified-cloud-manager');
      const lib = await library(kind, files);
      await rename('vol 1');
      expect(await lib.contents()).toEqual(volume(spelled, fresh('vol 1')));
      device.row.volume_title = 'vol 1';
      await unifiedCloudManager.renameVolume('S', 'vol 1', 'S', 'VOL 1', 'v');
      device.row.volume_title = 'VOL 1';
      await unifiedCloudManager.deleteManagedVolume('S', 'VOL 1', 'v');
      expect(await lib.contents()).toEqual({});
    });

    // The PUT, then a move of the layer, the cover, the archive and the main.
    it.each([0, 1, 2, 3, 4])('interrupted at write %i, then tried again', async (n) => {
      const lib = await library(kind, files);
      lib.failWrite(n);
      await expect(rename('vol 1')).rejects.toThrow('502');
      await rename('vol 1');
      expect(await lib.contents()).toEqual(volume(spelled, fresh('vol 1')));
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

    // Two deletes, the PUT over the main there (respelled, it is a third delete), three
    // moves, the delete of the old main.
    it.each([0, 1, 2, 3, 4, 5, 6, ...(to === 'Vol 2' ? [] : [7])])(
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

  // Only the row of the other volume vouches for a layer of this title.
  it.each(
    KINDS.flatMap((kind) => ['the first', 'the second', 'neither'].map((has) => ({ kind, has })))
  )(
    'with overwrite of its unicode twin, keeps its own layer when $has has an archive ($kind)',
    async ({ kind, has }) => {
      const [composed, decomposed] = ['ガ 1'.normalize('NFC'), 'ガ 1'.normalize('NFD')];
      const own = volume(composed);
      const other = {
        ...twin(decomposed),
        [`S/${decomposed}.gcv.mokuro`]: 'layer of the other volume'
      };
      if (has !== 'the first') delete own[`S/${composed}.cbz`];
      if (has !== 'the second') delete other[`S/${decomposed}.cbz`];
      device.row.volume_title = composed;
      device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: decomposed }];
      device.layerless = 'v';
      const lib = await library(kind, { ...own, ...other });
      const { unifiedCloudManager } = await import('./unified-cloud-manager');
      await unifiedCloudManager.renameVolume('S', composed, 'S', decomposed, 'v', {
        overwrite: true
      });
      const { [`S/${decomposed}.gcv.mokuro`]: layer, ...renamed } = volume(
        decomposed,
        fresh(decomposed)
      );
      if (has !== 'the first') delete renamed[`S/${decomposed}.cbz`];
      expect(await lib.contents()).toEqual({ ...renamed, [`S/${composed}.gcv.mokuro`]: layer });
    }
  );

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

    // Two deletes, the PUT over the main there, three moves, the delete of the old main.
    it.each([0, 1, 2, 3, 4, 5, 6])(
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
        const lib = await library(kind, {
          ...volume('Vol 1'),
          ...volume('vol 1', cloudMain('vol 1', 'v2'))
        });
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
        expect(await lib.contents()).toEqual({
          ...inFolder('New', volume('Vol 1', fresh('Vol 1'))),
          ...inFolder('New', volume('vol 1', fresh('vol 1', 'v2')))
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
  const other = volume('vol 1', cloudMain('vol 1', 'v2'));

  it('is not taken for that one when the cloud has it under its new name already', async () => {
    const files = { ...volume('Vol 5'), ...other };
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
        ...other
      });
      await rename('Vol 5');
      expect(await lib.contents()).toEqual({
        ...volume('Vol 5', fresh('Vol 5')),
        ...other
      });
    }
  );

  it('deletes no file of that one', async () => {
    const lib = await library(kind, other);
    const { unifiedCloudManager } = await import('./unified-cloud-manager');
    await expect(unifiedCloudManager.deleteManagedVolume('S', 'Vol 1', 'v')).resolves.toBe(0);
    expect(await lib.contents()).toEqual(other);
  });
});

/** The files `v2` has in the cloud, whatever they are called there. */
const twin = (title: string) => volume(title, cloudMain(title, 'v2'));

describe.each(KINDS)('two volumes here fold like the one in the cloud (%s)', (kind) => {
  // `Vol 1` is on this device only. `v2` was called `vol 1` when it was backed up; a
  // store that ignores case kept that name when it was renamed to `VOL 1`.
  beforeEach(() => {
    device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: 'VOL 1' }];
  });
  const manager = async () => (await import('./unified-cloud-manager')).unifiedCloudManager;

  it('the uuid in the main says whose it is: not taken for the other one', async () => {
    const lib = await library(kind, twin('vol 1'));
    await expect((await manager()).deleteManagedVolume('S', 'Vol 1', 'v')).resolves.toBe(0);
    await expect(rename('Vol 5')).resolves.toBe(0);
    expect(await lib.contents()).toEqual(twin('vol 1'));
  });

  it('and its own volume still finds it', async () => {
    const lib = await library(kind, twin('vol 1'));
    await (await manager()).renameVolume('S', 'VOL 1', 'S', 'Vol 5', 'v2');
    expect(await lib.contents()).toEqual(volume('Vol 5', fresh('Vol 5', 'v2')));
    await active.list();
    await (await manager()).deleteManagedVolume('S', 'Vol 5', 'v2');
    expect(await lib.contents()).toEqual({});
  });

  it.each(['no main', 'not json'])('with %s to read, a delete takes nothing', async (main) => {
    const { 'S/vol 1.mokuro': _, ...rest } = twin('vol 1');
    const files = main === 'no main' ? rest : { ...rest, 'S/vol 1.mokuro': main };
    const lib = await library(kind, files);
    await expect((await manager()).deleteManagedVolume('S', 'Vol 1', 'v')).resolves.toBe(0);
    await expect((await manager()).deleteManagedVolume('S', 'VOL 1', 'v2')).resolves.toBe(0);
    expect(await lib.contents()).toEqual(files);
  });

  it.each(['no main', 'not json'])('and with %s a rename is refused', async (main) => {
    const { 'S/vol 1.mokuro': _, ...rest } = twin('vol 1');
    const files = main === 'no main' ? rest : { ...rest, 'S/vol 1.mokuro': main };
    const lib = await library(kind, files);
    await expect(rename('Vol 5')).rejects.toMatchObject({
      code: 'UNCLEAR_OWNER',
      message: expect.stringContaining("'S/vol 1'")
    });
    expect(await lib.contents()).toEqual(files);
  });

  it('nor when the uuid in it is of no volume here', async () => {
    // An edited volume's newer cloud main keeps the uuid a server gave it.
    const files = volume('vol 1', cloudMain('vol 1', 'of the server'));
    const lib = await library(kind, files);
    await expect(rename('Vol 5')).rejects.toMatchObject({ code: 'UNCLEAR_OWNER' });
    await expect((await manager()).deleteManagedVolume('S', 'Vol 1', 'v')).resolves.toBe(0);
    await expect((await manager()).deleteManagedVolume('S', 'VOL 1', 'v2')).resolves.toBe(0);
    expect(await lib.contents()).toEqual(files);
  });

  it('one that may be of either is left for the one whose main names the volume', async () => {
    const unclear = volume('VOL  1', cloudMain('VOL  1', 'of the server'));
    const lib = await library(kind, { ...unclear, ...volume('vol 1') });
    await rename('Vol 5');
    expect(await lib.contents()).toEqual({ ...unclear, ...volume('Vol 5', fresh('Vol 5')) });
  });

  it.runIf(RESPELLS.includes(kind))(
    'its archive may be the one there: with only its main elsewhere, nothing is taken',
    async () => {
      const lib = await library(kind, volume('vol 1'));
      lib.failWrite(4);
      await expect(rename('vOL 1')).rejects.toThrow('502');
      const files = await lib.contents();
      expect(Object.keys(files)).toEqual(expect.arrayContaining(['S/vol 1.mokuro', 'S/vOL 1.cbz']));
      await expect(rename('Vol 5')).rejects.toMatchObject({ code: 'UNCLEAR_OWNER' });
      await expect((await manager()).deleteManagedVolume('S', 'Vol 1', 'v')).resolves.toBe(0);
      expect(await lib.contents()).toEqual(files);
      await rename('vOL 1');
      expect(await lib.contents()).toEqual(volume('vOL 1', fresh('vOL 1')));
    }
  );

  describe.runIf(CASE_SENSITIVE.includes(kind))('and the cloud has the other one too', () => {
    // `VOL 1` sorts first, and is spelled like the other volume.
    const both = { ...twin('VOL 1'), ...volume('vol 1') };

    it('its own files are renamed', async () => {
      const lib = await library(kind, both);
      await rename('Vol 5');
      expect(await lib.contents()).toEqual({
        ...twin('VOL 1'),
        ...volume('Vol 5', fresh('Vol 5'))
      });
    });

    it('its own files are deleted', async () => {
      const lib = await library(kind, both);
      await expect((await manager()).deleteManagedVolume('S', 'Vol 1', 'v')).resolves.toBe(4);
      expect(await lib.contents()).toEqual(twin('VOL 1'));
    });

    it('the series moves whole', async () => {
      const lib = await library(kind, both);
      const volumes = [
        { volumeUuid: 'v', volumeTitle: 'Vol 1' },
        { volumeUuid: 'v2', volumeTitle: 'VOL 1' }
      ];
      await expect((await manager()).renameSeries('S', 'New', volumes)).resolves.toMatchObject({
        failures: []
      });
      expect(await lib.contents()).toEqual({
        ...inFolder('New', volume('Vol 1', fresh('Vol 1'))),
        ...inFolder('New', volume('VOL 1', fresh('VOL 1', 'v2')))
      });
    });
  });

  // A layer moved already has no main beside it yet: that one moves last.
  it.each(['a main', 'no main'].flatMap((main) => [0, 1, 2, 3, 4].map((n) => ({ main, n }))))(
    'a change of case with $main, cut short at write $n, goes on',
    async ({ main, n }) => {
      const { 'S/Vol 1.mokuro': listed, ...rest } = volume('Vol 1');
      const files = main === 'no main' ? rest : { ...rest, 'S/Vol 1.mokuro': listed };
      const lib = await library(kind, files);
      lib.failWrite(n);
      await expect(rename('vol 1')).rejects.toThrow('502');
      await rename('vol 1');
      const spelled = RESPELLS.includes(kind) ? 'vol 1' : 'Vol 1';
      expect(await lib.contents()).toEqual(volume(spelled, fresh('vol 1')));
    }
  );

  it('a file spelled exactly like either costs one look at its main, else none', async () => {
    const lib = await library(kind, volume('Vol 1'));
    const downloaded = downloads();
    await expect((await manager()).deleteManagedVolume('S', 'VOL 1', 'v2')).resolves.toBe(0);
    await rename('Vol 5');
    expect(await lib.contents()).toEqual(volume('Vol 5', fresh('Vol 5')));
    expect(downloaded).toEqual(['S/Vol 1.mokuro', 'S/Vol 1.mokuro']);

    // No other volume here folds like `Vol 5`.
    device.row.volume_title = 'Vol 5';
    await rename('Vol 6');
    expect(await lib.contents()).toEqual(volume('Vol 6', fresh('Vol 6')));
    expect(downloaded).toHaveLength(2);
  });

  it.runIf(CASE_SENSITIVE.includes(kind))(
    'its exact name comes before one with an archive of no volume here',
    async () => {
      device.others = [];
      const lib = await library(kind, {
        ...another('VOL 1'),
        'S/Vol 1.mokuro': cloudMain('Vol 1')
      });
      await rename('Vol 5');
      expect(await lib.contents()).toEqual({
        ...another('VOL 1'),
        'S/Vol 5.mokuro': fresh('Vol 5')
      });
    }
  );

  it('of two with one title, either takes a backup without a main', async () => {
    device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: 'Vol 1' }];
    const { 'S/Vol 1.mokuro': _, ...files } = volume('Vol 1');
    const lib = await library(kind, files);
    await rename('Vol 5');
    expect(await lib.contents()).toEqual(volume('Vol 5', fresh('Vol 5')));
  });

  it('a name only one volume here folds like is its own when no main says otherwise', async () => {
    device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: 'Vol 2' }];
    const { 'S/VOL 1.mokuro': _, ...rest } = volume('VOL 1');
    for (const files of [rest, { ...rest, 'S/VOL 1.mokuro': 'not json' }]) {
      const lib = await library(kind, files);
      device.row.volume_title = 'Vol 1';
      await rename('Vol 5');
      expect(await lib.contents()).toEqual(volume('Vol 5', fresh('Vol 5')));
    }
  });

  it('nor for one of that title in a series spelled like the folder', async () => {
    device.row.series_title = 's';
    device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: 'Vol 1' }];
    const lib = await library(kind, twin('Vol 1'));
    const downloaded = downloads();
    await expect((await manager()).deleteManagedVolume('s', 'Vol 1', 'v')).resolves.toBe(0);
    await expect((await manager()).renameVolume('s', 'Vol 1', 's', 'Vol 5', 'v')).resolves.toBe(0);
    expect(await lib.contents()).toEqual(twin('Vol 1'));
    expect(downloaded).toEqual(['S/Vol 1.mokuro', 'S/Vol 1.mokuro']);
  });

  it('a placeholder, which has no row, is deleted by the name it was listed under', async () => {
    const lib = await library(kind, volume('vol 1', cloudMain('vol 1', 'the real uuid')));
    device.row.volume_uuid = 'v3';
    await (await manager()).deleteManagedVolume('S', 'vol 1', 'placeholder');
    // Its layer stays: no row here vouches for it.
    expect(Object.keys(await lib.contents())).not.toContain('S/vol 1.cbz');
  });
});

// `v2` was backed up as `Vol 1` and renamed to `vol 1`, which a store that ignores case
// does not respell. Then `v`, never backed up, came to have the title `Vol 1`.
describe.each(KINDS)('a main that names another volume here wins over the title (%s)', (kind) => {
  beforeEach(() => {
    device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: 'vol 1' }];
  });
  const manager = async () => (await import('./unified-cloud-manager')).unifiedCloudManager;

  it('a delete or rename of the volume with that title takes nothing', async () => {
    const lib = await library(kind, twin('Vol 1'));
    await expect((await manager()).deleteManagedVolume('S', 'Vol 1', 'v')).resolves.toBe(0);
    await expect(rename('Vol 5')).resolves.toBe(0);
    expect(await lib.contents()).toEqual(twin('Vol 1'));
  });

  it('the volume it names still finds its files', async () => {
    const lib = await library(kind, twin('Vol 1'));
    await (await manager()).renameVolume('S', 'vol 1', 'S', 'Vol 5', 'v2');
    expect(await lib.contents()).toEqual(volume('Vol 5', fresh('Vol 5', 'v2')));
  });

  it('and the volume with that title finds its own under another name', async () => {
    const own = volume('Vol  1');
    const lib = await library(kind, { ...twin('Vol 1'), ...own });
    await rename('Vol 5');
    expect(await lib.contents()).toEqual({ ...twin('Vol 1'), ...volume('Vol 5', fresh('Vol 5')) });
  });

  it('the series moves whole', async () => {
    const lib = await library(kind, twin('Vol 1'));
    const volumes = [
      { volumeUuid: 'v', volumeTitle: 'Vol 1' },
      { volumeUuid: 'v2', volumeTitle: 'vol 1' }
    ];
    await expect((await manager()).renameSeries('S', 'New', volumes)).resolves.toMatchObject({
      failures: []
    });
    expect(await lib.contents()).toEqual(inFolder('New', volume('vol 1', fresh('vol 1', 'v2'))));
  });
});

describe.each(KINDS)('a volume without a backup and a name in the cloud (%s)', (kind) => {
  const other = (series_title: string, volume_title: string) => {
    device.others = [{ volume_uuid: 'v2', series_title, volume_title }];
  };
  const refusal = { code: 'UNCLEAR_OWNER', message: expect.stringContaining("'S/Vol 2'") };

  // Whatever `v2` is called here: a rename cut short leaves its files under a new name.
  it.each(['Vol 2', 'vol 2', 'Vol  2', 'Volume 2'])(
    'is refused the one %s has its backup under',
    async (title) => {
      other('S', title);
      const lib = await library(kind, twin('Vol 2'));
      await expect(rename('Vol 2')).rejects.toMatchObject(refusal);
      expect(await lib.contents()).toEqual(twin('Vol 2'));
    }
  );

  it.each(['Vol 2', 'vol 2'])('and with no main there, the one like that of %s', async (title) => {
    other('S', title);
    const { 'S/Vol 2.mokuro': _, ...files } = twin('Vol 2');
    const lib = await library(kind, files);
    await expect(rename('Vol 2')).rejects.toMatchObject(refusal);
    expect(await lib.contents()).toEqual(files);
  });

  // It keeps its title and comes from another series: the title says nothing there.
  it.each(['a main', 'no main'])('nor may it move beside `vol 2` there, with %s', async (main) => {
    Object.assign(device.row, { series_title: 'A', volume_title: 'Vol 2' });
    other('S', 'vol 2');
    const { 'S/Vol 2.mokuro': listed, ...rest } = twin('Vol 2');
    const files = main === 'no main' ? rest : { ...rest, 'S/Vol 2.mokuro': listed };
    const lib = await library(kind, files);
    const { unifiedCloudManager } = await import('./unified-cloud-manager');
    await expect(
      unifiedCloudManager.renameVolume('A', 'Vol 2', 'S', 'Vol 2', 'v')
    ).rejects.toMatchObject(refusal);
    expect(await lib.contents()).toEqual(files);
  });

  it('in another case only where the store ignores case', async () => {
    other('S', 'Vol 2');
    const lib = await library(kind, twin('Vol 2'));
    if (CASE_INSENSITIVE.includes(kind)) {
      await expect(rename('vol 2')).rejects.toMatchObject(refusal);
    } else {
      await expect(rename('vol 2')).resolves.toBe(0);
    }
    expect(await lib.contents()).toEqual(twin('Vol 2'));
  });

  // All of it had moved and the answer was lost, or another device renamed it.
  it.each(['a main', 'no main'])('may take the one its own files have, with %s', async (main) => {
    other('S', 'Vol 3');
    const { 'S/Vol 2.mokuro': listed, ...rest } = volume('Vol 2');
    const files = main === 'no main' ? rest : { ...rest, 'S/Vol 2.mokuro': listed };
    const lib = await library(kind, files);
    await expect(rename('Vol 2')).resolves.toBe(0);
    expect(await lib.contents()).toEqual(files);
  });

  // `A` has a backup of `Vol 3`, or none at all.
  it.each(['one other volume', 'no other volume'])(
    'stops its series before the first write, with %s backed up',
    async (backed) => {
      device.row.volume_title = 'Vol 2';
      device.row.series_title = 'A';
      other('S', 'Vol 2');
      device.others.push({ volume_uuid: 'v3', series_title: 'A', volume_title: 'Vol 3' });
      const files = {
        ...twin('Vol 2'),
        ...(backed === 'one other volume'
          ? inFolder('A', volume('Vol 3', cloudMain('Vol 3', 'v3')))
          : {})
      };
      const lib = await library(kind, files);
      const { unifiedCloudManager } = await import('./unified-cloud-manager');
      await expect(
        unifiedCloudManager.renameSeries('A', 'S', [
          { volumeUuid: 'v3', volumeTitle: 'Vol 3' },
          { volumeUuid: 'v', volumeTitle: 'Vol 2' }
        ])
      ).rejects.toMatchObject(refusal);
      expect(await lib.contents()).toEqual(files);
    }
  );
});

// Plain storage keeps the row's `one piece` beside the folder `One Piece`.
describe.each(
  KINDS.flatMap((kind) => ['no main', 'a main of the server'].map((main) => ({ kind, main })))
)('titles that fold alike in a folder spelled otherwise, with $main ($kind)', ({ kind, main }) => {
  const { 'S/Vol 1.mokuro': _, ...rest } = volume('Vol 1');
  const own =
    main === 'no main' ? rest : { ...rest, 'S/Vol 1.mokuro': cloudMain('Vol 1', 'of the server') };
  const both = inFolder('One Piece', { ...own, ...twin('Vol  1') });
  beforeEach(() => {
    device.row.series_title = 'one piece';
    device.others = [{ volume_uuid: 'v2', series_title: 'one piece', volume_title: 'Vol  1' }];
  });
  const manager = async () => (await import('./unified-cloud-manager')).unifiedCloudManager;

  it('a rename takes the files with exactly its title', async () => {
    const lib = await library(kind, both);
    await (await manager()).renameVolume('one piece', 'Vol 1', 'one piece', 'Vol 5', 'v');
    expect(await lib.contents()).toEqual(
      inFolder('One Piece', { ...volume('Vol 5', fresh('Vol 5')), ...twin('Vol  1') })
    );
  });

  it('and so does a delete', async () => {
    const lib = await library(kind, both);
    await (await manager()).deleteManagedVolume('one piece', 'Vol 1', 'v');
    expect(await lib.contents()).toEqual(inFolder('One Piece', twin('Vol  1')));
  });

  it('the series moves whole', async () => {
    const lib = await library(kind, both);
    const volumes = [
      { volumeUuid: 'v2', volumeTitle: 'Vol  1' },
      { volumeUuid: 'v', volumeTitle: 'Vol 1' }
    ];
    await expect(
      (await manager()).renameSeries('one piece', 'New', volumes)
    ).resolves.toMatchObject({ failures: [] });
    expect(await lib.contents()).toEqual(
      inFolder('New', {
        ...volume('Vol 1', fresh('Vol 1')),
        ...volume('Vol  1', fresh('Vol  1', 'v2'))
      })
    );
  });

  it('or not at all, when a second series has that title too', async () => {
    device.others = [
      { volume_uuid: 'v2', series_title: 'ONE PIECE', volume_title: 'Vol 1' },
      { volume_uuid: 'v3', series_title: 'one piece', volume_title: 'Vol 2' }
    ];
    const files = inFolder('One Piece', { ...own, ...volume('Vol 2', cloudMain('Vol 2', 'v3')) });
    const lib = await library(kind, files);
    const volumes = [
      { volumeUuid: 'v3', volumeTitle: 'Vol 2' },
      { volumeUuid: 'v', volumeTitle: 'Vol 1' }
    ];
    await expect((await manager()).renameSeries('one piece', 'New', volumes)).rejects.toMatchObject(
      { code: 'UNCLEAR_OWNER' }
    );
    expect(await lib.contents()).toEqual(files);
  });
});

it.each(KINDS)(
  'a volume renamed to another case is not looked up under other spaces (%s)',
  async (kind) => {
    device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: 'Vol  1' }];
    device.row.volume_title = 'vol 1';
    await library(kind, { ...volume('vol 1'), ...twin('Vol  1') });
    await rename('Vol 1');
    device.row.volume_title = 'Vol 1';
    const { unifiedCloudManager } = await import('./unified-cloud-manager');
    const spelled = RESPELLS.includes(kind) ? 'S/Vol 1' : 'S/vol 1';
    expect(unifiedCloudManager.getCloudFile('S', 'Vol 1')?.path).toBe(`${spelled}.cbz`);
    const files = unifiedCloudManager.getManagedCloudFilesForVolume('S', 'Vol 1');
    expect(files.map((file) => file.path).sort()).toEqual(
      ['.cbz', '.gcv.mokuro', '.mokuro', '.webp'].map((suffix) => `${spelled}${suffix}`)
    );
  }
);

// `Vol 1` here; in the cloud a backup of it and one of a volume that only another device has.
describe.each(
  KINDS.flatMap((kind) =>
    [
      ['vol 1', 'VOL  1'],
      ['VOL  1', 'vol 1']
    ].map(([own, other]) => ({ kind, own, other }))
  )
)('$own is its backup, $other of no volume here ($kind)', ({ kind, own, other }) => {
  const foreign = volume(other, cloudMain(other, 'elsewhere'));
  foreign[`S/${other}.cbz`] = 'an archive of another device';

  it('a rename and a delete take its own', async () => {
    const { unifiedCloudManager } = await import('./unified-cloud-manager');
    const lib = await library(kind, { ...volume(own), ...foreign });
    await rename('Vol 5');
    expect(await lib.contents()).toEqual({ ...volume('Vol 5', fresh('Vol 5')), ...foreign });
    const again = await library(kind, { ...volume(own), ...foreign });
    await unifiedCloudManager.deleteManagedVolume('S', 'Vol 1', 'v');
    expect(await again.contents()).toEqual(foreign);
  });

  it('with no main to say which, a rename is refused and a delete takes nothing', async () => {
    const { unifiedCloudManager } = await import('./unified-cloud-manager');
    const files = { ...volume(own, cloudMain(own, 'of the server')), ...foreign };
    const lib = await library(kind, files);
    // Nor to one of the two names: a yes there would delete the backup under it.
    for (const to of ['Vol 5', own, other]) {
      await expect(rename(to)).rejects.toMatchObject({ code: 'UNCLEAR_OWNER' });
    }
    await expect(unifiedCloudManager.deleteManagedVolume('S', 'Vol 1', 'v')).resolves.toBe(0);
    expect(await lib.contents()).toEqual(files);
  });

  it('a rename to the name the cloud has writes only its main', async () => {
    const lib = await library(kind, { ...volume(own), ...foreign });
    await rename(own);
    expect(await lib.contents()).toEqual({ ...volume(own, fresh(own)), ...foreign });
  });
});

describe.each(KINDS)('a move to a series that has the title in another case (%s)', (kind) => {
  // `v` is `vol 1` of `New`, never backed up; `v2` moves there from `S`.
  beforeEach(() => {
    Object.assign(device.row, { series_title: 'New', volume_title: 'vol 1' });
    device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: 'Vol 1' }];
  });

  it('cut short, leaves its files to the volume that was moved', async () => {
    const { unifiedCloudManager } = await import('./unified-cloud-manager');
    const move = () => unifiedCloudManager.renameVolume('S', 'Vol 1', 'New', 'Vol 1', 'v2');
    const lib = await library(kind, twin('Vol 1'));
    // The PUT, three moves, the delete of the old main.
    lib.failWrite(4);
    await expect(move()).rejects.toThrow('502');
    const moved = inFolder('New', volume('Vol 1', fresh('Vol 1', 'v2')));
    const files = { ...moved, 'S/Vol 1.mokuro': cloudMain('Vol 1', 'v2') };
    expect(await lib.contents()).toEqual(files);
    await expect(unifiedCloudManager.deleteManagedVolume('New', 'vol 1', 'v')).resolves.toBe(0);
    await expect(unifiedCloudManager.renameVolume('New', 'vol 1', 'New', 'x', 'v')).resolves.toBe(
      0
    );
    expect(await lib.contents()).toEqual(files);
    await move();
    expect(await lib.contents()).toEqual(moved);
  });
});

describe('renaming a series with a volume the cloud spells in another case', () => {
  const renameSeries = async (volumes = [{ volumeUuid: 'v', volumeTitle: 'vol 1' }]) =>
    (await import('./unified-cloud-manager')).unifiedCloudManager.renameSeries('S', 'New', volumes);

  it.each(KINDS)('after a change of case of that volume (%s)', async (kind) => {
    const lib = await library(kind, volume('Vol 1'));
    await rename('vol 1');
    device.row.volume_title = 'vol 1';
    await expect(renameSeries()).resolves.toMatchObject({ failures: [] });
    expect(await lib.contents()).toEqual(inFolder('New', volume('vol 1', fresh('vol 1'))));
  });

  it.each(KINDS)('is refused when that volume is not on this device (%s)', async (kind) => {
    Object.assign(device.row, {
      volume_title: 'vol 1',
      metadata_only: true,
      mokuro_version: '0.2.0'
    });
    const lib = await library(kind, volume('Vol 1'));
    await expect(renameSeries()).rejects.toMatchObject({
      code: 'CLOUD_ONLY_VOLUMES',
      message: expect.stringContaining('not on this device (vol 1)')
    });
    expect(await lib.contents()).toEqual(volume('Vol 1'));
  });

  it.each(KINDS)('is refused when it may be of either of two volumes here (%s)', async (kind) => {
    const { 'S/vol 1.mokuro': _, ...files } = volume('vol 1');
    device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: 'VOL 1' }];
    const lib = await library(kind, files);
    await expect(
      renameSeries([
        { volumeUuid: 'v', volumeTitle: 'Vol 1' },
        { volumeUuid: 'v2', volumeTitle: 'VOL 1' }
      ])
    ).rejects.toMatchObject({ code: 'UNCLEAR_OWNER' });
    expect(await lib.contents()).toEqual(files);
  });
});

describe.each(KINDS)('renaming a series of two volumes (%s)', (kind) => {
  /** `v` is called `first`, `v2` `second`. */
  const renameSeries = async (first: string, second: string) => {
    const { unifiedCloudManager } = await import('./unified-cloud-manager');
    device.row.volume_title = first;
    device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: second }];
    return unifiedCloudManager.renameSeries('S', 'New', [
      { volumeUuid: 'v', volumeTitle: first },
      { volumeUuid: 'v2', volumeTitle: second }
    ]);
  };
  const [composed, decomposed] = ['ガ 1'.normalize('NFC'), 'ガ 1'.normalize('NFD')];

  it('whose names differ only in unicode form is refused whole, not half done', async () => {
    const files = { ...volume(composed), ...twin(decomposed) };
    const lib = await library(kind, files);
    await expect(renameSeries(composed, decomposed)).rejects.toMatchObject({
      code: 'DUPLICATE_FILES',
      message: expect.stringContaining(`'${decomposed}'`)
    });
    expect(await lib.contents()).toEqual(files);

    const { unifiedCloudManager } = await import('./unified-cloud-manager');
    await unifiedCloudManager.renameVolume('S', decomposed, 'S', 'ガ 2', 'v2');
    await expect(renameSeries(composed, 'ガ 2')).resolves.toMatchObject({ failures: [] });
    expect(await lib.contents()).toEqual({
      ...inFolder('New', volume(composed, fresh(composed))),
      ...inFolder('New', volume('ガ 2', fresh('ガ 2', 'v2')))
    });
  });

  it('is not refused for that when only one of them is in the cloud', async () => {
    const lib = await library(kind, volume(composed));
    await expect(renameSeries(composed, decomposed)).resolves.toMatchObject({ failures: [] });
    expect(await lib.contents()).toEqual(inFolder('New', volume(composed, fresh(composed))));
  });

  it('whose names here differ in case moves whole or not at all', async () => {
    const files = { ...volume('Vol 1'), ...twin('Vol  1') };
    const lib = await library(kind, files);
    const outcome = renameSeries('Vol 1', 'vol 1');
    if (CASE_INSENSITIVE.includes(kind)) {
      await expect(outcome).rejects.toMatchObject({ code: 'DUPLICATE_FILES' });
      expect(await lib.contents()).toEqual(files);
    } else {
      await expect(outcome).resolves.toMatchObject({ failures: [] });
      expect(await lib.contents()).toEqual({
        ...inFolder('New', volume('Vol 1', fresh('Vol 1'))),
        ...inFolder('New', volume('vol 1', fresh('vol 1', 'v2')))
      });
    }
  });

  // The cloud may spell the volume otherwise: the new folder has it as this device does.
  it.each(['Vol 1', 'VOL  1'])(
    'cut short, goes on past a layer of %s that no row here vouches for, left behind',
    async (listed) => {
      device.layerless = 'v';
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const lib = await library(kind, { ...volume(listed), ...twin('Vol 2') });
      // The PUT, two moves and a delete for the first, then the PUT for `Vol 2`.
      lib.failWrite(5);
      const { failures } = await renameSeries('Vol 1', 'Vol 2');
      expect(failures).toMatchObject([{ volumeUuid: 'v2' }]);
      device.row.series_title = 'New';
      const { unifiedCloudManager } = await import('./unified-cloud-manager');
      await expect(unifiedCloudManager.renameSeries('S', 'New', failures)).resolves.toMatchObject({
        failures: []
      });
      const { 'S/Vol 1.gcv.mokuro': layer, ...first } = volume('Vol 1', fresh('Vol 1'));
      expect(await lib.contents()).toEqual({
        ...inFolder('New', { ...first, ...volume('Vol 2', fresh('Vol 2', 'v2')) }),
        [`S/${listed}.gcv.mokuro`]: layer
      });
    }
  );
});

describe.each(CASE_SENSITIVE)(
  'an overwrite in a series beside one in another case (%s)',
  (kind) => {
    // Three deletes, the PUT over the main there, three moves, the delete of the old main.
    it.each([0, 1, 2, 3, 4, 5, 6, 7])(
      'cut short at write %i, then tried again, replaces no volume of the other',
      async (n) => {
        device.row.series_title = 'A';
        device.others = [
          { volume_uuid: 'v2', series_title: 's', volume_title: 'Vol 1' },
          { volume_uuid: 'v3', series_title: 'S', volume_title: 'Vol 1' }
        ];
        const other = volume('Vol 1', cloudMain('Vol 1', 'v3'));
        const lib = await library(kind, {
          ...inFolder('A', volume('Vol 1')),
          ...inFolder('s', twin('Vol 1')),
          ...other
        });
        const { unifiedCloudManager } = await import('./unified-cloud-manager');
        const move = (options?: { overwrite?: boolean }) =>
          unifiedCloudManager.renameVolume('A', 'Vol 1', 's', 'Vol 1', 'v', options);
        await expect(move()).rejects.toMatchObject({
          code: 'TARGET_EXISTS',
          message: expect.stringContaining("'s/Vol 1'")
        });
        lib.failWrite(n);
        await expect(move({ overwrite: true })).rejects.toThrow('502');
        // Asked again or not, the answer is yes.
        await move().catch(() => move({ overwrite: true }));
        const files = { ...inFolder('s', volume('Vol 1', fresh('Vol 1'))), ...other };
        expect(await lib.contents()).toEqual(files);
        // And the listing the next step reads says the same.
        const listed = activeCache().getAllFiles();
        expect(listed.map((f) => f.path).sort()).toEqual(Object.keys(files).sort());
      }
    );
  }
);

describe('renaming a series whose folder is spelled in another case', () => {
  const volumes = [
    { volumeUuid: 'v', volumeTitle: 'Vol 1' },
    { volumeUuid: 'v2', volumeTitle: 'Vol 2' }
  ];
  const renameSeries = async (from: string, to: string) =>
    (await import('./unified-cloud-manager')).unifiedCloudManager.renameSeries(from, to, volumes);
  const both = { ...volume('Vol 1'), ...twin('Vol 2') };
  const bothFresh = {
    ...volume('Vol 1', fresh('Vol 1')),
    ...volume('Vol 2', fresh('Vol 2', 'v2'))
  };
  const rowsIn = (series: string) => {
    device.row.series_title = series;
    device.others = [{ volume_uuid: 'v2', series_title: series, volume_title: 'Vol 2' }];
  };

  it.each(KINDS)('the one folder there moves whole (%s)', async (kind) => {
    rowsIn('one piece');
    const lib = await library(kind, inFolder('One Piece', both));
    const downloaded = downloads();
    await expect(renameSeries('one piece', 'New')).resolves.toMatchObject({ failures: [] });
    expect(await lib.contents()).toEqual(inFolder('New', bothFresh));
    expect(downloaded).toEqual([]);
  });

  it.each(KINDS)('and so does a single volume in it (%s)', async (kind) => {
    rowsIn('one piece');
    const lib = await library(kind, inFolder('One Piece', both));
    const { unifiedCloudManager } = await import('./unified-cloud-manager');
    await unifiedCloudManager.renameVolume('one piece', 'Vol 1', 'one piece', 'Vol 5', 'v');
    expect(await lib.contents()).toEqual({
      ...inFolder('One Piece', volume('Vol 5', fresh('Vol 5'))),
      ...inFolder('One Piece', twin('Vol 2'))
    });
  });

  describe.each(CASE_SENSITIVE)('with a second folder in that case (%s)', (kind) => {
    beforeEach(() => rowsIn('s'));

    // `s` is empty once Vol 1 has moved; Vol 2 is on this device only.
    it.each(['S', 'New'])('to %s, leaves the volumes of that folder', async (to) => {
      const others = volume('Vol 2', cloudMain('Vol 2', 'a volume of S'));
      const lib = await library(kind, { ...inFolder('s', volume('Vol 1')), ...others });
      const { failures } = await renameSeries('s', to);
      expect(await lib.contents()).toEqual({
        ...inFolder(to, volume('Vol 1', fresh('Vol 1'))),
        ...others
      });
      expect(failures).toEqual([]);
    });

    it('tried again, leaves the volume that had moved, with its layer', async () => {
      const moved = volume('Vol 2', fresh('Vol 2', 'v2'));
      const lib = await library(kind, { ...inFolder('s', volume('Vol 1')), ...moved });
      await expect(renameSeries('s', 'S')).resolves.toMatchObject({ failures: [] });
      expect(await lib.contents()).toEqual(bothFresh);
    });
  });
});

describe.each(KINDS)('whose backup stands at the new name (%s)', (kind) => {
  const other = twin('Vol 2');
  const onlyMain = { 'S/Vol 1.mokuro': cloudMain('Vol 1') };

  it('asks even when only a main would be written', async () => {
    const lib = await library(kind, { ...onlyMain, ...other });
    await expect(rename('Vol 2')).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
    expect(await lib.contents()).toEqual({ ...onlyMain, ...other });
  });

  it.each(['no main', 'not json'])('and with %s beside the archive there', async (main) => {
    const { 'S/Vol 2.mokuro': _, ...rest } = other;
    const files = {
      ...onlyMain,
      ...rest,
      ...(main === 'no main' ? {} : { 'S/Vol 2.mokuro': main })
    };
    const lib = await library(kind, files);
    await expect(rename('Vol 2')).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
    expect(await lib.contents()).toEqual(files);
  });

  it('with overwrite, replaces that backup', async () => {
    device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: 'Vol 2' }];
    const lib = await library(kind, { ...onlyMain, ...other });
    await rename('Vol 2', { overwrite: true });
    expect(await lib.contents()).toEqual({ 'S/Vol 2.mokuro': fresh('Vol 2') });
  });

  it.runIf(CASE_SENSITIVE.includes(kind))('asks for a name in another case too', async () => {
    const files = { ...onlyMain, ...twin('vol 1') };
    const lib = await library(kind, files);
    await expect(rename('vol 1')).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
    expect(await lib.contents()).toEqual(files);
  });

  // The volume's newer cloud main keeps the uuid a server gave it.
  it.each([0, 1, 2, 3, 4])(
    'its own, retitled from the cloud, when write %i failed: goes on',
    async (n) => {
      Object.assign(device.row, { ocr_edited_at: 'then', updated_ocr_sha256: 'x' });
      const newer = '{"title":"S","volume":"Vol 1","volume_uuid":"of the server"}';
      const lib = await library(kind, volume('Vol 1', newer));
      lib.failWrite(n);
      await expect(rename('Vol 3')).rejects.toThrow('502');
      await rename('Vol 3');
      expect(await lib.contents()).toEqual(volume('Vol 3', newer.replace('Vol 1', 'Vol 3')));
    }
  );

  it('its own archive, moved already, is not replaced by a volume that folds alike', async () => {
    // Every file moved, the last answer was lost; `VOL 1` is on another device only.
    const files = {
      ...volume('Vol 5', fresh('Vol 5')),
      ...another('VOL 1'),
      'S/VOL 1.mokuro': cloudMain('VOL 1', 'elsewhere')
    };
    const lib = await library(kind, files);
    await rename('Vol 5', { overwrite: true });
    expect(await lib.contents()).toEqual(files);
  });
});

/** `Vol 1.5.mokuro` is the main of `Vol 1.5`, or without its archive layer `5` of `Vol 1`. */
describe.each(KINDS.flatMap((kind) => ['5', 'tr-en'].map((id) => ({ kind, id }))))(
  'the titles Vol 1 and Vol 1.$id ($kind)',
  ({ kind, id }) => {
    const longer = `Vol 1.${id}`;
    /** A layer file the reader pushed while the volume was called `title`. */
    const layerOf = (title: string) =>
      `{"volume":"${title}","volume_uuid":"v","ocr":"a layer",${pages}}`;
    const cutShort = async (lib: Library, to: string, n: number) => {
      lib.failWrite(n);
      await expect(rename(to)).rejects.toThrow('502');
    };
    /** What layer sync does with the volume's layers, for real. */
    const syncLayers = async () => {
      await active.list();
      const { pullLayersForVolume } = await vi.importActual<
        typeof import('#lib/metadata/layer-sync.js')
      >('#lib/metadata/layer-sync.js');
      await pullLayersForVolume('v', (active.provider as SyncProvider).type);
    };
    // The PUT, a move of the layer, the cover and the archive, the delete of the old main.
    const WRITES = [0, 1, 2, 3, 4];

    it('downloads nothing for a rename when no file has the new name', async () => {
      const lib = await library(kind, volume('Vol 1'));
      const read = downloads();
      await rename(longer);
      expect(read).toEqual([]);
      expect(await lib.contents()).toEqual(volume(longer, fresh(longer)));
    });

    describe('a rename from one to the other, cut short', () => {
      it.each(WRITES)('leaves no main for a layer, write %i failing', async (n) => {
        const lib = await library(kind, volume('Vol 1'));
        await cutShort(lib, longer, n);
        await syncLayers();
        expect(device.layers).toEqual(['gcv']);
        await rename(longer);
        expect(await lib.contents()).toEqual(volume(longer, fresh(longer)));
      });

      it.each(WRITES)('nor when the main is a newer one of a server, write %i', async (n) => {
        Object.assign(device.row, { ocr_edited_at: 'then', updated_ocr_sha256: 'x' });
        const lib = await library(kind, volume('Vol 1', cloudMain('Vol 1', 'server')));
        await cutShort(lib, longer, n);
        await syncLayers();
        expect(device.layers).toEqual(['gcv']);
        await rename(longer);
        const retitled = { ...JSON.parse(cloudMain(longer, 'server')), title: 'S' };
        expect(await lib.contents()).toEqual(volume(longer, JSON.stringify(retitled)));
      });

      it.each(WRITES)('goes on where the new main is a layer already, write %i', async (n) => {
        const lib = await library(kind, volume('Vol 1'));
        await cutShort(lib, longer, n);
        device.layers.push(id);
        await rename(longer);
        expect(await lib.contents()).toEqual(volume(longer, fresh(longer)));
      });

      it.each(WRITES)('goes on the other way round too, write %i', async (n) => {
        device.row.volume_title = longer;
        const lib = await library(kind, volume(longer));
        await cutShort(lib, 'Vol 1', n);
        await rename('Vol 1');
        expect(await lib.contents()).toEqual(volume('Vol 1', fresh('Vol 1')));
      });
    });

    describe('a rename is refused with nothing changed, overwrite or not,', () => {
      const expectRefused = async (files: Record<string, string>, to: string, file: string) => {
        const lib = await library(kind, files);
        for (const overwrite of [false, true]) {
          await expect(rename(to, { overwrite })).rejects.toMatchObject({
            code: 'DUPLICATE_FILES',
            message: expect.stringContaining(`'${file}'`)
          });
          expect(await lib.contents()).toEqual(files);
        }
      };

      it.each(['this device knows', 'only another device knows'])(
        'when a layer that %s has the name of the new main',
        async (known) => {
          if (known === 'this device knows') device.layers.push(id);
          const files = { ...volume('Vol 1'), [`S/${longer}.mokuro`]: layerOf('Vol 1') };
          await expectRefused(files, longer, `${longer}.mokuro`);
        }
      );

      it('when the file there cannot be read', async () => {
        const files = { ...volume('Vol 1'), [`S/${longer}.mokuro`]: 'not json' };
        await expectRefused(files, longer, `${longer}.mokuro`);
      });

      it('when this device has the file there as a layer, though it names itself', async () => {
        device.layers.push(id);
        const files = { ...volume('Vol 1'), [`S/${longer}.mokuro`]: cloudMain(longer, 'a-tool') };
        await expectRefused(files, longer, `${longer}.mokuro`);
      });

      it.each([
        [longer, 'Vol 1'],
        [longer, 'Vol 3'],
        ['Vol 3', longer]
      ])('when a layer has the id at the end of a title: %s to %s', async (from, to) => {
        device.row.volume_title = from;
        device.layers.push(id);
        const layer = `${from}.${id}.mokuro`;
        await expectRefused({ ...volume(from), [`S/${layer}`]: layerOf(from) }, to, layer);
      });
    });

    it('a file at the new name that cannot be downloaded stops the rename', async () => {
      const files = { ...volume('Vol 1'), [`S/${longer}.mokuro`]: layerOf('Vol 1') };
      const lib = await library(kind, files);
      const { provider } = active;
      active.provider = new Proxy(provider as object, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (key === 'downloadFile') return () => Promise.reject(new Error('offline'));
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
      await expect(rename(longer, { overwrite: true })).rejects.toThrow('offline');
      expect(await lib.contents()).toEqual(files);
    });

    it('a layer with the id at the end of the title moves with its series', async () => {
      device.row.volume_title = longer;
      device.layers.push(id);
      const layer = { [`S/${longer}.${id}.mokuro`]: layerOf(longer) };
      const lib = await library(kind, { ...volume(longer), ...layer });
      const { unifiedCloudManager } = await import('./unified-cloud-manager');
      await expect(
        unifiedCloudManager.renameSeries('S', 'New', [{ volumeUuid: 'v', volumeTitle: longer }])
      ).resolves.toMatchObject({ failures: [] });
      expect(await lib.contents()).toEqual(
        inFolder('New', { ...volume(longer, fresh(longer)), ...layer })
      );
    });

    // The overwrite first removes the cover and the archive there, but not the main.
    it.each([0, 1, 2, 3, 4, 5, 6])(
      'an overwrite of a volume at the new name, cut short at write %i, goes on',
      async (n) => {
        const other = { ...another(longer), [`S/${longer}.mokuro`]: cloudMain(longer, 'w') };
        for (const isHere of [true, false]) {
          device.others = isHere
            ? [{ volume_uuid: 'w', series_title: 'S', volume_title: longer }]
            : [];
          const lib = await library(kind, { ...volume('Vol 1'), ...other });
          lib.failWrite(n);
          await expect(rename(longer, { overwrite: true })).rejects.toThrow('502');
          await syncLayers();
          expect(device.layers).toEqual(['gcv']);
          await rename(longer, { overwrite: true });
          expect(await lib.contents()).toEqual(volume(longer, fresh(longer)));
        }
      }
    );

    it('the main of another volume here is replaced, not moved along as a layer', async () => {
      device.others = [{ volume_uuid: 'w', series_title: 'S', volume_title: longer }];
      device.layers.push(id);
      const main = { [`S/${longer}.mokuro`]: cloudMain(longer, 'w') };
      const lib = await library(kind, { ...volume('Vol 1'), ...main });
      await rename(longer);
      expect(await lib.contents()).toEqual(volume(longer, fresh(longer)));
    });

    it('a whole volume at the new name asks, and stays when Vol 1 goes elsewhere', async () => {
      device.others = [{ volume_uuid: 'w', series_title: 'S', volume_title: longer }];
      device.layers.push(id);
      const other = volume(longer, cloudMain(longer, 'w'));
      const lib = await library(kind, { ...volume('Vol 1'), ...other });
      await expect(rename(longer)).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      expect(await lib.contents()).toEqual({ ...volume('Vol 1'), ...other });
      await rename('Vol 3');
      expect(await lib.contents()).toEqual({ ...volume('Vol 3', fresh('Vol 3')), ...other });
    });
  }
);

/** The user cannot delete the pre-edit snapshot, so only names that meet may stop a rename. */
describe.each(KINDS)('an edited volume and a title that ends in .original (%s)', (kind) => {
  beforeEach(() => void device.layers.push('original'));
  const edited = (title: string) => ({
    ...volume(title),
    [`S/${title}.original.mokuro`]: 'the text before the edit'
  });

  it.each([
    ['Vol 1.original', 'Vol 3'],
    ['Vol 1.original', 'Vol 3.original'],
    ['Vol 3', 'Vol 1.original']
  ])('%s to %s moves the snapshot along', async (from, to) => {
    device.row.volume_title = from;
    const lib = await library(kind, edited(from));
    await rename(to);
    expect(await lib.contents()).toEqual({ ...edited(to), [`S/${to}.mokuro`]: fresh(to) });
  });

  it.each([
    ['Vol 1.original', 'Vol 1'],
    ['Vol 1', 'Vol 1.original']
  ])('%s to %s is refused with nothing changed, and asks for another title', async (from, to) => {
    device.row.volume_title = from;
    const lib = await library(kind, edited(from));
    for (const overwrite of [false, true]) {
      await expect(rename(to, { overwrite })).rejects.toMatchObject({
        code: 'DUPLICATE_FILES',
        message: expect.stringMatching(/'\.original'\. Choose another title\.$/)
      });
      expect(await lib.contents()).toEqual(edited(from));
    }
  });
});

describe('a Local Folder that copied a file but could not remove the old one', () => {
  /** The next removal of a file named like `suffix` fails: it is locked. */
  function lockOnce(suffix: string) {
    const { removeEntry } = FakeDirHandle.prototype;
    const spy = vi.spyOn(FakeDirHandle.prototype, 'removeEntry');
    spy.mockImplementation(async function (this: FakeDirHandle, name: string) {
      if (name.endsWith(suffix)) {
        spy.mockRestore();
        throw new Error('locked');
      }
      return removeEntry.call(this, name);
    });
  }
  const FOLDERS = ['filesystem', 'filesystem, case-insensitive'] as const;

  it.each(FOLDERS.flatMap((kind) => ['.gcv.mokuro', '.webp', '.cbz'].map((f) => ({ kind, f }))))(
    'finishes the rename without asking ($kind, $f)',
    async ({ kind, f }) => {
      const lib = await library(kind, volume('Vol 1'));
      lockOnce(f);
      await expect(rename('Vol 5')).rejects.toThrow('locked');
      expect(await lib.contents()).toMatchObject({ [`S/Vol 1${f}`]: expect.any(String) });
      await rename('Vol 5');
      expect(await lib.contents()).toEqual(volume('Vol 5', fresh('Vol 5')));
    }
  );

  it.each(FOLDERS)(
    'asks for another archive there, and then replaces only that (%s)',
    async (k) => {
      const lib = await library(k, {
        'S/Vol 1.mokuro': cloudMain('Vol 1'),
        'S/Vol 1.cbz': 'the archive',
        ...volume('Vol 5', fresh('Vol 5')),
        'S/Vol 5.cbz': 'an older archive'
      });
      await expect(rename('Vol 5')).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      await rename('Vol 5', { overwrite: true });
      expect(await lib.contents()).toEqual(volume('Vol 5', fresh('Vol 5')));
    }
  );

  // No main there says whose the files are: it moves last.
  it.each(['.gcv.mokuro', '.webp', '.cbz'])(
    'a volume renamed to another case asks, and an overwrite finishes it (%s)',
    async (f) => {
      const lib = await library('filesystem', volume('Vol 1'));
      lockOnce(f);
      await expect(rename('vol 1')).rejects.toThrow('locked');
      await expect(rename('vol 1')).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      await rename('vol 1', { overwrite: true });
      expect(await lib.contents()).toEqual(volume('vol 1', fresh('vol 1')));
    }
  );

  it.each(['.gcv.mokuro', '.webp', '.cbz'])(
    'a change of case keeps what had moved when told to overwrite (%s)',
    async (f) => {
      const another = { 'S/Vol 2.cbz': 'another volume' };
      const lib = await library('filesystem', { ...inFolder('s', volume('Vol 1')), ...another });
      device.row.series_title = 's';
      const { unifiedCloudManager } = await import('./unified-cloud-manager');
      const toS = (options?: { overwrite?: boolean }) =>
        unifiedCloudManager.renameVolume('s', 'Vol 1', 'S', 'Vol 1', 'v', options);
      lockOnce(f);
      await expect(toS()).rejects.toThrow('locked');
      await expect(toS()).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
      await toS({ overwrite: true });
      expect(await lib.contents()).toEqual({ ...volume('Vol 1', fresh('Vol 1')), ...another });
    }
  );
});

describe('Google Drive, which holds two mains of one name', () => {
  const kind = 'google-drive';
  const twoMains = { ...volume('Vol 1'), [again('S/Vol 1.mokuro')]: 'a second main' };

  describe.each(['the first', 'the second'])('the new main is written over %s', (written) => {
    // The PUT, three moves, the delete of the other main, the move of the written one.
    it.each([-1, 0, 1, 2, 3, 4, 5])('and the other goes, write %i failing', async (n) => {
      const lib = await library(kind, twoMains);
      const cache = active.cache as ReturnType<typeof listingCache>;
      const listed = () =>
        cache
          .getAllFiles()
          .map((f) => f.path)
          .sort();
      const { list } = active;
      active.list = async () => {
        await list();
        // Drive writes over the one it lists last.
        if (written === 'the first') cache.install(cache.getAllFiles().reverse());
      };
      lib.failWrite(n);
      if (n >= 0) {
        await expect(rename('vol 1')).rejects.toThrow('502');
        // Drive's change feed never lists again what the cache lost.
        const held = Object.keys(await lib.contents()).map((path) => path.replace(again(''), ''));
        expect(listed()).toEqual(held.sort());
      }
      await rename('vol 1');
      expect(await lib.contents()).toEqual(volume('vol 1', fresh('vol 1')));
      expect(listed()).toEqual(Object.keys(volume('vol 1')).sort());
    });
  });
});

it.each(CASE_SENSITIVE)('names both files that would take one name (%s)', async (kind) => {
  const files = { ...volume('Vol 1'), 'S/vol 1.gcv.mokuro': 'the same layer' };
  const lib = await library(kind, files);
  const refusal = await rename('Vol 3').catch((error) => error);
  expect(refusal).toMatchObject({ code: 'DUPLICATE_FILES' });
  expect(refusal.message).toContain("'Vol 1.gcv.mokuro'");
  expect(refusal.message).toContain("'vol 1.gcv.mokuro'");
  // That button removes files of one path only.
  expect(refusal.message).not.toContain('Clean Duplicates');
  expect(await lib.contents()).toEqual(files);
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

describe.each(KINDS)('what still works beside volumes with almost one name (%s)', (kind) => {
  const manager = async () => (await import('./unified-cloud-manager')).unifiedCloudManager;
  const other = (series_title: string, volume_title: string, volume_uuid = 'v2') =>
    device.others.push({ volume_uuid, series_title, volume_title });
  const without = (files: Record<string, string>, main: string) => {
    const { [main]: _, ...rest } = files;
    return rest;
  };

  it('a series in another case whose folder stays, one volume of two without a backup', async () => {
    device.row.series_title = 'one piece';
    other('one piece', 'Vol 1');
    const files = inFolder('one piece', volume('Vol 1'));
    const lib = await library(kind, files);
    const result = await (
      await manager()
    ).renameSeries('one piece', 'One Piece', [
      { volumeUuid: 'v', volumeTitle: 'Vol 1' },
      { volumeUuid: 'v2', volumeTitle: 'Vol 1' }
    ]);
    expect(result.failures).toEqual([]);
    expect(Object.keys(await lib.contents()).sort()).toEqual(Object.keys(files).sort());
  });

  it('that second volume alone, to a series in another case', async () => {
    device.row.series_title = 'one piece';
    other('one piece', 'Vol 1');
    const files = inFolder('one piece', volume('Vol 1'));
    const lib = await library(kind, files);
    await (await manager()).renameVolume('one piece', 'Vol 1', 'One Piece', 'Vol 1', 'v2');
    expect(await lib.contents()).toEqual(files);
  });

  // A rename of `v2` to `VOL 1` was cut short: the main that cannot be read names it.
  it('a main that cannot be downloaded stops a rename and a delete, for it may name another', async () => {
    device.row.volume_title = 'vol 1';
    other('S', 'Vol 9');
    const files = volume('VOL 1', cloudMain('VOL 1', 'v2'));
    const lib = await library(kind, files);
    active.provider = new Proxy(active.provider as object, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === 'downloadFile') return async () => Promise.reject(new Error('509'));
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    await expect(rename('VOL 1')).rejects.toThrow('509');
    await expect(rename('Vol 5')).rejects.toThrow('509');
    await expect((await manager()).deleteManagedVolume('S', 'vol 1', 'v')).rejects.toThrow('509');
    expect(await lib.contents()).toEqual(files);
  });

  it.runIf(CASE_SENSITIVE.includes(kind))(
    'a volume whose move to this folder was cut short is one, though its own folder is still there',
    async () => {
      Object.assign(device.row, { series_title: 's', volume_title: 'Vol 1' });
      other('S', 'vol 1');
      other('s', 'Vol 3', 'v3');
      const stays = {
        ...inFolder('s', volume('Vol 3', cloudMain('Vol 3', 'v3'))),
        ...volume('Vol 4', cloudMain('Vol 4', 'elsewhere'))
      };
      const lib = await library(kind, { ...inFolder('s', volume('Vol 1')), ...stays });
      const move = async () =>
        (await manager()).renameVolume('s', 'Vol 1', 'S', 'Vol 1', 'v', { overwrite: false });
      // The main, layer, cover and archive are written; the move of the main fails.
      lib.failWrite(4);
      await expect(move()).rejects.toThrow('502');
      const half = await lib.contents();
      expect(half).toMatchObject({ 'S/Vol 1.cbz': 'the archive' });

      await expect((await manager()).deleteManagedVolume('S', 'vol 1', 'v2')).resolves.toBe(0);
      await expect(
        (await manager()).renameVolume('S', 'vol 1', 'S', 'Vol 1', 'v2')
      ).rejects.toMatchObject({ code: 'UNCLEAR_OWNER' });
      expect(await lib.contents()).toEqual(half);

      await move();
      expect(await lib.contents()).toEqual({ ...volume('Vol 1', fresh('Vol 1')), ...stays });
    }
  );

  it('two volumes of one title, without a main, in a folder in another case', async () => {
    device.row.series_title = 'one piece';
    other('one piece', 'Vol 1');
    const files = without(volume('Vol 1'), 'S/Vol 1.mokuro');
    const lib = await library(kind, inFolder('One Piece', files));
    await expect((await manager()).deleteManagedVolume('one piece', 'Vol 1', 'v')).resolves.toBe(3);
    expect(await lib.contents()).toEqual({});
  });

  it.runIf(CASE_SENSITIVE.includes(kind))(
    'a volume of a series that has a folder of its own is no rival',
    async () => {
      device.row.volume_title = 'vol 1';
      other('s', 'vol 1');
      const files = without(volume('Vol 1'), 'S/Vol 1.mokuro');
      const others = inFolder('s', volume('vol 1', cloudMain('vol 1', 'v2')));
      const lib = await library(kind, { ...files, ...others });
      await expect((await manager()).deleteManagedVolume('S', 'vol 1', 'v')).resolves.toBe(3);
      expect(await lib.contents()).toEqual(others);
    }
  );

  // Its layer, cover and archive have moved; the answer to the last move is lost.
  it('a rename that was done but not confirmed, beside a volume with its own backup', async () => {
    other('S', 'vol 2');
    device.imageOnly = true;
    const own = without(volume('Vol 1'), 'S/Vol 1.mokuro');
    const others = volume('vol 2', cloudMain('vol 2', 'v2'));
    const lib = await library(kind, { ...own, ...others });
    const { provider } = active;
    loseAnswer(2);
    await expect(rename('Vol  2')).rejects.toThrow('502');
    active.provider = provider;
    const moved = { ...without(volume('Vol  2'), 'S/Vol  2.mokuro'), ...others };
    expect(await lib.contents()).toEqual(moved);
    await expect(rename('Vol  2')).resolves.toBe(0);
    expect(await lib.contents()).toEqual(moved);
  });

  it.runIf(CASE_SENSITIVE.includes(kind))(
    'a series with two volumes of one title, each backed up, is refused whole',
    async () => {
      other('S', 'Vol 1');
      const files = { ...volume('vol 1'), ...volume('Vol 1', cloudMain('Vol 1', 'v2')) };
      const lib = await library(kind, files);
      await expect(
        (await manager()).renameSeries('S', 'New', [
          { volumeUuid: 'v', volumeTitle: 'Vol 1' },
          { volumeUuid: 'v2', volumeTitle: 'Vol 1' }
        ])
      ).rejects.toMatchObject({ code: 'DUPLICATE_FILES' });
      expect(await lib.contents()).toEqual(files);
    }
  );
});

it.each(['google-drive', 'mega'] as Kind[])(
  'a series with two covers of one name is refused whole, not half way (%s)',
  async (kind) => {
    device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: 'Vol 2' }];
    const files = {
      ...volume('Vol 1'),
      ...twin('Vol 2'),
      [again('S/Vol 2.webp')]: 'a second cover'
    };
    const lib = await library(kind, files);
    const { unifiedCloudManager } = await import('./unified-cloud-manager');
    await expect(
      unifiedCloudManager.renameSeries('S', 'New', [
        { volumeUuid: 'v', volumeTitle: 'Vol 1' },
        { volumeUuid: 'v2', volumeTitle: 'Vol 2' }
      ])
    ).rejects.toMatchObject({
      code: 'DUPLICATE_FILES',
      message: expect.stringContaining('Clean Duplicates')
    });
    expect(await lib.contents()).toEqual(files);
  }
);

/** A backup whose main has the uuid of no volume on this device. */
const foreign = (title: string, titleInside = title) =>
  volume(title, cloudMain(titleInside, 'of no volume here'));

describe.each(KINDS)('a backup of no volume here whose name folds alike (%s)', (kind) => {
  const manager = async () => (await import('./unified-cloud-manager')).unifiedCloudManager;
  const remove = async () =>
    (await manager()).deleteManagedVolume('S', String(device.row.volume_title), 'v');
  /** The OCR upgrade has filed a newer main of a server for the volume, edited here. */
  const EDITED = { ocr_edited_at: 'then', updated_ocr_sha256: 'x' };

  // `Vol 1` has no backup of its own.
  describe.each(['vol 1', 'Vol  1'])('%s, the only one there', (name) => {
    it.each(
      ['Vol 5', name, 'vOL 1'].flatMap((to) =>
        [false, true].map((overwrite) => ({ to, overwrite }))
      )
    )('a rename to $to is refused, overwrite: $overwrite', async ({ to, overwrite }) => {
      const lib = await library(kind, foreign(name));
      await expect(rename(to, { overwrite })).rejects.toMatchObject({
        code: 'UNCLEAR_OWNER',
        message: expect.stringContaining(`'S/${name}'`)
      });
      expect(await lib.contents()).toEqual(foreign(name));
    });

    it('so is one of an edited volume', async () => {
      Object.assign(device.row, EDITED);
      const lib = await library(kind, foreign(name));
      for (const to of ['Vol 5', name, 'vOL 1']) {
        await expect(rename(to)).rejects.toMatchObject({ code: 'UNCLEAR_OWNER' });
      }
      expect(await lib.contents()).toEqual(foreign(name));
    });

    it('and a move to another series, under any name', async () => {
      Object.assign(device.row, EDITED);
      const lib = await library(kind, foreign(name));
      for (const to of ['Vol 1', name]) {
        await expect(
          (await manager()).renameVolume('S', 'Vol 1', 'T', to, 'v')
        ).rejects.toMatchObject({ code: 'UNCLEAR_OWNER' });
      }
      expect(await lib.contents()).toEqual(foreign(name));
    });

    // Another device gave its volume that name, on a store that ignores case.
    it('and one to the title in its main', async () => {
      const lib = await library(kind, foreign(name, 'vOL 1'));
      await expect(rename('vOL 1')).rejects.toMatchObject({ code: 'UNCLEAR_OWNER' });
      expect(await lib.contents()).toEqual(foreign(name, 'vOL 1'));
    });

    // An earlier version wrote it before it was cut short.
    it('and one to a name where only a main of the volume stands', async () => {
      const files = { ...foreign(name), 'S/Vol 5.mokuro': fresh('Vol 5') };
      const lib = await library(kind, files);
      await expect(rename('Vol 5')).rejects.toMatchObject({ code: 'UNCLEAR_OWNER' });
      expect(await lib.contents()).toEqual(files);
    });

    it('its series is refused whole', async () => {
      device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: 'Vol 2' }];
      const files = { ...foreign(name), ...twin('Vol 2') };
      const lib = await library(kind, files);
      await expect(
        (await manager()).renameSeries('S', 'New', [
          { volumeUuid: 'v2', volumeTitle: 'Vol 2' },
          { volumeUuid: 'v', volumeTitle: 'Vol 1' }
        ])
      ).rejects.toMatchObject({ code: 'UNCLEAR_OWNER' });
      expect(await lib.contents()).toEqual(files);
    });

    // The volume rows take the new case, the cloud's one folder keeps its own.
    it('but not when only the case of the series changes, for its folder stays', async () => {
      const lib = await library(kind, foreign(name));
      const volumes = [{ volumeUuid: 'v', volumeTitle: 'Vol 1' }];
      await expect((await manager()).renameSeries('S', 's', volumes)).resolves.toMatchObject({
        renamedVolumeUuids: ['v']
      });
      expect(await lib.contents()).toEqual(foreign(name));
    });

    it('a delete takes nothing', async () => {
      const lib = await library(kind, foreign(name));
      await expect(remove()).resolves.toBe(0);
      expect(await lib.contents()).toEqual(foreign(name));
    });

    it('nor is its main taken when no archive is there yet', async () => {
      const main = { [`S/${name}.mokuro`]: cloudMain(name, 'of no volume here') };
      const lib = await library(kind, main);
      await expect(rename('Vol 5')).rejects.toMatchObject({ code: 'UNCLEAR_OWNER' });
      await expect(remove()).resolves.toBe(0);
      expect(await lib.contents()).toEqual(main);
    });
  });

  it.each(['Vol  1', ...(CASE_SENSITIVE.includes(kind) ? ['vol 1'] : [])])(
    'beside its own backup %s is left alone, with an archive or without',
    async (name) => {
      const { [`S/${name}.cbz`]: _, ...rest } = foreign(name);
      for (const others of [foreign(name), rest]) {
        device.row.volume_title = 'Vol 1';
        const files = { ...volume('Vol 1'), ...others };
        let lib = await library(kind, files);
        // The layer of a `vol 1` without an archive reads as one of `Vol 1`: refused.
        if (name === 'vol 1' && others === rest) {
          await expect(rename('Vol 5')).rejects.toMatchObject({ code: 'UNCLEAR_OWNER' });
          expect(await lib.contents()).toEqual(files);
        } else {
          await rename('Vol 5');
          expect(await lib.contents()).toEqual({ ...others, ...volume('Vol 5', fresh('Vol 5')) });
        }
        device.row.volume_title = 'Vol 1';
        lib = await library(kind, files);
        await expect(remove()).resolves.toBe(4);
        expect(await lib.contents()).toEqual(others);
      }
    }
  );

  it.runIf(CASE_SENSITIVE.includes(kind))(
    'nor does a yes replace a second backup of the volume while its layer is in doubt',
    async () => {
      const { 'S/vol 1.cbz': _, ...rest } = foreign('vol 1');
      const files = { ...volume('Vol 1'), ...rest, ...volume('Vol 5') };
      const lib = await library(kind, files);
      await expect(rename('Vol 5', { overwrite: true })).rejects.toMatchObject({
        code: 'UNCLEAR_OWNER'
      });
      expect(await lib.contents()).toEqual(files);
    }
  );

  // Every write but the last leaves the old main, which the next try finds first.
  it.each(
    ['Vol 5', 'vol 1'].flatMap((to) =>
      [0, 1, 2, 3, 4].flatMap((n) => ['fails', 'loses its answer'].map((cut) => ({ to, n, cut })))
    )
  )(
    'beside it a rename to $to whose write $n $cut is finished by the next try',
    async ({ to, n, cut }) => {
      const lib = await library(kind, { ...volume('Vol 1'), ...foreign('Vol  1') });
      const { provider } = active;
      if (cut === 'fails') lib.failWrite(n);
      else loseAnswer(n);
      await rename(to).catch((error) => expect(error.message).toContain('502'));
      active.provider = provider;
      await rename(to);
      const spelled = to === 'vol 1' && !RESPELLS.includes(kind) ? 'Vol 1' : to;
      expect(await lib.contents()).toEqual({ ...foreign('Vol  1'), ...volume(spelled, fresh(to)) });
    }
  );

  describe('the main has the uuid of a server, but the backup is its own', () => {
    /** Rename and delete `Vol 1`, whose backup is `files`. */
    const isOwn = async (files: Record<string, string>) => {
      const title = device.row.volume_title;
      let lib = await library(kind, files);
      await rename('Vol 5');
      expect(await lib.contents()).toEqual(volume('Vol 5', fresh('Vol 5')));
      device.row.volume_title = title;
      lib = await library(kind, files);
      await expect(remove()).resolves.toBe(4);
      expect(await lib.contents()).toEqual({});
    };

    it('by its exact name', () => isOwn(foreign('Vol 1', 'another title')));

    it('by that name in another unicode form', async () => {
      const [composed, decomposed] = ['NFC', 'NFD'].map((form) => '\u304c 1'.normalize(form));
      device.row.volume_title = composed;
      await isOwn(foreign(decomposed, 'another title'));
      device.row.volume_title = composed;
      await isOwn(foreign(decomposed));
    });

    // A store that ignores case keeps the name of a file that is renamed to another case.
    it('by the title in the main, which a change of case wrote', async () => {
      Object.assign(device.row, EDITED);
      let lib = await library(kind, foreign('Vol 1'));
      await rename('vol 1');
      device.row.volume_title = 'vol 1';
      await rename('Vol 5');
      const kept = JSON.parse(cloudMain('Vol 1', 'of no volume here'));
      expect(await lib.contents()).toEqual(
        volume('Vol 5', JSON.stringify({ ...kept, volume: 'Vol 5', title: 'S' }))
      );
      lib = await library(kind, foreign('Vol 1', 'vol 1'));
      device.row.volume_title = 'vol 1';
      await expect(remove()).resolves.toBe(4);
      expect(await lib.contents()).toEqual({});
    });

    it.each([0, 1, 2, 3, 4])(
      'by the new title there, once a change of case has written it (write %i fails)',
      async (n) => {
        Object.assign(device.row, EDITED, { volume_title: 'vol 1' });
        const lib = await library(kind, foreign('Vol 1', 'vol 1'));
        lib.failWrite(n);
        await rename('VOL 1').catch((error) => expect(error.message).toContain('502'));
        await rename('VOL 1');
        const kept = JSON.parse(cloudMain('VOL 1', 'of no volume here'));
        const spelled = RESPELLS.includes(kind) ? 'VOL 1' : 'Vol 1';
        expect(await lib.contents()).toEqual(
          volume(spelled, JSON.stringify({ ...kept, title: 'S' }))
        );
      }
    );

    // The tab was closed before the row had the new title.
    it.each(['vol 1', 'Vol  1'])('by the hash of its main, once it stands at %s', async (to) => {
      Object.assign(device.row, EDITED);
      const lib = await library(kind, foreign('Vol 1'));
      await rename(to);
      const done = await lib.contents();
      expect(Object.keys(done)).toHaveLength(4);
      await rename(to);
      expect(await lib.contents()).toEqual(done);
    });
  });

  // Its archive has moved, its main has not: under neither name are they whole.
  it.runIf(kind === 'onedrive')('nor is it taken when the volume has half moved', async () => {
    const lib = await library(kind, { ...volume('vol 1'), ...foreign('Vol  1') });
    lib.failWrite(4);
    await expect(rename('VOL 1')).rejects.toThrow('502');
    const half = await lib.contents();
    expect(half).toMatchObject({ 'S/VOL 1.cbz': 'the archive', 'S/vol 1.mokuro': fresh('VOL 1') });
    await expect(rename('VOL 1')).rejects.toMatchObject({ code: 'UNCLEAR_OWNER' });
    expect(await lib.contents()).toEqual(half);
  });

  // Only the case of the series changes, so no file moves: whose each one is, is not asked.
  describe('a series whose folder stays is renamed', () => {
    const inBoth = (titles: string[], files: Record<string, string>) => async () => {
      device.row.volume_title = titles[0];
      device.others = [{ volume_uuid: 'v2', series_title: 'S', volume_title: titles[1] }];
      const lib = await library(kind, files);
      const result = await (
        await manager()
      ).renameSeries('S', 's', [
        { volumeUuid: 'v', volumeTitle: titles[0] },
        { volumeUuid: 'v2', volumeTitle: titles[1] }
      ]);
      expect(result).toMatchObject({ renamedVolumeUuids: ['v', 'v2'], failures: [] });
      expect(await lib.contents()).toEqual(files);
    };

    it('with a volume that folds like another and has no backup', () =>
      inBoth(['Vol 1', 'vol 1'], volume('Vol 1'))());

    it('with one that is the other in another unicode form', () => {
      const [composed, decomposed] = ['NFC', 'NFD'].map((form) => '\u304c 1'.normalize(form));
      return inBoth([composed, decomposed], volume(composed))();
    });

    it.runIf(CASE_SENSITIVE.includes(kind))('with one whose backup differs in spaces', () =>
      inBoth(['Vol 1', 'vol 1'], {
        ...volume('Vol 1'),
        ...volume('Vol  1', cloudMain('Vol  1', 'v2'))
      })()
    );
  });

  describe("a rename that was cut short, of an edited volume whose main has a server's uuid", () => {
    /** The main as a rename to `title` writes it, and files its hash. */
    const written = (title: string) =>
      JSON.stringify({ ...JSON.parse(cloudMain(title, 'of no volume here')), title: 'S' });
    /** Rename to `to`, but lose the answer to write `n`, then once more. */
    const renameTwice = async (to: string, n: number) => {
      const { provider } = active;
      loseAnswer(n);
      await rename(to).catch((error) => expect(error.message).toContain('502'));
      active.provider = provider;
      await rename(to);
    };

    // The files of `Vol 1` after a change of case on a store that keeps their name.
    it('is renamed back to the name its files have, though the answer was lost', async () => {
      const main = written('vol 1');
      Object.assign(device.row, EDITED, {
        volume_title: 'vol 1',
        updated_ocr_sha256: await sha256Hex(new Blob([main]))
      });
      const lib = await library(kind, volume('Vol 1', main));
      await renameTwice('Vol 1', 0);
      expect(await lib.contents()).toEqual(volume('Vol 1', written('Vol 1')));
    });

    it.each(['vol 1', 'Vol  1'])(
      'has only a main, whose move to %s was not confirmed',
      async (to) => {
        Object.assign(device.row, EDITED);
        const lib = await library(kind, {
          'S/Vol 1.mokuro': cloudMain('Vol 1', 'of no volume here')
        });
        await renameTwice(to, 1);
        const spelled = to === 'vol 1' && !RESPELLS.includes(kind) ? 'Vol 1' : to;
        expect(await lib.contents()).toEqual({ [`S/${spelled}.mokuro`]: written(to) });
      }
    );

    // Unedited, its uuid is in the main it wrote.
    it
      .runIf(CASE_SENSITIVE.includes(kind))
      .each(
        ['a rename', 'a delete'].flatMap((next) =>
          [true, false].map((edited) => ({ next, edited }))
        )
      )(
      'has moved only a main and a layer: $next takes that layer along, edited: $edited',
      async ({ next, edited }) => {
        if (edited) Object.assign(device.row, EDITED);
        const of = edited ? foreign : volume;
        const main = edited ? written : fresh;
        const older = { 'S/vol 1.mokuro': of('vol 1')['S/vol 1.mokuro'] };
        const lib = await library(kind, { ...of('Vol 1'), ...older });
        lib.failWrite(2);
        await expect(rename('vol 1')).rejects.toThrow('502');
        if (next === 'a delete') await remove();
        else await rename('Vol 5');
        expect(await lib.contents()).toEqual({
          'S/vol 1.mokuro': main('vol 1'),
          ...(next === 'a delete' ? {} : volume('Vol 5', main('Vol 5')))
        });
      }
    );

    it('has moved all but the old main: a third name is refused, the same one ends it', async () => {
      Object.assign(device.row, EDITED);
      const lib = await library(kind, foreign('Vol 1'));
      lib.failWrite(4);
      await expect(rename('Vol  1')).rejects.toThrow('502');
      const half = await lib.contents();
      await expect(rename('Vol 5')).rejects.toMatchObject({ code: 'UNCLEAR_OWNER' });
      expect(await lib.contents()).toEqual(half);
      await rename('Vol  1');
      expect(await lib.contents()).toEqual(volume('Vol  1', written('Vol  1')));
    });

    // The row still has the old title, for the tab was closed.
    it.each([true, false])(
      'has moved beside a lone cover: the same rename again ends, overwrite: %s',
      async (overwrite) => {
        Object.assign(device.row, EDITED);
        const cover = { 'S/Vol  1.webp': 'cover of another volume' };
        const lib = await library(kind, { ...foreign('Vol 1'), ...cover });
        await rename('vol 1');
        const done = await lib.contents();
        await rename('vol 1', { overwrite });
        expect(await lib.contents()).toEqual(done);
      }
    );
  });

  // Without an archive of the volume, the layers of the look-alike read as its own.
  it.each([
    ['Vol 5', {}],
    ['Vol 5', { 'S/Vol 5.mokuro': cloudMain('Vol 5', 'elsewhere') }],
    ['Vol   1', { 'S/Vol   1.mokuro': cloudMain('Vol   1', 'elsewhere') }]
  ])('files without an archive beside it: a rename to %s is refused (%j)', async (to, there) => {
    const { 'S/Vol 1.cbz': _, 'S/Vol 1.gcv.mokuro': __, ...own } = volume('Vol 1');
    const others = { ...foreign('Vol  1'), ...there };
    const lib = await library(kind, { ...own, ...others });
    for (const overwrite of [false, true]) {
      await expect(rename(to, { overwrite })).rejects.toMatchObject({
        code: 'UNCLEAR_OWNER',
        message: expect.stringContaining("'S/Vol  1.gcv.mokuro'")
      });
    }
    expect(await lib.contents()).toEqual({ ...own, ...others });
    await expect(remove()).resolves.toBe(2);
    expect(await lib.contents()).toEqual(others);
  });

  it('a lone cover beside it: a yes to replace it takes no more than before', async () => {
    const files = { 'S/Vol 1.webp': 'cover', ...foreign('Vol  1') };
    const lib = await library(kind, files);
    await expect(rename('Vol  1')).rejects.toMatchObject({ code: 'TARGET_EXISTS' });
    expect(await lib.contents()).toEqual(files);
    await rename('Vol  1', { overwrite: true });
    const { 'S/Vol  1.cbz': _, ...rest } = volume('Vol  1', fresh('Vol  1'));
    expect(await lib.contents()).toEqual(rest);
  });
});
