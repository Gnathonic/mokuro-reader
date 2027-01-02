/**
 * The ONE set of rules for what a goal period counts.
 *
 * These lived in three places that disagreed: the live branch of
 * `activeGoalProgress`, `createSnapshotForPeriod`, and the section split in
 * `ProgressTrackerView`. So the header could say a volume was finished while
 * the Completed list below it did not list that volume, and a period's total
 * changed the moment it closed and switched from the live branch to its
 * snapshot.
 */

import { hasFreshPassSince, isVolumeFinished, stampMs } from '#lib/util/volume-helpers.js';
import type { VolumeData } from '#lib/settings/volume-data.js';
import { completionEventsFor, isUsableStamp } from './completed-at';
import { calculatePartialVolumeProgressInPeriod } from './goal-math';
import { isDateWithinRange } from './periods';

/**
 * Is this volume finished, by THE app's predicate?
 *
 * `isVolumeFinished` is the union of the stored flag and the derivation from
 * the page count, and every surface that colours, sorts, hides or counts by
 * completion is required to use it — a second transcription is how the header
 * and the list came to disagree. A volume whose pages are not on this device
 * has `page_count` 0 here, and the flag is then the only evidence: that is
 * exactly the case the union exists for.
 */
export function isFinished(volumeId: string, volumeData: VolumeData, pageCount: number): boolean {
  return isVolumeFinished({ volume_uuid: volumeId, page_count: pageCount }, volumeData);
}

/**
 * Was this volume finished inside the period?
 *
 * Reads archived passes too, each dated when that pass actually finished, so a
 * volume finished in March and restarted in December still counts for March.
 *
 * ONE VOLUME COUNTS ONCE, however many times it was finished in the period.
 * The unit has to match everywhere: the frozen snapshot stores
 * `completed: Record<volumeId, string>` and the Completed list renders one card
 * per volume, so counting EVENTS in the live branch made the header read 20
 * while the list below it showed 10 cards — and then the header dropped to 10
 * the moment the period closed and switched to the snapshot, permanently,
 * because nothing rewrites a snapshot.
 */
export function isCompletedInPeriod(
  volumeData: VolumeData,
  start: Date,
  end: Date,
  now = Date.now()
): boolean {
  return completionEventsFor(volumeData, now).some((stamp) => isDateWithinRange(stamp, start, end));
}

/**
 * Has this volume EVER been completed, and when? For the lifetime stats, which
 * have no period: finished as it stands (`isFinished`), or any finish the
 * record still holds — a dated one the reader has since paged back in or begun
 * a fresh pass after, or an archived pass. So whatever `isCompletedInPeriod`
 * counts in some period counts here.
 *
 * `null` = never. `at` is epoch ms, or `null` when nothing dates the finish.
 */
export function completionOf(
  volumeId: string,
  volumeData: VolumeData,
  pageCount: number,
  now = Date.now()
): { at: number | null } | null {
  const finished = isFinished(volumeId, volumeData, pageCount);
  if (finished && !isUsableStamp(volumeData.completedAt, now)) {
    // Undated: the last write is the best evidence, as in the backfill.
    return { at: stampMs(volumeData.lastProgressUpdate) || null };
  }
  // The current pass's date comes last, after the archived ones.
  const latest = completionEventsFor(volumeData, now).at(-1);
  if (latest) return { at: Date.parse(latest) };
  return volumeData.archivedReads.some((read) => read.completed) ? { at: null } : null;
}

/**
 * Every volume ever completed → when (`completionOf`). THE set the stats count
 * and list. Page counts come from the catalog, placeholders included, like the
 * tracker's; an unknown one is 0.
 */
export function completionsByVolume(
  records: Record<string, VolumeData>,
  catalog: Record<string, { page_count?: number }> | undefined,
  now = Date.now()
): Map<string, number | null> {
  const completions = new Map<string, number | null>();
  for (const [volumeId, volumeData] of Object.entries(records)) {
    if (!volumeId) continue; // an entry with no volume (an old timer bug)
    const completion = completionOf(
      volumeId,
      volumeData,
      catalog?.[volumeId]?.page_count ?? 0,
      now
    );
    if (completion) completions.set(volumeId, completion.at);
  }
  return completions;
}

/**
 * Fractional volume credit for reading inside the period, for a volume that was
 * NOT finished in it.
 *
 * One implementation, called by the live total, the snapshot builder and the
 * section split alike. They used to differ — the live branch additionally
 * required `currentPage > 1` — so a period's number jumped the moment it closed.
 *
 * Returns 0 in two cases:
 *
 * - The page count is unknown (a volume whose pages are not on this device and
 *   whose length no index has supplied). A fraction of an unknown total is not
 *   a number we can stand behind, and inventing one would silently inflate the
 *   goal.
 * - The volume was already read through BEFORE this period and the reading
 *   since is a revisit rather than a fresh pass. Paging back through the last
 *   chapter of a book you finished last year, or looking up a scene in it, is
 *   not progress toward this year's goal. A "Restart series" since that
 *   completion IS a fresh pass, declared: no reading has to prove it.
 *
 * MONOTONE IN PAGES READ, which took three attempts to get right. Rules keyed
 * to where the reader is STANDING — "is it finished now", "was it read through
 * as of the period end" — give two different answers about the same reading
 * depending on position, so finishing a re-read subtracted credit that was
 * already on screen: 89 more pages read, and the goal went down. Keyed instead
 * to whether a fresh pass began after the last pre-period completion, the
 * answer can only go from "no" to "yes" as the reader advances.
 *
 * `hasFreshPassSince` is the same classifier `updateProgress` uses to decide
 * whether a completion earns a new date, so "this counts" and "this gets dated"
 * can never disagree.
 *
 * A volume finished INSIDE the period never reaches here: the caller counts it
 * as a completion and returns first.
 */
export function partialProgressInPeriod(
  volumeData: VolumeData,
  pageCount: number,
  start: Date,
  end: Date,
  now = Date.now()
): number {
  if (pageCount <= 0) return 0;

  const startMs = start.getTime();
  const completionsBefore = completionEventsFor(volumeData, now)
    .map((stamp) => Date.parse(stamp))
    .filter((ms) => !Number.isNaN(ms) && ms < startMs);

  if (completionsBefore.length > 0) {
    const lastBefore = Math.max(...completionsBefore);
    const restartedSince = volumeData.archivedReads.some((read) => read.at >= lastBefore);
    if (!restartedSince && !hasFreshPassSince(volumeData.recentPageTurns, lastBefore, pageCount)) {
      return 0;
    }
  }

  return calculatePartialVolumeProgressInPeriod(volumeData.recentPageTurns, start, end, pageCount);
}
