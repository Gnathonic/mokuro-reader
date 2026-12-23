/**
 * A page turn in paged mode, as the progress record sees it: the position
 * moves to `page` with the characters read up to it, and the volume counts as
 * finished on its last page or the one before (the left page of a closing
 * spread). One function, so the reader's page turns and the interop rig's
 * driver (`interop/rig-driver.ts`) cannot record a page differently.
 */
import type { Page } from '#lib/types/index.js';
import { updateProgress } from '#lib/settings/volume-data.js';
import { getCharCount } from '#lib/util/count-chars.js';
import { activityTracker } from '#lib/util/activity-tracker.js';

export function recordPagedPageView(
  volumeUuid: string,
  page: number,
  pages: Page[],
  /**
   * `mayGrow` as `updateProgress` takes it: more pages may come to this volume.
   * `mayFinish` false: whatever page this is, the turn to it does not finish it
   * (a streamed volume, which the reader finishes once its last page is here).
   */
  { mayGrow = false, mayFinish = true } = {}
): void {
  const { charCount } = getCharCount(pages, page);
  const isEnd = page === pages.length || page === pages.length - 1;
  updateProgress(
    volumeUuid,
    page,
    charCount,
    isEnd && mayFinish,
    pages.length,
    ...(mayGrow ? [{ mayGrow }] : [])
  );
  // Record activity for auto-timer and auto-sync
  activityTracker.recordActivity();
}
