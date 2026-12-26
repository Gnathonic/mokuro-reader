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
- **Beside an archive too, the `.mokuro` may be the archive's**, and only a page inside makes the folder a
  volume. Drive, OneDrive and shallow WebDAV look: once where there are pages, at every listing where there
  are none. Without that look a folder of chapters would vanish from the list, and its neighbour's
  rename and delete be refused, for people who have no page folder at all.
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

- OneDrive does not enter a folder with its `.mokuro` and no archive beside it, or with a stored `pages` whose stamp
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
- megajs writes a new name into its tree before it asks, and keeps it when the request fails: rename through
  `renameNode`, which has the tree loaded again then. Else a second try finds the file renamed already.
- MEGA pages download through `downloadMegaPage`, never `node.download()`: that one cannot be aborted
  and retries for minutes.
- Local Folder reads the names of every folder on every listing and calls `getFile()` only for listed
  files, never for a page. No date, no stamp, no verdict stored. A file or folder that another program deletes
  meanwhile is left out, and then the root is read once more: an unplugged disk has nothing either, or left an
  empty folder where it was, and that listing fails, as with any other error. `listSeriesFolder` and `listRoot` leave nothing out: deletes go by them.
- **On Android (`worksCallsOffOneByOne`; a laptop with a touch screen is none) every Local Folder call is slow and they
  run one after another**: `getFile()` about 7 ms, a read 15 ms, a lookup by name 10 to 300 ms, growing with what
  the folder holds. Count the calls of a change, not the bytes.
- **There the reader's calls come before those of the listing** (`filesystem/folder-calls.ts`), because no call can be
  taken back. Everything somebody waits for runs through `calls.urgent` (the list `URGENT` and `pages`), as a whole,
  and waits for nothing. `listLibrary` asks `calls.background` before every single call, never from within urgent
  work: one at a time, and none while urgent work runs. After 5 s of waiting it goes on for 5 s, so that a long backup
  does not stop it; with the root, one call that takes seconds in a large library, it waits up to 30 s.
- **In the middle of a page no call of the listing starts, also when it is its turn** (`calls.page`), nor between the
  reader's look into a page folder and its first page (`calls.names`, 10 s at most). `readPage` has the bytes read in that
  call, or they would come after the listing. They take several steps, and each would wait for another call of the
  listing: with 1.6 cores a page turn stood still for 3 s. While pages are read without a break the listing gets one
  call after each, so an install makes it take about twice as long.
- Elsewhere calls run side by side, and nothing waits. A new method that reaches the disk goes into `URGENT`. Work that
  reads through a library file by file, like the `series.json` backfill, awaits `provider.whenIdle?.()` before each.
- `listPages` with `namesOnly` (the reader: opening, the page source; an install) gives Local Folder's pages `size: 0`
  and no date, which `sameVersion` takes for the same page: no version was told, and the sizes stored earlier stay. An
  upload, a "complete" check and an export need the real ones: never `namesOnly` there. The other providers have sizes
  in their listing and ignore it. That there is no room for an install is then told by the save, and a page that
  another program has cut short by the time it is opened is stored as it is.
- `KeptHandles` (`filesystem/kept-handles.ts`) keeps series and volume folders and the pages of the last 4 page folders,
  per root handle: every sign-in and folder change brings another root, so nothing is carried over. A page is then
  one `getFile()`. Who asks for a folder that is
  being looked up waits for that answer. A handle that fails is looked up once more from the root (`viaKept`), and that answer counts. What the
  provider itself writes, renames or deletes calls `forgetHandles`, which drops that path and what is below it, not the
  folders it is in: another lookup of those is what costs. Writing goes by paths, never by kept handles.
- `renameFolder` reads the old folder only, and finds it by reading names (`listExactly`): a lookup by name would take
  another spelling for it on a case-insensitive disk.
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
  that holds images alone is not the series' and says nothing.
- One folder can hold several series. Archives that lie loose in the reader folder are the series `mokuro-reader`. A
  listing says `shared` where the folder is not the series' alone: a file the app lists lies deeper in it, or a
  `mokuro-reader` does (a library of its own, whose files are listed as its own: nothing else tells of it), or it goes
  deeper than was looked. Then only the files directly in it go, one by one, never the folder. The provider's own folder delete
  refuses the reader folder, and a series in more than one folder. MEGA tells of a library in a series folder through
  `otherFolders`, and its folder delete refuses a series that is not in the library it writes to.
