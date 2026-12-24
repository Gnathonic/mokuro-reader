# Reader Input Contracts

How user input flows through the reader, and the contracts every input
handler must respect. The modules in `src/lib/reader/input/` are the
load-bearing implementation of this document — their doc comments carry the
details; this file is the map.

## Architecture

```
                        ┌─────────────────────────────┐
                        │   Reader.svelte             │
                        │   keyboard shortcuts,       │
                        │   page-flip + overlay       │
                        │   intents, volume nav       │
                        └─────────┬───────────────────┘
              props (callbacks)   │   keyboard / $pagedZoom
        ┌─────────────────────────┼─────────────────────────┐
        ▼                         ▼                         ▼
┌───────────────┐        ┌───────────────┐        ┌───────────────────┐
│ PagedViewport │        │ VerticalScroll │       │ HorizontalScroll  │
│               │        │ Reader         │       │ Reader            │
└───────┬───────┘        └───────┬───────┘        └─────────┬─────────┘
        │     each surface owns ALL of its pointer input    │
        ▼                        ▼                          ▼
   PointerGestureTracker · TapDiscriminator · classifySwipe · MotionGate
                  (src/lib/reader/input/ — shared machinery)
```

Each reading surface owns every gesture that starts on it. Reader owns
keyboard shortcuts and supplies intent callbacks (`onPageFlip`,
`onOverlayToggle`); it never touches pointer events.

## The shared machinery

