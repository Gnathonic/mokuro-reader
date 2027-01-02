import type {
  PageCacheRow,
  PageFolderRow,
  PageLocationsRow,
  VolumeMetadata,
  VolumeOCR,
  VolumeFiles,
  VolumeOcrLayer,
  VolumeOcrLayerPages
} from '#lib/types/index.js';
import type { StoredSeriesMetadata } from '#lib/metadata/types.js';
import type { SeriesIndexRecord } from '#lib/metadata/series-index.js';
import type { CatalogIndexRecord } from '#lib/metadata/catalog-index.js';
import type { CloudCover } from './cloud-covers';
import Dexie, { type Table } from 'dexie';
import { isBlankCover, mayBeBlankCover } from '#lib/catalog/blank-cover.js';
import { coverPagePaths, pageOrderComparator } from '#lib/catalog/cover-page.js';
import { thumbnailCache } from '#lib/catalog/thumbnail-cache.js';
import { generateThumbnail } from '#lib/catalog/thumbnails.js';
import { browser } from '$app/env';
import { progressTrackerStore } from '#lib/util/progress-tracker.js';
import { naturalSort } from '#lib/util/natural-sort.js';
import { isStreamable, isVolumeInstalled } from '#lib/catalog/volume-state.js';
import { isRasterImageType, toRasterImageFile } from '#lib/util/raster-image.js';
import { engineStoresBlobsFaithfully } from '#lib/util/blob-storage.js';
import { MOKURO_DB_NAME, declareMokuroSchema } from './db-schema';
import { ownedCovers } from './owned-cover';

export class CatalogDexieV3 extends Dexie {
  volumes!: Table<VolumeMetadata>;
  volume_ocr!: Table<VolumeOCR>;
  volume_files!: Table<VolumeFiles>;
  series_metadata!: Table<StoredSeriesMetadata>;
  series_index!: Table<SeriesIndexRecord>;
  catalog_index!: Table<CatalogIndexRecord>;
  cloud_covers!: Table<CloudCover>;
  // One layer = a row in EACH of these two, same key — go through
  // `layer-store.ts`, never the tables directly.
  volume_ocr_layers!: Table<VolumeOcrLayer>;
  volume_ocr_layer_pages!: Table<VolumeOcrLayerPages>;
  // Streaming volumes, all three keyed `[account_scope+path]`.
  page_folders!: Table<PageFolderRow, [string, string]>;
  page_locations!: Table<PageLocationsRow, [string, string]>;
  page_cache!: Table<PageCacheRow, [string, string]>;

  constructor(dbName: string = MOKURO_DB_NAME) {
    super(dbName);

    // The one declaration, shared with every other connection to this database
    // (the export Worker's in `compress-volume.ts`, the test fixtures). See
    // `db-schema.ts` for what a divergence costs.
    declareMokuroSchema(this);

    if (!engineStoresBlobsFaithfully()) this.use(ownedCovers);
  }

  /** Volumes whose blank cover could not be rebuilt: not tried again until the next page load. */
  private stillBlank = new Set<string>();

