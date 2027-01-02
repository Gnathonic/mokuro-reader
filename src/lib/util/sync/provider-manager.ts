import { derived, writable, type Readable } from 'svelte/store';
import type {
  LogoutOptions,
  LogoutResult,
  SyncProvider,
  ProviderType,
  ProviderStatus
} from './provider-interface';
import { cacheManager } from './cache-manager';
import { getConfiguredProviderType, clearActiveProviderKey } from './provider-detection';
import { cancelUploadsAtSignOut } from './upload-cancellation';
import {
  clearCloudBunkoMarkers,
  onCloudBunkoMarkerChange
} from '#lib/catalog/cloud-bunko-marker.js';
import { forgetStreamScope, lastStreamScope, streamScopeOf } from '#lib/catalog/stream-scope.js';
import { owePurge } from '#lib/reader/pages/purge-debts.js';

/**
 * How many times one `updateStatus()` call may recompute because a subscriber
 * re-entered it. See `updateStatus`.
 */
const MAX_RESTATE_PASSES = 5;

/** A sign-out waits this long for the streamed pages to go; the rest goes on behind it. */
const PURGE_WAIT_MS = 10_000;

export interface MultiProviderStatus {
  providers: Record<ProviderType, ProviderStatus | null>;
  hasAnyAuthenticated: boolean;
  needsAttention: boolean;
  currentProviderType: ProviderType | null;
}

/**
 * Provider Manager - Single Provider Design
 *
 * Manages ONE active cloud storage provider at a time.
 * Only one provider can be authenticated simultaneously.
 * Switching providers automatically logs out the previous one.
 */
class ProviderManager {
  // THE provider - only one can be active
  private currentProvider: SyncProvider | null = null;

  // Registry for looking up provider instances by type (they exist as singletons)
  private providerRegistry: Map<ProviderType, SyncProvider> = new Map();

  /** A `updateStatus()` is publishing right now — see that method's re-entrancy note. */
  private updatingStatus = false;
  /** A subscriber re-entered `updateStatus()` during that publish. */
  private statusRestateQueued = false;

  private statusStore = writable<MultiProviderStatus>({
    providers: {
      'google-drive': null,
      mega: null,
      webdav: null,
      filesystem: null,
      onedrive: null
    },
    hasAnyAuthenticated: false,
    needsAttention: false,
    currentProviderType: null
  });

  constructor() {
    // A cloud-direct Bunko's marker feeds every provider's
    // `serverCompilesMetadata` (`withCloudBunkoStatus` in each `getStatus`).
    // The snapshot below is only recomputed when asked, so a marker read that
    // changed the verdict — or a fresh marker expiring, on the marker store's
    // own timer — must ask: otherwise the gates that read this store
    // (`canProduceCatalog`, `hasWritableNonServerProvider`) keep the old answer.
    onCloudBunkoMarkerChange(() => this.updateStatus());

    // Check localStorage synchronously to set initial "configured" state
    // This prevents UI from showing "not connected" while waiting for async init
    const configuredProvider = getConfiguredProviderType();
    if (configuredProvider) {
      // Set initial status to show provider is configured but still initializing
      const initialStatus = this.statusStore;
      initialStatus.update((status) => ({
        ...status,
        providers: {
          ...status.providers,
          [configuredProvider]: {
            isAuthenticated: false, // Not yet connected
            hasStoredCredentials: true, // But we know it's configured
            needsAttention: false,
            statusMessage: 'Initializing...'
          }
        },
        hasAnyAuthenticated: false, // Not authenticated yet
        currentProviderType: configuredProvider
      }));
    }
  }

  /** Observable store for provider status */
  get status(): Readable<MultiProviderStatus> {
    return this.statusStore;
  }

  /**
   * Register a provider instance in the registry
   * This doesn't make it active - just makes it available for lookup
   * @param provider The provider instance to register
   */
  registerProvider(provider: SyncProvider): void {
    this.providerRegistry.set(provider.type, provider);
    this.updateStatus();
  }

  /**
   * Initialize by detecting any already-authenticated provider
   * Called once on app startup
   */
  initializeCurrentProvider(): void {
    if (this.currentProvider) return; // Already set

    // Check each registered provider to see if it's already authenticated
    for (const provider of this.providerRegistry.values()) {
      if (provider.isAuthenticated()) {
        this.setCurrentProvider(provider);
        console.log(`✅ Detected existing auth: ${provider.type}`);
        return;
      }
    }
  }

