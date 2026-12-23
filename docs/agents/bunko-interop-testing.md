# Bunko contract tests and the interop rig

Part of the agent instructions for this repository: `CLAUDE.md` lists this file. Read it
in full before changing or reviewing code in this area.

### Bunko contract (`src/lib/interop/`)

- The reader's tests parse mokuro-bunko's own answers (`interop/contract/bunko/*.json`), record the
  requests the reader sends (`reader/*.json`, which bunko replays), and run its seal and sidecar-name
  vectors. They read a bunko checkout: `BUNKO_REPO=<checkout>`, else a sibling `mokuro-webdav-library`
  found by looking around. A sibling counts only when it holds every file of `CONTRACT_BASELINE`
  (`contract.ts`, the newest contract files the tests read — add one there when a test starts reading
  a new fixture): one on an older branch is ignored with a warning and the tests run on the reader's
  snapshots, instead of failing ordinary unit tests on fixtures it never had. It may still be on
  another branch than the one you are pairing with, so name it. `BUNKO_REPO` is used as named, never
  skipped: one without `seed.json`, or lacking any `CONTRACT_BASELINE` file, throws once, listing
  what it lacks. `BUNKO_CONTRACT_REQUIRED=1` turns a missing checkout (or a missing vectors file) into
  a failure.
