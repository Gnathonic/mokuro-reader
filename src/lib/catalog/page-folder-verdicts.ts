import Dexie from 'dexie';
import type { PageFolderRow } from '#lib/types/index.js';
import { cacheManager } from '#lib/util/sync/cache-manager.js';
import type { PageFolder } from '#lib/util/sync/provider-interface.js';
import { db } from './db';

/**
 * The one home of the `page_folders` table: what a look found, so that a
 * listing does not look again (`storedVerdict` decides whether a row still
 * holds). `scope` is `streamScopeOf(provider)`, and inside Google Drive's own
 * listing `driveStreamScope(readerFolderId)`. Without a scope, and for Local
 * Folder (it tells no date of a folder, so nothing would show that a verdict is
 * old), nothing is read or written. Never rejects: a lost verdict costs one look.
 */
export type FoundVerdict = Pick<PageFolderRow, 'path' | 'stamp' | 'verdict'>;

const mayStore = (scope: string | null): scope is string =>
  !!scope && !scope.startsWith('filesystem:');

/** Every verdict of one account, by path: one read per listing. */
export async function loadVerdicts(scope: string | null): Promise<Map<string, PageFolderRow>> {
  if (!mayStore(scope)) return new Map();
  try {
    const rows = await db.page_folders
      .where('[account_scope+path]')
      .between([scope, Dexie.minKey], [scope, Dexie.maxKey])
      .toArray();
    return new Map(rows.map((row) => [row.path, row]));
  } catch (error) {
    console.warn('[Streaming] stored folder verdicts not read:', error);
    return new Map();
  }
}

/** Store what this listing's looks found: the new ones only, never "no image inside". */
export async function saveVerdicts(
  scope: string | null,
  found: Iterable<FoundVerdict>
): Promise<void> {
  if (!mayStore(scope)) return;
  const looked_at = Date.now();
  const rows = [...found].map(({ path, stamp, verdict }): PageFolderRow => ({
    account_scope: scope,
    path,
    ...(stamp === undefined ? {} : { stamp }),
    verdict,
    looked_at
  }));
  if (rows.length === 0) return;
  try {
    await db.page_folders.bulkPut(rows);
  } catch (error) {
    console.warn('[Streaming] folder verdicts not stored:', error);
  }
}

/**
 * `listPages` rejected with `nested`: the folder holds archives. It leaves the
 * listing at once, and the next one takes it for what it is.
 */
export async function noteNestedFolder(scope: string | null, folder: PageFolder): Promise<void> {
  cacheManager.getCache(folder.provider)?.listing?.removePageFolder(folder.path);
  await saveVerdicts(scope, [{ path: folder.path, stamp: folder.stamp, verdict: 'nested' }]);
}
