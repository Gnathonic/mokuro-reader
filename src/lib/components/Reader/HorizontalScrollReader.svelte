<script lang="ts">
  import type { Page, VolumeMetadata } from '#lib/types/index.js';
  import type { VolumeSettings } from '#lib/settings/volume-data.js';
  import { settings, imageFilter, updateSetting } from '#lib/settings/index.js';
  import { getCharCount } from '#lib/util/count-chars.js';
  import { isVolumeComplete } from '#lib/util/volume-helpers.js';
  import { activityTracker } from '#lib/util/activity-tracker.js';
  import PageSlot from './PageSlot.svelte';
  import type { PageSourceView, StripPlace } from './page-source-view.svelte';
  import { ScrollAnimator, type ScrollOptions } from '#lib/reader/scroll-animator.js';
  import { ContinuousZoomController, type SettleReason } from '#lib/reader/zoom-controller.js';
  import { applyHorizontalAlignment, applyHorizontalZoomLayout } from '#lib/reader/zoom-layout.js';
  import {
    detectHorizontalPage,
    detectPageToTheEnd,
    horizontalVisibilityRatio,
    visiblePageRange
  } from '#lib/reader/page-detection.js';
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
    PAGE_KEY_EPSILON_PX,
    pageKeyStep,
    readingSpan,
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
    onVisibleCountChange?: (count: number) => void;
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
    { axis: 'x', onChange: (near) => (nearPages = near) },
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
  let rtl = $derived(volumeSettings.rightToLeft ?? true);
  let zoomMode = $derived($settings.continuousZoomDefault);

  // Page dimensions based on zoom mode
  function pageSize(page: Page): { width: number; height: number } {
    if (zoomMode === 'zoomOriginal') {
      return { width: page.img_width, height: page.img_height };
    }
    // zoomFitToScreen, zoomFillScreen, and legacy zoomFitToWidth all fill the
    // height here: the strip axis (width) always overflows in horizontal
    // mode, so filling the screen means filling the CROSS axis. This is
    // exactly the layout legacy fit-to-width users were missing when
    // "match orientation" rotated them into horizontal mode.
    const scale = viewportHeight / page.img_height;
    return { width: page.img_width * scale, height: viewportHeight };
  }

  // ============================================================
  // Zoom — transform scale + measurement-based scroll correction
  // ============================================================

  let zoomWrapperEl: HTMLDivElement | undefined = $state();
  let zoomSpacerEl: HTMLDivElement | undefined = $state();
  let isZoomed = $state(false);

  // Reader-specific zoomed layout (transform origin per direction, spacer
  // dims, measured cross-axis alignment) — shared with the e2e suite, see
  // zoom-layout.ts
  function applyZoomLayout(zoom: number) {
    if (!zoomWrapperEl || !zoomSpacerEl || !scrollContainer) return;
    applyHorizontalZoomLayout(
      { wrapper: zoomWrapperEl, spacer: zoomSpacerEl, container: scrollContainer },
      rtl,
      zoom
    );
  }

  function applyAlignment(zoom: number) {
    if (!zoomWrapperEl || !zoomSpacerEl || !scrollContainer) return;
    applyHorizontalAlignment(
      { wrapper: zoomWrapperEl, spacer: zoomSpacerEl, container: scrollContainer },
      zoom
    );
  }

  function handleZoomSettled(zoom: number, reason: SettleReason) {
    if (zoom <= 1 && scrollContainer) {
      // Reset the cross axis only when no scroll range legitimately remains
      // at 1× (fit-to-width/original pages taller than the viewport keep it).
      if (scrollContainer.scrollHeight <= scrollContainer.clientHeight + 1) {
        scrollContainer.scrollTop = 0;
      }
    }
    // 'nav' settles are followed by the navigation's own navTarget update,
    // and 'reset' settles have stale scroll geometry the caller re-anchors
    // next — detection on either would land on a garbage page.
    if (reason === 'gesture' || reason === 'interrupt') {
      movedByHand();
      navTarget = detectCurrentPage();
      navIsKeyboard = false;
      byHand = false;
      reportProgress();
    }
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
   * stale position and undo the zoom's final correction. It also clears
   * navIsKeyboard: a nav that interrupted a zoom realigns, so the next
   * scroll event must not be misread as keyboard-driven. Every intent first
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
      navIsKeyboard = false;
    }
  };

  // When the zoom mode (Z key) or a layout-affecting setting changes, reset
  // any user zoom (its measured spacer/transform are stale against the new
  // layout) and stay on the current page.
  // The layout the reader OPENED with — the effect below compares against it.
  // svelte-ignore state_referenced_locally
  let prevLayoutKey = `${$settings.continuousZoomDefault}|${$settings.pageDividers}|${$settings.scrollGap}|${volumeSettings.rightToLeft ?? true}`;
  $effect(() => {
    const layoutKey = `${zoomMode}|${$settings.pageDividers}|${$settings.scrollGap}|${rtl}`;
    if (layoutKey === prevLayoutKey) return;
    prevLayoutKey = layoutKey;

    const pageIdx = lastReportedPage - 1;
    byHand = false;
    zoomController.reset();
    tick().then(() => {
      applyAlignment(1);
      const el = pageElements[pageIdx];
      if (el) el.scrollIntoView({ behavior: 'instant', inline: 'center' });
    });
  });

  // ============================================================
  // Progress tracking
  // ============================================================

  // Both seeded once from the page the reader opened on.
  // svelte-ignore state_referenced_locally
  let lastReportedPage = currentPage;
  // svelte-ignore state_referenced_locally
  let navTarget = $state(currentPage - 1);
  let navIsKeyboard = false; // true when navTarget was set by keyboard, not scroll
  /** A streamed volume's strip was moved by hand: where it comes to rest is what is read. */
  let byHand = false;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Scrolled a moment ago: where the reader is has not been reported yet. */
  let settling = false;
  /** Where {@link place} scrolled the strip to: the event of that is no reading. */
  let keptAt: { x: number; y: number } | null = null;
  /** How far off the page is that {@link place} keeps: less than a pixel. */
  let off: Offset = { x: 0, y: 0 };
  let pageElements: HTMLDivElement[] = [];
  let lastReportedRange = '';

  /**
   * Detect current page: the >95% visible page whose center is closest
   * to the viewport center. Falls back to any page with center in viewport.
   * Pure rect math in visual space — correct at any zoom (page-detection.ts).
   */
  function detectCurrentPage(): number {
    if (!scrollContainer) return navTarget;
    const view = scrollContainer.getBoundingClientRect();
    const rects = pageElements.map((el) => el?.getBoundingClientRect());
    if (!byHand) return detectHorizontalPage(view, rects, navTarget);
    return detectPageToTheEnd(
      view,
      rects.slice(0, pages.length),
      navTarget,
      rtl ? 'left' : 'right'
    );
  }

  /**
   * An installed volume's page is found as ever: see `detectPageToTheEnd`. A touch tells
   * of itself (`touchmove`, anywhere): the browser may scroll the strip without a pan of
   * ours, from a text box, from a button over it or once the finger has rested.
   */
  function movedByHand() {
    if (!source.streamed) return;
    byHand = true;
    navIsKeyboard = false;
  }

  function reportProgress() {
    // Use navTarget directly — it's set by detectCurrentPage (center-most visible)
    // on manual scroll settle, or by navigateToPage on keyboard nav.
    const pageNum = Math.min(navTarget + 1, pages.length);
    if (pageNum !== lastReportedPage) {
      lastReportedPage = pageNum;
      const { charCount } = getCharCount(pages, pageNum);
      // The last two pages, as a paged page turn counts it (`recordPagedPageView`).
      onPageChange(pageNum, charCount, isVolumeComplete(pageNum, pages.length));
    }

    reportOnScreen();
  }

  function reportOnScreen() {
    // Report how many pages are visible for the page counter display
    if (onVisibleCountChange && scrollContainer) {
      const containerRect = scrollContainer.getBoundingClientRect();
      let count = 0;
      for (let i = 0; i < pageElements.length; i++) {
        const el = pageElements[i];
        if (!el) continue;
        if (horizontalVisibilityRatio(el.getBoundingClientRect(), containerRect) > 0.95) count++;
      }
      onVisibleCountChange(Math.max(count, 1));
    }

    if (onVisibleRangeChange && scrollContainer) {
      const range = visiblePageRange(
        scrollContainer.getBoundingClientRect(),
        pageElements.map((el) => el?.getBoundingClientRect()),
        'x'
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
      // On settle, sync navTarget from DOM only if it wasn't set by keyboard
      if (!navIsKeyboard) {
        navTarget = detectCurrentPage();
      }
      navIsKeyboard = false;
      byHand = false;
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
   * page being read stays where it is, and no page is turned by it. When it is this
   * page's own size, and it stands where a turn puts it, it is put there again: its
   * edge alone would leave it off the middle. Only while the strip rests: motions
   * compute positions ahead, in the layout they began in.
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
      const page = pageElements[navTarget];
      const [width, height] = [page?.offsetWidth, page?.offsetHeight];
      const centred = isCentred(navTarget);
      off = keepInPlace(
        scrollContainer,
        page,
        rtl ? 'right' : 'left',
        () => {
          change();
          flushSync();
          if (isZoomed) applyZoomLayout(zoomController.currentZoom);
          else applyAlignment(1);
        },
        off
      );
      scroller?.sync();
      const resized = page?.offsetWidth !== width || page?.offsetHeight !== height;
      // Also when the change itself moved the reader on: the page read elsewhere is here now.
      if (lastReportedPage !== read || (centred && resized)) {
        navigateToPage(lastReportedPage - 1, { instant: true });
        off = { x: 0, y: 0 };
      }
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
    if (currentPage !== lastReportedPage && scroller) {
      lastReportedPage = currentPage;
      navigateToPage(currentPage - 1);
    }
  });

  // What is near is what the source loads. After the effect above: its jump has begun.
  const demand = new PageDemand({ near: () => nearPages, heading: () => navTarget, isGliding });
  $effect(() => {
    void navTarget;
    void nearPages;
    if (source.streamed) demand.ask(source.source);
  });

  // ============================================================
  // Keyboard
  // ============================================================

  /**
   * Navigate to a page. If the target is past the boundaries,
   * exit to the series page instead.
   */
  function navigateToPage(pageIdx: number, options: ScrollOptions = {}) {
    if (!scroller || !scrollContainer) return;

    if (volumeEdgeNav(pageIdx, pages, onPageChange, onVolumeNav)) return;
    motion.beforeNav?.();
    navTarget = pageIdx;
    navIsKeyboard = true;
    const el = pageElements[pageIdx];
    if (!el) return;

    // Cover page is always displayed alone
    const isCoverAlone = volumeSettings.hasCover && pageIdx === 0;

    // If a neighbor fits and it's not the cover page, center the pair
    if (!isCoverAlone) {
      const neighbor = pageIdx + 1 < pages.length ? pageIdx + 1 : pageIdx - 1;
      // Don't pair with the cover page either
      const neighborIsCover = volumeSettings.hasCover && neighbor === 0;
      const neighborEl = neighbor >= 0 && !neighborIsCover ? pageElements[neighbor] : null;

      if (neighborEl) {
        const elRect = el.getBoundingClientRect();
        const neighborRect = neighborEl.getBoundingClientRect();
        if (elRect.width + neighborRect.width <= scrollContainer.clientWidth + 2) {
          scroller.scrollToPairCenter(el, neighborEl, options);
          return;
        }
      }
    }

    scroller.scrollToElement(el, 'center', 'center', options);
  }

  /** The pages navigateToPage shows together with `pageIdx` (when they fit). */
  function spreadIndices(pageIdx: number): number[] {
    if (volumeSettings.hasCover && pageIdx === 0) return [0];
    const neighbor = pageIdx + 1 < pages.length ? pageIdx + 1 : pageIdx - 1;
    if (neighbor < 0 || (volumeSettings.hasCover && neighbor === 0)) return [pageIdx];
    return [Math.min(pageIdx, neighbor), Math.max(pageIdx, neighbor)];
  }

  /**
   * A spread on the reading axis (mirrored in RTL) and on the cross axis
   * (screen y), with whether it fits the screen's width by navigateToPage's
   * own rule (which then centres it) and whether it is taller than the screen
   * (original size, or a user zoom). Undefined when a page of it is not in
   * this volume.
   */
  function measureSpread(
    pageIdx: number
  ): { span: AxisSpan; cross: AxisSpan; fits: boolean; tall: boolean } | undefined {
    if (!scrollContainer) return undefined;
    const rects = spreadIndices(pageIdx).map((i) => pageElements[i]?.getBoundingClientRect());
    if (rects.length === 0 || rects.some((r) => !r)) return undefined;
    const left = Math.min(...rects.map((r) => r!.left));
    const right = Math.max(...rects.map((r) => r!.right));
    const top = Math.min(...rects.map((r) => r!.top));
    const bottom = Math.max(...rects.map((r) => r!.bottom));
    const width = rects.reduce((sum, r) => sum + r!.width, 0);
    return {
      span: readingSpan(left, right, rtl),
      cross: { start: top, end: bottom },
      fits: width <= scrollContainer.clientWidth + 2,
      tall: bottom - top > scrollContainer.clientHeight + PAGE_KEY_EPSILON_PX
    };
  }

  /** Does the page stand where {@link navigateToPage} puts it? */
  function isCentred(pageIdx: number): boolean {
    const spread = measureSpread(pageIdx);
    if (!spread || !scrollContainer) return false;
    const view = scrollContainer.getBoundingClientRect();
    const { left, right, top, bottom } = pageElements[pageIdx].getBoundingClientRect();
    const { span, cross } = spread.fits
      ? spread
      : { span: readingSpan(left, right, rtl), cross: { start: top, end: bottom } };
    const { start, end } = readingSpan(view.left, view.right, rtl);
    const across = span.start + span.end - start - end;
    const down = cross.start + cross.end - view.top - view.bottom;
    return Math.abs(across) < 2 && Math.abs(down) < 2;
  }

  /**
   * Page Down / Space / Page Up with "scroll tall pages before turning" on
   * (#283) — the vertical reader's rule, on both axes of the strip, in reading
   * order: down a spread taller than the screen first (original size, or a
   * user zoom), then along a spread wider than the screen a screenful at a
   * time — back at its top — and only then the usual spread step. A turn
   * onto a spread wider than the screen opens it at its reading start
   * (forward) or end (backward) instead of centring it, and onto one taller
   * than the screen at its top (forward) or bottom (backward) — the part the
   * reader continues from would be off screen. Page Up mirrors every step.
   * Measured at the scroll's resting target, so a held key chains.
   */
  function pageKey(direction: 'forward' | 'backward', current: number, turnTarget: number) {
    if (!scroller || !scrollContainer) return;
    motion.beforeNav?.();
    const forward = direction === 'forward';
    const rest = scroller.restingTarget();
    // scrollLeft runs 0 → +range in LTR, 0 → −range in RTL.
    const rangeX = Math.max(0, scrollContainer.scrollWidth - scrollContainer.clientWidth);
    const clampX = (x: number) =>
      rtl ? Math.min(0, Math.max(-rangeX, x)) : Math.min(rangeX, Math.max(0, x));
    const rangeY = Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight);
    const clampY = (y: number) => Math.min(rangeY, Math.max(0, y));
    const restX = clampX(rest.x);
    const restY = clampY(rest.y);
    // Page rects are at the LIVE scroll position; shift the view to where the
    // scroll is heading instead of re-measuring mid-glide.
    const box = scrollContainer.getBoundingClientRect();
    const left = box.left + (restX - scrollContainer.scrollLeft);
    const top = box.top + (restY - scrollContainer.scrollTop);
    const view = readingSpan(left, left + box.width, rtl);
    const viewY: AxisSpan = { start: top, end: top + box.height };
    /** Screen-x scroll target for a reading-axis move of `by` from rest. */
    const moved = (by: number) => clampX(restX + (rtl ? -by : by));
    /**
     * Scroll-y target that shows a tall spread's top (forward) or bottom
     * (backward) — where reading it continues from; a spread that fits the
     * height keeps today's y.
     */
    const crossEdge = (s: { cross: AxisSpan; tall: boolean }) =>
      s.tall ? clampY(restY + alignDelta(viewY, s.cross, forward ? 'start' : 'end')) : restY;
    const scrollTo = (x: number, y: number) => scroller!.scrollBy(x - rest.x, y - rest.y);

    const spread = measureSpread(current);
    if (spread) {
      // Down (up) the spread first…
      const down = pageKeyStep({ direction, view: viewY, current: spread.cross, enabled: true });
      if (down.kind === 'scroll') {
        const y = clampY(restY + down.by);
        if (Math.abs(y - restY) >= 1) {
          // Not a page change: keep navTarget through the scroll's settle.
          navIsKeyboard = true;
          scrollTo(restX, y);
          return;
        }
      }
      // …then along it, back at its top (bottom) for the next column.
      if (!spread.fits) {
        const step = pageKeyStep({ direction, view, current: spread.span, enabled: true });
        if (step.kind === 'scroll') {
          const x = moved(step.by);
          if (Math.abs(x - restX) >= 1) {
            navIsKeyboard = true;
            scrollTo(x, crossEdge(spread));
            return;
          }
        }
      }
    }

    const next = measureSpread(turnTarget);
    if (!next || (next.fits && !next.tall)) {
      navigateToPage(turnTarget);
      return;
    }
    navTarget = turnTarget;
    navIsKeyboard = true;
    // Along the strip: centred like navigateToPage when it fits, else at its
    // reading start (end).
    const dx = next.fits
      ? (next.span.start + next.span.end - view.start - view.end) / 2
      : alignDelta(view, next.span, forward ? 'start' : 'end');
    scrollTo(moved(dx), crossEdge(next));
  }

  function handleKeydown(e: KeyboardEvent) {
    if (keyboardShouldIgnore(e.target)) return;
    if (!scrollContainer) return;

    // Always use navTarget — it's authoritative.
    // Set by navigateToPage() on keyboard nav, synced by manual scroll.
    const current = navTarget;
    const leftDelta = rtl ? 1 : -1;

    switch (e.key) {
      case 'ArrowLeft':
        e.preventDefault();
        navigateToPage(current + leftDelta);
        break;
      case 'ArrowRight':
        e.preventDefault();
        navigateToPage(current - leftDelta);
        break;
      case 'ArrowUp':
        e.preventDefault();
        motion.beforeNav?.();
        scroller?.scrollBy(0, -viewportHeight * 0.5);
        break;
      case 'ArrowDown':
        e.preventDefault();
        motion.beforeNav?.();
        scroller?.scrollBy(0, viewportHeight * 0.5);
        break;
      case 'PageDown':
      case ' ': {
        e.preventDefault();
        // Jump 1 from cover page, 2 otherwise
        const fwd = volumeSettings.hasCover && current === 0 ? 1 : 2;
        if ($settings.pageKeysScrollFirst) pageKey('forward', current, current + fwd);
        else navigateToPage(current + fwd);
        break;
      }
      case 'PageUp': {
        e.preventDefault();
        // Jump 1 when landing on cover page, 2 otherwise
        const back = volumeSettings.hasCover && current <= 2 ? 1 : 2;
        if ($settings.pageKeysScrollFirst) pageKey('backward', current, current - back);
        else navigateToPage(current - back);
        break;
      }
      case 'Home':
        e.preventDefault();
        navigateToPage(0);
        break;
      case 'End':
        e.preventDefault();
        navigateToPage(pages.length - 1);
        break;
    }
  }

  // ============================================================
  // Wheel — scroll along strip or zoom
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

    // Scroll intent: convert vertical wheel to horizontal strip scroll.
    e.preventDefault();
    motion.beforeAnimatedScroll();
    const delta = normalizeWheelDelta(e.deltaY, e.deltaMode);
    movedByHand();
    scrollContainer.scrollLeft += rtl ? -delta : delta;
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
  //   (totals), with vertical gated on actual overflow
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
      movedByHand();
      scrollContainer.scrollLeft = dragScrollLeft - d.totalDx;
      if (isZoomed || scrollContainer.scrollHeight > scrollContainer.clientHeight + 1) {
        scrollContainer.scrollTop = dragScrollTop - d.totalDy;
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
    const wasLandscape = viewportWidth > viewportHeight;
    const pageIdx = lastReportedPage - 1;
    byHand = false;
    zoomController.reset();
    viewportWidth = window.innerWidth;
    viewportHeight = window.innerHeight;
    const isLandscape = viewportWidth > viewportHeight;

    tick().then(() => {
      applyAlignment(1);
      if (isLandscape && !wasLandscape) {
        // Rotated to landscape — center pair if both fit (in place, no flight)
        navigateToPage(pageIdx, { instant: true });
      } else {
        // Rotated to portrait or just resized — use current page
        const el = pageElements[pageIdx];
        if (el) el.scrollIntoView({ behavior: 'instant', inline: 'center' });
      }
    });
  }

  onMount(() => {
    if (scrollContainer) {
      scroller = new ScrollAnimator(scrollContainer);
    }
    outerDiv?.addEventListener('wheel', handleWheel, { passive: false });
    window.addEventListener('touchmove', movedByHand, { passive: true });
    tracker.attach();
    opening.schedule(() => {
      applyAlignment(1);
      // Use navigateToPage for pair centering on landscape mount — in place:
      // opening a volume or rotating into this reader is not a page turn
      if (scroller) {
        navigateToPage(currentPage - 1, { instant: true });
      } else {
        const el = pageElements[currentPage - 1];
        if (el) el.scrollIntoView({ behavior: 'instant', inline: 'center' });
      }
    });
  });

  onDestroy(() => {
    opening.cancel();
    scroller?.destroy();
    zoomController.destroy();
    pageWindow.detach();
    demand.stop();
    outerDiv?.removeEventListener('wheel', handleWheel);
    window.removeEventListener('touchmove', movedByHand);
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
    class="scrollbar-hide flex h-full"
    style:align-items="center"
    style:overflow-x="auto"
    style:overflow-y="auto"
    style:overscroll-behavior="none"
    style:overflow-anchor="none"
    style:direction={rtl ? 'rtl' : 'ltr'}
    onscroll={handleScroll}
  >
    <div
      bind:this={zoomSpacerEl}
      class="flex"
      style:align-items="center"
      style:direction={rtl ? 'rtl' : 'ltr'}
      style:filter={$imageFilter}
    >
      <!-- transform-origin is set by applyHorizontalZoomLayout (top right in RTL) -->
      <div
        bind:this={zoomWrapperEl}
        class="flex"
        style:align-items="center"
        style:direction={rtl ? 'rtl' : 'ltr'}
      >
        <!-- Centering spacer: allows first page to be centered -->
        <div class="flex-shrink-0" style:width="50vw"></div>
        {#each pages as page, i (i)}
          {@const size = pageSize(page)}
          {@const scale = size.height / page.img_height}
          {@const gap = $settings.pageDividers ? `${$settings.scrollGap - 1}px` : '-1px'}
          <div
            bind:this={pageElements[i]}
            class="relative flex-shrink-0 overflow-hidden"
            style:width={`${size.width}px`}
            style:height={`${size.height}px`}
            style:direction="ltr"
            style:margin-right={gap}
          >
            <div
              class="origin-top-left"
              style:transform={`scale(${scale})`}
              style:width={`${page.img_width}px`}
              style:height={`${page.img_height}px`}
            >
              {#if nearPages.has(i)}
                <PageSlot
                  {source}
                  {scale}
                  {rtl}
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
        <!-- Centering spacer: allows last page to be centered -->
        <div class="flex-shrink-0" style:width="50vw"></div>
      </div>
    </div>
  </div>
</div>
