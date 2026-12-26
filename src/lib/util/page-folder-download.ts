import { attestationOfListedFile, decodeMokuroSidecar } from '#lib/catalog/cloud-ocr-upgrade.js';
import { db } from '#lib/catalog/db.js';
import { noteNestedFolder } from '#lib/catalog/page-folder-verdicts.js';
import { rowsOfPageFolder } from '#lib/catalog/stream-store.js';
import { streamOf, streamScopeOf } from '#lib/catalog/stream-scope.js';
import { isMetadataOnly } from '#lib/catalog/volume-state.js';
import { storesBlobsFaithfully } from '#lib/import/archive-reader.js';
import { parseMokuroFile } from '#lib/import/processing.js';
import type { DecompressedVolume } from '#lib/import/types.js';
import { sidecarsOfVolume } from '#lib/metadata/cloud-sidecar-stamps.js';
import {
  NotAnImageError,
  dropStreamedPages,
  fetchPageForInstall,
  matchPages,
  readWhole
} from '#lib/reader/pages/index.js';
import { STALL_MS, failureOf, withStallTimer } from '#lib/reader/pages/page-fetch.js';
import type { VolumeMetadata } from '#lib/types/index.js';
import { cloudBasePath } from './cloud-fields';
import { getBasename, removeExtension } from './misc';
import { cacheManager } from './sync/cache-manager';
import { libraryOf } from './sync/library-access';
import { PROVIDER_SHORT_LABELS } from './sync/provider-display';
import type {
  CloudFileMetadata,
  PageAccessFailure,
  PageFile,
  PageFolder,
  ProviderType,
  SyncProvider
} from './sync/provider-interface';
import { providerManager } from './sync/provider-manager';
import { buildVolumeSidecarsFromData } from './volume-sidecars';

/**
 * A page folder, brought here whole for an install. Nothing in the cloud is
 * changed, and nothing is installed here: that is the download queue's.
 */

/** Only Local Folder says that it is still at work; elsewhere this is for the whole listing. */
const LISTING_MS = 60_000;
/** Pages that fail one after the other: the server has a problem, not the page. */
const GIVE_UP_AFTER = 5;
const SPARE_BYTES = 64 * 2 ** 20;
/** Of pages read whole: the browser keeps copies in memory and beside its database until the save. */
const COPIED_BYTES = 512 * 2 ** 20;

/** Its message is what the user reads. */
export class PageFolderDownloadError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PageFolderDownloadError';
  }
}

export interface DownloadedPageFolder {
  folder: PageFolder;
  /** Complete: every page listed, and every page its text names. */
  volume: DecompressedVolume;
  /**
   * The save copies the folder's own files, and another program may write to one meanwhile:
   * they are to be looked at once more after it. Not on Android, where that is a slow read
   * per page and all of them are in memory by then, up to `COPIED_BYTES`.
   */
  checkSaved: boolean;
  /** The pages as the folder gave them, where `volume` may hold copies of them. */
  sources: File[];
  /** Only once the volume is saved: what streaming kept of it goes. Never rejects. */
  endStream(): Promise<void>;
}

/**
 * Every page of the volume's folder, with its text and cover. Pages that are
 * kept already are not asked for again, and those that arrive are kept: when
 * this rejects, the next try goes on from there.
 */
export async function downloadPageFolder(
  provider: SyncProvider,
  volume: VolumeMetadata,
  onProgress: (done: number, total: number) => void,
  copiedBytes = COPIED_BYTES
): Promise<DownloadedPageFolder> {
  const label = PROVIDER_SHORT_LABELS[provider.type];
  const path = volume.cloudPageFolder?.path ?? cloudBasePath(volume);
  // The listing's own: an id can be another one since the volume was queued.
  const folder = (path && cacheManager.getPageFolder(path)) || volume.cloudPageFolder;
  if (!folder || folder.provider !== provider.type) {
    throw new PageFolderDownloadError(`This volume is not in ${label}.`);
  }
  const scope = streamScopeOf(provider);

  const pages = await listFolder(provider, folder, scope);
  const text = await readText(provider, folder, volume);
  const names = namesOf(pages, text?.parsedMokuro?.pages, label);
  const cover = await readCover(provider, folder);
  await checkSpace(pages, folder, scope);
  const sources: File[] = [];
  const files = await fetchPages(provider, folder, scope, pages, onProgress, copiedBytes, sources);

  return {
    folder,
    volume: {
      mokuroFile: null,
      ...text,
      thumbnailSidecar: cover,
      imageFiles: new Map(files.map((file, index) => [names[index], file])),
      basePath: folder.path,
      sourceType: 'cloud',
      nestedArchives: []
    },
    sources,
    checkSaved: provider.type === 'filesystem' && !libraryOf(provider).pages.oneByOne,
    endStream: async () => {
      if (!scope) return;
      try {
        await dropStreamedPages(scope, folder.path);
      } catch (error) {
        console.warn('[Download Queue] pages kept of an installed volume not dropped:', error);
      }
    }
  };
}

