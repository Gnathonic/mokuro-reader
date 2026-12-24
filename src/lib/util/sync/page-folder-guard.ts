/**
 * What the reader may not touch in the cloud because a page folder uses it
 * (`docs/agents/streaming.md`): the folder, everything in it, and the
 * `.mokuro`, cover and layers beside it that carry its name. Pure. Every
 * delete, rename and upload of the cloud manager asks here, so that no two of
 * them disagree about whose a sidecar is.
 */
import { normalizeVolumeTitleKey } from '#lib/metadata/series-key.js';
import { naturalSort } from '#lib/util/natural-sort.js';
import { ProviderError } from './provider-interface';
import type { CloudFileMetadata, PageFolder, SyncProvider } from './provider-interface';
import {
  classifyMokuroSidecar,
  isCbzFile,
  splitLayerSidecarName,
  stripMokuroExtension,
  volumeStemsOf
} from './syncable-file';

/** `ProviderError.code`: refused because of a page folder. The message is for the user. */
export const PAGE_FOLDER_CODE = 'PAGE_FOLDER';
/**
 * `ProviderError.code`: the folder could not be listed afresh, is not where the list
 * had it, or is not in the account that is signed in now. Nothing (more) was changed.
 */
export const LISTING_FAILED_CODE = 'LISTING_FAILED';
/** A rename to a name the provider holds for the one the file has (`SyncProvider.isSameFile`). */
export const SAME_NAME_CODE = 'SAME_NAME';

/** Refused with a message for the user: show it as it is, never as a count or a failure. */
export function isRefusal(error: unknown): error is ProviderError {
  return (
    error instanceof ProviderError &&
    (error.code === PAGE_FOLDER_CODE || error.code === LISTING_FAILED_CODE)
  );
}

/**
 * Those of `shown` that `listed` does not have at their place: the same file by its id,
 * under the same path. An id outlives a rename and a path outlives a replacement.
 */
export function filesNotIn<T extends Pick<CloudFileMetadata, 'fileId' | 'path'>>(
  shown: readonly T[],
  listed: readonly Pick<CloudFileMetadata, 'fileId' | 'path'>[]
): T[] {
  const pathOf = new Map(listed.map(({ fileId, path }) => [fileId, path]));
  return shown.filter(({ fileId, path }) => pathOf.get(fileId) !== path);
}

type Listed = Pick<CloudFileMetadata, 'path'>;
type Named = Pick<SyncProvider, 'name' | 'type'>;

const COVER_EXT_RE = /\.(webp|jpe?g)$/i;

function splitPath(path: string): { parent: string; name: string } {
  const trimmed = path.replace(/^\/+|\/+$/g, '');
  const slash = trimmed.lastIndexOf('/');
  return { parent: trimmed.slice(0, Math.max(slash, 0)), name: trimmed.slice(slash + 1) };
}

/** The volume title a page folder stands for: its own name. */
export function pageFolderTitle(folder: Pick<PageFolder, 'path'>): string {
  return splitPath(folder.path).name;
}

/**
 * The page folder of ONE volume among those of its series: the one spelled
 * exactly so, else the `naturalSort`-first that folds alike — the same pick
 * `getCloudFile` makes among archives.
 */
export function pageFolderOfVolume(
  pageFolders: readonly PageFolder[],
  volumeTitle: string
): PageFolder | null {
  const exact = pageFolders.find((folder) => pageFolderTitle(folder) === volumeTitle);
  if (exact) return exact;
  const key = normalizeVolumeTitleKey(volumeTitle);
  const alike = pageFolders.filter(
    (folder) => normalizeVolumeTitleKey(pageFolderTitle(folder)) === key
  );
  return alike.sort((a, b) => naturalSort(a.path, b.path))[0] ?? null;
}

/**
 * The page folder that uses `path`, or null: the file lies in it, or is its
 * `.mokuro`, its cover or a layer of it. `files` and `pageFolders` are those of
 * the series folder; `Vol 1.5.mokuro` is a layer of the folder `Vol 1` only
 * while neither an archive nor a page folder is called `Vol 1.5`. Names compare
 * by the widest fold the app has: a doubt keeps the file.
 */
export function pageFolderUsing(
  path: string,
  files: Iterable<Listed>,
  pageFolders: readonly PageFolder[]
): PageFolder | null {
  if (pageFolders.length === 0) return null;
  const folded = normalizeVolumeTitleKey(path.replace(/^\/+|\/+$/g, ''));
  const around = pageFolders.find((folder) =>
    `${folded}/`.startsWith(`${normalizeVolumeTitleKey(folder.path)}/`)
  );
  if (around) return around;

  const { parent, name } = splitPath(path);
  const parentKey = normalizeVolumeTitleKey(parent);
  const isBeside = (other: string) =>
    normalizeVolumeTitleKey(splitPath(other).parent) === parentKey;
  const beside = pageFolders.filter((folder) => isBeside(folder.path));
  if (COVER_EXT_RE.test(name)) return pageFolderOfVolume(beside, name.replace(COVER_EXT_RE, ''));

  const mokuro = stripMokuroExtension(name);
  if (!mokuro) return null;
  const primaryOf = pageFolderOfVolume(beside, mokuro.base);
  if (primaryOf) return primaryOf;
  const stems = volumeStemsOf(
    [...files].filter((file) => isBeside(file.path)),
    beside
  );
  if (classifyMokuroSidecar(name, stems).kind === 'primary') return null;
  const layer = splitLayerSidecarName(name);
  return layer ? pageFolderOfVolume(beside, layer.stem) : null;
}

