# HyperDeck Fleet Controller — Architecture

**Version:** 0.1 (draft) · **Date:** 2026-12-08 · **Stack:** Node.js daemon + vanilla-JS UI (D-6)
**Companion to:** `hyperdeck-plan.md` (requirements R-IDs, decisions D-IDs, open register). Verified platform facts live in `docs/empirical-findings.md`; this doc is the *how*, the plan is the *what/why*.
**Pointer:** `hyperdeck-plan.md` §7 references this document as the architecture step.

---

## 0. Principles

1. **Single-writer daemon.** The daemon is the only process that talks to decks. Browser tabs are read/submit clients (D-20).
2. **Gates are first-class pipeline stages**, not afterthoughts (plan §3.9, R-40/R-41).
3. **Verify after every write**; never trust an ack (record ack ≠ rolling; REST 204 → GET to confirm).
4. **Reuse the bench-proven disciplines** from `probes/`: one persistent Ethernet socket per deck + `watchdog: period: 0`; REST `Content-Length` + fresh connections + retries; websocket subscribe-as-snapshot.
5. **Dry-run / simulate first** (R-50): every write path is gated behind a mode flag; a fake-HyperDeck server enables dev/testing without the bench.
6. **Capability profiles, not firmware branching** (R-52).
7. **Fail loud, degrade gracefully**: partial-failure policy (b) + tiered gate policy (D-1); never silently drop a deck.

---

## 1. Component overview

```
┌────────────────────────────  Browser (rack + remote)  ────────────────────────────┐
│  UI: main panel · deck strip · clip selector · settings tab · tag page            │
│        (vanilla JS; served as static assets by the daemon)                        │
└───────────────▲───────────────────────────────────────────────▲───────────────────┘
                │ HTTP API (commands, reads)                     │ WebSocket (state/event push)
┌───────────────┴───────────────────────────────────────────────┴───────────────────┐
│  DAEMON (Node.js, single-writer)                                                  │
│                                                                                   │
│  api-server ──► fleet-orchestrator ──► deck-session[]  (1 per deck)               │
│      │               │                     ├─ Ethernet socket (control/precision) │
│      │               │                     └─ REST client   (status/verify/events)│
│      │               ├─ tc-monitor  (background health/lockstep)                  │
│      │               ├─ take-manager (records, normalization, post-take verify)   │
│      │               ├─ tag-manager  (tags, scoping, export)                      │
│      │               └─ fms-adapter  (seam + mock)                                │
│      │                                                                            │
│      ├─ settings-store (config profiles, save/load)                               │
│      ├─ event-store    (persistence: takes/tags/match; startup recovery)          │
│      └─ audit-log      (action/actor/time/result/gate details)                    │
│                                                                                   │
│  tools/: fake-deck-server (simulates N decks) · simulate mode (no deck writes)    │
└───────────────────────────────────────────────────────────────────────────────────┘
```

**Module responsibilities**

| Module | Responsibility |
|---|---|
| `deck-session` | Per-deck Ethernet socket (preamble, watchdog-off, reconnect→resync) + REST client; exposes `transport info`, `configuration`, record/stop/seek/play/jog/shuttle primitives with verify-after-write. One instance per configured deck, keyed by `unique id`. |
| `fleet-orchestrator` | Fan-out of fleet commands; applies solo/auto-fleet filtering and partial-failure policy (b); sequences gates; owns the fleet-mode state machine. |
| `tc-monitor` | Background TC health sampling (1–2 s) across the fleet; rolling "last verified in lockstep"; feeds the health indicator and the R-40 freshness gate. |
| `take-manager` | Take records (name, per-deck files, start TC, duration), TC normalization (R-08), post-take verification (async), DEGRADED marking. |
| `tag-manager` | Tag creation (preset buttons), take-anchored storage (D-4), scoping by match, label edit, delete/undo/dedupe, export. |
| `settings-store` | Config profiles (roster, TC master, tag labels, pre-roll, speeds, FMS, post-roll); save/load; single authoritative editor per param (D-14). |
| `event-store` | Durable append-only store (JSONL or SQLite) of takes/tags/match/settings; written on every mutation; startup recovery/adopt (D-7/D-8). |
| `fms-adapter` | The FMS seam (D-11): interface now, mock impl for rehearsals; drives auto-start/stop + match scoping; idempotent. |
| `api-server` | HTTP commands/reads + WebSocket push; single-writer enforcement; auth/PIN (D-15); serves static UI. |
| `audit-log` | Append-only log of actions (actor, time, duration, result, gate details); exportable (R-51). |

