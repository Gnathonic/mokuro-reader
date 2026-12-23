<script lang="ts">
  import { pageImageUrlFrom } from '#lib/reader/page-image-url.js';
  import { run } from 'svelte/legacy';
  import type { TransitionConfig } from 'svelte/transition';

  import { get } from 'svelte/store';
  import { SvelteMap } from 'svelte/reactivity';
  import { currentSeries, currentVolume, currentVolumeData } from '#lib/catalog/index.js';
  import PagedViewport from './PagedViewport.svelte';
  import { pagedZoom } from '#lib/reader/paged-zoom.js';
  import { baseTransform, spreadContentSize } from '#lib/reader/paged-zoom-layout.js';
  import { setInstantAnimations } from '#lib/reader/animator.js';
  import { keyboardShouldIgnore } from '#lib/reader/input/gesture-target.js';
  import { toggleFullScreen } from '#lib/util/fullscreen.js';
  import {
    effectiveVolumeSettings,
    imageFilter,
    pageFilter,
    pageInkSetting,
    pageInkLayers,
    preferredTitleLanguage,
    progress,
    reopenGrownVolume,
    settings,
    updateProgress,
    updateSetting,
    updateVolumeSetting,
    volumes,
    type VolumeSettings,
    type ContinuousZoomMode,
    type ScheduleSettingKey
  } from '#lib/settings/index.js';
  import { clamp, fireExstaticEvent, resetScrollPosition } from '#lib/util/index.js';
  import { readerOverlaysVisible } from '#lib/util/progress-tracker.js';
  import RereadPromptModal from './RereadPromptModal.svelte';
  import PositionOfferBanner from './PositionOfferBanner.svelte';
  import BrowserOcrOfferModal from './BrowserOcrOfferModal.svelte';
  import BrowserOcrStatus from './BrowserOcrStatus.svelte';
  import LongPausePrompt from './LongPausePrompt.svelte';
  import {
    setActiveReadingVolume,
    setBrowserOcrAnchor,
    subscribeBrowserOcrPages
  } from '#lib/browser-ocr/state.js';
  import { shouldOfferReread } from '#lib/metadata/reread.js';
  import { getSeriesMetadataForTitle } from '#lib/metadata/store.js';
  import { getSeriesReadingState } from '#lib/settings/series-data.js';
  import { normalizeSeriesKey } from '#lib/metadata/series-key.js';
  import { resolveDisplayTitle } from '#lib/metadata/display-title.js';
  import { Input, Popover, Range, Spinner } from 'flowbite-svelte';
  import PageSlot from './PageSlot.svelte';
  import VolumeNotHere from './VolumeNotHere.svelte';
  import { PageSourceView } from './page-source-view.svelte';
  import TextBoxContextMenu from './TextBoxContextMenu.svelte';
  import {
    openCreateModal,
    openUpdateModal,
    sendQuickCapture,
    getLastCardInfo,
    getCardAgeInMin,
    extractFieldValues,
    getModelConfig,
    coverImageDataUrl,
    type VolumeMetadata
  } from '#lib/anki-connect/index.js';
  import { ankiUrlRefusal } from '#lib/anki-connect/url-trust.js';
  import { db } from '#lib/catalog/db.js';
  import { listLayerMetas } from '#lib/catalog/layer-store.js';
  import { liveQuery } from 'dexie';
  import { showSnackbar } from '#lib/util/index.js';
  import {
    BackwardStepSolid,
    CaretLeftSolid,
    CaretRightSolid,
    ForwardStepSolid
  } from 'flowbite-svelte-icons';
  import TextBoxPicker from './TextBoxPicker.svelte';
  import SettingsButton from './SettingsButton.svelte';
  import { getCharCount } from '#lib/util/count-chars.js';
  import { stampMs } from '#lib/util/volume-helpers.js';
  import { askWhetherFinished } from '#lib/positions/positions-sync.js';
  import { unansweredOpen } from '#lib/positions/reader-open.js';
  import { recordPagedPageView } from '#lib/reader/paged-progress.js';
  import QuickActions from './QuickActions.svelte';
  import EditToolbar from './Edit/EditToolbar.svelte';
  import { EditSession, type LineRef } from '#lib/reader/edit/edit-session.svelte.js';
  import { ORIGINAL_LAYER_ID, hasOriginalLayer } from '#lib/reader/edit/edit-persist.js';
  import { miscSettings, updateMiscSetting } from '#lib/settings/misc.js';
  import type { Page } from '#lib/types/index.js';
  import {
    nextLayerId,
    primaryLayerName,
    summarizeLayers,
    type LayerSummary
  } from '#lib/reader/edit/layer-list.js';
  import {
    forkIntoEditLayer,
    loadLayerPages,
    persistLayerPageEdit
  } from '#lib/reader/edit/layers.js';
  import { pullOwnEditLayerBeforeEdit } from '#lib/metadata/layer-sync.js';
  import { forksOnEdit, isTranslationLayer } from '#lib/reader/edit/layer-kind.js';
  import { BROWSER_OCR_LAYER_ID, EDIT_LAYER_ID } from '#lib/reader/edit/layer-names.js';
  import { activeProviderStatus } from '#lib/util/sync/active-provider-status.js';
  import { canPublishCuratedVolume } from '#lib/util/sync/account-capabilities.js';
  import { layerNamePrompt, runLayerAction, type LayerAction } from './Layers/layer-actions';
  import LayerNameModal from './Layers/LayerNameModal.svelte';
  import { editModeRequest, setEditModeActive } from '#lib/reader/edit/edit-mode.js';
  import {
    flushOnPageHide,
    layerUiKeyAction,
    registerBeforeLayerMutation
  } from '#lib/reader/edit/reader-edit-rules.js';
  import VerticalScrollReader from './VerticalScrollReader.svelte';
  import HorizontalScrollReader from './HorizontalScrollReader.svelte';
  import { nav, navigateBack } from '#lib/util/hash-router.js';
  import { openVolume } from '#lib/catalog/open-volume.js';
  import { coverFromFirstPage } from '#lib/catalog/cover-service.js';
  import { streamOf } from '#lib/catalog/stream-scope.js';
  import { openPageSource } from '#lib/reader/pages/index.js';
  import { onMount, onDestroy, untrack } from 'svelte';
  import { activityTracker } from '#lib/util/activity-tracker.js';
  import { shouldShowSinglePage } from '#lib/reader/page-mode-detection.js';
  import { needsDownload } from '#lib/catalog/volume-state.js';
  import { calculateForwardTarget, calculateBackwardTarget } from '#lib/reader/page-nav.js';
  import { ImageCache } from '#lib/reader/image-cache.js';
  import {
    INK_PREFETCH_AHEAD,
    INK_PREFETCH_BEHIND,
    cancelInkPrefetch,
    prefetchPageInk
  } from '#lib/reader/ink-color.js';
  import { ViewTracker, viewKey } from '#lib/reading-history/view-tracker.js';
  import {
    endedView,
    endedViewMs,
    liveView,
    readingPaused
  } from '#lib/reading-history/live-view.js';
  import {
    describeView,
    rangeScopeKey,
    type ContinuousRange
  } from '#lib/reading-history/describe-view.js';
  import { recordView } from '#lib/reading-history/record.js';
  import { PauseWatch, livePause } from '#lib/reading-history/pause-watch.js';
  import { answerPause, type PauseAnswer } from '#lib/reading-history/pause-answer.js';
  import { readingStats } from '#lib/reading-history/stats-store.js';
  import {
    askOnLongPause,
    idleSettings,
    setAskOnLongPause,
    widenIdleK
  } from '#lib/settings/tracking-data.js';
  import { buildPageCharCounts } from '#lib/catalog/page-char-counts.js';
  import '#lib/styles/page-transitions.css';

  // TODO: Refactor this whole mess
  interface Props {
    volumeSettings: VolumeSettings;
    overlaysVisible?: boolean;
    /** The route has made this volume readable: until its row and text are read, wait for them. */
    opened?: boolean;
  }

  let {
    volumeSettings: _volumeSettingsProp,
    overlaysVisible = $bindable(true),
    opened = false
  }: Props = $props();

  $effect(() => {
    readerOverlaysVisible.set(overlaysVisible);
    return () => readerOverlaysVisible.set(true);
  });

  let volume = $derived($currentVolume);
  // A metadata write refreshes every volume object. Only changing books should
  // tear down the layer query, in-flight page load or OCR subscriptions.
  let volumeUuid = $derived(volume?.volume_uuid);
  let volumeData = $derived($currentVolumeData);
  /** Its text cannot be changed here: only an installed volume's can. */
  let notInstalled = $derived(!!volume && needsDownload(volume));
  const EDIT_NEEDS_DOWNLOAD = 'Download this volume to edit its text';

  // Re-read detection: once per opened volume, ask when this is the first LOCAL
  // volume of a series whose every local volume is completed (see
  // $lib/metadata/reread.shouldOfferReread). `rereadCheckedFor` guards this to
  // run once per reader mount for the opened volume, not on every $volumes tick.
  let rereadPromptOpen = $state(false);
  /** The quick-actions OCR layer picker is up (bound from QuickActions). */
  let layerPickerOpen = $state(false);
  let rereadCheckedFor = $state<string | null>(null);
  let rereadDisplayTitle = $state('');
  let localSeriesVolumes = $derived(($currentSeries || []).filter((v) => !v.isPlaceholder));

  $effect(() => {
    const v = volume;
    const seriesVolumes = localSeriesVolumes;
    if (!v || seriesVolumes.length === 0 || rereadCheckedFor === v.volume_uuid) return;
    rereadCheckedFor = v.volume_uuid;
    const seriesKey = normalizeSeriesKey(v.series_title);
    // As it was opened: a volume that this opening finishes was not read before.
    const volumesData = get(volumes);
    // The record read is for the display title only; the suppression flag comes
    // from the reading-state store, which is synchronous and therefore always
    // current (a just-finished restartSeries() has already cleared it).
    getSeriesMetadataForTitle(v.series_title)
      .then((meta) => {
        // The user may have navigated to a different volume while this DB
        // read was in flight — don't prompt (or set the display title) for a
        // series that's no longer the one open in the reader.
        if (volume?.volume_uuid !== v.volume_uuid) return;
        // Its folder may turn out to have grown: then it was not finished.
        if (!get(volumes)[v.volume_uuid]?.completed) return;
        rereadDisplayTitle = resolveDisplayTitle(v.series_title, meta, get(preferredTitleLanguage));
        if (
          shouldOfferReread({
            volumeUuid: v.volume_uuid,
            seriesVolumes,
            volumesData,
            suppressed: getSeriesReadingState(seriesKey).reread_prompt_suppressed === true,
            seriesKey
          })
        ) {
          rereadPromptOpen = true;
        }
      })
      .catch((error) => console.warn('[reader] reread check failed:', error));
  });

  // Use store directly for reactivity instead of prop
  let volumeSettings = $derived(
    $effectiveVolumeSettings[volume?.volume_uuid || ''] || _volumeSettingsProp
  );

  let start: Date;

  function mouseDown() {
    start = new Date();
  }

  export function toggleHasCover(volumeId: string) {
    updateVolumeSetting(volumeId, 'hasCover', !volumeSettings.hasCover);
    const pageClamped = Math.max($volumes[volumeId].progress - 1, 1);
    updateProgress(volumeId, pageClamped, undefined, false, undefined, { onlyMoves: true });
    // The paged viewport re-applies its base when the displayed content
    // changes (hasCover flows into the content-size prop).
  }

  function left(_e: any, ingoreTimeOut?: boolean) {
    if (volumeSettings.rightToLeft) {
      // RTL: left is forward
      navigateForward(ingoreTimeOut);
    } else {
      // LTR: left is backward - check target page mode
      navigateBackward(ingoreTimeOut);
    }
  }

  function right(_e: any, ingoreTimeOut?: boolean) {
    if (volumeSettings.rightToLeft) {
      // RTL: right is backward - check target page mode
      navigateBackward(ingoreTimeOut);
    } else {
      // LTR: right is forward
      navigateForward(ingoreTimeOut);
    }
  }

  // Spread-alignment target math lives in $lib/reader/page-nav (pure, tested).
  function pageNavContext() {
    return {
      pages: measuredPages,
      mode: $settings.singlePageView,
      hasCover: volumeSettings.hasCover ?? false,
      fallbackStep: navAmount
    };
  }

  function navigateForward(ingoreTimeOut?: boolean): void {
    changePage(calculateForwardTarget(page, pageNavContext()), ingoreTimeOut);
  }

  function navigateBackward(ingoreTimeOut?: boolean): void {
    changePage(calculateBackwardTarget(page, pageNavContext()), ingoreTimeOut);
  }

  /**
   * Page Down / Space (#283): with "Page Up/Down scroll tall pages before
   * turning" on, a page (or spread) taller than the screen scrolls down a
   * screenful first; the page turns once its bottom is in view. Off: turn.
   */
  function pageKeyForward(): void {
    if ($settings.pageKeysScrollFirst && $pagedZoom?.pageKeyScroll('forward')) return;
    navigateForward(true);
  }

  /** Page Up — the mirror; the previous page then opens at its bottom. */
  function pageKeyBackward(): void {
    if ($settings.pageKeysScrollFirst && $pagedZoom) {
      if ($pagedZoom.pageKeyScroll('backward')) return;
      const target = calculateBackwardTarget(page, pageNavContext());
      // Only a turn within this volume lands anywhere (the edge goes to the
      // previous volume, which opens where its own progress says).
      if (target >= 1 && target < page) $pagedZoom.landAtEndOf(target);
    }
    navigateBackward(true);
  }

  function changePage(newPage: number, ingoreTimeOut = false) {
    const end = new Date();
    const clickDuration = ingoreTimeOut ? 0 : end.getTime() - start?.getTime();

    // Only apply click duration check for mouse/touch events, not for manual input
    if (pages && volume && (ingoreTimeOut || clickDuration < 200)) {
      if (showSecondPage() && page >= pages.length && newPage > page) {
        return;
      }

      // Clamp to valid page range first
      const pageClamped = clamp(newPage, 1, pages?.length);

      // Only navigate to another volume if we're already at the edge
      // AND trying to go further in that direction
      if (newPage < 1 && page === 1) {
        // Already on first page, trying to go back - navigate to previous volume
        let seriesVolumes = $currentSeries || [];
        const currentVolumeIndex = seriesVolumes.findIndex(
          (v) => v.volume_uuid === volume.volume_uuid
        );
        const previousVolume = seriesVolumes[currentVolumeIndex - 1];
        if (previousVolume) openVolume(previousVolume, { atEdge: true });
        else nav.toSeries(volume.series_uuid);
        return;
      } else if (newPage > pages.length && page === pages.length) {
        // Already on last page, trying to go forward - navigate to next volume
        let seriesVolumes = $currentSeries || [];
        const currentVolumeIndex = seriesVolumes.findIndex(
          (v) => v.volume_uuid === volume.volume_uuid
        );
        const nextVolume = seriesVolumes[currentVolumeIndex + 1];
        finishAtEnd();
        if (nextVolume) openVolume(nextVolume, { atEdge: true });
        else nav.toSeries(volume.series_uuid);
        return;
      }

      // Valid page within this volume - navigate to it
      // Set page direction BEFORE the page changes (for animations)
      pageDirection = pageClamped > page ? 'forward' : 'backward';

      recordPagedPageView(volume.volume_uuid, pageClamped, statPages, {
        mayGrow,
        mayFinish: turnFinishes()
      });
    }
  }

  /** May a turn itself finish the volume? Not a stream's; what is finished stays so as ever. */
  function turnFinishes(): boolean {
    return !streamSource || !!$volumes[volumeUuid!]?.completed;
  }

  /** The volume is at its end, or is left past it: finished, unless its last page is still to come. */
  function finishAtEnd(): void {
    if (!volumeUuid || !isLastPageHere() || place > pages.length) return;
    const { charCount } = getCharCount(statPages, page);
    updateProgress(volumeUuid, page, charCount, true, pages.length, { mayGrow });
  }

  function onInputClick(this: any) {
    this.select();
  }

  function onManualPageChange() {
    if (manualPage !== undefined && manualPage !== null) {
      const newPage = parseInt(manualPage.toString(), 10);
      if (!isNaN(newPage)) {
        changePage(newPage, true);
      }
    }
  }

  function handleShortcuts(event: KeyboardEvent & { currentTarget: EventTarget & Window }) {
    // The re-read prompt modal owns the keyboard while it's open: its buttons
    // live inside a native <dialog>, and keydowns still bubble past it up to
    // this window listener, so without this guard Escape would both close the
    // modal AND fire navigateBack() below, and arrow keys / Space would page
    // the reader underneath it.
    if (rereadPromptOpen) {
      return;
    }
    // Same for the OCR layer UI. The picker opens without taking focus from
    // its toggle button, so `keyboardShouldIgnore` below (which only sees the
    // event target) does not cover it, and this listener runs BEFORE the
    // picker's own: Escape would leave the reader instead of closing the
    // picker, and the arrows would page underneath it.
    const layerUiKey = layerUiKeyAction(event.code, {
      pickerOpen: layerPickerOpen,
      namePromptOpen: $layerNamePrompt !== null
    });
    if (layerUiKey !== 'pass') {
      if (layerUiKey === 'close-picker') layerPickerOpen = false;
      return;
    }
    // Ignore shortcuts when the user is typing or inside reader UI overlays
    if (keyboardShouldIgnore(event.target)) {
      return;
    }

    if (editSession) {
      const s = editSession;
      const ctrl = event.ctrlKey || event.metaKey;
      if (ctrl && event.code === 'KeyZ') {
        event.preventDefault();
        if (event.shiftKey) s.redo(editActivePage);
        else s.undo(editActivePage);
        return;
      }
      if (ctrl && event.code === 'KeyY') {
        event.preventDefault();
        s.redo(editActivePage);
        return;
      }
      if ((event.code === 'Delete' || event.code === 'Backspace') && s.selection.length > 0) {
        event.preventDefault();
        s.deleteSelected();
        return;
      }
      if (event.code === 'Escape') {
        event.preventDefault();
        if (s.tool === 'draw') s.tool = 'select';
        else if (s.selection.length > 0) s.clearSelection();
        else void exitEditMode();
        return;
      }
    }

    const action = event.code || event.key;

    // For letter keys and nav keys, ignore if any modifier key is pressed
    // (e.g., Ctrl+C for copy, Shift+Arrow for text selection)
    const isLetterKey = action.startsWith('Key');
    const isNavKey = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(
      action
    );
    if (
      (isLetterKey || isNavKey) &&
      (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey)
    ) {
      return;
    }

    // Keys that should prevent default browser scrolling behavior
    const scrollKeys = [
      'ArrowLeft',
      'ArrowRight',
      'ArrowUp',
      'ArrowDown',
      'PageUp',
      'PageDown',
      'Home',
      'End',
      'Space'
    ];

    if (scrollKeys.includes(action)) {
      event.preventDefault();
    }

    // In continuous scroll mode, let ContinuousScrollReader handle navigation keys
    if ($settings.continuousScroll) {
      const continuousModeKeys = [
        'ArrowLeft',
        'ArrowRight',
        'ArrowUp',
        'ArrowDown',
        'PageUp',
        'PageDown',
        'Space',
        'Home',
        'End'
      ];
      if (continuousModeKeys.includes(action)) {
        return;
      }
    }

    switch (action) {
      case 'ArrowLeft':
        left(event, true);
        return;
      case 'ArrowUp':
        $pagedZoom?.scrollImage('up');
        return;
      case 'PageUp':
        pageKeyBackward();
        return;
      case 'ArrowRight':
        right(event, true);
        return;
      case 'ArrowDown':
        $pagedZoom?.scrollImage('down');
        return;
      case 'PageDown':
      case 'Space':
        pageKeyForward();
        return;
      case 'Home':
        changePage(1, true);
        return;
      case 'End':
        if (pages) {
          changePage(pages.length, true);
        }
        return;
      case 'KeyF':
        toggleFullScreen();
        return;
      case 'KeyI':
        toggleScheduledFilter('invertColors', 'invertColorsSchedule', 'Invert', 'invert');
        return;
      case 'KeyN':
        toggleScheduledFilter('nightMode', 'nightModeSchedule', 'Night Mode', 'nightmode');
        return;
      case 'KeyG':
        toggleScheduledFilter('grayscale', 'grayscaleSchedule', 'B&W', 'grayscale');
        return;
      case 'KeyC':
        if (volume) {
          toggleHasCover(volume.volume_uuid);
        }
        return;
      case 'KeyP':
        if ($settings.continuousScroll) {
          rotateScrollMode();
        } else {
          rotatePageMode();
        }
        return;
      case 'KeyO':
        offsetSpreads();
        return;
      case 'KeyZ':
        rotateZoomMode();
        return;
      case 'KeyM':
        if ($settings.continuousScroll) {
          const newVal = !$settings.pageDividers;
          updateSetting('pageDividers', newVal);
          showNotification(newVal ? 'Dividers On' : 'Dividers Off', 'page-dividers');
        }
        return;
      case 'KeyT': {
        const next = !$settings.alwaysShowOCR;
        updateSetting('alwaysShowOCR', next);
        showNotification(
          next ? 'Always Show OCR: On' : 'Always Show OCR: Off',
          'always-show-ocr-toggle'
        );
        return;
      }
      case 'KeyV':
        toggleContinuousScroll();
        return;
      case 'KeyE':
        toggleEditMode();
        return;
      case 'KeyL':
        cycleLayer();
        return;
      case 'Escape':
        navigateBack();
        return;
      default:
        break;
    }
  }

  onMount(() => {
    if ($settings.defaultFullscreen && !document.fullscreenElement) {
      void toggleFullScreen();
    }

    // Prevent scrollbars from appearing when in reader mode
    document.documentElement.style.overflow = 'hidden';

    // The settings panel's "Offset spreads" button signals through this
    // event (it has no access to reader internals). The old PixiJS reader
    // was the listener; since its removal the button had dispatched into
    // the void.
    const onOffsetSpreads = () => offsetSpreads();
    window.addEventListener('offset-spreads', onOffsetSpreads);

    // The debounced save would lose the last edits when the tab is hidden
    // (mobile browsers may kill it without another event) or unloaded; the
    // onDestroy flush below never runs for either.
    const stopFlushOnPageHide = flushOnPageHide(() => void editSession?.flush());

    const onVisibility = () => {
      pageHidden = document.visibilityState === 'hidden';
    };
    const onPageHide = () => viewTracker.close(Date.now());
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      viewTracker.close(Date.now());
      // The live stores are module-level: never let them reach the next
      // volume. The view just closed is recorded; a later Timer must not add
      // it to a counted figure that already includes it.
      endedView.set(null);
      pauseWatch.dispose();
      livePause.set(null);
      readingPaused.set(false);
      stopFlushOnPageHide();
      // Restore overflow when leaving reader
      document.documentElement.style.overflow = '';
      window.removeEventListener('offset-spreads', onOffsetSpreads);
    };
  });

  // The paged viewport re-applies its base whenever the displayed content,
  // zoom mode, viewport, or reading direction changes — driven by the
  // pagedContentSize prop computed from page data (no DOM measurement, no
  // layout waits).
  let pagedContentSize = $derived.by(() => {
    const pgs = pages;
    const idx = index;
    if (!pgs || pgs.length === 0 || !pgs[idx]) return { width: 0, height: 0 };
    const first = { width: pgs[idx].img_width, height: pgs[idx].img_height };
    const second =
      showSecondPage() && pgs[idx + 1]
        ? { width: pgs[idx + 1].img_width, height: pgs[idx + 1].img_height }
        : null;
    return spreadContentSize(first, second, $settings.pagedGap ?? 0);
  });

  // Fire reader closed event when component is destroyed (navigating away)
  onDestroy(() => {
    if (volume) {
      const { charCount, lineCount } = getCharCount(statPages, page);

      fireExstaticEvent('mokuro-reader:reader.closed', {
        title: volume.series_title,
        volumeName: volume.volume_title,
        currentCharCount: charCount,
        currentPage: page,
        totalPages: pages.length,
        totalCharCount: maxCharCount || 0,
        currentLineCount: lineCount,
        totalLineCount
      });
    }
  });

  // `pagesRevision` bumps when the OCR editor persists a page, so the array
  // re-derives from the patched in-memory data (see `onPersisted` below).
  let pagesRevision = $state(0);

  // ---- OCR layers: which page set the reader shows ----
  // The per-volume `ocrLayer` setting names an alternate layer; absent means
  // the primary row — except on image-only volumes with no primary OCR, where
  // the reader automatically displays `ppocr-manga` (or the first OCR layer)
  // so browser/bunko OCR layers work without touching the legacy primary.
  let layers = $state<LayerSummary[]>([]);
  let layersLoaded = $state(false);
  $effect(() => {
    const uuid = volumeUuid;
    layers = [];
    layersLoaded = false;
    if (!uuid) return;
    // Subscribe to Dexie's liveQuery directly so `layersLoaded` flips true
    // only after IndexedDB actually returns rows (not on a readable's initial []).
    const sub = liveQuery(() => listLayerMetas(db, uuid)).subscribe({
      next: (rows) => {
        layers = summarizeLayers(rows);
        layersLoaded = true;
      },
      error: (error) => {
        console.debug('[Reader] layer liveQuery failed:', error);
        layers = [];
        layersLoaded = true;
      }
    });
    return () => sub.unsubscribe();
  });

  let hasPrimaryOcr = $derived.by(() => {
    void pagesRevision;
    if (!volume) return false;
    if ((volume.mokuro_version ?? '').trim() !== '' || !!volume.ocr_edited_at) return true;
    return (volumeData?.pages ?? []).some(
      (p) => (p.blocks?.length ?? 0) > 0 || (p.version ?? '').trim() !== ''
    );
  });

  let explicitLayerId = $derived((volumeUuid && $volumes[volumeUuid]?.settings?.ocrLayer) || null);
  let autoLayerId = $derived.by(() => {
    if (hasPrimaryOcr || explicitLayerId || layers.length === 0) return null;
    return (
      layers.find((l) => l.layer_id === BROWSER_OCR_LAYER_ID)?.layer_id ??
      layers.find((l) => l.kind === 'ocr')?.layer_id ??
      layers[0].layer_id
    );
  });
  let displayedLayerId = $derived(explicitLayerId ?? autoLayerId);

  // $state.raw: deep reactivity would wrap every page in a Proxy, and the
  // editor hands those objects straight to IndexedDB, which cannot clone a
  // Proxy (DataCloneError on every layer save). The primary path's pages come
  // from a plain store value and never had this problem.
  let layerPages = $state.raw<Page[] | null>(null);
  /** A layer load is in flight: edit mode waits, so a session never opens
   * against the primary while the user has asked for a layer. */
  let layerLoading = $state(false);
  let pendingLivePages = new Map<number, Page>();
  $effect(() => {
    const uuid = volumeUuid;
    const id = displayedLayerId;
    pendingLivePages = new Map();
    if (!uuid || !id) {
      layerPages = null;
      layerLoading = false;
      return;
    }
    let cancelled = false;
    layerLoading = true;
    loadLayerPages(uuid, id)
      .then((p) => {
        if (cancelled) return;
        if (p && pendingLivePages.size > 0) {
          for (const [idx, page] of pendingLivePages) {
            if (idx < p.length) p[idx] = page;
          }
          pendingLivePages.clear();
        }
        layerPages = p; // null → primary (silent fallback, setting untouched)
        if (p) pagesRevision++;
      })
      .catch(() => {
        if (!cancelled) layerPages = null;
      })
      .finally(() => {
        if (!cancelled) layerLoading = false;
      });
    return () => {
      cancelled = true;
    };
  });
  /** The layer actually on screen (null when the setting names a missing layer). */
  let activeLayerId = $derived(layerPages ? displayedLayerId : null);
  let activeLayerSummary = $derived(
    activeLayerId ? (layers.find((l) => l.layer_id === activeLayerId) ?? null) : null
  );
  /** The pre-edit snapshot is read-only: the user copies it to edit. */
  let editingBlocked = $derived(activeLayerId === ORIGINAL_LAYER_ID);

  // The image order and geometry stay fixed during OCR. The raw array
  // remains current for editing and export. Subscribe each mounted page to
  // its own entry so incoming text doesn't invalidate the whole viewport.
  let livePages = $derived.by(() => {
    void pagesRevision;
    return activeLayerId === BROWSER_OCR_LAYER_ID && layerPages
      ? new SvelteMap(layerPages.entries())
      : null;
  });
  function pageAt(i: number) {
    // No browser OCR runs on a streamed volume, and only `pages` has its sizes.
    return (streamSource ? undefined : livePages?.get(i)) ?? pages[i];
  }
  /** The text on screen, page by page: the displayed layer's, or the primary's. */
  let textPages = $derived.by(() => {
    if (livePages) return layerPages!;
    void pagesRevision;
    const src = layerPages ?? volumeData?.pages;
    return src ? src.slice() : [];
  });

  // ---- where the page images come from ----
  // An installed volume's files are matched to the pages on screen, so its source
  // follows both. A streamed one's source holds what has been loaded: one per open
  // volume, however often its row or its data is read again.
  let localSource = $derived.by(() => {
    const files = volumeData?.files;
    if (!files) return null;
    const data = { volume_uuid: volumeData!.volume_uuid, pages: textPages, files };
    return new PageSourceView(
      openPageSource(
        untrack(() => volume)!,
        data
      )
    );
  });
  let streamedUuid = $derived(
    volumeData && !volumeData.files && volumeData.volume_uuid === volumeUuid ? volumeUuid : null
  );
  let streaming = $state.raw<{ uuid: string; source: PageSourceView } | null>(null);
  /** The volume streamed here last: an install that ends while it is read changes nothing in that. */
  let streamedHere = $state.raw<string | null>(null);
  $effect(() => {
    const uuid = streamedUuid;
    const before = untrack(() => streaming);
    if (before && before.uuid !== uuid) {
      const end = () => {
        if (untrack(() => streaming) !== before) return;
        streaming = null;
        before.source.dispose();
      };
      // The same volume, installed while it was being read: its strip keeps its place.
      if (untrack(() => volumeUuid === before.uuid && volumeData?.files)) {
        before.source.handOver(end);
      } else end();
    }
    if (!uuid) return;
    streaming = untrack(() =>
      volume && volumeData && streamOf(volume)
        ? {
            uuid,
            source: new PageSourceView(openPageSource(volume, volumeData), volume.stream!.provider)
          }
        : null
    );
    if (untrack(() => streaming)) streamedHere = uuid;
  });
  onDestroy(() => streaming?.source.dispose());
  let streamSource = $derived(streaming && streaming.uuid === volumeUuid ? streaming.source : null);
  /** Null: nothing here has this volume's pages (yet). A stream goes on until it was handed over. */
  let pageSource = $derived(streamSource ?? localSource);

  let streamText: Page[] = [];
  let laidOut = $derived.by(() => {
    if (!streamSource) {
      return pageSource?.layout(textPages) ?? { pages: textPages, measured: textPages };
    }
    // The text of an installed copy knows every size: not before the hand-over, or
    // the pages change their sizes where no strip keeps its place.
    if (!volumeData?.files) streamText = textPages;
    return streamSource.layout(streamText);
  });
  let pages = $derived(laidOut.pages);
  /** What decides about spreads and turns: never a size that is only likely. */
  let measuredPages = $derived(laidOut.measured);
  /**
   * Progress, reading stats and the character counter count from the primary
   * when one exists (so switching to a translation or alternate layer never
   * makes `charsRead` jump); on layer-only volumes with no primary OCR, count
   * from the active non-translation layer.
   */
  let countedPages = $derived.by(() => {
    void pagesRevision;
    if (
      !hasPrimaryOcr &&
      layerPages &&
      (!activeLayerSummary || !isTranslationLayer(activeLayerSummary))
    ) {
      return livePages ? Array.from(livePages.values()) : layerPages.slice();
    }
    return volumeData?.pages ? volumeData.pages.slice() : [];
  });
  let statPages = $derived(pageSource?.layout(countedPages).pages ?? countedPages);
  /** The page read last, as recorded; 0 = none. */
  let place = $derived($progress?.[volume?.volume_uuid || 0] || 0);
  // It can lie beyond a folder that is still being filled: the folder's last
  // page shows, and the recorded one stays until a page is turned.
  let page = $derived.by(() => {
    const read = place || 1;
    return pages.length > 0 ? Math.min(read, pages.length) : read;
  });
  let index = $derived(page - 1);
  /** Without a `.mokuro` nobody can say how many pages a page folder will have. */
  let mayGrow = $derived(!!streamSource && volume?.mokuro_version === '');
  $effect(() => {
    if (!volumeUuid || volumeData?.volume_uuid !== volumeUuid) return;
    // "You've finished it", the re-read prompt says: not when it has grown.
    if (reopenGrownVolume(volumeUuid, pages.length)) rereadPromptOpen = false;
  });
  let visiblePageIndices = $derived.by(() => {
    if (!pages.length) return [];
    if (
      !$settings.continuousScroll &&
      !useSinglePage &&
      showSecondPage() &&
      index + 1 < pages.length
    ) {
      return [index, index + 1];
    }
    return [index];
  });

  /** Is the last page on screen: the page being read, or whole beside it as the other half of its spread? */
  let lastPageShows = $derived.by(
    () =>
      visiblePageIndices.includes(pages.length - 1) ||
      (!!$settings.continuousScroll &&
        page === pages.length - 1 &&
        wholeInStrip.page === page &&
        wholeInStrip.last === pages.length)
  );

  /** Is the volume's last page here, or will it never come because the folder has none? */
  function isLastPageHere(): boolean {
    if (!pageSource || pages.length === 0) return false;
    const kind = streamSource?.state(pages.length - 1).kind ?? 'ready';
    return kind === 'ready' || kind === 'missing';
  }

  /**
   * No page was turned since the open, and what other devices did in the volume is still
   * to be heard: one can prove to have read elsewhere since, or to have finished it.
   */
  let isUnanswered = $derived(
    !!$unansweredOpen &&
      $unansweredOpen.volume === volumeUuid &&
      stampMs($volumes[volumeUuid]?.lastProgressUpdate) < $unansweredOpen.openedAt
  );
  // When a streamed volume is finished (`docs/agents/streaming.md`): the recorded
  // place shows its last page, and that page is here. Whether a turn, the page's
  // arrival or the opening of the volume brought this about makes no difference.
  // It runs once for each place: a finish that is taken back there stays so.
  let endShownAt = $derived(
    streamedHere === volumeUuid &&
      place > 0 &&
      place <= pages.length &&
      lastPageShows &&
      isLastPageHere()
      ? `${volumeUuid} ${place}`
      : ''
  );
  let endReadAt = $derived(isUnanswered ? '' : endShownAt);
  $effect(() => {
    if (endReadAt) untrack(finishAtEnd);
    else if (endShownAt) untrack(askWhetherFinishedElsewhere);
  });
  function askWhetherFinishedElsewhere(): void {
    if (!$volumes[volumeUuid!]?.completed) void askWhetherFinished();
  }

  // Tell the universal OCR pool which volume is currently open so its pages
  // are always prioritized ahead of other queued volumes.
  $effect(() => {
    const uuid = volumeUuid ?? null;
    setActiveReadingVolume(uuid);
    return () => {
      if (uuid) setActiveReadingVolume(null);
    };
  });

  // Feed the user's current 0-based page index into any running in-browser OCR
  // queue so remaining pages reorder dynamically around where the user reads.
  $effect(() => {
    const uuid = volumeUuid;
    if (!uuid) return;
    setBrowserOcrAnchor(uuid, index);
  });

  // Live-patch pages in memory as in-browser OCR finishes each page so text
  // boxes appear immediately without reloading images or leaving the page.
  $effect(() => {
    const uuid = volumeUuid;
    if (!uuid) return;
    return subscribeBrowserOcrPages(uuid, (ev) => {
      if (displayedLayerId !== ev.layerId) return;
      if (!layerLoading && layerPages && livePages && ev.pageIndex < layerPages.length) {
        layerPages[ev.pageIndex] = ev.page;
        livePages.set(ev.pageIndex, ev.page);
      } else {
        pendingLivePages.set(ev.pageIndex, ev.page);
      }
    });
  });

  // Reading history: one `page` event per view, emitted when the view ends,
  // with its long-pause answer (if any) in the same transaction.
  // Hidden tab = no view, so a backgrounded reader never accrues dwell.
  const viewTracker = new ViewTracker(
    (payload, t, answer) => {
      const { pace, idle } = get(readingStats);
      endedView.set({
        volume: payload.volume,
        ms: endedViewMs(payload, answer?.count ?? null, pace, idle)
      });
      void recordView(payload, t, answer);
    },
    (open) => {
      liveView.set(open);
      // A new view (or none): a prompt about the last one is moot.
      if (!open || open.since !== get(livePause)?.since) livePause.set(null);
    }
  );
  // At the open view's cap the timer stops; the view counts up to its cap
  // unless answered. Unless turned off, the long-pause prompt says so and
  // offers "Still reading". When the pause no longer stands (view gone, or the
  // cap grew past the time so far), the prompt goes. A cap that changed while
  // the prompt is up (a pace change, an idle setting) refreshes what it shows.
  const pauseWatch = new PauseWatch(
    (pause) => {
      if (get(askOnLongPause)) livePause.set(pause);
    },
    () => livePause.set(null),
    (pause) => livePause.update((shown) => (shown ? pause : shown))
  );

  function onPauseAnswer(answer: PauseAnswer) {
    const pause = get(livePause);
    const open = get(liveView);
    if (!pause || !open || open.since !== pause.since) return;
    answerPause(pause, answer, get(readingStats).pace, get(idleSettings), {
      split: (now, count) => viewTracker.split(now, count),
      widenIdleK,
      stopAsking: () => setAskOnLongPause(false),
      notify: (message) => showSnackbar(message)
    });
  }
  let pageHidden = $state(typeof document !== 'undefined' && document.visibilityState === 'hidden');
  let continuousRange = $state<ContinuousRange | null>(null);
  let pageCharCumulative = $derived(buildPageCharCounts(statPages).cumulative);

  // Set of missing page paths for checking if current page is a placeholder
  let missingPagePaths = $derived(new Set(volume?.missing_page_paths || []));

  // E-ink mode: all reader animations (zoom, smooth scroll, camera pan) run
  // through Animator — flip its global instant mode from the setting.
  $effect(() => {
    setInstantAnimations($settings.disableAnimations);
  });

  // Track page direction for animations (set in changePage function before page changes)
  let pageDirection = $state<'forward' | 'backward'>('forward');

  // ============================================================
  // OCR edit mode (paged mode only). The session owns the working pages,
  // selection, history and the debounced save; the overlay lives in
  // MangaPage; this component only wires entry/exit, keys and refresh.
  // ============================================================
  let editSession = $state<EditSession | null>(null);
  let editHasOriginal = $state(false);

  /** The displayed layer, when an edit of it must go into `edit` instead (`forksOnEdit`). */
  let forkingLayer = $derived.by(() => {
    if (!activeLayerId) return null;
    const layer = layers.find((l) => l.layer_id === activeLayerId);
    return layer && forksOnEdit(layer, $activeProviderStatus) ? layer : null;
  });

  /** The message when the account's own corrections are listed but could not be fetched. */
  const OWN_EDIT_PULL_FAILED =
    "Couldn't fetch your corrections from the cloud. Try again when connected.";
  /** A primary entry is waiting on that fetch: a second request joins it. */
  let primaryEditPullPending = false;

  /**
   * `fork: false` — the entry is a layer SWAP from inside the editor (L, the
   * toolbar strip), not the user asking to edit this layer: cycling onto a
   * shared layer must not bounce straight to `edit`, or L could never pass it.
   * `pulled` — the account's listed `edit` overlay has been asked for already
   * (the primary path's second pass, below).
   */
  function enterEditMode(focus?: LineRef, opts: { fork?: boolean; pulled?: boolean } = {}) {
    if (!volume || !volumeData || $settings.continuousScroll) return;
    if (notInstalled) {
      showSnackbar(EDIT_NEEDS_DOWNLOAD);
      return;
    }
    if (editingBlocked) {
      showSnackbar('The original layer is read-only — pick another layer or create a copy');
      return;
    }
    if (layerLoading) return;
    if (editSession) {
      if (focus) {
        editSession.select(focus.pageIndex, focus.blockIndex);
        editSession.pendingFocus = focus;
      }
      return;
    }
    if (forkingLayer) {
      if (opts.fork === false) {
        showSnackbar('Shared layers are read-only — press E to edit your own copy');
      } else {
        void forkIntoEditAndEdit(forkingLayer.layer_id, focus);
      }
      return;
    }
    const uuid = volume.volume_uuid;
    // The first save of a primary edit makes the `edit` layer from the
    // primary (`persistPageEdit`). The account's own overlay from another
    // device, listed but not pulled yet, must be here first — a fresh row would
    // be newer and replace it on the next push. Same pull as a fork; a fetch
    // that failed opens nothing.
    if (!activeLayerId && !opts.pulled) {
      if (primaryEditPullPending) return;
      primaryEditPullPending = true;
      void pullOwnEditLayerBeforeEdit(uuid).then((pull) => {
        primaryEditPullPending = false;
        if (volume?.volume_uuid !== uuid || activeLayerId) return;
        if (pull === 'failed') {
          showSnackbar(OWN_EDIT_PULL_FAILED);
          return;
        }
        enterEditMode(focus, { ...opts, pulled: true });
      });
      return;
    }
    const data = volumeData;
    // Edit whatever is on screen: an alternate layer's row, or the primary.
    const layerId = activeLayerId;
    const layerPagesAtEntry = layerPages;
    const session = new EditSession({
      volumeUuid: uuid,
      layerId,
      getPage: (i) => (layerPagesAtEntry ?? data.pages)[i],
      persist: layerId ? (v, i, page) => persistLayerPageEdit(v, layerId, i, page) : undefined,
      onPersisted: (i, page) => {
        // Keep the in-memory page set (charDisplay, the next open of this
        // page) in step with what was written; `pages` re-derives.
        if (layerPagesAtEntry) layerPagesAtEntry[i] = page;
        else {
          data.pages[i] = page;
          // Every primary save bumps the `volumes` row, which reloads
          // `volumeData` — so `data` is soon not the object on screen. Patch
          // the live one too: a "new layer → copy" started from the reader
          // copies that array, and must see the edits its flush just wrote
          // even when the reload has not landed yet.
          const live = volumeData;
          if (live && live !== data && live.volume_uuid === uuid) live.pages[i] = page;
        }
        pagesRevision++;
        // A closing primary session can still be flushing after a layer
        // session opened; its snapshot is not that layer's to revert to.
        if (!layerId && !editSession?.layerId) editHasOriginal = true;
      }
    });
    editSession = session;
    if (focus) {
      session.select(focus.pageIndex, focus.blockIndex);
      session.pendingFocus = focus;
    }
    // The only original snapshot is the PRIMARY row's, so Revert is offered on
    // the primary alone — on an alternate layer it would paste the primary's
    // page over the layer's. The lookup is async: an answer that lands after
    // the user swapped layers belongs to a dead session and must not re-enable
    // the button on the new one.
    editHasOriginal = false;
    if (!layerId) {
      hasOriginalLayer(uuid)
        .then((v) => {
          if (editSession === session) editHasOriginal = v;
        })
        .catch(() => {
          if (editSession === session) editHasOriginal = false;
        });
    }
    overlaysVisible = true;
  }

  /**
   * Editing a shared layer: copy it into the account's own `edit`
   * layer — or keep the one there is — and edit THAT. The shared layer stays
   * as everyone reads it. A focus (the context menu's line) carries over only
   * into a fresh copy, whose blocks are the source's.
   */
  async function forkIntoEditAndEdit(sourceLayerId: string, focus?: LineRef) {
    if (!volume) return;
    const uuid = volume.volume_uuid;
    try {
      await settleEditsBeforeLayerMutation('new');
      // The account's overlay from another device, listed but not pulled yet,
      // is the copy to edit — a fresh fork would replace it on the next sync.
      if ((await pullOwnEditLayerBeforeEdit(uuid)) === 'failed') {
        showSnackbar(OWN_EDIT_PULL_FAILED);
        return;
      }
      const { created } = await forkIntoEditLayer(uuid, sourceLayerId);
      if (volume?.volume_uuid !== uuid) return;
      reenterEditOnLayer = { layer: EDIT_LAYER_ID, focus: created ? focus : undefined };
      updateVolumeSetting(uuid, 'ocrLayer', EDIT_LAYER_ID);
      showSnackbar('Editing your corrections — the shared layer stays as it is');
    } catch (error) {
      showSnackbar(error instanceof Error ? error.message : String(error));
    }
  }

  // Publish the state for the settings toggle; honour outside requests
  // (settings toggle, context menu) through the app-level store.
  $effect(() => {
    setEditModeActive(!!editSession);
  });
  let lastEditRequestSeq = $state(get(editModeRequest).seq);
  $effect(() => {
    const req = $editModeRequest;
    if (req.seq === lastEditRequestSeq) return;
    lastEditRequestSeq = req.seq;
    if (req.on) enterEditMode(req.focus);
    else void exitEditMode();
  });

  async function exitEditMode() {
    const s = editSession;
    if (!s) return;
    editSession = null;
    await s.dispose();
    pagesRevision++;
  }

  // The page undo/redo/revert act on: the one the user last touched, as long
  // as it is still on screen (a page turn falls back to the current page).
  let editActivePage = $derived.by(() => {
    const active = editSession?.activePageIndex ?? null;
    if (active === null) return index;
    if (active === index) return index;
    if (showSecondPage() && active === index + 1) return active;
    return index;
  });

  async function revertCurrentPage() {
    if (!editSession) return;
    const ok = await editSession.revertPage(editActivePage);
    if (!ok) showSnackbar('No original to revert to');
  }

  function toggleEditMode() {
    if (editSession) void exitEditMode();
    else enterEditMode();
  }

  // ---- layer switching and actions (the picker and the settings panel) ----
  let primaryName = $derived(primaryLayerName(volume));

  function layerDisplayName(layerId: string | null): string {
    if (layerId === null) return primaryName;
    return layers.find((l) => l.layer_id === layerId)?.name ?? layerId;
  }

  /** Switch the displayed layer (picker, hotkey). The announcement comes from
   * the setting watcher below, so the settings panel's select gets it too. */
  async function selectLayer(layerId: string | null) {
    if (!volume) return;
    // A swap from inside the editor (toolbar strip, L key) keeps the user
    // editing: the session on the old layer is closed (saving what is pending)
    // and a new one opens on the new layer once its pages are loaded.
    const wasEditing = !!editSession;
    if (editSession) await exitEditMode();
    reenterEditOnLayer = wasEditing ? { layer: layerId } : null;
    updateVolumeSetting(volume.volume_uuid, 'ocrLayer', layerId ?? undefined);
  }
  let reenterEditOnLayer = $state<{ layer: string | null; focus?: LineRef } | null>(null);
  $effect(() => {
    const pending = reenterEditOnLayer;
    if (!pending || editSession || layerLoading) return;
    if (activeLayerId !== pending.layer) return;
    reenterEditOnLayer = null;
    enterEditMode(pending.focus, { fork: false });
  });

  // Announce layer switches the same way the other reader shortcuts (T, N,
  // O…) announce theirs: the in-reader notification, keyed so repeats replace
  // rather than stack. Watching the SETTING means every switch — picker,
  // settings-panel select, L hotkey — is announced once, and opening a volume
  // (first value per volume) is not.
  let announcedLayerFor: { volume: string; layer: string | null } | null = null;
  $effect(() => {
    const uuid = volumeUuid;
    const layer = explicitLayerId;
    if (!uuid) return;
    if (announcedLayerFor?.volume !== uuid) {
      announcedLayerFor = { volume: uuid, layer };
      return;
    }
    if (announcedLayerFor.layer === layer) return;
    announcedLayerFor = { volume: uuid, layer };
    showNotification(`OCR Layer: ${layerDisplayName(layer)}`, 'ocr-layer');
  });

  /** `L`: step to the next OCR layer (Primary → layers in order → Primary). */
  function cycleLayer() {
    if (!volume) return;
    if (layers.length === 0) {
      showSnackbar('No OCR layers for this volume');
      return;
    }
    void selectLayer(nextLayerId(activeLayerId, layers, hasPrimaryOcr));
  }

  /**
   * Settle the open edit session before a layer action reads or replaces DB
   * rows: the debounced save may not have run yet, so a promote would copy a
   * layer without its last edits (and the late save would then land on top of
   * the promoted primary), and a copy would miss them.
   *
   * A promote CLOSES the session rather than just flushing it. It swaps the
   * content under the primary row, so a primary session's working copies are
   * the old primary from then on — any further save from it would paste an old
   * page over the new one — and re-entering straight away (as a layer switch
   * from inside the editor does) would seed the new session from `volumeData`
   * that has not reloaded yet. The user re-enters with E once it has.
   */
  function settleEditsBeforeLayerMutation(action: LayerAction): Promise<void> {
    if (action === 'promote') return exitEditMode();
    return editSession?.flush() ?? Promise.resolve();
  }
  // The settings panel runs the same layer actions without being a child of
  // the reader; it reaches the session through this registration.
  onMount(() => registerBeforeLayerMutation(settleEditsBeforeLayerMutation));

  function runLayerActionFromReader(action: LayerAction, layerId: string | null) {
    if (!volume) return;
    if (notInstalled && action !== 'export') {
      showSnackbar(EDIT_NEEDS_DOWNLOAD);
      return;
    }
    const target = layerId ?? activeLayerId;
    void runLayerAction(action, {
      volumeUuid: volume.volume_uuid,
      layerId: target,
      layerName: layers.find((l) => l.layer_id === target)?.name,
      layerKind: layers.find((l) => l.layer_id === target)?.kind,
      displayedPages: pages,
      onSelectLayer: selectLayer,
      onBeforeMutate: () => settleEditsBeforeLayerMutation(action)
    });
  }

  // Leaving the volume or switching to a scroll mode ends the session
  // (saving whatever is pending).
  $effect(() => {
    const uuid = volumeUuid;
    const continuous = $settings.continuousScroll;
    const layer = activeLayerId;
    if (
      editSession &&
      (continuous || uuid !== editSession.volumeUuid || layer !== editSession.layerId)
    )
      void exitEditMode();
  });

  // Custom page intro (new page coming in)
  function pageIn(
    node: HTMLElement,
    { direction }: { direction: 'forward' | 'backward' }
  ): TransitionConfig {
    const transition = $settings.pageTransition;
    const isRTL = volumeSettings.rightToLeft;
    const visualDirection = (direction === 'forward') !== isRTL ? 'right' : 'left';

    const durations = {
      crossfade: 200,
      pageTurn: 200,
      swipe: 350,
      none: 0
    };

    // Legacy persisted values (e.g. the removed 'vertical') fall to 0.
    const duration = durations[transition] || 0;

    if (duration === 0 || $settings.disableAnimations) {
      return { duration: 0 };
    }

    return {
      duration,
      easing: (t) => t, // Linear easing for consistent speed
      css: (t) => {
        if (transition === 'crossfade') {
          return `opacity: ${t}`;
        }

        if (transition === 'pageTurn') {
          // New page wipes in on top of old page
          // Wipe direction depends on reading direction and forward/backward
          const clipPercent =
            visualDirection === 'right'
              ? 100 * (1 - t) // Right to left wipe
              : 100 * t; // Left to right wipe

          const clipPath =
            visualDirection === 'right'
              ? `polygon(${clipPercent}% 0, 100% 0, 100% 100%, ${clipPercent}% 100%)` // Right to left
              : `polygon(0 0, ${clipPercent}% 0, ${clipPercent}% 100%, 0 100%)`; // Left to right

          return `clip-path: ${clipPath};`;
        }

        if (transition === 'swipe') {
          // New page swipes in from the direction
          const fromPos = visualDirection === 'left' ? -100 : 100;
          const currentPos = fromPos * (1 - t);
          const scale = 0.8 + t * 0.2;
          return `
            transform: translateX(${currentPos}%) scale(${scale});
            opacity: ${t};
          `;
        }

        return '';
      }
    };
  }

  // Custom page outro (old page going out)
  function pageOut(
    node: HTMLElement,
    { direction }: { direction: 'forward' | 'backward' }
  ): TransitionConfig {
    const transition = $settings.pageTransition;
    const isRTL = volumeSettings.rightToLeft;
    const visualDirection = (direction === 'forward') !== isRTL ? 'right' : 'left';

    const durations = {
      crossfade: 200,
      pageTurn: 200,
      swipe: 350,
      none: 0
    };

    // Legacy persisted values (e.g. the removed 'vertical') fall to 0.
    const duration = durations[transition] || 0;

    if (duration === 0 || $settings.disableAnimations) {
      return { duration: 0 };
    }

    return {
      duration,
      easing: (t) => t, // Linear easing for consistent speed
      css: (t) => {
        if (transition === 'crossfade') {
          return `opacity: ${t}`;
        }

        if (transition === 'pageTurn') {
          // Old page stays visible underneath new page
          return `opacity: 1`;
        }

        if (transition === 'swipe') {
          // Old page swipes out to the OPPOSITE direction
          const toPos = visualDirection === 'left' ? 30 : -30;
          const currentPos = toPos * (1 - t);
          const scale = 1 - (1 - t) * 0.1;
          return `
            transform: translateX(${currentPos}%) scale(${scale});
            opacity: ${t};
          `;
        }

        return '';
      }
    };
  }

  // Ink color (#256): decide the pages around the one being read AHEAD, so a
  // page mounts with its verdict settled and is inked in its first frame
  // (MangaPage hides a page whose verdict is still pending). Both modes:
  // `index` follows continuous scroll too. Nothing at all while ink is off.
  // Only pages that are here: this must never make a streamed volume load one.
  $effect(() => {
    if ($pageInkSetting === 'off') return;
    const source = pageSource;
    const current = index;
    if (!source || pages.length === 0 || current < 0) return;
    const images: (File | undefined)[] = [];
    const last = Math.min(pages.length - 1, current + INK_PREFETCH_AHEAD);
    for (let i = Math.max(0, current - INK_PREFETCH_BEHIND); i <= last; i++) {
      images[i] = source.file(i);
    }
    prefetchPageInk(images, current);
    return cancelInkPrefetch;
  });

  // Tell the source what is on screen: that is what makes a streamed page load.
  // The strips tell it themselves, they know what is near.
  let shownIndices = $derived(visiblePageIndices.join());
  let shownBefore = 0;
  let shownDirection: 1 | -1 = 1;
  $effect(() => {
    const source = pageSource;
    if (!source || $settings.continuousScroll || !shownIndices) return;
    const visible = shownIndices.split(',').map(Number);
    if (visible[0] !== shownBefore) shownDirection = visible[0] < shownBefore ? -1 : 1;
    shownBefore = visible[0];
    source.source.setView({ visible, direction: shownDirection });
  });

  // A streamed volume without a cover gets one from its first page.
  let coverOffered: PageSourceView | null = null;
  $effect(() => {
    const source = streamSource;
    const first = source?.file(0);
    if (!first || !volumeUuid || coverOffered === source) return;
    coverOffered = source;
    void coverFromFirstPage(volumeUuid, first);
  });

  // The print effect's controls (#256): a finished ink and paper colour per
  // palette colour, set ONCE on the document while the effect is on; an inked
  // page's layers pick their colour's pair (MangaPage). Nothing while off.
  $effect(() => {
    if ($pageInkSetting === 'off') return;
    const vars = $pageInkLayers;
    const root = document.documentElement.style;
    for (const [name, value] of Object.entries(vars)) root.setProperty(name, value);
    return () => {
      for (const name of Object.keys(vars)) root.removeProperty(name);
    };
  });

  // Image cache for preloading
  let imageCache = new ImageCache();
  let cachedImageUrl1 = $state<string | null>(null);
  let cachedImageUrl2 = $state<string | null>(null);

  // Update cache when the page turns, the source changes, or a page arrives. In
  // BOTH modes: the strips' pages paint from the same shared object URLs, so a
  // page decoded here shows at once there too, and after a switch of the mode.
  $effect(() => {
    const currentIndex = index;
    const source = pageSource;
    const pgs = pages;
    // Off once this run is superseded (page turn, other volume, unmount): an
    // image that finishes loading later belongs to a page no longer shown.
    let live = true;

    if (source && pgs.length > 0 && currentIndex >= 0) {
      // Read for the dependency: any page that arrives runs this again.
      source.file(currentIndex);
      // Update cache first (non-blocking - preloads in background)
      imageCache.updateCache(source.source, currentIndex);

      // Try to get current page image synchronously (instant if already cached)
      const syncUrl1 = imageCache.getImageSync(currentIndex);
      if (syncUrl1) {
        cachedImageUrl1 = syncUrl1;
      } else {
        // Not ready yet, get it async and update when ready
        cachedImageUrl1 = null;
        imageCache.getImage(currentIndex).then((url) => {
          if (live) cachedImageUrl1 = url;
        });
      }

      // Try to get next page image if showing second page
      if (showSecondPage()) {
        const syncUrl2 = imageCache.getImageSync(currentIndex + 1);
        if (syncUrl2) {
          cachedImageUrl2 = syncUrl2;
        } else {
          cachedImageUrl2 = null;
          imageCache.getImage(currentIndex + 1).then((url) => {
            if (live) cachedImageUrl2 = url;
          });
        }
      } else {
        cachedImageUrl2 = null;
      }
    } else {
      cachedImageUrl1 = null;
      cachedImageUrl2 = null;
    }

    return () => {
      live = false;
    };
  });

  onDestroy(() => {
    imageCache.cleanup();
    if (editSession) {
      const s = editSession;
      editSession = null;
      void s.dispose();
    }
  });

  // Window size state for reactive auto-detection
  let windowWidth = $state(typeof window !== 'undefined' ? window.innerWidth : 0);
  let windowHeight = $state(typeof window !== 'undefined' ? window.innerHeight : 0);

  let effectiveScrollMode = $derived(
    $settings.scrollMode === 'auto'
      ? windowWidth > windowHeight
        ? 'horizontal'
        : 'vertical'
      : $settings.scrollMode
  );

  // Determine if we should show single page based on mode, pages, and screen
  // Force calculation to wait for all data by using a single derived with explicit dependencies
  let useSinglePage = $derived.by(() => {
    // Explicit dependency on all required reactive values
    // This ensures we don't calculate until everything is loaded
    const vol = volume;
    const pgs = measuredPages;
    const idx = index;
    const prog = $progress;

    // Wait for all data to exist
    if (!vol || !pgs || pgs.length === 0 || !prog || prog[vol.volume_uuid] === undefined) {
      return true; // Safe default while loading
    }

    const currentPage = pgs[idx];
    const nextPage = pgs[idx + 1];
    const previousPage = idx > 0 ? pgs[idx - 1] : undefined;

    // Reference window dimensions to create reactive dependency
    // This ensures the detection re-runs when window size changes
    const _width = windowWidth;
    const _height = windowHeight;

    // Use auto-detection function with width consistency checking
    return shouldShowSinglePage(
      $settings.singlePageView,
      currentPage,
      nextPage,
      previousPage,
      idx === 0, // isFirstPage
      volumeSettings.hasCover
    );
  });

  let navAmount = $derived(
    useSinglePage || (volumeSettings.hasCover && !useSinglePage && index === 0) ? 1 : 2
  );

  let showSecondPage = $derived(() => {
    if (!pages) {
      return false;
    }

    if (useSinglePage || index + 1 >= pages.length) {
      return false;
    }

    if (index === 0 && volumeSettings.hasCover) {
      return false;
    }

    return true;
  });
  let manualPage = $state(0);
  run(() => {
    manualPage = page;
  });
  let continuousVisibleCount = $state(1);
  /** The strip, at rest on `page`, shows the pages up to `last` whole. */
  let wholeInStrip = $state.raw({ page: 0, last: 0 });
  function handleVisibleCount(count: number, last: number) {
    continuousVisibleCount = count;
    wholeInStrip = { page, last };
  }
  let pageDisplay = $derived.by(() => {
    if ($settings.continuousScroll) {
      // Continuous mode: use actual visible count from the scroll reader.
      // The vertical strip names the page being read alone.
      if (
        effectiveScrollMode === 'horizontal' &&
        continuousVisibleCount > 1 &&
        page + 1 <= (pages?.length ?? 0)
      ) {
        return `${page},${page + 1} / ${pages?.length}`;
      }
      return `${page} / ${pages?.length}`;
    }
    // Paged mode: use spread detection
    return showSecondPage()
      ? `${page},${page + 1} / ${pages?.length}`
      : `${page} / ${pages?.length}`;
  });
  let charCount = $derived($settings.charCount ? getCharCount(statPages, page).charCount : 0);
  let maxCharCount = $derived(getCharCount(statPages).charCount);
  let charDisplay = $derived(`${charCount} / ${maxCharCount}`);

  /** Where the reader is, whether or not its pages have arrived. */
  let openPages = $derived(
    describeView({
      volume: volume?.volume_uuid,
      pageCharCumulative,
      page,
      continuous: !!$settings.continuousScroll,
      scrollMode: effectiveScrollMode === 'horizontal' ? 'horizontal' : 'vertical',
      showSecondPage: showSecondPage(),
      continuousRange,
      // Same condition the template uses to render the pages.
      showing: !!volumeData && $progress?.[volume?.volume_uuid || 0] !== undefined,
      viewport: { w: windowWidth, h: windowHeight }
    })
  );
  /** A page that never appeared was not read: no view, no time and no pause on it. */
  let currentView = $derived(openPages && arePagesHere(openPages) ? openPages : null);

  function arePagesHere({ first_page, last_page }: { first_page: number; last_page: number }) {
    const source = streamSource;
    if (localSource || !source) return !!localSource;
    for (let i = first_page - 1; i < last_page; i++) if (!source.file(i)) return false;
    return true;
  }

  $effect(() => {
    viewTracker.setView(pageHidden || $readingPaused ? null : currentView, Date.now());
  });

  // Re-arm the cap watch on every view, pace or cutoff change (an effect, not
  // a $derived: it sets a timer).
  $effect(() => {
    pauseWatch.update($liveView, $readingStats.pace, $readingStats.idle);
  });

  // A paused timer resumes with the next page: any new view is reading again.
  let lastViewKey = '';
  $effect(() => {
    const key = openPages ? viewKey(openPages) : '';
    if (key === lastViewKey) return;
    lastViewKey = key;
    readingPaused.set(false);
  });

  function handleVisibleRange(first: number, last: number) {
    const mode = effectiveScrollMode === 'horizontal' ? 'horizontal' : 'vertical';
    continuousRange = { scope: rangeScopeKey(volume?.volume_uuid, mode), first, last };
  }
  let totalLineCount = $derived(getCharCount(statPages).lineCount);
  run(() => {
    if (volume) {
      const { charCount, lineCount } = getCharCount(statPages, page);

      fireExstaticEvent('mokuro-reader:page.change', {
        title: volume.series_title,
        volumeName: volume.volume_title,
        currentCharCount: charCount,
        currentPage: page,
        totalPages: pages.length,
        totalCharCount: maxCharCount || 0,
        currentLineCount: lineCount,
        totalLineCount
      });
    }
  });

  // Generic notification system for setting changes
  let notificationMessage = $state<string>('');
  let notificationKey = $state<string>('');
  let notificationTimeout: number | undefined = undefined;

  // Context menu state (rendered outside the zoom wrapper for correct positioning)
  interface ContextMenuData {
    x: number;
    y: number;
    lines: string[];
    imgElement: HTMLElement | null;
    textBox?: [number, number, number, number]; // [xmin, ymin, xmax, ymax] for initial crop
    imageUrl?: string; // Captured at right-click time for reliability
    pageIndex?: number; // Which page the context menu was opened on
    blockIndex?: number; // Which block — for "Edit this text"
  }
  let showContextMenu = $state(false);
  let contextMenuData = $state<ContextMenuData | null>(null);

  function handleTextBoxContextMenu(data: ContextMenuData) {
    // Capture the image URL immediately while the DOM is in a known good state
    // This prevents issues when Yomitan or other extensions modify the DOM
    const imageUrl = pageImageUrlFrom(data.imgElement) ?? undefined;
    // Prefer pageIndex from the data (set by TextBoxes), fall back to progress store
    const pageIndex =
      data.pageIndex ??
      ($volumes[volume!.volume_uuid]?.progress
        ? ($volumes[volume!.volume_uuid].progress || 1) - 1
        : index);

    contextMenuData = {
      ...data,
      imageUrl,
      pageIndex
    };
    showContextMenu = true;
  }

  function handleContextMenuEditText() {
    if (!contextMenuData || contextMenuData.blockIndex === undefined) return;
    const pageIndex = contextMenuData.pageIndex ?? index;
    enterEditMode({ pageIndex, blockIndex: contextMenuData.blockIndex, lineIndex: 0 });
  }

  async function handleContextMenuAddToAnki(selection: string) {
    if (!contextMenuData || !volume) return;

    const volumeMetadata: VolumeMetadata = {
      seriesTitle: volume.series_title,
      volumeTitle: volume.volume_title
    };

    // Load cover image for {cover} template support
    try {
      const dbVolume = await db.volumes.get(volume.volume_uuid);
      const coverImage = await coverImageDataUrl(dbVolume?.thumbnail);
      if (coverImage) {
        volumeMetadata.coverImage = coverImage;
      }
    } catch {
      // Continue without cover image
    }

    // Use pre-captured image URL (captured at right-click time for reliability)
    const url = contextMenuData.imageUrl;

    if (!url) {
      showSnackbar('Error: Could not get page image');
      return;
    }

    const fullSentence = contextMenuData.lines.join(' ');
    const cardFront = selection || fullSentence;
    const ankiTags = $settings.ankiConnectSettings.tags || '';
    const textBox = contextMenuData.textBox;
    // Use captured page index for reliability (in case page changed between right-click and menu click)
    const pageIndex =
      contextMenuData.pageIndex ?? ($volumes[volume.volume_uuid]?.progress || 1) - 1;
    const pageNumber = pageIndex + 1;
    const currentPage = pages[pageIndex];
    const pageFilename = currentPage?.img_path;
    const cardMode = $settings.ankiConnectSettings.cardMode;

    if (cardMode === 'update') {
      // An unconfirmed URL answers nothing, which would read as "no recent card".
      const refusal = ankiUrlRefusal($settings.ankiConnectSettings.url);
      if (refusal) {
        showSnackbar(refusal);
        return;
      }

      // Update mode: fetch previous card values
      const lastCard = await getLastCardInfo();

      if (!lastCard || !lastCard.noteId) {
        showSnackbar('No recent card found to update');
        return;
      }

      const cardAge = getCardAgeInMin(lastCard.noteId);
      if (cardAge >= 5) {
        showSnackbar(`Last card is ${cardAge} minutes old (max 5 min)`);
        return;
      }

      const previousValues = extractFieldValues(lastCard);

      // Get the model config to check for quickCapture setting
      const modelConfig = getModelConfig(lastCard.modelName, 'update');
      const quickCapture = modelConfig?.quickCapture ?? false;

      if (quickCapture) {
        await sendQuickCapture(
          'update',
          url,
          cardFront,
          fullSentence,
          volumeMetadata,
          textBox,
          previousValues,
          lastCard.noteId,
          lastCard.tags,
          lastCard.modelName,
          pageFilename
        );
      } else {
        // Show modal (also shown if quickCapture but no config exists)
        openUpdateModal(
          url,
          previousValues,
          lastCard.noteId,
          lastCard.modelName,
          lastCard.tags, // existing tags from the card
          cardFront,
          fullSentence,
          ankiTags,
          volumeMetadata,
          undefined,
          textBox,
          pageNumber,
          pageFilename
        );
      }
    } else {
      // Create mode
      const { selectedModel } = $settings.ankiConnectSettings;
      const modelConfig = getModelConfig(selectedModel, 'create');
      const quickCapture = modelConfig?.quickCapture ?? false;

      if (quickCapture) {
        await sendQuickCapture(
          'create',
          url,
          cardFront,
          fullSentence,
          volumeMetadata,
          textBox,
          undefined, // previousValues (not used for create)
          undefined, // previousCardId (not used for create)
          undefined, // previousTags (not used for create)
          undefined, // modelName (not needed for create)
          pageFilename
        );
      } else {
        // Show modal (also shown if quickCapture but no config exists)
        openCreateModal(
          url,
          cardFront,
          fullSentence,
          ankiTags,
          volumeMetadata,
          undefined,
          textBox,
          pageNumber,
          pageFilename
        );
      }
    }
  }

  function showNotification(message: string, key: string) {
    notificationMessage = message;
    notificationKey = key;

    // Clear existing timeout
    if (notificationTimeout !== undefined) {
      clearTimeout(notificationTimeout);
    }

    // Hide notification after 2 seconds
    notificationTimeout = window.setTimeout(() => {
      notificationMessage = '';
      notificationKey = '';
    }, 2000);
  }

  function handleGapChange(px: number) {
    showNotification(`Page gap: ${px}px`, 'page-gap');
  }

  // Shared toggle for the Manual/Scheduled display filters (night, invert,
  // B&W). When the schedule owns the filter we only notify; otherwise flip
  // the manual boolean and announce the state we just wrote. (The old code
  // re-read $settings after updateSetting expecting a stale value — the read
  // is synchronous, so every toast announced the OPPOSITE state.)
  function toggleScheduledFilter(
    settingKey: 'nightMode' | 'invertColors' | 'grayscale',
    scheduleKey: ScheduleSettingKey,
    label: string,
    notifPrefix: string
  ) {
    if ($settings[scheduleKey].enabled) {
      showNotification(`${label} is on automatic schedule`, `${notifPrefix}-scheduled`);
    } else {
      const next = !$settings[settingKey];
      updateSetting(settingKey, next);
      showNotification(next ? `${label} On` : `${label} Off`, `${notifPrefix}-toggle`);
    }
  }

  /** Screen pixels per page pixel in paged mode, before any zoom of the user's. */
  let pagedScale = $derived(
    baseTransform(
      $settings.zoomDefault,
      pagedContentSize,
      { width: windowWidth, height: windowHeight },
      volumeSettings.rightToLeft ?? true
    ).scale
  );

  function rotateScrollMode() {
    const current = $settings.scrollMode;
    const order = ['auto', 'vertical', 'horizontal'] as const;
    const curIdx = order.indexOf(current as any);
    const next = order[(curIdx + 1) % order.length];
    updateSetting('scrollMode', next);
    const labels = {
      auto: 'Match Orientation',
      vertical: 'Vertical Scroll',
      horizontal: 'Horizontal Scroll'
    };
    showNotification(labels[next], `scrollmode-${next}`);
  }

  function rotatePageMode() {
    if (!volume) return;

    const currentMode = $settings.singlePageView;
    let nextMode: 'single' | 'dual' | 'auto';

    // Rotate through: single -> dual -> auto -> single
    if (currentMode === 'single') {
      nextMode = 'dual';
    } else if (currentMode === 'dual') {
      nextMode = 'auto';
    } else {
      nextMode = 'single';
    }

    updateSetting('singlePageView', nextMode);

    // Show notification with the new mode
    const labels = { single: 'Single Page', dual: 'Dual Page', auto: 'Auto Page' };
    showNotification(labels[nextMode], `pagemode-${nextMode}`);
  }

  function offsetSpreads() {
    // Shift spread pairing by toggling hasCover — the paged viewport and the
    // horizontal scroll reader both derive their pairing from it.
    if (volume) toggleHasCover(volume.volume_uuid);
    showNotification('Spreads Offset', 'offset-spreads');
  }

  function toggleContinuousScroll() {
    const newValue = !$settings.continuousScroll;
    updateSetting('continuousScroll', newValue);
    showNotification(
      newValue ? 'Continuous Scroll On' : 'Continuous Scroll Off',
      'continuous-scroll-toggle'
    );
  }

  function rotateContinuousZoomMode() {
    const currentMode = $settings.continuousZoomDefault;
    let nextMode: ContinuousZoomMode;

    // Rotate through: fillScreen -> fitToScreen -> original -> fillScreen
    if (currentMode === 'zoomFillScreen') {
      nextMode = 'zoomFitToScreen';
    } else if (currentMode === 'zoomFitToScreen') {
      nextMode = 'zoomOriginal';
    } else {
      nextMode = 'zoomFillScreen';
    }

    updateSetting('continuousZoomDefault', nextMode);

    const labels: Record<ContinuousZoomMode, string> = {
      zoomFillScreen: 'Fill Screen',
      zoomFitToScreen: 'Fit to Screen',
      zoomOriginal: 'Original Size'
    };
    showNotification(labels[nextMode], `zoommode-${nextMode}`);
  }

  // Callback for ContinuousReader page changes
  // The scroll readers count from the pages they show; progress counts from the primary.
  function handleContinuousPageChange(newPage: number, _shownChars: number, isComplete: boolean) {
    if (!volume) return;
    // Left past the end of a folder that was read further: no turn, so the place stays.
    if (newPage === page && place > pages.length) return;
    const { charCount } = getCharCount(statPages, newPage);
    // As in paged mode, a finished stream stays so on the page before its last.
    const isEnd = isComplete || (!!streamSource && newPage === pages.length - 1);
    const finishes = isEnd && turnFinishes();
    updateProgress(volume.volume_uuid, newPage, charCount, finishes, pages.length || undefined, {
      mayGrow
    });
    activityTracker.recordActivity();
  }

  // Callback for scroll reader completion — navigate back to series page
  function handleContinuousVolumeNav(direction: 'prev' | 'next') {
    if (!volume) return;
    if (direction === 'next') finishAtEnd();
    nav.toSeries(volume.series_uuid);
  }

  function rotateZoomMode() {
    // Continuous mode has its own zoom settings
    if ($settings.continuousScroll) {
      rotateContinuousZoomMode();
      return;
    }

    const currentMode = $settings.zoomDefault;
    let nextMode: typeof currentMode;

    // Rotate: fitToScreen -> fitToWidth -> fillScreen -> original -> keepZoom -> fitToScreen
    if (currentMode === 'zoomFitToScreen') {
      nextMode = 'zoomFitToWidth';
    } else if (currentMode === 'zoomFitToWidth') {
      nextMode = 'zoomFillScreen';
    } else if (currentMode === 'zoomFillScreen') {
      nextMode = 'zoomOriginal';
    } else if (currentMode === 'zoomOriginal') {
      nextMode = 'keepZoom';
    } else {
      nextMode = 'zoomFitToScreen';
    }

    updateSetting('zoomDefault', nextMode);

    // Show notification with the new mode
    const labels = {
      zoomFitToScreen: 'Fit to Screen',
      zoomFitToWidth: 'Fit to Width',
      zoomFillScreen: 'Fill Screen',
      zoomOriginal: 'Original Size',
      keepZoom: 'Keep Zoom'
    };
    showNotification(labels[nextMode], `zoommode-${nextMode}`);
  }
