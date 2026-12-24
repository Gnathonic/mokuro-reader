# Reading history

Part of the agent instructions for this repository: `CLAUDE.md` lists this file. Read it
in full before changing or reviewing code in this area.

### Reading history (`mokuro_history`)

A SEPARATE Dexie database (`src/lib/reading-history/`, spec
`docs/superpowers/specs/2026-10-02-reading-history-event-log-design.md`), never
tables in `mokuro_v3`. Every event is permanent and keyed `[device+seq]`:
`device` is this install's random ID and `seq` is allocated inside the same
IndexedDB rw transaction as the write (`appendEvent`), so two tabs never
collide. Kinds: `page` (one per reader VIEW — whole pages on screen, raw
uncapped `dwell_ms`, emitted when the view ends via `ViewTracker`; a hidden
tab has no view), `adjust` (volume editor time/chars edits), `restart`
("restart series"), `forget` (delete stats), `position` (an answer to a
cross-device position offer — see below), `resolve` (an answer about a long
pause — see below). Record through `recordEvent` (`recordView` for a view and
its answer in one transaction, `recordResolve` for a later answer), which
never throw and load the DB module lazily (`volume-data.ts` imports it; many
suites mock `dexie` bare).

**Page turns come from history (phase 2b).** `updateProgress` no longer writes
`recentPageTurns`. The stats still read `PageTurn[]`, but the public `volumes`
store serves turns PROJECTED from every device's events (`project-turns.ts`,
`turns-store.ts` — loaded once on start, then updated per recorded/imported
event): a native view is a turn at its start; a converted legacy turn counts
only when no native view of that volume covers it (±2 s), so phase-1 reading
recorded both ways counts once; a `forget` hides that volume's earlier events.
`volumesWithTrash` records keep only their own UNCONVERTED turns — never write
projected turns back into a record (that is why the speed store's 2-tuple
write-back is gone). Until history loads, or for a volume it has nothing for,
the record's own turns are served, so no stat goes empty.

The cut-over (`cut-over.ts`) runs on start and inside every progress sync
between the merge and the upload: a record's turns become legacy events
(`device = 'legacy:' + volume`, `seq` = turn time — identical on every
device), committed BEFORE exactly those turns are stripped; if IndexedDB
fails the turns stay in the file. `archivedReads` become `restart` events
but stay in the record. Each device uploads the legacy events it holds as
`history/<device>/legacy.events`; imports union by key.

Progress syncs are batched while reading (`activity-tracker.ts`: 5 s debounce,
at most one per 3 min) and flushed when the reader closes, the tab hides or
the page goes away.

**Stats on events (phase 3a).** Time read, characters read, speed and time
left come from history — one clock (`stats-engine.ts`, pure; `stats-store.ts`
keeps it current, re-preparing only volumes whose events changed). Rules that
must hold:

- A view counts its raw dwell up to its CAP: `clamp(k × chars_visible × pace,
60 s, 30 min)`, pace = median ms/char of the newest 500 views (≥ 30 needed,
  else 5 min), or the synced manual override. Over the cap it counts the CAP
  unless answered (phase 3b, below) — the released timer's rule (time on a
  page stopped counting at the cutoff). Never default to "typical" time.
- A view faster than 1500 cpm is a SKIP: its time counts, never its speed; a
  page only skip views showed is skimmed, not read (`skippedChars`, shown apart).
  Per pass (split at `restart`) a page's characters count once.
- Converted legacy turns: page chars = the next turn's cumulative minus this
  one's; over the cap they count nothing (the old idle rule).
- Reading from before history is a per-volume SNAPSHOT in the synced record,
  `legacyStats {time_ms, chars, before}`: the old minute counter and lifetime
  characters, frozen at `before` (`freezeLegacyBaselines`, at start and after
  each sync — no events needed). Figures = `max(old, history before the
freeze) + history after` (`figuresFor`, via the engine's per-volume
  timeline): another device's pre-freeze events arriving later EXPLAIN the old
  figure, never add to it; an unfrozen record shows `max(old, history)`. Raw
  totals are clamped only after that, so an editor edit below the old figure
  works. Merge keeps the later snapshot; a forget drops it, and after one only
  a copy carrying that `forgotAt` may hold one.
- Per page turn the store counts only the changed volume: counts keep their
  pace until it moves > 2%, and the pace / recent speed take volumes newest
  first (`estimatePace`, `recentSpeed`) — never sort the whole library there.
