import { db } from '#lib/catalog/db.js';
import { forgetStreamScope, lastStreamScope, streamScopeOf } from '#lib/catalog/stream-scope.js';
import { dropStreamText } from '#lib/catalog/stream-store.js';
import { cacheManager } from '#lib/util/sync/cache-manager.js';
import { providerManager } from '#lib/util/sync/provider-manager.js';
import { openSources } from './open-sources';
import { keysOf, pageCache, scopesKept } from './page-cache';
import { abortFetches } from './page-fetch';
import { owedPurges, owePurge, setOwedPurges } from './purge-debts';

export async function purgeStreams(scopes: string[]): Promise<void> {
  const accounts = [...new Set(scopes)].filter(Boolean);
  if (accounts.length === 0) return;
  owePurge(accounts);
  for (const source of [...openSources]) if (accounts.includes(source.scope)) source.dispose();
  for (const scope of accounts) {
    abortFetches(scope);
    if (await purgeAccount(scope)) setOwedPurges(owedPurges().filter((other) => other !== scope));
  }
}

/** False: something of it may still be here. */
async function purgeAccount(scope: string): Promise<boolean> {
  try {
    const paths = new Set(
      [...(await keysOf(scope)), ...(await keysOf(scope, 'page_locations'))].map(([, path]) => path)
    );
    // Each on its own: one that fails must not keep the others.
    const results = await Promise.allSettled([
      dropStreamText(scope, [...paths]),
      pageCache.dropAll(scope),
      keysOf(scope, 'page_folders').then((keys) => db.page_folders.bulkDelete(keys))
    ]);
    const failures = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
    if (failures.length > 0) throw failures[0];
    // Last: they say which volumes have text here.
    await db.page_locations.bulkDelete(await keysOf(scope, 'page_locations'));
    return true;
  } catch (error) {
    console.warn('[Streaming] streamed pages of a signed-out account not all removed:', error);
    return false;
  }
}

/**
 * Who signs in to another account without signing out ends the streams of the one
 * before, as a sign-out does. Watched here and not at the sign-in: Google Drive
 * names its account only with its next listing. Without a connection, or with an
 * expired session, nobody else is signed in and nothing goes.
 */
export function dropOtherAccounts(): () => void {
  const activeScope = () => {
    const provider = providerManager.getActiveProvider();
    return provider && streamScopeOf(provider);
  };
  let known: string | null = null;
  const follow = () => {
    const scope = activeScope();
    if (!scope || scope === known) return;
    known = scope;
    const work = async () => {
      const others = (await scopesKept()).filter((other) => other !== scope);
      if (others.length === 0 || activeScope() !== scope) return;
      // `payPurges` spares the last account: it must not be one of these.
      if (others.includes(lastStreamScope() ?? '')) forgetStreamScope();
      await purgeStreams(others);
    };
    work().catch((error) => {
      console.warn('[Streaming] pages of another account not looked for:', error);
    });
  };
  const undo = [providerManager.status.subscribe(follow), cacheManager.library.subscribe(follow)];
  return () => undo.forEach((stop) => stop());
}

/** At app start: what a sign-out could not finish. Not for an account that is back. */
export async function payPurges(): Promise<void> {
  const debts = owedPurges().filter((scope) => scope !== lastStreamScope());
  setOwedPurges(debts);
  await purgeStreams(debts);
}
