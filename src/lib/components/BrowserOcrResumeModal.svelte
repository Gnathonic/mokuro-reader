<script lang="ts">
  /**
   * Startup modal shown when one or more in-browser OCR jobs were interrupted
   * by a refresh or crash. Lists each interrupted volume with its page progress
   * and checkboxes, plus "Resume", "Always", and "Not now".
   */
  import { Button, Modal } from 'flowbite-svelte';
  import { LanguageOutline } from 'flowbite-svelte-icons';
  import { updateMiscSetting } from '#lib/settings/misc.js';
  import {
    interruptedBrowserOcr,
    markBrowserOcrPaused,
    type InterruptedBrowserOcrVolume
  } from '#lib/browser-ocr/resume.js';
  import {
    browserOcrDownloadNote,
    browserOcrRuns,
    isBrowserOcrAccepted,
    startBrowserOcr
  } from '#lib/browser-ocr/run-action.js';
  import { PPOCR_NOTICE_URL } from '#lib/browser-ocr/models.js';
  import { dismissBrowserOcrOffer } from '#lib/browser-ocr/state.js';

  let open = $state(false);
  let selected = $state<Set<string>>(new Set());
  let handled = false;

  // Exclude any volume that already started running (e.g. Reader auto-run).
  let visibleItems = $derived(
    $interruptedBrowserOcr.filter((item) => !$browserOcrRuns.has(item.volume_uuid))
  );
  let selectedCount = $derived(
    visibleItems.reduce((n, item) => n + (selected.has(item.volume_uuid) ? 1 : 0), 0)
  );
  let allSelected = $derived(visibleItems.length > 0 && selectedCount === visibleItems.length);
  let needsDownloadNote = $derived(!isBrowserOcrAccepted());

  $effect(() => {
    const items = visibleItems;
    if (items.length === 0) {
      if (open) open = false;
      if ($interruptedBrowserOcr.length > 0) {
        interruptedBrowserOcr.set([]);
      }
      return;
    }
    if (!open) {
      selected = new Set(items.map((item) => item.volume_uuid));
      handled = false;
      open = true;
    }
  });

  function toggleItem(uuid: string) {
    const next = new Set(selected);
    if (next.has(uuid)) next.delete(uuid);
    else next.add(uuid);
    selected = next;
  }

  function toggleAll() {
    if (allSelected) {
      selected = new Set();
    } else {
      selected = new Set(visibleItems.map((item) => item.volume_uuid));
    }
  }

  function resumeSelected(setAlways: boolean) {
    handled = true;
    const toResume: InterruptedBrowserOcrVolume[] = [];
    const toPause: string[] = [];
    for (const item of visibleItems) {
      if (selected.has(item.volume_uuid)) toResume.push(item);
      else toPause.push(item.volume_uuid);
    }

    open = false;
    interruptedBrowserOcr.set([]);

    if (setAlways) {
      updateMiscSetting('browserOcrAutoResume', 'always');
    }
    if (toPause.length > 0) {
      for (const uuid of toPause) dismissBrowserOcrOffer(uuid);
      void markBrowserOcrPaused(toPause);
    }
    for (const item of toResume) {
      startBrowserOcr(item, { skipConfirm: true, silentIfComplete: true });
    }
  }

  function dismiss() {
    handled = true;
    const uuids = visibleItems.map((item) => item.volume_uuid);
    open = false;
    interruptedBrowserOcr.set([]);
    if (uuids.length > 0) {
      for (const uuid of uuids) dismissBrowserOcrOffer(uuid);
      void markBrowserOcrPaused(uuids);
    }
  }

  function onDialogClose() {
    if (!handled) {
      dismiss();
    }
  }

  function progressLabel(item: InterruptedBrowserOcrVolume): string {
    if (item.totalPages <= 0) return 'Queued';
    if (item.donePages === 0) return `Queued · 0 / ${item.totalPages}`;
    return `${item.donePages} / ${item.totalPages} pages`;
  }
