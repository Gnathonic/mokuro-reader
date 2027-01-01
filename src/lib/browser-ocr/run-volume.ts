/**
 * Universal in-browser OCR scheduler & pool:
 * - Multiple volumes can be queued in the same tab and share ONE warm worker
 *   pool (`BrowserOcrEngine`) under ONE browser-wide Web Lock, avoiding model
 *   reloads between volumes while still keeping a second tab from loading a
 *   duplicate copy.
 * - Whenever a worker becomes free, pages of the volume the user is currently
 *   reading (`getActiveReadingVolume()`) are ALWAYS picked first (radiating
 *   outward from the current page via `pickNextPage`), followed by other queued
 *   volumes in FIFO order.
 *
 * Storage rules (layer-first, uncoupled from legacy primary `volume_ocr`):
 * - Always writes into the `ppocr-manga` layer (matching bunko's engine id).
 * - Immediately flags the layer `incomplete: true` ("PP-OCR Manga" + Incomplete
 *   badge) when a run starts so the layer picker shows the right name while
 *   running and `layer-sync` never pushes partial results.
 * - Emits live page events as each page finishes so an open Reader renders
 *   text boxes immediately without reloading images.
 * - On clean completion, clears `incomplete`, stamps `passive_at = updated_at`
 *   (so cloud/bunko wins if it already has `ppocr-manga`), and schedules an
 *   automatic layer push (`scheduleLayerPush`) so the finished sidecar uploads
 *   when the server does not have `ppocr-manga` yet.
 */
import { get } from 'svelte/store';
import { db } from '#lib/catalog/db.js';
import { isVolumeInstalled } from '#lib/catalog/volume-state.js';
import { syncLayerCharCounts } from '#lib/catalog/layer-char-counts.js';
import { matchFilesToPages } from '#lib/reader/image-cache.js';
import {
  deleteLayerRows,
  getLayerMeta,
  getLayerPages,
  updateLayerMeta
} from '#lib/catalog/layer-store.js';
import { BROWSER_OCR_LAYER_ID, layerNameForId } from '#lib/reader/edit/layer-names.js';
import { upsertLayerPages } from '#lib/reader/edit/layers.js';
import { miscSettings } from '#lib/settings/misc.js';
import type { Block, Page } from '#lib/types/index.js';
import {
  BrowserOcrEngine,
  isAppleMobile,
  isLowMemoryDevice,
  isMobileOrTablet,
  poolLimits,
  type EngineEvents
} from './engine';
import type { BrowserOcrBackend } from './protocol';
import { pickNextPage } from './queue-order';
import { PoolTuner } from './tuner';
import {
  emitBrowserOcrPage,
  getActiveReadingVolume,
  getBrowserOcrAnchor,
  setBrowserOcrStatus,
  subscribeBrowserOcrAnchor
} from './state';

export const BROWSER_OCR_LOCK = 'mokuro-reader:browser-ocr';

/** Pages written per flush: a stopped/interrupted run keeps what it read. */
function flushEveryPages(): number {
  return isMobileOrTablet() ? 2 : 4;
}

/** Fallback format version stamped on read pages so blank pages aren't re-read on resume. */
const FALLBACK_PAGE_VERSION = '0.2.5';

export type BrowserOcrResult =
  | {
      status: 'done';
      pages: number;
      failed: number;
      alreadyComplete?: boolean;
      backend: BrowserOcrBackend;
    }
  | { status: 'busy' }
  | { status: 'stopped'; pages: number }
  | { status: 'gone' };

export type BrowserOcrEngineLike = Pick<
  BrowserOcrEngine,
  'start' | 'readPage' | 'stop' | 'currentBackend'
> &
  Partial<Pick<BrowserOcrEngine, 'runPool' | 'activeWorkers' | 'requestWorkers' | 'wakePool'>>;

