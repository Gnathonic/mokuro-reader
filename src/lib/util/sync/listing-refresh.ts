/**
 * The listing brought up to date for a few series without listing the library
 * (`docs/agents/streaming.md`): the root once, then each named series and each
 * folder the root shows and the cache does not know. For providers without a
 * change feed, and only while the library holds a page folder: a library of
 * archives keeps the whole listing it has always asked for.
 */
import { normalizeVolumeTitleKey } from '#lib/metadata/series-key.js';
import { cacheManager } from './cache-manager';
import type { ChangeFeedResult, CloudCache } from './cloud-cache-interface';
import { libraryOf } from './library-access';
import { isPageFolderCandidate } from './page-folders';
import type { CloudFileMetadata, SeriesListing, SyncProvider } from './provider-interface';

/** WebDAV over HTTP/1.1 gets six connections per host, and downloads need some. */
const CONCURRENT_LISTINGS = 4;
/** How old a listing may be that says whose the sidecars of a series are. */
export const SIDECAR_LISTING_MAX_AGE_MS = 30_000;
/** One that costs no request is made anew: what it is made from may have been renewed since. */
export const sidecarListingMaxAge = (provider: SyncProvider) =>
  provider.confirmListings ? 0 : SIDECAR_LISTING_MAX_AGE_MS;
/** No series folder has an empty name. */
const ROOT = '';

type ListingCache = CloudCache<CloudFileMetadata> &
  Required<Pick<CloudCache<CloudFileMetadata>, 'replaceFolderEntries' | 'replaceRootEntries'>>;

/** One request: the folders it named (none for a series), or null when it failed. */
interface Answer {
  /** When it was ASKED: what changed after that, it may not have seen. */
  at: number;
  folders: Promise<string[] | null>;
}

/** The cache to refresh series by series, or null: list the library (or read Drive's feed). */
function scopedCacheOf(provider: SyncProvider): ListingCache | null {
  if (provider.type === 'google-drive') return null;
  const cache = cacheManager.getCache(provider.type);
  if (!cache?.isLoaded() || !cache.replaceFolderEntries || !cache.replaceRootEntries) return null;
  return cache.listing?.getPageFolders().length ? (cache as ListingCache) : null;
}

export class ListingRefresh {
  private answers = new Map<string, Answer>();
  private looks = new Map<string, { at: number; listing: Promise<SeriesListing | null> }>();
  /**
   * Folders of the root that answered with nothing the app lists (an empty series,
   * a folder of EPUBs). The cache cannot hold them, so without this each refresh
   * would list them all again. Like a known series, one is asked again only by name.
   */
  private nothingIn = new Set<string>();
  private answeredBy: SyncProvider | null = null;
  private account: string | undefined;

  /** Can this provider's listing be brought up to date one series at a time? */
  canRefresh(provider: SyncProvider): boolean {
    return scopedCacheOf(provider) !== null;
  }

  /**
   * False = a request failed, or the account went away: the listing is stale.
   * An answer asked for less than `maxAgeMs` ago is used again, one still under
   * way included; 0 asks anew, for a caller whose own change must be seen.
   */
  async refresh(
    provider: SyncProvider,
    seriesTitles: readonly string[],
    maxAgeMs: number
  ): Promise<boolean> {
    const cache = scopedCacheOf(provider);
    if (!cache) return false;
    this.forgetOthers(provider);

    const folders = await this.ask(provider, cache, ROOT, maxAgeMs);
    if (!folders) return false;
    for (const folder of this.nothingIn)
      if (!folders.includes(folder)) this.nothingIn.delete(folder);
    const due = foldersToList(cache, folders, seriesTitles, this.nothingIn);
    let fresh = true;
    const work = async () => {
      for (let folder = due.shift(); folder !== undefined; folder = due.shift()) {
        if (!(await this.ask(provider, cache, folder, maxAgeMs))) fresh = false;
      }
    };
    await Promise.all(Array.from({ length: CONCURRENT_LISTINGS }, work));
    return fresh;
  }

