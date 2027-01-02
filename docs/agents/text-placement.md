# OCR text placement

Part of the agent instructions for this repository: `CLAUDE.md` lists this file. Read it
in full before changing or reviewing code in this area.

### OCR text placement (auto font size)

`layoutLines` (`src/lib/reader/line-coords-layout.ts`) places every OCR line from its
`lines_coords` quad; `TextBoxes.svelte` renders ONE in-flow inline-block span per line and the
`positionPerLine` action snaps it onto its target with a measured transform (never
`position: absolute` — issue #254, Yomitan's cross-line scan).

- **Fixed-pitch grid, no per-character spans.** Japanese print is fixed-pitch, so every line
  is ONE text node stepped at a PITCH with
  `letter-spacing` (`gridSpacing` in `line-grid.ts`). The pitch is NOT `main / count`:
  - **Ink insets** (`glyph-insets.ts`, `inkInsets(text, vertical)` → `{ lead, trail }`). A
    detector's quad hugs the INK; a trailing `。、` inks a third of its cell, `」` its first
    third, `「` its last, a lone `一` in a column the middle. A quad spanning the ink covers
    `advance − lead − trail` cells, and the first CELL starts `lead` ems BEFORE the quad — so
    `LineLayout.inset` is usually negative. The table is calibrated on print (evidence in the
    module's doc comment); tune it there, with measurements.
  - **Tracked text.** When the solid pitch exceeds the quad's thickness, the glyphs are as
    big as the quad is thick and the rest of the length is per-character tracking
    (`ownPitch`): the run is flush with the quad's ends, not centred in n equal shares.
  - **Block-shared pitch** (`linePitches`). The clean lines of a block vote (glyph-count
    weighted median, lines of ≥ 4 cells first); a line takes the block's pitch when its ink
    would then end within `PITCH_TOLERANCE_CELLS` (0.75, absolute — not a percentage) of its
    quad's end, ANCHORED AT ITS START. Lines that do not fit vote again among themselves
    (ruby vs base text, a heading). Font size follows the pitch (cross-capped,
    block-uniform as before), so `「嫌だ」` is as large as the body text beside it.
- **Where the grid gives up.** Outside −0.35…1.5 em of spacing the quad or the text is wrong
  and the line renders unspaced, as before. Wrapped/banded/hidden lines are never spaced.
  The measurer and the line spans both run with kerning off.
- **Rotation.** A clean line whose quad is tilted renders in the quad's own frame:
  `translate(…) rotate(θ)` about the centre of a main × cross box (`lineFrame`,
  `lineTransform`). The dead band is length-aware: |θ| ≥ 2° AND the tilt must carry the
  line's end across more than `TILT_MIN_SHIFT` (0.35) of its thickness
  (`|sin θ| · main > 0.35 · cross`) — corner noise reads 2–11° on short lines that are level
  in print. `LineFrame.tilt` keeps the measured angle for the editor's quad operations. θ is
  CSS-clockwise, in (−90°, 90°]. The browser hit-tests the turned glyphs, so pop-up
  dictionaries scan along the slant. A rotated line is never clipped or wrapped; one that
  would cross another clean line falls back to the upright layout.
- **Original mode** is the file as it is: the file's PLACEMENT at the file's SIZE — and where
  the two contradict each other, the GEOMETRY wins. A block with usable `lines_coords` takes
  the same per-line path as auto — frame, block pitch, ink insets, letter-spacing, rotation —
  via `layoutLines(…, { size: 'file' })`. The size rule (`fileLineSizes`): a line can carry a
  size up to where its glyphs would close up by `FILE_MIN_SPACING_EM` (−0.05em) on its pitch
  (`maxSizeAtSpacing`; solid fullwidth text: `pitch / 0.95`) and up to `CROSS_SLACK` (1.2) ×
  its quad's thickness; the BLOCK renders at `min(font_size, its tightest full line's cap)` —
  one size per block, as the file has (full = ≥ 4 cells and not merged-columns; ruby-sized
  lines, under 0.7 of the block's median cap, don't pull the block down), and only a line
  that cannot carry even that goes lower, alone. So a consistent file (font_size ≤ ~5% over
  its pitch) keeps its size exactly, a smaller one gets positive spacing, and mokuro's usual
  overstatement (quad width incl. furigana: median +20%, p95 2×) no longer draws glyphs on
  top of each other or overflows the box. Still NOT auto: no fitted/uniform vote, no wrap
  containers, no overlap bands, no nudging/clipping, and a tilt is never refused; the ONE
  heuristic kept is hiding a re-captured duplicate line (same glyphs twice on one spot; its
  text is inside the line that hides it). A block WITHOUT
  usable `lines_coords` keeps the legacy whole-block paragraph at the raw `font_size`.
  Manual sizes use none of it.
- **The OCR editor agrees** (`EditableBlock.svelte`, geometry in
  `src/lib/reader/edit/block-geometry.ts`): `blockLineGeometries` runs the SAME
  `linePitches` vote over the block's lines, and a positioned line is one text node on that
  pitch (letter-spacing + the start inset as `text-indent`), centred across its quad; a
  tilted quad is the own-frame box with `rotate(θ)` — also while its contenteditable is
  open. The reader's font mode changes nothing there: the editor
  sizes each line from its pitch and RAW text (whole px) in every mode, not by the viewer's
  block-uniform size nor (in `original`) the file's `font_size`, which it re-derives from
  the quads on every quad edit. Line ops keep the tilt: move translates, resize
  drags one edge in the quad's frame (`resizeQuadEdge`), an inserted line is its neighbour
  in that frame; `resizeLine` squares up only UPRIGHT quads.
- Real-browser coverage: `e2e/novel-grid.spec.ts` (a canvas-drawn novel page whose quads are
  measured off the drawn ink: glyph-on-cell drift, body-sized short lines, pointer-on-print
  hit-testing), `e2e/line-grid.spec.ts` (grid, rotation, hit-testing, turned cells, editing
  a tilted line), `e2e/char-offsets.spec.ts` (original mode, viewer and editor).
