# HyperDeck Fleet Controller — Requirements & Plan

**Version:** 0.3 · **Date:** 2026-12-08 · **Status:** approved (direction)
**Sources:** requirements interview 2026-12-07 (Kevin); UI prototype iterations 2026-12-07/08 (Kevin + agent); `handoff.md`, `testbench.md`, `docs/empirical-findings.md` (verified model §1–§12), `bmd-hyperdeck.md` (protocol reference).
**Supersedes:** v0.1 (requirements consolidation), v0.2 (UI design folded in). The `ds-hyperdeck-plan.md` / `ds-kevin-interview.md` files are from a separate session and are **not** part of this document.
**Next:** Gate M6 — see `hyperdeck-impl.md` for milestone status and the gate plan.

---

## 1. Mission & operating context

A controller for a rack of **4–12 Blackmagic HyperDeck** recorders (one per camera feed, typically 4–6 at a FIRST robotics contest; the handoff's "4–8" is superseded by Kevin's ≤12 upper end), used to build **video replay for FIRST contests**:

- A match/round (~2:30) is **recorded fleet-wide**, started by an operator **or by an FMS (Field Management System) match-start notification**.
- Between rounds (~3 min), a human **producer** decides — in **10–15 seconds** — which recorded moment to pull up and discuss.
- The producer **tags highlight candidates by timecode** during gameplay (and while reviewing recorded footage), then later jumps the fleet to a tag, jogs back to a good starting spot, and plays.
- The producer also composes via a **video switcher** fed by every deck's output, watching all feeds simultaneously.

**Design consequence:** the UI must be **fast, simple, and forgiving under time pressure**. One-click primitives over deep menus; no keyboard entry at tag time.

**Core fleet commands (unchanged from handoff):** record-all, stop-all, seek-to-TC, play-at-TC — all fan-out.

---

## 2. Verified platform facts the design builds on

(From `docs/empirical-findings.md`; re-stated here so the plan is self-contained.)

