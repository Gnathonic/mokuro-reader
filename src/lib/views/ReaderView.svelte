<script lang="ts">
  import Reader from '#lib/components/Reader/Reader.svelte';
  import Timer from '#lib/components/Reader/Timer.svelte';
  import {
    effectiveVolumeSettings,
    initializeVolume,
    settings,
    volumes
  } from '#lib/settings/index.js';
  import { miscSettings } from '#lib/settings/misc.js';
  import { onMount, untrack } from 'svelte';
  import { activityTracker } from '#lib/util/activity-tracker.js';
  import { Spinner } from 'flowbite-svelte';
  import { navigateBack, routeParams } from '#lib/util/hash-router.js';
  import { volumes as catalog } from '#lib/catalog/index.js';
  import { ensureStreamOpen, streamOpening, whenOutdated } from '#lib/catalog/open-volume.js';
  import { isVolumeInstalled } from '#lib/catalog/volume-state.js';
  import { signInAgain } from '#lib/components/Reader/sign-in.js';
  import { activeProviderStatus } from '#lib/util/sync/active-provider-status.js';
  import { activeProviderType } from '#lib/util/sync/provider-manager.js';
  import { PROVIDER_SHORT_LABELS } from '#lib/util/sync/provider-display.js';
  import type { ProviderType } from '#lib/util/sync/provider-interface.js';
  import { unifiedCloudManager } from '#lib/util/sync/unified-cloud-manager.js';
  import { tokenManager } from '#lib/util/sync/providers/google-drive/token-manager.js';
  import { foregroundSync } from '#lib/util/sync/foreground-sync.js';
  import { checkPositionsOnOpen } from '#lib/positions/positions-sync.js';
  import { noteReaderClosed } from '#lib/positions/reader-open.js';
  import { endVisit, startVisit } from '#lib/positions/visit.js';

  let routedId = $derived($routeParams.volume || '');

  // A volume whose pages are not here is opened from its page folder first, and
  // that can change its uuid. Nothing is started or stored under the routed one
  // before: `volumeId` is empty until the uuid is final.
  let ready = $state.raw<{ id: string; opened: boolean } | null>(null);
  let attempt = $state(0);
  $effect(() => {
    const id = routedId;
    void attempt;
    // The open that ends by moving the route here is this one.
    if (!id || untrack(() => ready?.id === id)) return;
    ready = null;
    const row = untrack(() => $catalog?.[id]);
    if (row && isVolumeInstalled(row)) {
      ready = { id, opened: false };
      return;
    }
    const control = new AbortController();
    const notHere = () => (ready = { id, opened: false });
    ensureStreamOpen(id, control.signal, notHere).then(
      (opened) => {
        if (control.signal.aborted) return;
        if (opened === 'not-streamable') notHere();
        else ready = { id: opened.uuid, opened: true };
      },
      () => {
        // Left, or `streamOpening` says what went wrong.
        if (!control.signal.aborted) ready = null;
      }
    );
    return () => control.abort();
  });
  // The catalog can lag behind a removal: what it called installed is opened
  // like any other once it says otherwise.
  let installedId = '';
  $effect(() => {
    const id = ready && !ready.opened ? ready.id : '';
    const row = $catalog?.[id];
    if (row && isVolumeInstalled(row)) installedId = id;
    else if ($catalog && id && id === installedId) {
      installedId = '';
      ready = null;
      attempt++;
    }
  });
  // Shown before the folder could be read, a volume can turn out to be another one by now.
  $effect(() => {
    if (!ready?.opened) return;
    return whenOutdated(ready.id, () => {
      ready = null;
      attempt++;
    });
  });
  let volumeId = $derived(ready?.id === routedId ? routedId : '');

  // Opening a book with an expired Google session: request reconnection NOW,
  // before page turns stamp fresh local timestamps that would win the
  // newest-wins merge and clobber progress made on another device. The
  // navigation click's activation usually lets the account chooser open
  // immediately; if not, the blocked-popup path arms a next-click retry.
  // Closing Google's dialog IS the "read anyway" choice — no extra dialog.
  let gdriveReauthRequested = false;
  $effect(() => {
    if (!volumeId) return;
    if (!$miscSettings.gdriveAutoReAuth) return;
    const active = unifiedCloudManager.getActiveProvider();
    if (active?.type !== 'google-drive') return;
    const msLeft = tokenManager.getTimeUntilExpiry();
    if (msLeft === null || msLeft > 0) {
      gdriveReauthRequested = false;
      return;
    }
    if (gdriveReauthRequested) return;
    gdriveReauthRequested = true;
    tokenManager.reAuthenticate();
  });

  // Cache volume settings to prevent flash when unrelated volumes are added.
  // The effectiveVolumeSettings store emits a new object whenever ANY volume changes,
  // which would cause this component to re-render. By caching the specific volume's
  // settings and only updating when those values actually change, we prevent
  // unnecessary unmount/remount cycles that cause visual flashing.
  let cachedVolumeSettings = $state<
    | {
        rightToLeft: boolean;
        hasCover: boolean;
      }
    | undefined
  >(undefined);

  // Track last volumeId to reset cache on navigation
  let lastVolumeId = '';

  // Overlay visibility state (shared with Reader via bind)
  let overlaysVisible = $state(true);

  // Update cached settings only when the specific volume's settings actually change
  $effect(() => {
    // Reset cache when navigating to a different volume
    if (volumeId !== lastVolumeId) {
      lastVolumeId = volumeId;
      cachedVolumeSettings = undefined;
    }

    const newSettings = $effectiveVolumeSettings[volumeId];
    if (newSettings) {
      if (
        !cachedVolumeSettings ||
        cachedVolumeSettings.rightToLeft !== newSettings.rightToLeft ||
        cachedVolumeSettings.hasCover !== newSettings.hasCover
      ) {
        cachedVolumeSettings = newSettings;
      }
    }
  });

  // Initialize volume when volumeId changes (reactive to navigation)
  $effect(() => {
    if (volumeId && !$volumes?.[volumeId]) {
      initializeVolume(volumeId);
    }
  });

  // The device swap: before the reader picks its page, ask positions.json
  // (fixed address, no listing) whether another device read on. At most
  // READER_OPEN_WAIT_MS, then the local page; a later answer still moves the
  // page while none has been turned here. Re-run for every volume opened.
  // The visit (look-ups claim nothing) starts from the page the check settled.
  let positionsChecked = $state(false);
  // The volume the reader has open, for the unmount below (`volumeId` may
  // already name the next route by then).
  let openVolumeId = '';
  $effect(() => {
    const id = volumeId;
    if (!id) return;
    openVolumeId = id;
    positionsChecked = false;
    let live = true;
    void checkPositionsOnOpen(id).finally(() => {
      if (!live) return;
      startVisit(id);
      positionsChecked = true;
    });
    return () => {
      live = false;
      if (openVolumeId === id) openVolumeId = '';
      noteReaderClosed(id);
      endVisit(id);
    };
  });

  const BUTTON = 'rounded bg-primary-600 px-4 py-2 text-white hover:bg-primary-700';
  let failure = $derived(
    !volumeId && $streamOpening?.uuid === routedId && $streamOpening.state === 'failed'
      ? $streamOpening.error
      : undefined
  );
  /** The volume a sign-in was asked for here: its open says at once that it goes on. */
  let signedInFor = $state('');
  function signIn(type: ProviderType) {
    signedInFor = routedId;
    void signInAgain(type);
  }
  // Signed in again: that is what the open was waiting for, also when it said so only then.
  let signInNeeded = $derived(!!$activeProviderStatus?.needsAttention);
  let wasNeeded = false;
  $effect(() => {
    if (signInNeeded) wasNeeded = true;
    else if (volumeId) wasNeeded = false;
    else if (wasNeeded && failure) {
      wasNeeded = false;
      untrack(() => attempt++);
    }
  });

  onMount(() => {
    // Pull other devices' progress before the first page turn here can make
    // this device's (possibly stale) page the newest.
    foregroundSync.request();

    return () => {
      // The reading session ends BEFORE the flush, whichever teardown Svelte
      // runs first: the flush's sync must see no session, so it uploads the
      // volume-data.json a sync deferred while reading (`reading-session.ts`).
      if (openVolumeId) noteReaderClosed(openVolumeId);
      // Send a pending progress change now rather than when the batching
      // interval allows.
      activityTracker.flush();
    };
  });
