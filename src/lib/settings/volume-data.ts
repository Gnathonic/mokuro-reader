import { browser } from '$app/env';
import { derived, get, writable, readable } from 'svelte/store';
import {
  getHistoryLegacyTurns,
  getHistoryTurns,
  historyTurns
} from '#lib/reading-history/turns-store.js';
import { clearedAtOf, ownsFinish, unionTurns } from '#lib/util/sync/volume-record-merge.js';
import { settings as globalSettings } from './settings';
import { db } from '#lib/catalog/db.js';
import { pagesNow, type PageTotal } from '#lib/catalog/volume-state.js';
import type { VolumeMetadata } from '#lib/types/index.js';
import { hasFreshPassSince, isVolumeComplete, stampMs } from '#lib/util/volume-helpers.js';
import { SERIES_SECTION_KEY } from './series-data';
import { TRACKING_SECTION_KEY } from './tracking-data';
import { recordEvent } from '#lib/reading-history/record.js';
import { VISIT_GAP_MS } from '#lib/reading-history/visits.js';

// Deep equality check for settings objects
function settingsEqual(
  a: Record<string, { rightToLeft: boolean; hasCover: boolean }>,
  b: Record<string, { rightToLeft: boolean; hasCover: boolean }>
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);

  if (aKeys.length !== bKeys.length) return false;

  for (const key of aKeys) {
    if (!b[key]) return false;
    if (a[key].rightToLeft !== b[key].rightToLeft || a[key].hasCover !== b[key].hasCover) {
      return false;
    }
  }

  return true;
}

export type VolumeSettings = {
  rightToLeft?: boolean;
  hasCover?: boolean;
  spreadBreakpoints?: number[];
  /** Displayed OCR layer id (`volume_ocr_layers.layer_id`); absent = primary. */
  ocrLayer?: string;
};

export type VolumeSettingsKey = keyof VolumeSettings;

// Session tracking types
export type PageTurn = [number, number, number]; // [timestamp_ms, page_number, char_count]

// Aggregate session data (for reading speed calculation)
export type AggregateSession = {
  durationMs: number;
  charsRead: number;
};

// One archived read pass, appended by "restart series". `pages`/`chars` are the
// values at the moment of the restart; `completed` says whether that pass finished.
export type ArchivedRead = {
  at: number;
  pages: number;
  chars: number;
  completed: boolean;
  /**
   * The volume's `completedAt` at the moment of the restart, when it had one.
   *
   * `at` is when RESTART WAS PRESSED, which is not when the pass finished.
   * Dating a goal period from `at` credits the restart month: finish a
   * ten-volume series in March, restart it in December, and December collects
   * ten completions that never happened while March shows none. So the real
   * date rides along, and anything counting completions per period reads this,
   * never `at`.
   */
  completedAt?: string;
};

function isArchivedRead(value: unknown): value is ArchivedRead {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.at === 'number' &&
    typeof v.pages === 'number' &&
    typeof v.chars === 'number' &&
    typeof v.completed === 'boolean' &&
    (v.completedAt === undefined || typeof v.completedAt === 'string')
  );
}

/**
 * Reading done before reading history existed (phase 3a): a SNAPSHOT of the
 * record's old figures — the retired minute counter and the characters it
 * held, lifetime — frozen at `before`. Stats show `max(old, what events from
 * before the freeze explain) + everything after it` (`figuresFor`), so events
 * another device recorded before the freeze, arriving later, explain the old
 * figure instead of adding to it. Taken once per record; a merge keeps the
 * later snapshot; a forget drops it.
 */
export interface LegacyStats {
  time_ms: number;
  chars: number;
  /** Epoch ms of the freeze: events from before it are already in the old figures. */
  before: number;
}

function parseLegacyStats(value: unknown): LegacyStats | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { time_ms, chars, before } = value as Record<string, unknown>;
  const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  return ok(time_ms) && ok(chars) && ok(before) ? { time_ms, chars, before } : undefined;
}

/**
 * Where the position stood before "Mark as read" / "Mark as unread" moved it
 * with no reading behind the move: the volume editor's next page edit counts
 * from here (#224). The first of several marks in a row sets it; every other
 * move of the position clears it, except an edit that counts nothing.
 */
export interface BeforeMark {
  progress: number;
  chars: number;
  /**
   * "Mark as unread" set it, so the volume was finished. Its characters may
   * then come from a mark this record does not know of (older than this field,
   * or adopted from another device) instead of from reading.
   */
  unread?: boolean;
}

function parseBeforeMark(value: unknown): BeforeMark | undefined {
  const { progress, chars, unread } = (value ?? {}) as Record<string, unknown>;
  return typeof progress === 'number' && typeof chars === 'number'
    ? { progress, chars, ...(unread === true && { unread }) }
    : undefined;
}

/**
 * A guess (`finishGuessedAt`) stands in the file as 1.12.4 writes one: in both dates.
 * That version would take back, or carry over, any other form like a finish. What the
 * dates really are goes in `besideGuess`, which it does not see and drops; without it
 * nothing is known beside the guess. Two dates that differ are left as they are: each
 * version would write its own form back over the other's.
 */
function guessFromFile(data: Partial<VolumeDataJSON>): Partial<VolumeDataJSON> {
  const { completed, completedAt, finishClearedAt, finishGuessedAt, besideGuess } = data;
  if (finishGuessedAt || !completed || !completedAt || !finishClearedAt) return data;
  if (Date.parse(completedAt) !== Date.parse(finishClearedAt)) return data;
  return {
    ...data,
    finishGuessedAt: completedAt,
    completedAt: besideGuess?.completedAt ?? completedAt,
    finishClearedAt: besideGuess?.finishClearedAt ?? new Date(0).toISOString()
  };
}

type Progress = Record<string, number> | undefined;
type VolumeDataJSON = {
  progress?: number;
  chars?: number;
  completed?: boolean;
  /** ISO stamp of the moment this volume was first finished. See the class field. */
  completedAt?: string;
  /** ISO stamp: every finish up to then is taken back. See the class field. */
  finishClearedAt?: string;
  finishedPages?: number;
  /** ISO stamp of a position at the volume's end that finished it. See the class field. */
  finishGuessedAt?: string;
  /** Only in the file: what the two dates are beside a guess (`guessFromFile`). */
  besideGuess?: Pick<VolumeDataJSON, 'completedAt' | 'finishClearedAt'>;
  timeReadInMinutes?: number;
  settings?: VolumeSettings;
  lastProgressUpdate?: string;
  // Recent page turns for active reading session (will be compacted into sessions)
  recentPageTurns?: PageTurn[];
  // Aggregate session data for reading speed calculation
  sessions?: AggregateSession[];
  // Archived read passes (restart series)
  archivedReads?: ArchivedRead[];
  // Volume metadata for self-describing sync data
  series_uuid?: string;
  series_title?: string;
  volume_title?: string;
  // Deletion tracking for sync (mutually exclusive)
  addedOn?: string; // ISO datetime when volume was added/created
  deletedOn?: string; // ISO datetime when metadata was deleted
  /** When this volume's stats were last forgotten (see the class field). */
  forgotAt?: string;
  legacyStats?: LegacyStats;
  beforeMark?: BeforeMark;
};

