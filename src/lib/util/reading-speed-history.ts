import type { VolumeMetadata } from '#lib/types/index.js';
import { updateVolumeMetadata, type VolumeData } from '#lib/settings/volume-data.js';

export interface VolumeSpeedData {
  volumeId: string;
  volumeTitle: string;
  seriesTitle: string;
  seriesId: string;
  completionDate: Date;
  durationMinutes: number;
  charsRead: number;
  charsPerMinute: number;
  // Note: thumbnail is loaded separately from volume_thumbnails table

  // Badges
  isPersonalBest: boolean;
  isSlowest: boolean;
  percentVsAverage: number; // e.g., +15 or -5
  percentVsSeriesAvg?: number;
  isMilestone?: number; // 1, 5, 10, 25, 50, 100
}

/**
 * A row of the "Completed Volumes" table: any completed volume, `null` where a
 * figure is unknown. Only a `VolumeSpeedData` row enters speed figures.
 */
export interface CompletedVolumeRow extends Pick<
  VolumeSpeedData,
  'volumeId' | 'volumeTitle' | 'seriesTitle' | 'seriesId'
> {
  completionDate: Date | null;
  durationMinutes: number | null;
  charsRead: number | null;
  charsPerMinute: number | null;
  percentVsAverage: number | null;
  /** Why the volume is not among the speed figures; absent when it is. */
  untrackedReason?: string;
}

export type CompletedVolumeColumn = 'dateFinished' | 'speed' | 'series' | 'volume' | 'duration';

/**
 * A volume's time and characters as the stats count them — from reading
 * history plus its pre-history baseline (`figuresFor` in the stats store).
 */
export type FiguresOf = (
  volumeId: string,
  data: Record<string, any>
) => { timeMs: number; chars: number; skippedChars: number };

export interface ReadingSpeedStats {
  totalTimeMinutes: number;
  /** Characters on pages only skimmed past (never counted as read). */
  totalSkippedChars: number;
  averageSpeed: number;
  currentSpeed: number;
  volumesCompleted: number;
  totalCharsRead: number;
  speedTrend: number; // Percentage change
  speedTrendLabel: string; // "improving", "declining", "stable"

  // Achievements
  badges: string[];
}

export interface SeriesSpeedInfo {
  seriesId: string;
  seriesTitle: string;
  averageSpeed: number;
  volumeCount: number;
  speedImprovement: number; // First volume to latest
  mostRecentDate: Date; // Most recent completion date for sorting
}

// Filter out garbage dates (before 2005 - app didn't exist then)
const EARLIEST_VALID_DATE = new Date('2005-01-01').getTime();

/** Faster than this was marked as read or flipped through, not read. */
const MAX_PLAUSIBLE_CPM = 1000;

/**
 * Process volumes data into speed history data
 *
 * `completions` says which volumes are completed and when (`completionsByVolume`).
 */
