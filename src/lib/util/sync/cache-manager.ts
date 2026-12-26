import { derived, writable, type Readable } from 'svelte/store';
import type { CloudCache } from './cloud-cache-interface';
import type {
  CloudFileMetadata,
  ListLibraryOptions,
  PageFolder,
  ProviderType
} from './provider-interface';
import { notListed } from './not-listed';
import { clearRootFileMemo } from './root-file-memo';
import { clearVolumeDataDeferred } from './reading-session';
import { clearCloudPositions } from '#lib/positions/positions-cloud.js';

/**
 * Cache Manager
 *
 * Central routing point for provider-specific caches.
 * Routes operations to the correct cache while preserving provider-specific features.
 * Provides a unified reactive store that merges all provider caches.
 *
 * Key principles:
 * - Routes to provider caches, doesn't maintain its own normalized cache
 * - Preserves provider-specific metadata (Drive duplicates, MEGA dedup, etc.)
 * - Reactive via Svelte stores
 * - Allows direct cache access for provider-specific features
 */

/**
 * Generic cloud file metadata that can represent any provider's file
 * This is used for the merged allFiles store
 */
export interface GenericCloudFile {
  provider: ProviderType;
  fileId: string;
  path: string;
  modifiedTime?: string;
  size?: number;
  description?: string;
  // Provider-specific raw metadata is preserved here
  _raw?: any;
}

/** The active provider's listing: both maps are keyed by series folder. */
export interface LibraryState {
  files: Map<string, CloudFileMetadata[]>;
  pageFolders: ReadonlyMap<string, PageFolder[]>;
}

const emptyLibrary = (files: LibraryState['files'] = new Map()): LibraryState => ({
  files,
  pageFolders: new Map()
});

class CacheManager {
  private activeProviderType: ProviderType | null = null;
  // `CloudCache<CloudFileMetadata>`, not the bare (`T = any`) default: every
  // registered cache's `T` is `CloudFileMetadata` or a subtype of it
  // (`DriveFileMetadata`), and leaving this bare made `CacheAddMetadata<T>`
  // on `add()` collapse to `any` at every real call site — the exact
  // required-`modifiedTimeProvisional` guarantee that type exists to
  // enforce, silently defeated by going through `getCache()`.
  private activeCache: CloudCache<CloudFileMetadata> | null = null;
  // Keep a registry for lookup purposes
  private cacheRegistry = new Map<ProviderType, CloudCache<CloudFileMetadata>>();
  // Writable store to track active cache changes
  private activeCacheStore = writable<CloudCache<CloudFileMetadata> | null>(null);

  /**
   * Register a provider-specific cache
   * @param provider Provider type
   * @param cache CloudCache implementation for this provider
   */
  registerCache(provider: ProviderType, cache: CloudCache<CloudFileMetadata>): void {
    this.cacheRegistry.set(provider, cache);
  }

  /**
   * Set the active provider's cache (called when switching providers)
   * Clears the old cache if switching to a different provider
   * @param provider Provider type
   */
  setActiveProvider(provider: ProviderType): void {
    const cache = this.cacheRegistry.get(provider);
    if (!cache) {
      console.warn(`Cache for provider ${provider} not registered`);
      return;
    }

    // Clear old cache if switching providers
    if (this.activeCache && this.activeProviderType !== provider) {
      console.log(`Clearing cache for ${this.activeProviderType} when switching to ${provider}`);
      this.activeCache.clear();
      clearRootFileMemo();
      // A volume-data upload owed to the old account is not owed to this one.
      clearVolumeDataDeferred();
    }
    // Every connect (this is called on each one): what positions.json held is
    // re-read. An account scope can repeat across accounts — Local Folder's
    // is the folder's basename — so a stamp seen before must not vouch now.
    clearCloudPositions();
    notListed.set(null);

    this.activeProviderType = provider;
    this.activeCache = cache;
    this.activeCacheStore.set(cache); // Update the store
    console.log(`Active cache set to: ${provider}`);
  }

  /**
   * Get cache for a specific provider (for internal use)
   * @param provider Provider type
   * @returns CloudCache instance or null if not registered
   */
  getCache(provider: ProviderType): CloudCache<CloudFileMetadata> | null {
    return this.cacheRegistry.get(provider) || null;
  }

  /** Behind this provider is another library now: nothing that was read of the one before counts. */
  forgetLibrary(provider: ProviderType): void {
    this.getCache(provider)?.clear();
    clearRootFileMemo();
    clearCloudPositions();
    clearVolumeDataDeferred();
  }

  // Memoized derived stores so every subscriber shares ONE derived chain
  // instead of constructing a brand-new `derived()` per component instance.
  private readonly allFilesStore: Readable<Map<string, any[]>> = derived(
    this.activeCacheStore,
    ($activeCache, set) => {
      if (!$activeCache) {
        set(new Map());
        return;
      }
      const unsubscribe = $activeCache.store.subscribe((files) => {
        set(files);
      });
      return unsubscribe;
    },
    new Map()
  );

