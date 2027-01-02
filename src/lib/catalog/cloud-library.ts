import { derived, readable, type Readable } from 'svelte/store';
import type { VolumeMetadata } from '#lib/types/index.js';
import { cacheManager } from '#lib/util/sync/cache-manager.js';
import { samePageFolders, type PageFolderMap } from '#lib/util/sync/page-folders.js';
import { providerManager } from '#lib/util/sync/provider-manager.js';
import {
  unifiedCloudManager,
  type CloudVolumeWithProvider
} from '#lib/util/sync/unified-cloud-manager.js';
import { lastStreamScope, streamScopeOf } from './stream-scope';

/** The cloud half of the catalog join: `cloudFiles` and the page folders of the same listing. */
export interface CloudLibrary {
  files: Map<string, CloudVolumeWithProvider[]>;
  /** The same map for as long as no page folder changed. */
  pageFolders: PageFolderMap;
}

const NO_PAGE_FOLDERS: PageFolderMap = new Map();

/**
 * One emission per listing. Each one costs the catalog a pass over the whole
 * library, and new folders joined to old files would show a wrong volume for a
 * moment. `cloudFiles` hangs from the listing by a longer chain than `library`,
 * so new files reach it later, within the same `set`: their folders wait for it.
 */
export const cloudLibrary: Readable<CloudLibrary> = readable<CloudLibrary>(
  { files: new Map(), pageFolders: NO_PAGE_FOLDERS },
  (set) => {
    let files: CloudLibrary['files'] = new Map();
    let pageFolders = NO_PAGE_FOLDERS;
    let listedFiles: unknown;
    let started = false;
    let stopped = false;
    let waiting = false;

    const publish = () => {
      waiting = false;
      if (!started || stopped) return;
      // `cloudFiles` is empty while nobody is signed in, and so are these.
      const hidden = pageFolders.size > 0 && !providerManager.getActiveProvider();
      set({ files, pageFolders: hidden ? NO_PAGE_FOLDERS : pageFolders });
    };

    const stopLibrary = cacheManager.library.subscribe((library) => {
      const withFiles = listedFiles !== library.files;
      listedFiles = library.files;
      if (samePageFolders(pageFolders, library.pageFolders)) return;
      pageFolders = library.pageFolders;
      if (!withFiles) return publish();
      waiting = true;
      // Should the files not follow after all, the folders still show.
      queueMicrotask(() => waiting && publish());
    });
    const stopFiles = unifiedCloudManager.cloudFiles.subscribe((listed) => {
      files = listed;
      publish();
    });
    started = true;
    publish();

    return () => {
      stopped = true;
      stopLibrary();
      stopFiles();
    };
  }
);

/**
 * Who is signed in, as far as `streamOf` asks: a marker starts or stops to count
 * with it, though no row and no listing changed. Always '' in a library without
 * markers, which therefore pays no pass for a status change.
 */
export function streamAccountOf(
  volumes: Readable<Record<string, VolumeMetadata> | undefined>
): Readable<string> {
  return derived(
    volumes,
    ($volumes, set) => {
      if (!Object.values($volumes ?? {}).some((volume) => volume.stream)) {
        set('');
        return;
      }
      return providerManager.status.subscribe(() => {
        const provider = providerManager.getActiveProvider();
        const scope = provider && streamScopeOf(provider);
        set(JSON.stringify([provider?.type, scope, lastStreamScope()]));
      });
    },
    ''
  );
}
