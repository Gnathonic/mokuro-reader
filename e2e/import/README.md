# Import test framework

Three questions about importing a volume, each with its own spec, all driven
through the real upload dialog in a real on-disk browser profile:

| Question                                             | Spec                                             | Runs on                                |
| ---------------------------------------------------- | ------------------------------------------------ | -------------------------------------- |
| Does this browser do what the import relies on?      | `platform.spec.ts`                               | every engine; Android                  |
| Does it store exactly what went in?                  | `integrity.spec.ts`, `durability.spec.ts`        | every engine; Android                  |
| …when the reader fetches the volume itself?          | `sources.spec.ts` (link, WebDAV)                 | every engine (WebDAV: dev server only) |
| Is each engine on the lane meant for it?             | `integrity.spec.ts` ("the lane an import takes") | every engine                           |
| Are header-read page sizes what the browser decodes? | `image-size.spec.ts`                             | every engine; needs ImageMagick        |
| Does memory stay flat as archives grow?              | `memory.spec.ts`                                 | every engine (Linux); Android          |
| Is a hostile or broken archive refused, cleanly?     | `limits.spec.ts`                                 | every engine                           |
| Is a file that changes meanwhile refused whole?      | `unreadable.spec.ts`                             | every engine, desktop only             |
| How long does it take, against other builds?         | `speed.spec.ts`                                  | any engine; opt-in                     |
| All of it, on a device nothing can drive (iPad)?     | `device.spec.ts` + `device/runner.js`            | any browser on the LAN; hands-on       |

```bash
npm run test:import            # correctness, all three engines, against the dev server
npm run test:import:memory -- --project=chromium
npm run test:import:support    # unit tests of the fixture writers (plain Node)

# Against a production build (what users run): build + preview, then point the suite at it
scripts/import-bench/rebuild-preview.sh 5184
E2E_PORT=5184 npm run test:import

# On an Android device or emulator (its own Chrome, files on its own storage)
IMPORT_ANDROID_SERIAL=<adb serial> E2E_PORT=5184 \
  npx playwright test -c playwright.import.config.ts platform integrity durability --project=chromium --workers=1
```

`E2E_CHROMIUM=/path/to/chrome` uses an existing Chromium, as in the main e2e suite.
Two runs at once need two output folders (`IMPORT_E2E_OUTPUT=test-results/import-2`):
Playwright empties the folder when a run starts, fixtures copied by the other run included.
`IMPORT_E2E_DEBUG=1` echoes the page's console — the first thing to reach for when an
import stalls on one engine.

## What the tests check, and why that way

**Integrity.** Fixtures are generated (`support/volumes.ts`): every page is a
different noise PNG, and the fixture's manifest holds each page's SHA-256. After
an import the spec reads the library back out of IndexedDB _in the page_ and
compares page for page, by hash. A dropped, swapped, truncated or empty page
fails by name. The matrix is every way a volume can be picked (`.mokuro` inside
the archive, beside it, gzipped beside it, pages at the root, images only,
several volumes in one archive, a pack of archives, a folder) times how the ZIP
container can legally be laid out (stored or deflated, data descriptors, zip64,
local and central extra fields of different lengths, a prefix before the first
entry, an archive comment, macOS/Windows droppings).

**Durability.** An import copies. The spec imports from a private copy of the
fixture, deletes it, reloads, and reads every page back. A stored page that
still points at the user's file passes every other test and fails this one.

**Memory.** The same shape is imported at two sizes, each in a fresh browser,
and the peak growth of the browser's whole process tree (anonymous memory, from
`/proc`) is compared. The assertions are on the _slope_ (extra memory per extra
byte imported), on a fixed _budget_ for the large import, and on the largest
single worker message. Sizes: `IMPORT_MEMORY_SMALL_MB` (128),
`IMPORT_MEMORY_LARGE_MB` (512); raise the large one to stress.

**Speed.** `speed.spec.ts` imports the same fixtures into several running builds
and compares medians. Serve builds with `scripts/import-bench/serve-ref.sh`:

```bash
scripts/import-bench/serve-ref.sh . 5190 &          # this worktree
scripts/import-bench/serve-ref.sh v1.11.0 5191 &    # a release
IMPORT_BENCH_TARGETS="candidate=http://localhost:5190,v1.11.0=http://localhost:5191" \
  IMPORT_BENCH_ASSERT=1 \
  npx playwright test -c playwright.import.config.ts speed --project=chromium --workers=1
```

