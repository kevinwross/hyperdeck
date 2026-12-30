// api-server — HTTP + WebSocket surface for browser clients and the only
// network face of the daemon (single-writer, D-20: clients read and submit;
// the orchestrator is the only thing that talks to decks).
//
// Surface (architecture §11):
//   GET  /api/state · /api/decks · /api/takes · /api/tags?match=
//   GET  /            static UI from src/ui (index.html default)
//   POST /api/fleet/{record,stop,play,seek,load-tag,speed}
//   POST /api/tags (capture) · /api/tags/restore (undo) · /api/export
//   PATCH /api/tags/:id (label) · DELETE /api/tags/:id (undo window)
//   POST /api/decks/:id/{solo,autoFleet} (flags) · /control (D-13: transport
//        live only when solo) · POST /api/fms (arm/disarm)
//   POST /api/external/record (FMS/manual trigger) · /api/external/match-stop
//   WS   /ws          on connect: {type:'state', state}; pushes: deck-state,
//                     fleet-mode, fleet-event (incl. tag-*, rejoin, fms-*),
//                     tag-error
// Command POSTs submit intents; the orchestrator validates and writes.
// Auth (R-49/D-15) is unimplemented — access control is deferred past v1
// (D-24 in hyperdeck-plan.md): no PIN, no Authorization handling, no Origin
// check. The bind address is the only gate — a non-loopback --host exposes
// every route, destructive ones included, to anyone who can reach the port.
// (The maintenance format's typed confirmation guards accidents, not
// callers.)
//
// Bind address is explicit (R-49): default 127.0.0.1.
import http from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachWebSocketServer } from '../shared/ws-server.js';
import { NOOP_LOGGER } from './log.js';
import { buildSelectorTree } from '../shared/selector-model.js';
import { readAuditRecords } from './audit-log.js';
import { EventStore } from './event-store.js';
import { PRESET_COUNT } from './tag-manager.js';
import { tcToFrames, formatFrames } from '../shared/tc.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/**
 * @param {{orchestrator: import('./fleet-orchestrator.js').FleetOrchestrator, uiDir: string,
 *          sharedDir?: string|null, host?: string, port?: number}} opts
 *          daemonInfo?: {version: string, startedAt: string}|null — process
 *          identity from the daemon entry (git SHA + boot time), merged into
 *          every state assembly as the `daemon` block.
 *   sharedDir: src/shared — served under /shared/ so the UI can import its
 *   sanctioned dependency (src/ui → src/shared) at runtime. .js only.
 */
/** Settings key/type validation for PUT /api/settings (M5.5). Unknown keys
 *  are refused loudly — a typo'd key must never silently do nothing. A
 *  validator returns `true` when the value is acceptable, or the error
 *  message to surface when it is not; misconfiguration stops here, before
 *  the patch is merged or persisted. */
const SETTINGS_FIELDS = {
  // decks: the armed roster — index.js boots a DeckSession per entry. The
  // constructor refuses an entry without host/ethPort/restPort only at boot
  // time; refuse it at PUT time instead, naming the entry and field, so a
  // typo never waits for the next restart to surface. uniqueId stays
  // optional (confirmed from `device info` on resync; the orchestrator keys
  // a missing one by name, then host:port). Extra fields pass through.
  decks: (v) => {
    if (!Array.isArray(v)) return 'settings.decks: expected an array of deck entries';
    for (let i = 0; i < v.length; i++) {
      const d = v[i];
      if (typeof d !== 'object' || d === null || Array.isArray(d)) {
        return `settings.decks[${i}]: expected an object (got ${JSON.stringify(d)})`;
      }
      if (typeof d.host !== 'string' || d.host === '') {
        return `settings.decks[${i}].host: expected a non-empty string (got ${JSON.stringify(d.host)})`;
      }
      for (const p of ['ethPort', 'restPort']) {
        if (!Number.isInteger(d[p]) || d[p] < 1 || d[p] > 65535) {
          return `settings.decks[${i}].${p}: expected an integer 1..65535 (got ${JSON.stringify(d[p])})`;
        }
      }
    }
    return true;
  },
  eventId: (v) => v === null || typeof v === 'string',
  tcMasterDeckId: (v) => v === null || typeof v === 'string',
  fileListReferenceDeckId: (v) => v === null || typeof v === 'string',
  // tagLabels: one label per preset slot (PRESET_COUNT) — the count is the
  // cap; a seventh label has no preset button to capture into.
  tagLabels: (v) => {
    if (!Array.isArray(v)) return 'settings.tagLabels: expected an array of strings';
    if (v.length > PRESET_COUNT) {
      return `settings.tagLabels: at most ${PRESET_COUNT} labels (one per preset slot), got ${v.length}`;
    }
    const bad = v.findIndex((l) => typeof l !== 'string');
    if (bad !== -1) return `settings.tagLabels[${bad}]: expected a string (got ${JSON.stringify(v[bad])})`;
    return true;
  },
  preRollSec: (v) => Number.isFinite(v) && v >= 0,
  speedPresets: (v) => Array.isArray(v) && v.every((n) => Number.isFinite(n)),
  playbackDefaultSpeed: (v) => Number.isFinite(v),
  shuttleTickMs: (v) => Number.isInteger(v) && v > 0,
  autoStopDurationSec: (v) => v === null || (Number.isFinite(v) && v >= 0),
  eventName: (v) => v === null || typeof v === 'string',
  roundPrefix: (v) => typeof v === 'string',
  matchNumber: (v) => Number.isInteger(v) && v >= 1,
  fms: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
};
const FMS_FIELDS = {
  enabled: (v) => typeof v === 'boolean',
  host: (v) => typeof v === 'string',
  key: (v) => typeof v === 'string',
  failover: (v) => typeof v === 'string',
  postRollSec: (v) => Number.isFinite(v) && v >= 0,
};
/** Keys whose change needs a daemon restart to take effect (roster/master). */
const RESTART_KEYS = ['decks', 'eventId', 'tcMasterDeckId', 'fileListReferenceDeckId'];

