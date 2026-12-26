# Series sidecar series.json

Part of the agent instructions for this repository: `CLAUDE.md` lists this file. Read it
in full before changing or reviewing code in this area.

### Series sidecar `series.json`

One file per series at `<Series Title>/series.json` (`src/lib/metadata/series-file.ts`,
`SERIES_FILE_NAME`). It carries the shareable series facts plus an index of the
series' volumes:

```typescript
{
  version: 2,
  series_title: string,          // the folder name, never derived from metadata
  external_ids: { anilist?: number, mal?: number },
  titles: { native?, romaji?, english? },
  synonyms: string[],
  tag?: string,
  unit?: 'volumes' | 'chapters', // are the archives volumes or chapters? absent = auto-detect
  updated_at: string,            // ISO — the facts stamp (SeriesMetadata.facts_updated_at)
  spine_offset?: number,         // % — shelf alignment, INDEX data (never a fact)
  volumes: {                     // the index
    volume_uuid: string,
    volume_title: string,
    page_count: number,
    character_count: number,
    mokuro_version: string,
    spine_width?: number,
    archive_size?: number,        // bytes of the .cbz; optional, like spine_width
    mokuro_size?: number,         // listing stamp of the primary .mokuro[.gz] the entry describes
    mokuro_modified?: number,     // (epoch s, truncated) — never a local clock
    mokuro_sha256?: string,       // lowercase hex SHA-256 of that primary's JSON bytes (after gunzip)
    cover_size?: number,
    cover_modified?: number,
    offset?: number                // px — per-volume shelf alignment, INDEX data
  }[]
}
```

Wire order of a volume entry is a contract with mokuro-bunko's compiler (key
insertion order, `orderVolumeEntryFields`): the fields above, in that order.

Rules:

- **Unauthoritative.** Local IndexedDB always wins for installed volumes; the
  index only fills gaps for volumes this device does not have, so the catalog can
  show a cloud-only volume with real page/char totals and attach synced progress
  to its real `volume_uuid` (`placeholders.ts`). Totals only — no per-page
  `page_char_counts` (it bloated the file; a placeholder's chars read come from
  the synced `VolumeData.chars`).
- **Never per-user state**: no progress, tracking, `title_preference`,
  `read_count`, `reread_prompt_suppressed`, thumbnails or page/OCR data. Series
  reading state (`read_count`, re-read mute, `tracking`) lives in
  `volume-data.json`'s `series` section instead (`src/lib/settings/series-data.ts`
  — same newest-`lastUpdated`-wins merge as the volume map it rides alongside).
- **Shelf alignment is index data, not a fact.** `spine_offset` (top-level, %)
  and each volume's `offset` (px) ride the file but never move
  `facts_updated_at`. An absent value means "no opinion" and inherits whatever
  the other side already published; a local `0` suppresses the published value
  at build time and is omitted from the file (build → parse stays an identity).
  The one exception is the PUT body to a `serverCompilesMetadata` provider,
  which reads an absent key as "keep yours": a deliberate local reset of a
  non-zero server `spine_offset` goes up as an explicit `0`
  (`withServerIndexClears`); the cached copy never holds it. bunko (≥ 0.8)
  reads a present `0`/`null` as "clear" and an absent key as "inherit"; older
  servers read the `0` as absent, so the reset only lands there once they
  update. A plain-storage file never carries a `0`.
  Inheritance is a JOIN, never an adoption: `series_metadata` stores only what
  this user edited, and a published alignment reaches the shelf from the cached
  `series_index` copy (`getSpineOffsets` returns `record ?? published`, per key)
  and rides back out through `buildSeriesFile`. Filling it into the record would
  make it ours to republish forever, so the device that measured it could never
  correct or reset it. Readers clamp both fields on parse (±50% / ±500px);
  mokuro-bunko stores whatever it is sent verbatim (one side owns the range
  rule).
- **`mokuro_sha256` is the primary sidecar's identity, INDEX data.** The hash
  of `<Series>/<Volume>.mokuro` (else `.mokuro.gz`, after gunzip) — never of a
  layer file. Absent = unknown, no opinion. It describes a FILE, so it travels
  with that file's `mokuro_size`/`mokuro_modified`: a merge carries it onto an
  entry only when those stamps match the entry it came from
  (`createVolumeEntryMerger`), and never moves the facts stamp. A reader
  publishes its own only when CERTAIN it describes the cloud file:
  `buildSeriesFile` emits an installed row's `mokuro_sha256` only when the
  row's `mokuro_sha256_cloud` (this device uploaded those exact bytes, or
  installed from a download of that listed file) names the listing's provider
  and the listed size/mtime. A published hash otherwise rides through while the
  listing still shows its file; a wrong hash is never written. bunko computes
  its own. Drives the OCR upgrade (see "OCR upgrades").
