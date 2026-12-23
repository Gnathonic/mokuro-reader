/**
 * Volume editor utility functions for updating volume metadata and stats
 */

import { db } from '#lib/catalog/db.js';
import { accountCanAddToSeries } from '#lib/util/sync/account-capabilities.js';
import { ProviderError } from '#lib/util/sync/provider-interface.js';
import { isImageExtension } from '#lib/import/index.js';
import { naturalSort } from '#lib/util/natural-sort.js';
import { volumesWithTrash, VolumeData } from '#lib/settings/volume-data.js';
import { recordEvent } from '#lib/reading-history/record.js';
import { get } from 'svelte/store';
import { convertToWebP, generateThumbnail } from '#lib/catalog/thumbnails.js';
import { thumbnailCache } from '#lib/catalog/thumbnail-cache.js';
import type { VolumeMetadata } from '#lib/types/index.js';
import { getCharCount } from '#lib/util/count-chars.js';
import { normalizeFilename } from '#lib/util/misc.js';
import { unifiedCloudManager } from '#lib/util/sync/unified-cloud-manager.js';

type Volumes = Record<string, VolumeData>;

/**
 * A page that may be a generated missing-page placeholder the row does not
 * list by path. Placeholders keep the missing page's own name (often `.jpg`)
 * and are always PNG blobs, so the type/name mismatch was once a usable hint.
 * It no longer is on its own: every stored page is now typed by its bytes, so
 * a real PNG page named `001.jpg` is `image/png` too. Callers apply this only
 * to a row that reports more missing pages than `missing_page_paths` lists
 * ({@link hasUnlistedPlaceholders}); every other row lists its placeholders.
 */
function isLikelyGeneratedMissingPlaceholder(path: string, file: File): boolean {
  if (!file?.type || file.type.toLowerCase() !== 'image/png') {
    return false;
  }

  const lowerPath = path.toLowerCase();
  return (
    lowerPath.endsWith('.jpg') ||
    lowerPath.endsWith('.jpeg') ||
    lowerPath.endsWith('.webp') ||
    lowerPath.endsWith('.avif') ||
    lowerPath.endsWith('.gif') ||
    lowerPath.endsWith('.bmp') ||
    lowerPath.endsWith('.tif') ||
    lowerPath.endsWith('.tiff')
  );
}

/**
 * Does this row report missing pages it does not name? Every import that
 * generates placeholders records both `missing_pages` and
 * `missing_page_paths`, so only a damaged or partially written row can.
 */
function hasUnlistedPlaceholders(volume: VolumeMetadata): boolean {
  return (volume.missing_pages ?? 0) > (volume.missing_page_paths?.length ?? 0);
}

function isCoverCandidateImage(path: string, file: File): boolean {
  if (file.type?.toLowerCase().startsWith('image/')) {
    return true;
  }
  const ext = path.split('.').pop()?.toLowerCase() || '';
  return isImageExtension(ext);
}

function basename(path: string): string {
  return path.split('/').pop() || path;
}

async function getPageOrderComparator(
  volumeUuid: string
): Promise<(a: string, b: string) => number> {
  const volumeOcr = await db.volume_ocr.get(volumeUuid);
  const pages = volumeOcr?.pages || [];

  const pageIndexByPath = new Map<string, number>();
  const pageIndexByBasename = new Map<string, number>();

  pages.forEach((page, index) => {
    const normalizedPath = normalizeFilename(page.img_path).toLowerCase();
    const normalizedBase = basename(normalizedPath);

    if (!pageIndexByPath.has(normalizedPath)) {
      pageIndexByPath.set(normalizedPath, index);
    }
    if (!pageIndexByBasename.has(normalizedBase)) {
      pageIndexByBasename.set(normalizedBase, index);
    }
  });

  return (a: string, b: string) => {
    const normalizedA = normalizeFilename(a).toLowerCase();
    const normalizedB = normalizeFilename(b).toLowerCase();

    const aIndex =
      pageIndexByPath.get(normalizedA) ??
      pageIndexByBasename.get(basename(normalizedA)) ??
      Infinity;
    const bIndex =
      pageIndexByPath.get(normalizedB) ??
      pageIndexByBasename.get(basename(normalizedB)) ??
      Infinity;

    if (aIndex !== bIndex) {
      return aIndex - bIndex;
    }

    return naturalSort(a, b);
  };
}

