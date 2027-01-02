import {
  ROOT_SCOPE,
  type CacheLibrary,
  type CoalescedCacheStore,
  type LibraryMutation
} from './coalesced-cache-store';
import { groupPageFolders, samePageFolders, type PageFolderMap } from './page-folders';
import type { CloudFileMetadata, PageFolder, RootListing } from './provider-interface';

/** A listing cache's map: files grouped by the first segment of their path. */
type SeriesMap = Map<string, CloudFileMetadata[]>;
type Mutation = (map: SeriesMap) => SeriesMap;

/**
 * The live mutation and its replay onto a listing that was walking while it
 * ran — the two arguments of `CoalescedCacheStore.update`.
 *
 * A replay must not hide what the walk saw. Ids outlive an overwrite
 * (OneDrive keeps the item, WebDAV and Local Folder key by path), so a
 * listing can hold the file under the same id at a NEWER revision than this
 * device's write: the walk read the folder after another device wrote over
 * it. The stamp checks (series.json, catalog.json, history) read exactly that
 * difference as "another device wrote", so a replay yields to it. A stale
 * record left in place costs a re-read; a newer one hidden costs a lost write.
 */
export function addMutations(
  path: string,
  metadata: CloudFileMetadata
): [live: Mutation, replay: Mutation] {
  let held: CloudFileMetadata | undefined;
  return [
    (map) => {
      held = findById(map, metadata.fileId);
      return upsert(map, path, metadata);
    },
    // The listing's record is taken over only when it is the one this device
    // held before the upload (the walk read the folder first) — or absent.
    (map) => {
      const listed = findById(map, metadata.fileId);
      return listed && !sameRevision(listed, held) ? map : upsert(map, path, metadata);
    }
  ];
}

/** {@link addMutations}' rule for a delete: see there. */
export function removeMutations(fileId: string): [live: Mutation, replay: Mutation] {
  let held: CloudFileMetadata | undefined;
  return [
    (map) => {
      held = findById(map, fileId);
      return remove(map, fileId);
    },
    // A listed server revision other than the one deleted was read after the
    // delete: the path was written again (WebDAV and Local Folder key by it).
    (map) => {
      const listed = findById(map, fileId);
      const rewritten =
        listed && held && !held.modifiedTimeProvisional && !sameRevision(listed, held);
      return rewritten ? map : remove(map, fileId);
    }
  ];
}

/**
 * Replace what the map holds of `folder` (exactly as spelled) with `entries`, a
 * scoped listing of that folder; every other folder is left as it is. `key`: where
 * the map files it, under the series for a folder inside one, or each file would be
 * there twice. Never a whole-listing install: a series' scoped pull must not touch
 * what other folders hold. The SAME map when the folder already holds these entries:
 * its identity makes the catalog run again.
 */
function replaceFolderMutation<T extends CloudFileMetadata>(
  folder: string,
  entries: T[],
  key: string
): (map: Map<string, T[]>) => Map<string, T[]> {
  const isOwn = (file: T) => file.path.startsWith(`${folder}/`);
  const own = entries.filter(isOwn);
  return (map) => {
    const held = map.get(key) ?? [];
    if (sameEntries(held.filter(isOwn), own)) return map;
    const files = [...held.filter((file) => !isOwn(file)), ...own];
    const next = new Map(map);
    if (files.length > 0) next.set(key, files);
    else next.delete(key);
    return next;
  };
}

/** The same records, whatever their order: every field of each, by file id. */
function sameEntries<T extends CloudFileMetadata>(held: T[], listed: T[]): boolean {
  if (held.length !== listed.length) return false;
  const byId = new Map(held.map((file) => [file.fileId, file]));
  return (
    byId.size === held.length && listed.every((file) => sameRecord(byId.get(file.fileId), file))
  );
}

function sameRecord(a: object | undefined, b: object): boolean {
  if (!a) return false;
  const [left, right] = [a, b] as Record<string, unknown>[];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every(
    (key) => left[key] === right[key]
  );
}

/** `library` itself when neither half changed. */
function withHalves<T>(
  library: CacheLibrary<T[]>,
  files: Map<string, T[]>,
  pageFolders: PageFolderMap
): CacheLibrary<T[]> {
  const folders = samePageFolders(library.pageFolders, pageFolders)
    ? library.pageFolders
    : pageFolders;
  if (files === library.files && folders === library.pageFolders) return library;
  return { files, pageFolders: folders };
}

/**
 * What a scoped listing of one folder found: its files alone (`listFolder`,
 * which cannot see page folders: the cached ones stay), or both halves
 * (`listSeriesFolder`; `filed`: see `SeriesListing`).
 */
export type FolderEntries<T> = T[] | { files: T[]; filed?: T[]; pageFolders: PageFolder[] };

