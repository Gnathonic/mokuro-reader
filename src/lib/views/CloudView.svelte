<script lang="ts">
  import { miscSettings, updateMiscSetting } from '#lib/settings/misc.js';

  import { promptConfirmation, showSnackbar, showWebDAVError } from '#lib/util/index.js';
  import { unifiedCloudManager } from '#lib/util/sync/unified-cloud-manager.js';
  import { forgetStreamScope } from '#lib/catalog/stream-scope.js';
  import { isVolumeInstalled } from '#lib/catalog/volume-state.js';
  import {
    ProviderError,
    type ProviderType,
    type StorageQuota
  } from '#lib/util/sync/provider-interface.js';
  import { backupQueue } from '#lib/util/backup-queue.js';
  import { Alert, Badge, Button, Modal, Radio, Toggle, Spinner } from 'flowbite-svelte';
  import { onMount } from 'svelte';
  import { GoogleSolid, InfoCircleSolid } from 'flowbite-svelte-icons';
  import { catalog } from '#lib/catalog/index.js';
  import type { VolumeMetadata } from '#lib/types/index.js';

  // Import multi-provider sync
  // Note: Provider instances are lazy-loaded via providerManager.getOrLoadProvider()
  import { providerManager } from '#lib/util/sync/index.js';
  import { queueVolumesFromCloudFiles } from '#lib/util/download-queue.js';
  import { cacheManager } from '#lib/util/sync/cache-manager.js';
  import { notListed } from '#lib/util/sync/not-listed.js';
  import { isFilesystemProviderSupported } from '#lib/util/sync/providers/filesystem/feature-detect.js';
  import { PROVIDER_LABELS } from '#lib/util/sync/provider-display.js';
  import { isLoginCancelled } from '#lib/util/sync/provider-interface.js';
  import { isInCloudAsPages } from '#lib/util/page-folder-controls.js';
  import { signInAsked } from '#lib/util/sync/library-access.js';
  import { reconcileMissingMetadataFiles } from '#lib/metadata/series-file-sync.js';
  import { backendAuthEnabled } from '#lib/util/sync/providers/google-drive/auth-backend.js';
  import { parseCloudLinkPrefill, type CloudLinkPrefill } from '#lib/util/link-safety.js';
  import { preloadGoogleScripts } from '#lib/util/sync/providers/google-drive/google-scripts.js';

  const CLOUD_ROOT_FOLDER = 'mokuro-reader';

  // Get store references for auto-subscription
  const providerStatusStore = providerManager.status;
  const cacheIsFetchingStore = cacheManager.isFetchingState;

  // Use Svelte's derived runes for automatic store subscriptions
  let cacheIsFetching = $derived($cacheIsFetchingStore);

  // Reactive provider authentication checks - now using provider manager for all providers
  // Use derived to reactively compute auth states from the status store
  let googleDriveAuth = $derived(
    $providerStatusStore.providers['google-drive']?.isAuthenticated || false
  );
  let megaAuth = $derived($providerStatusStore.providers['mega']?.isAuthenticated || false);
  let webdavAuth = $derived($providerStatusStore.providers['webdav']?.isAuthenticated || false);
  let webdavIsReadOnly = $derived($providerStatusStore.providers['webdav']?.isReadOnly || false);
  let webdavNeedsAttention = $derived(
    $providerStatusStore.providers['webdav']?.needsAttention || false
  );
  let filesystemAuth = $derived(
    $providerStatusStore.providers['filesystem']?.isAuthenticated || false
  );
  let filesystemNeedsReconnect = $derived(
    ($providerStatusStore.providers['filesystem']?.hasStoredCredentials ?? false) &&
      !($providerStatusStore.providers['filesystem']?.isAuthenticated ?? false)
  );

  let filesystemLoading = $state(false);
  let filesystemSupported = $state(false);

  let onedriveAuth = $derived($providerStatusStore.providers['onedrive']?.isAuthenticated || false);
  let onedriveNeedsAttention = $derived(
    $providerStatusStore.providers['onedrive']?.needsAttention || false
  );
  let onedriveLoading = $state(false);

  // Use active_cloud_provider key (via currentProviderType) for UI state
  // This properly clears on logout unlike hasStoredCredentials
  let currentProvider = $derived<ProviderType | null>($providerStatusStore.currentProviderType);
  // "Action Required" and "Initializing..." already say why nothing syncs.
  let showNotSynced = $derived.by(() => {
    const status = currentProvider && $providerStatusStore.providers[currentProvider];
    return (
      !!status && $notListed === currentProvider && status.isAuthenticated && !status.needsAttention
    );
  });

  // A WebDAV session flagged for attention but NOT authenticated has no usable
  // connection (its password was rejected or cleared, and we no longer fall
  // back to an anonymous read-only session). Route it to the selection screen
  // so the pre-filled login form is reachable, instead of a connected UI whose
  // only WebDAV action would be "Log out".
  let webdavNeedsReLogin = $derived(
    currentProvider === 'webdav' && webdavNeedsAttention && !webdavAuth
  );

  // "Sign in" in the reader: these two sign in with a form, which the connected
  // provider UI does not have.
  let signInWithForm = $derived(
    (currentProvider === 'webdav' || currentProvider === 'mega') &&
      $signInAsked === currentProvider &&
      !!$providerStatusStore.providers[currentProvider]?.needsAttention
  );

  // Show the connected provider UI only for a usable session.
  let hasAnyProvider = $derived(currentProvider !== null && !webdavNeedsReLogin && !signInWithForm);

  // Sync/Backup/Profile actions are pointless while the session is unusable —
  // mirror the webdav read-only gate for the two reconnect states.
  let providerActionsUnavailable = $derived(
    (currentProvider === 'webdav' && webdavIsReadOnly) ||
      (currentProvider === 'filesystem' && filesystemNeedsReconnect) ||
      (currentProvider === 'onedrive' && onedriveNeedsAttention)
  );

  // Without a client id the OneDrive login can only throw — hide the option.
  const onedriveConfigured = !!import.meta.env.VITE_ONEDRIVE_CLIENT_ID;
  // Drive through the auth backend: one sign-in, then silent renewals — no
  // hourly re-auth to describe or to switch on.
  const gdriveStaysSignedIn = backendAuthEnabled();

  // Provider display names (shared module keeps all provider maps in sync)
  const providerNames: Record<ProviderType, string> = PROVIDER_LABELS;

  // Provider info. Free tiers as of 2026-11.
  const providerInfo = {
    'google-drive': {
      items: ['15GB free (shared with Gmail)', 'Only sees files this app saves']
    },
    mega: {
      items: ['20GB free', 'End-to-end encrypted', 'Two-factor sign-in']
    },
    webdav: {
      items: [
        'Mokuro-Bunko, Nextcloud, a NAS, or any WebDAV server',
        'Other servers need CORS enabled'
      ]
    },
    filesystem: {
      items: ['A folder on this device', 'Offline, no account', 'Chromium browsers only']
    },
    onedrive: {
      items: ['5GB free (shared with Outlook)', 'Personal or work/school accounts']
    }
  };

  // Google Drive login state
  let googleDriveLoading = $state(false);

  // MEGA login state
  let megaEmail = $state('');
  let megaPassword = $state('');
  let megaLoading = $state(false);
  let megaTwoFactorCode = $state('');
  let megaNeeds2fa = $state(false);
  let megaNeedsReLogin = $state(false);

  // WebDAV login state
  let webdavUrl = $state('');
  let webdavUsername = $state('');
  let webdavPassword = $state('');
  let webdavLoading = $state(false);
  // Whether the WebDAV login form is expanded on the selection screen.
  let webdavFormOpen = $state(false);
  // What a `#/cloud?server=…` link put into (or was refused from) the form.
  let linkPrefill = $state<CloudLinkPrefill | null>(null);
  // The banner names the linked server while the field still holds it; once the
  // user types their own address it is no longer the link's.
  let linkPrefilledHost = $derived(
    linkPrefill?.server && webdavUrl === linkPrefill.server.url ? linkPrefill.server.host : null
  );

  // Auto-open the (pre-filled) form when a session needs re-login, so the
  // password field is right there instead of behind a collapsed row.
  $effect(() => {
    if (webdavNeedsReLogin || (signInWithForm && currentProvider === 'webdav')) {
      webdavFormOpen = true;
    }
  });
  $effect(() => {
    if (!signInWithForm || currentProvider !== 'mega') return;
    megaNeedsReLogin = true;
    document.getElementById('mega-login-form')?.classList.remove('hidden');
    megaEmail ||= providerManager.getProviderInstance('mega')?.getLastUsername?.() ?? '';
  });

  // Storage quota state
  let storageQuota = $state<StorageQuota | null>(null);
  let quotaLoading = $state(false);

  /**
   * Format bytes to human-readable string
   */
  function formatBytes(bytes: number): string {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }

  /**
   * Fetch storage quota from the active provider
   */
  async function fetchStorageQuota() {
    const provider = providerManager.getActiveProvider();
    if (!provider) return;

    quotaLoading = true;
    try {
      storageQuota = await provider.getStorageQuota();
    } catch (error) {
      console.error('Failed to fetch storage quota:', error);
      storageQuota = null;
    } finally {
      quotaLoading = false;
    }
  }

  // Reactively fetch storage quota when provider auth state changes
  $effect(() => {
    // Track auth state for any provider
    const isAuthenticated =
      googleDriveAuth || megaAuth || webdavAuth || filesystemAuth || onedriveAuth;

    if (isAuthenticated) {
      fetchStorageQuota();
    } else {
      storageQuota = null;
    }
  });

  // Use constants from the google-drive utility
  const type = 'application/json';

  // Error handler for Google Drive operations
  function handleDriveError(error: unknown, context: string): void {
    console.error(`Google Drive error (${context}):`, error);
    const message = error instanceof Error ? error.message : 'Unknown error';
    showSnackbar(`Failed ${context}: ${message}`);
  }

  // Function to clear service worker cache for Google Drive downloads
  async function clearServiceWorkerCache() {
    if ('caches' in window) {
      try {
        console.log('Clearing service worker cache for Google Drive downloads...');

        // Get all cache keys
        const cacheKeys = await caches.keys();
        console.log('Found caches:', cacheKeys);

        for (const cacheName of cacheKeys) {
          const cache = await caches.open(cacheName);

          // Get all cache entries
          const requests = await cache.keys();
          console.log(`Cache ${cacheName} has ${requests.length} entries`);

          // Filter for Google Drive API requests
          const driveRequests = requests.filter(
            (request) =>
              request.url.includes('googleapis.com/drive') || request.url.includes('alt=media')
          );

          console.log(
            `Found ${driveRequests.length} Google Drive API requests in cache ${cacheName}`
          );

          // Delete each Google Drive API request from the cache
          for (const request of driveRequests) {
            console.log(`Deleting cached request: ${request.url}`);
            await cache.delete(request);
          }
        }

        console.log('Service worker cache cleared for Google Drive downloads');
      } catch (error) {
        console.error('Error clearing service worker cache:', error);
      }
    }
  }

  async function createPicker() {
    try {
      // Lazy-load Google Drive provider for file picker functionality
      const provider = await providerManager.getOrLoadProvider('google-drive');
      if (!provider.showFilePicker) {
        throw new Error('File picker is not supported by this provider');
      }

      // Use provider's file picker - it handles all the Drive-specific logic
      const pickedFiles = await provider.showFilePicker();

      if (pickedFiles.length === 0) {
        return; // User cancelled or no files selected
      }

      // Look up files in cache - it has proper paths with parent folders
      const cloudFiles = pickedFiles
        .map((picked) => unifiedCloudManager.getCloudVolume(picked.id))
        .filter((f): f is NonNullable<typeof f> => f != null);

      if (cloudFiles.length === 0) {
        showSnackbar('Selected files not found in cloud cache. Try refreshing.');
        return;
      }

      // Queue volumes for download via the unified queue system
      queueVolumesFromCloudFiles(cloudFiles);

      showSnackbar(
        `Queued ${cloudFiles.length} file${cloudFiles.length === 1 ? '' : 's'} for download`
      );
    } catch (error) {
      handleDriveError(error, 'selecting files');
    }
  }

  // For backward compatibility with the button in the cloud page
  async function performSync() {
    const result = await unifiedCloudManager.syncProgress();
    if (result.failed > 0) {
      throw new Error(result.results[0]?.error || 'Sync failed');
    }
  }

  async function triggerGoogleReauth() {
    const provider = providerManager.getProviderInstance('google-drive');
    if (!provider) {
      throw new Error('Google Drive provider is not loaded');
    }
    if (provider.reauthenticate) {
      await provider.reauthenticate();
      return;
    }
    await provider.login();
  }

  /**
   * Common post-login handler for all providers
   * Automatically syncs progress after successful login
   * (Storage quota is fetched reactively via $effect when auth state changes)
   */
  async function handlePostLogin() {
    try {
      await performSync();
    } catch (error) {
      // Silently catch sync errors - don't block successful login
      console.error('Post-login sync failed:', error);
    }
  }

  onMount(async () => {
    // The Drive Connect button below needs gapi and GIS on the page BEFORE it
    // is clicked: the click's user activation has to reach the GIS popup, and
    // waiting for two script downloads inside the handler spends it. (With the
    // auth backend, Connect leaves for Google's page instead — on sticky
    // activation — but still brings up the Drive client, gapi, first.)
    preloadGoogleScripts();
    filesystemSupported = isFilesystemProviderSupported();
    // Clear service worker cache for Google Drive downloads only when Google Drive is active
    if (providerManager.getActiveProvider()?.type === 'google-drive') {
      clearServiceWorkerCache();
    }
    // Storage quota is fetched reactively via $effect when auth state changes

    // Deep-link prefill (#/cloud?server=...&username=...). It only FILLS the
    // form — never submits it, never supplies a password — and only with an
    // https address (or plain http on this device): a LAN http server is fine
    // when the user types it, but a link must not aim their password at one.
    // Whatever was filled is announced in a banner above the form.
    linkPrefill = parseCloudLinkPrefill(window.location.hash);
    if (linkPrefill?.server) webdavUrl = linkPrefill.server.url;
    if (linkPrefill?.username) webdavUsername = linkPrefill.username;
    if (linkPrefill?.server || linkPrefill?.refused) webdavFormOpen = true;

    // Pre-fill WebDAV form fields from localStorage directly instead of eagerly
    // loading the entire WebDAV provider bundle on every CloudView mount.
    if (!webdavUrl) {
      const lastUrl = localStorage.getItem('webdav_server_url');
      if (lastUrl) webdavUrl = lastUrl;
    }
    if (!webdavUsername) {
      const lastUsername = localStorage.getItem('webdav_username');
      if (lastUsername) webdavUsername = lastUsername;
    }

    // Pre-fill MEGA email from localStorage (or already-loaded provider) without
    // eagerly importing `megajs` when MEGA isn't active.
    const activeProvider = providerManager.getActiveProvider();
    const loadedMega = activeProvider?.type === 'mega' ? activeProvider : null;
    if (loadedMega) {
      const lastEmail = loadedMega.getLastUsername?.();
      if (!megaEmail && lastEmail) megaEmail = lastEmail;
      if (loadedMega.getStatus().needsAttention) {
        megaNeedsReLogin = true;
        const megaForm = document.getElementById('mega-login-form');
        if (megaForm) megaForm.classList.remove('hidden');
      }
    } else if (!megaEmail) {
      let lastEmail: string | null = null;
      const sessionRaw = localStorage.getItem('mega_session');
      if (sessionRaw) {
        try {
          lastEmail = JSON.parse(sessionRaw)?.options?.email ?? null;
        } catch {
          /* ignore */
        }
      }
      lastEmail = lastEmail ?? localStorage.getItem('mega_email');
      if (lastEmail) megaEmail = lastEmail;
    }
  });

  // Google Drive handlers
  async function handleGoogleDriveLogin() {
    googleDriveLoading = true;
    try {
      // Lazy-load Google Drive provider and login (handles OAuth popup + waiting + key setting)
      const googleDriveProvider = await providerManager.getOrLoadProvider('google-drive');
      // It may be another account, which only the listing will tell.
      forgetStreamScope();
      await googleDriveProvider.login();

      // Set as current provider (auto-logs out any other provider)
      await providerManager.setCurrentProvider(googleDriveProvider);

      // Populate unified cache for rest of app to use
      showSnackbar('Connected to Google Drive - loading cloud data...');
      await unifiedCloudManager.fetchAllCloudVolumes();

      // Update status after cache loads to ensure UI shows "Connected"
      providerManager.updateStatus();
      showSnackbar('Google Drive connected');

      // Automatically sync after login
      await handlePostLogin();
    } catch (error) {
      // Back from Google's sign-in page without signing in: nothing failed.
      if (isLoginCancelled(error)) return;
      const message = error instanceof Error ? error.message : 'Login failed';
      showSnackbar(message);
    } finally {
      googleDriveLoading = false;
    }
  }

  // MEGA handlers
  async function handleMegaLogin() {
    megaLoading = true;
    try {
      const megaProvider = await providerManager.getOrLoadProvider('mega');
      await megaProvider.login({
        email: megaEmail,
        password: megaPassword,
        secondFactorCode: megaNeeds2fa ? megaTwoFactorCode : undefined
      });

      await providerManager.setCurrentProvider(megaProvider);

      showSnackbar('Connected to MEGA - loading cloud data...');
      await unifiedCloudManager.fetchAllCloudVolumes();

      providerManager.updateStatus();
      showSnackbar('MEGA connected');

      // Clear form + 2FA/reconnect state
      megaEmail = '';
      megaPassword = '';
      megaTwoFactorCode = '';
      megaNeeds2fa = false;
      megaNeedsReLogin = false;

      await handlePostLogin();
    } catch (error) {
      if (error && (error as { code?: string }).code === 'MFA_REQUIRED') {
        // Reveal the 2FA field and keep email/password so the user just adds the code.
        megaNeeds2fa = true;
        showSnackbar('Enter your MEGA two-factor authentication code');
      } else {
        const message = error instanceof Error ? error.message : 'Unknown error';
        showSnackbar(message);
      }
    } finally {
      megaLoading = false;
    }
  }

  async function handleFilesystemLogin() {
    filesystemLoading = true;
    try {
      const provider = await providerManager.getOrLoadProvider('filesystem');
      await provider.login();
      await providerManager.setCurrentProvider(provider);
      showSnackbar('Connected to local folder - loading data...');
      await unifiedCloudManager.fetchAllCloudVolumes();
      providerManager.updateStatus();
      showSnackbar('Local folder connected');
      await handlePostLogin();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      showSnackbar(message);
    } finally {
      filesystemLoading = false;
    }
  }

  async function handleOneDriveLogin() {
    onedriveLoading = true;
    try {
      const provider = await providerManager.getOrLoadProvider('onedrive');
      await provider.login();
      await providerManager.setCurrentProvider(provider);
      showSnackbar('Connected to OneDrive - loading data...');
      await unifiedCloudManager.fetchAllCloudVolumes();
      providerManager.updateStatus();
      showSnackbar('OneDrive connected');
      await handlePostLogin();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      showSnackbar(message);
    } finally {
      onedriveLoading = false;
    }
  }

  async function handleOneDriveReconnect() {
    onedriveLoading = true;
    try {
      const provider = await providerManager.getOrLoadProvider('onedrive');
      if (!provider.reauthenticate) {
        throw new Error('Provider does not support reconnect');
      }
      await provider.reauthenticate();
      providerManager.updateStatus();
      showSnackbar('OneDrive reconnected');
      await unifiedCloudManager.fetchAllCloudVolumes();
      await handlePostLogin();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Reconnect failed';
      showSnackbar(message);
    } finally {
      onedriveLoading = false;
    }
  }

  async function handleFilesystemReconnect() {
    filesystemLoading = true;
    try {
      const provider = await providerManager.getOrLoadProvider('filesystem');
      if (!provider.reauthenticate) {
        throw new Error('Provider does not support reconnect');
      }
      await provider.reauthenticate();
      await providerManager.setCurrentProvider(provider);
      providerManager.updateStatus();
      showSnackbar('Local folder reconnected');
      await unifiedCloudManager.fetchAllCloudVolumes();
      await handlePostLogin();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Reconnect failed';
      showSnackbar(message);
    } finally {
      filesystemLoading = false;
    }
  }

  // "Sign out everywhere…" (Google Drive only): the confirmation modal.
  let signOutEverywhereOpen = $state(false);

  async function confirmSignOutEverywhere() {
    signOutEverywhereOpen = false;
    await handleLogout({ everywhere: true });
  }

  // Unified logout handler - all providers use providerManager.logout()
  // (Storage quota is cleared reactively via $effect when auth state changes).
  // Plain "Log out" signs out THIS device only. `everywhere` (Drive's
  // confirmed "Sign out everywhere…") also revokes the Google grant, which
  // every other device and any mokuro-bunko server signed in through it share.
  async function handleLogout(options: { everywhere?: boolean } = {}) {
    const provider = currentProvider;
    const everywhere = provider === 'google-drive' && options.everywhere === true;

    // Use providerManager.logout() for all providers
    // This properly clears currentProvider, active_cloud_provider key, and updates status
    const result = await providerManager.logout(everywhere ? { everywhere: true } : undefined);

    // Provider-specific cleanup
    if (provider === 'mega') {
      megaEmail = '';
      megaPassword = '';
      megaTwoFactorCode = '';
      megaNeeds2fa = false;
      megaNeedsReLogin = false;
      showSnackbar('Logged out of MEGA');
    } else if (provider === 'webdav') {
      webdavPassword = '';
      showSnackbar('Logged out of WebDAV');
    } else if (provider === 'google-drive') {
      if (everywhere && result?.revoked) {
        showSnackbar('Signed out of Google Drive everywhere');
      } else if (everywhere && result?.pendingEverywhere) {
        // Never got through (offline, the backend down): queued, and
        // replayed before this browser's next sign-in.
        showSnackbar(
          'Signed out of Google Drive on this device. Signing out everywhere will finish the next time you connect here, or remove access now at myaccount.google.com/permissions.',
          10_000
        );
      } else if (everywhere) {
        // Google never confirmed the revoke, and nothing will retry it: the
        // other devices (and any mokuro-bunko server) are still signed in.
        showSnackbar(
          'Signed out of Google Drive on this device, but Google could not be reached to end the other sign-ins. Remove access at myaccount.google.com/permissions.',
          10_000
        );
      } else if (result?.copyMayStillWork) {
        // The session was not tied to this device (or the server does not
        // check that), so a copy of it taken earlier could still be used.
        showSnackbar(
          "Logged out of Google Drive on this device. This sign-in wasn't tied to this device, so a copy of it could still work. Use Sign out everywhere to end it for sure.",
          10_000
        );
      } else {
        showSnackbar('Logged out of Google Drive on this device');
      }
    } else if (provider === 'filesystem') {
      showSnackbar('Local folder disconnected');
    } else if (provider === 'onedrive') {
      showSnackbar('Logged out of OneDrive');
    }
  }

  async function handleProviderSync() {
    // Use unified sync service - handles merge logic, deletion tracking, and tombstone purging
    // (read progress, series reading state, AND settings profiles - one sync
    // action does all three now, so its snackbar names all three).
    const result = await unifiedCloudManager.syncProgress();
    if (result.totalProviders === 0) {
      // No authenticated provider (e.g. a WebDAV session whose password was
      // rejected). Don't report a phantom success — prompt re-login.
      showSnackbar('Not connected — please sign in again');
    } else if (result.failed > 0) {
      const message = result.results[0]?.error || 'Unknown error';
      showSnackbar(`Sync failed: ${message}`);
    } else {
      showSnackbar('Synced read progress and profiles');
    }
  }

  // "Refresh file list": the only way to list a library again by hand, for files
  // that were added past the app. Its own flag keeps the buttons where they are.
  let refreshingList = $state(false);

  /** When Drive last listed: it publishes nothing for a listing that found nothing new. */
  async function driveListedAt(): Promise<number | null> {
    if (currentProvider !== 'google-drive') return null;
    const { driveFilesCache } =
      await import('#lib/util/sync/providers/google-drive/drive-files-cache.js');
    return driveFilesCache.getLastFetchTime();
  }

  async function refreshFileList() {
    refreshingList = true;
    // A listing that failed keeps its error to itself, and publishes nothing.
    let emissions = 0;
    const stop = cacheManager.library.subscribe(() => emissions++);
    const before = emissions;
    try {
      const driveBefore = await driveListedAt();
      await unifiedCloudManager.fetchAllCloudVolumes({ lookAgain: true });
      const listed = emissions > before || (await driveListedAt()) !== driveBefore;
      showSnackbar(
        listed
          ? 'File list refreshed'
          : 'Could not refresh the file list. Check your connection and try again.'
      );
    } catch (error) {
      console.error('Refreshing the file list failed:', error);
      showSnackbar('Could not refresh the file list. Check your connection and try again.');
    } finally {
      stop();
      refreshingList = false;
    }
  }

  // WebDAV handlers
  async function handleWebDAVLogin() {
    webdavLoading = true;
    const attemptedUrl = webdavUrl; // Capture URL before clearing
    try {
      // Lazy-load WebDAV provider
      const webdavProvider = await providerManager.getOrLoadProvider('webdav');
      await webdavProvider.login({
        serverUrl: webdavUrl,
        username: webdavUsername,
        password: webdavPassword
      });

      // Set as current provider (auto-logs out any other provider)
      await providerManager.setCurrentProvider(webdavProvider);

      // Populate unified cache for rest of app to use
      showSnackbar('Connected to WebDAV - loading cloud data...');
      await unifiedCloudManager.fetchAllCloudVolumes();
      showSnackbar('WebDAV connected');

      // Clear form and trigger reactivity
      webdavUrl = '';
      webdavUsername = '';
      webdavPassword = '';

      // Automatically sync after login
      await handlePostLogin();
    } catch (error) {
      // Show detailed error modal for WebDAV errors
      if (error instanceof ProviderError && error.providerType === 'webdav') {
        showWebDAVError(
          error.webdavErrorType || 'unknown',
          error.message,
          attemptedUrl,
          () => handleWebDAVLogin() // Retry callback
        );
      } else {
        // Fallback for non-ProviderError
        const message = error instanceof Error ? error.message : 'Unknown error';
        showWebDAVError('unknown', message, attemptedUrl, () => handleWebDAVLogin());
      }
    } finally {
      webdavLoading = false;
    }
  }

  // Browser detection and settings URL generation

  async function backupAllSeries() {
    // Get default provider
    const provider = unifiedCloudManager.getDefaultProvider();
    if (!provider) {
      showSnackbar('Please connect to a cloud storage provider first');
      return;
    }

    // Get all volumes from catalog
    const allVolumes: VolumeMetadata[] = [];
    if ($catalog) {
      for (const series of $catalog) {
        allVolumes.push(...series.volumes);
      }
    }

    if (allVolumes.length === 0) {
      showSnackbar('No volumes to backup');
      return;
    }

    // Filter out already backed up volumes — and volumes with nothing to
    // upload (cloud placeholders and metadata-only rows), so the count the
    // snackbar reports matches what the queue actually took.
    const volumesToBackup = allVolumes.filter(
      (vol) =>
        isVolumeInstalled(vol) &&
        !unifiedCloudManager.existsInCloud(vol.series_title, vol.volume_title) &&
        !isInCloudAsPages(vol)
    );

    const skippedCount = allVolumes.length - volumesToBackup.length;

    if (volumesToBackup.length === 0) {
      // The archives are all up there, but the folders can still be missing the
      // `series.json`/`catalog.json` that nothing ever wrote for them — an older
      // build's upload, or facts set before this device was connected. The
      // backup run is the only producer that would fix it, and it never starts
      // from here, so back the metadata files off the current listing instead.
      void reconcileMissingMetadataFiles();
      showSnackbar('All volumes already backed up');
      return;
    }

    // The queue gives the one notice (what it added, and what it skipped):
    // a snackbar shown here would erase its skip notice.
    backupQueue.queueSeriesVolumesForBackup(volumesToBackup, provider, undefined, {
      alreadyBackedUp: skippedCount
    });
  }