async function syncCoverSidecarToCloud(volumeUuid: string, thumbnailFile: File): Promise<void> {
  const provider = unifiedCloudManager.getActiveProvider();
  if (!provider || !provider.isAuthenticated()) {
    return;
  }

  const volume = await db.volumes.get(volumeUuid);
  if (!volume) {
    throw new Error(`Volume ${volumeUuid} not found`);
  }
  // A progress-only account cannot add the cover file, nor can any account
  // in a series another one owns (bunko 0.8): skip, quietly.
  if (!accountCanAddToSeries(provider.getStatus(), volume.series_title)) return;

  const coverWebP = await convertToWebP(thumbnailFile);
  try {
    await unifiedCloudManager.uploadFile(
      `${volume.series_title}/${volume.volume_title}.webp`,
      coverWebP
    );
  } catch (error) {
    // A server that records series owners (bunko 0.8) refused this one file —
    // a volume another account uploaded: the cover is saved on this device,
    // which is what the user changed. Anywhere else a refusal may mean the
    // server just went read-only, which the user is told about as before.
    if (
      error instanceof ProviderError &&
      error.code === 'PERMISSION_DENIED' &&
      provider.getStatus().addFilesPermissions !== undefined
    ) {
      console.info(`[volume-editor] the server refused the cover of ${volume.volume_title}`);
      return;
    }
    throw error;
  }
}

/**
 * Get all unique series from the catalog for the series dropdown
 */
export async function getAllSeriesOptions(): Promise<{ uuid: string; title: string }[]> {
  const allVolumes = await db.volumes.toArray();

  // Group by series_uuid to get unique series
  const seriesMap = new Map<string, string>();
  for (const volume of allVolumes) {
    if (volume.series_uuid && volume.series_title) {
      seriesMap.set(volume.series_uuid, volume.series_title);
    }
  }

  // Convert to array and sort by title
  const series = Array.from(seriesMap.entries()).map(([uuid, title]) => ({
    uuid,
    title
  }));

  series.sort((a, b) => a.title.localeCompare(b.title));

  return series;
}

/**
 * Generate a new series UUID
 */
export function generateNewSeriesUuid(): string {
  return crypto.randomUUID();
}

/**
 * Update volume metadata in IndexedDB
 */
export async function updateVolumeInDb(
  volumeUuid: string,
  updates: Partial<VolumeMetadata>
): Promise<void> {
  await db.volumes.update(volumeUuid, updates);
}

/**
 * Propagate a volume title/series rename to the active cloud provider. Runs
 * BEFORE the local DB update and GATES it (the caller commits locally only if
 * this resolves). The fresh .mokuro is regenerated with the new names via
 * overrides — the DB still holds the old ones here — so the remote sidecar
 * content is correct without first mutating local state.
 */
export async function renameVolumeInCloud(
  originalMetadata: VolumeMetadata,
  nextSeriesTitle: string,
  nextVolumeTitle: string,
  options?: { overwrite?: boolean }
): Promise<void> {
  if (
    originalMetadata.series_title === nextSeriesTitle &&
    originalMetadata.volume_title === nextVolumeTitle
  ) {
    return;
  }

  await unifiedCloudManager.renameVolume(
    originalMetadata.series_title,
    originalMetadata.volume_title,
    nextSeriesTitle,
    nextVolumeTitle,
    originalMetadata.volume_uuid,
    options
  );
}

/**
 * Update volume stats in localStorage
 */
