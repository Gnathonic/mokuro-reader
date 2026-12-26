import { get } from 'svelte/store';
import { settings } from '#lib/settings/index.js';
import { toggleFullScreen } from '#lib/util/fullscreen.js';
import { nav } from '#lib/util/hash-router.js';
import { libraryOf } from '#lib/util/sync/library-access.js';
import type { ProviderType } from '#lib/util/sync/provider-interface.js';
import { providerManager } from '#lib/util/sync/provider-manager.js';

/** "Sign in" in the reader. Call it inside the click: a popup or a permission prompt needs it. */
export async function signInAgain(type: ProviderType): Promise<void> {
  const active = providerManager.getActiveProvider();
  const provider = active ?? providerManager.getProviderInstance(type);
  // Connected to another one: which of the two to use is chosen there.
  if (provider?.type !== type) return nav.toCloud();
  await libraryOf(provider).pages.reconnect();
  // After a reload the reader is there before the first tap, and only a tap allows this.
  const isWanted = get(settings).defaultFullscreen && !document.fullscreenElement;
  if (type === 'filesystem' && provider.isAuthenticated() && isWanted) void toggleFullScreen();
}
