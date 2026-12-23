import { exportMokuroVersion } from './export-ocr-version.js';
import type { VolumeMetadata } from '#lib/types/index.js';
import { db } from '#lib/catalog/db.js';
import { BlobReader, BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { compressVolume } from './compress-volume';
import { buildPrimaryMokuroMetadata, type MokuroMetadata } from './mokuro-metadata';
import { backupQueue } from './backup-queue';
import { progressTrackerStore } from './progress-tracker';
import {
  buildSeriesFileForExport,
  loadVolumeLayerFiles,
  loadVolumeSidecars
} from './volume-sidecars';
import { SERIES_FILE_NAME, stringifySeriesFile } from '#lib/metadata/series-file.js';
import { isVolumeInstalled } from '#lib/catalog/volume-state.js';
import { showSnackbar } from './snackbar';

export interface ExportSidecarOptions {
  includeSidecars: boolean;
  embedSidecarsInArchive: boolean;
}

export async function zipManga(
  manga: VolumeMetadata[],
  asCbz = false,
  individualVolumes = false,
  includeSeriesTitle = true,
  sidecarOptions: ExportSidecarOptions = {
    includeSidecars: false,
    embedSidecarsInArchive: false
  }
) {
  const extension = asCbz ? 'cbz' : 'zip';

  // Metadata-only volumes have no pages to write. Dropped here rather than
  // failing per volume deep inside the writer, so exporting a part-installed
  // series still produces the archives it can — but never silently: a missing
  // volume in an export is exactly the kind of thing noticed months later.
  const requested = manga.length;
  manga = manga.filter(isVolumeInstalled);
  const skipped = requested - manga.length;
  if (manga.length === 0) {
    if (skipped > 0) showSnackbar('Download those volumes to this device before exporting them');
    return false;
  }
  if (skipped > 0) {
    showSnackbar(`Skipped ${skipped} volume(s) that are not on this device`);
  }

  if (individualVolumes) {
    // Queue each volume for export (non-blocking with progress tracking)
    for (const volume of manga) {
      // Generate the filename for this specific volume
      const filename = includeSeriesTitle
        ? `${volume.series_title} - ${volume.volume_title}.${extension}`
        : `${volume.volume_title}.${extension}`;

      backupQueue.queueVolumeForExport(volume, filename, extension, sidecarOptions);
    }
  } else {
    // Multi-volume export: Keep blocking approach for now (edge case, less common)
    const filename = `${manga[0].series_title}.${extension}`;
    await createAndDownloadArchive(manga, asCbz, filename, sidecarOptions);
  }

  return false;
}

/**
 * Prepares volume data for compression (loads from DB, converts to Uint8Array)
 * This is the SINGLE source of truth for preparing export data.
 * Used by both direct export (zip.ts) and cloud backup (backup-queue.ts).
 *
 * @param volumeOrUuid Either a VolumeMetadata object or a volume UUID string
 * @returns Promise resolving to metadata (null for image-only) and files data
 */
export async function prepareVolumeData(volumeOrUuid: VolumeMetadata | string): Promise<{
  metadata: MokuroMetadata | null;
  filesData: { filename: string; data: Uint8Array }[];
}> {
  // Resolve volume metadata - either use passed object or fetch from DB
  const volume =
    typeof volumeOrUuid === 'string'
      ? await db.volumes.where('volume_uuid').equals(volumeOrUuid).first()
      : volumeOrUuid;

  if (!volume) {
    throw new Error(
      `Volume not found: ${typeof volumeOrUuid === 'string' ? volumeOrUuid : volumeOrUuid.volume_uuid}`
    );
  }

  // Get OCR and files data from separate tables
  const volumeOcr = await db.volume_ocr.get(volume.volume_uuid);
  const volumeFiles = await db.volume_files.get(volume.volume_uuid);
  if (!volumeOcr) {
    throw new Error(`Volume OCR data not found for ${volume.volume_uuid}`);
  }

  // No `.mokuro` only for a volume with no OCR at all: an image-only volume's
  // primary may hold text (the editor, a promoted layer — `exportMokuroVersion`).
  const exportVersion = exportMokuroVersion(volume, volumeOcr.pages);
  const metadata: MokuroMetadata | null =
    exportVersion === null
      ? null
      : await buildPrimaryMokuroMetadata(
          { ...volume, mokuro_version: exportVersion },
          volumeOcr.pages,
          { markEdited: true }
        );

  // Get set of placeholder page paths to exclude from export
  const placeholderPaths = new Set(volume.missing_page_paths || []);

  // Convert File objects to Uint8Arrays, excluding placeholder pages
  // IMPORTANT: Iterate over keys and delete refs as we go to prevent GC from
  // clearing blob references for files we haven't processed yet. Using Object.entries()
  // would hold all File refs in memory simultaneously, causing NotReadableError on large volumes.
  const filesData: { filename: string; data: Uint8Array }[] = [];
  if (volumeFiles?.files) {
    const filenames = Object.keys(volumeFiles.files);
    for (const filename of filenames) {
      // Skip placeholder pages - they shouldn't be exported
      if (placeholderPaths.has(filename)) {
        continue;
      }
      const file = volumeFiles.files[filename];
      try {
        const arrayBuffer = await file.arrayBuffer();
        filesData.push({ filename, data: new Uint8Array(arrayBuffer) });
        // Release the File reference immediately to reduce memory pressure
        delete volumeFiles.files[filename];
      } catch (error) {
        // File read failed - likely corrupted IndexedDB entry or stale File reference
        const errorMessage = error instanceof Error ? error.message : String(error);
        console.error(
          `Failed to read file "${filename}" from volume "${volume.volume_title}":`,
          errorMessage
        );
        throw new Error(
          `Cannot read file "${filename}" in volume "${volume.volume_title}". ` +
            `The volume data may be corrupted. Try re-importing this volume. ` +
            `Original error: ${errorMessage}`
        );
      }
    }
  }

  return { metadata, filesData };
}

/**
 * Adds a volume's files to a zip archive (for multi-volume ZIP files)
 * @param zipWriter The ZipWriter instance
 * @param volume The volume metadata
 * @returns Promise resolving to an array of promises for adding files
 */
async function addVolumeToArchive(zipWriter: ZipWriter<Blob>, volume: VolumeMetadata) {
  // Get OCR and files data from separate tables
  const volumeOcr = await db.volume_ocr.get(volume.volume_uuid);
  const volumeFiles = await db.volume_files.get(volume.volume_uuid);
  if (!volumeOcr) {
    console.error(`Volume OCR data not found for ${volume.volume_uuid}`);
    return [];
  }

  const exportVersion = exportMokuroVersion(volume, volumeOcr.pages);

  // Get set of placeholder page paths to exclude from export
  const placeholderPaths = new Set(volume.missing_page_paths || []);

  // Create folder name for images (same as mokuro file name without extension)
  const folderName = `${volume.volume_title}`;

  // Add explicit folder entry first (required by some CBZ readers)
  const folderPromise = zipWriter.add(`${folderName}/`, new BlobReader(new Blob([])), {
    directory: true
  });

  // Add image files inside the folder, excluding placeholders
  const imagePromises = volumeFiles?.files
    ? Object.entries(volumeFiles.files)
        .filter(([filename]) => !placeholderPaths.has(filename))
        .map(([filename, file]) => {
          // Extract just the basename to avoid nested folders from original CBZ structure
          const basename = filename.split('/').pop() || filename;
          return zipWriter.add(`${folderName}/${basename}`, new BlobReader(file));
        })
    : [];

  // Only add a mokuro file for volumes that have OCR
  if (exportVersion === null) {
    return [folderPromise, ...imagePromises];
  }

  // Mokuro sidecar at the archive root (ZIP and CBZ), built by the shared writer
  const mokuroData = await buildPrimaryMokuroMetadata(
    { ...volume, mokuro_version: exportVersion },
    volumeOcr.pages,
    { markEdited: true }
  );

  // Add mokuro data file in the root directory (for both ZIP and CBZ)
  return [
    folderPromise,
    ...imagePromises,
    zipWriter.add(`${volume.volume_title}.mokuro`, new TextReader(JSON.stringify(mokuroData)))
  ];
}

/**
 * Adds a volume's files to a zip archive with progress callback
 * @param zipWriter The ZipWriter instance
 * @param volume The volume metadata
 * @param onFileAdded Callback called after each file is added
 */
async function addVolumeToArchiveWithProgress(
  zipWriter: ZipWriter<Blob>,
  volume: VolumeMetadata,
  onFileAdded: () => void,
  sidecarOptions?: ExportSidecarOptions
): Promise<void> {
  const volumeOcr = await db.volume_ocr.get(volume.volume_uuid);
  const volumeFiles = await db.volume_files.get(volume.volume_uuid);
  if (!volumeOcr) {
    console.error(`Volume OCR data not found for ${volume.volume_uuid}`);
    return;
  }

  const exportVersion = exportMokuroVersion(volume, volumeOcr.pages);
  const placeholderPaths = new Set(volume.missing_page_paths || []);
  const folderName = volume.volume_title;

  // Add folder entry
  await zipWriter.add(`${folderName}/`, new BlobReader(new Blob([])), { directory: true });

  // Add image files sequentially to track progress
  // Iterate over keys and delete refs to prevent GC from clearing blob references
  if (volumeFiles?.files) {
    const filenames = Object.keys(volumeFiles.files);
    for (const filename of filenames) {
      if (placeholderPaths.has(filename)) continue;
      const file = volumeFiles.files[filename];
      const basename = filename.split('/').pop() || filename;
      await zipWriter.add(`${folderName}/${basename}`, new BlobReader(file));
      delete volumeFiles.files[filename];
      onFileAdded();
    }
  }

  // Add a mokuro file when the volume has OCR
  if (exportVersion !== null) {
    const mokuroData = await buildPrimaryMokuroMetadata(
      { ...volume, mokuro_version: exportVersion },
      volumeOcr.pages,
      { markEdited: true }
    );
    await zipWriter.add(
      `${volume.volume_title}.mokuro`,
      new TextReader(JSON.stringify(mokuroData))
    );
  }

  for (const file of await loadArchiveSidecarFiles(volume.volume_uuid, sidecarOptions)) {
    await zipWriter.add(file.name, new BlobReader(file));
  }
}

/**
 * The per-volume sidecar files an exported archive carries at its root, beside
 * the volume's `.mokuro`. One gate for both archive writers (the multi-volume
 * one above, `compressVolume` for a lone volume), so they cannot drift apart.
 */
async function loadArchiveSidecarFiles(
  volumeUuid: string,
  sidecarOptions?: ExportSidecarOptions
): Promise<File[]> {
  const files: File[] = [];

  if (sidecarOptions?.includeSidecars && sidecarOptions.embedSidecarsInArchive) {
    const sidecars = await loadVolumeSidecars(volumeUuid);
    if (sidecars.thumbnailFile) files.push(sidecars.thumbnailFile);
  }

  // The volume's OCR layers ride beside its `.mokuro` as `<title>.<id>.mokuro`
  // (the cloud/bunko shape), so a re-import attaches them to the same volume.
  if (sidecarOptions?.includeSidecars !== false) {
    files.push(...(await loadVolumeLayerFiles(volumeUuid)));
  }

  return files;
}

/**
 * Creates an archive blob containing the specified volumes
 * Uses BlobWriter to avoid memory allocation issues with large volumes
 * For single volumes, uses shared compression function; for multiple volumes, uses multi-volume archive
 * @param volumes Array of volumes to include in the archive
 * @param seriesTitle Optional series title for progress tracking (multi-volume only)
 * @returns Promise resolving to the archive blob
 */
export async function createArchiveBlob(
  volumes: VolumeMetadata[],
  seriesTitle?: string,
  sidecarOptions?: ExportSidecarOptions
): Promise<Blob> {
  // For single volume, use shared compression function (returns Blob directly)
  if (volumes.length === 1) {
    const { metadata, filesData } = await prepareVolumeData(volumes[0]);
    // The archive travels on its own, so it carries the series sidecar too:
    // re-importing it restores the series facts and the volume index.
    const seriesFile = await buildSeriesFileForExport(volumes[0].series_title);
    // `compressVolume` knows nothing of the database, so the per-volume sidecars
    // the multi-volume writer adds itself are handed over here, under the same
    // gates — a lone volume exports exactly what it would inside a series archive.
    const extraFiles = await loadArchiveSidecarFiles(volumes[0].volume_uuid, sidecarOptions);
    return await compressVolume(volumes[0].volume_title, metadata, filesData, undefined, {
      seriesFile,
      extraFiles
    });
  }

  // For multiple volumes, create a single ZIP containing all volumes
  // Use BlobWriter to avoid memory allocation issues with large archives
  const zipWriter = new ZipWriter(new BlobWriter('application/zip'), {
    bufferedWrite: true,
    extendedTimestamp: false
  });

  // Calculate total file count for progress tracking
  const totalFiles = volumes.reduce((sum, v) => sum + (v.page_count || 0), 0);
  let completedFiles = 0;
  const processId = seriesTitle ? `export-series-${Date.now()}` : undefined;

  // Add progress tracker for multi-volume export
  if (processId && seriesTitle) {
    progressTrackerStore.addProcess({
      id: processId,
      description: `Exporting ${seriesTitle}`,
      progress: 0,
      status: 'Compressing...'
    });
  }

  try {
    // Add each volume sequentially to track progress
    for (const volume of volumes) {
      await addVolumeToArchiveWithProgress(
        zipWriter,
        volume,
        () => {
          completedFiles++;
          if (processId) {
            const progress = Math.round((completedFiles / totalFiles) * 100);
            progressTrackerStore.updateProcess(processId, { progress });
          }
        },
        sidecarOptions
      );
    }

    // One `series.json` at the archive root for the whole series (never one per
    // volume): the facts plus the index of every local volume of that series.
    const seriesFile = await buildSeriesFileForExport(
      seriesTitle ?? volumes[0]?.series_title ?? ''
    );
    if (seriesFile) {
      await zipWriter.add(SERIES_FILE_NAME, new TextReader(stringifySeriesFile(seriesFile)));
    }

    // Close the archive and get the Blob directly
    const blob = await zipWriter.close();

    if (processId) {
      progressTrackerStore.updateProcess(processId, {
        progress: 100,
        status: 'Download ready'
      });
      setTimeout(() => progressTrackerStore.removeProcess(processId), 3000);
    }

    return blob;
  } catch (error) {
    if (processId) {
      progressTrackerStore.updateProcess(processId, {
        progress: 0,
        status: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`
      });
      setTimeout(() => progressTrackerStore.removeProcess(processId), 5000);
    }
    throw error;
  }
}

/**
 * Creates and downloads an archive containing the specified volumes
 * @param volumes Array of volumes to include in the archive
 * @param asCbz Whether to create a CBZ file (true) or ZIP file (false)
 * @param filename The filename to use for the archive
 * @returns Promise resolving to false when complete
 */
async function createAndDownloadArchive(
  volumes: VolumeMetadata[],
  asCbz: boolean,
  filename: string,
  sidecarOptions?: ExportSidecarOptions
) {
  // Use series title for progress tracking
  const seriesTitle = volumes[0]?.series_title;
  const zipFileBlob = await createArchiveBlob(volumes, seriesTitle, sidecarOptions);

  // Create a download link
  const link = document.createElement('a');
  link.href = URL.createObjectURL(zipFileBlob);
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);

  return false;
}