export function processVolumeSpeedData(
  volumesData: Record<string, any>,
  catalog: VolumeMetadata[],
  figuresOf: FiguresOf,
  completions: ReadonlyMap<string, number | null>
): VolumeSpeedData[] {
  const completed: VolumeSpeedData[] = [];

  // Build a lookup map for catalog data
  const catalogMap = new Map<string, VolumeMetadata>();
  catalog.forEach((vol) => {
    catalogMap.set(vol.volume_uuid, vol);
  });

  // Process each completed volume
  // Follow same filtering rules as calculateReadingSpeed() in reading-speed.ts
  for (const [volumeId, data] of Object.entries(volumesData)) {
    const completedOn = completions.get(volumeId);
    if (completedOn === undefined) {
      continue;
    }

    const figures = figuresOf(volumeId, data);

    // Must have character data
    if (figures.chars === 0) {
      continue;
    }

    const timeInMinutes = figures.timeMs / 60_000;

    // Must have time data
    if (timeInMinutes === 0) {
      continue;
    }

    // Calculate CPM and filter out unreasonably fast reads
    // This filters out volumes that were marked as read without actually reading them
    const cpm = figures.chars / timeInMinutes;
    if (cpm <= 0 || cpm > MAX_PLAUSIBLE_CPM) {
      continue;
    }

    const completionDate = new Date(completedOn ?? 0);

    // Filter out garbage dates (epoch tricks from before app existed)
    if (completionDate.getTime() < EARLIEST_VALID_DATE) {
      continue;
    }

    // First try to use metadata from progress data itself (synced from cloud)
    // If missing, fall back to catalog lookup (IndexedDB)
    // Only use placeholders as last resort
    let volumeTitle = data.volume_title;
    let seriesTitle = data.series_title;
    let seriesId = data.series_uuid;

    // If metadata is missing from progress data, try catalog and save it
    if (!volumeTitle || !seriesTitle || !seriesId) {
      const volumeInfo = catalogMap.get(volumeId);
      volumeTitle = volumeTitle || volumeInfo?.volume_title || `Volume ${volumeId.slice(0, 8)}...`;
      seriesTitle = seriesTitle || volumeInfo?.series_title || '[Missing Series Info]';
      seriesId = seriesId || volumeInfo?.series_uuid || 'missing-series-info';

      // Save to progress data for existing users (one-time enrichment), never
      // to a record this page only reads because it was finished once.
      if (volumeInfo && data.completed) {
        updateVolumeMetadata(
          volumeId,
          volumeInfo.series_uuid,
          volumeInfo.series_title,
          volumeInfo.volume_title
        );
      }
    }

    completed.push({
      volumeId,
      volumeTitle,
      seriesTitle,
      seriesId,
      completionDate,
      durationMinutes: timeInMinutes,
      charsRead: figures.chars,
      charsPerMinute: cpm,
      isPersonalBest: false,
      isSlowest: false,
      percentVsAverage: 0
    });
  }

  // Sort by completion date (newest first)
  completed.sort((a, b) => b.completionDate.getTime() - a.completionDate.getTime());

  // Calculate average speed
  const avgSpeed = completed.reduce((sum, v) => sum + v.charsPerMinute, 0) / completed.length;

  // Find fastest and slowest
  const fastest = Math.max(...completed.map((v) => v.charsPerMinute));
  const slowest = Math.min(...completed.map((v) => v.charsPerMinute));

  // Assign badges and stats
  completed.forEach((vol, index) => {
    vol.isPersonalBest = vol.charsPerMinute === fastest;
    vol.isSlowest = vol.charsPerMinute === slowest;
    vol.percentVsAverage = ((vol.charsPerMinute - avgSpeed) / avgSpeed) * 100;

    // Milestone badges (1st, 5th, 10th, 25th, 50th, 100th from the END since sorted newest first)
    const position = completed.length - index;
    if ([1, 5, 10, 25, 50, 100].includes(position)) {
      vol.isMilestone = position;
    }
  });

  // Calculate series averages and assign series-level comparisons
  const seriesMap = new Map<string, VolumeSpeedData[]>();
  completed.forEach((vol) => {
    if (!seriesMap.has(vol.seriesId)) {
      seriesMap.set(vol.seriesId, []);
    }
    seriesMap.get(vol.seriesId)!.push(vol);
  });

  seriesMap.forEach((vols, seriesId) => {
    const seriesAvg = vols.reduce((sum, v) => sum + v.charsPerMinute, 0) / vols.length;
    vols.forEach((vol) => {
      vol.percentVsSeriesAvg = ((vol.charsPerMinute - seriesAvg) / seriesAvg) * 100;
    });
  });

  return completed;
}

/**
 * Every completed volume, newest first and undated last: the speed rows as they
 * are, plus a row for each volume `processVolumeSpeedData` could not use, saying
 * why. Read only: it never writes a title back to a record.
 */