export class VolumeData implements VolumeDataJSON {
  progress: number;
  chars: number;
  completed: boolean;
  /**
   * WHEN this volume was finished, as opposed to `completed`, which only says
   * THAT it was. Reading goals count completions into calendar periods, so the
   * date has to be durable per-volume state that syncs — it cannot be
   * re-derived, because `lastProgressUpdate` moves on every page turn and a
   * single page flipped through an old volume would re-date a two-year-old
   * completion to today.
   *
   * Stamped once, at the false->true edge in `updateProgress`, and cleared only
   * by the three paths that genuinely un-read a volume. Absent means "finished,
   * but before this field existed, and no evidence survived to date it" — never
   * "not finished", which is what `completed` and the page count are for.
   */
  completedAt?: string;
  /**
   * Every finish up to this time was taken back, or may have been by an older
   * client. It lets the sync merge tell a record that knows of no finish from
   * one that was un-read (`mergeFinish`, #304): only a later finish is carried
   * over. Whatever takes a finish back sets it to now (`judgedByPages`: to the
   * date of that finish), any other move of an unfinished record writes
   * `clearedAtOf`, and reaching the end drops it.
   *
   * On a finished record: the finish is borrowed from another copy, and goes
   * again if that turns out to be un-read.
   */
  finishClearedAt?: string;
  /**
   * How many pages the volume had when it was finished. Only for a page folder
   * without a `.mokuro`, which may still be uploading: with more pages than
   * this it was not finished (`judgedByPages`). It goes with that finish: none
   * without one. Of a guess beside an earlier finish it is the finish's.
   */
  finishedPages?: number;
  /**
   * The volume counts as finished because another device was at its end at this
   * time, known from its position alone. `completedAt` is this time too, until a
   * copy brings the date of a finish. Only beside `completed` and
   * `finishClearedAt`: whatever un-reads the volume, or reaches the end here,
   * drops it.
   */
  finishGuessedAt?: string;
  timeReadInMinutes: number;
  settings: VolumeSettings;
  lastProgressUpdate: string;
  recentPageTurns: PageTurn[];
  sessions: AggregateSession[];
  archivedReads: ArchivedRead[];
  series_uuid?: string;
  series_title?: string;
  volume_title?: string;
  addedOn?: string; // ISO datetime when volume was added/created
  deletedOn?: string; // ISO datetime when metadata was deleted
  /**
   * The `deletedOn` of the "forget stats" tombstone this record replaced, when
   * the volume was opened again afterwards. The sync merge drops page turns up
   * to it, so another device's stale copy cannot bring the forgotten reading
   * back once both records are live again.
   */
  forgotAt?: string;
  legacyStats?: LegacyStats;
  beforeMark?: BeforeMark;

  constructor(data: Partial<VolumeDataJSON> = {}) {
    data = guessFromFile(data);
    this.progress = typeof data.progress === 'number' ? data.progress : 0;
    this.chars = typeof data.chars === 'number' ? data.chars : 0;
    this.completed = !!data.completed;
    // Untrusted (cloud JSON, hand-edited localStorage): keep only a parseable
    // ISO stamp. A junk value becomes absent rather than poisoning a goal
    // period with an Invalid Date.
    this.completedAt =
      typeof data.completedAt === 'string' && !Number.isNaN(Date.parse(data.completedAt))
        ? data.completedAt
        : undefined;
    this.finishClearedAt =
      typeof data.finishClearedAt === 'string' && !Number.isNaN(Date.parse(data.finishClearedAt))
        ? data.finishClearedAt
        : undefined;
    if ((this.completed || this.completedAt) && Number.isInteger(data.finishedPages)) {
      this.finishedPages = data.finishedPages;
    }
    const guess = Date.parse(data.finishGuessedAt ?? '');
    if (this.completed && this.finishClearedAt && !Number.isNaN(guess)) {
      this.finishGuessedAt = data.finishGuessedAt;
      // What was taken back counts only up to the guess: the page at the end is newer.
      if (Date.parse(this.finishClearedAt) >= guess) {
        this.finishClearedAt = new Date(guess - 1).toISOString();
      }
    }
    this.timeReadInMinutes =
      typeof data.timeReadInMinutes === 'number' ? data.timeReadInMinutes : 0;
    this.lastProgressUpdate = data.lastProgressUpdate || new Date(0).toISOString();

    // Session tracking fields
    this.recentPageTurns = data.recentPageTurns || [];
    this.sessions = data.sessions || [];
    this.archivedReads = Array.isArray(data.archivedReads)
      ? data.archivedReads.filter(isArchivedRead)
      : [];

    // Volume metadata (optional, for self-describing sync data)
    this.series_uuid = data.series_uuid;
    this.series_title = data.series_title;
    this.volume_title = data.volume_title;

    // Deletion tracking (optional, undefined means epoch in merge logic)
    this.addedOn = data.addedOn;
    this.deletedOn = data.deletedOn;
    this.forgotAt =
      typeof data.forgotAt === 'string' && !Number.isNaN(Date.parse(data.forgotAt))
        ? data.forgotAt
        : undefined;
    this.legacyStats = parseLegacyStats(data.legacyStats);
    this.beforeMark = parseBeforeMark(data.beforeMark);

    // Only store explicitly set values, leave others undefined to fall back to global defaults
    this.settings = {};

    // singlePageView is now a global setting, not per-volume. Ignore any legacy per-volume values.

    // Only store if explicitly provided
    if (typeof data.settings?.rightToLeft === 'boolean') {
      this.settings.rightToLeft = data.settings.rightToLeft;
    }

    if (typeof data.settings?.hasCover === 'boolean') {
      this.settings.hasCover = data.settings.hasCover;
    }

    if (typeof data.settings?.ocrLayer === 'string' && data.settings.ocrLayer) {
      this.settings.ocrLayer = data.settings.ocrLayer;
    }
  }

  static fromJSON(json: any): VolumeData {
    if (typeof json === 'string') {
      try {
        json = JSON.parse(json);
      } catch {
        json = {};
      }
    }
    return new VolumeData(json || {});
  }