</script>

<svelte:window
  onresize={() => {
    windowWidth = window.innerWidth;
    windowHeight = window.innerHeight;
    // The paged viewport re-applies its base on resize internally.
  }}
  onkeydown={handleShortcuts}
  onscroll={() => {
    // Detect and fix scroll position drift caused by scrolling in overlays
    // (e.g., settings menu) that affects the underlying document
    if (window.scrollX !== 0 || window.scrollY !== 0) {
      resetScrollPosition();
    }
  }}
/>
<svelte:head>
  <title>{volume?.volume_title || 'Volume'}</title>
</svelte:head>
{#if volume && pages && pages.length > 0 && volumeData && $progress?.[volume.volume_uuid] !== undefined}
  <QuickActions
    {left}
    {right}
    src1={pageSource?.file(index)}
    src2={!useSinglePage ? pageSource?.file(index + 1) : undefined}
    volumeUuid={volume.volume_uuid}
    page1={pageAt(index)}
    page2={!useSinglePage ? pageAt(index + 1) : undefined}
    page1Number={index + 1}
    page2Number={!useSinglePage ? index + 2 : undefined}
    visible={overlaysVisible}
    onEdit={toggleEditMode}
    editEnabled={!$settings.continuousScroll && !editingBlocked && !layerLoading && !notInstalled}
    editBlockedReason={notInstalled
      ? EDIT_NEEDS_DOWNLOAD
      : editingBlocked
        ? 'The original layer is read-only'
        : undefined}
    editing={!!editSession}
    {layers}
    currentLayer={activeLayerId}
    primaryLayerName={primaryName}
    showPrimaryLayer={hasPrimaryOcr}
    canPublishLayers={canPublishCuratedVolume($activeProviderStatus, volume)}
    layerStatus={$activeProviderStatus}
    onSelectLayer={selectLayer}
    onLayerAction={runLayerActionFromReader}
    bind:layersOpen={layerPickerOpen}
  />
  <SettingsButton visible={overlaysVisible} />
  {#if editSession}
    <EditToolbar
      session={editSession}
      pageIndex={editActivePage}
      hasOriginal={editHasOriginal}
      onExit={exitEditMode}
      onRevert={revertCurrentPage}
      {layers}
      currentLayer={activeLayerId}
      {primaryName}
      onSelectLayer={selectLayer}
      dock={$miscSettings.editToolbarDock}
      onDockChange={(d) => updateMiscSetting('editToolbarDock', d)}
    />
  {/if}
  <LayerNameModal />
  <RereadPromptModal
    bind:open={rereadPromptOpen}
    seriesTitle={volume.series_title}
    seriesKey={normalizeSeriesKey(volume.series_title)}
    seriesVolumes={localSeriesVolumes}
    displayTitle={rereadDisplayTitle || volume.series_title}
  />
  <TextBoxPicker />
  {#if overlaysVisible}
    <Popover
      placement="bottom"
      trigger="click"
      triggeredBy="#page-num"
      class="z-20 w-full max-w-xs"
    >
      <div class="flex flex-col gap-3">
        <div class="z-10 flex flex-row items-center gap-5">
          <button onclick={() => changePage(volumeSettings.rightToLeft ? pages.length : 1, true)}>
            <BackwardStepSolid class="hover:text-primary-600" size="sm" />
          </button>
          <button onclick={(e) => left(e, true)}>
            <CaretLeftSolid class="hover:text-primary-600" size="sm" />
          </button>
          <Input
            type="number"
            size="sm"
            bind:value={manualPage}
            onclick={onInputClick}
            onchange={onManualPageChange}
            onkeydown={(e) => {
              if (e.key === 'Enter') {
                onManualPageChange();
                if (e.currentTarget && 'blur' in e.currentTarget) {
                  (e.currentTarget as HTMLElement).blur();
                }
              }
            }}
            onblur={onManualPageChange}
          />
          <button onclick={(e) => right(e, true)}>
            <CaretRightSolid class="hover:text-primary-600" size="sm" />
          </button>
          <button onclick={() => changePage(volumeSettings.rightToLeft ? 1 : pages.length, true)}>
            <ForwardStepSolid class="hover:text-primary-600" size="sm" />
          </button>
        </div>
        <div style:direction={volumeSettings.rightToLeft ? 'rtl' : 'ltr'}>
          <Range min={1} max={pages.length} bind:value={manualPage} onchange={onManualPageChange} />
        </div>
      </div>
    </Popover>
    <button class="reader-hud fixed top-5 left-5 z-10 opacity-80" id="page-num">
      {#key page}
        <p class="text-left" class:hidden={!$settings.charCount}>{charDisplay}</p>
        <p class="text-left" class:hidden={!$settings.pageNum}>{pageDisplay}</p>
      {/key}
    </button>
  {/if}
  {#if volume && pages?.length}
    <PositionOfferBanner
      volumeId={volume.volume_uuid}
      pageCount={streamSource ? 0 : pages.length}
      currentPage={page}
    />
    <BrowserOcrOfferModal
      {volume}
      {hasPrimaryOcr}
      {layers}
      {layersLoaded}
      currentPageIndex={index}
    />
    <BrowserOcrStatus
      volumeUuid={volume.volume_uuid}
      {visiblePageIndices}
      visible={overlaysVisible}
    />
    <LongPausePrompt onAnswer={onPauseAnswer} />
  {/if}
  {#if notificationMessage}
    {#key notificationKey}
      <div
        class="fixed top-5 left-1/2 z-30 -translate-x-1/2 rounded-lg border border-gray-600/60 bg-gray-900/90 px-4 py-2 text-white shadow-lg backdrop-blur-sm transition-opacity"
      >
        <p class="text-sm font-medium whitespace-nowrap">{notificationMessage}</p>
      </div>
    {/key}
  {/if}
  {#if $settings.continuousScroll && pageSource}
    {#if effectiveScrollMode === 'vertical'}
      <VerticalScrollReader
        --page-filter={$pageFilter}
        {pages}
        {pageAt}
        source={pageSource}
        {volume}
        {volumeSettings}
        currentPage={page}
        onPageChange={handleContinuousPageChange}
        onVisibleRangeChange={handleVisibleRange}
        onVolumeNav={handleContinuousVolumeNav}
        onVisibleCountChange={handleVisibleCount}
        onOverlayToggle={() => (overlaysVisible = !overlaysVisible)}
        onGapChange={handleGapChange}
        onContextMenu={handleTextBoxContextMenu}
      />
    {:else}
      <HorizontalScrollReader
        --page-filter={$pageFilter}
        {pages}
        {pageAt}
        source={pageSource}
        {volume}
        {volumeSettings}
        currentPage={page}
        onPageChange={handleContinuousPageChange}
        onVisibleRangeChange={handleVisibleRange}
        onVolumeNav={handleContinuousVolumeNav}
        onVisibleCountChange={handleVisibleCount}
        onOverlayToggle={() => (overlaysVisible = !overlaysVisible)}
        onGapChange={handleGapChange}
        onContextMenu={handleTextBoxContextMenu}
      />
    {/if}
  {:else}
    <!-- Page-based mode. `--page-filter` (brightness/contrast, #256) is read by
         each page's image layer only — set once here, not per page. -->
    <div class="flex" style:background-color="var(--reader-bg)" style:--page-filter={$pageFilter}>
      <PagedViewport
        contentSize={pagedContentSize}
        pageKey={page}
        rtl={volumeSettings.rightToLeft ?? true}
        onPageFlip={(side) => (side === 'left' ? left(null, true) : right(null, true))}
        onOverlayToggle={() => (overlaysVisible = !overlaysVisible)}
        onGapChange={handleGapChange}
      >
        <button
          aria-label="Previous page (left edge)"
          class="fixed -left-full z-10 h-full w-full opacity-[0.01] hover:bg-slate-400"
          style:margin-left={`${$settings.edgeButtonWidth}px`}
          onmousedown={mouseDown}
          onmouseup={left}
        ></button>
        <button
          aria-label="Next page (right edge)"
          class="fixed -right-full z-10 h-full w-full opacity-[0.01] hover:bg-slate-400"
          style:margin-right={`${$settings.edgeButtonWidth}px`}
          onmousedown={mouseDown}
          onmouseup={right}
        ></button>
        <button
          aria-label="Previous page (bottom left)"
          class="fixed top-full -left-full z-10 h-screen w-[150%] opacity-[0.01] hover:bg-slate-400"
          onmousedown={mouseDown}
          onmouseup={left}
        ></button>
        <button
          aria-label="Next page (bottom right)"
          class="fixed top-full -right-full z-10 h-screen w-[150%] opacity-[0.01] hover:bg-slate-400"
          onmousedown={mouseDown}
          onmouseup={right}
        ></button>
        <div class="grid" style:filter={$imageFilter} id="manga-panel">
          {#key page}
            <div
              class="col-start-1 row-start-1 flex flex-row"
              class:flex-row-reverse={!volumeSettings.rightToLeft}
              style:column-gap={`${$settings.pagedGap ?? 0}px`}
              in:pageIn={{ direction: pageDirection }}
              out:pageOut={{ direction: pageDirection }}
            >
              {#if pageSource}
                {#if showSecondPage()}
                  <PageSlot
                    source={pageSource}
                    scale={pagedScale}
                    rtl={volumeSettings.rightToLeft ?? true}
                    page={pageAt(index + 1)}
                    cachedUrl={cachedImageUrl2}
                    volumeUuid={volume.volume_uuid}
                    pageIndex={index + 1}
                    forceVisible={missingPagePaths.has(pages[index + 1]?.img_path)}
                    onContextMenu={handleTextBoxContextMenu}
                    {editSession}
                  />
                {/if}
                <PageSlot
                  source={pageSource}
                  scale={pagedScale}
                  rtl={volumeSettings.rightToLeft ?? true}
                  page={pageAt(index)}
                  cachedUrl={cachedImageUrl1}
                  volumeUuid={volume.volume_uuid}
                  pageIndex={index}
                  forceVisible={missingPagePaths.has(pages[index]?.img_path)}
                  onContextMenu={handleTextBoxContextMenu}
                  {editSession}
                />
              {:else}
                <div class="flex h-screen w-screen items-center justify-center">
                  <Spinner size="12" />
                </div>
              {/if}
            </div>
          {/key}
        </div>
      </PagedViewport>
    </div>

    {#if !$settings.mobile}
      <button
        aria-label="Previous page (left edge)"
        onmousedown={mouseDown}
        onmouseup={left}
        class="absolute top-0 left-0 h-full w-16 opacity-[0.01] hover:bg-slate-400"
        style:width={`${$settings.edgeButtonWidth}px`}
      ></button>
      <button
        aria-label="Next page (right edge)"
        onmousedown={mouseDown}
        onmouseup={right}
        class="absolute top-0 right-0 h-full w-16 opacity-[0.01] hover:bg-slate-400"
        style:width={`${$settings.edgeButtonWidth}px`}
      ></button>
    {/if}
  {/if}

  {#if showContextMenu && contextMenuData}
    <TextBoxContextMenu
      x={contextMenuData.x}
      y={contextMenuData.y}
      lines={contextMenuData.lines}
      ankiEnabled={$settings.ankiConnectSettings.enabled}
      textBoxElement={contextMenuData.imgElement}
      onCopy={() => {}}
      onCopyRaw={() => {}}
      onAddToAnki={handleContextMenuAddToAnki}
      onClose={() => (showContextMenu = false)}
      onEditText={!$settings.continuousScroll &&
      !notInstalled &&
      contextMenuData.blockIndex !== undefined
        ? handleContextMenuEditText
        : undefined}
    />
  {/if}
{:else if volume === null}
  <!-- Still loading from IndexedDB -->
  <div class="fixed top-1/2 left-1/2 z-50">
    <Spinner />
  </div>
{:else if opened && (!volume || streamOf(volume))}
  <div class="flex h-screen w-screen flex-col items-center justify-center gap-4">
    {#if streamSource && pages.length === 0}
      <!-- A folder whose upload has only begun. Its pages show as they come. -->
      <p class="text-lg text-gray-400">This volume has no pages yet</p>
      <p class="text-sm text-gray-500">It may still be uploading.</p>
      <button
        class="rounded bg-primary-600 px-4 py-2 text-white hover:bg-primary-700"
        onclick={() => navigateBack()}
      >
        Go Back
      </button>
    {:else}
      <Spinner size="12" />
    {/if}
  </div>
{:else if volume && needsDownload(volume)}
  <!-- The row is real (its history is why it is kept) but its pages are not on
       this device. Reachable by opening an old link or a bookmark; the catalog
       offers a download instead of opening it. -->
  <VolumeNotHere {volume} />
{:else}
  <!-- Volume not found or no data -->
  <div class="flex h-screen w-screen flex-col items-center justify-center gap-4">
    <p class="text-lg text-gray-400">Volume not found</p>
    <button
      class="rounded bg-primary-600 px-4 py-2 text-white hover:bg-primary-700"
      onclick={() => navigateBack()}
    >
      Go Back
    </button>
  </div>
{/if}
