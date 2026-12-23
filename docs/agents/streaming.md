# Streaming volumes

Part of the agent instructions for this repository: `CLAUDE.md` lists this file. Read it
in full before changing or reviewing code in this area.

A **page folder** is a volume the cloud stores as a plain folder of images,
`<Series>/<Volume>/`, with its `.mokuro[.gz]` and cover BESIDE the folder. The reader reads
it page by page without installing it. Design:
`docs/superpowers/specs/2026-12-22-streaming-volumes-design.md`.

**Recognition has one home**, `util/sync/page-folders.ts`, pure, for every provider.

- Only `<Series>/<Volume>` can be one: never under `history/`, and neither name known junk
  (`JUNK_FOLDERS`: trash, versions and snapshots of systems, `_ocr`, `@eaDir`). Local Folder's root
  is whatever the user picked, so trash can stand where series do. A SERIES may start with a dot or
  `@`; a volume only with its `.mokuro` beside it (`.hack/.hack 01`).
- `recogniseFolder` answers `pages`, `nested` (archives inside: listed as ever), `look` (ask the
  provider what is inside, then ask again) or `hidden`. `hidden` is NEVER stored: a server need
  not move a folder's date when a file is added.
- A `.cbz` or `.mokuro` inside always means `nested`. Else a `.mokuro` beside it means `pages`,
  even with 0 images inside (an upload that has begun): whoever opens a page folder must handle 0
  pages. Else a book of another format inside (`.cbr`, `.zip`, `.pdf`, `.epub`, …) means `nested`:
  the images are its covers.
- **A leftover beside its archive is `hidden`** once it was SEEN to hold no page: the archive is the
  volume. Drive, OneDrive and shallow WebDAV do not look there and say `pages`; `ensureStreamOpen`
  then finds 0 pages and falls back to the archive.
- Evidence comes from `evidenceInside(paths)` and `evidenceBeside(name, volumeNamesOf(names))`, never
  from a provider's own test. `recogniseTree` does both for a tree whose paths are unique (WebDAV
  deep, Local Folder). Pages are always `pagesOf(files)`: natural order, `MAX_PAGE_DEPTH`,
  `MAX_PAGES`, one file per name.
- `util/sync/__fixtures__/page-folder-vectors.ts` holds example libraries. A provider's listing
  test runs them too, so that five providers cannot disagree.

**A `PageFolder` is never a `CloudFileMetadata`.** It travels beside the files, and code that
handles files (deletes, renames, backups, "is it backed up") cannot meet one by accident. Listed
images inside a page folder leave the file listing (`withoutPageImages`); every other file stays.

**Stored verdicts have one home**, `catalog/page-folder-verdicts.ts` (`loadVerdicts(scope)` once per
listing, `saveVerdicts(scope, newLooks)`). They take the scope: `streamScopeOf(provider)`, but INSIDE
Drive's listing `driveStreamScope(readerFolderId)`, because `streamScopeOf` answers null until that
listing is installed. Null and Local Folder store nothing. A `listPages` that meets an archive rejects
with reason `nested`; its caller hands the folder to `noteNestedFolder`.

**Call a provider's page-folder half through `libraryOf(provider)`** (`util/sync/library-access.ts`),
never `provider.listLibrary?.()`. The members are optional on `SyncProvider`; `libraryOf` fills in
what a provider without them means: the ordinary listing, no page folder, and pages refused.
`readPage`/`listPages` fail with `PageAccessError`, whose `reason` the reader maps to words.
A provider's `pages.reconnect` is `reconnectProvider(provider)`: MEGA and WebDAV sign in with a form,
so theirs opens the cloud page. `otherFolders` is decided by `isOtherFolder`: junk and empty folders
are not in it, or every library with an `@eaDir` would lose its one-request series delete.

**One listing, one emission.** Files and page folders of a listing sit in one
`CoalescedCacheStore` state and are published by one `set`: a catalog that saw the `.mokuro`
before its folder would flash a wrong volume. `cacheManager.library` has both;
`cacheManager.allFiles` is the files view and stays silent when only folders change. Inside an
emission ask `hasListing()`, not a cache's `isLoaded()`, which turns true only after it.
A scoped refresh (`replaceFolderEntries`, `replaceRootEntries`) that finds what is held keeps the Map
and publishes nothing: its identity makes the catalog run again. Every cache passes
`ListLibraryOptions` on: `lookAgain` never joins a listing that trusts verdicts, and `reuseTree` is
MEGA's listing after an operation, without a reload of the tree.