  toJSON() {
    const result: Partial<VolumeDataJSON> = {};

    // Only include non-default values
    if (this.progress > 0) result.progress = this.progress;
    if (this.chars > 0) result.chars = this.chars;
    if (this.completed) result.completed = this.completed;
    if (this.completedAt) result.completedAt = this.completedAt;
    // The epoch too: it says "none taken back", which a missing one does not.
    if (this.finishClearedAt) result.finishClearedAt = this.finishClearedAt;
    if (this.finishedPages) result.finishedPages = this.finishedPages;
    if (this.finishGuessedAt) {
      const { completedAt, finishClearedAt } = this;
      result.besideGuess = { completedAt, finishClearedAt };
      result.completedAt = result.finishClearedAt = this.finishGuessedAt;
    }
    if (this.timeReadInMinutes > 0) result.timeReadInMinutes = this.timeReadInMinutes;

    // Only include lastProgressUpdate if it's not epoch
    if (this.lastProgressUpdate !== new Date(0).toISOString()) {
      result.lastProgressUpdate = this.lastProgressUpdate;
    }

    // Include volume properties (rightToLeft, hasCover) but exclude device preferences (singlePageView)
    // rightToLeft and hasCover are facts about the volume itself that should sync
    // singlePageView is a device-specific viewing preference that should stay local
    const syncableSettings: Partial<VolumeSettings> = {};
    if (typeof this.settings.rightToLeft === 'boolean') {
      syncableSettings.rightToLeft = this.settings.rightToLeft;
    }
    if (typeof this.settings.hasCover === 'boolean') {
      syncableSettings.hasCover = this.settings.hasCover;
    }
    // The displayed OCR layer follows the volume across devices like the
    // other volume facts; a device without that layer falls back to primary.
    if (typeof this.settings.ocrLayer === 'string' && this.settings.ocrLayer) {
      syncableSettings.ocrLayer = this.settings.ocrLayer;
    }

    if (Object.keys(syncableSettings).length > 0) {
      result.settings = syncableSettings;
    }

    // Only include recentPageTurns if there are any
    if (this.recentPageTurns.length > 0) {
      result.recentPageTurns = this.recentPageTurns;
    }

    // Only include sessions if there are any
    if (this.sessions.length > 0) {
      result.sessions = this.sessions;
    }

    // Archived read passes (restart series) — sync with the volume
    if (this.archivedReads.length > 0) {
      result.archivedReads = this.archivedReads;
    }

    // Kept even when zero: it records that the freeze happened.
    if (this.legacyStats) result.legacyStats = this.legacyStats;
    if (this.beforeMark) result.beforeMark = this.beforeMark;

    // Include volume metadata if present (for self-describing sync data)
    if (this.series_uuid) {
      result.series_uuid = this.series_uuid;
    }
    if (this.series_title) {
      result.series_title = this.series_title;
    }
    if (this.volume_title) {
      result.volume_title = this.volume_title;
    }

    // Include deletion tracking timestamps if present (for sync)
    if (this.addedOn) {
      result.addedOn = this.addedOn;
    }
    if (this.deletedOn) {
      result.deletedOn = this.deletedOn;
    }
    if (this.forgotAt) {
      result.forgotAt = this.forgotAt;
    }

    return result;
  }
}

type Volumes = Record<string, VolumeData>;

export function parseVolumesFromJson(storedData: string): Volumes {
  try {
    const parsed = JSON.parse(storedData);
    return Object.fromEntries(
      Object.entries(parsed)
        // Filter out entries with empty/invalid volume IDs (bug cleanup), and the
        // reserved `series` section — series-level reading state shares this file
        // but is not a volume (see `$lib/settings/series-data`).
        .filter(
          ([key]) =>
            key && key.length > 0 && key !== SERIES_SECTION_KEY && key !== TRACKING_SECTION_KEY
        )
        .map(([key, value]) => [key, VolumeData.fromJSON(value)])
    );
  } catch {
    return {};
  }
}

/**
 * Enriches VolumeData with metadata from IndexedDB
 * Useful for populating self-describing sync data
 */
export async function enrichVolumeDataWithMetadata(
  volumeUuid: string,
  volumeData: VolumeData
): Promise<VolumeData> {
  if (!browser) return volumeData;

  try {
    const metadata = await db.volumes.get(volumeUuid);
    if (metadata) {
      return new VolumeData({
        ...volumeData,
        series_uuid: metadata.series_uuid,
        series_title: metadata.series_title,
        volume_title: metadata.volume_title
      });
    }
  } catch (error) {
    console.warn(`Failed to fetch metadata for volume ${volumeUuid}:`, error);
  }

  return volumeData;
}

/**
 * Updates metadata for a specific volume in the store
 */
export function updateVolumeMetadata(
  volumeUuid: string,
  series_uuid?: string,
  series_title?: string,
  volume_title?: string
) {
  _volumesInternal.update((prev) => {
    const currentVolume = prev[volumeUuid] || new VolumeData();
    return {
      ...prev,
      [volumeUuid]: new VolumeData({
        ...currentVolume,
        series_uuid,
        series_title,
        volume_title
      })
    };
  });
}

/**
 * Updates only the series_title for a specific volume in the store
 * Unlike updateVolumeMetadata, this preserves all other fields
 */
export function updateVolumeSeriesTitle(volumeUuid: string, newSeriesTitle: string) {
  _volumesInternal.update((prev) => {
    const currentVolume = prev[volumeUuid];
    if (!currentVolume) return prev;

    return {
      ...prev,
      [volumeUuid]: new VolumeData({
        ...currentVolume,
        series_title: newSeriesTitle
      })
    };
  });
}

/**
 * Is this reading record missing the metadata every stats surface joins on?
 *
 * ONE definition, exported, because two copies of it drifted into being: this
 * module used it to decide what to enrich, and `ReadingSpeedView` used its own
 * transcription of it to decide what to OFFER FOR DELETION. A predicate that
 * gates a destructive action must not be a copy of the one that gates the
 * repair — the two have to agree by construction.
 *
 * WHAT IS DELIBERATELY NOT HERE. Both copies used to end in
 * `volume_title.startsWith('Volume ')`. The intent was to catch
 * `processVolumeSpeedData`'s display placeholder (`Volume <8 hex chars>...`),
 * but that placeholder is never written back to a reading record — it exists
 * only inside the `VolumeSpeedData` row it is rendered from. What the clause
 * actually matched was real data: "Volume 1", "Volume 3" and friends are
 * ordinary mokuro volume titles, so any record carrying one was reported as an
 * orphan forever, even with a perfect, fully-populated row behind it — and on
 * this page that meant it was offered up for deletion.
 */
export function isOrphanedVolumeData(
  volumeData: Pick<VolumeData, 'series_uuid' | 'series_title' | 'volume_title'> | undefined | null
): boolean {
  if (!volumeData) return false;
  return (
    !volumeData.series_uuid ||
    volumeData.series_uuid === 'missing-series-info' ||
    !volumeData.series_title ||
    volumeData.series_title === '[Missing Series Info]' ||
    !volumeData.volume_title
  );
}

/**
 * Enriches ALL orphaned volumes (those lacking metadata) from the catalog
 * This is more aggressive than lazy enrichment and runs proactively
 *
 * READS ONLY THE ORPHANS' ROWS. This used to `toArray()` the whole `volumes`
 * table to build a lookup for the handful of ids it cares about, deserializing
 * every installed volume's thumbnail blob on the way (the exact shape of the
 * 437 MB-per-read cover regression). It is keyed by `volume_uuid`, so a
 * `bulkGet` of the orphan ids answers the same question, and a store with no
 * orphans in it touches IndexedDB not at all — which is what makes it cheap
 * enough to run again after `materializeHistoryRows` has minted new rows.
 */
export async function enrichAllOrphanedVolumes() {
  if (!browser) return;

  try {
    const snapshot = get(_volumesInternal);
    const orphanIds = Object.keys(snapshot).filter(
      (id) => !snapshot[id].deletedOn && isOrphanedVolumeData(snapshot[id])
    );
    if (orphanIds.length === 0) return;

    const rows = await db.volumes.bulkGet(orphanIds);
    const catalogMap = new Map<string, VolumeMetadata>();
    rows.forEach((row) => {
      if (row) catalogMap.set(row.volume_uuid, row);
    });
    if (catalogMap.size === 0) return;

    _volumesInternal.update((prev) => {
      const updated = { ...prev };
      let enrichedCount = 0;

      Object.entries(prev).forEach(([volumeId, volumeData]) => {
        // Skip deleted volumes (tombstones)
        if (volumeData.deletedOn) return;
        if (!isOrphanedVolumeData(volumeData)) return;

        const catalogInfo = catalogMap.get(volumeId);
        if (catalogInfo) {
          updated[volumeId] = new VolumeData({
            ...volumeData,
            series_uuid: catalogInfo.series_uuid,
            series_title: catalogInfo.series_title,
            volume_title: catalogInfo.volume_title
          });
          enrichedCount++;
        }
      });

      if (enrichedCount > 0) {
        console.log(`Enriched ${enrichedCount} orphaned volume(s) with catalog metadata`);
      }

      return updated;
    });
  } catch (error) {
    console.warn('Failed to enrich orphaned volumes:', error);
  }
}

