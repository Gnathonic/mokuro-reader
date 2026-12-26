import { streamScopeOf } from '#lib/catalog/stream-scope.js';
import { normalizeVolumeTitleKey } from '#lib/metadata/series-key.js';
import type { SyncProvider } from './provider-interface';

/**
 * The page folders this device began to upload and has not finished, by account.
 * Kept across reloads: a listing shows a folder, not that pages are missing in it.
 */
const STORAGE_KEY = 'page_folder_uploads_unfinished';

/** `account` is the stream scope, or the provider's type while that is not known. */
interface Note {
  account: string;
  path: string;
  /** This folder has every page, while the note of another one is kept that may be the same. */
  done?: true;
}

function notes(): Note[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    if (!Array.isArray(stored)) return [];
    return stored.filter(
      (note): note is Note => typeof note?.account === 'string' && typeof note.path === 'string'
    );
  } catch {
    return [];
  }
}

/**
 * Is `note` about this folder of the account that is signed in? While either
 * account is not known, the provider's type decides: a doubt keeps the archive.
 * `maybe`: a Local Folder has another id when it is picked again after a sign-out.
 */
function match(note: Note, provider: SyncProvider, path: string): 'yes' | 'maybe' | 'no' {
  if (note.path !== normalizeVolumeTitleKey(path)) return 'no';
  const scope = streamScopeOf(provider);
  if (note.account === provider.type || note.account === scope) return 'yes';
  if (!note.account.startsWith(`${provider.type}:`)) return 'no';
  if (provider.libraryId) return 'maybe';
  return scope === null ? 'yes' : 'no';
}

const isInDoubt = (held: Note[], provider: SyncProvider, path: string) =>
  held.some((note) => !note.done && match(note, provider, path) === 'maybe');

/** `path`: `<Series>/<Volume>`, in any spelling. */
export function isUploadUnfinished(provider: SyncProvider, path: string): boolean {
  const held = notes();
  const own = held.find((note) => match(note, provider, path) === 'yes');
  return own ? !own.done : isInDoubt(held, provider, path);
}

export function noteUpload(provider: SyncProvider, path: string, unfinished: boolean): void {
  const held = notes();
  const kept = held.filter((note) => match(note, provider, path) !== 'yes');
  const own = {
    account: streamScopeOf(provider) ?? provider.type,
    path: normalizeVolumeTitleKey(path)
  };
  if (unfinished) kept.push(own);
  else if (isInDoubt(kept, provider, path)) kept.push({ ...own, done: true });
  else if (kept.length === held.length) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(kept));
  } catch (error) {
    console.warn('[page folders] could not note an unfinished upload:', error);
  }
}
