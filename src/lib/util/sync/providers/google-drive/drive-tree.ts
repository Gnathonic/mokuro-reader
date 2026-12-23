/**
 * Google Drive lists an account flat, every entry with its parent's id. This is
 * what the folders make of it: where a file is filed, and which folders are page
 * folders. Pure: no requests, so the listing and the change feed share it.
 */
import { HISTORY_FOLDER, isHistoryFileName } from '#lib/reading-history/paths.js';
import type { DriveFileMetadata, PageFolder } from '../../provider-interface';
import {
  evidenceBeside,
  evidenceInside,
  isBookName,
  isImageName,
  isPageFolderCandidate,
  isPagePath,
  recogniseFolder,
  volumeNamesOf,
  type FolderRecognition,
  type VolumeNames
} from '../../page-folders';
import { foldFolderName, isRootConfigFile, isSidecarFile } from '../../syncable-file';
import { GOOGLE_DRIVE_CONFIG, type DriveFile } from './constants';
import { driveHistoryPath } from './drive-history-path';

export const READER_FOLDER = GOOGLE_DRIVE_CONFIG.FOLDER_NAMES.READER;
export const FOLDER_MIME = GOOGLE_DRIVE_CONFIG.MIME_TYPES.FOLDER;

export interface DriveFolder {
  name: string;
  parent?: string;
  modifiedTime?: string;
}

/** Folder id → its name and (first) parent: what placing a file by its folders needs. */
export type FolderMap = Map<string, DriveFolder>;

export function driveFolderOf(file: DriveFile): DriveFolder {
  return {
    name: file.name,
    parent: file.parents?.[0],
    ...(file.modifiedTime ? { modifiedTime: file.modifiedTime } : {})
  };
}

/** A folder's place below its `mokuro-reader`: the way down to it, the series first. */
export interface Place {
  readonly names: readonly string[];
  readonly ids: readonly string[];
}

const READER_ROOT: Place = { names: [], ids: [] };

export class LibraryTree {
  private readonly places = new Map<string, Place | null>();

  constructor(readonly folders: FolderMap) {}

  /** Null: in no `mokuro-reader` this app can see. */
  place(folderId: string | undefined): Place | null {
    if (!folderId) return null;
    const held = this.places.get(folderId);
    if (held !== undefined) return held;
    // Set before the way up is asked for: a ring of folders ends here.
    this.places.set(folderId, null);
    const folder = this.folders.get(folderId);
    let place: Place | null = null;
    if (folder?.name === READER_FOLDER) place = READER_ROOT;
    else if (folder) {
      const above = this.place(folder.parent);
      if (above) {
        place = { names: [...above.names, folder.name], ids: [...above.ids, folderId] };
      }
    }
    this.places.set(folderId, place);
    return place;
  }

  /**
   * The folder `<Series>/<Volume>` that a file with this parent lies in, and the
   * file's path inside it. Null for a file of a series, of the root, of nowhere.
   */
  inVolumeFolder(file: TreeFile): { id: string; inside: string } | null {
    const place = this.place(file.parentId);
    if (!place || place.ids.length < 2) return null;
    return { id: place.ids[1], inside: [...place.names.slice(2), file.name].join('/') };
  }
}

/** One file as far as the tree is concerned. */
export interface TreeFile {
  name: string;
  parentId?: string;
}

export function treeFileOf(file: DriveFile): TreeFile {
  return { name: file.name, parentId: file.parents?.[0] };
}

// ---------------------------------------------------------------------------
// Placement
// ---------------------------------------------------------------------------

/** What the page folders of a library mean for where its files are filed. */
export interface PagePlacement {
  /** Every page folder's id, all those of one path included. */
  readonly ids: ReadonlySet<string>;
  /** Folded names of the series folders that hold one. */
  readonly series: ReadonlySet<string>;
}

export const NO_PAGES: PagePlacement = { ids: new Set(), series: new Set() };

export function placementOf(pageFolders: Iterable<PageFolder>): PagePlacement {
  const ids = new Set<string>();
  const series = new Set<string>();
  for (const folder of pageFolders) {
    ids.add(folder.folderId);
    series.add(foldFolderName(folder.path.split('/')[0]));
  }
  return { ids, series };
}

export function samePlacement(a: PagePlacement, b: PagePlacement): boolean {
  const same = (x: ReadonlySet<string>, y: ReadonlySet<string>) =>
    x.size === y.size && [...x].every((value) => y.has(value));
  return same(a.ids, b.ids) && same(a.series, b.series);
}

/** The cache's file kinds, by name; null = a folder, or nothing the reader syncs. */
export type FileKind = 'archive' | 'history' | 'sidecar' | 'root-config';

export function fileKind(file: { name: string; mimeType?: string }): FileKind | null {
  if (file.mimeType === FOLDER_MIME) return null;
  if (file.name.endsWith('.cbz')) return 'archive';
  // Reading history: placed by its full path, never by parent name.
  if (isHistoryFileName(file.name)) return 'history';
  // .mokuro / .mokuro.gz / cover images AND the per-series index
  // `<Series>/series.json`. Hand-rolling this test is what made series.json
  // invisible on Drive while every other provider listed it — the shared
  // allowlist is the only definition.
  if (isSidecarFile(file.name)) return 'sidecar';
  // volume-data.json, profiles.json, catalog.json, …
  if (isRootConfigFile(file.name)) return 'root-config';
  return null;
}