const initial: Volumes = browser
  ? parseVolumesFromJson(window.localStorage.getItem('volumes') || '{}')
  : {};

// Internal writable store containing all volumes including tombstones (deleted entries)
const _volumesInternal = writable<Volumes>(initial);

// Full writable store for sync and special operations (includes tombstones)
// Sync code should use this to read/write all volume data including deleted entries
export const volumesWithTrash = _volumesInternal;

// Public derived store - filters out deleted volumes (tombstones)
// This is what UI and stats code should use
//
// Page turns come from reading history once it has loaded (phase 2b): the
// projection of every device's events (`historyTurns`) UNITED with the record's
// own `recentPageTurns` — which is only what has not been converted yet: turns
// merged in from `volume-data.json` that no cut-over has run over (on a
// provider that cannot carry history the cut-over only runs at start), served
// at once rather than after the next restart. One turn per (time, page), so a
// record turn and its converted event count once. The record's own turns alone
// stand for volumes history knows nothing about (or before it loads, or when
// IndexedDB is unavailable), so no stat ever goes empty. A record is only
// copied when its turns differ, and the copy is reused while neither side
// changes, so per-volume consumers keep their identity across emissions.
const projectedCopies = new WeakMap<VolumeData, { turns: PageTurn[]; copy: VolumeData }>();

/** The record's own turns plus the projected ones; the record's own array when nothing is added. */
function turnsWith(vol: VolumeData, projected: PageTurn[] | undefined): PageTurn[] {
  if (!projected || projected === vol.recentPageTurns) return vol.recentPageTurns;
  return vol.recentPageTurns.length === 0 ? projected : unionTurns(vol.recentPageTurns, projected);
}

/**
 * The record as the stats see it. Cached per (record, projection) identity,
 * the same record back when the projection adds nothing.
 */
function withProjectedTurns(vol: VolumeData, projected: PageTurn[] | undefined): VolumeData {
  if (!projected) return vol;
  const turns = turnsWith(vol, projected);
  if (turns === vol.recentPageTurns) return vol;
  const cached = projectedCopies.get(vol);
  if (cached?.turns === projected) return cached.copy;
  const copy = new VolumeData({ ...vol, recentPageTurns: turns });
  projectedCopies.set(vol, { turns: projected, copy });
  return copy;
}

/**
 * Projected turns minus those before the record's own forget horizon: a
 * "forget stats" from before reading history recorded `forget` events lives
 * only in the record (`forgotAt`), and another device may have converted the
 * forgotten turns into legacy events. Returns the same array when nothing is
 * hidden, so identity caching holds.
 */
const horizonFiltered = new WeakMap<PageTurn[], { horizon: number; turns: PageTurn[] }>();
function afterForgetHorizon(
  vol: VolumeData,
  turns: PageTurn[] | undefined
): PageTurn[] | undefined {
  if (!turns || !vol.forgotAt) return turns;
  const horizon = Date.parse(vol.forgotAt);
  const cached = horizonFiltered.get(turns);
  if (cached?.horizon === horizon) return cached.turns;
  const kept = turns.filter((turn) => turn[0] > horizon);
  const result = kept.length === turns.length ? turns : kept.length > 0 ? kept : undefined;
  if (result) horizonFiltered.set(turns, { horizon, turns: result });
  return result;
}

/**
 * Every device's turns for a volume: the record's own plus those history
 * projects for it once loaded (`legacyOnly`: from its legacy events only —
 * what the synced file must still carry; native views travel as history).
 */
export function projectedTurnsOf(
  volume: string,
  vol: VolumeData,
  { legacyOnly = false }: { legacyOnly?: boolean } = {}
): PageTurn[] {
  // Only the full projection is cached: it is what the `volumes` store serves,
  // and a legacy-only answer under the same record would evict its copy.
  if (legacyOnly) return turnsWith(vol, afterForgetHorizon(vol, getHistoryLegacyTurns(volume)));
  return withProjectedTurns(vol, afterForgetHorizon(vol, getHistoryTurns(volume))).recentPageTurns;
}

export const volumes = derived([_volumesInternal, historyTurns], ([$internal, $turns]) => {
  const out: Volumes = {};
  for (const [id, vol] of Object.entries($internal)) {
    if (vol.deletedOn) continue;
    out[id] = withProjectedTurns(vol, afterForgetHorizon(vol, $turns.get(id)));
  }
  return out;
});

export function initializeVolume(volume: string) {
  _volumesInternal.update((prev) => {
    const previous = prev[volume];
    return {
      ...prev,
      [volume]: new VolumeData({
        addedOn: new Date().toISOString(),
        // Replacing a "forget stats" tombstone: remember when, so a stale copy
        // on another device cannot merge the forgotten reading back in.
        forgotAt: previous?.deletedOn ?? previous?.forgotAt
      })
    };
  });
}

export function deleteVolume(volume: string) {
  let forgotten = false;
  _volumesInternal.update((prev) => {
    const existing = prev[volume];
    if (!existing) return prev; // Already gone or never existed
    forgotten = true;

    // Create tombstone with deletion timestamp.
    //
    // Deliberately WITHOUT `completedAt`: the tombstone is the user saying
    // "forget this volume's stats", and it syncs. Carrying a completion date on
    // it would resurrect the volume into every device's goal counts forever.
    // Past periods keep their number through the closed-period goal snapshots,
    // which freeze `completed` per period. Do not "fix" this by adding it.
    const tombstone = new VolumeData({
      deletedOn: new Date().toISOString(),
      // Keep metadata for sync identification
      series_uuid: existing.series_uuid,
      series_title: existing.series_title,
      volume_title: existing.volume_title,
      lastProgressUpdate: new Date().toISOString()
    });

    return {
      ...prev,
      [volume]: tombstone
    };
  });
  // Reading history: forgetting is an event, so every device's stats apply it.
  if (forgotten) void recordEvent({ kind: 'forget', volume, before: Date.now() });
}

export function clearVolumes() {
  _volumesInternal.set({});
}

export function clearOrphanedVolumeData(volumeIds: string[]) {
  const forgotten: string[] = [];
  _volumesInternal.update((prev) => {
    const updated = { ...prev };
    const now = new Date().toISOString();

    volumeIds.forEach((id) => {
      const existing = updated[id];
      if (existing) {
        forgotten.push(id);
        // Create tombstone instead of deleting
        updated[id] = new VolumeData({
          deletedOn: now,
          series_uuid: existing.series_uuid,
          series_title: existing.series_title,
          volume_title: existing.volume_title,
          lastProgressUpdate: now
        });
      }
    });

    return updated;
  });
  // Reading history: the same "forget these stats" as `deleteVolume`.
  const before = Date.now();
  for (const id of forgotten) void recordEvent({ kind: 'forget', volume: id, before });
}

type CompletionListener = (volumeUuid: string) => void;
const completionListeners = new Set<CompletionListener>();

