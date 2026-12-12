<script lang="ts">
  /**
   * Compact in-reader status pill showing both current-page OCR state and
   * whole-volume progress while in-browser OCR is running on the open volume.
   * Tapping the pill body collapses it to a tiny percentage chip.
   */
  import { Spinner } from 'flowbite-svelte';
  import { CloseOutline } from 'flowbite-svelte-icons';
  import { stopBrowserOcr } from '#lib/browser-ocr/run-action.js';
  import { browserOcrStatus } from '#lib/browser-ocr/state.js';
  import { settings } from '#lib/settings/index.js';

  let {
    volumeUuid,
    visiblePageIndices,
    visible = true
  }: {
    volumeUuid: string;
    /** 0-based indices of currently displayed page(s) (1 in single, 2 in spread). */
    visiblePageIndices: number[];
    /** Follows the reader's `overlaysVisible` toggle so tapping the page hides it too. */
    visible?: boolean;
  } = $props();

  let status = $derived($browserOcrStatus.get(volumeUuid) ?? null);
  let minimized = $state(false);

  $effect(() => {
    if (!status) minimized = false;
  });

  let shortPageLabel = $derived.by(() => {
    if (visiblePageIndices.length === 0) return '';
    if (visiblePageIndices.length === 1) return `p.${visiblePageIndices[0] + 1}`;
    const first = visiblePageIndices[0] + 1;
    const last = visiblePageIndices[visiblePageIndices.length - 1] + 1;
    return `p.${first}–${last}`;
  });

  let pageState = $derived.by(
    (): 'downloading' | 'starting' | 'queued-volume' | 'active' | 'queued' | 'ready' => {
      if (!status) return 'ready';
      if (status.phase === 'downloading') return 'downloading';
      if (status.phase === 'starting') return 'starting';
      if (status.phase === 'queued') return 'queued-volume';
      if (visiblePageIndices.some((i) => status.activePages.has(i))) return 'active';
      if (visiblePageIndices.some((i) => status.queuedPages.has(i))) return 'queued';
      return 'ready';
    }
  );

  let pageStatusText = $derived.by(() => {
    if (!status) return '';
    if (pageState === 'downloading') {
      const loaded = ((status.downloadLoaded ?? 0) / 1e6).toFixed(1);
      const total = ((status.downloadTotal ?? 0) / 1e6).toFixed(1);
      return status.downloadTotal ? `Model ${loaded}/${total} MB` : 'Downloading model…';
    }
    if (pageState === 'starting') return 'Starting OCR…';
    if (pageState === 'queued-volume') return 'OCR queued';
    if (pageState === 'active') return shortPageLabel ? `OCR ${shortPageLabel}` : 'Running OCR…';
    if (pageState === 'queued') return shortPageLabel ? `Queued ${shortPageLabel}` : 'Queued…';
    return shortPageLabel ? `${shortPageLabel} ready` : 'OCR ready';
  });

  let showVolumeCount = $derived(
    status !== null && status.totalPages > 0 && pageState !== 'downloading'
  );

  let volumePercent = $derived.by(() => {
    if (!status) return 0;
    if (status.phase === 'downloading' && status.downloadTotal) {
      return Math.min(100, Math.round(((status.downloadLoaded ?? 0) / status.downloadTotal) * 100));
    }
    if (status.totalPages <= 0) return 0;
    if (status.donePages >= status.totalPages) return 100;
    return Math.min(99, Math.floor((status.donePages / status.totalPages) * 100));
  });
  // Sit in the bottom-right, slid left of QuickActions (48px at end-3) when it is enabled.
  let rightClass = $derived(
    $settings.quickActions
      ? 'right-[4.5rem] max-w-[calc(100vw-5.5rem)]'
      : 'right-3 max-w-[calc(100vw-1.5rem)]'
  );
</script>

{#if status && visible}
  <div
    class={`fixed bottom-5 z-20 flex items-center gap-1.5 overflow-hidden rounded-full px-2.5 py-1 text-[11px] leading-tight text-white shadow-md ${rightClass}`}
    style="backdrop-filter: blur(8px); background-color: rgba(17, 24, 39, 0.82);"
    role="status"
    aria-live="polite"
    data-testid="browser-ocr-status"
  >
    {#if minimized}
      <button
        type="button"
        class="flex items-center gap-1.5 text-left"
        onclick={() => (minimized = false)}
        aria-label="Expand OCR status"
        title="Expand OCR status"
      >
        {#if pageState === 'ready'}
          <span class="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-green-400"></span>
        {:else}
          <Spinner size="4" class="h-3 w-3 shrink-0" />
        {/if}
        <span class="font-medium tabular-nums" data-testid="browser-ocr-volume-status">
          {volumePercent}%
        </span>
      </button>
    {:else}
      <button
        type="button"
        class="flex min-w-0 items-center gap-1.5 text-left"
        onclick={() => (minimized = true)}
        aria-label="Minimize OCR status"
        title="Minimize OCR status"
      >
        {#if pageState === 'ready'}
          <span class="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-green-400"></span>
        {:else}
          <Spinner size="4" class="h-3 w-3 shrink-0" />
        {/if}
        <span class="truncate font-medium" data-testid="browser-ocr-page-status">
          {pageStatusText}
        </span>
        {#if showVolumeCount}
          <span class="shrink-0 text-gray-300 tabular-nums" data-testid="browser-ocr-volume-status">
            · {status.donePages}/{status.totalPages}
          </span>
        {/if}
      </button>
      <button
        type="button"
        class="-mr-0.5 shrink-0 rounded-full p-0.5 text-gray-400 hover:bg-white/15 hover:text-white"
        aria-label="Stop OCR"
        title="Stop OCR"
        onclick={() => stopBrowserOcr(volumeUuid)}
      >
        <CloseOutline size="xs" />
      </button>
    {/if}

    <div class="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-white/15">
      <div
        class="h-full bg-primary-500 transition-[width] duration-200"
        style:width={`${volumePercent}%`}
      ></div>
    </div>
  </div>
{/if}