export function updateVolumeStats(
  volumeUuid: string,
  updates: {
    progress?: number;
    /** The characters up to `progress`. */
    chars?: number;
    /**
     * The page the editor showed when it opened. When `progress` is still that
     * page the user did not edit it: page and characters stay as they are,
     * even if a sync has moved them since. Absent: `progress` is an edit
     * ("Reset All" is one on page 0 too).
     */
    loadedProgress?: number;
    /** The characters read the stats showed when the editor opened, every pass. */
    charsRead?: number;
    /**
     * Time read, in minutes: `from` is what the stats showed when the editor
     * opened (history + baseline), `to` what the user entered. The difference
     * is recorded as an `adjust` event; the retired minute counter is never
     * written.
     */
    timeRead?: { from: number; to: number };
    completed?: boolean;
    /**
     * When the current pass was finished, as the user corrected it (#304). An
     * edit of a date, not of the finish: it applies only to a record that is
     * finished or already dated, and `completed` (above) still decides that.
     */
    completedAt?: string;
    series_uuid?: string;
    series_title?: string;
    volume_title?: string;
  }
): void {
  let timeDeltaMs = 0;
  let charsDelta = 0;

  volumesWithTrash.update((prev: Volumes) => {
    const currentVolume = prev[volumeUuid] || new VolumeData();
    if (updates.timeRead) {
      timeDeltaMs = (updates.timeRead.to - updates.timeRead.from) * 60000;
    }
    const page = updates.progress === updates.loadedProgress ? undefined : updates.progress;
    // A mark moved the position without reading: the edit replaces the one
    // before it.
    const mark = currentVolume.beforeMark;
    const from = mark ?? currentVolume;
    const chars = updates.chars ?? from.chars;
    if (page !== undefined) {
      // The same page again is no edit, even if its characters now read otherwise.
      charsDelta = page === from.progress ? 0 : chars - from.chars;
      if (mark) {
        // What the stats count for this pass. An edit adds only what they miss;
        // those of a finished volume may miss all of it (never read, only marked).
        const earlier = currentVolume.archivedReads.reduce((sum, read) => sum + read.chars, 0);
        const counted =
          updates.charsRead === undefined ? from.chars : Math.max(0, updates.charsRead - earlier);
        if (mark.unread) charsDelta = chars - Math.min(from.chars, counted);
        if (charsDelta > 0) charsDelta = Math.min(charsDelta, Math.max(0, chars - counted));
        // Unread, the volume starts over: that takes back nothing really read.
        else if (!currentVolume.completed) charsDelta = 0;
      }
    }
    // An edit that counted nothing leaves the next one to count from there too.
    const beforeMark = page === undefined || charsDelta === 0 ? mark : undefined;
    // A stat edit is a user action and must win the next merge like a page
    // turn does; without a fresh stamp the other device's older copy replaced
    // it. Only a real change counts: the modal re-sends every field on save,
    // and a rename on a device that missed a sync must not outrank reading done
    // elsewhere. A time edit is history (an `adjust` event), not record state,
    // so it needs no stamp.
    const datable = currentVolume.completed || !!currentVolume.completedAt;
    const completedAtEdit =
      updates.completedAt !== undefined &&
      datable &&
      !Number.isNaN(Date.parse(updates.completedAt)) &&
      updates.completedAt !== currentVolume.completedAt
        ? updates.completedAt
        : undefined;
    const statChanged =
      (page !== undefined &&
        (page !== currentVolume.progress || beforeMark !== currentVolume.beforeMark)) ||
      (updates.completed !== undefined && updates.completed !== currentVolume.completed) ||
      completedAtEdit !== undefined;

    return {
      ...prev,
      [volumeUuid]: new VolumeData({
        ...currentVolume,
        ...(statChanged && { lastProgressUpdate: new Date().toISOString() }),
        ...(page !== undefined && { progress: page, chars, beforeMark }),
        ...(updates.completed !== undefined && { completed: updates.completed }),
        /*
         * Unlike `updateProgress`, a `false` here is an EXPLICIT user edit in
         * the volume editor, so it really does mean "not finished" and clears
         * the date. A `true` stamps one only when there isn't one already, so
         * re-saving the editor never walks an existing completion forward.
         */
        ...(updates.completed === true &&
          !currentVolume.completedAt && { completedAt: new Date().toISOString() }),
        ...(updates.completed === false && { completedAt: undefined }),
        ...(completedAtEdit !== undefined &&
          updates.completed !== false && {
            completedAt: completedAtEdit
          }),
        ...(updates.series_uuid !== undefined && { series_uuid: updates.series_uuid }),
        ...(updates.series_title !== undefined && { series_title: updates.series_title }),
        ...(updates.volume_title !== undefined && { volume_title: updates.volume_title })
      })
    };
  });

  // Reading history: the edit is an event, so every device's stats can apply it.
  if (timeDeltaMs !== 0 || charsDelta !== 0) {
    void recordEvent({
      kind: 'adjust',
      volume: volumeUuid,
      time_delta_ms: timeDeltaMs,
      chars_delta: charsDelta
    });
  }
}

