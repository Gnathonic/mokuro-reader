import { db } from '#lib/catalog/db.js';
import { rowsOfPageFolder } from '#lib/catalog/stream-store.js';
import { isMetadataOnly, isVolumeInstalled } from '#lib/catalog/volume-state.js';
import type { VolumeFiles, VolumeMetadata, VolumeOCR } from '#lib/types/index.js';
import { generateDeterministicUUID } from './series-extraction';
import type { PageFolder } from './sync/provider-interface';

function hasOcr(mokuroVersion?: string): boolean {
  return typeof mokuroVersion === 'string' && mokuroVersion.trim() !== '';
}

export function shouldReplaceDownloadedVolume(
  existingVolume: VolumeMetadata | undefined,
  existingOcr: VolumeOCR | undefined,
  existingFiles: VolumeFiles | undefined,
  incomingMokuroVersion?: string
): boolean {
  if (!existingVolume) {
    return true;
  }

  if (!existingOcr || !existingFiles) {
    return true;
  }

  return hasOcr(incomingMokuroVersion) && !hasOcr(existingVolume.mokuro_version);
}

export function getLegacyImageOnlyVolumeUuid(volume: VolumeMetadata): string | null {
  const legacyUuid = generateDeterministicUUID(`${volume.series_title}/${volume.volume_title}`);
  return legacyUuid === volume.volume_uuid ? null : legacyUuid;
}

/**
 * The uuid a cloud volume is installed under; `installed` = it is on this device
 * already, by another way.
 *
 * Progress and history are keyed by the uuid of the row a stream was read under,
 * and the `.mokuro` can name another one (it came later, or was made anew). So a
 * volume that has a page folder, or was streamed, keeps its row's uuid, from
 * whichever source it is installed. Every other volume takes `incoming`.
 */
export async function uuidToInstallUnder(
  volume: VolumeMetadata,
  incoming: string,
  /** The folder it was downloaded from, and whether `incoming` is a `.mokuro`'s. */
  from?: { folder: PageFolder; hasText: boolean }
): Promise<{ uuid: string; installed: boolean }> {
  const folder = from?.folder ?? volume.cloudPageFolder;
  if (!folder) {
    const row = await db.volumes.get(volume.volume_uuid);
    const streamed = !!row?.stream && isMetadataOnly(row);
    return { uuid: streamed ? row.volume_uuid : incoming, installed: false };
  }
  const rows = await rowsOfPageFolder(folder, {
    asked: isMetadataOnly(volume) ? volume.volume_uuid : undefined,
    named: from?.hasText ? incoming : undefined
  });
  const installed = rows.find(isVolumeInstalled);
  if (!from)
    return { uuid: installed || !rows[0] ? incoming : rows[0].volume_uuid, installed: false };
  if (installed) return { uuid: installed.volume_uuid, installed: true };
  if (rows[0]) return { uuid: rows[0].volume_uuid, installed: false };
  // Another volume's row is never written over.
  const candidates = [incoming, folder.path, `${folder.path}/`];
  for (const [index, candidate] of candidates.entries()) {
    const uuid = index === 0 ? candidate : generateDeterministicUUID(candidate);
    if (!(await db.volumes.get(uuid))) return { uuid, installed: false };
  }
  throw new Error(`No free uuid for ${folder.path}`);
}