</script>

<Modal
  size="md"
  bind:open
  outsideclose
  oncancel={onDialogClose}
  class="z-50"
  data-testid="browser-ocr-resume"
>
  <div>
    <div class="text-center">
      <LanguageOutline class="mx-auto mb-3 h-10 w-10 text-primary-500 dark:text-primary-400" />
      <h3 class="mb-1.5 text-lg font-semibold text-gray-900 dark:text-white">
        {visibleItems.length === 1
          ? 'Resume interrupted OCR?'
          : `Resume ${visibleItems.length} interrupted OCR tasks?`}
      </h3>
      <p class="mb-4 text-sm text-gray-600 dark:text-gray-300">
        {visibleItems.length === 1
          ? 'This volume was interrupted before in-browser OCR finished.'
          : 'These volumes were interrupted before in-browser OCR finished.'}
      </p>
    </div>

    {#if visibleItems.length > 1}
      <div class="mb-1.5 flex items-center justify-between px-1 text-xs">
        <span class="text-gray-500 dark:text-gray-400">
          {selectedCount} of {visibleItems.length} selected
        </span>
        <button
          type="button"
          class="font-medium text-primary-600 hover:underline dark:text-primary-400"
          onclick={toggleAll}
        >
          {allSelected ? 'Deselect all' : 'Select all'}
        </button>
      </div>
    {/if}

    <ul
      class="mb-4 max-h-60 divide-y divide-gray-200 overflow-y-auto rounded-lg border border-gray-200 bg-gray-50 dark:divide-gray-600 dark:border-gray-600 dark:bg-gray-900/50"
    >
      {#each visibleItems as item (item.volume_uuid)}
        {@const checked = selected.has(item.volume_uuid)}
        <li>
          <label
            class="flex cursor-pointer items-center gap-3 px-3 py-2.5 hover:bg-gray-100 dark:hover:bg-gray-700/50"
          >
            <input
              type="checkbox"
              class="h-4 w-4 shrink-0 rounded border-gray-300 text-primary-600 focus:ring-primary-500 dark:border-gray-600 dark:bg-gray-700"
              {checked}
              onchange={() => toggleItem(item.volume_uuid)}
            />
            <div class="min-w-0 flex-1 text-left">
              <div class="truncate text-sm font-medium text-gray-900 dark:text-white">
                {item.volume_title}
              </div>
              {#if item.series_title && item.series_title !== item.volume_title}
                <div class="truncate text-xs text-gray-500 dark:text-gray-400">
                  {item.series_title}
                </div>
              {/if}
            </div>
            <span class="shrink-0 text-xs text-gray-500 tabular-nums dark:text-gray-400">
              {progressLabel(item)}
            </span>
          </label>
        </li>
      {/each}
    </ul>

    {#if needsDownloadNote}
      <p class="mb-4 text-center text-xs text-gray-500 dark:text-gray-400">
        {browserOcrDownloadNote()}
        <a
          href={PPOCR_NOTICE_URL}
          target="_blank"
          rel="noopener noreferrer"
          class="underline hover:text-gray-700 dark:hover:text-gray-200"
        >
          Model licenses
        </a>
      </p>
    {/if}

    <!-- relative z-10: night mode's filter on <dialog> resets stacking (see CLAUDE.md). -->
    <div class="relative z-10 flex flex-wrap justify-center gap-2">
      <Button color="primary" disabled={selectedCount === 0} onclick={() => resumeSelected(false)}>
        {#if visibleItems.length > 1 && selectedCount > 0}
          Resume ({selectedCount})
        {:else}
          Resume OCR
        {/if}
      </Button>
      <Button
        color="blue"
        outline
        disabled={selectedCount === 0}
        onclick={() => resumeSelected(true)}
      >
        Always
      </Button>
      <Button color="alternative" onclick={dismiss}>Not now</Button>
    </div>
  </div>
</Modal>