</script>

{#if volumeId && cachedVolumeSettings && positionsChecked}
  {#key volumeId}
    <Timer {volumeId} visible={$settings.showTimer && overlaysVisible} />
    <Reader
      volumeSettings={cachedVolumeSettings}
      opened={!!ready?.opened && (!$catalog || volumeId in $catalog)}
      bind:overlaysVisible
    />
  {/key}
{:else if failure}
  <div class="flex h-screen w-screen flex-col items-center justify-center gap-4 p-4 text-center">
    {#key failure}
      <p class="max-w-sm text-lg text-gray-400">{failure}</p>
    {/key}
    <div class="flex gap-4">
      {#if signInNeeded && $activeProviderType}
        {@const type = $activeProviderType}
        <button class={BUTTON} onclick={() => signIn(type)}>
          {type === 'filesystem' ? 'Allow access' : 'Sign in'}
        </button>
      {/if}
      <button class={BUTTON} onclick={() => attempt++}>Try again</button>
      <button class={BUTTON} onclick={() => navigateBack()}>Go back</button>
    </div>
  </div>
{:else}
  <div class="relative flex h-screen w-screen items-center justify-center">
    <Spinner size="12" />
    {#if !volumeId && $streamOpening}
      <!-- Below the spinner, which stays where it is. -->
      <div
        class="absolute inset-x-0 top-1/2 mt-12 flex flex-col items-center gap-4"
        class:slow={signedInFor !== routedId}
      >
        <p class="text-gray-400">
          Opening from {$activeProviderType
            ? PROVIDER_SHORT_LABELS[$activeProviderType]
            : 'the cloud'}…
        </p>
        <button class={BUTTON} onclick={() => navigateBack()}>Cancel</button>
      </div>
    {/if}
  </div>
{/if}

<style>
  .slow {
    animation: appear 0s 5s both;
  }
  @keyframes appear {
    from {
      visibility: hidden;
    }
    to {
      visibility: visible;
    }
  }
</style>
