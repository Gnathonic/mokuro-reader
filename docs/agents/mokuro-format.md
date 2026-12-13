# Mokuro file format

Part of the agent instructions for this repository: `CLAUDE.md` lists this file. Read it
in full before changing or reviewing code in this area.

### Mokuro File Format

Mokuro generates a `.mokuro` JSON file with this structure:

```typescript
{
  version: string,
  title: string,
  title_uuid: string,
  volume: string,
  volume_uuid: string,
  pages: Page[],  // Array of page data with OCR boxes
  chars: number   // Total character count
}
```

Each `Page` contains `blocks` (text boxes) with bounding boxes, font size, and OCR text lines.

The app writes `.mokuro` files in this upstream format plus two reader
extensions (`chars`, `spine_width`) and at most ONE provenance block (below).
Series-level data lives beside them in `series.json`.

#### Provenance blocks (`ocr_engine` / `edited`)

A `.mokuro` says where its text came from with a top-level block — never both
(bunko's `docs/design/sidecar-provenance.md` is the normative description):

- **`ocr_engine`** (GENERATED): written by a server (mokuro-bunko) that ran an
  engine — `id`, an integer `revision` (absent = 1; same id, higher revision =
  newer output that replaces the old), `created`, recipe details, and `seal`.
  The reader NEVER mints one. Every primary install (`processVolume` — local
  import, cloud download, deep link — and the image-only upgrade) stores the
  file's block verbatim in `VolumeMetadata.ocr_provenance` together with a
  seal v1 digest of THAT FILE's pages (taken before the import remaps any
  `img_path`); a reinstall from a file without one clears the list. What is
  recorded follows bunko's precedence (`provenanceOfFile`): a file with an
  `edited` object records THAT block (any `ocr_engine` left in it is
  ignored), else its `ocr_engine`, else nothing (legacy OCR); any other block
  (a stray `preserved` from a 0.8 pre-release bunko) is ignored. A primary
  the reader regenerates — a rename's new main, a backup, the sidecar
  backfill, an export, an archive's embedded copy, an edited volume's cloud
  main from its `original` snapshot — carries the block exactly when the pages
  written reproduce an entry's digest (`buildPrimaryMokuroMetadata` →
  `carriedProvenance`, `catalog/ocr-provenance.ts`; the newest matching entry
  wins), so the block survives reader renames (names are outside the seal)
  and drops off the moment a page is edited. A layer file never carries one.
- **`edited`** (EDITED): `by` (`"mokuro-reader"`), `at`, `base_sha256` and
  `base_seal` — on every `edit`-kind layer file (`buildLayerMokuroMetadata`)
  and on a primary written from the EDITED primary row itself (exports, Local
  Folder, archives, a rename's fallback when the snapshot is missing) when no
  block can be carried. A primary installed from an EDITED main (another
  device's export or fallback rename) carries THAT file's `edited` block
  verbatim the same way an `ocr_engine` is carried — dropping it would turn a
  person's text into LEGACY OCR a bunko upgrade replaces. `base_sha256` is the
  row's `mokuro_sha256`; `base_seal` is the seal of the sealed main the edits
  sit on (`editBaseSeal`: the `original` snapshot's pages for an edited
  primary, else the primary's — and only when that seal checks over those
  pages, never a stale one),
  computed for layer-sync pushes, Publish of the shared `curated` layer
  (`publishCuratedLayer`) and the Worker's layer sidecars (backup, rename,
  Worker exports); null from the main-thread layer exports
  (`buildLayerExportFile`, `loadVolumeLayerFiles`), on an edited primary's own
  `edited` block, and for an unsealed base.

**Seal v1** = `"v1:"` + hex sha256 of the RFC 8785 (JCS) text of
`{"ocr_engine": <block minus seal and content_sha256>, "pages": <pages>}` —
keys sorted by UTF-16 code units, numbers as `JSON.stringify` spells them, no
whitespace; a non-finite number means no seal (`canonicalJson`,
`contentDigest`). Title, volume, uuids, `chars`, `spine_width`, `version`,
`edited` and key order are outside it. The cross-language vectors live in
bunko's `interop/contract/seal/*.json`, and `src/lib/interop/seal-vectors.test.ts`
runs every one of them, plus an install → rename round trip (`processVolume`,
`saveVolume`, `generateVolumeSidecarsFromDb`) whose regenerated main seals
exactly when the installed file did. `runner-output` is also hand-copied into
`catalog/__fixtures__/seal-vector.ts` for the unit tests that run without a
Bunko checkout; the contract suite checks the copy is still Bunko's.