  /** `onCoverRebuilt`: a blank cover was rebuilt, so the cloud's copy may need it too. */
  async processThumbnails(
    batchSize: number = 5,
    knownVolumes?: Record<string, VolumeMetadata>,
    onCoverRebuilt?: (volumeUuid: string) => void
  ): Promise<void> {
    const processId = 'thumbnail-generation';

    // Get volumes that need thumbnail generation/regeneration
    // Missing any of thumbnail, width, or height indicates need for (re)generation.
    // So does a stored thumbnail whose type is not a raster one, in ANY state:
    // SVG is an unsupported format (an SVG or HTML blob opened in a new tab
    // runs as the app), and rows written before that rule may hold one. Such a
    // thumbnail is re-typed from its bytes when they are raster, else dropped
    // (and rebuilt from the first page when the pages are here).
    // Metadata-only rows are otherwise excluded: their images are not on this
    // device, so there is nothing to generate from and every pass would retry
    // them forever.
    // When the caller already has the in-memory `volumes` snapshot, filter it
    // directly (0 IDB reads) instead of opening a full-table value cursor.
    const needsThumbnailWork = (vol: VolumeMetadata): boolean =>
      (!!vol.thumbnail && !isRasterImageType(vol.thumbnail.type)) ||
      (isVolumeInstalled(vol) && (!vol.thumbnail || !vol.thumbnail_width || !vol.thumbnail_height));
    // So does a blank cover (`blank-cover.ts`), of a size to be one here and
    // confirmed from its bytes below. Not one fetched from the cloud onto a row
    // without pages: fetched again it would be the same, and its stamp replaces
    // it once the cloud's cover changes. Nor that of a streamed volume, whose
    // cover is its page folder's.
    const mayNeedNewCover = (vol: VolumeMetadata): boolean =>
      mayBeBlankCover(vol.thumbnail?.size) &&
      !this.stillBlank.has(vol.volume_uuid) &&
      (isVolumeInstalled(vol) ||
        (!isStreamable(vol) && vol.cover_size === undefined && vol.cover_modified === undefined));
    const isCandidate = (vol: VolumeMetadata): boolean =>
      needsThumbnailWork(vol) || mayNeedNewCover(vol);

    const candidates = knownVolumes
      ? Object.values(knownVolumes).filter(isCandidate)
      : await this.volumes.filter(isCandidate).toArray();
    const volumesNeedingThumbnails: string[] = [];
    const blankCovers = new Set<string>();
    for (const vol of candidates) {
      const blank = mayNeedNewCover(vol) && (await isBlankCover(vol.thumbnail));
      if (blank) blankCovers.add(vol.volume_uuid);
      if (blank || needsThumbnailWork(vol)) volumesNeedingThumbnails.push(vol.volume_uuid);
    }

    if (volumesNeedingThumbnails.length === 0) return;

    const total = volumesNeedingThumbnails.length;
    let processed = 0;

    // Add process to tracker
    progressTrackerStore.addProcess({
      id: processId,
      description: 'Generating thumbnails',
      status: `0 / ${total}`,
      progress: 0
    });

    try {
      // Process all volumes in batches
      for (let i = 0; i < total; i += batchSize) {
        const batch = volumesNeedingThumbnails.slice(i, i + batchSize);

        await Promise.all(
          batch.map(async (volumeUuid) => {
            try {
              if (blankCovers.has(volumeUuid)) {
                if (await this.replaceBlankCover(volumeUuid)) onCoverRebuilt?.(volumeUuid);
                return;
              }
              if (await this.repairThumbnailType(volumeUuid as string)) return;
              const files = await this.volume_files.get(volumeUuid as string);
              if (files && files.files) {
                // Get the first image file when sorted naturally
                const fileNames = Object.keys(files.files).sort(naturalSort);
                const firstImageFile = fileNames.length > 0 ? files.files[fileNames[0]] : null;

                if (firstImageFile) {
                  const thumbnailResult = await generateThumbnail(firstImageFile);
                  // Store thumbnail and dimensions directly in volumes table
                  await this.volumes.update(volumeUuid as string, {
                    thumbnail: thumbnailResult.file,
                    thumbnail_width: thumbnailResult.width,
                    thumbnail_height: thumbnailResult.height
                  });
                }
              }
            } catch (error) {
              console.error('Failed to generate thumbnail for volume:', volumeUuid, error);
            }
          })
        );

        // Update progress after each batch
        processed += batch.length;
        const percent = Math.round((processed / total) * 100);
        progressTrackerStore.updateProcess(processId, {
          status: `${processed} / ${total}`,
          progress: percent
        });
      }
    } finally {
      // Remove process from tracker after a short delay
      setTimeout(() => progressTrackerStore.removeProcess(processId), 2000);
    }
  }

