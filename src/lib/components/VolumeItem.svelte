<script module lang="ts">
  // Shared across all VolumeItem instances to ensure only one dropdown is open at a time
  const menuCloseCallbacks = new Set<() => void>();

  function closeAllMenus() {
    menuCloseCallbacks.forEach((cb) => cb());
  }
</script>

<script lang="ts">
  import {
    deleteVolume as deleteVolumeStats,
    progress,
    volumes as readingVolumes,
    settings,
    markVolumeAsComplete,
    markVolumeAsUnread
  } from '#lib/settings/index.js';
  import { volumes as catalogVolumes } from '#lib/catalog/index.js';
  import { hasPrimaryOcrMetadata } from '#lib/catalog/layer-char-counts.js';
  import { personalizedReadingSpeed } from '#lib/settings/reading-speed.js';
  import { figuresFor, readingStats } from '#lib/reading-history/stats-store.js';
  import { seriesSpeeds } from '#lib/reading-history/series-speeds.js';
  import type { VolumeMetadata, Page } from '#lib/types/index.js';
  import { promptConfirmation, showSnackbar } from '#lib/util/index.js';
  import { promptExtraction } from '#lib/util/modals.js';
  import { zipManga } from '#lib/util/zip.js';
  import {
    getCurrentPage,
    getProgressDisplay,
    isVolumeFinished
  } from '#lib/util/volume-helpers.js';
  import { ListgroupItem, Dropdown, DropdownItem, Badge, Button, Spinner } from 'flowbite-svelte';
  import {
    CheckCircleSolid,
    CloseCircleOutline,
    CheckCircleOutline,
    TrashBinSolid,
    FileLinesOutline,
    DotsVerticalOutline,
    CloudArrowUpOutline,
    ImageOutline,
    ExclamationCircleOutline,
    EditOutline,
    DownloadSolid,
    LanguageOutline
  } from 'flowbite-svelte-icons';
  import { browserOcrRuns, toggleBrowserOcr } from '#lib/browser-ocr/run-action.js';
  import { browserOcrStatus } from '#lib/browser-ocr/state.js';
  import { promptVolumeEditor } from '#lib/util/modals.js';
  import { db } from '#lib/catalog/db.js';
  import { listLayerMetas } from '#lib/catalog/layer-store.js';
  import { removeVolumeFiles, deleteVolumeCompletely } from '#lib/import/index.js';
  import { liveQuery } from 'dexie';
  import { nav, routeParams } from '#lib/util/hash-router.js';
  import PositionOfferChip from './PositionOfferChip.svelte';
  import BackupButton from './BackupButton.svelte';
  import { unifiedCloudManager } from '#lib/util/sync/unified-cloud-manager.js';
  import { providerManager } from '#lib/util/sync/index.js';
  import { backupQueue } from '#lib/util/backup-queue.js';
  import { downloadQueue } from '#lib/util/download-queue.js';
  import {
    getArchiveSize,
    getCloudFileId,
    getCloudModifiedTime,
    getCloudProvider,
    downloadSourceOf
  } from '#lib/util/cloud-fields.js';
  import type { CloudFileMetadata } from '#lib/util/sync/provider-interface.js';
  import { formatArchiveSize } from '#lib/util/format-size.js';
  import { progressTrackerStore } from '#lib/util/progress-tracker.js';
  import {
    describePendingOcr,
    markVolumeShown,
    pendingOcrClock,
    pendingStatusFor,
    queueKeyForVolume,
    serverOcrQueueStatus,
    seriesQueueStore,
    watchedKeyStore
  } from '#lib/catalog/server-ocr-pending.js';
  import { uploadFailures } from '#lib/util/upload-failures.js';
  import type { CloudVolumeWithProvider } from '#lib/util/sync/unified-cloud-manager.js';
  import { getCharCount } from '#lib/util/count-chars.js';
  import PlaceholderThumbnail from './PlaceholderThumbnail.svelte';
  import { createCoverClaims } from '#lib/catalog/cover-claims.svelte.js';
  import DownloadBadge from './DownloadBadge.svelte';
  import { isStreamable, needsDownload, pageTotalOf } from '#lib/catalog/volume-state.js';
  import { openVolume } from '#lib/catalog/open-volume.js';
  import { miscSettings } from '#lib/settings/misc.js';
  import { PROVIDER_SHORT_LABELS } from '#lib/util/sync/provider-display.js';
  import {
    archiveDeleteRefusal,
    backUpAsPageFolders,
    cloudProviderOf,
    deleteErrorMessage,
    folderDeleteRefusal,
    folderStaysNote,
    isInCloudAsPages,
    isDownloadable,
    listedPageFolders,
    pageFolderOf
  } from '#lib/util/page-folder-controls.js';
  import { pageFolderBackups } from '#lib/util/page-folder-upload.js';
  import KeptPages from './KeptPages.svelte';
  import { anyModalOpen, shouldTriggerDelete } from '#lib/util/delete-shortcut.js';
  import { canDeleteSeriesOnServer } from '#lib/util/sync/metadata-permissions.js';
  import { isTypingTarget } from '#lib/util/series-editor-shortcut.js';
  import { onDestroy } from 'svelte';
  import { displayableCoverBlob } from '#lib/util/raster-image.js';
  import { get } from 'svelte/store';

  interface Props {
    volume: VolumeMetadata;
    variant?: 'list' | 'grid';
  }

  let { volume, variant = 'list' }: Props = $props();

  let menuOpen = $state(false);
  const closeMenu = () => {
    menuOpen = false;
  };
  menuCloseCallbacks.add(closeMenu);
  onDestroy(() => menuCloseCallbacks.delete(closeMenu));

  let volName = $derived(decodeURI(volume.volume_title));

  let volume_uuid = $derived(volume.volume_uuid);
  let volumeData = $derived($readingVolumes?.[volume.volume_uuid]);
  let catalogRow = $derived($catalogVolumes?.[volume.volume_uuid]);
  let liveVolume = $derived(catalogRow ?? volume);
  let hasCompleteOcrLayer = $state(false);
  let hasIncompleteOcrLayer = $state(false);
  let currentPage = $derived(getCurrentPage(volume.volume_uuid, $progress));
  let progressDisplay = $derived(getProgressDisplay(currentPage, volume.page_count));
  // The app's one completion rule (isVolumeFinished): the stored flag, or the RAW page —
  // not the display default of 1, since "page 1 of 1" with no progress record at all is a
  // volume nobody has opened. The flag matters here: a finished volume the reader paged
  // back in keeps it (#304), and the row must not offer "Mark as read" for it.
  let isComplete = $derived(isVolumeFinished(volume, volumeData));

  let hasPrimaryOcr = $derived(hasPrimaryOcrMetadata(liveVolume));
  // Only watch OCR layer metadata for volumes without legacy primary OCR so
  // volumes that already have primary OCR incur zero extra IDB queries.
  $effect(() => {
    const uuid = volume.volume_uuid;
    if (hasPrimaryOcr || (volume.isPlaceholder === true && !catalogRow) || !db.volume_ocr_layers) {
      hasCompleteOcrLayer = false;
      hasIncompleteOcrLayer = false;
      return;
    }
    const layerSub = liveQuery(() => listLayerMetas(db, uuid)).subscribe({
      next: (rows) => {
        hasCompleteOcrLayer = rows.some(
          (l) => (l.kind === 'ocr' || l.kind === 'edit') && !l.incomplete
        );
        hasIncompleteOcrLayer = rows.some((l) => l.kind === 'ocr' && !!l.incomplete);
      },
      error: () => {
        hasCompleteOcrLayer = false;
        hasIncompleteOcrLayer = false;
      }
    });
    return () => layerSub.unsubscribe();
  });
  let isIncompleteOcr = $derived(!hasPrimaryOcr && !hasCompleteOcrLayer && hasIncompleteOcrLayer);
  // Image-only when the volume has neither legacy primary OCR nor any OCR/edit layer.
  let isImageOnly = $derived(!hasPrimaryOcr && !hasCompleteOcrLayer && !hasIncompleteOcrLayer);
  let browserOcrProgress = $derived($browserOcrStatus.get(volume_uuid) ?? null);
  let browserOcrBadgeText = $derived.by(() => {
    const s = browserOcrProgress;
    if (!s) return '';
    if (s.phase === 'downloading') {
      const pct = s.downloadTotal
        ? Math.min(100, Math.round(((s.downloadLoaded ?? 0) / s.downloadTotal) * 100))
        : 0;
      return `OCR model ${pct}%`;
    }
    if (s.phase === 'starting') return 'OCR starting…';
    if (s.phase === 'queued') return 'OCR queued';
    return `OCR ${s.donePages}/${s.totalPages}`;
  });

  // The pages are not on this device: everything that reads them (open, view
  // text, extract, back up, edit) is replaced by a download. The row is still
  // real — its progress, stats and cover are shown exactly as usual.
  // Cloud fields are read from the `volume` prop: that is the catalog's copy,
  // the one `volumesWithPlaceholders` decorated with the current listing, while
  // `liveVolume` is the raw stored row.
  let isNotInstalled = $derived(needsDownload(liveVolume));
  // OCR the server is still making for this volume, one line per job: its
  // series' slice of the v2 series queue file (`series-queue-loop.ts`), else
  // the v1 root file (`server-ocr-queue.ts`). The status is its own derived,
  // so a read that leaves this volume's jobs as they were (the same object)
  // redraws nothing here; the shared clock re-derives only the text, about
  // twice a minute.
  let serverOcrKey = $derived(queueKeyForVolume(liveVolume, $watchedKeyStore));
  let serverOcrStatus = $derived(
    pendingStatusFor(serverOcrKey, $seriesQueueStore, $serverOcrQueueStatus)
  );
  let serverOcr = $derived(describePendingOcr(serverOcrStatus, $pendingOcrClock));
  // A volume the catalog is showing is one the queue poller keeps an eye on.
  $effect(() => markVolumeShown(serverOcrKey));
  // The last cloud upload of this volume failed for good (persisted until one succeeds).
  let uploadFailure = $derived($uploadFailures[volume_uuid]);
  // A cloud-only volume drawn as a full row (see `isIndexedPlaceholder`): it has
  // no `volumes` row at all, so anything that deletes one is off. `catalogRow` is
  // the live answer to "is there a row now" — the moment a download or a
  // materialization writes one under this uuid, the card stops being a
  // placeholder.
  let isPlaceholderRow = $derived(volume.isPlaceholder === true && !catalogRow);
  let downloadSource = $derived(downloadSourceOf(volume));
  // Read from its page folder without a download. From the prop, like the cloud
  // fields: a stored marker may be another account's, and only the join knows.
  let streams = $derived(isNotInstalled && isStreamable(volume));
  let streamPath = $derived(volume.cloudPageFolder?.path ?? volume.stream?.path ?? '');
  let streamProvider = $derived(cloudProviderOf(volume));
  let opensOnPick = $derived(streams && $miscSettings.streamOpenMode === 'open');
  let absentBadge = $derived(
    opensOnPick && streamProvider
      ? `Streams from ${PROVIDER_SHORT_LABELS[streamProvider]}`
      : 'Not on this device'
  );
  // The folder the cloud holds for this volume, here or not.
  let pageFolder = $derived(
    isNotInstalled ? (volume.cloudPageFolder ?? null) : pageFolderOf(volume, $listedPageFolders)
  );
  let inCloudAsPages = $derived(
    !isNotInstalled && !!pageFolder && isInCloudAsPages(volume, $listedPageFolders)
  );
  let isUploadingPages = $derived($pageFolderBackups.has(volume_uuid));
  // How big the download is. `getArchiveSize` prefers the connected provider's
  // listing and falls back to the size recorded on the row, so it still answers
  // for a volume whose provider is not connected right now.
  let archiveSizeDisplay = $derived(formatArchiveSize(getArchiveSize(volume) ?? 0));

  // Subscribed to explicitly, not via `$store`: this component renders once per
  // volume in the library, and `$downloadQueue` + an effect subscription would
  // be TWO subscriptions per row to stores that emit throughout every download.
  // Only volumes that can actually be downloaded need to watch them at all.
  let queueState = $state(get(downloadQueue));
  let progressState = $state(get(progressTrackerStore));
  $effect(() => {
    if (!isNotInstalled) return;
    const unsubscribers = [
      downloadQueue.subscribe((value) => (queueState = value)),
      progressTrackerStore.subscribe((value) => (progressState = value))
    ];
    return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
  });
  let downloadProcess = $derived.by(() => {
    if (!downloadSource) return undefined;
    const id = `download-${getCloudFileId(volume) ?? volume_uuid}`;
    return progressState.processes.find((p) => p.id === id);
  });
  let isDownloading = $derived(
    queueState.some((item) => item.volumeUuid === volume_uuid) || !!downloadProcess
  );
  let downloadProgress = $derived(downloadProcess?.progress || 0);

  function onDownloadClicked(e?: Event) {
    e?.stopPropagation();
    if (!isDownloadable(volume)) {
      showSnackbar(
        streams && streamProvider
          ? `Connect to ${PROVIDER_SHORT_LABELS[streamProvider]} to download ${volName}`
          : `${volName} is not in the connected cloud storage`
      );
      return;
    }
    downloadQueue.queueVolume(volume);
  }

  function onOpenClicked() {
    if (streams) {
      openVolume(volume);
      return;
    }
    if (isNotInstalled) {
      onDownloadClicked();
      return;
    }
    if ($routeParams.manga) nav.toReader($routeParams.manga, volume_uuid);
  }

  // Check if this volume has missing pages (imported with placeholders)
  let missingPages = $derived(volume.missing_pages);

  // Cloud backup state (for grid view menu)
  let cloudFiles = $state<Map<string, CloudVolumeWithProvider[]>>(new Map());
  let hasAuthenticatedProvider = $state(false);
  let isFetchingCloud = $state(false);
  let isReadOnlyMode = $state(false);

  // Subscribe to cloud state for grid view
  $effect(() => {
    const unsubscribers = [
      unifiedCloudManager.cloudFiles.subscribe((value) => {
        cloudFiles = value;
      }),
      unifiedCloudManager.isFetching.subscribe((value) => {
        isFetchingCloud = value;
      }),
      providerManager.status.subscribe((value) => {
        hasAuthenticatedProvider = value.hasAnyAuthenticated;
        // Check if current provider is WebDAV and in read-only mode
        isReadOnlyMode =
          value.currentProviderType === 'webdav' && value.providers['webdav']?.isReadOnly === true;
      })
    ];
    return () => unsubscribers.forEach((unsub) => unsub());
  });

  // Check if cloud cache is still loading (fetching with no files yet) — O(1)
  let isCloudLoading = $derived(isFetchingCloud && cloudFiles.size === 0);

  // Is this volume backed up? The ONE selector every backup surface asks
  // (see BackupButton): the same folded resolution the backup queue uploads
  // into, so a volume the cloud holds under its own spelling of the folder
  // reads as backed up here too. `cloudFiles` is read for the dependency only.
  let cloudFile = $derived.by(() => {
    void cloudFiles;
    return unifiedCloudManager.getCloudFile(volume.series_title, volume.volume_title);
  });
  let isBackedUp = $derived(cloudFile !== null);

  // Time statistics
  let timeReadMinutes = $derived(figuresFor($readingStats, volume_uuid, volumeData).minutes);
  let charsRead = $derived(volumeData?.chars || 0);
  let fallbackTotalChars = $state<number | undefined>(undefined);
  let totalCharsRequestId = 0;

  // Prefer metadata totals (fast/sync) and only hit OCR table when absent.
  let metadataTotalChars = $derived.by(() => {
    if (liveVolume.character_count && liveVolume.character_count > 0) {
      return liveVolume.character_count;
    }
    if (liveVolume.page_char_counts?.length) {
      return liveVolume.page_char_counts[liveVolume.page_char_counts.length - 1];
    }
    return undefined;
  });
  let totalChars = $derived(metadataTotalChars ?? fallbackTotalChars);

  // Fallback for legacy/partial metadata. Never for a volume whose pages are
  // not here, image-only volumes (no OCR data), or rows that already carry
  // `page_char_counts`.
  $effect(() => {
    fallbackTotalChars = undefined;
    if (
      (metadataTotalChars && metadataTotalChars > 0) ||
      needsDownload(liveVolume) ||
      liveVolume.mokuro_version === '' ||
      liveVolume.page_char_counts !== undefined
    ) {
      return;
    }

    const requestId = ++totalCharsRequestId;
    db.volume_ocr.get(volume.volume_uuid).then((data) => {
      if (requestId !== totalCharsRequestId) return;
      if (!data?.pages) return;

      const { charCount } = getCharCount(data.pages);
      if (charCount > 0) {
        fallbackTotalChars = charCount;
      }
    });
  });

  // Create blob URL from inline thumbnail. Keyed on content identity, not
  // `liveVolume` object identity: a catalog-wide re-derive hands every
  // mounted row a BRAND NEW `liveVolume` object on every emission — even one
  // this row's own thumbnail had no part in — and a fresh IndexedDB read
  // yields a brand new `File` instance per read regardless of whether the
  // stored bytes changed. Without this key, the effect below would tear down
  // and recreate the object URL (forcing a real browser re-decode/re-paint)
  // on every unrelated re-derive, for every row on screen. Mirrors
  // `CatalogListItem.svelte`'s own thumbnail-key pattern.
  let thumbnailUrl = $state<string | undefined>(undefined);
  let thumbnailKey = $state<string | undefined>(undefined);

  function getThumbnailKey(volumeUuid: string, thumbnail?: File): string | undefined {
    if (!thumbnail) return undefined;
    return `${volumeUuid}:${thumbnail.size}:${thumbnail.lastModified}:${thumbnail.type}`;
  }

  $effect(() => {
    const nextKey = liveVolume
      ? getThumbnailKey(liveVolume.volume_uuid, liveVolume.thumbnail)
      : undefined;
    if (nextKey === thumbnailKey) {
      return; // Same cover as already rendered — nothing to do.
    }

    if (thumbnailUrl) {
      URL.revokeObjectURL(thumbnailUrl);
      thumbnailUrl = undefined;
    }

    thumbnailKey = nextKey;
    // Raster covers only — see `displayableCoverBlob`.
    const cover = displayableCoverBlob(liveVolume?.thumbnail);
    if (!cover) return;
    thumbnailUrl = URL.createObjectURL(cover);
  });

  onDestroy(() => {
    if (thumbnailUrl) {
      URL.revokeObjectURL(thumbnailUrl);
    }
  });

  /**
   * THE LIST ROW RESOLVES ITS OWN CLOUD COVER.
   *
   * The GRID variant has always drawn its cloud cover through `PlaceholderThumbnail`,
   * which resolves one; the list row painted `liveVolume.thumbnail` and nothing else. It
   * got away with that only while `generatePlaceholders` stamped the cached blob onto
   * every placeholder and the catalog decorated a metadata-only row's copy the same way
   * — the decoration that made one cover landing re-derive the whole library (a measured
   * 1,784 ms long task on a 1,027-series library) and was therefore removed. Without
   * this, every cloud volume on a series page in list layout shows the grey "Cover" box
   * FOREVER: `resolveAndDeliver`'s cache-hit gate means a cover already in
   * `cloud_covers` is never fetched onto the row either, so nothing would ever fill it.
   *
   * The claim path falls back to the PROP, and must: `liveVolume` is the stored row
   * whenever there is one, and a stored row never carries `cloudPath` (no writer of
   * those rows persists a cloud field) — only the catalog's listing-derived copy does,
   * which is what this component is handed.
   *
   * LIST ONLY. The grid variant's empty case already renders `PlaceholderThumbnail`,
   * which claims the very same path; claiming here too would just take a second
   * reference on the same entry for every grid card on screen.
   */
  let coverPath = $derived(liveVolume?.cloudPath ?? volume.cloudPath);

  // Claimed and asked for only in the LIST variant — the grid variant's empty case
  // renders `PlaceholderThumbnail`, which claims the very same path and asks for the very
  // same volume, so doing it here too would take a second reference on one entry for
  // every grid card on screen. Asked for on the same gate the grid one uses: only a
  // volume whose pages are not here.
  const coverClaims = createCoverClaims({
    claims: () =>
      variant === 'list' && liveVolume
        ? [
            {
              ...liveVolume,
              cloudPath: coverPath,
              cloudPageFolder: volume.cloudPageFolder,
              stream: volume.stream
            }
          ]
        : [],
    targets: () => (variant === 'list' && isNotInstalled ? [volume] : [])
  });
  const { gate } = coverClaims;

  /** Row cover first, resolver cover second — a row that HAS a thumbnail always wins. */
  let displayUrl = $derived(thumbnailUrl ?? coverClaims.cover?.url);

  // Calculate estimated time remaining for incomplete volumes
  let estimatedMinutesLeft = $derived.by(() => {
    // Don't show estimate for completed volumes
    if (isComplete) return null;

    // Need totalChars to calculate estimate
    if (!totalChars || totalChars <= 0) {
      return null;
    }

    const charsRemaining = totalChars - charsRead;
    if (charsRemaining <= 0) return null;

    // Try to get reading speed from multiple sources, in order of preference:
    let charsPerMinute = 0;

    // 1. This series' own speed once it has enough reading, else the recent speed
    const readingSpeed = $seriesSpeeds.get(volume.series_uuid) ?? $personalizedReadingSpeed;
    if (readingSpeed.isPersonalized && readingSpeed.charsPerMinute > 0) {
      charsPerMinute = readingSpeed.charsPerMinute;
    }
    // 2. Fall back to this volume's speed if we have data
    else if (volumeData && timeReadMinutes > 0 && charsRead > 0) {
      charsPerMinute = charsRead / timeReadMinutes;
    }
    // 3. Fall back to default manga reading speed
    else {
      charsPerMinute = 100; // Default for manga
    }

    // Sanity check - must be positive and reasonable
    if (charsPerMinute <= 0 || charsPerMinute > 1000) {
      return null;
    }

    return Math.ceil(charsRemaining / charsPerMinute);
  });

  // Format time display
  function formatTime(minutes: number): string {
    if (minutes < 60) {
      return `${minutes}m`;
    }
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }

  // Format character count with K suffix
  function formatCharCount(chars: number): string {
    if (chars >= 1000) {
      return `${(chars / 1000).toFixed(1)}K`;
    }
    return chars.toString();
  }

  let statsDisplay = $derived.by(() => {
    const parts: string[] = [];

    // Character count (show for all volumes with data)
    if (totalChars && totalChars > 0) {
      parts.push(`${formatCharCount(totalChars)} chars`);
    }

    // For completed volumes: show actual time
    if (isComplete && timeReadMinutes > 0) {
      parts.push(formatTime(timeReadMinutes));
    }
    // For incomplete volumes: show time estimate remaining
    else if (estimatedMinutesLeft !== null && estimatedMinutesLeft > 0) {
      parts.push(`~${formatTime(estimatedMinutesLeft)} left`);
    }

    return parts.length > 0 ? parts.join(' ') : null;
  });
  function onToggleStatusClicked(e?: Event) {
    e?.stopPropagation();
    if (isComplete) {
      markVolumeAsUnread(volume_uuid);
      showSnackbar(`Marked ${volName} as unread`);
    } else {
      if (volume.page_count) {
        markVolumeAsComplete(volume_uuid, volume.page_count, totalChars);
        showSnackbar(`Marked ${volName} as read`);
      } else {
        showSnackbar('Error: Missing page count data');
      }
    }
  }
  async function onDeleteClicked(e?: Event) {
    e?.stopPropagation();

    // A placeholder has no row: nothing local to remove and no history to
    // forget, so the volume dialog would be asking about something that does
    // not exist. The only copy is the cloud one, which is exactly what the
    // cloud-delete flow (and the minimal placeholder card) already offers.
    if (isPlaceholderRow) {
      await onCloudDeleteOnly();
      return;
    }

    // Check if volume is backed up to cloud
    const hasCloudBackup = hasAuthenticatedProvider && isBackedUp;

    // Get provider display name
    const providerDisplayName =
      cloudFile?.provider === 'google-drive'
        ? 'Drive'
        : cloudFile?.provider === 'mega'
          ? 'MEGA'
          : 'cloud';

    // Nothing left to remove from a volume whose pages are already gone: for it
    // the dialog IS the forget action, with no checkbox to leave unticked.
    const alreadyRemoved = isNotInstalled;

    // Don't show cloud delete option in read-only mode, or when the server's
    // permission rules would refuse this account (uploader on a series it
    // doesn't own — the per-file DELETEs would just 403), or refuse to take an
    // archive from beside its page folder. Nor for a volume with missing pages:
    // the backup may be the only whole copy.
    const offersCloudDelete =
      hasCloudBackup &&
      !isReadOnlyMode &&
      !(missingPages && !isNotInstalled) &&
      canDeleteSeriesOnServer(volume.series_title).allowed &&
      !archiveDeleteRefusal(pageFolder);
    const stays = offersCloudDelete || streams ? folderStaysNote(pageFolder) : '';

    promptConfirmation(
      (alreadyRemoved
        ? `Forget ${volName}? Its stats, progress and cover will be deleted.`
        : `Remove ${volName} from this device? Stats, progress and cover are kept.`) + stays,
      async (forget = false, deleteCloud = false) => {
        // Delete from cloud if checkbox checked (archive + sidecars). Before the
        // local rows go: the cloud delete only takes the OCR layer files this
        // device's layer rows vouch for, and the local removal drops those rows.
        if (deleteCloud && offersCloudDelete && cloudFile) {
          try {
            const deleted = await unifiedCloudManager.deleteManagedVolume(
              volume.series_title,
              volume.volume_title,
              volume.volume_uuid
            );
            showSnackbar(
              deleted === 0
                ? `${volName} has no backup of its own on ${providerDisplayName}`
                : `Deleted from ${providerDisplayName}`
            );
          } catch (error) {
            console.error('Failed to delete from cloud:', error);
            showSnackbar(deleteErrorMessage(error, `Failed to delete from ${providerDisplayName}`));
          }
        }

        // Default: strip the pages, keep the volume. The row carries the read
        // history and the cover, and re-downloading fills it back in.
        if (forget || alreadyRemoved) {
          await deleteVolumeCompletely(volume.volume_uuid);
          deleteVolumeStats(volume.volume_uuid);
        } else {
          await removeVolumeFiles(volume.volume_uuid);
        }

        // Check if this was the last volume for this title
        const remainingVolumes = await db.volumes
          .where('series_uuid')
          .equals(volume.series_uuid)
          .count();

        if (remainingVolumes > 0 && $routeParams.manga) {
          nav.toSeries($routeParams.manga);
        } else {
          nav.toCatalog();
        }
      },
      undefined,
      // A new storage key on purpose: the box used to mean "also delete the
      // stats" on top of a full delete, and now decides whether the row, cover
      // and history survive at all. A saved "yes" must not silently keep
      // answering the new question.
      alreadyRemoved
        ? undefined
        : {
            label: 'Also forget stats, progress and cover?',
            storageKey: 'forgetVolumePreference',
            defaultValue: false
          },
      offersCloudDelete
        ? {
            label: `Also delete from ${providerDisplayName}?`,
            storageKey: 'deleteCloudPreference',
            defaultValue: false
          }
        : undefined
    );
  }

  function onViewTextClicked(e?: Event) {
    e?.stopPropagation();
    const seriesId = $routeParams.manga;
    if (seriesId) nav.toVolumeText(seriesId, volume_uuid);
  }

  let browserOcrRunning = $derived($browserOcrRuns.has(volume_uuid));

  function onBrowserOcrClicked(e?: Event) {
    e?.stopPropagation();
    toggleBrowserOcr(volume);
  }

  function onEditClicked(e?: Event) {
    e?.stopPropagation();
    promptVolumeEditor(volume_uuid);
  }

  function onChangeCover() {
    promptVolumeEditor(volume_uuid, { openCoverPicker: true });
  }

  /**
   * The cloud file to delete, from the listing when it is there and from the
   * volume's own cloud fields when it is not.
   *
   * The listing lookup is by FOLDER name and exact title, which a placeholder
   * built from a `Series:` description does not match: its `series_title` is the
   * display name the description gave it, not the folder the file lives in. That
   * volume still knows exactly which file it came from — provider, id, path —
   * so it is deletable, the same way the minimal placeholder card has always
   * deleted it. `cloudPath` is the path the listing reported, preferred over a
   * path rebuilt from titles for the providers that address files by path.
   */
  let deletableCloudFile = $derived.by((): CloudFileMetadata | undefined => {
    if (cloudFile) return cloudFile;

    const fileId = getCloudFileId(volume);
    const provider = getCloudProvider(volume);
    if (!fileId || !provider) return undefined;

    return {
      provider,
      fileId,
      path: volume.cloudPath || `${volume.series_title}/${volume.volume_title}.cbz`,
      modifiedTime: getCloudModifiedTime(volume) || new Date().toISOString(),
      size: getArchiveSize(volume) ?? 0
    };
  });

  // Only a page folder in the cloud, which nothing here deletes.
  let isFolderOnly = $derived(!deletableCloudFile && (!!pageFolder || streams));

  /**
   * Delete this volume's cloud copy, and only that — every surface that does
   * (shift+Delete, the placeholder's button, the menu's "Delete from cloud")
   * comes through here: the server's permission rules first, then a question,
   * since a cloud delete is permanent and one click never does it.
   */
  async function onCloudDeleteOnly() {
    const target = deletableCloudFile;
    const folderProvider = pageFolder?.provider ?? streamProvider;
    if (isFolderOnly && folderProvider) {
      showSnackbar(folderDeleteRefusal(folderProvider));
      return;
    }
    if (!target || isReadOnlyMode) {
      showSnackbar('Volume is not backed up to cloud');
      return;
    }
    if (missingPages && !isNotInstalled) {
      showSnackbar(`${volName} has missing pages here, so its cloud copy is kept`);
      return;
    }
    const permitted = canDeleteSeriesOnServer(volume.series_title);
    if (!permitted.allowed) {
      showSnackbar(permitted.reason ?? "This account can't delete this on this server");
      return;
    }
    const refusal = archiveDeleteRefusal(pageFolder);
    if (refusal) {
      showSnackbar(refusal);
      return;
    }
    // Captured now: `cloudFile` is a $derived that empties once the delete
    // refreshes the listing. A volume the listing shows under its own titles
    // goes with its sidecars (`deleteManagedVolume`); one only its own cloud
    // fields still point at (a placeholder a `Series:` description renamed)
    // can only be deleted as the one file it names.
    const managed = cloudFile !== null && cloudFile !== undefined;
    const providerName =
      target.provider === 'google-drive' ? 'Drive' : target.provider === 'mega' ? 'MEGA' : 'cloud';
    const question = `Delete ${volName} from ${providerName}?${folderStaysNote(pageFolder)}`;
    promptConfirmation(question, async () => {
      try {
        let deleted = 1;
        if (managed) {
          deleted = await unifiedCloudManager.deleteManagedVolume(
            volume.series_title,
            volume.volume_title,
            volume.volume_uuid
          );
        } else {
          await unifiedCloudManager.deleteFile(target);
        }
        showSnackbar(
          deleted === 0
            ? `${volName} has no backup of its own on ${providerName}`
            : `Deleted from ${providerName}`
        );
      } catch (error) {
        console.error('Failed to delete from cloud:', error);
        showSnackbar(deleteErrorMessage(error, `Failed to delete from ${providerName}`));
      }
    });
  }

  // Keyboard shortcuts when hovering over a volume
  let isHovered = $state(false);

  $effect(() => {
    if (!isHovered) return;

    function handleKeydown(e: KeyboardEvent) {
      if (isTypingTarget(document.activeElement)) return;

      // Delete goes through the shared rule (auto-repeat and already-open modals are what
      // would otherwise stack a second confirmation behind the first). Shift still means
      // "the cloud copy only", exactly as before.
      if (e.key === 'Delete') {
        if (!shouldTriggerDelete(e, isHovered, document.activeElement, anyModalOpen())) return;
        e.preventDefault();
        if (e.shiftKey) {
          onCloudDeleteOnly();
        } else if (isPlaceholderRow) {
          // Nothing on this device to delete. The cloud copy is deletable, but
          // never from the shortcut that means "remove my local copy" — say
          // which key does mean it rather than swallowing the press.
          showSnackbar(
            isFolderOnly
              ? 'Nothing on this device to remove'
              : 'Nothing on this device to remove — shift+Delete deletes the cloud copy'
          );
        } else {
          onDeleteClicked();
        }
        return;
      }

      switch (e.key) {
        case 'e':
          e.preventDefault();
          // The editor reads pages and rewrites OCR; there are none here.
          if (!isNotInstalled) onEditClicked();
          break;
        case 'c':
          e.preventDefault();
          // Picking a cover means picking a page. Same reason.
          if (!isNotInstalled) onChangeCover();
          break;
      }
    }

    window.addEventListener('keydown', handleKeydown);
    return () => window.removeEventListener('keydown', handleKeydown);
  });

  async function onBackupClicked(e?: Event) {
    e?.stopPropagation();

    // Already backed up: the menu item reads "Delete from cloud", and asks first.
    if (isBackedUp && cloudFile) {
      await onCloudDeleteOnly();
      return;
    }

    // Otherwise, backup to cloud
    const provider = unifiedCloudManager.getDefaultProvider();
    if (!provider) {
      showSnackbar('Please connect to a cloud storage provider first');
      return;
    }

    // A refused volume already got the queue's own notice (one snackbar slot).
    const queued = backupQueue.queueVolumeForBackup(volume);
    if (queued === 'added') {
      showSnackbar(`Added ${volume.volume_title} to backup queue`);
    } else if (queued === 'already-queued') {
      showSnackbar('Volume already in backup queue');
    }
  }

  function onPageFolderBackupClicked(e?: Event) {
    e?.stopPropagation();
    backUpAsPageFolders([volume]);
  }

  function onExtractClicked(e?: Event) {
    e?.stopPropagation();
    promptExtraction(
      { series_title: volume.series_title, volume_title: volume.volume_title },
      async (
        asCbz,
        _individualVolumes,
        includeSeriesTitle,
        includeSidecars,
        embedSidecarsInArchive
      ) => {
        await zipManga([volume], asCbz, true, includeSeriesTitle, {
          includeSidecars,
          embedSidecarsInArchive
        });
      },
      undefined,
      true
    );
  }
