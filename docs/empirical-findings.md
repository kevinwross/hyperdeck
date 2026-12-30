# HyperDeck Empirical Findings — Test-Bench Field Notes

**Compiled:** 2026-12-06 · **Updated:** 2026-12-07T07:52-08:00 (§12: morning pre-flight — post-idle transient, gate hardening) · **Device:** HyperDeck Studio HD Mini "Wide Recorder", 192.168.10.153, unique id `7c2e0d19cc1b`
**Firmware:** originally verified on software **8.5.2** / protocol 1.18; **re-verified on 9.0.2 / 1.19 at 1080p60** (see §10) · REST API 1.0.0 · **Media:** sd1, ~235 GB free of 255.9 GB
**Unit status:** dedicated test-bench fixture for controller development (slated for the production rack later — the handoff's "in production" note is superseded).

**How this relates to the other docs**
- `bmd-hyperdeck.md` — the *protocol reference*: what Blackmagic's manuals say. Kept clean of device-specific behavior.
- **This doc** — what we *observed on real hardware*, which sometimes differs from or extends the manual.
- `docs/record-test-results.md`, `docs/workflow-test-results.md` — raw experiment logs (timed-record and full-workflow runs).
- `probes/*.js` — the reproducible test scripts.

**Confidence labels.** `[VERIFIED]` = reproduced across many trials/sweeps. `[OBSERVED]` = seen once or a few times. `[INFERENCE]` = reasoned, not directly proven. **Findings were established on sw 8.5.2 and re-verified on 9.0.2 where §10 says so (positioning, recording); still HD-Mini-specific — re-validate on other models, and re-check anything §10 marks as not re-tested before relying on it fleet-wide.**

---

## 1. Positioning model — the headline result `[VERIFIED: 202 sweep points]`

The two control planes position *fundamentally differently*. This was established by predicting sweep outcomes from a model, then confirming them exactly (202 data points across two 101-point sweeps: frames 25000–25100 and 1000–1100).

### Ethernet (`goto: timeline: N`, `jog: timecode: ±TC`) — frame-exact
- `goto: timeline: N` lands the `timeline` field at **exactly N, delta 0, every time** (202/202). No snapping, no rounding.
- `jog: timecode: +TC` moves exactly by the TC amount (±0 confirmed: +5 s → +150 fr, +27 fr → +27, +10 fr → +10).
- **Caution:** Ethernet's `transport info` → `timecode` field is **not** the absolute position. It is a clip-relative content timecode equal to `position − clip_start − 1`. Use the **`timeline`** field for position; ignore `timecode` for positioning.

### REST (`PUT /transports/0/playback {position}`) — keyframe-quantized
- Lands on the **nearest keyframe within the containing clip**. Keyframe grid = `clip_start + GOP·k`, where **GOP = 1 second of footage** (30 frames at 30 fps, 60 frames at 60 fps — verified on 9.0.2 at 1080p60, §10; H.264Medium).
- **Nearest**, not round-up/down. **Exact ties (±GOP/2) round down** — confirmed at 30 fps (1018→1003, 1048→1033, 1078→1063, 25020→25005, 25050→25035, 25098→25083) and at 60 fps (25050→25020, 20032→20002 in the §10 re-verification).
- **Grid phase is clip-relative and resets at clip boundaries.** Confirmed live at the 25083 boundary (phase ≡15 mod 30 before, ≡3 mod 30 after), and predicted+confirmed for clip_start 913 (≡13 mod 30 → keyframes 1003/1033/1063/1093).
- **Error bound:** ±GOP/2 mid-clip (±15 @30 fps, ±30 @60 fps); **can exceed GOP/2 near a clip's tail** (at 30 fps observed −17 at x=25082: the containing clip's last keyframe was 25065 and the next keyframe lived in the next clip, unreachable from below).
- **No cross-clip snapping:** a position inside clip A never snaps to a keyframe in clip B.
- REST `timecode` always reflects the **landed** position (`t_frames == y`, 101/101) — trustworthy as "where you actually are."
- **Predictable:** because `clip_start` comes from `/timelines/0` and GOP = fps frames (1 s), the REST landing point is computable in advance. Proven twice by predict-then-verify (1000–1100 at 30 fps; 25000–25100 and 20000–20060 at 60 fps in §10).