/**
 * Called when a volume's `completed` flips false → true (via updateProgress or
 * markVolumeAsComplete). Returns an unregister function.
 */
export function registerCompletionListener(fn: CompletionListener): () => void {
  completionListeners.add(fn);
  return () => {
    completionListeners.delete(fn);
  };
}

function notifyCompletion(volumeUuid: string) {
  for (const fn of completionListeners) {
    try {
      fn(volumeUuid);
    } catch (error) {
      console.warn('[volume-data] completion listener failed:', error);
    }
  }
}

type CompletionHold = (volumeUuid: string) => boolean;
const completionHolds = new Set<CompletionHold>();
/** Completions kept back by a hold, announced (or dropped) at release. */
const heldCompletions = new Set<string>();

/**
 * While `hold(volume)` is true, a completion of that volume is kept instead of
 * announced (look-up visits: the AniList push waits until the visit ends, and
 * a look-up that came back restores the flag, so nothing goes). Returns an
 * unregister function.
 */
export function registerCompletionHold(hold: CompletionHold): () => void {
  completionHolds.add(hold);
  return () => {
    completionHolds.delete(hold);
  };
}

function announceCompletion(volumeUuid: string) {
  for (const hold of completionHolds) {
    let held = false;
    try {
      held = hold(volumeUuid);
    } catch (error) {
      console.warn('[volume-data] completion hold failed:', error);
    }
    if (held) {
      heldCompletions.add(volumeUuid);
      return;
    }
  }
  notifyCompletion(volumeUuid);
}

/** Announce a kept completion if the record is still completed; forget it either way. */
export function releaseHeldCompletion(volumeUuid: string): void {
  if (!heldCompletions.delete(volumeUuid)) return;
  if (get(_volumesInternal)[volumeUuid]?.completed) notifyCompletion(volumeUuid);
}

type PositionListener = (volumeUuid: string) => void;
const positionListeners = new Set<PositionListener>();

/**
 * Called after THIS device moved a volume's position: a real page turn, a
 * jump, a restart or an un-read. Not for a re-report of the page the reader
 * already shows, and not for `adoptPosition` (another device's news). Feeds
 * the `positions.json` push. Returns an unregister function.
 */
export function registerPositionListener(fn: PositionListener): () => void {
  positionListeners.add(fn);
  return () => {
    positionListeners.delete(fn);
  };
}

function notifyPosition(volumeUuid: string) {
  for (const fn of positionListeners) {
    try {
      fn(volumeUuid);
    } catch (error) {
      console.warn('[volume-data] position listener failed:', error);
    }
  }
}

/**
 * Has the reader started a fresh pass since this volume was last finished?
 *
 * The `completed` flag alone is a poor signal: it used to fall on any page
 * below the last-page window (it no longer does for a finished volume, see
 * `updateProgress`), on the reader-settings page input and on
 * `toggleHasCover`, so a bare false->true edge re-dated a volume finished in
 * 2025 the moment somebody paged back two pages and forward one in 2026 — and
 * that date decides which year's goal the volume counts toward.
 *
 * `hasFreshPassSince` is shared with the goals module's partial-credit rule on
 * purpose; see its doc comment for why they must answer alike.
 *
 * `undated` answers for a volume with no completion date to measure from:
 * true when it is about to be finished for the first time (this IS the first
 * pass), false when asking whether a finished-but-undated volume is being
 * read again (nothing says since when, so it stays finished).
 */
function startedFreshPassSince(
  volume: string,
  volumeData: VolumeData,
  sinceIso: string | undefined,
  referencePage: number,
  undated = true
): boolean {
  if (!sinceIso) return undated;
  const since = Date.parse(sinceIso);
  if (Number.isNaN(since)) return undated;

  // Reading history's turns once loaded (every device's), else the record's own.
  const turns = projectedTurnsOf(volume, volumeData);
  return hasFreshPassSince(turns, since, referencePage);
}

/**
 * How long a finish stays the reader's to take back by paging away from the
 * end (`updateProgress`): one visit's gap. An undated finish (from before
 * completion dates, or marked on a device that lost the date) has settled.
 */
export const FINISH_SETTLE_MS = VISIT_GAP_MS;

/**
 * Does leaving the page of `record` take its finish back? One of its own that
 * has not settled: yes. One taken over from another device (`finishClearedAt`):
 * only from the volume's end, for anywhere else it was not reached here.
 */
function takesFinishBack(record: VolumeData, now: number, pageCount?: number): boolean {
  if (!record.completed || !record.completedAt) return false;
  const reachedHere =
    !record.finishClearedAt || (!!pageCount && isVolumeComplete(record.progress, pageCount));
  return reachedHere && now - Date.parse(record.completedAt) < FINISH_SETTLE_MS;
}

/**
 * The finish after moving to a position another device reached at `readAt`. One
 * the record holds stays. Before the end it is borrowed from here on, until that
 * device's own record tells (`mergeFinish`): it may have un-read the volume.
 * Where the end is unknown (`completed` undefined, a closed volume) nothing
 * changes, unless it is a finish of the pages there were then (`finishedPages`):
 * there may be more by now, so that one is borrowed too. The volume's end finishes
 * it, but the date is a guess (`finishGuessedAt`): such a finish is never carried
 * over to another record.
 */
function finishByPosition(
  current: VolumeData,
  completed: boolean | undefined,
  readAt: number,
  total?: PageTotal
) {
  if (!completed) {
    const borrows = current.completed && (completed === false || !!current.finishedPages);
    // Without a date no other record could take it back.
    if (borrows && !current.completedAt) {
      return { completed: false, finishClearedAt: new Date(0).toISOString() };
    }
    return borrows
      ? { finishClearedAt: new Date(0).toISOString(), finishGuessedAt: undefined }
      : { finishClearedAt: clearedAtOf(current) };
  }
  const finishedPages = finishedPagesAfter(current, completed, total);
  if (current.completedAt) return { completed, finishClearedAt: undefined, finishedPages };
  const guess = new Date(readAt).toISOString();
  return {
    completed,
    completedAt: guess,
    finishClearedAt: clearedAtOf(current),
    finishGuessedAt: guess,
    finishedPages
  };
}

/**
 * The reader's position report: the page on screen, the characters through it,
 * and whether that is the end of the volume (`completed`).
 *
 * `total` is the volume's length when the caller knows it (the reader's
 * page turns). Without it a finished volume can only stay finished: callers
 * that merely move the page (the cover toggle, the page input) pass none.
 *
 * A FINISHED VOLUME STAYS FINISHED when the reader pages back in it (#304).
 * Going back to check a scene in a volume read last month used to drop the
 * flag and the characters with it: the volume jumped back into "Currently
 * Reading", its series to the front of the catalog, the re-read prompt and
 * the series' read count stopped seeing it as read, and the next flip to the
 * end (or "Mark as read") re-dated it into the current goal period. The page
 * still moves — the reader stands where the user left it — but the flag and
 * the pass's characters hold until the reader is genuinely reading the volume
 * again (`hasFreshPassSince` against the page count: one stretch of reading,
 * begun in its first half, through a quarter of its pages since it was
 * finished — look-ups on separate visits never add up to one). Only the explicit
 * un-reads (Mark as unread, Restart series, forget), which return the page to
 * 0, end a finish otherwise.
 *
 * A finish holds once it has settled (`FINISH_SETTLE_MS`). Paging back
 * within minutes of reaching the end takes the finish back, as it always did: the
 * end reached by a slip of the slider, or by a look-up visit that may still be
 * restored (its held completion is then never announced). It keeps its date
 * either way, and only a fresh pass re-dates it.
 *
 * `mark`: the move is "Mark as read" / "Mark as unread" (`BeforeMark`).
 */
