# Debugging tools — self-use manual

The daemon's debugging surface, built task-by-task across the 24-item
improvement list. Each section says what the tool **answers**, so a bench
session, a cua session, or a post-mortem starts from the right route instead
of a guess. Examples assume the daemon on `http://127.0.0.1:8383`; swap the
base for `--host`/`--api-port` overrides.

Doc-current-state rule: this file describes shipped tools only. When a route
changes, change here in the same commit.

## 0. First contact (after a restart or a suspicious silence)

| Tool | Answers |
|---|---|
| `GET /api/selftest` | Is the daemon itself sound? Four in-process checks (event-store round-trip, TC parse/format, settings masking, deck connectivity), pass/fail + detail per check. |
| `GET /api/state` → `daemon` block | Is the running daemon the code I think it is? git SHA, `startedAt`, `uptimeSec`, monotonic `seq` (a client can detect a push it never saw). |
| `GET /api/audit` | Did my click/request arrive, and what did it cost? Bounded ring of recent requests: method, path, status, `durationMs`, ts. |

```sh
curl -s localhost:8383/api/selftest | jq '.ok, .checks[].name'
curl -s localhost:8383/api/state | jq '.daemon'
curl -s 'localhost:8383/api/audit' | jq '.requests[-5:]'
```

## 1. Decisions and history (what the daemon decided, and why)

Persisted decision events survive restarts and replay at boot: `gate-verdict`
(every gate run: verdict, mode, reason, bad decks), `tag-error`,
`load-refusal`, `still-recording`, `playback-ended`, `preview-restored`,
`take-stamped` (manual stamp overrides, with old-vs-new and a required reason).

| Tool | Answers |
|---|---|
| `GET /api/events?since=N&limit=M` | What happened, in order? Read-only tail of the durable log; `lastSeq` is ready for the next poll. |
| `GET /api/events/integrity` | Is the source of truth intact? Per-line problem + excerpt + intact-record count; mutates nothing. |
| `GET /api/audit` | (also §0) the request-level view of the same session. |

```sh
curl -s 'localhost:8383/api/events?since=0&limit=50' | jq '.events[] | {seq, type}'
curl -s localhost:8383/api/events/integrity | jq '{ok, records, corrupt}'
# why did the last REC refuse?
curl -s 'localhost:8383/api/events?since=0' | jq '[.events[] | select(.type=="gate-verdict")] | last'
```

## 2. Fleet state and health (what the decks are doing)

| Tool | Answers |
|---|---|
| `GET /api/monitor?limit=N` | What did the gate consume? Per-pass lockstep verdicts + per-deck `{health, tc, seconds}` ring, plus `driftPpm` (deck TC vs daemon wall over ≥3 s) and `lastSampleAgeMs` per deck. |
| `GET /api/decks/:id/session` | How many times has this socket fallen? Connect/attempts counts, last error + phase, scheduled reconnects with backoff, socket uptime, plane source. |
| `GET /api/decks/:id/commands?limit=N` | What did the deck actually answer? Bounded ring of recent commands on both planes with latency, ok/error, reply summary or HTTP status. |
| `POST /api/decks/:id/probe` `{command}` | A read-only question about the deck right now — whitelisted: `transport info`, `slot info`, `configuration`, `display timecode`. Anything else refuses; runs through the daemon's single-writer socket (no pausing the daemon, no second socket). |
| `GET /api/decks/:id/clips` | What clips does deck X see, on both planes (`/clips` as verify matches it, `/timelines/0` as the map sees it), with per-clip map usability and `mapBuildable`. |
| WS `low-space` / `space-ok` | Edge-triggered capacity alerts (T6.4/R-48): remaining record time under 600 s per deck+disk fires `low-space` with the number; clearing fires `space-ok`. The fill gauges show how full a disk is; this is how long it can still record — the disk-swap number. |

```sh
curl -s localhost:8383/api/monitor | jq '.current.decks[] | {uniqueId, health, driftPpm, lastSampleAgeMs}'
curl -s localhost:8383/api/decks/7c2e0d19cc1b/session | jq '{connectCount, lastError, lastReconnectSec}'
curl -s -X POST localhost:8383/api/decks/7c2e0d19cc1b/probe \
  -H 'content-type: application/json' -d '{"command":"slot info"}'
```

## 3. Takes, tags, and the selector (what the screen shows and what the record says)

| Tool | Answers |
|---|---|
| `GET /api/selector?match=M` | What does the clip selector render? The tree built by the same shared `selector-model` the UI imports — takes newest-first with CURRENT/DEGRADED/ORPHAN badges and per-take tags. |
| `GET /api/takes`, `GET /api/tags?match=M` | The raw records behind the tree. |
| `GET /api/takes/:id/verify-preview` | Is this record stale, and would re-verify help? What verify would find now (clip match, frame counts, anomalies, would-be status) — read-only, no mutation, no event. |
| `POST /api/takes/:id/re-verify` | Repair a settled take whose clip published after verify ran. Refuses RECORDING/FINALIZING; persists a fresh verdict event. |
| `POST /api/takes/:id/stamps` `{decks, reason}` | Override disk/file stamps by hand when readback cannot see the clip. Reason required; old-vs-new persisted as `take-stamped`; replayed at startup. |

