# Streaming volumes

Part of the agent instructions for this repository: `CLAUDE.md` lists this file. Read it
in full before changing or reviewing code in this area.

A **page folder** is a volume the cloud stores as a plain folder of images,
`<Series>/<Volume>/`, with its `.mokuro[.gz]` and cover BESIDE the folder. The reader reads
it page by page without installing it. Design:
`docs/superpowers/specs/2026-12-22-streaming-volumes-design.md`.

**What exists.** The contract: types, recognition, listing store, tables, settings, scope. No
provider lists page folders yet, so users see none. A body that throws `notBuilt(...)`
(`util/not-built.ts`) is a signature whose owner is named in its file; grep for `notBuilt`
before calling anything here.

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

**Whose pages these are** (`catalog/stream-scope.ts`).

- The scope is `streamScopeOf(provider)`, never `getStatus().accountScope`: Drive's is
  `google-drive:default` until the first upload. Null = not known yet: read and write nothing.
- `streamOf(volume)` is the only test of a stored `stream` marker. Never test `volume.stream`
  raw: another account or provider, or a folder that is gone, makes the marker void without
  changing the row.
- A sign-in the user starts while signed out calls `forgetStreamScope()`, and so does a sign-out,
  AFTER its purge (which needs the scope). Refreshing a session that is still signed in does not.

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

**Owners** where the design's plan (9.1) names none: `provider-manager.ts` is WP4's (the purge),
`catalog/page-folder-verdicts.ts` is done. `refreshListingFor`, `cloudCopyOf` and `lookAgain` are typed
in `LibraryManager` and not yet on `UnifiedCloudManager`: WP3b builds them. After an upload, WP8 calls
`refreshListingFor([series])`; it cannot build a `PageFolder`, whose id most receipts do not name.

**Settings** (`settings/misc.ts`): `streamOpenMode`, `streamAhead`, `streamCacheMB`. The defaults
(`open`, `auto`, `auto`) must work untouched; an unknown stored value falls back to them.
