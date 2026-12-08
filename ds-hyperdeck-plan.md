# HyperDeck Fleet Controller — Plan

**Version:** 0.1 (plan input) · **Date:** 2026-12-07
**Purpose:** Implementation-planning input. This document captures the mission, verified platform constraints, architecture, requirements, milestones, acceptance criteria, experiments and risks, so that a detailed implementation plan (tasks, dependencies, estimates) can be derived from it.
**Sources:** requirements interview with Kevin (recorded independently in `ds-kevin-interview.md`), plus the verified empirical model in `handoff.md` / `docs/empirical-findings.md` (§1–§12) and the protocol reference `bmd-hyperdeck.md`.
**Independence note:** written without reading `hyperdeck-plan.md` or `kevin-interview.md`; it is an independent pass over the same material.
**Next after approval:** UI requirements discussion (per Kevin), then architecture detail and the implementation plan.

---

## 1. Mission and operating context

Build a **controller for a rack of 4–8 Blackmagic HyperDeck recorders** (one deck per camera feed; 4–6 typical) that produces **video replay for FIRST robotics competitions**:

- A ~2:30 match is recorded fleet-wide, started by an operator button **or an FMS (FIRST Field Management System) match-start notification**.
- A producer watches the game live via a **video switcher fed by every deck's output** and **tags highlight moments by timecode** during play.
- Between rounds (~3 min), with only **10–15 seconds** to decide, the producer picks a tag; the fleet jumps there, is jogged back to a good in-point, and plays — including **slow motion** — switching between deck angles as needed.
- Tags are kept for the whole event (match-scoped) and can be relabeled for post-game recap / halftime-show playlists.

**Users:** producer (primary, time-pressured), operator at the rack, remote users — same web UI.

**Design consequence:** one-click primitives, no deep menus, no keyboard entry at tag time, and visible per-deck state at all times.

---

## 2. Requirements summary

(Derived from the interview; IDs preserved. Full context in `ds-kevin-interview.md`.)

### UI & layout
| ID | Requirement |
|---|---|
| R-01 | Main panel at the top of the window; most action there |
| R-02 | Settings opens in a **new browser tab**; main panel remains usable |
| R-03 | Settings: parameters + **configuration save/load** |
| R-04 | Main panel: record start/stop, recordings list, jog/shuttle, playback start/stop |
| R-06 | **Bottom UI** per-deck representations; home for abnormal status; partial failure policy (b) |
| R-09 | Deck view expands to per-deck clip list + scoped playback controls |
| R-11 / R-18 | Per-deck UI mimics the front panel (photos supplied); control-vs-status mapping open |

### Fleet model
| ID | Requirement |
|---|---|
| R-05 | All main-panel actions are **fan-out** across configured decks |
| R-06 | Partial failure = proceed with healthy decks, flag failures |
| R-07 | TC master selectable in settings |
| R-28 | **Solo**: per-deck toggle; solo deck ignores fleet commands |
| R-29 / R-33 / R-38 | **Auto-fleet**: rejoin at the next synchronizing action (record-start / seek / play-at-TC) |
| R-31 | Fleet **stop** overrides solo |
| R-32 | Solo deck stops at end of current video during playback |
| R-34 | Rejoin: re-run TC gate, reset speed, re-read state |
| R-35 / R-39 | Solo/auto-fleet not persisted; defaults solo off, auto-fleet on |
| — | TC master should never be soloed (refuse/warn) |

### Recording
| ID | Requirement |
|---|---|
| R-12 | Record started by operator or undefined FMS/API trigger |
| R-25 / R-36 | FMS = auto-start + match scoping; Start button as override; API shape TBD, adapter seam in v1 |
| — | Record pipeline includes signal/format guard, roll verification, pre/post-take TC gates |

### Recordings, playback, speed
| ID | Requirement |
|---|---|
| R-08 | Fleet takes share a filename; **normalization** maps one TC across decks; fleet playback |
| R-26 / R-27 | **Current-video state**; tag click interrupts, fleet jumps + stops; last recording is default |
| R-15 / R-17 / R-22 | No fleet shuttle during playback; speed changes incl. **slow motion** (fleet-wide); reverse limited (keyframes) |
| R-21 | Tag playback pre-roll offset (default −3 s, configurable) |
| — | End-of-playback detection required |

