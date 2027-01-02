import Dexie, { type Table } from 'dexie';
import { GOOGLE_DRIVE_CONFIG } from './constants';
import type { DriveChange, DriveFile } from './constants';
import { ACTIVE_PROVIDER_KEY } from '../../provider-detection';
import { isRootConfigFile } from '../../syncable-file';

/**
 * The account's files as `files.list` gives them, kept on this device between
 * visits with the change feed's position they belong to. The next start asks
 * Drive for the changes since (`changes.list`) instead of walking the whole
 * account: a walk is one request per ~460 files, one after another.
 *
 * It holds Drive's OWN rows, never the cache built from them: no upload
 * receipt, no path, no choice of reader folder. So "saved rows + changes" is
 * the same kind of thing as a fresh listing and goes through the same code
 * (`DriveFilesCacheManager.installListing`), and nothing in the app sees it
 * before the changes are in. Anything wrong with it means a full listing.
 */

const FOLDER_MIME = GOOGLE_DRIVE_CONFIG.MIME_TYPES.FOLDER;

/** Bump when a row's fields or their meaning change: older rows are then not used. */
const FORMAT = 1;

/** Past this a saved listing is not used (how long Drive keeps a position is not documented). */
export const SAVED_LISTING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** How many folders one "what is in these?" query names. */
const FOLDERS_PER_QUERY = 30;

/** What a listing row keeps: the fields the whole-account listing asks for. */
export const LISTING_FIELDS = 'id,name,mimeType,modifiedTime,size,parents,description,createdTime';

/** Whole-account filter; the folder query must select by the same rule. */
export const LISTING_FILTER = `'me' in owners and trashed=false`;

export interface SavedListing {
  /** Drive's id for the signed-in user (`about.user.permissionId`). */
  account: string;
  /** Where `changes.list` resumes: everything changed since these rows. */
  position: string;
  /** When the whole account was last walked, not when changes were last added. */
  walkedAt: number;
  /** My Drive's own folder id; null when no listed folder sits in it. */
  root: string | null;
  items: Map<string, DriveFile>;
}

interface SavedMeta {
  key: 'listing';
  format: number;
  /** The app's Google client: under `drive.file` another client sees other files. */
  client: string;
  account: string;
  position: string;
  walkedAt: number;
  root: string | null;
  count: number;
  /** {@link sealOf} the rest: Drive answers a wrong position without an error. */
  seal: string;
}

/** What a damaged record no longer matches. */
function sealOf(meta: Omit<SavedMeta, 'seal'>): string {
  const { format, client, account, position, walkedAt, root, count } = meta;
  return JSON.stringify([format, client, account, position, walkedAt, root, count]);
}
const sealed = (meta: Omit<SavedMeta, 'seal'>): SavedMeta => ({ ...meta, seal: sealOf(meta) });

type SavedListingDb = Dexie & { items: Table<DriveFile, string>; meta: Table<SavedMeta, string> };

let database: SavedListingDb | null = null;

/** Its own database, created on first use: it is only ever a copy, and can go at any time. */
function db(): SavedListingDb {
  if (!database) {
    database = new Dexie('mokuro_drive_listing') as SavedListingDb;
    database.version(1).stores({ items: 'id', meta: 'key' });
  }
  return database;
}

const client = () => GOOGLE_DRIVE_CONFIG.CLIENT_ID ?? '';

/** One file as a listing row: the same fields, whichever request it came from. */
export function listingRow(file: DriveFile): DriveFile {
  const row: DriveFile = { id: file.id, name: file.name, mimeType: file.mimeType };
  if (file.modifiedTime !== undefined) row.modifiedTime = file.modifiedTime;
  if (file.size !== undefined) row.size = file.size;
  if (file.parents?.length) row.parents = file.parents;
  if (file.description !== undefined) row.description = file.description;
  if (file.createdTime !== undefined) row.createdTime = file.createdTime;
  return row;
}

/** Counts this device's sign-outs, for all tabs. */
const SIGN_OUTS_KEY = 'gdrive_listing_sign_outs';

/** How many sign-outs there have been: what a tab notes when it connects. */
export function signOuts(): string {
  return (typeof localStorage === 'undefined' ? null : localStorage.getItem(SIGN_OUTS_KEY)) ?? '0';
}

/** A sign-out: no listing of a tab that connected before it is saved any more. */
export function noteSignOut(): void {
  localStorage.setItem(SIGN_OUTS_KEY, String(Number(signOuts()) + 1));
}

/**
 * May a tab that connected after `seen` sign-outs still save? Asked INSIDE a
 * writing transaction, of the storage all tabs share: a sign-out in another tab
 * is noted first and drops the listing then, so whatever is written before that
 * is dropped, and nothing is written after; also not once somebody else has
 * signed in there while this tab still holds the last account's token.
 */