### 1.1 Fan-out concurrency model

Fleet size is dynamic, **1–12 units (avg 4)**. Commands fan out **concurrently — one in-flight command per deck** — because the single-threaded-server constraint is **per deck, not global**: a request to deck A never blocks deck B.

- **Ethernet:** one persistent socket per deck; within a deck, commands serialize over that socket (line-oriented CR LF). Across decks the sockets are independent, so a fan-out command goes out on all sockets in parallel.
- **REST:** one client per deck; never a request storm against a single deck; across decks, parallel.
- **Event loop:** 12 concurrent async I/O operations is trivial for Node — no thread pool / workers. Concurrency ceiling = fleet size (≤12); an optional limiter is safety, not a requirement.
- **Failure isolation:** fan out with `Promise.allSettled` + per-deck timeout and classification, so one bad deck never aborts the fan-out (partial-failure policy b); the tiered gate (D-1) decides abort vs degrade.
- **Concurrent dispatch ≠ simultaneous roll:** per-deck ack→roll latency varies (0.1–5.1 s), so 12 concurrent commands do not yield 12 simultaneous rolls. The orchestrator confirms roll per deck; playback start skew is bounded by the TC chain + gates and `playrange` pre-arm (measured by E-2).
- **Fleet-level serialization:** only one state-mutating fleet operation at a time (fleet-mode state machine); *within* an operation, fan out concurrently. TC-monitor sampling and verification polling follow the same pattern (concurrent across decks, serialized within a deck).

---

## 2. Per-deck state machine

States: `OFFLINE → CONNECTING → {IDLE | RECORDING | PLAYING} → FINALIZING → IDLE`, plus `FAULT`.

| From | To | Trigger |
|---|---|---|
| OFFLINE | CONNECTING | deck discovered / socket opened |
| CONNECTING | IDLE | preamble read + state re-read OK |
| CONNECTING | FAULT | connect/preamble timeout after retries |
| IDLE | RECORDING | record command acked **and** `recording:true` observed |
| RECORDING | FINALIZING | stop commanded |
| FINALIZING | IDLE | file finalized + post-take verify scheduled |
| IDLE | PLAYING | play commanded + `status:play` observed |
| PLAYING | IDLE | stop, or end-of-playback detected (R-47) |
| any | FAULT | input loss, card error, reboot, unrecoverable socket error |
| FAULT | CONNECTING | operator retry / auto-reconnect backoff |

Orthogonal per-deck flags (not states): `solo`, `autoFleet`, `identifying`, `degraded`. A deck in `RECORDING` **refuses rejoin** (D-13/R-34 rejoin rules); `SOLO` masks it from fleet commands except fleet-stop (R-31).

---

## 3. Fleet-mode state machine

`IDLE → ARMED → RECORDING → FINALIZING → READY → PLAYING → (IDLE | next match)`; `FAULT` reachable from any.