- Two folders of one name are one series, so two files can have ONE path. `PageFolder.parentId` says which of them lies
  beside a page folder: `sidecarsOfVolume` and `isInNamesake` (`cloud-sidecar-stamps.ts`) take that one first.
- **A held id says where a folder WAS.** It counts only while `isInPlace` says that it and every known folder above it
  have the name and the parent they were listed with; else it holds nothing of this series. One that cannot be looked
  up fails the listing.
- When a listing of one series lacks an archive the cache had, the next refresh lists in full (`archiveLeftInEpoch`,
  until a whole listing that BEGAN after that is in): the feed moves only what the cache holds.
- The cache and `filed` must agree on what an archive is (`fileKind`), or a delete of what is shown is refused for ever.
- The provider refuses (`PAGE_FOLDER`, `TARGET_EXISTS`) what would trash, move or overwrite a listed page
  folder, its series or a page, by the exact name: `old` beside `Old` is another series. Never with `FOLDER_DELETE_REFUSED`: that has the files deleted one by one.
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
- On a plain server the upload core deletes a file before it sends it. For a page the provider has just asked whether its name
  is free, and says so (`nameIsFree`, `folderIsThere`): the core then deletes and makes nothing, and a page
  costs two requests. Pass them only right after such an answer.

**Whose pages these are** (`catalog/stream-scope.ts`).

- The scope is `streamScopeOf(provider)`, never `getStatus().accountScope`: Drive's is
  `google-drive:default` until the first upload, and Local Folder's is the folder's name, which two folders can
  share (released versions keep layers and covers under it). Null = not known yet: read and write nothing.
- Local Folder's is the id stored beside its handle (`libraryId()`, `filesystem/handle-store.ts`), with the folder it was
  made for: a tab that still runs a released version stores another folder and leaves the id. Picking the same
  folder again keeps it, but not after a sign-out, nor when there was no space to store it. So one folder can have
  several ids in the course of time, and what outlives a sign-out may not rely on it (`unfinished-uploads.ts`).
  It is known without the permission, so what was streamed shows and opens at
  once after a reload (`countingScope`). **The id allows to show and to open, never to write:** what is in the folder can
  have changed. Deletes, renames, uploads and sync wait for `cacheManager.hasListing()` or look themselves. Another id
  behind the provider (another tab picked another folder) drops the listing at once (`cacheManager.forgetLibrary`).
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
Whose an archive, main, cover or layer is, and every collision, overwrite and retry, is ruled by `ocr-layers.md`
(from "A volume rename (`renameVolumeFiles`) writes in a fixed order" to "Whose files a lookup found"). This adds:

- Whose a sidecar is has one answer, `pageFolderUsing`; what an upload may replace,
  `pageFolderHarmedByUpload`. Never compare names yourself. Code that calls a provider past the
  manager (the upload worker, layer sync) asks them itself.
- What a delete or rename looks through for a volume's files is `volumeFilesIn`: the series folder without the files
  a page folder uses. So no rule there can pick one, move it or delete it.
- A refusal (`isRefusal`) is a `ProviderError` with code `PAGE_FOLDER`, `LISTING_FAILED` or `FILE_LEFT` and a message
  for the user: show it as it is, never as a count of failures. One in the middle of the delete of a series is thrown
  once its other volumes were tried.
- **A delete takes what the screen showed, or nothing.** Every delete lists the series afresh first
  (`checkBeforeDelete`). When that fails, or lacks an archive that was shown for that volume or series (the same file
  under the same path), nothing is deleted; the fresh list replaces the shown one, and the user reads that it has
  changed (`listChanged`). Nobody asks where it went: it is not what was agreed to. A volume's files are then
  picked again from the fresh list (`getSweepableCloudFilesForVolume`), and its archives must be the shown ones: one that
  came since, perhaps under the same name, stops the delete like one that is gone. A second try goes by the fresh
  list. One limit, as before streaming: the delete of a whole series takes archives that came since with it.
  `deleteFile` (a cloud-only volume) and `deleteFiles` (the duplicates of a series) take those files and nothing
  beside them, by the same rule: the copy that is to stay must still be there too, or nothing goes. One `fileId`
  listed twice is ONE file. A spare copy of an archive goes whatever its page folder lacks: the copy that stays is
  as whole.
  A folder inside a series (`Fate/Zero`, a title from before slashes were taken out) is replaced
  where the series is filed (`replaceFolderInStore`), or each file in it would be listed, and deleted, twice.
