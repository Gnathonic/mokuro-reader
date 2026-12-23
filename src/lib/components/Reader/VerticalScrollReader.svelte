<script lang="ts">
  import type { Page, VolumeMetadata } from '#lib/types/index.js';
  import type { VolumeSettings } from '#lib/settings/volume-data.js';
  import { settings, imageFilter, updateSetting } from '#lib/settings/index.js';
  import { getCharCount } from '#lib/util/count-chars.js';
  import { activityTracker } from '#lib/util/activity-tracker.js';
  import PageSlot from './PageSlot.svelte';
  import type { PageSourceView, StripPlace } from './page-source-view.svelte';
  import { ScrollAnimator } from '#lib/reader/scroll-animator.js';
  import { ContinuousZoomController, type SettleReason } from '#lib/reader/zoom-controller.js';
  import { applyVerticalZoomLayout } from '#lib/reader/zoom-layout.js';
  import { closestPageToCenter, visiblePageRange, wholePages } from '#lib/reader/page-detection.js';
  import {
    GAP_WHEEL_STEP_SIZE,
    MAX_PAGE_GAP,
    WheelAccumulator,
    WheelStreamClassifier,
    gapWheelSteps,
    normalizeWheelDelta,
    wheelIntentIsGapAdjust,
    wheelIntentIsZoom
  } from '#lib/reader/zoom-math.js';
  import { gestureTargetRole, keyboardShouldIgnore } from '#lib/reader/input/gesture-target.js';
  import { volumeEdgeNav } from '#lib/reader/page-nav.js';
  import {
    alignDelta,
    pageKeyStep,
    stripPageKeyTarget,
    type AxisSpan
  } from '#lib/reader/page-key-step.js';
  import { PointerGestureTracker, zoomGestureConfig } from '#lib/reader/input/pointer-tracker.js';
  import { TapDiscriminator } from '#lib/reader/input/tap.js';
  import type { MotionGate } from '#lib/reader/input/motion-gate.js';
  import { DeferredPlacement } from '#lib/reader/input/deferred-placement.js';
  import {
    PageDemand,
    PageWindow,
    keepInPlace,
    seedPageWindow,
    type Offset
  } from '#lib/reader/page-window.js';
  import { flushSync, onMount, onDestroy, tick } from 'svelte';

  interface Props {
    pages: Page[];
    pageAt?: (index: number) => Page;
    source: PageSourceView;
    volume: VolumeMetadata;
    volumeSettings: VolumeSettings;
    currentPage: number;
    onPageChange: (newPage: number, charCount: number, isComplete: boolean) => void;
    onVolumeNav: (direction: 'prev' | 'next') => void;
    onOverlayToggle?: () => void;
    /** The gap-adjust wheel chord changed the divider gap to this value (px). */
    onGapChange?: (px: number) => void;
    /** How many pages are wholly on screen, and the last of them (1-based, 0 = none). */
    onVisibleCountChange?: (count: number, last: number) => void;
    onContextMenu?: (data: any) => void;
    /** Pages with any part on screen, 1-based inclusive (reading history). */
    onVisibleRangeChange?: (first: number, last: number) => void;
  }

  let {
    pages,
    pageAt,
    source,
    volume,
    volumeSettings,
    currentPage,
    onPageChange,
    onVolumeNav,
    onOverlayToggle,
    onGapChange,
    onVisibleCountChange,
    onContextMenu,
    onVisibleRangeChange
  }: Props = $props();

  let outerDiv: HTMLDivElement | undefined = $state();
  let scrollContainer: HTMLDivElement | undefined = $state();
  let scroller: ScrollAnimator | null = null;
  let viewportWidth = $state(typeof window !== 'undefined' ? window.innerWidth : 1024);
  let viewportHeight = $state(typeof window !== 'undefined' ? window.innerHeight : 768);
  let missingPagePaths = $derived(new Set(volume?.missing_page_paths || []));

  // Only pages near the viewport mount their image and OCR text; every page
  // keeps its sized wrapper (see page-window.ts). Seeded around the opening
  // page so it renders before the observer's first report.
  // svelte-ignore state_referenced_locally
  let nearPages = $state.raw<ReadonlySet<number>>(seedPageWindow(currentPage - 1, pages.length));
  // svelte-ignore state_referenced_locally
  const pageWindow = new PageWindow(
    { axis: 'y', onChange: (near) => (nearPages = near) },
    nearPages
  );
  // (Re)observe once the wrappers are bound — again if the page count
  // changes, or a new page would never mount its content. The count, not the
  // array: an OCR layer swap hands in new pages of the same length.
  let pageCount = $derived(pages.length);
  $effect(() => {
    const count = pageCount;
    let live = true;
    tick().then(() => {
      if (live && scrollContainer) pageWindow.attach(scrollContainer, pageElements.slice(0, count));
    });
    return () => {
      live = false;
    };
  });
  let zoomMode = $derived($settings.continuousZoomDefault);

  // Base scale for each page based on zoom mode
  function pageStyle(page: Page): { width: string; maxWidth: string; height: string } {
    if (zoomMode === 'zoomOriginal') {
      return {
        width: `${page.img_width}px`,
        maxWidth: `${page.img_width}px`,
        height: `${page.img_height}px`
      };
    }
    if (zoomMode === 'zoomFitToScreen') {
      // Scale so the entire page fits in the viewport
      const scaleW = viewportWidth / page.img_width;
      const scaleH = viewportHeight / page.img_height;
      const scale = Math.min(scaleW, scaleH);
      return {
        width: `${page.img_width * scale}px`,
        maxWidth: `${page.img_width * scale}px`,
        height: `${page.img_height * scale}px`
      };
    }
    // zoomFillScreen (default; legacy persisted zoomFitToWidth lands here).
    // The strip axis always overflows in continuous mode, so filling the
    // screen means filling the CROSS axis — the width here. In horizontal
    // mode the same setting fills the height, which is what makes it safe
    // under "match orientation" rotation (fit-to-width was not).
    return {
      width: '100%',
      maxWidth: '',
      height: 'auto'
    };
  }

  // ============================================================
  // Zoom — transform scale + measurement-based scroll correction
  // ============================================================

  let zoomWrapperEl: HTMLDivElement | undefined = $state();
  let zoomSpacerEl: HTMLDivElement | undefined = $state();
  let isZoomed = $state(false);

  /**
   * Widest page's scaled layout width at the current zoom mode — the zoomed
   * wrapper pins to this (not the viewport width) so empty side margins
   * never become pannable scroll range.
   */
  function maxContentWidth(): number {
    let max = 0;
    for (const page of pages) {
      let width: number;
      if (zoomMode === 'zoomOriginal') {
        width = page.img_width;
      } else if (zoomMode === 'zoomFitToScreen') {
        const scale = Math.min(viewportWidth / page.img_width, viewportHeight / page.img_height);
        width = page.img_width * scale;
      } else {
        width = viewportWidth; // zoomFillScreen — fills the cross axis
      }
      if (width > max) max = width;
    }
    return max || viewportWidth;
  }

  // Reader-specific zoomed layout — shared with the e2e suite, see zoom-layout.ts
  function applyZoomLayout(zoom: number) {
    if (!zoomWrapperEl || !zoomSpacerEl) return;
    applyVerticalZoomLayout(
      { wrapper: zoomWrapperEl, spacer: zoomSpacerEl },
      { width: viewportWidth, height: viewportHeight },
      maxContentWidth(),
      zoom
    );
  }

  function handleZoomSettled(zoom: number, reason: SettleReason) {
    if (zoom <= 1 && scrollContainer) {
      // Reset the cross axis only when no scroll range legitimately remains
      // at 1× (zoomOriginal pages wider than the viewport keep theirs).
      if (scrollContainer.scrollWidth <= scrollContainer.clientWidth + 1) {
        scrollContainer.scrollLeft = 0;
      }
    }
    // 'nav' settles are superseded by the navigation that caused them, and
    // 'reset' settles have stale scroll geometry the caller re-anchors next.
    if (reason === 'gesture' || reason === 'interrupt') reportProgress();
  }

  const zoomController = new ContinuousZoomController({
    getScrollContainer: () => scrollContainer,
    getPageElements: () => pageElements,
    getViewport: () => ({ width: viewportWidth, height: viewportHeight }),
    applyZoomLayout,
    onZoomedChange: (zoomed) => {
      isZoomed = zoomed;
    },
    onSettled: handleZoomSettled
  });

  /** The opening placement, one frame after mount (see onMount). */
  const opening = new DeferredPlacement();

  /**
   * Interrupt choke points — see MotionGate for the contract. Notable here:
   * beforeNav resyncs the scroller because its state only updates via async
   * scroll events; without sync() the next scrollBy would animate from a
   * stale position and undo the zoom's final correction. Every intent first
   * runs a still-pending opening placement, so input that beats the strip's
   * first frame acts on the placed view instead of being undone by it.
   */
  const motion: MotionGate = {
    beforeZoom() {
      opening.flush();
      scroller?.stop();
      tracker.cancelPan();
    },
    beforeManualPan() {
      opening.flush();
      if (zoomController.isActive) zoomController.finishNow();
      scroller?.stop();
    },
    beforeAnimatedScroll() {
      opening.flush();
      if (zoomController.isActive) zoomController.finishNow();
    },
    beforeNav() {
      opening.flush();
      if (!zoomController.isActive) return;
      zoomController.finishNow('nav');
      scroller?.sync();
    }
  };

  // When the zoom mode (Z key) or a layout-affecting setting changes, reset
  // any user zoom (its measured spacer/transform are stale against the new
  // layout) and stay on the current page. Use lastReportedPage (set by
  // scroll progress tracking) since detectCurrentPage() would see the
  // already-shifted layout.
  let prevLayoutKey = `${$settings.continuousZoomDefault}|${$settings.pageDividers}|${$settings.scrollGap}`;
  $effect(() => {
    const layoutKey = `${zoomMode}|${$settings.pageDividers}|${$settings.scrollGap}`;
    if (layoutKey === prevLayoutKey) return;
    prevLayoutKey = layoutKey;

    const pageIdx = lastReportedPage - 1;
    zoomController.reset();
    tick().then(() => reanchorToPage(pageIdx));
  });

  // ============================================================
  // Progress tracking
  // ============================================================

  // Seeded once from the page the reader opened on; updated by the tracker below.
  // svelte-ignore state_referenced_locally
  let lastReportedPage = currentPage;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Scrolled a moment ago: where the reader is has not been reported yet. */
  let settling = false;
  /** Where {@link place} scrolled the strip to: the event of that is no reading. */
  let keptAt: { x: number; y: number } | null = null;
  /** How far off the page is that {@link place} keeps: less than a pixel. */
  let off: Offset = { x: 0, y: 0 };
  let pageElements: HTMLDivElement[] = [];

  /**
   * Current page = element whose visual center is closest to the viewport
   * center. Uses getBoundingClientRect (visual space) so it stays correct
   * under the zoom transform — offsetTop is unscaled layout space and
   * diverges from scroll coordinates as soon as zoom != 1.
   */
  function detectCurrentPage(): number {
    if (!scrollContainer) return 0;
    return closestPageToCenter(
      scrollContainer.getBoundingClientRect(),
      pageElements.map((el) => el?.getBoundingClientRect()),
      'y'
    );
  }

  let lastReportedRange = '';

  function reportProgress() {
    const pageIdx = detectCurrentPage();
    const pageNum = pageIdx + 1;
    if (pageNum !== lastReportedPage) {
      lastReportedPage = pageNum;
      const { charCount } = getCharCount(pages, pageNum);
      onPageChange(pageNum, charCount, pageNum >= pages.length);
    }

    reportOnScreen();
  }

  function reportOnScreen() {
    if (onVisibleCountChange && scrollContainer) {
      const { count, last } = wholePages(
        scrollContainer.getBoundingClientRect(),
        pageElements.map((el) => el?.getBoundingClientRect()),
        'y'
      );
      onVisibleCountChange(Math.max(count, 1), last);
    }

    if (onVisibleRangeChange && scrollContainer) {
      const range = visiblePageRange(
        scrollContainer.getBoundingClientRect(),
        pageElements.map((el) => el?.getBoundingClientRect()),
        'y'
      );
      const key = range ? range.join('-') : '';
      if (range && key !== lastReportedRange) {
        lastReportedRange = key;
        onVisibleRangeChange(range[0], range[1]);
      }
    }
  }

  function handleScroll() {
    if (!scrollContainer) return;
    const { scrollLeft: x, scrollTop: y } = scrollContainer;
    const kept = keptAt?.x === x && keptAt.y === y;
    keptAt = null;
    if (kept) return;
    off = { x: 0, y: 0 };
    scroller?.onScroll();
    activityTracker.recordActivity();

    if (settleTimer) clearTimeout(settleTimer);
    settling = true;
    settleTimer = setTimeout(() => {
      settling = false;
      // Mid-zoom layout is in flux; the zoom settle hook reports instead.
      if (zoomController.isActive) return;
      reportProgress();
    }, 150);
  }

  // ============================================================
  // Pages of a streamed volume
  // ============================================================

  /** An animation is scrolling the strip. */
  function isGliding(): boolean {
    if (!scrollContainer || !scroller) return false;
    const rest = scroller.restingTarget();
    return rest.x !== scrollContainer.scrollLeft || rest.y !== scrollContainer.scrollTop;
  }

  /**
   * A page's size can arrive after the page was laid out with a likely one: the
   * page being read stays where it is, and no page is turned by it. Only while
   * the strip rests: motions compute positions ahead, in the layout they began in.
   */
  const place: StripPlace = {
    isMoving() {
      if (!scrollContainer || !scroller) return false;
      if (opening.pending || settling || zoomController.isActive || tracker.pointerCount > 0) {
        return true;
      }
      return isGliding();
    },
    keep(change) {
      if (!scrollContainer) return change();
      const { scrollLeft, scrollTop } = scrollContainer;
      const read = lastReportedPage;
      off = keepInPlace(
        scrollContainer,
        pageElements[lastReportedPage - 1],
        'left',
        () => {
          change();
          flushSync();
          if (isZoomed) applyZoomLayout(zoomController.currentZoom);
        },
        off
      );
      if (lastReportedPage !== read) {
        // The change itself moved the reader on: the page read elsewhere is here now.
        reanchorToPage(lastReportedPage - 1);
        off = { x: 0, y: 0 };
      }
      scroller?.sync();
      const { scrollLeft: x, scrollTop: y } = scrollContainer;
      if (x !== scrollLeft || y !== scrollTop) keptAt = { x, y };
      reportOnScreen();
    }
  };
  $effect(() => {
    const view = source;
    view.setPlace(place);
    return () => view.setPlace(null);
  });

  // External page change
  $effect(() => {
    if (currentPage !== lastReportedPage && scrollContainer) {
      lastReportedPage = currentPage;
      scrollToPageVertical(currentPage - 1);
    }
  });

  // What is near is what the source loads. After the effect above: its jump has begun.
  const demand = new PageDemand({ near: () => nearPages, heading: headingFor, isGliding });
  $effect(() => {
    void currentPage;
    void nearPages;
    if (source.streamed) demand.ask(source.source);
  });

  /** The page read, or while the strip scrolls the one it will show. */
  function headingFor(): number {
    if (!scrollContainer || !scroller || !(settling || isGliding())) return currentPage - 1;
    const box = scrollContainer.getBoundingClientRect();
    const shift = scroller.restingTarget().y - scrollContainer.scrollTop;
    return closestPageToCenter(
      new DOMRect(box.x, box.y + shift, box.width, box.height),
      pageElements.map((el) => el?.getBoundingClientRect()),
      'y'
    );
  }

  // ============================================================
  // Keyboard
  // ============================================================

  /**
   * Check if a page fits vertically in the viewport at the current zoom.
   * Visual rect height is transform-aware for any zoom value.
   */
  function pageFitsVertically(pageIdx: number): boolean {
    const el = pageElements[pageIdx];
    if (!el) return false;
    return el.getBoundingClientRect().height <= viewportHeight * 1.05;
  }

  /** Instant re-anchor after a layout reset (zoom-mode change, resize). */
  function reanchorToPage(pageIdx: number) {
    const el = pageElements[pageIdx];
    if (el)
      el.scrollIntoView({
        behavior: 'instant',
        block: pageFitsVertically(pageIdx) ? 'center' : 'start'
      });
  }

  function scrollToPageVertical(pageIdx: number) {
    if (!scroller) return;

    if (volumeEdgeNav(pageIdx, pages, onPageChange, onVolumeNav)) return;

    motion.beforeNav?.();
    const el = pageElements[pageIdx];
    if (!el) return;

    scroller.scrollToElement(el, 'center', pageFitsVertically(pageIdx) ? 'center' : 'start');
  }

  /**
   * Page Down / Space / Page Up with "scroll tall pages before turning" on
   * (#283). Measured at the scroll's resting target, so a held key chains.
   * The key acts on the first page with content hidden in its direction
   * (`stripPageKeyTarget` — never the page nearest the centre, which beside a
   * short page is the wrong one): while that page covers the view it scrolls
   * a screenful (minus an overlap), never past a page start below the view
   * top; otherwise the key turns onto it as before — and a backward turn onto
   * a page taller than the screen shows its LAST screenful, so repeated
   * Page Up walks back up through it.
   */
  function pageKey(direction: 'forward' | 'backward') {
    if (!scroller || !scrollContainer) return;
    motion.beforeNav?.();
    const rest = scroller.restingTarget();
    const maxY = Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight);
    const restY = Math.min(maxY, Math.max(0, rest.y));
    // Page rects are measured at the LIVE scroll position; shift the view to
    // where the scroll is heading instead of re-measuring mid-glide.
    const box = scrollContainer.getBoundingClientRect();
    const shift = restY - scrollContainer.scrollTop;
    const view: AxisSpan = { start: box.top + shift, end: box.top + shift + box.height };
    const spans = pageElements.map((el) => {
      const r = el?.getBoundingClientRect();
      return r ? { start: r.top, end: r.bottom } : undefined;
    });
    const delta = direction === 'forward' ? 1 : -1;
    const fits = pageElements.map((_, i) => pageFitsVertically(i));
    const target = stripPageKeyTarget(direction, view, spans, (i) => fits[i]);

    // Nothing hidden that way: the strip's end — turn past it (volume edge).
    // No page measured yet (not mounted): nothing to act on.
    if (!target) {
      if (spans.some(Boolean)) scrollToPageVertical(direction === 'forward' ? pages.length : -1);
      return;
    }

    let turnTo = target.index;
    if (target.within) {
      const step = pageKeyStep({
        direction,
        view,
        current: spans[target.index]!,
        pages: spans.filter((p): p is AxisSpan => !!p),
        enabled: true
      });
      if (step.kind === 'scroll') {
        const y = Math.min(maxY, Math.max(0, restY + step.by));
        // At the strip's end nothing is left to scroll — turn past the page.
        if (Math.abs(y - restY) >= 1) {
          scroller.scrollBy(0, y - rest.y);
          return;
        }
      }
      turnTo = target.index + delta;
    }

    const turnSpan = spans[turnTo];
    if (direction === 'forward' || !turnSpan || fits[turnTo]) {
      scrollToPageVertical(turnTo);
      return;
    }
    // Backward onto a tall page: its last screenful.
    const y = Math.min(maxY, Math.max(0, restY + alignDelta(view, turnSpan, 'end')));
    scroller.scrollBy(0, y - rest.y);
  }

  function handleKeydown(e: KeyboardEvent) {
    if (keyboardShouldIgnore(e.target)) return;
    if (!scrollContainer) return;
    // Several keys below MEASURE the strip (detectCurrentPage) before any
    // MotionGate intent runs: place the opening view first, or a key pressed
    // before the strip's first frame turns from the unplaced top instead.
    opening.flush();

    // In fit-to-screen, pages fit viewport — arrows page.
    // In fit-to-width/original, pages can be taller — arrows pan.
    const shouldPanVertically = zoomMode !== 'zoomFitToScreen';

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        if (shouldPanVertically) {
          motion.beforeNav?.();
          scroller?.scrollBy(0, viewportHeight * 0.5);
        } else {
          scrollToPageVertical(detectCurrentPage() + 1);
        }
        break;
      case 'ArrowUp':
        e.preventDefault();
        if (shouldPanVertically) {
          motion.beforeNav?.();
          scroller?.scrollBy(0, -viewportHeight * 0.5);
        } else {
          scrollToPageVertical(detectCurrentPage() - 1);
        }
        break;
      case 'ArrowLeft':
        e.preventDefault();
        motion.beforeNav?.();
        scroller?.scrollBy(-viewportWidth * 0.5, 0);
        break;
      case 'ArrowRight':
        e.preventDefault();
        motion.beforeNav?.();
        scroller?.scrollBy(viewportWidth * 0.5, 0);
        break;
      case 'PageDown':
      case ' ':
        e.preventDefault();
        if ($settings.pageKeysScrollFirst) pageKey('forward');
        else scrollToPageVertical(detectCurrentPage() + 1);
        break;
      case 'PageUp':
        e.preventDefault();
        if ($settings.pageKeysScrollFirst) pageKey('backward');
        else scrollToPageVertical(detectCurrentPage() - 1);
        break;
      case 'Home':
        e.preventDefault();
        scrollToPageVertical(0);
        break;
      case 'End':
        e.preventDefault();
        scrollToPageVertical(pages.length - 1);
        break;
    }
  }

  // ============================================================
  // Wheel — scroll or zoom
  // ============================================================

  const gapAccumulator = new WheelAccumulator(GAP_WHEEL_STEP_SIZE);

  /**
   * Trackpad vs notched wheel, per stream (#259). Classified once per event
   * and shared by the intent check and the zoom itself: the classifier is
   * stateful, so asking it twice would double-count the stream.
   */
  const wheelStream = new WheelStreamClassifier();

  // The chord drives the continuous-mode dividers: gap > 0 means dividers on,
  // reaching 0 turns them off (the M toggle keeps working independently).
  function adjustGap(delta: number) {
    if (delta === 0) return;
    const next = Math.max(0, Math.min(MAX_PAGE_GAP, $settings.scrollGap + delta));
    updateSetting('scrollGap', next);
    const dividers = next > 0;
    if ($settings.pageDividers !== dividers) updateSetting('pageDividers', dividers);
    onGapChange?.(next);
  }

  function handleWheel(e: WheelEvent) {
    if (!scrollContainer) return;
    const fine = wheelStream.classify(e);
    if (wheelIntentIsGapAdjust(e)) {
      e.preventDefault();
      adjustGap(gapWheelSteps(e, gapAccumulator));
      return;
    }
    const modifier = e.ctrlKey || e.metaKey;

    if (wheelIntentIsZoom(modifier, $settings.swapWheelBehavior, fine)) {
      e.preventDefault();
      motion.beforeZoom();
      zoomController.wheelZoom(e, fine);
      return;
    }

    if (modifier) {
      // Swap mode: modifier+wheel is the scroll intent. Scroll manually —
      // letting it fall through would trigger browser page zoom instead.
      e.preventDefault();
      motion.beforeAnimatedScroll();
      scrollContainer.scrollTop += normalizeWheelDelta(e.deltaY, e.deltaMode);
      return;
    }

    // Bare wheel scrolls natively; don't let it fight an active zoom.
    motion.beforeAnimatedScroll();
  }

  // ============================================================
  // Click-drag panning — classification lives in PointerGestureTracker
  // (src/lib/reader/input/pointer-tracker.ts); this config holds only the
  // scroll surface's policy:
  //
  // - capture 'immediate': the whole surface is one big drag target, so
  //   capture on press (the old behavior) — clicks still fire normally
  // - a press on a text box never pans, for ANY pointer type: drag there is
  //   text selection (Yomitan/Migaku scanning)
  // - pan writes absolute scroll positions from press-time baselines
  //   (totals), with horizontal gated on actual overflow
  // - no pinch-survivor pan: an absolute-baseline pan starting mid-settle
  //   would fight the post-pinch snap animation
  // ============================================================

  let dragScrollLeft = 0;
  let dragScrollTop = 0;

  const tracker = new PointerGestureTracker({
    getElement: () => outerDiv,
    capturePolicy: 'immediate',
    suppressPan: (e) => {
      const role = gestureTargetRole(e.target);
      if (role === 'textbox') taps.noteTextBoxInteraction();
      // Panning captures the pointer on press: a button would lose its click.
      return role === 'textbox' || role === 'interactive';
    },
    onPress: () => {
      motion.beforeManualPan();
      dragScrollLeft = scrollContainer?.scrollLeft ?? 0;
      dragScrollTop = scrollContainer?.scrollTop ?? 0;
    },
    onPanMove: (_p, d) => {
      if (!scrollContainer) return;
      scrollContainer.scrollTop = dragScrollTop - d.totalDy;
      if (isZoomed || scrollContainer.scrollWidth > scrollContainer.clientWidth + 1) {
        scrollContainer.scrollLeft = dragScrollLeft - d.totalDx;
      }
    },
    ...zoomGestureConfig({
      beforeZoom: () => motion.beforeZoom(),
      controller: zoomController,
      getViewport: () => ({ width: viewportWidth, height: viewportHeight })
    })
  });

  // ============================================================
  // Overlay toggle + double-tap zoom
  // ============================================================

  const taps = new TapDiscriminator({
    onTap: () => onOverlayToggle?.(),
    onDoubleTap: (x, y) => {
      motion.beforeZoom();
      zoomController.toggleZoom(x, y);
    }
  });

  function handleClick(e: MouseEvent) {
    if (gestureTargetRole(e.target) !== 'page') return;
    if (tracker.wasDrag) return;
    taps.tap(e.clientX, e.clientY);
  }

  // ============================================================
  // Resize
  // ============================================================

  function handleResize() {
    const pageIdx = lastReportedPage - 1;
    zoomController.reset();
    viewportWidth = window.innerWidth;
    viewportHeight = window.innerHeight;
    tick().then(() => reanchorToPage(pageIdx));
  }

  onMount(() => {
    if (scrollContainer) {
      scroller = new ScrollAnimator(scrollContainer);
    }
    outerDiv?.addEventListener('wheel', handleWheel, { passive: false });
    tracker.attach();
    opening.schedule(() => {
      const el = pageElements[currentPage - 1];
      if (el) el.scrollIntoView({ behavior: 'instant', block: 'start' });
      // Adopt the placed position now: its scroll event arrives a frame
      // later, and input flushing this placement scrolls on at once.
      scroller?.sync();
    });
  });

  onDestroy(() => {
    opening.cancel();
    scroller?.destroy();
    zoomController.destroy();
    pageWindow.detach();
    demand.stop();
    outerDiv?.removeEventListener('wheel', handleWheel);
    tracker.detach();
    taps.cancel();
    if (settleTimer) clearTimeout(settleTimer);
  });
