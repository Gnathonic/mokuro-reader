# Root sync files and what syncs where

Part of the agent instructions for this repository: `CLAUDE.md` lists this file. Read it
in full before changing or reviewing code in this area.

### Root `catalog.json`

The library's name/mapping/search data in one root file. It joins the same
root-config allowlist as `volume-data.json`/`profiles.json`
(`isRootConfigFile` in `syncable-file.ts`) — every provider lists, caches and
syncs it the same way — but for writes it is one of the two best-effort
compiled files, along with `series.json` (see Best-effort writes below).
A series of page folders alone is listed in it, but is never a reason to write it
(`series-json.md`).

### Root `goals.json`

This user's reading goals, the frozen snapshots of closed goal periods, and
per-volume reading deadlines (`src/lib/goals/goals-file.ts`, `GOALS_FILE_NAME`).

A ROOT CONFIG file, **not** a best-effort compiled one: best-effort exists for
files a bunko server compiles itself and rejects a scoped user's PUT of by
design, and no server compiles a user's personal goals. It is the user's own
state, like progress and profiles, so a failed write must surface. It is
therefore in `isRootConfigFile` and deliberately NOT in
`isBestEffortMetadataPath`.

Rules:

- **Keyed records with tombstones.** Every section is
  `Record<key, entry>` and every entry carries `lastUpdated`; targets, custom
  goals and deadlines also carry `deletedOn`. Arrays cannot merge per key, and
  a hard delete resurrects on the next sync with any device that still has the
  goal. Merge keys: `` `${goalType}:${periodKey}` `` for targets and snapshots,
  the goal uuid for custom goals, the volume uuid for deadlines.
- **Merge** is `mergeGoalSection`: newest `max(lastUpdated, deletedOn)` wins, a
  tie prefers the live record over a tombstone. Parse-time
  `FUTURE_TOLERANCE_MS` clamping, plus FORFEIT-ON-BOGUS detected on the RAW
  pre-clamp stamps (`detectBogusGoalKeys`) and unioned across every readable
  duplicate copy. The upload comparison is against the RAW cloud sections,
  never the parsed ones — a clamped value compares equal to the poison once
  parsed, so the file would never heal.
- **Snapshots merge by UNION, not newest-wins** (`mergeSnapshotEntries`):
  completions unioned with the earlier claim kept, `partialProgress` per volume
  by `Math.max`, `closedAt` the earlier. Newest-wins loses a real case — a
  laptop last synced in November finalizes `year:2026` from the 8 completions
  it knows on Jan 2, and the phone's honest 20 is erased permanently, because
  nothing ever rewrites a snapshot. Union makes convergence order-independent.
  Snapshots have no tombstone: an archived period must not be erasable by a
  device that merely never saw it.
- **Not per-device state.** `activeSelection` (which goal card is on screen)
  and the five `miscSettings` progress keys stay in localStorage. Syncing the
  selection would mean opening Manage Goals on the phone switches the card on
  the laptop, and every tap would dirty the file.
- **No file until there is a goal.** The default 52-volume year target is
  minted when the user opens the tracker, not at module evaluation — otherwise
  every user in the world gets a `goals.json` they never asked for on their
  first sync.
- **mokuro-bunko** must list `goals.json` in `PathMapper.PER_USER_FILES`.
  Anything else under `/mokuro-reader/` resolves into the SHARED library, so a
  goals file left off that set is one file for every account, each overwriting
  the others, and rejected outright for any account without library write
  permission.

### What syncs where

