/**
 * Which folders are volumes: the one recognition rule for PAGE FOLDERS, shared
 * by every provider (`docs/agents/streaming.md`). Pure: no provider, no
 * database. All paths are relative to `mokuro-reader`, with forward slashes.
 */
import { isArchiveExtension, isImageExtension } from '#lib/import/types.js';
import { HISTORY_FOLDER } from '#lib/reading-history/paths.js';
import type { PageFolderRow, PageFolderVerdict } from '#lib/types/index.js';
import { naturalSort } from '#lib/util/natural-sort.js';
import type { PageFile, PageFolder } from './provider-interface';
import { foldStem, isCbzFile, stripMokuroExtension } from './syncable-file';

/** How many folders deep inside the page folder an image still counts as a page. */
export const MAX_PAGE_DEPTH = 3;
/** Pages per volume; the rest of a (hostile) folder is left out. */
export const MAX_PAGES = 5000;

/**
 * Folders that systems and mokuro make, lower case. Local Folder's root is
 * whatever folder the user picked, so a drive's trash can stand where series do.
 */
const JUNK_FOLDERS = new Set([
  '_ocr',
  '__macosx',
  '@eadir',
  '#recycle',
  '@recycle',
  '.recycle',
  '$recycle.bin',
  'recycler',
  '.trash',
  '.trashes',
  '#snapshot',
  '.snapshot',
  '.snapshots',
  '@recently-snapshot',
  '.stversions',
  '.stfolder',
  '.sync',
  '.dropbox.cache',
  'lost+found',
  'system volume information'
]);

/** Known junk: never a series with volumes, never a volume, whatever is beside it. */
export function isJunkFolder(name: string): boolean {
  const lower = name.toLowerCase();
  // `.Trash-1000`: one per user on a removable drive.
  return JUNK_FOLDERS.has(lower) || /^\.trash-\d+$/.test(lower);
}

/** A leading dot or `@`: how systems hide things, but also how ".hack" is spelled. */
function isHiddenName(name: string): boolean {
  return name.startsWith('.') || name.startsWith('@');
}

/** A name that is never a page, or evidence of anything, inside a folder. */
export function isIgnoredName(name: string): boolean {
  return isHiddenName(name) || isJunkFolder(name);
}

/**
 * `<Series>/<Volume>` when that folder may be a page folder: a direct child of
 * a series folder, not under `history/`, neither of them known junk. A volume
 * called ".hack 01" passes here; `recogniseFolder` asks for its `.mokuro`.
 */
export function isPageFolderCandidate(folderPath: string): boolean {
  const segments = folderPath.split('/');
  if (segments.length !== 2 || segments.some((s) => ['', '.', '..'].includes(s))) return false;
  const [series, volume] = segments;
  // A SERIES may well be called ".hack" or "@Home": only known junk is out there.
  return series !== HISTORY_FOLDER && !isJunkFolder(series) && !isJunkFolder(volume);
}

/** The candidate a file lies in, or null (a file of a series, of the root, of `history/`). */
export function candidateOf(filePath: string): string | null {
  const segments = filePath.split('/');
  if (segments.length < 3) return null;
  const folder = `${segments[0]}/${segments[1]}`;
  return isPageFolderCandidate(folder) ? folder : null;
}

export function isImageName(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return dot > 0 && isImageExtension(name.slice(dot + 1));
}

/** Is this path INSIDE a page folder one of its pages? */
export function isPagePath(inside: string): boolean {
  const segments = inside.split('/');
  return (
    segments.length <= MAX_PAGE_DEPTH + 1 &&
    segments.every((s) => s !== '' && !isIgnoredName(s)) &&
    isImageName(segments[segments.length - 1])
  );
}

/**
 * The pages among a folder's files, in reading order: names used as listed and
 * never resolved, at most {@link MAX_PAGES}. A name held twice (Drive, MEGA)
 * is one page, the newer file.
 */
export function pagesOf(files: Iterable<PageFile>): PageFile[] {
  const byName = new Map<string, PageFile>();
  for (const file of files) {
    if (!isPagePath(file.name)) continue;
    const held = byName.get(file.name);
    byName.set(file.name, held ? newer(held, file, (f) => f.id) : file);
  }
  return [...byName.values()].sort((a, b) => naturalSort(a.name, b.name)).slice(0, MAX_PAGES);
}

