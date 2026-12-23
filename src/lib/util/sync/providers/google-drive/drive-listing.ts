/**
 * The queries behind a listing of Google Drive, and what they cost.
 *
 * A library without page folders is listed with ONE query for everything the
 * account holds. With page folders that would bring every page image (200 per
 * volume), so everything BUT images is listed first, then only the images of
 * folders that hold covers.
 */
import type { FoundVerdict } from '#lib/catalog/page-folder-verdicts.js';
import { otherFoldersOf } from '../../core/page-request';
import {
  evidenceInside,
  isImageName,
  isJunkFolder,
  isPagePath,
  storedVerdict
} from '../../page-folders';
import type { DriveFileMetadata, PageFolder, SeriesListing } from '../../provider-interface';
import { isDirectlyInFolder, isSyncableFile } from '../../syncable-file';
import { driveApiClient, escapeNameForDriveQuery, type ListFilesOptions } from './api-client';
import type { DriveFile } from './constants';
import {
  candidatesOf,
  coverFoldersOf,
  driveEntry,
  driveFolderOf,
  FOLDER_MIME,
  isPageImage,
  isUnlistedBook,
  LibraryTree,
  notePages,
  pageHoldersOf,
  placeFile,
  idsOf,
  READER_FOLDER,
  recogniseFolders,
  treeFileOf,
  type BookMap,
  type Candidate,
  type DriveFolder,
  type FolderMap,
  type PageFolderIds,
  type PagesInside,
  type Recognised,
  type TreeFile
} from './drive-tree';

const OWNED = `'me' in owners and trashed=false`;
const IS_IMAGE = ` and mimeType contains 'image/'`;
const NO_IMAGE = ` and not mimeType contains 'image/'`;
const ENTRY_FIELDS = 'files(id,name,mimeType,modifiedTime,size,parents,description,createdTime)';

/** Folders named in one `… in parents or …` query; halved when Drive finds that too complex. */
const PARENTS_PER_QUERY = 40;
/** Queries of one listing that run at once. */
const PARALLEL = 4;
/**
 * This many more images than other entries, with more to come: the walk has met
 * page folders. An archive has one cover, and a `.mokuro` besides, so without
 * page folders only a long run of covers uploaded after all else comes near it;
 * that costs a few requests once (`knownCovers`) and changes nothing in the listing.
 */
const IMAGE_FLOOD = 500;
/** What one page folder adds to a query for all images, and what one request brings. */
const PAGES_PER_VOLUME = 200;
const ENTRIES_PER_REQUEST = 1000;
/** Images one look asks for: one page among them settles it. */
const LOOK_SIZE = 20;
/** Walk bound below a series folder. */
const MAX_LEVELS = 8;

export type DriveSeriesListing = SeriesListing & {
  /**
   * By their whole paths. What lies in a folder of the series' name elsewhere is among
   * them only while the series has no page folder: it stands beside none.
   */
  files: DriveFileMetadata[];
  /** What the cache has under the series' name ({@link placeFile}), wherever it lies. */
  filed: DriveFileMetadata[];
};

/** The folders a series was listed in: what the cache holds of them. */
export interface HeldFolders {
  /** Those with a file of the series directly in them. */
  ids: ReadonlySet<string>;
  /** Those of them that held an archive. */
  withArchives: ReadonlySet<string>;
  /** Every folder as it was listed. */
  folders: FolderMap;
}

export interface DriveListingOptions {
  /** The account is known to hold page folders: do not begin with a query for everything. */
  expectPageFolders: boolean;
  /** Images of the account that an earlier listing took for pages, and that were none. */
  knownCovers?: number;
  lookAgain: boolean;
  /** Chooses the write root among the listed ones; its id names the account's verdicts. */
  pickReader(readers: DriveFile[], listedIds: ReadonlySet<string>): Promise<string | null>;
  /** False once the account went away: nothing more is asked for. */
  alive(): boolean;
}