| Data                                                               | File                                      | Merge key                              |
| ------------------------------------------------------------------ | ----------------------------------------- | -------------------------------------- |
| Read progress, per-volume settings                                 | `volume-data.json` (volume uuid keys)     | `lastProgressUpdate` per volume        |
| Series reading state (`read_count`, re-read mute, tracking)        | `volume-data.json` → `series` section     | `lastUpdated` per `series_key`         |
| Settings profiles                                                  | `profiles.json`                           | `lastUpdated` per profile              |
| Series facts (link, titles, synonyms, tag, unit)                   | `<Series>/series.json` (+ `catalog.json`) | `updated_at` = the facts stamp         |
| Shelf alignment (`spine_offset`, per-volume `offset`)              | `<Series>/series.json` (index fields)     | local wins, else the published value   |
| Primary OCR identity (`mokuro_sha256`)                             | `<Series>/series.json` (index field)      | rides with its file's `mokuro_*` stamp |
| Volume finish (`completed`, `completedAt`)                         | `volume-data.json` (volume uuid keys)     | the newest page's, or rescued (below)  |
| Pages at the finish (`finishedPages`, page folders without text)   | `volume-data.json` (volume uuid keys)     | goes with its finish                   |
| Position before Mark as read / unread (`beforeMark`)               | `volume-data.json` (volume uuid keys)     | rides the whole-entry volume merge     |
| Reading goals, custom goals, closed-period snapshots               | `goals.json`                              | `lastUpdated` per key; snapshots union |
| Per-volume reading deadlines                                       | `goals.json` → `volumeDeadlines`          | `lastUpdated` per volume uuid          |
| Idle cutoff (automatic / manual override, `k`), long-pause default | `volume-data.json` → `tracking` section   | `lastUpdated` per key                  |
| Pre-history reading snapshot (`legacyStats`)                       | `volume-data.json` (volume uuid keys)     | later `before` wins                    |
| Device names, class corrections, merges                            | `volume-data.json` → `tracking.devices`   | `lastUpdated` per device id            |
| Newest reading position (30 days)                                  | `positions.json`                          | newest `t` per volume                  |

`positions.json` (`src/lib/positions/`) is the newest position per volume at a
FIXED path, so a device that was just picked up can learn where the user
stopped without the full listing: it is checked when the reader opens (≤ 1 s),
rides every sync right after the volume data, and is pushed 3 s after page
turns settle (at once when the tab is hidden); the push's own receipt seeds the
root-file memo (below), so neither the next push nor the next sync downloads it
back. Before the first listing has loaded (a cold start) the QUICK tier
(`util/sync/quick-sync.ts`) runs beside that listing: `fetchAllCloudVolumes` starts it, and it reads by known path
with no listing — `volume-data.json` merged (`quickMergeVolumeData`),
`positions.json` adopted (`probePositions`; the open/focus checks use the
probe too while the listing runs), and other devices' history imported from a
listing of `history/` alone (`SyncProvider.listFolder` + `importHistory`).
Providers do this through `readRootFileCopies` and `listFolder` (all five;
Drive walks reader → `history` → device folders, one `files.list` per level,
never the account-wide listing). The quick tier is READ-ONLY: every write
waits for the full sync, which begins with a listing where there is none yet
(`runProviderSync`) and fails without one: a volume can be read, and its page
turns synced, before the library is listed, and a file another device wrote
would look like none then and be written over. A failed refresh of Drive's
listing (`refreshFromChanges` → `'failed'`) also ends the sync when a root file
is missing from the last one. Each half merges newest-wins or
unions by id, so the full sync redoing it changes nothing. Opening a page never stamps a
position, and an adopted position keeps the other device's stamp. Not
authoritative: history and `volume-data.json` still carry every position.
mokuro-bunko gets it only when it lists it in `per_user_files`
(`ProviderStatus.positionsSync`; no version floor, unlike `historySync`) — a
bunko server through its identity, a cloud-direct folder through the lease
holder's marker (`withCloudBunkoStatus`); before that the path is a shared
library file, and the client neither reads nor writes it. Sync merges every listed copy (newest `t` per volume), so it is
in `MERGED_ACROSS_COPIES` (`syncable-file.ts`) with `volume-data.json` and
`goals.json`: the folder dedup moves a duplicate copy in beside the other
instead of trashing it.

