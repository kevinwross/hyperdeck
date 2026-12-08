# HyperDeck Fleet Controller — Requirements & Plan

**Version:** 0.1 (requirements consolidation) · **Date:** 2026-12-07 · **Status:** draft for approval
**Sources:** requirements interview 2026-12-07 (Kevin), `handoff.md`, `testbench.md`, `docs/empirical-findings.md` (verified model, §1–§12), `bmd-hyperdeck.md` (protocol reference).
**Next after approval:** UI requirements discussion, then architecture + implementation plan.

---

## 1. Mission & operating context

A controller for a rack of **4–8 Blackmagic HyperDeck** recorders (one per camera feed, typically 4–6 at a FIRST robotics contest), used to build **video replay for FIRST contests**:

- A match/round (~2:30) is **recorded fleet-wide**, started by an operator **or by an FMS (Field Management System) match-start notification**.
- Between rounds (~3 min), a human **producer** decides — in **10–15 seconds** — which recorded moment to pull up and discuss.
- The producer **tags highlight candidates by timecode** during gameplay (and while reviewing recorded footage), then later jumps the fleet to a tag, jogs back to a good starting spot, and plays.
- The producer also composes via a **video switcher** fed by every deck's output, watching all feeds simultaneously.

**Design consequence:** the UI must be **fast, simple, and forgiving under time pressure**. One-click primitives over deep menus; no keyboard entry at tag time.

**Core fleet commands (unchanged from handoff):** record-all, stop-all, seek-to-TC, play-at-TC — all fan-out.

---

## 2. Verified platform facts the design builds on

(From `docs/empirical-findings.md`; re-stated here so the plan is self-contained.)

- **Ethernet = control plane + frame-exact positioning** (`goto: timeline`, `jog: timecode` — verified exact; forward direction; reverse-jog frame-exactness is a pending bench check). **REST/websocket = status, verification, events.**
- **Record ack ≠ rolling** (0.1–5.1 s): poll record state; never time from acks.
- **TC daisy chain verified** (`.153` master → 3 slaves, ≤1 frame at 1080p60). `reference locked` is **not** a TC indicator. Two silent failure modes (frozen TC, zero-on-disconnect) require **pre-take lockstep sampling** and **post-take `startTimecode` cross-checks** (§11/§12).
- **Keyframe grid = 1 s of footage** (`clip_start + fps·k`), verified on 8.5.2 and 9.0.2, H.264Medium, 30 & 60 fps. Not exposed via API; readback is source of truth. REST positioning is keyframe-quantized; Ethernet is exact.
- **Recording format follows the SDI input rate**, not deck settings (§11 correction).
- **Post-idle transient exists** (§12): the first coordinated action after idle can stamp divergent TCs — the gates must run even on the first take of a session.
- Protocol discipline: one persistent Ethernet socket per deck + `watchdog: period: 0`; REST needs `Content-Length`, fresh connections, verify-after-write, no request storms (single-threaded servers).

---

## 3. Requirements

IDs are preserved from the interview for traceability. Grouped by subsystem.

### 3.1 Layout & navigation

| ID | Requirement |
|---|---|
| R-01 | **Main panel** at the top of the UI window; most action happens there. |
| R-02 | **Settings control** on the main panel opens settings in a **new browser tab** — main panel stays visible/usable while settings are open. |
| R-03 | Settings page: parameter specification + **configuration management with save/load**. (Parameter details deferred to UI discussion.) |
| R-06 | **Bottom UI**: a representation of each individual HyperDeck — the home for per-deck status, especially out-of-normal-operation states. |
| R-11 / R-18 | Bottom-UI deck representations **mimic the deck front panel** (photos provided 2026-12-07): transport buttons (play/stop/record/search/rew/ff), MENU/SET, large TC readout, format + slot indicators, media/audio gauges, joystick wheel. Which elements are controls vs status displays: **open item** (see §5). |

### 3.2 Fleet model & deck roles