/**
 * Books and archives the cache does not hold (`.cbr`, `.pdf`, `.CBZ`), by file
 * id. The feed needs them: a folder that holds one is no page folder.
 */
export type BookMap = Map<string, TreeFile>;

export function isUnlistedBook(file: DriveFile): boolean {
  return file.mimeType !== FOLDER_MIME && fileKind(file) === null && isBookName(file.name);
}

/** One listed file as a cache entry, filed at `path`. */
export function driveEntry(file: DriveFile, path: string): DriveFileMetadata {
  return {
    provider: 'google-drive',
    fileId: file.id,
    name: file.name,
    modifiedTime: file.modifiedTime || new Date().toISOString(),
    size: file.size ? parseInt(file.size) : 0,
    path,
    description: file.description,
    parentId: file.parents?.[0],
    // A change entry carries the file's version; the listing does not ask.
    ...(file.version ? { revision: String(file.version) } : {})
  };
}

/** Is this file a page, or any other image, inside a page folder? */
export function isPageImage(file: TreeFile, tree: LibraryTree, pages: PagePlacement): boolean {
  if (pages.ids.size === 0 || !isImageName(file.name)) return false;
  const at = tree.inVolumeFolder(file);
  return !!at && pages.ids.has(at.id);
}

/**
 * The folder path a series file is filed under. Normally its immediate parent's
 * name alone, wherever that folder sits: a library grouped into folders
 * (`Group/Series/Vol 1.cbz`) has its cards by that name. Around page folders the
 * whole path counts: in a series that holds one, and in a subfolder that only
 * shares such a series' name. There one name must never stand for two folders,
 * or the files beside a page folder are mixed with those of a stranger.
 */
function filedUnder(
  parentId: string | undefined,
  tree: LibraryTree,
  pages: PagePlacement
): readonly string[] | null {
  const parentName = parentId ? tree.folders.get(parentId)?.name : undefined;
  if (!parentName) return null;
  const names = pages.series.size > 0 ? tree.place(parentId)?.names : undefined;
  const whole =
    names &&
    names.length > 1 &&
    (pages.series.has(foldFolderName(names[0])) || pages.series.has(foldFolderName(parentName)));
  return whole ? names : [parentName];
}

/**
 * Where ONE listed file lives in the cache — its group key and its entry —
 * judged by the folders it sits in; null when it is not the reader's. The one
 * rule for the whole-account fetch and the change feed alike:
 *
 * - an image inside a page folder: nowhere, it is a page;
 * - archives and sidecars: `<parent>/<name>` ({@link filedUnder}), grouped by the
 *   first folder of that path; unplaceable without a known parent;
 * - reading history, two folders deep (`mokuro-reader/history/<device>/<file>`):
 *   its full path, grouped under `history` like every other provider;
 * - root config, keyed by BASENAME (`get()`/`has()` derive the key from
 *   `path.split('/')[0]`, so `catalog.json` is its own key) — unless it lives
 *   in a SERIES folder. Cached at the bare name, such a copy would shadow the
 *   real root copy and readers would fetch the wrong file, so it keeps its
 *   full `<Series>/<name>` path and is grouped with the series, exactly like
 *   the archives and sidecars — the same guard MEGA applies with
 *   `isJson && pathParts.length === 0`.
 */
export function placeFile(
  file: DriveFile,
  tree: LibraryTree,
  pages: PagePlacement = NO_PAGES
): { key: string; entry: DriveFileMetadata } | null {
  const kind = fileKind(file);
  if (!kind) return null;
  const parentId = file.parents?.[0];
  if (kind === 'history') {
    const path = driveHistoryPath(file, tree.folders, READER_FOLDER);
    return path ? { key: HISTORY_FOLDER, entry: driveEntry(file, path) } : null;
  }
  if (isPageImage(treeFileOf(file), tree, pages)) return null;
  const folder = filedUnder(parentId, tree, pages);
  if (kind === 'root-config' && (!folder || folder[0] === READER_FOLDER)) {
    return { key: file.name.toLowerCase(), entry: driveEntry(file, file.name) };
  }
  if (!folder) return null;
  return { key: folder[0], entry: driveEntry(file, [...folder, file.name].join('/')) };
}

// ---------------------------------------------------------------------------
// Recognition
// ---------------------------------------------------------------------------

/** A folder that may be a page folder: `<Series>/<Volume>`, not known junk. */
export interface Candidate {
  readonly id: string;
  readonly name: string;
  readonly series: string;
  readonly path: string;
  readonly modifiedTime?: string;
}

export function candidatesOf(tree: LibraryTree): Map<string, Candidate> {
  const candidates = new Map<string, Candidate>();
  for (const [id, folder] of tree.folders) {
    const names = tree.place(id)?.names;
    if (names?.length !== 2) continue;
    // A Drive name may hold a `/`: such a path names no folder of ours.
    const path = names.join('/');
    if (!isPageFolderCandidate(path)) continue;
    candidates.set(id, {
      id,
      name: folder.name,
      series: names[0],
      path,
      modifiedTime: folder.modifiedTime
    });
  }
  return candidates;
}