**Root-file reads are conditional** (`util/sync/root-file-memo.ts`). Every
read of `volume-data.json`, `profiles.json`, `goals.json` and `positions.json`
in the full sync and the position push (`unified-sync-service.ts`,
`positions-sync.ts`, each duplicate copy on its own) goes through
`readRootFile`: an IN-MEMORY memo per provider type + account scope + file id
holds the bytes of the last copy this device read or wrote under the server
stamp they had, and `SyncProvider.statFile` (the stamp of ONE known file, no
body; `null` = gone → NOT_FOUND) decides whether to download. Only a change
TOKEN (`FileStamp.revision`) may say "unchanged" — Drive `version`, OneDrive
`cTag` else `eTag`, WebDAV `getetag` (PROPFIND Depth 0), the MEGA node id
(in-memory, no request) — never size + mtime: WebDAV's one-second
`getlastmodified` would merge two same-size writes within a second as one. A
provider with no token (Local Folder, a WebDAV server without `getetag`) is
read by plain download for the session after its first tokenless stat. The
stamp is sampled BEFORE the body, so a racing write costs a re-download, never
a stale hit. Uploads seed it from their RECEIPT (`UploadFileResult.revision`,
via `noteRootFileUpload` in `unifiedCloudManager.uploadFile` and the sync's
writers): this device's own write is never downloaded back; a receipt with no
token, or whose size disagrees with the bytes sent, drops that file's memo
(a WebDAV PUT whose `ETag` header was not readable records NO revision — never
a stat after the PUT: another device's write landing in between would bind our
bytes to its revision). Bounded (16 entries), cleared on logout, provider switch and cache
clear. Never a custom `If-None-Match`: plain servers' CORS allow-lists refuse
unknown request headers, and a refused preflight looks like a network
failure. Transport only — what a caller reads is byte-identical and no merge
rule moves. WebDAV also memoizes `ensureMokuroFolder` per connection for
uploads only (every listing asks the server again, so a reader folder deleted
there is made again), and a download whose size the stat already gave skips
its HEAD probe. `positions-cloud.ts`'s memo is cleared on the same occasions
and on every connect (`cacheManager.setActiveProvider`): Local Folder's
account scope is a folder basename, which two folders can share.

**A finish outlives a device that never heard of it** (#304, `mergeFinish` in
`util/sync/volume-record-merge.ts`). A volume's finish goes with the newest page
position, with one exception. `finishClearedAt` on an unfinished record says up
to when finishes were taken back, or may have been by an older client; when such
a record wins, it takes over a later finish from the losing one. Mark as unread,
restart series, the volume editor, paging back from the end and a re-read set
the field to now; a page folder that has grown, to the date of the finish it takes
back (`streaming.md`); any other write of an unfinished record adds it
(`clearedAtOf`), and reading to the end drops it. A forget needs none: nothing up
to `forgotAt` is taken over.

- A winner WITHOUT the field keeps its word, finished or not: it is an older
  client's record, or a finish of the device's own.
- On a finished record the field means that the finish is borrowed: a merge took
  it over, or it was kept where older clients drop it (a Jump, or a page adopted
  in the open reader, before the end). It goes again when a copy arrives that
  took finishes back since; an unfinished copy without the field counts as one.
- `finishGuessedAt` marks a volume finished by a position alone: another device
  was at its end at that time. `completedAt` is that time too. The guess goes
  with the page and is never taken over by a record on another page. The merge
  sets it aside (`withoutGuess`), merges what the copies say otherwise, and lays
  it on top: an earlier finish gives its date and is borrowed, and where that one
  is taken back the guess remains, on its own date. A finish no older than the
  guess replaces it. `finishClearedAt` beside a guess counts only up to just
  before it. On one page the later of two guesses stands, and it goes where the
  other copy took finishes back since. Only a finished record with
  `finishClearedAt` holds the field.
- In the FILE a guess stands as 1.12.4 writes one, `completedAt` and
  `finishClearedAt` both at its time, and the two real dates go in `besideGuess`
  (`guessFromFile`, `toJSON`). Never write it in another form: 1.12.4 reads any other
  finished record with `finishClearedAt` as a borrowed finish, and takes the volume's
  finish back with it. That version drops `besideGuess`; its copy says nothing beside
  the guess, and the next merge with a copy that knows more puts the date back.
  `mergeVolumePair` leaves `besideGuess` out of a tie, so both versions pick one record.
  Known limits: beside 1.12.4, three devices with a forget, a finish and a "Jump" can
  end unfinished (1 in about 460,000 random histories); and a date corrected in the
  volume editor can lose to the first one if another device turned a page and syncs first.
