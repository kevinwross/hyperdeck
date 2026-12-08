# AGENTS.local.md

Loaded immediately after `AGENTS.md`, and never overwritten by `DevTemplate` sync. This file is the repository's own layer: everything that is true of *this* project and not of every project.

**Keep this file current.** When a condition named here changes, update it in the same change. A stale instruction is worse than a missing one: it is believed.

## Plan

**Status.** approved (direction); implementation scaffolding not yet started.

**Authoritative for.** `hyperdeck-plan.md` (requirements R-IDs, decision register D-IDs, experiment register E-IDs) and `hyperdeck-architecture.md` (module layout, state machines, data model, pipelines). Read plan §3 + §6 and architecture §1–§7 before implementing; the rest is background.

**Standing constraints.** Single-writer daemon; gates are first-class pipeline stages; verify after every write; reuse the bench-proven probe disciplines (persistent Ethernet socket + watchdog-off per deck; REST Content-Length + retries); dry-run/simulate before armed; capability profiles, not firmware branching; partial-failure policy (b) + tiered gate failure (D-1).

## Definition of done

- [ ] Tests pass: `node --test test/` (once tests exist; none yet)
- [ ] Lint/type checks: none configured yet (add when tooling lands)
- [ ] Documentation updated for any change to behavior, configuration, or public interface (plan / architecture / findings in the same change)
- [ ] Bench-touching probes run read-only-clean (e.g. `node probes/tc-compare.js`)
- [ ] Cross-platform: path API, case-exact ESM imports, LF endings; no native dep without per-target confirmation
- [ ] No secrets, debug output, or unrelated edits in the diff

## Platform targets

| Target | Architecture | Verified by | Notes (yours — preserved on update) |
|---|---|---|---|
| Windows | x64 | this dev machine (2026-12-08) | Dev machine is Windows x64; long paths >260 chars fail unless enabled. |
| Linux | x64 | <ubuntu-latest in CI, or manual record> | Filename case is significant: ESM import specifiers must match on-disk case. |
| Linux (Raspberry Pi) | ARM64 | <manual: machine name, last verified revision> | **Confirmed host candidate (Kevin 2026-12-08).** v1 keeps zero native deps (JSONL persistence) so ARM64 runs the same code; verify Node ARM64 at deployment. |

Target-specific notes:

- **Windows:** long paths beyond 260 characters fail unless long-path support is enabled; use the path API even though Windows accepts `/`.
- **Linux:** filename case is significant; a mismatched import resolves on Windows and fails here.
- **Linux (Raspberry Pi):** confirm Node resolves for ARM64; with zero native deps there is nothing to cross-compile. No hosted runner by default — record the machine + last verified revision.

## Architecture boundaries

- `src/ui` may depend on `src/shared`; `src/daemon/*` may depend on `src/shared`; `src/shared` depends on nothing project-internal. The reverse directions are forbidden (UI never imports daemon modules; daemon never imports UI).
- `deck-session` is the only module that opens deck sockets / REST; `fleet-orchestrator` reaches decks only through it.
- `event-store` is the only writer of persistence; other modules go through it.

## Environment

**Build entry point.** None yet (pre-implementation). Probes run directly: `node probes/<script>.js`. When the daemon lands, add an npm build/start entry + a doctor and record it here.
**Doctor.** None yet (no compiled toolchain; pure JS). Runtime readiness check: `node --version`.
**Toolchain.** Node.js v26.13.1, resolved as the machine-default `node` (verified by running probes this session). No compiler required.
**Verified on** the Windows dev machine at 2026-12-08: `node probes/tc-compare.js 12 5000 60` → ran clean.
**Install (requires approval).** Node.js on any new host. No other dependencies for v1 (pure-JS JSONL persistence; zero native modules).

## Known traps

- The deck REST server is single-threaded: never request-storm one deck; retry on timeout/ECONNRESET (findings §4/§10).
- Record ack ≠ rolling (0.1–5.1 s): poll record state; never time from acks (findings §2).
- Ethernet: one persistent socket per deck + `watchdog: period: 0`; after any reconnect, re-read state (findings §4).
- DHCP drifts addresses: key decks by `unique id`, never IP or name (testbench §1).
- Linux/Pi are case-sensitive: ESM import specifiers must match on-disk case exactly.