/**
 * The volume menu's "OCR in this browser": asks first (what it downloads and
 * whose model it is — the model's training data carries non-commercial terms,
 * #153), then runs `runBrowserOcr` with the progress tray and one snackbar for
 * the outcome. Pressed again while running, it stops the run.
 */
import { writable, get } from 'svelte/store';
import { progressTrackerStore } from '#lib/util/progress-tracker.js';
import { promptConfirmation, showSnackbar } from '#lib/util/index.js';
import { PPOCR_DOWNLOAD_BYTES, PPOCR_REPO } from './models';
import { runBrowserOcr } from './run-volume';

/** Volumes with a run in THIS tab, and how to stop each. */
export const browserOcrRuns = writable<ReadonlyMap<string, AbortController>>(new Map());

const ACCEPTED_KEY = 'browser-ocr:accepted';

function confirmMessage(): string {
  const mb = Math.round(PPOCR_DOWNLOAD_BYTES / 1e6);
  return (
    `Read this volume's text in your browser with PP-OCR Manga (${PPOCR_REPO} on Hugging Face). ` +
    `The first run downloads about ${mb} MB of model files and keeps them on this device. ` +
    'The text is saved as its own OCR layer, and becomes the volume’s text when it has none. ' +
    'The model is published under Apache-2.0; its training data includes AnimeText ' +
    '(CC BY-NC-SA 4.0) and Manga109-s, whose terms may restrict commercial use of its output.'
  );
}

export function toggleBrowserOcr(volume: { volume_uuid: string; volume_title: string }): void {
  const running = get(browserOcrRuns).get(volume.volume_uuid);
  if (running) {
    running.abort();
    return;
  }
  const start = () => void run(volume);
  if (localStorage.getItem(ACCEPTED_KEY) === '1') {
    start();
    return;
  }
  promptConfirmation(confirmMessage(), () => {
    localStorage.setItem(ACCEPTED_KEY, '1');
    start();
  });
}

async function run(volume: { volume_uuid: string; volume_title: string }): Promise<void> {
  const id = `browser-ocr-${volume.volume_uuid}`;
  const controller = new AbortController();
  browserOcrRuns.update((m) => new Map(m).set(volume.volume_uuid, controller));
  const description = `OCR: ${volume.volume_title}`;
  progressTrackerStore.addProcess({ id, description, status: 'Starting…', progress: 0 });
  try {
    const result = await runBrowserOcr(volume.volume_uuid, {
      signal: controller.signal,
      onDownload: (loaded, total) =>
        progressTrackerStore.updateProcess(id, {
          status: 'Downloading the model…',
          progress: (loaded / total) * 100,
          bytesLoaded: loaded,
          totalBytes: total
        }),
      onBackend: (backend, reason) =>
        console.info(`[Browser OCR] using ${backend}${reason ? ` (${reason})` : ''}`),
      onPage: (done, total) =>
        progressTrackerStore.updateProcess(id, {
          status: `Page ${done} of ${total}`,
          progress: (done / total) * 100,
          bytesLoaded: undefined,
          totalBytes: undefined
        })
    });
    switch (result.status) {
      case 'done':
        showSnackbar(
          `Read ${volume.volume_title}` +
            (result.failed ? ` (${result.failed} pages failed)` : '') +
            (result.promoted ? '' : ': shown as the "this browser" OCR layer')
        );
        break;
      case 'busy':
        showSnackbar('OCR is already running in this browser (maybe in another tab)');
        break;
      case 'stopped':
        showSnackbar(`Stopped. The pages read so far are kept in the OCR layer`);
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
