<script lang="ts">
  import { onMount } from 'svelte';
  import { Button, Modal, Label, Input, Select, Spinner } from 'flowbite-svelte';
  import { volumeEditorModalStore, closeVolumeEditor } from '#lib/util/modals.js';
  import {
    getAllSeriesOptions,
    generateNewSeriesUuid,
    updateVolumeInDb,
    renameVolumeInCloud,
    updateVolumeStats,
    updateVolumeCover,
    resetVolumeCover,
    getVolumeData,
    calculateVolumeCharacterCount,
    getNextVolumeUuidInSeries,
    completionDateInputValue,
    completedAtFromDateInput
  } from '#lib/util/volume-editor.js';
  import { showSnackbar } from '#lib/util/index.js';
  import { sanitizeRenameTitle } from '#lib/util/sanitize-title.js';
  import { ProviderError } from '#lib/util/sync/provider-interface.js';
  import { renameRefusalMessage } from '#lib/util/sync/account-capabilities.js';
  import type { VolumeMetadata } from '#lib/types/index.js';
  import { get } from 'svelte/store';
  import { figuresFor, readingStats, readingStatsReady } from '#lib/reading-history/stats-store.js';
  import VolumeEditorCoverPicker from './VolumeEditorCoverPicker.svelte';
  import {
    RASTER_FORMAT_NAMES,
    displayableCoverBlob,
    sniffRasterBlob
  } from '#lib/util/raster-image.js';

  let open = $state(false);
  let loading = $state(true);
  let saving = $state(false);
  let volumeUuid = $state('');

  // Original data for comparison
  let originalMetadata: VolumeMetadata | null = $state(null);
  // Editable form state
  let seriesUuid = $state('');
  let seriesTitle = $state('');
  let volumeTitle = $state('');
  let isNewSeries = $state(false);
  let newSeriesName = $state('');

  // Reading stats
  let progress = $state(0);
  /** The page as loaded: a save that leaves it alone changes no position. */
  let loadedProgress: number | undefined;
  let timeReadInMinutes = $state(0);
  /** Time read as the stats showed it when the editor opened: a save records the difference. */
  let loadedMinutes = 0;
  /** Characters read, likewise: an edit after Mark as unread takes back no more than these. */
  let loadedChars = 0;

  // Completion date (#304): shown for a finished or dated volume, edited as a local day.
  let datable = $state(false);
  let completedOn = $state('');
  let loadedCompletedOn = '';
  let loadedCompletedAt: string | undefined;
  let today = $state('');

  // Time display as hh:mm
  let timeHours = $state(0);
  let timeMinutes = $state(0);

  // Volume stats (read-only, from metadata)
  let characterCount = $state(0);
  let pageCount = $state(0);
  /** Characters up to each page, as the reader counts them; empty when unknown. */
  let pageCharCounts = $state<number[]>([]);
  let missingPagePaths = $state<string[]>([]);

  // Characters up to the page: counted, else in proportion to the page number
  let chars = $derived.by(() => {
    if (pageCharCounts.length > 0) {
      return pageCharCounts[Math.floor(Math.min(progress, pageCharCounts.length)) - 1] ?? 0;
    }
    return pageCount > 0 ? Math.round((progress / pageCount) * characterCount) : 0;
  });

  // Sync time fields to/from timeReadInMinutes
  function updateTimeFromMinutes(totalMinutes: number) {
    timeHours = Math.floor(totalMinutes / 60);
    timeMinutes = totalMinutes % 60;
  }

  function updateMinutesFromTime() {
    // Ensure non-negative values
    timeHours = Math.max(0, Math.floor(timeHours) || 0);
    timeMinutes = Math.max(0, Math.min(59, Math.floor(timeMinutes) || 0));
    timeReadInMinutes = timeHours * 60 + timeMinutes;
  }

  // Cover
  let thumbnailUrl = $state<string | null>(null);
  let showCoverPicker = $state(false);
  let hasNextSeriesVolume = $state(false);
  let coverPickerInitialPageIndex = $state<number | null>(null);
  let coverPickerOpenCropperOnLoad = $state(false);
  let lastCropZone = $state<{
    xPercent: number;
    yPercent: number;
    widthPercent: number;
    heightPercent: number;
    aspectRatio: number;
  } | null>(null);

  // Series options for dropdown
  let seriesOptions = $state<{ uuid: string; title: string }[]>([]);

  let pendingOpenCoverPicker = false;

  // Capture Escape so it doesn't propagate to the series page's back-navigation handler
  $effect(() => {
    if (!open) return;

    function handleKeydown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        handleClose();
      }
    }

    window.addEventListener('keydown', handleKeydown, true);
    return () => window.removeEventListener('keydown', handleKeydown, true);
  });

  onMount(() => {
    const unsubscribe = volumeEditorModalStore.subscribe(async (value) => {
      if (value?.open && value.volumeUuid) {
        open = true;
        volumeUuid = value.volumeUuid;
        pendingOpenCoverPicker = value.openCoverPicker ?? false;
        await loadVolumeData();
        if (pendingOpenCoverPicker) {
          pendingOpenCoverPicker = false;
          openCoverPicker();
        }
      }
    });
    return unsubscribe;
  });

  async function loadVolumeData(targetVolumeUuid: string = volumeUuid) {
    loading = true;
    try {
      volumeUuid = targetVolumeUuid;

      // Load series options
      seriesOptions = await getAllSeriesOptions();

      // Load volume data
      const data = await getVolumeData(volumeUuid);
      if (!data) {
        showSnackbar('Volume not found');
        handleCancel();
        return;
      }

      originalMetadata = data.metadata;
      // Populate form fields
      seriesUuid = data.metadata.series_uuid;
      seriesTitle = data.metadata.series_title;
      volumeTitle = data.metadata.volume_title;
      pageCount = data.metadata.page_count || 0;
      missingPagePaths = data.metadata.missing_page_paths || [];

      pageCharCounts = data.metadata.page_char_counts ?? [];
      characterCount = pageCharCounts.at(-1) ?? (await calculateVolumeCharacterCount(volumeUuid));

      progress = loadedProgress = data.stats.progress || 0;
      // A save records the DIFFERENCE from the time shown here, so it must be
      // the counted figure: before the stats' first pass the history half is
      // empty and the baseline alone would make every edit overshoot.
      await readingStatsReady();
      const figures = figuresFor(get(readingStats), volumeUuid, data.stats);
      timeReadInMinutes = figures.minutes;
      loadedMinutes = timeReadInMinutes;
      loadedChars = figures.chars;
      updateTimeFromMinutes(timeReadInMinutes);

      loadedCompletedAt = data.stats.completedAt;
      datable = data.stats.completed || !!loadedCompletedAt;
      completedOn = loadedCompletedOn = completionDateInputValue(loadedCompletedAt);
      today = completionDateInputValue(new Date().toISOString());

      isNewSeries = false;
      newSeriesName = '';

      // Determine next-volume availability for "Use + Next Volume"
      hasNextSeriesVolume =
        (await getNextVolumeUuidInSeries(data.metadata.series_uuid, data.metadata.volume_uuid)) !==
        null;

      // Regenerate thumbnail URL
      if (thumbnailUrl) {
        URL.revokeObjectURL(thumbnailUrl);
      }
      const cover = displayableCoverBlob(data.metadata.thumbnail);
      if (cover) {
        thumbnailUrl = URL.createObjectURL(cover);
      } else {
        thumbnailUrl = null;
      }
    } catch (err) {
      console.error('Error loading volume data:', err);
      showSnackbar('Failed to load volume data');
    } finally {
      loading = false;
    }
  }

  function handleSeriesChange(event: Event) {
    const target = event.target as HTMLSelectElement;
    const value = target.value;

    if (value === '__new__') {
      isNewSeries = true;
      newSeriesName = '';
    } else {
      isNewSeries = false;
      seriesUuid = value;
      // Find the title for this UUID
      const series = seriesOptions.find((s) => s.uuid === value);
      if (series) {
        seriesTitle = series.title;
      }
    }
  }

  async function handleSave() {
    if (!originalMetadata) return;

    // A cleared field changes nothing ("Mark as unread" is the un-finish).
    let completedAt: string | undefined;
    if (datable && completedOn && completedOn !== loadedCompletedOn) {
      completedAt = completedAtFromDateInput(completedOn, loadedCompletedAt) ?? undefined;
      if (!completedAt) {
        showSnackbar('Pick a finish date that is not in the future.');
        return;
      }
    }

    saving = true;
    try {
      // Determine final series UUID and title
      let finalSeriesUuid = seriesUuid;
      let finalSeriesTitle = seriesTitle;

      if (isNewSeries) {
        const safeNewSeries = sanitizeRenameTitle(newSeriesName);
        if (safeNewSeries.empty) {
          showSnackbar('Please enter a series name');
          saving = false;
          return;
        }
        if (safeNewSeries.changed) {
          showSnackbar(`Series saved as “${safeNewSeries.value}” to keep the name file-safe.`);
        }
        finalSeriesUuid = generateNewSeriesUuid();
        finalSeriesTitle = safeNewSeries.value;
      }

      // Sanitize the volume title so the stored title is a legal name on every sink
      // (cloud + filesystem + OneDrive + export); title === path going forward. The series
      // title is sanitized only when a NEW series is created (above) or via the series-rename
      // flow — sanitizing an existing series here would split it across two cloud folders.
      const safeVolume = sanitizeRenameTitle(volumeTitle);
      if (safeVolume.empty) {
        showSnackbar("Volume name can't be empty or only unusable characters.");
        return;
      }
      if (safeVolume.changed) {
        showSnackbar(`Volume saved as “${safeVolume.value}” to keep the name file-safe.`);
      }
      volumeTitle = safeVolume.value;

      // Update IndexedDB metadata
      const metadataUpdates: Partial<VolumeMetadata> = {};

      if (finalSeriesUuid !== originalMetadata.series_uuid) {
        metadataUpdates.series_uuid = finalSeriesUuid;
      }
      if (finalSeriesTitle !== originalMetadata.series_title) {
        metadataUpdates.series_title = finalSeriesTitle;
      }
      if (volumeTitle !== originalMetadata.volume_title) {
        metadataUpdates.volume_title = volumeTitle;
      }

      if (
        finalSeriesTitle !== originalMetadata.series_title ||
        volumeTitle !== originalMetadata.volume_title
      ) {
        // The cloud rename GATES the local update: it must succeed first so the
        // remote .mokuro/cbz/cover are renamed (and the sidecar content
        // regenerated) before we change local metadata. If it fails — offline,
        // read-only, etc. — we abort the local rename so the library and cloud
        // stay in sync, and tell the user why nothing changed.
        try {
          await renameVolumeInCloud(originalMetadata, finalSeriesTitle, volumeTitle);
        } catch (renameErr) {
          // Another volume's backup already occupies the new name. Nothing was
          // written yet — offer to overwrite it or keep everything unchanged.
          // The message names it as the cloud does: its folder may be another
          // spelling of the series title.
          if (renameErr instanceof ProviderError && renameErr.code === 'TARGET_EXISTS') {
            const overwrite = confirm(
              `${renameErr.message}. ` +
                `Overwrite it with this volume? The existing backup will be deleted.`
            );
            if (!overwrite) {
              showSnackbar('Rename cancelled — nothing was changed.');
              return;
            }
            try {
              await renameVolumeInCloud(originalMetadata, finalSeriesTitle, volumeTitle, {
                overwrite: true
              });
            } catch (overwriteErr) {
              console.error('Cloud rename (overwrite) failed; local rename aborted:', overwriteErr);
              showSnackbar(
                renameRefusalMessage(overwriteErr) ??
                  "Couldn't rename: the change couldn't be saved to your cloud, so it wasn't applied locally either (kept in sync). Check your connection and try again."
              );
              return;
            }
          } else {
            console.error('Cloud rename failed; local rename aborted:', renameErr);
            // A permission refusal says so; only the rest is a connection problem.
            showSnackbar(
              renameRefusalMessage(renameErr) ??
                "Couldn't rename: the change couldn't be saved to your cloud, so it wasn't applied locally either (kept in sync). Check your connection and try again."
            );
            return;
          }
        }
      }

      if (Object.keys(metadataUpdates).length > 0) {
        await updateVolumeInDb(volumeUuid, metadataUpdates);
      }

      // Update localStorage stats
      updateVolumeStats(volumeUuid, {
        progress: progress || 0, // an emptied field is page 0
        loadedProgress,
        chars,
        charsRead: loadedChars,
        timeRead: { from: loadedMinutes, to: timeReadInMinutes },
        ...(completedAt && { completedAt }),
        series_uuid: finalSeriesUuid,
        series_title: finalSeriesTitle,
        volume_title: volumeTitle
      });

      showSnackbar('Volume updated');

      // Call onSave callback if provided
      if ($volumeEditorModalStore?.onSave) {
        $volumeEditorModalStore.onSave();
      }

      handleClose();
    } catch (err) {
      console.error('Error saving volume:', err);
      showSnackbar('Failed to save changes');
    } finally {
      saving = false;
    }
  }

  function handleResetProgress() {
    progress = 0;
    loadedProgress = undefined; // an edit even on page 0, where Mark as unread left it
    timeReadInMinutes = 0;
    timeHours = 0;
    timeMinutes = 0;
  }

  async function handleResetCover() {
    try {
      saving = true;
      await resetVolumeCover(volumeUuid);

      // Reload thumbnail
      const data = await getVolumeData(volumeUuid);
      const cover = displayableCoverBlob(data?.metadata.thumbnail);
      if (cover) {
        if (thumbnailUrl) URL.revokeObjectURL(thumbnailUrl);
        thumbnailUrl = URL.createObjectURL(cover);
      }

      showSnackbar('Cover reset to first page');
    } catch (err) {
      console.error('Error resetting cover:', err);
      showSnackbar('Failed to reset cover');
    } finally {
      saving = false;
    }
  }

  /** Raster bytes only, whatever the file's type or name says (SVG is unsupported). */
  async function isValidImageFile(file: File): Promise<boolean> {
    return (await sniffRasterBlob(file).catch(() => null)) !== null;
  }

  function openCoverPicker() {
    coverPickerInitialPageIndex = null;
    coverPickerOpenCropperOnLoad = false;
    showCoverPicker = true;
  }

  function applyCoverPickerContext(context?: {
    pageIndex: number | null;
    cropZone: {
      xPercent: number;
      yPercent: number;
      widthPercent: number;
      heightPercent: number;
      aspectRatio: number;
    } | null;
  }) {
    if (!context) return;
    coverPickerInitialPageIndex = context.pageIndex;
    if (context.cropZone) {
      lastCropZone = context.cropZone;
    }
  }

  async function handleCoverSelected(
    file: File,
    context?: {
      pageIndex: number | null;
      cropZone: {
        xPercent: number;
        yPercent: number;
        widthPercent: number;
        heightPercent: number;
        aspectRatio: number;
      } | null;
    }
  ) {
    showCoverPicker = false;
    applyCoverPickerContext(context);
    await saveCover(file);
  }

  async function handleCoverSelectedAndNext(
    file: File,
    context?: {
      pageIndex: number | null;
      cropZone: {
        xPercent: number;
        yPercent: number;
        widthPercent: number;
        heightPercent: number;
        aspectRatio: number;
      } | null;
    }
  ) {
    showCoverPicker = false;
    applyCoverPickerContext(context);

    const currentVolumeUuid = volumeUuid;
    const currentSeriesUuid = seriesUuid;

    await saveCover(file);

    const nextVolumeUuid = await getNextVolumeUuidInSeries(currentSeriesUuid, currentVolumeUuid);
    if (!nextVolumeUuid) {
      showSnackbar('No next volume in this series');
      return;
    }

    coverPickerOpenCropperOnLoad = true;
    await loadVolumeData(nextVolumeUuid);
    showCoverPicker = true;
  }

  async function saveCover(file: File) {
    if (!(await isValidImageFile(file))) {
      showSnackbar(`Please select a ${RASTER_FORMAT_NAMES} image (SVG is not supported)`);
      return;
    }

    try {
      saving = true;
      await updateVolumeCover(volumeUuid, file);

      // Reload thumbnail
      const data = await getVolumeData(volumeUuid);
      const cover = displayableCoverBlob(data?.metadata.thumbnail);
      if (cover) {
        if (thumbnailUrl) URL.revokeObjectURL(thumbnailUrl);
        thumbnailUrl = URL.createObjectURL(cover);
      }

      showSnackbar('Cover updated');
    } catch (err) {
      console.error('Error updating cover:', err);
      showSnackbar('Failed to update cover');
    } finally {
      saving = false;
    }
  }

  function handleCancel() {
    if ($volumeEditorModalStore?.onCancel) {
      $volumeEditorModalStore.onCancel();
    }
    handleClose();
  }

  function handleClose() {
    open = false;
    loading = true; // Reset for next open
    if (thumbnailUrl) {
      URL.revokeObjectURL(thumbnailUrl);
      thumbnailUrl = null;
    }
    closeVolumeEditor();
  }
