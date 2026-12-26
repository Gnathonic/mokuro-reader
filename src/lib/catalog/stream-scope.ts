import type { VolumeMetadata } from '#lib/types/index.js';
import { cacheManager } from '#lib/util/sync/cache-manager.js';
import type { ProviderType, SyncProvider } from '#lib/util/sync/provider-interface.js';
import { providerManager } from '#lib/util/sync/provider-manager.js';

/**
 * Whose streamed pages these are. Everything streaming stores carries this
 * scope, and NOT `getStatus().accountScope`: Google Drive's says
 * `google-drive:default` until something needs the reader folder, then changes
 * in mid-session, and `default` is the same for two accounts.
 */

/** The account whose streams count while no listing has loaded (offline, a cold start). */
export const LAST_SCOPE_KEY = 'stream_last_scope';

/**
 * Google Drive's scope, from the reader folder a listing found. For the listing
 * itself: it needs the scope before it is installed (stored verdicts), when
 * {@link streamScopeOf} still answers null. Everything else asks that one.
 */
export function driveStreamScope(readerFolderId: string | null | undefined): string | null {
  return readerFolderId ? `google-drive:${readerFolderId}` : null;
}

/** Null = not known yet: write nothing and read nothing. */
export function streamScopeOf(provider: SyncProvider): string | null {
  if (provider.type === 'google-drive') {
    return driveStreamScope(cacheManager.getCache('google-drive')?.listedAccountId?.());
  }
  if (provider.libraryId) {
    const id = provider.libraryId();
    return id ? `${provider.type}:${id}` : null;
  }
  return provider.getStatus?.().accountScope ?? null;
}

/**
 * The scope that counts now for streams of this provider; null = nobody can say yet. Local
 * Folder knows which folder it is before the user has allowed it again, too.
 */
export function countingScope(type: ProviderType | null): string | null {
  const active = providerManager.getActiveProvider();
  if (active) return streamScopeOf(active);
  const folder = type && providerManager.getProviderInstance(type);
  return folder?.libraryId ? streamScopeOf(folder) : null;
}

/**
 * The one test of a stored `stream` marker: where the volume streams from, or
 * null when the marker does not count. It counts when its scope is the active
 * one (before that is known: the last active one) and, once a listing has
 * loaded, the folder is still in it. Never rewrites the row.
 */
export function streamOf(volume: VolumeMetadata): { scope: string; path: string } | null {
  const marker = volume.stream;
  if (!marker) return null;
  const provider = providerManager.getActiveProvider();
  // While Drive's scope is not known yet, the last one can be another
  // provider's: a catalog update during the sign-in stores it again.
  if (provider && marker.provider !== provider.type) return null;
  const active = countingScope(marker.provider);
  if (marker.account_scope !== (active ?? lastStreamScope())) return null;
  if (cacheManager.hasListing()) {
    // Remembered from here, so a library without streams stores nothing.
    if (active) rememberStreamScope(active);
    if (!cacheManager.getPageFolder(marker.path)) return null;
  }
  return { scope: marker.account_scope, path: marker.path };
}

export function lastStreamScope(): string | null {
  return globalThis.localStorage?.getItem(LAST_SCOPE_KEY) ?? null;
}

function rememberStreamScope(scope: string): void {
  if (lastStreamScope() !== scope) globalThis.localStorage?.setItem(LAST_SCOPE_KEY, scope);
}

/**
 * The user starts a sign-in, or signed out (after the purge, which needs the
 * scope): until a listing names the account, no stored marker counts.
 */
export function forgetStreamScope(): void {
  globalThis.localStorage?.removeItem(LAST_SCOPE_KEY);
}