function failed(type: ProviderType, reason: PageAccessFailure, cause: unknown) {
  const label = PROVIDER_SHORT_LABELS[type];
  const words: Partial<Record<PageAccessFailure, string>> = {
    'no-answer': `Cannot reach ${label}. Download again to continue.`,
    'sign-in': `Sign in to ${label}, then download again to continue.`,
    gone: `This volume is no longer in ${label}.`,
    nested: 'This folder holds archives, not pages.'
  };
  const message = words[reason] ?? `${label} could not send this volume. Try again later.`;
  return new PageFolderDownloadError(message, { cause });
}

async function listFolder(
  provider: SyncProvider,
  folder: PageFolder,
  scope: string | null
): Promise<PageFile[]> {
  try {
    return await withStallTimer(provider.type, undefined, LISTING_MS, (signal, onBytes) =>
      // Sizes are for `checkSpace`; where each costs a call, the save finds out as well.
      libraryOf(provider).pages.listPages(folder, { signal, onBytes, namesOnly: true })
    );
  } catch (error) {
    const reason = failureOf(error);
    if (reason === 'nested') await noteNestedFolder(scope, folder);
    throw failed(provider.type, reason, error);
  }
}

function sidecarsOf(folder: PageFolder) {
  const [series] = folder.path.split('/');
  const files = cacheManager.getBySeries(series) as CloudFileMetadata[];
  return sidecarsOfVolume(folder, files, cacheManager.getPageFolders(series));
}

const readFile = (provider: SyncProvider, file: CloudFileMetadata): Promise<Blob> =>
  withStallTimer(provider.type, undefined, STALL_MS, async (_, onBytes) => {
    const blob = await provider.downloadFile(file, onBytes);
    return provider.type === 'filesystem' ? readWhole(blob) : blob;
  });

type Text = Pick<DecompressedVolume, 'mokuroFile' | 'parsedMokuro' | 'mokuroCloud'>;

/**
 * Undefined = the volume has no text. A `.mokuro` that is listed and cannot be
 * read is an error: installed without it, the volume would say it has none. So
 * is losing the text a stream has here, when its file is not listed any more.
 */
async function readText(
  provider: SyncProvider,
  folder: PageFolder,
  volume: VolumeMetadata
): Promise<Text | undefined> {
  const { mokuro } = sidecarsOf(folder);
  if (!mokuro) {
    const mokuroFile = await keptText(folder, volume);
    return mokuroFile && { mokuroFile, parsedMokuro: await parseMokuroFile(mokuroFile) };
  }
  try {
    const mokuroFile = await decodeMokuroSidecar(mokuro.path, await readFile(provider, mokuro));
    const parsedMokuro = mokuroFile && (await parseMokuroFile(mokuroFile));
    if (!parsedMokuro?.pages?.length) throw new Error('no pages in it');
    const mokuroCloud = attestationOfListedFile(provider.type, mokuro);
    return { mokuroFile, parsedMokuro, ...(mokuroCloud ? { mokuroCloud } : {}) };
  } catch (error) {
    const reason = failureOf(error);
    if (reason === 'no-answer' || reason === 'sign-in') throw failed(provider.type, reason, error);
    throw new PageFolderDownloadError('The text of this volume could not be read.', {
      cause: error
    });
  }
}

async function keptText(folder: PageFolder, volume: VolumeMetadata): Promise<File | undefined> {
  const asked = isMetadataOnly(volume) ? volume.volume_uuid : undefined;
  const [row] = await rowsOfPageFolder(folder, { asked });
  // Another account's text belongs to another folder of this path.
  if (!row?.mokuro_version || streamOf(row)?.path !== folder.path) return undefined;
  const ocr = await db.volume_ocr.get(row.volume_uuid);
  if (!ocr) return undefined;
  return (await buildVolumeSidecarsFromData(row, ocr.pages)).mokuroFile ?? undefined;
}

/** Without it the cover is made from the pages, as for an archive. */
async function readCover(provider: SyncProvider, folder: PageFolder): Promise<File | null> {
  const { cover } = sidecarsOf(folder);
  if (!cover) return null;
  try {
    const name = cover.path.slice(cover.path.lastIndexOf('/') + 1);
    return new File([await readFile(provider, cover)], name);
  } catch (error) {
    console.warn('[Download Queue] cover not read:', error);
    return null;
  }
}

/**
 * The name each image is stored under: that of the page it belongs to by the
 * reader's own match, so that the import, which matches in another way, pairs
 * them as the stream did. An image no page names keeps its name.
 */