</script>

<svelte:head>
  <title>Cloud</title>
</svelte:head>

<div class="h-[90svh] p-2">
  {#if !hasAnyProvider}
    <!-- Provider Selection Screen (like sign-in options) -->
    <div class="flex justify-center pt-0 sm:pt-20">
      <div class="w-full max-w-md">
        <h2 class="mb-8 text-center text-2xl font-semibold">Choose a Cloud Storage Provider</h2>

        <div class="flex flex-col gap-3">
          <!-- Google Drive Option -->
          <button
            class="border-opacity-50 w-full rounded-lg border border-gray-700 p-6 transition-colors hover:bg-gray-800 disabled:cursor-not-allowed disabled:opacity-50"
            onclick={handleGoogleDriveLogin}
            disabled={googleDriveLoading}
          >
            <div class="flex items-center gap-4">
              {#if googleDriveLoading}
                <Spinner size="8" />
              {:else}
                <GoogleSolid size="xl" />
              {/if}
              <div class="flex-1 text-left">
                <div class="text-lg font-semibold">Google Drive</div>
                <div class="text-sm text-gray-400">15GB free</div>
              </div>
            </div>
          </button>

          <!-- MEGA Option -->
          <button
            class="border-opacity-50 w-full rounded-lg border border-gray-700 p-6 transition-colors hover:bg-gray-800"
            onclick={() => {
              // Show MEGA login form
              const megaForm = document.getElementById('mega-login-form');
              if (megaForm) megaForm.classList.toggle('hidden');
            }}
          >
            <div class="flex items-center gap-4">
              <div class="flex h-8 w-8 items-center justify-center text-2xl">M</div>
              <div class="flex-1 text-left">
                <div class="text-lg font-semibold">MEGA</div>
                <div class="text-sm text-gray-400">20GB free • End-to-end encrypted</div>
              </div>
            </div>
          </button>

          <div id="mega-login-form" class="hidden pr-4 pb-4 pl-12">
            {#if megaNeedsReLogin}
              <p class="mb-3 text-sm text-amber-400">
                Your MEGA session expired — sign in again to reconnect.
              </p>
            {/if}
            <form
              onsubmit={(e) => {
                e.preventDefault();
                handleMegaLogin();
              }}
              class="flex flex-col gap-3"
            >
              <input
                type="email"
                bind:value={megaEmail}
                placeholder="Email"
                required
                class="rounded-lg border border-gray-600 bg-gray-700 p-2.5 text-sm text-white"
              />
              <input
                type="password"
                bind:value={megaPassword}
                placeholder="Password"
                required
                class="rounded-lg border border-gray-600 bg-gray-700 p-2.5 text-sm text-white"
              />
              {#if megaNeeds2fa}
                <input
                  type="text"
                  inputmode="numeric"
                  autocomplete="one-time-code"
                  required
                  maxlength="6"
                  bind:value={megaTwoFactorCode}
                  placeholder="6-digit 2FA code"
                  class="rounded-lg border border-amber-600 bg-gray-700 p-2.5 text-sm text-white"
                />
              {/if}
              <Button type="submit" disabled={megaLoading} color="blue" size="sm">
                {megaLoading
                  ? 'Connecting...'
                  : megaNeeds2fa
                    ? 'Verify & Connect'
                    : 'Connect to MEGA'}
              </Button>
            </form>
          </div>

          <!-- OneDrive Option (hidden unless VITE_ONEDRIVE_CLIENT_ID is configured) -->
          {#if onedriveConfigured}
            <button
              class="border-opacity-50 w-full rounded-lg border border-gray-700 p-6 transition-colors hover:bg-gray-800 disabled:cursor-not-allowed disabled:opacity-50"
              onclick={handleOneDriveLogin}
              disabled={onedriveLoading}
            >
              <div class="flex items-center gap-4">
                <div class="flex h-8 w-8 items-center justify-center text-2xl">O</div>
                <div class="flex-1 text-left">
                  <div class="text-lg font-semibold">OneDrive</div>
                  <div class="text-sm text-gray-400">5GB free • Personal or work/school</div>
                </div>
              </div>
            </button>
          {/if}

          <!-- WebDAV Option -->
          <button
            class="border-opacity-50 w-full rounded-lg border border-gray-700 p-6 transition-colors hover:bg-gray-800"
            onclick={() => {
              webdavFormOpen = !webdavFormOpen;
            }}
          >
            <div class="flex items-center gap-4">
              <div class="flex h-8 w-8 items-center justify-center text-2xl">W</div>
              <div class="flex-1 text-left">
                <div class="text-lg font-semibold">WebDAV</div>
                <div class="text-sm text-gray-400">Mokuro-Bunko, Nextcloud, NAS</div>
              </div>
            </div>
          </button>

          <div id="webdav-login-form" class:hidden={!webdavFormOpen} class="pr-4 pb-4 pl-12">
            {#if linkPrefilledHost}
              <div
                class="mb-3 rounded-lg border border-amber-500 bg-amber-900/30 p-3 text-sm text-amber-200"
                data-testid="webdav-link-prefill"
                role="status"
              >
                This server address was filled in from a link:
                <span class="font-mono font-semibold break-words text-white">
                  {linkPrefilledHost}
                </span>. Only sign in if you know and trust this server — the password you enter is
                sent to it.
              </div>
            {:else if linkPrefill?.refused}
              <div
                class="mb-3 rounded-lg border border-amber-500 bg-amber-900/30 p-3 text-sm text-amber-200"
                data-testid="webdav-link-prefill-refused"
                role="status"
              >
                {#if linkPrefill.refused.reason === 'insecure'}
                  A link tried to fill in the server address
                  <span class="font-mono break-words text-white">{linkPrefill.refused.value}</span>,
                  which does not use a secure connection (https), so it was left out. If this is
                  your own server, you can type its address yourself.
                {:else}
                  A link tried to fill in a server address that is not a web address, so it was left
                  out.
                {/if}
              </div>
            {/if}
            {#if webdavNeedsReLogin || signInWithForm}
              <p class="mb-3 text-sm text-amber-400">
                Your WebDAV session needs attention — re-enter your password to sign in again.
              </p>
            {/if}
            <form
              onsubmit={(e) => {
                e.preventDefault();
                handleWebDAVLogin();
              }}
              class="flex flex-col gap-3"
            >
              <input
                type="url"
                bind:value={webdavUrl}
                placeholder="Server URL (e.g., https://cloud.example.com/remote.php/dav)"
                required
                class="rounded-lg border border-gray-600 bg-gray-700 p-2.5 text-sm text-white"
              />
              <input
                type="text"
                bind:value={webdavUsername}
                placeholder="Username (optional for some servers)"
                class="rounded-lg border border-gray-600 bg-gray-700 p-2.5 text-sm text-white"
              />
              <input
                type="password"
                bind:value={webdavPassword}
                placeholder="Password or App Token"
                class="rounded-lg border border-gray-600 bg-gray-700 p-2.5 text-sm text-white"
              />
              <Button type="submit" disabled={webdavLoading} color="blue" size="sm">
                {webdavLoading ? 'Connecting...' : 'Connect to WebDAV'}
              </Button>
            </form>
          </div>

          <!-- Local Folder Option (Chromium-only) -->
          {#if filesystemSupported}
            <button
              class="border-opacity-50 w-full rounded-lg border border-gray-700 p-6 transition-colors hover:bg-gray-800 disabled:cursor-not-allowed disabled:opacity-50"
              onclick={handleFilesystemLogin}
              disabled={filesystemLoading}
            >
              <div class="flex items-center gap-4">
                <div class="flex h-8 w-8 items-center justify-center text-2xl">📁</div>
                <div class="flex-1 text-left">
                  <div class="text-lg font-semibold">Local Folder</div>
                  <div class="text-sm text-gray-400">
                    Any folder on this device • Offline • No account
                  </div>
                </div>
              </div>
            </button>
          {/if}
        </div>
      </div>
    </div>
  {:else}
    <!-- Unified Connected Provider Interface -->
    {#if currentProvider}
      <div class="flex flex-col items-center justify-center gap-6">
        <div class="w-full max-w-3xl">
          <!-- Header with provider name and logout -->
          <div class="mb-1 flex items-center justify-between">
            <div class="flex items-center gap-3">
              <h2 class="text-3xl font-semibold">{providerNames[currentProvider]}</h2>
              {#if $providerStatusStore.providers[currentProvider]?.needsAttention}
                <Badge color="red">Action Required</Badge>
              {:else if !$providerStatusStore.providers[currentProvider]?.isAuthenticated}
                <Badge color="yellow">Initializing...</Badge>
              {:else if currentProvider === 'google-drive' && cacheIsFetching}
                <Badge color="yellow">Loading Drive data...</Badge>
              {:else}
                <Badge color="green">Connected</Badge>
              {/if}
            </div>
            <div class="flex flex-col items-end gap-1">
              <Button color="red" onclick={() => handleLogout()}>Log out</Button>
              {#if currentProvider === 'google-drive'}
                <button
                  type="button"
                  class="text-xs text-gray-400 underline-offset-2 hover:text-gray-200 hover:underline"
                  onclick={() => (signOutEverywhereOpen = true)}
                >
                  Sign out everywhere…
                </button>
              {/if}
            </div>
          </div>

          <!-- Always there, one line high: nothing below it moves when the note comes or goes. -->
          <p
            role="status"
            data-testid="sync-note"
            class="mb-2 min-h-5 text-sm text-yellow-600 dark:text-yellow-400"
          >
            {#if showNotSynced}<span>Not synced: could not list the cloud library</span>{/if}
          </p>

          {#if currentProvider === 'filesystem' && filesystemNeedsReconnect}
            <Alert color="yellow" class="mb-4">
              {#snippet icon()}
                <InfoCircleSolid class="h-5 w-5" />
              {/snippet}
              <div class="flex flex-col gap-2">
                <span>
                  <span class="font-medium">Permission needed:</span> Reconnect to grant the browser access
                  to the folder you chose previously.
                </span>
                <Button
                  size="xs"
                  color="yellow"
                  onclick={handleFilesystemReconnect}
                  disabled={filesystemLoading}
                >
                  {filesystemLoading ? 'Reconnecting...' : 'Reconnect folder'}
                </Button>
              </div>
            </Alert>
          {/if}

          {#if currentProvider === 'onedrive' && onedriveNeedsAttention}
            <Alert color="yellow" class="mb-4">
              {#snippet icon()}
                <InfoCircleSolid class="h-5 w-5" />
              {/snippet}
              <div class="flex flex-col gap-2">
                <span>
                  <span class="font-medium">Session expired:</span> Silent refresh failed. Reconnect to
                  continue syncing.
                </span>
                <Button
                  size="xs"
                  color="yellow"
                  onclick={handleOneDriveReconnect}
                  disabled={onedriveLoading}
                >
                  {onedriveLoading ? 'Reconnecting...' : 'Reconnect OneDrive'}
                </Button>
              </div>
            </Alert>
          {/if}

          {#if currentProvider === 'webdav' && webdavIsReadOnly}
            <Alert color="yellow" class="mb-4">
              {#snippet icon()}
                <InfoCircleSolid class="h-5 w-5" />
              {/snippet}
              <span class="font-medium">Read-only mode:</span> Your WebDAV server only allows read access.
              Upload, backup, and sync features are disabled.
            </Alert>
          {/if}

          <div class="flex flex-col gap-4">
            <!-- Provider-specific instructions -->
            {#if currentProvider === 'google-drive'}
              <p class="text-center text-gray-300">
                Back up volumes from any series page, then tap placeholders in your catalog to
                download on other devices.
              </p>
              <p class="text-center text-sm text-gray-500">
                Or use the picker to download ZIP/CBZ files you've added to the <span
                  class="text-primary-600"
                >
                  {CLOUD_ROOT_FOLDER}
                </span> folder in Drive.
              </p>
            {:else}
              <p class="text-center text-gray-300">
                Back up volumes from any series page, then tap placeholders in your catalog to
                download on other devices.
              </p>
            {/if}

            <!-- File picker button (Google Drive only) -->
            {#if currentProvider === 'google-drive'}
              <Button color="dark" onclick={createPicker}>Open file picker</Button>
            {/if}

            <!-- Turbo Mode toggle with RAM configuration -->
            <div class="flex flex-col gap-2">
              <div class="flex items-center gap-3">
                <Toggle
                  bind:checked={$miscSettings.turboMode}
                  onchange={() => updateMiscSetting('turboMode', $miscSettings.turboMode)}
                >
                  Turbo Mode
                </Toggle>
              </div>
              <p class="text-xs text-gray-500">
                For users with fast internet and a lack of patience. Enables parallel
                downloads/uploads.
              </p>

              {#if $miscSettings.turboMode}
                <div class="mt-2 flex flex-col gap-2">
                  <div class="text-sm font-medium">Device RAM Configuration</div>
                  <div class="flex gap-4">
                    <Radio
                      name="ram-config-{currentProvider}"
                      value={4}
                      bind:group={$miscSettings.deviceRamGB}
                      onchange={() => updateMiscSetting('deviceRamGB', 4)}
                    >
                      4GB
                    </Radio>
                    <Radio
                      name="ram-config-{currentProvider}"
                      value={8}
                      bind:group={$miscSettings.deviceRamGB}
                      onchange={() => updateMiscSetting('deviceRamGB', 8)}
                    >
                      8GB
                    </Radio>
                    <Radio
                      name="ram-config-{currentProvider}"
                      value={16}
                      bind:group={$miscSettings.deviceRamGB}
                      onchange={() => updateMiscSetting('deviceRamGB', 16)}
                    >
                      16GB
                    </Radio>
                    <Radio
                      name="ram-config-{currentProvider}"
                      value={32}
                      bind:group={$miscSettings.deviceRamGB}
                      onchange={() => updateMiscSetting('deviceRamGB', 32)}
                    >
                      32GB+
                    </Radio>
                  </div>
                  <p class="text-xs text-gray-500">
                    Configure your device's RAM to optimize parallel download performance and
                    prevent memory issues.
                  </p>
                </div>
              {/if}
            </div>

            <!-- Auto re-authenticate toggle (Google Drive's hourly popup sign-in only) -->
            {#if currentProvider === 'google-drive' && !gdriveStaysSignedIn}
              <div class="flex flex-col gap-2">
                <div class="flex items-center gap-3">
                  <Toggle
                    bind:checked={$miscSettings.gdriveAutoReAuth}
                    onchange={() =>
                      updateMiscSetting('gdriveAutoReAuth', $miscSettings.gdriveAutoReAuth)}
                  >
                    Auto re-authenticate on token expiration
                  </Toggle>
                </div>
                <p class="text-xs text-gray-500">
                  Streamlines reconnection to a single click so read progress keeps syncing. Without
                  it, syncing stops silently when your Google session expires (~1 hour) until you
                  reconnect manually.
                </p>

                {#if $miscSettings.gdriveAutoReAuth}
                  <div
                    class="mt-2 rounded-lg border border-blue-700/50 bg-blue-900/30 p-3 text-xs text-gray-300"
                  >
                    <p class="mb-1 font-semibold text-blue-200">How reconnection works</p>
                    <p>
                      Google sessions last about an hour. When yours expires, the app asks Google to
                      reconnect at the moments that matter — opening the app, opening a book, or
                      your next click — and the Google account chooser appears. One click on your
                      account resumes syncing and pulls your latest progress.
                    </p>
                    <p class="mt-1">
                      Closing Google's dialog means "keep reading without sync": progress stays
                      local until you hit the red Reconnect button in the top bar.
                    </p>
                  </div>
                {/if}
              </div>
            {/if}

            {#if cacheIsFetching && !refreshingList}
              <!-- Loading state while cache is being populated -->
              <div class="flex items-center justify-center gap-3 py-4">
                <Spinner size="6" />
                <span class="text-gray-400">Loading cloud data...</span>
              </div>
            {:else if !providerActionsUnavailable}
              <!-- Sync read progress button -->
              <Button
                color="dark"
                disabled={refreshingList}
                onclick={currentProvider === 'google-drive' ? performSync : handleProviderSync}
              >
                Sync read progress
              </Button>

              {@render refreshButton()}

              <!-- Backup all series button -->
              <Button
                color="purple"
                disabled={refreshingList}
                onclick={() =>
                  promptConfirmation('Backup all series to cloud storage?', backupAllSeries)}
              >
                Backup all series to cloud
              </Button>
            {:else if currentProvider === 'webdav' && webdavIsReadOnly}
              <!-- Reading the list needs no permission to write. -->
              {@render refreshButton()}
            {/if}

            <!-- Storage quota section -->
            <div class="mt-4 rounded-lg bg-gray-800 p-4">
              <h3 class="mb-2 font-semibold">Storage</h3>
              {#if quotaLoading}
                <div class="flex items-center gap-2 text-sm text-gray-400">
                  <Spinner size="4" />
                  Loading storage info...
                </div>
              {:else if storageQuota && storageQuota.total !== null}
                <div class="space-y-2">
                  <div class="flex justify-between text-sm">
                    <span class="text-gray-300">{formatBytes(storageQuota.used)} used</span>
                    <span class="text-gray-300">
                      {formatBytes(storageQuota.available ?? 0)} available
                    </span>
                  </div>
                  <div class="h-2.5 w-full rounded-full bg-gray-700">
                    <div
                      class="h-2.5 rounded-full transition-all duration-300"
                      class:bg-blue-500={(storageQuota.used / storageQuota.total) * 100 < 80}
                      class:bg-yellow-500={(storageQuota.used / storageQuota.total) * 100 >= 80 &&
                        (storageQuota.used / storageQuota.total) * 100 < 95}
                      class:bg-red-500={(storageQuota.used / storageQuota.total) * 100 >= 95}
                      style="width: {Math.min(
                        (storageQuota.used / storageQuota.total) * 100,
                        100
                      )}%"
                    ></div>
                  </div>
                  <div class="text-center text-xs text-gray-500">
                    {formatBytes(storageQuota.total)} total ({Math.round(
                      (storageQuota.used / storageQuota.total) * 100
                    )}% used)
                  </div>
                </div>
              {:else if storageQuota && storageQuota.used > 0}
                <p class="text-sm text-gray-300">{formatBytes(storageQuota.used)} used</p>
              {:else}
                <p class="text-sm text-gray-500">Storage information unavailable</p>
              {/if}
            </div>

            <!-- Provider info box -->
            <div class="mt-4 rounded-lg bg-gray-800 p-4">
              <h3 class="mb-2 font-semibold">About {providerNames[currentProvider]}</h3>
              <ul class="space-y-1 text-sm text-gray-300">
                {#each providerInfo[currentProvider].items as item}
                  <li>{item}</li>
                {/each}
              </ul>
            </div>
          </div>
        </div>
      </div>
    {/if}
  {/if}
</div>

{#snippet refreshButton()}
  <Button
    color="alternative"
    disabled={refreshingList}
    title="Look for files that were added or removed outside this app"
    onclick={refreshFileList}
  >
    {#key refreshingList}
      <span>{refreshingList ? 'Refreshing file list…' : 'Refresh file list'}</span>
    {/key}
  </Button>
{/snippet}

<!-- Google Drive: the confirmed "Sign out everywhere" (a revoke of the whole Google grant). -->
<Modal bind:open={signOutEverywhereOpen} size="xs" outsideclose title="Sign out everywhere?">
  <p class="text-sm text-gray-500 dark:text-gray-300">
    This removes the reader's access to your Google Drive on every device and browser where you use
    it, and on any mokuro-bunko server signed in to the same Google connection. Each will need to
    connect again.
  </p>
  <!-- relative z-10: night mode filters the <dialog>, which resets stacking (see CLAUDE.md) -->
  <div class="relative z-10 flex justify-end gap-2">
    <Button color="alternative" onclick={() => (signOutEverywhereOpen = false)}>Cancel</Button>
    <Button color="red" onclick={confirmSignOutEverywhere}>Sign out everywhere</Button>
  </div>
</Modal>
