<script lang="ts">
  import { AccordionItem, Button, Label, Select } from 'flowbite-svelte';
  import { cachedPages, freeStreamedPages } from '#lib/reader/pages/index.js';
  import {
    miscSettings,
    STREAM_AHEAD_CHOICES,
    STREAM_CACHE_CHOICES,
    STREAM_OPEN_MODES,
    updateMiscSetting,
    type StreamAhead,
    type StreamCacheMB,
    type StreamOpenMode
  } from '#lib/settings/misc.js';
  import { formatArchiveSize } from '#lib/util/format-size.js';
  import { showSnackbar } from '#lib/util/index.js';

  const openNames: Record<StreamOpenMode, string> = {
    open: 'Open right away',
    download: 'Download first'
  };
  const aheadNames: Record<StreamAhead, string> = {
    auto: 'Auto (recommended)',
    3: '3 pages',
    25: '25 pages'
  };
  const cacheNames: Record<StreamCacheMB, string> = {
    auto: 'Auto (up to 2 GB)',
    500: '500 MB',
    1024: '1 GB',
    5120: '5 GB',
    10240: '10 GB',
    off: 'Do not keep pages'
  };
  const itemsOf = <T extends string | number>(choices: readonly T[], names: Record<T, string>) =>
    choices.map((value) => ({ value, name: names[value] }));

  type StreamKey = 'streamOpenMode' | 'streamAhead' | 'streamCacheMB';
  /** A select answers in text; the settings hold numbers too. */
  function choose(key: StreamKey, choices: readonly (string | number)[], event: Event) {
    const { value } = event.currentTarget as HTMLSelectElement;
    const choice = choices.find((c) => String(c) === value);
    if (choice !== undefined) updateMiscSetting(key, choice);
  }

  let keptBytes = $derived([...$cachedPages.values()].reduce((sum, { bytes }) => sum + bytes, 0));
  let keptLabel = $derived.by(() => {
    const volumes = $cachedPages.size;
    if (volumes === 0) return 'None on this device';
    return `${formatArchiveSize(keptBytes)}, ${volumes} volume${volumes === 1 ? '' : 's'}`;
  });

  let freeing = $state(false);

  async function onFreeSpace() {
    freeing = true;
    try {
      const freed = await freeStreamedPages();
      showSnackbar(freed > 0 ? `Freed ${formatArchiveSize(freed)}` : 'Nothing to free');
    } catch (error) {
      console.error('Freeing streamed pages failed:', error);
      showSnackbar('The streamed pages could not be removed. Try again.');
    } finally {
      freeing = false;
    }
  }
</script>

<AccordionItem>
  {#snippet header()}Streaming{/snippet}
  <div class="flex flex-col gap-4">
    <div>
      <Label for="stream-open-mode" class="mb-1">Volumes that are not on this device</Label>
      <Select
        id="stream-open-mode"
        items={itemsOf(STREAM_OPEN_MODES, openNames)}
        value={$miscSettings.streamOpenMode}
        onchange={(e) => choose('streamOpenMode', STREAM_OPEN_MODES, e)}
      />
      <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
        Only volumes stored as a folder of pages can be opened without downloading. Archives (.cbz)
        are always downloaded.
      </p>
    </div>

    <div>
      <Label for="stream-ahead" class="mb-1">Pages to load ahead</Label>
      <Select
        id="stream-ahead"
        items={itemsOf(STREAM_AHEAD_CHOICES, aheadNames)}
        value={$miscSettings.streamAhead}
        onchange={(e) => choose('streamAhead', STREAM_AHEAD_CHOICES, e)}
      />
    </div>

    <div>
      <Label for="stream-cache" class="mb-1">Space for streamed pages</Label>
      <Select
        id="stream-cache"
        items={itemsOf(STREAM_CACHE_CHOICES, cacheNames)}
        value={$miscSettings.streamCacheMB}
        onchange={(e) => choose('streamCacheMB', STREAM_CACHE_CHOICES, e)}
      />
    </div>

    <div class="flex items-center justify-between gap-2 pt-1">
      <div class="text-sm text-gray-600 dark:text-gray-400">
        <span class="block font-medium text-gray-900 dark:text-white">Streamed pages</span>
        {#key keptLabel}<span data-testid="streamed-pages">{keptLabel}</span>{/key}
        <span class="block text-xs">Pages not opened for 30 days are removed.</span>
      </div>
      <Button
        size="xs"
        color="alternative"
        class="shrink-0"
        disabled={freeing || $cachedPages.size === 0}
        onclick={onFreeSpace}
      >
        Free space
      </Button>
    </div>
  </div>
</AccordionItem>
