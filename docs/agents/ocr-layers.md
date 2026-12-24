# OCR editor and layers

Part of the agent instructions for this repository: `CLAUDE.md` lists this file. Read it
in full before changing or reviewing code in this area.

### OCR editor and layers

The primary `volume_ocr` row is what every existing consumer reads — stats,
exports, backups, the reader by default, OCR upgrades. Alternate layers
(`volume_ocr_layers` + `volume_ocr_layer_pages`, see Database Schema) never
overwrite it implicitly; moving a layer's pages
into the primary row is an explicit **Promote** action. A `translation` layer
(by kind, or by a `tr-<lang>` id alone — `layer-kind.ts`) can never be
promoted: the primary is what character stats are counted from, and the count
only knows Japanese, so an English primary would zero them. The `original` layer
is the read-only pre-edit snapshot the first edit to a volume takes
automatically (`edit-persist.ts`), used by **Revert** — it only exists for the
primary, since reverting a page swaps in the primary's own pre-edit state. On a
provider that compiles its own metadata (mokuro-bunko, `serverCompilesMetadata`)
primary edits stay local, so the `original` never goes up there either — not
pushed by layer-sync, not uploaded beside a backup (`layerStaysLocal`,
`mokuro-hash.ts`); on a shared library it would publish a reserved, meaningless
layer to every user. Plain storage keeps syncing it.

**Corrections go up as the `edit` layer, never as the main sidecar** (bunko
design 0.8 D4: the main `<Volume>.mokuro` is model output). `persistPageEdit`
still writes the primary row — the local view every consumer reads — and, in
the same transaction, the page into the `edit` layer (`EDIT_LAYER_ID`,
"Your corrections"; created from the pre-edit primary on the first save, then
page by page, so pages edited in the layer itself survive). Before that first
save can happen, opening the editor on the primary of a volume with no `edit`
row pulls the account's own listed `<Volume>.edit.mokuro` (the same
`pullOwnEditLayerBeforeEdit` a fork uses): a row minted from the primary would
be newer and replace another device's corrections on the next push. A listed
overlay that could not be fetched (`'failed'`) opens nothing ("Couldn't fetch
your corrections…"), for a fork too. Layer-sync pushes
it as `<Volume>.edit.mokuro` (`scheduleLayerPush`, debounced, from the cached
listing). Every layer file of kind `edit` carries a top-level
`"edited": {"by": "mokuro-reader", "at": <layer updated_at>, "base_sha256":
<row mokuro_sha256 or null>, "base_seal": <seal or null>}` block
(`buildLayerMokuroMetadata`, the one serializer for pushes, backup layer
sidecars and exports); no layer file the app writes carries `ocr_engine` (see
"Provenance blocks"). An edit or a promotion NEVER re-uploads the main
sidecar: the backfill no longer re-uploads an edited volume's listed `.mokuro`,
and every cloud write of a main sidecar (a first backup, the backfill of a
missing one, a rename's regeneration) is built from the `original` snapshot
when the row is edited (`catalog/main-sidecar.ts`) — a missing snapshot means
no main sidecar (a rename falls back to the primary). Except where the cloud's
main moved on past that snapshot: an edited row with `updated_ocr_sha256` (the
upgrade filed a newer main as `updated-ocr`) is renamed with the LISTED main,
downloaded and given only the new `title`/`volume` (`retitledCloudMain`; pages
and provenance as the cloud has them, unreadable = no rename) — rebuilt from
`original` it would put the older OCR back for every account. Exports keep the primary.
A layer made by name never takes a RESERVED id (`isReservedLayerId`,
`layer-names.ts` — bunko's set: `original`, `gcv`, `updated-ocr`, `edit`,
`curated`, the `tr-` prefix, and `edit-<n>`/`curated-<n>`; plus the reader's own `ppocr-web`,
which bunko does not reserve): `slugifyLayerId` turns such a slug (or one with no
letter) into `layer-<slug>` before de-duplicating with `-<n>` ("Edit" →
`layer-edit`, "2024" → `layer-2024`). Edits made before this change live
only in the primary: `migrateEditedPrimariesToEditLayers` (once per device,
rows stamped before `edit-layer:epoch`) copies such a primary into an `edit`
layer when it differs from every layer it has (not its `original`, nor a
layer it was promoted from). Three id families are
CORRECTIONS by id (`isCorrectionsLayerId`): an account's own `edit`/`edit-<n>`
("Your corrections [n]", `isPersonalLayerId` — bunko 0.8 keeps them per
account), the library's shared `curated` ("Shared corrections",
`isCuratedLayerId`, published by accounts with the rights), and bunko's one
keepsake — a case merge's `curated-<n>`, its copy of a second, different
`curated` (`isServerKeepsakeLayerId`, sidecar names rule 2 ServerKeepsake).
They are filed kind `edit` whatever `ocr_engine` stamp their file carries, and
a pull never re-files one as `ocr`. `pre-upgrade*` and `previous-ocr*` are
NOT special: bunko no longer writes or reserves them, so a layer under one of
those ids is an ordinary hand-made layer everywhere — named by what made
its file (below), filed by its stamp, pushed, uploaded beside a backup and deleted under the
same rights as any other library file.
Two capabilities say what this server does with them
(`ProviderStatus`): `editLayerSync` is `push` when bunko's identity lists
`edit` in `per_user_layers` (it keeps `edit`/`edit-<n>` per account), `local`
on any other bunko (0.7.x, or one known only by its verified PUTs — there the
file would land in the SHARED library and replace every account's
corrections), and absent on plain storage and cloud-direct (the user's own
file: push). `curatedPublish` is the identity's `permissions.curated.scope`
(`all` / `owned` / `none`), else `all` from a fresh cloud marker that keeps a
curated layer; `canPublishCurated(status, seriesTitle, volumeTitle)` reads it
PER VOLUME (`owned` = a series in `metadataPermissions.ownedSeries`, or — in a
SHARED folder — a volume this account uploaded, `curatedVolumes`; absent = no).
`curatedVolumes` is bunko 0.8's `permissions.curated.volumes` (only under
`owned`): `{ series, volume }` = the series folder as listed and the archive
stem, every listed archive the account controls in folders it does NOT own
(the folders it owns are `ownedSeries`). Both sides fold with
`normalizeVolumeTitleKey`, so a local `volume_title` matches its listed stem.
An older bunko sends no list: only owned series, exactly as before. bunko
stays the judge: a 403 on the publish is final.