- **Every delete, move and rename belongs to one sign-in.** `openLibrary(provider)` is taken before the first
  listing and handed down; `assertOpen` stands before each file and folder. Another provider, account or
  listing session (`ListingStore.session`, new with every sign-out) since then: the rest is left. Never ask
  `getActiveProvider()` again half-way. Drive names its account only once a listing has landed: the first name
  after null is still this library's. What was done, an upload too, is written into the cache only while the library
  is open (`cacheOf`), or it would change the list of the next account. Nor is a `series.json` put together from its
  listing written then. On Local Folder every step of one rename is in the folder it began in.
- A volume with both copies loses only its `.cbz`, and only once `holdsEveryPage` (`page-folder-complete.ts`)
  has counted the folder's pages against the `.mokuro`, the installed copy or `series.json`: an upload may have
  stopped half-way on any device. An empty page, or pages that together are under 0.9 of the archive's listed
  size, are a cut-off copy whatever the count says. `unknown` is refused like `no`, and so is a `.mokuro` that arrives
  and cannot be read: the message names it. On Bunko over WebDAV it is always refused, because the server deletes the
  sidecars with it (`assertArchiveMayGo` has both checks). A series
  with a page folder, or with a folder the listing cannot account for (`otherFolders`), loses its archives one by
  one, never the folder, and a volume with both copies stays whole; `pageFoldersKept` says how many stayed, and
  `otherFoldersKept` that such a folder did: the user is told both. Two
  archives of one name share their sidecars, which go with the first. A cover, main or
  layer of no archive stays, though no card shows it: it can belong to a subfolder that stays.
- **A listing can land in any `await`, and has new records of the same files.** Compare a file by its `fileId`,
  never by its record, and ask what a file is of its name or of the list it came from, never of a later one:
  a layer missing there would pass for a main, and be deleted.
- A volume with a page folder, and a series that holds one, are not renamed. The check is a fresh listing, and no
  file is renamed when none arrived (`listBeforeRename`). No volume gets a name, for itself or a layer, that a page
  folder has or uses, whatever `overwrite` says: that answer was about a backup (`assertNoPageFolderAt`, asked with the
  other checks before the first write of a volume or a series).
- Before a cover or `.mokuro` goes up, `lookForPageFolders` lists that series, whatever page folders are known
  already: another device may have made this one since. At most every 30 s; a listing that young is enough. The sidecar
  backfill does it before each task for the upload worker, and then asks once more what is missing.
  A look that got no answer is none: nothing goes up, and the next upload asks again.
- An upload sends a sidecar beside a page folder only when none of its kind is listed. Only the layers of
  an archive are exempt: an edited layer replaces its own older file (`ocr-layers.md`).
- **Layer sync:** an installed volume without an archive pulls its layers with the folder's name as stem; a streamed
  one pulls none. Only a volume with an archive pushes or publishes, and never to a name that is a page folder's main
  text (layer `5` of `Vol 1`, folder `Vol 1.5`). A layer file a page folder uses is never deleted (`deleteOneCopy`): a
  delete here answers `'kept-shared'` and the tombstone hides it on this device. It goes by the list this device has:
  a page folder made since then is not seen, and the layer goes. That tombstone lasts, so a second folder
  of the series that does not list the file never spends it (`listedInTwin`).
- `cloudCopyOf(volume)` is for display and for "can I get this back"; `getCloudFile` and `existsInCloud`
  still mean the archive.
- `refreshListingFor(series)` lists the root, those series and folders the cache does not know; on Drive
  it reads the feed, and in a library without page folders it lists everything, as before (Local Folder does
  not: a whole listing is minutes on a phone). By default it asks anew; the metadata writers pass `maxAgeMs` and share answers. False = write nothing. A folder of the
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
- Without a listing, a volume with stored text and locations opens at once. Any other waits for the first listing; one that
  failed is started again (`listAgain`), so "Try again" does something. In Local Folder, whose listing takes long, it
  comes from its series alone (`ownSeries`, by `listSeriesFolder`). That answer goes into no cache: `hasListing()` stays
  false. The series is spelled as the root lists it, never as the link does: a disk that ignores case finds any
  spelling, and a marker with that path is in no listing. On Android a name finds its own spelling alone
  (`findsExactNames`), and the root is read only when it finds nothing: that takes about 45 ms per folder in it.
- What Local Folder opened without a listing is checked when the first one is in, without a call of its own
  (`whenOutdated`): with another `.mokuro` than the stored text's the reader opens it again, and without that page
  folder too: it says then that the volume is not here. So it does at once, and after a listing too, when the
  permission came for another folder, picked in another tab. Known limit: until then the old text stands over the new
  pages, and a volume finished in that time stays finished.
