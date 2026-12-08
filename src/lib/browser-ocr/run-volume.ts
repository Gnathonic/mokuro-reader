/**
 * "Run OCR in this browser" for one installed volume: every page through the
 * in-browser engine, written as the volume's `ppocr-web` layer
 * (`BROWSER_OCR_LAYER_ID`) as it goes, then — on an image-only volume nobody
 * edited — promoted, so the text is what the reader shows, counts and exports.
 * Promotion of machine OCR onto such a primary leaves it replaceable by a
 * server's OCR (`promoteLayer`).
 *
 * One engine for the whole browser: the run holds a Web Lock, and a second
 * run anywhere — this tab or another — is told so instead of loading a second
 * copy of the models.
 */
import { db } from '#lib/catalog/db.js';
import { isVolumeInstalled } from '#lib/catalog/volume-state.js';
import { matchFilesToPages } from '#lib/reader/image-cache.js';
import { getLayerPages } from '#lib/catalog/layer-store.js';
import { BROWSER_OCR_LAYER_ID, layerNameForId } from '#lib/reader/edit/layer-names.js';
import { promoteLayer, upsertLayerPages } from '#lib/reader/edit/layers.js';
import type { Block, Page } from '#lib/types/index.js';
import { BrowserOcrEngine, type EngineEvents } from './engine';
import type { BrowserOcrBackend } from './protocol';

export const BROWSER_OCR_LOCK = 'mokuro-reader:browser-ocr';

/** Pages written per flush: a stopped run keeps what it read. */
const FLUSH_EVERY_PAGES = 4;

export type BrowserOcrResult =
  | { status: 'done'; pages: number; failed: number; promoted: boolean; backend: BrowserOcrBackend }
  | { status: 'busy' }
  | { status: 'stopped'; pages: number }
  | { status: 'gone' };

export interface BrowserOcrRunOptions extends EngineEvents {
  onPage?: (done: number, total: number) => void;
  signal?: AbortSignal;
  /** Tests: the engine to read with. */
  engine?: Pick<BrowserOcrEngine, 'start' | 'readPage' | 'stop' | 'currentBackend'>;
  /** Tests: stands in for `navigator.locks`. */
  locks?: Pick<LockManager, 'request'>;
}

export async function runBrowserOcr(
  volumeUuid: string,
  opts: BrowserOcrRunOptions = {}
): Promise<BrowserOcrResult> {
  const locks = opts.locks ?? navigator.locks;
  let ran: BrowserOcrResult = { status: 'busy' };
  await locks.request(BROWSER_OCR_LOCK, { ifAvailable: true }, async (lock) => {
    if (!lock) return;
    ran = await runLocked(volumeUuid, opts);
  });
  return ran;
}

/** A page dict from bunko's layout, on the volume's own image name. */
export function pageFromEngine(dict: Record<string, unknown>, source: Page): Page {
  return {
    version: typeof dict.version === 'string' ? dict.version : source.version,
    img_width: typeof dict.img_width === 'number' ? dict.img_width : source.img_width,
    img_height: typeof dict.img_height === 'number' ? dict.img_height : source.img_height,
    blocks: Array.isArray(dict.blocks) ? (dict.blocks as Block[]) : [],
    img_path: source.img_path
  };
}

async function runLocked(
  volumeUuid: string,
  opts: BrowserOcrRunOptions
): Promise<BrowserOcrResult> {
  const volume = await db.volumes.get(volumeUuid);
  if (!volume || !isVolumeInstalled(volume)) return { status: 'gone' };
  const [ocr, files] = await Promise.all([
    db.volume_ocr.get(volumeUuid),
    db.volume_files.get(volumeUuid)
  ]);
  if (!ocr || !files) return { status: 'gone' };
  const sourcePages = ocr.pages;
  const images = matchFilesToPages(files.files, sourcePages);
  const missing = new Set(volume.missing_page_paths ?? []);
  // A run picks up where a stopped one left off: pages the layer already holds
  // text for are kept.
  const baseline = await getLayerPages(db, volumeUuid, BROWSER_OCR_LAYER_ID);

  const engine = opts.engine ?? new BrowserOcrEngine(opts);
  const name = layerNameForId(BROWSER_OCR_LAYER_ID);
  let pending = new Map<number, Page>();
  let done = 0;
  let failed = 0;
  const flush = async (): Promise<boolean> => {
    if (pending.size === 0) return true;
    const written = await upsertLayerPages(volumeUuid, BROWSER_OCR_LAYER_ID, {
      name,
      kind: 'ocr',
      engine: BROWSER_OCR_LAYER_ID,
      sourcePages,
      pages: pending,
      baseline
    });
    pending = new Map();
    return written !== null;
  };

  try {
    await engine.start();
    for (let i = 0; i < sourcePages.length; i++) {
      if (opts.signal?.aborted) {
        await flush();
        return { status: 'stopped', pages: done };
      }
      const image = images[i];
      const already = (baseline?.[i]?.blocks.length ?? 0) > 0;
      if (image && !already && !missing.has(sourcePages[i].img_path)) {
        try {
          pending.set(i, pageFromEngine(await engine.readPage(image), sourcePages[i]));
        } catch (error) {
          failed++;
          console.warn(`[Browser OCR] page ${i + 1} of ${volume.volume_title}:`, error);
        }
      }
      done++;
      opts.onPage?.(done, sourcePages.length);
      if (pending.size >= FLUSH_EVERY_PAGES && !(await flush())) return { status: 'gone' };
    }
    if (!(await flush())) return { status: 'gone' };
  } finally {
    engine.stop();
  }

  const promoted = await promoteOntoImageOnly(volumeUuid);
  return {
    status: 'done',
    pages: done,
    failed,
    promoted,
    backend: engine.currentBackend ?? 'wasm'
  };
}

/**
 * An image-only volume that has no text of its own and was never edited takes
 * the run's layer as its primary. Anything else keeps its primary: the layer
 * is there to show and to promote by hand.
 */
async function promoteOntoImageOnly(volumeUuid: string): Promise<boolean> {
  const [volume, ocr] = await Promise.all([
    db.volumes.get(volumeUuid),
    db.volume_ocr.get(volumeUuid)
  ]);
  if (!volume || !ocr) return false;
  const imageOnly = (volume.mokuro_version ?? '').trim() === '';
  const untouched = !volume.ocr_edited_at && ocr.pages.every((p) => (p.blocks?.length ?? 0) === 0);
  if (!imageOnly || !untouched) return false;
  await promoteLayer(volumeUuid, BROWSER_OCR_LAYER_ID);
  return true;
}