/** {@link replaceFolderMutation} for a listing that may tell about page folders too. */
function replaceSeriesMutation<T extends CloudFileMetadata>(
  folder: string,
  entries: FolderEntries<T>,
  key: string
): LibraryMutation<T[]> {
  if (Array.isArray(entries)) {
    const files = replaceFolderMutation(folder, entries, key);
    return (library) => withHalves(library, files(library.files), library.pageFolders);
  }
  const files = replaceFolderMutation(folder, entries.filed ?? entries.files, key);
  const own = groupPageFolders(entries.pageFolders).get(folder);
  return (library) => {
    const pageFolders = new Map(library.pageFolders);
    if (own) pageFolders.set(folder, own);
    else pageFolders.delete(folder);
    return withHalves(library, files(library.files), pageFolders);
  };
}

/**
 * The listing brought in line with the root's direct children: the root files
 * as listed, and every folder the root no longer shows gone. What the folders
 * hold stays as cached, and so does the Map when nothing changed.
 */
export function replaceRootMutation<T extends CloudFileMetadata>(
  root: RootListing & { files: T[] }
): LibraryMutation<T[]> {
  const folders = new Set(root.folders);
  return (library) => {
    const files = new Map<string, T[]>();
    const heldRootFiles: T[] = [];
    let folderGone = false;
    for (const [key, held] of library.files) {
      const kept = held.filter((f) => f.path.includes('/') && folders.has(f.path.split('/')[0]));
      if (kept.length > 0) files.set(key, kept.length === held.length ? held : kept);
      if (kept.length === held.length) continue;
      const inRoot = held.filter((f) => !f.path.includes('/'));
      heldRootFiles.push(...inRoot);
      folderGone ||= kept.length + inRoot.length < held.length;
    }
    for (const file of root.files) {
      files.set(file.path, [...(files.get(file.path) ?? []), file]);
    }
    const pageFolders = new Map([...library.pageFolders].filter(([series]) => folders.has(series)));
    const same = !folderGone && sameEntries(heldRootFiles, root.files);
    return withHalves(library, same ? library.files : files, pageFolders);
  };
}

/**
 * `CloudCache.replaceFolderEntries` over a cache's store: list `folder`, then
 * apply the replacement with the writes made meanwhile replayed on top. A cache
 * files by the first name of a path; Google Drive's, where a name may hold a `/`,
 * passes its own `key`.
 */
export function replaceFolderInStore<T extends CloudFileMetadata>(
  store: CoalescedCacheStore<T[]>,
  loaded: boolean,
  folder: string,
  list: () => Promise<FolderEntries<T>>,
  key = folder.split('/')[0]
): Promise<boolean> {
  if (!folder) return Promise.resolve(false);
  return replaceInStore(store, loaded, key, async () =>
    replaceSeriesMutation(folder, await list(), key)
  );
}

/** `CloudCache.replaceRootEntries` over a cache's store, by the same rule. */
export function replaceRootInStore<T extends CloudFileMetadata>(
  store: CoalescedCacheStore<T[]>,
  loaded: boolean,
  list: () => Promise<RootListing & { files: T[] }>
): Promise<boolean> {
  return replaceInStore(store, loaded, ROOT_SCOPE, async () => replaceRootMutation(await list()));
}

async function replaceInStore<T>(
  store: CoalescedCacheStore<T[]>,
  loaded: boolean,
  scope: string,
  list: () => Promise<LibraryMutation<T[]>>
): Promise<boolean> {
  if (!loaded) return false;
  const partial = store.beginPartialListing(scope);
  try {
    return partial.install(await list());
  } finally {
    partial.abandon();
  }
}

/**
 * Whether `listed` is the revision this device held: the same record, or the
 * same server stamps. A client-clock stamp proves nothing.
 */
function sameRevision(listed: CloudFileMetadata, held: CloudFileMetadata | undefined): boolean {
  if (!held) return false;
  if (listed === held) return true;
  return (
    !held.modifiedTimeProvisional &&
    listed.size === held.size &&
    listed.modifiedTime === held.modifiedTime
  );
}

function findById(map: SeriesMap, fileId: string): CloudFileMetadata | undefined {
  for (const files of map.values()) {
    const found = files.find((f) => f.fileId === fileId);
    if (found) return found;
  }
  return undefined;
}

function upsert(map: SeriesMap, path: string, metadata: CloudFileMetadata): SeriesMap {
  const next = new Map(map);
  const seriesTitle = path.split('/')[0];
  const existing = next.get(seriesTitle);
  if (!existing) {
    next.set(seriesTitle, [metadata]);
    return next;
  }
  const index = existing.findIndex((f) => f.fileId === metadata.fileId);
  next.set(
    seriesTitle,
    index >= 0
      ? [...existing.slice(0, index), metadata, ...existing.slice(index + 1)]
      : [...existing, metadata]
  );
  return next;
}

function remove(map: SeriesMap, fileId: string): SeriesMap {
  const next = new Map(map);
  for (const [key, files] of next.entries()) {
    const filtered = files.filter((f) => f.fileId !== fileId);
    if (filtered.length === 0) next.delete(key);
    else if (filtered.length !== files.length) next.set(key, filtered);
  }
  return next;
}
