/**
 * What one batch of Drive's change feed means for page folders. Pure: the cache
 * asks for what only a look can tell, and applies the outcome.
 */
import type { DriveFileMetadata, PageFolder } from '../../provider-interface';
import {
  addPageFolder,
  findPageFolder,
  isImageName,
  isPagePath,
  removePageFolder,
  type FolderRecognition,
  type PageFolderMap
} from '../../page-folders';
import type { DriveChange } from './constants';
import {
  isUnlistedBook,
  treeFileOf,
  type BookMap,
  type FolderMap,
  type LibraryTree,
  type PagePlacement,
  type PagesInside,
  type TreeFile
} from './drive-tree';

/** Everything one change-feed read decided, so the apply can run again on another map. */
export interface FeedPlan {
  /** The folder map after this batch: live folders only. */
  folders: FolderMap;
  /**
   * Folders deleted, trashed or no longer ours, AND every folder that sits
   * under one once the batch's own moves are applied (Drive takes a folder's
   * contents with it). Closed: a file has left with its folder exactly when
   * its parent is in here.
   */
  removed: ReadonlySet<string>;
  /** Folders renamed, moved or new: whatever is under them is placed again. */
  moved: ReadonlySet<string>;
  /** The non-folder changes, in feed order. */
  files: DriveChange[];
}

/** Is this change the file's departure from what the listing would hold? */
export function isGone(change: DriveChange): boolean {
  const file = change.file;
  return !!change.removed || !file || !!file.trashed || file.ownedByMe === false;
}

export interface PageEvidence {
  /** Every file that is no image, as of this batch. */
  files: TreeFile[];
  books: BookMap;
  pagesInside: PagesInside;
  /** Volume folders in which a page came, changed or went, by id. */
  touched: Set<string>;
}

/**
 * The evidence for every candidate after this batch: what was held, with the
 * changes on top. Images arrive in the feed one by one, so a folder that was seen
 * to be empty stays so until one does; only a folder moved in brings pages that
 * no change tells about.
 */
export function evidenceAfter(
  plan: FeedPlan,
  before: LibraryTree,
  after: LibraryTree,
  held: { entries: Iterable<DriveFileMetadata>; books: BookMap; pagesInside: PagesInside }
): PageEvidence {
  const files = new Map<string, TreeFile>();
  for (const entry of held.entries) {
    files.set(entry.fileId, {
      name: entry.name ?? entry.path.slice(entry.path.lastIndexOf('/') + 1),
      parentId: entry.parentId
    });
  }
  const books = new Map(held.books);
  const pagesInside = new Map([...held.pagesInside].filter(([id]) => plan.folders.has(id)));
  const touched = new Set<string>();

  for (const id of [...plan.removed, ...plan.moved]) {
    for (const tree of [before, after]) {
      const volume = tree.place(id)?.ids[1];
      if (!volume || volume === id) continue;
      pagesInside.delete(volume);
      touched.add(volume);
    }
  }
  for (const change of plan.files) {
    const id = change.file?.id ?? change.fileId;
    if (!id) continue;
    files.delete(id);
    books.delete(id);
    // Removed for good: Drive no longer says what it was, nor where.
    if (!change.file) continue;
    const file = treeFileOf(change.file);
    if (isImageName(file.name)) {
      const at = after.inVolumeFolder(file);
      if (!at || !isPagePath(at.inside)) continue;
      touched.add(at.id);
      if (isGone(change)) pagesInside.delete(at.id);
      else pagesInside.set(at.id, true);
    } else if (!isGone(change)) {
      files.set(id, file);
      if (isUnlistedBook(change.file)) books.set(id, file);
    }
  }
  return { files: [...files.values(), ...books.values()], books, pagesInside, touched };
}

/**
 * Was a page folder, exists, and is none any more, with images inside for all we
 * know: a listing would show those as files now, and the feed does not name them.
 */
export function showsItsImages(
  held: PagePlacement,
  now: PagePlacement,
  folders: FolderMap,
  pagesInside: PagesInside
): boolean {
  return [...held.ids].some(
    (id) => folders.has(id) && !now.ids.has(id) && pagesInside.get(id) !== false
  );
}

/** Two folders of one name that the dedup leaves apart, as {@link holdsPagesApart} has it. */
export function arePagesApart(
  ids: [string, string],
  tree: LibraryTree,
  pages: PagePlacement,
  kinds: ReadonlyMap<string, FolderRecognition>
): boolean {
  const found = ids.map((id) => kinds.get(id));
  if (found.includes('pages') && !found.includes('nested')) return true;
  return ids.every((id) => {
    const place = tree.place(id);
    return !!place && place.ids.length > 2 && pages.ids.has(place.ids[1]);
  });
}

/**
 * The same change for a map whose series was listed again meanwhile: that
 * listing knows a folder better than the feed, so only what it lacks is added.
 */
export function replayPageFolders(
  map: PageFolderMap,
  from: PageFolderMap,
  to: PageFolderMap
): PageFolderMap {
  const each = (folders: PageFolderMap): PageFolder[] => [...folders.values()].flat();
  let next = map;
  for (const { path } of each(from)) {
    if (!findPageFolder(to, path)) next = removePageFolder(next, path);
  }
  for (const folder of each(to)) {
    const known = findPageFolder(from, folder.path)?.folderId === folder.folderId;
    if (!known && !findPageFolder(next, folder.path)) next = addPageFolder(next, folder);
  }
  return next;
}