/** A stored completion date as the editor's `<input type="date">` value (local day). */
export function completionDateInputValue(completedAt: string | undefined): string {
  if (!completedAt) return '';
  const date = new Date(completedAt);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * The completion date the editor's day stands for: that local day at the
 * previous date's time of day (midday when there was none), never later than
 * now. `null` for an empty or malformed value, or a day still to come — a
 * finish cannot be dated in the future, and goal periods would ignore one.
 */
export function completedAtFromDateInput(
  value: string,
  previous: string | undefined,
  now: number = Date.now()
): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const base = previous ? new Date(previous) : null;
  const keep = base && !Number.isNaN(base.getTime()) ? base : null;
  const date = new Date(
    year,
    month - 1,
    day,
    keep ? keep.getHours() : 12,
    keep ? keep.getMinutes() : 0,
    keep ? keep.getSeconds() : 0,
    keep ? keep.getMilliseconds() : 0
  );
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }
  const today = new Date(now);
  const startOfTomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  if (date.getTime() >= startOfTomorrow.getTime()) return null;
  return new Date(Math.min(date.getTime(), now)).toISOString();
}

/**
 * Reset all reading progress for a volume
 */
export function resetVolumeProgress(volumeUuid: string): void {
  volumesWithTrash.update((prev: Volumes) => {
    const currentVolume = prev[volumeUuid];
    if (!currentVolume) return prev;

    return {
      ...prev,
      [volumeUuid]: new VolumeData({
        ...currentVolume,
        progress: 0,
        chars: 0,
        timeReadInMinutes: 0,
        completed: false,
        completedAt: undefined,
        recentPageTurns: [],
        sessions: [],
        // PRE-EXISTING: this lowers the stamp to the epoch, so the reset loses
        // the next cloud merge and the old progress (and with it `completedAt`)
        // comes back. Left as-is — it is this function's existing sync
        // behaviour for every other field, and clearing the date here at least
        // keeps the LOCAL state self-consistent in the meantime.
        lastProgressUpdate: new Date(0).toISOString()
      })
    };
  });
}

/**
 * Update the cover/thumbnail for a volume
 */
export async function updateVolumeCover(volumeUuid: string, imageFile: File): Promise<void> {
  // Generate thumbnail from the image
  const thumbnailResult = await generateThumbnail(imageFile);

  // Invalidate cached bitmap before updating DB
  thumbnailCache.invalidate(volumeUuid);

  // Update in IndexedDB
  await db.volumes.update(volumeUuid, {
    thumbnail: thumbnailResult.file,
    thumbnail_width: thumbnailResult.width,
    thumbnail_height: thumbnailResult.height
  });

  await syncCoverSidecarToCloud(volumeUuid, thumbnailResult.file);
}

/**
 * Reset cover to first page of the volume
 */