export interface BrowserOcrRunOptions extends EngineEvents {
  onPage?: (done: number, total: number) => void;
  signal?: AbortSignal;
  /** Initial 0-based page index to start OCR from (defaults to reader anchor or 0). */
  startPage?: number;
  /** Tests: the engine to read with. */
  engine?: BrowserOcrEngineLike;
  /** Tests: stands in for `navigator.locks`. */
  locks?: Pick<LockManager, 'request'>;
}

interface VolumeJob {
  volumeUuid: string;
  volumeTitle: string;
  sourcePages: Page[];
  images: (File | undefined)[];
  existingLayerPages: Page[] | null;
  totalPages: number;
  remaining: Set<number>;
  activePages: Set<number>;
  anchor: number;
  done: number;
  failed: number;
  writtenCount: number;
  aborted: boolean;
  gone: boolean;
  settled: boolean;
  pending: Map<number, Page>;
  flushChain: Promise<boolean>;
  opts: BrowserOcrRunOptions;
  promise: Promise<BrowserOcrResult>;
  resolve: (result: BrowserOcrResult) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
}

/** A page dict from bunko's layout, on the volume's own image name. */
export function pageFromEngine(dict: Record<string, unknown>, source: Page): Page {
  const version =
    typeof dict.version === 'string' && dict.version.trim()
      ? dict.version
      : source.version.trim() || FALLBACK_PAGE_VERSION;
  return {
    version,
    img_width: typeof dict.img_width === 'number' ? dict.img_width : source.img_width,
    img_height: typeof dict.img_height === 'number' ? dict.img_height : source.img_height,
    blocks: Array.isArray(dict.blocks) ? (dict.blocks as Block[]) : [],
    img_path: source.img_path
  };
}

export function isPageAlreadyRead(page: Page | undefined): boolean {
  if (!page) return false;
  return (page.blocks?.length ?? 0) > 0 || (page.version ?? '').trim() !== '';
}

function clampPageIndex(index: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(total - 1, Math.floor(index)));
}

export class BrowserOcrScheduler {
  private readonly jobs = new Map<string, VolumeJob>();
  private readonly activeTasks = new Map<number, { job: VolumeJob; pageIndex: number }>();
  private nextTaskId = 1;
  private loopPromise: Promise<void> | null = null;
  private engine: BrowserOcrEngineLike | null = null;
  private backend: BrowserOcrBackend | null = null;
  private workers = 0;
  private poolPhase: 'idle' | 'starting' | 'downloading' | 'running' = 'idle';
  private downloadLoaded: number | undefined;
  private downloadTotal: number | undefined;

  constructor(
    private readonly defaultEngineFactory?: (events: EngineEvents) => BrowserOcrEngineLike,
    private readonly defaultLocks?: Pick<LockManager, 'request'>,
    private readonly lockRetryMs: number = 400
  ) {}

