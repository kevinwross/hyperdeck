# Runbook — operating a session

Ordered operational checklist. Each step links to the document that owns the
detail; nothing here is duplicated.

## 1. Preflight (before any take)

1. `GET /api/selftest` — event-store round-trip, TC math, settings masking,
   deck sessions connected. Any failure names itself; stop here.
2. `GET /api/conformance` — read-only configuration audit (R-46). A TC-input
   mismatch fails until the operator declares `tcInput` in `settings decks[]`;
   accept or fix before rolling.
3. Storage headroom — `GET /api/state` media workingset. The 600 s
   remaining-time alert warns; below 120 s the record-start guard aborts the
   gate (R-48). Swap the disk before the session, not during it.
4. Clock health — `GET /api/monitor` drift per deck; the soak margin and
   mechanism notes live in findings §19.

## 2. Session

1. SET the event/match context (prefix grammar in the UI; `record prefix` on
   the deck side).
2. REC rolls the fleet behind the pre-take gate (architecture §11 step 1–4).
   AUTO STOP budgets the take; +10s extends it.
3. Tag during the take (presets or explicit labels); the take opens with an
   automatic `Start` tag and any tagless verified take gets one synthesized
   (source `backfill`).
4. STOP settles the take: post-take verify flips it verified/degraded in the
   background. A deck that refuses to stop raises the STILL RECORDING alarm
   (R-42): retries first, then a persisted alarm + the deck-card badge. Answer
   it at the deck panel, not through the daemon.

## 3. While things go sideways

- Event tail: `GET /api/events?since=`; integrity: `GET /api/events/integrity`.
- Decisions after the fact: `GET /api/audit-log` (exportable).
- Gate "why": `GET /api/gate-probe` (dry-run, never records).
- Stale record: `GET /api/takes/:id/verify-preview` then
  `POST /api/takes/:id/re-verify` or an audited stamp override.
- Crash evidence: post-mortem dumps under `data/postmortems/` (newest 20).

## 4. Between sessions

- Export tags/playlists (JSON/CSV/M3U8) while the event store is intact.
- Restart procedure: kill the daemon job, then free port 8383 by pid — the
  Windows job kill orphans a `node` child holding the port (AGENTS.local trap).
- Disk swaps and the guarded fleet-format (`POST /api/fleet/format`, typed
  confirmation, IDLE-only, destructive) are operator actions; the daemon
  refuses them outside IDLE and without the typed confirmation.