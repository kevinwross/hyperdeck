# Record-Experiment Results — 30 s timed recordings, Ethernet vs REST

**Date:** 2026-12-06 · **Device:** HyperDeck Studio HD Mini "Wide Recorder" (192.168.10.153, sw 8.5.2, protocol 1.18) · **Media:** sd1, ~236 GB free
**Method:** `probes/record-test.js <ethernet|rest> 30` — guard (deck must be idle) → start record → measure start latency by polling until the deck reports recording → poll status at 2/5/10/15/20/25 s → stop at 30.0 s → verify stopped (retry + REST fallback) → diff REST `/clips` for the new file.
**Config during tests:** record prefix `testbench`, H.264Medium (H.264:Medium), 1080p30, SDI input, timecode input external (not locked — bench), NDF.

## Results

| # | Plane | File | Frames | Duration | Start latency | Stop |
|---|-------|------|--------|----------|---------------|------|
| 1 | Ethernet | testbench_0001.mp4 | 863 | 00:00:28:23 (28.77 s) | ~1.2 s (est.) | verified |
| 2 | REST | testbench_0002.mp4 | 900 | 00:00:30:00 (30.00 s) | ≤0.3 s | verified |
| 3 | Ethernet | testbench_0005.mp4 | 886 | 00:00:29:16 (29.53 s) | 1358 ms | verified, attempt 1 |
| 4 | REST | testbench_0006.mp4 | 898 | 00:00:29:28 (29.93 s) | 300 ms | verified |
| 5 | Ethernet | testbench_0007.mp4 | 896 | 00:00:29:26 (29.87 s) | 1022 ms | verified, attempt 1 |
| 6 | REST | testbench_0008.mp4 | 898 | 00:00:29:28 (29.93 s) | 90 ms | verified |

Discarded: testbench_0003.mp4 (1996 fr / 66.5 s) and testbench_0004.mp4 (1850 fr / 61.7 s) — artifacts of the watchdog bug below; recordings from failed Ethernet stops ran on into the following REST run.

Stats (clean runs): Ethernet 863/886/896 fr (mean 881.7, range 1.10 s); REST 898/898/900 fr (mean 898.7, range 0.07 s). Bitrate ≈ 40 MB / 30 s ≈ 10.7 Mbps (H.264Medium 1080p30).

## Findings

1. **Both planes are reliable for record/stop.** 6/6 valid runs produced exactly one file and stopped on command.
2. **Duration shortfall is start latency, not stop error.** Both planes stopped at exactly 30.0 s wall clock. Recorded length ≈ 30 s − (command → actually-rolling delay). Ethernet's `record` → `200 ok` precedes actual roll by ~1.0–1.4 s; REST's `POST /record` → 204 arrives when the deck is effectively already rolling (≤0.3 s).
   → **Controller rule:** never treat a record ack as "rolling." Time from verified state (`status: record` / `recording: true`), or prefer REST for timed recordings.
3. **Ethernet watchdog hazard (real failure observed).** The deck terminates persistent connections whose client is silent for ≥ the watchdog period (manual: client must send a command at least every `period` seconds; `watchdog: period: 0` disables monitoring). First attempt at this batch: idle gap between polls → deck silently dropped the socket → `stop` was lost → recording continued ~36 s into the next test. Fix applied: send `watchdog: period: 0` immediately after the `500 connection info:` preamble (returns `200 ok` on sw 8.5.2); batch then ran clean.
   → **Controller rule:** disable the watchdog per connection (or keepalive ≤ a few seconds), and after any reconnect re-read `transport info` — a dropped connection can leave a recording running. REST/HTTP is stateless and immune.
4. **Status reporting equivalent.** Ethernet `transport info` (`status: record`, `timecode`) vs REST (`mode: InputRecord`, `recording: true`, `timecode.timeline`) agreed at every poll; recording timecodes tracked wall clock (~24:1x at the 25 s poll).
5. **Architecture validated:** Ethernet for the control plane with verify-after-command; REST/websocket as status layer. Add: record-start verification and watchdog-proof sockets are mandatory, not optional.

## Repro

```
node probes/record-test.js ethernet 30 192.168.10.153
node probes/record-test.js rest 30 192.168.10.153
```

The script guards against starting on top of an existing recording, verifies the stop, and reports the new clip's exact frame count/duration/size as JSON.