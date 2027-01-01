<script lang="ts">
  import { AccordionItem, Button, Label, Select } from 'flowbite-svelte';
  import { onMount } from 'svelte';
  import {
    miscSettings,
    updateMiscSetting,
    type BrowserOcrAutoRun,
    type BrowserOcrBackendPreference
  } from '#lib/settings/misc.js';
  import {
    PPOCR_LICENSE_URL,
    PPOCR_NOTICE_URL,
    clearModelCache,
    getModelCacheBytes
  } from '#lib/browser-ocr/models.js';
  import { isAppleMobile } from '#lib/browser-ocr/engine.js';
  import { clearSpeedTable, describeSpeedTable } from '#lib/browser-ocr/tuning.js';
  import { showSnackbar } from '#lib/util/index.js';

  const appleMobile = isAppleMobile();
  const autoRunItems: { value: BrowserOcrAutoRun; name: string }[] = [
    { value: 'ask', name: 'Ask before running' },
    { value: 'always', name: 'Always run OCR' },
    { value: 'never', name: 'Never ask' }
  ];

  const autoResumeItems: { value: BrowserOcrAutoRun; name: string }[] = [
    { value: 'ask', name: 'Ask to resume' },
    { value: 'always', name: 'Always resume' },
    { value: 'never', name: 'Never ask' }
  ];

  const backendItems: { value: BrowserOcrBackendPreference; name: string }[] = [
    { value: 'auto', name: 'Auto (recommended)' },
    { value: 'webgpu', name: 'WebGPU' },
    { value: 'wasm', name: 'CPU only (WASM)' }
  ];

  const workerItems: { value: number; name: string }[] = [
    { value: 0, name: 'Auto' },
    { value: 1, name: '1 worker' },
    { value: 2, name: '2 workers' },
    { value: 4, name: '4 workers' },
    { value: 6, name: '6 workers' },
    { value: 8, name: '8 workers' }
  ];

  let autoRun = $derived($miscSettings.browserOcrAutoRun);
  let autoResume = $derived($miscSettings.browserOcrAutoResume);
  let backend = $derived($miscSettings.browserOcrBackend);
  let workers = $derived($miscSettings.browserOcrWorkers);

  let cacheBytes = $state<number | null>(null);
  let clearing = $state(false);

  async function refreshCacheSize() {
    cacheBytes = await getModelCacheBytes();
  }

  let cleared = $state(0);
  let measured = $derived.by(() => {
    void cleared;
    return describeSpeedTable({
      only: backend === 'auto' ? undefined : backend,
      fixedWorkers: workers || undefined
    });
  });
  let autoLabel = $derived.by(() => {
    if (!measured) return 'Auto tests your device while it reads the first pages.';
    const { backend, workers } = measured;
    const engine = backend === 'webgpu' ? 'WebGPU' : 'CPU';
    return `Fastest on this device so far: ${engine}, ${workers} ${workers === 1 ? 'worker' : 'workers'}`;
  });

  function onMeasureAgain() {
    clearSpeedTable();
    cleared++;
    showSnackbar('OCR will test your device again');
  }

  onMount(() => {
    void refreshCacheSize();
  });

  async function onClearCache() {
    clearing = true;
    try {
      await clearModelCache();
      await refreshCacheSize();
      showSnackbar('Cleared cached OCR models');
    } finally {
      clearing = false;
    }
  }

  let cacheLabel = $derived.by(() => {
    if (cacheBytes === null) return 'Checking…';
    if (cacheBytes === 0) return 'Not downloaded';
    return `${(cacheBytes / 1e6).toFixed(1)} MB cached`;
  });
</script>

<AccordionItem>
  {#snippet header()}Local OCR{/snippet}
  <div class="flex flex-col gap-4">
    <div>
      <Label for="local-ocr-autorun" class="mb-1">Image-only volumes</Label>
      <Select
        id="local-ocr-autorun"
        items={autoRunItems}
        value={autoRun}
        onchange={(e) =>
          updateMiscSetting(
            'browserOcrAutoRun',
            (e.currentTarget as HTMLSelectElement).value as BrowserOcrAutoRun
          )}
      />
    </div>

    <div>
      <Label for="local-ocr-autoresume" class="mb-1">Interrupted OCR</Label>
      <Select
        id="local-ocr-autoresume"
        items={autoResumeItems}
        value={autoResume}
        onchange={(e) =>
          updateMiscSetting(
            'browserOcrAutoResume',
            (e.currentTarget as HTMLSelectElement).value as BrowserOcrAutoRun
          )}
      />
    </div>

    {#if appleMobile}
      <p class="text-sm text-gray-600 dark:text-gray-400">
        On iPhone and iPad, local OCR uses one CPU worker to limit memory use.
      </p>
    {:else}
      <div>
        <Label for="local-ocr-backend" class="mb-1">Engine</Label>
        <Select
          id="local-ocr-backend"
          items={backendItems}
          value={backend}
          onchange={(e) =>
            updateMiscSetting(
              'browserOcrBackend',
              (e.currentTarget as HTMLSelectElement).value as BrowserOcrBackendPreference
            )}
        />
      </div>

      <div>
        <Label for="local-ocr-workers" class="mb-1">Parallel workers</Label>
        <Select
          id="local-ocr-workers"
          items={workerItems}
          value={workers}
          onchange={(e) =>
            updateMiscSetting(
              'browserOcrWorkers',
              Number((e.currentTarget as HTMLSelectElement).value) || 0
            )}
        />
      </div>

      {#if backend === 'auto' || workers === 0}
        <div class="flex items-center justify-between gap-2">
          <span class="text-sm text-gray-600 dark:text-gray-400">{autoLabel}</span>
          <Button size="xs" color="alternative" disabled={!measured} onclick={onMeasureAgain}>
            Test again
          </Button>
        </div>
      {/if}
    {/if}

    <div class="flex items-center justify-between gap-2 pt-1">
      <div class="text-sm text-gray-600 dark:text-gray-400">
        <span class="block font-medium text-gray-900 dark:text-white">Model cache</span>
        <span>{cacheLabel}</span>
      </div>
      <Button
        size="xs"
        color="alternative"
        disabled={clearing || !cacheBytes}
        onclick={onClearCache}
      >
        {clearing ? 'Clearing…' : 'Clear cache'}
      </Button>
    </div>

    <p class="text-xs text-gray-500 dark:text-gray-400">
      Uses PP-OCR Manga (<a
        href={PPOCR_LICENSE_URL}
        target="_blank"
        rel="noopener noreferrer"
        class="underline hover:text-gray-700 dark:hover:text-gray-200"
      >
        Apache-2.0
      </a>;
      <a
        href={PPOCR_NOTICE_URL}
        target="_blank"
        rel="noopener noreferrer"
        class="underline hover:text-gray-700 dark:hover:text-gray-200"
      >
        notices &amp; dataset attribution
      </a>).
    </p>
  </div>
</AccordionItem>