export async function resetVolumeCover(volumeUuid: string): Promise<void> {
  // Get the volume files
  const volumeFiles = await db.volume_files.get(volumeUuid);
  if (!volumeFiles?.files) {
    throw new Error('Volume files not found');
  }
  const volume = await db.volumes.get(volumeUuid);
  if (!volume) {
    throw new Error(`Volume ${volumeUuid} not found`);
  }

  // Exclude known placeholder pages generated for missing files.
  const placeholderPaths = new Set(volume.missing_page_paths || []);
  const guessPlaceholders = hasUnlistedPlaceholders(volume);
  const compareByPageOrder = await getPageOrderComparator(volumeUuid);
  const candidatePaths = Object.keys(volumeFiles.files).filter((path) => {
    if (placeholderPaths.has(path)) return false;
    const file = volumeFiles.files[path];
    if (!isCoverCandidateImage(path, file)) return false;
    return !guessPlaceholders || !isLikelyGeneratedMissingPlaceholder(path, file);
  });

  // Prefer OCR page order, then natural filename order.
  const filePaths = candidatePaths.sort(compareByPageOrder);

  if (filePaths.length === 0) {
    throw new Error('No non-placeholder image files in volume');
  }

  // Use the first image file
  const firstFile = volumeFiles.files[filePaths[0]];

  // Generate thumbnail
  const thumbnailResult = await generateThumbnail(firstFile);

  // Invalidate cached bitmap before updating DB
  thumbnailCache.invalidate(volumeUuid);

  // Update in IndexedDB
  await db.volumes.update(volumeUuid, {
    thumbnail: thumbnailResult.file,
    thumbnail_width: thumbnailResult.width,
    thumbnail_height: thumbnailResult.height
  });

  await syncCoverSidecarToCloud(volumeUuid, thumbnailResult.file);
}

/**
 * Get volume files for cover picker (page selection)
 */
export async function getVolumeFiles(
  volumeUuid: string
): Promise<{ path: string; file: File }[] | null> {
  const volumeFiles = await db.volume_files.get(volumeUuid);
  if (!volumeFiles?.files) {
    return null;
  }

  const compareByPageOrder = await getPageOrderComparator(volumeUuid);

  // Get file paths sorted naturally
  const filePaths = Object.keys(volumeFiles.files)
    .filter((path) => {
      const file = volumeFiles.files[path];
      if (!isCoverCandidateImage(path, file)) return false;
      return true;
    })
    .sort(compareByPageOrder);

  return filePaths.map((path) => ({
    path,
    file: volumeFiles.files[path]
  }));
}

/**
 * Get current volume data from both IndexedDB and localStorage
 */
export async function getVolumeData(
  volumeUuid: string
): Promise<{ metadata: VolumeMetadata; stats: VolumeData } | null> {
  const metadata = await db.volumes.get(volumeUuid);
  if (!metadata) {
    return null;
  }

  const allStats = get(volumesWithTrash) as Volumes;
  const stats = allStats[volumeUuid] || new VolumeData();

  return { metadata, stats };
}

/**
 * Calculate character count from volume OCR pages.
 * Used as fallback when page_char_counts and character_count are missing.
 */
export async function calculateVolumeCharacterCount(volumeUuid: string): Promise<number> {
  const volumeOcr = await db.volume_ocr.get(volumeUuid);
  if (!volumeOcr?.pages || volumeOcr.pages.length === 0) {
    return 0;
  }
  const { charCount } = getCharCount(volumeOcr.pages);
  return charCount;
}

/**
 * Get the next volume UUID in a series using natural title sort.
 */
export async function getNextVolumeUuidInSeries(
  seriesUuid: string,
  currentVolumeUuid: string
): Promise<string | null> {
  const seriesVolumes = await db.volumes.where('series_uuid').equals(seriesUuid).toArray();
  if (seriesVolumes.length === 0) {
    return null;
  }

  seriesVolumes.sort((a, b) =>
    a.volume_title.localeCompare(b.volume_title, undefined, {
      numeric: true,
      sensitivity: 'base'
    })
  );

  const currentIndex = seriesVolumes.findIndex((v) => v.volume_uuid === currentVolumeUuid);
  if (currentIndex < 0 || currentIndex + 1 >= seriesVolumes.length) {
    return null;
  }

  return seriesVolumes[currentIndex + 1]?.volume_uuid || null;
}