- A listed `.mokuro` that cannot be read is an error, never "image-only": that would store
  `mokuro_version: ''` over a volume that has text. Known text stays when newer text cannot be read.
- A row keeps its uuid, whatever the `.mokuro` says; the route follows when the uuid is another one.
- `commitStreamOpen` answers `installed: true` when an install came first: nothing was written, open that
  copy. It takes over the row of the same title, so there is never a stranded row to drop after it.
- Before the commit the account is compared again: after a sign-out nothing is put back.
- `saveVolume` (one that replaces an installed volume too), `removeVolumeFiles` and `deleteVolumeCompletely` end a
  stream themselves (marker, and `dropStreamedPages`). Do not call it after them.

**The page source and the page cache** (`reader/pages/**`; import from its `index.ts`).

- `load(i)` rejects at once on a page that is `failed` or `missing`, and while the source waits; only
  `retry` or a new view asks again. A reader that loads on every change would otherwise ask a broken
  server without end. States change by themselves: `subscribe`, never poll.
- The source lists its folder itself: at open (not when `page_locations.listed_at` is under 60 s old),
  on `relist`, and at most once a minute for a page answered 404. Stored locations are used meanwhile. In Local Folder
  a page's own bytes correct the size stored for it.
- An image-only Local Folder volume has no sizes at first: the source reads them from the pages (`measure`), nearest to the view
  first, one at a time and only while no page is loading, and tells the reader once a second. They are stored, so once.
- `count` grows when pages are appended to an image-only folder. Any other change of the page order
  waits for the next open. With text, `count` is the `.mokuro`'s.
- One limiter per provider type for reading AND installing (`page-limiter.ts`), one slot kept free for
  a visible page. After a jump every slot can be held by pages already left: one visible page may then start
  above the limit, one at a time. `fetchPage` (`page-fetch.ts`) is the only caller of `PageAccess.readPage`: one request
  per page and version whoever asks, with the stall timer and the retries. A provider retries nothing.
  Only Local Folder's `listPages` reports that it is at work, so elsewhere a listing gets 60 s in total.
- Local Folder's limit is 1 on Android (a page that is waited for starts beside the one that runs, and more of those would
  be worked off before it) and 4 elsewhere. A read of it that takes over 1 s gives its slot back: one that hangs must not stop
  the pages after it.
- Local Folder does not tell the size of a page, so nothing shows that a file is still being written, or was
  written again. Bytes that are no image are therefore read once more after 500 ms, "Try again" is offered for them, and
  leaving the page and coming back asks again. A page not found, but still listed, is read once more before it is `missing`.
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
  taller, and every page in its middle moves. The scroll event of that is no reading and turns no page. Sideways, a
  page that gets its own size while it stands where a turn puts it is put there again (`isCentred`).
- Only `setView` makes a page load. Ink, Anki and the image cache take what `peek` has. A strip calls it through
  `PageDemand` (`reader/page-window.ts`): while a jump runs, for the page it leads to and none that it passes.
- An install that ends while its volume is read swaps the source through `PageSourceView.handOver`: once the
  strip rests, and the page being read keeps its place. Until then the stream keeps the text it had: the
  installed copy's knows every size, and would move the strip where nothing holds it.
- The row of a volume that is only images has the pages its folder has: every listing of the open volume tells it
  (`saveLocations`, `stream-store.ts`).
- Saved progress can lie past the last page (an image-only folder still being uploaded, or read further
  elsewhere). The reader SHOWS the last page there is and never saves that: only a turn moves the place. In a strip
  only a page before the last two is one: it can come to rest on either of those by itself (a tall last page leaves
  the one before it in the middle).
- **A streamed volume is finished exactly as an installed one: by its place**, on the last page or the one before it
  (`isVolumeComplete`), in every mode, here and on every other surface. Whether those pages are here makes no
  difference. Write no other test for a streamed volume.
- What comes late finishes nothing and moves no place: a page, or a size that lays a strip out anew.
- A folder that is only images may still be uploading (`mayGrow`, `volume-state.ts`): finished at the end it has now, it
  can grow. Its page count is passed on as `{ soFar }` (`PageTotal`), a plain number is final. Whatever finishes one (a
  turn, a Jump, an adopted position) stores the count it was judged by, `finishedPages`. Volumes with text have neither.