  /**
   * Has another device made a page folder in this series since the last listing? A
   * listing, or a look, asked for less than `maxAgeMs` ago answers. The series is then as new
   * in the cache; the answer is its listing, for a cache that took none, or null.
   * Rejects when it cannot be asked.
   */
  async look(
    provider: SyncProvider,
    folder: string,
    maxAgeMs: number
  ): Promise<SeriesListing | null> {
    if (!provider.listSeriesFolder) return null;
    const cache = cacheManager.getCache(provider.type);
    if (Date.now() - (cache?.listing?.listedAt() ?? 0) < maxAgeMs) return null;
    this.forgetOthers(provider);
    // One read of Drive's feed is about every series.
    const feed = cache?.changeFeedUsable?.() ? cache : null;
    const key = feed ? ROOT : folder;
    const held = this.looks.get(key);
    if (held && Date.now() - held.at < maxAgeMs) return held.listing;
    const listing = feed
      ? feed.refreshFromChanges!().then(sinceThen)
      : listSeriesNow(provider, folder);
    const look = { at: Date.now(), listing };
    this.looks.set(key, look);
    listing.catch(() => {
      if (this.looks.get(key) === look) this.looks.delete(key);
    });
    return listing;
  }

  /** What was answered for another provider or account says nothing about this one. */
  private forgetOthers(provider: SyncProvider): void {
    const account = provider.getStatus().accountScope;
    if (this.answeredBy !== provider || this.account !== account) {
      this.answers.clear();
      this.looks.clear();
      this.nothingIn = new Set();
    }
    this.answeredBy = provider;
    this.account = account;
  }

  private ask(
    provider: SyncProvider,
    cache: ListingCache,
    folder: string,
    maxAgeMs: number
  ): Promise<string[] | null> {
    const held = this.answers.get(folder);
    if (held && Date.now() - held.at < maxAgeMs) return held.folders;
    const { nothingIn } = this;
    const answer = {
      at: Date.now(),
      folders: list(provider, cache, folder, (holdsNothing) =>
        holdsNothing ? nothingIn.add(folder) : nothingIn.delete(folder)
      )
    };
    this.answers.set(folder, answer);
    void answer.folders.then((folders) => {
      if (!folders && this.answers.get(folder) === answer) this.answers.delete(folder);
    });
    return answer.folders;
  }
}

/** What a read of the feed tells {@link ListingRefresh.look}: the cache has it all, or nothing is known. */
function sinceThen(fed: ChangeFeedResult): null {
  if (fed === 'failed') throw new Error('The library could not be listed.');
  return null;
}

function foldersToList(
  cache: ListingCache,
  folders: readonly string[],
  seriesTitles: readonly string[],
  nothingIn: ReadonlySet<string>
): string[] {
  const due = new Set<string>();
  for (const title of seriesTitles) {
    if (folders.includes(title)) {
      due.add(title);
      continue;
    }
    const key = normalizeVolumeTitleKey(title);
    for (const folder of folders) if (normalizeVolumeTitleKey(folder) === key) due.add(folder);
  }
  const known = new Set(
    [...cache.getAllFiles(), ...(cache.listing?.getPageFolders() ?? [])].map(
      ({ path }) => path.split('/')[0]
    )
  );
  for (const folder of folders) {
    // Not `history/`, not a system's trash: the test every volume passes.
    if (known.has(folder) || nothingIn.has(folder)) continue;
    if (isPageFolderCandidate(`${folder}/volume`)) due.add(folder);
  }
  return [...due];
}

async function list(
  provider: SyncProvider,
  cache: ListingCache,
  folder: string,
  seen: (holdsNothing: boolean) => void
): Promise<string[] | null> {
  const library = libraryOf(provider);
  try {
    // A whole listing that landed meanwhile drops the answer, and may itself
    // have read this folder before the change its caller needs to see.
    for (let attempt = 0; attempt < 2; attempt++) {
      let folders: string[] = [];
      const installed =
        folder === ROOT
          ? await cache.replaceRootEntries(async () => {
              const root = await library.listRoot();
              folders = root.folders;
              return root;
            })
          : await cache.replaceFolderEntries(folder, async () => {
              const listing = await library.listSeriesFolder(folder);
              seen(listing.files.length + listing.pageFolders.length === 0);
              return listing;
            });
      if (installed) return folders;
      if (!cache.isLoaded()) return null;
    }
  } catch (error) {
    console.warn(`[cloud] could not list '${folder || 'the library root'}':`, error);
  }
  return null;
}

/**
 * One series folder as it is NOW, its cached entries replaced with it. Rejects
 * when the provider does: a delete must not go ahead on an old view.
 */
export async function listSeriesNow(
  provider: SyncProvider,
  folder: string
): Promise<SeriesListing> {
  let listing: SeriesListing | undefined;
  const ask = async () => (listing = await libraryOf(provider).listSeriesFolder(folder));
  const cache = cacheManager.getCache(provider.type);
  if (cache?.isLoaded() && cache.replaceFolderEntries) {
    await cache.replaceFolderEntries(folder, ask);
  }
  return listing ?? ask();
}