export function listCompletedVolumes(
  speedRows: VolumeSpeedData[],
  volumesData: Record<string, VolumeData>,
  catalog: VolumeMetadata[],
  figuresOf: FiguresOf,
  completions: ReadonlyMap<string, number | null>
): CompletedVolumeRow[] {
  const tracked = new Set(speedRows.map((row) => row.volumeId));
  const catalogMap = new Map(catalog.map((vol) => [vol.volume_uuid, vol]));
  const rows: CompletedVolumeRow[] = [...speedRows];

  for (const [volumeId, completedOn] of completions) {
    if (tracked.has(volumeId)) continue;
    const data = volumesData[volumeId];
    const info = catalogMap.get(volumeId);
    const { timeMs, chars } = figuresOf(volumeId, data);
    const minutes = timeMs / 60_000;
    const cpm = chars > 0 && minutes > 0 ? chars / minutes : null;

    let untrackedReason = 'Finish date unknown';
    if (!chars && !minutes) untrackedReason = 'No reading recorded';
    else if (!chars) untrackedReason = 'No characters recorded';
    else if (!minutes) untrackedReason = 'No reading time recorded';
    else if (cpm! > MAX_PLAUSIBLE_CPM) untrackedReason = 'Too fast to count';

    rows.push({
      volumeId,
      volumeTitle: data.volume_title || info?.volume_title || `Volume ${volumeId.slice(0, 8)}...`,
      seriesTitle: data.series_title || info?.series_title || '[Missing Series Info]',
      seriesId: data.series_uuid || info?.series_uuid || 'missing-series-info',
      completionDate:
        completedOn !== null && completedOn >= EARLIEST_VALID_DATE ? new Date(completedOn) : null,
      durationMinutes: minutes || null,
      charsRead: chars || null,
      charsPerMinute: cpm !== null && cpm <= MAX_PLAUSIBLE_CPM ? cpm : null,
      percentVsAverage: null,
      untrackedReason
    });
  }

  return sortCompletedVolumes(rows, 'dateFinished', 'desc');
}

/** The table's order for a column. An unknown value is last in both directions. */
export function sortCompletedVolumes<T extends CompletedVolumeRow>(
  rows: T[],
  column: CompletedVolumeColumn,
  direction: 'asc' | 'desc'
): T[] {
  const sign = direction === 'asc' ? 1 : -1;
  if (column === 'series' || column === 'volume') {
    const title = column === 'series' ? 'seriesTitle' : 'volumeTitle';
    return [...rows].sort((a, b) => sign * a[title].localeCompare(b[title]));
  }

  const valueOf = (row: T): number | null =>
    column === 'speed'
      ? row.charsPerMinute
      : column === 'duration'
        ? row.durationMinutes
        : (row.completionDate?.getTime() ?? null);
  return [...rows].sort((a, b) => {
    const x = valueOf(a);
    const y = valueOf(b);
    if (x === null || y === null) return Number(x === null) - Number(y === null);
    return sign * (x - y);
  });
}

/**
 * Calculate overall reading speed statistics
 *
 * `completedCount` is every completed volume (`completionsByVolume`), for the
 * volume-count achievements; `volumesCompleted` counts the speed-tracked ones.
 */
