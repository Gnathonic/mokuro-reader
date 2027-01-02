# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## NEVER NAME A DEPLOYMENT. EVER.

**This is the one rule with no exceptions and no judgement calls. No deployment
is ever named in this repository.** That means:

- nobody's public instance, and no community or third-party server;
- none of the maintainer's own servers, NAS boxes or containers;
- no test, staging or rehearsal host.

Never write a real instance's domain, hostname, URL, IP address (public or
LAN), machine name, container name, port mapping or admin path. Nowhere means
nowhere:

- code, comments, tests and fixtures;
- docs, plans, specs, the README and this file;
- the CHANGELOG, commit messages and branch names;
- PR titles and bodies, issue comments and release notes.

Use reserved names instead: `example.com`, `example.net`, `*.test`,
`localhost`.

- A user's bug report may quote their server. Leave it in their text, and never
  repeat it in ours.
- Before every commit and every push, check the diff, the commit messages and
  the PR body for hostnames and IP addresses.
- If a deployment's name turns up anywhere in the tree, removing it is the first
  job, before anything else.
- This rule itself names none. Keep it that way: never add a "for example" here.

The only real addresses the repo carries are the app's own origins, which the
code needs (`src/lib/consts/index.ts` switches on them), plus `localhost` and
reserved example names.

## Project Overview

