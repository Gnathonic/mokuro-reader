import { liveQuery } from 'dexie';
import { readable, type Readable } from 'svelte/store';
import { db } from '#lib/catalog/db.js';
import { lastStreamScope, streamScopeOf } from '#lib/catalog/stream-scope.js';
import { cacheManager } from '#lib/util/sync/cache-manager.js';
import { providerManager } from '#lib/util/sync/provider-manager.js';
import { keysOf } from './page-cache';

export type CachedPages = Map<string, { pages: number; bytes: number }>;

async function countsOf(scope: string): Promise<CachedPages> {
  const rows = await db.page_cache.bulkGet(await keysOf(scope));
  return new Map(
    rows.flatMap((row) => {
      const pages = row ? Object.keys(row.pages).length : 0;
      return row && pages > 0 ? [[row.path, { pages, bytes: row.bytes }] as const] : [];
    })
  );
}

const same = (a: CachedPages, b: CachedPages) =>
  a.size === b.size &&
  [...a].every(([path, { pages, bytes }]) => {
    const other = b.get(path);
    return other?.pages === pages && other.bytes === bytes;
  });

/**
 * Pages kept on this device per page folder path, of the active account; signed
 * out or offline, of the last one. A volume with none is not in it.
 */
export const cachedPages: Readable<CachedPages> = readable(new Map(), (set) => {
  let scope: string | null | undefined;
  let shown: CachedPages | null = null;
  let query: { unsubscribe(): void } | undefined;
  const show = (counts: CachedPages) => {
    if (shown && same(shown, counts)) return;
    set((shown = counts));
  };
  const follow = () => {
    const provider = providerManager.getActiveProvider();
    const active = provider ? streamScopeOf(provider) : lastStreamScope();
    if (active === scope) return;
    scope = active;
    query?.unsubscribe();
    query = undefined;
    if (!active) return show(new Map());
    query = liveQuery(() => countsOf(active)).subscribe({
      next: show,
      error: (error) => console.warn('[Streaming] kept pages not counted:', error)
    });
  };
  // Google Drive's account is known with its listing, not with the sign-in.
  const undo = [providerManager.status.subscribe(follow), cacheManager.library.subscribe(follow)];
  return () => {
    for (const stop of undo) stop();
    query?.unsubscribe();
  };
});