export interface DriveListing {
  /** Every entry the listing brought, folders included. Pages may be among them. */
  items: DriveFile[];
  tree: LibraryTree;
  readerFolders: DriveFile[];
  readerFolderId: string | null;
  /** Every page folder, two of one path included. */
  pageFolders: PageFolder[];
  pages: PageFolderIds;
  pagesInside: PagesInside;
  books: BookMap;
  /** Requests this listing took. */
  requests: number;
  /** The walk ran into a mass of images, and they were covers: how many ({@link DriveListingOptions.knownCovers}). */
  floodOfCovers?: number;
  /** What the images inside told, to be stored. */
  verdicts: FoundVerdict[];
}

/** {@link Recognised}, with every candidate settled. */
export interface Settled extends Recognised {
  pages: PageFolderIds;
  /** What the images inside told, to be stored ({@link saveFound}). */
  verdicts: FoundVerdict[];
}

export interface SettleOptions {
  /** Names the account's stored verdicts. */
  readerFolderId: string | null;
  /** Ignore what an earlier look stored. */
  lookAgain?: boolean;
  /**
   * The feed: look only while the library is known to hold a page folder, so that
   * a new folder costs a library of archives nothing. Pages that arrive tell by
   * themselves; only a folder restored whole waits for the next listing.
   */
  onlyAmongPages?: boolean;
  /** False once the answer is not wanted any more: nothing more is asked for. */
  alive?: () => boolean;
}

const statusOf = (error: unknown) => (error as { status?: unknown } | null)?.status;
const isRefusedQuery = (error: unknown) => statusOf(error) === 400;

/** One folder as it is now; null when this app can see none of that id, or not in use. */
export async function lookUpFolder(id: string): Promise<DriveFolder | null> {
  try {
    const meta = (await driveApiClient.getFileMetadata(
      id,
      'id,name,mimeType,parents,trashed,ownedByMe,modifiedTime'
    )) as DriveFile | undefined;
    if (!meta || meta.mimeType !== FOLDER_MIME || meta.trashed || meta.ownedByMe === false) {
      return null;
    }
    return driveFolderOf(meta);
  } catch (error) {
    // Drive's answer for a folder this app cannot see (`drive.file`): not
    // in the whole-account listing either.
    if (statusOf(error) === 404) return null;
    throw error;
  }
}

/**
 * What became of the folder of a series that is held by its id. An id outlives every
 * rename and move, so it is `there` only while the folder, and each one above it up
 * to the library, has the name and the parent it was listed with.
 */
async function whereIsFolder(
  id: string,
  series: string,
  known: FolderMap,
  readerIds: ReadonlySet<string>
): Promise<'there' | 'moved' | 'gone'> {
  const way = [id];
  for (
    let up = known.get(id)?.parent;
    up && known.has(up) && !readerIds.has(up) && !way.includes(up);
    up = known.get(up)?.parent
  ) {
    way.push(up);
  }
  const [folder, ...above] = await Promise.all(way.map(lookUpFolder));
  if (!folder) return 'gone';
  const same = (now: DriveFolder | null, at: string, name = known.get(at)?.name) =>
    known.has(at) && now?.name === name && now?.parent === known.get(at)?.parent;
  const there = same(folder, id, series) && above.every((now, i) => same(now, way[i + 1]));
  return there ? 'there' : 'moved';
}

/**
 * Do volumes lie deeper in the series than its own folder? Each has its card by the
 * name of the folder it lies in: they are other series'. (`paths`: of the library.)
 */
function holdsOthers(series: string, paths: Iterable<string>): boolean {
  return [...paths].some((path) => {
    const below = path
      .slice(series.length + 1)
      .split('/')
      .slice(0, -1);
    return below.length > 0 && !below.some(isJunkFolder) && isSyncableFile(path);
  });
}