- **One rule judges that count, `judgedByPages`** (`settings/volume-data.ts`). Every write that knows the page count goes
  through it, and the open reader does (`reopenGrownVolume`). There are more pages now: that finish was one of a part. It
  goes with its date, also when it was paged back in, and the place stays. A place beyond that part and at the end now
  was brought from a device that read on: it is a finish of its own, dated by that place.
- **It takes back that finish alone.** `finishClearedAt` is then the date of it, never now (`sync-files.md`): another device
  may have read to the real end, and its record may still be to come. For the same reason a finish with a count is only
  borrowed once a position moved a closed volume (`finishByPosition`): nobody has counted its pages then.
- The count belongs to ONE finish (`FINISH_FIELDS`): a finish without it was of the whole volume and never gets one, one of
  more pages keeps its own, and whatever copies or merges a finish takes it along. Of two copies of one finish the lower
  count holds, and none beats both. Known limits: an app from before it drops the field, so a finish that went through one
  may stay. A device that still shows only the part, and comes to its end after another one read the whole, has the
  newer finish: it wins, and is taken back when the folder is listed.
- A sideways strip that is moved by hand to the end of a streamed volume reports the last page or the one before it,
  whatever their shapes (`detectPageToTheEnd`, `page-detection.ts`). Its middle does not: a last page wider than two
  screens never has its centre on screen, and behind short pages the middle one is further back. Whatever moves it by
  hand calls `movedByHand`, `touchmove` anywhere on the screen too: a browser scrolls it without a pan of ours, also
  from a button over it. An installed volume keeps the plain detection.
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
- Only a listing says that every page is there, never what this run sent: another device can take pages away meanwhile.
  Then the upload waits for a listing that lags, and ends with a message (`PagesGone`); it does not send them again by
  itself, or a slow listing would get them twice.
- Nothing there is replaced. A page of the same name with another size, a page this volume does not have, an
  archive inside, two folders of one path: the upload stops with a message and changes nothing. Only on Local
  Folder an EMPTY file (page, cover or `.mokuro`) counts as none and is written again (`isCutOff`): a write that
  was cut off leaves one. One that failed takes it away itself (`removeIfEmpty`).
- Sidecars go through `uploadMissingSidecars`, which asks `pageFolderHarmedByUpload`. No OCR layers: they are
  layer sync's.
- Pages go to the provider, never through the cloud manager or into the file cache. On Drive they go to the
  upload core with a prepared folder: `uploadFile` would look every folder up again for every page. Each folder is
  looked up once in a run, in the one above it (`driveFolder`), and a listed volume folder never, for its id is known:
  Drive's search may not find a new folder yet, and would make a second. After a failed upload the next round asks anew.
- At the end of a run one `refreshListingFor(series)`. A page folder alone writes no `series.json`.
- `isBackedUpAsPages` is the one test of "whole in the cloud as pages". A listing does not show that pages
  are missing, so an unfinished upload is noted in localStorage (`unfinished-uploads.ts`), with its account,
  until it is done. Another device cannot know it. A note of a Local Folder with another id may be about this one: it
  counts until this folder was seen to have every page (`done`), and stays for the folder it was made in.
- Every sign-out cancels these uploads (and the archive backups) and waits for the requests under way (`cancelUploadsAtSignOut`, at most
  10 s), before the provider's own logout: the rest would go into the next account. Whatever sends a file for a
  page folder asks before EACH one whether the account is still the one it began in (`stopIfUnwanted`,
  `assertSignedInAs`), and `uploadFile` of WebDAV and OneDrive takes its credentials once, before its first request.
- "Backup to cloud" makes archives. The worker REPLACES sidecars, so `workerSendsSidecars` lists the series
  first (up to 30 s old) and keeps them from it when a page folder may use one of those names. If that listing
  fails, nothing goes up. A library without page folders is asked through `lookForPageFolders`. The account and the
  listing's `session()` are noted first and compared after every listing of the series, so that no list of the next
  account decides.
- **A backup goes to the folder it was queued for, or nowhere.** Another device may have made the series in another
  case since, and where names ignore case the files of `s/` are those in `S/`. So a page folder in ANY spelling of the
  series that shares the volume's names counts. When it is not in the queued folder, the root and the series are listed
  anew. If the root shows both folders, the backup keeps its own: where names respect case, `S/` is another series.
  Else it is refused before anything is sent (`uploadToOtherSpelling`). The user presses again, and that backup is
  queued for `S/`, because the list is new. When `S/` has an archive of the volume too, the app offers no backup of it
  any more: the message says that it is backed up there, and no upload failure stays. Without such a page folder a
  backup to `s/` goes on.