  private readonly libraryStore: Readable<LibraryState> = derived(
    this.activeCacheStore,
    ($activeCache, set) => {
      if (!$activeCache) {
        set(emptyLibrary());
        return;
      }
      return $activeCache.listing
        ? $activeCache.listing.library.subscribe(set)
        : $activeCache.store.subscribe((files) => set(emptyLibrary(files)));
    },
    emptyLibrary()
  );

  private readonly isFetchingDerivedStore: Readable<boolean> = derived(
    this.activeCacheStore,
    ($activeCache, set) => {
      if (!$activeCache) {
        set(false);
        return;
      }
      if ($activeCache.isFetchingState) {
        const unsubscribe = $activeCache.isFetchingState.subscribe((fetching) => {
          set(fetching);
        });
        return unsubscribe;
      } else {
        set($activeCache.isFetching());
      }
    },
    false
  );

  /**
   * Reactive store containing files from the active provider's cache
   * Returns a Map<seriesTitle, files[]> for efficient series-based operations
   * Returns an empty Map if no provider is active
   */
  get allFiles(): Readable<Map<string, any[]>> {
    return this.allFilesStore;
  }

  /**
   * The active provider's files AND page folders, in one emission per listing.
   * Whatever joins the two derives from this, never from {@link allFiles} plus
   * a second store: that would run it twice, once with new folders on old files.
   */
  get library(): Readable<LibraryState> {
    return this.libraryStore;
  }

  /** Has the active provider's library been listed? True within that listing's emission. */
  hasListing(): boolean {
    return this.activeCache?.listing?.hasListing() ?? this.activeCache?.isLoaded() ?? false;
  }

  /** The page folder at this exact path, never lagged; null = not listed. */
  getPageFolder(path: string): PageFolder | null {
    return this.activeCache?.listing?.getPageFolder(path) ?? null;
  }

  /** The active provider's page folders, or those of one series folder. */
  getPageFolders(series?: string): PageFolder[] {
    return this.activeCache?.listing?.getPageFolders(series) ?? [];
  }

  /**
   * Reactive store indicating whether a fetch is in progress
   * Returns false if no provider is active
   */
  get isFetchingState(): Readable<boolean> {
    return this.isFetchingDerivedStore;
  }

  /**
   * Check if a file exists in the active provider by path
   * @param path Full path like "SeriesTitle/VolumeTitle.cbz"
   */
  has(path: string): boolean {
    return this.activeCache?.has(path) ?? false;
  }

  /**
   * Get file at path from the active provider
   * @param path Full path like "SeriesTitle/VolumeTitle.cbz"
   */
  get(path: string): any | null {
    return this.activeCache?.get(path) ?? null;
  }

  /**
   * Get all files at path from the active provider
   * @param path Full path like "SeriesTitle/VolumeTitle.cbz"
   */
  getAll(path: string): any[] {
    return this.activeCache?.getAll(path) ?? [];
  }

  /**
   * Get all files for a series from the active provider
   * @param seriesTitle Series title to filter by
   */
  getBySeries(seriesTitle: string): any[] {
    return this.activeCache?.getBySeries(seriesTitle) ?? [];
  }

  /**
   * Get all files from the active provider
   */
  getAllFiles(): any[] {
    return this.activeCache?.getAllFiles() ?? [];
  }

  /**
   * The active cache's revision token (see `CloudCache.revision`), or `null`
   * when there is none to memoise on. Switching providers switches caches, so
   * the token changes with it.
   */
  revision(): object | null {
    return this.activeCache?.revision?.() ?? null;
  }

  /**
   * Fetch fresh data from the active provider
   */
  async fetchAll(options?: ListLibraryOptions): Promise<void> {
    if (this.activeCache) {
      await this.activeCache.fetch(options);
    }
  }

  /**
   * Clear the active cache
   */
  clearAll(): void {
    if (this.activeCache) {
      this.activeCache.clear();
    }
    // Logout and every cache clear: the root-file memo goes with the listing,
    // and with it what positions.json held and any upload owed to the account.
    clearRootFileMemo();
    clearCloudPositions();
    clearVolumeDataDeferred();
    notListed.set(null);
    this.activeCache = null;
    this.activeProviderType = null;
    this.activeCacheStore.set(null);
  }

  /**
   * Check if the active cache is currently fetching
   */
  isFetching(): boolean {
    return this.activeCache?.isFetching() ?? false;
  }
}

// Create singleton instance
// Note: Caches are registered by their provider modules when loaded (self-registration pattern)
export const cacheManager = new CacheManager();
