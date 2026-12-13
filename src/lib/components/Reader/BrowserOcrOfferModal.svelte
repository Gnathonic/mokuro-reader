<script lang="ts">
  /**
   * Prominent dialog shown when opening an image-only volume that has no
   * complete OCR layer yet (derived directly from IndexedDB's layer metadata).
   *
   * - In `always` mode: automatically starts/resumes OCR on open (including
   *   after a refresh or when opening any volume with an incomplete
   *   `ppocr-manga` layer), without polluting the session dismissal list — a
   *   mount-local guard prevents restarting in place if the user clicks Stop
   *   while still in the reader.
   * - In `ask` mode: prompts with "Run OCR" / "Resume OCR", "Always", or
   *   "Not now" (dismissed per volume for this session).
   * - In `never` mode: does nothing.
   */
  import { Button, Modal } from 'flowbite-svelte';
  import { LanguageOutline } from 'flowbite-svelte-icons';
  import type { VolumeMetadata } from '#lib/types/index.js';
  import type { LayerSummary } from '#lib/reader/edit/layer-list.js';
  import { miscSettings, updateMiscSetting } from '#lib/settings/misc.js';
  import { BROWSER_OCR_LAYER_ID } from '#lib/reader/edit/layer-names.js';
  import {
    browserOcrDownloadNote,
    isBrowserOcrAccepted,
    startBrowserOcr
  } from '#lib/browser-ocr/run-action.js';
  import { PPOCR_NOTICE_URL } from '#lib/browser-ocr/models.js';
  import {
    browserOcrStatus,
    dismissBrowserOcrOffer,
    isBrowserOcrOfferDismissed
  } from '#lib/browser-ocr/state.js';
  import { interruptedBrowserOcr } from '#lib/browser-ocr/resume.js';

  let {
    volume,
    hasPrimaryOcr,
    layers,
    layersLoaded,
    currentPageIndex
  }: {
    volume: VolumeMetadata;
    /** True if the legacy primary row holds real OCR text or hand edits. */
    hasPrimaryOcr: boolean;
    layers: LayerSummary[];
    /** Wait until IndexedDB layer metadata has loaded before offering or auto-running. */
    layersLoaded: boolean;
    currentPageIndex: number;
  } = $props();

  /** Session-level "Not now" dismissal for `ask` mode. */
  let askDismissed = $state(false);
  /** Volume UUID already auto-started during THIS reader mount (stops in-place restart after manual Stop). */
  let startedForUuid = $state<string | null>(null);
  let lastUuid = $state<string | null>(null);
  let open = $state(false);
  let answered = false;

  $effect(() => {
    const uuid = volume.volume_uuid;
    if (uuid !== lastUuid) {
      lastUuid = uuid;
      askDismissed = isBrowserOcrOfferDismissed(uuid);
      startedForUuid = null;
      answered = false;
    }
  });

  let isRunning = $derived($browserOcrStatus.has(volume.volume_uuid));
  let hasCompleteOcrLayer = $derived(layers.some((l) => l.kind === 'ocr' && !l.incomplete));
  let hasIncompleteBrowserLayer = $derived(
    layers.some((l) => l.layer_id === BROWSER_OCR_LAYER_ID && l.incomplete)
  );
  // Eligible for local OCR / auto-resume when the volume is installed, has no
  // primary OCR and no complete OCR layer (e.g. bunko's `ppocr-manga` or a
  // finished browser run).
  let needsBrowserOcr = $derived(
    layersLoaded && !volume.metadata_only && !hasPrimaryOcr && !hasCompleteOcrLayer
  );
  let isResume = $derived(hasIncompleteBrowserLayer);
  let autoRunMode = $derived($miscSettings.browserOcrAutoRun);
  let needsDownloadNote = $derived(!isBrowserOcrAccepted());

  $effect(() => {
    const uuid = volume.volume_uuid;
    if (!needsBrowserOcr || isRunning) {
      open = false;
      return;
    }
    if (autoRunMode === 'never') {
      open = false;
      return;
    }
    if (autoRunMode === 'always') {
      open = false;
      if (startedForUuid === uuid) return;
      startedForUuid = uuid;
      startBrowserOcr(volume, {
        startPage: currentPageIndex,
        skipConfirm: true,
        silentIfComplete: true
      });
      return;
    }
    // Don't stack on top of the startup interrupted-OCR resume modal.
    if ($interruptedBrowserOcr.length > 0) {
      open = false;
      return;
    }
    // `ask` mode: don't re-prompt if user dismissed or already started this visit.
    if (askDismissed || isBrowserOcrOfferDismissed(uuid) || startedForUuid === uuid) {
      open = false;
      return;
    }
    open = true;
  });

  function runOnce() {
    answered = true;
    startedForUuid = volume.volume_uuid;
    open = false;
    startBrowserOcr(volume, { startPage: currentPageIndex, skipConfirm: true });
  }

  function runAlways() {
    answered = true;
    startedForUuid = volume.volume_uuid;
    open = false;
    updateMiscSetting('browserOcrAutoRun', 'always');
    startBrowserOcr(volume, { startPage: currentPageIndex, skipConfirm: true });
  }

  function dismiss() {
    answered = true;
    askDismissed = true;
    open = false;
    dismissBrowserOcrOffer(volume.volume_uuid);
  }

  function onDialogClose() {
    if (!answered) {
      dismiss();
    }
  }
</script>

<Modal
  size="sm"
  bind:open
  outsideclose
  oncancel={onDialogClose}
  class="z-50"
  data-testid="browser-ocr-offer"
>
  <div class="text-center">
    <LanguageOutline class="mx-auto mb-3 h-10 w-10 text-primary-500 dark:text-primary-400" />
    <h3 class="mb-2 text-lg font-semibold text-gray-900 dark:text-white">
      {isResume ? 'Resume OCR on this volume?' : 'Run OCR on this volume?'}
    </h3>
    <p class="mb-4 text-sm text-gray-600 dark:text-gray-300">
      {#if isResume}
        Some pages in this volume don't have OCR text yet. Resume in-browser OCR starting from your
        current page.
      {:else}
        This volume has no OCR text yet. Run in-browser OCR starting from your current page so text
        appears as you read.
      {/if}
    </p>
    {#if needsDownloadNote}
      <p class="mb-4 text-xs text-gray-500 dark:text-gray-400">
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
      <Button color="primary" onclick={runOnce}>{isResume ? 'Resume OCR' : 'Run OCR'}</Button>
      <Button color="blue" outline onclick={runAlways}>Always</Button>
      <Button color="alternative" onclick={dismiss}>Not now</Button>
    </div>
  </div>
</Modal>