/** Runs `work` over `items`, a few at once; the first failure ends it. */
async function inParallel<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  const waiting = [...items];
  const worker = async () => {
    for (let item = waiting.shift(); item !== undefined; item = waiting.shift()) {
      try {
        await work(item);
      } catch (error) {
        waiting.length = 0;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker));
}

/**
 * Answers for the `unsure` from what an earlier look stored for this account,
 * into `pagesInside`. Returns the ids it answered for.
 */
async function recall(
  unsure: Candidate[],
  pagesInside: PagesInside,
  readerFolderId: string | null
): Promise<Set<string>> {
  const [{ loadVerdicts }, { driveStreamScope }] = await Promise.all([
    import('#lib/catalog/page-folder-verdicts.js'),
    import('#lib/catalog/stream-scope.js')
  ]);
  const stored = await loadVerdicts(driveStreamScope(readerFolderId));
  const known = new Set<string>();
  for (const { id, path, modifiedTime } of unsure) {
    if (!modifiedTime || storedVerdict(stored.get(path), modifiedTime) !== 'pages') continue;
    pagesInside.set(id, true);
    known.add(id);
  }
  return known;
}

/** Never rejects; a lost verdict costs one look. */
export async function saveFound(
  readerFolderId: string | null,
  verdicts: FoundVerdict[]
): Promise<void> {
  if (verdicts.length === 0) return;
  const [{ saveVerdicts }, { driveStreamScope }] = await Promise.all([
    import('#lib/catalog/page-folder-verdicts.js'),
    import('#lib/catalog/stream-scope.js')
  ]);
  await saveVerdicts(driveStreamScope(readerFolderId), verdicts);
}

/** Counts the requests of one listing. */
interface Bill {
  requests: number;
}

export class DriveLister {
  /**
   * Drive would not tell images apart by their MIME type (HTTP 400): until the
   * next login everything is listed, and pages are left out here.
   */
  private imageQueryRefused = false;
  private parentsPerQuery = PARENTS_PER_QUERY;

  /** Another login: ask Drive again. */
  reset(): void {
    this.imageQueryRefused = false;
    this.parentsPerQuery = PARENTS_PER_QUERY;
  }

  /** The whole account; null when it went away meanwhile. Rejects when any request failed. */
  async list(options: DriveListingOptions): Promise<DriveListing | null> {
    const bill: Bill = { requests: 0 };
    let flooded = false;
    if (!options.expectPageFolders || this.imageQueryRefused) {
      const items = await this.query(OWNED, ENTRY_FIELDS, bill, {
        afterPage: (read, more) =>
          (flooded = more && !this.imageQueryRefused && isFlood(read, options.knownCovers))
      });
      if (!flooded) return this.judge(items, true, options, bill);
      if (!options.alive()) return null;
    }
    try {
      const items = await this.query(OWNED + NO_IMAGE, ENTRY_FIELDS, bill);
      const listing = await this.judge(items, false, options, bill);
      if (flooded && listing?.pageFolders.length === 0) {
        listing.floodOfCovers = listing.items.filter((item) => isImageName(item.name)).length;
      }
      return listing;
    } catch (error) {
      if (!isRefusedQuery(error)) throw error;
      this.refuseImageQuery(error);
      const items = await this.query(OWNED, ENTRY_FIELDS, bill);
      return this.judge(items, true, options, bill);
    }
  }