**Series owners (bunko 0.8).** bunko records a series folder's owner (the
account whose MKCOL created it; existing folders adopt their only uploader).
Another account below editor may add nothing to it, and may write a file
named after a volume (its sidecars, cover, hand-made layers, nested archives)
only when it uploaded that volume; the owner controls everything in the
folder. `/me` reports it as `permissions.addFiles` (`all` / `open` with
`closedSeries` / `none`) → `ProviderStatus.addFilesPermissions`, whose
PRESENCE says the server enforces owners (older bunko: absent, nothing
closed); `ownedSeries` becomes the folders this account owns, which is who
bunko takes a `series.json` update request from. Three paths pre-check
`accountCanAddToSeries(status, folderTitle)` (folded like `ownedSeries`;
includes `accountCanAddFiles`) and stay quiet for a closed series: the backup
(it skips a closed series' volumes with ONE notice, never an "Upload failed"
per volume — also for a series that closed while queued), the cover sync and
the sidecar backfill. The backup queue words the request's one snackbar
itself (`queueSeriesVolumesForBackup` → "Added N … Skipped M …";
`queueVolumeForBackup` returns `'refused'` when it skipped and noticed): a
caller's own "Added" snackbar would erase the skip notice from the single slot.
Only `'added'` counts as added — `'already-queued'` (a second Backup press while
the first is still queued) is named as such, never re-announced as added.
Everything else (layer-sync's hand-made layer pushes, curated publish,
deletes) relies on the server: a 403 on a library file from such a server is
that file's refusal (`libraryFileRefusal`, `PERMISSION_DENIED` with the
server's verdict detail): never read-only, never a credential failure, and
it re-asks `/me` (throttled to once a minute, `OWNERSHIP_REFRESH_MAX_AGE_MS`,
the backup's 403 re-ask too) so a stale `closedSeries` catches up;
layer-sync remembers the refusal in `refusedPushes`. On a server WITHOUT
`addFiles` a refused cover still fails the cover change (it may mean the
server just went read-only). Personal `edit`
layers stay writable everywhere (they are the account's own files). bunko's
refusal texts never contain "401"/"Unauthorized": `classifyWriteError`
matches those first and would clear the password.

**What stays local** is one predicate, `layerStaysLocal(layer, target)`
(`mokuro-hash.ts`; `target` = `{ serverCompilesMetadata, editLayerSync }`,
threaded through layer-sync's plan, the backup's layer sidecars and the
worker message): an untouched upgrade layer everywhere; `curated` everywhere
(it goes up only by an explicit Publish — not by sync, backup or export);
`edit`/`edit-<n>` where `editLayerSync` is `local`; and on a server that
compiles its metadata `original` and bunko's keepsake `curated-<n>` (sidecar
names rule 2 `layer_class` ServerKeepsake, whose PUT it refuses) — plus the
server's own model output (`isCloudModelOutput`, kind `ocr` with an `engine`
and a `cloud` stamp) even once edited: an edit forks into
`edit` there, but one begun before the provider said it compiles its metadata
(signing in, offline, a cloud-direct marker not read yet) edits the row in
place, and that edit stays on the device rather than replace what the model
wrote for every account — nor does bunko's later rewrite of that layer replace
it (`keepsLocalEdits`, as for an `edit` held back from a 0.7.x). Both hold while
the status says bunko OR the row was pulled from THAT provider while it did
(`cloud.server_compiled`, unindexed, honoured only where the target's provider
type equals the row's `cloud.provider` — `pulledFromCompilingServer`), so a
status that reads plain storage again (a stale cloud-direct marker, a failed
identity probe) changes neither. An export, a file and any other provider get
the layer as usual; a second WebDAV server is the same provider type, so a
backup there leaves the layer out too — a known limit accepted for 0.8.0
(R8): the protection matches on provider TYPE, never on the server, so a
second WebDAV server counts as the same provider. The other limit: a row pulled while the status
ALREADY read plain storage carries no mark, and is treated as plain storage's
(newest wins, pushed when edited). Its id half,
`layerIdStaysLocal`, also decides deletes: a layer that stays local by what it
IS is somebody else's file, so neither a local delete, its tombstone nor the
`.gz`-sibling tidy ever removes its cloud copy (the delete reports
`'kept-shared'`, and the user is told the shared copy stays). Writability is per layer (`canPushLayer`): a personal
id on a `push` bunko needs only `isReadOnly !== true` (a `registered` account
writes its own overlay), anything else also needs `canAddFiles` (and, on bunko
0.8, control of the volume: its 403 is remembered in `refusedPushes`). A personal
row on a WebDAV bunko (`push` or `local` — a 0.8 whose identity probe fell back
reads `local`, and an overlay pulled then is still this account's) records the
provider's `accountScope` in `cloud.account` (`personalLayerAccount`; push,
pull, `stampLayersSynced`) — only there do two accounts read two files at one
path, and elsewhere a scope need not even be stable within one account (Drive's
is `default` until its reader folder resolves, and a cloud-direct marker
reports no `editLayerSync`), so no other provider stamps or compares one: a row of another account on this device is never
pushed — by sync or by a backup's layer sidecars (`account` in
`generateVolumeSidecarsFromDb`) — and is replaced by this account's listed file
only while it holds no unsynced edit. Its delete never touches the file at its
path (that is the ACTIVE account's overlay): the tombstone carries the row's
account (`PendingLayerDelete.account`), and only that account's listings
retry, hide or spend it. **Accepted limit (owner, 2026-11-02):** signing out
keeps the device's volumes and layers, and IndexedDB holds ONE `edit` row per
volume, so after one account signs out and another signs in, the new account
sees and edits the previous account's row. Those edits reach the previous
account's overlay when it signs back in, and Publish uploads that row as
`curated` (`publishCuratedLayer` checks permission, not whose row it is). Not
fixed: it needs two accounts in turn in one browser.
A 403 on a reserved layer file (`isReservedLayerSidecarPath`)
is that file's refusal (`PERMISSION_DENIED`, remembered by layer-sync), never
a read-only demotion of the WebDAV provider.

**Layer ids at a glance** (reserved: `isReservedLayerId`). "Local" is
`layerStaysLocal` — never pushed by layer-sync, never a backup sidecar, never
exported or embedded:

| Id                                | What it is                                                         | Written by         | Local?                                                                         |
| --------------------------------- | ------------------------------------------------------------------ | ------------------ | ------------------------------------------------------------------------------ |
| `original`                        | pre-edit snapshot, Revert's base (read-only)                       | the editor         | on bunko only                                                                  |
| `updated-ocr`, `previous-ocr[-n]` | OCR-upgrade keepsakes (device-local)                               | the OCR upgrade    | while untouched                                                                |
| `edit`, `edit-<n>`                | the account's own corrections ("Your corrections")                 | the editor         | where `editLayerSync` is `local`                                               |
| `curated`                         | the library's shared corrections ("Shared corrections", read-only) | Publish only       | always                                                                         |
| `curated-<n>`                     | bunko's copy of a second `curated` a case merge found              | bunko only         | on bunko                                                                       |
| `ppocr-web`                       | the reader's in-browser OCR (#153)                                 | this browser       | on bunko                                                                       |
| `tr-*`, engine ids, hand-made ids | translations, server OCR, user layers                              | engines / the user | server OCR a cloud vouches for, on bunko (pulled from bunko: on that provider) |

So `edit` lives per account on a bunko that lists it in `per_user_layers`
(the server serves each account its own file at the same path), stays on the
device on any other bunko, and syncs as a normal layer file on plain storage
and in cloud-direct folders (the folder owner's file). Hand-made ids stay
shared library files. A backup sends an `edit` (or `curated`) file only AFTER
the volume's archive (`uploadVolumeFiles`, `volume-upload-order.ts`, Worker and
main thread alike): bunko refuses it with 409 `no-volume` while no `<Volume>.cbz`
is listed beside it. A refusal there fails nothing — the layer is left unstamped
and the next listing's layer sync pushes it. A PRIMARY whose title ends in such an
id (`Notes.edit.mokuro`, `X.curated.mokuro` — `primaryAnchoredOnArchive`) also
goes up right after the archive, since bunko reads that name as a layer until
the archive is listed; unlike a layer it is still required, so a failure there
fails the backup with the archive already on the server. Before the archive, a LAYER the
server refuses (403/409 or a non-auth `PERMISSION_DENIED`, `isLayerFileRefusal`)
fails nothing either: logged at debug, left unstamped for layer sync. A 401, a
5xx or a network failure there still fails the backup, as does any failure of
the primary sidecar or the cover.

**Shared layers are read-only; an edit forks into `edit`.**
`forksOnEdit(layer, status)` (`layer-kind.ts`) is true for `curated` always,
and on a server that compiles its metadata also for bunko's keepsake
(`curated-<n>`) and for server-stamped OCR rows (`isCloudModelOutput`) —
on a shared library those are the one copy everyone reads. Edit mode on such a
layer (`E`, quick actions, context menu) calls `forkIntoEditLayer`: it makes
`edit` from the displayed layer's pages when there is none (no cloud stamp, so
the push rule decides where it goes), switches the display to `edit` and
opens the editor there ("Editing your corrections — the shared layer stays as
it is"). An existing `edit` layer is never overwritten by a fork — nor one
only LISTED so far (pushed from another device, not pulled here yet): the
fork pulls that first (`pullOwnEditLayerBeforeEdit`), since a fresh copy
would be newer and replace it on the next sync. The layer
menu's **Copy to your corrections** (`copyIntoEditLayer`, after a confirm)
replaces its pages on purpose. A layer SWAP from inside the editor (L, the
toolbar strip) onto such a layer does not fork — the editor closes and says to
press E — or L could never cycle past it. `persistLayerPageEdit` and
`upsertLayerPages` refuse `curated` outright (`assertPagesWritable`); its name
stays renamable (a display name is local). Edits on the primary are unchanged
(primary + `edit`, above).

**Publish / Unpublish** (`layer-sync.ts`). Shown only when
`canPublishCurated(status, series, volume)` (per volume; the picker: Publish on `edit`, Unpublish
on `curated`; the badges read "Yours" and "Shared"). `publishCuratedLayer`
uploads the `edit` layer's own serialization (with its `edited` block) to
`<folder>/<stem>.curated.mokuro`, spelled as the LISTING spells the folder and
archive — the only code that writes `curated` — then writes the local
`curated` row with the same pages and the upload's stamp, so the next listing
neither pulls nor pushes it; a 403 is `'refused'` and writes nothing.
`unpublishCuratedLayer` deletes every listed copy — the `.gz` ones first, the
plain file (the one every reader takes while it is listed) last, the same
`deleteListedLayerCopies` its tombstone's retry uses — then the row. The
first copy that fails stops it, with the plain file still there: a 403 means
nothing anyone reads changed (`'refused'`: row kept, no tombstone; plain
first, a refused `.gz` would have become the shared layer); any other failure
removes the row and leaves a tombstone flagged `unpublish`, naming the provider the `curated` row was
synced with (else the active one; with neither, `'failed'` and nothing
changes — a provider-less tombstone would apply to every provider), the
only tombstone whose retry may delete a `curated` file (and only for an
account that may publish that volume). It carries the stamp of
the copy it meant (`file`): a listed `curated` that moved since is another
editor's newer publish — the tombstone is spent and that file pulled, never
deleted. Delete is never offered on
`curated` (it could only hide the shared file here); the settings panel hides it
too.

**Migration guard on shared servers.** The one-time
`migrateEditedPrimariesToEditLayers` stays local and additive and uploads
nothing itself: the `edit` row it makes goes where the push rule sends it —
nowhere on a 0.7.x bunko, the account's overlay on 0.8, the folder on plain
storage. It skips a primary equal to ANY of the volume's layers (read one at a
time through `layer-store.ts`, that volume only): `promoteLayer` stamps
`ocr_edited_at` like a hand edit and keeps its source, so a pre-epoch promotion
of `curated`, an engine layer or `updated-ocr` would otherwise go up as the
account's own corrections. And a personal row that stays local with
unsynced edits (`keepsLocalEdits`) is never pulled over: on a 0.7.x bunko the
listed `<Volume>.edit.mokuro` is the SHARED file, another account's work.

