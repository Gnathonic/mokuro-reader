<script lang="ts">
  import { onMount } from 'svelte';
  import { initRouter, currentView, type View } from '#lib/util/hash-router.js';
  import { Spinner } from 'flowbite-svelte';
  import type { Component } from 'svelte';

  // Dynamic component imports for each view type
  const viewComponents: Record<View['type'], () => Promise<{ default: Component }>> = {
    catalog: () => import('#lib/views/CatalogView.svelte'),
    series: () => import('#lib/views/SeriesView.svelte'),
    reader: () => import('#lib/views/ReaderView.svelte'),
    'volume-text': () => import('#lib/views/VolumeTextView.svelte'),
    'series-text': () => import('#lib/views/SeriesTextView.svelte'),
    cloud: () => import('#lib/views/CloudView.svelte'),
    upload: () => import('#lib/views/UploadView.svelte'),
    'reading-speed': () => import('#lib/views/ReadingSpeedView.svelte'),
    'merge-series': () => import('#lib/views/MergeSeriesView.svelte'),
    'progress-tracker': () => import('#lib/views/ProgressTrackerView.svelte'),
    'manage-goals': () => import('#lib/views/ManageGoalsView.svelte')
  };

  // Cache resolved view components so switching back to an already-visited view
  // (e.g. Catalog ↔ Series) is synchronous with no unmount/spinner gap — which
  // also keeps `volumes` / `seriesMetadataMap` / `seriesIndexMap` subscribed
  // across route transitions instead of tearing down and re-scanning IndexedDB.
  const loadedViews = new Map<View['type'], Component>();

  // Currently loaded component
  let CurrentComponent: Component | null = $state(null);
  let loading = $state(true);
  // Which type the in-flight import is for. The heavier views (tracker, goals)
  // can resolve after the user has already moved on, and without this a late
  // chunk would overwrite the newer view with a stale one.
  let loadingViewType: View['type'] | null = null;

  // Hoisted out of the effect on purpose: reading `$currentView.type` inside it
  // would rerun the loader on every store emission, remounting the whole view
  // even when only its params changed (series A -> series B).
  let viewType = $derived($currentView.type);

  function resetScrollToTop() {
    if (typeof window === 'undefined') return;
    window.scrollTo(0, 0);
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  }

  // Load component when the view type changes
  $effect(() => {
    const requestedType = viewType;
    loadingViewType = requestedType;

    const cached = loadedViews.get(requestedType);
    if (cached) {
      CurrentComponent = cached;
      loading = false;
      if (requestedType !== 'catalog') resetScrollToTop();
      return;
    }

    // Only show the full-page spinner when no view is mounted yet; keeping the
    // previous view mounted while the next chunk loads avoids dropping store
    // subscriptions to 0 during navigation.
    if (!CurrentComponent) {
      loading = true;
    }

    viewComponents[requestedType]()
      .then((module) => {
        loadedViews.set(requestedType, module.default);
        if (loadingViewType !== requestedType) return;
        CurrentComponent = module.default;
        loading = false;
        if (requestedType !== 'catalog') resetScrollToTop();
      })
      .catch((error) => {
        if (loadingViewType !== requestedType) return;
        console.error(`Failed to load view component for ${requestedType}:`, error);
        loading = false;
      });
  });

  onMount(() => {
    // Initialize hash router and get cleanup function
    // Note: The currentView store is initialized with the correct view from URL hash
    // so there's no flash to catalog. initRouter handles hashchange events and legacy redirects.
    const cleanup = initRouter();
    return cleanup;
  });
</script>

{#if loading}
  <div class="flex h-[90svh] items-center justify-center">
    <Spinner size="12" />
  </div>
{:else if CurrentComponent}
  <CurrentComponent />
{/if}