### Cross-plane offset `[OBSERVED, consistent]`
A persistent **~1-frame representational offset** exists between Ethernet's timeline/`goto` coordinate and REST's `position`/content-timecode coordinate (`goto N` ↔ REST N−1; clip boundary reads 25083 in REST vs 25084 in Ethernet's timecode reset; Ethernet timecode = position − clip_start − 1). Within each plane it is consistent, so **readback-and-trim deltas cancel it** — but do not assume the two coordinates are bit-identical.

### Positioning rules for the controller
1. **Frame-exact positioning → Ethernet** `goto` / `jog: timecode`. This is the only plane that lands off-keyframe.
2. **REST is coarse only** (±15, quantized). For fine positioning over REST: coarse-move → **read back** landed y → trim with Ethernet `jog: timecode: ±(target−y)`. Or just use Ethernet.
3. If a REST-only path is ever required, pre-compute keyframe targets (`clip_start + GOP·k`, GOP = fps frames) — but **always read back**; the deck, not the arithmetic, is the source of truth.

---

## 2. Recording behavior `[VERIFIED: 10+ recordings]`

- **Always verify the record ack and the actual record state.** Ethernet `record` → `200 ok` means *accepted*, but the deck may take **1.0–5.1 s** to actually roll; REST `POST /transports/0/record` → 204 with **0.09–5.1 s** latency. Poll `status: record` (Ethernet) / `recording: true` (REST) before timing anything. Never treat command acceptance as "rolling."
- Both planes reliably produced **exactly one file per recording**, and **stop verified 10/10** in workflow runs.
- **The deck refuses to record without input:** Ethernet `110 no input` + `input video format: none`; REST returns non-2xx. **Guard recordings with an input-signal check.**
- Record prefix (`configuration: record prefix: testbench`) auto-numbers files `testbench_0001.mp4`, …; REST POST also accepts an explicit `clipName`.
- **Timeline auto-rebuild:** after recording, the deck rebuilds the timeline with all compatible (1080p30) clips in chronological order; the new clip is appended last. `[VERIFIED]`
- Timed recordings: 30 s command → 815–952 frames (≈27–32 s). Duration ≈ commanded − start-latency; **stop is accurate**.
- Bitrate context: ~40 MB / 30 s ≈ **10.7 Mbps** (H.264Medium 1080p30).

---

## 3. Transport control & timed jog `[OBSERVED, variable]`

- **Timed "3x" jog is NOT distance-accurate on either plane.** Ethernet `play: speed: 300` and REST `Jog speed 3.0` measured ~2.9–3.3× in some runs but **4.7–6.9× (Ethernet) and ~12× bursts (REST)** in earlier probes; per-second deltas oscillate. → Never trust a timed jog for distance; **verify-and-correct**, or use frame-exact primitives instead.
- **Playback runs off the timeline end.** With short test clips, a 12 s play starting ~22 s in hits the timeline end at ~5–8 s (both planes). This is an artifact of 30 s test clips; production-length clips exercise the full play+stop normally.
- REST: `PUT /transports/0/playback {position}` (stopped) = seek; `{type:"Jog", speed}` = continuous jog. `POST /transports/0/play` / `/stop` start/stop.

---

## 4. Protocol & server quirks `[VERIFIED unless noted]`

- **Ethernet watchdog (per-connection).** The deck terminates clients silent for ≥ `period`. Observed: an idle gap between polls dropped the socket and **lost a `stop` command, leaving a recording running**. Fix: send `watchdog: period: 0` on connect (returns `200 ok`) or keepalive < period. **After any reconnect, re-read state** — a dropped connection can leave a recording running. `[VERIFIED — caused a real failure]`
- **REST chunked-body hang.** Node's default `Transfer-Encoding: chunked` PUTs **hang the deck's single-threaded Werkzeug server**, which then blocks *all* subsequent requests until it drains (5 s timeouts + ECONNRESET). Fix: **always send `Content-Length`.** Verified: chunked → timeout; with CL → 204 in ~20 ms. `[VERIFIED]`
- **REST server is single-threaded.** Avoid request storms; use fresh connections (`Connection: close`) to dodge stale-socket hangs; **writes return empty bodies (204) → verify with GET**.
- **443 / HTTPS is dead.** TCP connects but TLS never completes (plain IP and fake SNI both hang). **Use port 80.** `[VERIFIED, reconfirmed]`
- **REST base path is `/control/api/v1`;** bare documented paths 404. `[VERIFIED]`
- **Ethernet connection limit.** The deck caps concurrent clients; a stale socket can cause a transient `connect/preamble timeout`. Retry after a brief pause. `[OBSERVED — one transient failure, resolved on retry]`
- **Response codes seen beyond the manual's tables:** `215 uptime`, `219 playrange info`, `110 no input`, `102 invalid value`, `120 connection failed`, `111 remote control disabled`.
- Ethernet is line-oriented (CR LF); **read the `500 connection info` preamble before sending commands**.

---

## 5. Timecode format `[VERIFIED]`

- **NDF `HH:MM:SS:FF`**, zero-padded. The frames field range depends on rate: 0–59 @60, 0–29 @30, 0–23 @24. Protocol timecodes are **non-drop-frame**.
- **Two views:** `display timecode` (front panel) vs `timecode` (timeline/playback). Identical on this deck (`timecode output: clip`, timeline starts at 0), but they can diverge in other modes.
- **REST `position` = integer video frames.** Conversion: `frames = (HH·3600 + MM·60 + SS)·fps + FF`. Confirmed consistent with Ethernet timecode and REST position across the sweeps.
- `goto: timecode:` takes NDF TC; `play: timecode:` plays from a TC; relative `+TC` / `-TC` forms are supported.

---

## 6. Sync / reference state `[OBSERVED]`

- Bench config: `timecode input: external`, but **`reference locked: false`** (no external TC/reference present). Recordings therefore start from internal TC `00:00:00:00`.
- Not tested here (no sync source on the bench). For the production rack this is **Phase 0**: chained master deck (TC + reference loop-through) vs external LTC/genlock; identical config + firmware fleet-wide; **monitor `reference locked` per deck** to prove the chain is locked before a take. (See `bmd-hyperdeck.md` §33 and the handoff.)

---

## 7. Bench / environment notes

- **SDI source is intermittent.** It dropped for ~10 minutes on 2026-12-06 (`110 no input`, `input video format: none`) then recovered. Worth checking what feeds the bench input. `[OBSERVED]`
- The unit rebooted at least once during the session (uptime resets observed).
- After all tests: 32 `testbench_*.mp4` clips on disk, timeline auto-rebuilt to 34 clips, ~235 GB free.

---

## 8. Verified system model & controller rules (consolidated)

What we can state with confidence, and the rules that follow:

| Area | Rule |
|---|---|
| **Precise positioning** | Ethernet `goto`/`jog: timecode` (frame-exact). REST is keyframe-quantized — coarse only; fine = readback + Ethernet trim. |
| **Recording** | Verify ack **and** record state; check input signal first; time from verified `record` state, not command acceptance. |
| **Ethernet sockets** | One persistent socket per deck; `watchdog: period: 0` (or keepalive); on reconnect, re-read state (a drop can leave recording running). |
| **REST clients** | `Content-Length` always; fresh connections; verify writes with GET; single-threaded server → no request storms. |
| **Timed jog** | Never trust for distance; verify-and-correct or avoid. |
| **Cross-plane coords** | ~1-frame offset; cancel it with readback deltas. |
| **Architecture** | **Ethernet = control plane + precision positioning; REST/websocket = status, verification, events.** Validated end-to-end by the workflow test. |

---

## 9. Open questions / not yet validated

- **GOP for other formats/rates/models.** Verified GOP = 1 s of footage: 30 frames at 1080p30, 60 frames at 1080p60 (re-verified on 9.0.2, §10), H.264Medium. Other codecs/formats (e.g. H.264High or ProRes-capable models) may differ; other rates untested.
- **Firmware/model variance.** Positioning + recording re-verified on 9.0.2 (§10); the watchdog default and the chunked-body hang were *not* re-tested on 9.0.2 (clients should disable the watchdog and never chunk regardless), and other models are untested.
- **Hardware sync** — TC daisy chaining now **verified** on the bench (§11, 2026-12-07: 4 units, ≤1 frame start-TC spread at 1080p60, working with `reference locked: false` — genlock/reference chaining itself remains untested). `record trigger: recordbit/timecoderun` and the remote-output loop are untested; the remote-loop path needs Plus/Pro models.
- **Multi-deck fan-out** — four-unit fan-out recordings + TC-chain sync verified (§11); hardware-triggered fan-out (`recordbit`/`timecoderun`) still untested.
- **Ethernet `timecode` field origin** — consistently `position − clip_start − 1`, but the exact internal reason isn't fully explained.
- **REST keyframe pre-computation as a primary path** — proven predictable, but not yet exercised as the controller's actual positioning route (Ethernet trim remains the recommended precise path).
- **`/clips` scoping across disks** (field round 13, 2026-12-09) — on .151 `GET /clips` returned 55 entries, matching sd1's workingset `clipCount`, but sd2 and the USB SSD hold 0 clips, so the bench cannot distinguish "enumerates all disks" from "enumerates the active disk only". Clip entries carry **no disk/volume field**, and `/media/devices/{name}` answers only `{state}`. The take's roll-time `disk` stamp and verify-time `foundOn` stamp (field round 13) are the stable pointers either way; re-probe the moment a bench disk holds clips while a different disk is active.
- **Space-out failover to a new slot mid-recording** (field round 13) — unverified: does the deck split the recording into a second file on the next disk, or stop rolling? Testing it means filling a disk; until then the stamps record where the footage actually lives rather than assuming one disk per take.

---

## 10. Re-verification on firmware 9.0.2 / 1080p60 (2026-12-06, late evening)

The fleet was updated **8.5.2 / 1.18 → 9.0.2 / 1.19** and the timeline format is now **1080p60**. Re-ran the positioning sweeps, recording tests and workflow on the bench. Predictions were stated before each sweep and then checked.

### Positioning — unchanged model, GOP scales with rate `[VERIFIED]`
Sweeps: `.153` frames 25000–25100 (101 pts, inside `Match 101.mp4`, clip start 0) and `.238` frames 20000–20060 (61 pts, inside `HyperDeck_0003.mp4`, clip start 10762).

- **Ethernet `goto: timeline: N` is still frame-exact**: `timeline` field == N, delta 0 — 101/101 on `.153`; 60/61 on `.238` (one transport-info read came back without fields at x=20037; a 6-position retry re-read it correctly — a reader-side race, not firmware).
- **REST `PUT position` is still keyframe-quantized, nearest-neighbor, ties-down, clip-relative** — and the predicted GOP=60 hypothesis matched **exactly** on both units:
  - `.153`: landings only **{25020, 25080}**; segments [25000–25050]→25020 and [25051–25100]→25080. (GOP=30 would have shown five landing points; it didn't.)
  - `.238`: landings only **{20002, 20062}**; segments [20000–20032]→20002 and [20033–20060]→20062 (clip start 10762 + 60·k).
  - **GOP = 60 frames (1 s) at 60 fps** — i.e. the grid is `clip_start + fps·k`, **1 second of footage**, not a fixed 30 frames. (The 8.5.2 data had GOP=30 at 30 fps — same 1 s rule.)
  - Ties still round down (25050→25020, 20032→20002). REST `timecode` still equals the landed position on every row.
- **Ethernet `timecode` field still carries the −1 clip-relative offset** (`position − clip_start − 1`; at 60 fps: x=25000 → `00:06:56:39` = 24999). Use the `timeline` field for position.

### Recording — unchanged behavior `[VERIFIED]`
30 s commanded, prefix `testbench`, input 1080p30 present, timeline 1080p60:

| Plane | Ack | Start latency | File | Duration |
|---|---|---|---|---|
| Ethernet | `200 ok` | 3887 ms | `testbench_0034.mp4` | 1673 fr @60 fps = 00:00:27:53 |
| REST | HTTP 204 | 318 ms | `testbench_0035.mp4` | 1818 fr @60 fps = 00:00:30:18 |

Both: exactly one file, stop verified, playback-safe preview. Ack ≠ rolling still holds (Ethernet's ack preceded actual roll by ~4 s; REST was near-immediate). Note the recorded file is **1080p60 (timeline format)** even though the SDI input is 1080p30 — the deck records at the timeline rate. **(Correction 2026-12-07, §11:** this claim is contradicted by two verified runs where recordings followed the SDI *input* rate despite 1080p60 slot/timeline/default settings. The conditions of this §10 run were not re-verified; treat "records at input rate" as the operative rule until reconciled.)

### Workflow — 2 iterations per plane `[VERIFIED]`
Full loop (record 30 s → rewind → timed 3x jog fwd 24 s → jog back 3 s → jog fwd 27 frames → play 12 s → stop), fps 60:

- **Ethernet: 2/2 clean.** All moves landed target −1 (the habitual `goto` offset), **zero corrections**. Timed 3x jog ran 3.08–3.25×. Plays hit the timeline end early (expected with 30 s clips).
- **REST: 2/2 complete.** Rewind exact (0 corrections); jog-fwd and jog-back exact (1 correction each); **the +27-frame fine jog fails as predicted — error −27, uncorrectable.** Root cause matches the model: the target sits inside the same 60-frame keyframe cell as the current position, so the PUT snaps straight back to the same keyframe (at 30 fps this same step showed the equivalent +3-keyframe effect). Confirms: **REST cannot do sub-GOP moves; frame-level trim is Ethernet-only.** Playback ended early as expected.
- This is the same behavior as 8.5.2, now with the GOP scaled to 60 — the controller design (Ethernet for precision positioning, REST for status/coarse) stands unchanged.

### Client-robustness fix found during re-verification
The first REST recording attempt timed out on `GET /transports/0/record` while the deck was finalizing the just-recorded 24 MB file (single-threaded HTTP server). `probes/record-test.js` was brought up to the same discipline as `workflow-test.js`: `Connection: close`, explicit `Content-Length`, 8 s timeout, and 3 retries on timeout/ECONNRESET. The re-run then passed. This reinforces §4: REST clients must retry, and should never issue a write while the deck is finalizing media.

### Fleet assumption
`.153` (timecode input `external`) and `.238` (timecode input `internal`, the config outlier) produced **identical positioning mechanics** — config flags do not affect positioning. This supports the "same characteristics" assumption across the four identical HD Minis for the controller's positioning layer.

---

## 11. TC chain verification, record-format rule, fleet unification (2026-12-07T04:38:20-08:00)

Four fan-out record runs (`probes/fanout-record.js`) across all four bench units, plus config changes and physical inspection. This section supersedes parts of §9/§10 and adds new controller rules.

### Chain topology & config `[VERIFIED]`
- Physical daisy chain, inspected on the rack: **.153 TC-out → .227 TC-in → .227 out → .238 in → .238 out → .151 in**.
- `.153` = TC master, `timecode input: internal` (generator); `.227`/`.238`/`.151` = `external`. Written via Ethernet `configuration: timecode input:` with readback verification.
- Fleet config after 2026-12-07: all four on sw 9.0.2 / proto 1.19, H.264Medium/AAC, `default standard: 1080p60` (unified — was 1080i60 / 1080p24 / 1080p24 / 1080p5994), slot/timeline 1080p60.

### TC sync across the chain `[VERIFIED — 3 chained fan-out runs]`
- 15 s fan-out recordings, REST `POST /transports/0/record` with `clipName`; every run: all four acked 204, all rolls confirmed, all stops verified.
- Start-TC spread: **≤2 frames at a 1080p30 source** (04:21:12:08/09/10/10), **≤1 frame at a 1080p60 source** (04:32:54:38/38/39/39). Roll latency identical (37 ms) on all four in the final run. No cumulative hop penalty observed at this scale (hop-1 +0–1 fr, hop-3 +1 fr).
- **Pre-take chain-check primitive:** sample `GET /transports/0/timecode` on every unit twice ~4 s apart. On a working chain all display TCs advance in lockstep within ~1 frame. Read-only, cheap — run it before any coordinated record.
- **`reference locked` is NOT a TC-chain indicator:** it read `false` on all units throughout, including runs with verified ≤1-frame TC sync. It reports genlock/reference state only. Gate TC readiness on the lockstep sample above, not on `reference locked`.

### Frozen-TC failure mode `[OBSERVED — the reason for the liveness check]`
- The first fan-out (before the chain was confirmed working) stamped wildly divergent start TCs: two units stamped TC **frozen for hours** — frame-identical to display reads taken ~15 min earlier, and `.151`'s clip TC then *ran* from that frozen start for its full duration — while two others tracked wall clock. Start TCs differed by **hours**; nothing was chained in practice.
- Writing `timecode input` config appeared to restart the TC engines on the two units that subsequently began tracking `[INFERENCE — causality not confirmed]`.
- Rules: never assume a deck's TC is live — **sample it**; verify chain lockstep before coordinated recordings; a frozen deck can still ack, roll, record, and stop "successfully" while stamping garbage TC.

### Chain disconnect & failure modes `[VERIFIED — 2026-12-07 disconnect test]`
- **Head disconnect:** `.153` (master/generator) physically disconnected from the chain. Master unaffected (it generates its own TC); **all three slaves' display TC dropped to `00:00:00:00` immediately and stayed there** (two samples 4 s apart, no advance). Daisy-chain single point of failure: one cable at the head kills the whole downstream chain.
- **Silent TC loss during recording:** with the chain dead, all three slaves still acked the record command, rolled within 2 ms of each other, recorded a full 15 s at 1080p60, and stopped cleanly — but their clips carry **no start timecode** (`startTimecode` undefined in `/clips`), while the master stamped normally. Nothing in the control flow reports the failure.
- **Automatic re-lock:** reconnecting the cable re-locked the chain within seconds with no config change or reset on the slaves — all four display TCs within 1 frame and advancing in lockstep.
- **Timezone discriminator** (settles "chain-fed vs. own-clocks"): `.227`'s onboard timezone set to UTC-7, the others UTC-8. `.227`'s display TC still matched the master within 2 frames, and a fan-out record stamped **all four units at the identical frame (0 spread)**. Combined with the disconnect result (slaves zero out instead of falling back to their own clocks), a synced deck's TC is demonstrably **feed-derived, not clock-derived**.
- **Two distinct failure signatures**, both of which record "successfully": (1) *frozen stale TC* — hours-old value held (the run-1 incident above); (2) *zero-on-disconnect* — `00:00:00:00`, no advance. Only TC sampling and clip readback tell them apart.
- **Controller gates — both required:**
  - **Pre-take:** sample `GET /transports/0/timecode` on every unit twice ~4 s apart; proceed only if all are advancing and mutually within tolerance. Catches dead chains and frozen TC before media is written.
  - **Post-take:** verify every clip's `startTimecode` exists and matches across units within tolerance before declaring the take good. Catches silent TC loss that no command ack would reveal.

### Record format follows the SDI input rate `[VERIFIED — corrects §10]`
- 1080p30 source with slot/timeline/default-standard **all 1080p60** → all four files recorded **1080p30**. The deck does not upconvert.
- 1080p60 source (identical deck settings) → **1080p60** files, 899–900 fr for the 15.0 s command.
- §10's "records at the timeline rate" claim is contradicted; its conditions were not re-verified. **Operative rule: recording format = input format.** Controller implication: check `GET /transports/0/inputVideoFormat` against the intended fleet format as a record guard, and treat a format mismatch as a hard fail, not a warning.

### Timeline rebuild rule `[VERIFIED]`
- After **every recording**, the deck rebuilds the timeline containing clips matching the new clip's format; incompatible clips **drop off the timeline** (files remain on disk). Observed across three format flips (1080p60↔1080p30 recordings), each time wiping the previous format's content off the timeline.
- `slot select: video format: X` (Ethernet) rescans the disk and rebuilds the timeline with **all** clips of format X — the recovery/fleet-unification tool (used to restore Match/Playoff content after the 1080p30 recordings). REST equivalents: `PUT /timelines/0/videoFormat`, `POST /timelines/0/rebuild` (rebuilds per default standard).
- Hygiene: mixed-format recordings churn the timeline; keep source format and slot format aligned, and re-run the `slot select` rebuild after any format change.

### Smaller protocol facts `[VERIFIED]`
- **REST `clipName`:** the deck appends the container extension itself — pass the bare name (`fanout` → `fanout.mp4`; passing `fanout.mp4` yields `fanout.mp4.mp4`).
- **`identify: enable: true`** (Ethernet; same feature as REST `PUT /system/identify`) flashes the front panel to locate a unit physically; it **auto-exits after ~10 s** on both planes. Verified on all four units; complements unique-id keying for rack work.
- **No clock/NTP control in either API:** the REST surface (49 endpoints) has no time-setting endpoint, and the Ethernet protocol has no clock command. The firmware changelog places NTP support at sw 8.4 — its configuration path is outside both documented APIs (front-panel menu / Blackmagic setup tool, unverified). Deck display TC tracked wall clock throughout testing, so internal clocks ran near-real-time regardless. For the chain, absolute TC values don't matter for inter-deck sync — slaves follow the master's feed.
- **Unreproduced anomaly:** in the first chained-run attempt, `.153`/`.227` truncated to 1.9 s / 1.45 s of a 15 s command (both 1080p60 decks, large timelines); three subsequent runs recorded full duration with no truncation. `[OBSERVED — unreproduced; watch for it]`

### Implementation note (Kevin, 2026-12-07)
The controller must make the **TC master selectable**: whichever unit is designated master gets wired at the head of the TC chain and is configured `timecode input: internal`; every other chain participant is configured `external`. Units that cannot participate in the TC chain fall back to their **internal TC** (flagged in their capability profile; expect small drift vs. the chain — the corrected non-chainable model is below, 2026-12-08).

**Units without TC sync jacks (model corrected 2026-12-08):** the original idea was that such units default to clip-relative TC (`00:00:00:00` at clip start) reconstructed via a per-clip re-anchor offset map. **Kevin's corrected model (2026-12-08):** non-chainable decks still carry NTP-based clocks and generate TC from **internal local time**, which tracks the chain TC within tolerance — small offsets are acceptable for replay, so the offset map is an **optional refinement**, not required. Inclusion is gated on **TC proximity** to the chain (a far-off deck indicates a timezone/clock error and is excluded); residual drift is flagged on the deck card. **Untested** — no non-TC unit on the bench; a deck is being acquired and this will be verified then (plan D-17 / R-53 / experiment E-17). The clip-relative `00:00:00:00` inference above is **superseded**.

---

## 12. Morning pre-flight 2026-12-07 — post-idle transient & hardened gates

Two fan-out runs (`probes/fanout-record.js`, REST-only) shortly after the fleet had sat idle ~10+ min (last activity: the 07:41 read-only probe). Run 1 failed the readiness criteria; run 2, minutes later, matched the §11 model exactly.

### Run 1 — `preflight-1207`, 15 s commanded — ❌ chain not synced at record time `[VERIFIED]`
- **Start-TC spread:** .151 `07:45:25:14` (earliest), .227 `07:45:25:16` (+2 fr), **.153 master `07:45:27:40` (+146 fr / +2.4 s)**, **.238 `07:45:28:46` (+212 fr / +3.5 s)**. Not one outlier unit — the whole stamping was chaotic.
- **Durations vs the 15 s command:** 901 / 1111 / 1547 / 1632 fr (15.0 / 18.5 / 25.8 / 27.2 s @60) — three units ran **3.5–12 s past the stop command** despite every stop verifying `recording: false`.
- **Roll latency 3.6 s** on all four (vs 196 ms in run 2); the **master's TC liveness read failed outright** during the pre-take sample and the probe continued anyway.
- Re-read after full finalization: identical values — the files are genuinely that long with those start TCs. Not a readback artifact.
- **Display-level samples looked deceptively healthy:** the three readable slaves were within ~20 fr (~0.3 s) of each other at both samples — yet record-time stamps diverged by seconds. Display sampling can miss desync that manifests at roll time.

### Run 2 — `preflight-1207b`, 10 s commanded — ✅ clean, matches §11 `[VERIFIED]`
- Start TCs `07:47:11:37–38` on all four — **1-frame spread**; durations 609–610 fr ≈ 10.1 s; roll 196 ms on all four; all liveness reads fine (master included); all stops verified.

### Interpretation `[INFERENCE]`
A transient post-idle state: run 1 was the first REST write after a long idle period, and the chain/TC engines evidently were not in their steady locked state (cf. §11's automatic re-lock within seconds of reconnect, and the episode where a config write appeared to restart the TC engines). The chain stabilized on its own between the runs. Not yet characterized — **watch for it: the first coordinated action after idle is the risky one.**

### Controller rules added
1. **The pre-take gate must abort on any TC read failure.** A unit whose TC cannot be sampled is a unit whose sync cannot be proven; do not record on its behalf. (Run 1's master read failed and the old probe waved it through.)
2. **Display-level lockstep among the readable units is not sufficient evidence** of record-time sync (run 1). The post-take `startTimecode` presence + cross-unit tolerance check (§11) remains mandatory, not optional.
3. **Add a duration-vs-commanded post-take check.** Stop/roll latency varies with deck state (run 1: up to 12 s of overshoot); a clip much longer or shorter than commanded signals the same unhealthy state as TC drift.
4. Probe hardened the same day: `fanout-record.js`'s liveness step is now a **hard gate** — any TC read failure, any non-advancing TC, or a lockstep spread > 1 s aborts the run before any recording.

---

## 13. Internal-clock (off-chain) TC accuracy — 2026-12-08

**Attempt timestamp:** 2026-12-08T11:39:22-08:00 (America/Los_Angeles). **Probe:** `probes/tc-compare.js` (read-only). **Setup:** `.151` removed from the TC daisy chain and set `timecode input: internal` (confirmed via `probes/probe.js`), so it runs on its own NTP-synchronized internal clock while `.153` (master), `.227`, `.238` remain chained. Tests the R-53/D-17 working model: does an internal-clock deck's TC track the chain closely enough for replay?

**Method:** 12 samples × 5 s @60 fps of `GET /transports/0/timecode` (display TC) on all four units; per-sample frame delta of each unit vs the master `.153`. Sample window TC `11:35:18`–`11:36:14`.

**Result `[VERIFIED for this window]`:**

| Unit | Δ vs master (frames) | Drift over window |
|---|---|---|
| **.151 (internal, off-chain)** | −1 … +3, mean **0.5** | **+1 fr / 60 s** |
| .227 (chain) | −2 … +2, mean −1.3 | 0 fr |
| .238 (chain) | −2 … +2, mean −0.8 | +2 fr |

The internal-clock unit's deviation (max |Δ| = 3 fr ≈ 0.05 s) is the **same magnitude as the normal chain-slave spread** — i.e. it is read-instant/sampling skew, not real desync — and it does **not** drift away from the chain over the window (+1 fr total).

**Pass criterion (Kevin, 2026-12-08):** within a margin of **3 keyframe slots** (GOP = 1 s of footage ⇒ ~3 s ≈ 180 fr @60) = pass; outside that, dig deeper. Measured max |Δ| = 3 fr ⇒ **pass with a large margin**.

**Verdict:** an NTP-synchronized internal clock tracks the chain within tolerance and is stable over the window — **acceptable for replay purposes**. Supports the R-53 model (internal TC ≈ chain TC; TC-proximity gate remains the safeguard for a far-off deck).

**Caveats:** (1) 60 s window proves short-term accuracy/stability, not multi-hour drift (NTP should keep it tight; a long soak would confirm). (2) `.151` is chainable hardware set to internal — a good **proxy**, but a true no-jack non-chainable deck is still unverified (E-17); this is supporting evidence, not a substitute.

**Follow-up (Kevin):** re-run the same probe in a few hours to confirm the timecode **holds** over time (soak). Threshold unchanged: within 3 keyframe slots = pass; outside → investigate. For the soak, raise sample count/interval: `node probes/tc-compare.js <samples> <intervalMs> 60`.

---

## 14. M3 bench verification — seek / play / speed / solo (2026-12-08T18:25-08:00)

**Setup:** real fleet (.153 master, .227/.151/.238 slaves; firmware 9.0.2, 1080p60), driven through the production orchestrator (`tools/bench-play.js`: record → bounded play → seek sweep → speed → solo stop). Testbench allocated to this session. Gate result in `hyperdeck-impl.md` (Gate M3 passed).

### Two TC coordinate spaces; `display` semantics depend on deck state `[VERIFIED]`

- **Idle/preview:** `display` TC (REST + Ethernet) = the live chain TC — advances with the chain (observed 15:06:14:41 → :56 over 1.2 s).
- **Positioned/stopped (after `goto`, not playing):** `display` = the **content TC at the landed position** = containing clip's `inTimecode` + (position − clip `timelineIn`), and it is **frozen while stopped**. Verified on .153: goto 169099 → `display` 00:03:06:58 = old clip's inTc 00:00:00:00 + 11219 fr (187 s) into the clip.
- **`preview: enable: true`** (Ethernet; response `200 ok`): status → `preview`; `display` returns to the live chain TC; **the playback position is preserved**.
- **Consequence:** the TC lockstep gate is only provable in preview. A positioned/stopped deck samples as FROZEN on `display` — the gate fails safe (aborts), which is correct; bench tooling enables preview at start.
- **Two TC fields in Ethernet `transport info` (2026-12-09, armed bring-up):** `display timecode` = the live chain TC (preview/idle, matches REST `display`); the bare `timecode` goes stale/position-related when idle — observed frozen at the last recording's TC (21:50:49:37) while the chain ran ~10 h ahead (07:45:49:00). Controller rule: read chain TC from `display timecode` / REST `display`, never the bare field (`deck-session.resync` prefers it; the monitor refreshes the session TC cache each sample so UI readouts stay live).

### Clip table join + timeline rebuild behavior `[VERIFIED]`

- `/clips` entry keys: `clipUniqueId`, `codecFormat`, `durationTimecode`, `filePath`, `fileSize`, `frameCount`, `videoFormat`, and `startTimecode` — **`startTimecode` is present only on recent clips** (older entries lack the field entirely). Take verify reads right after recording, as built.
- `/timelines/0` entry keys: `clipIn`, `clipUniqueId`, `durationTimecode`, `frameCount`, `inTimecode`, `timelineIn`, `timelineInTimecode` (the position expressed as TC).
- **Join key: `clipUniqueId`**; for a recorded take, `/timelines/0` `inTimecode` === `/clips` `startTimecode` (verified on all four decks).
- **Rebuild lag:** after a recording, `/timelines/0` can list the new clip (inTimecode + frameCount) **before assigning `timelineIn`** (observed on the three slaves; the master reflected faster). Anything mapping TC→timeline or bounding a playrange must wait for a **finite `timelineIn`**, not just the entry's presence.
- **Timeline order is NOT chronological:** the newest take appends contiguously after the previous take, yet older clips (the 04:xx-era ones) sit beyond it on every deck. Never assume the take's position from table order; the rebuild also renumbers positions between runs.

### Playrange + play behavior `[VERIFIED]`

- `playrange set: timeline in: N timeline out: M` — honored. The **out point is exact**; the **in point snaps down ~50–54 frames** (observed −53/−54/−50/−54 across the four decks) → ~0.9 s of pre-roll slack at play start. Readback (REST `/timelines/0/playRange`) shows the snapped values — readback is truth.
- **`playrange set: clip id: N` is IGNORED by hardware** (empty response; playback then ran unbounded to the timeline end). The bounded timeline in/out is the proven one-take-per-play variant (R-47/D-2).
- `play:` combinable parameters are accepted (`play: speed: N [single clip: true] [loop: true] [timeline: N]`), but **`single clip: true` alone did not start playback** on the tested deck (goto landed exact; position frozen). Treat the single-clip variant as unverified on hardware; use bounded playranges.
- Playback ending at the range end: position holds at out−1 (REST plane), `isPlaying` false, stable — no auto-return to preview (E-8 data).
- Ethernet responses to playrange/play commands are empty or minimal — **verify by readback only**, never by response text.

### Seek sweep `[VERIFIED]`

- Four targets (last-clip start TC, last-clip mid, past-timeline-end clamp, first-clip mid) × four decks through the clip-table map + `goto: timeline: N` + readback: **all deltas 0** (frame-exact), including the clamped past-end target (lands exactly at the table end).
- Prior observation: one deck (.153) once refused `goto: timeline: 0` (degenerate frame-0 target; three readbacks showed the stale position). `gotoTimeline` now re-commands up to 3 attempts with settle time; the case did not recur with non-degenerate targets.

### Speed `[VERIFIED — E-9 rate side resolved]`

- `play: speed: 50` → speed field 0.5, advance **32 fr/s** (expected ~30 in a 1 s window); mid-play change to `speed: 200` → field 2.0, advance **120 fr/s (exact)**. **Speed field == physical rate**; mid-play change takes effect immediately via a fleet-wide `play: speed: N`.
- Negative/reverse values untested (E-9 remainder). A short (400 ms) measurement window at 50% read 22 fr — play-start latency dominates short windows; measure over ≥1 s.

### Solo stop-at-clip-end (R-32) `[VERIFIED]`

- Solo deck: `goto` to the clip start frame-exact (1 attempt), bounded playrange [in, in+fc], `play: speed: 200`: stopped at the clip end (REST position 338615 ≤ out 338616), held stable over 400 ms+, **no advance into the next clip**. Fleet seek skipped the solo deck (R-28 masking).

### Post-take verify on hardware `[VERIFIED]`

- Take verify (read ~4 s after stop): per-deck start TCs within 4 frames (15:17:02:52–:56), frameCounts 350–354 vs commanded 300 (5 s) — the +50–54 fr is roll/stop latency (record ack ≠ rolling, §2); duration deviation inside the max(2 s, 25%) tolerance.

---

## 15. M4 bench verification — live tags / load-ready / export (2026-12-08T21:08–21:15-08:00)

Runner: `tools/bench-tags.js` (three bench runs; the last **BENCH CLEAN**), through the production orchestrator against the real 4-deck fleet.

### Clip-name collision: the deck renames, never overwrites `[VERIFIED — E-3]`

- Reusing a take name (daemon restart, same event/round/match/take) leaves the old file in place and renames the new clip `{name}_{NNNN}`: `bench_tags_0_1_CC1B.mp4` (run 1), `..._0001.mp4` (run 2), `..._0002.mp4` (run 3) all present in `/clips` simultaneously.
- `/clips` entries carry `clipUniqueId` — **monotonic per deck** — but the list is **not sorted** (observed order 14, 12, …, 72). Never infer recency from list order.
- Controller rule: verify/tag-anchor matching must match both the commanded name and collision renames, and pick the newest (`clipUniqueId`; `startTimecode` fallback). First-match anchored a take to a stale clip — tag offsets landed minutes off. Fixed + regression-tested (`test/fleet-record.test.js`).

### Record issued right after a take stop: refused / unconfirmed while finalizing `[OBSERVED — 2 runs]`

- A take-2 record issued ~8 s after take-1's stop: `.238` (7c2e0d193a1e) returned **HTTP 400** (run 2), then left the roll **unconfirmed** (run 3); the other three decks rolled both times. Consistent with the deck still finalizing the previous file.
- Controller rule: policy (b) — flag the deck, continue the take k/n, never assume. The FMS post-roll re-arm (T5.3) and the record-start budget (E-6) must tolerate this window.

### `display` TC during recording = live chain TC `[VERIFIED — E-5 field data]`

- Master `display` advanced 21:13:48:09 → 21:13:51:14 while the fleet rolled (read mid-record); the tag anchor taken from `display` during RECORDING is the live chain TC (source `live`). Full tag-fidelity acceptance at event time is operator judgment.
- Offsets backfilled from the take startTc: 14 / 199 / 380 fr at ~0.2 / 3.3 / 6.3 s capture times — roll skew −2…+14 fr across runs (display at press can sit slightly ahead of or behind the clip anchor).

### Deck state after a recording stop `[VERIFIED — E-8]`

- All four decks sat in `preview` immediately after the recording stop (observed in three runs). This differs from bounded-play end, where the deck holds the end position (§14).
- After a `loadTag` seek (positioned state), positioned+stopped decks read frozen position-relative display TC and the monitor scores them master-bad — restore `preview: enable: true` (position preserved) before the next gate (§14 discipline).

### Load-ready on hardware `[VERIFIED — D-21/D-22]`

- Idle click: `targetTc` = tag − 2 s preRoll, clamped into the take bounds; fleet READY; `loaded` = `{tagId, takeName, targetTc, file, seeked}`.
- During RECORDING: the click is inert and the reason names the mode ("fleet is RECORDING; tag click does not seek (D-21)").

### Export round-trip `[VERIFIED]`

- json/csv/m3u8 written to `data/exports/`, re-read byte-identical; counts + parsed fields verified.

---

## 16. M5 bench verification — solo / rejoin / FMS + discovery (2026-12-08T21:45–21:50-08:00)

Runners: `tools/discover.js` (read-only) + `tools/bench-solo-fms.js` (**BENCH CLEAN**, 18/18 checks), through the production orchestrator + FMS adapter against the real 4-deck fleet.

### `device info` field inventory `[VERIFIED — read-only discovery]`

- All four decks report: `protocol version: 1.19`, `model: HyperDeck Studio HD Mini`, `unique id` (bare 12-hex), `slot count: 3`, `software version: 9.0.2`, `name`. This is the input set for the T6.5 conformance audit.
- A silent host (nothing at .250) → clean `connect/preamble timeout` entry; discovery runs hosts concurrently and never hangs the scan.

### Solo / rejoin / FMS on hardware `[VERIFIED — no protocol surprises]`

- Solo masking (the fleet record skips the solo deck — no result row), fleet stop including the solo deck (R-31), the solo deck recording itself (D-13 live transport), auto-fleet rejoin at record-start (resync + participate, 4/4), FMS mock match-start auto-start (4/4, matchId on the take record), duplicate ignored, 2 s post-roll deferral → auto-stop → take **verified**. All first-try.
- E-19 cross-reference: with a ~4 s finalize window after stops (plus stopAll's 4 s verify delay), zero record refusals across four record commands — the bench-tags `.238` HTTP 400 stays deck-specific and unmeasured (E-19 open).

---

## 17. M5.5 telemetry probe — configuration verified; SD + identify absent on fw 9.0.2 (2026-12-09T08:25-08:00)

Read-only probes against .153 (master) before wiring the prototype UI's deck telemetry (M5.5 / T5.5.6 gating data).

### Ethernet `configuration` — TC-role source `[VERIFIED]`

- `configuration` returns: `timecode input: internal`, `timecode output: clip`, `timecode preference: default`, `timecode preset: 00:00:00:00`, `video input: SDI`, `file format: H.264Medium`. This is the readback the deck cards' master/slave-ext/slave-int labels render from (`deck-session.resync` → `state.tcInput` / `state.fileFormat`).
- Armed fleet readbacks (2026-12-09): .153 internal (TC master), .151 internal, .227 external, .238 external — the chain's role split is visible per deck, exactly what the UI needs.

### SD slot / fill telemetry — **corrected 2026-12-09 (field round 9): source exists** `[VERIFIED PRESENT]`

- The original M5.5 probe (`[VERIFIED ABSENT]`, 08:25) tried Ethernet `disk info`, `storage info`, `sd info` → `100 syntax error`, and REST `/system/storage`, `/system/status`, `/system/disk`, `/system/info`, `/storage` → 404. **It never tried `slot info`, which fw 9.0.2 answers.** The gate was a probe-coverage miss, not an absence — corrected after Kevin's field round 9 asked for fill gauges.
- `[VERIFIED — all four bench decks, 2026-12-09]` Ethernet `slot info` → `202 slot info:` blocks, one per mounted slot: `slot id`, `slot name` (sd1), `device`, `status` (mounted), `volume name`, `recording time` (s), `video format`, `blocked`, **`remaining size` / `total size` in bytes**. Each bench deck enumerates exactly one mounted slot (slot 1), so the enumerated slot is the in-use slot; used% = (total − remaining)/total differs per deck (9–27%).
- `slot info: 1` / `slots info` / `sd info` / `storage info` / `disk info` → `100 syntax error`; the unqualified `slot info` is the only accepted form. One deck timed out on a single probe attempt and answered on retry — retry once before calling a deck silent.
- **Enumeration semantics RESOLVED 2026-12-09 (field round 10):** the vendored Ethernet spec (docs/HyperDeckEthernetProtocol.pdf pp.4, 17) states bare `slot info` returns the **currently selected (active) slot only**; `slot info: slot id: {n}` queries any slot — our earlier `slot info: 1` was the wrong parameter form, which is why it answered `100 syntax error`. With the correct form, .151 answers slot 2 = a newly formatted card (volume `Media`, 128,173,735,936 B total, ~4.7 MB used) alongside slot 1, and slot 3 = `empty`.
- **REST slot surface RESOLVED (spec pp.15–18, verified live on fw 9.0.2):** `GET /media/workingset` returns the whole working set (size 3; per slot: index, `activeDisk`, deviceName, volume, `totalSpace`/`remainingSpace` bytes, clipCount; `null` = empty), `GET /media/active` the active device + index, `GET /media/devices/{deviceName}` the state, `GET /media/external` USB devices; the notification websocket subscribes to `/media/workingset`, `/media/active`, `/media/external` (pp.41–46). The M5.5 gate's 404s were on `/system/storage…` — wrong family. Live: .238 `workingset[0] = null` with sd2 active at index 1 (one card, in slot 2 — the protocol-side confirmation of a physical single-card deck); .151 shows both cards.
- Writes exist and stay unused without an explicit request: `slot select: slot id: {n}`, `goto: slot id: {n}` (Ethernet pp.15/23), `PUT /media/active` (REST p.16) — they change which card the deck records to.
- Consequence: the deck cards' three fill gauges, in-use LED, and LCD storage label read the REST `/media` plane through `deck-session` (resync + 5 s poller; addendum 3), with Ethernet `slot info` as the fallback plane; a deck that answers neither renders gated-empty, never faked. The **identify pin stays gated** (below).

### `identify: enable|disable` — not in protocol `[VERIFIED ABSENT]`

- Both forms → `100 syntax error`. The identify pin renders gated with the reason; the planned `POST /api/decks/:id/identify` (architecture §11, M6) stays unbuilt until a verified primitive exists.

### Field addendum — the frozen-TC trap, and the preview restore (2026-12-09T09:12–09:22-08:00)

- After Kevin's take runs, all four decks sat in **stopped + positioned**: `transport info` reported `status: stopped`, `reference locked: false`, and both `display timecode` and REST `display` **frozen** at the position TC (~18 min stale, slaves ~7 s behind the master). The TC monitor classified all four FROZEN and the fleet health light went red — correct detection of a real deck state, but the operator read it as "the LCD never updates".
- `preview: enable: true` on all four decks restored the live chain TC (readback: displays jumped to 09:20:48 and advanced 4 s later). **.151's preview transition took longer than ~6 s** to start advancing (first two reads still stale, then live on both planes) — allow a settle window before judging a restore failed. The bare `timecode` field stayed at the old position value on every deck throughout (consistent with the §14 two-field rule).
- Daemon fix (M5.5 field): `stopAll` now preview-restores every deck (best effort, policy b, flagged in the result rows) so the LCD readout and the monitor's advancing check return to live after every take instead of freezing forever.

### Field addendum 2 — status field lies during roll and play; REST TC surface (2026-12-09T18:12–18:30-08:00)

- `[VERIFIED — deterministic trace, tools/api-trace.js]` On fw 9.0.2 the Ethernet `transport info` `status` field reads **`IDLE` during recording AND during bounded play** (every sample of a 2:30 record and a 150 s bounded play). Roll state lives in the separate `recording` boolean; play state has no per-deck field — the fleet mode is the only play signal. Never derive a transport label from `status`.
- `[VERIFIED]` The REST TC surface is `GET /control/api/v1/transports/0/timecode` → `{display, timeline}`; there is **no** `/transports/0/display` endpoint (404). `display` is the same value the Ethernet `display timecode` cache carries — the two planes agreed to the frame on every trace sample (record, idle, READY-positioned, playing).
- `[OBSERVED — open anomaly]` A positioned+stopped deck's `display` held a hours-old position TC (take end-TC of an earlier session's take, matching its clip length exactly) in one UI readout during a playback transition; the deterministic trace did not reproduce it. If a frozen readout ever disagrees with the other plane by hours, suspect a stale positioned readout first (compare `transport info` status + the other plane before trusting either).

### Field addendum 3 — USB-C SSD in the working set; the media plane is primary (2026-12-09T20:39–21:01-08:00)

- `[VERIFIED — .151 + .227, read-only]` A USB-C SSD on the rear port appears on **both** planes: REST `GET /media/workingset` lists it as a working-set entry (index 2 on .151: `usb768`, volume `SSD`, `totalSpace` 1,048,575,868,928, `clipCount` 0) beside the SD slots, and `GET /media/external` names it as an external device; Ethernet `external drive list` answers `226 external drive info: device: usb768` (`nas list` empty when no NAS is configured). Ethernet bare `slot info` never enumerates it — the REST media plane is the only complete storage view, so the controller reads it first (field round 11) and keeps `slot info` as fallback.
- `[VERIFIED]` A USB-C SSD on the rear port is recognized **only when formatted exFAT** (Kevin, field round 12): an unformatted / other-filesystem USB volume mounts as a working-set entry with zero sizes (the .227 `usb256` case above) — the deck sees the device but cannot size or record to it. Format the USB-C device exFAT before trusting a slot-3 (index 2) gauge. **Confirmed same evening:** after Kevin formatted the .227 device, it came up fully — volume `USB1TB`, 1,000.2 GB total, ~20 MB used, `activeDisk: true` at index 2, and bare Ethernet `slot info` returned it as the active slot (`slot id: 3`).
- `[VERIFIED — slot survey, all four decks, 2026-12-09T21:0x]` Slot mapping is consistent across both planes: **Ethernet `slot id` N ↔ working-set index N−1**, and **slot 3 is the USB-C port on every deck** (slot name `usb/SSD` on .151, `usb/USB1TB` on .227 — the `usb/{volume}` name form). The any-slot query form `slot info: slot id: {n}` answers on all four decks **including empty slots** (`status: empty`, `total size: 0`, no `remaining size` field) — the old "enumerates only slot 1" note described bare `slot info` (active slot only), not a protocol limit. Bare `slot info` still returns the active slot only. `external drive list` lists mounted USB devices (empty header `226 external drive info:` when none); `nas list` answered empty on all four (no NAS configured). Survey state: .153 sd1 active (idx 0, 91 clips) · .227 USB active (idx 2) · .151 sd1 active + sd2 + USB (idx 0/1/2) · .238 sd2 active (idx 1).
- `[VERIFIED]` The active record target is **not always index 0**: .238 runs its single card at working-set index 1 (`.238 workingset[0] = null`), and `.151`'s USB SSD sits at index 2 with `activeDisk: false`. Key gauges/LEDs off `activeDisk` / `/media/active`, never off position.
- `[OBSERVED]` `/media/active` answers **204** when no disk is active (.227 with no SD cards) — "no target", not an error. A USB volume the deck cannot size reports `totalSpace`/`remainingSpace` **0** on the workingset plane even when `/media/external` claims a nonzero total (.227 `usb256`: external total 1,000,204,140,544 / remaining 0 / `remainingRecordTime` 4294967295 = uint32 max) — treat 0 sizes and the max-uint32 record time as "size unknown" and gate the gauge rather than showing a fake 0% or 100% fill.

---

## 18. Post-hoc clip absence on degraded takes — 2026-12-21

`verify-preview` over the three degraded takes shows commanded clips no
longer present in the decks' clip enumeration: `_1_7` missing on 153+227,
`_1_8` missing on 151+238, `_1_14` missing on 153. Per-disk workingset
counts rule out the inactive-disk explanation (153/227/238 are single-disk;
151's second disk holds 0 clips). The clips are genuinely absent from the
decks — the roll never completed on those decks, or the files were removed
after the fact; the cause is not determinable from the daemon side.

Consequences: re-verify cannot repair these takes (the footage is not
there), and a stamped override would fabricate footage nobody verified, so
the records correctly remain degraded. The stamps tool stays the remedy for
mis-stamped footage that does exist.

Latent gap: clip enumeration presents one view per deck; on a multi-disk
deck with clips on an inactive disk, verify would report "not found" while
the footage exists. Untested on hardware (151's inactive disk is empty).

## 19. TC soak re-run + NTP/clock mechanism dig (T6.6 / E-18) — 2026-12-21

**Soak re-run** (Kevin's follow-up to §13's 60 s window), two complete runs on the
hardened probe, read-only, live fleet on fw 9.0.2, internal-clock deck .151
(off-chain proxy) vs the TC master:
- 120 samples × 5 s (10 min): internal deltas min −9 / max 7 / mean 0.0 frames;
  drift over window +1 fr.
- 360 samples × 5 s (30 min): min −13 / max 25 / mean 0.1 frames; drift +0 fr.

Chain slaves stayed within ±26 fr in both runs — the excursions are read-timing
transients (four single-threaded servers sampled near-simultaneously), not clock
drift: means sit at 0.0 / −1.9 / −1.0 fr. Acceptance margin is 3 keyframe slots
(GOP = 1 s ⇒ ~180 fr @60): **pass with ~7–20× margin depending on run**, and the
clock holds over a 30× longer window than §13's. Probe note: the first 30-min
attempt wedged on a hung REST socket (a per-sample 15 s deadline was added, commit
cb96bf7); an earlier mid-run log read suggesting a second attempt ended early at
78 samples was a misread — that run completed all 360 samples. A multi-hour soak
remains open if a longer hold confirmation is wanted.

**NTP/clock dig** (E-18): eleven candidate clock/NTP paths probed on the live master's
REST surface — all 404 on fw 9.0.2, re-confirming §9's "no clock/NTP control in either
API". The mechanism exists only in the BMD setup tool's NTP panel (undocumented
protocol; capturing its Set traffic needs the tool plus a packet capture on the
operator's machine). Power-up NTP sync is untested — it needs a deck reboot window.
The fallback stands: a LAN NTP server on the controller host keeps internal-clock
decks (R-53) synced without internet.

## 20. The record endpoint carries no clip name (review 2026-12-29, finding 1) — 2026-12-29

Live probe on all four bench decks (fw 9.0.2): `GET /control/api/v1/transports/0/record`
answers `{"recording":true}` — **no clip name field**. Any code that reads a recording
clip name from this endpoint (startup adoption's name matching) never matches on real
hardware: a daemon restarted during a take classifies every rolling deck as an orphan
with empty clip names. Proven live: daemon killed mid-recording, restarted, the
`orphan-recording` event carried `clipNames=,,,` and the in-flight take was never
adopted.

The fake deck had been fabricating `clipName` on this endpoint, which is why the T6.1
adoption test passed while the real path was broken. The fake now answers
`{recording}` only (the honest contract), and adoption gained an event-log-inference
fallback: nameless decks + exactly one in-flight take + every recording deck a
participant → adopt that take; two or more candidates never adopt (the operator
resolves via fleet STOP, and the orphan event names the decks).

Also observed during the same campaign: the deck appends `_{mac4}` to solo record
names on disk (`review-solo-test` files as `review-solo-test_CC1B.mp4`) — the
record endpoint names nothing while recording and the clip publishes at
finalize, so the on-disk name is only readable from the clip table after stop
(the fake deck now reproduces the suffix too), and a stop issued ~1 s after a
roll confirm finalizes a ~0.3 s clip — the ack ≠ rolling discipline of §15
applies to every roll, not only post-take rolls.

## Repro

```
node probes/probe.js 192.168.10.153                  # read-only port/Ethernet/REST probe
node probes/probe2.js 192.168.10.153                 # REST /control/api/v1 + websocket
node probes/record-test.js ethernet 30               # one timed 30 s record experiment
node probes/workflow-test.js ethernet 5 192.168.10.153 60   # full workflow, N iterations, fps
node probes/position-sweep-eth.js 25000 25100 192.168.10.153 60   # Ethernet position sweep
node probes/position-sweep.js 25000 25100 192.168.10.153 60       # REST position sweep
node probes/fanout-record.js fanout 15                            # 4-unit TC liveness GATE (hard abort) + fan-out record + sync report (§11/§12)
node probes/tc-compare.js 12 5000 60                               # internal-clock vs chain TC accuracy (§13); raise samples/interval for a soak
node tools/bench-play.js                                            # M3 gate runner: record → bounded play → seek sweep → speed → solo stop (§14; writes one short clip)
node tools/bench-tags.js                                            # M4 gate runner: live tags → load-ready → export (§15; writes two short takes)
node tools/discover.js --ips 192.168.10.153,192.168.10.227,192.168.10.151,192.168.10.238   # R-54 read-only discovery (§16)
node probes/slot-survey.mjs                                # full-bench storage survey: REST /media + Ethernet slot queries (§17 addendum 3; read-only)
node tools/bench-solo-fms.js                                        # M5 gate runner: solo mask / stop override / rejoin + FMS mock (§16; writes three short takes + one solo recording)
```