function maySave(seen: string): boolean {
  const active = localStorage.getItem(ACTIVE_PROVIDER_KEY);
  return (
    signOuts() === seen &&
    localStorage.getItem(GOOGLE_DRIVE_CONFIG.STORAGE_KEYS.HAS_AUTHENTICATED) === 'true' &&
    (!active || active === 'google-drive')
  );
}

/** The saved listing, or null when there is none to rely on. Never throws. */
export async function loadSavedListing(): Promise<SavedListing | null> {
  try {
    const d = db();
    // One transaction: the rows and the position they belong to.
    return await d.transaction('r', d.items, d.meta, async () => {
      const meta = await d.meta.get('listing');
      if (!meta || meta.format !== FORMAT || meta.client !== client()) return null;
      if (!meta.account || !meta.position || meta.seal !== sealOf(meta)) return null;
      const age = Date.now() - meta.walkedAt;
      if (!(age >= 0 && age <= SAVED_LISTING_MAX_AGE_MS)) return null;
      const rows = await d.items.toArray();
      if (rows.length !== meta.count) return null;
      return {
        account: meta.account,
        position: meta.position,
        walkedAt: meta.walkedAt,
        root: meta.root,
        items: new Map(rows.map((row) => [row.id, row]))
      };
    });
  } catch (error) {
    console.warn('[DriveCache] The saved listing could not be read:', error);
    return null;
  }
}

/** Save a whole listing in place of any other ({@link maySave}). Never throws. */
export async function saveListing(listing: SavedListing, seen = signOuts()): Promise<void> {
  try {
    const d = db();
    const rows = [...listing.items.values()];
    await d.transaction('rw', d.items, d.meta, async () => {
      if (!maySave(seen)) return;
      await d.items.clear();
      await d.items.bulkAdd(rows);
      await d.meta.put(
        sealed({
          key: 'listing',
          format: FORMAT,
          client: client(),
          account: listing.account,
          position: listing.position,
          walkedAt: listing.walkedAt,
          root: listing.root,
          count: rows.length
        })
      );
    });
  } catch (error) {
    // The transaction rolled back: the older listing, if any, is still whole.
    console.warn('[DriveCache] The listing could not be saved:', error);
  }
}

/**
 * Save what changed between two positions. Only onto the very listing the
 * changes were read for: another tab may have saved a newer or an older one
 * meanwhile, and rows of one position under another would hide changes for
 * good. Then nothing is written; either listing is good by itself.
 */
export async function saveChanges(
  from: SavedListing,
  to: { position: string; items: Map<string, DriveFile> },
  seen = signOuts()
): Promise<void> {
  try {
    const put: DriveFile[] = [];
    const gone: string[] = [];
    for (const [id, row] of to.items) if (from.items.get(id) !== row) put.push(row);
    for (const id of from.items.keys()) if (!to.items.has(id)) gone.push(id);
    const d = db();
    await d.transaction('rw', d.items, d.meta, async () => {
      const meta = await d.meta.get('listing');
      if (
        !meta ||
        !maySave(seen) ||
        meta.format !== FORMAT ||
        meta.client !== client() ||
        meta.account !== from.account ||
        meta.position !== from.position ||
        meta.walkedAt !== from.walkedAt ||
        meta.count !== from.items.size
      ) {
        return;
      }
      if (gone.length > 0) await d.items.bulkDelete(gone);
      if (put.length > 0) await d.items.bulkPut(put);
      await d.meta.put(sealed({ ...meta, position: to.position, count: to.items.size }));
    });
  } catch (error) {
    console.warn('[DriveCache] The saved listing could not be updated:', error);
  }
}

/** Drop the saved listing (sign-out). Never throws. */
export async function forgetSavedListing(): Promise<void> {
  try {
    const d = db();
    await d.transaction('rw', d.items, d.meta, async () => {
      await d.meta.clear();
      await d.items.clear();
    });
  } catch (error) {
    console.warn('[DriveCache] The saved listing could not be dropped:', error);
  }
}

/** Does a change say the file is no longer in the whole-account listing? */
function hasLeft(change: DriveChange): boolean {
  const file = change.file;
  return !!change.removed || !file || !!file.trashed || file.ownedByMe === false;
}

/**
 * The saved rows brought to where a fresh whole-account listing would be.
 * `changes` is every entry of the feed since the rows' position, in order;
 * an entry is the file's state when Drive answered, so the last one counts.
 * `items` is not touched; an unchanged row is the same object in the result.
 *
 * Two things are more than "replace the row":
 *
 * - A folder that was trashed or deleted takes what is under it along, whether
 *   or not the feed names the children (Google does, a deleted folder's one by
 *   one over seconds). "Under" is judged after the batch's own moves: a file
 *   moved out before its folder was deleted stays. And what the feed itself
 *   calls live stays, with what is in it: a folder moved INTO a trashed one is
 *   not trashed, and Google goes on listing it.
 * - A folder that changed may be back from the trash, with files that did not
 *   change themselves, so the feed need not name them: `listChildren` asks
 *   Drive what is in it, and in what that brings, level by level.
 */
