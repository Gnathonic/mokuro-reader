import { streamScopeOf } from '#lib/catalog/stream-scope.js';
import { libraryOf } from '#lib/util/sync/library-access.js';
import {
  PageAccessError,
  type PageAccess,
  type PageFile,
  type PageFolder
} from '#lib/util/sync/provider-interface.js';
import { providerManager } from '#lib/util/sync/provider-manager.js';
import { pageCache } from './page-cache';
import { fetchPage } from './page-fetch';

/** Installs load their pages in the order they ask. */
let asked = 0;

/**
 * The bytes of a file of Local Folder, read once and whole. The file itself would be
 * opened again by everything that follows (is it an image, the cover, the save), and on
 * Android it is the number of reads that counts (docs/agents/streaming.md).
 */
export async function readWhole(file: Blob): Promise<Blob> {
  return new Blob([await file.arrayBuffer()], { type: file.type });
}

/** Never a second copy of what the provider has read whole already. */
const reading = (access: PageAccess, whole: boolean): PageAccess => ({
  ...access,
  readPage: (folder, page, opts) => access.readPage(folder, page, { ...opts, whole })
});

/** `whole`: as {@link readWhole} does. A page the reader is just loading comes as it loads it. */
export async function fetchPageForInstall(
  folder: PageFolder,
  page: PageFile,
  signal: AbortSignal,
  { whole = false } = {}
): Promise<File> {
  signal.throwIfAborted();
  const provider = providerManager.getActiveProvider();
  if (provider?.type !== folder.provider) {
    throw new PageAccessError('Not connected', folder.provider, 'sign-in');
  }
  const scope = streamScopeOf(provider);
  const keeps = scope !== null && (await pageCache.beginInstall(scope, folder.path));
  // Where a stored Blob is a faithful copy, the page need not pass through memory.
  const asBlob = keeps && (await storesBlobs());
  const kept = keeps ? await pageCache.read(scope, folder.path, page, { asBlob }) : null;
  signal.throwIfAborted();
  if (kept) return kept;

  const { pages } = libraryOf(provider);
  const fetching = fetchPage(
    { scope, folder, page, access: reading(pages, whole) },
    { level: 'install', rank: asked++ }
  );
  const abort = () => fetching.abort();
  signal.addEventListener('abort', abort);
  try {
    const file = await fetching.file;
    // Not before it is kept: what the next try finds is what was reported as done.
    if ((await fetching.kept) && asBlob) {
      return (await pageCache.read(scope!, folder.path, page, { asBlob })) ?? file;
    }
    return file;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

let blobs: Promise<boolean> | undefined;

function storesBlobs(): Promise<boolean> {
  return (blobs ??= import('#lib/import/archive-reader.js')
    .then(({ storesBlobsFaithfully }) => storesBlobsFaithfully())
    .catch(() => false));
}