**Platform.** `platform.spec.ts` tests the browser, not the reader: can a slice
of a picked file be stored in IndexedDB and survive the file's deletion; can a
worker write an origin-private scratch file whose slices can be stored; can
that file be removed the moment the save completes; can a Blob read from a row
be written back to it; is native raw-deflate there. The import's fast lanes
stand on these, and the engines allowed onto them are the ones that pass
(`storesBlobsFaithfully` in `src/lib/import/archive-reader.ts`); an engine that
fails the write-back stores copies of covers (`src/lib/catalog/owned-cover.ts`).
Four of them are marked as known to fail on WebKit, with the reason; the day one
of those "fails to fail", WebKit changed and the list can too. Run this spec
first on any new browser or device.

**Limits.** `limits.spec.ts` drops archive bombs on the reader (10 GB of zeros,
headers that lie about size, overlapping entries, a million empty entries, more
OCR text than fits in memory) and
archives it cannot read (encrypted, an unknown method, cut off). Each must end
in an error naming the file, with nothing saved, no scratch files left and
memory growth under 1 GiB. The rules and their numbers are in
`src/lib/import/archive-limits.ts`; its unit test also holds the big honest
shapes that must keep importing. An archive is limited by how much it GROWS when
unpacked and by its number of files, never by its size.

**Lanes.** Every lane stores the right bytes, so a wrong lane is invisible to
the integrity tests — an engine quietly demoted to the copy-everything lane
(a user-agent string that stopped matching did exactly that to headless
Chromium once) only shows as memory. "The lane an import takes" asserts it
from the worker traffic: no extraction worker for stored pages, no page
crossing as an ArrayBuffer for a large packed volume.

**Sources.** `sources.spec.ts` serves the same fixtures from a small HTTP/WebDAV
server (`support/file-server.ts`) and has the reader fetch them: by link
(`#/upload?cbz=…`) and from WebDAV storage through the download queue.

**Page sizes.** An image-only volume takes each page's size from the file's
header (`src/lib/import/image-size.ts`). `image-size.spec.ts` encodes real
images with ImageMagick in every format and EXIF orientation and compares with
what each engine's decoder reports; "unsure" is allowed, a different answer is
not.

**Memory.** `memory.spec.ts` imports each shape at two sizes in fresh browsers
and compares the peak growth of the browser's whole process tree: a slope (a
tenth of a byte per byte imported, at most), a fixed budget, and no worker
message carrying a large share of the archive. What remains on Chromium and
Firefox grows with the number of PAGES (some tens of KiB each: the row that
lists a volume's files), not with their size. WebKit has a bound of its own,
stated in the spec: it is only ever given pages that own their bytes, so its
memory follows the size of the import, once over.

## What each engine gets

|                                   | stored archive                                          | packed archive                                               | folder / loose files         |
| --------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------- |
| Chromium, Firefox, Android Chrome | pages are slices of the archive: nothing read           | a worker inflates into one scratch file (small sets: memory) | the picked files             |
| WebKit                            | a worker hands pages over in memory, a window at a time | the same                                                     | each page copied into memory |

WebKit's column is the conservative one on purpose, and it rests on the
Playwright build of WebKit: nothing here has run on a real Safari. If you can
run `platform.spec.ts` and `durability.spec.ts` on one, that is the evidence to
change it with.

## On a phone

`support/android.ts` reaches the device's own browser over adb (Chrome by
default, `IMPORT_ANDROID_BROWSER=samsung` for Samsung Internet), pushes the
fixtures to its storage and answers the file chooser with DEVICE paths. It
wakes the device and dismisses the keyguard first — behind a lock screen a page
gets no animation frames and every click waits forever — and fails with "unlock
the device" when it cannot. Fixtures land in
`/sdcard/Download/mokuro-import-test`; nothing else on the device is touched.
One device has one browser: `--workers=1`.

## On a device nothing can drive (Safari on an iPad or iPhone)

Without a Mac there is no WebDriver for iOS, so `device.spec.ts` turns the
test around: it HOSTS a session, and the page tests itself.

```bash
scripts/import-bench/rebuild-preview.sh 5184
IMPORT_DEVICE_HOST=<this machine's LAN address> IMPORT_DEVICE_PORT=8765 \
  IMPORT_E2E_SERVER=preview E2E_PORT=5184 IMPORT_E2E_OUTPUT=test-results/import-device \
  npx playwright test -c playwright.import.config.ts device --project=chromium
```

It serves the build over HTTPS (origin-private files and SubtleCrypto need a
secure context; the certificate is self-signed, so the device asks once) with
`device/runner.js` loaded ahead of the reader, and prints the address. On the
device: open it, download `import-test-shapes.zip` from the panel at the
bottom, unpack it in Files, tap **Pick ALL files** and select the folder's
files. The runner then

- imports every case through the reader's own upload dialog, answering the
  dialog's file input with the very `File` objects the device's picker returned;
- checks what was stored byte for byte, reloads, and checks again — and again
  on every later load, so "swipe the browser away and reopen" is a test too;
