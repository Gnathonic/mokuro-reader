import { db } from '#lib/catalog/db.js';
import { coverImageDataUrl, type VolumeMetadata } from './index';

/**
 * `metadata` with the volume's stored cover, for the `{cover}` field; every
 * path that makes a card goes through here. Titles the reading record does not
 * have yet (a volume never read before) come from the volume's row: the cover's
 * file name is made of them, and Anki overwrites a file of the same name.
 */
export async function withVolumeCover(
  volumeUuid: string,
  metadata: VolumeMetadata
): Promise<VolumeMetadata> {
  try {
    const row = await db.volumes.get(volumeUuid);
    const coverImage = await coverImageDataUrl(row?.thumbnail);
    return {
      seriesTitle: metadata.seriesTitle || row?.series_title,
      volumeTitle: metadata.volumeTitle || row?.volume_title,
      ...(coverImage ? { coverImage } : {})
    };
  } catch {
    return metadata; // the card is made without a cover
  }
}