- A tie (one page, one stamp) picks its record without the field, since an older
  client does not see it and must pick the same one. `beforeMark` is left out for
  the same reason and decides only between copies that are the same without it;
  so must any field added later. Its finish has an order of
  its own where both copies carry the field (`lastWord`): the last thing that
  happened, a finish or its taking back. It must stay ONE order for every pair:
  a rule per pair let three devices overwrite each other until the next page turn.
- The fields of a finish are listed in `FINISH_FIELDS`: a field that belongs to
  it goes there, and is carried over or dropped with it.
- `finishedPages` does not count in a tie either, for the same reason. Of one finish
  in two copies the lower count holds, and a copy without one says that it was of
  the whole volume (`streaming.md`). Beside a guess the count is that of the earlier
  finish. Where both have one and that of the finish is lower, it was of a part and the
  guess stands alone. Never drop a finish beside a guess without a count: it may be of the
  same pages, and the guess goes with the page.
- Adopting a position never drops a dated finish. A closed volume with a finish of the
  device's own, or a guess, does not adopt one (`adoptPosition`): under that page and
  stamp the finish would tie with the other device's record and win, also over an
  un-read or a re-read, and its old date over a new one. That record brings page and finish with a full sync; while its upload is
  deferred (below) the card keeps the old page. Opened, the volume adopts as ever, and
  so does a closed one whose finish was of a part (`finishedPages`): that finish is
  borrowed from then on, and wins no such tie.
  Jump and a page turn take a finish back within `FINISH_SETTLE_MS` of it, a borrowed
  or guessed one only from the volume's end.
- Older clients carry no field, so beside one an un-read can still be undone:
  their copy of a taken-over finish wins a tie with the record that dropped it,
  and they cannot say that they un-read a volume once a newer record replaced
  theirs. Rarely, one older client and two others on the same page swap copies
  at every sync until the next page turn.
- A volume finished again under its old date (Mark as read after paging back)
  loses that finish to a device that knows only the paging back.
- The finish goes, too, where the volume was finished on a device that was offline and
  another one, not knowing that, looked at the last page (or, on 1.12.3, turned any
  page) since. And where a device that knows the last page only by position opens the
  volume before its full sync: the date moves to that moment, and paging back takes
  the finish along.
- And where another device pressed "Restart series" without knowing of it: the restart
  takes back every finish up to then, and its entry in `archivedReads` stays unfinished,
  so goals and statistics lack that finish. The page turns are kept. Do not rescue it in
  the merge (tried twice): after a restart the record no longer shows what was un-read
  before it, so an old copy of an un-read finish looks the same. Telling them apart needs
  a new synced field and an archive entry that is no pass, which the forget horizon, the
  conversion to history events and goal counting all misread.
- A page turned offline in a volume that was un-read elsewhere brings the finish back.

**Mid-session page turns do not upload `volume-data.json`**
(`util/sync/volume-data-deferral.ts`, pure; inputs gathered by
`deferVolumeDataUpload` in `unified-sync-service.ts`). While a reading session
is active — reader open on a volume (`positions/reader-open.ts`) AND the
document visible, read at decision time after the sync's downloads
(`util/sync/reading-session.ts`) — a sync whose merged file differs from the
cloud survivor copy ONLY in `progress`/`chars`/`lastProgressUpdate` (or the
`finishClearedAt` a turn adds to a record that had none) of records that exist
on both sides with `progress > 0` (same series and tracking sections) skips the upload, provided it is covered: `historySyncAllowed`, not
read-only, `positionsWriteAllowed`, `legacyCarriedBy` the provider, and every
moved volume is on its way through `positions.json` (a changed-mark EQUAL to
the record's stamp — the push sends only those, and a look-up restore leaves a
mark above it — or a known cloud entry with `t >=` it, `positions-cloud.ts`).
Anything else — a first read, a reset, a `completed` flip (positions entries
carry no flag, and an adopting device keeps its own for a closed volume), a new
or removed record, any other field — uploads as before. The session's END
uploads: `ReaderView` calls `noteReaderClosed` BEFORE `activityTracker.flush()`,
a hidden tab is already `hidden` when the flush runs, and a deferral sets
`noteVolumeDataDeferred` so that flush syncs even with no turn since. The flush
CONSUMES the flag when it starts that sync (`takeVolumeDataDeferred`) — offline
or read-only, the upload never lands, and every later hide would otherwise run
a full sync — and a provider disconnect or switch clears it. Every
sync outside a session uploads normally. `noteUploaded` escape reports run
only where the upload runs. `e2e/sync-bandwidth.spec.ts` holds the budgets
(no root-file body re-downloaded, no mid-session `volume-data.json` PUT, an
idle sync ≤ 4 stat requests and no bytes up) and `e2e/sync-session-deferral.spec.ts` the
two-device behaviour.