/**
 * What is known of the pages inside each candidate, by its id: true and false as
 * seen, absent = nobody looked.
 */
export type PagesInside = Map<string, boolean>;

/** Notes the pages among `files`. An image that is no page (`._001.jpg`) says nothing. */
export function notePages(inside: PagesInside, tree: LibraryTree, files: Iterable<TreeFile>): void {
  for (const file of files) {
    if (!isImageName(file.name)) continue;
    const at = tree.inVolumeFolder(file);
    if (at && isPagePath(at.inside)) inside.set(at.id, true);
  }
}

export interface Recognised {
  /** Every page folder, two of one path included. */
  pageFolders: PageFolder[];
  /** What each candidate is, by id. */
  kinds: ReadonlyMap<string, FolderRecognition>;
  /** Candidates only a look inside can tell, and both of two page folders of one path. */
  unsure: Candidate[];
  /** Page folders by their images alone, without a `.mokuro` beside them. */
  byImages: Candidate[];
}

/**
 * Judges every candidate by its ID, never by its path: two folders can share one,
 * and one full folder with an archive in its twin would read as `nested`.
 *
 * `files` hold every file the app may see that is no image, whichever query listed
 * the account, so an archive inside is never in doubt. Images are told about by
 * `pagesInside` alone.
 */
export function recogniseFolders(
  candidates: ReadonlyMap<string, Candidate>,
  tree: LibraryTree,
  files: Iterable<TreeFile>,
  pagesInside: ReadonlyMap<string, boolean>
): Recognised {
  const kinds = new Map<string, FolderRecognition>();
  const found: Recognised = { pageFolders: [], kinds, unsure: [], byImages: [] };
  if (candidates.size === 0) return found;

  const inside = new Map<string, string[]>();
  const beside = new Map<string, string[]>();
  for (const file of files) {
    if (isImageName(file.name)) continue;
    const place = tree.place(file.parentId);
    if (place?.names.length === 1) push(beside, place.names[0], file.name);
    const at = tree.inVolumeFolder(file);
    if (at) push(inside, at.id, at.inside);
  }
  const names = new Map<string, VolumeNames>();
  const namesBeside = (series: string) => {
    const held = names.get(series) ?? volumeNamesOf(beside.get(series) ?? []);
    names.set(series, held);
    return held;
  };

  const byPath = new Map<string, Candidate[]>();
  for (const candidate of candidates.values()) {
    const { id, name, series, path, modifiedTime } = candidate;
    const around = evidenceBeside(name, namesBeside(series));
    const imageInside = pagesInside.get(id);
    const kind = recogniseFolder({
      ...evidenceInside(inside.get(id) ?? []),
      ...around,
      imageInside
    });
    kinds.set(id, kind);
    if (kind === 'look') found.unsure.push(candidate);
    if (kind === 'look' || kind === 'pages') push(byPath, path, candidate);
    if (kind !== 'pages') continue;
    if (!around.mokuroBeside) found.byImages.push(candidate);
    found.pageFolders.push({
      provider: 'google-drive',
      folderId: id,
      path,
      ...(modifiedTime ? { modifiedTime, stamp: modifiedTime } : {}),
      ...(imageInside === false ? { empty: true as const } : {})
    });
  }
  // One with pages wins over an empty twin, so somebody has to look.
  for (const twins of byPath.values()) {
    if (twins.length < 2) continue;
    for (const twin of twins) {
      if (kinds.get(twin.id) === 'pages' && pagesInside.get(twin.id) === undefined) {
        found.unsure.push(twin);
      }
    }
  }
  return found;
}

/** The folders in which a page of this candidate can lie, each with its path inside it. */
export function pageHoldersOf(candidate: string, tree: LibraryTree): Map<string, string> {
  const holders = new Map<string, string>([[candidate, '']]);
  for (const id of tree.folders.keys()) {
    const place = tree.place(id);
    if (!place || place.ids.length < 3 || place.ids[1] !== candidate) continue;
    const inside = place.names.slice(2).join('/');
    if (isPagePath(`${inside}/1.jpg`)) holders.set(id, inside);
  }
  return holders;
}

/**
 * The folders whose images a listing still wants once the page folders are left
 * out: covers beside archives and page folders, and whatever images folders of
 * archives hold. An image directly in `mokuro-reader` belongs to no series.
 */
export function coverFoldersOf(tree: LibraryTree, pages: PagePlacement): string[] {
  return [...tree.folders]
    .filter(([id, folder]) => {
      const place = tree.place(id);
      if (folder.name === READER_FOLDER || place?.names[0] === HISTORY_FOLDER) return false;
      return !place || place.ids.length < 2 || !pages.ids.has(place.ids[1]);
    })
    .map(([id]) => id);
}

function push<K, V>(groups: Map<K, V[]>, key: K, value: V): void {
  const held = groups.get(key);
  if (held) held.push(value);
  else groups.set(key, [value]);
}