- Ask the root itself which folders there are, never the list: a receipt for `s/Vol 1.cbz` stands there for a folder
  `s`, also where the store put the file in `S/`. For the same reason an archive's receipt is not taken where a page
  folder lies in another spelling of the series (`noteUploadedArchive`): the series is listed instead, or the next
  backup would be queued for `s/` again. Not on Drive, where names respect case. A receipt goes
  only into the list of the `session()` its upload began in: a sign-in can fall into the upload or into that listing.
- The text and cover go up before the archive and not again, so its upload must not take them away. A mokuro-bunko
  deletes them with an archive (from 0.5.0 the text of a page folder `Vol 1.5` too, as a layer of `Vol 1`): there the
  upload core never deletes before a PUT (`webdavReplacesInPlace`, `cloud-sync.md`). A plain server deletes the
  archive alone.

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
- **An install from Local Folder reads each file ONCE.** To Android every read is another open, of a slice and of a
  stored file-backed Blob too: an archive read page by page took 400. So an archive goes through the worker's
  `filesystem-core.ts` like a cloud download, and the text and the cover through `readWhole`. The pages do too, but only
  where the provider says that every read waits for the one before (`PageAccess.oneByOne`, from
  `worksCallsOffOneByOne`): on desktop the save copies the files itself, in about half the time.
  The install says for each page whether it wants a copy (`whole` of `readPage`), and the provider makes it. Two copies
  of each made an import on a tablet an eighth slower, and copies nobody counts go past `COPIED_BYTES`.
  Ask that flag, never the provider's name.
- **That save does not notice a page that is written while it copies**, and stores a part of each version. So every page
  is looked at once more after it (`checkSaved` of `saveVolume`; 20 ms for 90 pages), and when one was changed the save
  is taken back: the volume's row is what it was, or none. An import of a picked folder does the same, and one of a
  picked archive looks at the archive, once for each volume in it. What is looked at is the file itself, not a copy that a private window
  stores in its place. The look goes by the date the browser saw when it was given the file; Firefox notices only one
  that became shorter. Neither a download nor a folder's import does it on Android, where each look is a slow read: a download has its pages in memory there, except those past
  `COPIED_BYTES`, and an import keeps that gap.
- Where there is no scratch space (private window) an archive is unpacked from the file itself. So it is, once and
  after everything was let go of, when there was no room for the copy or anything failed in unpacking or saving:
  a full disk has a dozen names (`NotReadableError`, `UnknownError`, ...), so none is asked for. The queue does it,
  not the worker, because the archive is in memory then, and counted as that. The second try gets the very File of
  the first: one written anew since then fails to be read, instead of becoming another volume.
- **On a full disk `FileSystemSyncAccessHandle.write` throws nothing in Chrome**: it returns its error code as an
  unsigned number (4294967288). Only 1 to as many bytes as were given are bytes written (`archive-scratch.ts`).
- **An archive that cannot be read, or was written anew meanwhile, fails the install or import**, and so does a page
  folder's page or text that is gone before the save (`ArchiveUnreadableError` in `archive-limits.ts`, the one class
  for it, with the words the user reads). It never counts as a missing page and is not tried again. In an import, only a
  page lost in the app's own scratch copy is, once the picked file has proved to be readable; a download follows the
  rule above. The browser goes by the file's date, but only when it opens the file: hence the one byte read at the end.
  A full device says so itself: no page is read again to find out why that save failed.
- A damaged entry is left out and the rest installs. An archive of which no page at all can be unpacked is refused
  (`noReadablePages`), by the reader on disk and by the worker in memory alike.
- What the row of a download says goes through `downloadRow` (`util/download-progress.ts`), and only once it happens.
  It is drawn at most 4 times a second, and nothing on it is animated in every frame: that costs an install from a
  page folder half its speed on Android.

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
  the cloud manager decides. The cloud copy of an installed volume with `missing_pages` may be the only whole one:
  no control of the volume, and no removal from the device, offers to delete it (`offersCloudDelete`); the series page's
  own cloud delete names such volumes in its question (`volumesWithMissingPages`).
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
- Local Folder says "Allow access" instead: Chrome asks for the permission again after a reload. The start could not
  list the library then, so `reconnectProvider` starts it (`listAndSync`) when there is none. The reader stood there before
  that tap and could not ask for fullscreen, so `signInAgain` does.
- `localStorage.stuck` in the Local Folder spec holds the library's listing back: what must not wait for it is tested so.
