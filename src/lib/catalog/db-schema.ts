import type Dexie from 'dexie';
import type { Transaction } from 'dexie';

/**
 * THE schema for the `mokuro_v3` database — declared once, as data, because
 * more than one connection opens it.
 *
 * `CatalogDexieV3` (db-v3.ts) owns it on the main thread, and
 * `compress-volume.ts` opens a SEPARATE connection to the same on-disk database
 * from a Web Worker. Nothing in IndexedDB reconciles two differing declarations
 * of one database, and all but one of the ways they break are silent (Dexie 4.4.7):
 *
 * - a connection declaring an OLDER version than what is on disk OPENS: Dexie
 *   catches the `VersionError` and opens the database at the version it finds.
 *   No store is deleted and no upgrade runs, but a store or index only the old
 *   declaration has is added again. So nothing keeps an older build, or a tab
 *   still running one, from reading and writing rows whose shape it does not know;
 * - a connection declaring a NEWER version with a SMALLER store set makes
 *   Dexie delete the stores it does not declare, with every row in them —
 *   silent data loss, reproduced once when a worker mirror stuck on an old
 *   table list emptied `catalog_index` and `cloud_covers` the moment it opened
 *   after the main schema (which then added them again, empty);
 * - a NEWER version with another primary key for a store is the loud one: the
 *   open fails with an `UpgradeError`;
 * - a SAME-version divergence in nothing but a primary key is quieter still:
 *   neither connection complains, and the damage surfaces later as reads that find
 *   nothing. A missing store or index is added, with a console warning. But
 *   Dexie adds it by opening the database again one native version higher, and
 *   that upgrade deletes any store this declaration lacks, with every row in it.
 *
 * A shared constant removes the whole class: there is one declaration, so there
 * is nothing to diverge. `compress-volume.db-mirror.test.ts` guards the only
 * remaining way back in — someone re-introducing a hand-written
 * `.version(n).stores({...})` ladder next to one of the connections.
 *
 * This module deliberately imports NOTHING at runtime (`import type` is erased),
 * so the Worker can take the schema without dragging in the main-thread graph
 * `db-v3.ts` carries — `$app/env`, the progress tracker, the thumbnail
 * generator.
 */
export const MOKURO_DB_NAME = 'mokuro_v3';

export interface MokuroSchemaVersion {
  version: number;
  stores: Record<string, string>;
  /**
   * The data migration INTO this version, when it has one. Part of the shared
   * declaration for the same reason the store sets are: whichever connection
   * opens an older database first — main thread or Worker — runs the upgrade,
   * so both must carry the same one.
   */
  upgrade?: (tx: Transaction) => Promise<void>;
}

/**
 * v3 → v4: move `pages` out of every `volume_ocr_layers` row into a
 * `volume_ocr_layer_pages` row under the same key.
 *
 * Keys first (a keys-only read deserializes nothing), then ONE row at a time:
 * a layer row holds a whole volume's OCR, and this table can hold one per
 * volume of the library — read as an array it would not fit in memory. A row
 * that somehow has no pages array is left as it is: there is nothing to move.
 */
async function moveLayerPagesToOwnTable(tx: Transaction): Promise<void> {
  const layers = tx.table('volume_ocr_layers');
  const layerPages = tx.table('volume_ocr_layer_pages');
  for (const key of await layers.toCollection().primaryKeys()) {
    const row = await layers.get(key);
    if (!row || !Array.isArray(row.pages)) continue;
    const { pages, ...meta } = row;
    await layerPages.put({ volume_uuid: row.volume_uuid, layer_id: row.layer_id, pages });
    await layers.put(meta);
  }
}

/**
 * Streaming volumes (`docs/agents/streaming.md`): additive, no upgrade. If
 * another branch ships this number first, only {@link STREAMING_VERSION} and
 * the stores its entry spreads change.
 *
 * Three tables because their readers differ: a listing reads every verdict and
 * must not deserialize the page lists, and storing a page must not rewrite the
 * locations. Page bytes are in none of them.
 */
const STREAMING_VERSION = 5;
const STREAMING_STORES = {
  page_folders: '[account_scope+path]',
  page_locations: '[account_scope+path]',
  page_cache: '[account_scope+path], last_opened_at'
};

/** Every store of v4, unchanged since. */
const V4_STORES = {
  volumes: 'volume_uuid, series_uuid, series_title, ocr_edited_at',
  volume_ocr: 'volume_uuid',
  volume_files: 'volume_uuid',
  series_metadata: 'series_key, folded_key',
  series_index: 'series_key',
  catalog_index: 'id',
  cloud_covers: '[account_scope+path], cached_at',
  volume_ocr_layers: '[volume_uuid+layer_id], volume_uuid',
  volume_ocr_layer_pages: '[volume_uuid+layer_id], volume_uuid'
};

