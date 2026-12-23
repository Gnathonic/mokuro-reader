import { readable, type Readable } from 'svelte/store';
import type { VolumeMetadata } from '#lib/types/index.js';
import { notBuilt } from '#lib/util/not-built.js';

// Signatures only: WP3a replaces every body here (streaming design, 3.4).

/**
 * The user picked a volume: call it inside the click. `atEdge`: by turning past
 * the last or first page, which never starts a download.
 */
export function openVolume(_volume: VolumeMetadata, _opts?: { atEdge?: boolean }): void {
  notBuilt('openVolume');
}

/**
 * Make the routed volume readable from its page folder. Idempotent: two calls
 * for one volume share one run. The uuid can differ from the one asked for;
 * after an abort nothing is written.
 *
 * `not-streamable` also for a folder that lists 0 pages beside an archive: a
 * leftover some providers cannot tell from a volume (`recogniseFolder`). If
 * {@link openVolume} picked it, the archive's download is queued then, as the
 * pick would have; never `atEdge`, for a link or a reload. And for one whose
 * listing rejects with `nested` (`noteNestedFolder`). Without an archive,
 * 0 pages is an upload that has just begun: it opens, its pages `missing`.
 */
export async function ensureStreamOpen(
  _uuid: string,
  _signal: AbortSignal
): Promise<{ uuid: string } | 'not-streamable'> {
  return 'not-streamable';
}

export interface StreamOpening {
  uuid: string;
  state: 'connecting' | 'opening' | 'failed';
  error?: string;
}

/** The open in progress, or the one that failed; null = none. */
export const streamOpening: Readable<StreamOpening | null> = readable(null);
