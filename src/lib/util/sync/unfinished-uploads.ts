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
 */
function isAbout(note: Note, provider: SyncProvider, path: string): boolean {
  if (note.path !== normalizeVolumeTitleKey(path)) return false;
  const scope = streamScopeOf(provider);
  if (note.account === provider.type || note.account === scope) return true;
  return scope === null && note.account.startsWith(`${provider.type}:`);
}

/** `path`: `<Series>/<Volume>`, in any spelling. */
export function isUploadUnfinished(provider: SyncProvider, path: string): boolean {
  return notes().some((note) => isAbout(note, provider, path));
}

export function noteUpload(provider: SyncProvider, path: string, unfinished: boolean): void {
  const held = notes();
  const others = held.filter((note) => !isAbout(note, provider, path));
  if (!unfinished && others.length === held.length) return;
  const account = streamScopeOf(provider) ?? provider.type;
  const own = unfinished ? [{ account, path: normalizeVolumeTitleKey(path) }] : [];
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...others, ...own]));
  } catch (error) {
    console.warn('[page folders] could not note an unfinished upload:', error);
  }
}
