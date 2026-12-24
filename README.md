# HyperDeck Fleet Controller

A single-writer daemon plus a zero-dependency web UI for controlling a rack of
Blackmagic HyperDeck recorders in FIRST video replay: fleet recording behind a
timecode gate, take-anchored tags, a clip selector sourced from the TC master,
solo/auto-fleet transports, FMS match seams, and a deep diagnostic surface.

## Run it

```sh
npm test                          # the suite (node --test test/*.test.js)
npm run simulate                  # daemon + in-process fake fleet, no hardware
node src/daemon/index.js --armed  # daemon against the real roster (data/settings.json)
```

The UI is served by the daemon at `http://127.0.0.1:8383`. `--armed` requires a
non-empty roster in `data/settings.json → decks[]`; simulate mode needs nothing.

## Documents

| Document | Owns |
|---|---|
| `handoff.md` | Orientation + status + next steps — the first read for a fresh session |
| `hyperdeck-plan.md` | Requirements (R-IDs), decisions (D-IDs), experiments (E-IDs) |
| `hyperdeck-architecture.md` | Module layout, state machines, data contracts, route list |
| `hyperdeck-impl.md` | Milestones, task acceptance, gates, running log |
| `docs/empirical-findings.md` | Bench-verified deck behavior (the empirical truth) |
| `bmd-hyperdeck.md` | Protocol reference distilled from both BMD manuals (33 sections) — required reading |
| `docs/debugging-tools.md` | The diagnostic surface: what each route answers |
| `docs/cua-testing.md` | Driving the UI through Computer Use (display trap, grid, fallbacks) |
| `docs/runbook.md` | The operational session runbook |
| `testbench.md` | The surveyed bench roster |

## Platform targets

Windows x64 (dev machine), Linux x64 (WSL Ubuntu 26.04), and Linux ARM64
(Raspberry Pi 5 — Bitwhiz / Bitsplit, the confirmed deployment-host candidates).
All three run the same zero-native-dependency code; each carries a verified
record in `AGENTS.local.md`.

## Accessibility

The fleet-bar and deck-card controls — transport, FMS, AUTO STOP, +10 s, MENU,
SET, SOLO / AUTO-FLEET, speed presets — are keyboard-focusable and activatable
with Enter/Space; dialog and export controls are native `<button>` elements.
Focus is visibly outlined, disabled refusals pair a tooltip reason with
`aria-disabled`, and state cues pair color with text or glyphs (status lights,
badges, SD percentages). The toast channel carries `aria-live="polite"`, and
the jog wheel steps are normalized (forward +1 frame, backward −1 keyframe).
The shuttle and jog tracks are pointer surfaces — drag or wheel, not
keyboard-activatable — and grey out with a tooltip reason on fleet decks. The
manual checklist lives in `hyperdeck-impl.md` under T6.7.