| ID | Requirement |
|---|---|
| R-05 | All main-panel actions are **fan-out to all decks** in the configuration. No per-deck targeting on the main panel. |
| R-07 | **TC master selection** lives in settings (chain-head unit configured `timecode input: internal`; participants `external`; non-chainable units fall back to internal TC per capability profile — handoff §6). |
| R-28 | **Solo** (official term): a deck operating independently from the fleet. Each deck control has a **Solo toggle**; when solo = true, **fleet commands do not apply** to that deck. |
| R-29 / R-38 | **Auto-fleet toggle** per deck. When true, the deck **exits solo and rejoins the fleet at the next synchronizing fleet action** — record-start, seek, or play-at-TC. Stop and speed changes do **not** trigger rejoin (stop applies to everyone anyway, R-31). |
| R-31 | **Fleet stop overrides solo**: stop-recording always stops every deck, solo or not. |
| R-32 | A **solo unit during playback stops at the end of the current video** and does not advance to the next recorded video (fleet decks would). |
| R-34 | **Rejoin procedure**: re-run the TC-chain gate; reset playback speed to the fleet's current/default speed; re-read deck state. A deck that went solo mid-recording may be out of sync until a good rejoin point — the synchronizing-action trigger handles this. |
| R-35 / R-39 | Solo/auto-fleet state is **not persisted** in configuration — session-only. **Defaults: solo = off, auto-fleet = on.** |
| R-06b | **Partial-failure policy (b):** a fan-out action proceeds with healthy decks and **flags the failed ones** prominently; one bad deck never aborts the whole action. |
| — (derived) | **TC master should never be soloed** — UI refuses or warns (solo is command-level; the physical TC feed is unaffected, but front-panel changes on a soloed master could shift the chain's meaning). |

### 3.3 Recording

| ID | Requirement |
|---|---|
| R-12 | Round recording (~2:30 typical) started by **operator button** or **FMS notification**. |
| R-25 / R-36 | **FMS integration = auto-start + scoping**: FMS match-start notification automatically begins a fleet recording **and** drives match identity/numbering for tag scoping and the recordings list. Main-panel Start remains as manual trigger/override. FMS API shape TBD (privately held) — **v1 defines the adapter seam** (interface now, implementation later). |
| — (from platform) | Record flow includes: input-signal guard, record-state verification (ack ≠ rolling), and the **pre-take TC lockstep gate** (§11/§12) — including abort-on-read-failure and the post-idle transient watch. |

### 3.4 Recordings list & "current video" state

| ID | Requirement |
|---|---|
| R-08 | Fleet recordings share the **same filename on every deck** with near-identical sizes. A **normalization function** will map one timecode to valid positions across the fleet (details deferred — §5). Main-panel playback is **fleet-wide**. |
| R-26 | **Current-video state:** clicking a tag makes its video the *current* video; the current video's tags take priority in the tag list; if nothing is selected, the **last recorded video is current by default**. Clicking a fleet tag **interrupts playback** — the whole fleet jumps to the tag location and stops (ready to jog + play). |
| R-27 (derived) | The current-take state drives: shuttle scrubber range, default tag-list scope, play/seek targets, and bottom-UI deck representations. |
| R-09 | Each deck's bottom-UI representation can be **opened** to show a **per-deck clip list** with the same playback controls scoped to that deck. Independent operation is a special case, not normal operation. (Fine details deferred.) |
| — (derived, from R-08 + solo) | Normalization must tolerate **per-deck clip-set differences** — a deck that recorded while solo has clips the fleet doesn't. |

### 3.5 Shuttle & jog

| ID | Requirement |
|---|---|
| R-10 | **Shuttle = absolute drag scrubber** across the current clip (typical clip ~00:02:40:00; drag spans start→end). Deck positions update ~**every 100 ms** (rate to be determined by experiment). Decks shuttle through the video and their **outputs show the landed frame** — operators watch all feeds via the switcher simultaneously (R-16), so fleet updates must be near-simultaneous. |
| R-14 | Shuttle replaces the spring-loaded ring (hard to simulate as a knob); **jog = mouse wheel** for frame-level fine adjustment. Vocabulary per editing convention: *jog* = frame-by-frame precision, stops when you stop; *shuttle* = rapid traversal. **Validate ergonomics in practice.** |
| R-15 | **During playback:** no fleet shuttle. Playback **speed changes are allowed** (preset buttons vs slider — TBD by experiment). **Per-deck shuttle/jog during playback is enabled via solo** (see R-24/R-28). |
| R-24 | **"Different angle" narrative:** producer solos one deck mid-playback and queues a different camera angle on it via the bottom-UI deck controls, while the rest of the fleet plays on. |
| R-17 | Reverse playback exists but jumps keyframes in reverse (forward plays frame-by-frame); reverse is not useful for display but works for jogging; reverse jog steps in keyframe increments. **Keyframe frequency is already answered by the verified model: 1 s grid** (findings §1/§10); not API-readable — use the verified constant + readback. Pending bench check: Ethernet `jog: timecode: −TC` frame-exactness (only forward verified). |

### 3.6 Playback & speed

| ID | Requirement |
|---|---|
| R-04 | Main-panel playback controls: **play start/stop** (fleet-wide), plus the recordings list and jog/shuttle above. |
| R-21 | **Pre-roll offset:** selecting a tag for playback auto-applies a configurable offset — **default −3 s** — fleet lands at `tag TC − offset`, producer jogs forward. Optimal value from experience. |
| R-22 | **Fleet-wide speed control**, including slow motion (e.g. flip to slow-mo mid-playback during a good moment). Speed values/presets: TBD by experiment. |
| — (derived) | Controller must **detect end-of-playback** (deck returns to preview) to update state and enforce R-32's solo stop-at-clip-end behavior. |

### 3.7 Highlight tags

| ID | Requirement |
|---|---|
| R-13 | Main-panel **tag button(s)** record highlight candidates by timecode. A highlight = clip details + video clip name + TC. Playback flow: **fleet → highlight point → jog back → play**. |
| R-19 | **Fixed six tag buttons** with **programmable labels** in settings (e.g. penalty, score, good defense, good offense, crazy, noteworthy). Pressing one records the **TC master's position** + label. No keyboard entry at tag time. |
| R-20 | Tags persist **for the whole event**; list is **scoped/narrowed by match** (FMS-driven, R-36). **Labels editable after the fact** — feeds post-game recap / halftime-show playlist generation. |
| R-23 | Tagging works **while viewing already-recorded footage** as well as live — the producer can "pick a better spot" and tag it. |
| R-26 | Tag-click behavior during playback: interrupt → fleet jumps to tag → stop (see §3.4). |

### 3.8 Settings & configuration

| ID | Requirement |
|---|---|
| R-02 / R-03 | Settings page in a **new tab**; parameters + **save/load configuration management**. |
| R-07 | TC master selection. |
| R-19 | Tag labels (six, editable). |
| R-21 | Pre-roll offset (default −3 s). |
| — (deferred) | Full parameter list to be defined in the UI discussion: fleet roster (identify decks by `unique id`, not IP/name), shuttle tick rate, speed presets, solo-related defaults if ever persisted, FMS adapter settings. |

### 3.9 Status, verification & safety (inherited from verified model)

- **Pre-take gate:** TC lockstep sample across the participating (non-solo) fleet — abort on any read failure, non-advancing TC, or spread > tolerance ( hardened in `probes/fanout-record.js`, findings §12).
- **Post-take gate:** every clip's `startTimecode` present and matching across units within tolerance; duration-vs-commanded sanity check.
- **Input-signal + format guard** before record (recording follows SDI input rate — mismatch = hard fail).
- **Verify-after-every-write**; reconnect → re-read state; watchdog off on every Ethernet connect.
- Per-deck status strip in the bottom UI showing out-of-normal states (R-06) — exact content pending the R-18 front-panel mapping discussion.

---

## 4. Out of scope / explicitly deferred

- Hardware record-trigger looping (`recordbit`/`timecoderun`, remote output) — needs Plus/Pro models; untested.
- FMS implementation details (API privately held) — seam only in v1.
- FTP egress (clip pulling), NAS, formatting, front-panel MENU/SET equivalents.
- Per-firmware branching — capability profiles instead (handoff §6).

---

## 5. Open items (experiment-then-decide, with suggested defaults)

| Item | Default to try | How decided |
|---|---|---|
| Shuttle update rate (R-10) | ~100 ms fan-out tick | Bench experiment: monitor switcher feeds + deck load |
| Drag vs wheel ergonomics (R-14) | absolute drag + wheel jog | Practice runs with mock footage |
| Speed values / preset-vs-slider (R-22) | presets incl. slow-mo | Bench experiment on `play: speed` range |
| Pre-roll offset (R-21) | −3 s | Producer experience |
| Front-panel → deck-card mapping (R-18) | controls vs status split | UI discussion (next session) |
| TC normalization function (R-08) | per-deck clip_start + start-TC alignment | Design + bench validation |
| Ethernet reverse-jog frame-exactness | assume exact until proven | Quick bench test (`jog: timecode: −TC`) |
| Solo-during-record clip divergence | normalize per-deck clip sets | Fold into normalization design |

---

## 6. Next steps

1. **UI requirements discussion** (Kevin + agent): screen-by-screen — main panel, bottom deck strip (front-panel mapping), settings page, tag list, per-deck view.
2. **Architecture plan:** daemon (Node, reusing probe disciplines) + web UI; API surface; state model (current take, tags, solo/auto-fleet, fleet status); FMS adapter seam; verification gates as first-class pipeline stages.
3. **Bench experiments** for the §5 items, in an order that keeps the deck fleet healthy (gates on, gentle cadence).
4. **Implementation plan** with phases and acceptance criteria (dry-run mode first, per handoff §6.4).