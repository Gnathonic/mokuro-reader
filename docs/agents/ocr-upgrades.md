# OCR upgrades

Part of the agent instructions for this repository: `CLAUDE.md` lists this file. Read it
in full before changing or reviewing code in this area.

### OCR upgrades

When the cloud's `.mokuro` for an INSTALLED volume changes, the reader
re-fetches it and swaps the new OCR in — automatically, in the background
(`src/lib/catalog/ocr-upgrade-pass.ts`, writes in `cloud-ocr-upgrade.ts`).

- **The local record.** `VolumeMetadata.mokuro_sha256` is the hash of the
  `.mokuro` bytes the installed primary came from — its BASE revision.
  `processVolume` hashes whatever bytes it parses, so every install path sets
  it (local import, cloud download, deep link); the OCR upgrade and the
  image-only upgrade set it from the file they applied; this device's own
  uploads of the primary sidecar set it to the hash of exactly the bytes sent
  (backup — worker and main-thread —, the sidecar backfill, a rename's
  regenerated sidecar; `mokuro-upload-record.ts`).
  `mokuro_sha256_cloud` records where that file is KNOWN to be stored (a
  listed sidecar a download installed from, or an upload) — the certainty
  `buildSeriesFile` needs to publish the hash. A download takes the listed
  sidecar over a copy embedded in the archive, and `<Volume>.mokuro` over
  `<Volume>.mokuro.gz`; an archive-embedded primary records its own hash but
  vouches for no cloud file. A hand edit KEEPS the hash (the primary is still
  that revision plus local edits — `ocr_edited_at` says so); promoting the
  `updated-ocr` layer adopts its `source_sha256` (attestation cleared);
  promoting any other layer leaves it. A reinstall's `put` replaces it.
  Unindexed fields: no Dexie version.
- **Provenance learned.** `VolumeMetadata.ocr_provenance` (newest first, ≤ 4,
  deduplicated by digest — `addProvenance`) is set by every primary install and
  by the image-only upgrade, and the hash-driven pass APPENDS the downloaded
  file's block (`ocr_engine`, or `edited`) on `upgraded`, `recorded` (another device's rename: same
  pages, new bytes) and `layered` (so promoting `updated-ocr` later still
  finds its block). Nothing is learned on `kept`, `mismatch` or `skipped`. See
  "Provenance blocks".
- **When.** After a listing refreshed `series.json` copies (`series-index-sync.ts`,
  for the refreshed series) and on series open (`series-open.ts`, that
  series). Single-flight (a request mid-run merges into ONE follow-up),
  ≤ 4 downloads at once, failures logged at debug and retried by the next
  pass (a DOWNLOAD failure; downloaded bytes that cannot be decoded or parsed —
  `parseMokuroFile` throws on bad JSON or a missing required field — are
  remembered as unusable for that entry hash, `ocr-upgrade:verdicts`; bytes
  whose size disagrees with the listing's are never judged — a stale HTTP
  cache entry, retried next pass), ONE summary notice per run ("Updated OCR for 3 volumes"), and no work
  at all — not even a row read beyond the index — when no entry carries a hash.
- **Decision per installed volume** (`isVolumeInstalled`; metadata-only rows
  and placeholders are never touched). A row takes OCR only from the folder its
  backups go to (`resolveCloudFolderTitle`): a store can list two folders of one
  fold (`STRASSE` and `Straße`), each with its own `series.json` and `Vol 1`.
  The index entry is matched by
  `volume_uuid`, else folded `volume_title` (a server re-OCR can mint a new
  uuid); the LOCAL uuid is always kept. Entry hash equal → nothing. Different,
  or ABSENT locally (a one-time baseline for volumes installed before hashes)
  → download the primary sidecar (never a layer file), hash it, parse it
  (`decodeMokuroSidecar` + `parseMokuroFile`), then `applyCloudPrimaryOcr`:
  another page count, or ANY page whose image size (`img_width`/`img_height`)
  differs from the local primary's own (`firstImageSizeMismatch`; pages whose
  size either side does not know are not compared) → skipped (OCR made for
  other images: its boxes would land in the wrong places) and remembered until
  the cloud hash changes; the same pages under other bytes (`sameOcrPages`:
  dimensions + blocks, not `img_path`) → only the hash is recorded; unedited →
  the primary is replaced wholesale on the volume's OWN image names
  (`fitPagesToVolume`), with `mokuro_version`, `character_count`,
  `page_char_counts` and the hash.