- `timeReadInMinutes` is frozen: parsed, never written. The volume editor
  edits the derived time and records the difference as an `adjust` event (no
  record stamp). The reader timer is that figure plus the open view counted by
  the same rule (`countedDwell`: up to its cap); clicking it ends the view
  until the next page.
- The volume editor's page field records `chars_delta` = the characters up to
  the new page minus `record.chars`, so an edit and its correction cancel. The
  characters up to a page come from `page_char_counts`, in proportion to the
  page number only for a volume without counts. Mark as read / unread move the
  position with no reading behind it, so the record keeps where it stood before
  them (`beforeMark`) and the next page edit counts from there; every other move
  of the position clears it, except an edit that counts nothing. Such an edit
  adds only what the stats miss up to its page, and once the volume is unread it
  takes nothing back: Mark as unread starts no pass, so reading those pages again
  would not count. A finished volume's characters may themselves come from a mark
  the record does not know of (made before the field existed, or adopted from
  another device; `beforeMark.unread`), so then the stats decide. The editor also
  sends the page it loaded: a save that leaves it alone changes neither page nor
  characters, even if a sync moved them meanwhile (#224).
- Recent speed = the newest 8 h of counted reading, by time (no per-volume
  window); under 30 min, completed volumes' BASELINES fill in. A series' own
  speed (≥ 60 min of its reading) drives its time left (`series-speeds.ts`,
  one shared map — never group the catalog per card).
- The idle cutoff is NOT a profile setting: `tracking.idle` in
  `volume-data.json` (`tracking-data.ts`), per key newest-wins with the
  series section's clamp + forfeit-on-bogus and raw upload comparison.

**Completed volumes in the stats.** The reading-speed page (card, table,
volume-count achievements) and Settings → Stats count `completionsByVolume`
(`goals/goal-counting.ts`), never `record.completed`: finished as it stands, or
any finish the record still holds (a `completedAt` under a dropped flag, an
archived pass), so they cover everything the progress tracker counts. It only
reads records. The table lists all of them; one without a usable speed shows a
dash and why (`listCompletedVolumes`) and enters no average, badge, chart,
series speed, trend or orphan bucket — those stay on `processVolumeSpeedData`.

**Long pauses (phase 3b).** A view that reaches its cap stops the timer and
counts the cap unless the user says otherwise. `pause-watch.ts` arms one timer
at `since + cap` (re-armed when the pace, `k` or the override moves) and, while
`tracking.pauses.ask` is on (the default), `LongPausePrompt.svelte` says so,
non-modal, above the page — never inside `Timer.svelte`, whose markup hides
with the HUD. Nothing NEEDS an answer. Rules that must hold:

- An answer is a `resolve` event (`volume`, `target: [device, seq]`, `count`
  = `full` | `typical` | `none`; `typical` is no longer offered, but recorded
  ones still count), kind 5 inside segment format 1. `volume` is
  the target's, so everything keyed by volume (turns store, codec, index)
  handles it unchanged. The latest answer per target wins in event order
  (t, device, seq) on every device; nothing is ever edited.
- A live answer SPLITS the view: the view so far and its `resolve` go in ONE
  rw transaction (`recordView` → `appendView`), and a continuation view of the
  same pages opens at the answer (`ViewTracker.split`). Nothing waits for a
  later event, so a page turn or close loses no answer; the continuation earns
  no new characters (a page counts once per pass).
- `countedDwell` is the one rule for engine and live timer: `full` = the raw
  dwell, `none` = 0, `typical` = typical, unanswered = up to the cap. Live, an
  open view STOPS at its cap (every answer splits it, so the open view is
  never answered); a view that just
  ended adds `endedViewMs` (what the stats will count) until the stats move,
  so the timer is exact both ways — no dip on a page turn, and no kept
  minutes after "Don't count" (it used to only ever rise). An answer
  applies under any later cap, and only to TIME — reads and skips are
  unchanged (`none` keeps the pages read and gives no speed sample).
- "Still reading" = `full` plus `widenedK`: `k` fits this view × 1.5, up to a
  half step, at most 20 and never past where the ceiling caps it; it never
  shrinks. `null` (nothing changes) under a manual override, without a pace,
  or when this page's CURRENT cap is held at the floor (`k × expected ≤
floor`: its time reflects the floor, not pace — fitting `k` to one tap on a
  one-bubble page raised every other page's cap ~5.5×). `k` shares
  `tracking.idle`'s stamp with the override; Settings shows the widening with
  a Reset (only while automatic: a fixed cutoff is never stretched).
- The prompt's copy and buttons (`pause-answer.ts` `PauseAnswer`, one pure
  function for all of them): at the cap "No page turn for N, so the timer
  stopped." → Still reading, Close (= keep), Don't ask again; two minutes past
  it "This page was open M. N counted." → Keep N, Count all M, Count none,
  Don't ask again. Keep and Close split the view UNANSWERED; Don't ask again
  is Keep plus `setAskOnLongPause(false)`. A page turn, hide or pause click
  ends the view unanswered. There is no review list and no standing answer:
  `tracking.pauses` is `{ ask, lastUpdated }` (its own key and stamp); an
  older build's `{ default }` reads as `ask: false` when one was set.
- Settings show both as one "Reading timer" card (`ReadingTimerSetting.svelte`):
  "Stop the timer after" (Automatic or fixed minutes) and "Ask if I'm still
  reading".
- Converted `legacy:` views are never prompted; over the cap they still count
  nothing, and a `resolve` aimed at one is ignored.
- `e2e/long-pauses.spec.ts` drives all of it on Playwright's page clock
  (`clock.install()` before the app loads, then `fastForward`).

**Position across devices (phase 2c).** The position stays the newest page
event; `planPosition` (`position-offer.ts`, pure) decides when OTHER reading is
offered instead of silently losing to it. Rules that must hold:

- The signal is what the NEWEST device (owner of the newest native view) saw.
  Another device's FINAL view is offered unless the newest device viewed that
  page after it, or the view's pages already include the current progress.
  A view's page is its `first_page` (a spread's position). Final, never
  furthest: peek-ahead-then-back resumes where the reader stopped.
- A restart wins. It is FOLLOWED once ANY device views page ≤ 1 after it; an
  unfollowed restart from another device, with newer reading on the newest
  device, is re-applied (`applyMissedRestart` archives the pass, then zeroes
  it) and that reading — as it stood when the reset was recorded — is offered.
  The reset waits while that volume is open in the reader.
- Answers are `position` events (`jump`/`stay`/`reset`, `through` = the offered
  reading's time): nothing at or before an answered `through` is offered again
  on any device, whatever stale copy arrives. Marking a volume read/unread
  records a `stay` (`settlePositionOffers`). A `forget` hides earlier events;
  converted `legacy:` events never drive offers.
- Jump (`jumpToPosition`) is not a page view and fires no completion notice. It
  takes a finish back only where paging back would (`docs/agents/sync-files.md`).
- Cadence (`position-store.ts`, localStorage `position-offer:shown`): the reader
  banner shows an offer at most once a session, in at most 2 sessions; then the
  volume card shows a chip (`PositionOfferChip.svelte`) until answered.
- `positionPlanFor` is memoised per volume on its events version
  (`volumeEventsVersion`) and progress — the chip mounts once per card.

**Devices (phase 4).** A device is a raw id with a facts row (`devices`, from
its `device.json`) or a native event; `legacy:` ids are never devices
(`isDeviceId`, `paths.ts`). What the user chooses about a device lives ONLY in
`volume-data.json` → `tracking.devices[<id>]` (`DeviceLabel {name?, class?,
merged_into?, lastUpdated}`, `tracking-data.ts`) — never in `device.json`,
`pickFacts` or the history DB. Rules that must hold:

- One stamp per entry, newest `lastUpdated` wins, a tie keeps local, with the
  clamp + forfeit-on-bogus of the other `tracking` keys (bogus ids are
  `devices/<id>` in the one bogus set). The entry is replaced whole, so a
  cleared name or an unmerge wins by its stamp. The multi-copy fold filters per
  device id (`foldableTracking`): a bogus copy must never wipe other devices'
  labels.
- Labels (`devices.ts`, pure): a user name verbatim, else `<Class> · <OS> ·
<browser>` (`generatedLabel`). Generated labels that collide over ALL known
  raw ids (merged ones too) get ` (since Mar 2026)` from first-seen (UTC month,
  so every device agrees), then ` 2`, ` 3` by first-seen and id. "This device"
  is a badge on the group holding `resolveDevice(own)`, never in the label. The
  UUID is never shown.
- `merged_into` applies ONLY where reading is grouped by device: `resolveDevice`
  follows it with a visited set, and a cycle leaves every member unmerged;
  `mergeDevice` into a cycle member first takes it off the cycle.
  Events are never re-keyed — volume/series/total figures, resolve targets and
  `planPosition` use raw ids, so a merge or unmerge never recounts. Merging does
  not carry the source's name.
- Never show another device's `facts.last_seen`: `exportOwnFacts` leaves it out
  of the upload signature, so it is stale by design. "Last read" is the group's
  newest event.
- Per-device stats come from the engine's `byDevice` (raw id; every `legacy:`
  view under one key; characters to the first crediting view's device),
  grouped by `resolveDevice` in `deviceStats` (`device-stats.ts`; also
  `devices`, `knownDevices`, `deviceFacts`) — a label change regroups, never
  recounts. "Before history" = legacy views + the pre-history baseline, so rows
  sum to the page's totals; volume-editor `adjust`s are an "Edits" row. Both
  hidden at zero, neither renamable. Speed shows only with ≥ 30 min of samples.
- NO device UI for now (owner, 2026-11-07): the cloud page's Devices block,
  the reading-speed page's per-device card and its "name this device?"
  banner were removed as clutter. Readable labels and a clean "where you
  read" breakdown are wishlisted. The data layer stays — labels still parse,
  merge and sync (`tracking-data.ts` setters included), and `deviceStats` is
  a lazy store nothing subscribes to — so a later UI starts from real data.
- The position offer names the offering device by its label ("on Pixel 8");
  a device this one knows nothing about keeps "on another device".
- `e2e/devices.spec.ts` drives the offer's device name: browser contexts on
  the WebDAV stub (`device.json` + an encoded month).

**Cloud (phase 2a).** Each device uploads ONLY its own events, one file per UTC
month, `history/<device>/<YYYY-MM>.events` (deflated, versioned rows —
`segment-codec.ts`; a reader refuses a `format` it does not know), plus
`history/<device>/device.json` (its facts), and imports every other device's
(`history-sync.ts`, run at the end of every `syncProvider` by
`syncReadingHistory`, lazily imported). Rules that must hold:

- History is recognised by its FULL path (`reading-history/paths.ts`):
  `isSyncableFile` must be given the path relative to the mokuro folder, never a
  bare basename. Drive lists the account flat and walks parents to build it
  (`drive-history-path.ts`); its cache groups by the FIRST segment like every
  other provider. OneDrive creates nested folders one segment at a time.
- `history` is a fixed name, outside the one name fold (`cloud-sync.md`): a
  history path is written as given (`resolveListedPath`), and Drive's and MEGA's
  folder lookups take that folder only as spelled (`sameFolderName`), so a series
  called `History` and the history folder never share one there.
- Import is idempotent by `[device, seq]` in one transaction with the file's
  stamp (`history_files`, Dexie v2); a file that fails to download, decode or
  match its path (device/month) records nothing and is retried next listing.
  Size/mtime only decide whether to download.
- Upload marks are per provider (`history_meta` `uploaded:<provider>:<month>`):
  a new provider gets every month. The current month goes up at most every
  5 min unless the sync is manual (non-silent); closed months always go up.
- Best-effort: history paths are in `isBestEffortMetadataPath` (a rejected
  write never demotes WebDAV), and the pass never fails the sync. Read-only
  providers get no uploads (imports still run). mokuro-bunko gets history only
  from **0.8.0**, which maps `history/` per user, lists it in `per_user_files`
  and is the first to report its `version` in `/login/api/me` (bunko issue
  #27): the WebDAV provider sets `ProviderStatus.historySync` only when BOTH
  hold — the version's numeric core ≥ 0.8.0 (a `0.8.0-beta.N` counts as 0.8.0;
  missing or unparseable = no) AND `per_user_files` contains `history/`
  (`bunko-version.ts`). These gates (with `positionsSync` and
  `editLayerSync`) follow the server, not the connect: each writer of a
  per-user file — the progress sync, the positions push/open/foreground
  checks (`syncPositions`), the listing- and edit-triggered layer sync, an
  edit layer's cloud delete, the backup's worker message — first calls
  `freshGateStatus`/`refreshGates` (`identity-gates.ts`), which re-reads the
  identity once the last answer (any answer, a failure included) is 5 min old;
  concurrent callers share one request. So after a bunko upgrade or rollback
  under an open tab a writer can act on the old answer for at most 5 min, never
  until a reload. A refresh never drops a held token on a transient answer, and
  one that identifies bunko turns the bunko gates on (`serverCompilesMetadata`)
  for a session that connected as plain storage. On a cloud-direct folder (Drive/OneDrive/MEGA/plain
  WebDAV) the fresh lease holder's marker decides the same way, from its
  `bunko_version` and `per_user_files` (`withCloudBunkoStatus`); no fresh
  holder = plain storage. `historySyncAllowed(status)` (`history-sync.ts`)
  gates EVERYTHING. Otherwise `history/` lands in the shared library, so neither
  upload nor import runs there, and the file keeps carrying page turns
  (`attachProjectedTurns`).