- **Ethernet = control plane + frame-exact positioning** (`goto: timeline`, `jog: timecode` — verified exact; forward direction; reverse-jog frame-exactness is a pending bench check, E-20). **REST/websocket = status, verification, events.**
- **Record ack ≠ rolling** (Ethernet 1.0–5.1 s; REST 0.09–5.1 s): poll record state; never time from acks.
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
| R-11 / R-18 | Bottom-UI deck representations **mimic the deck front panel** (photos provided 2026-12-07): transport buttons (play/stop/record/search/rew/ff), MENU/SET, large TC readout, format + slot indicators, media/audio gauges, joystick wheel. Which elements are controls vs status displays: **largely resolved by the prototype (§4.2); remainder tracked in §6**. |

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
| R-08 | Fleet recordings share the same **take name** (`{event}_{round}_{match}_{take}`); the **on-deck filename appends `_{deckid}`** (last 4 hex digits of the deck's MAC / `unique id`) so all decks' footage can live in one directory without collisions, and is **stripped on readback** to recover the take name (D-9). Near-identical sizes/durations is a **healthy-state** observation only — in degraded states durations diverge (findings §12), so normalization must clamp per deck and the post-take check uses tolerances, not size. A **normalization function** will map one timecode to valid positions across the fleet (details deferred — §6.1). Main-panel playback is **fleet-wide**. |
| R-26 | **Current-video state:** clicking a tag makes its video the *current* video; the current video's tags take priority in the tag list; if nothing is selected, the **last recorded video is current by default**. Clicking a fleet tag **interrupts playback** — the whole fleet jumps to the tag location and stops (ready to jog + play). |
| R-27 (derived) | The current-take state drives: shuttle scrubber range, default tag-list scope, play/seek targets, and bottom-UI deck representations. |
| R-09 | Each deck's bottom-UI representation can be **opened** to show a **per-deck clip list** with the same playback controls scoped to that deck. Independent operation is a special case, not normal operation. **UI deferred past v1 (Kevin 2026-12-22, D-19); interim surface `GET /api/decks/:id/clips`; the deck-card Search control renders disabled with its reason.** |
| — (derived, from R-08 + solo) | Normalization must tolerate **per-deck clip-set differences** — a deck that recorded while solo has clips the fleet doesn't. |

### 3.5 Shuttle & jog

| ID | Requirement |
|---|---|
| R-16 | **Switcher-fed monitoring:** the deck outputs feed a video switcher and the operator watches all feeds simultaneously (§1) — fleet-wide updates must land near-simultaneously so the switcher view stays coherent. |
| R-10 | **Shuttle = absolute drag scrubber** across the current clip (typical clip ~00:02:40:00; drag spans start→end). Deck positions update ~**every 100 ms** (rate to be determined by experiment). Decks shuttle through the video and their **outputs show the landed frame** — operators watch all feeds via the switcher simultaneously (R-16), so fleet updates must be near-simultaneous. |
| R-14 | Shuttle replaces the spring-loaded ring (hard to simulate as a knob); **jog = mouse wheel** for frame-level fine adjustment. Vocabulary per editing convention: *jog* = frame-by-frame precision, stops when you stop; *shuttle* = rapid traversal. **Validate ergonomics in practice.** |
| R-15 | **During playback:** no fleet shuttle. Playback **speed changes are allowed** (preset buttons vs slider — TBD by experiment). **Per-deck shuttle/jog during playback is enabled via solo** (see R-24/R-28). |
| R-24 | **"Different angle" narrative:** producer solos one deck mid-playback and queues a different camera angle on it via the bottom-UI deck controls, while the rest of the fleet plays on. |
| R-17 | Reverse playback exists but jumps keyframes in reverse (forward plays frame-by-frame); reverse is not useful for display but works for jogging; reverse jog steps in keyframe increments. **Keyframe frequency is already answered by the verified model: 1 s grid** (findings §1/§10); not API-readable — use the verified constant + readback. Pending bench check (E-20): Ethernet `jog: timecode: −TC` frame-exactness (only forward verified). |

### 3.6 Playback & speed

| ID | Requirement |
|---|---|
| R-04 | Main-panel playback controls: **play start/stop** (fleet-wide), plus the recordings list and jog/shuttle above. |
| R-21 | **Pre-roll offset:** selecting a tag for playback auto-applies a configurable offset — **default −3 s** — fleet lands at `tag TC − offset`, producer jogs forward. **Clamped to the clip bounds (D-22)** — never falls through to an adjacent take. Optimal value from experience. |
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

- **Pre-take gate:** TC lockstep sample across the participating (non-solo) fleet. **Failure policy is tiered (R-41 / D-1), not a blanket abort:** TC **master** unreadable / frozen / non-advancing → **abort** the fleet take (or operator override "DEGRADED — no master"); **one or more slaves** unreadable → **proceed** with healthy participants and mark the take `DEGRADED k/n` **at creation**; readable units with **spread > tolerance** → **abort by default** with an operator override (spread is the silent-desync signature). Steady-state takes use a background TC health monitor + freshness check (R-40); the full two-sample 4 s gate is reserved for cold start / after fault / after idle. (Hardened in `probes/fanout-record.js`, findings §12.)
- **Post-take gate:** every clip's `startTimecode` present and matching across units within tolerance; duration-vs-commanded sanity check.
- **Input-signal + format guard** before record (recording follows SDI input rate — mismatch = hard fail).
- **Verify-after-every-write**; reconnect → re-read state; watchdog off on every Ethernet connect.
- Per-deck status strip in the bottom UI showing out-of-normal states (R-06) — exact content pending the R-18 front-panel mapping discussion.

### 3.10 Added from the external review (v0.3)

| ID | Requirement |
|---|---|
| R-40 | **Record-start latency budget:** a background TC health monitor (sample every 1–2 s, rolling "last verified in lockstep" + per-deck health) feeds a **freshness gate** at trigger time (< ~500 ms to command issuance); the full two-sample 4 s gate runs only on cold start / after fault / after idle. Numeric targets: FMS trigger → commands issued ≤ N ms; roll confirmed ≤ M s. Measured on the bench (E-6). |
| R-41 | **Gate-failure policy (tiered):** master failure aborts (override available); participant failure degrades the take at creation; spread failure aborts by default with override. Post-take gate can only **flag**, never un-record. |
| R-42 | **Never leave a deck recording:** stop verification with escalation + audible/visual alarm + a visible "STILL RECORDING" state (findings §4 recorded a lost `stop`). |
| R-43 | **Event durability:** takes, tags, match numbers, settings persisted on every mutation (append-only JSONL/SQLite, event-scoped); restart **adopts** an in-progress recording as a take and never starts a duplicate. |
| R-44 | **Tag data:** tags stored **take-anchored** (`{takeId, offsetFramesFromTakeStartTc}` + cached absolute TC) so they survive master resets/swaps and 24 h wrap; delete + short undo; duplicate suppression; one-click export (CSV/JSON/playlist). |
| R-45 | **Status model:** a per-deck status **precedence list** (offline → no signal → format mismatch → disk low → TC unhealthy → still recording → degraded → attention) and a precise `decks-ready` predicate (online + remote enabled + input present + format == fleet format + not solo + disk OK + TC healthy). |
| R-46 | **Fleet conformance audit + write guardrails:** session preflight reads each deck's `configuration` vs the profile (format, TC input/output, timecode preference, record trigger, append-timestamp off, remote enabled, notify) and shows pass/fail with optional apply (never automatic). Explicit "never do" list: no `format`, no clip remove/clear, no `file format` change, no `reboot`, no `reference source` change, no name/IP writes. Dry-run gates every write. |
| R-47 | **Playback scope:** **one take per PLAY** (seek to the take in-point, `play` with `single clip: true` or a bounded `playrange`, cleared after); fleet playback never crosses into the next recording. Explicit end-of-playback state machine (incl. `preview` vs `stopped`, playrange-end vs timeline-end). |
| R-48 | **Capacity guard:** expected bitrate/hours per card; `remainingRecordTime`-based alerts (three levels); record-start guard (warn/confirm below threshold); operational answer for emptying/swapping cards between sessions (no egress in v1). |
| R-49 | **Access control & credentials:** LAN trust-boundary statement, bind address, optional shared-secret/PIN; FMS API key in a restricted file, never logged; no destructive action from a remote client without confirm. |
| R-50 | **Dry-run / simulate + fake deck server + rehearsal:** two modes (`simulate` = no deck writes, mock fleet; `armed` = real); a fake HyperDeck server for dev/testing and 8–12-deck + failure-injection tests; an event-readiness checklist (N clean takes, M tag→replay cycles, failure drills, dress rehearsal). |
| R-51 | **Audit log / observability:** event log (action, actor/client, time, duration, result, gate details), exportable after the event. |
| R-52 | **Supported fleet envelope & admission:** model/firmware/format envelope (v1: HD-Mini class, fw 9.x, 1080p60); heterogeneous decks admitted with warning only; capability profiles are a later feature, not v1. Discovery/enrollment: scan subnet on 9993, read `device info`, match by `unique id`, flag unknown/absent decks; DHCP-reservation guidance. |
| R-53 | **Non-chainable decks — pending hardware (D-17):** verify on the acquired non-TC deck, then implement. Working model: internal NTP/local-time TC approximates the chain TC within tolerance (small offsets OK for replay); gate inclusion on **TC proximity** (exclude a far-off deck — timezone/clock error) and flag residual drift on the deck card; per-clip offset map optional. Supersedes the clip-relative 00:00:00:00 inference (findings §11). |

### 3.11 Coverage markers added 2026-12-08 (Kevin)

| ID | Requirement |
|---|---|
| R-54 | **Fleet roster add/remove at an event** (replace a faulty deck, add an angle). Discovery tool scans candidate IPs on Ethernet 9993, reads `device info` (`unique id`/MAC, model, fw, name), lists found-but-unconfigured decks; operator confirms to **add** (then configure TC role + format conformance + pass gates before participating) or **decommission** to remove (reconcile any in-flight take). |
| R-55 | **Guarded fleet-format maintenance (event start).** Explicit, operator-invoked, confirmation-gated, idle-only (never during a take) command that formats each deck's card (two-step token protocol), clears clips, and resets tag lists for the new event. Deliberately outside the R-46 never-do list (that governs automatic writes; this is human action). |
| R-56 | **Tag delete affordance.** Each tag row in the clip selector carries a small [x]/trash control that deletes the tag, with the R-44 short undo window. |

---

## 4. UI design (established by prototype)

Two interactive single-file prototypes were built and iterated with Kevin on 2026-12-07/08 and are committed: `prototypes/hyperdeck-card.html` (deck cards), `prototypes/fleet-control.html` (top zone), and the merged `prototypes/hyperdeck-controller.html` (full page — top zone + deck cards). These are the agreed visual + interaction baseline for the implementation. Mock data only; no deck is contacted.

### 4.1 Overall layout

- **Top zone (fixed 300 px row):** Fleet Control (left) + Clip Selector (right). Fixed height keeps both panels equal; the clip list scrolls internally.
- **Bottom zone:** one deck card per HyperDeck in a responsive grid (`auto-fill, minmax(500px, 1fr)`), wrapping as the fleet grows (4–12 units).
- **Web UI** served by the controller daemon; works at the rack and remotely (R-01/R-02). Dark, rack-gear aesthetic.
- Settings open in a **new browser tab** (R-02); the per-device Menu is a **popup** (approved).

### 4.2 Deck card (bottom zone) — front-panel mimic

- **SD slots (far left):** two vertical slots, slot 1 left / slot 2 right. Each is a fill bar growing bottom→top showing card fullness: **green <90 %, yellow ≥90 %, red >95 %**, with a % readout. A **green LED** above each slot lights on the **active** slot.
- **Identify pin** (map-marker icon) below slot 1: click sends `identify: enable` (front-panel lights flash). While active the pin **blinks on a 1 s period**; click again to cancel; **auto-restores after 10 s** (the standard identify timeout).
- **Transport button grid (2×4):** Play/Stop · Rec/Search · Back/Fwd · Menu/Set. **State colors:** Rec = light-red while recording; Play = light-green while playing; Stop = light-green while stopped. Back/Fwd carry no state. **Menu** opens a per-device config popup (name, IP, unique id, TC input, record prefix). **Search** will eventually open the per-deck clip list (deferred, R-09). **Set** purpose TBD (§6.2).
- **LCD:** row 1 = mode (● REC / ▶ PLAY / ■ STOP / ⇄ SHUTTLE) + input format + `SD n` + IP (four equal-width columns). Row 2 = **TC role** (TC master / slave external / slave internal, color-coded, ~half the TC font) + large `HH:MM:SS:FF`. Row 3 = **SOLO** + **AUTO-FLEET** toggle buttons (in place of the thumbnail strip).
- **Shuttle + jog below the LCD** (shared semantics, §4.5), grayed out during playback.
- **Status column (right):** status light with icon (**✓ OK / ⚠ attention / ✕ error**) top-right, status text, deck name, and **speed presets (¼x ½x 1x 2x)** bottom-aligned. Speed presets are **enabled only while the deck is solo**; rejoining the fleet disables them and resets speed to 1x.
- **Solo styling:** amber border + lit SOLO button when soloed.

### 4.3 Fleet Control (top zone, left) — the group console

- Not a deck mimic: a console strip in the same visual family. No SD slots, no identify pin, no solo/auto-fleet, no TC role.
- **Single 3-col × 4-row grid:** cols 1–2 = transport buttons; col 3 = LCD (spanning rows 1–2) / shuttle (row 3) / jog (row 4). The LCD spanning two button rows makes its height equal two button rows + gap (~115 px); **row alignment is structural**, not margin-tuned.
- **Buttons:** REC (record all) · STOP (stop all) · PLAY (play all) · **AUTO STOP** (gates +10s; green when on) · **+10s** (extend; disabled unless AUTO STOP on) · **FMS** (arm/disarm) · **MENU** (fleet settings) · **SET** (match/prefix). Transport colors: Rec = red, Play/Stop = green when active.
- **LCD rows:** event name + match number · fleet status + fleet TC · elapsed/auto-stop budget + decks-ready · AUTO STOP + countdown + FMS ARMED.
- **Fleet shuttle + jog** beneath the LCD (shared semantics, §4.5); gray out during playback.
- **Right column:** fleet health light (✓/⚠/✕ by decks-ready) + text on top; **SPEED · FLEET presets** bottom-aligned.
- **Alignment rules (Kevin-specified):** bottom baseline = **14 px** from the card bottom (MENU/SET, jog track, speed presets all sit on it); **11 px** of space above the MENU/SET row.
- **MENU modal:** event name; auto-stop duration (default; blank = manual stop); match number; FMS host + API key; failover-on-connection-failure (default **revert to manual**); **FMS post-roll (seconds)** — when FMS signals stop, recording continues for this long by re-arming the auto-stop countdown rather than halting instantly.
- **SET modal:** round/prefix (known: Qualification / Elimination / Semi final / Final, or free text — wording varies by event) + match number, with a live filename preview. Match number auto-increments and is set by FMS when armed; SET is the manual override.

### 4.4 Clip Selector (top zone, right) — TC-master tag tree

- **TC master is the single source of truth** for recorded files; extra files on other decks are **ignored** (working set = the master's list).
- **Six preset tag buttons** (labels capped at **8 chars** to fit the row). Pressing one captures the **current TC + that label + the current filename** into the current file. Works live during recording and during review.
- **File list is a tree:** each file is a node; its **tags are an indented sub-level** (`timecode + label`), **grouped by filename**, **sorted newest→oldest**. The **current/recording file is expanded by default**; history collapses with a **tag-count** badge.
- **Tag label editing:** double-click for in-place edit, capped at **16 chars** (Enter/blur saves, Esc cancels). Labels editable after the fact (recap / halftime playlists, R-20).
- **Tag click (D-21):** seeks the fleet to `tag − preRoll` and stops — but **only when the fleet is not recording or playing**; during recording/playing the click does not seek (it may only mark ready). When idle it loads that file + TC as **ready to play** (a `READY TO PLAY · file @ TC` bar appears; the loaded tag highlights; the LCD shows the position). **PLAY stays on Fleet Control** — no auto-play.
- **Review tagging** attaches to the file being reviewed (it becomes current), even if it isn't the newest recording.
- **Badges:** CURRENT on the current file; **DEGRADED** on takes recorded on fewer decks (e.g. 3/4).
- Fixed 300 px height; the list scrolls internally.

### 4.5 Shared transport semantics (deck + fleet)

- **Shuttle = absolute drag scrubber** across the clip (0–100 %), with a position readout; the fleet version updates all decks near-simultaneously (switcher-fed monitors, R-16). Tick rate ~100 ms is a guess — experiment (§6.1).
- **Jog = self-centering track:** drag to jog (**1 px = 1 frame**), release to recenter; **wheel up = +1 frame**, **wheel down = −1 keyframe (−60 @60 fps)** — asymmetric on purpose, mirroring hardware reverse keyframe quantization (R-17). `<<<` / `>>>` hints above the track. **Settled:** the reverse step is −1 keyframe (−60 @60 fps) — `jogStepFrames` in `src/shared/ui-model.js` (+1 forward / −60 backward) — committed as the relative `jog: timecode: ±TC` command; reverse-jog frame-exactness on hardware is unmeasured (E-20), and a frame-exact result would reopen symmetric stepping as a design revisit.
- **During playback:** shuttle + jog gray out (fleet); per-deck shuttle/jog during playback is enabled via **solo** (R-15/R-24).
- **Solo / auto-fleet** per deck (R-28/R-29): solo disables fleet commands for that deck; auto-fleet rejoins at the next synchronizing action; **fleet stop overrides solo** (R-31); rejoin re-runs the TC gates + resets speed (R-34).

### 4.6 Prototype artifacts

| File | Role |
|---|---|
| `prototypes/hyperdeck-card.html` | Deck-card component reference |
| `prototypes/fleet-control.html` | Top-zone component reference |
| `prototypes/hyperdeck-controller.html` | **Merged full page** (top zone + deck cards) — current baseline |

All committed. The merged page scopes the deck script in an IIFE so its helpers don't collide with the fleet globals; shared CSS is deduplicated and speed-button sizing is scoped per context (`.fc-speeds` vs `.speed-grid`).

---

## 5. Out of scope / explicitly deferred

- Hardware record-trigger looping (`recordbit`/`timecoderun`, remote output) — needs Plus/Pro models; untested.
- FMS implementation details (API privately held) — seam only in v1.
- FTP egress (clip pulling), NAS, formatting, front-panel MENU/SET equivalents.
- Per-firmware branching — capability profiles instead (handoff §6).

---

## 6. Open issues & pending decisions

A methodical register so the plan can be finalized issue-by-issue. Status key: **OPEN** (needs a decision), **EXPERIMENT** (bench/prototype decides), **DEFERRED** (explicitly later).

### 6.1 Experiment register (E-IDs; one place, prioritised)

| E-ID | Experiment | Unblocks | Priority |
|---|---|---|---|
| E-1 | **Stopped-deck output:** does SDI output follow `goto`/jog while stopped, at each `play option: stop mode` and `preview: enable` setting? | Whether the scrub/preview UX is possible at all; recording-time output behaviour (P0-3) | **P0** |
| E-2 | **Play-start skew across 4 decks** (+ `playrange` pre-arm, `single clip: true`) | Fleet play sync + acceptance number (P0-4, R-47) | **P0** — bench 2026-12-08 (partial): all 4 decks started bounded play within the 3 s `isPlaying` poll; per-deck start-skew numbers not yet measured. `single clip: true` did not start playback on hardware — bounded playrange is the proven variant (findings §14). |
| E-3 | **Explicit naming:** same `clipName` all decks; `append timestamp` on/off; name-collision behaviour; prefix interaction | Filename spec + live tag binding (P0-8) | **P0** — bench 2026-12-08 (collision side resolved): reusing a clipName leaves the old file in place and renames the new clip `{name}_{NNNN}` (`_0001`/`_0002` observed); `/clips` carries a monotonic `clipUniqueId` but the list is unsorted — verify must match commanded name + renames and pick newest (fixed + regression-tested, findings §15). Remaining: `append timestamp` setting, prefix interaction. |
| E-4 | **`goto: timecode:` exactness** (only `goto: timeline:` and `jog: timecode:` verified) | Whether the controller can address by TC directly | **P0** |
| E-5 | **TC field identity during recording:** which of `display` / `timeline` / clip TC is the master's "position" for tags | Tag semantics (R-44) | **P0** — bench 2026-12-08 (field side resolved): `display` = live chain TC in preview/idle **and during recording** (advanced 21:13:48:09 → 21:13:51:14 mid-record); positioned+stopped → `display` = position/content-relative TC (frozen); `preview: enable: true` restores chain-TC display (position preserved). Clip table (`inTimecode` ↔ `timelineIn`) is the verified R-08 normalization bridge (frame-exact seeks). Tag anchor = `display` at press; full tag-fidelity acceptance at event time is operator judgment (findings §14/§15). |
| E-6 | **Record-start latency budget end-to-end** (trigger → commands → rolling), steady + first-after-idle | R-40 numeric budget (P0-1) | **P0** |
| E-7 | TC monitor cadence vs deck load (1–2 s polling, 4–8 decks, REST vs Ethernet) | Background monitor design (R-40) | P1 |
| E-8 | End-of-playback transitions (`preview` vs `stopped`, clip end vs timeline end, playrange end, solo stop at clip end) | R-32 / R-47 end detection | P1 — bench 2026-12-08 (mostly resolved): bounded play stops at range end, position holds (`isPlaying` false, out−1 REST plane), **no auto-return to preview**; `single clip: true` did not start; `playrange set: clip id` ignored by hardware; solo stop-at-clip-end verified (R-32). A **recording** stop differs: all 4 decks sat in `preview` right after stop (3 runs, findings §15). Remaining: `play option: stop mode` interaction (see E-1) (findings §14). |
| E-9 | `play: speed` semantics (accepted values, slow-mo accuracy, mid-play change, reverse display) | R-22 speed presets | P1 — bench 2026-12-08 (rate side resolved): speed field == physical rate (32 fr/s @50%, 120 fr/s @200%, 1 s windows); mid-play change takes effect immediately via `play: speed: N`. Remaining: negative/reverse values, slow-mo accuracy numbers (findings §14). |
| E-10 | 10 Hz shuttle fan-out on 4 decks (responsiveness, monitor latency, socket health, dropped cmds) | R-10 tick rate, "near-simultaneous" claim | P1 |
| E-11 | Timeline rebuild after a take (`/clips`, `/timelines/0`, master reflection speed, TC→timeline stability) | Records-list refresh + normalization | P1 — bench 2026-12-08: rebuild publishes the clip entry (inTimecode+frameCount) **before assigning `timelineIn`** (slaves; master faster); rebuild renumbers positions; timeline order is NOT chronological (newest take appends contiguously, older clips sit beyond it). Records-list/normalization must poll for a finite `timelineIn` (findings §14). |
| E-12 | Disk-full behaviour mid-take + at 90/95 % | Capacity guards (R-48) | P1 |
| E-13 | Fault injection: kill daemon mid-record; pull chain cable; remove card; reboot deck; freeze TC | Recovery (R-42/R-43) | P1 |
| E-14 | Post-idle transient catch rate (does a continuous monitor predict the bad take?) | R-40 gate hardening | P1 |
| E-15 | Per-deck jog during playback (affects only the soloed deck?) | R-15/R-24 workflow | P2 |
| E-16 | 8–12 deck scale test (bench + simulated decks) | R-52 envelope | P2 |
| E-17 | **Non-chainable deck TC behaviour** (internal NTP/local TC vs chain; drift/proximity; timezone effect) — when the non-TC hardware arrives | R-53 / D-17 implementation | P2 (pending hardware) |
| E-18 | **NTP / clock control — mechanism confirmed to exist:** the BMD HyperDeck setup tool has an NTP panel with a **Set** button that updates the clock (Kevin 2026-12-08), so a mechanism exists. Dig it out: capture the tool's traffic when pressing Set (reveals endpoint/protocol) or probe undocumented endpoints; also **confirm whether decks NTP-sync on power-up** (if always, runtime forcing may be unnecessary). Fallback: LAN NTP server on the controller host. | R-53 internal-clock accuracy; clock hygiene | P1 |
| E-19 | **Record right after a take stop:** how long does a deck refuse/unconfirm `record` while finalizing the previous file? (bench-tags: `.238` HTTP 400 at ~8 s post-stop, then unconfirmed on re-run; other decks rolled) | E-6 record-start budget; FMS post-roll re-arm (T5.3); retry policy | P1 — bench 2026-12-08 (observed, window not measured): policy (b) flagged the deck and the take continued 3/4 (findings §15). bench-solo-fms: zero refusals with a ~4 s post-stop window across four record commands — window is seconds-scale and `.238` is deck-specific (findings §16). |
| E-20 | **Reverse-jog frame-exactness:** does Ethernet `jog: timecode: −TC` land frame-exact or keyframe-quantized? (only forward verified; the shipped UI steps −1 keyframe backward via `jogStepFrames`, so the result confirms or corrects the R-17 hardware model and informs the jog-step design) | R-17 hardware-model confirmation; jog-step design revisit (symmetric vs keyframe stepping) | P2 |

Ergonomics practice runs (drag/wheel, pre-roll value) are operator-feedback items, not bench experiments; they fold into the rehearsal checklist (R-50).

### 6.2 Decision register — DECIDED 2026-12-08 (Kevin)

| D-ID | Decision | Outcome |
|---|---|---|
| D-1 | Gate-failure policy (R-41) | **Tiered:** master aborts (override); slave degrades take at creation; spread aborts w/ override. |
| D-2 | Playback scope (R-47) | **One take per PLAY** (`single clip`/bounded `playrange`); no cross-take advance. |
| D-3 | Record-start path (R-40) | **Continuous monitor + freshness gate** (<500 ms); full 4 s gate only after fault/idle. |
| D-4 | Tag data model (R-44) | **Take-anchored** offsets + cached absolute TC; delete + undo + dedupe + export. |
| D-5 | Master change | **Free change anytime** (deviation). Mitigated by take-anchored tags (D-4); keep a TC-continuity warning on master change/swap. |
| D-6 | Controller stack & UI framework | **Node.js daemon + vanilla-JS UI** (Kevin 2026-12-08; heavy VS Code user, so Node's VS Code/DevTools debugging fits). Daemon reuses the bench-proven probe disciplines (Ethernet/REST/websocket); persistence append-only JSONL (or `better-sqlite3`); UI is a vanilla-JS port of the merged prototype; fake-HyperDeck server + simulate mode live in the same runtime. |
| D-7 | Persistence (R-43) | **Durable store + backup** — **append-only JSONL per event (pure JS, zero native deps; Kevin 2026-12-08)** so Windows/Linux/Pi all run the same code; backup = copy the file. SQLite (native) optional later with per-target artifacts. |
| D-8 | Restart recovery (R-43) | **Adopt in-progress** recordings; never start a duplicate take. |
| D-9 | File-naming grammar | **Custom:** take name = `{event}_{round}_{match}_{take}`; the **on-deck filename appends `_{deckid}`** = **last 4 hex digits of the deck's MAC** (the stable `unique id`; confirm equality on bench) so all decks' footage can sit in one directory without collisions; **strip `_{deckid}` on readback** to recover the take name. `append timestamp` off; sanitised. (Supersedes R-08's "byte-identical filename": take *name* is shared, on-deck *filename* is per-deck.) |
| D-10 | Auto-stop semantics | **Expected stop at match length** (deviation): AUTO STOP default = match length (~2:30) and is the normal stop; +10 s / override handle overruns. |
| D-11 | FMS contract | **Full contract + mock** FMS for rehearsals; menu duration = manual fallback. |
| D-12 | Status model / `decks-ready` (R-45) | **Precedence list + precise predicate.** |
| D-13 | Per-deck transport semantics | **Live only when solo**; status-only otherwise; Rec impossible on a fleet deck. (Prototype must be updated to match.) |
| D-14 | Settings IA | **One authoritative editor per parameter**; no duplication across MENU / settings tab / tag page. |
| D-15 | Auth & credentials (R-49) | **LAN trust + optional PIN** (the optional-PIN half is deferred past v1 — D-24); FMS key in restricted file, never logged. |
| D-16 | Deployment host | **Dedicated host + fallback** — may be Windows x64, Linux x64, or Raspberry Pi ARM64 (Kevin 2026-12-08); auto-start per-OS (service / systemd); static IP reservation; UPS; documented manual fallback. |
| D-17 | Non-chainable decks | **Parked — verify when hardware available** (Kevin 2026-12-08; a non-TC deck is being acquired; deal with it then). Working assumption: such decks generate TC from their internal NTP clock (≈ local time), tracking the chain within tolerance (small offsets OK for replay); a **TC-proximity gate** excludes a far-off deck; the per-clip offset map is an optional refinement. Supersedes the clip-relative (00:00:00:00) inference in findings §11. |
| D-18 | Supported fleet envelope (R-52) | **4–12 × HD-Mini class**, fw 9.x, 1080p60; heterogeneous admitted w/ warning. |
| D-19 | R-09 per-deck clip list | **Include in v1** (deviation); design requirements to be discussed as a todo. **Superseded 2026-12-22 (Kevin): UI deferred past v1; interim surface `GET /api/decks/:id/clips`; the deck-card Search control renders disabled with its reason.** |
| D-20 | Multi-client concurrency | **Daemon single-writer**; clients read+submit; "settings changed" banner. |
| D-21 | Tag-click seek timing | **Seek-now, gated:** click seeks to `tag − preRoll` **only when the fleet is not recording or playing**. |
| D-22 | Pre-roll boundary | **Clamp to clip bounds**; never fall through. |
| D-23 | Solo vs auto-fleet | **Keep auto-fleet on** (deviation): solo does not clear auto-fleet; the deck rejoins at the next synchronizing action (the "different angle" producer must re-solo if needed). |
| D-24 | R-49 access control — optional PIN / shared secret | **Deferred past v1 (Kevin 2026-12-22):** the optional shared-secret/PIN and the Origin/CSRF check. v1 trusts the LAN (D-15). In place: loopback-default bind (`--host` opts into exposure) and typed confirmation on the destructive route (`POST /api/fleet/format`, `confirm: "FORMAT"`). Residual risk accepted for v1: any LAN client can call mutating routes when `--host` is non-loopback. The settings-file permissions sub-point is deferred with it: `settings-store.js` writes the FMS key with default file permissions, and a restricted-permission file is not portable across the supported targets without per-target verification — documented rather than faked; v1 mitigates with key masking in the settings API and the loopback-default bind. Tracked from code-review-2026-12-22.md finding 3. |
| D-25 | Fleet TC operations target a TC valid on every deck | **Clamp to the largest common valid window (Kevin 2026-12-24):** take-scoped fleet seeks (tag click D-21, `seekFleet`) target a TC inside [latest clip start → earliest clip end] across the included decks, so all included decks land on the same content moment instead of diverging through per-deck clamps. A deck whose clip start deviates from the take start by more than 2 s (`FLEET_TC_WINDOW_TOLERANCE_SEC`; ~5× the worst roll jitter measured live — 26 fr — and ~1.2% of a typical 00:02:45 clip) is **excluded** by name + reason (policy b), never clamped into; an empty included window refuses loudly before any seek. Rationale: prior-application experience — fleet TC setting only worked when every deck held a valid TC inside its own clip; on a typical clip a 32 s-late deck would otherwise make three decks silently skip ~20% of head content. Evidence: 2026-12-24 live batch (start spread 1–5 fr typical, 26 fr worst transient); implementation + tests in `fleet-orchestrator.js` / `test/fleet-tc-window.test.js`. |

### 6.3 Confirmed during prototyping — with provenance

Source key: **K** = stated by Kevin in the interview/prototype rounds · **P** = agent-proposed in the prototype, **needs Kevin sign-off** · **D** = derived from a stated requirement. "Confirmed" below means *built and demonstrated*, not necessarily Kevin-approved; **P** items require explicit sign-off.

| Behaviour | Source |
|---|---|
| Status light with icons (✓/⚠/✕) top-right on both card types | K |
| Transport state colors (Rec red / Play+Stop green) | K |
| Fixed 300 px top zone; clip list scrolls; fleet content fits | K |
| LCD spans two button rows; structural row alignment; 14 px baseline; 11 px above MENU/SET | K |
| AUTO STOP gates +10s; +10s button | K |
| FMS post-roll field in MENU; FMS controls start/stop when armed | K (post-roll field + FMS start/stop); the "menu duration = fallback when FMS off" phrasing is **P** (see D-11) |
| SET match/prefix modal with live preview; prefix list + free text | K |
| Clip selector: TC-master source of truth (extra files ignored); tag tree; newest-first; double-click label edit ≤16; presets ≤8; tag-click load-ready (PLAY stays on Fleet Control); review tagging | K (tag-click load-ready: K; "no auto-play": K) |
| DEGRADED badge on partial-take | D (from R-08 + solo divergence) — **P** presentation |
| Identify pin: 1 s blink, 10 s auto-off | K |
| SD fill thresholds 90 % / 95 % | K |
| Solo gating of deck speed presets + reset-to-1x on rejoin; fleet stop overrides solo | K |
| "READY TO PLAY" bar wording; tag-count badges; CURRENT badge | **P** presentation |
| Front-panel control/status mapping | K (mapping), remainder open |

---

## 7. Next steps

1. **Follow-ups from the 2026-12-08 decision walk:** discuss the **R-09 / D-19** per-deck clip-list design requirements (todo); update the merged prototype for **D-13** (deck transport live-only-when-solo) and **D-21** (seek gated on not-recording/playing); run **E-3** (naming/collision) to validate the `_{deckid}` grammar; the **deckid source** is the MAC / `unique id` last-4 hex (stable + unique, replacing the DHCP-fragile IP) — confirm on the bench that `device info`'s `unique id` is the MAC; design the **tag-management/setup page** and the **full settings page** under the D-14 IA.
2. **Architecture plan:** drafted in **`hyperdeck-architecture.md`** (v0.1) — daemon modules, per-deck + fleet state machines, command-legality matrix, data model, record/playback pipelines, TC monitor, FMS seam, persistence/recovery, API surface, Node project structure, testing/rehearsal, and an R/D→module mapping.
3. **Bench experiments** for the §6.1 items, in an order that keeps the deck fleet healthy (gates on, gentle cadence).
4. **Implementation plan** with phases + acceptance criteria (dry-run mode first, per handoff §6.4), built on the §4 UI baseline.

---

## 8. Review-driven additions (v0.3)

Added in response to `review-from-deepseek.md`. These are requirements/structures, not yet implemented.

### 8.1 Operating cycle (match day)

`IDLE → ARMED → RECORDING → FINALIZING → REVIEW/TAG → READY → PLAYING → (next match)`

The 10–15 s replay loop, as an operator script:
1. Tag pressed during play/review → tag created (take-anchored TC + label).
2. Producer clicks a tag → fleet seeks to `tag − preRoll` and stops (D-21); `READY TO PLAY` shows.
3. Producer jogs back to a good in-point (frame-exact Ethernet jog).
4. PLAY (Fleet Control) → fleet plays the single take (R-47); speed presets incl. slow-mo available.
5. Stop → back to REVIEW/TAG for the next tag.

This cycle is the primary acceptance-test source and exposes the P0-1 / P0-4 timing conflicts.

### 8.2 Fleet mode state machine

`IDLE / RECORDING / FINALIZING / READY / PLAYING / FAULT`, with allowed transitions and the fleet-level controls valid in each (REC, STOP, PLAY, AUTO STOP, +10s, FMS, MENU, SET, shuttle, jog, tag press, tag click, label edit, settings write). Implement as an explicit table in the architecture doc.

### 8.3 Per-deck control legality (recommended, pending D-13)

| Control | Fleet (non-solo) deck | Solo deck |
|---|---|---|
| Play / Stop / Rec | **status readout only** (Rec impossible) | live control |
| Search / Back / Fwd / Menu / Set | status / info | live control |
| Shuttle / jog | disabled (grayed) | live |
| Speed presets | disabled | live |
| Identify pin | live (harmless) | live |
| Solo / Auto-fleet toggles | live | live |

Rejoin-vs-state: refuse to rejoin a deck that is **still recording**; mid-jog / failed / playing-a-different-take → re-read state then rejoin per R-34.

### 8.4 Non-functional requirements (targets to measure)

| Area | Target |
|---|---|
| Tag press → visual feedback | ≤ 100 ms |
| Tag click → fleet ready (seek issued) | ≤ 500 ms |
| Fleet play start skew | ≤ 2 frames (E-2 acceptance) |
| FMS trigger → commands issued | ≤ N ms (E-6) |
| Recovery (daemon restart) | adopts in-progress take, ≤ 5 s to READY |
| Browser support | current Chrome/Edge; min resolution 1280×720; rack + remote |
| Accessibility | state conveyed by icon+colour (not colour alone); focusable buttons; wheel `deltaY` normalised; touch story if touchscreen |

### 8.5 Persistence & recovery

Durable event store (append-only JSONL/SQLite, event-scoped) for takes/tags/match/settings, written on every mutation, reloaded at startup (R-43). Crash recovery adopts an in-progress recording. Stop-failure escalation + "STILL RECORDING" state (R-42). One-click backup/export of the event store. Single-writer daemon: the daemon is the only client that talks to decks; browser tabs are read/submit clients.

### 8.6 Security & deployment

Private-LAN trust boundary; bind address stated; optional shared-secret/PIN; FMS API key in a restricted file, never logged, not world-readable (R-49). Deployment host specified (D-16): mini-PC/laptop, auto-start, static IP reservation (key decks by `unique id`), UPS, documented manual fallback if the host dies. This resolves the prototype's dangling "security note in the plan" reference.

### 8.7 Capacity

Expected bitrate/hours per card (H.264Medium 1080p60 > the 10.7 Mbps p30 figure); `remainingRecordTime`-based three-level alerts; record-start guard below threshold; operational card-swap/emptying procedure for multi-day events given no egress in v1 (R-48). The percent-full bars are a display, not the policy.

### 8.8 Acceptance criteria / event readiness

N clean consecutive takes; M tag→replay cycles within the 10–15 s loop; failure drills (pull a cable, freeze TC, kill the daemon, fill a card); config-conformance audit green; dress rehearsal with the producer (R-50).
