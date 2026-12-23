/**
 * Which volume the reader has open, and since when. The position sync uses it
 * to tell "opened, not read yet" (move to the newer position, with a toast)
 * from "the user has turned a page here" (leave it to the offer).
 */

import { writable, type Readable } from 'svelte/store';

/** The files that say what other devices did in a volume: `positions.json`, `volume-data.json`. */
export type AskedFile = 'positions' | 'progress';

interface ReaderOpen {
  volume: string;
  openedAt: number;
}
interface UnansweredOpen extends ReaderOpen {
  waitsFor: readonly AskedFile[];
}

let open: ReaderOpen | null = null;
const unanswered = writable<UnansweredOpen | null>(null);

/**
 * The open volume, until the cloud was asked for both files after the open and has
 * answered, or a request failed. While its record is from before `openedAt`, an
 * answer can still move the reader or say that another device has finished the
 * volume: what opening alone would claim (a finish) waits for them, or it would be
 * the newest and win.
 */
export const unansweredOpen: Readable<UnansweredOpen | null> = { subscribe: unanswered.subscribe };

export function noteReaderOpened(volume: string, at: number = Date.now()): void {
  open = { volume, openedAt: at };
  unanswered.set({ ...open, waitsFor: ['positions', 'progress'] });
}

/** The cloud is asked for `file` now; call what this returns once it has answered or failed. */
export function askingForOpen(file: AskedFile): () => void {
  const asker = open;
  return () => {
    if (open !== asker) return;
    unanswered.update((waiting) => {
      const waitsFor = waiting?.waitsFor.filter((other) => other !== file) ?? [];
      return waiting && waitsFor.length > 0 ? { ...waiting, waitsFor } : null;
    });
  };
}

/**
 * The user has made the open volume's position theirs, though its stamp may
 * be older than the open (a look-up gave its claim back): a newer position
 * elsewhere is an offer from now on, never a silent move under the reader.
 */
export function noteReaderTurned(volume: string): void {
  if (open?.volume !== volume) return;
  open = { volume, openedAt: -Infinity };
  unanswered.set(null);
}

export function noteReaderClosed(volume: string): void {
  if (open?.volume !== volume) return;
  open = null;
  unanswered.set(null);
}

export function openReader(): ReaderOpen | null {
  return open;
}