mokuro-bunko must, for all of this: list `edit` in `/login/api/me`'s
`per_user_layers` only when it keeps that file per account; report
`permissions.curated.scope` (`all` / `owned` / `none`) for the signed-in role,
with `volumes` (its uploads in folders it does not own) under `owned`;
answer a client PUT of `curated` without the right, or of `curated-<n>`, with
403 (`pre-upgrade*` and `previous-ocr*` are ordinary layer ids, governed like
any other hand-made layer); and (cloud-direct) write `curated: true` into the marker when the folder's
owner may publish.

**What OCR is called** (`reader/edit/ocr-label.ts`, pure). The primary and
every layer read from a file are named by what MADE the file: its
`ocr_engine.parts` (bunko: each tool, display order, `name` already a display
name, `version` optional) joined as "Hayai Nova 2.5 · PP-OCR Manga 0.3"; else
its `ocr_engine.id`'s display name (`layerNameForId`: "Hayai Nova", "PP-OCR
Manga"); else mokuro's — `mokuro <version>`, plain `mokuro` for an image-only
volume. Malformed `parts` (not an array of objects with a string `name`) count
as none.

- **The primary** is named by the maker of the CURRENT main,
  `VolumeMetadata.ocr_maker` (`MainOcrMaker`: engine id, parts, version;
  `mainMakerOfFile`), set by every install (`saveVolume`), the image-only
  upgrade and the OCR upgrade's `upgraded` (a file with no `ocr_engine` is
  mokuro's, whatever the replaced main was; an EDITED file's maker is unknown:
  cleared) and `recorded` with a stamped file; promoting a layer that knows its
  maker (`mainMakerOfLayer`: engine/`maker_engine`, parts, version) takes that
  layer's, any other promote keeps the main's. An edit keeps it: an edited
  Bunko main still reads "Hayai Nova 2.5 · …", never "mokuro 0.2.5" (the
  version Bunko writes). A row from before `ocr_maker`: its newest provenance
  entry while unedited, else `mokuro <version>`.
