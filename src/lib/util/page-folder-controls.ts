/**
 * What the volume and series controls ask about page folders
 * (`docs/agents/streaming.md`, "The controls"). While a library holds none,
 * nothing here asks the cloud manager anything.
 */
import { get, readable, type Readable } from 'svelte/store';
import type { VolumeMetadata } from '#lib/types/index.js';
import { downloadSourceOf, getCloudProvider } from './cloud-fields';
import { promptConfirmationWith } from './modals';
import { isBackedUpAsPages, queuePageFolderBackup } from './page-folder-upload';
import { cacheManager } from './sync/cache-manager';
import { LISTING_FAILED_CODE, PAGE_FOLDER_CODE, pageFolderRefusal } from './sync/page-folder-guard';
import type { PageFolderMap } from './sync/page-folders';
import { PROVIDER_SHORT_LABELS } from './sync/provider-display';
import { ProviderError, type PageFolder, type ProviderType } from './sync/provider-interface';
import { isUploadUnfinished } from './sync/unfinished-uploads';
import { unifiedCloudManager } from './sync/unified-cloud-manager';

const NONE: PageFolderMap = new Map();

/**
 * The listed page folders, for the dependency: `cloudFiles` stays silent when
 * only folders change. A library without any emits once.
 */
export const listedPageFolders: Readable<PageFolderMap> = readable(NONE, (set) => {
  let shown = NONE;
  return cacheManager.library.subscribe(({ pageFolders }) => {
    const next = pageFolders.size > 0 ? pageFolders : NONE;
    if (next !== shown) set((shown = next));
  });
});

type Titled = Pick<VolumeMetadata, 'series_title' | 'volume_title'>;

/** The page folder the cloud holds for this volume, installed or not. */
export function pageFolderOf(
  volume: Titled,
  listed: PageFolderMap = get(listedPageFolders)
): PageFolder | null {
  return listed.size > 0 ? (unifiedCloudManager.cloudCopyOf(volume).pageFolder ?? null) : null;
}

/** The page folders of a series, whatever spelling the cloud has for it. */
export function pageFoldersOfSeries(
  seriesTitle: string,
  listed: PageFolderMap = get(listedPageFolders)
): PageFolder[] {
  if (listed.size === 0) return [];
  return cacheManager.getPageFolders(unifiedCloudManager.resolveCloudFolderTitle(seriesTitle));
}

/** Could this volume be got back whole from its page folder? Its `.mokuro` goes up last. */
export function isInCloudAsPages(
  volume: VolumeMetadata,
  listed: PageFolderMap = get(listedPageFolders)
): boolean {
  return listed.size > 0 && isBackedUpAsPages(volume);
}

/** Has the connected listing something to install this volume from? */
export function isDownloadable(volume: VolumeMetadata): boolean {
  const source = downloadSourceOf(volume);
  // A stream marker alone is a memory of an earlier listing.
  return source === 'archive' || (source === 'folder' && !!volume.cloudPageFolder);
}

/** Where a volume that is not installed can be read or downloaded from. */
export function cloudProviderOf(volume: VolumeMetadata): ProviderType | null {
  return (
    getCloudProvider(volume) ?? volume.cloudPageFolder?.provider ?? volume.stream?.provider ?? null
  );
}

/** For the question before an archive with a page folder beside it is deleted. */
export function folderStaysNote(folder: PageFolder | null): string {
  return folder ? ` Its page folder stays in ${PROVIDER_SHORT_LABELS[folder.provider]}.` : '';
}

/**
 * Why the archive beside `folder` cannot be deleted from here, or null. The
 * cloud manager refuses it too; asked before the question, so that nobody
 * confirms a delete that will not happen.
 */
export function archiveDeleteRefusal(folder: PageFolder | null): string | null {
  const provider = folder && unifiedCloudManager.getActiveProvider();
  if (!provider) return null;
  if (provider.type === 'webdav' && provider.getStatus().serverCompilesMetadata) {
    return pageFolderRefusal.deleteArchiveOnBunko(provider).message;
  }
  // The rest of that check asks the cloud, so only the delete itself makes it.
  if (!isUploadUnfinished(provider, folder.path)) return null;
  return pageFolderRefusal.deleteArchiveWithPagesOwed(provider, true).message;
}

/** Why a series cannot be renamed from here, or null. */
export function seriesRenameRefusal(seriesTitle: string, listed: PageFolderMap): string | null {
  const [folder] = pageFoldersOfSeries(seriesTitle, listed);
  if (!folder) return null;
  const { provider: type } = folder;
  return pageFolderRefusal.renameSeries({ type, name: PROVIDER_SHORT_LABELS[type] }).message;
}

/** Said when the user asks to delete a volume that is only a page folder. */
export function folderDeleteRefusal(type: ProviderType): string {
  return pageFolderRefusal.deleteFolder({ type, name: PROVIDER_SHORT_LABELS[type] }).message;
}

/** The cloud manager's own words when it refused because of a page folder, else `otherwise`. */
export function deleteErrorMessage(error: unknown, otherwise: string): string {
  const refused =
    error instanceof ProviderError &&
    (error.code === PAGE_FOLDER_CODE || error.code === LISTING_FAILED_CODE);
  return refused ? error.message : otherwise;
}

const ASKED_KEY = 'page_folder_backup_asked';

/** "Back up as page folder": asks once per device, then queues. */
export function backUpAsPageFolders(volumes: VolumeMetadata[]): void {
  if (volumes.length === 0) return;
  if (localStorage.getItem(ASKED_KEY) === 'true') {
    queuePageFolderBackup(volumes);
    return;
  }
  promptConfirmationWith({
    message: volumes.length === 1 ? 'Back up as page folder?' : 'Back up as page folders?',
    notes: ['Pages are uploaded one by one, about 200 files per volume.'],
    warnings: [
      'Older versions of this app do not show page folders and can damage them: update all your devices first.'
    ],
    confirmLabel: 'Back up',
    cancelLabel: 'Cancel',
    onConfirm: () => {
      localStorage.setItem(ASKED_KEY, 'true');
      queuePageFolderBackup(volumes);
    }
  });
}