</script>

{#if $routeParams.manga}
  {#if variant === 'list'}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      use:gate
      onclick={onOpenClicked}
      onkeydown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          onOpenClicked();
        }
      }}
      class="cursor-pointer divide-y divide-gray-200 rounded-lg border border-gray-200 dark:divide-gray-600 dark:border-gray-700"
      onmouseenter={() => (isHovered = true)}
      onmouseleave={() => (isHovered = false)}
    >
      <ListgroupItem class="py-4">
        <!-- Wrapper exists only to anchor the badge; the cover keeps its own box. -->
        <div class="relative flex-shrink-0" style="margin-right:10px;">
          {#if displayUrl}
            <img
              src={displayUrl}
              alt="img"
              class="h-[70px] w-[50px] border border-gray-300 bg-gray-100 object-contain dark:border-gray-900 dark:bg-black"
            />
          {:else}
            <div
              class="flex h-[70px] w-[50px] items-center justify-center border border-gray-300 bg-gray-200 text-[10px] text-gray-500 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-400"
            >
              Cover
            </div>
          {/if}
          {#if isNotInstalled && !opensOnPick}
            <DownloadBadge size="sm" class="right-0.5 bottom-0.5" />
          {/if}
        </div>
        <div
          class:text-green-400={isComplete}
          class="flex w-full flex-row items-center justify-between gap-5"
        >
          <div class="min-w-0">
            <div class="mb-1 flex flex-wrap items-center gap-x-2">
              <p
                class="font-semibold"
                class:text-gray-900={!isComplete}
                class:dark:text-white={!isComplete}
              >
                {volName}
              </p>
              {#if browserOcrProgress}
                <Badge color="primary" class="text-xs">
                  <Spinner size="4" class="me-1 inline h-3 w-3" />
                  {browserOcrBadgeText}
                </Badge>
              {:else if isIncompleteOcr}
                <Badge color="yellow" class="text-xs">
                  <LanguageOutline class="me-1 inline h-3 w-3" />
                  OCR Incomplete
                </Badge>
              {:else if isImageOnly}
                <Badge color="blue" class="text-xs">
                  <ImageOutline class="me-1 inline h-3 w-3" />
                  Image Only
                </Badge>
              {/if}
              {#if missingPages}
                <Badge color="yellow" class="text-xs">
                  <ExclamationCircleOutline class="me-1 inline h-3 w-3" />
                  Missing {missingPages} page{missingPages > 1 ? 's' : ''}
                </Badge>
              {/if}
              {#if isNotInstalled}
                <Badge color="gray" class="text-xs">{absentBadge}</Badge>
              {/if}
              <PositionOfferChip volumeId={volume_uuid} pageCount={pageTotalOf(liveVolume)} />
            </div>
            <div class="flex flex-wrap items-center gap-x-3">
              <p>{progressDisplay}</p>
              {#if statsDisplay}
                <p class="text-sm opacity-80">{statsDisplay}</p>
              {/if}
              {#if isNotInstalled && archiveSizeDisplay}
                <p data-testid="archive-size" class="text-sm opacity-80">{archiveSizeDisplay}</p>
              {/if}
            </div>
            {#if streams}
              <KeptPages path={streamPath} pageCount={liveVolume.page_count} />
            {/if}
            {#if serverOcr}
              <!-- Wraps inside its cell (the row never widens for it) and stops at
                   two lines on narrow screens; the tooltip and label keep every job.
                   Keyed: clock text is what extensions rewrite and then hold stale. -->
              <p
                data-testid="server-ocr"
                role="note"
                aria-label={serverOcr.label}
                title={serverOcr.label}
                class="mt-0.5 line-clamp-2 text-xs break-words text-gray-500 dark:text-gray-400"
              >
                {#key serverOcr.inline}<span>{serverOcr.inline}</span>{/key}
              </p>
            {/if}
          </div>
          <div class="flex items-center gap-2">
            {#if isNotInstalled}
              <!-- No pages on this device: the only thing to do with it is get them back. -->
              {#if isDownloading}
                <Button color="light" disabled={true}>
                  <Spinner size="4" class="me-2" />
                  <!-- Keyed: a counter is exactly the kind of text Migaku
                       rewrites and then holds stale (see CLAUDE.md). -->
                  {#key downloadProgress}
                    <span>{Math.round(downloadProgress)}%</span>
                  {/key}
                </Button>
              {:else if downloadSource}
                <Button
                  color="blue"
                  title={streams ? 'Download for offline reading' : undefined}
                  onclick={onDownloadClicked}
                >
                  <DownloadSolid class="me-2 h-4 w-4" />
                  Download
                </Button>
              {/if}
            {:else}
              <BackupButton {volume} class="mr-2" />
              <button
                onclick={onViewTextClicked}
                class="flex items-center justify-center"
                title="View text only"
              >
                <FileLinesOutline class="z-10 text-blue-400 hover:text-blue-500" />
              </button>
              <button
                onclick={onBrowserOcrClicked}
                class="flex items-center justify-center"
                title={browserOcrRunning ? 'Stop OCR' : 'Run OCR'}
              >
                <LanguageOutline
                  class="z-10 {browserOcrRunning
                    ? 'animate-pulse text-blue-400'
                    : 'text-gray-400 hover:text-gray-300'}"
                />
              </button>
              <button
                onclick={onExtractClicked}
                class="flex items-center justify-center"
                title="Extract volume"
              >
                <DownloadSolid class="z-10 text-gray-400 hover:text-gray-300" />
              </button>
              <button
                onclick={onEditClicked}
                class="flex items-center justify-center"
                title="Edit volume"
              >
                <EditOutline class="z-10 text-gray-400 hover:text-gray-300" />
              </button>
            {/if}
            {#if !(isPlaceholderRow && isFolderOnly)}
              <button
                onclick={onDeleteClicked}
                class="flex items-center justify-center"
                title={isPlaceholderRow
                  ? 'Delete from cloud'
                  : isNotInstalled
                    ? 'Forget this volume'
                    : 'Remove from this device'}
              >
                <TrashBinSolid class="poin z-10 text-red-400 hover:text-red-500" />
              </button>
            {/if}
            <button
              onclick={onToggleStatusClicked}
              class="flex items-center justify-center transition-colors"
              title={isComplete ? 'Mark as unread' : 'Mark as read'}
            >
              {#if isComplete}
                <CheckCircleSolid
                  class="z-10 text-green-400 hover:text-green-600 dark:hover:text-green-300"
                />
              {:else}
                <CheckCircleOutline class="z-10 text-gray-400 hover:text-green-500" />
              {/if}
            </button>
          </div>
        </div>
      </ListgroupItem>
    </div>
  {:else}
    <!-- Grid view -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="relative flex flex-col gap-2 rounded-lg border-2 border-transparent p-3 transition-colors hover:bg-gray-100 sm:w-[278px] dark:hover:bg-gray-700"
      class:!border-green-400={isComplete}
      onmouseenter={() => (isHovered = true)}
      onmouseleave={() => (isHovered = false)}
    >
      <!-- Actions menu button -->
      <button
        id="volume-menu-{volume_uuid}"
        class="absolute right-2 bottom-2 z-10 flex h-8 w-8 items-center justify-center rounded-full bg-gray-800/80 hover:bg-gray-700/80"
        onclick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          closeAllMenus();
        }}
      >
        <DotsVerticalOutline class="h-4 w-4 text-white" />
      </button>
      <Dropdown
        simple
        triggeredBy="#volume-menu-{volume_uuid}"
        placement="bottom-end"
        bind:isOpen={menuOpen}
      >
        {#if isNotInstalled}
          {#if downloadSource}
            <DropdownItem
              onclick={onDownloadClicked}
              class="flex w-full items-center text-gray-700 dark:text-gray-200"
            >
              <DownloadSolid class="me-2 h-5 w-5 flex-shrink-0" />
              <span class="flex-1 text-left">
                {isDownloading ? 'Downloading…' : streams ? 'Download for offline' : 'Download'}
              </span>
            </DropdownItem>
          {/if}
        {:else}
          <DropdownItem
            onclick={onEditClicked}
            class="flex w-full items-center text-gray-700 dark:text-gray-200"
          >
            <EditOutline class="me-2 h-5 w-5 flex-shrink-0" />
            <span class="flex-1 text-left">Edit</span>
          </DropdownItem>
          <DropdownItem
            onclick={onViewTextClicked}
            class="flex w-full items-center text-gray-700 dark:text-gray-200"
          >
            <FileLinesOutline class="me-2 h-5 w-5 flex-shrink-0" />
            <span class="flex-1 text-left">View text</span>
          </DropdownItem>
          <DropdownItem
            onclick={onBrowserOcrClicked}
            class="flex w-full items-center text-gray-700 dark:text-gray-200"
          >
            <LanguageOutline class="me-2 h-5 w-5 flex-shrink-0" />
            <span class="flex-1 text-left">{browserOcrRunning ? 'Stop OCR' : 'Run OCR'}</span>
          </DropdownItem>
          <DropdownItem
            onclick={onExtractClicked}
            class="flex w-full items-center text-gray-700 dark:text-gray-200"
          >
            <DownloadSolid class="me-2 h-5 w-5 flex-shrink-0" />
            <span class="flex-1 text-left">Extract</span>
          </DropdownItem>
        {/if}
        {#if !isNotInstalled && hasAuthenticatedProvider && !isReadOnlyMode}
          {#if isCloudLoading}
            <DropdownItem class="flex w-full items-center opacity-50" disabled>
              <Spinner size="5" class="me-2 flex-shrink-0" />
              <span class="flex-1 text-left text-gray-500 dark:text-gray-400">
                Loading cloud status...
              </span>
            </DropdownItem>
          {:else if isBackedUp && missingPages}
            <!-- This device's copy has holes: the backup may be the only whole one. -->
          {:else if isBackedUp}
            <DropdownItem onclick={onBackupClicked} class="flex w-full items-center">
              <TrashBinSolid class="me-2 h-5 w-5 flex-shrink-0 text-red-500" />
              <span class="flex-1 text-left text-red-500">Delete from cloud</span>
            </DropdownItem>
          {:else if uploadFailure}
            <DropdownItem
              onclick={onBackupClicked}
              class="flex w-full items-center"
              title={`Upload failed: ${uploadFailure.reason}`}
            >
              <CloudArrowUpOutline class="me-2 h-5 w-5 flex-shrink-0 text-red-500" />
              <span class="flex-1 text-left text-red-500">Retry upload</span>
            </DropdownItem>
          {:else}
            <DropdownItem onclick={onBackupClicked} class="flex w-full items-center">
              <CloudArrowUpOutline
                class="me-2 h-5 w-5 flex-shrink-0 text-gray-700 dark:text-gray-200"
              />
              <span class="flex-1 text-left text-gray-700 dark:text-gray-200">Backup to cloud</span>
            </DropdownItem>
          {/if}
          {#if !isCloudLoading}
            {#if isUploadingPages}
              <DropdownItem class="flex w-full items-center opacity-50" disabled>
                <Spinner size="5" class="me-2 flex-shrink-0" />
                <span class="flex-1 text-left text-gray-500 dark:text-gray-400">
                  Uploading pages…
                </span>
              </DropdownItem>
            {:else if !inCloudAsPages}
              <DropdownItem
                onclick={onPageFolderBackupClicked}
                class="flex w-full items-center text-gray-700 dark:text-gray-200"
              >
                <CloudArrowUpOutline class="me-2 h-5 w-5 flex-shrink-0" />
                <span class="flex-1 text-left">Back up as page folder</span>
              </DropdownItem>
            {:else if !isBackedUp && pageFolder}
              <li class="px-4 py-2 text-sm text-gray-500 dark:text-gray-400">
                In {PROVIDER_SHORT_LABELS[pageFolder.provider]} as pages
              </li>
            {/if}
          {/if}
        {/if}
        {#if !isComplete}
          <DropdownItem
            onclick={onToggleStatusClicked}
            class="flex w-full items-center text-green-600 hover:!text-green-700 dark:text-green-500 dark:hover:!text-green-400"
          >
            <CheckCircleOutline class="me-2 h-5 w-5 flex-shrink-0" />
            <span class="flex-1 text-left">Mark as read</span>
          </DropdownItem>
        {:else}
          <DropdownItem
            onclick={onToggleStatusClicked}
            class="flex w-full items-center text-gray-500 hover:!text-gray-900 dark:text-gray-400 dark:hover:!text-white"
          >
            <CloseCircleOutline class="me-2 h-5 w-5 flex-shrink-0" />
            <span class="flex-1 text-left">Mark as unread</span>
          </DropdownItem>
        {/if}
        {#if !(isPlaceholderRow && isFolderOnly)}
          <DropdownItem
            onclick={onDeleteClicked}
            class="flex w-full items-center text-red-500 hover:!text-red-500 dark:hover:!text-red-500"
          >
            <TrashBinSolid class="me-2 h-5 w-5 flex-shrink-0" />
            <span class="flex-1 text-left">
              {isPlaceholderRow ? 'Delete from cloud' : 'Delete'}
            </span>
          </DropdownItem>
        {/if}
      </Dropdown>

      <a
        href="#/reader/{$routeParams.manga}/{volume_uuid}"
        onclick={(e) => {
          // Its link opens the reader too: a click for a new tab is the browser's.
          if (streams && (e.ctrlKey || e.metaKey || e.shiftKey)) return;
          e.preventDefault();
          onOpenClicked();
        }}
        class="flex flex-col gap-2"
      >
        <div class="relative flex items-center justify-center sm:h-[350px] sm:w-[250px]">
          {#if thumbnailUrl}
            <img
              src={thumbnailUrl}
              alt={volName}
              class="h-auto w-auto border border-gray-300 bg-gray-100 sm:max-h-[350px] sm:max-w-[250px] dark:border-gray-900 dark:bg-black"
            />
          {:else}
            <!-- Nothing is generating one for a volume whose pages are gone
                 (processThumbnails skips it), so don't promise it — but the
                 cloud may still hold its cover sidecar, which this fetches
                 lazily when the row carries one. -->
            <PlaceholderThumbnail
              volume={isNotInstalled ? volume : undefined}
              message={streams
                ? volName
                : isNotInstalled
                  ? 'Not on this device'
                  : 'Generating thumbnail...'}
            />
          {/if}
          {#if isNotInstalled && !opensOnPick}
            <DownloadBadge class="right-1 bottom-1" />
          {/if}
          {#if serverOcr}
            <!-- Over the cover, never beside it: showing, updating or dropping it
                 cannot resize the card. Dark glass reads on light and dark covers. -->
            <div
              data-testid="server-ocr"
              role="note"
              aria-label={serverOcr.label}
              title={serverOcr.label}
              class="absolute inset-x-1 bottom-1 rounded bg-black/75 px-1.5 py-1 text-[11px] leading-snug text-white shadow"
              class:bottom-8={isNotInstalled}
            >
              <div class="text-[10px] font-semibold tracking-wide text-gray-300 uppercase">
                {serverOcr.title}
              </div>
              {#each serverOcr.shown as line (line.key)}
                <div class="flex items-baseline justify-between gap-2">
                  <span class="min-w-0 truncate">{line.name}</span>
                  {#key line.detail}
                    <span class="shrink-0 whitespace-nowrap text-gray-300">{line.detail}</span>
                  {/key}
                </div>
              {/each}
              {#if serverOcr.more > 0}
                <div class="text-gray-400">+{serverOcr.more} more</div>
              {/if}
            </div>
          {/if}
          {#if uploadFailure && !isNotInstalled}
            <!-- Persistent until the volume uploads; the menu holds the Retry.
                 On the cover so it never resizes the card. -->
            <span
              data-testid="upload-failed"
              title={`Upload failed: ${uploadFailure.reason}`}
              class="absolute top-1 left-1 rounded bg-red-600 px-1.5 py-0.5 text-xs whitespace-nowrap text-white"
            >
              Upload failed
            </span>
          {/if}
        </div>
        <div class="flex flex-col gap-1 sm:w-[250px]">
          <div class="flex items-center gap-1">
            <div class="flex-1 truncate text-sm font-medium" class:text-green-400={isComplete}>
              {volName}
            </div>
            {#if isComplete}
              <CheckCircleSolid class="h-5 w-5 flex-shrink-0 text-green-400" />
            {/if}
          </div>
          {#if browserOcrProgress}
            <Badge color="primary" class="w-fit text-xs">
              <Spinner size="4" class="me-1 inline h-3 w-3" />
              {browserOcrBadgeText}
            </Badge>
          {:else if isIncompleteOcr}
            <Badge color="yellow" class="w-fit text-xs">
              <LanguageOutline class="me-1 inline h-3 w-3" />
              OCR Incomplete
            </Badge>
          {:else if isImageOnly}
            <Badge color="blue" class="w-fit text-xs">
              <ImageOutline class="me-1 inline h-3 w-3" />
              Image Only
            </Badge>
          {/if}
          {#if missingPages}
            <Badge color="yellow" class="w-fit text-xs">
              <ExclamationCircleOutline class="me-1 inline h-3 w-3" />
              Missing {missingPages} page{missingPages > 1 ? 's' : ''}
            </Badge>
          {/if}
          {#if isNotInstalled}
            <Badge color="gray" class="w-fit text-xs">
              {#key downloadProgress}
                <span>
                  {isDownloading ? `Downloading ${Math.round(downloadProgress)}%` : absentBadge}
                </span>
              {/key}
            </Badge>
          {/if}
          {#if streams}
            <KeptPages path={streamPath} pageCount={liveVolume.page_count} />
          {/if}
        </div>
        <div
          class="flex flex-wrap items-center gap-x-2 text-xs sm:w-[250px]"
          class:text-green-400={isComplete}
          class:text-gray-500={!isComplete}
          class:dark:text-gray-400={!isComplete}
        >
          <span>{progressDisplay}</span>
          {#if statsDisplay}
            <span class="opacity-70">{statsDisplay}</span>
          {/if}
          {#if isNotInstalled && archiveSizeDisplay}
            <!-- Beside the download badge on the cover above, not inside it:
                 the badge is a mark, and a mark with a number in it stops
                 reading as one. -->
            <span data-testid="archive-size" class="opacity-70">{archiveSizeDisplay}</span>
          {/if}
        </div>
      </a>
    </div>
  {/if}
{/if}