  /** `items` hold every image of the account (`complete`), or none but the mislabelled. */
  private async judge(
    items: DriveFile[],
    complete: boolean,
    options: DriveListingOptions,
    bill: Bill
  ): Promise<DriveListing | null> {
    if (!options.alive()) return null;
    const folders: FolderMap = new Map();
    const books: BookMap = new Map();
    const readerFolders: DriveFile[] = [];
    for (const item of items) {
      if (item.mimeType === FOLDER_MIME) {
        folders.set(item.id, driveFolderOf(item));
        if (item.name === READER_FOLDER) readerFolders.push(item);
      } else if (isUnlistedBook(item)) books.set(item.id, treeFileOf(item));
    }
    const tree = new LibraryTree(folders);
    const readerFolderId = await options.pickReader(
      readerFolders,
      new Set(items.map((item) => item.id))
    );

    const candidates = candidatesOf(tree);
    const files = items.filter((item) => item.mimeType !== FOLDER_MIME).map(treeFileOf);
    const pagesInside: PagesInside = new Map();
    if (complete) for (const id of candidates.keys()) pagesInside.set(id, false);
    notePages(pagesInside, tree, files);

    const settled = await this.settle(
      candidates,
      tree,
      files,
      pagesInside,
      { readerFolderId, lookAgain: options.lookAgain, alive: options.alive },
      bill
    );
    if (!settled) return null;
    const { pageFolders, pages, verdicts } = settled;
    const listing: DriveListing = {
      items,
      tree,
      readerFolders,
      readerFolderId,
      pageFolders,
      pages,
      pagesInside,
      books,
      requests: 0,
      verdicts
    };
    if (!complete) {
      const held = new Set(items.map((item) => item.id));
      const covers = await this.covers(tree, pages, bill);
      listing.items = [...items, ...covers.filter((item) => !held.has(item.id))];
      if (!options.alive()) return null;
    }
    listing.requests = bill.requests;
    return listing;
  }

  /**
   * Recognises the candidates. Where only the pages inside can tell, the answer
   * comes from what an earlier look stored, else from a look, and goes into
   * `pagesInside`. Null when it was not wanted any more.
   */
  async settle(
    candidates: ReadonlyMap<string, Candidate>,
    tree: LibraryTree,
    files: TreeFile[],
    pagesInside: PagesInside,
    { readerFolderId, lookAgain = false, onlyAmongPages, alive = () => true }: SettleOptions,
    bill: Bill = { requests: 0 }
  ): Promise<Settled | null> {
    let found = recogniseFolders(candidates, tree, files, pagesInside);
    let known: ReadonlySet<string> = new Set();
    const looks = !onlyAmongPages || found.pageFolders.length > 0;
    if (found.unsure.length > 0 && looks) {
      if (!alive()) return null;
      if (!lookAgain) known = await recall(found.unsure, pagesInside, readerFolderId);
      const open = found.unsure.filter(({ id }) => pagesInside.get(id) === undefined);
      await inParallel(open, async ({ id }) => {
        if (alive()) pagesInside.set(id, await this.holdsPage(pageHoldersOf(id, tree), bill));
      });
      if (!alive()) return null;
      found = recogniseFolders(candidates, tree, files, pagesInside);
    }
    return {
      ...found,
      pages: idsOf(found.pageFolders),
      verdicts: found.byImages.flatMap(({ id, path, modifiedTime }) =>
        modifiedTime && pagesInside.get(id) && !known.has(id)
          ? [{ path, stamp: modifiedTime, verdict: 'pages' as const }]
          : []
      )
    };
  }

  private async holdsPage(holders: Map<string, string>, bill: Bill): Promise<boolean> {
    const isPage = (file: DriveFile) => {
      const inside = holders.get(file.parents?.[0] ?? '');
      return inside !== undefined && isPagePath(inside ? `${inside}/${file.name}` : file.name);
    };
    const ids = [...holders.keys()];
    // The folder itself before its subfolders: nearly every volume ends there.
    for (const batch of [ids.slice(0, 1), ids.slice(1)]) {
      const images = await this.childrenOf(batch, 'images', 'files(name,parents)', bill, {
        pageSize: LOOK_SIZE,
        afterPage: (read) => read.some(isPage)
      });
      if (images.some(isPage)) return true;
    }
    return false;
  }