### Shuttle & jog
| ID | Requirement |
|---|---|
| R-10 | Absolute drag scrubber spanning the clip (~2:40 typical); ~100 ms position updates (to be tuned); deck output previews landed frame |
| R-14 | Wheel = frame-level jog; validate drag/wheel ergonomics in practice |
| R-16 | Outputs feed a switcher; operator sees all feeds → near-simultaneous fleet updates |
| R-24 | "Different angle": solo one deck mid-playback and queue it via its controls |

### Tags
| ID | Requirement |
|---|---|
| R-13 / R-19 | Six fixed tag buttons, labels programmable; pressing records **TC master position** + label |
| R-20 | Tags persist for the event; match-scoped lists; labels editable after the fact |
| R-23 | Tagging works during live view **and** recorded-footage review |

### Settings & configuration
| ID | Requirement |
|---|---|
| R-07 | TC master |
| R-19 | Six tag labels (editable) |
| R-21 | Pre-roll offset |
| — | Fleet roster (key by `unique id`, never IP/name); full parameter list pending UI discussion |

---

## 3. Verified platform constraints

These are facts the implementation must respect (full evidence in `docs/empirical-findings.md`):

**Control planes**
- **Ethernet** (port 9993): line-oriented CR LF; read `500 connection info` preamble first; **one persistent socket per deck**; deck closes silent clients after `watchdog: period` → send `watchdog: period: 0`; on reconnect **re-read state** (a dropped socket can leave a recording running); concurrent-client cap → stale-socket retries.
- **REST** (port 80, base `/control/api/v1`): single-threaded server; **always send Content-Length** (chunked bodies hang the server); use `Connection: close`; retry on timeout/ECONNRESET; writes return 204 → verify with GET; port 443 dead.
- **Notifications**: websocket `ws://…/control/api/v1/event/websocket`; subscribe with `type: "request"`; subscribe returns a snapshot; channels default off.

**Positioning**
- Ethernet `goto: timeline: N` and `jog: timecode: ±TC` are **frame-exact** (forward verified; reverse pending check). Use Ethernet for all precision moves.
- REST `PUT /transports/0/playback {position}` is **keyframe-quantized**: nearest keyframe of the containing clip on the grid `clip_start + fps·k` (GOP = **1 s** of footage); exact ties round down; ±GOP/2 error mid-clip, worse near clip tails; no cross-clip snapping.
- A consistent **~1-frame offset** exists between planes' coordinates; readback deltas cancel it.
- Ethernet `transport info` → `timecode` is **clip-relative** (position − clip_start − 1); use `timeline` for position.

**Recording**
- **Ack ≠ rolling**: 0.1–5.1 s latency; poll `status: record` / `recording: true`.
- No input signal → deck refuses (`110 no input`); **recording format follows the SDI input rate** (check `inputVideoFormat`; mismatch = hard fail).
- **Timeline rebuilds after every recording** with clips matching the new clip's format; incompatible clips drop off the timeline (files remain on disk).
- REST `clipName` is bare name — deck appends extension.

**Sync / TC**
- TC daisy chain verified (head `.153` master, `timecode input: internal`; chain `→ .227 → .238 → .151`, slaves `external`); ≤1-frame fan-out start-TC spread at 1080p60.
- `reference locked` is **genlock only**; it read false through perfect TC sync.
- Two silent failure modes (frozen stale TC; zero-TC after head disconnect) that still record "successfully"; **post-idle transient** can stamp divergent TCs (findings §11/§12).
- No clock/NTP control in either API.

**Fleet**
- Bench: 4 × HyperDeck Studio HD Mini, firmware 9.0.2 / protocol 1.19, 1080p60, H.264Medium. DHCP → **key decks by `unique id`**; recommend static leases.
- `identify: enable: true` flashes a deck's front panel for ~10 s — useful in the UI ("find this deck").
- Capability profiles, not firmware-version branching: discover supported commands via the `commands` XML response.

---

## 4. Architecture

### 4.1 Component overview

```
┌─────────────────────────────────────────────────────────────┐
│  Web UI (served by daemon)                                  │
│  Main panel (top) · Deck strip (bottom) · Settings (new tab)│
└───────────────▲─────────────────────────────────────────────┘
                │ HTTP API + WebSocket push (state, events)
┌───────────────┴─────────────────────────────────────────────┐
│  Controller daemon (Node.js)                                │
│  ┌────────────┐ ┌────────────┐ ┌───────────┐ ┌────────────┐ │
│  │ Fleet      │ │ Deck       │ │ Tag /     │ │ Settings / │ │
│  │ orchestrator│ │ sessions  │ │ take store│ │ config     │ │
│  └─────┬──────┘ └─────┬──────┘ └───────────┘ └────────────┘ │
│        │  Ethernet: persistent socket per deck               │
│        │  REST: verification / status / events              │
│  ┌─────▼──────────────────────────────────────────────────┐  │
│  │ FMS adapter seam (interface; impl TBD)                 │  │
│  └────────────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────────┘
```