/** What is known about one candidate. `undefined` = this provider has not looked. */
export interface FolderEvidence {
  /** The folder's own name. */
  name: string;
  /** A `.cbz` or a `.mokuro` inside it, at any depth. */
  archiveInside?: boolean;
  /**
   * A book of another format inside it (`.cbr`, `.zip`, `.pdf`, …), so its
   * images are covers. Weaker than a `.mokuro` beside the folder, which says
   * that mokuro read these pages: a stray `credits.pdf` hides no volume.
   */
  bookInside?: boolean;
  /** At least one page inside it. */
  imageInside?: boolean;
  /** A `<name>.mokuro[.gz]` beside it ({@link evidenceBeside}). */
  mokuroBeside: boolean;
  /** A `<name>.cbz` beside it ({@link evidenceBeside}). */
  archiveBeside?: boolean;
  /** The stored verdict that still holds ({@link storedVerdict}). */
  stored?: PageFolderVerdict;
}

/**
 * - `pages`: a page folder;
 * - `nested`: a folder of archives, listed as ever, inside included;
 * - `look`: ask the provider what is inside, then recognise it again;
 * - `hidden`: neither. NEVER stored: a server need not move a folder's date
 *   when a file is added, and the folder would stay hidden for good.
 */
export type FolderRecognition = PageFolderVerdict | 'look' | 'hidden';

export function recogniseFolder(evidence: FolderEvidence): FolderRecognition {
  const { name, archiveInside, bookInside, imageInside, stored } = evidence;
  const { mokuroBeside, archiveBeside } = evidence;
  if (isJunkFolder(name) || (isHiddenName(name) && !mokuroBeside)) return 'hidden';
  if (archiveInside) return 'nested';
  // Only where nobody looked: what a whole tree shows is newer than any row.
  if (archiveInside === undefined && stored === 'nested') return 'nested';
  // Beside an archive too, the `.mokuro` may be the archive's: then only a page
  // inside makes the folder a volume. Else an empty one is an upload just begun.
  if (mokuroBeside && (imageInside || !archiveBeside)) return 'pages';
  if (bookInside && !mokuroBeside) return 'nested';
  if (imageInside === false) return 'hidden';
  if (stored === 'pages') return 'pages';
  return archiveInside === undefined || imageInside === undefined ? 'look' : 'pages';
}

type InsideEvidence = Required<
  Pick<FolderEvidence, 'archiveInside' | 'bookInside' | 'imageInside'>
>;

/** The evidence a look (or a page listing) gives: `paths` are relative to the folder. */
export function evidenceInside(paths: Iterable<string>): InsideEvidence {
  const evidence = noEvidence();
  for (const path of paths) addEvidence(evidence, path);
  return evidence;
}

const noEvidence = (): InsideEvidence => ({
  archiveInside: false,
  bookInside: false,
  imageInside: false
});

function addEvidence(evidence: InsideEvidence, inside: string): void {
  const segments = inside.split('/');
  // `__MACOSX/._Vol 1.cbz` is junk about an archive, not an archive.
  if (segments.some(isIgnoredName)) return;
  const name = segments[segments.length - 1];
  if (isArchiveName(name)) evidence.archiveInside = true;
  else if (isBookName(name)) evidence.bookInside = true;
  else evidence.imageInside ||= isPagePath(inside);
}

/** What a listing shows of a folder of archives: a `.cbz`, a `.mokuro`. */
export function isArchiveName(name: string): boolean {
  return isCbzFile(name) || stripMokuroExtension(name) !== null;
}

const BOOK_EXTENSIONS = new Set(['pdf', 'epub']);

/** A book in a format the cloud listing does not know. */
export function isBookName(name: string): boolean {
  const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  return name.includes('.') && (isArchiveExtension(extension) || BOOK_EXTENSIONS.has(extension));
}

/** Folded stems of what lies directly in one series folder, by kind. */
export interface VolumeNames {
  readonly mokuro: Set<string>;
  readonly archives: Set<string>;
}

const noNames = (): VolumeNames => ({ mokuro: new Set(), archives: new Set() });

function addName(names: VolumeNames, basename: string): void {
  const stripped = stripMokuroExtension(basename);
  if (stripped) names.mokuro.add(foldStem(stripped.base));
  else if (isCbzFile(basename)) names.archives.add(foldStem(basename.slice(0, -4)));
}

