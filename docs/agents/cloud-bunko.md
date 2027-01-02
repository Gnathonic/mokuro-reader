# Cloud-direct mokuro-bunko

Part of the agent instructions for this repository: `CLAUDE.md` lists this file. Read it
in full before changing or reviewing code in this area.

### Cloud-direct mokuro-bunko (marker + queue file)

A Bunko that manages a library on Drive / OneDrive / MEGA / plain WebDAV
writes two control files at the library root, read by name through
`SyncProvider.readControlFile` (every same-name node; never listed —
`isBunkoControlFile` stays out of `isSyncableFile`):

- `.mokuro-bunko.json`, the marker/lease (`catalog/cloud-bunko-marker.ts`):
  per node, `changedAt` = when this device first saw its current version;
  fresh iff `state == active`, `compiles` lists the file and
  `now − changedAt < 2 × ttl_s` (cold start: `|now − heartbeat_at| < ttl_s + 5
min`); `released` at once; rank epoch desc, claimed_at asc, instance_id asc.
  Every provider's `getStatus()` folds it in (`withCloudBunkoStatus`):
  `serverCompilesMetadata = reported || anyMarkerFresh`, and the provider
  manager republishes on every verdict change and at expiry.
  Marker v2 (bunko 0.8) adds `per_user_files`, `curated` and `dedup` beside
  `bunko_version`, all optional (absent = '' / [] / false; a list with a
  non-string entry reads as []). They reach `cloudBunko.holder` from the
  top-ranked FRESH marker only; records stored before v2 load with those
  defaults. The fold also sets the per-user gates from the holder:
  `historySync` = `bunko_version` core ≥ 0.8.0 AND `per_user_files` has
  `history/` (`bunkoSupportsHistory`), `positionsSync` = `per_user_files` has
  `positions.json`. A gate the provider set itself (a bunko server's `/me`)
  wins; with no fresh holder both stay undefined, so the folder is judged as
  plain storage. A holder's `curated` makes `curatedPublish` `all` (the cloud
  folder's owner may publish the shared layer) — unless the provider reported
  its own, which wins the same way.
  `cloudBunkoMergesDuplicates(scope)` is the holder's `dedup`, and gates the
  reader's own folder dedup (see Duplicate folders). Read the marker through
  `refreshCloudBunkoMarker`:
  one If-None-Match etag per scope, shared by every caller, and one read in
  flight per scope that concurrent callers await. The etag moves only after
  its nodes are recorded (else a second caller is answered not-modified
  against records that are not there yet); a clear voids a read in flight.
  A read never forgets a live Bunko on the strength of one poll (else
  `serverCompilesMetadata` drops for an interval and the reader produces
  catalog/series files and dedups under it): nodes present but none a
  marker (a half-written rewrite) count as not-modified, an unreadable node
  beside readable ones keeps its last record, and a read with NO node keeps
  the still-fresh records UNSTAMPED, so they go stale at 2 × ttl — the scope
  is forgotten only once nothing kept is fresh.
- Queue file v2 (bunko `docs/design/queue-file-v2.md`): NO root queue file is
  read from a cloud library. The marker's `series_queue` block carries the
  hold, held rows and the ETA work clock; `MarkerPoller`
  (`server-ocr-queue.ts`) reads the marker every max(floor, ttl/3) while the
  tab is visible (MEGA also on root control-file events). Each series folder
  holds `.mokuro-series-queue.json` (`series-queue.ts`: parser, clock, trust,
  slice), read ONLY by the open series page's loop (`series-queue-loop.ts`,
  hooked from `SeriesView`): a stored copy counts only when its
  `instance_id` names a fresh holder with `series_queue`, the highest `rev`
  wins, a lower `rev` and torn JSON keep the last good copy. Over a bunko
  server the virtual file carries `live` and is trusted as is; a 404 for a
  series the listing holds an archive of (page folders alone have no queue
  file) marks that server v1 for the session and hands it
  to its root-file `QueuePoller`. Cards read `seriesQueueStore` (one slice per
  series, set only when what they show changed) before the v1 statuses
  (`pendingStatusFor`). Completions (a job gone, a newer `done` entry) run
  the SCOPED pull (`SeriesPulls` in `server-ocr-queue.ts`), on a cloud
  library and on the connected bunko server alike: per series, debounced
  10 s, ≥ 60 s apart, one in flight, retried at +60/+120/+240 s while
  neither `series.json` nor a finished volume's sidecar moved.
  `unifiedCloudManager.refreshSeriesFolder(S)` lists ONLY S (Drive: the
  change feed when `changeFeedUsable()`, else `listSeriesFolder`; others
  `listSeriesFolder`) and swaps only the cached entries under `S/`
  (`CloudCache.replaceFolderEntries`, which replays writes made meanwhile,
  `CoalescedCacheStore.beginPartialListing`), then
  `refreshSeriesIndexForSeries(S)`; then the upgrade pass and
  `pullLayersForVolume` per finished local row. NEVER `refreshSeriesIndexes`
  with a partial map (it deletes other series' indexes) and never a
  whole-account `fetchAllCloudVolumes`. The manifest pull
  (`pullCompletedVolume`) is kept only for deep links and v1 servers.
- Watches (uploads to a library a Bunko runs, deep-link imports; 24 h) are
  read off their page by `WatchSchedule` (`series-queue-watch.ts`): first at
  creation + 2 W, then at the soonest watched ETA + W (≥ W, ≤ 15 min), at
  most 20 series in rotation, paused while hidden. An upload watch reads
  through the connected library (`lookSeriesQueue`: the page loop's memo,
  trust and completions) and waits while that library is not connected or
  the page is open; a deep link's reads `<dav root>/<S>/.mokuro-series-queue.json`
  through the link's origin, anonymously under the link's redirect rule
  (`fetchForPull`), and its 404 hands the server to its v1 poller. Done or
  vanished ends the watch (a link's through its manifest); never listed
  after 2 reads → one scoped pull, and a `.mokuro` newer than the watch
  completes it. `saveWatches` is debounced 1 s (flushed when the tab hides):
  a bulk upload no longer rewrites every watch per volume.
- Folder dedup keeps EVERY copy of both control files when duplicate roots
  merge (`dedupKeepsEveryCopy`, beside the merged root files): trashing the
  older one would pull a marker or queue out from under a running Bunko. A
  guard in front of both trash calls moves a control file instead, should
  that rule ever miss one.
- MEGA feeds control-file listeners from sc events AND from full tree loads
  (`refreshTree`, incl. the sc outage recovery): a load that changes a
  control file's handle set notifies that name. `endSession()` (logout and
  expiry alike) drops the cached bodies and any pending notify.
