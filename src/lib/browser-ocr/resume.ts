/**
 * Startup detection and resume helpers for in-browser OCR jobs that were
 * interrupted by a page refresh, crash, or mobile tab eviction.
 *
 * Uses IndexedDB's `volume_ocr_layers` table directly as the single source of
 * truth: every running or queued browser-OCR volume already carries a
 * `ppocr-manga` metadata row with `incomplete: true`. Deliberate user stops
 * (or modal dismissals) stamp `paused: true`, whereas refreshes/crashes do
 * not, so startup can distinguish unexpected interruptions cleanly without
 * any separate queue persistence.
 */
import { get, writable } from 'svelte/store';
import { db } from '#lib/catalog/db.js';
import { getLayerPages, updateLayerMeta } from '#lib/catalog/layer-store.js';
import { isVolumeInstalled } from '#lib/catalog/volume-state.js';
import { BROWSER_OCR_LAYER_ID } from '#lib/reader/edit/layer-names.js';
import { miscSettings } from '#lib/settings/misc.js';
import { browserOcrRuns, startBrowserOcr } from './run-action';
import { isPageAlreadyRead } from './run-volume';

export interface InterruptedBrowserOcrVolume {
  volume_uuid: string;
  series_title: string;
  volume_title: string;
  donePages: number;
  totalPages: number;
}

/** Pending interrupted volumes to show in `BrowserOcrResumeModal`. */
export const interruptedBrowserOcr = writable<InterruptedBrowserOcrVolume[]>([]);

/** Find all installed volumes whose `ppocr-manga` layer was interrupted mid-run or while queued. */
export async function findInterruptedBrowserOcr(): Promise<InterruptedBrowserOcrVolume[]> {
  const allMetas = await db.volume_ocr_layers.toArray();
  const activeRuns = get(browserOcrRuns);
  const candidates = allMetas.filter(
    (meta) =>
      meta.layer_id === BROWSER_OCR_LAYER_ID &&
      meta.incomplete === true &&
      !meta.paused &&
      !activeRuns.has(meta.volume_uuid)
  );
  if (candidates.length === 0) return [];

  const results: InterruptedBrowserOcrVolume[] = [];
  for (const meta of candidates) {
    const volume = await db.volumes.get(meta.volume_uuid);
    if (!volume || !isVolumeInstalled(volume)) continue;

    const pages = await getLayerPages(db, meta.volume_uuid, BROWSER_OCR_LAYER_ID);
    const totalPages = pages?.length ?? volume.page_count ?? 0;
    const donePages = pages ? pages.reduce((n, p) => n + (isPageAlreadyRead(p) ? 1 : 0), 0) : 0;

    if (totalPages > 0 && donePages >= totalPages) continue;

    results.push({
      volume_uuid: volume.volume_uuid,
      series_title: volume.series_title,
      volume_title: volume.volume_title,
      donePages,
      totalPages
    });
  }

  results.sort(
    (a, b) =>
      a.series_title.localeCompare(b.series_title, undefined, {
        numeric: true,
        sensitivity: 'base'
      }) ||
      a.volume_title.localeCompare(b.volume_title, undefined, {
        numeric: true,
        sensitivity: 'base'
      })
  );
  return results;
}

/** Mark incomplete `ppocr-manga` layers as deliberately paused so startup stops prompting for them. */
export async function markBrowserOcrPaused(volumeUuids: string[]): Promise<void> {
  await Promise.all(
    volumeUuids.map((uuid) =>
      updateLayerMeta(db, uuid, BROWSER_OCR_LAYER_ID, { paused: true }).catch(() => {})
    )
  );
}

/**
 * Inspect IndexedDB on app startup for interrupted browser-OCR jobs:
 * - `never`: do nothing.
 * - `always`: immediately re-queue all interrupted volumes into the pool.
 * - `ask`: publish them to `interruptedBrowserOcr` so `BrowserOcrResumeModal` prompts.
 */
export async function checkInterruptedBrowserOcr(): Promise<InterruptedBrowserOcrVolume[]> {
  const mode = get(miscSettings).browserOcrAutoResume;
  if (mode === 'never') return [];

  const items = await findInterruptedBrowserOcr();
  if (items.length === 0) return [];

  const currentMode = get(miscSettings).browserOcrAutoResume;
  if (currentMode === 'never') return [];

  if (currentMode === 'always') {
    for (const item of items) {
      startBrowserOcr(item, { skipConfirm: true, silentIfComplete: true });
    }
    return items;
  }

  interruptedBrowserOcr.set(items);
  return items;
}
