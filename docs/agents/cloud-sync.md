# Cloud sync

Part of the agent instructions for this repository: `CLAUDE.md` lists this file. Read it
in full before changing or reviewing code in this area.

### Cloud Sync System

Located in `src/lib/util/sync/`, the app supports multiple cloud storage providers:

| Provider     | Auth Method                                                        | Status                |
| ------------ | ------------------------------------------------------------------ | --------------------- |
| Google Drive | OAuth2 implicit flow, or auth code + PKCE through the auth backend | Full support          |
| MEGA         | Email/password (+ optional 2FA)                                    | Full support          |
| WebDAV       | URL + credentials                                                  | Full support          |
| OneDrive     | MSAL (OAuth2 auth code + PKCE)                                     | Full support          |
| Local Folder | Directory picker (no account)                                      | Desktop Chromium only |

**Architecture:**

- **provider-interface.ts**: Common `SyncProvider` interface all providers implement
- **provider-manager.ts**: Manages provider instances and state
- **unified-sync-service.ts**: Provider-agnostic sync logic
- **providers/**: Provider-specific implementations
- **coalesced-cache-store.ts**: the store behind every provider's cache. It holds a listing's
  files AND its page folders and publishes both in one emission
- **library-access.ts**: `libraryOf(provider)`, the one way to call a provider's page-folder
  methods (`listLibrary`, `listSeriesFolder`, `listRoot`, `pages`); see `streaming.md`

**Google Drive specifics** (`providers/google-drive/`):

- Uses OAuth2 implicit flow (access tokens only, ~1 hour expiry) — unless the build sets
  `VITE_GDRIVE_AUTH_BACKEND=true`: then ONE sign-in (PKCE, full-page redirect to the static
  `static/oauth/google-callback.html`) and silent renewals through
  `src/routes/api/gdrive/{session,refresh,logout}` (server logic in `src/lib/server/gdrive-auth/`;
  the refresh token lives sealed in an HttpOnly cookie, optionally bound to a device key). Read
  tokens through `tokenManager.getAccessToken(minValidityMs)`, never the store or localStorage;
  only `tokenManager.reconnect()` (a user's click) may start a sign-in; `getTimeUntilExpiry()`
  is null while the session can renew. A flag-set build whose server cannot serve the routes
  falls back to the implicit flow for that tab. Full design, env vars, error vocabulary and
  runbook: `docs/gdrive-auth-backend.md`.
- Sign-out is THIS DEVICE ONLY by default (Log out, provider switch, `providerManager.logout()`):
  no Google revoke, because Google revokes per Cloud project and would sign out every other
  device and any mokuro-bunko server sharing the grant. Backend mode clears the cookie and
  deletes the device key (a bound cookie's copy can no longer refresh). Only the confirmed
  "Sign out everywhere…" passes `logout({ everywhere: true })` and revokes; a provider switch
  never does. A device sign-out that cannot neutralise copies (unbound session, `GDRIVE_POP=off`)
  answers `invalidated: false`, and the cloud page's snackbar says a copy could still work.
- `escapeNameForDriveQuery()` must be used for file/folder names in API queries
- `findFile` (`util/backup.ts`) takes only the file spelled exactly as asked: an upload
  writes over what it returns, and a `name=` query may match another case
- Broad queries + client-side filtering is the correct pattern (Google scopes by app permissions)
- Every Drive HTTP failure is classified by `core/providers/drive-http.ts` from the body's
  `error.errors[0].reason` — by NAME, never by domain (`sharingRateLimitExceeded` and the
  item-count/depth limits are domain `global`, not `usageLimits`; `DriveHttpError.domain` and
  `DriveFailure.domain` are kept for logs only). A 403 is a full account
  (`storageQuotaExceeded`, Drive's only storage-full reason, never retried), a rate limit
  (`userRateLimitExceeded`/`rateLimitExceeded`/`dailyLimitExceeded`/`sharingRateLimitExceeded`,
  and `quotaExceeded` — an API usage quota that resets, NOT storage — like any 429 whatever
  its reason), a `limit` nothing lifts (`activeItemCreationLimitExceeded`,
  `numChildrenInNonRootLimitExceeded`, `myDriveHierarchyDepthLimitExceeded`: fails at once
  with its message, no retry, no re-auth), or an auth failure that may re-authenticate — an
  ALLOW-list: no reason, `authError`, `insufficientPermissions`, `forbidden`; any other named
  403 reason is a refusal that fails without touching the token. `withDriveRetry` retries ONE
  request at a time (each gapi call, so a paged listing resumes at its page and never
  re-fetches the pages already in hand; each XHR/fetch) on the policy every cloud core shares
  (`core/http-retry.ts`: 5 tries, Retry-After capped 32 s, else backoff with jitter; a zero
  or already-past Retry-After is no advice and backs off too, for OneDrive as for Drive). Its
  `onWait` feeds the upload's `onRetry`, so the tray says "retrying" instead of sitting at
  0 %. 5xx are retried too, except on a request that CREATES a file or folder
  (`rateLimitOnly`): Drive can answer a 5xx after committing it, and a retry would make a
  duplicate. A resumable upload keeps ONE session (`google-drive-core.ts`): a retry after a
  rate-limited PUT asks the session where it stands (an empty PUT,
  `Content-Range: bytes */<size>`) and sends only the bytes it lacks — nothing when it
  answers 200/201, a fresh session only on 404/410; a 5xx on the PUT itself is still not retried (the error's
  `phase` says which step answered). A full account is thrown as the storage-full
  `QUOTA_EXCEEDED` ProviderError where the answer is read (`driveRefusal`), so a worker's
  message-only error already says it plainly; the provider passes it through. The worker
  also posts `kind: 'quota'` on its error message, which `backup-queue.ts` turns into the
  provider's "storage is full" wording (`core/storage-full.ts`; without a kind it reads the
  message: that wording, or a bracketed `[storageQuotaExceeded]` no 429 carried). Other
  messages still carry `[reason]`. OneDrive's equivalent is
  `providers/onedrive/graph-errors.ts`: 507 / a refusal naming `insufficientStorage` /
  `quotaLimitReached` → `oneDriveStorageFullError()`, excluded from the ≥ 500 retry.
- A 401 re-authenticates only when it refused the token held NOW: `handleAuthError` gets the
  token the request carried, and a refusal of one a re-auth has since replaced asks for no
  re-auth (a second sign-in popup for nothing, or a cleared token that works); the call is
  sent ONCE more with the held token instead (`retryStaleTokenRefusal` — a 401 created
  nothing, so even a create is safe). Every attempt, `withDriveRetry`'s included, reads the
  token when it goes out: a re-auth can land during a backoff.
- **An upload never re-lists the account** (#288). `uploadFile` is the upload plus its
  RECEIPT (id, `size`, `modifiedTime`, `version` as `revision`, `parentId`, `name`), and
  every caller records its own write in the cache from that receipt (`uploadCacheEntry`);
  there is no separate `blindUploadFile` — this one already is. It used to end with a
  whole-account `files.list` walk (13+ pages at ~12,500 files) per root-file write, and
  nothing may depend on an upload refreshing the listing again.
- **Other devices' writes arrive through the change feed**
  (`DriveFilesCacheManager.refreshFromChanges`, `drive-files-cache.ts`):
  `changes.getStartPageToken` is taken BEFORE each full walk, the folder map
  (`id → {name, parent}`) stays on the instance, and `changes.list` is applied with the full
  listing's placement rule (`placeFile`: series files, root config under the reader folder,
  history paths) — folder renames re-path their children, a removed folder takes the files
  whose parent is in the removed set closed AFTER the batch's own moves (a dedup that moves
  series out of a duplicate root and deletes it keeps them), unknown parents cost one
  `files.get`, not-owned and trashed files leave, a receipt newer than the feed is kept, our
  own write's echo changes nothing (same map identity → `'unchanged'`, no re-emit), and a
  same-name folder collision starts the dedup. No position (never listed / account switch /
  refused token), a failed feed read, more than `MAX_CHANGE_PAGES` (13) pages, a removed
  reader folder, or a full listing over `CHANGE_FEED_MAX_AGE_MS` (24 h) → `'reset'`: a full
  fetch, or `'failed'` when that brings no listing either. Only a 401 from `changes.*` is auth: rethrown, never followed by a full fetch
  (that would start the re-auth twice). Any other HTTP status — a 403 the general rule
  would call auth, a 5xx or rate limit past its retries — is "feed unavailable"
  (`feedUnavailable`, `handleFeedFailure` in `api-client.ts`): no re-auth, a full fetch, and
  no feed request (no position either) until the next login / cache clear; a 400 on
  `changes.list` is a refused POSITION only (the full fetch takes a fresh one). The feed
  never toggles `fetching`/`loaded`. It runs at the top of
  `runProviderSync` (Drive only, before volume data), and metadata writers'
  `ensureFreshCloudListing` takes it via `fetchAllCloudVolumes({ fromChangeFeed: true })`
  once the cache is loaded; the backup run's single post-run listing stays. Unverified
  without a real account: whether `drive.file` scope shows another device's writes and
  folder moves in the feed — the full-fetch fallback covers any feed failure.

**Provider status is published, never polled.** The navbar's reconnect banner, the cloud
screen and every read-only gate read `providerManager.status`, which moves only when
something calls `providerManager.updateStatus()`. A provider that changes its own
`needsAttention`/`isReadOnly`/session state must publish it (WebDAV's
`notifyStatusChanged`, OneDrive's `setNeedsAttention`, MEGA's `markSessionExpired`); the
interop rig's `providerStatus()` reads the store as published, so a flag kept to itself
fails the rig as the user would miss it.

**A sync that could not list the library says so on the cloud screen**
(`notListed`, `util/sync/not-listed.ts`): it wrote nothing, and a background
sync has no other way to tell. The sync sets it, the next one that lists clears
it, and so do a connect and a sign-out (`cacheManager`). The line keeps its
height while empty, so nothing below it moves.

**mokuro-bunko specifics** (the WebDAV provider against a bunko server):

- **Replacing an archive.** Deleting a `.cbz` on bunko deletes the volume's sidecars
  with it. A server that verifies its PUTs (`X-Mokuro-Put: verified`) is never sent a
  delete first; before deleting an archive the upload core asks once more, since the
  probe at login may have failed. Where the archive was deleted first (an older bunko, a
  plain WebDAV server) the upload result says `replacedByDelete`, and
  `uploadVolumeFiles` sends everything it had sent before the archive again.
- **Write access.** `/login/api/me` decides who may write; any answer from it
  (anonymous and rate limited included) settles it. Only when it gives none
  does `checkWritePermissions` guess, and a server known to be bunko —
  `PUT_VERIFIED` recorded for the base URL, or an OPTIONS answering
  `X-Mokuro-Put: verified` — skips even that: bunko decides each request
  itself and its `Allow` is advisory. A generic server's guess reads the
  library folder as a collection: DAV:write/write-content/all/bind/unbind in
  its privilege set (whole names: write-properties and write-acl upload
  nothing), else any of `COLLECTION_WRITE_METHODS` (PUT, MKCOL, DELETE, MOVE)
  in its `Allow` — a collection never lists PUT and lists MKCOL only while
  unmapped (RFC 4918), and PROPPATCH changes only properties, so it does not
  count. A real refusal still demotes through `handleWriteFailure`.
- **A file is replaced in place, never deleted first.** Deleting an archive there
  takes the volume's `.mokuro` and cover along (from 0.5.0 its layers too), those
  only the cloud has as well, and a PUT that then fails leaves nothing. Every bunko
  puts an ARCHIVE into place itself, also one from before `X-Mokuro-Put: verified`
  (other files only since July 2026), so the upload core skips its
  delete-before-PUT on either sign: `webdavPutVerified` (the header) or
  `webdavReplacesInPlace` (`/login/api/me` or the header says it is a bunko; a
  marker in the library does not, it can lie on a plain server).
- **Case-variant series merge.** bunko folds `one piece/` into `One Piece/`. On
  a `serverCompilesMetadata` provider every listing runs
  `adoptCloudSeriesSpellings` (`util/sync/cloud-spelling-adoption.ts`): a local
  series title with NO folder of its own, EXACTLY ONE folder folding onto it
  (`normalizeVolumeTitleKey`), and at least one of its volumes listed there as a
  `.cbz` takes the folder's spelling as a LOCAL-ONLY rename
  (`commitLocalSeriesRename`, the local half of `executeRenameSeries`: rows,
  stats, `series_metadata`, series reading state). The write-side listing
  passes (`reconcileMissingMetadataFiles`, the sidecar backfill, layer sync)
  wait for it in `refreshSeriesIndexesInBackground`; the index/catalog refreshes
  do not. Backup enqueue (`resolveCloudFolderTitle`) and
  `existsInCloud`/`getCloudFile` (exact path, then the same folder-and-file
  picks as `getManagedCloudFilesForVolume`) resolve the cloud's spelling, so
  nothing uploads into the losing folder. `getCloudFile`/`existsInCloud` is
  THE "is it backed up" selector — the series page's status and "back up
  series", `BackupButton`, `VolumeItem` and the cloud screen all ask it; a
  byte-exact path test beside it reads an uploaded volume as missing and
  re-PUTs it on every click. Those backstops are NOT gated on bunko: like
  every other folder lookup (rename, delete, `series.json`) they run on every
  provider, so on plain storage too a title with no exact folder backs up into
  and counts as backed up in the ONE folder folding onto it, naturally first
  when several do. An exact folder always wins, and plain storage never
  ADOPTS: its rows keep their spelling. A DELETE is narrower
  (`cloudFolderOfSeries`, `catalog/series-delete.ts`): the removal dialog's
  "also delete" and `deleteSeriesFromCloudByTitle` take a folded folder only
  when the catalog would group it with the series (`normalizeSeriesKey` — a
  title differing only in unicode form folds alike but is ANOTHER catalog
  series) and it lists one of the series' own volumes. Adoption itself skips
  a series with a volume open in the reader (`isVolumeOpen`, `hash-router.ts`,
  the OCR upgrade's deferral) — the row write would reload the open volume —
  and the next listing retries. The folded lookups read `listingFolderIndex`,
  built once per cache revision (`CoalescedCacheStore.revision`, replaced by
  every add/remove/install) and holding the archive records themselves, so a
  per-volume caller — hit or miss — costs O(1), not a pass over the listing.

**A volume's files sit directly in its series folder** (every provider).
`getCloudVolumesBySeries` returns everything BELOW the folder, subfolders
included; whatever pairs files with a volume by name takes only the direct ones
(`isDirectlyInFolder`, `syncable-file.ts`): the sidecar grouping
(`groupSeriesSidecarFiles`), a delete or rename
(`getManagedCloudFilesForVolume`, layer files too), `getCloudFile`, the archive
titles `series.json` is pruned to (`archiveTitles`), layer sync's own-archive
pick (`archiveSpellingsOf`), the sidecars a download takes (`findSidecarFiles`),
and the archives both backfills work from. A page image
`<Series>/<Volume>/001.jpg` is no cover, and an archive in a subfolder is no
backup. Ask against the folder, not by
counting segments: a Drive folder name may hold a `/`. The one exact match that
reaches deeper is the full path of a legacy title that itself holds a `/`.
Which volume a sidecar belongs to is asked of `volumeStemsOf(files, pageFolders)`, never of
the archives alone: the text of the page folder `Vol 1.5` is no layer of `Vol 1`.
**Google Drive caveat:** its cache builds a path from the IMMEDIATE parent only
(`placeFile`, `drive-tree.ts`), so a subfolder's files are listed as a series named
after the subfolder. Libraries grouped into folders (`Group/Series/Vol 1.cbz`) have
their cards by that name, so this stays. It means that every folder of one name is
ONE series by path, wherever it sits: a subfolder named like a series pairs with
that series' volumes, and same-named subfolders of two series pair with each other,
so one delete or rename takes the files of both. Only what lies IN a page folder is
filed by its whole ancestry instead (`filedUnder`): it is no series' file.

**A delete takes a volume's archive last, and only when the rest is gone** (`deleteVolumeFiles`,
the one way for a volume and for a series that goes file by file). By the archive the next delete
finds the rest: a layer without one can never be deleted from the app. Order: layers, cover, main
(it may be all that tells whose the files are, `ownsFilesAt`), archive. The first file that will not
go ends the delete of that volume; `NOT_FOUND` is no failure. A volume says which file it was
(`FILE_LEFT`), a series counts the volume as failed. A series folder that a provider cannot delete
whole is `FOLDER_DELETE_REFUSED`, never a loop of its own.
One exception: a mokuro-bunko over WebDAV deletes the sidecars with the archive, and may refuse an
account a sidecar whose archive it may delete (every layer to an uploader, before 0.5.2). There a
`PERMISSION_DENIED` on a sidecar does not hold the archive, and a listing afterwards says whether the
file went. A cloud-direct marker is no such server (`editLayerSync` is absent).
A layer that no row here vouches for is not the delete's, so it holds nothing and stays: after a
failed cloud delete with "Also forget …", the local rows are gone and the next delete leaves the layers.

**A rename to another spelling of one name** (`Vol 1.cbz` to `vol 1.cbz`) must never
copy and then delete: on a case-insensitive store both are one file. The Local Folder
provider asks the folder's own listing (`isListedExactly`), since a lookup by name
answers for any spelling there, and keeps the file and its spelling. What the volume
rename does with it: `ocr-layers.md`.

**MEGA takes a name the folder already has**, so the provider refuses it itself
(`renameFile`, `renameFolder`: `TARGET_EXISTS`). Nodes are compared by `nodeId`
(`sameNode`); a megajs node has no `id`. `deleteFile` unlinks the node at once, not when
the `sc` packet arrives, so a rename may take a name just deleted.

**A megajs stream says only by its `error` event that it gave up** on a chunk (nine tries,
about eight minutes): the callback of `upload()` never comes, so every upload listens for
the event, or a rename or sync waits for ever. `uploadAttribute` hides its stream, so the
worker waits for a thumbnail one minute at most. A file that cannot be read while it is
sent fails the upload too.

**Duplicate folders** (`folder-deduplicator.ts`, Drive and MEGA):

- **Write root.** Of several `mokuro-reader` folders, one directly in My Drive /
  the Cloud Drive first, then the oldest, then the smaller id (code-unit
  compare) — `pickReaderFolder` (`drive-files-cache.ts`), `findMokuroFolder`
  (MEGA). Every root is read; only same-parent roots merge, so a nested
  `Backup/mokuro-reader` is never merged into the top-level one. Drive learns
  which roots are top-level from a `'root' in parents` query, never
  `files.get('root')` (a 404 under the app's `drive.file` scope); dedup
  confirms a root as the write root only when it is the cache's same pick.
  Bunko's control files are read from EVERY live root too, nested ones
  included (Drive: the cache's listed reader folders,
  `getListedReaderFolderIds`, else one folder query with no parent clause;
  MEGA: any parent named `mokuro-reader`) — a nested write root holds the
  marker when there is no top-level one.
- **Groups** are an exact name under one parent, within the library only
  (`listFolders` keeps `mokuro-reader` folders and their descendants). The
  kept folder is the oldest, then the smaller id (`compareByAge`).
- **Page folders are never merged** (`holdsPagesApart`). When a folder of a same-name group,
  below the series level, holds pages and none holds an archive (nor a `.pdf`, `.cbr`, … without the
  volume's `.mokuro` beside it), the group is left alone: two scans
  mixed page by page cannot be taken apart again. Series folders merge as ever, and each page
  folder moves whole. A group that cannot be looked into is left for the next run. Two page
  folders of one name do not start a dedup run after a Drive listing either.
- **Same name on merge.** Folders, or a file beside a folder, move in and keep
  the name twice; so do `dedupKeepsEveryCopy` files (volume-data.json,
  goals.json, positions.json, and bunko's control files `.mokuro-bunko.json` /
  `.mokuro-queue.json`, exact names). Any other file: the strictly newer write
  wins, a tie keeps the canonical copy, the loser goes to the TRASH.
- **Folder removal.** `deleteFolder` asks the server whether the duplicate
  still holds anything (Drive: a one-child query, not a listing) and removes
  it (Drive: to the trash) only when empty, resolving whether it did so the
  count is of real removals; a folder still holding anything is kept for the
  next pass, and a second refusal throws, which gives up on that GROUP for
  the rest of the run while the other groups still merge.
  "Empty" on Drive means empty AS THE APP SEES IT: under `drive.file` the
  re-list misses files the app did not create (dropped in through the Drive
  web UI, written by another client), and those go to Drive's trash with the
  folder, where Drive keeps them for 30 days. Recoverable from the trash, but
  not a "never deletes files" promise. Bunko's merge (below) has the same
  blind spot and does the same; both sides document it (owner decision, 0.8).
  The same holds for every other folder removal (`removeDirectoryIfEmpty` after
  a rename or move, `deleteSeriesFolder`): Drive's trash, MEGA's Rubbish Bin
  (`moveToRubbishBin`), and OneDrive's recycle bin, where a Graph DELETE puts
  it. Never `files.delete` or `node.delete(true)` on a folder. WebDAV and a
  local folder give the app no trash to use: deleting a series there is
  permanent unless the server keeps its own, unlisted files included.
- **A trashed folder still takes uploads**, by its id and without an error
  (MEGA; assumed of Drive), so no folder id outlives the upload it was
  resolved for: `prepareSeriesUploadTarget` shares only a preparation that is
  still running, and a page-folder upload drops its own once a page fails. A
  folder trashed while an upload is on its way fails that upload (Drive: `trashed` in the receipt; MEGA: `serverHasBinned`), never
  "backed up". **MEGA takes an upload or a new folder
  for a folder that is GONE too**, and puts it in the bin: only the new node's
  parent says so, so check that parent (`isBinned`, `LANDED_IN_BIN`), never just
  for an error. **A browser's full MEGA listing (`f` without `n`) is a SAVED
  COPY** (measured 2026-12-26: over 40 minutes old, triggered by the browser's
  User-Agent, so a Node script gets a current one and shows nothing wrong). Never
  read it alone: `loadTree` swaps in copy AND events since its `sn` in one step
  (`eventsSince`), else the library looks absent, a second one is made, and the
  merge bins folders that uploads are on their way to. When the events cannot be had (feed blocked, or "too many", -6, which the
  same copy gets every time) `driveNow` asks for the whole drive by its id with
  `r: 1, part: 1`: current, with keys. Without `part` that is the saved copy
  again, without `r` ONE LEVEL (the folder and what is directly in it) and no
  keys, so no names: refused as a tree. When that fails too the load fails and
  the old tree stays. One level is enough for "is it empty" and for walking up the
  parents, which is what `serverHasBinned` does, up to the drive: after the
  worker's upload and after the page's own, before the old copies go. Not for each
  page of a page folder (three requests for every image): a page replaces nothing.
  There the listing that ends the upload asks once, for the volume's folder, before
  the text goes up: `listPages` with `confirm`, which whoever deletes something or
  calls it backed up by that list has to pass, since after a sleep the tree in hand
  can show a binned folder as live while the poll is open and silent. And once the
  cover and the text are up the folder must be the one the pages went to: their
  retry makes a binned series anew (`expectStillThere`). The
  worker's tree IS the old copy: it uploads into the id it was given even when
  its tree lacks it, or shows it in the bin and `serverHasBinned` does not, never
  into a folder of that name; one the server has in the bin fails the upload, and
  the retry gets a folder from the page, whose tree is current. `series.json` never
  makes a folder: a retry would bring back, empty, a series another device just
  deleted. A merge or prune bins a folder only when a listing
  of that folder names it and nothing in it, and puts it back when an upload
  landed in between (`binEmptyFolder`). A page that slept misses a folder deleted
  meanwhile in MEGA's own app: `prepareUploadTarget` loads the tree again when the
  server last confirmed it over 5 s ago (60 s while no server-change poll runs),
  and refuses the backup when that load fails. Not covered: a folder binned AFTER
  an upload was checked (it went with its folder, as the person asked), and a
  check MEGA did not answer (`undefined`: the upload counts, but the old copies
  stay). Both trees link nodes listed before their parent
  (`linkLateNodes`), else a binned folder looks live. Trashed files still count against the
  account, and the storage-full wording says so.
- **Restored from Drive's trash:** when the change feed reports only the
  folder, its files stay missing until the next full listing.
- **Bunko merges, the reader steps aside.** Before each pass
  (`runDeduplication`, `mega-cache.ts` / `drive-files-cache.ts`) the cache
  re-reads the marker (`refreshCloudBunkoMarker`) and skips the pass while
  `cloudBunkoMergesDuplicates` — a fresh lease holder with `dedup: true`
  merges with the same rules, and two mergers would only race each other's
  moves. A stale or released holder hands the job back on the next fetch.
  Drive pins its write root for the session and only its OWN merge
  re-points it (`onRootFolderConfirmed`), so every listing also re-points a
  pinned root at the cache's pick (`adoptListedReaderFolder`): a root that
  Bunko or another device merged away and trashed is not written to again.