  /**
   * Rebuild a blank cover from the volume's pages, or clear it where they are not
   * on this device: the cover ladder then fetches one. Nothing is written when the
   * new one is blank too, or when the row no longer holds the blank one. Returns
   * true when a cover was rebuilt.
   */
  private async replaceBlankCover(volumeUuid: string): Promise<boolean> {
    const vol = await this.volumes.get(volumeUuid);
    const blank = vol?.thumbnail;
    if (!vol || !blank || !(await isBlankCover(blank))) return false;

    const installed = isVolumeInstalled(vol);
    let cover: Pick<VolumeMetadata, 'thumbnail' | 'thumbnail_width' | 'thumbnail_height'> = {
      thumbnail: undefined,
      thumbnail_width: undefined,
      thumbnail_height: undefined
    };
    if (installed) {
      // Until it succeeds: a page that cannot be decoded throws out of here.
      this.stillBlank.add(volumeUuid);
      const [stored, ocr] = await Promise.all([
        this.volume_files.get(volumeUuid),
        this.volume_ocr.get(volumeUuid)
      ]);
      const files = stored?.files ?? {};
      const pages = coverPagePaths(vol, files, pageOrderComparator(ocr?.pages ?? []));
      // The import's choice: a page named as the cover, else the first.
      const page = pages.find((path) => path.toLowerCase().includes('cover')) ?? pages[0];
      if (page === undefined) return false;
      const { file, width, height } = await generateThumbnail(files[page]);
      if (await isBlankCover(file)) return false;
      cover = { thumbnail: file, thumbnail_width: width, thumbnail_height: height };
    }

    const replaced = await this.transaction('rw', this.volumes, async () => {
      const now = (await this.volumes.get(volumeUuid))?.thumbnail;
      if (now?.size !== blank.size || now.lastModified !== blank.lastModified) return false;
      await this.volumes.update(volumeUuid, cover);
      return true;
    });
    this.stillBlank.delete(volumeUuid);
    if (replaced) thumbnailCache.invalidate(volumeUuid);
    return replaced && installed;
  }

  /**
   * Re-validate a stored thumbnail's type (see `processThumbnails`). Returns
   * true when the row needs nothing more: its thumbnail was re-typed from its
   * bytes and has its dimensions, or the row is not installed and there is
   * nothing to rebuild it from.
   */
  private async repairThumbnailType(volumeUuid: string): Promise<boolean> {
    const vol = await this.volumes.get(volumeUuid);
    if (!vol) return true;
    const stored = vol.thumbnail;
    if (stored && !isRasterImageType(stored.type)) {
      const name = (stored as Partial<File>).name || 'thumbnail';
      const retyped = await toRasterImageFile(stored, name);
      if (retyped) {
        await this.volumes.update(volumeUuid, { thumbnail: retyped });
        if (vol.thumbnail_width && vol.thumbnail_height) return true;
      } else {
        console.warn(
          `[thumbnails] Dropped a stored thumbnail that is not a raster image (type '${stored.type}'):`,
          volumeUuid
        );
        await this.volumes.update(volumeUuid, {
          thumbnail: undefined,
          thumbnail_width: undefined,
          thumbnail_height: undefined
        });
      }
    }
    return !isVolumeInstalled(vol);
  }
}

// Singleton instance - will be initialized after migration check
let dbInstance: CatalogDexieV3 | null = null;

export function getV3Database(): CatalogDexieV3 {
  if (!dbInstance) {
    dbInstance = new CatalogDexieV3();
  }
  return dbInstance;
}

// Start thumbnail processing in the background
export function startThumbnailProcessing(
  getVolumesSnapshot?: () => Record<string, VolumeMetadata> | undefined,
  onCoverRebuilt?: (volumeUuid: string) => void
): void {
  if (!browser) return;

  const db = getV3Database();
  setTimeout(() => {
    db.processThumbnails(5, getVolumesSnapshot?.(), onCoverRebuilt).catch((error) => {
      console.error('Error in thumbnail processing:', error);
    });
  }, 1000);
}
