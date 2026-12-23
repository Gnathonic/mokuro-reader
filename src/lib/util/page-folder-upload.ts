import type { VolumeMetadata } from '#lib/types/index.js';
import { notBuilt } from '#lib/util/not-built.js';

/**
 * Upload installed volumes as page folders. Signature only: WP8 builds it
 * (streaming design, 6.5). At the end it calls `refreshListingFor([series])`:
 * no upload receipt but Drive's names the folder, so a `PageFolder` cannot be
 * built from one.
 */
export function queuePageFolderBackup(_volumes: VolumeMetadata[]): void {
  notBuilt('queuePageFolderBackup');
}
