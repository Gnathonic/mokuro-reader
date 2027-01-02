/**
 * Pages that are kept and that no row names yet when their tab goes. No browser
 * finishes a write to IndexedDB that starts at `pagehide` of a reload, so they are
 * written down here, at once, and go into the row when the volume is next opened.
 */
import type { CachedPage } from '#lib/types/index.js';

const NOTES_KEY = 'streamed_pages_left';

export interface PageNote {
  scope: string;
  path: string;
  pages: Record<string, CachedPage>;
}

function notes(): PageNote[] {
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(NOTES_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((note) => note?.scope && note.pages) : [];
  } catch {
    return [];
  }
}

function write(list: PageNote[]): void {
  try {
    if (list.length > 0) globalThis.localStorage?.setItem(NOTES_KEY, JSON.stringify(list));
    else globalThis.localStorage?.removeItem(NOTES_KEY);
  } catch (error) {
    // Those pages are fetched again; the sweep takes their bytes.
    console.warn('[Streaming] kept pages not noted:', error);
  }
}

export function leaveNotes(added: PageNote[]): void {
  if (added.length > 0) write([...notes(), ...added]);
}

/** The notes of a volume, of an account, or all of them; they are not noted any more. */
export function takeNotes(scope?: string, path?: string): PageNote[] {
  const taken: PageNote[] = [];
  const left: PageNote[] = [];
  for (const note of notes()) {
    const meant =
      (scope === undefined || note.scope === scope) && (path === undefined || note.path === path);
    (meant ? taken : left).push(note);
  }
  if (taken.length > 0) write(left);
  return taken;
}