/** Bounded ring of recent HTTP requests (debugging surface): one hook on
 *  res 'finish' covers every response path (JSON, static, errors). */
const REQUEST_RING_MAX = 500;
/** Bounded ring of recent WS pushes (debugging surface): "event arrived,
 *  selector did not move" needs to know what actually went out. */
const WS_RING_MAX = 200;

function validateSettingsPatch(patch) {
  for (const [k, v] of Object.entries(patch)) {
    const check = SETTINGS_FIELDS[k];
    if (!check) throw new Error(`unknown settings key: ${k} (known keys: ${Object.keys(SETTINGS_FIELDS).join(', ')})`);
    const result = check(v);
    if (result !== true) {
      throw new Error(typeof result === 'string' ? result : `settings.${k}: invalid value ${JSON.stringify(v)}`);
    }
  }
  if (patch.fms) {
    for (const [k, v] of Object.entries(patch.fms)) {
      const check = FMS_FIELDS[k];
      if (!check) throw new Error(`unknown settings.fms key: ${k} (known keys: ${Object.keys(FMS_FIELDS).join(', ')})`);
      const result = check(v);
      if (result !== true) {
        throw new Error(typeof result === 'string' ? result : `settings.fms.${k}: invalid value ${JSON.stringify(v)}`);
      }
    }
  }
}

/** R-49: the FMS key lives only in the gitignored settings file — it is never
 *  logged or echoed. Every settings response masks it (PUT accepts it). */
function maskSettings(s) {
  const out = structuredClone(s);
  if (out.fms && typeof out.fms.key === 'string' && out.fms.key !== '') out.fms.key = '••••••••';
  return out;
}