| Mode | Meaning | Fleet controls legal |
|---|---|---|
| IDLE | no take active | REC, settings, tag-edit, monitor visible |
| ARMED | pre-take gate passed / awaiting trigger (FMS or button) | STOP (cancel), settings |
| RECORDING | take rolling | STOP, +10s (if auto-stop), tag press (live TC); shuttle/jog **disabled**; seek disabled |
| FINALIZING | stop sent, files finalizing | STOP-idempotent; tag press disabled; verify runs async |
| READY | a take/tag is loaded, not playing | PLAY, shuttle/jog (gated by D-21), seek, speed, tag press/edit |
| PLAYING | fleet playing a take | STOP, speed; shuttle/jog **disabled** (fleet); solo-deck jog allowed (R-24/D-13) |
| FAULT | gate failure / hardware fault | STOP always; REC blocked until cleared |

Transitions: IDLE→ARMED (gate pass or FMS arm); ARMED→RECORDING (trigger); RECORDING→FINALIZING (stop/auto-stop); FINALIZING→READY (verified) or →IDLE; READY→PLAYING (play); PLAYING→READY/IDLE (stop/end). Any →FAULT on gate/hardware failure; FAULT→IDLE on clear.

---

## 4. Command-legality matrix

**Fleet-level** (from §3): REC only in IDLE/ARMED; STOP always; PLAY only in READY; +10s only in RECORDING with auto-stop; shuttle/jog only in READY (not RECORDING/PLAYING); tag press in RECORDING (live) and READY/PLAYING-review; settings writes gated out of RECORDING.

**Per-deck** (D-13): on a **fleet (non-solo)** deck, Play/Stop/Rec/Search/Back/Fwd are **status readouts**; Rec is impossible. On a **solo** deck all its transport controls are live; shuttle/jog/speed live. Solo/Auto-fleet toggles and identify are live on any deck. (The merged prototype must be updated to match — plan §7 todo.)

---

## 5. Data model

| Entity | Fields (key ones) |
|---|---|
| **Deck** | `uniqueId` (key), name, ip, model, firmware, capabilityProfile, `chainable`, `isTcMaster`, solo, autoFleet, status, health, disk {free, total, remainingRecordTime}, inputFormat, config {} |
| **Take** | `id`, `takeName` = `{event}_{round}_{match}_{take}`, matchId, startedAt/endedAt, status (recording→finalizing→verified/degraded/aborted), startTc, durationFrames, `decks[]` {uniqueId, `file` = `{takeName}_{mac4}.mp4`, startTc, frameCount, format, anomaly} |
| **Tag** | `id`, `takeId`, **`offsetFrames`** (from take startTc — take-anchored, D-4), `absTc` (cached/derived), label, presetLabelId, createdAt/editedAt, source (live/review) |
| **Settings profile** | decks[], `eventId` (event-scoped persistence id, R-43 — required in armed mode; simulate generates an ephemeral one), `tcMasterDeckId`, `fileListReferenceDeckId` (defaults to master), tagLabels[6], preRollSec, speedPresets[], playbackDefaultSpeed, shuttleTickMs, autoStopDurationSec, fms {host, key, enabled, failover, postRollSec} |
| **SessionState** (not persisted) | currentTakeId, fleetMode, deck runtime states, solo flags |

**Naming (D-9):** on-deck file = `{takeName}_{mac4}.mp4` where `mac4` = last 4 hex of the deck MAC / `unique id`; **strip `_{mac4}` on readback** to recover the take name. A reused name is never overwritten — the deck renames the new file `{takeName}_{mac4}_{NNNN}`; readback matches the commanded name **and** collision renames and picks the newest (`clipUniqueId`, monotonic per deck; findings §15). `append timestamp` off fleet-wide (conformance audit). Take numbering is seeded at daemon start from the persisted `take-created` events for the current match context (highest persisted take + 1, `TakeManager.highestPersistedTakeNumber`) so a restart never reuses a take name or mis-associates persisted tags; full startup recovery (adopting in-progress takes) is M6/T6.1. Each take deck record also carries disk stamps (field round 13): `disk` = the workingset coordinate read from `/media/active` right after the roll, `foundOn` = the record target at verify time — persisted as `take-disk` events and in the verify payload, replayed at boot. A deck that fails over to another slot when the active one fills would otherwise lose track of which physical disk holds which take. Exports surface the stamps: JSON deck `disk`/`foundOn`, CSV `takeDisk` column, M3U8 `# footage on:` comment.

