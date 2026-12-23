import type { FoundVerdict } from '#lib/catalog/page-folder-verdicts.js';
import { HISTORY_FOLDER } from '#lib/reading-history/paths.js';
import type { PageFolderRow } from '#lib/types/index.js';
import {
  evidenceBeside,
  evidenceInside,
  isJunkFolder,
  isOtherFolder,
  isPageFolderCandidate,
  recogniseFolder,
  storedVerdict,
  volumeNamesOf,
  withoutPageImages
} from '../../page-folders';
import type { PageFolder, SeriesListing, WebDAVFileMetadata } from '../../provider-interface';
import {
  libraryPathOf,
  listedFilesOf,
  MOKURO_FOLDER,
  pageFolderOf,
  stampOf,
  type WalkedLibrary
} from './library-listing';
import type { DavItem } from './listing-parser';

/** One `Depth: 1` PROPFIND: the direct children of a folder. */
export type ListFolder = (folder: string) => Promise<DavItem[]>;

/**
 * `list`, at most `limit` at once, in the order asked for. After the first
 * failure nothing more is sent: the listing is lost anyway.
 */
export function limited(list: ListFolder, limit: number): ListFolder {
  let running = 0;
  let failure: { error: unknown } | null = null;
  const waiting: (() => void)[] = [];
  return async (folder) => {
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    else running++;
    try {
      if (failure) throw failure.error;
      return await list(folder);
    } catch (error) {
      failure ??= { error };
      throw error;
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

const isFolder = (item: DavItem) => item.type === 'directory';

interface Inside {
  files: WebDAVFileMetadata[];
  /** Every file below the folder, listed by the app or not, relative to it. */
  paths: string[];
  /** Junk that was not entered. */
  hidden: DavItem[];
}

interface WalkedSeries extends SeriesListing {
  files: WebDAVFileMetadata[];
  /** Folders that hold no volume whatever is in them (`_ocr`, `@eaDir`): not entered. */
  hidden: DavItem[];
}

/** What looks found before (`loadVerdicts`), and how to treat it. */
export interface WalkMemory {
  verdicts: ReadonlyMap<string, PageFolderRow>;
  lookAgain?: boolean;
}

/**
 * The library folder by folder: every series folder and what lies in it, but
 * never the inside of a page folder. The way for a server that refuses
 * `Depth: infinity`, and for a library with too many pages for one answer.
 */
export class LibraryWalk {
  /** What this walk's looks found that was not stored yet. */
  readonly found: FoundVerdict[] = [];

  constructor(
    private readonly list: ListFolder,
    private readonly memory: WalkMemory
  ) {}

  async library(): Promise<WalkedLibrary> {
    const root = await this.list(MOKURO_FOLDER);
    const folders = root.filter(isFolder);
    const history = folders.filter((folder) => folder.basename === HISTORY_FOLDER);
    const [historyFiles, series] = await Promise.all([
      this.everything(history),
      Promise.all(
        folders
          .filter((folder) => folder.basename !== HISTORY_FOLDER)
          .map(async (folder) => this.series(await this.list(folder.filename)))
      )
    ]);
    const pageFolders = series.flatMap((folder) => folder.pageFolders);
    const hidden = await this.hiddenFiles(series, pageFolders.length > 0);
    return {
      files: [
        ...listedFilesOf(root),
        ...historyFiles,
        ...series.flatMap((folder) => folder.files),
        ...hidden
      ],
      pageFolders,
      series: series.length,
      found: this.found
    };
  }

  /**
   * One series folder, or null when it is not there. A subfolder that goes away
   * meanwhile is a failure like any other: whoever deletes by this listing must
   * not take half of it for all. `holdsPageFolders`: the library is known to.
   */
  async seriesListing(title: string, holdsPageFolders: boolean): Promise<SeriesListing | null> {
    const contents = await this.list(`${MOKURO_FOLDER}/${title}`).catch((error) => {
      if ((error as { status?: number } | null)?.status === 404) return null;
      throw error;
    });
    if (!contents) return null;
    const series = await this.series(contents);
    const { files, pageFolders, otherFolders } = series;
    const hidden = await this.hiddenFiles([series], holdsPageFolders || pageFolders.length > 0);
    return { files: [...files, ...hidden], pageFolders, otherFolders };
  }

  /**
   * Nothing in a hidden folder is a volume's file, and beside page folders it
   * can be as large as they are: mokuro's `_ocr` has one JSON per page. A
   * library of archives alone is listed as it always was.
   */
  private async hiddenFiles(series: WalkedSeries[], skip: boolean): Promise<WebDAVFileMetadata[]> {
    return skip ? [] : this.everything(series.flatMap((folder) => folder.hidden));
  }

  private async everything(folders: DavItem[]): Promise<WebDAVFileMetadata[]> {
    const insides = await Promise.all(folders.map((folder) => this.inside(folder, true)));
    return insides.flatMap((inside) => inside.files);
  }

  /** The subtree of a folder; known junk only with `all`. */
  private async inside(folder: DavItem, all = false): Promise<Inside> {
    const contents = await this.list(folder.filename);
    const folders = contents.filter(isFolder);
    const entered = folders.filter((item) => all || !isJunkFolder(item.basename));
    const below = await Promise.all(
      entered.map(async (item) => ({ item, inside: await this.inside(item, all) }))
    );
    const own = contents.filter((item) => !isFolder(item));
    return {
      files: [...listedFilesOf(own), ...below.flatMap(({ inside }) => inside.files)],
      paths: [
        ...own.map((item) => item.basename),
        ...below.flatMap(({ item, inside }) =>
          inside.paths.map((path) => `${item.basename}/${path}`)
        )
      ],
      hidden: [
        ...folders.filter((item) => !entered.includes(item)),
        ...below.flatMap(({ inside }) => inside.hidden)
      ]
    };
  }

  /** What lies in a series folder, from its direct children. */
  private async series(contents: DavItem[]): Promise<WalkedSeries> {
    const names = volumeNamesOf(contents.filter((i) => !isFolder(i)).map((i) => i.basename));
    const looked = await Promise.all(
      contents.filter(isFolder).map((item) => this.volume(item, names))
    );
    return {
      files: [...listedFilesOf(contents), ...looked.flatMap((volume) => volume.files)],
      pageFolders: looked.flatMap((volume) => volume.pageFolder ?? []),
      otherFolders: looked.flatMap((volume) => volume.other ?? []),
      hidden: looked.flatMap((volume) => volume.hidden)
    };
  }

  /** A direct subfolder of a series folder. */
  private async volume(
    folder: DavItem,
    names: ReturnType<typeof volumeNamesOf>
  ): Promise<{
    files: WebDAVFileMetadata[];
    hidden: DavItem[];
    pageFolder?: PageFolder;
    other?: string;
  }> {
    const path = libraryPathOf(folder.filename);
    const stamp = stampOf(folder);
    const row = this.memory.verdicts.get(path);
    const beside = evidenceBeside(folder.basename, names);
    const stored = storedVerdict(row, stamp, this.memory.lookAgain);
    const known = isPageFolderCandidate(path) ? recogniseFolder({ ...beside, stored }) : 'hidden';
    if (known === 'hidden') {
      const other = isOtherFolder(folder.basename, undefined, known) ? folder.basename : undefined;
      return { files: [], hidden: [folder], other };
    }
    // A folder that ever held archives is entered in any case, to list them. So
    // what is in it now decides, and not whether its stamp moved meanwhile:
    // with a `.mokuro` beside it, it would turn into a page folder.
    if (known === 'pages' && row?.verdict !== 'nested') {
      return { files: [], hidden: [], pageFolder: pageFolderOf(folder, false) };
    }

    const { files, paths, hidden } = await this.inside(folder);
    const evidence = evidenceInside(paths);
    const verdict = recogniseFolder({ ...beside, ...evidence });
    if (verdict === 'pages') {
      this.remember({ path, stamp, verdict }, row);
      return {
        files: withoutPageImages(files, new Set([path])),
        hidden: [],
        pageFolder: pageFolderOf(folder, !evidence.imageInside)
      };
    }
    // Without a `.mokuro` beside it the folder is entered at every listing, and
    // a stored verdict would spare nothing.
    if (verdict === 'nested' && beside.mokuroBeside) this.remember({ path, stamp, verdict }, row);
    const other = isOtherFolder(folder.basename, paths, verdict) ? folder.basename : undefined;
    return { files, hidden, other };
  }

  private remember(found: FoundVerdict, row: PageFolderRow | undefined): void {
    // `pages` without a stamp could never be taken back.
    if (found.verdict === 'pages' && found.stamp === undefined) return;
    if (row?.verdict === found.verdict && row.stamp === found.stamp) return;
    this.found.push(found);
  }
}