Mokuro Reader is a web-based manga reader for [mokuro](https://github.com/kha-white/mokuro)-processed manga. It's a SvelteKit 5 application with offline support, stat tracking, and Google Drive sync capabilities.

## Development Commands

### Essential Commands

- `npm run dev` - Start development server (localhost only; `npm run dev -- --host` to reach it from the LAN)
- `npm run build` - Build for production (`@sveltejs/adapter-vercel`, lockfile-pinned, runtime `nodejs24.x`);
  fails when `scripts/check-no-test-hooks.mjs` finds a cloud test hook in the output
- `npm run preview` - Preview production build (localhost only; `npm run preview -- --host` to test it from a phone or another LAN device)
- `npm test` - Run tests with Vitest
- `npm run test:coverage` - Run tests with coverage
- `npm run test:e2e` - Run Playwright e2e tests (see Testing for port caveats)
- `npm run check` - Type-check with svelte-check
- `npm run check:watch` - Type-check in watch mode
- `npm run lint` - Lint code (Prettier + ESLint)
- `npm run format` - Format code with Prettier

## Subsystem contracts: read before you touch the code

The contracts for each subsystem live in `docs/agents/`. They are part of this document, with
the same authority, loaded only when needed. **Before changing or reviewing code in an area
below, read its file in full**, and tell any agent you brief for that area to read it too. A
change that crosses areas reads each of them. A rule added for one of these areas goes in its
file, not here.

Each entry: the file, then the code it governs, then what it holds.

- `docs/agents/cloud-sync.md`: `src/lib/util/sync/**`. Providers, Google Drive (auth, errors, receipts, change feed), provider status, mokuro-bunko write access and case merge, duplicate folders.
- `docs/agents/database.md`: `src/lib/catalog/db*.ts`, `layer-store.ts`, `volume-state.ts`, any Dexie table. Schema versions and tables, layers as two rows, volume states.
- `docs/agents/mokuro-format.md`: reading or writing a `.mokuro` file. File format, provenance blocks, seal v1.
- `docs/agents/ocr-layers.md`: `src/lib/reader/edit/**`, `components/Reader/{Edit,Layers}`, `metadata/layer-sync.ts`, layer sidecars, backups and renames of a volume. Edit layer, layer ids, what stays local, series owners, Publish, OCR names, sidecar names, rename order.
- `docs/agents/cloud-bunko.md`: `catalog/cloud-bunko-marker.ts`, `server-ocr-queue.ts`, `series-queue*.ts`, control files. Marker and lease, queue file v2, scoped pulls, watches.
- `docs/agents/ocr-upgrades.md`: `catalog/ocr-upgrade-pass.ts`, `cloud-ocr-upgrade.ts`, `mokuro_sha256`. When a cloud `.mokuro` replaces the installed OCR.
- `docs/agents/series-json.md`: `src/lib/metadata/series-file*.ts`, `series-index-sync.ts`, shelf alignment. Format, index rules, merge, when it is written.
- `docs/agents/sync-files.md`: `volume-data.json`, `catalog.json`, `goals.json`, `positions.json`; `unified-sync-service.ts`, `src/lib/goals/**`, `src/lib/positions/**`. What syncs where, conditional reads, upload deferral, look-up visits, clock skew.
- `docs/agents/reading-history.md`: `src/lib/reading-history/**`, the reader timer, stats, position offers. Events, stats, long pauses, position across devices, devices, history sync.
- `docs/agents/text-placement.md`: `reader/line-coords-layout.ts`, `line-grid.ts`, `TextBoxes.svelte`, `EditableBlock.svelte`. Line grid, pitch, rotation, original mode, the editor geometry.
- `docs/agents/images-and-covers.md`: storing or showing an image Blob; `cover-service.ts`, thumbnails. Raster-only rule, the one cover installer.
- `docs/agents/streaming.md`: `util/sync/page-folders.ts`, `library-access.ts`, `reader/pages/**`, `catalog/{open-volume,stream-store,stream-scope,page-folder-verdicts}.ts`, any `PageFolder` or `stream` marker. Page folders: recognition, listing, account scope, streamed volumes.
- `docs/agents/environment-and-csp.md`: `.env*`, `vercel.json`, `src/lib/security/**`, adding a third-party host or script. Env vars, security headers, CSP phases.
- `docs/agents/bunko-interop-testing.md`: `src/lib/interop/**`, test-hook guards, `interop.yml`. Contract fixtures, the rig driver, hermetic builds.

A branch whose `CLAUDE.md` still carries these sections moves its own edits over with
`node scripts/port-claude-md-diff.mjs` (it says how).

## Architecture

### Core Data Flow

1. **Import/Upload**: Users upload ZIP/CBZ files containing manga images and a `.mokuro` JSON file
2. **Storage**: Data is stored in IndexedDB via Dexie:
   - `volumes` table: Metadata (title, UUID, page count, character count, thumbnail)
   - `volumes_data` table: Full page data and image files (File objects stored directly)
3. **Catalog**: Browseable library of all imported volumes
4. **Reader**: Renders manga pages with OCR text overlays and stat tracking
5. **Sync**: Google Drive integration for syncing read progress and profiles across devices

### Key Technologies

- **SvelteKit 5**: Framework (uses new Svelte 5 runes: `$state`, `$derived`, `$effect`)
- **Dexie**: IndexedDB wrapper for storing volumes and files
- **@zip.js/zip.js**: ZIP file extraction
- **Zoom architecture**: Shared ZoomController + measurement-based correction drives zoom in all reader modes (`src/lib/reader/zoom-*.ts`, `paged-*.ts`)
- **Flowbite Svelte**: UI component library
- **Tailwind CSS**: Styling
- **Vitest**: Testing framework

### Directory Structure

```
src/
├── lib/
│   ├── anki-connect/    # Anki integration for vocabulary mining
│   ├── assets/          # Static assets (icons, etc.)
│   ├── catalog/         # Volume library management (Dexie DB, thumbnails)
│   ├── components/      # Svelte components
│   ├── consts/          # Application constants
│   ├── import/          # File import pipeline and processing
│   ├── reader/          # Core reader logic
│   ├── settings/        # Settings stores and profiles
│   ├── styles/          # Shared CSS styles
│   ├── types/           # TypeScript type definitions
│   ├── upload/          # Legacy upload utilities
│   ├── util/            # Utilities
│   │   └── sync/        # Multi-provider cloud sync
│   │       └── providers/
│   │           ├── filesystem/
│   │           ├── google-drive/
│   │           ├── mega/
│   │           ├── onedrive/
│   │           └── webdav/
│   ├── views/           # Top-level view components
│   └── workers/         # Web Workers for background tasks
├── routes/
│   ├── +page.svelte           # Root page (hash router entry)
│   └── [...catchall]/         # SPA catchall for hash routing
└── app.d.ts                   # App-level type definitions
```

**Routing:** The app uses a hash-based router (`src/lib/util/hash-router.ts`) with views loaded dynamically from `src/lib/views/`. Routes like `#/series/uuid` or `#/reader/uuid` are handled client-side.

**Imports and config (SvelteKit 3):** `src/lib` is imported as `#lib/...`, a subpath import
declared in package.json (`"imports": { "#lib/*": "./src/lib/*" }`; SvelteKit 3 provides no
`$lib` and its `alias` option is deprecated). A subpath import names a file, so write the
extension it resolves with: a `.ts`/`.js` module as `.js` (`#lib/catalog/db.js`), a directory
as `/index.js`, a `.svelte` file or asset as it is, a `?query` after the extension.
`$app/env` (not the deprecated `$app/environment`), and the server env from
`$app/env/private` (not `$env/dynamic/private`). A worker's `new URL(…, import.meta.url)` stays
relative: `#lib` in a URL is a fragment. A branch still carrying `$lib` imports runs
`node scripts/migrate-lib-subpath.mjs | xargs -r npx prettier --write` (idempotent; issue #359;
it only REPORTS `$env/dynamic/private`, whose replacement is `import * as env`, a hand fix).
`src/migrate-lib-subpath.test.ts` runs its `--check` on the repo, so any old specifier fails
`npm test` — including one in a `vi.mock` string, where `$app/environment` still resolves (to
a module nothing imports) and the mock would silently never apply.
SvelteKit's options live in `vite.config.ts` (`sveltekit({...})`); there is no
`svelte.config.js`. The app registers its own service worker (`src/lib/util/sw-register.ts`, from
`hooks.client.ts`) with SvelteKit's registration off: SvelteKit 3 registers it
`{ type: 'module' }` in every build, the app CLASSIC in production, as SvelteKit 2 did.
`scripts/check-service-worker.mjs` (part of `npm run build`) runs the built worker and fails if
it no longer parses as a classic script or if a path it precaches is missing from the output
(`addAll` is all-or-nothing: no client could install).

### State Management

- **Svelte Stores**: Primary state management (writable, derived, readable stores)
- **LocalStorage Sync**: Many stores use `syncStore` utility to persist to localStorage
- **Key Stores**:
  - `volumes` (settings/volume-data.ts): Read progress tracking per volume
  - `currentSettings` (settings/settings.ts): Reader settings per volume
  - `profiles` (settings/settings.ts): User profiles with different settings
  - `miscSettings` (settings/misc.ts): Global app settings

### Svelte 5 Reactive Performance

- `$derived` and `$derived.by()` run for EVERY component instance
- If a component appears N times, derived operations run N times
- Expensive operations or logging in derived causes severe performance issues
- Remove debug logging once the issue being debugged is resolved
- Continuous mode keeps a sized wrapper for every page but mounts a page's
  image and text boxes only near the viewport (`reader/page-window.ts`, 2
  viewports, 100 ms dwell so an animated jump mounts nothing in between).
  Mounting every page's text made open / layer swap / rotate one forced
  layout over the whole volume (7–9 s on a 236-page manga).
- Never read `document.fonts.ready` per element — the getter forces a layout;
  use `fontsReady()` (`reader/fonts-ready.ts`, once per frame).
- Noto Sans JP is registered through the FontFace API (`util/web-fonts.ts`),
  not a `<link>`: as a stylesheet, Chrome re-decoded its subsets on every
  media-query flip (each rotation / breakpoint). Faces arrive after an async
  fetch, so text may first lay out in the fallback — `fontLoadEpoch`
  (`loadingdone`) re-lays text boxes out and resets the canvas measurer memo.
- The open volume's data reloads only when its `volumes` row CONTENT changes
  (`volumeRowSignature`): the store re-emits identical rows on any write and on
  every catalog→reader resubscribe, and each reload swapped every page image.

### Worker Pool Pattern

The application uses Web Workers for parallel cloud downloads:

- **worker-pool.ts**: Manages multiple worker instances with memory limits
- **download-worker.ts**: Handles individual file downloads and ZIP extraction
- Memory management prevents overwhelming the browser during large batch downloads
- Configurable concurrency and throttling for low-memory devices

## Important Patterns

### Settings Architecture

Three-tier settings system:

1. **Global defaults**: Hardcoded in settings.ts
2. **Profile overrides**: User-created profiles with custom settings
3. **Volume-specific overrides**: Per-volume settings that override profile

### Stat Tracking

Tracked per volume in the `volumes` store:

- Pages read
- Characters read (cumulative from the PRIMARY's pages, whatever layer is on screen —
  `statPages` in `Reader.svelte`; a translation or the in-browser OCR layer never moves it)
- Time spent reading (tracked by Timer component)
- Last read date and current page

### Reader Input Handling

All reader gesture handling (pan, pinch, tap, swipe, wheel, keyboard) goes
through the shared modules in `src/lib/reader/input/` — see
**`docs/INPUT-CONTRACTS.md`** for the architecture and the contracts that
must not break. Highlights:

- `.textBox` is an input-routing protocol: double-tap there is the AnkiConnect capture gesture, mouse/pen drags are text selection (Yomitan/Migaku) — never pans, never zoom
- Each surface owns its gestures via `PointerGestureTracker` config; Reader owns only keyboard + intent callbacks
- Before starting any motion, handlers call their surface's `MotionGate` intent method instead of ad-hoc `finishNow()`/`stop()` combinations

### Modal Button Z-Index

**Always add `relative z-10` to action button containers in modals.**

Night mode applies a CSS `filter` to `<dialog>` elements (see `src/lib/styles/night-mode.css`). The `filter` property creates a new stacking context, which resets all z-index relationships inside the dialog. Without explicit z-index, scrollable containers (`overflow: auto/scroll`) can capture click events instead of sibling button containers.

```svelte
<!-- ✅ Correct - buttons will be clickable even with night mode filter -->
<div class="relative z-10 flex justify-end gap-2">
  <Button>Cancel</Button>
  <Button>Save</Button>
</div>

<!-- ❌ Wrong - buttons may not receive clicks when night mode is active -->
<div class="flex justify-end gap-2">
  <Button>Cancel</Button>
  <Button>Save</Button>
</div>
```

**Why this happens**: Properties like `filter`, `transform`, `opacity < 1`, and `will-change` create new stacking contexts. Test modals with night mode ON to catch these issues.

## Testing

- Tests use Vitest with jsdom environment
- Component tests use @testing-library/svelte
- Run tests with `npm test`
- Example test files: `src/lib/util/count-chars.test.ts`, `src/lib/components/Settings/__tests__/QuickAccess.test.ts`

### E2E (Playwright)

- `npm run test:e2e` runs `e2e/*.spec.ts`. The config starts (or **silently reuses**) a dev server on port 5173.
- **Multi-worktree caveat**: if another worktree's dev server already owns 5173, the suite would run against that worktree's code. Set `E2E_PORT=<free port>` to start a dedicated server for the current worktree.
- `E2E_CHROMIUM=/path/to/chrome` points Playwright at an existing browser binary instead of downloading one (e.g. a build under `~/.cache/ms-playwright/`).
- The zoom specs import production modules (`zoom-controller.ts`, `zoom-layout.ts`, `page-detection.ts`) through the Vite dev server and drive them against synthetic page strips.

## Common Development Tasks

### Adding a New Settings Option

1. Add the setting to the `Settings` type in `src/lib/settings/settings.ts`
2. Add default value to `defaultSettings` constant
3. Update the settings UI component (e.g., ReaderToggles.svelte, ReaderSelects.svelte)
4. Use the setting via the `currentSettings` derived store

### Adding Cloud Sync Features

The sync system (`src/lib/util/sync/`) uses a provider abstraction. To extend:

1. For provider-specific features: modify the provider in `providers/<name>/`
2. For cross-provider features: update `unified-sync-service.ts`
3. New providers must implement the `SyncProvider` interface from `provider-interface.ts`

### Working with IndexedDB

Always use the Dexie instance from `src/lib/catalog/db.ts`:

```typescript
import { db } from '#lib/catalog/db.js';

// Query volumes
const volumes = await db.volumes.toArray();
const volume = await db.volumes.get(volume_uuid);

// Get OCR and files separately (V3 split tables)
const ocr = await db.volume_ocr.get(volume_uuid);
const files = await db.volume_files.get(volume_uuid);

// Update volume metadata
await db.volumes.update(volume_uuid, { series_title: newTitle });
```

## Extension Compatibility & DOM Keying

This app is designed for Japanese learning extensions (Yomitan, Migaku, etc.) that manipulate text content in the DOM. These extensions can interfere with Svelte's reactivity.

### The Problem

Japanese learning extensions aggressively mutate the DOM:

- **Yomitan**: Wraps text in `<span>` tags for dictionary lookups (relatively clean)
- **Migaku**: Aggressively mutates text based on user settings (very invasive)
  - Causes text carryover between manga pages
  - Prevents UI elements from updating correctly
  - Modifies settings panel controls

### The Solution: Keyed Blocks

Use Svelte's `{#key}` blocks to force DOM recreation when extensions interfere. When a key changes, Svelte destroys the old DOM and creates a fresh one, bypassing extension mutations.

**Why This Works for This App:**

- Page changes are discrete user actions (not continuous scrolling)
- No form state to preserve during reading
- Performance cost acceptable for intentional page transitions
- Extensions can't carry stale state across fresh DOM nodes

### Required Keying

**Manga Page Layout** (prevents text carryover):

```svelte
{#key currentPage}
  <MangaPage {pageData} />
{/key}
```

**Status Indicators** (counters, timers, badges):

```svelte
{#key tokenMinutesLeft}
  <span>{tokenMinutesLeft}m</span>
{/key}
```

**Any Dynamic Text** that extensions modify and needs to stay fresh.

### Markup Migaku Keeps Apart

Migaku gathers text by the nearest ancestor that is not inline, and writes it back word by word.
Keying does not help there; the markup decides (`e2e/helpers/migaku-like.ts` has the steps,
`e2e/migaku-text.spec.ts` guards the series page):

- A link around blocks (a card) is `display: block`, never `flex` or `grid`: for those two the tag
  decides, and `<a>` counts as inline. Then the whole card is one sentence, and everything after
  the last Japanese word of the name lands in the last line below it.
- Text beside an icon goes in its own `<span>` inside the flex parent:
  `<Icon /><span>Label</span>`. Bare text ends up in front of the icon.

### Where Keying Doesn't Help

**Settings Panel**: Migaku modifies the controls themselves, not just their parents. Keying the parent doesn't prevent this. Known issue with no current workaround.

### When NOT to Use Keyed Blocks

Don't use keyed blocks for:

- Form inputs (will lose focus/state)
- Large component trees (performance impact)
- Static content (unnecessary)
- Content that SHOULD persist across updates

### Testing

Test with Migaku enabled to catch DOM mutation issues.

## Git Workflow

### Worktree-Based Development (REQUIRED)

**CRITICAL**: This repository uses git worktrees for ALL development work. The main working directory must remain on the `main` branch at all times.

**Rules:**

- The main directory (`/home/nathan/Projects/mokuro-reader`) must ALWAYS stay on `main` branch
- NEVER create feature branches or make commits directly in the main directory
- All changes must be made through git worktrees in `/home/nathan/Projects/mokuro-reader-worktrees/`

**Starting new work:**

```bash
# Create a new worktree for a feature/fix
git worktree add ../mokuro-reader-worktrees/<branch-name> -b <branch-name>

# Or check out an existing remote branch
git worktree add ../mokuro-reader-worktrees/<branch-name> <branch-name>
```

**If asked to make changes without worktree context**: Automatically create an appropriate worktree (e.g., `fix/<issue>` or `feat/<feature>`) and work there. Do not prompt—just create it and proceed.

**Future note**: The protected branch will eventually move from `main` to `develop`.

### General Git Practices

**Don't auto-push during active development**: If `npm run dev` or `npm run preview` is running, the user is actively iterating on changes. Only commit locally and wait for explicit instruction to push. This keeps the commit history clean and allows for squashing/amending before pushing.

**Branch workflow**: Development happens on `develop`. `main` only takes releases, and they come
from `develop`: hotfixes too, never from a branch of their own. If `develop` holds something that
isn't ready, ask the maintainer before choosing another way. A pull request to `main` from anywhere
else is closed automatically (`.github/workflows/pr-target-close.yml`; only Dependabot's security
updates are exempt).

### Changelog and Release Notes

The release page is the version's section of `CHANGELOG.md`, and the app's update banner shows it.
Write it like 1.8.0 to 1.10.0:

- Only `### Added`, `### Changed`, `### Fixed`. No sentence on top, no advice, no closing line.
- One short line per point, about 4 to 12 words: what was fixed, or what the app does now.
- No explanation of causes or conditions, and no "no longer" in line after line.
- Points that are one thing to a reader share a line. Leave out what nobody would notice.
- Keep issue numbers and credits: `(#123, @handle)`.

The first notes of 1.12.4 broke this and had to be replaced. Three of its lines:

| Before                                                                                          | After                                                       |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Syncing no longer overwrites your cloud data when the cloud library hasn't loaded               | Fixed sync overwriting cloud data before the library loaded |
| Deleted series now go to the trash of Google Drive and MEGA. They use space until you empty it. | Deleted series go to the trash on Google Drive and MEGA     |
| Escape in the OCR editor no longer leaves the reader                                            | Escape in the OCR editor keeps you in the reader            |

## Known Issues and Considerations

- Cloud provider auth tokens may expire (Google Drive ~1 hour, others vary)
- Large volume imports may cause memory pressure on low-end devices
- Text selection in reader requires special handling to not conflict with drag panning
- Migaku extension aggressively mutates DOM and can interfere with UI controls
