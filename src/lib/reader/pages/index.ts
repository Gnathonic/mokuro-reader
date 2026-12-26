import { db } from '#lib/catalog/db.js';
import { streamOf } from '#lib/catalog/stream-scope.js';
import type { VolumeData, VolumeMetadata } from '#lib/types/index.js';
import { LocalPageSource } from './local-source';
import { openSources } from './open-sources';
import { pageCache } from './page-cache';
import { StreamPageSource } from './stream-source';
import type { PageSource } from './types';

export * from './types';
export { cachedPages } from './cached-pages';
/**
 * One page for an install: from the page cache when still valid, else fetched
 * into it. The first one protects the folder's pages (`installing_at`), so an
 * install that fails or is cancelled ends without a call: its pages stay for the
 * next try, 24 hours protected. One that saved ends with {@link dropStreamedPages}.
 *
 * Rejects with the signal's reason, a `PageAccessError` after the retries, a
 * {@link NotAnImageError}, or the `QuotaExceededError` of a full device.
 */
export { fetchPageForInstall, readWhole } from './install';
export { matchPages } from './match-pages';
export { NotAnImageError } from './page-fetch';
/**
 * A sign-out: everything streaming keeps of these accounts goes, pages,
 * locations, verdicts and (`dropStreamText`) the text of volumes not installed;
 * open sources of them are disposed. `provider-manager.ts` calls it on BOTH its
 * ways out, `logout` and the switch in `setCurrentProvider`. The scopes are
 * `streamScopeOf` the provider, taken BEFORE `provider.logout()` (nobody can tell
 * it after), and `lastStreamScope`. An expired session is no sign-out. Never
 * rejects: what it could not remove goes at the next start.
 */
export { purgeStreams } from './purge';
export { startPageUpkeep } from './upkeep';

/**
 * The pages of the open volume, wherever they are. A volume that is neither
 * installed nor streamed by this account gets a source whose pages are missing.
 * Dispose of it when the volume closes or another one is opened.
 */
export function openPageSource(volume: VolumeMetadata, data: VolumeData): PageSource {
  const stream = data.files ? null : streamOf(volume);
  if (!stream || !volume.stream) return new LocalPageSource(data.files ?? {}, data.pages);
  return new StreamPageSource({
    ...stream,
    volumeUuid: volume.volume_uuid,
    provider: volume.stream.provider,
    pages: data.pages,
    imageOnly: volume.mokuro_version === ''
  });
}

/**
 * One volume is no longer streamed: its cached pages, their `page_cache` row and
 * its `page_locations` go. Called AFTER an install or an import saved it and
 * after a delete from this device; the `volumes` row is the caller's. An open
 * source of the folder keeps the pages it has.
 */
export async function dropStreamedPages(scope: string, path: string): Promise<void> {
  await Promise.all([pageCache.drop(scope, path), db.page_locations.delete([scope, path])]);
}

/** "Clear catalog": the pages and locations of every volume of every account. */
export async function dropAllStreamedPages(): Promise<void> {
  await Promise.all([pageCache.dropAll(), db.page_locations.clear()]);
}

/**
 * Something inside this page folder changed (Drive's change feed): an open
 * source of it lists the folder again. Nothing happens when none is open.
 */
export function relist(path: string): void {
  for (const source of [...openSources]) if (source.path === path) source.relist();
}

/** Drops every streamed page kept here, but those of a running install. The bytes freed. */
export function freeStreamedPages(): Promise<number> {
  return pageCache.free();
}