- **Layers.** A row remembers its file's `ocr_parts` and `mokuro_version` —
  the version its PAGES name (mokuro writes it on every page and the reader
  keeps it), else the file's — both unindexed (`layerFileMaker`). An `edited`
  file, or one with no `ocr_engine` (a file the reader wrote, re-imported) over
  a row that already knows its maker, leaves them as they were
  (`makerFieldsOnWrite`). Ids that say what a layer IS keep their names
  (corrections, `curated`, hand-made ids); an engine layer without parts is
  still named from its id. A set-aside main (`pre-upgrade[-n]`,
  `previous-ocr[-n]`) and the upgrade's `updated-ocr` are named by their maker
  ("mokuro 0.2.2"); `updated-ocr` keeps its engine in `maker_engine`, for the
  name only (an `engine` would file the mirror as server model output). Rows
  stored before versions were kept get theirs from their pages once per
  browser (`backfillSetAsideLayerVersions`, `set-aside-versions.ts`).
- **Whose name.** A typed name is the user's for good: a rename and a layer
  made by name set `named_by_user`, every rewrite carries it, and such a row is
  never relabelled. A row is relabelled only when it came from a file (cloud
  stamp, engine, maker fields, archive or upgrade marks) and still has a name
  the reader gave it (`isAutoNamedLayer`): the title-cased slug, the id's
  display name, v1.10.0's "Previous OCR"/"Previous OCR (n)" for
  `previous-ocr*` (`PREVIOUS_OCR_NAME_RE`, shared with its cleanup), "Updated
  OCR" for `updated-ocr`, or its current label. Such a row is SHOWN with the
  current label (`summarizeLayers`) and re-named on every rewrite from a file
  (`layerNameOnWrite`).