- `src/lib/interop/contract/` holds three of Bunko's files, copied byte for byte by
  `BUNKO_REPO=<checkout> node scripts/vendor-contract.mjs` (`--check` compares only):
  `fold-table.json` (the fold's tables, bundled into the app), `fold.json` and
  `sidecar-names.json` (vectors, run without a checkout too). Never edit them, never let
  Prettier near them. A change of the fold or of its Unicode version is a new rule number,
  made in both repositories.
- CI checks out bunko at `vars.BUNKO_REF` (default `0.8/remote-storage`) with
  `BUNKO_CONTRACT_REQUIRED=1`, so a reader branch whose tests read a newer contract fails CI until that
  bunko branch carries it: push bunko's contract FIRST, then the reader branch that reads it.
- `BUNKO_REPO=<checkout> READER_BLESS=1 npx vitest run src/lib/interop` rewrites the records, in that
  checkout only. A changed request lands in bunko FIRST (commit the records there, run its
  `contract_replay`), then in the reader.
- `fixtureFetch` answers a request from the fixtures it was given by method, path, query and
  `Depth`; when several match, the request's auth, then its body, narrow them, and any still tied
  throw "ambiguous fixtures" naming them — hand it only the fixtures the test means.
- Fixtures report `/login/api/me`'s `version` as the sentinel `"0.0.0"`, below 0.8.0: a gate derived
  from a recorded identity (history) is OFF there. A test that needs it on sets it itself.

### Interop rig driver (`src/lib/interop/rig-driver.ts`)

- mokuro-bunko's rig (`cargo xtask interop rig`, `interop/e2e/rig/`) builds this reader with
  `vite build --mode interop` and drives it through `globalThis.__mokuroInterop` (API v1: connect,
  sync, library, progress, rename/delete, edit/Publish/layer selection, provider/control/history
  status). `+layout.svelte` installs it only under `__MOKURO_TEST_HOOKS__`, and
  `scripts/check-no-test-hooks.mjs` bans its names from the production bundle.
- Every test-hook guard reads `__MOKURO_TEST_HOOKS__` (the `test` and `interop` modes) or
  `__MOKURO_INTEROP__` (`interop` only) — boolean `define`s (`vite.config.ts`) — where the guarded
  code is, never through an imported constant: Rolldown folds such a constant only after it splits
  chunks, so the hooks a guard called stay exported from a shared chunk, and a guarded `import()`
  keeps its chunk, in the production build.
- Each method calls the stores and functions the UI calls for that action (the cloud screen's
  connect, `syncProgress`, the volume editor's rename, the card's delete, the paged page turn —
  `reader/paged-progress.ts`, shared with `Reader.svelte` —, the editor persist path, the layer
  picker's Publish). Add product logic to the app and call it from here, never the reverse.
- `capabilities` names only what the branch really ships; a rig spec needing a missing one fails
  unless bunko's `interop/pending-reader-caps.txt` lists it. Add a name with the cluster that ships it.
- Before any page script the rig sets `globalThis.__mokuroInteropConfig` (v1: `bases`, `tokens`
  for google and onedrive, `gapiShim`); `cloud-test-hooks.ts` reads it once at init. An injected
  Google token replaces Google Identity Services in `token-manager.ts`, an injected OneDrive token
  MSAL (no client id needed).
- The injected Google client cannot mint: a silent re-auth for the token already held gets the
  same string back ONCE (a one-off 401 refreshes), and a second rejection before a sync worked
  with it is `access_denied` — token cleared, banner up — until the rig sets another token
  (`__mokuroCloudTestHooks.setCloudTestToken('google', …)`). So a revoked-token spec just revokes
  in cloudsim; a refresh spec that EXPIRES the token sets a newly minted one first, as GIS would
  hand out.
- The driver refuses what the UI refuses: `renameSeries` renames the catalog card's series uuid
  only (its first row's) and throws `Nothing to rename`; `setSpineOffset` skips a value the shelf
  already shows; `editFirstBlock` on `original` throws (`persistLayerPageEdit`).
- `open(volumeId)` downloads a volume that is not on the device first, through the card's
  Download (`downloadQueue.queueVolume`, waited out), and answers `{ id }` — the uuid the
  download installed it under. Within v1 the rig's dav and api suites also call
  `showSeries(series)` (the catalog card's click: the series page, so its volume cards mark
  themselves shown for the OCR queue poller) and `pendingOcr(volumeId)` (what the card shows of
  the server's queue, `describePendingOcr`).
- The shared suite (the reader and a cloud Bunko on one folder) also calls
  `importVolume({ path, base64 })` — the upload modal's `importFiles` of `<Series>/<Volume>.cbz`
  as a folder pick names it, an image-only archive's review answered keeping its names
  (`defaultNaming` in `folder` mode) — and `backupVolume(volumeId)`: the card's Backup, awaited
  to the end of its run (`backupQueueSettled`, `util/backup-queue.ts`: the upload, then the run's
  listing and its `series.json`/`catalog.json` writes), answering `{ cloudPath }` or the
  failure THIS run recorded (`uploadFailures` keeps a volume's failure until an upload of it
  succeeds, so one whose `at` did not move is an earlier run's).
- `settleSeriesWrites()` (the spine offset scenario) runs every queued `series.json` write now
  and waits out those in flight (`settleSeriesFileWrites`, `metadata/series-file-sync.ts`), so a
  spec counts the writes a sync caused without waiting out the 2 s debounce.
- An interop build reaches no host off the machine but the ones the config names: the rig
  refuses every other request and FAILS the spec that made it (only `apis.google.com/js/api.js`
  and `accounts.google.com/gsi/client`, which `google-scripts.ts` injects on demand, are
  answered, empty). So
  `src/lib/interop/hermetic.ts` (`__MOKURO_INTEROP__`, the interop mode only — Vitest keeps it off) skips
  the Noto Sans JP web font, and `src/hooks.server.ts` serves the shell without `app.html`'s
  other absolute addresses (the font host's preconnects, the jidoujisho icon). A new third-party
  fetch needs the same treatment, or the rig fails.
- Local rig runs pass `--reader-dir <this worktree>`; `interop/reader.ref` must name a pushed commit.
- CI (`.github/workflows/interop.yml`, job `rig`): PRs into `main`, `develop` and
  `feat/cloud-bunko`, nightly for `develop` and `feat/cloud-bunko`, and on demand, only where
  `rig-driver.ts` exists (else shown skipped). Bunko is the nightly pre-release `BUNKO_REF` maps
  to (`0.8/remote-storage` → `nightly-0.8`, `main` → `nightly`, checked out at its `bunko_sha`),
  built from source for any other branch. It runs Bunko's six legs as six jobs per target
  (`local` = dav,api; each of google/microsoft/mega/rclone = bridge,direct,shared; `cloud` on
  all; 60 min each — all 18 pairs in one job took 49 min locally), each one
  `cargo xtask interop rig <suites> --provider <p>` with `--reader-dir` on the PR's checkout,
  and uploads the results as `rig-<target>-<leg>` on every run.
