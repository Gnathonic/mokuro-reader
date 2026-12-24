/**
 * Merging two LIVE copies of one volume's record, after the newest-wins rule
 * has picked a winner (`mergeVolumePair` in unified-sync-service.ts).
 *
 * The winner still decides the position: the newest page event is where the
 * reader resumes. What newest-wins alone also threw away was the losing copy's
 * READING — a device that missed a sync opens a volume on an old page, one page
 * turn makes its copy the newest, and the other device's page turns and timer
 * minutes were gone on every device. Page turns only ever accumulate, so the
 * merged record carries the union of both sides' turns.
 *
 * When each side holds turns the other never saw, both were read on without
 * the other's reading in view, and the timer keeps the larger count (each side
 * only knows its own minutes since the last sync; the larger one at least
 * loses less). Otherwise the winner's timer stands, so a lowered value from the
 * volume editor is kept.
 *
 * `forgotAt` is the horizon of a "forget this volume's stats" that a later
 * read on the same volume replaced: turns and archived passes up to it never
 * come back from a stale copy.
 */

import { stampMs } from '#lib/util/volume-helpers.js';

type Turn = number[];

export interface VolumeRecordLike {
  timeReadInMinutes?: number;
  recentPageTurns?: Turn[];
  forgotAt?: string;
  archivedReads?: Array<{ at: number }>;
  legacyStats?: LegacyStatsLike;
}

type LegacyStatsLike = { time_ms: number; chars: number; before: number };

/** A turn's identity across copies: its time and page (chars may be upgraded). */
export const turnKey = (turn: Turn) => `${turn[0]}|${turn[1]}`;

export function mergeLiveVolumeRecords<T extends VolumeRecordLike>(winner: T, loser: T): T {
  const horizon = laterStamp(winner.forgotAt, loser.forgotAt);
  const winnerTurns = afterHorizon(winner.recentPageTurns ?? [], horizon);
  const loserTurns = afterHorizon(loser.recentPageTurns ?? [], horizon);
  // A forget hides the reading from before history too: after one, only a
  // copy that already knows of it (its own horizon) may carry a snapshot.
  const keepsSnapshot = (side: T) => !horizon || side.forgotAt === horizon;
  // With a snapshot on both sides the winner's stands: it is the newest
  // record, so its snapshot is the old counter's last write — the rule the
  // counter itself merged by. The freeze time says only WHEN a device
  // upgraded, not how much of the counter it had: a stale device freezing
  // later would otherwise erase minutes only the other side's counter held.
  const legacyStats =
    (keepsSnapshot(winner) ? winner.legacyStats : undefined) ??
    (keepsSnapshot(loser) ? loser.legacyStats : undefined);
  const legacyChanged = !sameSnapshot(legacyStats, winner.legacyStats);
  // Restarts are user actions that must survive whichever copy wins: a pass
  // archived on the older copy (another device restarted the series) is kept
  // — unless a forget since hid it, on either side.
  const winnerReads = readsAfterHorizon(winner.archivedReads, horizon);
  const archived =
    unionArchivedReads(winnerReads, readsAfterHorizon(loser.archivedReads, horizon)) ??
    (winnerReads !== winner.archivedReads ? winnerReads : undefined);
  if (
    !horizon &&
    winnerTurns.length === 0 &&
    loserTurns.length === 0 &&
    !legacyChanged &&
    !archived
  ) {
    return winner;
  }

  const record: T = { ...winner, recentPageTurns: unionTurns(winnerTurns, loserTurns) };
  if (legacyStats) record.legacyStats = legacyStats;
  else delete record.legacyStats;
  if (horizon) record.forgotAt = horizon;
  if (archived) record.archivedReads = archived as T['archivedReads'];

  const winnerKeys = new Set(winnerTurns.map(turnKey));
  const loserKeys = new Set(loserTurns.map(turnKey));
  const diverged =
    loserTurns.some((turn) => !winnerKeys.has(turnKey(turn))) &&
    winnerTurns.some((turn) => !loserKeys.has(turnKey(turn)));
  if (diverged) {
    record.timeReadInMinutes = Math.max(
      winner.timeReadInMinutes ?? 0,
      loser.timeReadInMinutes ?? 0
    );
  }
  return record;
}

export interface FinishLike {
  completed?: boolean;
  completedAt?: string;
  finishClearedAt?: string;
  finishedPages?: number;
  lastProgressUpdate?: string;
}

