import { db } from '#lib/catalog/db.js';
import { getLayerMeta, layerTables, putLayerWithPages } from '#lib/catalog/layer-store.js';
import { syncLayerCharCounts } from '#lib/catalog/layer-char-counts.js';
import { volumesForFoldedSeriesTitle } from '#lib/catalog/volumes-by-series.js';
import { normalizeSeriesKey, normalizeVolumeTitleKey } from '#lib/metadata/series-key.js';
import type { Page, VolumeMetadata, VolumeOcrLayer } from '#lib/types/index.js';
import {
  foldStem,
  miscasedLayerStem,
  splitLayerSidecarName
} from '#lib/util/sync/syncable-file.js';
import { layerKindForId, servedEngineOf } from './layers';
import {
  layerFileMaker,
  layerNameOnWrite,
  makerFieldsOnWrite,
  type LayerFileMaker
} from './ocr-label';

/**
 * Layer files arriving by hand: a `<title>.<id>.mokuro` picked in the upload
 * modal, dropped beside a volume in a ZIP, or found inside a downloaded
 * archive. Each attaches to the volume it names as layer `<id>` — by the
 * `volume_uuid` inside the file first, else by title — and never creates a
 * volume of its own.
 */

export interface LayerFileEntry {
  /** The file as picked (its `webkitRelativePath` or name). */
  path: string;
  file: File;
}

export interface ExtractedLayerEntry {
  path: string;
  file: File;
  stem: string;
  layerId: string;
  gz: boolean;
  /** Parent directory of the entry (`''` at the root). */
  dir: string;
}

function basename(path: string): string {
  return path.split('/').pop() ?? path;
}

function dirname(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
}

function sourceStemOf(name: string): string | null {
  const lower = name.toLowerCase();
  if (lower.endsWith('.mokuro.gz')) return name.slice(0, -10);
  if (lower.endsWith('.mokuro')) return name.slice(0, -7);
  const m = /\.(cbz|zip|cbr|rar|7z)$/i.exec(name);
  if (m) return name.slice(0, -m[0].length);
  return null;
}

/**
 * Split a batch of picked entries into the volumes' own files and the layer
 * files riding beside them. An entry is a layer only when it splits as
 * `<stem>.<id>` AND a sibling in the same directory owns `<stem>` (a
 * `.mokuro`, an archive, or an image folder named `<stem>`) — the same
 * archive-presence rule the cloud listing uses, so `Vol 1.5.mokuro` beside
 * `Vol 1.5.cbz` stays a primary. Standalone layer files (no sibling) are
 * returned in `standalone` for the caller to attach to an installed volume.
 * A `<stem>.<ID>.mokuro` whose id is a layer id but for its case is a rule-v1
 * orphan — neither a layer nor anyone's primary — and is dropped with a
 * message for the user in `skipped`, unless `<stem>.<ID>` is itself a volume
 * here.
 */
export function extractLayerEntries(entries: LayerFileEntry[]): {
  entries: LayerFileEntry[];
  layers: ExtractedLayerEntry[];
  standalone: ExtractedLayerEntry[];
  /** User-facing notes, one per entry dropped as a rule-v1 orphan. */
  skipped: string[];
} {
  const stemsByDir = new Map<string, Set<string>>();
  const note = (dir: string, stem: string) => {
    let set = stemsByDir.get(dir);
    if (!set) stemsByDir.set(dir, (set = new Set()));
    set.add(foldStem(stem));
  };
  for (const entry of entries) {
    const name = basename(entry.path);
    const dir = dirname(entry.path);
    const stem = sourceStemOf(name);
    // A file that itself reads as `<stem>.<id>.mokuro` is a CANDIDATE layer,
    // never evidence of a volume `<stem>.<id>` — that evidence must come from
    // an archive, an image folder, or a plain `.mokuro`.
    if (stem && !splitLayerSidecarName(name) && miscasedLayerStem(name) === null) {
      note(dir, stem);
    }
    if (stem && !/\.mokuro(\.gz)?$/i.test(name)) note(dir, stem);
    // An image folder named `<stem>` counts as a source of `<stem>`.
    if (dir) note(dirname(dir), basename(dir));
  }

  const kept: LayerFileEntry[] = [];
  const layers: ExtractedLayerEntry[] = [];
  const standalone: ExtractedLayerEntry[] = [];
  const skipped: string[] = [];
  for (const entry of entries) {
    const name = basename(entry.path);
    const dir = dirname(entry.path);
    const siblings = stemsByDir.get(dir);
    const split = splitLayerSidecarName(name);
    if (!split) {
      // `Vol 1.GCV.mokuro` is a rule-v1 orphan: not layer `gcv` (the id is
      // matched as written) and not a primary. Kept, it could win the pairing
      // as Vol 1's `.mokuro` over the real one, or — alone — end as a generic
      // "orphaned mokuro file" the user cannot act on. Dropped and reported,
      // unless `Vol 1.GCV` is itself a volume here.
      const miscased = miscasedLayerStem(name);
      if (miscased !== null) {
        const fullStem = sourceStemOf(name)!;
        if (!siblings?.has(foldStem(fullStem))) {
          const id = fullStem.slice(miscased.length + 1);
          const ext = name.slice(fullStem.length);
          skipped.push(
            `Skipped "${entry.path}": "${id}" is not a layer id under sidecar names rule v1 ` +
              `(ids are lowercase) — rename it "${miscased}.${id.toLowerCase()}${ext}" to import it as a layer`
          );
          continue;
        }
      }
      kept.push(entry);
      continue;
    }
    const fullBase = foldStem(sourceStemOf(name)!);
    const extracted: ExtractedLayerEntry = { ...entry, ...split, dir };
    if (siblings?.has(fullBase)) {
      // `<stem>.<id>` is itself a volume here (`Vol 1.5.cbz` beside `Vol 1.5.mokuro`).
      kept.push(entry);
    } else if (siblings?.has(foldStem(split.stem))) {
      layers.push(extracted);
    } else {
      standalone.push(extracted);
    }
  }
  return { entries: kept, layers, standalone, skipped };
}

