<script lang="ts">
  import type { VolumeMetadata } from '#lib/types/index.js';
  import { ListgroupItem, Button, Spinner, Badge } from 'flowbite-svelte';
  import { BookOpenOutline, DownloadSolid, TrashBinSolid } from 'flowbite-svelte-icons';
  import { downloadQueue } from '#lib/util/download-queue.js';
  import { progressTrackerStore } from '#lib/util/progress-tracker.js';
  import { showSnackbar, promptConfirmation } from '#lib/util/index.js';
  import { unifiedCloudManager } from '#lib/util/sync/unified-cloud-manager.js';
  import {
    getArchiveSize,
    getCloudFileId,
    getCloudProvider,
    getCloudSize,
    getCloudModifiedTime
  } from '#lib/util/cloud-fields.js';
  import { formatArchiveSize } from '#lib/util/format-size.js';
  import type { CloudFileMetadata } from '#lib/util/sync/provider-interface.js';
  import { PROVIDER_SHORT_LABELS, PROVIDER_BADGE_COLORS } from '#lib/util/sync/provider-display.js';
  import { openVolume } from '#lib/catalog/open-volume.js';
  import { isStreamable } from '#lib/catalog/volume-state.js';
  import { miscSettings } from '#lib/settings/misc.js';
  import { routeParams, viewToHash } from '#lib/util/hash-router.js';
  import {
    archiveDeleteRefusal,
    cloudProviderOf,
    deleteErrorMessage,
    folderStaysNote
  } from '#lib/util/page-folder-controls.js';
  import PlaceholderThumbnail from './PlaceholderThumbnail.svelte';
  import DownloadBadge from './DownloadBadge.svelte';

  interface Props {
    volume: VolumeMetadata;
    variant?: 'list' | 'grid';
  }

  let { volume, variant = 'list' }: Props = $props();

  let volName = $derived(decodeURI(volume.volume_title));

  // Get cloud metadata using helpers
  let cloudFileId = $derived(getCloudFileId(volume));
  let cloudProvider = $derived(getCloudProvider(volume));
  let cloudSize = $derived(getCloudSize(volume));

  // The download size, in the same words a real volume row uses.
  let sizeDisplay = $derived(formatArchiveSize(getArchiveSize(volume) ?? 0) || 'Unknown size');

  // Read from its page folder without a download, whether or not an archive is
  // there too. A folder alone is nothing the reader may delete.
  let streams = $derived(isStreamable(volume));
  let isFolderOnly = $derived(streams && !cloudFileId);
  let contents = $derived(isFolderOnly ? 'page folder' : sizeDisplay);
  let shownProvider = $derived(cloudProviderOf(volume));

  let providerName = $derived(shownProvider ? PROVIDER_SHORT_LABELS[shownProvider] : 'Cloud');
  let badgeColor = $derived(shownProvider ? PROVIDER_BADGE_COLORS[shownProvider] : 'gray');
  let opensOnPick = $derived(streams && $miscSettings.streamOpenMode === 'open');
  let badgeText = $derived(opensOnPick ? `Streams from ${providerName}` : providerName);
  let readerLink = $derived(
    viewToHash({
      type: 'reader',
      seriesId: $routeParams.manga ?? volume.series_title,
      volumeId: volume.volume_uuid
    })
  );

  // Track queue state
  let queueState = $state($downloadQueue);
  $effect(() => {
    return downloadQueue.subscribe((value) => {
      queueState = value;
    });
  });

  // Track progress from progress tracker (for active downloads)
  let progressState = $state($progressTrackerStore);
  $effect(() => {
    return progressTrackerStore.subscribe((value) => {
      progressState = value;
    });
  });

  let processId = $derived(`download-${isFolderOnly ? volume.volume_uuid : cloudFileId}`);
  let downloadProcess = $derived.by(() => {
    return progressState.processes.find((p) => p.id === processId);
  });

  // Check both queue and active download states
  let isQueued = $derived(queueState.some((item) => item.volumeUuid === volume.volume_uuid));
  let isActivelyDownloading = $derived(!!downloadProcess);
  let isDownloading = $derived(isQueued || isActivelyDownloading);
  let downloadProgress = $derived(downloadProcess?.progress || 0);
  let downloadStatus = $derived(downloadProcess?.status || '');

  function onDownloadClicked(e: Event) {
    e.stopPropagation();
    downloadQueue.queueVolume(volume);
  }

  function onOpenClicked(e: MouseEvent) {
    // The link opens the reader too: a click for a new tab is the browser's.
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    openVolume(volume);
  }

  async function onDeleteClicked(e: Event) {
    e.stopPropagation();

    const pageFolder = volume.cloudPageFolder ?? null;
    const refusal = archiveDeleteRefusal(pageFolder);
    if (refusal) {
      showSnackbar(refusal);
      return;
    }
    const question = `Delete ${volName} from ${providerName}?${folderStaysNote(pageFolder)}`;
    promptConfirmation(question, async () => {
      try {
        if (!cloudFileId || !cloudProvider) {
          throw new Error('No cloud file metadata');
        }

        // Construct CloudFileMetadata object from volume fields
        const cloudFile: CloudFileMetadata = {
          provider: cloudProvider,
          fileId: cloudFileId,
          path: volume.cloudPath ?? `${volume.series_title}/${volume.volume_title}.cbz`,
          modifiedTime: getCloudModifiedTime(volume) || new Date().toISOString(),
          size: cloudSize || 0
        };

        await unifiedCloudManager.deleteFile(cloudFile);
        showSnackbar(`Deleted ${volName} from ${providerName}`);
      } catch (error) {
        console.error(`Failed to delete from ${providerName}:`, error);
        const reason = error instanceof Error ? error.message : 'Unknown error';
        showSnackbar(deleteErrorMessage(error, `Failed to delete: ${reason}`));
      }
    });
  }