| Module                  | Owns                                                                                                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pointer-tracker.ts`    | THE pointer state machine: pan threshold, pinch upgrade/downgrade/re-baseline, capture policy, leak-proof window-level release, `wasDrag`/`wasPinch` |
| `gesture-target.ts`     | Element-role classification (`textbox` / `interactive` / `page`) and the keyboard-ignore guard                                                       |
| `tap.ts`                | Tap vs double-tap timing (300 ms), deferred vs immediate commit, text-box dismissal swallowing                                                       |
| `swipe.ts`              | Pure swipe-to-flip classification (edge gating #186, pinch suppression, thresholds)                                                                  |
| `motion-gate.ts`        | The interrupt contract: what must stop before new motion starts (`beforeZoom` / `beforeManualPan` / `beforeAnimatedScroll` / `beforeNav`)            |
| `deferred-placement.ts` | A next-frame view placement (the continuous strips' opening position) that every gate intent flushes first, so it never lands on top of input        |

Surfaces hold only **policy** (config objects) and **actuation** (scroll
writes, camera moves); classification and lifecycle live in the shared
modules.

## Contracts that must not break

### `.textBox` is an input-routing protocol, not styling

OCR text boxes own their gestures (see `gesture-target.ts`):

- **Double-tap on a text box is the AnkiConnect card-capture gesture.**
  TextBoxes.svelte handles it and `stopPropagation()`s; surfaces must also
  filter taps by role so pointer-based detection never zooms from a text
  box. Breaking this breaks users' Anki mining flow.
- Mouse/pen drags on a text box are **text selection** (Yomitan/Migaku
  scanning) — never a pan. Single-finger **touch** is the exception: it
  pans everywhere, because touch has no drag-selection gesture.
- After interacting with a text box, the next tap outside is a
  **dismissal** — it must not toggle the overlay
  (`TapDiscriminator.noteTextBoxInteraction`).

### Controls on a page keep their click (role 'interactive')

A streamed page that is not here has a button in its place ("Try again", "Sign in").
The scroll surfaces capture the pointer on press, which would send the click to the
surface instead, so `suppressPan` is true for role 'interactive' there, for every
pointer type. The paged surface captures only past the pan threshold and needs no rule.
The button stops Space and Enter from reaching the window, where they turn the page.

### The edit overlay owns its blocks (`.editBlock`, role 'editor')

In OCR edit mode (`EditOverlay.svelte`) every block renders as an
`.editBlock` with `[data-edit-handle]` resize handles. The overlay
`setPointerCapture`s its own presses and lets them **bubble** — it never
stops propagation. The surface's tracker therefore adds an editor press to
its pointer map like any other, but classifies the role first and **never
pans, tap-toggles, or zooms from role 'editor' — for any pointer type**
(unlike `.textBox`, where touch still pans). The release bubbles too, so the
map drains (a swallowed `pointerup` would leave a phantom pointer behind).

The page background keeps its read-mode gestures, so the user can pan and
pinch while editing; with the "draw box" tool armed the overlay marks its
root `[data-edit-draw]`, which classifies as 'editor', and owns the next
background drag instead.

Pinch still wins everywhere, and bubbling is why: a second pointer makes two
in the surface's map, so the surface pinches — and the editor **yields**. A
block/line drag or a draw in flight watches the window for a second
`pointerdown`, cancels itself, releases its capture, and rolls back whatever
it had moved (`EditSession.cancelGesture` — a cancel, not an undo, so the
aborted drag is never left on the redo stack). The press that caused the
yield never starts a drag or a draw of its own.

### Escape belongs to the view on screen first

`+layout.svelte` turns Escape into "back" for the whole app, and its window
listener runs before the reader's (it was registered first), so the reader
cannot stop it from its own handler. While the OCR editor, the layer picker or
the layer name prompt is open, the reader holds a claim
(`claimEscape`, `lib/util/escape-claim.ts`) and the layout stands down. A new
reader surface that closes on Escape joins that claim, or Escape leaves the
reader along with it.

### Pinch always wins

Two pointers upgrade to pinch no matter where they pressed (text box
included). Pointer-set changes re-baseline; dropping to one pointer
ends the pinch. The survivor continues as a pan only on surfaces with
incremental deltas (`pinchSurvivorPans` — paged); absolute-baseline
surfaces (scroll readers) require a fresh press.

### Releases are window-level

`pointerup`/`pointercancel` listen on the window, always. A release landing
on an overlay or outside the browser must still clean the pointer map —
phantom entries get misread as pinches (this was a live production bug).

### One gesture at a time (MotionGate)

Every handler that starts motion opens with the gate call matching its
intent. Never call `finishNow`/`stop`/`stopPan` combinations inline — add
to the gate if a new intent appears.

A view placement deferred past mount (the continuous strips place their
opening page one frame later) is a motion owner too: it goes through
`DeferredPlacement`, and every gate intent `flush()`es it before anything
else. Otherwise a key pressed before that frame — Page Down right after
switching into continuous mode — scrolls, and the frame then snaps the view
back to the opening page, losing the press. A handler that MEASURES the
view before its gate call (the vertical strip's arrow and setting-off page
keys read the page nearest the centre first) flushes it itself, at its top:
measured unplaced, the strip is still at its top and the turn heads there.

### Wheel granularity decides the zoom's shape (#259)

A wheel stream is classified as **fine** (trackpad, precision wheel,
synthetic pinch) or **notched** by `WheelStreamClassifier` — once per event,
at the top of each surface's `handleWheel`, shared by the intent check and
the zoom so the stateful classifier is never asked twice.

- **Fine streams zoom continuously** at the cursor, through the same
  anchored path a pinch uses. Stepping a ladder on a device that reports
  every millimetre of travel is what #259 reported: nothing, nothing,
  nothing, lurch.
- **Notched streams keep the level ladder** — one notch is one deliberate
  step, and mouse users are untouched.
- **A fine ctrl/meta+wheel is a pinch, so it always zooms**, whatever
  `swapWheelBehavior` says. Chrome and Firefox deliver trackpad pinch as a
  synthetic ctrl+wheel; only Safari has real pinch events. Without this a
  Mac user with the swap on has no working pinch at all. A _notched_
  ctrl+wheel is a genuine keyboard chord and keeps the swap semantics.
- Classification is **sticky per stream** and only ever upgrades to fine:
  trackpad momentum reports large round deltas indistinguishable from
  notches, while a mouse never reports the small ones. Erring toward fine
  costs a precision-wheel owner a smooth zoom, which is what they wanted;
  erring the other way is the bug.

Wheel zoom has no release event, so a fine stream settles on an idle
timeout (`WHEEL_ZOOM_SETTLE_MS`) — that settle is what clamps the paged
camera into bounds and reports reading progress.

### Page keys scroll a tall page before turning (#283)

With the `pageKeysScrollFirst` profile setting on (the default), Page Down /
Space / Page Up scroll content taller than the screen a screenful at a time
(12.5% overlap) and turn only once its far edge is in view; a backward turn
opens the previous page at its end. The horizontal strip applies it on both
axes, in reading order: down a spread taller than the screen (original size,
or a user zoom), then along one wider than the screen — back at its top for
each new column — then the spread step; a turn onto an oversized spread opens
it at its reading start and top (backward: end and bottom), never centred.
Off reproduces the old always-turn paths exactly. Arrow keys, taps, swipes,
edge zones and the wheel are untouched. The decision is the pure
`pageKeyStep` (`src/lib/reader/page-key-step.ts`); every surface feeds it the
view **at its scroll target** (`PagedCamera.verticalExtent`,
`ScrollAnimator.restingTarget`), never the animated position — a held key's
auto-repeat must chain from where the last step will land, or it re-scrolls
a half-finished glide and stalls at the page's end. In the continuous
vertical strip the key acts on the first page with content hidden in its
direction (`stripPageKeyTarget`), never the page nearest the view centre:
beside a short page that is the wrong page — a tall page's top filling the
screen never scrolled, and a short page after a tall one was turned past.

### Swipe-to-flip is edge-gated (#186)

A touch swipe flips the page only if no pannable content was hidden in the
swipe's direction **when the gesture began**. Gestures that pinched never
flip (`tracker.wasPinch`).

### Tap timing differs by surface family — deliberately

- Scroll readers: **deferred** — overlay toggles 300 ms late so a
  double-tap (zoom) never flashes it.
- Paged: **immediate** — overlay toggles instantly on every tap; a
  double-tap toggles twice (net zero) and zooms, reproducing the native
  click/click/dblclick sequence paged mode has always had.

### Settle reasons gate progress reporting

Zoom settles carry a `SettleReason` (`zoom-controller.ts`): only
`'gesture'`/`'interrupt'` settles report reading progress; `'nav'` and
`'reset'` settles are superseded by whatever caused them.

## Per-surface policy matrix

| Policy         | PagedViewport                        | Scroll readers                          |
| -------------- | ------------------------------------ | --------------------------------------- |
| Capture        | deferred (at drag threshold)         | immediate (at pan press)                |
| Pan deltas     | incremental → `camera.adjustView`    | totals → absolute scroll from baselines |
| Text-box pan   | suppressed for mouse/pen only        | suppressed for all pointer types        |
| Pinch survivor | keeps panning                        | ignored until fresh press               |
| Tap commit     | immediate                            | deferred (300 ms)                       |
| Swipe-to-flip  | yes (mobile setting, edge-gated)     | no (panning is the scroll)              |
| Wheel          | zoom, gap, or camera glide           | zoom, gap, or (native/strip) scroll     |
| Wheel zoom     | continuous (fine) / ladder (notched) | continuous (fine) / ladder (notched)    |

Ctrl/meta+shift+wheel is the page-gap adjustment chord on every surface
(paged writes `pagedGap`; scroll readers write `scrollGap` and sync
`pageDividers`), checked before the zoom intent. Binding rule: wheel combos
with a native browser meaning keep that meaning tuned for the reader
(ctrl+wheel zooms, shift+wheel stays a horizontal pan); the gap chord is
deliberately one no browser binds.

## Testing

Unit tests cover the shared machinery (`src/lib/reader/input/*.test.ts`,
`src/lib/reader/page-nav.test.ts`); Playwright e2e covers zoom geometry
(`e2e/zoom.spec.ts`). When changing gesture behavior, test manually with a
Japanese-learning extension (Yomitan/Migaku) enabled and verify the Anki
double-tap flow still captures.