---

## 6. Record pipeline (gates first-class)

1. **Trigger** — main-panel REC or FMS match-start (D-3/R-25).
2. **Pre-take gate** — steady state: tc-monitor **freshness** check (< ~2 s old, all participants green) → issue in < 500 ms (R-40). Cold start / after fault / after idle: full two-sample 4 s lockstep gate. Plus input-signal + format guard. **Record-start capacity guard (R-48 / T6.4):** a participant whose record target reports under 120 s of record time aborts the gate before TC health is considered — a card that splits a take mid-roll is the disaster the guard exists for; the 600 s remaining-time alert (storage watch) warns earlier on the same field, and an unreadable storage plane never blocks. **Tiered failure (D-1):** master bad → abort (override); slave bad → proceed + `DEGRADED k/n` at creation; spread bad → abort + override.
3. **Issue** — parallel `record` with explicit `clipName = {takeName}_{mac4}` (never auto-numbering; needed for live tag binding).
4. **Roll confirmation** — poll `recording:true` per deck with timeout; classify per-deck failure; partial-failure policy (b).
5. **Take record** created immediately (status `recording`) with expected per-deck files.
6. **Start tag** — a take that rolls opens with an automatic `Start` tag on the new take (TC master's display TC at roll confirmation; `offsetFrames` backfilled when verify settles the start TC). Best effort: a tag failure surfaces as `tag-error` and never aborts a rolling take — the clip selector can always jump to a recording's beginning. A take missing a `Start` anchor gets one synthesized: a startup sweep backfills persisted verified takes and the selector load backfills lazily; the synthesized tag sits at offset 0 of the verified head (`absTc` = `startTc`) with source `backfill` — the selector row's tooltip marks it synthesized — and any existing non-deleted `Start` tag suppresses the write. A take without a verified `startTc` is skipped with a logged warning: an anchor there would be fabricated, not recorded.
7. **Stop → FINALIZING → async post-take verify**: `startTimecode` present + matching within tolerance; duration vs commanded; per-deck. Verify runs in the **background** (single-threaded deck servers; findings §10) and flips the take to `verified`/`degraded` — it never blocks the stop response or UI. Post-take can only **flag**, never un-record (D-1).
8. **Mid-take failure** (card full/removed, reboot, input loss) → mark take degraded/aborted, alarm, and run stop-failure escalation (R-42). Stop-failure escalation: a failed stop is retried at most twice; still failing, `stop-failure-alarm` emits and persists, `snapshot.stopFailure` carries the visible STILL RECORDING state (deck-card badge with attempts + last error; an alarm toast fires on the WS channel), and a clean stop clears it.

---

## 7. Playback pipeline

- **PLAY (in READY):** per non-solo deck, seek to the play in-point (Ethernet `goto: timeline` via a per-deck TC→timeline map, or a bounded `playrange`), then play with `single clip: true` / bounded playrange so **one take per PLAY** (R-47/D-2); apply the fleet speed preset. When the play continues a READY load (the UI's tag-click → PLAY flow), the in-point is the **loaded scrub position**, not the clip head: the loaded `targetTc` is converted through each deck's own clip map and clamped into the take's `[in, out]` range (D-22); a deck that cannot convert falls back to the clip head, named in the result (policy b). An explicit `takeName` that differs from the loaded take always plays that take from its head. The playrange still brackets the whole take, and `play` carries the in-point as a `timeline:` parameter so the start is deterministic (field report 2026-12-29: scrub mid-clip, press PLAY, and the fleet must start THERE).
- **Tag click (D-21):** when the fleet is **not** recording/playing, seek to `tag − preRoll` (clamped to clip bounds, D-22) and enter READY; PLAY still starts playback. During recording/playing the click does not seek. The seek target is further clamped into the **fleet TC window** (latest clip start → earliest clip end across the included decks, D-25) so every included deck lands on the same TC valid inside its own clip; decks whose start deviates from the take start by more than 2 s are excluded by name and reason (never commanded).
- **End-of-playback:** detect return to `preview`; a **solo** deck stops at the end of its current clip and does not advance (R-32); fleet decks likewise bounded to the take (D-2).
- **Speed** change mid-play is fleet-wide (R-22).

---

## 8. TC monitoring & health

`tc-monitor` samples every 1–2 s (REST `GET /transports/0/timecode` or Ethernet `transport info`) across the fleet; detects advancing + lockstep; keeps a rolling last-good timestamp and per-deck health. Feeds: the UI health light (R-45 precedence), the R-40 freshness gate, and the **TC-proximity gate** for non-chainable decks (R-53). `reference locked` is **not** used as a TC indicator (findings §11).

---

## 9. FMS adapter seam (D-11)

Interface: `onMatchStart(matchId, round)`, `onMatchStop(matchId)`. The adapter translates FMS notifications into fleet actions (auto-start recording; auto-stop re-arming the post-roll countdown) and match scoping for tags/takes. Idempotent on duplicate/out-of-sequence events. A **mock FMS** server supports rehearsals (R-50). Failover on connection loss = revert to manual (settings).

---

## 10. Persistence & recovery (D-7/D-8)

Durable append-only store (JSONL via `node:fs` initially; SQLite optional later), event-scoped, written on every mutation (takes, tags, match, settings). **Startup recovery:** reload the event store; **discover decks already recording and adopt** the in-progress recording as a take — clip-name match when a deck reports its recording clip name (real fw 9.0.2 does not: the record endpoint answers `{recording}` only, findings §20), otherwise event-log inference (exactly one in-flight take + every recording deck a participant; two or more candidates never adopt, the operator resolves via fleet STOP); bind start TC from readback; never silently start a second take. Stop-failure escalation + visible "STILL RECORDING" (R-42). One-click backup/export of the event store.

**Audit trail:** decisions that would otherwise vanish with the WS channel persist as events — `gate-verdict` (every gate run: verdict, mode, reason, bad decks, gate duration), `tag-error` (capture/backfill failures), `tag-captured` (every non-duplicate capture), `take-aborted` (zero-roll takes), `fleet-format` (maintenance formats, with the route's actor), `load-refusal` (busy or throwing tag loads) — and each record carries an explicit **actor** ('rest'/'fms' for client-submitted actions, 'daemon:<reason>' for automatic ones, never guessed). `src/daemon/audit-log.js` normalizes those events to the R-51 shape (ts, action, actor, durationMs, result, gate details) and `GET /api/audit-log?format=json|ndjson` exports them as a download: the log is written and exportable after the event. An audit append that fails is named on the fleet-event channel (`audit-error`), never swallowed, and never breaks the operation it records. **Post-mortems:** an uncaught exception or unhandled rejection logs with its stack, writes a JSON dump (state snapshot + event index + per-deck command rings) under `<dataDir>/postmortems/`, then exits nonzero — crashes leave evidence instead of silence; a failed dump never masks the crash it reports.

---

## 11. API surface

**HTTP (implemented):** `GET /api/state` · `GET /api/decks` · `GET /api/takes` · `GET /api/tags?match=&take=` (match-scoped per R-20, or filtered to one take; an unknown query param is refused by name — review 2026-12-29 finding 5) · `GET /api/audit` (bounded ring of recent requests: method, path, status, durationMs, ts — "did my click arrive and what did it cost") · `GET /api/audit-log?format=json|ndjson` (the persisted decision log normalized to the R-51 shape — ts, action, actor, durationMs, result, gate details — served as a download attachment) · `GET /api/conformance` (read-only R-46 audit: per-deck configuration vs the fleet profile, pass/fail with diffs + the mac4 deckid confirm) · `POST /api/fleet/format` (guarded R-55 maintenance format: typed confirmation, IDLE-only, two-step token protocol per deck, audited) · `GET /api/selector?match=` (the clip-selector tree — takes newest-first with CURRENT/DEGRADED/ORPHAN badges and per-take tags — built by the same shared `selector-model` the UI imports, so an external reader never diverges from the rendered screen) · `GET /api/gate-probe` (read-only pre-take gate probe: verdict, mode, reason, bad decks, per-deck master/slave/spread tiers — no take, no take-numbering advance, no deck command) · `POST /api/takes/:id/re-verify` (re-run post-take verify on a settled take: clips published after the first verify are picked up; refuses RECORDING/FINALIZING; persists a fresh verdict event) · `GET /api/takes/:id/verify-preview` (what verify would find now — per-deck clip match, frame counts, anomalies, would-be status — read-only, no mutation, no event: "is the record stale and would a repair help?" without running the repair) · `POST /api/takes/:id/stamps` (audited manual stamp override: reason required, old-vs-new persisted as `take-stamped`, replayed at startup — for records known-stale where readback cannot see the clip) · `POST /api/seek-preview` (seek dry-run: per-deck timeline landing, D-22 clamp prediction, and which decks a real seek would exclude — no goto, no play) · `GET /api/events?since=&limit=` (read-only tail of the durable event log — seq/type/ts/payload per record, `lastSeq` for the next poll; persistence-less daemon refuses) · `GET /api/events/integrity` (scan the store for corrupt lines — per-line problem + excerpt + intact-record count, no mutation: the source of truth is checkable) · `GET /api/decks/:id/clips` (live read of both clip planes — `/clips` as verify matches it and `/timelines/0` as the timeline map sees it — with per-clip map usability judged by the map's own predicate; unknown deck refuses) · `GET /api/monitor?limit=` (TC-monitor sample ring: per-pass lockstep verdict + per-deck health/tc/seconds the gate consumed, plus the current snapshot — full-vs-steady mode and spread decisions inspectable post-hoc) · `GET /api/decks/:id/session` (session diagnostics: connect/attempts counts, last error + phase, scheduled reconnects with backoff, socket uptime, storage-plane source — the reconnect record a flapping network leaves behind) · `GET /api/ws-replay?n=` (bounded ring of recent WS pushes — what the daemon actually sent; state pushes summarize with the snapshot seq, other messages ride whole — so a client that missed or mishandled an event is debuggable without a second listener) · `GET /api/selftest` (in-process sanity checks — event-store round-trip, TC parse/format round-trip, settings masking, deck connectivity — pass/fail per check with a detail line: quick post-restart confirmation without the suite) · `POST /api/decks/:id/probe` (whitelisted read-only passthrough — `transport info`, `slot info`, `configuration`, `display timecode` — through the deck's own single-writer session; anything else refuses, so bench questions answer without pausing the daemon or opening a second socket) · `GET /api/decks/:id/commands?limit=` (the deck's recent commands on both planes — command, plane, latency, ok/error, reply summary or HTTP status — "what did the deck actually answer" without bench probes) · `GET /api/fms` (adapter state) · `GET /api/settings` (masked — the FMS key never echoes, R-49) · `GET /api/settings/provenance` (per-key file-vs-default source map + file mtime `lastWrite`; masked like every response — the settings route keeps its exact shape for the UI) · `GET /` static UI (+ guarded `/shared/*.js`) · `POST /api/fleet/{record,stop,play,seek,load-tag,speed,autostop,extend}` (`play` takes `takeName` optionally — omitted, it plays the currently loaded take; with nothing loaded it refuses loudly; `load-tag` is partial — decks that cannot position are excluded by name+reason in `loaded.excluded` while the rest go READY, field round 13; with every deck failing it refuses loudly and loads nothing) · `PUT /api/settings` (validated key set; unknown keys refused; merges + saves + re-derives orchestrator state; `restartRequired` for roster/master keys) · `POST /api/tags` · `POST /api/tags/restore` (undo) · `POST /api/export` · `PATCH /api/tags/:id` · `DELETE /api/tags/:id` · `POST /api/decks/:id/{solo,autoFleet,control}` (control = D-13-gated transport: record/stop/play/jog/seek, legal only when solo) · `POST /api/fms` (arm/disarm) · `POST /api/external/record` (FMS match-start when `matchId` is given; manual record-all otherwise) · `POST /api/external/match-stop`. Snapshot carries `match` (session context), `autoStop` ({on, budgetSec, remainingSec}), `tcMasterDeckId`, and a `daemon` block (git SHA, `startedAt`, `uptimeSec`, monotonic `seq` — "is the running daemon the code I think it is?", shared by HTTP and WS assemblies); deck state carries `tcInput`/`fileFormat` (verified `configuration` readback) and `media` — the REST `/media/workingset` + `/media/active` read on the 5 s storage poller, with Ethernet `slot info` as the fallback plane when REST does not answer (field round 11: the workingset is the only view that enumerates USB/NAS devices; the active disk is keyed off `activeDisk`, never off index). **Planned (M6):** `POST /api/decks/:id/identify` (gated on fw 9.0.2 — no verified primitive).
**WebSocket push:** on connect `{type:'state', state}`; plus a periodic full-state `state` push every 500 ms (field rounds 7–8: event-only pushes left clients stale mid-play, and 500 ms matches the TC monitor's sample interval so every push carries fresh TC); then `deck-state`, `fleet-mode`, `fleet-event` (record-all, stop-all, seek, play, playback-ended, gate-abort, still-recording, rejoin, deck-added/deck-removed/deck-add-failed, tag-captured/tag-duplicate/tag-loaded, take-state, take-adopted, orphan-recording, low-space, space-ok — plus tag mutations as `fleet-event` with a `kind` field: tag-added/tag-updated/tag-deleted/tag-restored), and `tag-error`. The FMS adapter's `fms-*` events are programmatic-only for now (rehearsal observability = the visible fleet effects; WS forwarding is M6 polish). (`settings-changed`/`health` arrive with the M6 settings writer.)
**Auth (D-15):** stated bind address (loopback default; `--host` opts into exposure); optional PIN / shared secret deferred past v1 (D-24); destructive routes carry typed confirmation.

---

## 12. Node project structure

```
hyperdeck/
  src/
    daemon/
      index.js               entry; modes: armed | simulate
      deck-session.js        Ethernet + REST per deck
      fleet-orchestrator.js  fan-out, gates, solo/auto-fleet, fleet-mode + per-deck legality (D-13)
      tc-monitor.js          background health/lockstep
      take-manager.js        takes, normalization, post-take verify
      tag-manager.js         tags, scoping, export
      settings-store.js      profiles, save/load
      event-store.js         persistence + recovery
      fms-adapter.js         + fms-mock.js
      api-server.js          HTTP + WS, single-writer
      log.js                 structured JSON logging (levels + categories)
      audit-log.js
    ui/                      static, served; port of merged prototype
      index.html  app.js  styles.css
    shared/                  naming, position-map, selector-model, ui-model, tc, ws-server (minimal RFC 6455;
                             Node ships a WS client but no server — zero-dep constraint)
                             (used by daemon + UI + tests)
  test/                      node:test unit tests
  tools/fake-deck-server.js  simulates N decks (dev, scale, failure injection)
  probes/                    existing bench probes (kept; source of proven discipline)
  package.json               ESM; no build step for UI
```

---

## 13. Testing & rehearsal (R-50)

- `node:test` unit tests: TC math, naming (incl. strip), state machines, gate/tier logic, normalization.
- `fake-deck-server` for fan-out, 8–12-deck scale, and failure injection without the bench: per-deck runtime `setFaults({slowMs, refuseRecord, unconfirmedRecord})` plus boot-level `faults` (simulate `--faults` JSON / `startDaemon({faults})`); freeze/offset/drop hooks cover TC and link faults.
- `simulate` mode for UI training/demo with a mock fleet; fixture bundles (`tools/fixture.js`, `--fixture` / `startDaemon({fixture})`) replay an event log + settings + faults so field states reproduce in tests and sim instead of being re-created on hardware.
- Rehearsal checklist + the E-register (plan §6.1) gate all hardware work; E-1 (stopped-deck output) and E-6 (record-start budget) are P0 before more UI is built on assumptions.

---

## 14. Mapping to requirements & decisions

| R / D | Module(s) |
|---|---|
| R-40 / R-41 / D-1 gates | fleet-orchestrator + tc-monitor |
| R-43 / R-44 / D-4 / D-7 / D-8 persistence+tags | event-store + tag-manager |
| R-47 / D-2 / D-21 / D-22 playback | fleet-orchestrator + deck-session |
| R-08 / R-53 / D-9 naming+normalization | naming.js + take-manager + tc-monitor |
| D-13 legality | fleet-orchestrator + ui |
| D-20 single-writer | api-server |
| D-11 FMS | fms-adapter |
| R-50 sim/fake/rehearsal | tools/fake-deck-server + simulate mode |
| R-45 status model | deck-session health + tc-monitor |
| R-49 auth | api-server |
| D-5 master change / D-14 settings IA | settings-store + tag-manager |

---

## 15. Fleet roster management & maintenance (R-54 / R-55 / R-56 / E-18)

- **Discovery tool** (`tools/discover.js`): scan the configured subnet/range on Ethernet 9993, read `device info` per responder, dedupe by `unique id`; report found / unconfigured / absent decks. (Not a MAC scan — IPs are scanned; each deck reports its MAC-format `unique id`.)
- **Roster add/remove (R-54):** roster lives in `settings-store`. Add flow: discover → operator confirm → configure TC role + run conformance audit (R-46) → pass gates → participate. Remove/decommission: flag absent; reconcile any in-flight take (mark degraded/aborted).
- **Conformance audit (R-46, implemented 2026-12-21):** `GET /api/conformance` reads each deck's `configuration` and compares it against the fleet profile — file format, video input, timecode output/preference, and timecode input against the roster's declared `tcInput` intent or the role default (master internal, chain slaves external) — plus the deckid confirm: the unique id carries the deck MAC (bare 12 hex on real decks, colon-separated on the fake) and the clip-name mac4 suffix derives from it. Read-only pass/fail report with per-field expected-vs-actual diffs and notes; every write path stays behind the R-46 never-do list, and a mismatch fails until the operator declares the intent.
- **Maintenance / fleet-format (R-55, implemented 2026-12-21):** `POST /api/fleet/format` → `fleet-orchestrator.maintenanceFormat` — operator-invoked, typed confirmation (`confirm: "FORMAT"`), mode-gated to IDLE (never during a take), two-step token `format` per deck (`formatPrepare` → token → `formatConfirm`, the manual's 161/162 error pair surfaced as throws). Clip clearing is inherent to format (the disk is gone); tag lists reset with the next event context (a fresh `eventId`), never by clearing persisted tags — destructive data is not automated. Every deck's outcome persists as a `fleet-format` audit decision and broadcasts as a fleet event. Kept separate from the normal write path so the R-46 never-do list still forbids *automatic* formatting.
- **Tag delete (R-56):** UI affordance (small [x]/trash on each tag row) + `DELETE /api/tags/:id` with the R-44 undo window.
- **NTP / clock (E-18):** the BMD setup tool's NTP panel + **Set** button proves a mechanism exists — dig it out by capturing the tool's Set traffic (endpoint/protocol) or probing undocumented endpoints; confirm whether decks NTP-sync on power-up (may remove the need to force at runtime). Fallback: LAN NTP server on the controller host, keeping internal-clock decks (R-53) synced without internet.
