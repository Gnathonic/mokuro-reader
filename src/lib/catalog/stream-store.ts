import type { Page, VolumeMetadata } from '#lib/types/index.js';
import { notBuilt } from '#lib/util/not-built.js';
import type { PageFile, PageFolder } from '#lib/util/sync/provider-interface.js';

/**
 * The only code that writes or deletes `volumes` / `volume_ocr` for a stream.
 * Every write re-reads the row inside its own rw transaction and does nothing
 * unless the row is absent or `metadata_only`; a delete also requires that the
 * row's `stream` has the scope it is cleaning. Signatures only: WP3a builds the
 * bodies (streaming design, 3.4).
 */

/** What one open of a page folder writes, in one transaction. */
export interface StreamOpenInput {
  /** `streamScopeOf(provider)`. */
  scope: string;
  /** Gives the marker its provider and path, and `page_locations` its `folder_id`. */
  folder: PageFolder;
  /** The fresh listing of the folder (`pagesOf`), and when it was taken (ms epoch). */
  pages: PageFile[];
  listedAt: number;
  /**
   * The row this volume already has. The commit keeps its uuid, whatever the
   * `.mokuro` says: progress and history are keyed by it.
   */
  existingUuid?: string;
  /**
   * The row fields an install writes. `volume_uuid` is the `.mokuro`'s, or the
   * placeholder's for an image-only folder. `metadata_only` and `stream` are the
   * commit's own; it clears `ocr_edited_at` and `updated_ocr_sha256`.
   */
  volume: Pick<
    VolumeMetadata,
    | 'volume_uuid'
    | 'volume_title'
    | 'series_uuid'
    | 'series_title'
    /** '' = image-only. */
    | 'mokuro_version'
    /** Measured from the `.mokuro`; image-only: the pages listed, and no characters. */
    | 'page_count'
    | 'character_count'
    | 'page_char_counts'
    /** Absent clears the stored one, as an install does. */
    | 'mokuro_sha256'
    | 'mokuro_sha256_cloud'
    | 'ocr_provenance'
    | 'ocr_maker'
  >;
  /** The `volume_ocr` pages (no `cumulativeChars`); null = image-only, no row. */
  ocr: Page[] | null;
}

/** `installed: true`: an install won the race; nothing was written, open that copy. */
export async function commitStreamOpen(
  _input: StreamOpenInput
): Promise<{ uuid: string; installed: boolean }> {
  return notBuilt('commitStreamOpen');
}

/** Delete the text of streamed, not installed, volumes of one account. */
export async function dropStreamText(_scope: string, _paths: string[]): Promise<void> {
  notBuilt('dropStreamText');
}