  /**
   * The images outside page folders, by whichever query costs less: one for all
   * images, given up once naming the folders would have been cheaper, or batches
   * of folders.
   */
  private async covers(tree: LibraryTree, pages: PageFolderIds, bill: Bill): Promise<DriveFile[]> {
    const holders = coverFoldersOf(tree, pages);
    const batches = Math.ceil(holders.length / this.parentsPerQuery);
    const volumes = pages.size;
    if (volumes * PAGES_PER_VOLUME <= batches * ENTRIES_PER_REQUEST) {
      let requests = 0;
      let stopped = false;
      const images = await this.query(OWNED + IS_IMAGE, ENTRY_FIELDS, bill, {
        afterPage: (_read, more) => (stopped = more && volumes > 0 && ++requests >= batches)
      });
      if (!stopped) return images;
    }
    return this.childrenOf(holders, 'images', ENTRY_FIELDS, bill);
  }

  /**
   * One series folder, afresh: everything directly in it, and what its subfolders
   * hold except the pages of page folders. `held`: where the cache has the series,
   * which can be anywhere (`Group/Series`, see `placeFile`).
   */
  async listSeries(
    series: string,
    readerIds: string[],
    readerFolderId: string | null,
    held: HeldFolders = { ids: new Set(), withArchives: new Set(), folders: new Map() }
  ): Promise<DriveSeriesListing> {
    if (series === READER_FOLDER) return this.listLoose(readerIds, held);
    const bill: Bill = { requests: 0 };
    const folders: FolderMap = new Map(readerIds.map((id) => [id, { name: READER_FOLDER }]));
    const named = ` and name='${escapeNameForDriveQuery(series)}' and mimeType='${FOLDER_MIME}'`;
    const own = (await this.inParents(readerIds, named, ENTRY_FIELDS, bill)).filter(
      (folder) => folder.name === series
    );
    for (const folder of own) folders.set(folder.id, driveFolderOf(folder));
    const elsewhere = await this.listElsewhere(
      series,
      [...held.ids].filter((id) => !folders.has(id)),
      held,
      new Set(readerIds),
      bill
    );

    // Below the series folder an image may be a page: those are asked for by folder.
    const ownIds = own.map((folder) => folder.id);
    const { files, whole } = await this.walk(ownIds, folders, 'other', bill);

    const tree = new LibraryTree(folders);
    const candidates = candidatesOf(tree);
    const pagesInside: PagesInside = new Map();
    const treeFiles = files.map(treeFileOf);
    notePages(pagesInside, tree, treeFiles);
    const found = (await this.settle(candidates, tree, treeFiles, pagesInside, {
      readerFolderId
    }))!;

    // A folder that is no page folder is told whole, its images too: whoever
    // asks may be about to delete the series.
    const { pages } = found;
    const others = coverFoldersOf(tree, pages).filter((id) => tree.place(id)!.ids.length > 1);
    const seen = new Set(files.map((file) => file.id));
    for (const image of await this.childrenOf(others, 'images', ENTRY_FIELDS, bill)) {
      if (image.mimeType !== FOLDER_MIME && !seen.has(image.id)) files.push(image);
    }

    const paths = new Map<DriveFile, string>();
    for (const file of files) {
      const place = tree.place(file.parents?.[0]);
      if (!place || isPageImage(treeFileOf(file), tree, pages)) continue;
      paths.set(file, [...place.names, file.name].join('/'));
    }
    const kinds = new Map([...candidates.values()].map((c) => [c.path, found.kinds.get(c.id)]));
    for (const folder of found.pageFolders) kinds.set(folder.path, 'pages');
    const listed = [...paths]
      .filter(([, path]) => isSyncableFile(path))
      .map(([file, path]) => driveEntry(file, path));
    const apart = found.pageFolders.length > 0;
    const shared = elsewhere.shared || !whole || holdsOthers(series, paths.values());
    const filed = new Map(elsewhere.files.map((entry) => [entry.fileId, entry]));
    for (const file of files) {
      const placed = placeFile(file, tree, pages);
      if (placed?.key === series) filed.set(placed.entry.fileId, placed.entry);
    }
    // A folder of this name that was not there before: what is in it nobody was shown.
    const direct = [...listed, ...elsewhere.files].filter((f) =>
      isDirectlyInFolder(f.path, series)
    );
    const unseen = held.ids.size > 0 && direct.some((f) => !held.ids.has(f.parentId!));
    return {
      files: apart ? listed : [...listed, ...elsewhere.files],
      pageFolders: found.pageFolders,
      otherFolders: [
        ...otherFoldersOf(series, paths.values(), (path) => kinds.get(path)),
        ...elsewhere.otherFolders
      ],
      filed: [...filed.values()],
      ...(shared ? { shared } : {}),
      ...(elsewhere.moved || unseen ? { moved: true as const } : {})
    };
  }

