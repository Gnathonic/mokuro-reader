# Streaming volumes

Status: built. `docs/agents/streaming.md` has the rules that hold; where this document says otherwise,
it is the plan as it was. Base: `origin/develop` at v1.12.2. Revised after two reviews; every finding was
checked in the code first, and section 10 lists what was refused. No measurement was run for this
document: every number marked (E) is an estimate from the stated assumption, and section 2.8 lists
what must be measured before the matching constant is fixed.

## 0. What this is

The owner's words decide the scope:

> It's a folder instead of an archive. It supports all storage providers, not just bunko. All the real
> work for this is reader side. Caching and loading remote images. Expiration of local pages,
> downloading for offline. User controls. File listing optimization so the exploded list doesn't tank
> sync events.

A **page folder** is a volume stored as a plain folder of page images:

```
mokuro-reader/
  <Series>/
    <Volume>/            001.jpg 002.jpg … (the page folder)
    <Volume>.mokuro[.gz]                   (beside the folder, where it sits for a .cbz; optional)
    <Volume>.webp | .jpg | .jpeg           (the cover, same place; optional)
```

Picking such a volume opens it at once. The reader saves where each page lives, fetches pages as they
are needed, keeps them for a while, and can still install the whole volume for offline reading.

Fixed by the lead, not reopened here: no manifest, no server help, nothing new on a server; all five
providers; pages are fetched as authenticated `File`s through one page source, never as remote URLs in
CSS or `<img>`; a streamed volume is `metadata_only` plus a marker; `isVolumeInstalled` and
`needsDownload` keep their meaning; page locations get their own table; existing users' data and
`.cbz` behaviour do not change.

Words used below: **listing** = a listing of the whole library. **Look** = one request that asks what one
folder holds. **S** = series folders, **V** = volumes, **F** = page folders, **N** = images in a
folder, **M** = pages in its `.mokuro`.

### 0.1 Shared types

These are the contract between the work packages (section 9). WP1 commits them first.

```ts
// util/sync/provider-interface.ts
interface PageFolder {
  provider: ProviderType;
  folderId: string; // Drive / OneDrive id, MEGA handle; WebDAV and Local Folder: the path
  path: string; // '<Series>/<Volume>', spelled as the provider spells it
  modifiedTime?: string;
  stamp?: string; // opaque; moves when a direct child was added or removed, where the provider tells
}
interface PageFile {
  name: string; // path inside the page folder, forward slashes
  id: string; // provider id, or the path
  size: number;
  modifiedTime?: string;
  revision?: string; // Drive md5Checksum, OneDrive cTag, WebDAV etag, MEGA handle; Local: none
  width?: number; // when the provider's listing tells (Drive, OneDrive), or learnt from the bytes
  height?: number;
}
interface LibraryListing {
  files: CloudFileMetadata[]; // what listCloudVolumes() returns today, minus images in page folders
  pageFolders: PageFolder[];
}
interface SeriesListing extends LibraryListing {
  otherFolders: string[]; // subfolders that are neither a page folder nor hold archives: never delete over them
}
interface PageAccess {
  readonly concurrency: number;
  listPages(folder: PageFolder, opts?: { signal?: AbortSignal }): Promise<PageFile[]>;
  readPage(
    folder: PageFolder,
    page: PageFile,
    opts?: { signal?: AbortSignal; onBytes?: () => void } // onBytes: bytes arrived, resets the stall timer
  ): Promise<Blob>;
  reconnect(): void; // called inside a click; the provider's existing sign-in / permission action
}
// SyncProvider gains (listCloudVolumes() and listFolder() stay as they are; listFolder still serves history/):
//   listLibrary(opts?: { lookAgain?: boolean }): Promise<LibraryListing>;
//   listSeriesFolder(series: string): Promise<SeriesListing>; // that folder only
//   listRoot(): Promise<{ files: CloudFileMetadata[]; folders: string[] }>; // direct children only
//   readonly pages: PageAccess;

// util/sync/cache-manager.ts
library: Readable<{ files: Map<string, CloudFileMetadata[]>; pageFolders: Map<string, PageFolder[]> }>;

// util/sync/unified-cloud-manager.ts
refreshListingFor(seriesTitles: string[]): Promise<boolean>; // 2.9; false = still stale, write nothing
fetchAllCloudVolumes(opts?: { refreshIndexes?; fromChangeFeed?; lookAgain?: boolean }): Promise<void>;
cloudCopyOf(volume): { archive?: CloudFileMetadata; pageFolder?: PageFolder };

// types/index.ts, VolumeMetadata
stream?: { account_scope: string; provider: ProviderType; path: string }; // persisted marker
cloudPageFolder?: PageFolder; // session only, set by the listing join, never persisted

// util/cloud-fields.ts
cloudBasePath(v): string | null; // '<Series>/<Volume>' as the cloud spells it, archive or folder
downloadSourceOf(v): 'archive' | 'folder' | null;

// catalog/stream-scope.ts
streamScopeOf(provider: SyncProvider): string | null; // null = not known yet: write and read nothing
streamOf(v: VolumeMetadata): { scope: string; path: string } | null; // the one test of a marker

// catalog/stream-store.ts, the only code that writes or deletes `volumes` / `volume_ocr` for a stream
commitStreamOpen(input: StreamOpenInput): Promise<{ uuid: string; installed: boolean }>;
dropStreamText(scope: string, paths: string[]): Promise<void>;

// catalog/open-volume.ts
openVolume(v: VolumeMetadata, opts?: { atEdge?: boolean }): void; // a pick, inside the click
ensureStreamOpen(uuid: string, signal: AbortSignal): Promise<{ uuid: string } | 'not-streamable'>;
streamOpening: Readable<{ uuid: string; state: 'connecting' | 'opening' | 'failed'; error?: string } | null>;

// reader/pages/
openPageSource(v: VolumeMetadata, data: VolumeData): PageSource; // 3.1
fetchPageForInstall(folder: PageFolder, page: PageFile, signal: AbortSignal): Promise<File>;
cachedPages: Readable<Map<string, { pages: number; bytes: number }>>; // by path, active account
freeStreamedPages(): Promise<number>; // bytes freed

// util/page-folder-upload.ts
queuePageFolderBackup(volumes: VolumeMetadata[]): void; // 6.5
```

**A `PageFolder` never enters the file cache and is not a `CloudFileMetadata`.** Nothing that takes a
file (`deleteFile`, `renameFile`, `downloadFile`, `getCloudFile`) can be handed one, so the type
checker, not care, keeps today's delete and rename paths away from page folders.

### 0.2 States of a volume

| State                    | Row                                        | `isVolumeInstalled` | `needsDownload` | `isStreamable` | `canOpen` |
| ------------------------ | ------------------------------------------ | ------------------- | --------------- | -------------- | --------- |
| Installed                | full                                       | yes                 | no              | no             | yes       |
| Archive in the cloud     | placeholder or `metadata_only`             | no                  | yes             | no             | no        |
| Page folder, not opened  | the same, decorated with `cloudPageFolder` | no                  | yes             | yes            | yes       |
| Streamed (opened before) | `metadata_only` + `stream`                 | no                  | yes             | yes            | yes       |

In `catalog/volume-state.ts`:

- `isStreamable(v)` = `needsDownload(v) && !!(v.cloudPageFolder || v.stream)`
- `canOpen(v)` = `isVolumeInstalled(v) || isStreamable(v)`

**One test decides whether a persisted `stream` marker counts**: `streamOf` in the new
`catalog/stream-scope.ts`. Two places use it: the join in `volumesWithPlaceholders`
(`catalog/index.ts`), which removes a dead marker from the joined object, and the reader, which reads
raw rows and never sees that join. The marker counts when its `account_scope` is the active one and,
once a listing has loaded, the folder is still in it. Before the first listing it counts when its scope
is the last active one (localStorage `stream_last_scope`). The row is not rewritten.

**The scope is `streamScopeOf(provider)`, not `getStatus().accountScope`.** Drive's status says
`google-drive:default` until something calls `ensureReaderFolder`, normally the first upload, and then
changes in mid-session. Pages stored under the first name would be lost under the second, and
`default` is the same for two accounts. `streamScopeOf` takes Drive's reader folder id from the listing
itself (`drive-files-cache.ts`), and answers null before that. Nothing is ever stored under a
`:default` scope. A sign-in the user starts clears `stream_last_scope` until the listing names the
account. `cloud_covers` keeps using the status scope as today.

`isCatalogVisible` (`util/cloud-fields.ts`) accepts `isStreamable`; `cloudFileId` stays for archives
only.

### 0.3 New tables

`catalog/db-schema.ts` takes the next free version (5 today; whoever merges second renumbers). It
lists every existing store unchanged, adds three, and has no upgrade function.

| Table            | Key                                            | Row                                                                                                            | Read when                      |
| ---------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `page_folders`   | `[account_scope+path]`                         | `stamp`, `verdict` (`pages` / `nested`), `looked_at`. About 150 bytes. Never written for Local Folder.         | all of an account, per listing |
| `page_locations` | `[account_scope+path]`                         | `folder_id`, `provider`, `listed_at`, `pages: PageFile[]`. About 25 KB for 200 pages.                          | one, when a volume opens       |
| `page_cache`     | `[account_scope+path]`, index `last_opened_at` | `bytes`, `last_opened_at`, `installing_at?`, `pages: { [name]: { key, size, modified, revision, cached_at } }` | one per open; all by the sweep |

They are separate because their readers are: a listing must not deserialize 1000 page lists to learn
1000 verdicts, and storing a page must not rewrite the locations. Bytes are in none of them (4.1).

A streamed volume's OCR goes into the existing `volume_ocr` table, so character counts and the reader
use the code they use now. One existing reader takes a `volume_ocr` key as "installed":
`matchLibraryVolumes` in `import/library-series.ts` (:84-93). It must read `volume_files` keys instead,
or importing a volume that was streamed before is offered as "already installed". An image-only stream
has no `volume_ocr` row; `loadCurrentVolumeData` makes its pages from `page_locations`.

## 1. Recognition

New pure module `util/sync/page-folders.ts`, no provider or Dexie imports, used by all providers.

### 1.1 The rule