- **Pending server jobs** (`server-ocr-pending.ts`) are named the same way
  from the queue file's optional per-job `parts` (malformed → dropped, the job
  kept), else their generation id — the main file's job too, never "Text". A
  line shows the recognizer alone, the parts without versions only where two
  lines would read the same, cut to 16 characters (`distinctShortNames`); the
  label keeps the full name. Lines run soonest first: running by ETA, queued by
  ETA, then unpriced and held, ties in the server's order.

Edit mode is paged-mode only (`Reader.svelte` bails out under continuous
scroll). It's entered by the `E` key, the quick actions menu, the settings
toggle, or "Edit text" in the text-box context menu — all funnel through the
same `editModeRequest` store. Edits autosave with a short debounce
(`edit-session.svelte.ts`); `L` cycles the displayed layer and announces the
switch through the reader's in-overlay notification, the same channel other
hotkeys use. Pure editing/layer operations (history, geometry, layer CRUD,
kind inference) live in `src/lib/reader/edit/`; the DOM lives in
`src/lib/components/Reader/Edit` (the edit overlay/toolbar) and
`src/lib/components/Reader/Layers` (the layer picker and rename/new-layer
modal).

Cloud layer sidecars are named `<Volume Title>.<layer-id>.mokuro[.gz]`
(`layer-id` matching `[a-z0-9-]{1,32}`) beside the volume's archive.
A backup sends a layer whose id mokuro-bunko 0.8 anchors on the archive
(`edit`, `edit-<n>`, `curated` — a layer named "Edit" slugs to one) only AFTER
the `.cbz` (`uploadVolumeFiles`, `volume-upload-order.ts`, Worker and main
thread alike): bunko refuses it with 409 `no-volume` while no `<Volume>.cbz` is
listed beside it. A refusal there fails nothing — the layer is left unstamped
and the next listing's layer sync pushes it. Before the archive, a LAYER the
server refuses (403/409 or a non-auth `PERMISSION_DENIED`, `isLayerFileRefusal`
— bunko 0.8 answers 403 for an edited `previous-ocr*`, `pre-upgrade*` or
`curated-<n>` whatever the order) fails nothing either: logged at debug, left
unstamped for layer sync, which remembers the refusal. A 401, a 5xx or a
network failure there still fails the backup, as does any failure of the
primary sidecar or the cover.
`classifyMokuroSidecar` (`src/lib/util/sync/syncable-file.ts`) tells a listed
`.mokuro` apart from a layer file the same way it always disambiguated dotted
volume titles — by checking which stems have a `.cbz` in the same folder
listing — under **sidecar names rule 2**, which mokuro-bunko shares
(`bunko_core::sidecar_names`; the rule is spelled out above `LAYER_ID_RE`):
everything is read on the fold (`cloud-sync.md`, "One rule for names"), suffixes and ids
included, only `.cbz` defines stems, a primary wins over a layer reading, the id is
reported folded (`Vol 1.GCV.mokuro` is layer `gcv`, in a listing, an archive and an import
alike; all-digit ids are valid), a sweep (`FolderNames.volumeFiles`) takes every spelling
of the volume's files when its archive is alone of its fold and exact spellings only when
it is not, and never a file whose base is another archive's stem, a leading UTF-8 BOM is
tolerated on read, and every id the reader mints contains a letter
(`slugifyLayerId`). The vectors both sides test against are bunko's
`interop/contract/sidecar-names.json`, copied into `src/lib/interop/contract/` and run by
`sidecar-names.contract.test.ts` — and `src/lib/metadata/layer-sync.ts`
syncs layers for rows that already exist locally (installed or metadata-only), newest-wins, no merge,
and only between a row and the folder its backups go to (`isFolderOf`, `cloud-sync.md`). A
layer with no local record is filed by inferring its kind from the id alone:
`original` stays `original`, `tr-<lang>` is a `translation`, a known engine id
(`gcv`, `hayai`, `paddle-manga`, `ppocr-manga`, `ppocr-web`, `mokuro-fp16`, `mokuro`) is
`ocr`, anything else is a manual `edit`.

