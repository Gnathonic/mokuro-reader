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
import { isImageName, isPagePath, storedVerdict } from '../../page-folders';
import type { DriveFileMetadata, PageFolder, SeriesListing } from '../../provider-interface';
import { isSyncableFile } from '../../syncable-file';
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
  placementOf,
  READER_FOLDER,
  recogniseFolders,
  treeFileOf,
  type BookMap,
  type Candidate,
  type FolderMap,
  type PagePlacement,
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

export type DriveSeriesListing = SeriesListing & { files: DriveFileMetadata[] };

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
  pages: PagePlacement;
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
  pages: PagePlacement;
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

function isRefusedQuery(error: unknown): boolean {
  return (error as { status?: unknown } | null)?.status === 400;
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
      pages: placementOf(found.pageFolders),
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
  private async covers(tree: LibraryTree, pages: PagePlacement, bill: Bill): Promise<DriveFile[]> {
    const holders = coverFoldersOf(tree, pages);
    const batches = Math.ceil(holders.length / this.parentsPerQuery);
    const volumes = pages.ids.size;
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
   * hold except the pages of page folders.
   */
  async listSeries(
    series: string,
    readerIds: string[],
    readerFolderId: string | null
  ): Promise<DriveSeriesListing> {
    const bill: Bill = { requests: 0 };
    const folders: FolderMap = new Map(readerIds.map((id) => [id, { name: READER_FOLDER }]));
    const named = ` and name='${escapeNameForDriveQuery(series)}' and mimeType='${FOLDER_MIME}'`;
    const own = (await this.inParents(readerIds, named, ENTRY_FIELDS, bill)).filter(
      (folder) => folder.name === series
    );
    for (const folder of own) folders.set(folder.id, driveFolderOf(folder));

    const files: DriveFile[] = [];
    let level = own.map((folder) => folder.id);
    for (let depth = 0; level.length > 0 && depth < MAX_LEVELS; depth++) {
      // Below the series folder an image may be a page: those are asked for by folder.
      const items = await this.childrenOf(level, depth === 0 ? 'all' : 'other', ENTRY_FIELDS, bill);
      level = [];
      for (const item of items) {
        if (item.mimeType !== FOLDER_MIME) files.push(item);
        else if (!folders.has(item.id)) {
          folders.set(item.id, driveFolderOf(item));
          level.push(item.id);
        }
      }
    }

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
    const held = new Set(files.map((file) => file.id));
    for (const image of await this.childrenOf(others, 'images', ENTRY_FIELDS, bill)) {
      if (image.mimeType !== FOLDER_MIME && !held.has(image.id)) files.push(image);
    }

    const paths = new Map<DriveFile, string>();
    for (const file of files) {
      const place = tree.place(file.parents?.[0]);
      if (!place || isPageImage(treeFileOf(file), tree, pages)) continue;
      paths.set(file, [...place.names, file.name].join('/'));
    }
    const kinds = new Map([...candidates.values()].map((c) => [c.path, found.kinds.get(c.id)]));
    for (const folder of found.pageFolders) kinds.set(folder.path, 'pages');
    return {
      files: [...paths]
        .filter(([, path]) => isSyncableFile(path))
        .map(([file, path]) => driveEntry(file, path)),
      pageFolders: found.pageFolders,
      otherFolders: otherFoldersOf(series, paths.values(), (path) => kinds.get(path))
    };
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