**Duplicate names.** Drive and MEGA can hold two folders of one path. Judge each by its ID, never by
path (one full folder and a twin with a `.cbz` would read as `nested`), and drop page images by
folder id too. Hand `groupPageFolders` every page folder, with `empty: true` on one seen to hold no
page: one with pages wins, then the newest, then the smaller id. A provider that did not look into
two such folders looks into both; it is rare. They are never merged (`cloud-sync.md`, "Duplicate
folders"); Drive's listing passes the ids of ALL its page folders to `hasMergeableFolders`, which
cannot see their images once the first query leaves them out.

**Sidecar names.** With page folders, a volume's stems are `volumeStemsOf(files, pageFolders)`, not
`cbzStemsOf`: with archives alone, `Vol 1.5.mokuro` beside the folder `Vol 1.5/` reads as a layer of
`Vol 1`.

**OneDrive, MEGA and Local Folder** (`listLibrary` and `pages` of each).

- OneDrive does not enter a folder with its `.mokuro` beside it, or with a stored `pages` whose stamp
  (`lastModifiedDateTime|childCount`) stands. One stored as `nested` is entered on every listing and
  judged by what is in it now. The verdict table is read only once a listing met a candidate.
- A OneDrive page refused with a 401 goes through `renewAccessToken(refused)`: one forced refresh per
  refused token, however many pages wait for it. MSAL would hand the refused one out again.
- MEGA reads all of it out of megajs's tree (`mega-library.ts`, pure). Listings reload that tree unless
  it is large (`LIVE_TREE_MIN_NODES`), young, followed by the change stream AND holds a page folder:
  an account of archives keeps its reload. `listSeriesFolder`, `listRoot` and `listPages` use the
  followed tree at any size and reject (`STALE_TREE`, `no-answer`) when a load they needed failed.
- What asks for one series or the root goes down from the `mokuro-reader` folders, never over every node:
  a refresh asks for one series after another. `mega-library.test.ts` holds it to the whole listing's answer.
- MEGA pages download through `downloadMegaPage`, never `node.download()`: that one cannot be aborted
  and retries for minutes.
- Local Folder reads the names of every folder on every listing and calls `getFile()` only for listed
  files, never for a page. No date, no stamp, no verdict stored.
- These three never retry a page: they reject with a reason, and the caller waits.

**Google Drive** (`drive-listing.ts`, `drive-tree.ts`, `drive-page-feed.ts`, `drive-pages.ts`).

- A library of archives is listed with the ONE query it always had. Everything but images, then the
  covers alone, is asked for only once the account is known to hold page folders (the session's listing,
  or `gdrive_page_folders` in localStorage), or when the walk runs into a mass of images (`IMAGE_FLOOD`).
- An account with a mass of covers and no page folder pays for that mistake once: how many covers there were is
  remembered (`gdrive_known_covers`), and the next listing is one query again.
- HTTP 400 to a query by image type: until the next login everything is listed and pages are dropped
  here. 400 to a batch of folders: smaller batches. Whether Drive takes `not mimeType contains 'image/'`
  is not confirmed on a real account.
- The listing goes by the MIME type stored with a file. Whoever uploads a page sends its true `image/*`.
- `recogniseFolders` judges folders by id. Drive sees every archive and `.mokuro`, so a look is only ever
  for pages, and only `pages` verdicts are stored.
- **The feed applies pages without a listing.** It needs `folders`, `books`, `pagesInside` and `pages` of the
  cache in step: whoever changes one changes all. It lists in full only when a page folder became a folder
  of archives (its images are files again, which no change names), for more than 20 unknown folders, and
  when a look failed. In a library without page folders it never looks: a page folder restored whole from
  the trash shows at the next full listing. When neither the feed nor that listing answers the result is
  `failed`, never `reset`: whoever writes or deletes by it stops, and nobody remembers it as a look.
- **The cache files a file under the name of the folder it lies in, wherever that is** (`filedUnder`): an archive in
  `Group/Fate/` is one of the series `Fate`, whatever page folders there are around it. Only what lies IN a page
  folder has its whole path. So a card never depends on page folders, and no archive is filed deeper than its series.
- `listSeriesFolder` gives whole paths in `files`, and in `filed` what the cache has under the series' name, by the
  cache's own rule: `replaceFolderEntries` takes that. There is no `replaceRootEntries`: the feed is Drive's refresh.
- A series can lie in several folders. `listSeriesFolder` lists those outside the library's top too, by the ids the
  cache holds: looked for in the reader folders alone, such a series seems empty. No page folder can be in one. One
  that holds images alone, and held no archive when it was listed, is not the series' and says nothing.
- One folder can hold several series. Archives that lie loose in the reader folder are the series `mokuro-reader`. A
  listing says `shared` where the folder is not the series' alone: a file the app lists lies deeper in it, or a
  `mokuro-reader` does (a library of its own, whose files are listed as its own: nothing else tells of it), or it goes
  deeper than was looked. Then only the files directly in it go, one by one, never the folder. The provider's own folder delete
  refuses the reader folder, and a series in more than one folder. MEGA tells of a library in a series folder through
  `otherFolders`, and its folder delete refuses a series that is not in the library it writes to.
- Two folders of one name are one series, so two files can have ONE path. `PageFolder.parentId` says which of them lies
  beside a page folder: `sidecarsOfVolume` and `isInNamesake` (`cloud-sidecar-stamps.ts`) take that one first.
- **A held id says where a folder WAS.** It counts only after `whereIsFolder` has looked it up: it is there, is still
  named like the series, and it and every known folder above it have the name and the parent they were listed with.
  Anything else is a series that was renamed, moved or replaced since: its files are not this series', the
  listing says `moved`, and the next refresh lists in full (`movedInEpoch`: until a whole listing that BEGAN
  after that is in; one that was under way knows nothing of it). A folder that is gone or in the trash counts
  as empty. One that cannot be looked up fails the listing.
- The provider refuses (`PAGE_FOLDER`, `TARGET_EXISTS`) what would trash, move or overwrite a listed page
  folder, its series or a page. Never with `FOLDER_DELETE_REFUSED`: that has the files deleted one by one.
- The app sees only files it made (`drive.file`): a folder dropped in through Drive's own page is invisible.

**WebDAV and Bunko** (`providers/webdav/`). No flag of a server is used; a Bunko is listed like any other.

- `listLibrary` has two ways. Deep: one `Depth: infinity` PROPFIND, cut into entries while it arrives
  (`multistatus-scanner.ts`); page images are dropped as text. Shallow (`LibraryWalk`): `Depth: 1` on
  the root, each series, all of `history/` and folders of archives, 6 at once, never inside a page folder.
- A deep answer is broken off when page folders alone brought more than `pageEntryLimit` entries, and
  the walk takes over (`webdav_listing_mode:<server>`, `nextListingMode`). Only images of folders that ARE
  page folders count: a library of archives always gets its one request, byte for byte as before.
- The scanner finds boundaries and paths, nothing else. What an entry says is read by the webdav
  library's own parser, and `ListingParser.filename` must spell a path as `getDirectoryContents` does: a
  path is the identity of a file. An answer cut off half-way is a failed listing, never a short one.
- A junk folder (`isJunkFolder`, a NAS's `@eaDir`) that answers 403 to a `Depth: 1` listing is empty. Any other
  folder that cannot be read fails the listing, and with it every delete that asks for one.
- In the walk a folder stored as `nested` is entered at every listing and judged by what is in it now. A
  `pages` verdict is stored only under a stamp (ETag and date of the folder; a Bunko has only the date).
- Page requests are plain `fetch` with `cache: 'no-store'` (a Bunko lets the browser keep an image for a
  day, so a replaced page would stay the old one), no HEAD, no retry but one after a renewed token.
  Pages refused together share one renewal, and a late 401 never marks a newer password as refused.
- The provider itself refuses (`PAGE_FOLDER`) a delete, move or rename that names a listed page folder,
  a page or its series, since these servers have no trash. An upload onto a page that is there answers
  with its receipt when the size is the same, else `TARGET_EXISTS`. It knows only LISTED page folders:
  list the series first (`listSeriesFolder`).
- A sign-out and a sign-in can fall between two requests of one operation. A delete or rename keeps the client it
  began with: the rest goes to that account or fails, never to the next one.
- The upload core deletes a file before it sends it. For a page the provider has just asked whether its name
  is free, and says so (`nameIsFree`, `folderIsThere`): the core then deletes and makes nothing, and a page
  costs two requests. Pass them only right after such an answer.

**Whose pages these are** (`catalog/stream-scope.ts`).

- The scope is `streamScopeOf(provider)`, never `getStatus().accountScope`: Drive's is
  `google-drive:default` until the first upload. Null = not known yet: read and write nothing.
- `streamOf(volume)` is the only test of a stored `stream` marker. Never test `volume.stream`
  raw: another account or provider, or a folder that is gone, makes the marker void without
  changing the row.
- A sign-in the user starts while signed out calls `forgetStreamScope()`, and so does a sign-out,
  AFTER its purge (which needs the scope). Refreshing a session that is still signed in does not.
- A sign-in to another account without a sign-out purges the one before (`dropOtherAccounts`, started with
  the upkeep) once the active scope is known: on Drive that is after its listing, not at the sign-in.

**States.** A streamed volume is NOT installed: `metadata_only: true` plus `stream`.
`isVolumeInstalled` keeps its meaning and `needsDownload` stays true. Use `isStreamable` for "can
be read from the cloud" and `canOpen` for "may the reader open it" (`catalog/volume-state.ts`),
`downloadSourceOf` and `cloudBasePath` (`util/cloud-fields.ts`) for where its cloud copy is.

**Writes.** Only `catalog/stream-store.ts` writes or deletes `volumes` / `volume_ocr` for a stream,
and only while the row is absent or `metadata_only`, re-read inside its own transaction.

**The reader asks a `PageSource`** (`reader/pages/types.ts`), and never whether pages are streamed.
`peek` returns the SAME `File` while anything holds it: object URLs are keyed by identity.
`size(index)` is undefined only for an image-only page nobody has measured; `subscribe` fires when it
becomes known.

**What ends a stream's data** (`reader/pages/index.ts`). `dropStreamedPages(scope, path)`: after an
install or import saved the volume, or it was deleted here. `purgeStreams(scopes)`: a sign-out, on both
ways out of `provider-manager.ts` (`logout`, and the switch in `setCurrentProvider`), with the scope
taken before the provider's own logout. `relist(path)`: Drive's change feed saw a page change.

**Deletes, renames and uploads beside page folders** (`UnifiedCloudManager`, `page-folder-guard.ts`).

- Whose a sidecar is has one answer, `pageFolderUsing`; what an upload may replace,
  `pageFolderHarmedByUpload`. Never compare names yourself. Code that calls a provider past the
  manager (the upload worker, layer sync) asks them itself.
- A refusal is a `ProviderError` with code `PAGE_FOLDER` or `LISTING_FAILED` and a message for the user:
  show it as it is. Nothing was changed, unless the account went away half-way: its message says that the
  rest was left.
- **What the user named is settled once.** Folder and volume title as the cloud spells them (`spellingOf`) are
  looked up BEFORE the listing that a delete or a rename asks for (a rename without any list yet: after the first).
  After it only files of exactly those titles are touched, and none left means that nothing is. A second look-up
  by fold would take the neighbour (`vol 1` beside `Vol 1`, a double space, another unicode form) once the named
  one is gone.
- **Files that were shown and are not listed any more are not simply deleted.** `deleteManagedVolume` asks for each
  of them by its id first (`assertGone`): one that is still there was moved, and one that cannot be asked for is
  not known. Both are a refusal with a message.
- **Every delete, move and rename belongs to one sign-in.** `openLibrary(provider)` is taken before the first
  listing and handed down; `assertOpen` stands before each file and folder. Another provider, account or
  listing session (`ListingStore.session`, new with every sign-out) since then: the rest is left. Never ask
  `getActiveProvider()` again half-way. Drive names its account only once a listing has landed: the first name
  after null is still this library's. What was done is written into the cache only while the library is open
  (`cacheOf`), or it would change the list of the next account.
- Every delete of a volume or series lists that series afresh first and deletes nothing when that fails.
  The page folder may have come from another device since the last listing. When the listing says `moved`, nothing is
  deleted either: what the user named is something else by now. The exception is `deleteFile` (one
  archive by its id: a cloud-only volume, a duplicate), which takes that file and nothing beside it, and lists
  first only on a Bunko, whose server would take the sidecars too.
- A volume with both copies loses only its `.cbz`, and only once `holdsEveryPage` (`page-folder-complete.ts`)
  has counted the folder's pages against the `.mokuro`, the installed copy or `series.json`: an upload may have
  stopped half-way on any device. An empty page, or pages that together are under 0.9 of the archive's listed
  size, are a cut-off copy whatever the count says. `unknown` is refused like `no`. On Bunko over WebDAV it is
  always refused, because the server deletes the sidecars with it. A series with a page folder, or with a folder the listing cannot
  account for (`otherFolders`), loses its archives one by one, never the folder, and a volume with both copies
  stays whole; `pageFoldersKept` says how many stayed. Two archives of one path share their sidecars: one that
  is gone already is deleted.
- A volume with a page folder, and a series that holds one, are not renamed. The check is a fresh
  listing too, and nothing is renamed when none arrived (`listBeforeRename`).
- A rename is a copy and a delete on Local Folder. Where its disk takes both names for one file (`vol 1`, `Vol 1` on
  Windows and macOS) the delete would take the only copy: it is refused before the first write (`isSameFile`,
  `SAME_NAME`), by the manager for a volume and by the provider for any file or folder.
- Before a cover or `.mokuro` goes up, `lookForPageFolders` lists that series, whatever page folders are known
  already: another device may have made this one since. At most every 30 s; a listing that young is enough.
  A look that got no answer is none: nothing goes up, and the next upload asks again.
- An upload sends a sidecar beside a page folder only when none of its kind is listed. Only the layers of
  an archive are exempt: an edited layer replaces its own older file (`ocr-layers.md`).
- `cloudCopyOf(volume)` is for display and for "can I get this back"; `getCloudFile` and `existsInCloud`
  still mean the archive.
- `refreshListingFor(series)` lists the root, those series and folders the cache does not know; on Drive
  it reads the feed, and in a library without page folders it lists everything, as before. By default it
  asks anew; the metadata writers pass `maxAgeMs` and share answers. False = write nothing. A folder of the
  root that holds nothing the app lists is remembered (`nothingIn`) and asked again only by name.
- A listing that was asked for before a change of this device and arrives after it gets that change applied
  again (`listing-mutations.ts`), a scoped one too.
- `fetchAllCloudVolumes({ lookAgain: true })` belongs to "Refresh file list" and to nothing else.

**The catalog join** (`catalog/index.ts`, `cloud-library.ts`, `placeholders.ts`).

- `cloudLibrary` gives the join files and page folders of one listing in one emission. Never join
  `cacheManager.library` and `cloudFiles` separately: each emission is a pass over the whole library.
- An archive and a folder of one name are ONE volume with both. A folder alone is a volume without
  `cloudFileId`, `cloudPath` and `archive_size`: these are an archive's. `cloudPageFolder` is put on the
  joined copy, never on a row, and a marker that `streamOf` refuses is taken off the copy only.
- Which folder a row has: `pageFolderOfRow`. Which rows a folder has: `rowsOfPageFolder`. Same folds as
  archives; write no other match.
- Without a page folder in the listing, `generatePlaceholders` is called as before and nothing else runs.

**Opening a volume** (`catalog/open-volume.ts`).

- Every pick goes through `openVolume(volume, { atEdge })`, inside the click. The routed reader calls
  `ensureStreamOpen(uuid, signal)` for a volume that is not installed, shows `streamOpening`, and aborts
  the signal when the route leaves. It rejects after a failure and after an abort; only the first sets
  `streamOpening` to `failed`. Try again = call it again.
- A listed `.mokuro` that cannot be read is an error, never "image-only": that would store
  `mokuro_version: ''` over a volume that has text. Known text stays when newer text cannot be read.
- A row keeps its uuid, whatever the `.mokuro` says; the route follows when the uuid is another one.
- `commitStreamOpen` answers `installed: true` when an install came first: nothing was written, open that
  copy. It takes over the row of the same title, so there is never a stranded row to drop after it.
- Before the commit the account is compared again: after a sign-out nothing is put back.
- `saveVolume`, `removeVolumeFiles` and `deleteVolumeCompletely` end a stream themselves (marker, and
  `dropStreamedPages`). Do not call it after them.

**The page source and the page cache** (`reader/pages/**`; import from its `index.ts`).

- `load(i)` rejects at once on a page that is `failed` or `missing`, and while the source waits; only
  `retry` or a new view asks again. A reader that loads on every change would otherwise ask a broken
  server without end. States change by themselves: `subscribe`, never poll.
- The source lists its folder itself: at open (not when `page_locations.listed_at` is under 60 s old),
  on `relist`, and at most once a minute for a page answered 404. Local Folder's stored locations are
  never used: its scope is only a folder's name.
- `count` grows when pages are appended to an image-only folder. Any other change of the page order
  waits for the next open. With text, `count` is the `.mokuro`'s.
- One limiter per provider type for reading AND installing (`page-limiter.ts`), one slot kept free for
  a visible page. After a jump every slot can be held by pages already left: one visible page may then start
  above the limit, one at a time. `fetchPage` (`page-fetch.ts`) is the only caller of `PageAccess.readPage`: one request
  per page and version whoever asks, with the stall timer and the retries. A provider retries nothing.
  `listPages` cannot report bytes, so a listing gets 60 s in total.
- Pages without an answer do not stop the source. They are `doubted`, and one other page is asked once
  (`askAnother`), then, when that is silent too or there is none left to ask for, the folder's listing. Any answer,
  a refusal too, leaves the doubted pages alone `failed: server`; only without one the source waits as
  `unreachable`. A server that only hangs is therefore known two stalls later (20 s, a listing 60 s). Probes go
  round the pages, then the folder.
- Bytes are in Cache Storage (`streamed-pages-v1`) under random keys, named by the `page_cache` row. Only
  `open` and an install create a row. A page that arrives for a volume without one is thrown away, or
  a sign-out would be undone by a request that was still running. Eviction for space keeps the row,
  emptied: it carries the 30-day expiry of locations and text, for Local Folder too, whose pages are
  never kept.
- Bytes whose length is not the listed size are shown and not kept: under that description they would
  pass for the listed page for good.
- Rows are written once a second. No browser finishes an IndexedDB write that starts at `pagehide`, so
  what a row lacks then goes to localStorage (`page-notes.ts`) and into the row at the next open.
- An open volume holds a shared Web Lock (`streamed-pages:…`) and no tab evicts it. Installed pages
  (`installing_at`, 24 h) are outside the budget. From 85 % of the quota, or under 1 GB free, reading
  writes nothing more. Making room is part of `put`: ask `usable` before it and a full device never evicts.
- A sign-out is written down (`purge-debts.ts`) before the purge starts, and paid at the next start
  unless that account is back. `provider-manager.ts` takes the scopes BEFORE `provider.logout()`. A
  switch purges the previous provider's only: at a start the last scope can be the new one's.
- `startPageUpkeep()` runs once per app start, from the root layout.
- **A start without an answer is no sign-out.** When the server is down at the app's start, WebDAV and MEGA say
  `sessionPending`: pages and the opening of a volume then say `unreachable` at once, not "sign in".
  `resumeSession(type)` (`init-providers.ts`) signs in and does what the start would have done. The source's
  probe, `online`, "Try again" and `ensureStreamOpen` call it; nothing else has to reload the app.
- `service-worker.js` leaves a same-origin request with `Authorization`, or with `cache: 'no-store'` or
  `'no-cache'`, to the browser, except navigations and the app's own files. A GET of library content
  must carry one of these, or a library on the app's origin is kept in the worker's cache.

**The reader** (`views/ReaderView.svelte`, `components/Reader/page-source-view.svelte.ts`, `PageSlot`, `PageNotice`).

- `ReaderView` opens a volume that is not installed through `ensureStreamOpen`, and keeps `volumeId` empty until
  the uuid is final: `initializeVolume`, `checkPositionsOnOpen` and `startVisit` run once, under that one. An
  installed volume never waits for it, nor does an archive that is not here: a row without `stream` gets its
  screen at once, and only a listing that has a page folder for it changes that. What the catalog called
  installed is opened again when it turns out to be gone (it lags behind a removal).
- Components read pages through `PageSourceView`, the source as runes can follow it, never through `files`.
  An installed volume gets a new one with every change of its pages. A stream keeps ONE while the volume is
  open, however often its row or text is read again: it holds the pages.
- Two sets of sizes: `measured` has 0 x 0 for a page nobody has measured and decides spreads and turns;
  `pages` has a likely size instead and is for layout only. A guess in the first would split spreads.
- In a strip, new sizes go through `StripPlace`: one batch per frame, only while the strip rests, and the page
  being read keeps its place (`keepInPlace`), both ways: a page of another shape makes the strip itself wider or
  taller, and every page in its middle moves. The scroll event of that is no reading and turns no page.
- Only `setView` makes a page load. Ink, Anki and the image cache take what `peek` has. A strip calls it through
  `PageDemand` (`reader/page-window.ts`): while a jump runs, for the page it leads to and none that it passes.
- An install that ends while its volume is read swaps the source through `PageSourceView.handOver`: once the
  strip rests, and the page being read keeps its place. Until then the stream keeps the text it had: the
  installed copy's knows every size, and would move the strip where nothing holds it.
- Saved progress can lie past the last page (an image-only folder still being uploaded, or read further
  elsewhere). The reader SHOWS the last page there is and never saves that: only a turn moves the place.
- Such a folder can be finished and then grow. `finishedPages` in the progress says with how many pages it was
  finished, and `reopenGrownVolume` takes `completed` back when there are more. Volumes with text have neither.
  It belongs to ONE finish: a finish that has none was of the whole volume and never gets one, and whatever
  copies, restores or merges a finish takes it along. Known limit: an app from before it drops the field, so a
  finish that went through one may stay, and the two may each upload the record once more.
- **When a streamed volume is finished**, in every mode: its recorded place shows its last page, or it is left
  forward past its end, and that last page is here (`ready`) or never will be (`missing`). One that is `loading`,
  `waiting` or `failed` is neither.
  - The place shows the last page when it is that page, or when that page is the other half of its spread: in a
    two-page view, and in a strip when the last page stands whole on screen beside the page being read. The strip can
    rest there: Space goes by spreads in the horizontal one, and in the vertical one a short last page fits under the
    one before. Both strips report it (`wholePages`, `page-detection.ts`).
    So the second-to-last page alone, which finishes an installed volume, finishes none.
  - Once finished it stays so on the second-to-last page, in every mode: one page back takes nothing away, nor does
    the cover toggle, which moves the place by a page (`onlyMoves` of `updateProgress`). Further back takes a finish of the last minutes away, as of an installed volume. A strip passes that page as an end
    for a finished stream only (`handleContinuousPageChange`); an installed volume keeps the strips' own rule.
  - What brought it about makes no difference: a turn, the arrival of the page, opening the volume there, an install
    that took over while it was read. So `finishAtEnd` (`Reader.svelte`) is asked when that state begins and on
    leaving, never by a turn as such.
  - A place past the folder's last page is not its end: nothing finishes there, and leaving keeps the place.
  - Opening alone finishes nothing while another device can still prove to have read elsewhere since, or to have
    finished the volume itself: not before `positions.json` AND `volume-data.json` were asked for after the open and
    answered, or that failed (`unansweredOpen`, `positions/reader-open.ts`). A finish is stamped now, and would win.
    When only that holds it back, the reader asks for `volume-data.json` itself (`askWhetherFinished`), since no sync is
    due before the next turn. A turn, or leaving past the end, waits for nothing. Without a session or a listing
    nobody can be asked, so it waits for these.
  - **A finish on a place that another device reached is that reading's.** A position names a page and not whether
    the volume was finished, and that device's `volume-data.json` can come hours later. So the finish made here takes
    the time of that reading, leaves the record's stamp alone and tells nobody (`updateProgress`), after an adoption
    and after a Jump. A Jump knows more than a position does, the whole view that reading ended on (`PositionOffer.last`):
    when the last page was not in it, the finish is this device's own, now, and is announced.
    `positions/read-elsewhere.ts` knows such places; a turn here, or `volume-data.json` with that very reading in it,
    finished or not, ends that.
  - A finish lasts as an installed volume's does, and a look-up takes none back that the visit has brought home
    (`positions/visit.ts`): that one is announced at once, wherever the last page was seen. `startVisit` is told
    whether the volume is `streamed`; an installed one keeps no finish that way.
  - The table in `Reader.streamed.test.ts` ("when a streamed volume is finished") is this rule: change both.
- **Everywhere else only the stored flag says that a streamed volume is finished**, never the page: at N-1 or N the
  last page may not have come. `pageCountToFinish(volume)` (`util/volume-helpers.ts`) is 0 for it, and is what
  `isVolumeFinished`, "N / N" on a volume, the goals, the tracker, a jump and an adopted position judge a page by.
  Give it the catalog's own object. With 0 a jump or an adoption keeps the flag; another device's comes with
  `volume-data.json`, where of two records with one stamp the finished one wins. After a sign-out the marker is void (`streamOf`) and the row is judged by its page again.
- A page that is not here is a `PageNotice` of the page's size. Until every page on screen is here,
  `currentView` is null: no view, no time, no pause prompt. A page that arrives does not resume a paused timer;
  only a turn does (`openPages`).
- Turning past an end calls `openVolume(volume, { atEdge: true })`, which never downloads.
- Editing needs an installed volume. `enterEditMode` refuses for every way in.

**Uploading page folders** (`util/page-folder-upload.ts`), and backups beside them (`util/backup-queue.ts`).

- `queuePageFolderBackup` works in rounds: list the series and the folder, send what is missing. A resume, a
  retry and a second press are the same thing. Never send a page without that listing: a page whose answer
  was lost is there, and a Bunko refuses it the second time.
- Order: one page alone (it makes the folder; so does the first page of every subfolder), then 3 at once, then
  the cover, then the `.mokuro`. The last says that the upload is complete, so it never goes up while a page
  is missing.
- Nothing there is replaced. A page of the same name with another size, a page this volume does not have, an
  archive inside, two folders of one path: the upload stops with a message and changes nothing. Only on Local
  Folder an EMPTY page file is written again: a cut-off write leaves one.
- Sidecars go through `uploadMissingSidecars`, which asks `pageFolderHarmedByUpload`. No OCR layers: they are
  layer sync's.
- Pages go to the provider, never through the cloud manager or into the file cache. On Drive they go to the
  upload core with a prepared folder: `uploadFile` would look every folder up again for every page.
- At the end of a run one `refreshListingFor(series)`. A page folder alone writes no `series.json`.
- `isBackedUpAsPages` is the one test of "whole in the cloud as pages". A listing does not show that pages
  are missing, so an unfinished upload is noted in localStorage (`unfinished-uploads.ts`), with its account,
  until it is done. Another device cannot know it.
- Every sign-out cancels these uploads and waits for the requests under way (`cancelUploadsAtSignOut`, at most
  10 s), before the provider's own logout: the rest would go into the next account. Whatever sends a file for a
  page folder asks before EACH one whether the account is still the one it began in (`stopIfUnwanted`,
  `assertSignedInAs`), and WebDAV's `uploadFile` takes its credentials before its first request.
- "Backup to cloud" makes archives. The worker REPLACES sidecars, so `workerSendsSidecars` lists the series
  first (up to 30 s old) and keeps them from it when a page folder may use one of those names. If that listing
  fails, nothing goes up. A library without page folders is asked through `lookForPageFolders`.

**Installing a page folder** (`util/page-folder-download.ts`, `download-queue.ts`, `download-volume-repair.ts`).

- `queueVolume` takes both sources and prefers the archive. One page folder installs at a time, beside
  the archives, on the main thread; no worker is involved. The id of its row in the progress tracker is
  `downloadProcessId(volume)`.
- Pages come only through `fetchPageForInstall`: a kept page is not asked for again, and one that arrives is
  kept, so the next Download goes on from there. `endStream()` drops them AFTER the save, never before.
- All or nothing. A listed page that failed, arrived shorter than listed or is no image, a page the
  `.mokuro` names and the folder lacks, a listed `.mokuro` that cannot be read: nothing is saved. Nothing
  loads a page or a text later once the volume says it is installed.
- `uuidToInstallUnder` picks the uuid, for an archive too: a volume with a page folder, or one that was
  streamed, keeps its row's. Another volume's row, or an install that came meanwhile, is never written over.
- Images are stored under the name of the page that `matchPages` gives them, because the import's own match
  is another one and could pair them otherwise than the stream did.
- An install from a page folder writes nothing to the cloud: no sidecar, no `series.json`, no description.

**The controls** (`util/page-folder-controls.ts`; volume items, cards, series page, cloud page, settings).

- No word, button or tooltip about streaming on a volume with an archive alone. Test it with
  `isStreamable(volume)` on the volume the catalog join handed down, never on a raw row: only the join
  knows whether a stored marker counts. `components/__tests__/streaming-controls.test.ts` pins both halves.
- A pick calls `openVolume`, inside the click. The badge says "Streams from …" only while a pick opens
  (`streamOpenMode`); the link points at the reader either way, and a click for a new tab is left to it.
- What changes by itself inside a link that opens a volume (the cover) takes no pointer events: Firefox makes no
  click of a press whose element is replaced before the release.
- "Can this be downloaded now" is `isDownloadable`: an archive or a LISTED page folder. A marker alone is a
  memory of an earlier listing. The process of a folder install is `download-<volume uuid>`.
- `cloudFiles` is silent when only folders change. What shows page folders depends on `listedPageFolders`.
- "Backed up" for a delete means an archive; for "Backup remaining" an archive or whole pages
  (`isInCloudAsPages`). A volume or series with page folders alone has no delete. Every question before a
  delete says what stays (`folderStaysNote`, `pageFoldersStayNote`), and a refusal that is known already
  (`archiveDeleteRefusal`, `seriesRenameRefusal`) is said instead of the question. These are for the user;
  the cloud manager decides.
- The line of kept pages (`KeptPages.svelte`) keeps its height while empty, and never widens its row or card.
- No "not here" badge (`DownloadBadge`) on a volume that a pick opens: its own button is the download.
- "Refresh file list" learns from the listing's emission whether it worked, on Drive from the time of the last
  listing: Drive publishes nothing when nothing changed, and no cache reports its error.
- A cover is claimed under `cloudPath`, else the folder's path. A stored row names neither, so a surface that
  reads its row again passes `cloudPageFolder` and `stream` on from the volume it was given.

**Settings** (`settings/misc.ts`): `streamOpenMode`, `streamAhead`, `streamCacheMB`. The defaults
(`open`, `auto`, `auto`) must work untouched; an unknown stored value falls back to them.

**In a real browser** (`e2e/streaming-*.spec.ts`, helpers `streaming.ts` and `page-folder-operations.ts`).

- Every page of the fixtures has its own colour: assert WHICH image is shown (`expectPage`), not that one is.
  Count requests in `stub.log`; `snapshot` compares entity tags, so the same bytes written again show.
- A new delete or rename of the cloud manager gets a line in `operationsOn`, which both WebDAV and Local
  Folder run, with the folder listed and with the folder added after the listing.
- `fixtures/archive-library-requests.json` holds the requests of an archive-only library before streaming.
  How `history` is first listed is left out: it races the library's listing there too.
  A change that means to alter them records it again: put the older `src/` in place, run the "requests of
  develop" tests with `RECORD_REQUESTS=1`, and store what they print. Never record it from this code to pass.
- WebKit needs the stub on a real port (a route does not see its preflight), a stored profile and a larger
  quota; `openApp` and the `test` of `helpers/streaming.ts` see to that. With under 1 GB free, as in a private
  window, reading keeps no page there.
- "Sign in" on a page goes through `reconnectProvider`. A provider that needs a form (WebDAV, MEGA) gets it on the
  cloud page through `signInAsked`: a sign-out first would delete the kept pages.