  /**
   * The volumes that lie in the library's own folder: the card has its name, as every
   * card has that of the folder its files lie in.
   */
  private async listLoose(readerIds: string[], held: HeldFolders): Promise<DriveSeriesListing> {
    const tree = new LibraryTree(new Map(readerIds.map((id) => [id, { name: READER_FOLDER }])));
    const files = (await this.listRoot(readerIds)).flatMap((file) => {
      const placed = placeFile(file, tree);
      return placed?.key === READER_FOLDER ? [placed.entry] : [];
    });
    const readers = new Set(readerIds);
    const moved =
      [...held.ids].some((id) => !readers.has(id)) ||
      (held.ids.size > 0 && files.some((file) => !held.ids.has(file.parentId!)));
    return {
      files,
      filed: files,
      pageFolders: [],
      otherFolders: [],
      shared: true,
      ...(moved ? { moved } : {})
    };
  }

  /**
   * The series' folders of `ids`, which do not lie at the library's top. `moved`:
   * one of them is the series no longer, and has become something else.
   */
  private async listElsewhere(
    series: string,
    ids: string[],
    held: HeldFolders,
    readerIds: ReadonlySet<string>,
    bill: Bill
  ) {
    const found = {
      files: [] as DriveFileMetadata[],
      otherFolders: [] as string[],
      moved: false,
      shared: false
    };
    await inParallel(ids, async (id) => {
      const now = await whereIsFolder(id, series, held.folders, readerIds);
      if (now !== 'there') {
        found.moved ||= now === 'moved';
        return;
      }
      const folders: FolderMap = new Map([
        [READER_FOLDER, { name: READER_FOLDER }],
        [id, { name: series, parent: READER_FOLDER }]
      ]);
      const { files, whole } = await this.walk([id], folders, 'all', bill);
      const tree = new LibraryTree(folders);
      const pathOf = (file: DriveFile) =>
        [...tree.place(file.parents?.[0])!.names, file.name].join('/');
      const inside = evidenceInside(files.map((file) => pathOf(file).slice(series.length + 1)));
      // Images without an archive are none of the series' here, but somebody's pictures or
      // scans. Where its archives were, it has been replaced.
      if (inside.imageInside && !inside.archiveInside) {
        found.moved ||= held.withArchives.has(id);
        return;
      }
      found.shared ||= !whole || holdsOthers(series, files.map(pathOf));
      for (const file of files) {
        if (file.parents?.[0] !== id || !isSyncableFile(pathOf(file))) continue;
        found.files.push(driveEntry(file, pathOf(file)));
      }
      found.otherFolders.push(...otherFoldersOf(series, files.map(pathOf), () => undefined));
    });
    return found;
  }