  /**
   * Set the current provider (THE provider)
   * Logs out the previous provider if switching — on THIS device only: a
   * switch never passes `everywhere`, so Google Drive's grant (which other
   * devices and a mokuro-bunko server may share) is never revoked by one.
   * @param provider The provider instance to make current
   */
  async setCurrentProvider(provider: SyncProvider): Promise<void> {
    // Logout previous provider if switching
    if (this.currentProvider && this.currentProvider.type !== provider.type) {
      console.log(`🔄 Switching from ${this.currentProvider.type} to ${provider.type}`);
      const scopes = streamScopesOf([this.currentProvider]);
      await cancelUploadsAtSignOut(this.currentProvider.type);
      try {
        await this.currentProvider.logout();
      } catch (error) {
        console.error(`Failed to logout ${this.currentProvider.type}:`, error);
      }
      if (scopes.includes(lastStreamScope() ?? '')) forgetStreamScope();
      void purgeStreamsOf(scopes);
    }

    // Set THE provider
    this.currentProvider = provider;

    // Update cache to use this provider's cache
    cacheManager.setActiveProvider(provider.type);

    this.updateStatus();
  }

  /**
   * Get THE current provider
   * @returns The active provider or null
   */
  getActiveProvider(): SyncProvider | null {
    // Only return if still authenticated
    return this.currentProvider?.isAuthenticated() ? this.currentProvider : null;
  }

  /**
   * Get provider instance by type (for login operations)
   * @param type Provider type
   */
  getProviderInstance(type: ProviderType): SyncProvider | undefined {
    return this.providerRegistry.get(type);
  }

  /**
   * Get provider instance by type, loading it dynamically if not registered yet.
   * Use this for login operations when the provider may not be loaded.
   * @param type Provider type
   * @returns The provider instance
   */
  async getOrLoadProvider(type: ProviderType): Promise<SyncProvider> {
    // Return existing provider if already registered
    const existing = this.providerRegistry.get(type);
    if (existing) {
      return existing;
    }

    // Lazy-load the provider module
    console.log(`🔧 Lazy-loading ${type} provider...`);
    const { loadProvider } = await import('./init-providers');
    const provider = await loadProvider(type);
    this.registerProvider(provider);
    console.log(`✅ ${type} provider loaded`);
    return provider;
  }

  /**
   * Check if any provider is authenticated
   */
  hasAnyAuthenticated(): boolean {
    return this.getActiveProvider() !== null;
  }

  /**
   * Logout the current provider — this device only, unless
   * `options.everywhere` (see `SyncProvider.logout`), which is passed through.
   * Answers what the signed-out provider's sign-out left behind, if it said:
   * the current provider's, or with none current, the configured one's —
   * the provider the cloud page shows (`publishStatus`), whose panel the
   * sign-out was asked from.
   */
  async logout(options?: LogoutOptions): Promise<LogoutResult> {
    let result: LogoutResult = {};
    const scopes = streamScopesOf(
      this.currentProvider ? [this.currentProvider] : this.providerRegistry.values()
    );
    // Of whichever provider: nobody is signed in after this.
    const last = lastStreamScope();
    if (last && !scopes.includes(last)) scopes.push(last);
    // Try the current provider first
    if (this.currentProvider) {
      await cancelUploadsAtSignOut(this.currentProvider.type);
      result = (await this.currentProvider.logout(options)) ?? {};
      this.currentProvider = null;
    } else {
      // currentProvider is null (e.g., connection failed on startup, or
      // Drive's token was cleared while its auth history was kept): the
      // cloud page still shows the configured provider. Call logout on all
      // registered providers to clear any stored credentials, and keep the
      // shown one's answer — dropping it would tell the user, say, that
      // Google was never reached when it confirmed the revoke.
      const shown = getConfiguredProviderType();
      for (const provider of this.providerRegistry.values()) {
        await cancelUploadsAtSignOut(provider.type);
        try {
          const answer = await provider.logout(options);
          if (provider.type === shown) result = answer ?? {};
        } catch {
          /* ignore */
        }
      }
    }

    // Always clear state — belt and suspenders
    cacheManager.clearAll();
    // The next account's library has its own marker (or none).
    clearCloudBunkoMarkers();
    clearActiveProviderKey();

    // Force-clear all provider credential keys from localStorage
    // in case provider.logout() missed something
    if (typeof localStorage !== 'undefined') {
      // WebDAV
      localStorage.removeItem('webdav_server_url');
      localStorage.removeItem('webdav_username');
      localStorage.removeItem('webdav_password');
      localStorage.removeItem('webdav_token');
      localStorage.removeItem('webdav_token_expires_at');
      localStorage.removeItem('webdav_token_endpoint');
      localStorage.removeItem('webdav_token_account');
      // MEGA
      localStorage.removeItem('mega_session');
      localStorage.removeItem('mega_email');
      localStorage.removeItem('mega_password');
      localStorage.removeItem('mega_folder_path');
      // OneDrive (MSAL's own msal.* cache entries are cleared by MSAL itself)
      localStorage.removeItem('onedrive_has_authenticated');
      localStorage.removeItem('onedrive_login_pending');
    }

    forgetStreamScope();
    this.updateStatus();
    await Promise.race([
      purgeStreamsOf(scopes),
      new Promise((resolve) => setTimeout(resolve, PURGE_WAIT_MS))
    ]);
    return result;
  }