A folder is a **candidate** when it is a direct child of a series folder (exactly two segments below
`mokuro-reader`), is not under `history/`, and its name is not ignored. Ignored: a leading `.` or `@`
(`@eaDir`), `#recycle`, `__MACOSX`, `_ocr` (mokuro's own per-page JSON).

Every provider gives the same answer for the same library:

1. **An archive or a `.mokuro` inside it, at any depth: `nested`.** It is not a volume and is listed as
   today, on every listing. A plain subfolder does not make a folder `nested`: `Vol 1/ch1/001.jpg` is a
   page folder.
2. **`<name>.mokuro` or `<name>.mokuro.gz` beside it, whose stem folds equal (`foldStem`: NFC + lower
   case): a page folder, no request.** Normal mokuro output is always this case.
3. **Else, at least one image inside: a page folder.** A cover beside it (`<name>.jpg`) is no proof: a
   folder `Extras/` full of archives may stand beside `Extras.jpg`, and those archives are listed today.
4. **Else it is not shown.** An empty or leftover folder never becomes a card.

Who can answer 1 and 3 without asking:

- **MEGA** and **WebDAV in deep mode** hold the whole tree: always, for free.
- **Drive** sees every archive and `.mokuro` in its first query: 1 is free. For 3 it needs one look: a
  `files.list` with `pageSize: 1` for an image in that folder.
- **OneDrive** and **WebDAV in shallow mode** need one look for both, and only for a folder without a
  `.mokuro` beside it. The look walks the subtree as today's listing does.
- **Local Folder** reads names, which is cheap: it looks on every listing and stores nothing.

A look's verdict is stored in `page_folders` with the folder's stamp, and asked again only when the stamp
moves. Any listing, look or page listing that sees an archive inside a candidate stores `nested`, and a
stored `nested` overrules rule 2, so a library does not change when WebDAV goes from deep to shallow.
**"Holds no image" is never stored**: not every server moves a folder's date when a file is added, and a
folder that was looked at too early would stay hidden for good. `lookAgain` (the "Refresh file list" button,
6.3) ignores all stored verdicts. Stamps: WebDAV `getetag` + `getlastmodified` of the collection; OneDrive
`lastModifiedDateTime` + `childCount`; Drive `modifiedTime`.

Accepted limit, on OneDrive and shallow WebDAV only: a folder with a `.mokuro` beside it that ALSO holds
archives is taken for a page folder until it is opened once, when the page listing finds the archive and
stores `nested`. See section 10.

### 1.2 What leaves the listing, and the guards behind it

- Images inside a page folder are dropped from every listing. Images inside a `nested` folder and
  loose images directly in a series folder stay as they are today.
- `groupSeriesSidecarFiles` (`metadata/cloud-sidecar-stamps.ts`:75) groups by basename at ANY depth,
  so `Series/Vol 1/Vol 2.jpg` can become Vol 2's cover today. It must take only files exactly two
  segments deep. The same guard goes into the folded fallback of `getManagedCloudFilesForVolume`
  (`unified-cloud-manager.ts`:902), which compares the last segment at any depth: with a page called
  `Vol 1.jpg` it could be told to delete or rename a page. Both are fixed even where the listing
  already filters: a change feed or an upload can add an entry the filter did not see.
- An image directly in a series folder whose stem matches neither an archive nor a page folder stays
  an unclaimed file, as today. An image directly under `mokuro-reader`, or a page folder there
  (`mokuro-reader/X/001.jpg`), is not a volume; that is unchanged.

### 1.3 "Vol 1.5" and layers

`classifyMokuroSidecar` reads `Vol 1.5.mokuro` as layer `5` of `Vol 1` when only `Vol 1.cbz` exists.
The set of volume stems becomes `.cbz` stems ∪ page-folder names, and rule 1 (a sidecar whose whole
stem is a volume is that volume's primary) then gives the right answer: with a folder `Vol 1.5/`,
`Vol 1.5.mokuro` is its primary, and `Vol 1.hayai.mokuro` is a layer of `Vol 1/`. With no page folder
the result is identical to today, so the name-rule vectors shared with Bunko do not change. Callers
build the set through one helper, `volumeStemsOf(files, pageFolders)`.

Known and not fixable here: v1.12.2 and Bunko still read `Vol 1.5.mokuro` as layer 5 of `Vol 1.cbz`.
The page-count check on layers refuses it unless the two volumes have the same number of pages.

### 1.4 Drive's flattening

`placeFile` (`drive-files-cache.ts`) files everything as `<immediate parent>/<name>`. For a page folder
that would make `Vol 1/001.jpg`, a series called "Vol 1". With the folder map:

- a file whose parent is a page folder is dropped (`null`);
- `.cbz` placement stays `<parent>/<name>` for existing libraries;
- a `PageFolder`'s path is built from the folder map (`<series folder>/<name>`), and only for a folder
  whose grandparent is the reader's root.

`deleteSeriesFolder` on Drive deletes `seriesFiles[0].parentId`, permanently. With flattened entries that
can be the wrong folder. Section 7 stops using it.

### 1.5 Page formats, nesting, both copies, half uploads

- A page is a file whose extension is in `IMAGE_EXTENSIONS` (`import/types.ts`: jpg, jpeg, png, webp,
  gif, bmp, avif, tif, tiff, jxl), at most 3 folders deep in the page folder, at most 5,000 per volume,
  ignored names skipped. The listed MIME type decides nothing; the bytes do (3.6). `listPages` makes
  one request for the folder and one more per subfolder it meets.
- **Matching pages to images.** `matchFilesToPages` requires EVERY page to match and otherwise falls
  back to file order, so one missing image shifts all later pages against their text. Streams get
  `matchPages<T>(items, pages): { items: (T | undefined)[]; missing: number[] }`: the same four name
  strategies, the one with most matches wins, unmatched pages are missing. File order is used only when
  no name matches at all and N equals M. Local volumes keep the current function.
- **`<Volume>.cbz` and `<Volume>/` both exist: one volume.** The archive is its identity, its backup and
  its install source. The folder MAY be streamed: the placeholder or row simply also gets
  `cloudPageFolder`. The uuid is the same, from the shared `.mokuro` or, image-only, from the
  `<series>/<volume>` path.
- **Image-only folder** (no `.mokuro`): opens as an image-only volume, natural sort, `mokuro_version: ''`.
- **Half-uploaded.** It is shown as soon as it is recognised. With a `.mokuro`, pages not there yet say
  so (6.4) and the folder is listed again on every open until N ≥ M. Without one, it opens as image-only
  with the pages it has; pages appended later show up, and the `.mokuro` is taken when it arrives without
  losing the reader's place (3.4).
- **Two page folders of one path** (Drive and MEGA allow it): the newest `modifiedTime` is used, then the
  smaller id. The other is left alone, and the deduplicator must leave both alone (section 7).

## 2. Listing

### 2.1 The bill today and the bill to avoid

Library used throughout: V = 1000, S = 100, 200 pages per volume, each with `.mokuro` and cover.

- As archives: 1000 `.cbz` + 1000 `.mokuro` + 1000 covers + 100 `series.json` + 100 folders + about 10
  root files = **3,210 entries**.
- As page folders, listed naively: 1000 folders replace the archives and 200,000 images come on top =
  **203,210 entries**.
- As page folders, listed as below: **3,210 entries** again.

Bytes per entry: WebDAV 0.6 KB of XML (from the Bunko report); Drive 0.35 KB, OneDrive 0.25 KB, MEGA
0.3 KB (E).

| Provider                  | Archives today                | Folders, naive         | Folders, this design         |
| ------------------------- | ----------------------------- | ---------------------- | ---------------------------- |
| Drive                     | 4 requests, 1.1 MB            | 204 requests, 71 MB    | 6 requests, 1.1 MB           |
| OneDrive                  | 101 requests, 0.8 MB          | 1,101 requests, 51 MB  | 101 requests, 0.8 MB         |
| MEGA                      | 1 tree load per listing, 1 MB | 1 per listing, 61 MB   | 1 per session, 61 MB         |
| WebDAV, `Depth: infinity` | 1 request, 1.9 MB             | 1 request, 122 MB      | 101 requests, 2.0 MB         |
| WebDAV, no infinity       | 101 requests, 2.0 MB          | 1,101 requests, 122 MB | 101 requests, 2.0 MB         |
| Local Folder              | 101 folders, 3,110 `getFile`  | 1,101 folders, 202,110 | 101 folders, 2,110 `getFile` |

Two rows are not "the same as today" and are stated as such: WebDAV goes from 1 request to 1 + S on
servers that allow infinity, and MEGA's tree always contains every node.

Memory and CPU after the listing: `pageFolders` is 1000 small objects in its own store, joined once per
listing. The file map, the signature in `cloudFiles`, the placeholder pass and the backfills see the
same number of entries as for 1000 archives.

### 2.2 Rules for every provider

- `listLibrary()` returns volumes from the folder alone. **No sync ever lists the inside of a known
  page folder.** Its pages are listed when the volume is opened or installed.
- **One store, one emission.** Each provider cache keeps files and page folders in one state and
  publishes `{ files, pageFolders }` in one `set`, under the existing `beginListing` token, so one listing
  causes one placeholder pass. `volumesWithPlaceholders` derives from `cacheManager.library`; two stores
  set one after the other would run the whole catalog twice, the first time with new folders joined to
  old files. `cloudFiles` stays as a view of the files half, with the same Map identity when only
  folders changed. The join runs when EITHER half is non-empty: today's `$cloudFiles.size > 0`
  (`catalog/index.ts`:368) would hide a library that holds nothing but image folders.
- A failed or aborted listing leaves the store as it was.
- **`listSeriesFolder` is not `listFolder`.** `listFolder` walks the whole subtree (on WebDAV with
  `Depth: infinity`) and returns only syncable files, so on a series with 100 page folders it transfers
  20,000 entries, and it cannot say that a subfolder or a png page exists. `refreshSeriesFolder` (a
  finished server OCR job), `refreshListingFor` (2.9) and the delete guard of section 7 use
  `listSeriesFolder`: direct children, plus the inside of `nested` folders.

### 2.3 Google Drive

Now: one account-wide `files.list` query, `'me' in owners and trashed=false`, 1000 per page.

1. **Q1**: `'me' in owners and trashed=false and not mimeType contains 'image/'`. It returns folders,
   `.cbz`, `.mokuro`, JSON and history. For this library 2,210 entries = 3 requests. The start token of
   the change feed is still taken before the walk.
2. From Q1's folder map, compute F and **P**, the folders that can hold covers: every folder that
   directly holds a `.cbz` or `.mokuro`, and every parent of a page folder.
3. **Covers**, choosing the cheaper query without a flag:
   - F = 0: `'me' in owners and trashed=false and mimeType contains 'image/'`. An all-archive library
     pays one request more than today at most.
   - F > 0: run the same query, but stop once it has cost more pages than ⌈P/40⌉ and switch to
     `mimeType contains 'image/' and trashed=false and ('<p1>' in parents or … 40 of them)`, 4 queries
     in parallel. When 200 × F is plainly larger than 1000 × ⌈P/40⌉, start with the batches.
     Here P = 100: 3 queries of about 333 covers = 3 requests. One page folder among 1000 series: the
     plain query (2 requests) wins over 25 batches.
4. If Drive refuses the batch query as too complex, halve the batch and remember the size for the
   session.
5. One look (1.1) per candidate folder that has no `.mokuro` beside it and no stored verdict, 4 in
   parallel. They join the listing before it is published.

The worst ordinary case is one volume per series. S = V = 1000: 4,010 entries in Q1 = 5 requests, plus
1000 / 40 = 25 cover batches = **30 requests**, against 6 for the same library as archives. It is paid at
every app start, because the feed position lives in memory. M10 measures it; if it takes more than
3 seconds, the listing is published after Q1 and the covers follow as one second emission.

**Listing one folder:** `'<folderId>' in parents and trashed=false`, fields
`id,name,mimeType,size,modifiedTime,md5Checksum,imageMediaMetadata(width,height,rotation)`. One request
per 1000 pages, and the sizes of image-only pages come with it.

**Change feed.** Every page image is one change, so uploading one 200-page volume is 200 changes and
uploading the whole library is 200 feed pages.

- A changed file whose parent is a known page folder is dropped. If that volume is open, the page
  source is told to list it again.
- A changed folder is applied to the folder map, which can create, move or remove a page folder.
- An image whose parent is unknown waits until the whole feed is read (the folder's own change is
  normally in it); then `resolveUnknownParents` runs once per distinct parent, at most 20, else a full
  listing.
- `MAX_CHANGE_PAGES` (13) was chosen as "what a full listing costs". It becomes the request count of the
  last full listing, at least 4 and at most 13, because a full listing is now cheap.

**The `drive.file` scope.** The app sees only files it created or was granted. So a mokuro folder the
user drops into Drive with the web page or the desktop client is **invisible** to the reader, whatever
we query. Two things follow.

- **Getting page folders there.** The reader uploads them (6.5); that is why 6.5 is in the first release:
  without it "supports all storage providers" would not be true for Drive. A Bunko set up with the same
  Google Cloud project can write them too. Whether the Picker grants a picked folder's children is not
  established (M4), and nothing depends on it.
- **Not destroying what we cannot see.** `removeDirectoryIfEmpty` asks for the folder's children, gets
  the ones the app may see, and then calls `files.delete`, which is permanent and recursive. Every series
  rename and every volume move ends there. A user who dropped `Vol 5/` into `One Piece/` on the web and
  then renames the series in the reader loses it for good. The flaw exists today; streaming gives people
  a reason to hit it. Fix in WP0: section 7, first row.

Anything that uploads pages to Drive must send a true `image/*` type. The provider's `uploadFile` today
sends `application/x-cbz` for every extension it does not know, png included; such a page would come
back in Q1 and defeat the query. As a safety net Q1 results with an image extension and a page-folder
parent are dropped too.

### 2.4 OneDrive

Unchanged walk, 1 + S requests, 6 at a time (`walkInto`). A child folder of a series folder is not
walked when a `.mokuro` in the same answer matches it, or when `page_folders` holds `pages` for its
stamp. **Listing one folder:** `children` with
`$select=id,name,size,lastModifiedDateTime,cTag,file,image&$top=999`; the `image` facet carries width
and height when OneDrive has computed them.

### 2.5 MEGA

megajs loads the whole account tree, every node, and there is no smaller request. What the design can
do is not repeat it:

- **One load per session.** Today each ordinary listing calls `reinitialize()`, a full reload. When the
  tree has more than 20,000 nodes AND the server-change stream is running (`stopServerChanges` set,
  the test `statFile` already uses), `listLibrary`, `listSeriesFolder` and `listRoot` read the live tree. It
  reloads when the stream is down, on "Refresh file list", and once 24 hours have passed. At or below
  20,000 nodes nothing changes for existing users.
- **CPU.** `listCloudVolumes` builds a path for every node by walking its parents. It gets a memo
  `parent handle → kind and path`, and an image whose parent is a page folder is skipped before any
  string is built. Classifying folders is one pass over the nodes.
- **Honest limit.** 200,000 pages are about 61 MB of JSON and a key decryption per node at every sign-in
  or app start. If M6 shows that a phone cannot do it, the settings page must say that large page-folder
  libraries are not for MEGA on phones; no request plan fixes it.

**Listing one folder:** the node's `children`, no request.

### 2.6 WebDAV

Two modes, chosen by the reader from what it sees:

- **Deep**: one `Depth: infinity` PROPFIND, as today, read differently.
- **Shallow**: `Depth: 1` on `mokuro-reader`, `Depth: 1` on each series folder, the walk of `history/`
  as today, and the inside of `nested` folders. Never inside a page folder. 6 at a time.

A server that refuses infinity (`webdav_depth_infinity:<server>` = `0`) is always shallow, which is
today's fallback walk minus the page folders.

**The deep read must not hold 122 MB.** `getDirectoryContents` buffers the text and parses all of it.
Instead: `client.customRequest` with `method: 'PROPFIND'`, `Depth: infinity` and no body (as the library
does now; a body needs a `Content-Type` that a strict CORS list may refuse), then read `response.body`
as a stream. A small scanner cuts it at `<…:response>` boundaries, whatever the namespace prefix, and
reads only the `href`. A response three or more segments deep, outside `history/`, with an image
extension is counted and set aside under its folder. At the end the folders are classified; what was set
aside for page folders is dropped unparsed, and what was set aside for `nested` folders is kept, because
those images are listed today. The kept responses are parsed by the package's own `parseXML`/`parseStat`
inside the original root element, so nothing about names, dates or etags is interpreted anew. If the
scanner finds no boundary in the first 64 KB, the whole answer is parsed as today.

**Switching.** One PROPFIND costs roughly what 40 page entries cost: 40 × 0.6 KB = 24 KB, about 10 ms at
20 Mbit/s, and one of 6 parallel requests at 60 ms is also about 10 ms (E). So the page entries allowed
in a deep answer are `limit = min(20000, max(6000, 40 × S))`, with S from the previous listing. The upper
bound is memory: 20,000 entries are 12 MB of text held at once.

- The scanner stops the download (abort) as soon as it has counted more than `limit`. That sync
  continues with a shallow walk. Finding out costs 3.6 to 12 MB, once.
- The result is stored per server in localStorage (`webdav_listing_mode:<server>`: mode and S). A
  library with no page folders never leaves deep mode.
- After a shallow walk with F × 200 ≤ `limit` / 2, the next listing goes deep again. The factor of two
  keeps it from flapping.

No flag from the server is used, and a Bunko is treated like any other server. Bunko can answer an
infinity request gzipped from a 120-second cache, so the wire cost of 122 MB is far smaller there; the
parse and the memory are not, and those are what the switch protects.

**What a listing costs.** S = 100: 101 requests, about 1 second at 60 ms. S = 1000 with one volume each:

| State                                      | Cost of one listing                                          |
| ------------------------------------------ | ------------------------------------------------------------ |
| Archives today                             | 1 request, 5,010 entries, 3.0 MB                             |
| Just below the limit (20,000 page entries) | 1 request, 15 MB, about 6 s at 20 Mbit/s (E)                 |
| Above it                                   | 1,001 requests, 3.0 MB, about 10 s at 60 ms, 6 at a time (E) |

The last row is worse than today's single request. It is acceptable only because it is paid at app start,
on connecting and on "Refresh file list", and by no sync event (2.9). A per-folder cache keyed by the
collection's etag could shorten it later; it is not in the first version because an in-place overwrite
of a file does not move the folder's stamp on every server, and a stale listing here means wrong backups.

**Listing one folder:** PROPFIND `Depth: 1`, 200 entries = 120 KB raw.

### 2.7 Local Folder

`listDirectoryTree` does not enter page folders. A look reads names only, never `getFile()`, and runs on
every listing. **Nothing about Local Folder is trusted across sessions**: its account scope is only the
folder's name, so two libraries both called `mokuro-reader` share it. No verdict is stored, no page is
cached, and stored locations are never used without listing the folder again first, which is a local
read. **Listing one folder:** iterate names, then `getFile()` for size and date, 16 at a time; pages are
read as slices of real files, so image sizes are read from their first bytes (`readImageSize`) at once.

### 2.8 Must be measured

| Id  | What                                                                                                                  | Decides                                |
| --- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| M1  | Drive accepts `not mimeType contains 'image/'`, and an all-archive library gets the same set as today                 | 2.3 step 1; blocks the Drive part      |
| M2  | How many `in parents` terms one Drive query takes                                                                     | the batch of 40                        |
| M3  | The MIME type Drive stores for avif and jxl uploads                                                                   | Q1's safety net                        |
| M4  | Whether the Picker grants a picked folder's children under `drive.file`                                               | nothing; a second way into Drive (2.3) |
| M5  | Time and peak memory of a deep PROPFIND with 3k, 20k and 200k entries, old parser and scanner, desktop and phone      | 6000, 40 and 20,000                    |
| M6  | MEGA tree load with 200k nodes: time, heap, on desktop and phone                                                      | 2.5's limit and 20,000                 |
| M7  | Shallow walk of S = 100 and S = 1000 against a real Bunko and a plain Apache                                          | concurrency 6                          |
| M8  | Peak memory of installing a 200 MB page folder on Android                                                             | 5.2                                    |
| M9  | Cache Storage: write and read of 1 MB pages in Chromium, Firefox and WebKit, also with the origin at 85% of its quota | 4.1                                    |
| M10 | Drive with S = V = 1000 page folders: time of the 30 requests                                                         | 2.3, one emission or two               |
| M11 | Bunko: whether deleting `<Volume>.cbz` removes the shared `.mokuro` and cover while `<Volume>/` exists                | section 7, delete an archive           |

Tests guard the arithmetic: each provider gets an op-count test with 20 series × 10 volumes × 50 pages
that fails when a listing or an event of 2.9 makes more than the planned requests, or when
`pageFolders`/`files` hold an image from a page folder.

### 2.9 What each event costs

The owner's concern is sync events, not listings. In this app they are different things: a progress sync
lists nothing (Drive reads its change feed). But `ensureFreshCloudListing` runs a FULL listing before
writing `series.json` or `catalog.json` whenever the last one is over 30 seconds old, and so do a rename
and the end of a backup run. Only Drive has a cheaper way today. With 1000 series on shallow WebDAV,
tagging three of them a minute apart would cost 3,000 PROPFINDs, and past 60 seconds
(`LISTING_TIMEOUT_MS`) the write is dropped with only a debug line.

**`refreshListingFor(seriesTitles)`** replaces the full listing at those four places:

1. Drive: the change feed, as today.
2. Others: `listRoot()` once, then `listSeriesFolder` for each named series and for each folder the root
   shows and the cache does not know. The results replace those folders' entries (`replaceFolderEntries`),
   the root files, and drop folders that are gone. Everything else stays as cached.
3. Root and folder answers are reused for 30 seconds and shared by a burst, like the listing today.

That is enough for both writers: `series.json` is built and pruned from its own folder only, and
`catalog.json` needs to know which series exist and what the cloud's copy of the file is, both in the root.
(A series whose last archive another device just deleted keeps its name in `catalog.json` until the next
full listing; the file holds names only.)
**It is used only while the library holds a page folder.** An archive-only library keeps today's
requests exactly.

Listing requests per event, for V = 1000 volumes as page folders (S = 100 / S = 1000):

| Event                                   | Drive          | OneDrive        | MEGA        | WebDAV                     | Local Folder     |
| --------------------------------------- | -------------- | --------------- | ----------- | -------------------------- | ---------------- |
| App start, connect, "Refresh file list" | 6 / 30         | 101 / 1,002     | 1 tree load | 101 / 1,001 (2.0 / 3.0 MB) | 101 / 1,001 dirs |
| Progress sync, page turn                | 1 feed read    | 0               | 0           | 0                          | 0                |
| One fact edit (both files)              | 1 feed read    | 2 / 3           | 0           | 2 (85 / 610 KB)            | 2 dirs           |
| Opening a volume never opened before    | 1              | 1               | 0           | 1 (120 KB)                 | 1 dir            |
| Installing one volume                   | 1 + 1 feed     | 1 + a fact edit | 0           | 1 + a fact edit            | 1 + 2 dirs       |
| One finished server OCR job             | 1 feed read    | 1               | 0           | 1 (19 / 2.4 KB)            | 1 dir            |
| Renaming a volume into another series   | 1 feed read    | 3 / 4           | 0           | 3                          | 3 dirs           |
| End of a backup run over k series       | 1 full listing | 1 + k           | 0           | 1 + k                      | 1 + k dirs       |

MEGA's zeros hold while its change stream runs; otherwise each is one tree load. Drive's backup run keeps
its one full listing as today. Subfolders and stale stamps add their looks.

## 3. The page source

### 3.1 API

New folder `reader/pages/`. The reader components talk to one interface and do not know where pages
come from.

```ts
type PageState =
  | { kind: 'ready'; file: File }
  | { kind: 'loading' }
  | { kind: 'waiting'; reason: 'unreachable' | 'sign-in' } // the whole source waits
  | { kind: 'failed'; reason: 'server' | 'refused' | 'not-an-image' } // this page only
  | { kind: 'missing' }; // the folder has no image for this page

interface PageSource {
  readonly streamed: boolean;
  readonly count: number;
  peek(index: number): File | undefined; // synchronous
  state(index: number): PageState;
  load(index: number): Promise<File>; // rejects with a typed PageError; never caches a rejection
  setView(view: { visible: number[]; direction: 1 | -1 }): void;
  retry(index?: number): void; // no index: every waiting or failed page
  subscribe(listener: (index: number) => void): () => void;
  dispose(): void;
}
```

- `LocalPageSource` wraps `matchFilesToPages(files, pages)`. Every page is ready at once. An installed
  volume renders through it with the same `File` objects as now.
- `StreamPageSource` is built from `page_locations`, `PageAccess` and the page cache.

**Stable identity.** `reader/blob-urls.ts` keys object URLs by Blob identity, so a second `File` for the
same page means a new URL and a flash. The source keeps strong references for the pages in its window
(at most 64 MB beyond the visible pages) and a `WeakRef` for every `File` it ever handed out. While
anything on screen holds the `File`, `peek` returns that same one.

### 3.2 Order, concurrency and abort

One **page limiter** per provider, shared by the open volume and by page-folder installs, with four
levels: visible, ahead, behind, install.

| Provider     | At once | Note                                                                            |
| ------------ | ------- | ------------------------------------------------------------------------------- |
| Drive        | 4       | its `downloadConcurrencyLimit`                                                  |
| OneDrive     | 4       | same                                                                            |
| MEGA         | 4       | below its 6; decryption is on the main thread                                   |
| WebDAV       | 5       | below its 8: HTTP/1.1 gives 6 connections per host, and progress sync needs one |
| Local Folder | 4       | same                                                                            |

- One slot is always kept for visible pages: ahead, behind and install together use at most limit − 1.
- `setView` recomputes the wanted set: visible pages; then A pages in reading direction; then 2 behind.
  A is "Pages to load ahead" (6.3): Auto = 10, or 3 on mobile data. In a spread, both pages are visible.
  In the continuous modes the visible set is `PageWindow`'s near set, ordered by distance.
- Ahead pages that do not fit the 64 MB in memory live only in the page cache and are read back from
  there. **When nothing can be written to the cache** (setting off, no Cache Storage, too little space)
  A is at most 3 and loading ahead stops when the 64 MB are full; otherwise pages that were dropped
  would be downloaded again on every turn.
- Requests for the same page share one promise, whoever asks (reader, ink prefetch, install).
- A queued page that leaves the wanted set is dropped. A running one finishes: its bytes go to the
  cache, and the slot kept for visible pages means nobody waits for it.
- `dispose()` (reader closed, other volume, sign-out) aborts everything of that source. An abort is
  never shown and never counted as a failure.
- **Stall timer.** No download path in the app has a timeout today. A page, a folder listing or a
  `.mokuro` that delivers no byte for 20 seconds is aborted and treated as a network error. The source arms
  the timer; `onBytes` resets it.

Every `readPage` uses `cache: 'no-store'`: the page cache is ours, the HTTP cache would keep a second
copy, and Bunko's `max-age=86400` would serve a replaced page for a day.

Provider notes for `readPage`:

- WebDAV: a plain GET, no HEAD probe. Same `Authorization` path as `webdav-core`.
- Drive: `alt=media` without `onProgress`, which would cost a metadata request per page.
- OneDrive: `downloadFile` retries nothing on 401, 429 or 5xx. The retry of 3.3 covers pages; the archive
  path is not changed here.
- MEGA: take the node from `storage.files[handle]`, not by scanning all values, and wrap the returned
  bytes directly, not through `Array.from`.
- Local Folder: the real file; nothing to download.

### 3.3 Retry, offline, sign-in, changed and missing pages

| What happens                               | What the source does                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No HTTP answer (refused, dropped, stalled) | 3 more tries, after 0.5 s, 2 s and 6 s. Then one other page is asked, and the folder's listing when that has no answer either or no other page is lacking. No answer to that: `waiting: unreachable` for the whole source, whatever `navigator.onLine` says: a home server is unreachable from a train while the phone is online. An answer: only the pages without one are `failed: server`. |
| `waiting: unreachable`                     | All loads stop. One page, visible ones first and another each time (after the last one the folder's listing), is tried again on `online`, when the tab becomes visible, every 30 s while it is visible, and on Try again. The first success resumes everything.                                                                                                                               |
| 408, 429, 5xx                              | The same 3 tries, or the server's `Retry-After` up to 30 s. A 429 pauses ahead, behind and install for that time. Then `failed: server` for a visible page; a page ahead goes back to "not loaded" silently.                                                                                                                                                                                  |
| 401                                        | The provider's existing refresh, once per rejected token or password and not once per page, then one retry. A long session may need several.                                                                                                                                                                                                                                                  |
| Refresh failed, permission lost            | `waiting: sign-in`, all loads stop. Resumes when `providerManager.status` shows the provider connected without `needsAttention`.                                                                                                                                                                                                                                                              |
| 403 that is not a rate limit               | `failed: refused`                                                                                                                                                                                                                                                                                                                                                                             |
| 404                                        | List the folder again, once per source per minute, then find the page by name (MEGA mints a new handle on every overwrite). Still gone: `missing`.                                                                                                                                                                                                                                            |
| Bytes are not a raster image               | `failed: not-an-image`, not stored. If the size is also short of the listed size: a truncated answer, retried as "no HTTP answer".                                                                                                                                                                                                                                                            |
| The folder itself is gone                  | Pages already here stay readable until the volume is closed; others are `missing`. The notice of 6.4 says so.                                                                                                                                                                                                                                                                                 |

Turning pages works in every state, cached pages show, and the position is saved and syncs when it can.

**A page that never appeared was not read.** The history view opens today as soon as `volumeData` and
progress exist (`Reader.svelte`:1455-1472), which for a stream is true while a page is still a spinner. Time
would run up to the page's cap, its characters would count, and the long-pause prompt would sit on an
error page. `describeView` already takes `showing`: for a stream it is false until every visible page is
`ready`, and false again when one stops being ready.

**Opening while pages are known** costs no wait: the reader mounts from `page_locations` and
`volume_ocr`, and the folder is listed again in the background (Local Folder: before it mounts, 2.7). If a
page's id, size, `revision` or date changed, its cached bytes are dropped; if it is on screen, the new
image replaces it in place when it has arrived. New images for missing pages, and images appended after
the last page of an image-only folder, apply live. Any other change to an image-only folder (inserted,
removed, renamed pages) is stored and applies at the next open, so page numbers do not move under the
reader.

### 3.4 Opening a volume

**The reader route opens a stream, not the click.** A click is only one way in: the card is a real link
(`VolumeItem.svelte`:1086), so there is also "open in new tab", a bookmark, and above all a reload, which a
phone does by itself when it has dropped the tab. Today such a route reads rows only and would say
"Volume not found". So `ReaderView` calls `ensureStreamOpen(uuid, signal)` whenever the routed volume has
no pages here, and every way in is the same way.

**A pick** calls `openVolume(volume)`, which replaces the direct `nav.toReader` calls in `VolumeItem`
(:239), `VolumeCard` (:76) and at the volume edges in `Reader.svelte` (:305, :315):

- Installed: navigate.
- Streamable and "Open right away": ask for persistent storage (`requestPersistentStorage`, which today
  only imports and downloads ask for, and which needs the click), then navigate.
- Otherwise: queue the download, as today.
- **At a volume edge** nothing is ever downloaded by turning a page: when the next volume cannot be
  opened at once, go to the series page, as the continuous modes do. Today the paged modes land on "This
  volume is not on this device" there.

**`ensureStreamOpen(uuid, signal)`** is idempotent; two calls for one volume share one run.

1. Row, text (or image-only) and locations are here: ready. Revalidate behind (3.3).
2. Otherwise it needs a listing. While the first one of the session is running it waits, with the spinner
   of 6.2. With no provider, or when the listing has no page folder for this uuid: `not-streamable`, and
   today's screens show. A placeholder's uuid can change between sessions when `series.json` becomes
   known, so a uuid that matches nothing is also compared with the path-derived uuid of the listed folders.
3. List the folder and fetch the `.mokuro` (plain before `.gz`), in parallel.
4. `commitStreamOpen`: one transaction writes the `volumes` row (`metadata_only: true`, `stream`, and the
   fields an install writes: counts measured from the `.mokuro`, `mokuro_version`, `mokuro_sha256`,
   `mokuro_sha256_cloud`, provenance and maker; `ocr_edited_at` and `updated_ocr_sha256` are cleared as an
   install clears them), `volume_ocr` and `page_locations`.
5. If the uuid changed, replace the URL.

**One open belongs to one route.** Leaving the reader, going to another volume or "Cancel" aborts the
signal. After every wait the run checks that it is not aborted; only then does it write a row, replace
the URL or show an error. So picking A, going back and picking B can never end in A. While `streamOpening`
names the routed volume, `ReaderView` does not run `initializeVolume`, `checkPositionsOnOpen` or
`startVisit`; they run once, with the final uuid. Otherwise progress would be created under a uuid that is
dropped a second later, and another device's position would be asked for under the wrong one.

**Every write re-reads.** An install or an import can finish between the download of the `.mokuro` and the
write. So every stream write or delete on `volumes` or `volume_ocr` goes through `catalog/stream-store.ts`,
re-reads the row inside its own rw transaction, and does nothing unless the row is absent or
`metadata_only` (the rule of `cloud-ocr-upgrade.ts`:240-256). `commitStreamOpen` then answers
`installed: true` and the reader opens the installed copy. A delete also requires that the row's `stream`
has the scope it is cleaning.

**The uuid.** A volume with no row takes the `.mokuro`'s uuid, or the placeholder's when it is
image-only. If that uuid belongs to a row of another series, that row is not touched and the path-derived
uuid is used. **A volume that already has a row keeps the row's uuid**, whatever the `.mokuro` says, as the
OCR upgrade does: progress and history are keyed by it. This matters for raw scans that get their OCR
later: with today's download rule the new uuid would start at page 1 and
`dropStrandedMetadataOnlyRow` would delete the old row. Section 5.1 gives installs of such a volume the
same rule. After a commit that created a row, `dropStrandedMetadataOnlyRow` runs as after a download.

**Newer OCR.** At every open with a loaded listing, a listed `.mokuro` whose size or date does not match
the attestation, or any `.mokuro` beside a volume stored as image-only, is fetched before the reader
mounts and replaces the text. If that fails, the known text is used and the next open tries again. Text is
never swapped while the volume is open. On a first open, a listed `.mokuro` that cannot be fetched or
parsed is an error with Try again; it never falls back to image-only, because that would write
`mokuro_version: ''` over a volume that has OCR.

A volume without a cover gets its thumbnail from page 1 once that page is loaded, through the existing
cover installer, never written directly.

### 3.5 Bugs in the reader that must be fixed with it

Local pages load in milliseconds, which hides all of these. With pages that take a second they show.

1. **Wrong page.** `Reader.svelte` (:1303-1355) does `imageCache.getImage(i).then(url => cachedImageUrl1 =
url)` with no check that `i` is still the page. Turn twice quickly and the first page can land on the
   third. Both slots must compare volume, index and a generation number before assigning.
2. **Dead entries.** `ImageCache.preloadImage` keeps a rejected `loading` promise in its map, and
   `getImage` awaits it again, so one failed load leaves that page blank until it leaves the window. A
   rejection must remove the entry. The `.then` above has no `catch` either.
3. **Not reactive.** `imageCache.getFile(index)` in the template (:1880, :2092, :2103, and the Anki image
   passed to `QuickActions`) is read once. It must depend on the source's `subscribe`, or a page that
   arrives later never reaches Anki capture.
4. **Continuous mode without files.** It is gated on `volumeData?.files` (:2006, :2088) and otherwise
   spins forever. The gate becomes "there is a page source".
5. **Three matchers.** `ImageCache`, both scroll readers and `inkFiles` (:1278) each match files to pages.
   All take the page source instead.
6. **Ink prefetch** (+8/−4 pages) must only be given pages that `peek` returns. It must not cause
   downloads.
7. **Order fallback with a missing page** (1.5), for streams.

`ImageCache` keeps its job, decoding −2 to +3 pages, and asks the source for the `File`s.

### 3.6 Types and dimensions

Every page goes through `toRasterImageFile` before it is shown or stored: type from the magic bytes,
non-raster refused. Bunko serves avif and jxl as `application/octet-stream`, and providers label
downloads `application/zip`; neither matters.

OCR volumes have exact page sizes from the `.mokuro`, so nothing moves in any mode. For image-only
folders the size of a page comes, in this order, from: the size already in `page_locations`; the
listing (Drive, OneDrive); the first bytes of the file (Local Folder, all pages before the first
paint); the page's own bytes once loaded (`readImageSize`), saved to `page_locations`.

- **Paged modes.** A page is mounted when its `File` is ready and its size is known, so no jump. Whether
  two pages make a spread needs both sizes: both are "visible" and loaded together, and until then the
  layout for the known one is held. Page detection must not run on a guessed size. **Turning a page never
  waits for a size**: `calculateForwardTarget` and `calculateBackwardTarget` look up to 3 pages away, and a
  page whose size is unknown counts there as an ordinary portrait page. The layout of the page on screen
  is settled again when its size arrives.
- **Continuous modes, sizes not yet known** (WebDAV and MEGA, first reading only). A wrapper gets the
  median size of the known pages, or 1000 × 1400 when none is. When a real size arrives, the strip
  changes length. Both scroll readers set `overflow-anchor: none`, so the browser will not compensate:
  in the same frame, before paint, the reader adds the length change of every page before the current
  one to the scroll position. Sizes are applied in one batch per frame and not while a scroll animation
  or a pinch runs. From the second opening on the sizes are known.

## 4. The page cache

### 4.1 Where the bytes live

**In Cache Storage, cache name `streamed-pages-v1`, one entry per page, under an opaque synthetic key**
(`/__streamed-pages/<time in base 36>-<random>`), which is never requested from the network. The
metadata is in `page_cache` (0.3).

- Not IndexedDB. This library has already met a browser whose storage service hung for hours after the
  origin reached 110 of 120 GB (`Catalog.svelte`:4-21), taking the catalog with it. Page churn must not
  add blob writes to the database that holds the catalog, and a second database of the same origin
  shares that service. WebKit's IndexedDB also stores blobs unfaithfully (`import/archive-reader.ts`).
- Not the origin-private file system. WebKit needs a worker with a sync access handle to write there, a
  partly written file is visible, and a `File` from it dies when the file is replaced.
- Cache Storage writes from the page on every engine, an entry appears only when complete, it survives
  deploys (the service worker deletes only its own `cache-*` names), and removing an entry is one call.
  It needs a secure context, as OPFS does. Without one, or in a private window that refuses it, pages
  are kept in memory only.

Reads always copy: `new File([await response.arrayBuffer()], name, { type })`. A page then owns its bytes,
so evicting a cached entry can never blank a page on screen, on any engine.

Local Folder pages are never cached: they are already on this device, and its account scope is only the
folder's name.

### 4.2 Writing

A fetched page goes to the screen first. It is then written to Cache Storage, one at a time, and its
`page_cache` entry is added in a transaction that merges into the row, so two tabs do not lose each
other's pages. Row writes are batched (1 second, and on `pagehide`). `last_opened_at` is written once per
open and once per hour of reading, not per page.

If the tab dies between the two writes, the bytes have no row. A sweep, at most once a day, idle, under
a Web Lock, deletes entries that no row names and whose key is over an hour old.

### 4.3 Budget and expiry

- **Auto size:** 10% of (free quota + what the cache already holds), at least 200 MB, at most 2 GB. At
  0.5 to 1 MB per page, 2 GB is 10 to 20 volumes of 200 pages. Where `storage.estimate()` is missing:
  200 MB, and only a failed write is a stop.
- **Hard stop:** when the origin uses 85% or more of its quota (the threshold the catalog's warning
  uses), or less than 1 GB is free, nothing new is written and other volumes' pages are evicted. The
  estimate is taken at most once a minute. When a write fails with `QuotaExceededError`, the cache halves
  itself and goes memory-only for the session. An install is exempt from the budget and from the hard
  stop once its own space check has passed (5.1); a `QuotaExceededError` still ends it.
- **By age:** 30 days after the volume was last opened, all its cached pages go, and with them its
  `volume_ocr` and `page_locations` rows. The `volumes` row with its marker, thumbnail, layers, progress and
  statistics stay, and the volume opens again as in 3.4. Checked at start and once a day; not while
  offline, because what is removed then cannot be fetched again.
- **By size:** when over budget, whole volumes go, the longest unopened first. If only the open volume is
  left, its pages farthest from the current page go, those already read first.
- **Protected:** the volume open in any tab (a Web Lock named after its row), and the pages of an install
  in progress. If the open volume alone exceeds the budget, its visible and ahead pages still display
  from memory.

Installed volumes are never touched by any of this. The cache never evicts anything but itself.

### 4.4 Validity, offline, accounts

- A cached page is used without asking the server. It is checked against the folder listing taken at
  each open (3.3). A page with a `revision` on both sides compares that; otherwise size and `modified`,
  the date the listing gave when the bytes were fetched. The date is stored with the bytes, not only in
  `page_locations`: if the tab died between updating the locations and dropping the bytes, a replaced
  page of the same size would otherwise stay stale for good.
- Offline, a volume opened before opens from `volume_ocr`, `page_locations` and its cached pages; the
  rest are `waiting: unreachable`. This holds until the pages expire or are evicted. The card says how much is
  here (6.1).
- Every row carries the scope of `streamScopeOf` (0.2). Another account's rows are never read, listed or
  shown.
- **Signing out deletes** the cached pages, locations and verdicts of that account, and through
  `dropStreamText` the `volume_ocr` rows of its streamed, not installed, volumes. It covers both the active
  scope and `stream_last_scope`. An expired session deletes nothing. Installed volumes stay, as today.
- "Clear catalog" and `deleteVolumeCompletely` clear the new tables and entries too. An older build that
  runs later does not know them; the cache then just grows stale until the next sweep.

## 5. Installing and removing

### 5.1 The third way through the download queue

`queueVolume` returns silently without a `cloudFileId`. A helper `downloadSourceOf(volume)` answers
`archive` (a `cloudFileId` exists, always preferred), `folder` (streamable) or null, and every caller
that filters on `getCloudFileId` uses it: `queueVolume`, `queueSeriesVolumes`, `SeriesView`'s
`notInstalled`, `VolumeCard`, the catalog's "download all". `QueueItem` carries the source. For a folder
the process id is `download-<volumeUuid>`.

`processDownload` for a folder:

1. List the folder afresh. Refuse when free quota is under twice the listed size plus 64 MB, the rule
   scratch files use: "Not enough space on this device". Without an estimate, start and see.
2. For each page, take it from the cache when it is still valid, else fetch it through the page limiter
   at install level and put it in the cache. The row's `installing_at` protects the pages and exempts
   them from the budget. Reading a page always goes first. Local Folder, and a browser without Cache
   Storage, skip the cache: the files are used directly or held in memory, and nothing can be resumed.
3. Fetch the sidecars with `downloadSidecarEntries`. `getSidecarCandidatesForPlaceholder` strips only
   archive extensions from `cloudPath`; it gets the page folder's path through a new `cloudBasePath(v)`,
   which covers and OCR lookups use as well.
4. Hand `DecompressedEntry` items to `processVolumeData`, which saves as for an archive: same thumbnail,
   layers and history. When the volume has a row with a `stream` marker, the save goes into that row's uuid,
   for a folder and for an archive (3.4); volumes that were never streamed keep today's rule.
   `recordArchiveSize` and Drive's description update are skipped for a folder: there is no archive.
5. Only after the save succeeded, delete the volume's cached pages, `page_locations` and marker.

All N listed pages must be there. If some fail: "3 pages could not be downloaded. Download again to
continue." Nothing is installed, the fetched pages stay cached, and the next Download continues from
them, also after a reload or a crash. `installing_at` older than 24 hours stops protecting them. The
queue itself is not made persistent.

One folder install runs at a time, beside archive downloads. 200 pages from Drive are 200 requests; at
half a second each and 3 at once that is about 35 seconds (E), slower than one archive. Hence: when both
exist, the archive is the install source.

### 5.2 Memory

On engines where `storesBlobsFaithfully()` is true, entries are `response.blob()` from the cache, which
Chromium is believed to pass on without copying into memory; elsewhere they are in-memory copies, as
imports do there now. M8 must confirm the first claim on Android. If it fails, the pages go through the
import worker's scratch files (`createScratchWriter`), like a deflated archive.

### 5.3 Progress, removing, whole series

- Same progress row and wording as today: `Downloading... 37 of 204 pages`, `Processing files...`,
  `Download complete`. The bar counts pages. The row updates in place and never changes height.
- "Remove from this device" uses `removeVolumeFiles` unchanged. The row becomes `metadata_only`, the next
  join decorates it with its folder and it streams again. While offline it is simply "not on this
  device" until a listing arrives.
- "Download all" on a series queues archives and folders in volume order.

## 6. User controls

Everything works with every setting untouched: picking a page-folder volume opens it.

### 6.1 On a volume

Streamable volumes keep their place among not-installed volumes, but look and act openable.

| Place                                                | Now                                 | Streamable                                                                              |
| ---------------------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------- |
| Tap on card or list row (`VolumeItem`, `VolumeCard`) | queues a download                   | opens the reader (`openVolume`); the link points at the reader, also in a new tab       |
| Badge "Not on this device"                           | grey badge                          | grey badge "Streams from {provider}"                                                    |
| Below it, when pages are cached                      |                                     | "37 of 204 pages on this device". Offline this is what tells which volumes can be read. |
| List button                                          | blue "Download"                     | the same button; tooltip "Download for offline reading"                                 |
| Menu item "Download"                                 | "Download"                          | "Download for offline"                                                                  |
| `PlaceholderVolumeItem`                              | "In Cloud • size", Download, Delete | "In Cloud • page folder"; Download; no Delete when there is no archive (7)              |
| Installed volume, menu, no page folder listed        | "Backup to cloud"                   | also "Back up as page folder" (6.5)                                                     |
| Series page, "Download all"                          | archives                            | archives and page folders                                                               |
| Series page, cloud section heading                   | "Available in {provider}"           | unchanged; its streamable rows open on tap                                              |

After an archive exists for the same volume, the badge is still "Streams from {provider}": it says what a
tap does. The size line shows the archive's size. The page count comes from `cachedPages`, one store over
`page_cache`, updated in place.

Places that need the pages (export, extract, backup, text view, edit, OCR) keep `isVolumeInstalled`.
`CatalogItem`, `CatalogListItem` and `SeriesSpineShowcase` keep marking a streamable volume as not on this
device, which is true.

### 6.2 While opening and offline

- Opening: the reader's spinner, as when a volume loads from the database. After 5 seconds, below it:
  "Opening from {provider}…" with "Cancel", which goes back (3.4).
- Never opened before, and `ensureStreamOpen` gets no HTTP answer: "Cannot reach {provider}. Open this
  volume once while connected, or download it for offline reading.", with "Try again" and "Go back". It
  is a screen in the reader, not a snackbar on the card, so a reload shows it too.
- `Reader.svelte`'s "This volume is not on this device" stays for archives.

### 6.3 Settings

A new accordion "Streaming" (`components/Settings/StreamingSettings.svelte`, built like
`LocalOcrSettings.svelte`), between "Local OCR" and "Catalog settings". All values are in `MiscSettings`,
so they belong to the device and do not sync, and are clamped on load like the others.

| Label                               | Options, default first                                                           | Key              |
| ----------------------------------- | -------------------------------------------------------------------------------- | ---------------- |
| Volumes that are not on this device | "Open right away" · "Download first"                                             | `streamOpenMode` |
| Pages to load ahead                 | "Auto (recommended)" · "3 pages" · "25 pages"                                    | `streamAhead`    |
| Space for streamed pages            | "Auto (up to 2 GB)" · "500 MB" · "1 GB" · "5 GB" · "10 GB" · "Do not keep pages" | `streamCacheMB`  |

- Under the first: "Only volumes stored as a folder of pages can be opened without downloading. Archives
  (.cbz) are always downloaded." It applies to picks; a link or a reload always opens.
- Last row, like the OCR model cache: "Streamed pages", "312 MB, 4 volumes. Pages not opened for 30 days
  are removed.", button "Free space".
- Auto loads fewer pages ahead when `navigator.connection` says `cellular` or `saveData` (Chromium on
  Android). Elsewhere nothing is guessed, which is why "3 pages" can be chosen.
- A chosen size is still subject to the hard stop of 4.3.

**"Refresh file list"**, a button on the cloud page beside "Sync". The app has no way to list the library
again by hand: "Sync" lists nothing except through Drive's change feed, so a folder copied to a WebDAV
server or into the local folder would only appear after a reload. The button runs
`fetchAllCloudVolumes({ lookAgain: true })`.

### 6.4 In the reader

A page that is not ready has the size it will have, or the guessed size of 3.6 when no source knows it
yet. It shows, centred, on the reader's background colour:

| State                 | Text                                                                                                               | Button      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------- |
| loading, after 300 ms | spinner                                                                                                            |             |
| waiting: unreachable  | `navigator.onLine` false: "You are offline. This page is not on this device yet." Else: "Cannot reach {provider}." | "Try again" |
| waiting: sign-in      | "Sign in to {provider} again to load this page."                                                                   | "Sign in"   |
| failed: server        | "This page could not be loaded."                                                                                   | "Try again" |
| failed: refused       | "{provider} did not allow this page to be read."                                                                   | "Try again" |
| failed: not-an-image  | "This file is not an image the reader supports."                                                                   |             |
| missing               | "This page is not in the folder. It may still be uploading."                                                       | "Try again" |

"Sign in" calls `pages.reconnect()` inside the click: Drive `tokenManager.reconnect()`, Local Folder the
permission prompt, the others what the cloud page's reconnect does. OCR boxes over a page that is not
loaded are not shown. The button is an ordinary control and must not trigger a page turn; the text is
keyed on the state (`{#key}`), as extension-touched text requires. If the folder is gone, one snackbar:
"This volume's folder is no longer in {provider}. The pages already loaded stay until you close it." Its
card goes with the next listing, like the card of a deleted archive.

### 6.5 Making page folders

In the first release, because Drive has nothing to stream without it (2.3). The app has no backup dialog,
so this is an action, not an option: "Back up as page folder" in the menu of an installed volume, and "Back
up as page folders" in the series menu, wherever a writable provider lists no page folder for the
volume. "Backup to cloud" keeps making archives. A volume whose archive is already in the cloud can get a
folder too; that is how an existing library becomes streamable.

The first use on a device asks once: "Pages are uploaded one by one, about 200 files per volume. Older
versions of this app do not show page folders and can damage them: update all your devices first."

- Pages first, then the cover, then the `.mokuro` last, so a half-finished upload never looks complete. The
  cover and the `.mokuro` are sent only if none is listed. A volume with OCR counts as backed up in pages
  only when its `.mokuro` is listed too.
- The first page goes alone, because it creates the folder; two uploads creating it at once would make two
  folders on Drive and MEGA. Then 3 at a time.
- Every page has its real `image/*` type from its bytes.
- A repeated upload lists the folder first and skips pages already there with the same name and size. On a
  Bunko, sending a page again whose first answer was lost can be refused with 403, so listing first is
  required, not an optimisation.
- It goes through `provider.uploadFile`, not the manager's, so no page enters the file cache; at the end the
  `PageFolder` is added to it.
- It never deletes or replaces an existing `.cbz`, `.mokuro`, cover or page.

## 7. Everything that assumes one volume is one `.cbz`

**The rule: in the first release the reader never deletes, moves, renames or overwrites a page folder or
anything in it.** The `.mokuro` and the cover beside a page folder belong to it as well.

Three things in today's code break that rule by themselves and are fixed first (WP0), with or without
streaming:

- **Drive deletes what it cannot see.** `removeDirectoryIfEmpty` and `deleteSeriesFolder`
  (`google-drive-provider.ts`:1203, :1233) call `files.delete`: permanent, recursive, and decided on a
  listing that hides files the app did not create. The first now moves the folder to Drive's trash, as
  the deduplicator already does. The second is no longer a folder delete: it answers
  `FOLDER_DELETE_REFUSED`, so the existing path in `deleteSeriesFolderFiles` deletes the listed files one by
  one and then prunes the folder, to the trash. Archives are deleted as they are today, so their space
  is freed; what the app could not see can be taken back for 30 days.
- **The deduplicator merges page folders.** `folder-deduplicator.ts` merges any two folders of one name
  under one parent, at any depth, and trashes the older of two same-named files. Merging two duplicate
  series folders first brings both `Vol 1/` under one parent, and the next pass merges those: two scans of
  200 pages become one folder of 400 mixed pages, or one scan loses its pages to the trash. A group is
  skipped when it lies below a series folder (not in `history/`), one of its folders holds a page image,
  directly or in a subfolder, and none of them holds a `.cbz` or `.mokuro`. Series folders and folders of
  archives merge as today. Drive must also not count such a pair as a duplicate when it lists, or every
  listing would start a run with its own query for all folders.
- **Basename matching at any depth** (1.2).

| Area                                         | First release | Detail                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delete a volume from this device             | Supported     | Row and tables as today, plus its cached pages. The cloud is not touched.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Delete from cloud, archive only              | Untouched     | As today.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Delete from cloud, archive and folder        | Changed       | Deletes only the `.cbz`. The `.mokuro`, cover and layers stay, because the folder uses them. Dialog adds: "Its page folder stays in {provider}." **Refused on a Bunko over WebDAV** (`serverCompilesMetadata`): the Bunko lead reports, untested, that the server itself removes the shared `.mokuro` and cover with the archive, and the folder's text would be gone for everybody. "This server would delete the text of the page folder too. Delete the archive on the server." Lifted once M11 shows otherwise.                                                                                           |
| Delete from cloud, folder only               | Refused       | No menu item, no button. Shift+Delete: "This volume is a page folder. Delete it in {provider} itself."                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Delete a series from cloud                   | Changed       | First `listSeriesFolder`, afresh. **If that listing fails, nothing is deleted**: "Could not check the folder in {provider}. Nothing was deleted." Nor when it shows that the series was renamed, moved or replaced since this device listed it. If it shows a page folder or any `otherFolders`, or that the folder holds other series too (Drive): never the recursive folder delete. Only archives without a page folder, with their sidecars, one by one; `series.json` and sidecars that belong to a page folder stay. Dialog: "3 volumes stored as page folders stay in {provider}. Delete those there." |
| Move or rename a volume                      | Refused       | When a page folder exists: "This volume has a page folder in {provider}, which the reader cannot rename yet." Renaming only the `.cbz` would split the volume in two.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Rename a series                              | Refused       | When the series holds a page folder. Local Folder's rename moves only listed files and would strand it. "This series has page folders in {provider}. Rename the folder there."                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Case merge, duplicate folders                | Changed       | See above. Bunko's merges are its own and may still move or trash pages in a cloud library. A folder that comes back under another spelling is a new path: its pages load again, the old copies expire.                                                                                                                                                                                                                                                                                                                                                                                                       |
| Backed-up state                              | Changed       | `getCloudFile` still means the `.cbz`. New `cloudCopyOf(volume): { archive?, pageFolder? }` for display and for "can I get this back?". An installed volume with only a folder shows "In {provider} as pages".                                                                                                                                                                                                                                                                                                                                                                                                |
| Backup                                       | Changed       | "Back up series" skips volumes whose page folder is there. A single "Backup to cloud" still uploads a `.cbz`, but beside a page folder **only those sidecars that are not listed yet**. Today it always sends the device's `.mokuro` and a `.webp` cover (`includeSidecars`), which would put last month's OCR back for everybody and hide the folder's own cover, because `.webp` wins.                                                                                                                                                                                                                      |
| Sidecar backfill (`.mokuro`, covers)         | Untouched     | Runs for volumes with a listed `.cbz` only. It never writes beside a page folder without one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Covers                                       | Supported     | `requestCover` by `cloudBasePath`; grouping by exact depth (1.2).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `series.json`, reading                       | Supported     | Page-folder titles count as present in the prune's title set, in `materializeSeriesVolumes`, `cloudSeriesTitles` and `isIndexable`, so their entries give uuid, counts and progress before the first open.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `series.json`, writing                       | Changed       | A write that happens for another reason keeps and fills entries of page-folder volumes. A page folder alone never triggers a write, and an entry an old client pruned is not a reason to write. Otherwise v1.12.2 and this version would rewrite the file against each other.                                                                                                                                                                                                                                                                                                                                 |
| `series.json`, deleting                      | Changed       | `cleanupSeriesFileIfFolderEmptied` keeps the file while the folder holds a page folder.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Bunko                                        | Untouched     | It makes volumes, OCR, covers and `series.json` only for `.cbz`. It removes `series.json` from a series folder with no archive directly in it; such volumes then get counts and uuid at the first open.                                                                                                                                                                                                                                                                                                                                                                                                       |
| Server OCR                                   | Refused       | The request button is hidden for a volume without a listed `.cbz`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| OCR upgrade                                  | Changed       | Streamed: checked at open (3.4). Installed from a folder: `ocr-upgrade-pass` works from the sidecar as now.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| OCR layers                                   | Partly        | Layers already here are shown. A streamed volume pulls none in the first release; an install pulls them with the folder's name as stem. Nothing is pushed for a volume without a `.cbz`; Bunko answers 409 `no-volume` for these.                                                                                                                                                                                                                                                                                                                                                                             |
| Editing OCR                                  | Refused       | Streamed: `editEnabled` is false, reason "Download this volume to edit its text". `enterEditMode` and `persistPageEdit` check it themselves, because the E key reaches them too. After install, edits work and stay on this device until the volume is also backed up as an archive.                                                                                                                                                                                                                                                                                                                          |
| In-browser OCR                               | Refused       | No offer and no button on a streamed volume. `run-volume` already answers `gone` for it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Export, extract, text views, volume editor   | Untouched     | They require an installed volume and say so today.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Stats, progress, positions, history, AniList | Changed       | A streamed volume has a real row and uuid; character counts come from the same pages, and nothing in the sync files changes. A page counts as viewed only while it is on screen (3.3).                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Import of the same volume from disk          | Supported     | Fills the `metadata_only` row like any reinstall, and drops its cached pages.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

**Old clients on the same library** (v1.12.2 and earlier). This version cannot change what they do, so the
release notes and the question of 6.5 say "Update all your devices first", and the notes list why:

- "Also delete from cloud" on a series deletes the whole folder, page folders included.
- Deleting or renaming one volume that has both copies removes or renames the `.mokuro` and cover the
  folder uses. A backup of an installed copy finds no `.cbz`, uploads one, and overwrites both.
- Their listings carry every jpg and webp page: 1,101 requests on OneDrive, 122 MB on WebDAV, 204
  requests on Drive at every start. Past 60 seconds they silently stop writing `series.json` and
  `catalog.json`.
- They show nothing for a folder without a `.cbz`, delete `series.json` with the last `.cbz`, and still
  merge duplicate page folders on Drive and MEGA.

## 8. Privacy and safety

- **Service worker.** It stores every same-origin 200 GET under 10 MB. When the library is served from the
  app's own origin (a Bunko with the reader built in), it would keep every page, cover and `.mokuro` in
  `cache-<version>`, outside any budget and across sign-out. New rule in `service-worker.js`: a
  same-origin request that carries `Authorization`, or that is not a navigation and has `cache` set to
  `no-store` or `no-cache`, is not handled at all. `webdav-core` already sends `no-cache` and pages send
  `no-store`; WP4 checks every other GET the WebDAV provider makes. Old copies go with the next deploy,
  when the old `cache-*` is deleted.
- **Account scoping** as in 0.2 and 4.4. Marker, locations, verdicts and cached pages all carry the scope,
  and a link to a volume of another account shows "This volume streams from another account." The scope is
  never part of a Cache Storage key; keys are random.
- **No remote URLs in the DOM.** Pages reach `<img>` and CSS only as blob URLs of raster-typed `File`s, so
  the CSP needs no change and no token is ever in a URL we render.
- **Logs** name pages by index, not by URL.
- **Untrusted folders.** Names from a listing are display text and keys only. A page path is used as
  listed and never resolved: `..` or an empty segment drops the entry. The limits of 1.5 bound a
  hostile folder.

## 9. Build plan

### 9.1 Work packages

WP0 is a set of bug fixes that are right without streaming; it merges first and may ship earlier. WP1
merges second; it is small and holds every shared signature. The others then run in parallel against
it. Nothing is visible to users until WP2 lands, because no listing reports a page folder before that:
it is merged last. Each package adds its rules to a new `docs/agents/streaming.md` (WP1 creates it and
lists it in `CLAUDE.md`) or to the file of the area it changes. No file has two owners after WP1.

| WP                            | Content                                                                                                                                                                                                                    | Files it owns                                                                                                                                                                                                                                                                               | Needs                        |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| **0. Fixes that stand alone** | The three of section 7 (Drive trash, deduplicator, basename depth), and 3.5 items 1 and 2                                                                                                                                  | the two functions in `google-drive-provider.ts`, `folder-deduplicator.ts`, the duplicate test in `drive-files-cache.ts`, `metadata/cloud-sidecar-stamps.ts`, `unified-cloud-manager.ts`:902, `reader/image-cache.ts`, `Reader.svelte`:1303-1355                                             | –                            |
| **1. Contract**               | Types and signatures of 0.1 and 3.1, `isStreamable`/`canOpen`, scope, Dexie version, recognition module, `volumeStemsOf`, the one-store cache state, settings keys, defaults for providers and test doubles                | `types/index.ts`, `catalog/{volume-state,stream-scope,db-schema,db-v3}.ts`, `util/cloud-fields.ts`, `util/sync/{provider-interface,syncable-file,page-folders,cache-manager,cloud-cache-interface,coalesced-cache-store,listing-mutations}.ts`, `settings/misc.ts`, `reader/pages/types.ts` | 0                            |
| **2. Listings**               | `listLibrary`, `listSeriesFolder`, `listRoot`, `listPages`, `readPage`, `reconnect`. Three independent parts: **2a** Drive, **2b** WebDAV (scanner and mode switch, then page access), **2c** OneDrive, MEGA, Local Folder | each provider's folder in `util/sync/providers/`, its file in `util/sync/core/`                                                                                                                                                                                                             | 1                            |
| **3a. Catalog and opening**   | The join, `openVolume`, `ensureStreamOpen`, stream store, covers, import match                                                                                                                                             | `catalog/{index,placeholders,materialize,open-volume,stream-store,stranded-rows,cover-service,cloud-ocr-upgrade,ocr-upgrade-pass}.ts`, `import/{database,library-series}.ts`                                                                                                                | 1                            |
| **3b. Cloud rules**           | `refreshListingFor`, `cloudCopyOf`, delete and rename rules of section 7, `series.json`, `catalog.json`                                                                                                                    | `util/sync/{unified-cloud-manager,sidecar-backfill}.ts`, `catalog/{series-delete,server-ocr-queue}.ts`, `metadata/**`                                                                                                                                                                       | 1                            |
| **4. Page source and cache**  | `StreamPageSource`, `LocalPageSource`, limiter, stall timer, `matchPages`, Cache Storage store, budget, sweeps, sign-out purge, service worker rule                                                                        | `reader/pages/**`, `src/service-worker.js`                                                                                                                                                                                                                                                  | 1; `dropStreamText` of 3a    |
| **5. Reader**                 | Section 3.5, page states, dimensions and scroll compensation, edges, `showing`, edit refusal, the route's opening screen                                                                                                   | `components/Reader/**`, `views/ReaderView.svelte`, `reader/{image-cache,page-window,page-nav}.ts`                                                                                                                                                                                           | 1; 3a and 4 by interface     |
| **6. Install**                | Section 5                                                                                                                                                                                                                  | `util/download-queue.ts`, `util/download-volume-repair.ts`                                                                                                                                                                                                                                  | 1; 4 by interface            |
| **7. Controls**               | Sections 6.1 to 6.3, the dialogs of section 7, the menu entries of 6.5                                                                                                                                                     | `components/{VolumeItem,VolumeCard,PlaceholderVolumeItem,Catalog,BackupButton}.svelte`, `components/Series/**`, `components/Settings/**`, `views/**` except `ReaderView`                                                                                                                    | 1; 3a, 3b, 4, 8 by interface |
| **8. Page-folder backup**     | Section 6.5, the two Backup rules of section 7, `finishBackupRun` on `refreshListingFor`                                                                                                                                   | `util/page-folder-upload.ts` (new), `util/backup-queue.ts`                                                                                                                                                                                                                                  | 1; 2 and 3b by interface     |

"By interface" means: built against the signatures of WP1 with a fake, joined at the end.

### 9.2 Tests

Unit (Vitest):

- **WP0**: Drive: no code path calls `files.delete` on a folder id; a series delete deletes the listed files
  and trashes the folder. Deduplicator: two duplicate series folders that each hold a `Vol 1/` of pages end
  as one series with both folders whole; two folders of archives with covers still merge; a second
  listing starts no run. A page called `Vol 2.jpg` is never Vol 2's cover, nor deleted with it. Promises
  that resolve out of order never show the wrong page; a rejected load can be retried.
- **WP1**: recognition table, one row per provider kind: `.mokuro` beside, cover only, archives inside, a
  plain subfolder with pages, an empty folder, ignored names, `Vol 1.5`, both copies, NFD names. The same
  library gives the same volumes on all of them. The shared name-rule vectors unchanged when there are no
  folders. `streamOf`: other scope, no scope, before and after the first listing. One listing, one emission.
- **WP2**: per provider, the op-count test of 2.8, and "an all-archive library yields byte-for-byte the
  listing of the old code" on a recorded fixture, with nested archives and their images in it. Drive:
  query choice for F = 0, F = 1, F = 1000; S = V = 1000 within 30 requests; feed with 200 page changes
  applies without a listing; unknown parent; scope null before the listing and never `:default`. WebDAV:
  scanner against several servers' XML (prefixes, CDATA, a boundary split across chunks), images of a
  `nested` folder kept, abort at the limit, mode memory, no infinity. MEGA: no reload above 20,000 nodes
  with the stream up, a reload with it down. All: "no image inside" is not stored; `lookAgain` asks again.
- **WP3a**: every interleaving of an open with an install, an import and a delete: the installed row is never
  touched. A row keeps its uuid when its first `.mokuro` arrives. An aborted open writes nothing.
- **WP3b**: one test per row of section 7. For every delete and rename: a listing with page folders, and
  the assertion that no provider call names the folder, a page, or a sidecar the folder uses. A page
  folder that only the fresh listing shows; a fresh listing that fails deletes nothing. The event table
  of 2.9 as request counts, and an archive-only library with today's requests. Two simulated clients, old
  and new prune rule, with no write loop on `series.json`.
- **WP4**: one request for two callers; priority under a full limiter; each row of the table in 3.3 with
  fake timers, the stall included; no page fetched twice while turning with the cache off; same `File` after
  leaving and re-entering the window; `matchPages` with a gap; budget, age, protection, quota stop, no
  `estimate()`, orphan sweep, two tabs, sign-out; a same-size replacement found by its date.
- **WP5**: continuous mode without `files`; scroll position unchanged when sizes arrive; turning over pages
  of unknown size, both ways, lands on the same spreads; a page that is not ready records no view, no
  time and no prompt; an edge never downloads.
- **WP6**: archive preferred; resume uses cached pages and fetches only the rest; a missing page installs
  nothing; cached pages deleted only after the save; an install below 1 GB free that passed its own check
  finishes; a streamed row's uuid survives a folder and an archive install.
- **WP7**: wording and actions per state; no streaming control on an archive-only volume.
- **WP8**: order; one folder created; resume skips what is there; a listed `.mokuro`, cover or `.cbz` is never
  sent again; no page enters the file cache; "Backup to cloud" beside a folder sends no listed sidecar.

End to end (Playwright, dedicated `E2E_PORT`), with `e2e/helpers/webdav-stub.ts`. It already answers
`Depth` 1 and infinity, logs requests and can delay a GET; it needs an `exploded()` library helper, a
per-path failure status and `infinity: false`.

1. Pick a page folder never opened before: page 1 shows; the log has one PROPFIND of that folder and only
   the pages in the window. Reload during that first open; open the same link in a new tab: it reads.
2. 20 × 10 × 50 pages: two syncs and one fact edit, request and byte counts within the plan, no PROPFIND
   inside a page folder.
3. Slow pages and quick turning, both paged and continuous: the page shown is the page numbered.
4. Go offline, and separately let the server refuse connections while online: read pages show, others say
   so; back, they load without a tap.
5. 401 in mid-read, then sign in again.
6. Download for offline, reload half-way, download again: no page is fetched twice. Then remove; it
   streams again.
7. Delete and rename the series and the volume in every combination: the page folder in the stub is
   identical afterwards.
8. An archive-only library: the request log of a start, a sync and a fact edit is unchanged from `develop`.
9. Pick A on a slow server, go back, pick B: B stays.
10. Back up as page folder, break it half-way, repeat: every page sent once; then stream it.
11. Local Folder, with the picker stubbed by an origin-private directory: 1, 6, 7 and 10.

By hand on real accounts, because no fake can answer them: M1 to M4 and M10 (Drive), M6 (MEGA), M11 (Bunko),
OneDrive image sizes and ids after an overwrite, Safari on iPhone for 4.1.

### 9.3 Left for later

In this order: deleting and renaming page folders with a real confirmation; layers and editing on
streamed volumes; pushing edits of folder-installed volumes; keeping Drive's listing and feed position
across sessions; an etag cache for WebDAV's shallow walk; using `refreshListingFor` for archive-only
libraries too; ranged reads of image headers; in-browser OCR on a streamed volume.

### 9.4 Choices the owner may overrule

| Choice made                                                                                                       | The other way                                               |
| ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Picking a streamable volume opens it, also when an archive exists                                                 | Download when there is an archive                           |
| "Back up as page folder" is in the first release, so Drive can stream                                             | Ship without it and say that Drive comes later              |
| Streamed pages are kept 30 days, up to 2 GB; only the space is a setting                                          | A setting for the days, or keep them until space is needed  |
| Three settings: open or download, pages ahead, space                                                              | More: mobile data on its own, "load the whole volume ahead" |
| Turning past the last page opens the next volume only if it needs no download                                     | Queue the download there                                    |
| Signing out deletes cached pages                                                                                  | Keep them for the next sign-in                              |
| The first release never deletes or renames page folders, also not ones it uploaded                                | Allow it with a confirmation                                |
| Deleting an archive whose volume also has a folder leaves folder, OCR and cover                                   | Offer to delete both                                        |
| On a Bunko that delete is refused until M11 is tested                                                             | Allow it and re-upload the text afterwards                  |
| On Drive an empty-looking series folder goes to the trash, and a series delete goes file by file, so it is slower | One permanent folder delete, as today                       |
| A volume keeps its uuid when its OCR arrives later, so two devices can hold two                                   | Take the `.mokuro`'s uuid and move the progress             |
| No editing and no layer download while streaming                                                                  | Allow edits; it needs a rule for pushing without a `.cbz`   |
| A WebDAV listing may make 1 + S small requests instead of one large one                                           | Keep one request, and accept its size                       |
| "Back up series" skips volumes already stored as page folders                                                     | Always make archives too                                    |

## 10. Reviewed and refused

What two reviewers asked for and this design does not do, or does another way.

- **Look once into every folder that has a `.mokuro` beside it, in case it holds archives.** Refused: it is
  one request of about 120 KB per volume on every new device, which is the cost this design exists to
  avoid. Archives inside such a folder never had a card; they count only as "backed up", and opening the
  folder once corrects it. For a folder with only a cover beside it the look was accepted.
- **Keep the full listing for `catalog.json`.** Refused: a fact edit writes that file too, so every edit
  would still list the whole library. Its root listing is enough (2.9).
- **Leave Drive's empty series folder in place after a delete.** Refused: every rename would leave an empty
  folder behind. The trash is recoverable for 30 days.
- **Refuse the archive delete on every provider whose metadata a Bunko compiles.** Narrowed to WebDAV: on a
  cloud folder the reader deletes the one file itself.
- **Declare the provider unreachable after two failed pages in a row.** Done differently: "no HTTP answer"
  against "an answer with an error" separates a dead connection from one broken page at once.
- **Publish Drive's listing before its covers in any case.** Refused until M10 shows a need: it is a second
  pass over the whole catalog at every start.
- **Keep the card of a volume whose folder is gone while pages are cached.** Refused: it would offer a
  volume that can never be completed. The promise in the notice was shortened instead.
- **Delete page folders from the reader in the first release.** Refused: it is the one mistake that cannot
  be taken back on WebDAV and Local Folder. It is first in 9.3.
