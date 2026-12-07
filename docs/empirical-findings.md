# HyperDeck Empirical Findings — Test-Bench Field Notes

**Compiled:** 2026-12-06 · **Device:** HyperDeck Studio HD Mini "Wide Recorder", 192.168.10.153, unique id `7c2e0d19cc1b`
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
- **Hardware sync** (TC/reference chaining, `record trigger: recordbit/timecoderun`, remote-output loop) — untested; bench is an HD Mini with no sync source, and the remote-loop path needs Plus/Pro models.
- **Multi-deck fan-out** — two of four units exercised individually (`.153`, `.238`); coordinated multi-deck operations untested.
- **Ethernet `timecode` field origin** — consistently `position − clip_start − 1`, but the exact internal reason isn't fully explained.
- **REST keyframe pre-computation as a primary path** — proven predictable, but not yet exercised as the controller's actual positioning route (Ethernet trim remains the recommended precise path).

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

Both: exactly one file, stop verified, playback-safe preview. Ack ≠ rolling still holds (Ethernet's ack preceded actual roll by ~4 s; REST was near-immediate). Note the recorded file is **1080p60 (timeline format)** even though the SDI input is 1080p30 — the deck records at the timeline rate.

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

## Repro

```
node probes/probe.js 192.168.10.153                  # read-only port/Ethernet/REST probe
node probes/probe2.js 192.168.10.153                 # REST /control/api/v1 + websocket
node probes/record-test.js ethernet 30               # one timed 30 s record experiment
node probes/workflow-test.js ethernet 5 192.168.10.153 60   # full workflow, N iterations, fps
node probes/position-sweep-eth.js 25000 25100 192.168.10.153 60   # Ethernet position sweep
node probes/position-sweep.js 25000 25100 192.168.10.153 60       # REST position sweep
```