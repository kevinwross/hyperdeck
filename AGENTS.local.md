# AGENTS.local.md

Loaded immediately after `AGENTS.md`, and never overwritten by `DevTemplate` sync. This file is the repository's own layer: everything that is true of *this* project and not of every project.

**Keep this file current.** When a condition named here changes, update it in the same change. A stale instruction is worse than a missing one: it is believed.

## Plan

**Status.** approved (direction); M1–M5 implemented and gate-passed 2026-12-08; **M5.5 (full prototype UI) implemented and gate-passed 2026-12-09** (sim 108/108 + bench read-only probe + render capture; SD telemetry live on fw 9.0.2 — `slot info` verified on all four bench decks, findings §17; identify pin gated — `identify` not in protocol); M6 tasks complete (T6.1–T6.7 closed 2026-12-21); Gate M6 pending — see `hyperdeck-impl.md` for milestone status. Debugging-surface program (24 tasks: observability, dry-runs, reproduction, selftest, manual in `docs/debugging-tools.md`) complete 2026-12-21.

**Authoritative for.** `hyperdeck-plan.md` (requirements R-IDs, decision register D-IDs, experiment register E-IDs) and `hyperdeck-architecture.md` (module layout, state machines, data model, pipelines). Read plan §3 + §6 and architecture §1–§7 before implementing; the rest is background.

**Standing constraints.** Single-writer daemon; gates are first-class pipeline stages; verify after every write; reuse the bench-proven probe disciplines (persistent Ethernet socket + watchdog-off per deck; REST Content-Length + retries); dry-run/simulate before armed; capability profiles, not firmware branching; partial-failure policy (b) + tiered gate failure (D-1).

## Definition of done

- [x] Tests pass: `npm test` (246 tests as of 2026-12-24; keep green each milestone)
- [ ] Lint/type checks: none configured yet (add when tooling lands)
- [ ] Documentation updated for any change to behavior, configuration, or public interface (plan / architecture / findings in the same change)
- [ ] Bench-touching probes run read-only-clean (e.g. `node probes/tc-compare.js`)
- [ ] Cross-platform: path API, case-exact ESM imports, LF endings; no native dep without per-target confirmation
- [ ] No secrets, debug output, or unrelated edits in the diff

## Platform targets

| Target | Architecture | Verified by | Notes (yours — preserved on update) |
|---|---|---|---|
| Windows | x64 | this dev machine — 246/246 at b7c24f0 (2026-12-24) | Dev machine is Windows x64; long paths >260 chars fail unless enabled. |
| Linux | x64 | WSL Ubuntu 26.04, Node 26.15.1 — 215/215 at 2862c6b (2026-12-22) | Filename case is significant: ESM import specifiers must match on-disk case. |
| Linux (Raspberry Pi) | ARM64 | Bitwhiz + Bitsplit (Pi 5, aarch64), Node 26.15.1 — Bitsplit 246/246 at b7c24f0 (2026-12-24); Bitwhiz last 215/215 at 2862c6b (2026-12-22) | **Confirmed host candidate (Kevin 2026-12-08).** v1 keeps zero native deps (JSONL persistence) so ARM64 runs the same code; verified on both Pis, and both carry fleet access for live-daemon checks. |

Target-specific notes:

- **Windows:** long paths beyond 260 characters fail unless long-path support is enabled; use the path API even though Windows accepts `/`.
- **Linux:** filename case is significant; a mismatched import resolves on Windows and fails here.
- **Linux (Raspberry Pi):** confirm Node resolves for ARM64; with zero native deps there is nothing to cross-compile. Node resolves system-wide (`/usr/local/bin/node`, v26.15.1 on Bitwhiz/Bitsplit) — plain non-interactive SSH works without sourcing nvm; verify with a bare `ssh host 'node --version'` before trusting a Pi run. No hosted runner by default — record the machine + last verified revision.

## Architecture boundaries