export async function applyChanges(
  items: ReadonlyMap<string, DriveFile>,
  changes: readonly DriveChange[],
  listChildren: (folderIds: string[]) => Promise<DriveFile[]>
): Promise<Map<string, DriveFile>> {
  const latest = new Map<string, DriveChange>();
  for (const change of changes) {
    const id = change.fileId ?? change.file?.id;
    if (!id) throw new Error('A Drive change names no file');
    latest.set(id, change);
  }

  const next = new Map(items);
  const goneFolders = new Set<string>();
  let toOpen: string[] = [];
  for (const [id, change] of latest) {
    if (hasLeft(change)) {
      // Deleted: everything in it with it. Trashed: what was in it just then, so
      // only if it was not in the trash before (a change to a folder already
      // there does nothing to what was moved into it since). One merely given
      // to another owner leaves alone: what is in it is still ours.
      const deleted = change.removed || !change.file;
      if (deleted || (change.file?.trashed && items.has(id))) goneFolders.add(id);
      next.delete(id);
      continue;
    }
    const row = listingRow(change.file!);
    if (row.mimeType === FOLDER_MIME) toOpen.push(id);
    next.set(id, row);
  }

  if (goneFolders.size > 0) {
    const under = new Map<string, boolean>();
    const saidLive = (id: string) => latest.has(id) && next.has(id);
    const isUnderGone = (id: string | undefined): boolean => {
      if (!id || saidLive(id)) return false;
      if (goneFolders.has(id)) return true;
      const known = under.get(id);
      if (known !== undefined) return known;
      under.set(id, false); // a cycle ends here
      const result = isUnderGone(next.get(id)?.parents?.[0]);
      under.set(id, result);
      return result;
    };
    // All of them found before any leaves: a row is found through its folders.
    const along = [...next.values()].filter(
      (row) => !saidLive(row.id) && isUnderGone(row.parents?.[0])
    );
    for (const row of along) next.delete(row.id);
    toOpen = toOpen.filter((id) => next.has(id));
  }

  const asked = new Set<string>();
  while (toOpen.length > 0) {
    const ids = toOpen.splice(0, FOLDERS_PER_QUERY);
    for (const id of ids) asked.add(id);
    let children = await listChildren(ids);
    if (children.length === 0 && ids.length > 1) {
      // Drive is known to answer "in A or in B" with nothing at times, though
      // each alone has files (rclone works around the same): one by one then.
      for (const id of ids) children = children.concat(await listChildren([id]));
    }
    // For a folder that was not listed, the answer is all there is in it: a
    // row left from before is not.
    const fresh = new Set(ids.filter((id) => !items.has(id)));
    const live = new Set(children.map((child) => child.id));
    for (const [id, row] of next) {
      const parent = row.parents?.[0];
      if (parent && fresh.has(parent) && !live.has(id) && !latest.has(id)) next.delete(id);
    }
    for (const child of children) {
      // The feed's own word on a file stands.
      if (latest.has(child.id)) continue;
      next.set(child.id, listingRow(child));
      if (child.mimeType === FOLDER_MIME && !items.has(child.id) && !asked.has(child.id)) {
        toOpen.push(child.id);
      }
    }
  }
  return next;
}

/**
 * The folders that hold listed folders (or the reader's own config files, which
 * the cache keeps by name alone) but are not listed themselves: My Drive, and any folder this app cannot see (made on the website: `drive.file`)
 * or that is not ours. What happens to such a folder is not in the feed, or
 * not for sure with what is in it, so a library under one is always walked.
 */
export function unseenParents(items: ReadonlyMap<string, DriveFile>): Set<string> {
  const unseen = new Set<string>();
  for (const row of items.values()) {
    const counts = row.mimeType === FOLDER_MIME || isRootConfigFile(row.name);
    const parent = counts ? row.parents?.[0] : undefined;
    if (parent && !items.has(parent)) unseen.add(parent);
  }
  return unseen;
}

/** The query for what is directly in `folderIds`, by the whole-account listing's rule. */
export function childrenQuery(folderIds: readonly string[]): string {
  return `(${folderIds.map((id) => `'${id}' in parents`).join(' or ')}) and ${LISTING_FILTER}`;
}

/**
 * One fixed order for a listing's rows, newest first. Drive promises none, and
 * the cache takes the first of several files at one path: a walk and a saved
 * listing with the same files must make the same choice.
 */
export function inListingOrder(rows: Iterable<DriveFile>): DriveFile[] {
  const time = (f: DriveFile) => Date.parse(f.modifiedTime ?? '') || 0;
  return [...rows]
    .map((row) => ({ row, at: time(row) }))
    .sort((a, b) => b.at - a.at || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0))
    .map(({ row }) => row);
}