### 4.2 Daemon responsibilities

- **Deck sessions:** per-deck Ethernet connection (persistent, preamble, watchdog off, keepalive/backoff, reconnect → resync); per-deck REST client (Content-Length, close, retries).
- **Fleet orchestrator:** fan-out operations, partial-failure policy, solo/auto-fleet filtering, sequencing and gates.
- **State store:** authoritative in-memory fleet state (deck status, takes, current take, tags, solo flags) with push to UI subscribers.
- **TC engine:** parse/format NDF `HH:MM:SS:FF`, frames↔TC at per-deck fps; normalization across a take.
- **Take manager:** clip naming, pre/post verification, take records (per-deck file, start TC, duration, format), keeps "current take" pointer.
- **Tag manager:** tag creation from six buttons (master TC), match scoping, label editing, persistence across daemon restarts during an event (recommended).
- **Settings/config store:** fleet roster, TC master, tag labels, pre-roll, speeds, shuttle tick, FMS config; save/load named profiles (JSON on disk).
- **API server:** HTTP endpoints for the UI and the external record trigger; WebSocket (or SSE) for state/event push; static asset serving.

### 4.3 Operations model

All main-panel commands are **fleet operations** with a common pipeline:

1. Resolve participants = configured decks − solo decks (except **stop**, which includes all).
2. For auto-fleet decks, if the operation is a **synchronizing action** (record-start, seek, play-at-TC): run rejoin checks and add them back.
3. Pre-flight gates appropriate to the operation (see §5).
4. Issue per-deck commands **in parallel** with per-deck state machines; never block the fleet on one deck.
5. Verify per deck; classify results: ok / partial / failed; surface per-deck failures in the deck strip and a fleet banner.
6. Update authoritative state; push to UI.

Per-deck transport state machines:
`offline → connecting → idle/preview | recording | playing → error`
with reconnect backoff, resync on reconnect (re-read transport/configuration), and "recording continued while disconnected" detection.

### 4.4 UI structure (high level — detailed UI discussion next)

- **Main panel (top):** fleet record start/stop; speed selector; play/stop; recordings list (fleet takes; current take highlighted); tag button row (six); tag list for the current take (match-scoped, priority to current video); shuttle drag scrubber + wheel jog area.
- **Deck strip (bottom):** one card per deck, front-panel layout (transport buttons, big TC, format/slot, signal/health), solo + auto-fleet toggles, expandable per-deck clip list and controls.
- **Settings (new tab):** fleet roster, TC master, tag labels, pre-roll offset, speed presets, shuttle tick, FMS config, profile save/load; live status of each deck while adjusting.

Web UI implementation choice (framework vs vanilla) is an open decision — see §12.

### 4.5 External interfaces

- **UI API:** REST-ish HTTP + WebSocket push. Endpoints sketch: `GET /api/state`; `POST /api/fleet/record`; `POST /api/fleet/stop`; `POST /api/fleet/seek {takeId|tc}`; `POST /api/fleet/play {tc?, speed?}`; `POST /api/fleet/speed {speed}`; `POST /api/tags {labelId}`; `PATCH /api/tags/:id`; `GET/PUT /api/settings`; `POST /api/decks/:id/solo`; `POST /api/decks/:id/autoFleet`; `POST /api/decks/:id/identify`.
- **Record trigger (external):** `POST /api/external/record {matchId?, clipName?}` — same pipeline as the Start button; used by FMS later.
- **FMS adapter seam:** a `MatchTrigger` interface (e.g., `startMatch(matchId)`, `onMatchStart(callback)`) with a stub implementation; the concrete FMS API is privately held and lands behind this seam without touching the core.
- Security/deployment: private LAN, plain HTTP to decks (443 dead); daemon binds to LAN interface; no internet exposure assumed.

---

## 5. Verification & safety pipeline (non-negotiable rules)

Derived from the verified model; the controller must not ship without them.

