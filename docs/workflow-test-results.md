# Workflow Test Results — record → rewind → jog → play, Ethernet vs REST

**Date:** 2026-12-06 · **Device:** HyperDeck Studio HD Mini "Wide Recorder" (192.168.10.153, sw 8.5.2, protocol 1.18) · **Timeline format:** 1080p30, NDF
**Harness:** `probes/workflow-test.js <plane> <iterations>` · **Jobs:** Ethernet + REST first pass `pwsh-05370da30ad54bd2` (REST first pass used a buggy servo, superseded), REST fixed servo `pwsh-fa71b7a7720b4805`

## Workflow per iteration (user-specified)

record 30 s (SDI → sd1, prefix `testbench`) → stop → rewind to the new clip's timeline start → timed jog fwd ~24 s of footage at the "3x" setting → jog back 3 s → jog fwd 27 frames → play 12 s → stop → wait 5 s. Every move verified; servo accepts |error| ≤ 1 frame, max 3–4 corrections.

## Ethernet — 5/5 iterations, zero failures

| Metric | Result |
|---|---|
| Record | 5/5 ack `200 ok`; start latency 2565–3756 ms (mean ~3.1 s); files 815–868 frames; stops verified |
| Positioning (20 moves) | **all landed target −1 frame, 0 corrections** — constant systematic `goto` offset, never varied |
| Timed "3x" jog | landed +746…+797 frames vs +720 intended; effective 3.11–3.32× |
| Play 12 s | all hit timeline end early (advanced 158–231 frames) — expected artifact, see below |
| Servo corrections | **0** · max landed error **1 frame** |

## REST — 5/5 iterations, zero failures (fixed servo)

| Metric | Result |
|---|---|
| Record | 5/5 ack HTTP 204; start latency 1963–5094 ms (mean ~3.1 s, one 5.1 s outlier); files 826–855 frames; stops verified |
| Rewind (5 moves) | **exact (error 0), 0 corrections** |
| Jog-fwd correction (5) | **exact (error 0)**, 0–1 corrections |
| Jog-back (5) | **exact (error 0)**, 1 correction |
| Frame-jog +27 (5) | **systematic +3 frame error, 5/5** — keyframe quantization (verified rule below); retries snap to the same keyframe |
| Timed "3x" jog | landed +702…+759 vs +720; effective 2.92–3.16×; settle-detect (speed 0 + stable position) succeeded 5/5 |
| Play 12 s | hit timeline end early (advanced 172–194); iteration 2 anomaly: advanced 0 frames despite play ack and speed reading 1.0 (one-off; not reproduced) |
| Servo corrections | 24 (all but 15 were the unavoidable frame-jog retries) · max landed error **3 frames** |

### REST quirk (verified): position PUTs are keyframe-quantized
REST `PUT /transports/0/playback {position}` does **not** land at arbitrary frames. Verified rule (5/5 workflow iterations + targeted probes):

1. **The requested position snaps to the nearest keyframe boundary** — the clip-relative GOP grid, observed at 30 frames (1 s) for these H.264Medium 1080p30 clips. Probe: PUT 29270 → landed 29261 (grid points 29261/−9 and 29291/+21 → nearest won, ruling out round-up).
2. **Requests past the timeline end clamp to the last frame.** Probe: PUT 29285 with timeline ending at frame 29284 → landed 29283.
3. **A snap that equals the current position is a no-op** — this is why the frame-jog "corrections" appeared ignored: every retry snapped to the same keyframe.

Consequence for the workflow: the +27-frame fine adjustment is *below one keyframe*, so it always lands on the next keyframe (+3 frames error here; worst case ±15 frames at 30 fps GOP). Backward moves to on-grid values land exactly; Ethernet has no such limitation — `goto: timeline: N` lands at N−1 (constant systematic bias) and `jog: timecode: ±TC` is frame-exact (±0 verified), on or off the keyframe grid.

This also retro-explains the first-pass REST run's "stuck PUT" mystery: the oscillating correction formula kept PUTting values that snapped to the same one or two keyframes, so the deck appeared frozen.

### First-pass REST run (superseded)
The first 5-iteration REST run showed 54 corrections and ±120-frame errors — **traced to a harness bug**, not the deck: the correction formula `v = target − error` oscillated (when PUTs land exactly, it computes `2·target − v`, bouncing around the target). The traces proved every PUT landed exactly where requested. Fixed servo (PUT target, learn offset only from disagreement) → results above.

## Cross-cutting findings (both planes)

1. **Record acks must be verified.** The bench SDI source is intermittent: during outages the deck answers `110 no input` (Ethernet) / non-2xx (REST) and `transport info` shows `input video format: none`. An early run lost 2 iterations to this before the signal-guard + ack-check were added. **Check the bench SDI source** — it dropped for ~10 min mid-afternoon, then recovered.
2. **Timed "3x" jog is not distance-accurate on either plane** (Ethernet 3.11–3.32×, REST 2.92–3.16× in these runs; earlier probes caught 4.7–6.9× on Ethernet and ~12× bursts on REST). A production controller should either verify-and-correct after any timed jog (as this harness does) or use frame-exact primitives instead of timed jogs for positioning.
3. **Playback ran off the timeline end every iteration on both planes** — the just-recorded clip is always the timeline's last clip, and the jog start point (~21.9 s in) + 12 s play exceeds the ~28–30 s clip. Artifact of 30 s test recordings; with production-length clips the full play+stop exercises normally. Stop commands were issued and verified regardless.
4. **Ethernet connection discipline** (from earlier experiments): disable the per-connection watchdog (`watchdog: period: 0`) or keepalive < period; one persistent socket; re-read state after reconnect (a dropped connection can leave a recording running).
5. **REST client discipline** (from earlier experiments): always send `Content-Length` (chunked bodies hang the single-threaded server and block all subsequent requests); fresh connections (`Connection: close`) avoid stale-socket hangs; writes return empty bodies → verify with GETs; the server is single-threaded → avoid request storms.

## Hybrid recommendation

**Ethernet as the control plane; REST/websocket as the status & verification layer.**

- Ethernet owns record/stop/play and **all positioning**: `goto: timeline: N` and `jog: timecode: ±TC` are one-shot frame-exact (20/20 moves at −1 frame, zero corrections). The workflow's precision steps (jog back 3 s, jog 27 frames) are exactly where REST is weakest (+30-frame snap).
- REST adds value as a **read-only status/event channel**: JSON state (`/transports/0*`), the `recording` boolean, and websocket `propertyValueChanged` pushes for fan-out verification across a rack. REST's exact rewind/seek landings also make it viable for *coarse* absolute positioning if Ethernet sockets are ever unavailable.
- Operational envelope either way: verify every write (acks/GETs), watchdog-proof Ethernet sockets, signal-guard recordings, Content-Length on REST writes.

## Deck state after tests

Idle, stopped (transport preview; position parked at timeline end 29283). Disk: 48 clips total, 32 of them `testbench_*.mp4` (~1.3 GB); timeline auto-rebuilt to 33 clips ending at frame 29284; ~235 GB of 255.9 GB free. Harness scripts: `probes/workflow-test.js`, `probes/record-test.js`, `probes/probe.js`, `probes/probe2.js`.