export function calculateReadingSpeedStats(
  volumeData: VolumeSpeedData[],
  currentPersonalizedSpeed: number,
  allVolumesData: Record<string, any>,
  figuresOf: FiguresOf,
  completedCount: number,
  isSpeedPersonalized: boolean = true
): ReadingSpeedStats {
  // Aggregate stats from ALL volumes
  let allCharsRead = 0;
  let allVolumesTime = 0;
  let allSkipped = 0;

  for (const [volumeId, data] of Object.entries(allVolumesData)) {
    // Skip entries with empty/invalid volume IDs (bug from null timer)
    if (!volumeId) continue;

    const figures = figuresOf(volumeId, data);
    allVolumesTime += figures.timeMs / 60_000;
    // Count chars from ALL volumes (not just completed)
    allCharsRead += figures.chars;
    allSkipped += figures.skippedChars;
  }

  if (completedCount === 0 && allCharsRead === 0 && allVolumesTime === 0) {
    return {
      totalTimeMinutes: 0,
      totalSkippedChars: allSkipped,
      averageSpeed: 0,
      currentSpeed: currentPersonalizedSpeed,
      volumesCompleted: 0,
      totalCharsRead: 0,
      speedTrend: 0,
      speedTrendLabel: 'stable',
      badges: []
    };
  }

  // Use totals from all volumes (not just completed)
  const totalTime = allVolumesTime;
  const totalChars = allCharsRead;
  const avgSpeed =
    volumeData.length > 0
      ? volumeData.reduce((sum, v) => sum + v.charsPerMinute, 0) / volumeData.length
      : 0;

  // Calculate speed trend (compare recent 10 vs first 10)
  let speedTrend = 0;
  let speedTrendLabel = 'stable';

  if (volumeData.length >= 3) {
    // Most recent half (they're sorted newest first)
    const halfCount = Math.ceil(volumeData.length / 2);
    const recentHalf = volumeData.slice(0, halfCount);
    const recentAvg = recentHalf.reduce((sum, v) => sum + v.charsPerMinute, 0) / halfCount;

    // First half (last entries in the array)
    const firstHalf = volumeData.slice(-halfCount);
    const firstAvg = firstHalf.reduce((sum, v) => sum + v.charsPerMinute, 0) / halfCount;

    speedTrend = ((recentAvg - firstAvg) / firstAvg) * 100;

    if (speedTrend > 10) {
      speedTrendLabel = 'improving';
    } else if (speedTrend < -10) {
      speedTrendLabel = 'declining';
    }
  }

  // Calculate badges/achievements
  const badges: string[] = [];

  // Speed-based achievements (10 levels) - only award if speed is personalized
  if (isSpeedPersonalized) {
    if (currentPersonalizedSpeed > 10) {
      badges.push('Beginner');
    }
    if (currentPersonalizedSpeed > 25) {
      badges.push('¹⁄₁₆ Native');
    }
    if (currentPersonalizedSpeed > 50) {
      badges.push('⅛ Native');
    }
    if (currentPersonalizedSpeed > 100) {
      badges.push('¼ Native');
    }
    if (currentPersonalizedSpeed > 150) {
      badges.push('⅜ Native');
    }
    if (currentPersonalizedSpeed > 200) {
      badges.push('½ Native');
    }
    if (currentPersonalizedSpeed > 250) {
      badges.push('⅝ Native');
    }
    if (currentPersonalizedSpeed > 300) {
      badges.push('¾ Native');
    }
    if (currentPersonalizedSpeed > 350) {
      badges.push('⅞ Native');
    }
    if (currentPersonalizedSpeed > 400) {
      badges.push('Native');
    }
  }

  // Volume count achievements (10 levels) - Use ALL completed volumes
  if (completedCount >= 1) {
    badges.push('First Volume');
  }
  if (completedCount >= 3) {
    badges.push('First Steps');
  }
  if (completedCount >= 5) {
    badges.push('Getting Started');
  }
  if (completedCount >= 10) {
    badges.push('Consistent Reader');
  }
  if (completedCount >= 25) {
    badges.push('Dedicated Reader');
  }
  if (completedCount >= 50) {
    badges.push('Veteran Reader');
  }
  if (completedCount >= 100) {
    badges.push('Century Club');
  }
  if (completedCount >= 250) {
    badges.push('Master Reader');
  }
  if (completedCount >= 500) {
    badges.push('Bookworm');
  }
  if (completedCount >= 1000) {
    badges.push('Librarian');
  }

  // Character count achievements (10 levels)
  if (totalChars >= 10000) {
    badges.push('10K Characters');
  }
  if (totalChars >= 50000) {
    badges.push('50K Characters');
  }
  if (totalChars >= 100000) {
    badges.push('100K Characters');
  }
  if (totalChars >= 250000) {
    badges.push('Quarter Million');
  }
  if (totalChars >= 500000) {
    badges.push('Half Million');
  }
  if (totalChars >= 1000000) {
    badges.push('Million Club');
  }
  if (totalChars >= 2500000) {
    badges.push('2.5 Million Club');
  }
  if (totalChars >= 5000000) {
    badges.push('5 Million Club');
  }
  if (totalChars >= 7500000) {
    badges.push('7.5 Million Club');
  }
  if (totalChars >= 10000000) {
    badges.push('10 Million Club');
  }

  // Time-based achievements (10 levels)
  const totalHours = totalTime / 60;
  if (totalHours >= 1) {
    badges.push('1 Hour Reader');
  }
  if (totalHours >= 5) {
    badges.push('5 Hour Reader');
  }
  if (totalHours >= 10) {
    badges.push('10 Hour Reader');
  }
  if (totalHours >= 25) {
    badges.push('25 Hour Reader');
  }
  if (totalHours >= 50) {
    badges.push('50 Hour Reader');
  }
  if (totalHours >= 100) {
    badges.push('100 Hour Reader');
  }
  if (totalHours >= 250) {
    badges.push('250 Hour Reader');
  }
  if (totalHours >= 500) {
    badges.push('500 Hour Reader');
  }
  if (totalHours >= 750) {
    badges.push('750 Hour Reader');
  }
  if (totalHours >= 1000) {
    badges.push('1000 Hour Reader');
  }

  // Special achievement (trend-based)
  if (speedTrend > 20) {
    badges.push('Improving Fast');
  }

  return {
    totalTimeMinutes: totalTime,
    totalSkippedChars: allSkipped,
    averageSpeed: avgSpeed,
    currentSpeed: currentPersonalizedSpeed,
    volumesCompleted: volumeData.length,
    totalCharsRead: totalChars,
    speedTrend,
    speedTrendLabel,
    badges
  };
}