export function volumeNamesOf(basenames: Iterable<string>): VolumeNames {
  const names = noNames();
  for (const basename of basenames) addName(names, basename);
  return names;
}

/** The evidence beside the folder called `name`, from the names in its series folder. */
export function evidenceBeside(
  name: string,
  beside: VolumeNames
): Required<Pick<FolderEvidence, 'name' | 'mokuroBeside' | 'archiveBeside'>> {
  const stem = foldStem(name);
  return {
    name,
    mokuroBeside: beside.mokuro.has(stem),
    archiveBeside: beside.archives.has(stem)
  };
}

/**
 * Does a direct subfolder of a series belong in `SeriesListing.otherFolders`:
 * would deleting the series folder whole take a file nobody was told about?
 * `inside`: its files, relative to it; undefined = this provider did not look.
 * Known junk and folders seen to be empty do not count, so that they do not cost
 * a library without page folders its one-request series delete. A name that only
 * looks hidden does: ".hack 02" without its `.mokuro` may be a scan.
 */
export function isOtherFolder(
  name: string,
  inside: Iterable<string> | undefined,
  recognised: FolderRecognition
): boolean {
  if (isJunkFolder(name) || recognised === 'pages') return false;
  if (inside === undefined) return recognised !== 'nested';
  const files = [...inside]
    .map((path) => path.split('/'))
    .filter((segments) => !segments.slice(0, -1).some(isJunkFolder))
    .map((segments) => segments[segments.length - 1])
    .filter((file) => !isSystemFile(file));
  return files.length > 0 && !files.some(isArchiveName);
}

/** `.DS_Store`, and the `._001.jpg` a Mac leaves beside `001.jpg`; not a page called `.001.jpg`. */
function isSystemFile(name: string): boolean {
  return name.startsWith('._') || (isHiddenName(name) && !isImageName(name.slice(1)));
}

/**
 * The stored verdict to use for a folder as listed now: none once its stamp
 * moved, and none when the user asked to look again.
 */
export function storedVerdict(
  row: Pick<PageFolderRow, 'stamp' | 'verdict'> | undefined,
  stamp: string | undefined,
  lookAgain = false
): PageFolderVerdict | undefined {
  return row && !lookAgain && row.stamp === stamp ? row.verdict : undefined;
}

/**
 * Every candidate of a WHOLE tree, for a provider that holds one (MEGA, WebDAV
 * in deep mode): no `look`, and a folder missing from the result is `hidden`.
 * `folderPaths` (every folder of the tree, or just the candidates) matters for
 * an empty folder with a `.mokuro` beside it: an upload that has just begun,
 * which a provider that does not look inside shows too.
 *
 * Paths must name ONE folder each. Where two folders can share a path (MEGA,
 * Google Drive) this would mix their contents: there, judge each folder by its
 * id, `recogniseFolder({ ...evidenceInside(…), ...evidenceBeside(…) })`.
 */
export function recogniseTree(
  filePaths: Iterable<string>,
  folderPaths: Iterable<string>
): Map<string, PageFolderVerdict> {
  const inside = new Map<string, InsideEvidence>();
  for (const folder of folderPaths) {
    if (isPageFolderCandidate(folder)) inside.set(folder, noEvidence());
  }
  const beside = new Map<string, VolumeNames>();
  for (const path of filePaths) {
    const segments = path.split('/');
    if (segments.length === 2) {
      const names = beside.get(segments[0]) ?? noNames();
      addName(names, segments[1]);
      beside.set(segments[0], names);
      continue;
    }
    const folder = candidateOf(path);
    if (!folder) continue;
    const held = inside.get(folder) ?? noEvidence();
    addEvidence(held, path.slice(folder.length + 1));
    inside.set(folder, held);
  }
  const verdicts = new Map<string, PageFolderVerdict>();
  for (const [folder, evidence] of inside) {
    const [series, name] = folder.split('/');
    const verdict = recogniseFolder({
      ...evidence,
      ...evidenceBeside(name, beside.get(series) ?? noNames())
    });
    if (verdict === 'pages' || verdict === 'nested') verdicts.set(folder, verdict);
  }
  return verdicts;
}