- probes what the lanes stand on: do Blobs that REFER to bytes (a range of a
  picked file, a scratch file, removed at once or a load later) read back
  intact now and after a load; does a `DecompressionStream`'s `close()` settle;
- with `import-test-sizes.zip`, climbs a size ladder per layout
  (`IMPORT_DEVICE_SIZES`, MiB, default `256,1024`), stopping a ladder at its
  first failure. A tab the system killed is recorded on the next load.

Every result is posted to the host and appended to
`.fixtures/device/reports-<port>.jsonl`. The session ends at its time limit
(`IMPORT_DEVICE_MINUTES`), at a `stop-<port>` file beside the reports, or — for
one device, with `IMPORT_DEVICE_END_ON_FINISH=1` — at **Finish** on the device;
the test fails if any import or read-back did. Memory cannot be
read on such a device: what is known is whether each size survives, and how
long it took. The port must be reachable from the device (a firewall usually
has a few open ones: use one of those). To compare builds, host a second
session on another port in front of another build (`serve-ref.sh`); one host
at a time may BUILD the fixtures.

### Unattended: opening the address is the whole job

`https://<host>:<port>/?auto=all` (or `auto=shapes`, `auto=sizes`) needs no
picking: the page fetches each case's files from the host into origin-private
files, hands the reader the `File`s those give, and deletes them once the case
is checked — as a person who deletes the download after importing. `&run=<new
word>` starts over from nothing, and the newest tab takes the test over from an
older one, so opening an address is also how to restart. A hidden page waits
(`page waiting-while-hidden`): it is throttled, and behind a locked screen
frozen. What this does NOT cover is the system file picker itself; the hands-on
steps above do.

**Safari on a Mac, from here.** A Mac reachable over SSH needs no certificate
if the host adds a loopback listener (`IMPORT_DEVICE_LOCAL_PORT=8766`) and the
port is forwarded: `localhost` is a secure context.

```bash
ssh -f -N -R 8766:127.0.0.1:8766 <mac>
# From a terminal of the Mac's desktop session (one made by its Paseo daemon;
# send keys with the Mac's OWN CLI, /Applications/Paseo.app/Contents/Resources/bin/paseo):
open -a Safari 'http://localhost:8766/?auto=all&run=1'
```

The Mac must be unlocked with Safari showing, or the page waits. That is the
user's everyday Safari profile: real persistent storage.

**WebDriver** (`device/webdriver.mjs <driver> <page> safari|ipad|simulator|chrome`)
opens the same address in a browser only a driver reaches and holds the session
until the run is over. Safari wants "Allow remote automation" ticked on the Mac
(Settings > Developer); an iPad also wants the Mac's cable, Trust, and Settings >
Apps > Safari > Advanced > Remote Automation; the simulator wants Xcode's
first-launch install finished. A WebDriver session is a private-window profile:
its storage ends with it and may live in memory, so sizes measured there are
not the device's everyday limits. For those, open the address on the device.

## Rules the harness follows

- **A persistent profile on a real disk, always.** Playwright's default
  contexts are private-browsing ones: IndexedDB and Blob storage live in RAM
  there (every memory number is wrong) and WebKit refuses to store a Blob in
  IndexedDB at all. Profiles and fixtures live under the worktree, never the OS
  temp dir, which may be a tmpfs.
- **No app modules in the page.** Everything the specs run inside the page
  (`support/page-scripts.ts`) uses web platform APIs only, so the same checks
  work on the dev server, a production build, an old release and a phone.
- **Fail fast, with the reason.** A crashed tab, an import that saves nothing
  and a page error are reported as such, not as a timeout.
- **Fixtures are cached** in `e2e/import/.fixtures` (git-ignored, cleaned by
  `disk-keeper`). A fixture is rebuilt when its spec changes.

## Layout

- `support/zip-writer.ts`, `support/images.ts`: fixture writers (streaming ZIP
  with zip64 / data descriptors / custom extras; noise PNGs). Unit-tested with
  `npx vitest run e2e/import/support`.
- `support/volumes.ts`: the fixture catalogue and its manifests.
- `support/app.ts`: the `app` fixture, the import drivers (`import`, `importLink`), `expectStored`.
- `support/android.ts`: the same harness on a device over adb.
- `device.spec.ts`, `device/runner.js`: a session for a device nothing can drive —
  hands-on, or unattended (`?auto=all`); `device/webdriver.mjs` opens it over WebDriver.
- `support/file-server.ts`: HTTP + read-only WebDAV server for fetched sources.
- `support/memory.ts`: process-tree memory sampler.
- `support/page-scripts.ts`: in-page readers (stored volumes, worker traffic, timing).
