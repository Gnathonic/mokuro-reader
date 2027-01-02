import { nav } from '#lib/util/hash-router.js';
import { libraryOf } from '#lib/util/sync/library-access.js';
import type { ProviderType } from '#lib/util/sync/provider-interface.js';
import { providerManager } from '#lib/util/sync/provider-manager.js';

/** "Sign in" in the reader. Call it inside the click: a popup or a permission prompt needs it. */
export function signInAgain(type: ProviderType): void {
  const active = providerManager.getActiveProvider();
  const provider = active ?? providerManager.getProviderInstance(type);
  if (provider?.type === type) libraryOf(provider).pages.reconnect();
  // Connected to another one: which of the two to use is chosen there.
  else nav.toCloud();
}