A pulled file must plausibly be a layer OF THAT VOLUME: the volume's page
count, or FEWER pages that each name one of the volume's images in order — a
bunko engine run omits the pages its engine crashed on, and
`alignLayerPages` (`reader/edit/layer-page-align.ts`) puts such a file back in
step by `img_path`, blank pages in the gaps. That needs the volume's own pages,
so a metadata-only row takes an exact count only and the download takes the
second look. A refusal is remembered per file stamp in localStorage
(`layer-sync:rejected-files`) together with the RULE that reached it
(`REJECTION_RULE`) — bump it whenever the acceptance rule widens, or browsers
keep refusing files the new rule would take.

A layer can be listed as BOTH `.mokuro` and `.mokuro.gz` (an engine wrote the
`.gz`, a client pushed the plain name over it). The plain file wins every read;
everything that removes or moves a layer works from all listed copies
(`ListedLayerFile.copies`): a delete reports `'gone'` only when every copy went
(else the tombstone stays), and takes them in one order
(`deleteListedLayerCopies`: `.gz` first, the plain file last, stopping at the
first copy that fails — a 403 or any other error — so a failure never leaves
an older `.gz` read in the plain file's place), a push removes the `.gz` it superseded
(best-effort, retried by later listings), and the volume delete/rename sweeps
corroborate per layer id so both copies ride together.

A volume rename (`renameVolumeFiles`) writes in a fixed order: PUT the
regenerated main at the new name (no regenerated main — a legacy caller
without a uuid — MOVES the stale one in its place), move the layers, move the
cover, move the `.cbz` LAST, and only then delete the stale main. The order is
so that an INTERRUPTED rename leaves inert leftovers: a sidecar with no
archive beside it is inert — mokuro-bunko has no sweep for one — whereas an
archive without its main may be treated as owing OCR by a server that acts on
what it finds (a cloud library waits 120 s before acting on arrivals; a local
DAV library is not known to wait). The stale main is deleted last either way.

A rename to another spelling of the volume's own name (`Vol 1` to `vol 1`) uploads the
main onto the listed one, as every upload does: that file is moved to the new spelling
after the upload and is never "the stale main". A store that answers `TARGET_EXISTS`
there compares names without case: the file keeps its listed spelling, which is no
failure. The collision gate runs before any write and asks by the fold, over every file
of the destination folder but the volume's own (by `fileId`). Anything of another volume
there, a main alone included, needs the user's overwrite, which deletes only that volume's
sweepable files, its main last (while it is there, a retry knows whose the rest is). What
no overwrite may clear refuses the rename even so: a file outside that set, the name of a
`.cbr`/`.zip`/`.rar`, a file of the volume itself that leaves its name only later
(`Vol 1.gcv.mokuro` for a volume renamed to `Vol 1.gcv`).

A retry finds the volume's own files at the new name, perhaps their only copy in the cloud.
The main there tells (`whoseMain`): byte for byte the one this rename would upload (then it
is not sent again), the last one this device uploaded for the volume (`mokuro_sha256` with
its `mokuro_sha256_cloud`), or the newer cloud main of an edited volume
(`updated_ocr_sha256`). Of several spellings of it the volume's own one counts, and the
upload goes onto that. Then nothing is asked or cleared but an archive of another size.
Another main with the volume's uuid still asks, and the overwrite clears only the files it
replaces. A caller without a `volumeUuid` has no main to tell by: any occupant of a
destination asks.

On a retry the old title can find a backup that stood beside the volume's (`STRASSE` for
`Straße`, `Vol  1` for `Vol 1`), now that its own files are gone from there. So once the
volume's main is at the new name, files in another spelling than the title's are taken only
beside a main with the volume's uuid; one that cannot be read takes nothing. The other way
round, a main written at a name that folds like the title (`VOL 1` to `vol 1`) makes the
rest of a backup spelled `VOL  1` read as another volume's: the uuid in its main says whose
it is (`titleLeftBehind`).

Two of the volume's files can go to one new name (`Vol 1.webp` and `Vol 1.WEBP`, two copies
of the archive on Drive or MEGA). Both move where the store holds both; else the second
stays at the old name, which is no failure, and nothing is deleted for it. The newer cloud
main of an edited volume that is only respelled is moved as it is, never uploaded over
itself.

`.mokuro` files themselves stay upstream format regardless of which layer
produced them, plus the provenance blocks above. A layer that carries an
`ocr_engine` (`servedEngineOf`) is a server's OCR and is filed as `ocr` whatever
its id — including the `<Volume>.<primary generation>.mokuro` bunko writes beside
an EDITED main when the recipe beneath the edit is outdated (it never replaces
an edited main) — except the CORRECTIONS ids above, which stay `edit`. A `gcv`
or `tr-<lang>` layer from the removed
experimental client-side OCR/translation engines still lists, displays and
deletes like any other layer — `KNOWN_ENGINE_IDS` (`reader/edit/layers.ts`)
and `isTranslationLayerId` (`layer-kind.ts`) keep classifying those ids
correctly on purpose, for devices that still have them in IndexedDB.