**Pre-take gates (run before every coordinated record):**
1. **TC liveness/lockstep gate:** sample every participant's TC (master + slaves) twice ~4 s apart; **abort on any read failure**, on non-advance, or on spread > tolerance (e.g. 1 s, accounting for sampling skew). Run even on the first action after idle (§12 transient).
2. **Input guard:** input signal present and format == intended fleet format (recording format follows input).
3. **Transport guard:** nothing already recording (or reconcile per policy).

**Record sequence:** send record (parallel) → poll until `recording: true` per deck (ack ≠ rolling) → mark take live.

**Post-take gates (after stop):**
4. **Start-TC verification:** every deck's new clip has `startTimecode`, present and matching across decks within tolerance; flag deck-level anomalies.
5. **Duration sanity:** clip length vs commanded duration within tolerance; flag outliers (stop/roll latency variance seen on the bench).
6. **Take integrity:** file set complete; if a deck missed the take or recorded while solo, mark the take as degraded and surface it.

**Operational rules:**
- Stop-all always stops every deck (overrides solo).
- Reconnect → re-read full state; never assume a dropped command applied.
- Every write is verified by readback before being reported as success.
- TC master must not be soloed (UI refuses/warns).
- Partial failure never aborts a fan-out; it reports per deck.

---

## 6. Data model (sketch)

- **Deck:** `{ uniqueId, name, ip, model, firmware, capabilityProfile, online, transport: {status, positionFrames, displayTc, speed, recording}, inputFormat, referenceLocked, solo, autoFleet, lastError, disk: {free, total} }`
- **Take:** `{ id, clipName, matchId?, startedAt, endedAt, status: 'recording'|'complete'|'degraded', startTc (normalized), durationFrames, decks: [{deckId, file, startTc, frameCount, format, anomaly?}] }`
- **Tag:** `{ id, takeId, tc (master TC), labelId, label (snapshot, editable), createdAt, source: 'live'|'review', notes? }`
- **Settings/profile:** `{ profileName, decks: [{uniqueId, name, ip}], tcMasterUniqueId, tagLabels[6], preRollSec, shuttleTickMs, speedPresets[], playbackDefaultSpeed, fms?: {...} }`
- **Session state (not persisted):** `{ currentTakeId, solo flags, engine states }`

Internal time representation: **frames** everywhere internally; TC strings only at API/protocol boundaries (handoff planning decision).

---

## 7. Milestones (draft implementation phases)

Each milestone is a vertical slice where practical; UI work accompanies the daemon feature it exercises.

| # | Milestone | Content | Acceptance |
|---|---|---|---|
| M0 | **Skeleton + dry-run** | Daemon scaffold, config load, UI shell (main panel + deck strip + settings tab skeleton), dry-run mode, state push | UI renders with mock decks; dry-run toggles gate all writes; unit tests for TC math |
| M1 | **Fleet visibility** | Deck discovery/identify by unique id, Ethernet session manager, REST status polling, deck cards live, websocket events | All 4 bench decks visible, states/TC/format/signal correct; disconnect/reconnect resync works |
| M2 | **Record / stop fleet** | Record pipeline with pre-take gate, roll verification, take records, post-take verification | 5 clean 10 s fan-out records on the bench; gates block a deliberately broken chain; partial-failure reporting works |
| M3 | **Seek / play / speed** | TC normalization, frame-exact seek via Ethernet, play-at-TC, fleet speed (incl. slow-mo), end detection | Fleet seek lands within ±1 fr per deck; play starts within tolerance; speed switch during playback works; end-of-play updates state |
| M4 | **Shuttle & jog** | Drag scrubber (tick rate tuned), wheel jog, output preview behavior | Drag spans clip; updates near-simultaneous across decks at chosen tick; jog ±1 fr exact |
| M5 | **Takes, current-video, tags** | Recordings list, current-take state, six tag buttons (master TC), tag list scoping, editable labels, tag playback with pre-roll | Tag during live and during review creates correct TC; click tag → fleet jumps to tag−preRoll and stops; labels editable and persisted |
| M6 | **Solo / auto-fleet** | Solo toggles, command filtering, stop override, rejoin procedure at synchronizing actions | Solo deck ignores fleet play/seek; fleet stop still stops it; auto-fleet rejoins at next record/seek with gates re-run |
| M7 | **Settings + config save/load** | All settings params, profiles, save/load, live apply | Settings changed in tab apply without main-panel disruption; profiles round-trip |
| M8 | **FMS seam + external API** | MatchTrigger interface, external record endpoint, match id → take naming/scoping stub | Mock FMS event auto-starts a take; manual Start override works |
| M9 | **Hardening & validation** | Bench experiment results folded in, failure drills, 4-deck end-to-end replay run | Full operator workflow performed end-to-end on the bench with no manual intervention |

