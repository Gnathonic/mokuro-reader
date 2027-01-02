# Database

Part of the agent instructions for this repository: `CLAUDE.md` lists this file. Read it
in full before changing or reviewing code in this area.

### Database Schema (V3)

The application uses a V3 database (`mokuro_v3`) with Dexie, declared once as
data in `db-schema.ts` (`MOKURO_DB_SCHEMA`) and applied identically by every
connection (main thread `db-v3.ts`, the export Worker, test fixtures) — see
that file for why a hand-written second `.version(n).stores({...})` ladder is
a data-loss hazard. It is currently at Dexie schema **version 5**: version 1
is the shipped three-table schema; version 2 added `series_metadata`,
`series_index`, `catalog_index` and `cloud_covers` in one step (collapsed from
several dev-only versions that no released build ever wrote); version 3 added
`volume_ocr_layers` and the `ocr_edited_at` index on `volumes` for the OCR
editor; version 4 added `volume_ocr_layer_pages` and is the ladder's only DATA
migration — its `upgrade()` (declared in `MOKURO_DB_SCHEMA` beside the stores,
so the Worker carries it too) moves `pages` out of every existing
`volume_ocr_layers` row, one row at a time; version 5 added `page_folders`,
`page_locations` and `page_cache` for volumes read from the cloud (`STREAMING_VERSION`
and `STREAMING_STORES`: the number is written once, so a branch that takes it first
costs one changed line). Every version but 4 is additive. A schema
change to a version that real databases already sit at is a NEW version, never
an in-place edit. Volume data is split across three tables for performance,
alongside the two layer tables and per-series metadata, index and cover-cache
tables:

| Table                    | Primary Key              | Indexed Fields                                 | Purpose                                                                                                                            |
| ------------------------ | ------------------------ | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `volumes`                | `volume_uuid`            | `series_uuid`, `series_title`, `ocr_edited_at` | Metadata, thumbnails. `ocr_edited_at` is sparse — only rows with a local OCR edit carry it — so edited rows can be found keys-only |
| `volume_ocr`             | `volume_uuid`            | —                                              | Primary OCR page data (text blocks)                                                                                                |
| `volume_files`           | `volume_uuid`            | —                                              | Image files (File objects)                                                                                                         |
| `volume_ocr_layers`      | `[volume_uuid+layer_id]` | `volume_uuid`                                  | Alternate OCR layers per volume — METADATA only (name, kind, stamps, cloud sync state), incl. the read-only `original` snapshot    |
| `volume_ocr_layer_pages` | `[volume_uuid+layer_id]` | `volume_uuid`                                  | A layer's `pages`, and nothing else — same key as its metadata row                                                                 |
| `series_metadata`        | `series_key`             | —                                              | Per-series AniList link, titles, tag, tracking (key = normalized `series_title`)                                                   |
| `series_index`           | `series_key`             | —                                              | Cached `series.json` sidecar + cloud file stamp (download cache, unauthoritative)                                                  |
| `catalog_index`          | `id`                     | —                                              | Cached root `catalog.json` (one row, key `'catalog'`; download cache)                                                              |
| `cloud_covers`           | `[account_scope+path]`   | `cached_at`                                    | Thumbnail cache for cloud volumes not installed locally                                                                            |
| `page_folders`           | `[account_scope+path]`   | —                                              | What a folder was recognised as (`pages`/`nested`), with the stamp that verdict holds for                                          |
| `page_locations`         | `[account_scope+path]`   | —                                              | The last listing of one page folder: its pages with their provider ids                                                             |
| `page_cache`             | `[account_scope+path]`   | `last_opened_at`                               | Which streamed pages are kept on this device, and their size                                                                       |

**Key Types:**

```typescript
interface VolumeMetadata {
  volume_uuid: string;
  series_uuid: string;
  series_title: string;
  volume_title: string;
  mokuro_version: string; // '' for image-only volumes
  page_count: number;
  character_count: number;
  page_char_counts: number[]; // Cumulative per page
  thumbnail?: File;
  thumbnail_width?: number;
  thumbnail_height?: number;
  metadata_only?: true; // pages removed from this device — see below
  ocr_edited_at?: string; // last in-reader OCR edit (sparse index)
  mokuro_sha256?: string; // hash of the .mokuro bytes the installed primary came from — see "OCR upgrades"
  mokuro_sha256_cloud?: { provider: string; size: number; modified?: number }; // where that file is KNOWN to be stored
  updated_ocr_sha256?: string; // edited volumes: newest cloud OCR filed as the `updated-ocr` layer
  ocr_provenance?: (({ engine: object } | { edited: object }) & { digest: string })[]; // installed files' blocks — see "Provenance blocks"
}

interface VolumeOCR {
  volume_uuid: string;
  pages: Page[];
}

interface VolumeFiles {
  volume_uuid: string;
  files: Record<string, File>;
}
```

**Usage:**