- **AniList display data (`format`, `status`, volume/chapter totals,
  `cover_url`) is never stored** — not here, not anywhere. The link picker
  shows it transiently from the search result only; the read-progress push
  (`progress-tracker.ts`) fetches the totals fresh in the same GraphQL request
  every time. The reader-facing "Auto" unit option only names a unit
  (`Auto (volumes)`/`Auto (chapters)`) when a marker in the archive names
  actually decided it; otherwise it shows plain `Auto` rather than a guess it
  can't stand behind — the guess itself can still differ from what a push
  resolves once real totals are in hand.
- **Merge**: facts merge by `updated_at` (strictly newer wins,
  `upsertFromSeriesFile`); volume entries merge by `volume_uuid` (local wins),
  then entries missing from the cloud listing are pruned (`buildSeriesFile`).
- **Written** automatically — debounced 2 s per series after a local fact OR
  shelf-alignment edit (`series-file-sync.ts` registers both
  `registerFactsChangeListener` and `registerIndexChangeListener` from
  `store.ts`, funnelling into the same per-series debounce so one patch
  touching both costs one write), after a series' backup uploads finish, on
  series rename (written at the new title, old deleted unless the new title
  names the same cloud folder) and removed with the
  series folder — on a `serverCompilesMetadata` provider the client never
  DELETEs a `series.json` (the server refuses it and retires orphans itself);
  it only drops the cached index. Gated on a writable connected provider and ≥1 backed-up
  volume; read-only providers skip silently. There is no UI button. Facts or
  offsets arriving _from_ a sidecar never schedule a write (no ping-pong).
- **Backfill.** Every cloud listing also reconciles: a folder with at least one
  `.cbz`, no `series.json`, and at least one non-placeholder local row (counts
  even if its files were removed from this device) gets a write queued the same
  way (`reconcileMissingMetadataFiles`) — closes the hole left by libraries
  uploaded before this feature existed, or connected before their facts were
  ever set. The root `catalog.json` gets the same treatment when missing outright.
- The entry backfill (`series-backfill.ts`) awaits `provider.whenIdle?.()` before each volume: a Local Folder on
  Android works its calls off one after another, and a page would wait for them.
- **Page folders** (`streaming.md`) count as volumes for reading, and for what a
  write keeps: the prune's title set (`cloudVolumeTitlesFor`), the index refresh,
  `materializeSeriesVolumes`. They are never a REASON to write: the reconcile, the
  backfill and the heal ask for archives (`cloudTitleKeys`, not
  `pageFolderTitleKeys`), and a series of page folders alone that `catalog.json`
  lacks is not healed into it. An app that knows archives only takes those
  entries out again, and the two would rewrite the files for ever. The cleanup
  keeps `series.json` while the folder holds a page folder.
- **The listing before a write** (`ensureFreshCloudListing([series])`): the whole
  library, or Drive's feed. On Local Folder, and on the other providers while the
  library holds a page folder: the root and the series written, shared by a burst
  for 30 s (a whole listing on a phone slowed the next import down fourfold). A
  failed listing writes nothing.
- **Cached** in the `series_index` Dexie table with the cloud file's
  `size`/`modifiedTime`. After every cloud listing, `series-index-sync.ts`
  re-downloads only the files whose (`size`, `modifiedTime`, provider) differ
  from the cached stamp (`indexNeedsRefresh`), max 4 concurrent, in the
  background. A record also carries the `parser` that produced it
  (`SERIES_INDEX_PARSER`): the parser drops unknown keys, so a copy cached by
  older code lacks fields it did not know, and is re-read once — bump the
  constant whenever `parseSeriesFile` starts keeping a field it used to drop.
- **Import/export**: a `series.json` in an imported ZIP (or file selection) is
  applied after the volumes save; series ZIP and single-volume ZIP/CBZ exports
  include one built from the local volumes.
- **mokuro-bunko**: bunko compiles `series.json` and `catalog.json` itself and is
  their sole producer (see `docs/superpowers/plans/2026-08-23-catalog-distribution-bunko.md`);
  it must partition metadata files out of progress handling (root `.json` =
  progress/profiles, `<Series>/series.json` and root `catalog.json` = metadata).
  A scoped user's `series.json` PUT is accepted as an update REQUEST — for the
  facts and the shelf alignment only (bunko computes counts, stamps and
  `mokuro_sha256` itself). So on a `serverCompilesMetadata` provider
  `writeSeriesFile` PUTs only when the built file's facts or offsets differ
  from the server's copy (`seriesFileCarriesServerRequest`): a placeholder's
  measurement, a download's recorded hash, a backup's drain or a delete's
  maintenance never cost a PUT there. bunko retires `<Series>/series.json`
  itself when the folder loses its last `.cbz`; the reader's cleanup never
  DELETEs it there (an emptied folder, a series rename) and only drops its
  cached index.
