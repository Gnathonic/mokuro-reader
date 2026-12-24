import { normalizeVolumeTitleKey } from '#lib/metadata/series-key.js';
import type { Page, PageLocationsRow, VolumeMetadata } from '#lib/types/index.js';
import { generateDeterministicUUID } from '#lib/util/series-extraction.js';
import type { PageFile, PageFolder } from '#lib/util/sync/provider-interface.js';
import { db } from './db';
import { streamOf } from './stream-scope';
import { isMetadataOnly, isVolumeInstalled } from './volume-state';
import { volumesForFoldedSeriesTitle } from './volumes-by-series';

/**
 * The only code that writes or deletes `volumes` / `volume_ocr` for a stream.
 * Every write re-reads the row inside its own rw transaction and does nothing
 * unless the row is absent or `metadata_only`; a delete also requires that the
 * row's `stream` has the scope it is cleaning.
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

/** What the file said of the text before, or an install of other files: gone unless given anew. */
const REPLACED = [
  'mokuro_sha256',
  'mokuro_sha256_cloud',
  'ocr_provenance',
  'ocr_maker',
  'ocr_edited_at',
  'updated_ocr_sha256',
  'missing_pages',
  'missing_page_paths'
] as const satisfies (keyof VolumeMetadata)[];

/**
 * `installed: true`: this volume is installed, under that uuid; nothing was
 * written, open that copy.
 *
 * A row of the same volume is filled and keeps its uuid, also one the caller did
 * not know of (the cover pass, another tab). So no commit leaves a stranded row
 * behind, and none has to be dropped after it.
 */
export async function commitStreamOpen(
  input: StreamOpenInput
): Promise<{ uuid: string; installed: boolean }> {
  const { scope, folder, volume } = input;
  // Dexie calls only from here on: any other await would commit it half way.
  return db.transaction('rw', [db.volumes, db.volume_ocr, db.page_locations], async () => {
    const mine = await rowsOfPageFolder(folder, {
      asked: input.existingUuid,
      // Without a `.mokuro` the uuid is made from the path, and says nothing
      // about a volume that was renamed away from it.
      named: input.ocr ? volume.volume_uuid : undefined
    });
    const installed = mine.find(isVolumeInstalled);
    if (installed) return { uuid: installed.volume_uuid, installed: true };

    const held = mine[0];
    const uuid = held?.volume_uuid ?? (await freeUuid(input));
    const row: VolumeMetadata = {
      ...held,
      ...volume,
      volume_uuid: uuid,
      metadata_only: true,
      stream: { account_scope: scope, provider: folder.provider, path: folder.path }
    };
    for (const field of REPLACED) {
      if (!(field in volume) || row[field] === undefined) delete row[field];
    }
    await db.volumes.put(row);
    if (input.ocr) await db.volume_ocr.put({ volume_uuid: uuid, pages: input.ocr });
    else await db.volume_ocr.delete(uuid);

    const located = await db.page_locations.get([scope, folder.path]);
    await db.page_locations.put({
      account_scope: scope,
      path: folder.path,
      folder_id: folder.folderId,
      provider: folder.provider,
      listed_at: input.listedAt,
      pages: withKnownSizes(input.pages, located?.pages)
    });
    return { uuid, installed: false };
  });
}

/**
 * What an open volume learnt of its folder. A volume that is only images has the pages
 * its folder has, so its row is told of them. A row that is gone (installed, signed out,
 * expired) stays gone.
 */
export async function saveLocations(
  { scope, path, volumeUuid }: { scope: string; path: string; volumeUuid: string },
  located: Pick<PageLocationsRow, 'pages'> & Partial<PageLocationsRow>
): Promise<void> {
  await db.transaction('rw', [db.volumes, db.page_locations], async () => {
    await db.page_locations.update([scope, path], located);
    const row = await db.volumes.get(volumeUuid);
    const page_count = located.pages.length;
    if (!row || !isMetadataOnly(row) || row.mokuro_version !== '') return;
    if (row.stream?.account_scope !== scope || row.stream.path !== path) return;
    if (row.page_count === page_count) return;
    const counts = row.page_char_counts;
    await db.volumes.update(volumeUuid, {
      page_count,
      page_char_counts: located.pages.map((_, i) => counts[i] ?? counts.at(-1) ?? 0)
    });
  });
}

/**
 * The rows that ARE the volume of this page folder: `asked` first, then `named`
 * (the uuid its `.mokuro` gives), then those of its title. An installed one can
 * be any of them.
 */
export async function rowsOfPageFolder(
  folder: PageFolder,
  { asked, named }: { asked?: string; named?: string }
): Promise<VolumeMetadata[]> {
  const [series, title] = folder.path.split('/').map(normalizeVolumeTitleKey);
  const first = asked ? await db.volumes.get(asked) : undefined;
  const others = (await volumesForFoldedSeriesTitle(series, normalizeVolumeTitleKey)).filter(
    (row) => {
      if (row.volume_uuid === asked) return false;
      const elsewhere = isMetadataOnly(row) ? streamOf(row) : null;
      if (elsewhere && elsewhere.path !== folder.path) return false;
      // `named` under another title: the volume was renamed.
      return row.volume_uuid === named || normalizeVolumeTitleKey(row.volume_title) === title;
    }
  );
  others.sort((a, b) => Number(b.volume_uuid === named) - Number(a.volume_uuid === named));
  return first ? [first, ...others] : others;
}

/** A uuid no row has: another volume's row is never written over. */
async function freeUuid({ volume, folder }: StreamOpenInput): Promise<string> {
  const candidates = [
    volume.volume_uuid,
    generateDeterministicUUID(folder.path),
    generateDeterministicUUID(`${folder.path}/`)
  ];
  for (const uuid of candidates) if (uuid && !(await db.volumes.get(uuid))) return uuid;
  throw new Error(`No free uuid for ${folder.path}`);
}

/** Most providers do not list sizes: a page that did not change keeps what was measured. */
function withKnownSizes(pages: PageFile[], known: PageFile[] = []): PageFile[] {
  const byName = new Map(known.map((page) => [page.name, page]));
  return pages.map((page) => {
    const before = byName.get(page.name);
    if (page.width || !before?.width || !before.height || !samePage(before, page)) return page;
    return { ...page, width: before.width, height: before.height };
  });
}

function samePage(a: PageFile, b: PageFile): boolean {
  if (a.revision && b.revision) return a.revision === b.revision;
  return a.size === b.size && a.modifiedTime === b.modifiedTime;
}

/** Delete the text of streamed, not installed, volumes of one account. */
export async function dropStreamText(scope: string, paths: string[]): Promise<void> {
  const wanted = new Set(paths);
  if (wanted.size === 0) return;
  await db.transaction('rw', [db.volumes, db.volume_ocr, db.volume_files], async () => {
    // Keys first: text without files is what a stream has, and reading every
    // row of a library would read every thumbnail.
    const withFiles = new Set(await db.volume_files.toCollection().primaryKeys());
    const texts = (await db.volume_ocr.toCollection().primaryKeys()).filter(
      (uuid) => !withFiles.has(uuid)
    );
    const rows = await db.volumes.bulkGet(texts);
    const streams = rows.filter(
      (row) =>
        row &&
        isMetadataOnly(row) &&
        row.stream?.account_scope === scope &&
        wanted.has(row.stream.path)
    );
    await db.volume_ocr.bulkDelete(streams.map((row) => row!.volume_uuid));
  });
}
