import { decodeMokuroSidecar } from '#lib/catalog/cloud-ocr-upgrade.js';
import { db } from '#lib/catalog/db.js';
import { isVolumeInstalled } from '#lib/catalog/volume-state.js';
import { parseMokuroFile } from '#lib/import/processing.js';
import { sidecarsOfVolume } from '#lib/metadata/cloud-sidecar-stamps.js';
import { getSeriesIndex } from '#lib/metadata/series-index.js';
import { normalizeSeriesKey, normalizeVolumeTitleKey } from '#lib/metadata/series-key.js';
import { matchPages } from '#lib/reader/pages/match-pages.js';
import { withStallTimer } from '#lib/reader/pages/page-fetch.js';
import type { Page, VolumeMetadata } from '#lib/types/index.js';
import { libraryOf } from './library-access';
import { pageFolderRefusal, pageFolderTitle } from './page-folder-guard';
import type { CloudFileMetadata, PageFile, PageFolder, SyncProvider } from './provider-interface';
import { isUploadUnfinished } from './unfinished-uploads';

type NamedPage = Pick<Page, 'img_path'>;

/** `listPages` cannot say that bytes arrive. */
const LISTING_MS = 60_000;
const SIDECAR_MS = 20_000;
/**
 * Images do not compress: an archive is about as large as its pages together.
 * A folder with less than this share of it lacks some.
 */
const LEAST_SHARE = 0.9;

/**
 * Does the page folder hold every page of the volume its archive holds, so that
 * the archive may go? `unknown`: nothing says how many pages there are. Rejects
 * when the folder or the text beside it did not arrive, and with a refusal for the user
 * when that text is damaged: trying again does not help.
 *
 * Another device, or a sign-in ago this one, may have stopped in the middle of
 * the upload, and no listing shows that. What the archive holds is only told by
 * the volume's text, else by its installed copy or its entry in `series.json`.
 * A page that is empty, or a folder that is too small for the archive, was cut off.
 */
export async function holdsEveryPage(
  provider: SyncProvider,
  folder: PageFolder,
  archive: CloudFileMetadata,
  listing: { files: CloudFileMetadata[]; pageFolders: PageFolder[] },
  volumeUuid?: string
): Promise<'yes' | 'no' | 'unknown'> {
  if (isUploadUnfinished(provider, folder.path)) return 'no';
  const pages = await listWholePages(provider, folder);
  if (!pages) return 'no';
  const bytes = pages.reduce((sum, page) => sum + page.size, 0);
  if (bytes < archive.size * LEAST_SHARE) return 'no';

  // Beside the archive: what that one holds is asked.
  const { parentId } = archive as { parentId?: string };
  const text = await readText(provider, { path: folder.path, parentId }, listing);
  const local = await installedPages(volumeUuid);
  // A page the installed copy lacks is still a page of the volume.
  for (const known of [text, local]) {
    if (known && matchPages(pages, known).missing.length > 0) return 'no';
  }
  if (text) return 'yes';

  const [series] = folder.path.split('/');
  const key = normalizeVolumeTitleKey(pageFolderTitle(folder));
  const entry = (await getSeriesIndex(normalizeSeriesKey(series)))?.file.volumes.find(
    (volume) => normalizeVolumeTitleKey(volume.volume_title) === key
  );
  if (entry && entry.page_count > pages.length) return 'no';
  return local || entry?.page_count ? 'yes' : 'unknown';
}

/**
 * Does it hold every page this device has of the volume? For a copy with missing pages,
 * which is worth less than such a folder. Rejects when the folder did not arrive.
 */
export async function holdsPagesOf(
  provider: SyncProvider,
  folder: PageFolder,
  { volume_uuid, missing_page_paths }: Pick<VolumeMetadata, 'volume_uuid' | 'missing_page_paths'>
): Promise<boolean> {
  if (isUploadUnfinished(provider, folder.path)) return false;
  const absent = new Set(missing_page_paths ?? []);
  const own = (await installedPages(volume_uuid))?.filter((page) => !absent.has(page.img_path));
  if (!own?.length) return false;
  const pages = await listWholePages(provider, folder);
  return !!pages && matchPages(pages, own).missing.length === 0;
}

/** Null when a page is empty: it was cut off. Or when there is none. */
async function listWholePages(
  provider: SyncProvider,
  folder: PageFolder
): Promise<PageFile[] | null> {
  const pages = await withStallTimer(provider.type, undefined, LISTING_MS, (signal) =>
    libraryOf(provider).pages.listPages(folder, { signal, confirm: true })
  );
  return pages.length === 0 || pages.some((page) => page.size === 0) ? null : pages;
}

/** The pages the volume's `.mokuro` names; null without one. */
async function readText(
  provider: SyncProvider,
  volume: { path: string; parentId?: string },
  { files, pageFolders }: { files: CloudFileMetadata[]; pageFolders: PageFolder[] }
): Promise<NamedPage[] | null> {
  const { mokuro } = sidecarsOfVolume(volume, files, pageFolders);
  if (!mokuro) return null;
  const blob = await withStallTimer(provider.type, undefined, SIDECAR_MS, (_, onBytes) =>
    provider.downloadFile(mokuro, onBytes)
  );
  const pages = await decodeMokuroSidecar(mokuro.path, blob)
    .then((file) => file && parseMokuroFile(file))
    .then((text) => text?.pages)
    .catch(() => null);
  if (pages?.length) return pages;
  const name = mokuro.path.slice(mokuro.path.lastIndexOf('/') + 1);
  throw pageFolderRefusal.deleteArchiveWithTextBroken(provider, name);
}

async function installedPages(volumeUuid: string | undefined): Promise<NamedPage[] | null> {
  const row = volumeUuid ? await db.volumes.get(volumeUuid) : undefined;
  if (!row || !isVolumeInstalled(row)) return null;
  const pages = (await db.volume_ocr.get(row.volume_uuid))?.pages;
  return pages?.length ? pages : null;
}
