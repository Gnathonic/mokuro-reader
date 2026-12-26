<script lang="ts">
  import { Progressbar, Spinner } from 'flowbite-svelte';
  import { CaretDownSolid, CaretUpSolid } from 'flowbite-svelte-icons';
  import { formatBytes } from '#lib/util/index.js';
  import { progressTrackerStore, readerOverlaysVisible } from '#lib/util/progress-tracker.js';
  import { currentView } from '#lib/util/hash-router.js';
  import { browserOcrStatus } from '#lib/browser-ocr/state.js';
  import { settings } from '#lib/settings/index.js';

  let expanded = $state(false);

  let isReader = $derived($currentView.type === 'reader');
  let readerVolumeId = $derived($currentView.type === 'reader' ? $currentView.volumeId : null);

  // Inside the reader, BrowserOcrStatus already renders a dedicated pill for
  // the currently open volume's OCR run, so suppress the duplicate row here.
  let visibleProcesses = $derived(
    readerVolumeId
      ? $progressTrackerStore.processes.filter((p) => p.id !== `browser-ocr-${readerVolumeId}`)
      : $progressTrackerStore.processes
  );

  let shouldShow = $derived(visibleProcesses.length > 0 && (!isReader || $readerOverlaysVisible));

  // Stack cleanly above the reader's BrowserOcrStatus pill when both are shown.
  let hasReaderOcrPill = $derived(readerVolumeId !== null && $browserOcrStatus.has(readerVolumeId));

  let summaryLabel = $derived(
    visibleProcesses.length === 1
      ? visibleProcesses[0].description
      : `${visibleProcesses.length} tasks`
  );

  let aggregateProgress = $derived.by(() => {
    // The row of a queue itself never has a progress: counted, it halves that of the work.
    const work = visibleProcesses.filter(({ id }) => !id.endsWith('-queue-overall'));
    if (work.length === 0) return 0;
    const sum = work.reduce((acc, p) => acc + Math.max(0, Math.min(100, p.progress || 0)), 0);
    return Math.round(sum / work.length);
  });

  $effect(() => {
    if (visibleProcesses.length === 0) expanded = false;
  });

  function toggleExpanded() {
    expanded = !expanded;
  }

  // Always stay anchored in the bottom-right corner across views; inside the
  // reader, slide left of QuickActions (48px at end-3) so they never overlap.
  // z-40 stays below modals/QuickActions (z-50) and Snackbar toasts (z-[60]).
  let positionClass = $derived.by(() => {
    if (!isReader) return 'right-4 bottom-4 max-w-[calc(100vw-2rem)]';
    const right = $settings.quickActions
      ? 'right-[4.5rem] max-w-[calc(100vw-5.5rem)]'
      : 'right-3 max-w-[calc(100vw-1.5rem)]';
    const bottom = hasReaderOcrPill ? 'bottom-14' : 'bottom-5';
    return `${right} ${bottom}`;
  });
</script>

{#if shouldShow}
  <div
    class={`fixed z-40 transition-[right] duration-200 ${positionClass}`}
    data-testid="progress-tracker"
  >
    {#if expanded}
      <div
        class="w-72 max-w-full overflow-hidden rounded-lg border border-gray-200 bg-white shadow-lg dark:border-gray-600 dark:bg-gray-800"
      >
        <button
          type="button"
          class="flex w-full cursor-pointer items-center justify-between gap-2 bg-primary-100 px-3 py-2 text-left text-xs font-medium text-gray-900 dark:bg-primary-900 dark:text-white"
          onclick={toggleExpanded}
          aria-expanded="true"
        >
          <span class="truncate">{summaryLabel}</span>
          <CaretDownSolid class="h-3.5 w-3.5 shrink-0" />
        </button>

        <div class="max-h-64 overflow-y-auto p-2.5">
          {#each visibleProcesses as process (process.id)}
            <div class="mb-3 last:mb-0">
              <div class="mb-0.5 truncate text-xs font-medium">{process.description}</div>

              {#if process.status}
                <div class="mb-1 truncate text-[11px] text-gray-600 dark:text-gray-400">
                  {process.status}
                </div>
              {/if}

              {#if process.progress > 0}
                <div class="mb-1 flex justify-between text-[11px] tabular-nums">
                  <span>{Math.round(process.progress)}%</span>
                  {#if process.bytesLoaded !== undefined && process.totalBytes !== undefined}
                    <span>
                      {formatBytes(process.bytesLoaded)} / {formatBytes(process.totalBytes)}
                    </span>
                  {/if}
                </div>

                <Progressbar progress={process.progress.toString()} size="h-1.5" />
              {/if}
            </div>
          {/each}
        </div>
      </div>
    {:else}
      <button
        type="button"
        class={isReader
          ? 'relative flex max-w-[15rem] cursor-pointer items-center gap-1.5 overflow-hidden rounded-full border border-gray-600/60 bg-gray-900/85 px-2.5 py-1 text-[11px] leading-tight text-white shadow-md backdrop-blur-sm hover:bg-gray-800/95'
          : 'relative flex max-w-[16rem] cursor-pointer items-center gap-2 overflow-hidden rounded-full border border-gray-200 bg-white/95 px-3 py-1.5 text-xs text-gray-900 shadow-md backdrop-blur-sm hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800/95 dark:text-gray-100 dark:hover:bg-gray-700/95'}
        onclick={toggleExpanded}
        aria-expanded="false"
        title="Show background tasks"
      >
        <Spinner size="4" class="h-3 w-3 shrink-0" />
        <span class="truncate font-medium">{summaryLabel}</span>
        {#if aggregateProgress > 0}
          <span
            class={isReader
              ? 'shrink-0 text-gray-300 tabular-nums'
              : 'shrink-0 text-[11px] text-gray-500 tabular-nums dark:text-gray-400'}
          >
            {aggregateProgress}%
          </span>
        {/if}
        <CaretUpSolid
          class={isReader
            ? 'h-3 w-3 shrink-0 text-gray-300'
            : 'h-3 w-3 shrink-0 text-gray-500 dark:text-gray-400'}
        />
        {#if aggregateProgress > 0}
          <span
            class={isReader
              ? 'pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-white/15'
              : 'pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-gray-200 dark:bg-gray-700'}
          >
            <!-- Not eased: on an Android emulator that took 17 to 30% of an install from a page folder. -->
            <span class="block h-full bg-primary-500" style:width={`${aggregateProgress}%`}></span>
          </span>
        {/if}
      </button>
    {/if}
  </div>
{/if}