**Look-up visits claim nothing** (`reading-history/visits.ts`, live side
`positions/visit.ts`). A visit is one device's run of page views of one volume,
split on a gap over 10 min; it is a look-up when it has ≥ 2 views, ends on its
first view's pages, and read at most 2 other pages (≥ 3 s each, not skip-fast).
On coming home the record is put back as it was when the reader opened — its
own stamp when nothing of the visit was uploaded, else 1 ms above the newest
upload (`positions/escapes.ts`, reported before each PUT starts) — unless the
page on screen would move, or another device's position landed during the
visit (even while the reader was closed between two opens of it). After a
restore a newer position elsewhere is an offer, never a silent move. A
completion is held only while the visit could still be a look-up, and a
restore drops it, but keeps a finish or an un-read that a sync merged in during
the visit. It takes finishes back (`finishClearedAt`) only up to the newest of the
visit's own that was uploaded, so another device's from before that one goes too.
Offers, characters read and speed samples ignore look-up
views. "Last read" (smart sort, progress tracker) comes from history
(`reading-history/last-read.ts`): the newest reading view, else a
`lastProgressUpdate` from before the volume's first event (reading history
never saw), else 0 — a re-stamp never moves a series. Another device's reading
that arrived ahead of its events counts too (`reading-history/remote-reads.ts`):
a position adopted from `positions.json` (with its device), or — where history
does not sync — a record `volume-data.json`'s merge moved to a newer stamp
(device unknown). It counts until that device's own page events reach the
stamp; then history judges it, look-ups and all.

