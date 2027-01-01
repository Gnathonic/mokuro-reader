<script lang="ts">
  import type { VolumeMetadata } from '#lib/types/index.js';
  import { ListgroupItem, Button, Spinner, Badge } from 'flowbite-svelte';
  import { DownloadSolid, TrashBinSolid } from 'flowbite-svelte-icons';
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

  let providerName = $derived(cloudProvider ? PROVIDER_SHORT_LABELS[cloudProvider] : 'Cloud');
  let badgeColor = $derived(cloudProvider ? PROVIDER_BADGE_COLORS[cloudProvider] : 'gray');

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

  let processId = $derived(`download-${cloudFileId}`);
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

  async function onDeleteClicked(e: Event) {
    e.stopPropagation();

    promptConfirmation(`Delete ${volName} from ${providerName}?`, async () => {
      try {
        if (!cloudFileId || !cloudProvider) {
          throw new Error('No cloud file metadata');
        }

        // Construct CloudFileMetadata object from volume fields
        const cloudFile: CloudFileMetadata = {
          provider: cloudProvider,
          fileId: cloudFileId,
          path: `${volume.series_title}/${volume.volume_title}`,
          modifiedTime: getCloudModifiedTime(volume) || new Date().toISOString(),
          size: cloudSize || 0
        };

        await unifiedCloudManager.deleteFile(cloudFile);
        showSnackbar(`Deleted ${volName} from ${providerName}`);
      } catch (error) {
        console.error(`Failed to delete from ${providerName}:`, error);
        showSnackbar(
          `Failed to delete: ${error instanceof Error ? error.message : 'Unknown error'}`
        );
      }
    });
  }
</script>

{#if variant === 'list'}
  <div
    class="divide-y divide-gray-200 rounded-lg border border-gray-200 dark:divide-gray-600 dark:border-gray-700"
  >
    <ListgroupItem class="py-4 opacity-70">
      <!-- Wrapper exists only to anchor the badge; the icon keeps its own box. A
           placeholder wears the SAME mark as a metadata-only row, so the two absent
           states read identically wherever they are listed side by side. -->
      <div class="relative mr-3 flex-shrink-0">
        <DownloadSolid class="h-[70px] w-[50px] text-blue-400" />
        {#if !isDownloading}
          <DownloadBadge size="sm" class="right-0.5 bottom-0.5" />
        {/if}
      </div>
      <div class="flex w-full flex-row items-center justify-between gap-5">
        <div>
          <p class="font-semibold text-gray-400">{volName}</p>
          <div class="flex items-center gap-2">
            <p data-testid="archive-size" class="text-sm text-gray-500">
              In Cloud • {sizeDisplay}
            </p>
            <Badge color={badgeColor} class="text-xs">{providerName}</Badge>
          </div>
        </div>
        <div class="flex items-center gap-2">
          {#if isDownloading}
            <Button color="light" disabled={true}>
              <Spinner size="4" class="me-2" />
              {Math.round(downloadProgress)}%
            </Button>
          {:else}
            <Button color="blue" onclick={onDownloadClicked}>
              <DownloadSolid class="me-2 h-4 w-4" />
              <span>Download</span>
            </Button>
            <Button color="red" onclick={onDeleteClicked}>
              <TrashBinSolid class="me-2 h-4 w-4" />
              <span>Delete</span>
            </Button>
          {/if}
        </div>
      </div>
    </ListgroupItem>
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
