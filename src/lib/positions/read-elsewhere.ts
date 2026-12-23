/**
 * Which places in this device's records were reached on ANOTHER device, while only the
 * page is known of that reading and not whether it finished the volume. A position names
 * a page (`positions.json`, the "Jump" answer), and where no page number says "finished"
 * (a streamed volume, or a closed one, whose row is not read) the flag is still to come
 * with `volume-data.json`. When the last page then shows here at such a place, the finish
 * is of that reading: `updateProgress` gives it that time, and it is no news of this device.
 *
 * A note is about the record with that very stamp, so any turn here ends it. So does
 * `volume-data.json` once it holds the reading itself, finished or not. Persisted
 * (`positions:elsewhere`): the volume may be opened days later. Storage is a convenience:
 * when it throws, the notes live in memory.
 *
 * LEAF MODULE: no stores, no IO.
 */

export interface ReadElsewhere {
  /** The stamp of this device's record, ms. */
  stamp: number;
  /** When the place was reached over there, ms. */
  readAt: number;
  /** The last page on screen there; absent = a position, which names one page only. */
  last?: number;
}

const STORAGE_KEY = 'positions:elsewhere';

let notes: Map<string, ReadElsewhere> | null = null;

function load(): Map<string, ReadElsewhere> {
  if (notes) return notes;
  notes = new Map();
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    for (const [volume, note] of Object.entries(parsed ?? {})) {
      const { stamp, readAt, last } = (note ?? {}) as Partial<ReadElsewhere>;
      if (Number.isFinite(stamp) && Number.isFinite(readAt)) {
        notes.set(volume, { stamp: stamp!, readAt: readAt!, last });
      }
    }
  } catch {
    // Unreadable storage: start empty, in memory.
  }
  return notes;
}

function save(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(load())));
  } catch {
    // In memory only.
  }
}

/** The record now stands where another device was. */
export function noteReadElsewhere(volume: string, note: ReadElsewhere): void {
  load().set(volume, note);
  save();
}

/**
 * When another device reached the place of the record with `stamp`, and with it, as far
 * as is known, the end of the volume of `pageCount` pages; undefined: none did.
 */
export function readToEndElsewhereAt(
  volume: string,
  stamp: number,
  pageCount = 0
): number | undefined {
  const note = load().get(volume);
  return note?.stamp === stamp && (note.last ?? pageCount) >= pageCount ? note.readAt : undefined;
}

/** Drops every note that `holds` denies. */
export function keepReadElsewhere(holds: (volume: string, note: ReadElsewhere) => boolean): void {
  const all = load();
  const size = all.size;
  for (const [volume, note] of [...all]) if (!holds(volume, note)) all.delete(volume);
  if (all.size !== size) save();
}

/** Tests: forget the notes in memory (and, unless kept, the stored ones). */
export function _resetReadElsewhereForTests({ keepStorage = false } = {}): void {
  notes = null;
  if (!keepStorage) localStorage.removeItem(STORAGE_KEY);
}