/** What makes up a finish: carried over together, or dropped together. */
const FINISH_FIELDS = ['completed', 'completedAt', 'finishedPages'] as const;
type Finish = Pick<FinishLike, (typeof FINISH_FIELDS)[number]>;

/** The finish of `record`, a field it lacks named too: it must not stay behind. */
const finishOf = (record: FinishLike): Finish =>
  Object.fromEntries(FINISH_FIELDS.map((field) => [field, record[field]]));

/**
 * `finishClearedAt` for a record whose finish is left alone: undefined while it
 * is finished on its own account. An unfinished record without the field is an
 * older client's, which may have taken a finish back up to its last move; one
 * that still has its date (a re-read under way) took back no other.
 */
export function clearedAtOf(record: FinishLike): string | undefined {
  if (record.finishClearedAt || record.completed) return record.finishClearedAt;
  return record.completedAt ? new Date(0).toISOString() : record.lastProgressUpdate;
}

/** A finish dated by a position alone (`finishByPosition`): nobody's word on it. */
const isGuessed = (record: FinishLike) =>
  !!record.completed && stampMs(record.completedAt) <= stampMs(record.finishClearedAt);

/** A finish of the record's own, or an older client's. */
export const ownsFinish = (record: FinishLike) => !!record.completed && !record.finishClearedAt;

/** When the last thing happened to a finish: made, or taken back. */
const lastChange = (record: FinishLike) =>
  Math.max(stampMs(record.completedAt), record.completed ? 0 : stampMs(record.finishClearedAt));

/**
 * The finish of two copies on one page, both with `finishClearedAt`: the last
 * thing that happened, a finish or its taking back. One order for every pair,
 * whichever record wins the tie, or three devices could overwrite each other
 * for ever.
 */
function lastWord(a: FinishLike, b: FinishLike): FinishLike {
  const [atA, atB] = [lastChange(a), lastChange(b)];
  if (!a.completed && !b.completed) {
    if (a.completedAt === b.completedAt && a.finishClearedAt === b.finishClearedAt) return a;
    // Both unfinished: the earlier of the dates they kept, any before none, as
    // an older client picks.
    const dateOf = (record: FinishLike) => stampMs(record.completedAt) || Infinity;
    const finishClearedAt = new Date(Math.max(atA, atB)).toISOString();
    return { ...finishOf(dateOf(b) < dateOf(a) ? b : a), finishClearedAt };
  }
  const rank = (record: FinishLike) => [
    lastChange(record),
    record.completed ? (isGuessed(record) ? 0 : 1) : 2,
    stampMs(record.finishClearedAt)
  ];
  const [ranksA, ranksB] = [rank(a), rank(b)];
  const at = ranksA.findIndex((value, i) => value !== ranksB[i]);
  return at >= 0 && ranksB[at] > ranksA[at] ? b : a;
}

/**
 * The finish of two live copies. It goes with the newest page, as everything
 * does, with one rescue (#304): a winner that knows of no finish, and says up
 * to when one may have been taken back (`finishClearedAt`), takes over a later
 * one from the loser. It keeps the field with it, so that finish is only
 * borrowed: it goes again when a copy turns up that took it back since.
 */
