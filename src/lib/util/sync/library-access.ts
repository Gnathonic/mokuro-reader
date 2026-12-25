import { writable } from 'svelte/store';
import type {
  CloudFileMetadata,
  LibraryProvider,
  PageAccess,
  PageFolder,
  ProviderType,
  SeriesListing,
  SyncProvider
} from './provider-interface';
import { ProviderError } from './provider-interface';
import { evidenceInside, isOtherFolder } from './page-folders';

/**
 * Requests for pages that run at once. MEGA stays below its file limit of 6
 * (decryption is on the main thread) and WebDAV below its 8 (HTTP/1.1 gives six
 * connections per host, and the progress sync needs one). On Android a Local Folder
 * reads one page at a time (`worksCallsOffOneByOne`).
 */
export const PAGE_CONCURRENCY: Readonly<Record<ProviderType, number>> = {
  'google-drive': 4,
  onedrive: 4,
  mega: 4,
  webdav: 5,
  filesystem: 4
};

const known = new WeakMap<SyncProvider, LibraryProvider>();

/**
 * The page-folder half of a provider. A member the provider does not implement
 * answers what the app knew before page folders existed: the ordinary listing
 * and no page folder. The one way to call these; never `provider.listLibrary?.`.
 */
export function libraryOf(provider: SyncProvider): LibraryProvider {
  let access = known.get(provider);
  if (!access) {
    const pages = noPages(provider);
    access = {
      listLibrary: async (opts) =>
        provider.listLibrary
          ? provider.listLibrary(opts)
          : { files: await provider.listCloudVolumes(opts?.reuseTree), pageFolders: [] },
      listSeriesFolder: async (series) =>
        provider.listSeriesFolder
          ? provider.listSeriesFolder(series)
          : seriesListingOf(
              series,
              provider.listFolder
                ? await provider.listFolder(series)
                : await provider.listCloudVolumes(true)
            ),
      listRoot: async () =>
        provider.listRoot
          ? provider.listRoot()
          : rootListingOf(await provider.listCloudVolumes(true)),
      get pages() {
        return provider.pages ?? pages;
      }
    };
    known.set(provider, access);
  }
  return access;
}

/** Without page folders only a subfolder with a listed file can be seen: `otherFolders` is a floor. */
function seriesListingOf(series: string, listed: CloudFileMetadata[]): SeriesListing {
  const files = listed.filter((file) => file.path.startsWith(`${series}/`));
  const subfolders = new Map<string, string[]>();
  for (const file of files) {
    const [name, ...inside] = file.path.slice(series.length + 1).split('/');
    if (inside.length === 0) continue;
    subfolders.set(name, [...(subfolders.get(name) ?? []), inside.join('/')]);
  }
  const otherFolders = [...subfolders]
    .filter(([name, inside]) =>
      isOtherFolder(name, inside, evidenceInside(inside).archiveInside ? 'nested' : 'hidden')
    )
    .map(([name]) => name);
  return { files, pageFolders: [], otherFolders };
}

function rootListingOf(files: CloudFileMetadata[]) {
  const folders = new Set<string>();
  for (const { path } of files) {
    if (path.includes('/')) folders.add(path.split('/')[0]);
  }
  return { files: files.filter(({ path }) => !path.includes('/')), folders: [...folders] };
}

function noPages(provider: SyncProvider): PageAccess {
  const refuse = async (): Promise<never> => {
    throw new ProviderError(
      `${provider.name} cannot read page folders`,
      provider.type,
      'PAGES_NOT_SUPPORTED'
    );
  };
  return {
    concurrency: PAGE_CONCURRENCY[provider.type],
    listPages: refuse,
    readPage: refuse,
    reconnect: () => void reconnectProvider(provider)
  };
}

/**
 * The provider whose sign-in form a "Sign in" in the reader asked for. The cloud
 * page shows a session that needs attention with nothing but "Log out", and that
 * would delete the pages kept here.
 */
export const signInAsked = writable<ProviderType | null>(null);

/**
 * "Sign in" on a page that waits, for every provider. Call it inside the click:
 * a permission prompt or a popup needs it. A provider without `reauthenticate`
 * (MEGA, which never stores the password, and WebDAV) signs in with a form, so
 * this opens the cloud page; so does Local Folder once its folder is gone.
 */
export async function reconnectProvider(provider: SyncProvider): Promise<void> {
  const openCloudPage = async () => (await import('#lib/util/hash-router.js')).nav.toCloud();
  if (!provider.reauthenticate) {
    signInAsked.set(provider.type);
    return openCloudPage();
  }
  try {
    await provider.reauthenticate();
    // A waiting page source resumes on the status store, which has to be told.
    const { providerManager } = await import('./provider-manager');
    if (!providerManager.getActiveProvider() && provider.isAuthenticated()) {
      // It had lost its permission before the app started, and was never current.
      await providerManager.setCurrentProvider(provider);
    } else {
      providerManager.updateStatus();
    }
    // Drive has only begun its sign-in here, and lists after it by itself.
    if (provider.type === 'google-drive' || !provider.isAuthenticated()) return;
    const { cacheManager } = await import('./cache-manager');
    if (cacheManager.hasListing()) return;
    // The start could not list the library, and a volume that is being opened waits for that.
    const { listAndSync } = await import('./init-providers');
    void listAndSync(provider);
  } catch (error) {
    console.warn(`[${provider.type}] reconnect failed:`, error);
    if (error instanceof ProviderError && error.code === 'NOT_CONFIGURED') await openCloudPage();
  }
}

/** What the cloud holds of one volume (`UnifiedCloudManager.cloudCopyOf`). */
export interface CloudCopy {
  archive?: CloudFileMetadata;
  pageFolder?: PageFolder;
}

/** What `UnifiedCloudManager` gains for page folders; its class implements this. */
export interface LibraryManager {
  /**
   * Bring the listing up to date for these series and the root, without listing
   * the library. False = it is still stale: write nothing from it.
   */
  refreshListingFor(seriesTitles: string[]): Promise<boolean>;
  fetchAllCloudVolumes(opts?: {
    refreshIndexes?: boolean;
    fromChangeFeed?: boolean;
    lookAgain?: boolean;
  }): Promise<void>;
  cloudCopyOf(volume: { series_title: string; volume_title: string }): CloudCopy;
}