```sh
curl -s 'localhost:8383/api/selector?match=1' | jq '.[] | {take: .take.takeName, badge, tags: [.tags[].label]}'
curl -s localhost:8383/api/takes/tryout-20261209_Qualification_1_14/verify-preview | jq '{status, wouldBeStatus, anomalies}'
```

## 4. Actions without consequences (dry-runs)

| Tool | Answers |
|---|---|
| `GET /api/gate-probe` | Would REC roll, and which deck is bad? The pre-take gate verdict + tiers (master/slave/spread) with no take, no numbering advance, no deck command. |
| `POST /api/seek-preview` `{tc, deckIds?}` | Where would a seek land? Per-deck timeline frame, D-22 clamp prediction, and which decks a real seek would exclude — no goto, no play. |
| `POST /api/fleet/preview` | Bring every deck back to live chain TC (findings §14 frozen-position-TC trap); operator-explicit, result persisted + broadcast. |

```sh
curl -s localhost:8383/api/gate-probe | jq '{verdict: .gate.verdict, reason: .gate.reason, tiers}'
curl -s -X POST localhost:8383/api/seek-preview -H 'content-type: application/json' \
  -d '{"tc":"07:46:04:04"}' | jq '{decks: [.decks[] | {name, timeline, clamped}], excluded}'
```

## 5. UI-side truth (when the screen and the daemon disagree)

| Tool | Answers |
|---|---|
| `GET /api/ws-replay?n=N` | What did the daemon actually push? Bounded ring of recent WS pushes (state pushes summarize with the snapshot seq; others ride whole) — for "event arrived, selector didn't move". |
| `GET /api/selector?match=M` | (also §3) the rendered truth to compare against what the client received. |

## 6. Logs and crashes

- **Structured logs:** `--log-level error|warn|info|debug` (default info). One JSON record per line on stdout: `ts, level, category, message` + fields; Error fields carry stacks. Categories: `boot, gate, seek, verify, tag, ws, error`. The human boot banner stays.
- **Post-mortems:** an uncaught exception or unhandled rejection logs with its stack, writes a JSON dump (state snapshot + last 200 event records + per-deck command rings) to `<dataDir>/postmortems/`, then exits nonzero. A failed dump never masks the crash. Dumps are capped at the newest 20 (older auto-delete after each write). The event log is **never auto-rotated** — startup recovery replays it (D-8); archive old `<eventId>.jsonl` files offline when they grow large.

```sh
node src/daemon/index.js --armed --log-level debug 2>&1 | Select-String '"category":"gate"'
ls data/postmortems   # after a crash: the dump has the state at the moment of death
```

## 7. Reproducing field states (tests and sim, not hardware)

- **Fixtures:** `dumpFixture({eventStore, eventId, settings, faults, file})` bundles the event log + masked settings + optional faults; `startDaemon({fixture})` / `--fixture <file>` replays them: session B boots into exactly session A's state (takes, tags, seeding). Armed mode refuses fixtures loudly.
- **Fault injection:** fake decks take `{slowMs, refuseRecord, unconfirmedRecord}` — per-deck via `deck.setFaults({...})` at runtime, or boot-level via `--faults '{"refuseRecord":true}'` / `startDaemon({faults})`. Policy-(b) partial failure and gate timeouts rehearse without the bench.

```sh
node src/daemon/index.js --simulate --decks 3 --faults '{"refuseRecord":true}'
```

## 8. Which tool when

- **After a restart:** `/api/selftest`, then `/api/state.daemon`, then `/api/audit` for the first requests.
- **A take looks wrong:** `/api/takes/:id/verify-preview` → decide → `re-verify` or `stamps`.
- **A REC refused:** `/api/gate-probe` + `/api/events` `gate-verdict` + `/api/monitor` (drift, freshness) + `/api/decks/:id/commands`.
- **A deck misbehaves:** `/api/decks/:id/session` (socket history), `/commands` (what it answered), `/probe` (live read-only question), `/clips` (what it sees).
- **The screen lies:** `/api/selector` (rendered truth) vs `/api/ws-replay` (what was pushed) vs `/api/audit` (what arrived).
- **A seek/load misbehaves:** `/api/seek-preview` before committing; `/api/decks/:id/clips` for map usability.
- **It crashed:** `data/postmortems/` + the structured log line with the stack.
- **Rehearsing a failure:** fixtures + fault injection in simulate.