function namesOf(
  files: readonly PageFile[],
  pages: readonly { img_path: string }[] | undefined,
  label: string
): string[] {
  if (files.length === 0) {
    throw new PageFolderDownloadError(`The pages of this volume are not in ${label} yet.`);
  }
  const names = files.map(({ name }) => name);
  if (!pages) return names;
  const { items, missing } = matchPages(files, pages);
  if (missing.length > 0) {
    // Installed now, they would be blank for good: nothing fetches a page later.
    throw new PageFolderDownloadError(`${countOf(missing.length)} not in ${label} yet.`);
  }
  const taken = new Set(names);
  const indexOf = new Map(files.map((file, index) => [file, index]));
  // The import finds an image of another type by its bare name, if that is the only one,
  // also among the images that belong to no page.
  const paged = new Set(items);
  const all = [
    ...pages.map(({ img_path }) => img_path),
    ...files.filter((file) => !paged.has(file)).map(({ name }) => name)
  ];
  const bare = new Set(all.map((path) => removeExtension(getBasename(path)).toLowerCase()));
  const unique = bare.size === all.length;
  items.forEach((file, page) => {
    const { img_path } = pages[page];
    const stem = removeExtension(img_path);
    const type = file!.name.slice(removeExtension(file!.name).length);
    const sameType = img_path.slice(stem.length).toLowerCase() === type.toLowerCase();
    const name = sameType || !unique ? img_path : stem + type;
    if (!taken.has(name)) names[indexOf.get(file!)!] = name;
  });
  return names;
}

const countOf = (pages: number) => (pages === 1 ? '1 page is' : `${pages} pages are`);

/** Room for the pages kept until the save, and for the copy the save makes. */
async function checkSpace(
  pages: readonly PageFile[],
  folder: PageFolder,
  scope: string | null
): Promise<void> {
  const estimate = await Promise.resolve(navigator.storage?.estimate?.()).catch(() => undefined);
  if (estimate?.quota === undefined || estimate.usage === undefined) return;
  const listed = pages.reduce((sum, { size }) => sum + size, 0);
  const kept = scope ? ((await db.page_cache.get([scope, folder.path]))?.bytes ?? 0) : 0;
  // Local Folder's pages are not kept on the way.
  const toKeep = folder.provider === 'filesystem' ? 0 : Math.max(0, listed - kept);
  if (estimate.quota - estimate.usage < listed + toKeep + SPARE_BYTES) throw noSpace();
}

const noSpace = (cause?: unknown) =>
  new PageFolderDownloadError('Not enough space on this device, so the volume was not added.', {
    cause
  });

async function fetchPages(
  provider: SyncProvider,
  folder: PageFolder,
  scope: string | null,
  pages: readonly PageFile[],
  onProgress: (done: number, total: number) => void,
  copiedBytes: number,
  sources: File[]
): Promise<File[]> {
  const files = new Map<number, File>();
  const stop = new AbortController();
  const { concurrency, oneByOne } = libraryOf(provider).pages;
  // A file of the picked folder dies with its source where the browser stores a reference.
  const copies = provider.type === 'filesystem' && !(await storesBlobsFaithfully());
  let copied = 0;
  let next = 0;
  let inARow = 0;
  let noImages = 0;
  let ended: PageFolderDownloadError | undefined;
  const end = (error?: PageFolderDownloadError) => {
    ended ??= error;
    stop.abort();
  };

  const work = async () => {
    while (next < pages.length && !stop.signal.aborted) {
      const index = next++;
      try {
        // Another account may have a folder of the same path.
        if (providerManager.getActiveProvider() !== provider || streamScopeOf(provider) !== scope) {
          return end(failed(provider.type, 'sign-in', undefined));
        }
        // Elsewhere the save copies the file itself, in about half the time.
        const whole = oneByOne === true && copied < copiedBytes;
        const file = await fetchPageForInstall(folder, pages[index], stop.signal, { whole });
        if (whole) copied += file.size;
        sources.push(file);
        // Good enough to show while reading, but nobody would load it again once installed.
        if (file.size < pages[index].size) throw new Error('The page arrived cut short');
        files.set(
          index,
          copies && !whole
            ? new File([await file.arrayBuffer()], file.name, { type: file.type })
            : file
        );
        inARow = 0;
        if (!stop.signal.aborted) onProgress(files.size, pages.length);
      } catch (error) {
        if (stop.signal.aborted) return;
        console.warn(`[Download Queue] page ${index + 1} not downloaded:`, error);
        if (nameOf(error) === 'QuotaExceededError') return end(noSpace(error));
        // Not by us: a sign-out ends every request of its account.
        const reason = nameOf(error) === 'AbortError' ? 'sign-in' : failureOf(error);
        if (reason === 'sign-in' || reason === 'no-answer') {
          return end(failed(provider.type, reason, error));
        }
        if (error instanceof NotAnImageError) noImages++;
        else if (++inARow >= GIVE_UP_AFTER) end();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, work));

  if (ended) throw ended;
  const missing = pages.length - files.size;
  if (missing > 0) {
    const all = missing === 1 ? '1 page' : `${missing} pages`;
    throw new PageFolderDownloadError(
      noImages === missing
        ? `${countOf(missing)} not a picture the reader can show.`
        : `${all} could not be downloaded. Download again to continue.`
    );
  }
  return pages.map((_, index) => files.get(index)!);
}

const nameOf = (error: unknown) => (error as { name?: string } | null)?.name;