export function updateProgress(
  volume: string,
  progress: number,
  chars?: number,
  completed = false,
  total?: PageTotal,
  mark = false
) {
  const pageCount = total && pagesNow(total);
  let becameCompleted = false;
  let moved = false;
  _volumesInternal.update((prev) => {
    const currentVolume = judgedByPages(prev[volume] || new VolumeData(), total);
    const nowIso = new Date().toISOString();

    // No page turn is written any more (phase 2b): the reader records each view
    // as a reading-history event, which syncs per device and is projected back
    // into turns for the stats (`volumes`).

    // Lazy metadata population: If metadata is missing, fetch it asynchronously
    // This ensures stats pages work even if IndexedDB is later deleted
    if (!currentVolume.series_uuid && browser) {
      enrichVolumeDataWithMetadata(volume, currentVolume)
        .then((enriched) => {
          if (enriched.series_uuid) {
            _volumesInternal.update((vols) => ({
              ...vols,
              [volume]: new VolumeData({
                ...(vols[volume] || currentVolume),
                series_uuid: enriched.series_uuid,
                series_title: enriched.series_title,
                volume_title: enriched.volume_title
              })
            }));
          }
        })
        .catch((err) => {
          console.warn(`Failed to enrich metadata for ${volume}:`, err);
        });
    }

    // Paged back in a finished volume: still finished unless a re-read is under
    // way. Page 0 is the explicit un-read (`markVolumeAsUnread`).
    const takenBack = !completed && takesFinishBack(currentVolume, Date.parse(nowIso), pageCount);
    const keepsFinish =
      !completed &&
      currentVolume.completed &&
      progress > 0 &&
      !takenBack &&
      !(
        pageCount &&
        startedFreshPassSince(volume, currentVolume, currentVolume.completedAt, pageCount, false)
      );
    const finished = completed || keepsFinish;

    // The reader reports the page it shows when a volume opens, and again on
    // layout changes. A report of the position the record already holds is
    // not a position change: stamping it would make an opened-but-unread
    // device the "newest" position and drag the device that actually read on
    // back to it at the next sync — the device-swap bug.
    //
    // Judged on the page and the flag ONLY. The chars are this device's own
    // count up to that page, and an adopted position (`adoptPosition`) stores
    // the other device's count, so a same-page report — the page input set to
    // the page shown, the scroll reader's edge nav at the last page — would
    // otherwise re-stamp the record over the real reader's without a turn.
    // On an unchanged page the stored chars stay.
    if (
      prev[volume] &&
      progress === currentVolume.progress &&
      finished === currentVolume.completed
    ) {
      return prev;
    }
    moved = true;

    /*
     * A completion is NEW — dated now and announced — for a GENUINE pass only:
     * the flag rising from a volume never finished, or the end of a fresh pass
     * through one finished before (`startedFreshPassSince`, which also answers
     * for a volume whose flag fell while it was being read again).
     *
     * Reaching the end again after a look back is not one. Neither was the bare
     * false->true edge before the flag held: "tap back twice, forward once" in
     * a volume finished last year re-dated it into this year's goal, the
     * original date gone from every device after the next sync. Write-once was
     * no better in the other direction: a real cover-to-cover re-read kept its
     * old date and counted for nothing.
     */
    // Against the page count when the caller knows it, as the flag above and
    // the goals' partial credit measure: the completing page may be the
    // second-to-last, and a quarter of it can be one page less than a quarter
    // of the volume — a revisit the flag held, re-dated on the next turn.
    const newCompletion =
      completed &&
      startedFreshPassSince(
        volume,
        currentVolume,
        currentVolume.completedAt,
        pageCount ?? progress,
        !currentVolume.completed
      );
    becameCompleted = completed && (!currentVolume.completed || newCompletion);

    return {
      ...prev,
      [volume]: new VolumeData({
        ...currentVolume,
        progress,
        // A look back takes none of the pass's characters back.
        chars: keepsFinish
          ? Math.max(currentVolume.chars, chars ?? 0)
          : (chars ?? currentVolume.chars),
        completed: finished,
        /*
         * `completed: false` NEVER clears the date here. `updateProgress`'s
         * `completed` parameter defaults to false and two callers pass only
         * three arguments — `toggleHasCover` in Reader.svelte and the
         * page-number input in ReaderSettings.svelte — so a false here
         * frequently means "the caller said nothing", not "the user un-read
         * this". The three paths that genuinely un-read a volume clear it.
         *
         * Nor is a date ever made up for a finish that has none (from before
         * completion dates, after the one-time backfill): reaching the end of
         * it again is not when it was read, and today's date would pile it
         * into the current goal period. A first finish is a new completion.
         */
        completedAt: newCompletion ? nowIso : currentVolume.completedAt,
        finishClearedAt: completed
          ? undefined
          : currentVolume.completed && !finished
            ? nowIso
            : clearedAtOf(currentVolume),
        beforeMark: mark
          ? (currentVolume.beforeMark ?? { ...currentVolume, unread: !completed })
          : undefined,
        finishedPages: finishedPagesAfter(currentVolume, completed, total),
        lastProgressUpdate: nowIso
      })
    };
  });

  if (moved) notifyPosition(volume);
  if (becameCompleted) announceCompletion(volume);
}

/**
 * `record`, as the pages there are now judge it. A finish of fewer (`finishedPages`: the
 * folder was still being filled) was one of a part. It goes, with its date, and nothing later
 * is taken back with it: another device may have read to the real end. A place beyond that part
 * and at the end now is that reading, a finish of its own.
 */
function judgedByPages(record: VolumeData, total: PageTotal | undefined): VolumeData {
  const { progress, finishedPages, completedAt, finishClearedAt, finishGuessedAt } = record;
  if (!total || !finishedPages || pagesNow(total) <= finishedPages) return record;
  const atEnd = isVolumeComplete(progress, pagesNow(total));
  if (atEnd && progress <= finishedPages) return record;
  // The count is that of an earlier finish: a guess beside it, at the end now, stands.
  const guess = finishGuessedAt !== completedAt ? stampMs(finishGuessedAt) : 0;
  const unfinished = new VolumeData({
    ...record,
    completed: false,
    completedAt: undefined,
    finishedPages: undefined,
    finishClearedAt: new Date(
      Math.max(stampMs(completedAt), stampMs(finishClearedAt))
    ).toISOString()
  });
  if (!atEnd) return unfinished;
  const readAt = guess || stampMs(record.lastProgressUpdate);
  return new VolumeData({ ...unfinished, ...finishByPosition(unfinished, true, readAt, total) });
}

/**
 * The volume is open and has these pages: judge its finish by them ({@link judgedByPages}).
 * No page was turned: the stamp moves just past the record it replaces, so that reading done
 * on any device since still wins the merge. True when that leaves it unfinished.
 */