  /**
   * Update the status store with current provider state
   *
   * RE-ENTRANCY. This ends in `statusStore.set`, which runs every subscriber
   * SYNCHRONOUSLY before returning. A subscriber that reacts by touching
   * provider state calls back in here from inside that `set` — and without a
   * guard the nested call publishes, runs the same subscribers again, and
   * recurses until the stack blows, with nothing in the UI to say why. No
   * subscriber does that today, but the store is public and the cost of the
   * guard is two booleans.
   *
   * A re-entrant call is not DROPPED, because the state it was reporting is
   * real and may post-date the snapshot already being published: it is
   * recorded and the outer call recomputes, at most `MAX_RESTATE_PASSES`
   * times. Past that the subscriber is publishing faster than it can be
   * satisfied, which is a bug in the subscriber, so the last snapshot stands
   * and it is said out loud once instead of hanging the tab.
   */
  updateStatus(): void {
    if (this.updatingStatus) {
      this.statusRestateQueued = true;
      return;
    }

    this.updatingStatus = true;
    try {
      for (let pass = 0; pass < MAX_RESTATE_PASSES; pass++) {
        this.statusRestateQueued = false;
        this.publishStatus();
        if (!this.statusRestateQueued) return;
      }
      console.warn(
        `[ProviderManager] Status update still being re-entered after ${MAX_RESTATE_PASSES} passes; ` +
          'a status subscriber is changing provider state on every notification.'
      );
    } finally {
      this.updatingStatus = false;
      this.statusRestateQueued = false;
    }
  }

  /** One snapshot, computed and published. Only `updateStatus` may call this. */
  private publishStatus(): void {
    // Use current provider type if set, otherwise check localStorage
    // This ensures UI shows the configured provider even before it finishes loading
    const currentProviderType = this.currentProvider?.type ?? getConfiguredProviderType();

    const status: MultiProviderStatus = {
      providers: {
        'google-drive': null,
        mega: null,
        webdav: null,
        filesystem: null,
        onedrive: null
      },
      hasAnyAuthenticated: false,
      needsAttention: false,
      currentProviderType
    };

    // Update status for all registered providers (shows their individual states)
    for (const provider of this.providerRegistry.values()) {
      status.providers[provider.type] = provider.getStatus();
    }

    status.hasAnyAuthenticated = this.hasAnyAuthenticated();
    status.needsAttention = this.currentProvider?.getStatus().needsAttention ?? false;

    this.statusStore.set(status);
  }
}

/**
 * Whose streamed pages these sign-outs must remove. Asked BEFORE `logout()`:
 * after it no provider knows its account. The last account counts for a provider
 * that cannot name its own any more (an expired session) or not yet (Drive).
 */
function streamScopesOf(providers: Iterable<SyncProvider>): string[] {
  const scopes = new Set<string>();
  const last = lastStreamScope();
  for (const provider of providers) {
    try {
      const scope = streamScopeOf(provider);
      if (scope) scopes.add(scope);
    } catch (error) {
      console.warn(`Account of ${provider.type} not known at its sign-out:`, error);
    }
    if (last?.startsWith(`${provider.type}:`)) scopes.add(last);
  }
  return [...scopes];
}

/** Never fails a sign-out: what stays is written down and goes at the next start. */
async function purgeStreamsOf(scopes: string[]): Promise<void> {
  if (scopes.length === 0) return;
  try {
    owePurge(scopes);
    const { purgeStreams } = await import('#lib/reader/pages/index.js');
    await purgeStreams(scopes);
  } catch (error) {
    console.warn('Streamed pages of the signed-out account not removed yet:', error);
  }
}

export const providerManager = new ProviderManager();

/**
 * The active provider's type on its own.
 *
 * `status` emits a fresh OBJECT on every auth-state change, so anything joined on
 * it recomputes constantly; deriving the primitive lets Svelte's `safe_not_equal`
 * dedupe by value (same reasoning as `preferredTitleLanguage` in settings.ts).
 *
 * The catalog joins this to decide whose cached `catalog.json` names may be
 * shown: only one provider is ever connected, so rows fetched from another
 * account name series this device cannot fetch.
 */
export const activeProviderType: Readable<ProviderType | null> = derived(
  providerManager.status,
  ($status) => $status.currentProviderType
);