</script>

{#if variant === 'list'}
  <div
    class:relative={streams}
    class="divide-y divide-gray-200 rounded-lg border border-gray-200 dark:divide-gray-600 dark:border-gray-700"
  >
    <ListgroupItem class={streams ? 'py-4' : 'py-4 opacity-70'}>
      <!-- Wrapper exists only to anchor the badge; the icon keeps its own box. A
           placeholder wears the SAME mark as a metadata-only row, so the two absent
           states read identically wherever they are listed side by side. -->
      <div class="relative mr-3 flex-shrink-0">
        {#if streams}
          <BookOpenOutline class="h-[70px] w-[50px] text-blue-400" />
        {:else}
          <DownloadSolid class="h-[70px] w-[50px] text-blue-400" />
        {/if}
        {#if !isDownloading && !opensOnPick}
          <DownloadBadge size="sm" class="right-0.5 bottom-0.5" />
        {/if}
      </div>
      <div class="flex w-full flex-row items-center justify-between gap-5">
        <div>
          {#if streams}
            <a
              href={readerLink}
              onclick={onOpenClicked}
              class="font-semibold text-gray-900 dark:text-white"
            >
              {volName}
              <!-- The whole row is the link, under the buttons beside it. -->
              <span class="absolute inset-0" aria-hidden="true"></span>
            </a>
          {:else}
            <p class="font-semibold text-gray-400">{volName}</p>
          {/if}
          <div class="flex items-center gap-2">
            <p data-testid="archive-size" class="text-sm text-gray-500">
              In Cloud • {contents}
            </p>
            <Badge color={badgeColor} class="text-xs">{badgeText}</Badge>
          </div>
        </div>
        <div class="flex items-center gap-2" class:relative={streams} class:z-10={streams}>
          {#if isDownloading}
            <Button color="light" disabled={true}>
              <Spinner size="4" class="me-2" />
              <span>{Math.round(downloadProgress)}%</span>
            </Button>
          {:else}
            <Button
              color="blue"
              title={streams ? 'Download for offline reading' : undefined}
              onclick={onDownloadClicked}
            >
              <DownloadSolid class="me-2 h-4 w-4" />
              <span>Download</span>
            </Button>
            {#if !isFolderOnly}
              <Button color="red" onclick={onDeleteClicked}>
                <TrashBinSolid class="me-2 h-4 w-4" />
                <span>Delete</span>
              </Button>
            {/if}
          {/if}
        </div>
      </div>
    </ListgroupItem>
  </div>
{:else if streams}
  <!-- Grid view of a volume that streams: the card opens it, a button downloads it. -->
  <div
    class="relative rounded-lg border-2 border-transparent p-3 transition-colors hover:bg-gray-100 dark:hover:bg-gray-700"
  >
    <button
      onclick={onDownloadClicked}
      disabled={isDownloading}
      title="Download for offline reading"
      class="absolute right-2 bottom-2 z-10 flex h-8 w-8 items-center justify-center rounded-full bg-gray-800/80 hover:bg-gray-700/80"
    >
      {#if isDownloading}
        <Spinner size="4" />
      {:else}
        <DownloadSolid class="h-4 w-4 text-white" />
      {/if}
    </button>
    <!-- `block`, never `flex`: as in `VolumeItem`, for Migaku. -->
    <a href={readerLink} onclick={onOpenClicked} class="block space-y-[5px] text-center">
      <!-- Firefox makes no click of a press whose element went away before the
           release, and the cover arrives when it likes: the link takes the press. -->
      <div class="pointer-events-none relative mx-auto w-fit">
        <PlaceholderThumbnail {volume} message={volName} />
        {#if !opensOnPick}
          <DownloadBadge class="right-1 bottom-1" />
        {/if}
      </div>
      <p class="mx-auto line-clamp-2 font-semibold sm:w-[250px]">{volName}</p>
      <div
        class="flex flex-wrap items-center justify-center gap-x-2 px-8 text-xs text-gray-500 dark:text-gray-400"
      >
        <Badge color={badgeColor} class="text-xs">{badgeText}</Badge>
        <span data-testid="archive-size">{contents}</span>
      </div>
    </a>
  </div>
{:else}
  <!-- Grid view -->
  <button
    onclick={onDownloadClicked}
    disabled={isDownloading}
    class="relative flex flex-col items-center gap-[5px] rounded-lg border-2 border-transparent p-3 text-center opacity-70 transition-colors hover:bg-gray-100 dark:hover:bg-gray-700"
    class:cursor-not-allowed={isDownloading}
  >
    <div class="relative">
      <PlaceholderThumbnail {isDownloading} showDownloadUI={true} {volume} />
      {#if !isDownloading}
        <DownloadBadge class="right-1 bottom-1" />
      {/if}
    </div>
    <p class="line-clamp-2 font-semibold sm:w-[250px]">{volName}</p>
    <div
      class="flex flex-wrap items-center justify-center gap-x-2 text-xs text-gray-500 dark:text-gray-400"
    >
      <Badge color={badgeColor} class="text-xs">{providerName}</Badge>
      <span data-testid="archive-size">{sizeDisplay}</span>
    </div>
  </button>
{/if}