Read progress, the series section, settings profiles and goals all sync
automatically on every `syncProvider` call — there is no per-file opt-in and no
separate "Sync profiles" button; `profiles.json` and `goals.json` ride along
unconditionally, the same way `volume-data.json` always has (whose UPLOAD alone
may wait for the reading session's end, above). Goals sync AFTER
volume data, because a closed period's snapshot is permanent and must be built
from the progress that sync just merged.

The built-in profiles (`Mobile`, `Desktop`) a new device starts with are
stamped at the epoch (`UNTOUCHED_STAMP`, `settings.ts`), never with the time of
the visit: untouched defaults must lose to every real edit in the merge. Any
new built-in or automatic write to a profile follows the same rule. When both
sides are at the epoch the cloud's copy stands, so two builds with different
defaults don't overwrite each other on every sync. An imported
profiles file is an edit made at the import (`planProfileImport`), whatever
stamps it carries.

`series-metadata.json` was retired on 2026-08-23 before it ever shipped. A stale
copy in an existing cloud folder is inert junk — never listed, never read.

Clock-skew hazard: a cloud stamp more than 5 minutes into the future
(`FUTURE_TOLERANCE_MS`) is bogus — a fast-clock device's edit, or corruption.
The series section and `profiles.json` merges clamp such a cloud stamp to
`now` on read, but clamping alone can let the clamped value tie-or-beat a
genuine pending local edit on the first sync after the poisoning. Both merges
add FORFEIT-ON-BOGUS on top: detected on the _raw_, pre-clamp stamp, a bogus
cloud entry never outranks an existing local entry for that key — the clamped
value is only adopted when local has no entry at all. See
`detectBogusSeriesKeys`/`mergeSeriesSections` (`series-data.ts`) and
`isBogusCloudProfile`/`clampCloudProfileStamps` (`unified-sync-service.ts`).
`goals.json` gets the same clamp and FORFEIT-ON-BOGUS treatment, on every
section that has a tombstone. `completedAt` is guarded differently — read-side,
in the goals module, where a stamp beyond `FUTURE_TOLERANCE_MS` is treated as
absent. It is not a merge key but it IS a goal-period key, so a fast clock
would otherwise park a volume in a future period permanently, on every device;
a merge-side clamp would re-clamp to a fresher `now` per device per sync and
ping-pong the file forever.

Known and out of scope (pre-existing): only the `series` section of
`volume-data.json` got the clamp and FORFEIT-ON-BOGUS. The volume half still
merges on the raw, unclamped stamps (`lastProgressUpdate`/`addedOn`/`deletedOn`),
so a fast-clock device can still out-rank a local progress edit there.

```json
{
  "version": 1,
  "updated_at": "2026-08-23T00:00:00.000Z",
  "series": [
    {
      "series_title": "Dr Stone (HD Scan)",
      "titles": { "native": "Dr.STONE", "romaji": "Dr. STONE", "english": "Dr. STONE" },
      "synonyms": [],
      "tag": "HD Scan",
      "unit": "volumes",
      "external_ids": { "anilist": 98416 },
      "updated_at": "2026-08-18T19:36:24.324Z"
    }
  ]
}
```

Rules:

- **Names only.** Each entry is the FACTS subset of that series' `series.json` —
  same keys, same meaning, same facts stamp. No counts, no covers, no volume
  lists: those live in `series.json` and arrive when the series is opened. A
  series with no facts still gets an entry carrying just `series_title` and
  `FACTLESS_UPDATED_AT`, so the cached table stays complete for the
  size/mtime staleness check.
- **Load schedule.** Catalog open / provider connect → fetch `catalog.json` when
  its size/mtime changed (`catalog-index-sync.ts`), cache the entries in
  `catalog_index`, apply each entry's facts through `upsertFromSeriesFile` (so
  the factless rules apply unchanged). Series open → refresh that ONE
  `series.json` and materialize its volumes (`series-open.ts`).
- **Search enrichment, not cards.** `catalog.json` never mints a catalog card —
  a stale file would otherwise produce dead-end "Open to load volumes" cards
  for folders that no longer exist. Its facts merge into `series_metadata`
  the same way regardless: a series that already has rows or a cloud listing
  becomes searchable by every synonym/alt title/tag the file carries (same
  `seriesSearchTerms` as any other series), while a catalog-only entry with
  nothing local at all gets a `series_metadata` record but no card until it
  becomes real.
- **Materialization.** Series open promotes each index entry into a real
  `volumes` row in the metadata-only state (real uuid, counts, `mokuro_version`,
  `spine_width`), so progress attaches and stats count before anything is
  downloaded. It never overwrites an installed row, never gives a volume title a
  second row, and only ever FILLS gaps on an existing metadata-only row — the
  index stays unauthoritative (local wins). Covers come from the existing
  per-volume sidecars (`cover-install.ts`), never from the metadata files.
- **Produced by the client** for plain storage backends (Drive/MEGA/WebDAV/
  OneDrive/Local Folder): debounced globally after a fact edit and once per
  backup run, union-by-key with the cloud copy (newest facts stamp wins), pruned
  against the listing, never written from a stale listing. Never produced when
  the provider reports `serverCompilesMetadata` (mokuro-bunko compiles both files
  itself and is their sole producer).
- **Best-effort writes.** A failed `series.json` or `catalog.json` write logs at
  debug and changes nothing else: no read-only fallback, no cleared credentials,
  no snackbar (`isBestEffortMetadataPath`). A server that rejects metadata writes
  while serving reads is a first-class configuration.
- **Hole patching.** Synced progress referencing a series with no local rows and
  no cached index pulls that series' `series.json` and materializes it
  (`hole-patch.ts`), so stats views never dangle.
