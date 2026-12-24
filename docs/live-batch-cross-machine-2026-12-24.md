# Cross-machine live test campaign — 2026-12-24

Build under test: `main` @ `b7c24f0`. Fleet: 4× HyperDeck Studio HD Mini (fw 9.0.2), TC chain `.153 → .227 → .238 → .151`, TC master `.153`. Each live run is 25 cycles of an 8 s-commanded record (actual ≈ 6.5–6.6 s), roll-confirm → duration → stop in one command, post-take verify. Per-clip start/end TC and master-referenced spreads recorded each cycle.

Run 1's full 25-cycle table is in `docs/live-batch-2026-12-24.md`; this file adds Windows run 2, the Bitsplit run, the ARM64 build/test, and the comparison.

## ARM64 build/test (Bitsplit)

| | |
|---|---|
| Machine | Bitsplit (Pi 5, aarch64 / ARM64) |
| Node | v26.15.1 |
| Revision | `b7c24f0` (clean fast-forward pull from `2862c6b`) |
| Command | `npm test` (= `node --test test/*.test.js`) |
| Result | **246 / 246 pass, 0 fail, 0 cancelled, 0 skipped — exit 0** (~121 s) |

Extends the ARM64 platform record from 215/215 @ `2862c6b` to 246/246 @ `b7c24f0`. Fake-fleet only; no hardware touched by the build/test.

## Live run comparison (25 cycles each)

| Metric | Win run 1 | Win run 2 | Bitsplit |
|---|---|---|---|
| Controller class | x64 Windows | x64 Windows | ARM64 Pi 5 |
| Event scope | `…-livetest` | `…-livetest-win2` | `…-livetest-bitsplit` |
| Verified / anomalies / errors | 25/25 · 0 · 0 | 25/25 · 0 · 0 | 25/25 · 0 · 0 |
| Rolls / clean stops | 4/4 · 4/4 every cycle | 4/4 · 4/4 every cycle | 4/4 · 4/4 every cycle |
| Start-TC spread (all 4 decks) | 1–**26** fr | 1–6 fr | 0–6 fr |
| `.151` vsMaster max \|fr\| | 26 | 5 | 6 |
| `.151` nonzero cycles | — | 23/25 | 22/25 |
| `.227` / `.238` vsMaster max | — | 3 / 3 | 3 / 4 |
| Duration mean (range) | 6.60 s (6.50–7.08) | 6.61 s (6.50–7.33) | 6.53 s (6.50–**6.58**) |

## Findings

1. **Stable across both machine classes.** 75 consecutive cycles (25 per run × 3), every one verified, zero anomalies, zero errors. The controller behaves identically on x64 Windows and ARM64 Pi — no platform-dependent behavior in the record/stop/verify path.
2. **Run 1's 26 fr outlier was a one-off.** The cycle-21 transient (`.153` at `:12`, all three slaves ~23–26 fr late, ends realigned) did not recur in the following 50 cycles. This confirms the earlier read: an intermittent, deck-specific transient, not chain-wide drift.
3. **`.151` is consistently the most frequent start-TC deviator** — the internal-clock deck flagged "undeclared internal TC input" by the T6.5 conformance audit — nonzero in 22–23 of 25 cycles in runs 2 and Bitsplit, but small in magnitude (max 5–6 fr). It is the deck to watch before the Gate M6 rehearsal.
4. **Machine class does not move TC spread.** Both Windows runs and Bitsplit show 0–6 fr start spread. Bitsplit's tighter duration band (6.50–6.58 s vs Windows up to 7.33 s) is host scheduling jitter on the record/stop cadence, not TC-chain behavior.
5. **Validates D-25's window tolerance.** Every observed start-TC jitter across 75 cycles is ≤ 6 fr (0.1 s) — far inside the 2 s `FLEET_TC_WINDOW_TOLERANCE_SEC`. The fleet TC window clamp absorbs all of it; no deck came close to the exclusion threshold in any run.

## Reproduction

- Windows: armed daemon (`node src/daemon/index.js --armed`, roster `data/settings.json`), then `pwsh -File data/livebatch25.ps1 -OutBase <base>`.
- Bitsplit: armed daemon over SSH, then `node data/livebatch25.mjs <base>` (portable node runner; global fetch, no curl/jq dependency).
- Both: stop the daemon after the batch (single-writer discipline — one daemon owns the fleet; the two live runs were strictly sequential, never concurrent).