</script>

<Modal bind:open size="lg" onclose={handleClose}>
  <div class="p-2">
    <h3 class="mb-4 text-xl font-semibold text-gray-900 dark:text-white">Edit Volume</h3>

    {#if loading}
      <div class="flex items-center justify-center py-12">
        <Spinner size="8" />
      </div>
    {:else}
      <div class="flex flex-col gap-6">
        <!-- Top section: Cover + Metadata -->
        <div class="flex gap-6">
          <!-- Cover Image -->
          <div class="flex flex-col items-center gap-2">
            <div
              class="flex h-[175px] w-[125px] items-center justify-center overflow-hidden rounded-lg border border-gray-300 bg-gray-100 dark:border-gray-900 dark:bg-black"
            >
              {#if thumbnailUrl}
                <img
                  src={thumbnailUrl}
                  alt="Cover"
                  class="max-h-[175px] max-w-[125px] object-contain"
                />
              {:else}
                <span class="text-sm text-gray-400">No cover</span>
              {/if}
            </div>
            <div class="flex gap-1">
              <Button size="xs" color="light" onclick={openCoverPicker}>Change</Button>
              <Button size="xs" color="light" onclick={handleResetCover} disabled={saving}>
                Reset
              </Button>
            </div>
          </div>

          <!-- Metadata Fields -->
          <div class="flex flex-1 flex-col gap-3">
            <!-- Series -->
            <div>
              <Label for="series" class="mb-1">Series</Label>
              <div class="flex gap-2">
                {#if isNewSeries}
                  <Input
                    id="new-series"
                    bind:value={newSeriesName}
                    placeholder="Enter new series name"
                    class="flex-1"
                  />
                  <Button size="sm" color="light" onclick={() => (isNewSeries = false)}>
                    Cancel
                  </Button>
                {:else}
                  <Select id="series" class="flex-1" onchange={handleSeriesChange}>
                    {#each seriesOptions as series}
                      <option value={series.uuid} selected={series.uuid === seriesUuid}>
                        {series.title}
                      </option>
                    {/each}
                    <option value="__new__">+ Create new series...</option>
                  </Select>
                {/if}
              </div>
            </div>

            <!-- Volume Name -->
            <div>
              <Label for="volume-title" class="mb-1">Volume Name</Label>
              <Input id="volume-title" bind:value={volumeTitle} />
            </div>

            <!-- Volume UUID (read-only) -->
            <div>
              <Label class="mb-1 text-gray-500">Volume UUID</Label>
              <code
                class="block rounded bg-gray-100 px-2 py-1 text-xs text-gray-600 dark:bg-gray-800 dark:text-gray-400"
              >
                {volumeUuid}
              </code>
            </div>
          </div>
        </div>

        <!-- Reading Progress Section -->
        <div class="rounded-lg border border-gray-200 p-4 dark:border-gray-700">
          <div class="mb-3 flex items-center justify-between">
            <h4 class="font-medium text-gray-900 dark:text-white">Reading Progress</h4>
            <Button size="xs" color="red" outline onclick={handleResetProgress}>Reset All</Button>
          </div>

          <div class="grid grid-cols-2 gap-4">
            <div>
              <Label for="progress" class="mb-1">Current Page</Label>
              <div class="flex items-center gap-2">
                <Input
                  id="progress"
                  type="number"
                  bind:value={progress}
                  min={0}
                  max={pageCount}
                  class="w-24"
                />
                <span class="text-sm text-gray-500">/ {pageCount}</span>
              </div>
            </div>

            <div>
              <Label class="mb-1 text-gray-500">Characters Read</Label>
              <div class="flex items-center gap-2 py-2">
                <span class="text-sm text-gray-600 dark:text-gray-400">
                  {(chars ?? 0).toLocaleString()} / {(characterCount ?? 0).toLocaleString()}
                </span>
              </div>
            </div>

            <div>
              <Label for="time-hours" class="mb-1">Time Read</Label>
              <div class="flex items-center gap-1">
                <Input
                  id="time-hours"
                  type="number"
                  bind:value={timeHours}
                  oninput={updateMinutesFromTime}
                  min={0}
                  class="w-16"
                />
                <span class="text-sm text-gray-500">h</span>
                <Input
                  id="time-minutes"
                  type="number"
                  bind:value={timeMinutes}
                  oninput={updateMinutesFromTime}
                  min={0}
                  max={59}
                  class="w-16"
                />
                <span class="text-sm text-gray-500">m</span>
              </div>
            </div>

            {#if datable}
              <div>
                <Label for="completed-on" class="mb-1">Finished On</Label>
                <Input
                  id="completed-on"
                  type="date"
                  bind:value={completedOn}
                  max={today}
                  required
                  class="w-40"
                />
              </div>
            {/if}
          </div>
          {#if datable}
            <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">
              Goals count a volume in the period it was finished. Closed periods keep the totals
              they closed with.
            </p>
          {/if}
        </div>

        <!-- Missing Pages Section (only shown if there are missing pages) -->
        {#if missingPagePaths.length > 0}
          <div
            class="rounded-lg border border-yellow-300 bg-yellow-50 p-4 dark:border-yellow-600 dark:bg-yellow-900/20"
          >
            <h4 class="mb-2 font-medium text-yellow-800 dark:text-yellow-200">
              Missing Pages ({missingPagePaths.length})
            </h4>
            <p class="mb-2 text-sm text-yellow-700 dark:text-yellow-300">
              The following pages were not found in the archive and have been replaced with
              placeholders:
            </p>
            <ul class="max-h-32 overflow-y-auto text-sm text-yellow-600 dark:text-yellow-400">
              {#each missingPagePaths as path}
                <li class="font-mono">{path}</li>
              {/each}
            </ul>
          </div>
        {/if}

        <!-- Actions -->
        <div class="relative z-10 flex justify-end gap-2">
          <Button color="alternative" onclick={handleCancel} disabled={saving}>Cancel</Button>
          <Button color="primary" onclick={handleSave} disabled={saving}>
            {#if saving}
              <Spinner size="4" class="mr-2" />
            {/if}
            Save
          </Button>
        </div>
      </div>
    {/if}
  </div>
</Modal>

<!-- Cover Picker Sub-Modal -->
{#if showCoverPicker}
  <VolumeEditorCoverPicker
    {volumeUuid}
    initialPageIndex={coverPickerInitialPageIndex}
    openCropperOnLoad={coverPickerOpenCropperOnLoad}
    {lastCropZone}
    hasNextVolume={hasNextSeriesVolume}
    onSelect={handleCoverSelected}
    onSelectAndNext={handleCoverSelectedAndNext}
    onCancel={() => (showCoverPicker = false)}
  />
{/if}