/**
 * A listing without the images that lie inside a page folder. Everything else
 * stays: images of `nested` folders, loose images of a series folder. By path:
 * where two folders can share one (MEGA, Google Drive), drop by folder id.
 */
export function withoutPageImages<T extends { path: string }>(
  files: T[],
  pageFolderPaths: ReadonlySet<string>
): T[] {
  if (pageFolderPaths.size === 0) return files;
  return files.filter((file) => {
    const segments = file.path.split('/');
    return !(
      segments.length > 2 &&
      pageFolderPaths.has(`${segments[0]}/${segments[1]}`) &&
      isImageName(segments[segments.length - 1])
    );
  });
}

// ---------------------------------------------------------------------------
// The page folders of a listing, grouped by series folder like its files.
// ---------------------------------------------------------------------------

export type PageFolderMap = ReadonlyMap<string, PageFolder[]>;

/**
 * One entry per path. Drive and MEGA can hold two folders of one path: one
 * with pages before an empty one, then the newest `modifiedTime`, then the
 * smaller id. So hand in every page folder, twins included.
 */
export function groupPageFolders(folders: Iterable<PageFolder>): Map<string, PageFolder[]> {
  const byPath = new Map<string, PageFolder>();
  for (const folder of folders) {
    const held = byPath.get(folder.path);
    byPath.set(folder.path, held ? preferred(held, folder) : folder);
  }
  const bySeries = new Map<string, PageFolder[]>();
  for (const folder of byPath.values()) {
    const series = seriesOf(folder.path);
    const group = bySeries.get(series);
    if (group) group.push(folder);
    else bySeries.set(series, [folder]);
  }
  return bySeries;
}

export function findPageFolder(map: PageFolderMap, path: string): PageFolder | null {
  return map.get(seriesOf(path))?.find((folder) => folder.path === path) ?? null;
}

/** `map` with `folder` in it: over an older record of the same folder, else by the rule above. */
export function addPageFolder(map: PageFolderMap, folder: PageFolder): PageFolderMap {
  const held = findPageFolder(map, folder.path);
  const kept = held && held.folderId !== folder.folderId ? preferred(held, folder) : folder;
  if (held && sameFolder(held, kept)) return map;
  const series = seriesOf(folder.path);
  const group = map.get(series) ?? [];
  return new Map(map).set(
    series,
    held ? group.map((f) => (f === held ? kept : f)) : [...group, kept]
  );
}

/** `map` without the folder of this path; the same map when it holds none. */
export function removePageFolder(map: PageFolderMap, path: string): PageFolderMap {
  if (!findPageFolder(map, path)) return map;
  const next = new Map(map);
  const series = seriesOf(path);
  const group = next.get(series)!.filter((folder) => folder.path !== path);
  if (group.length > 0) next.set(series, group);
  else next.delete(series);
  return next;
}

/** Do two groupings say the same of every folder? Order does not count. */
export function samePageFolders(a: PageFolderMap, b: PageFolderMap): boolean {
  if (a === b) return true;
  const left = [...a.values()].flat();
  const right = new Map([...b.values()].flat().map((folder) => [folder.path, folder]));
  return (
    left.length === right.size &&
    left.every((folder) => {
      const other = right.get(folder.path);
      return !!other && sameFolder(folder, other);
    })
  );
}

function sameFolder(a: PageFolder, b: PageFolder): boolean {
  return (
    a.folderId === b.folderId &&
    a.parentId === b.parentId &&
    a.modifiedTime === b.modifiedTime &&
    a.stamp === b.stamp &&
    !!a.empty === !!b.empty
  );
}

/** Which of two folders of one path is the volume. */
function preferred(a: PageFolder, b: PageFolder): PageFolder {
  if (!!a.empty !== !!b.empty) return a.empty ? b : a;
  return newer(a, b, (folder) => folder.folderId);
}

function seriesOf(path: string): string {
  return path.split('/')[0];
}

/** The newer of two things of one name; a missing date is the oldest; then the smaller id. */
function newer<T extends { modifiedTime?: string }>(a: T, b: T, idOf: (item: T) => string): T {
  const age = (Date.parse(a.modifiedTime ?? '') || 0) - (Date.parse(b.modifiedTime ?? '') || 0);
  if (age !== 0) return age > 0 ? a : b;
  return idOf(a) <= idOf(b) ? a : b;
}