export function createApiServer({ orchestrator, uiDir, sharedDir = null, settingsStore = null, host = '127.0.0.1', port = 0, daemonInfo = null, logger = NOOP_LOGGER }) {
  if (!orchestrator) throw new Error('createApiServer requires an orchestrator');
  if (!uiDir) throw new Error('createApiServer requires uiDir');
  const uiRoot = path.resolve(uiDir);
  const sharedRoot = path.resolve(sharedDir || path.resolve(uiDir, '..', 'shared'));
  const wsClients = new Set();
  const requestRing = [];
  const wsRing = [];
  /** Ring head for a push: state snapshots summarize (big and repetitive);
   *  every other message is small and rides whole. */
  const wsRingEntry = (msg) => {
    if (msg && msg.type === 'state' && msg.state) {
      return {
        type: 'state',
        seq: msg.state.daemon?.seq ?? null,
        fleetMode: msg.state.fleetMode ?? null,
        decks: (msg.state.decks ?? []).map((d) => ({ uniqueId: d.uniqueId, status: d.status, connected: d.connected })),
      };
    }
    return msg;
  };
  const pushWsRing = (msg) => {
    wsRing.push({ at: new Date().toISOString(), head: wsRingEntry(msg) });
    if (wsRing.length > WS_RING_MAX) wsRing.splice(0, wsRing.length - WS_RING_MAX);
  };

  // Process-level facts about THIS daemon instance, merged into every state
  // assembly (HTTP /api/state and the WS pushes share one assembler): the
  // version stamp answers "is the running daemon the code I think it is?"
  // after a restart or a stale background job, and seq grows per assembly so
  // a client can detect a push it never saw.
  const bootAt = Date.now();
  let snapshotSeq = 0;
  const stateSnapshot = () => {
    snapshotSeq += 1;
    return {
      ...orchestrator.snapshot(),
      daemon: {
        version: daemonInfo?.version ?? 'unknown',
        startedAt: daemonInfo?.startedAt ?? new Date(bootAt).toISOString(),
        uptimeSec: Math.round((Date.now() - bootAt) / 100) / 10,
        seq: snapshotSeq,
      },
    };
  };

  const sendJson = (res, status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };

  /** Read a JSON request body (trust boundary: validate shape at the route). */
  const readJsonBody = (req) => new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 64 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data.trim()) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(new Error(`invalid JSON body: ${e.message}`));
      }
    });
    req.on('error', reject);
  });

  // Command routes (M3+): clients submit intents; the orchestrator is the
  // single writer to decks (D-20). No auth gates these routes (R-49 access
  // control deferred past v1 — D-24 in hyperdeck-plan.md); the bind address
  // is the only gate.
  const fleetRoutes = {
    '/api/fleet/record': (body) => orchestrator.recordAll({ ...body, actor: 'rest' }),
    '/api/fleet/stop': (body) => orchestrator.stopAll({ ...body, actor: 'rest' }),
    '/api/fleet/play': (body) => orchestrator.playTake(body),
    '/api/fleet/seek': (body) => orchestrator.seekFleet(body),
    '/api/fleet/load-tag': (body) => {
      // Tag-click load-ready (T4.2 / D-21): the orchestrator gates on
      // not-recording/playing and clamps into the take bounds (D-22).
      if (typeof body?.tagId !== 'string' || !body.tagId) throw new Error('tagId (string) required');
      return orchestrator.loadTag(body.tagId, { actor: 'rest' });
    },
    '/api/fleet/speed': (body) => {
      if (typeof body?.speedPct !== 'number') throw new Error('speedPct (number) required');
      return orchestrator.setSpeedFleet(body.speedPct);
    },
    // Auto-stop countdown (M5.5 / D-10): toggle + extend the recording budget.
    '/api/fleet/autostop': (body) => {
      if (typeof body?.on !== 'boolean') throw new Error('on (boolean) required');
      return orchestrator.setAutoStop(body.on);
    },
    '/api/fleet/extend': (body) => {
      if (typeof body?.seconds !== 'number') throw new Error('seconds (number) required');
      return orchestrator.extendAutoStop(body.seconds);
    },
    // Preview restore (M5.5 field ops, findings §14): bring every deck back
    // to the live chain TC after a frozen stopped+positioned state.
    // Operator-explicit; never automatic at boot (review positions are
    // intentional). Restores through the daemon's own sessions — one
    // persistent socket per deck.
    '/api/fleet/preview': () => orchestrator.restorePreviewFleet({ actor: 'rest' }),
    // Guarded maintenance format (R-55): typed confirmation + IDLE-only,
    // two-step token protocol per deck. Outside R-46's never-do list because
    // it is human action, but audited like any decision — the actor rides the
    // route (R-51: explicit at the call site, never guessed).
    '/api/fleet/format': (body) => orchestrator.maintenanceFormat({ ...body, actor: 'rest' }),
    // Debugging surface (task-12): seek dry-run — predicted per-deck
    // landings, clamps, and exclusions without issuing goto/play.
    '/api/seek-preview': (body) => orchestrator.seekPreview(body),
  };

  /** Tags require persistence (eventStore+eventId); loud at the boundary. */
  const requireTagManager = () => {
    if (!orchestrator.tagManager) throw new Error('tags require persistence (eventStore+eventId)');
    return orchestrator.tagManager;
  };

  const EXPORT_FORMATS = ['json', 'csv', 'm3u8'];

  const server = http.createServer(async (req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname;
    } catch {
      res.writeHead(400);
      res.end('bad request');
      return;
    }
    const startedAt = Date.now();
    res.on('finish', () => {
      requestRing.push({
        method: req.method, path: pathname, status: res.statusCode,
        durationMs: Date.now() - startedAt, ts: new Date(startedAt).toISOString(),
      });
      if (requestRing.length > REQUEST_RING_MAX) {
        requestRing.splice(0, requestRing.length - REQUEST_RING_MAX);
      }
    });
    try {
      // Tag capture (T4.1/R-19): presetIndex or explicit label on the active
      // (or named) take. Gating lives in the orchestrator (FINALIZING refuses).
      if (req.method === 'POST' && pathname === '/api/tags') {
        requireTagManager(); // consistent refusal wording across tag routes
        const body = await readJsonBody(req);
        return sendJson(res, 200, await orchestrator.captureTag({ ...body, actor: 'rest' }));
      }
      // Undo window restore (R-44/R-56): the token comes from DELETE below.
      if (req.method === 'POST' && pathname === '/api/tags/restore') {
        const body = await readJsonBody(req);
        if (typeof body?.undoToken !== 'string' || !body.undoToken) throw new Error('undoToken (string) required');
        return sendJson(res, 200, await requireTagManager().restore(body.undoToken));
      }
      // One-click export (R-44/T4.4): tags + the take records for join context.
      if (req.method === 'POST' && pathname === '/api/export') {
        const body = await readJsonBody(req);
        if (!EXPORT_FORMATS.includes(body?.format)) {
          throw new Error(`format must be one of ${EXPORT_FORMATS.join('/')} (got ${JSON.stringify(body?.format)})`);
        }
        const takes = orchestrator.takeManager ? [...orchestrator.takeManager.takes.values()] : [];
        return sendJson(res, 200, await requireTagManager().export({
          format: body.format,
          match: body.match ?? null,
          takes,
        }));
      }
      if (req.method === 'POST' && fleetRoutes[pathname]) {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await fleetRoutes[pathname](body));
      }
      // Per-deck flags + control (T5.1/T5.2): solo/auto-fleet toggles are
      // unconditional; /control is the D-13-gated transport (legal only
      // when solo — the orchestrator refuses otherwise, loudly).
      if (req.method === 'POST' && pathname.startsWith('/api/decks/')) {
        const m = pathname.match(/^\/api\/decks\/([^/]+)\/(solo|autoFleet|control|probe)$/);
        if (m) {
          const uniqueId = decodeURIComponent(m[1]);
          const body = await readJsonBody(req);
          if (m[2] === 'solo') {
            if (typeof body?.solo !== 'boolean') throw new Error('solo (boolean) required');
            return sendJson(res, 200, orchestrator.setSolo(uniqueId, body.solo));
          }
          if (m[2] === 'autoFleet') {
            if (typeof body?.autoFleet !== 'boolean') throw new Error('autoFleet (boolean) required');
            return sendJson(res, 200, orchestrator.setAutoFleet(uniqueId, body.autoFleet));
          }
          if (m[2] === 'probe') {
            // Debugging surface (task-13): whitelisted read-only probe
            // through the deck's own session.
            if (typeof body?.command !== 'string') throw new Error('command (string) required');
            return sendJson(res, 200, await orchestrator.probeDeck(uniqueId, body.command));
          }
          const { action, ...rest } = body ?? {};
          return sendJson(res, 200, await orchestrator.deckControl(uniqueId, action, rest));
        }
      }
      // FMS seam (T5.3 / D-11): arm/disarm + match notifications. The real
      // FMS API is privately held; these are the v1 seam endpoints.
      if (req.method === 'POST' && pathname === '/api/fms') {
        const body = await readJsonBody(req);
        if (typeof body?.armed !== 'boolean') throw new Error('armed (boolean) required');
        if (!orchestrator.fmsAdapter) throw new Error('FMS adapter is not configured (settings.fms)');
        return sendJson(res, 200, orchestrator.fmsAdapter.setArmed(body.armed));
      }
      if (req.method === 'POST' && (pathname === '/api/external/record' || pathname === '/api/external/match-stop')) {
        const body = await readJsonBody(req);
        if (!orchestrator.fmsAdapter) throw new Error('FMS adapter is not configured (settings.fms)');
        if (pathname === '/api/external/record') {
          // With matchId: the FMS match-start path (auto-numbered take).
          // Without: the manual record-all trigger (body = recordAll opts,
          // same boundary as /api/fleet/record).
          if (body?.matchId !== undefined && body?.matchId !== null && body?.matchId !== '') {
            return sendJson(res, 200, await orchestrator.fmsAdapter.onMatchStart(body));
          }
          return sendJson(res, 200, await orchestrator.recordAll({ ...body, actor: 'fms' }));
        }
        return sendJson(res, 200, await orchestrator.fmsAdapter.onMatchStop(body));
      }
      // Settings (M5.5 MENU/SET): partial-update profile. Validated key set
      // (unknown keys refused loudly), merged over the stored profile, saved
      // atomically, then the orchestrator re-derives its settings-owned state
      // (match context, auto-stop budget, tag labels, pre-roll). The FMS key
      // is accepted but never echoed back (R-49).
      if (req.method === 'PUT' && pathname === '/api/settings') {
        if (!settingsStore) throw new Error('settings endpoint requires a settings store (daemon wiring)');
        const patch = await readJsonBody(req);
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
          throw new Error('PUT /api/settings requires a JSON object body');
        }
        validateSettingsPatch(patch);
        const current = await settingsStore.load();
        const merged = { ...current, ...patch };
        if (patch.fms) merged.fms = { ...current.fms, ...patch.fms };
        await settingsStore.save(merged);
        const applied = orchestrator.applySettings(merged);
        const restartRequired = RESTART_KEYS.filter((k) => k in patch);
        return sendJson(res, 200, { settings: maskSettings(merged), applied, restartRequired });
      }
      // Tag edit (R-20: labels editable after the fact, ≤16) + delete with
      // undo window (R-56). Both run before the 405 catch-all.
      // Debugging surface (task-5): re-run post-take verify on a settled
      // take — clips published after the first verify are picked up.
      const reverifyMatch = /^\/api\/takes\/([^/]+)\/re-verify$/.exec(pathname);
      if (reverifyMatch && req.method === 'POST') {
        if (!orchestrator.takeManager) throw new Error('takes require persistence (eventStore+eventId)');
        return sendJson(res, 200, await orchestrator.takeManager.reVerify(decodeURIComponent(reverifyMatch[1])));
      }
      // Debugging surface (task-14): what verify would find now, read-only —
      // the sibling of re-verify above, without running the repair.
      const verifyPreviewMatch = /^\/api\/takes\/([^/]+)\/verify-preview$/.exec(pathname);
      if (verifyPreviewMatch && req.method === 'GET') {
        if (!orchestrator.takeManager) throw new Error('takes require persistence (eventStore+eventId)');
        return sendJson(res, 200, await orchestrator.takeManager.verifyPreview(decodeURIComponent(verifyPreviewMatch[1])));
      }
      // Debugging surface (task-15): audited manual stamp override — reason
      // required, old-vs-new persisted, replayed at startup.
      const stampsMatch = /^\/api\/takes\/([^/]+)\/stamps$/.exec(pathname);
      if (stampsMatch && req.method === 'POST') {
        if (!orchestrator.takeManager) throw new Error('takes require persistence (eventStore+eventId)');
        const body = await readJsonBody(req);
        return sendJson(res, 200, await orchestrator.takeManager.stampTake(decodeURIComponent(stampsMatch[1]), body));
      }
      const tagIdRoute = /^\/api\/tags\/([^/]+)$/.exec(pathname);
      if (tagIdRoute && (req.method === 'PATCH' || req.method === 'DELETE')) {
        const id = decodeURIComponent(tagIdRoute[1]);
        if (req.method === 'PATCH') {
          const body = await readJsonBody(req);
          if (typeof body?.label !== 'string') throw new Error('label (string) required');
          return sendJson(res, 200, await requireTagManager().editLabel(id, body.label));
        }
        return sendJson(res, 200, await requireTagManager().remove(id));
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: `no POST route: ${pathname}` });
        return;
      }
      if (pathname === '/api/state') return sendJson(res, 200, stateSnapshot());
      // Debugging surface: the bounded request ring — method, path, status,
      // duration, ts for every recent request, so "did my click arrive and
      // what did it cost" answers without external tracing.
      if (pathname === '/api/audit') return sendJson(res, 200, { count: requestRing.length, requests: requestRing.slice() });
      // R-46 conformance audit: read-only configuration-vs-profile report per
      // deck (pass/fail + diffs + notes). Never a write; the never-do list
      // governs every write path.
      if (pathname === '/api/conformance') {
        return sendJson(res, 200, await orchestrator.conformanceAudit());
      }
      // R-51 export: the persisted decision log normalized to the audit
      // record shape (ts, action, actor, durationMs, result, gate).
      if (pathname === '/api/audit-log') {
        if (!orchestrator.eventStore) throw new Error('audit log requires persistence (eventStore+eventId)');
        const qs = new URL(req.url, `http://${req.headers.host || 'localhost'}`).searchParams;
        const ndjson = qs.get('format') === 'ndjson';
        const records = await readAuditRecords(orchestrator.eventStore, orchestrator.eventId);
        res.setHeader('Content-Disposition', `attachment; filename="hyperdeck-audit-log.${ndjson ? 'ndjson' : 'json'}"`);
        if (ndjson) {
          res.setHeader('Content-Type', 'application/x-ndjson');
          res.end(records.map((r) => JSON.stringify(r)).join('\n') + (records.length > 0 ? '\n' : ''));
        } else {
          sendJson(res, 200, records);
        }
        return undefined;
      }
      // Debugging surface: read-only gate probe — the pre-take gate verdict
      // and per-deck tiers without issuing record (a live POST would roll
      // whenever the gate passes).
      if (pathname === '/api/gate-probe') return sendJson(res, 200, await orchestrator.recordAll({ dryRun: true }));
      if (pathname === '/api/fms') {
        // FMS state read (M5.5 Fleet Control card): arm flag + rolling take.
        if (!orchestrator.fmsAdapter) throw new Error('FMS adapter is not configured (settings.fms)');
        return sendJson(res, 200, orchestrator.fmsAdapter.snapshot());
      }
      if (pathname === '/api/settings') {
        if (!settingsStore) throw new Error('settings endpoint requires a settings store (daemon wiring)');
        return sendJson(res, 200, maskSettings(await settingsStore.load()));
      }
      // Debugging surface (task-10): settings provenance — per-key file vs
      // default source and the file's last write time. The settings route
      // above keeps its exact response shape (the UI reads it as the
      // profile); provenance rides beside it, masked like every response.
      if (pathname === '/api/settings/provenance') {
        if (!settingsStore) throw new Error('settings endpoint requires a settings store (daemon wiring)');
        const prov = await settingsStore.loadProvenance();
        return sendJson(res, 200, {
          settings: maskSettings(prov.settings),
          source: prov.source,
          lastWrite: prov.lastWrite,
          fileExists: prov.fileExists,
        });
      }
      if (pathname === '/api/decks') return sendJson(res, 200, orchestrator.snapshot().decks);
      if (pathname === '/api/takes') {
        const takes = orchestrator.takeManager ? [...orchestrator.takeManager.takes.values()] : [];
        return sendJson(res, 200, takes);
      }
      if (pathname === '/api/tags') {
        const qs = new URL(req.url, `http://${req.headers.host || 'localhost'}`).searchParams;
        // Param discipline (review 2026-12-29 finding 5): an unknown query
        // param is refused by name — a caller asking for a filtered view
        // never gets the unfiltered list with no signal.
        const unknown = [...qs.keys()].filter((k) => k !== 'match' && k !== 'take');
        if (unknown.length > 0) {
          throw new Error(`unknown query param${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')} (known: match, take)`);
        }
        const match = qs.get('match');
        const take = qs.get('take');
        return sendJson(res, 200, orchestrator.tagManager
          ? orchestrator.tagManager.list({ match: match || null, takeId: take || null })
          : []);
      }
      // Debugging surface: the clip-selector tree exactly as the UI renders
      // it — same shared selector-model the UI imports, so an external
      // reader never diverges from what the screen shows. Match-scoped like
      // /api/tags (R-20).
      if (pathname === '/api/selector') {
        const qs = new URL(req.url, `http://${req.headers.host || 'localhost'}`).searchParams;
        const match = qs.get('match');
        const allTakes = orchestrator.takeManager ? [...orchestrator.takeManager.takes.values()] : [];
        const takes = match === null || match === ''
          ? allTakes
          : allTakes.filter((t) => String(t.matchId ?? '') === String(match));
        // Lazy Start-tag backfill: any take in this tree lacking a Start
        // anchor gets one (idempotent, offset 0 at the verified head), so a
        // loaded tree never shows a tagless verified take. Backfill failures
        // surface as tag-error events; a GET never fails on them.
        await orchestrator.ensureStartTags(takes).catch(() => {});
        const tags = orchestrator.tagManager ? orchestrator.tagManager.list({ match: match || null }) : [];
        return sendJson(res, 200, buildSelectorTree(takes, tags));
      }
      // Debugging surface: read-only tail of the event store — the durable
      // decision log (takes, tags, gate verdicts, audit events), watchable
      // live without opening the JSONL or holding a WS connection.
      if (pathname === '/api/events') {
        if (!orchestrator.eventStore) throw new Error('events require persistence (eventStore+eventId)');
        const qs = new URL(req.url, `http://${req.headers.host || 'localhost'}`).searchParams;
        const sinceRaw = qs.get('since');
        const limitRaw = qs.get('limit');
        const since = sinceRaw === null || sinceRaw === '' ? 0 : Number(sinceRaw);
        if (!Number.isInteger(since) || since < 0) throw new Error('since must be a non-negative integer');
        let limit = 0;
        if (limitRaw !== null && limitRaw !== '') {
          limit = Number(limitRaw);
          if (!Number.isInteger(limit) || limit < 0 || limit > 1000) throw new Error('limit must be 0..1000');
        }
        const events = await orchestrator.eventStore.readSince(orchestrator.eventId, since, limit);
        return sendJson(res, 200, {
          eventId: orchestrator.eventId,
          since,
          limit,
          count: events.length,
          lastSeq: events.length > 0 ? events[events.length - 1].seq : since,
          events,
        });
      }
      // Debugging surface (task-17): the store is the single source of truth;
      // this scans it for corrupt lines without mutating it.
      if (pathname === '/api/events/integrity') {
        if (!orchestrator.eventStore) throw new Error('events require persistence (eventStore+eventId)');
        if (!orchestrator.eventId) throw new Error('events require an event id (settings.eventId)');
        const report = await orchestrator.eventStore.integrity(orchestrator.eventId);
        return sendJson(res, 200, { ...report, ok: report.corrupt.length === 0 });
      }
      // Debugging surface: what the deck shows the daemon right now, on both
      // clip planes, with per-clip timeline-map usability.
      const clipsRoute = /^\/api\/decks\/([^/]+)\/clips$/.exec(pathname);
      if (clipsRoute && req.method === 'GET') {
        return sendJson(res, 200, await orchestrator.readClipsFor(decodeURIComponent(clipsRoute[1])));
      }
      // Debugging surface: one deck session's connect/reconnect record —
      // connect count, last error, reconnect backoffs, socket uptime.
      const sessionRoute = /^\/api\/decks\/([^/]+)\/session$/.exec(pathname);
      if (sessionRoute && req.method === 'GET') {
        return sendJson(res, 200, orchestrator.sessionDiagnostics(decodeURIComponent(sessionRoute[1])));
      }
      // Debugging surface (task-16): the deck's recent commands on both
      // planes — what the deck actually answered, with latency.
      const commandsRoute = /^\/api\/decks\/([^/]+)\/commands$/.exec(pathname);
      if (commandsRoute && req.method === 'GET') {
        const qs = new URL(req.url, `http://${req.headers.host || 'localhost'}`).searchParams;
        const limitRaw = qs.get('limit');
        let limit = 0;
        if (limitRaw !== null && limitRaw !== '') {
          limit = Number(limitRaw);
          if (!Number.isInteger(limit) || limit < 0 || limit > 100) throw new Error('limit must be 0..100');
        }
        return sendJson(res, 200, { commands: orchestrator.deckCommands(decodeURIComponent(commandsRoute[1]), limit) });
      }
      // Debugging surface: the TC monitor's sample ring — the lockstep
      // verdicts and per-deck health/tc readings the gate consumed, so
      // full-vs-steady mode and spread decisions are inspectable post-hoc.
      if (pathname === '/api/monitor') {
        const qs = new URL(req.url, `http://${req.headers.host || 'localhost'}`).searchParams;
        const limitRaw = qs.get('limit');
        let limit = 0;
        if (limitRaw !== null && limitRaw !== '') {
          limit = Number(limitRaw);
          if (!Number.isInteger(limit) || limit < 0 || limit > 500) throw new Error('limit must be 0..500');
        }
        const monitor = orchestrator.monitor;
        return sendJson(res, 200, {
          intervalMs: monitor.intervalMs,
          toleranceSec: monitor.toleranceSec,
          lastLockstepAt: monitor.lastLockstepAt,
          lastSpreadSec: monitor.lastSpreadSec,
          current: monitor.snapshot(),
          passes: monitor.sampleHistory(limit),
        });
      }
      // Debugging surface: recent WS pushes — what the daemon actually sent,
      // so a client that missed (or mishandled) an event is debuggable
      // without a second listener.
      if (pathname === '/api/ws-replay') {
        const qs = new URL(req.url, `http://${req.headers.host || 'localhost'}`).searchParams;
        const nRaw = qs.get('n');
        let n = 50;
        if (nRaw !== null && nRaw !== '') {
          n = Number(nRaw);
          if (!Number.isInteger(n) || n < 1 || n > 200) throw new Error('n must be 1..200');
        }
        return sendJson(res, 200, { count: wsRing.length, pushes: wsRing.slice(-n) });
      }
      // Debugging surface (task-24): in-process sanity checks — a quick
      // post-restart confirmation without running the test suite. Each check
      // reports pass/fail with a detail line; failures name their own cause.
      if (pathname === '/api/selftest') {
        const checks = [];
        const check = async (name, fn) => {
          try {
            const detail = await fn();
            checks.push({ name, ok: true, detail: detail ?? null });
          } catch (e) {
            checks.push({ name, ok: false, error: e.message });
          }
        };
        await check('event-store round-trip', async () => {
          const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-selftest-'));
          try {
            const store = new EventStore({ dir });
            const rec = await store.append('selftest', 'probe', { v: 1 });
            const back = await store.readAll('selftest');
            if (back.length !== 1 || back[0].payload.v !== 1) throw new Error('round-trip mismatch');
            if (rec.seq !== 1) throw new Error(`seq not stamped (got ${rec.seq})`);
            return `${back.length} record(s) survived append→read`;
          } finally {
            await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
          }
        });
        await check('tc parse/format round-trip', async () => {
          const tc = '01:02:03:04';
          const frames = tcToFrames(tc, 60);
          if (frames === null) throw new Error('parse returned null');
          const out = formatFrames(frames, 60);
          if (out !== tc) throw new Error(`format mismatch: ${out}`);
          return `${tc} → ${frames} fr → ${out}`;
        });
        await check('settings masking', async () => {
          const masked = maskSettings({ fms: { key: 'secret-value' } });
          if (masked.fms.key !== '••••••••') throw new Error('fms.key not masked');
          return 'fms.key masked in responses';
        });
        await check('deck sessions connected', async () => {
          const decks = orchestrator.snapshot().decks;
          const down = decks.filter((d) => !d.connected).map((d) => d.name ?? d.uniqueId);
          if (down.length > 0) throw new Error(`disconnected: ${down.join(', ')}`);
          return `${decks.length} connected`;
        });
        return sendJson(res, 200, { ok: checks.every((c) => c.ok), checks });
      }
      if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: `no route: ${pathname}` });
    } catch (e) {
      // Command failures are answers, not crashes: 400 with the reason.
      return sendJson(res, 400, { error: e.message });
    }

    // Shared UI modules (/shared/*.js): the UI's sanctioned dependency
    // (src/ui → src/shared), traversal-guarded, .js only. The segment is
    // percent-decoded before resolving, so encoded traversal is caught by
    // the containment check rather than sneaking through as a literal name.
    if (pathname.startsWith('/shared/')) {
      let rel;
      try {
        rel = decodeURIComponent(pathname.slice('/shared/'.length));
      } catch {
        res.writeHead(400);
        res.end('bad request');
        return;
      }
      const file = path.resolve(sharedRoot, rel);
      if (file === sharedRoot || !file.startsWith(sharedRoot + path.sep) || !file.endsWith('.js')) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      try {
        const data = await fs.readFile(file);
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Content-Length': data.length });
        res.end(req.method === 'HEAD' ? undefined : data);
      } catch {
        sendJson(res, 404, { error: `not found: ${pathname}` });
      }
      return;
    }

    // Static UI. Path traversal guard: resolved path must stay inside uiRoot.
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const file = path.resolve(uiRoot, rel);
    if (file !== uiRoot && !file.startsWith(uiRoot + path.sep)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    try {
      const data = await fs.readFile(file);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Content-Length': data.length,
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'EISDIR') {
        sendJson(res, 404, { error: `not found: ${pathname}` });
      } else {
        sendJson(res, 500, { error: e.message });
      }
    }
  });

  attachWebSocketServer(server, '/ws', {
    onConnection: (conn) => {
      wsClients.add(conn);
      const msg = { type: 'state', state: stateSnapshot() };
      pushWsRing(msg);
      conn.send(msg);
      conn.on('close', () => wsClients.delete(conn));
      conn.on('message', () => { /* M1: push channel only */ });
    },
  });

  const broadcast = (msg) => {
    pushWsRing(msg);
    logger.debug('ws', String(msg.type ?? 'message'));
    for (const client of wsClients) client.send(msg);
  };
  const onDeckState = (deck) => broadcast({ type: 'deck-state', deck });
  const onFleetMode = ({ fleetMode }) => broadcast({ type: 'fleet-mode', fleetMode });
  const onFleetEvent = (evt) => broadcast({ type: 'fleet-event', ...evt });
  // Tag-persistence failures must be visible, never silent (fail loudly).
  const onTagError = (e) => broadcast({ type: 'tag-error', error: e?.error ?? String(e), takeName: e?.takeName ?? null });
  orchestrator.on('deck-state', onDeckState);
  orchestrator.on('fleet-mode', onFleetMode);
  orchestrator.on('fleet-event', onFleetEvent);
  orchestrator.on('tag-error', onTagError);

  // Periodic full-state push (field round 7, 2026-12-09): event-driven pushes
  // alone leave clients stale between deck events — a bounded play emits
  // almost no deck-state, so health lights and TC readouts froze mid-play at
  // the last transition snapshot (Kevin's yellow-during-play, twice). 500 ms
  // so the TC clocks read smoothly (field round 8; the monitor samples at
  // 500 ms too, so every push carries fresh TC); event pushes stay for
  // instant changes.
  const stateTimer = setInterval(() => {
    broadcast({ type: 'state', state: stateSnapshot() });
  }, 500);

  const listen = () => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({ host: addr.address, port: addr.port });
    });
  });

  const close = () => new Promise((resolve) => {
    clearInterval(stateTimer);
    orchestrator.off('deck-state', onDeckState);
    orchestrator.off('fleet-mode', onFleetMode);
    orchestrator.off('fleet-event', onFleetEvent);
    orchestrator.off('tag-error', onTagError);
    for (const client of wsClients) client.close();
    wsClients.clear();
    server.close(() => resolve());
    server.closeAllConnections?.();
  });

  return { server, listen, close };
}
