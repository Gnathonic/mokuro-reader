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
pages); deep-link covers and cloud covers go through the same call. On the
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
image in a subfolder (`cloud-sync.md`). The
write queue (`cover-persist.ts`) routes by the same predicate. Never fetch or write a cover
from anywhere else. Synced-progress rows are minted after every progress sync
(`resolveSyncedProgress`), never from a view mount.