---

## 8. Bench experiment plan (decide the open items)

Run against the 4-deck bench, gates on, gentle cadence. Each item feeds a concrete design decision.

1. **Reverse jog frame-exactness** (Ethernet `jog: timecode: −N`) — confirm ±0 frame over a range; decide if the controller may use reverse jog directly or must use forward-only trims.
2. **Shuttle tick rate** — compare ~50/100/200 ms fan-out of `goto` across 4 decks: measure deck responsiveness, output preview latency (operator-visible), socket health; pick the default (and make it a setting).
3. **Playback speed semantics** — accepted `play: speed` values, slow-motion accuracy (frames vs expected), switching speed mid-play; behavior at clip/timeline end.
4. **End-of-playback detection** — status transitions on clip end vs timeline end; whether solo decks stop at clip end as predicted (R-32).
5. **Per-deck jog during playback** — verify behavior and whether it affects only the soloed deck.
6. **TC normalization inputs** — on 3–4 real takes: measure start-TC spread, duration/frame-count spread, and whether filenames/sizes match assumptions; design the normalization tolerance.
7. **Timeline rebuild effects** — what a take does to `/timelines/0` and clip lists; how the controller should refresh the recordings list.
8. **Post-idle transient characterization** — reproduce the first-action-after-idle divergence; confirm the pre-take gate catches it 100% of the time.
9. **Load/latency** — 10 Hz Ethernet gotos + low-rate REST status on 4 decks; confirm no server overload and acceptable UI latency; decide websocket vs polling per endpoint.
10. **Solo-record divergence drill** — solo a deck, record on it alone, verify the fleet take list/normalization handles the extra clip set.

---

## 9. Risks & mitigations

| Risk | Mitigation |
|---|---|
| TC-chain silent failures (frozen TC, head disconnect, post-idle transient) | Mandatory pre-take lockstep gate (abort on any read failure) + post-take `startTimecode` verification; alarms in UI |
| Partial fan-out leaves an unexpected deck recording | Stop-all overrides solo; post-take reconciliation; deck strip shows every deck's real state |
| REST single-threaded servers slow under load | Precision moves on Ethernet; REST for low-rate status; Content-Length + retries; no storms |
| DHCP address drift | Key by `unique id`; recommend static leases; discover by probe |
| Format mismatch churns timelines (mixed-format records) | Input-format guard before record; hard fail on mismatch; timeline-rebuild aware refresh |
| Normalization assumptions break (missing clip, solo record) | Per-deck clip-set differences handled explicitly; degraded-take marking |
| Reverse playback is keyframe-jump only | Don't rely on reverse for display; use forward-only trims / keyframe-aware reverse for jog |
| FMS API availability/timing unknown | Adapter seam with stub; manual Start as override; integration late-bound |
| Operator error during live event | One-click primitives; confirm only destructive actions; visible state; no deep menus |
| Disk space on long events | Per-deck free-space display; record-start guard optional; timeline rebuild awareness |

---

## 10. Open decisions (not yet answered)

1. **UI framework** for the web app (vanilla JS vs lightweight framework) — to be settled in the UI discussion with Kevin.
2. **Tag persistence mechanism** — daemon-side store persisted across restarts (recommended, event-scoped) vs in-memory.
3. **Take naming scheme** — how match ids/clip names are composed for fleet-wide takes (FMS-driven).
4. **Speed control UI** — preset buttons vs slider (experiment-driven).
5. **Shuttle tick default** (50/100/200 ms) — experiment-driven.
6. **Pre-roll default value** — start at −3 s, tune in practice.
7. **Front-panel → deck-card mapping** — which elements are controls vs status (pending UI discussion).
8. **FMS API shape** — privately held; seam only in v1.

---

## 11. Next steps

1. **UI requirements discussion** (Kevin + agent): screen-by-screen — main panel, deck strip front-panel mapping, settings page, tag list, per-deck expanded view. This is the agreed next activity.
2. Fold conclusions into this plan and produce the detailed implementation plan (task breakdown, sequencing, estimates).
3. Run the bench experiments in §8, starting with the gate/robustness items (1, 8) and shuttle tick (2).
4. Begin M0 (skeleton + dry-run) once UI requirements are settled.