export function mergeFinish(
  winner: FinishLike,
  loser: FinishLike,
  forgotAt: string | undefined,
  /** Both copies are on the same page, set at the same time. */
  tied = false
): Finish & Pick<FinishLike, 'finishClearedAt'> {
  const forgotten = stampMs(forgotAt);
  if (tied && winner.completedAt === loser.completedAt) {
    // One finish. The copy without a page count says that it was of the whole volume.
    const finishedPages =
      Math.min(winner.finishedPages ?? 0, loser.finishedPages ?? 0) || undefined;
    [winner, loser] = [winner, loser].map((record) => ({ ...record, finishedPages }));
  }
  if (tied && winner.finishClearedAt && loser.finishClearedAt) {
    const last = lastWord(winner, loser);
    if (last.completed && !isGuessed(last) && stampMs(last.completedAt) <= forgotten) {
      return { ...finishOf({}), completed: false, finishClearedAt: forgotAt };
    }
    return { ...finishOf(last), finishClearedAt: last.finishClearedAt };
  }

  const { completed, completedAt, finishClearedAt } = winner;
  if (!finishClearedAt || (completed && !completedAt)) {
    // An older client's word, or a finish of the winner's own. One without a
    // stamp (written by a client that predates `completedAt`, or that has not
    // backfilled yet) inherits the other side's: dropping it would re-date the
    // completion on every device.
    const inherited = completed ? loser.completedAt : undefined;
    return {
      ...finishOf(winner),
      completedAt: completedAt ?? inherited,
      // An older client dropped the field from a copy of this very page.
      finishClearedAt:
        finishClearedAt ??
        (tied && !completed && !loser.completed ? loser.finishClearedAt : undefined)
    };
  }

  const held = stampMs(completedAt);
  const cleared = stampMs(finishClearedAt);
  const says = isGuessed(loser) ? {} : loser;
  const offered = stampMs(says.completedAt);
  const clearedThere = Math.max(stampMs(clearedAtOf(says)), forgotten);

  if (isGuessed(winner)) {
    // The finish stays; its date gives way to a copy that knows of one.
    const known = says.completed && offered >= held && offered > clearedThere;
    return known
      ? { ...finishOf(loser), finishClearedAt: undefined }
      : { ...finishOf(winner), finishClearedAt };
  }
  const later = says.completed && offered > Math.max(held, cleared, clearedThere);
  const takenBack = completed && held <= clearedThere;
  // Taken back as it was there: paging back from the end keeps the date.
  const finish = later || (takenBack && offered > forgotten) ? loser : takenBack ? {} : winner;
  return {
    ...finishOf(finish),
    finishClearedAt: new Date(Math.max(cleared, clearedThere)).toISOString()
  };
}

/** A live record that won over a "forget stats" tombstone keeps nothing older. */
export function applyForgetHorizon<T extends VolumeRecordLike>(record: T, forgotAt: string): T {
  const horizon = laterStamp(record.forgotAt, forgotAt);
  if (!horizon) return record;
  // Forgotten stats include the reading from before history.
  const { legacyStats: _forgotten, ...rest } = record;
  const archived = readsAfterHorizon(record.archivedReads, horizon);
  return {
    ...(rest as T),
    forgotAt: horizon,
    recentPageTurns: afterHorizon(record.recentPageTurns ?? [], horizon),
    ...(archived ? { archivedReads: archived } : {})
  };
}

function afterHorizon(turns: Turn[], horizon: string | undefined): Turn[] {
  if (!horizon) return turns;
  const cutoff = Date.parse(horizon);
  return turns.filter((turn) => turn[0] > cutoff);
}

/** The same array when nothing is hidden (so callers can tell). */
function readsAfterHorizon<R extends { at: number }>(
  reads: R[] | undefined,
  horizon: string | undefined
): R[] | undefined {
  if (!reads || !horizon) return reads;
  const cutoff = Date.parse(horizon);
  const kept = reads.filter((read) => read.at > cutoff);
  return kept.length === reads.length ? reads : kept;
}

function laterStamp(a: string | undefined, b: string | undefined): string | undefined {
  const valid = [a, b].filter((s): s is string => !!s && !Number.isNaN(Date.parse(s)));
  if (valid.length === 0) return undefined;
  return valid.reduce((x, y) => (Date.parse(y) > Date.parse(x) ? y : x));
}

/** Both sides' turns in time order; one turn per (time, page), chars kept. */
export function unionTurns<T extends Turn>(a: T[], b: T[]): T[] {
  const byKey = new Map<string, T>();
  for (const turn of [...a, ...b]) {
    const key = turnKey(turn);
    const seen = byKey.get(key);
    // A legacy 2-tuple and its migrated 3-tuple are the same turn.
    if (!seen || (seen.length < 3 && turn.length >= 3)) byKey.set(key, turn);
  }
  return [...byKey.values()].sort((x, y) => x[0] - y[0] || x[1] - y[1]);
}

/** Both sides' archived passes by `at`, in time order; undefined when the loser adds none. */
function unionArchivedReads<R extends { at: number }>(
  winner: R[] | undefined,
  loser: R[] | undefined
): R[] | undefined {
  if (!loser || loser.length === 0) return undefined;
  const byAt = new Map<number, R>();
  for (const read of winner ?? []) byAt.set(read.at, read);
  let added = false;
  for (const read of loser) {
    if (!byAt.has(read.at)) {
      byAt.set(read.at, read);
      added = true;
    }
  }
  return added ? [...byAt.values()].sort((a, b) => a.at - b.at) : undefined;
}

function sameSnapshot(a: LegacyStatsLike | undefined, b: LegacyStatsLike | undefined): boolean {
  if (!a || !b) return a === b;
  return a.before === b.before && a.time_ms === b.time_ms && a.chars === b.chars;
}