/**
 * Get series-level speed information
 */
export function getSeriesSpeedInfo(volumeData: VolumeSpeedData[]): SeriesSpeedInfo[] {
  const seriesMap = new Map<string, VolumeSpeedData[]>();

  volumeData.forEach((vol) => {
    if (!seriesMap.has(vol.seriesId)) {
      seriesMap.set(vol.seriesId, []);
    }
    seriesMap.get(vol.seriesId)!.push(vol);
  });

  const seriesInfo: SeriesSpeedInfo[] = [];

  seriesMap.forEach((vols, seriesId) => {
    if (vols.length === 0) return;

    const avgSpeed = vols.reduce((sum, v) => sum + v.charsPerMinute, 0) / vols.length;

    // Sort by completion date to find first and last
    const sorted = [...vols].sort(
      (a, b) => a.completionDate.getTime() - b.completionDate.getTime()
    );
    const firstSpeed = sorted[0].charsPerMinute;
    const lastSpeed = sorted[sorted.length - 1].charsPerMinute;
    const improvement = ((lastSpeed - firstSpeed) / firstSpeed) * 100;

    // Find most recent completion date
    const mostRecentDate = sorted[sorted.length - 1].completionDate;

    seriesInfo.push({
      seriesId,
      seriesTitle: vols[0].seriesTitle,
      averageSpeed: avgSpeed,
      volumeCount: vols.length,
      speedImprovement: improvement,
      mostRecentDate
    });
  });

  // Sort by most recent date (descending - most recent first)
  seriesInfo.sort((a, b) => b.mostRecentDate.getTime() - a.mostRecentDate.getTime());

  return seriesInfo;
}

/**
 * Format duration in a human-readable way
 */
export function formatDuration(minutes: number): string {
  if (minutes < 60) {
    return `${Math.round(minutes)} min`;
  }

  const hours = Math.floor(minutes / 60);
  const mins = Math.round(minutes % 60);

  if (mins === 0) {
    return `${hours}h`;
  }

  return `${hours}h ${mins}m`;
}

/**
 * Format a relative date
 */
export function formatRelativeDate(date: Date): string {
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffDays === 0) {
    return 'Today';
  } else if (diffDays === 1) {
    return 'Yesterday';
  } else if (diffDays < 7) {
    return `${diffDays} days ago`;
  } else if (diffDays < 30) {
    const weeks = Math.floor(diffDays / 7);
    return weeks === 1 ? '1 week ago' : `${weeks} weeks ago`;
  } else if (diffDays < 365) {
    const months = Math.floor(diffDays / 30);
    return months === 1 ? '1 month ago' : `${months} months ago`;
  } else {
    const years = Math.floor(diffDays / 365);
    return years === 1 ? '1 year ago' : `${years} years ago`;
  }
}