export const MOKURO_DB_SCHEMA: readonly MokuroSchemaVersion[] = [
  // v1: the shipped schema — three tables, thumbnails inlined in volumes.
  // This is the only version any released build has written, so it must stay
  // exactly as-is for every existing user database to upgrade from.
  {
    version: 1,
    stores: {
      volumes: 'volume_uuid, series_uuid, series_title',
      volume_ocr: 'volume_uuid',
      volume_files: 'volume_uuid'
    }
  },
  // v2: everything the series-metadata work adds, in one step.
  //
  // Collapsed deliberately: `series_metadata`, `series_index` and
  // `catalog_index` were separate versions during development but never
  // shipped, so no database exists at those intermediate versions and the
  // steps between them are fiction. A released client upgrades 1 -> 2 once
  // and gets all four new tables.
  //
  // `catalog_index` holds exactly ONE row, at the fixed key `'catalog'`: the
  // root `catalog.json` is a single document, fetched whole and read whole, so
  // it is cached whole rather than shredded into a row per series.
  //
  // `series_metadata`'s `folded_key` is a DERIVED secondary key —
  // `normalizeVolumeTitleKey(series_title)`, the primary key's fold plus NFC.
  // Names that arrive off a filesystem can be decomposed while the record was
  // keyed off a composed title, so the sites that match a cloud FOLDER against a
  // record cannot use the primary key; without this index each of them answered
  // by reading the whole table and folding every row in JS. `store.ts` is the
  // only writer and stamps it through `toStoredSeriesMetadata` — see
  // `StoredSeriesMetadata` for why that is a type-level guarantee rather than a
  // convention.
  //
  // It is added to version 2 IN PLACE, not as a version 3, for the same reason
  // v2 collapsed the development versions: no released build has ever written a
  // v2 database, so there is nothing to migrate. (A DEVELOPMENT database already
  // sitting at v2 does not get the new index — Dexie only re-indexes when the
  // declared version is higher — so a dev database from before this change must
  // be deleted, exactly as it must for any of the other v2 edits.)
  //
  // `cloud_covers` holds ONLY the thumbnail blob (+ dimensions) for a cloud
  // volume the user has neither installed nor read, keyed by account + path
  // because providers expose no uuid for a file the client has not opened, and
  // the same path under a different account is a different file. Everything
  // else a cloud card needs — title, counts, the cover sidecar's own
  // size/modified stamps — already lives in the cached `series_index` row for
  // that series, so this table carries no other field and needs no secondary
  // index: a read is always "these exact paths for this account."
  {
    version: 2,
    stores: {
      volumes: 'volume_uuid, series_uuid, series_title',
      volume_ocr: 'volume_uuid',
      volume_files: 'volume_uuid',
      series_metadata: 'series_key, folded_key',
      series_index: 'series_key',
      catalog_index: 'id',
      cloud_covers: '[account_scope+path], cached_at'
    }
  },
  // v3: the OCR editor. `volume_ocr_layers` holds alternate page sets per
  // volume (the pre-edit 'original' snapshot first; later engine/translation
  // layers). `ocr_edited_at` on `volumes` is the edit stamp the sidecar
  // backfill compares against the listed `.mokuro`'s mtime; indexed (sparse —
  // only edited rows carry it) so edited rows can always be found keys-only.
  {
    version: 3,
    stores: {
      volumes: 'volume_uuid, series_uuid, series_title, ocr_edited_at',
      volume_ocr: 'volume_uuid',
      volume_files: 'volume_uuid',
      series_metadata: 'series_key, folded_key',
      series_index: 'series_key',
      catalog_index: 'id',
      cloud_covers: '[account_scope+path], cached_at',
      volume_ocr_layers: '[volume_uuid+layer_id], volume_uuid'
    }
  },
  // v4: a layer's pages move to their own table, `volume_ocr_layer_pages`,
  // under the same `[volume_uuid+layer_id]` key; `volume_ocr_layers` keeps
  // everything else. IndexedDB only ever reads whole rows, so with the pages
  // inline every question ABOUT layers — the picker's list, the cloud
  // listing's "which of these changed?" — deserialized megabytes of OCR per
  // layer to look at a name or a stamp. All access goes through
  // `layer-store.ts`, which writes the two rows in one transaction.
  //
  // A NEW version rather than an edit of v3, unlike the v2 collapse above:
  // v3 databases with real layer rows already exist, and only a version bump
  // runs the upgrade that moves their pages.
  {
    version: 4,
    stores: V4_STORES,
    upgrade: moveLayerPagesToOwnTable
  },
  { version: STREAMING_VERSION, stores: { ...V4_STORES, ...STREAMING_STORES } }
];

/**
 * Declare the full `mokuro_v3` version ladder on `db`.
 *
 * Every connection to this database — main thread, Worker, test fixture — must
 * go through here rather than writing its own `.version(n).stores({...})`, for
 * the reasons on {@link MOKURO_DB_SCHEMA}. Applying it is part of the shared
 * definition too: a second call site that declared the same store sets in a
 * different ORDER, or skipped a version, would drift just as badly as one that
 * changed a key path.
 */
export function declareMokuroSchema(db: Dexie): void {
  for (const { version, stores, upgrade } of MOKURO_DB_SCHEMA) {
    const declared = db.version(version).stores(stores);
    if (upgrade) declared.upgrade(upgrade);
  }
}