/**
 * The page folder an upload of `path` would harm, or null. Its `.mokuro` and
 * cover go up only with the volume's archive listed, and no sidecar goes where
 * one of its kind is: a `.webp` cover hides a `.jpg` one, and a `.mokuro` its
 * `.gz`. A new `Vol 1.5.mokuro` beside the folder `Vol 1` passes: it is what a
 * volume `Vol 1.5` sends before its archive. The archive itself and
 * `series.json` are nobody's sidecar.
 */
export function pageFolderHarmedByUpload(
  path: string,
  files: readonly Listed[],
  pageFolders: readonly PageFolder[]
): PageFolder | null {
  const folder = pageFolderUsing(path, files, pageFolders);
  if (!folder) return null;
  const { name } = splitPath(path);
  const kind = COVER_EXT_RE.test(name) ? COVER_EXT_RE : /\.mokuro(\.gz)?$/i;
  if (!kind.test(name) || splitPath(path).parent !== splitPath(folder.path).parent) return folder;
  const baseKey = normalizeVolumeTitleKey(name.replace(kind, ''));
  const folderKey = normalizeVolumeTitleKey(pageFolderTitle(folder));
  let hasArchive = false;
  for (const file of files) {
    const listed = splitPath(file.path);
    if (listed.parent !== splitPath(path).parent) continue;
    if (isCbzFile(listed.name)) {
      hasArchive ||= normalizeVolumeTitleKey(listed.name.slice(0, -4)) === folderKey;
    } else if (
      kind.test(listed.name) &&
      normalizeVolumeTitleKey(listed.name.replace(kind, '')) === baseKey
    ) {
      return folder;
    }
  }
  return hasArchive || baseKey !== folderKey ? null : folder;
}

/**
 * Would a server that deletes an archive's sidecars with it (mokuro-bunko) take
 * a file a page folder uses? Such a server knows archives only: to it, the
 * `Vol 1.5.mokuro` of the folder `Vol 1.5` is a layer of the archive `Vol 1`.
 */
export function serverWouldTakeFromPageFolder(
  archivePath: string,
  files: readonly Listed[],
  pageFolders: readonly PageFolder[]
): boolean {
  if (pageFolders.length === 0) return false;
  const base = archivePath.replace(/\.cbz$/i, '');
  if (pageFolderUsing(base, files, pageFolders)) return true;
  const prefix = `${normalizeVolumeTitleKey(base)}.`;
  return files.some(
    (file) =>
      normalizeVolumeTitleKey(file.path).startsWith(prefix) &&
      pageFolderUsing(file.path, files, pageFolders) !== null
  );
}

const refuse = (provider: Named, message: string, code = PAGE_FOLDER_CODE) =>
  new ProviderError(message, provider.type, code);

/** The refusals of `docs/agents/streaming.md`, worded for the user. */
export const pageFolderRefusal = {
  deleteFolder: (provider: Named) =>
    refuse(provider, `This volume is a page folder. Delete it in ${provider.name} itself.`),
  deleteArchiveOnBunko: (provider: Named) =>
    refuse(
      provider,
      'This server would delete the text of the page folder too. Delete the archive on the server.'
    ),
  /** `sure`: pages are missing; else nothing says how many there are. */
  deleteArchiveWithPagesOwed: (provider: Named, sure: boolean) =>
    refuse(
      provider,
      sure
        ? `The page folder in ${provider.name} does not hold every page of this volume, so the archive was not deleted.`
        : `Nothing says whether the page folder in ${provider.name} holds every page of this volume, so the archive was not deleted.`
    ),
  deleteSidecar: (provider: Named) =>
    refuse(provider, `A page folder in ${provider.name} uses this file, so it was not deleted.`),
  upload: (provider: Named) =>
    refuse(provider, `A page folder in ${provider.name} uses this file, so it was not replaced.`),
  renameVolume: (provider: Named) =>
    refuse(
      provider,
      `This volume has a page folder in ${provider.name}, which the reader cannot rename yet.`
    ),
  renameSeries: (provider: Named) =>
    refuse(provider, `This series has page folders in ${provider.name}. Rename the folder there.`),
  renameOnto: (provider: Named, title: string) =>
    refuse(
      provider,
      `'${title}' is already a page folder in ${provider.name}. Choose another name.`
    ),
  sameName: (provider: Named, from: string, to: string) =>
    refuse(
      provider,
      `The disk of the ${provider.name} takes '${from}' and '${to}' for one name. ` +
        'Rename it there. Nothing was renamed.',
      SAME_NAME_CODE
    ),
  notChecked: (provider: Named, nothing: 'deleted' | 'renamed' | 'uploaded') =>
    refuse(
      provider,
      `Could not check the folder in ${provider.name}. Nothing was ${nothing}.`,
      LISTING_FAILED_CODE
    ),
  /** Between two files of a delete or a rename. */
  signedOut: (provider: Named) =>
    refuse(
      provider,
      `This device is no longer signed in to that account in ${provider.name}. The rest was left as it was.`,
      LISTING_FAILED_CODE
    ),
  /** `title`: of a volume or series that the user was shown and that is not listed at its place now. */
  notThere: (provider: Named, title: string, nothing: 'deleted' | 'renamed' = 'deleted') =>
    refuse(
      provider,
      `'${title}' is not there any more in ${provider.name}. It was renamed, moved or deleted ` +
        `since the list was made. Nothing was ${nothing}. Look again.`,
      LISTING_FAILED_CODE
    )
};
