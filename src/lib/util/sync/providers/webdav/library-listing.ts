import type { FoundVerdict } from '#lib/catalog/page-folder-verdicts.js';
import { HISTORY_FOLDER } from '#lib/reading-history/paths.js';
import {
  candidateOf,
  evidenceBeside,
  isPageFolderCandidate,
  isPagePath,
  recogniseTree,
  volumeNamesOf,
  withoutPageImages
} from '../../page-folders';
import type { LibraryListing, PageFolder, WebDAVFileMetadata } from '../../provider-interface';
import { isSyncableFile } from '../../syncable-file';
import type { DavItem } from './listing-parser';

/** The library's folder below the server URL. */
export const MOKURO_FOLDER = '/mokuro-reader';

/** The path relative to the library. */
export function libraryPathOf(filename: string): string {
  return filename.replace(MOKURO_FOLDER + '/', '');
}

/**
 * The listing's record of a file, or null for one the app has no use for:
 * judged by the path relative to the library, since reading history is
 * recognised by its folders and not by its basename.
 */
export function listedFileOf(item: DavItem): WebDAVFileMetadata | null {
  const path = libraryPathOf(item.filename);
  if (item.type === 'directory' || !isSyncableFile(path)) return null;
  return {
    provider: 'webdav',
    fileId: item.filename, // Full WebDAV path as fileId
    path,
    modifiedTime: item.lastmod || new Date().toISOString(),
    size: item.size || 0,
    ...(typeof item.etag === 'string' && item.etag ? { etag: item.etag, revision: item.etag } : {})
  };
}

export function listedFilesOf(items: DavItem[]): WebDAVFileMetadata[] {
  return items.map(listedFileOf).filter((file) => file !== null);
}

/**
 * A collection's own ETag and date. Undefined where the server gives neither:
 * such a stamp could never move, so no verdict is kept under it.
 */
export function stampOf(folder: DavItem): string | undefined {
  return folder.etag || folder.lastmod ? `${folder.etag ?? ''}|${folder.lastmod ?? ''}` : undefined;
}

export function pageFolderOf(folder: DavItem, empty: boolean): PageFolder {
  const stamp = stampOf(folder);
  return {
    provider: 'webdav',
    folderId: folder.filename,
    path: libraryPathOf(folder.filename),
    ...(folder.lastmod ? { modifiedTime: folder.lastmod } : {}),
    ...(stamp ? { stamp } : {}),
    ...(empty ? { empty: true } : {})
  };
}

/** A listing, and what the choice of the next one's way needs ({@link nextListingMode}). */
export interface WalkedLibrary extends LibraryListing {
  files: WebDAVFileMetadata[];
  /** How many series folders there are. */
  series: number;
  /** Verdicts to store (`saveVerdicts`). */
  found: FoundVerdict[];
}

/**
 * The library out of the entries of one `Depth: infinity` answer. `insides`:
 * files whose entries were left out of `items`, which tell what a folder is.
 */
export function libraryOfTree(items: DavItem[], insides: string[] = []): WalkedLibrary {
  const folders = new Map<string, DavItem>();
  const files = [...insides];
  let series = 0;
  for (const item of items) {
    const path = libraryPathOf(item.filename);
    if (item.type !== 'directory') files.push(path);
    else if (isPageFolderCandidate(path)) folders.set(path, item);
    else if (!path.includes('/') && path !== HISTORY_FOLDER) series++;
  }
  // A server may list a folder's files without the folder itself.
  const folderAt = (path: string): DavItem =>
    folders.get(path) ?? {
      type: 'directory',
      filename: `${MOKURO_FOLDER}/${path}`,
      basename: path.split('/')[1],
      lastmod: null,
      size: 0
    };

  const verdicts = [...recogniseTree(files, folders.keys())];
  const pages = new Set(verdicts.filter(([, v]) => v === 'pages').map(([path]) => path));
  const nested = verdicts.filter(([, v]) => v === 'nested').map(([path]) => path);
  const withPages = new Set<string>();
  for (const path of files) {
    const folder = candidateOf(path);
    if (folder && isPagePath(path.slice(folder.length + 1))) withPages.add(folder);
  }
  return {
    files: withoutPageImages(listedFilesOf(items), pages),
    pageFolders: [...pages].map((path) => pageFolderOf(folderAt(path), !withPages.has(path))),
    series,
    // The one thing a walk folder by folder cannot see for itself: it takes a
    // folder with its `.mokuro` beside it for a page folder without a look.
    found: withMokuroBeside(nested, files).map((path) => ({
      path,
      stamp: stampOf(folderAt(path)),
      verdict: 'nested'
    }))
  };
}

function withMokuroBeside(folders: string[], files: string[]): string[] {
  if (folders.length === 0) return [];
  const direct = new Map<string, string[]>();
  for (const file of files) {
    const [series, name, ...deeper] = file.split('/');
    if (name === undefined || deeper.length > 0) continue;
    const names = direct.get(series);
    if (names) names.push(name);
    else direct.set(series, [name]);
  }
  return folders.filter((path) => {
    const [series, name] = path.split('/');
    return evidenceBeside(name, volumeNamesOf(direct.get(series) ?? [])).mokuroBeside;
  });
}

// ---------------------------------------------------------------------------
// One large request or many small ones
// ---------------------------------------------------------------------------

/** What a page folder is taken to add to a `Depth: infinity` answer. */
const PAGES_PER_FOLDER = 200;

/**
 * How many entries for pages a `Depth: infinity` answer may carry before asking
 * folder by folder is the better way. One small request costs about what 40
 * entries cost; the upper bound is the memory their text takes.
 */
export function pageEntryLimit(series: number): number {
  return Math.min(20_000, Math.max(6_000, 40 * series));
}

/** Remembered per server; absent = `deep`, and nothing known about the size. */
export interface ListingMode {
  mode: 'deep' | 'shallow';
  /** Series folders at the last listing. */
  series: number;
  /** Page folders when a `Depth: infinity` answer was too long: as many again will be, too. */
  tooMany?: number;
}

/**
 * How the next listing goes. Back to `deep` only at half the limit, so that a
 * library near it does not pay for a broken-off answer at every listing.
 */
export function nextListingMode(
  library: WalkedLibrary,
  previous: ListingMode | null,
  way: 'deep' | 'shallow' | 'broken-off'
): ListingMode | null {
  const { series } = library;
  const folders = library.pageFolders.length;
  if (way === 'deep') return folders > 0 ? { mode: 'deep', series } : null;
  const tooMany = way === 'broken-off' ? folders : previous?.tooMany;
  const fits =
    folders * PAGES_PER_FOLDER <= pageEntryLimit(series) / 2 &&
    (tooMany === undefined || folders < tooMany);
  if (fits) return folders > 0 ? { mode: 'deep', series } : null;
  return { mode: 'shallow', series, ...(tooMany === undefined ? {} : { tooMany }) };
}

const modeKey = (server: string) => `webdav_listing_mode:${server}`;

export function loadListingMode(server: string): ListingMode | null {
  try {
    const stored = JSON.parse(localStorage.getItem(modeKey(server)) ?? 'null');
    return stored?.mode === 'deep' || stored?.mode === 'shallow' ? stored : null;
  } catch {
    return null;
  }
}

export function saveListingMode(server: string, mode: ListingMode | null): void {
  if (mode) localStorage.setItem(modeKey(server), JSON.stringify(mode));
  else localStorage.removeItem(modeKey(server));
}
