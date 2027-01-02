import { get } from 'svelte/store';
import { lastStreamScope, streamScopeOf } from '#lib/catalog/stream-scope.js';
import { libraryOf } from '#lib/util/sync/library-access.js';
import type { PageAccess, ProviderType } from '#lib/util/sync/provider-interface.js';
import { providerManager } from '#lib/util/sync/provider-manager.js';
import type { PageWaitReason } from './types';

export type StreamAccess =
  /** `settled`: nothing asks the user to sign in again. */
  | { kind: 'ready'; pages: PageAccess; settled: boolean }
  /** The app has just started, or a sign-in's first listing still runs. `late`: what a long wait means. */
  | { kind: 'connecting'; late: PageWaitReason }
  | { kind: 'waiting'; reason: PageWaitReason };

const signIn: StreamAccess = { kind: 'waiting', reason: 'sign-in' };
const unreachable: StreamAccess = { kind: 'waiting', reason: 'unreachable' };

/** Can pages of this account be requested now? */
export function streamAccess(type: ProviderType, scope: string): StreamAccess {
  const provider = providerManager.getActiveProvider();
  const status = get(providerManager.status);
  if (provider) {
    if (provider.type !== type) return signIn;
    const active = streamScopeOf(provider);
    if (active && active !== scope) return signIn;
    // Drive names its account with its first listing. Until then the last
    // account counts, as it does for a marker (`streamOf`).
    if (!active && lastStreamScope() !== scope) return { kind: 'connecting', late: 'sign-in' };
    return { kind: 'ready', pages: libraryOf(provider).pages, settled: !status.needsAttention };
  }
  if (status.currentProviderType !== type) return signIn;
  if (type !== 'filesystem' && navigator.onLine === false) return unreachable;
  const own = status.providers[type];
  if (own && (own.needsAttention || !own.hasStoredCredentials)) return signIn;
  // Two providers sign in by themselves. As long as nobody refused what they have
  // stored, it is the server that is missing, not the user.
  const instance = providerManager.getProviderInstance(type);
  if (instance?.sessionPending) return unreachable;
  return { kind: 'connecting', late: instance?.resumeSession ? 'unreachable' : 'sign-in' };
}