export function reopenGrownVolume(volume: string, total: PageTotal): boolean {
  const record = get(_volumesInternal)[volume];
  const judged = record && judgedByPages(record, total);
  if (judged === record) return false;
  const lastProgressUpdate = new Date(stampMs(record.lastProgressUpdate) + 1).toISOString();
  _volumesInternal.update((prev) => ({
    ...prev,
    [volume]: new VolumeData({ ...judged, lastProgressUpdate })
  }));
  return !judged.completed;
}

/**
 * `finishedPages` once `current` got a finish, or none. Only a folder that may
 * still be filled leaves one. A finish of more pages, or of the whole volume, stays
 * one: the end of a part of it, reached again, must not leave a count that takes
 * that finish back later.
 */
function finishedPagesAfter(current: VolumeData, finished: boolean, total?: PageTotal) {
  if (!finished) return current.finishedPages;
  if (typeof total !== 'object') return undefined;
  const held = current.completed || current.completedAt ? (current.finishedPages ?? Infinity) : 0;
  return held > total.soFar ? current.finishedPages : total.soFar;
}

/**
 * Put a position back as it was, with the given stamp (look-up visits: the
 * visit claimed nothing). Drops a completion the visit held. Notifies position
 * listeners only when `announce` — a restore with the record's own old stamp
 * has nothing to push. False for a missing or deleted ("forget stats") record.
 */
export function restoreVolumePosition(
  volume: string,
  snapshot: Pick<
    VolumeData,
    | 'progress'
    | 'chars'
    | 'completed'
    | 'completedAt'
    | 'finishClearedAt'
    | 'finishedPages'
    | 'finishGuessedAt'
    | 'beforeMark'
  >,
  stamp: number,
  options: { announce: boolean }
): boolean {
  let restored = false;
  _volumesInternal.update((prev) => {
    const current = prev[volume];
    if (!current || current.deletedOn) return prev;
    restored = true;
    return {
      ...prev,
      [volume]: new VolumeData({
        ...current,
        progress: snapshot.progress,
        chars: snapshot.chars,
        completed: snapshot.completed,
        completedAt: snapshot.completedAt,
        finishClearedAt: snapshot.finishClearedAt,
        finishedPages: snapshot.finishedPages,
        finishGuessedAt: snapshot.finishGuessedAt,
        beforeMark: snapshot.beforeMark,
        lastProgressUpdate: new Date(stamp).toISOString()
      })
    };
  });
  if (!restored) return false;
  heldCompletions.delete(volume);
  if (options.announce) notifyPosition(volume);
  return true;
}

/**
 * The "Jump" answer to a cross-device position offer (phase 2c): move to the
 * page another device stopped on. A user action, so it carries a fresh stamp
 * and wins the next merge — but it is not reading: no page view, and no
 * completion notice (a `completed` it brings along is only recorded). It takes
 * a finish back only where paging back would (`total` as there).
 */
export function jumpToPosition(
  volume: string,
  progress: number,
  chars: number,
  completed: boolean,
  /** When that reading happened: a completion it brings is dated then, not now. */
  readAt: number = Date.now(),
  total?: PageTotal
) {
  _volumesInternal.update((prev) => {
    const current = judgedByPages(prev[volume] || new VolumeData(), total);
    const nowIso = new Date().toISOString();
    const takenBack =
      !completed && takesFinishBack(current, Date.parse(nowIso), total && pagesNow(total));
    return {
      ...prev,
      [volume]: new VolumeData({
        ...current,
        progress,
        chars,
        ...(takenBack
          ? { completed: false, finishClearedAt: nowIso }
          : finishByPosition(current, completed, readAt, total)),
        beforeMark: undefined,
        lastProgressUpdate: nowIso
      })
    };
  });
  notifyPosition(volume);
}

/**
 * Take a position another device set (`positions.json`), WITH ITS STAMP: this
 * device did not move it now, so it must not out-rank a later turn made on the
 * device that did. A no-op (false) unless `setAt` is strictly newer than the
 * local stamp, for a deleted ("forget stats") record, and for a closed volume
 * with a finish of its own or a guessed one, of all its pages. Reading, not a user
 * action here: no page view, no completion notice, no position notice.
 */
export function adoptPosition(
  volume: string,
  page: number,
  chars: number,
  /** Whether that is the volume's end; undefined = unknown. Either way a finish stays. */
  completed: boolean | undefined,
  setAt: number,
  total?: PageTotal
): boolean {
  // A closed volume finished here, or guessed so, stays on its page. On the other
  // device's page and stamp the finish would tie with that device's record, which may
  // have taken it back, and win. The full sync brings that record, page and all. A
  // finish of a part (`finishedPages`) is borrowed from then on, and wins no such tie.
  const held = get(_volumesInternal)[volume];
  const keepsPage = held && !held.finishedPages && (ownsFinish(held) || held.finishGuessedAt);
  if (completed === undefined && keepsPage) return false;
  let adopted = false;
  _volumesInternal.update((prev) => {
    const current = judgedByPages(prev[volume] || new VolumeData(), total);
    if (current.deletedOn) return prev;
    const stamp = Date.parse(current.lastProgressUpdate);
    if (!(setAt > (Number.isNaN(stamp) ? 0 : stamp))) return prev;
    adopted = true;
    return {
      ...prev,
      [volume]: new VolumeData({
        ...current,
        progress: page,
        chars,
        ...finishByPosition(current, completed, setAt, total),
        beforeMark: undefined,
        lastProgressUpdate: new Date(setAt).toISOString()
      })
    };
  });
  return adopted;
}

/**
 * Re-apply a restart another device made that this position never saw (phase
 * 2c: a reset wins). The pass the restart ended was archived where it happened
 * (the merge keeps both sides' `archivedReads`); the reading since, done
 * without seeing the restart, is archived here. Fresh `lastProgressUpdate`,
 * so the zeroed record wins the next merge.
 *
 * `readThrough` — the missed reading's final view (`PositionPlan.reset.through`)
 * — is the archive's `at`, NOT this device's clock: the merge unions archives
 * by `at`, and more than one device re-applies the same restart (the stale
 * device before its answer reaches anyone; the restarting device at its next
 * sync, where the stale record still wins). Under one stamp the union keeps
 * the pass once; under two it was counted twice in lifetime stats and goals,
 * permanently. An archive already made under that stamp is replaced, so a
 * second application on one device never adds a pass either.
 */
export function applyMissedRestart(volume: string, readThrough: number) {
  let restarted = false;
  _volumesInternal.update((prev) => {
    const current = prev[volume];
    if (!current || current.deletedOn) return prev;
    restarted = true;
    const now = Date.now();
    // This device read on without seeing the restart: that pass is real reading
    // (and may have finished the volume), so it is archived like any restarted
    // pass, its completion date with it.
    const archived =
      current.progress > 0 || current.completed
        ? [
            ...current.archivedReads.filter((read) => read.at !== readThrough),
            {
              at: readThrough,
              pages: current.progress,
              chars: current.chars,
              completed: current.completed,
              ...(current.completedAt ? { completedAt: current.completedAt } : {})
            }
          ].sort((a, b) => a.at - b.at)
        : current.archivedReads;
    return {
      ...prev,
      [volume]: new VolumeData({
        ...current,
        archivedReads: archived,
        progress: 0,
        chars: 0,
        completed: false,
        completedAt: undefined,
        finishClearedAt: new Date(now).toISOString(),
        beforeMark: undefined,
        lastProgressUpdate: new Date(now).toISOString()
      })
    };
  });
  if (restarted) notifyPosition(volume);
}