</script>

<svelte:window onkeydown={handleKeydown} onresize={handleResize} />

<div
  bind:this={outerDiv}
  class="fixed inset-0"
  style:background-color="var(--reader-bg)"
  style:touch-action="none"
  onclick={handleClick}
  role="none"
>
  <div
    bind:this={scrollContainer}
    class="scrollbar-hide h-full w-full"
    style:overflow-y="auto"
    style:overflow-x="auto"
    style:overscroll-behavior="none"
    style:overflow-anchor="none"
    onscroll={handleScroll}
  >
    <div bind:this={zoomSpacerEl} style:filter={$imageFilter}>
      <!-- transform-origin is set by applyVerticalZoomLayout -->
      <div bind:this={zoomWrapperEl}>
        <!-- Centering spacer -->
        <div style:height="50vh"></div>
        {#each pages as page, i (i)}
          {@const ps = pageStyle(page)}
          {@const displayWidth = ps.height === 'auto' ? viewportWidth : parseFloat(ps.width)}
          {@const scale = displayWidth / page.img_width}
          <div
            bind:this={pageElements[i]}
            class="relative mx-auto overflow-hidden"
            style:width={ps.width}
            style:max-width={ps.maxWidth}
            style:aspect-ratio={ps.height === 'auto'
              ? `${page.img_width} / ${page.img_height}`
              : undefined}
            style:height={ps.height !== 'auto' ? ps.height : undefined}
            style:margin-bottom={$settings.pageDividers ? `${$settings.scrollGap - 1}px` : '-1px'}
          >
            <div
              class="origin-top-left"
              style:transform={scale !== 1 ? `scale(${scale})` : undefined}
              style:width={`${page.img_width}px`}
              style:height={`${page.img_height}px`}
            >
              {#if nearPages.has(i)}
                <PageSlot
                  {source}
                  {scale}
                  rtl={volumeSettings.rightToLeft ?? true}
                  page={pageAt?.(i) ?? page}
                  volumeUuid={volume.volume_uuid}
                  pageIndex={i}
                  forceVisible={missingPagePaths.has(page.img_path)}
                  {onContextMenu}
                />
              {/if}
            </div>
          </div>
        {/each}
        <!-- Centering spacer -->
        <div style:height="50vh"></div>
      </div>
    </div>
  </div>
</div>
