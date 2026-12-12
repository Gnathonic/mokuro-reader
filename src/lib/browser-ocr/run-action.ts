/**
 * Entry points for starting and stopping in-browser OCR on a volume:
 * - Queues volumes into the shared universal pool (`runBrowserOcr`).
 * - Shows a one-time download/license confirmation when started outside the
 *   reader's offer modal.
 * - Tracks per-volume progress in `progressTrackerStore` and displays a single
 *   outcome snackbar.
 */
import { writable, get } from 'svelte/store';
import { progress } from '#lib/settings/index.js';
import { progressTrackerStore } from '#lib/util/progress-tracker.js';
import { showSnackbar } from '#lib/util/index.js';
import { PPOCR_DOWNLOAD_BYTES } from './models';
import { runBrowserOcr } from './run-volume';

/** Volumes queued or running in THIS tab, and how to stop each. */
export const browserOcrRuns = writable<ReadonlyMap<string, AbortController>>(new Map());

const ACCEPTED_KEY = 'browser-ocr:accepted';

export function browserOcrDownloadNote(): string {
  const mb = Math.round(PPOCR_DOWNLOAD_BYTES / 1e6);
  return `First run downloads ~${mb} MB of OCR models once and caches them on this device.`;
}

export function isBrowserOcrAccepted(): boolean {
  try {
    return localStorage.getItem(ACCEPTED_KEY) === '1';
  } catch {
    return false;
  }
}

export function markBrowserOcrAccepted(): void {
  try {
    localStorage.setItem(ACCEPTED_KEY, '1');
  } catch {
    // Private browsing or blocked storage: ask again next time.
  }
}

export interface StartBrowserOcrOptions {
  /** 0-based page index to start OCR from (defaults to the volume's current reading page). */
  startPage?: number;
  /** Caller already showed and obtained acceptance of the first-run notice. */
  skipConfirm?: boolean;
  /** Suppress the "already has PP-OCR Manga" snackbar when auto-started. */
  silentIfComplete?: boolean;
}

export function stopBrowserOcr(volumeUuid: string): void {
  get(browserOcrRuns).get(volumeUuid)?.abort();
}

export function startBrowserOcr(
  volume: { volume_uuid: string; volume_title: string },
  opts: StartBrowserOcrOptions = {}
): void {
  if (get(browserOcrRuns).has(volume.volume_uuid)) return;
  markBrowserOcrAccepted();
  void run(volume, opts);
}

export function toggleBrowserOcr(
  volume: { volume_uuid: string; volume_title: string },
  opts: StartBrowserOcrOptions = {}
): void {
  const running = get(browserOcrRuns).get(volume.volume_uuid);
  if (running) {
    stopBrowserOcr(volume.volume_uuid);
    return;
  }
  startBrowserOcr(volume, opts);
}

async function run(
  volume: { volume_uuid: string; volume_title: string },
  opts: StartBrowserOcrOptions
): Promise<void> {
  const id = `browser-ocr-${volume.volume_uuid}`;
  const controller = new AbortController();
  const alreadyHasOtherRun = get(browserOcrRuns).size > 0;
  browserOcrRuns.update((m) => new Map(m).set(volume.volume_uuid, controller));
  const description = `OCR: ${volume.volume_title}`;
  progressTrackerStore.addProcess({
    id,
    description,
    status: alreadyHasOtherRun ? 'Queued…' : 'Starting…',
    progress: 0
  });
  const savedPage = get(progress)?.[volume.volume_uuid];
  const startPage = opts.startPage ?? (savedPage && savedPage > 0 ? savedPage - 1 : 0);

  try {
    const result = await runBrowserOcr(volume.volume_uuid, {
      signal: controller.signal,
      startPage,
      onDownload: (loaded, total) =>
        progressTrackerStore.updateProcess(id, {
          status: 'Downloading the model…',
          progress: total > 0 ? (loaded / total) * 100 : 0,
          bytesLoaded: loaded,
          totalBytes: total
        }),
      onBackend: (backend, reason) =>
        console.info(`[Browser OCR] using ${backend}${reason ? ` (${reason})` : ''}`),
      onPage: (done, total) =>
        progressTrackerStore.updateProcess(id, {
          status: `Page ${done} of ${total}`,
          progress: total > 0 ? (done / total) * 100 : 100,
          bytesLoaded: undefined,
          totalBytes: undefined
        })
    });
    switch (result.status) {
      case 'done':
        if (result.alreadyComplete) {
          if (!opts.silentIfComplete) {
            showSnackbar(`${volume.volume_title} already has PP-OCR Manga`);
          }
        } else {
          showSnackbar(
            `Read ${volume.volume_title}` +
              (result.failed ? ` (${result.failed} pages failed)` : '')
          );
        }
        break;
      case 'busy':
        showSnackbar('OCR is already running in another tab');
        break;
      case 'stopped':
        showSnackbar('Stopped. The pages read so far are kept');
        break;
      case 'gone':
        showSnackbar(`${volume.volume_title} is no longer on this device`);
        break;
    }
  } catch (error) {
    console.error('[Browser OCR]', error);
    showSnackbar(`OCR failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    progressTrackerStore.removeProcess(id);
    browserOcrRuns.update((m) => {
      const next = new Map(m);
      next.delete(volume.volume_uuid);
      return next;
    });
  }
}