export interface ReadLayerFile {
  pages: Page[];
  /** The server engine that produced the file, when it says one did (`servedEngineOf`). */
  engine?: string;
  /** The file's `ocr_engine.parts` and `version` (none for an edited file): name the layer (`ocr-label.ts`). */
  made?: LayerFileMaker;
  volumeUuid?: string;
  seriesTitle?: string;
  volumeTitle?: string;
}

function isPageArray(value: unknown): value is Page[] {
  return (
    Array.isArray(value) &&
    value.every(
      (p) => p && typeof p === 'object' && Array.isArray((p as Page).blocks) && 'img_width' in p
    )
  );
}

/** Parse a layer file (gz tolerated) into DB-shaped pages plus the ids it names. */
export async function readLayerFile(file: File | Blob, gz = false): Promise<ReadLayerFile | null> {
  try {
    let blob: Blob = file;
    if (gz) {
      if (typeof DecompressionStream === 'undefined') return null;
      blob = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).blob();
    }
    const json = JSON.parse(await blob.text()) as Record<string, unknown>;
    if (!isPageArray(json.pages)) return null;
    const pages = json.pages.map((p) => {
      const { cumulativeChars: _c, ...page } = p as Page & { cumulativeChars?: number };
      return page;
    });
    return {
      pages,
      ...(servedEngineOf(json) ? { engine: servedEngineOf(json) } : {}),
      ...(layerFileMaker(json) ? { made: layerFileMaker(json) } : {}),
      ...(typeof json.volume_uuid === 'string' ? { volumeUuid: json.volume_uuid } : {}),
      ...(typeof json.title === 'string' ? { seriesTitle: json.title } : {}),
      ...(typeof json.volume === 'string' ? { volumeTitle: json.volume } : {})
    };
  } catch {
    return null;
  }
}

/**
 * Does this row hold work the cloud has never seen? The same two one-line
 * rules `layer-sync.ts` judges a row by (`editedSinceSync`, `isPassiveSnapshot`
 * — private there, and importing that module would drag the provider stack
 * into the import path): never synced, or touched after its last sync — unless
 * it is itself an untouched snapshot out of an archive, which is nobody's work.
 */
function holdsUnsyncedWork(row: VolumeOcrLayer): boolean {
  if (!row.cloud) return !(row.passive_at !== undefined && row.passive_at === row.updated_at);
  return row.updated_at > row.cloud.synced_at;
}

/**
 * Write (or overwrite) one layer of a volume from imported pages. No cloud
 * stamp: the next listing pushes it. Resolves the layer's metadata row.
 *
 * `passive` is for pages found inside a downloaded archive, and only that:
 * they are a copy of what the cloud already held, so the row must not count
 * as a local edit — stamped `now` and unmarked it would out-rank a newer cloud
 * sidecar and then be pushed over it. See `VolumeOcrLayer.passive_at`.
 * For the same reason a passive attach only ever fills a gap or refreshes a
 * copy: an existing row holding edits the cloud never received (a volume whose
 * files were removed keeps its layers, then gets downloaded again) is returned
 * untouched — the archive's stale copy must not erase it.
 */