/**
 * A deliberate position change from outside the reader settles any pending
 * cross-device position offer up to now (phase 2c): otherwise a page another
 * device stopped on would be offered back against the user's own choice.
 */
function settlePositionOffers(volume: string, page: number): void {
  const now = Date.now();
  void recordEvent({ kind: 'position', volume, answer: 'stay', through: now, page }, now);
}

export function markVolumeAsComplete(volumeUuid: string, pageCount: number, totalChars?: number) {
  updateProgress(volumeUuid, pageCount, totalChars, true, undefined, true);
  settlePositionOffers(volumeUuid, pageCount);
}

export function markVolumeAsUnread(volumeUuid: string) {
  // `updateProgress` deliberately preserves `completedAt` on a false flag (see
  // the comment there). This is the explicit un-read, so it clears the date —
  // and rides the fresh `lastProgressUpdate` that call just wrote, so the
  // clear wins the next merge.
  updateProgress(volumeUuid, 0, 0, false, undefined, true);
  settlePositionOffers(volumeUuid, 0);
  _volumesInternal.update((prev) => {
    const current = prev[volumeUuid];
    if (!current || current.deletedOn) return prev;
    return {
      ...prev,
      [volumeUuid]: new VolumeData({
        ...current,
        completedAt: undefined,
        // Also where no finish is known here: another device may hold one.
        finishClearedAt: new Date().toISOString()
      })
    };
  });
}

/**
 * "Restart series": archive each volume's current read (progress/chars/completed)
 * onto `archivedReads`, then reset it to the start. Reading history
 * (recentPageTurns, sessions, timeReadInMinutes) is untouched. Volumes with no
 * progress are skipped; unknown UUIDs are not created.
 */
export function archiveAndResetVolumes(volumeUuids: string[]) {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const archived: string[] = [];
  _volumesInternal.update((prev) => {
    const updated = { ...prev };
    for (const uuid of volumeUuids) {
      const existing = updated[uuid];
      if (!existing || existing.deletedOn) continue;
      if (existing.progress <= 0 && !existing.completed) {
        // Marked unread: no pass to archive, but the next edit starts a new
        // one. The position does not move, so it keeps its stamp.
        if (existing.beforeMark) {
          updated[uuid] = new VolumeData({ ...existing, beforeMark: undefined });
        }
        continue;
      }
      archived.push(uuid);
      updated[uuid] = new VolumeData({
        ...existing,
        archivedReads: [
          ...existing.archivedReads,
          {
            at: now,
            pages: existing.progress,
            chars: existing.chars,
            completed: existing.completed,
            // The pass keeps the date it was actually finished on, so a period
            // that already counted it goes on counting it after the restart.
            ...(existing.completedAt ? { completedAt: existing.completedAt } : {})
          }
        ],
        progress: 0,
        chars: 0,
        completed: false,
        completedAt: undefined,
        finishClearedAt: nowIso,
        beforeMark: undefined,
        lastProgressUpdate: nowIso
      });
    }
    return updated;
  });
  // Reading history: a new read pass of each archived volume starts here.
  for (const uuid of archived) void recordEvent({ kind: 'restart', volume: uuid }, now);
  for (const uuid of archived) notifyPosition(uuid);
}

// Save internal store (including tombstones) to localStorage.
// Skip the synchronous initial emission on module import to avoid immediately
// re-serializing and writing back the exact JSON we just parsed.
let _volumesPersistedInit = false;
_volumesInternal.subscribe((volumes) => {
  if (!_volumesPersistedInit) {
    _volumesPersistedInit = true;
    return;
  }
  if (browser) {
    const serializedVolumes = volumes
      ? Object.fromEntries(Object.entries(volumes).map(([key, value]) => [key, value.toJSON()]))
      : {};
    try {
      window.localStorage.setItem('volumes', JSON.stringify(serializedVolumes));
    } catch (error) {
      // Quota or a blocked storage: the in-memory store and the next sync
      // still hold the data, and a throw here would break every store update.
      warnPersistFailureOnce(error);
    }
  }
});

let persistFailureWarned = false;
function warnPersistFailureOnce(error: unknown): void {
  if (persistFailureWarned) return;
  persistFailureWarned = true;
  console.warn('[volume-data] could not save to localStorage:', error);
}

export const progress = derived(volumes, ($volumes) => {
  const progress: Progress = {};

  if ($volumes) {
    Object.keys($volumes).forEach((key) => {
      progress[key] = $volumes[key].progress;
    });
  }

  return progress;
});

export const volumeSettings = derived(volumes, ($volumes) => {
  const settings: Record<string, VolumeSettings> = {};

  if ($volumes) {
    Object.keys($volumes).forEach((key) => {
      settings[key] = $volumes[key].settings;
    });
  }

  return settings;
});

// Effective settings that merge volume-specific overrides with current global defaults
// Uses custom readable with deep equality check to prevent re-renders when timer updates
// (which modifies volumes but not settings)
export const effectiveVolumeSettings = readable(
  {} as Record<string, { rightToLeft: boolean; hasCover: boolean }>,
  (set) => {
    let previousEffective: Record<string, { rightToLeft: boolean; hasCover: boolean }> = {};

    const unsubscribe = derived([volumes, globalSettings], ([$volumes, $globalSettings]) => {
      const effective: Record<string, { rightToLeft: boolean; hasCover: boolean }> = {};

      if ($volumes) {
        Object.keys($volumes).forEach((key) => {
          const volumeSettings = $volumes[key].settings;
          effective[key] = {
            rightToLeft: volumeSettings.rightToLeft ?? $globalSettings.volumeDefaults.rightToLeft,
            hasCover: volumeSettings.hasCover ?? $globalSettings.volumeDefaults.hasCover
          };
        });
      }

      return effective;
    }).subscribe((effective) => {
      // Only emit if settings actually changed
      if (!settingsEqual(previousEffective, effective)) {
        previousEffective = effective;
        set(effective);
      }
    });

    return unsubscribe;
  }
);

export function updateVolumeSetting(volume: string, key: VolumeSettingsKey, value: any) {
  _volumesInternal.update((prev) => {
    const currentVolume = prev[volume] || new VolumeData();
    return {
      ...prev,
      [volume]: new VolumeData({
        ...currentVolume,
        settings: {
          ...currentVolume.settings,
          [key]: value
        }
      })
    };
  });
  // The paged viewport re-applies its base when volume settings change
  // (rightToLeft/hasCover flow into its props).
}

/**
 * Calculate pages read within a specific time period
 * @param pageTurns - Array of page turn data [timestamp_ms, page_number, char_count]
 * @param periodStartTimestamp - Timestamp (ms) when the period started
 * @returns Number of unique pages read since the period started
 */
export function calculatePagesReadInPeriod(
  pageTurns: PageTurn[],
  periodStartTimestamp: number
): number {
  // Filter page turns to only those since the period started
  const recentTurns = pageTurns.filter(([timestamp]) => timestamp >= periodStartTimestamp);

  // Count unique pages (use Set to deduplicate)
  const uniquePages = new Set(recentTurns.map(([, pageNumber]) => pageNumber));

  return uniquePages.size;
}

// mangaStats moved to series page to avoid circular dependency with currentSeries
// volumeStats moved to Timer component to avoid circular dependency with currentVolume
