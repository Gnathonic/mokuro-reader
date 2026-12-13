/**
 * Reactive state and live event bus for in-browser OCR runs:
 * - `browserOcrStatus`: per-volume volume/page progress for Reader HUD,
 *   VolumeItem badges, and ProgressTracker.
 * - `setBrowserOcrAnchor` / `subscribeBrowserOcrAnchor`: lets Reader feed the
 *   user's current 0-based page index into a running volume's priority queue.
 * - `emitBrowserOcrPage` / `subscribeBrowserOcrPages`: pushes each finished
 *   page immediately to any open Reader so text boxes appear live without
 *   waiting for the whole volume or reloading images.
 */
import { writable, type Readable } from 'svelte/store';
import type { Page } from '#lib/types/index.js';
import type { BrowserOcrBackend } from './protocol';

export interface BrowserOcrVolumeStatus {
  volumeUuid: string;
  phase: 'queued' | 'starting' | 'downloading' | 'running';
  backend: BrowserOcrBackend | null;
  workers: number;
  totalPages: number;
  donePages: number;
  failedPages: number;
  /** 0-based page indices currently being processed by workers. */
  activePages: ReadonlySet<number>;
  /** 0-based page indices still waiting in the queue. */
  queuedPages: ReadonlySet<number>;
  downloadLoaded?: number;
  downloadTotal?: number;
  /** Current 0-based anchor page index the queue radiates from. */
  anchorPage: number;
}

export interface BrowserOcrPageEvent {
  volumeUuid: string;
  /** Layer id the page was written into (`ppocr-manga`). */
  layerId: string;
  pageIndex: number;
  page: Page;
}

const statusWritable = writable<ReadonlyMap<string, BrowserOcrVolumeStatus>>(new Map());
export const browserOcrStatus: Readable<ReadonlyMap<string, BrowserOcrVolumeStatus>> = {
  subscribe: statusWritable.subscribe
};

export function setBrowserOcrStatus(
  volumeUuid: string,
  status: BrowserOcrVolumeStatus | null
): void {
  statusWritable.update((prev) => {
    const next = new Map(prev);
    if (status === null) next.delete(volumeUuid);
    else next.set(volumeUuid, status);
    return next;
  });
}

const anchors = new Map<string, number>();
const anchorListeners = new Map<string, Set<(pageIndex: number) => void>>();

export function setBrowserOcrAnchor(volumeUuid: string, pageIndex: number): void {
  const clamped = Math.max(0, Math.floor(pageIndex));
  if (anchors.get(volumeUuid) === clamped) return;
  anchors.set(volumeUuid, clamped);
  const listeners = anchorListeners.get(volumeUuid);
  if (listeners) {
    for (const cb of listeners) cb(clamped);
  }
}

export function getBrowserOcrAnchor(volumeUuid: string): number | undefined {
  return anchors.get(volumeUuid);
}

export function subscribeBrowserOcrAnchor(
  volumeUuid: string,
  cb: (pageIndex: number) => void
): () => void {
  let set = anchorListeners.get(volumeUuid);
  if (!set) {
    set = new Set();
    anchorListeners.set(volumeUuid, set);
  }
  set.add(cb);
  return () => {
    set!.delete(cb);
    if (set!.size === 0) anchorListeners.delete(volumeUuid);
  };
}

const pageListeners = new Map<string, Set<(event: BrowserOcrPageEvent) => void>>();

export function emitBrowserOcrPage(event: BrowserOcrPageEvent): void {
  const listeners = pageListeners.get(event.volumeUuid);
  if (!listeners) return;
  for (const cb of listeners) cb(event);
}

export function subscribeBrowserOcrPages(
  volumeUuid: string,
  cb: (event: BrowserOcrPageEvent) => void
): () => void {
  let set = pageListeners.get(volumeUuid);
  if (!set) {
    set = new Set();
    pageListeners.set(volumeUuid, set);
  }
  set.add(cb);
  return () => {
    set!.delete(cb);
    if (set!.size === 0) pageListeners.delete(volumeUuid);
  };
}

/** Currently open volume in Reader (prioritized first in the universal OCR pool). */
let activeReadingVolumeUuid: string | null = null;
const readingVolumeListeners = new Set<(volumeUuid: string | null) => void>();

export function setActiveReadingVolume(volumeUuid: string | null): void {
  if (activeReadingVolumeUuid === volumeUuid) return;
  activeReadingVolumeUuid = volumeUuid;
  for (const cb of readingVolumeListeners) cb(volumeUuid);
}

export function getActiveReadingVolume(): string | null {
  return activeReadingVolumeUuid;
}

export function subscribeActiveReadingVolume(cb: (volumeUuid: string | null) => void): () => void {
  readingVolumeListeners.add(cb);
  return () => readingVolumeListeners.delete(cb);
}

/** Per-session dismissal of the reader's "Run OCR" offer, keyed by volumeUuid. */
const dismissedOffers = new Set<string>();

export function isBrowserOcrOfferDismissed(volumeUuid: string): boolean {
  return dismissedOffers.has(volumeUuid);
}

export function dismissBrowserOcrOffer(volumeUuid: string): void {
  dismissedOffers.add(volumeUuid);
}
