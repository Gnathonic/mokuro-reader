# Images and covers

Part of the agent instructions for this repository: `CLAUDE.md` lists this file. Read it
in full before changing or reviewing code in this area.

### Images are raster only

SVG is an unsupported format. Every page, cover and thumbnail ends up behind a
`blob:` URL on the app's origin, served with the Blob's own `type`, so an
`image/svg+xml` or `text/html` Blob (or an untyped one the browser sniffs as
HTML) runs its script as the app when the user picks "Open image in new tab".
`src/lib/util/raster-image.ts` is the rule: a stored image's type comes ONLY
from its magic bytes (`toRasterImageFile`, `sniffRasterImageType`), for the
formats in `IMAGE_MIME_TYPES` — never from a remote `Content-Type` or a file
extension — and anything else is refused, never stored. `processVolume` types
every page and the thumbnail sidecar that way (non-raster pages become missing
pages; one that cannot be READ fails the whole import, `ArchiveUnreadableError`);
deep-link covers and cloud covers go through the same call. On the
way out, thumbnail/cover surfaces and the Anki `{cover}` field go through
`displayableCoverBlob` (a raster-typed Blob as is, an untyped one — older
archive imports stored thumbnail sidecars untyped — under a raster label, any
explicit non-raster type never), page object URLs are minted from a
raster-labelled view (`displayableImageBlob`, for pages stored untyped by older
builds), and `processThumbnails` re-types or drops any stored thumbnail whose
type is not raster.

### Canvases that are read back

A page canvas an image is drawn on and then read from (`toBlob`, `toDataURL`, `getImageData`,
or as the source of a resize) asks for `{ willReadFrequently: true }` on its FIRST
`getContext('2d')`; a later call's options are ignored. Some Firefox-based browsers read an
accelerated canvas back as zeros, which made every generated cover black (#422; measured with
`getImageData`, inferred for the encoders). `e2e/cover-readback.spec.ts` runs the import, the
cover crops and the Anki card under that fault, modelled.

### Cloud covers

`requestCover(vol)` (`src/lib/catalog/cover-service.ts`) is the only way anything obtains a
cloud cover: surfaces through `createCoverClaims`, the series-open pass through
`installCoversForSeries` (a candidate builder), the backfill's stale refresh with
`{ refresh: true }`. Its ladder: fresh row thumbnail → cached in `cloud_covers` (PROMOTED
onto the row when the volume is metadata-only AND read, `coverBelongsOnRow`) → fetch. A cached cover
whose recorded stamp is stale against the listing is fetched again (stampless rows wait for the
14-day expiry); a rewrite at the same key reaches cards already showing it
(`replaceCoverKeys`). A cover sidecar is a file DIRECTLY in the series folder, never a page
image in a subfolder (`cloud-sync.md`). A volume's key in `cloud_covers` is `coverCachePath(vol)`: its
archive's path, or its page folder's without one; never `vol.cloudPath` alone. A page folder that was
never opened gets its listed cover and nothing else: no row, no `.mokuro`, no `series.json` write. With no
cover listed, `coverFromFirstPage(uuid, page)` makes one from page 1 of a streamed volume. The
write queue (`cover-persist.ts`) routes by the same predicate. Never fetch or write a cover
from anywhere else. Synced-progress rows are minted after every progress sync
(`resolveSyncedProgress`), never from a view mount.

### Blank covers

Where a browser's canvases read back as zero, every cover made on one was stored as a
transparent WebP, and uploaded (#422). `src/lib/catalog/blank-cover.ts` is the one test for it:
from the file's bytes, never through a canvas, the very thing that fails there.
`mayBeBlankCover(size)` first, so an ordinary cover is never read or downloaded to be checked. A
blank cover counts as no cover: an import or a deep link drops a blank sidecar for a cover from
the pages, and the sidecar backfill never uploads one. `processThumbnails` rebuilds one from the
page the import would take, never a placeholder (`coverPagePaths`), or, on a row without pages,
clears it for the ladder above; a rebuild that is blank again writes nothing and waits for the
next page load. A streamed volume keeps its cover: it has no page here to make one from.

The sidecar backfill writes over a blank cover in the cloud, at the path it is LISTED at, from
an installed volume with a good one: the only listed file it ever replaces, on plain storage
only, never where the server compiles metadata, and never a cover that a page folder uses
(`pageFolderUsing`). A cover the user changes is uploaded beside the
LISTED archive, not under the local spelling of the titles (`cloud-sync.md`, duplicate folders).
