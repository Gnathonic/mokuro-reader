/**
 * What the reader may not touch in the cloud because a page folder uses it
 * (`docs/agents/streaming.md`): the folder, everything in it, and the
 * `.mokuro`, cover and layers beside it that carry its name. Pure. Every
 * delete, rename and upload of the cloud manager asks here, so that no two of
 * them disagree about whose a sidecar is.
 */
import { normalizeVolumeTitleKey } from '#lib/metadata/series-key.js';
import { ProviderError } from './provider-interface';
import type { CloudFileMetadata, PageFolder, SyncProvider } from './provider-interface';
import {
  classifyMokuroSidecar,
  isCbzFile,
  nearestNameFirst,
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
/** `ProviderError.code`: a volume was deleted but for the file that the message names. */
export const FILE_LEFT_CODE = 'FILE_LEFT';

/** Refused with a message for the user: show it as it is, never as a count or a failure. */
export function isRefusal(error: unknown): error is ProviderError {
  return (
    error instanceof ProviderError &&
    (error.code === PAGE_FOLDER_CODE ||
      error.code === LISTING_FAILED_CODE ||
      error.code === FILE_LEFT_CODE)
  );
}

/**
 * Those of `files` that `listed` does not have at their place: the same file by its id,
 * under the same path. An id outlives a rename and a path outlives a replacement.
 */
export function filesNotIn<T extends Pick<CloudFileMetadata, 'fileId' | 'path'>>(
  files: readonly T[],
  listed: readonly Pick<CloudFileMetadata, 'fileId' | 'path'>[]
): T[] {
  const pathOf = new Map(listed.map(({ fileId, path }) => [fileId, path]));
  return files.filter(({ fileId, path }) => pathOf.get(fileId) !== path);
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

/** The page folder of ONE volume among those of its series, picked as `getCloudFile` picks an archive. */
export function pageFolderOfVolume(
  pageFolders: readonly PageFolder[],
  volumeTitle: string
): PageFolder | null {
  const key = normalizeVolumeTitleKey(volumeTitle);
  const nearest = nearestNameFirst(volumeTitle);
  const alike = pageFolders.filter(
    (folder) =>
      pageFolderTitle(folder) === volumeTitle ||
      normalizeVolumeTitleKey(pageFolderTitle(folder)) === key
  );
  return alike.sort((a, b) => nearest(pageFolderTitle(a), pageFolderTitle(b)))[0] ?? null;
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
  /** The text would say what the folder has to hold. `name`: its file's. */
  deleteArchiveWithTextBroken: (provider: Named, name: string) =>
    refuse(
      provider,
      `The text file '${name}' in ${provider.name} cannot be read, so the archive was not deleted. ` +
        `Repair or remove that file there.`
    ),
  deleteSidecar: (provider: Named) =>
    refuse(provider, `A page folder in ${provider.name} uses this file, so it was not deleted.`),
  upload: (provider: Named) =>
    refuse(provider, `A page folder in ${provider.name} uses this file, so it was not replaced.`),
  /**
   * Queued for a folder that is not there; `series` is it in another spelling.
   * `isBackedUp`: with an archive of the volume, so the app offers no backup of it.
   */
  uploadToOtherSpelling: (provider: Named, series: string, isBackedUp: boolean) =>
    refuse(
      provider,
      isBackedUp
        ? `The series is '${series}' in ${provider.name} now, and this volume is backed up there. Nothing was uploaded.`
        : `The series is '${series}' in ${provider.name} now. Nothing was uploaded. Back it up again.`
    ),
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
      `A page folder in ${provider.name} already uses the name '${title}'. Choose another name.`
    ),
  /** The copy on this device may go all the same: a delete speaks of the cloud alone. */
  notChecked: (provider: Named, nothing: 'deleted there' | 'renamed' | 'uploaded') =>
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
  /** `archive`: what became of the one the file `name` belongs to; null: it is one, or there is none. */
  fileLeft: (provider: Named, name: string, archive: 'stayed' | 'went' | null) => {
    const there = `in ${provider.name} itself`;
    return refuse(
      provider,
      archive === 'went'
        ? `The archive was deleted in ${provider.name}, but '${name}' is still there. Delete it ${there}.`
        : archive === 'stayed'
          ? `'${name}' could not be deleted in ${provider.name}, so the archive stays there too. ` +
            `Try again, or delete the volume ${there}.`
          : `'${name}' could not be deleted in ${provider.name}. Try again, or delete it ${there}.`,
      FILE_LEFT_CODE
    );
  },
  /** `title`: of a volume whose files in the list are not those that are there now. */
  listChanged: (provider: Named, title: string) =>
    refuse(
      provider,
      `'${title}' has changed in ${provider.name} since the list was made: it was renamed, moved ` +
        `or deleted, or another file has its name. Nothing was deleted there. Look again.`,
      LISTING_FAILED_CODE
    )
};
