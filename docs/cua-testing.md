# Cua UI testing guide — fleet controller

Durable record of how to drive the hyperdeck UI (http://127.0.0.1:8383) through
computer-use (cua), learned 2026-12-21 across five bench runs. Read before any
cua session against the fleet UI.

## Environment

- **Two displays.** Display 1 = 1920×1140 at virtual (0,0) — operate there.
  Display 2 = 1920×1128 at x=1920 with a different scale factor: a window
  there renders the page larger and invalidates every coordinate (a run-2 REC
  click meant for REC landed on PLAY).
- Chrome's session restore can place a new window on either display regardless
  of `--window-position`. After opening, verify `bounds.x === 0`; if not,
  `Window.SetWindowVisualState Normal` → `Transform.Move {x:0, y:0}` →
  `Window.SetWindowVisualState Maximized` (a maximized window cannot be moved —
  restore first), then re-verify.
- Chromium exposes **no accessibility tree for web content** through this
  bridge (native chrome only: window frame, toolbar, tab Close button). No
  element ids exist for page controls → all page interaction is coordinate
  clicks against a fresh screenshot (`SCREENSHOT_REQUIRED` guard: take one in
  the same program before any coordinate click; snapshots invalidate between
  calls — re-read the tree before element actions).
- The tab/window **Close button IS in the native tree** → invoke it to close
  your own window (background, no focus steal).
- **Toasts are the feedback channel.** A click that fires a handler leaves a
  toast for ~2–3 s; capture inside that window to see refusals and results
  (gate aborts, load refusals, play counts). A silent IDLE after a click means
  the click missed the target — do not retry blind.

## Measured Fleet Control grid (display 1, maximized 1920×1140)

Column centers x≈102 (left) and x≈225 (middle); pixel-scanned edges: column 1
x≈55–150, column 2 x≈175–275. The gap x≈150–175 hits nothing.

Row centers: y≈435 · 535 · 630 · 720.

| Control | Click |
|---|---|
| REC | (102, 535) |
| STOP | (225, 435) |
| PLAY | (102, 435) |
| FMS  | (225, 535) |

Eyeballed coordinates from the rendered image have been wrong by a whole
column more than once — measure the PNG (border color `#4b4b54`, gradient
`#3b3b42→#2d2d33`, selection border `#4a9cc9`), don't guess.

## Run procedure (one click per leg)

1. **Open** `chrome.exe --new-window --window-position=0,0 http://127.0.0.1:8383`;
   place per Environment above.
2. **Prep:** sample the master deck's TC twice, 3 s apart. Frozen (equal) →
   click STOP (preview-restore unfreezes it; decks left positioned show a
   frozen position TC and the pre-take gate aborts with "TC master
   unreadable/frozen", findings §14 trap). Advancing → skip the STOP.
3. **REC** click; poll `/api/state` fleetMode ≤15 s (the pre-take gate can
   take ~4–5 s on the full gate). If not RECORDING, capture inside the toast
   window and read the refusal instead of retrying blind.
4. **Record** the wanted duration; **STOP** click; poll `/api/takes` for the
   new take to settle (verify is async, ~1–4 s; a late-published clip can
   leave the take degraded although the footage exists — findings §15/E-19).
5. **Load** the take's Start tag (selector caveat below); poll READY ≤8 s.
6. **PLAY** click; poll PLAYING ≤20 s — the per-deck seek phase can delay the
   mode by ~10 s; a 12 s window has missed it once.
7. Bounded play ends naturally (frames/60 s); poll IDLE ≤45 s. Then check all
   four deck TCs advance: post-play preview restore takes ~6 s on
   internal-clock decks, and a transient "issues" badge during restore is
   normal. A deck that was seeked but never played keeps its preview frozen
   until something restores it (stop/STOP path does).
8. **Cleanup:** close your window via the native Close invoke; leave the
   user's windows and FMS state as found (FMS sits beside REC's column —
   stray clicks arm/disarm it silently).

## Selector behavior (fixed 2026-12-21)

The recording take is CURRENT and expanded while it rolls — over an operator
selection or a prior collapse (an active recording is never silently hidden).
Once settled, selection (or the newest take) carries CURRENT and an operator
collapse is respected. History: before this fix a just-rolled take could
render collapsed and unbadged while a stale selection existed (cua runs 4–5);
the pixel-scan fallback that worked around it is no longer needed.

Clicking a tag row loads the whole row (the label and × stop propagation);
the absTc text is safe to click. The head click makes that take current and
expands it; the arrow toggles expansion. A take with no tags shows a
"no tags yet" row — there is no tag row to click; use
`POST /api/fleet/load-tag {tagId}` (the same endpoint the rows call).

## Cosmetic / unverified

- Shuttle readout (fixed 2026-12-21): tracks the loaded position during
  READY/PLAYING and resets to 0% at IDLE with nothing loaded — a finished
  playback no longer leaves a stale 100% parked on the control (runs 2–4
  symptom). DOM behavior is manual verification (no browser automation).
- The Start tag's offset vs the verified startTC jitters by a few tens of
  frames (master display TC at roll-confirm vs readback start); D-22 clamps
  load targets, so the jitter is harmless.