```typescript
import { db } from '#lib/catalog/db.js';

// Query volumes
const volumes = await db.volumes.toArray();

// Get full volume data
const metadata = await db.volumes.get(volume_uuid);
const ocr = await db.volume_ocr.get(volume_uuid);
const files = await db.volume_files.get(volume_uuid);
```

**A Blob read from a row must not be written back, in WebKit.** Any change to a row writes
all of it, `update` too. WebKit deletes the old row's file while the new Blob still reads from
it: until a reload, often until the browser is quit, that Blob cannot be read, and every write
of the row fails with all else in its transaction (WebKit bugs 235687, 240216). `volumes` rows
are covered in one place: the `ownedCovers` middleware (`src/lib/catalog/owned-cover.ts`) stores
a copy of the cover on every write, on engines that need it, so callers do nothing. It does not
cover `volume_files`: page images are too much to copy, so add nothing that rewrites or moves
those rows (the repair of old image-only downloads in `catalog/index.ts` is the one there is).

**Layers are two rows, reached through one module.** IndexedDB only ever reads
whole rows, and a layer's pages are a whole volume of OCR, so a layer is a small
`volume_ocr_layers` row plus a `volume_ocr_layer_pages` row under the same key.
`src/lib/catalog/layer-store.ts` is the ONLY code that touches either table
(it takes the connection as an argument, so the export Worker uses it too;
`src/lib/reader/edit/layers.ts` is the main-thread layer API on top of it):

```typescript
import {
  getLayerMeta,
  listLayerMetas,
  getLayerPages,
  putLayerWithPages
} from '#lib/catalog/layer-store.js';

const layers = await listLayerMetas(db, volume_uuid); // metadata only — never reads pages
const pages = await getLayerPages(db, volume_uuid, layer_id); // one layer's pages
await putLayerWithPages(db, { ...meta, updated_at: now, pages }); // both rows, one transaction
```

Two rules keep the split worth having: anything that lists, compares or stamps
layers (the layer picker's liveQuery, `layer-sync.ts`'s per-listing plan, the
"is there an original yet?" check on every autosave) reads METADATA only —
op-count tests (`layer-store.test.ts`, `layer-summaries.test.ts`,
`layer-sync.test.ts`, `edit-persist.test.ts`) fail if one of them opens the
pages table; and every write of pages goes through `putLayerWithPages`, so
`updated_at` on the metadata row always moves with the pages it describes
(`passive_at === updated_at` and `updated_at > cloud.synced_at` depend on it).
A caller's own transaction over layers must list both tables (`layerTables(db)`).
Both rows go when the volume is deleted (`deleteVolumeCompletely`) and both stay
on "remove from device".

Thumbnails are generated automatically on app load via `startThumbnailProcessing()`.

**Volume states** (`src/lib/catalog/volume-state.ts` — always test them through
`isVolumeInstalled(v)` / `needsDownload(v)`, never the raw flags):

| State         | Row? | `volume_ocr` / `volume_files` | Marked by             |
| ------------- | ---- | ----------------------------- | --------------------- |
| installed     | yes  | yes                           | —                     |
| metadata only | yes  | no                            | `metadata_only: true` |
| placeholder   | no   | no                            | `isPlaceholder: true` |

A metadata-only volume or a placeholder can also be STREAMABLE: its cloud copy is a
page folder (`cloudPageFolder`, set by the join, never stored) or the row carries a
`stream` marker. `isStreamable(v)` and `canOpen(v)` ask that; both states above keep
their meaning, so a streamed volume is not installed even while its `volume_ocr` row
exists. Rules: `streaming.md`.

"Remove from device" (`removeVolumeFiles`) deletes only the OCR and image rows
and flags the `volumes` row `metadata_only`. The row keeps the thumbnail and,
crucially, the `volume_uuid` the read history is keyed by, so stats, progress
and the catalog cover survive; a re-download or re-import fills the same row
(`saveVolume` clears the flag). `deleteVolumeCompletely` is the real delete,
used when the user also asks to forget the stats. Placeholders therefore exist
only for volumes this device has NEVER installed — a metadata-only row shadows
the placeholder its cloud file would produce, and the catalog join decorates it
with that file's id/provider so it can be downloaded again.

Anything that reads a volume's pages (exports, backups, the reader, OCR
upgrades, thumbnail generation, the cloud rename's sidecar regeneration) must
skip volumes that are not installed; anything about the volume as a volume
(stats, progress, `series.json`, series metadata) keeps counting them.

A per-profile catalog setting, `notOnDeviceDisplay` (`'mixed' | 'cloud-section'`,
`catalogSettings` in `settings.ts`), controls how not-on-device volumes are
grouped in the catalog and series views — woven into natural reading order, or
collected into their own trailing section. Display only: it never touches the
rows above, downloads nothing, and every volume keeps its progress and actions
either way.

**Catalog card shortcuts**: hovering a card and pressing `E` opens the series
editor (`series-editor-shortcut.ts`); hovering and pressing `Delete` raises the
series removal dialog (`delete-shortcut.ts`). Both are document-level `keydown`
listeners gated on hover + no modal open + focus not on a typing target.