export async function attachLayerToVolume(
  volumeUuid: string,
  layerId: string,
  pages: Page[],
  options: {
    passive?: boolean;
    engine?: string;
    /** The file's `ocr_engine.parts` and `version` (`readLayerFile`): name the row. */
    made?: LayerFileMaker;
  } = {}
): Promise<VolumeOcrLayer> {
  const now = new Date().toISOString();
  const written = await db.transaction('rw', layerTables(db), async () => {
    // Metadata decides everything here; the stored pages are never needed.
    const existing = await getLayerMeta(db, volumeUuid, layerId);
    if (options.passive && existing && holdsUnsyncedWork(existing)) return existing;
    const kind = existing?.kind ?? layerKindForId(layerId, options.engine);
    // The engine the file names, not the layer's id: a server calls its
    // generations what it likes (`hayai-nova-ctd` is still hayai-nova).
    const engine = existing?.engine || (kind === 'ocr' ? (options.engine ?? layerId) : undefined);
    // What made the file: the row's name follows it unless the user renamed it.
    const made = makerFieldsOnWrite(existing, options.made);
    const layer: VolumeOcrLayer = {
      volume_uuid: volumeUuid,
      layer_id: layerId,
      name: layerNameOnWrite(existing, {
        layer_id: layerId,
        ...(engine ? { engine } : {}),
        ...made
      }),
      kind,
      ...(engine ? { engine } : {}),
      ...made,
      // A name the user typed stays theirs through every rewrite.
      ...(existing?.named_by_user ? { named_by_user: true as const } : {}),
      created_at: existing?.created_at ?? now,
      updated_at: now,
      ...(options.passive ? { passive_at: now } : {})
    };
    await putLayerWithPages(db, { ...layer, pages });
    return layer;
  });
  await syncLayerCharCounts(volumeUuid);
  return written;
}

/**
 * The local row a layer file belongs to: the `volume_uuid` inside the file
 * when a row has it, else a title match (`<stem>` against `volume_title`,
 * the hint or the file's own `title` against `series_title`; with neither
 * series hint, any series holding exactly one volume of that title).
 */
export async function resolveLayerTarget(
  stem: string,
  read: ReadLayerFile,
  hint?: { seriesTitle?: string }
): Promise<VolumeMetadata | null> {
  if (read.volumeUuid) {
    const byUuid = await db.volumes.get(read.volumeUuid);
    if (byUuid && !byUuid.isPlaceholder) return byUuid;
  }
  const titleKey = normalizeVolumeTitleKey(stem);
  const seriesTitle = hint?.seriesTitle ?? read.seriesTitle;
  let candidates: VolumeMetadata[];
  if (seriesTitle) {
    candidates = await volumesForFoldedSeriesTitle(seriesTitle, normalizeSeriesKey);
  } else {
    candidates = await db.volumes.toArray();
  }
  const matches = candidates.filter(
    (v) => !v.isPlaceholder && normalizeVolumeTitleKey(v.volume_title) === titleKey
  );
  return matches.length === 1 ? matches[0] : null;
}

export type AttachLayerFileResult =
  | { status: 'attached'; volumeUuid: string; layerId: string; volumeTitle: string }
  | { status: 'no-match'; stem: string; layerId: string }
  | { status: 'invalid' };

/** Attach one standalone `<stem>.<id>.mokuro[.gz]` file to the volume it names. */
export async function attachLayerFile(
  file: File,
  hint?: { seriesTitle?: string; path?: string }
): Promise<AttachLayerFileResult> {
  const split = splitLayerSidecarName(basename(hint?.path ?? file.name));
  if (!split) return { status: 'invalid' };
  const read = await readLayerFile(file, split.gz);
  if (!read) return { status: 'invalid' };
  const target = await resolveLayerTarget(split.stem, read, hint);
  if (!target) return { status: 'no-match', stem: split.stem, layerId: split.layerId };
  await attachLayerToVolume(target.volume_uuid, split.layerId, read.pages, {
    engine: read.engine,
    made: read.made
  });
  return {
    status: 'attached',
    volumeUuid: target.volume_uuid,
    layerId: split.layerId,
    volumeTitle: target.volume_title
  };
}

// ---- layers riding a batch import: applied once their volume is saved ----

const pending: ExtractedLayerEntry[] = [];

export function stashLayerEntries(entries: ExtractedLayerEntry[]): void {
  pending.push(...entries);
}

export function clearStashedLayerEntries(): void {
  pending.length = 0;
}

/** Attach every stashed layer whose stem matches the volume just saved. Never throws. */
export async function applyStashedLayersFor(
  volumeUuid: string,
  volumeTitle: string
): Promise<number> {
  const key = normalizeVolumeTitleKey(volumeTitle);
  let applied = 0;
  for (let i = pending.length - 1; i >= 0; i--) {
    const entry = pending[i];
    if (normalizeVolumeTitleKey(entry.stem) !== key) continue;
    pending.splice(i, 1);
    try {
      const read = await readLayerFile(entry.file, entry.gz);
      if (!read) continue;
      await attachLayerToVolume(volumeUuid, entry.layerId, read.pages, {
        engine: read.engine,
        made: read.made
      });
      applied++;
    } catch (error) {
      console.warn(`[layer-import] could not attach '${entry.path}':`, error);
    }
  }
  return applied;
}