  async enqueue(volumeUuid: string, opts: BrowserOcrRunOptions = {}): Promise<BrowserOcrResult> {
    const existing = this.jobs.get(volumeUuid);
    if (existing) return existing.promise;

    const locks =
      opts.locks ??
      this.defaultLocks ??
      (typeof navigator !== 'undefined' ? navigator.locks : undefined);
    if (!locks) {
      throw new Error('In-browser OCR requires a secure context (HTTPS or localhost)');
    }
    if (opts.signal?.aborted) return { status: 'stopped', pages: 0 };

    const volume = await db.volumes.get(volumeUuid);
    if (!volume || !isVolumeInstalled(volume)) return { status: 'gone' };
    const [ocr, files] = await Promise.all([
      db.volume_ocr.get(volumeUuid),
      db.volume_files.get(volumeUuid)
    ]);
    if (!ocr || !files) return { status: 'gone' };

    const sourcePages = ocr.pages;
    const totalPages = sourcePages.length;
    const images = matchFilesToPages(files.files, sourcePages);
    const missing = new Set(volume.missing_page_paths ?? []);

    const [existingMeta, existingLayerPages] = await Promise.all([
      getLayerMeta(db, volumeUuid, BROWSER_OCR_LAYER_ID),
      getLayerPages(db, volumeUuid, BROWSER_OCR_LAYER_ID)
    ]);

    // If bunko (or a completed earlier run) already generated `ppocr-manga`,
    // skip re-running and never overwrite or re-upload it.
    if (existingMeta && !existingMeta.incomplete && existingMeta.cloud) {
      opts.onPage?.(totalPages, totalPages);
      return {
        status: 'done',
        pages: totalPages,
        failed: 0,
        alreadyComplete: true,
        backend: this.backend ?? 'wasm'
      };
    }

    const remaining = new Set<number>();
    let done = 0;
    for (let i = 0; i < totalPages; i++) {
      const image = images[i];
      const existingPage = existingLayerPages?.[i];
      if (image && !isPageAlreadyRead(existingPage) && !missing.has(sourcePages[i].img_path)) {
        remaining.add(i);
      } else {
        done++;
      }
    }

    if (remaining.size === 0) {
      if (existingMeta?.incomplete) {
        const finalized = await upsertLayerPages(volumeUuid, BROWSER_OCR_LAYER_ID, {
          name: layerNameForId(BROWSER_OCR_LAYER_ID),
          kind: 'ocr',
          engine: BROWSER_OCR_LAYER_ID,
          sourcePages,
          pages: new Map(),
          baseline: existingLayerPages,
          blankVersion: '',
          incomplete: false,
          passive: true
        });
        if (finalized) triggerLayerPush();
      }
      opts.onPage?.(done, totalPages);
      return {
        status: 'done',
        pages: done,
        failed: 0,
        alreadyComplete: !existingMeta?.incomplete,
        backend: this.backend ?? 'wasm'
      };
    }

    // Create/mark the `ppocr-manga` layer immediately as incomplete (and
    // unpaused) so the reader & layer picker show "PP-OCR Manga (Incomplete)"
    // while running instead of falling back to "mokuro", and layer-sync never
    // pushes it yet.
    const initialized = await upsertLayerPages(volumeUuid, BROWSER_OCR_LAYER_ID, {
      name: layerNameForId(BROWSER_OCR_LAYER_ID),
      kind: 'ocr',
      engine: BROWSER_OCR_LAYER_ID,
      sourcePages,
      pages: new Map(),
      baseline: existingLayerPages,
      blankVersion: '',
      incomplete: true,
      paused: false
    });
    if (!initialized) return { status: 'gone' };

    let resolveJob!: (r: BrowserOcrResult) => void;
    let rejectJob!: (e: unknown) => void;
    const promise = new Promise<BrowserOcrResult>((resolve, reject) => {
      resolveJob = resolve;
      rejectJob = reject;
    });

    const job: VolumeJob = {
      volumeUuid,
      volumeTitle: volume.volume_title,
      sourcePages,
      images,
      existingLayerPages: existingLayerPages ?? initialized.pages,
      totalPages,
      remaining,
      activePages: new Set(),
      anchor: clampPageIndex(opts.startPage ?? getBrowserOcrAnchor(volumeUuid) ?? 0, totalPages),
      done,
      failed: 0,
      writtenCount: 0,
      aborted: false,
      gone: false,
      settled: false,
      pending: new Map(),
      flushChain: Promise.resolve(true),
      opts,
      promise,
      resolve: resolveJob,
      reject: rejectJob,
      cleanup: () => {}
    };

    const unsubscribeAnchor = subscribeBrowserOcrAnchor(volumeUuid, (next) => {
      job.anchor = clampPageIndex(next, job.totalPages);
      this.publishJobStatus(job);
    });
    const onAbort = () => {
      this.cancelJob(job);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    job.cleanup = () => {
      unsubscribeAnchor();
      opts.signal?.removeEventListener('abort', onAbort);
    };

    this.jobs.set(volumeUuid, job);
    this.publishJobStatus(job);

    if (this.loopPromise) {
      this.engine?.requestWorkers?.(this.totalRemaining());
      this.engine?.wakePool?.();
    } else {
      const customEngine = opts.engine;
      const run = this.runPoolLoop(locks, customEngine).finally(() => {
        if (this.loopPromise === run) this.loopPromise = null;
      });
      this.loopPromise = run;
    }

    return promise;
  }

  private totalRemaining(): number {
    let total = 0;
    for (const job of this.jobs.values()) {
      if (!job.aborted && !job.gone) {
        total += job.remaining.size + job.activePages.size;
      }
    }
    return total;
  }

  /** Pages no worker has taken yet. */
  private waitingPages(): number {
    let total = 0;
    for (const job of this.jobs.values()) {
      if (!job.aborted && !job.gone) total += job.remaining.size;
    }
    return total;
  }

  private hasRunnableJobs(): boolean {
    for (const job of this.jobs.values()) {
      if (!job.aborted && !job.gone && job.remaining.size > 0) return true;
    }
    return false;
  }

  private publishJobStatus(job: VolumeJob): void {
    if (job.settled) return;
    let phase: 'queued' | 'starting' | 'downloading' | 'running';
    if (this.poolPhase === 'downloading') phase = 'downloading';
    else if (this.poolPhase === 'starting' || this.poolPhase === 'idle') phase = 'starting';
    else if (job.activePages.size > 0 || job.done > 0) phase = 'running';
    else phase = 'queued';
    setBrowserOcrStatus(job.volumeUuid, {
      volumeUuid: job.volumeUuid,
      phase,
      backend: this.backend,
      workers: this.workers,
      totalPages: job.totalPages,
      donePages: job.done,
      failedPages: job.failed,
      activePages: new Set(job.activePages),
      queuedPages: new Set(job.remaining),
      downloadLoaded: phase === 'downloading' ? this.downloadLoaded : undefined,
      downloadTotal: phase === 'downloading' ? this.downloadTotal : undefined,
      anchorPage: job.anchor
    });
  }

  private publishAllStatuses(): void {
    for (const job of this.jobs.values()) this.publishJobStatus(job);
  }

  private cancelJob(job: VolumeJob): void {
    if (job.settled || job.aborted) return;
    job.aborted = true;
    job.remaining.clear();
    // If no other runnable jobs remain, terminate workers immediately.
    let anyOtherActive = false;
    for (const other of this.jobs.values()) {
      if (other !== job && !other.aborted && !other.gone && !other.settled) {
        anyOtherActive = true;
        break;
      }
    }
    if (!anyOtherActive) {
      this.engine?.stop();
    }
    if (job.activePages.size === 0) {
      void this.finalizeJob(job, { status: 'stopped', pages: job.done });
    }
  }

  private enqueueFlush(job: VolumeJob): Promise<boolean> {
    if (job.pending.size === 0) return job.flushChain;
    const batch = job.pending;
    job.pending = new Map();
    const layerName = layerNameForId(BROWSER_OCR_LAYER_ID);
    job.flushChain = job.flushChain.then(async (ok) => {
      if (!ok) return false;
      const wrote =
        (await upsertLayerPages(job.volumeUuid, BROWSER_OCR_LAYER_ID, {
          name: layerName,
          kind: 'ocr',
          engine: BROWSER_OCR_LAYER_ID,
          sourcePages: job.sourcePages,
          pages: batch,
          baseline: job.existingLayerPages,
          blankVersion: '',
          incomplete: true
        })) !== null;
      if (!wrote) {
        job.gone = true;
        job.remaining.clear();
      }
      return wrote;
    });
    return job.flushChain;
  }

  private async finalizeJob(job: VolumeJob, forcedResult?: BrowserOcrResult): Promise<void> {
    if (job.settled) return;
    job.settled = true;
    this.jobs.delete(job.volumeUuid);
    job.cleanup();
    setBrowserOcrStatus(job.volumeUuid, null);

    try {
      const flushed = await this.enqueueFlush(job);
      // Publish partial counts once when a run stops short of its final write.
      if (
        flushed &&
        !job.gone &&
        job.writtenCount > 0 &&
        (forcedResult || job.aborted || job.failed)
      ) {
        await syncLayerCharCounts(job.volumeUuid);
      }
      if (forcedResult) {
        if (forcedResult.status === 'stopped') {
          if (job.done === 0 && job.writtenCount === 0) {
            await deleteLayerRows(db, job.volumeUuid, BROWSER_OCR_LAYER_ID).catch(() => {});
            await syncLayerCharCounts(job.volumeUuid).catch(() => {});
          } else {
            await updateLayerMeta(db, job.volumeUuid, BROWSER_OCR_LAYER_ID, {
              paused: true
            }).catch(() => {});
          }
        }
        job.resolve(forcedResult);
        return;
      }
      if (!flushed || job.gone) {
        job.resolve({ status: 'gone' });
        return;
      }
      if (job.aborted) {
        if (job.done === 0 && job.writtenCount === 0) {
          await deleteLayerRows(db, job.volumeUuid, BROWSER_OCR_LAYER_ID).catch(() => {});
          await syncLayerCharCounts(job.volumeUuid).catch(() => {});
        } else {
          await updateLayerMeta(db, job.volumeUuid, BROWSER_OCR_LAYER_ID, {
            paused: true
          }).catch(() => {});
        }
        job.resolve({ status: 'stopped', pages: job.done });
        return;
      }
      // Mark complete and trigger automatic cloud upload only when every page
      // succeeded; partial/failed runs stay flagged `incomplete: true` locally.
      if (job.failed === 0) {
        const finalized = await upsertLayerPages(job.volumeUuid, BROWSER_OCR_LAYER_ID, {
          name: layerNameForId(BROWSER_OCR_LAYER_ID),
          kind: 'ocr',
          engine: BROWSER_OCR_LAYER_ID,
          sourcePages: job.sourcePages,
          pages: new Map(),
          baseline: job.existingLayerPages,
          blankVersion: '',
          incomplete: false,
          passive: true
        });
        if (!finalized) {
          job.resolve({ status: 'gone' });
          return;
        }
        triggerLayerPush();
      }
      job.resolve({
        status: 'done',
        pages: job.done,
        failed: job.failed,
        backend: this.backend ?? this.engine?.currentBackend ?? 'wasm'
      });
    } catch (error) {
      job.reject(error);
    }
  }

  private pickFromJob(job: VolumeJob): { index: number; file: Blob } | null {
    if (job.aborted || job.gone || job.settled) return null;
    for (;;) {
      const pageIndex = pickNextPage(job.remaining, job.anchor);
      if (pageIndex === null) return null;
      job.remaining.delete(pageIndex);
      const image = job.images[pageIndex];
      if (!image) {
        job.done++;
        job.opts.onPage?.(job.done, job.totalPages);
        this.publishJobStatus(job);
        if (job.remaining.size === 0 && job.activePages.size === 0) {
          void this.finalizeJob(job);
        }
        continue;
      }
      const taskId = this.nextTaskId++;
      this.activeTasks.set(taskId, { job, pageIndex });
      return { index: taskId, file: image };
    }
  }

  private pickNextTask(): { index: number; file: Blob } | null {
    // 1. Always prioritize pages of the volume currently open in Reader.
    const readingUuid = getActiveReadingVolume();
    if (readingUuid) {
      const readingJob = this.jobs.get(readingUuid);
      if (readingJob) {
        const task = this.pickFromJob(readingJob);
        if (task) return task;
      }
    }
    // 2. Otherwise process queued volumes in FIFO order.
    for (const job of this.jobs.values()) {
      const task = this.pickFromJob(job);
      if (task) return task;
    }
    return null;
  }

  private createSharedEngine(customEngine?: BrowserOcrEngineLike): BrowserOcrEngineLike {
    const events: EngineEvents = {
      onDownload: (loaded, total) => {
        this.poolPhase = 'downloading';
        this.downloadLoaded = loaded;
        this.downloadTotal = total;
        this.publishAllStatuses();
        for (const job of this.jobs.values()) job.opts.onDownload?.(loaded, total);
      },
      onBackend: (nextBackend, reason) => {
        this.backend = nextBackend;
        this.publishAllStatuses();
        for (const job of this.jobs.values()) job.opts.onBackend?.(nextBackend, reason);
      },
      onWorkers: (count) => {
        this.workers = count;
        this.publishAllStatuses();
        for (const job of this.jobs.values()) job.opts.onWorkers?.(count);
      }
    };
    if (customEngine) return customEngine;
    if (this.defaultEngineFactory) return this.defaultEngineFactory(events);
    const prefs = get(miscSettings);
    const allowWebGpu = prefs.browserOcrBackend !== 'wasm';
    const concurrency = prefs.browserOcrWorkers > 0 ? prefs.browserOcrWorkers : undefined;
    // Whatever the settings leave on Auto is measured. iPhone and iPad have one
    // set-up that fits their memory, so there is nothing to choose.
    const auto = prefs.browserOcrBackend === 'auto' || concurrency === undefined;
    const tuner =
      auto && !isAppleMobile()
        ? new PoolTuner({
            limits: poolLimits(),
            fixedWorkers: concurrency,
            only: prefs.browserOcrBackend === 'auto' ? undefined : prefs.browserOcrBackend,
            oneBackendAtATime: isLowMemoryDevice()
          })
        : undefined;
    return new BrowserOcrEngine(
      events,
      undefined,
      () => allowWebGpu && typeof navigator !== 'undefined' && 'gpu' in navigator,
      concurrency,
      undefined,
      tuner
    );
  }

  private async runPoolLoop(
    locks: Pick<LockManager, 'request'>,
    customEngine?: BrowserOcrEngineLike
  ): Promise<void> {
    let lockAcquired = false;
    const acquireAndRun = async () => {
      await locks.request(BROWSER_OCR_LOCK, { ifAvailable: true }, async (lock) => {
        if (!lock) return;
        lockAcquired = true;
        await this.executeLocked(customEngine);
      });
    };

    await acquireAndRun();
    // On a fast page refresh (especially in Safari), the dying document's Web
    // Lock can take a brief moment to release. Retry once before reporting busy.
    if (!lockAcquired && this.lockRetryMs > 0 && this.hasRunnableJobs()) {
      await new Promise((r) => setTimeout(r, this.lockRetryMs));
      if (this.hasRunnableJobs()) {
        await acquireAndRun();
      }
    }

    if (!lockAcquired) {
      for (const job of [...this.jobs.values()]) {
        await this.finalizeJob(job, { status: 'busy' });
      }
    }
  }

  private async executeLocked(customEngine?: BrowserOcrEngineLike): Promise<void> {
    this.poolPhase = 'starting';
    this.downloadLoaded = undefined;
    this.downloadTotal = undefined;
    this.publishAllStatuses();

    const engine = this.createSharedEngine(customEngine);
    this.engine = engine;

    try {
      const startedBackend = await engine.start(Math.max(1, this.totalRemaining()));
      this.backend = startedBackend;
      this.workers = engine.activeWorkers ?? 1;
      this.poolPhase = 'running';
      this.downloadLoaded = undefined;
      this.downloadTotal = undefined;
      this.publishAllStatuses();

      const handleStart = (taskId: number) => {
        const entry = this.activeTasks.get(taskId);
        if (!entry) return;
        entry.job.activePages.add(entry.pageIndex);
        this.publishJobStatus(entry.job);
      };

      const handlePage = async (taskId: number, dict: Record<string, unknown>) => {
        const entry = this.activeTasks.get(taskId);
        if (!entry) return;
        this.activeTasks.delete(taskId);
        const { job, pageIndex } = entry;
        job.activePages.delete(pageIndex);

        if (!job.aborted && !job.gone && !job.settled) {
          const page = pageFromEngine(dict, job.sourcePages[pageIndex]);
          job.pending.set(pageIndex, page);
          job.writtenCount++;
          job.done++;
          emitBrowserOcrPage({
            volumeUuid: job.volumeUuid,
            layerId: BROWSER_OCR_LAYER_ID,
            pageIndex,
            page
          });
          job.opts.onPage?.(job.done, job.totalPages);
          this.publishJobStatus(job);
          if (
            job.pending.size >= flushEveryPages() ||
            pageIndex === job.anchor ||
            pageIndex === job.anchor + 1 ||
            job.remaining.size === 0
          ) {
            await this.enqueueFlush(job);
          }
        }

        if (job.remaining.size === 0 && job.activePages.size === 0) {
          await this.finalizeJob(job);
        }
      };

      const handleError = async (taskId: number, error: Error) => {
        const entry = this.activeTasks.get(taskId);
        if (!entry) return;
        this.activeTasks.delete(taskId);
        const { job, pageIndex } = entry;
        job.activePages.delete(pageIndex);

        if (!job.aborted && !job.gone && !job.settled) {
          job.failed++;
          job.done++;
          console.warn(`[Browser OCR] page ${pageIndex + 1} of ${job.volumeTitle}:`, error);
          job.opts.onPage?.(job.done, job.totalPages);
          this.publishJobStatus(job);
        }

        if (job.remaining.size === 0 && job.activePages.size === 0) {
          await this.finalizeJob(job);
        }
      };

      while (this.hasRunnableJobs()) {
        if (engine.runPool) {
          await engine.runPool(
            () => this.pickNextTask(),
            {
              onStart: handleStart,
              onPage: handlePage,
              onError: handleError,
              pagesLeft: () => this.waitingPages()
            },
            Math.max(1, this.totalRemaining())
          );
        } else {
          for (;;) {
            const task = this.pickNextTask();
            if (!task) break;
            handleStart(task.index);
            try {
              const dict = await engine.readPage(task.file);
              await handlePage(task.index, dict);
            } catch (error) {
              const entry = this.activeTasks.get(task.index);
              if (entry?.job.aborted) {
                this.activeTasks.delete(task.index);
                entry.job.activePages.delete(entry.pageIndex);
                if (entry.job.activePages.size === 0) {
                  await this.finalizeJob(entry.job);
                }
                continue;
              }
              await handleError(
                task.index,
                error instanceof Error ? error : new Error(String(error))
              );
            }
          }
        }
        // If the engine was stopped because the only job aborted, break out cleanly.
        if (!this.hasRunnableJobs()) break;
      }

      // Finalize any remaining jobs (e.g. aborted mid-flight).
      for (const job of [...this.jobs.values()]) {
        job.activePages.clear();
        await this.finalizeJob(job);
      }
    } catch (error) {
      for (const job of [...this.jobs.values()]) {
        job.activePages.clear();
        if (job.aborted) {
          await this.finalizeJob(job, { status: 'stopped', pages: job.done });
        } else {
          job.settled = true;
          this.jobs.delete(job.volumeUuid);
          job.cleanup();
          setBrowserOcrStatus(job.volumeUuid, null);
          job.reject(error);
        }
      }
    } finally {
      this.activeTasks.clear();
      engine.stop();
      this.engine = null;
      this.backend = null;
      this.workers = 0;
      this.poolPhase = 'idle';
      this.downloadLoaded = undefined;
      this.downloadTotal = undefined;
    }
  }
}

/** The app's shared universal OCR scheduler. */
export const browserOcrScheduler = new BrowserOcrScheduler();

export async function runBrowserOcr(
  volumeUuid: string,
  opts: BrowserOcrRunOptions = {}
): Promise<BrowserOcrResult> {
  // Tests injecting a custom engine or lock manager get an isolated scheduler
  // unless they call `browserOcrScheduler.enqueue` directly.
  if (opts.engine || opts.locks) {
    const isolated = new BrowserOcrScheduler(undefined, undefined, 0);
    return isolated.enqueue(volumeUuid, opts);
  }
  return browserOcrScheduler.enqueue(volumeUuid, opts);
}

/** Schedule an automatic cloud/bunko upload for the completed `ppocr-manga` layer. */
function triggerLayerPush(): void {
  void import('#lib/metadata/layer-sync.js')
    .then(({ scheduleLayerPush }) => scheduleLayerPush())
    .catch((error) => console.debug('[Browser OCR] layer push skipped:', error));
}