- `src/ui` may depend on `src/shared`; `src/daemon/*` may depend on `src/shared`; `src/shared` depends on nothing project-internal. The reverse directions are forbidden (UI never imports daemon modules; daemon never imports UI).
- `deck-session` is the only module that opens deck sockets / REST; `fleet-orchestrator` reaches decks only through it.
- `event-store` is the only writer of persistence; other modules go through it.

## Environment

**Build entry point.** `npm test` (= `node --test test/*.test.js`; the glob is shell-expanded on Linux and runner-globbed on Windows — a bare directory argument does NOT expand on Linux Node 22) for checks; `npm run simulate` (= `node src/daemon/index.js --simulate`) boots the daemon with the in-process fake fleet. Probes still run directly: `node probes/<script>.js`. No compile step (pure JS).
**Doctor.** `node --version` (no compiled toolchain; pure JS). Runtime readiness check.
**Toolchain.** Node.js v26.13.1, resolved as the machine-default `node` (verified by running probes this session). No compiler required.
**Verified on** the Windows dev machine at 2026-12-08: `node probes/tc-compare.js 12 5000 60` → ran clean.
**Install (requires approval).** Node.js on any new host. No other dependencies for v1 (pure-JS JSONL persistence; zero native modules).

## Known traps

- The deck REST server is single-threaded: never request-storm one deck; retry on timeout/ECONNRESET (findings §4/§10).
- Record ack ≠ rolling (0.1–5.1 s): poll record state; never time from acks (findings §2).
- Ethernet: one persistent socket per deck + `watchdog: period: 0`; after any reconnect, re-read state (findings §4).
- DHCP drifts addresses: key decks by `unique id`, never IP or name (testbench §1).
- After positioning, `display` TC is position/content-relative and frozen while stopped — the TC gate is only provable in preview; `preview: enable: true` restores chain-TC display, position preserved (findings §14).
- Ethernet `transport info` carries two TC fields: `display timecode` is the live chain TC (preview/idle); the bare `timecode` goes stale/position-related when idle (bench 2026-12-09: frozen ~10 h behind). Read chain TC from `display timecode` / REST `display`, never the bare field.
- `/timelines/0` publishes a new clip before assigning `timelineIn`, and timeline order is not chronological — wait for a finite `timelineIn`; never assume take position from table order (findings §14).
- A reused clip name is never overwritten: the deck renames the new file `{name}_{NNNN}` and `/clips` lists are unsorted — match commanded name + renames and pick newest by `clipUniqueId` (monotonic); first-match anchors takes to stale clips (findings §15).
- A `record` issued seconds after a take stop can be refused (HTTP 400) or left unconfirmed while the deck finalizes the previous file — flag per policy (b), never assume the roll (findings §15, E-19).
- After a take — or after a **natural playback end** — the decks sit stopped + positioned and their `display` TC FREEZES at the position TC (findings §14/§17) — `stopAll` and the playback-end watcher preview-restore (`preview: enable: true`) so readouts return to the live chain TC; a restore can take ~6 s on the internal-clock deck (.151). Never judge a frozen readout a UI bug without checking `transport info` status first.
- fw 9.0.2 `transport info` `status` reads `IDLE` during recording AND bounded play — roll/play state comes from the `recording` flag and fleet mode, never from `status` (field round 4 trace, 2026-12-09; the UI's card mode keys off both).
- Windows: killing the daemon's background job leaves its `node` child orphaned and holding port 8383 (EADDRINUSE on relaunch) — free the port by pid (`Get-NetTCPConnection -LocalPort 8383`) before restarting (hit twice, 2026-12-09).
- Linux/Pi are case-sensitive: ESM import specifiers must match on-disk case exactly.
- cua UI runs: operate on display 1 only (1920×1140 at 0,0); Chrome session restore can drop the window on display 2 (different scale) and silently invalidate every coordinate — verify `bounds.x === 0` and correct via Normal → Move(0,0) → Maximized. Chromium exposes no web-content a11y tree: page interaction is coordinate clicks on a measured grid (REC 102,535 · STOP 225,435 · PLAY 102,435); toasts are the feedback channel. Full procedure and current selector behavior: `docs/cua-testing.md`.