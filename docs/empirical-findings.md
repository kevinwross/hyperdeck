# HyperDeck Empirical Findings — Test-Bench Field Notes

**Compiled:** 2026-12-06 · **Device:** HyperDeck Studio HD Mini "Wide Recorder", 192.168.10.153, unique id `7c2e0d19cc1b`
**Firmware:** software 8.5.2 · Ethernet protocol 1.18 · REST API 1.0.0 · **Media:** sd1, ~235 GB free of 255.9 GB
**Unit status:** dedicated test-bench fixture for controller development (slated for the production rack later — the handoff's "in production" note is superseded).

**How this relates to the other docs**
- `bmd-hyperdeck.md` — the *protocol reference*: what Blackmagic's manuals say. Kept clean of device-specific behavior.
- **This doc** — what we *observed on real hardware*, which sometimes differs from or extends the manual.
- `docs/record-test-results.md`, `docs/workflow-test-results.md` — raw experiment logs (timed-record and full-workflow runs).
- `probes/*.js` — the reproducible test scripts.

**Confidence labels.** `[VERIFIED]` = reproduced across many trials/sweeps. `[OBSERVED]` = seen once or a few times. `[INFERENCE]` = reasoned, not directly proven. **All findings are firmware-specific (sw 8.5.2, HD Mini) — re-validate on other firmware/models before assuming they hold fleet-wide.**

---

## 1. Positioning model — the headline result `[VERIFIED: 202 sweep points]`

The two control planes position *fundamentally differently*. This was established by predicting sweep outcomes from a model, then confirming them exactly (202 data points across two 101-point sweeps: frames 25000–25100 and 1000–1100).

### Ethernet (`goto: timeline: N`, `jog: timecode: ±TC`) — frame-exact
- `goto: timeline: N` lands the `timeline` field at **exactly N, delta 0, every time** (202/202). No snapping, no rounding.
- `jog: timecode: +TC` moves exactly by the TC amount (±0 confirmed: +5 s → +150 fr, +27 fr → +27, +10 fr → +10).
- **Caution:** Ethernet's `transport info` → `timecode` field is **not** the absolute position. It is a clip-relative content timecode equal to `position − clip_start − 1`. Use the **`timeline`** field for position; ignore `timecode` for positioning.

### REST (`PUT /transports/0/playback {position}`) — keyframe-quantized
- Lands on the **nearest keyframe within the containing clip**. Keyframe grid = `clip_start + 30·k` (GOP = **30 frames = 1 s** at 1080p30 H.264Medium).
- **Nearest**, not round-up/down. **Exact ties (±15) round down** — confirmed at 1018→1003, 1048→1033, 1078→1063 (sweep 1000–1100) and 25020→25005, 25050→25035, 25098→25083 (sweep 25000–25100).
- **Grid phase is clip-relative and resets at clip boundaries.** Confirmed live at the 25083 boundary (phase ≡15 mod 30 before, ≡3 mod 30 after), and predicted+confirmed for clip_start 913 (≡13 mod 30 → keyframes 1003/1033/1063/1093).
- **Error bound:** ±15 frames mid-clip; **can exceed GOP/2 near a clip's tail** (observed −17 at x=25082: the containing clip's last keyframe is 25065 and the next keyframe lives in the next clip, unreachable from below).
- **No cross-clip snapping:** a position inside clip A never snaps to a keyframe in clip B.
- REST `timecode` always reflects the **landed** position (`t_frames == y`, 101/101) — trustworthy as "where you actually are."
- **Predictable:** because `clip_start` comes from `/timelines/0` and GOP = 30, the REST landing point is computable in advance. This was proven by the predict-then-verify exercise on 1000–1100 (exact match).

### Cross-plane offset `[OBSERVED, consistent]`
A persistent **~1-frame representational offset** exists between Ethernet's timeline/`goto` coordinate and REST's `position`/content-timecode coordinate (`goto N` ↔ REST N−1; clip boundary reads 25083 in REST vs 25084 in Ethernet's timecode reset; Ethernet timecode = position − clip_start − 1). Within each plane it is consistent, so **readback-and-trim deltas cancel it** — but do not assume the two coordinates are bit-identical.

### Positioning rules for the controller
1. **Frame-exact positioning → Ethernet** `goto` / `jog: timecode`. This is the only plane that lands off-keyframe.
2. **REST is coarse only** (±15, quantized). For fine positioning over REST: coarse-move → **read back** landed y → trim with Ethernet `jog: timecode: ±(target−y)`. Or just use Ethernet.
3. If a REST-only path is ever required, pre-compute keyframe targets (`clip_start + 30k`) — but **always read back**; the deck, not the arithmetic, is the source of truth.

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

- **GOP for other formats/rates/models.** Verified 30 frames at 1080p30 H.264Medium only. The rack also has 1080p60 clips (grid untested); other codecs/formats may differ.
- **Firmware/model variance.** Whether REST keyframe snapping, watchdog defaults, and the chunked hang behave identically on other firmware or HyperDeck models.
- **Hardware sync** (TC/reference chaining, `record trigger: recordbit/timecoderun`, remote-output loop) — untested; bench is an HD Mini with no sync source, and the remote-loop path needs Plus/Pro models.
- **Multi-deck fan-out** — only one deck tested so far.
- **Ethernet `timecode` field origin** — consistently `position − clip_start − 1`, but the exact internal reason isn't fully explained.
- **REST keyframe pre-computation as a primary path** — proven predictable, but not yet exercised as the controller's actual positioning route (Ethernet trim remains the recommended precise path).

---

## Repro

```
node probes/probe.js 192.168.10.153          # read-only port/Ethernet/REST probe
node probes/probe2.js 192.168.10.153         # REST /control/api/v1 + websocket
node probes/record-test.js ethernet 30       # one timed 30 s record experiment
node probes/workflow-test.js ethernet 5      # full workflow, N iterations
node probes/position-sweep-eth.js 1000 1100  # Ethernet position sweep
node probes/position-sweep.js 1000 1100      # REST position sweep
```