  /**
   * Every file below the folders `level`, and every folder there into `folders`. Not
   * `whole` when something below was not looked into: a `mokuro-reader`, which is a
   * library of its own wherever it lies, or what is deeper than any library goes.
   */
  private async walk(
    level: string[],
    folders: FolderMap,
    below: 'all' | 'other',
    bill: Bill
  ): Promise<{ files: DriveFile[]; whole: boolean }> {
    const files: DriveFile[] = [];
    let whole = true;
    for (let depth = 0; level.length > 0 && depth < MAX_LEVELS; depth++) {
      const items = await this.childrenOf(level, depth === 0 ? 'all' : below, ENTRY_FIELDS, bill);
      level = [];
      for (const item of items) {
        if (item.mimeType !== FOLDER_MIME) files.push(item);
        else if (item.name === READER_FOLDER) whole = false;
        else if (!folders.has(item.id)) {
          folders.set(item.id, driveFolderOf(item));
          level.push(item.id);
        }
      }
    }
    return { files, whole: whole && level.length === 0 };
  }

  /** Everything directly in the reader folders. */
  async listRoot(readerIds: string[]): Promise<DriveFile[]> {
    return this.childrenOf(readerIds, 'all', ENTRY_FIELDS, { requests: 0 });
  }

  private refuseImageQuery(error: unknown): void {
    console.warn('[DriveCache] Drive refused a query by image type; listing everything:', error);
    this.imageQueryRefused = true;
    // Not the number of folders was too much, but the type.
    this.parentsPerQuery = PARENTS_PER_QUERY;
  }

  /**
   * The children of these folders. `images` and `other` may bring the other kind
   * too, once Drive has refused to tell them apart: callers go by the name.
   */
  private async childrenOf(
    ids: string[],
    which: 'all' | 'images' | 'other',
    fields: string,
    bill: Bill,
    options?: ListFilesOptions
  ): Promise<DriveFile[]> {
    if (which !== 'all' && !this.imageQueryRefused) {
      try {
        const kind = which === 'images' ? IS_IMAGE : NO_IMAGE;
        return await this.inParents(ids, kind, fields, bill, options);
      } catch (error) {
        if (!isRefusedQuery(error)) throw error;
        this.refuseImageQuery(error);
      }
    }
    return this.inParents(ids, '', fields, bill, options);
  }

  private async inParents(
    ids: string[],
    clause: string,
    fields: string,
    bill: Bill,
    options?: ListFilesOptions
  ): Promise<DriveFile[]> {
    const waiting = [...ids];
    const found: DriveFile[] = [];
    const worker = async () => {
      while (waiting.length > 0) {
        const batch = waiting.splice(0, this.parentsPerQuery);
        const parents = batch.map((id) => `'${id}' in parents`).join(' or ');
        try {
          const query = `${OWNED}${clause} and (${parents})`;
          found.push(...(await this.query(query, fields, bill, options)));
        } catch (error) {
          if (!isRefusedQuery(error) || batch.length === 1) {
            waiting.length = 0;
            throw error;
          }
          // Too many folders for one query: fewer, for the rest of the session.
          this.parentsPerQuery = Math.min(this.parentsPerQuery, Math.ceil(batch.length / 2));
          waiting.unshift(...batch);
        }
      }
    };
    const workers = Math.min(PARALLEL, Math.ceil(ids.length / this.parentsPerQuery));
    await Promise.all(Array.from({ length: workers }, worker));
    return found;
  }

  private async query(
    query: string,
    fields: string,
    bill: Bill,
    options: ListFilesOptions = {}
  ): Promise<DriveFile[]> {
    let requests = 0;
    try {
      return await driveApiClient.listFiles(query, fields, {
        ...options,
        afterPage: (read, more) => {
          requests += 1;
          return options.afterPage?.(read, more) ?? false;
        }
      });
    } finally {
      bill.requests += Math.max(1, requests);
    }
  }
}

function isFlood(read: DriveFile[], knownCovers = 0): boolean {
  const images = read.filter((file) => isImageName(file.name)).length;
  return images - Math.max(read.length - images, knownCovers) >= IMAGE_FLOOD;
}