- **Provenance of an unedited primary.** Does not matter: it is replaced
  outright, whether it is attested as THIS cloud's file or came from anywhere
  else (a local re-import, an archive's EMBEDDED `.mokuro`, a legacy row with
  no hash, another provider's attestation). Nothing of it is kept — so OCR
  the user re-ran and imported locally is reverted to the cloud's file by the
  next listing unless it was backed up first (owner, 2026-11-02: no keepsake
  copies). v1.10.0 kept such a primary as a device-local "Previous OCR" layer
  (`previous-ocr`, `previous-ocr-<n>`); the first start after the update
  deletes the ones nobody claimed, both rows, chosen from metadata alone
  (`deleteRetiredPreviousOcrLayers`, `layer-store.ts`, run once per browser by
  `retirePreviousOcrLayers`). Claimed — edited, renamed, or the layer a volume
  displays (`ocrLayer`; picking or renaming moves no stamp) — they stay as
  ordinary layers.
- **A replacement drops the snapshots it made stale.** An unedited row can
  still hold an `original` layer (the pre-edit snapshot of the OLD OCR, from
  layer-sync or a reinstall) and an untouched `updated-ocr`; after the swap,
  Revert would restore the pre-upgrade OCR and promoting the `updated-ocr`
  would adopt an old hash. Both are deleted with the replacement (the
  `original`'s cloud copy tombstoned via `notePendingLayerDelete`, so no
  listing pulls it back); an `updated-ocr` the user edited stays. Exception:
  an `original` pulled from the SAME provider and untouched since is kept,
  cloud copy and all — on plain storage the primary only changes when another
  device edits it, and that device published this file as the edit's base.
- **Edited volumes keep their edits.** With `ocr_edited_at` set, a file equal
  to the pre-edit `original` layer only records the hash; otherwise it is
  filed as the `updated-ocr` layer (named by its maker, kind `ocr`) carrying
  `source_sha256` and `source_at` (= `updated_at` while untouched, compared
  like `passive_at`). While untouched that row is a mirror of the cloud's own
  primary: never pushed as a layer file (`layerNeedsPush`, the backup's layer
  sidecars) and REPLACED in place by a newer server OCR. Once the user edits
  it, it is theirs: left alone. `updated_ocr_sha256` on the row remembers the
  file filed (or refused) so the next pass needs no download — even after the
  user deleted the layer.
- **A volume open in the reader** (or its text view) is deferred, never
  swapped under the user: `currentVolumeData` re-reads pages whenever the row
  changes, which would move text and an edit session mid-page. Its series is
  retried by the next pass.
- **Read stats.** Progress is keyed by uuid and page and stays put. An upgrade
  recounts `page_char_counts`, so characters read of a partially read volume
  are re-derived against the new per-page counts wherever they come from
  `page_char_counts` (series/catalog views at once); the synced
  `VolumeData.chars` follows at the next page turn.
- **No HTTP cache in the way.** WebDAV data downloads (`webdav-core.ts`,
  main thread and workers alike) send `cache: 'no-cache'`: bunko serves
  sidecars with Last-Modified and no Cache-Control, so the default mode gave
  an old sidecar heuristic freshness and the browser kept returning the OLD
  bytes after a server re-OCR.
- **A short 503 is waited out.** Every WebDAV request (`webdav-retry-after.ts`,
  main thread and workers alike) re-sends a 503 whose `Retry-After` is at most
  30 s, at most twice — a server shedding load answers so and applied nothing.
- **mokuro-bunko** computes `mokuro_sha256` itself when it compiles
  `series.json` (it must hash the primary's JSON after gunzip, emit it after
  `mokuro_modified`, and move it whenever the sidecar changes). Old servers
  and plain storage that never published a hash simply get no upgrades.
