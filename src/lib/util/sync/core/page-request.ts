/**
 * What the providers' `PageAccess` parts share. Free of app state, so a test
 * needs no provider for it.
 */
import { isOtherFolder, type FolderRecognition } from '../page-folders';

/** What an aborted request rejects with: the signal's own reason. */
export function abortErrorOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortErrorOf(signal);
}

/** `work`, unless `signal` aborts first; for work that takes no signal itself. */
export function abortable<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(abortErrorOf(signal));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** A response's body, telling `onBytes` about every piece that arrives. */
export async function readBody(response: Response, onBytes?: () => void): Promise<Uint8Array[]> {
  const reader = response.body?.getReader();
  if (!reader) return [new Uint8Array(await response.arrayBuffer())];
  const pieces: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return pieces;
    pieces.push(value);
    onBytes?.();
  }
}

/**
 * `SeriesListing.otherFolders` from the paths of EVERY file seen under
 * `series` (relative to the library), whatever its kind. A page folder nobody
 * looked into has no path here and is not one of them.
 */
export function otherFoldersOf(
  series: string,
  filePaths: Iterable<string>,
  recognised: (folderPath: string) => FolderRecognition | undefined
): string[] {
  const prefix = `${series}/`;
  const subfolders = new Map<string, string[]>();
  for (const path of filePaths) {
    if (!path.startsWith(prefix)) continue;
    const [name, ...inside] = path.slice(prefix.length).split('/');
    if (inside.length === 0) continue;
    const held = subfolders.get(name);
    if (held) held.push(inside.join('/'));
    else subfolders.set(name, [inside.join('/')]);
  }
  return [...subfolders]
    .filter(([name, inside]) => isOtherFolder(name, inside, recognised(prefix + name) ?? 'hidden'))
    .map(([name]) => name);
}
