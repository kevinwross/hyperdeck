// Daemon entry. Modes (R-50): `--simulate` (fake fleet in-process, no deck
// writes possible) or `--armed` (real roster from settings). Default mode is
// simulate: an accidental bare `npm start` must never touch hardware.
//
// Usage: node src/daemon/index.js [--simulate|--armed] [--api-port N]
//        [--decks N] [--data-dir DIR] [--host ADDR]
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promises as fs } from 'node:fs';
import { execSync } from 'node:child_process';
import os from 'node:os';
import { startFakeFleet } from '../../tools/fake-deck-server.js';
import { readFixture } from '../../tools/fixture.js';
import { createLogger, LEVELS } from './log.js';
import { FleetOrchestrator } from './fleet-orchestrator.js';
import { FmsAdapter } from './fms-adapter.js';
import { createApiServer } from './api-server.js';
import { SettingsStore, DEFAULT_SETTINGS } from './settings-store.js';
import { EventStore } from './event-store.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const UI_DIR = path.join(REPO_ROOT, 'src', 'ui');

/** Short git SHA of the running checkout. "unknown" when git is absent or the
 * tree is not a repo (Pi deployments ship no git) — a hint, never a gate. */
function readGitSha() {
  try {
    const sha = execSync('git rev-parse --short HEAD', {
      cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    }).toString().trim();
    return sha || 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Post-mortem cap (housekeeping): dumps are timestamped, so names sort
 *  chronologically; keep the newest `keep` and delete the rest. The event
 *  log is NEVER auto-rotated — startup recovery replays it (D-8); archive
 *  old <eventId>.jsonl files offline when they grow large. */
export const POSTMORTEM_KEEP = 20;
export async function prunePostMortems(dir, keep = POSTMORTEM_KEEP) {
  try {
    const names = (await fs.readdir(dir)).filter((f) => f.endsWith('.json')).sort();
    const excess = names.slice(0, Math.max(0, names.length - keep));
    for (const f of excess) await fs.rm(path.join(dir, f), { force: true });
    return excess.length;
  } catch {
    return 0; // a missing or unreadable dir is not a crash path
  }
}

/**
 * Boot the daemon (used by the CLI below and by the simulate-boot test).
 * @param {{mode?: 'simulate'|'armed', apiPort?: number, host?: string,
 *          decks?: number, dataDir?: string, settings?: object,
 *          faults?: object|null}} opts
 *   faults (simulate only, task-18): fake-deck fault injection
 *   {slowMs, refuseRecord, unconfirmedRecord} applied to every fake deck at
 *   boot — policy (b) and gate paths rehearse without hardware.
 *   fixture (simulate only, task-19): path to a fixture bundle (tools/
 *   fixture.js) — its events replay into the ephemeral store, its settings
 *   seed the profile, its faults seed the fake fleet: field states reproduce
 *   in tests and sim instead of being re-created on the bench.
 *   logLevel (task-20): 'error'|'warn'|'info'|'debug' (default info); logger:
 *   an injected logger (tests) — otherwise one is created from logLevel.
 * @returns {Promise<{api: object, orchestrator: FleetOrchestrator,
 *   fakeFleet: object|null, settingsStore: SettingsStore, eventStore: EventStore,
 *   stop: () => Promise<void>}>}
 */
export async function startDaemon(opts = {}) {
  const mode = opts.mode === 'armed' ? 'armed' : 'simulate';
  if (opts.logLevel !== undefined && !Object.hasOwn(LEVELS, opts.logLevel)) {
    throw new Error(`unknown log level "${opts.logLevel}" (known: ${Object.keys(LEVELS).join(', ')})`);
  }
  const log = opts.logger ?? createLogger({ level: opts.logLevel ?? 'info' });
  if (opts.fixture && mode !== 'simulate') {
    throw new Error('fixtures load in simulate mode only (armed reads the live settings and event store)');
  }
  const fixture = opts.fixture ? await readFixture(opts.fixture) : null;
  const host = opts.host || '127.0.0.1';
  const apiPort = opts.apiPort ?? 8383;
  const dataDir = opts.dataDir || path.join(REPO_ROOT, 'data');
  const settingsStore = new SettingsStore({ file: path.join(dataDir, 'settings.json') });
  // Settings: armed reads the authoritative file; simulate uses the passed
  // settings or the defaults (simulate must not pollute real configuration).
  const settings = fixture
    ? { ...structuredClone(DEFAULT_SETTINGS), ...fixture.settings }
    : (opts.settings || (mode === 'armed' ? await settingsStore.load() : structuredClone(DEFAULT_SETTINGS)));

  let fakeFleet = null;
  let roster;
  if (mode === 'simulate') {
    // Ephemeral roster pointing at in-process fake decks; the settings file
    // is not touched (simulate must not pollute real configuration).
    const deckCount = opts.decks ?? 4;
    fakeFleet = await startFakeFleet({ decks: deckCount, host: '127.0.0.1', faults: fixture?.faults ?? opts.faults ?? null });
    roster = fakeFleet.decks.map((d) => ({
      uniqueId: d.uniqueId,
      name: d.name,
      host: '127.0.0.1',
      ethPort: d.ethPort,
      restPort: d.restPort,
    }));
  } else {
    roster = settings.decks;
    if (!Array.isArray(roster) || roster.length === 0) {
      await fakeFleet?.stop();
      throw new Error(
        'armed mode requires a non-empty roster in settings (data/settings.json → decks[]); ' +
        'list candidates with `node tools/discover.js`, then add them to decks[] ' +
        '(runtime add/remove exists via the API but is not persisted across restarts). ' +
        'Use --simulate for now.'
      );
    }
    if (!settings.eventId) {
      await fakeFleet?.stop();
      throw new Error(
        'armed mode requires settings.eventId (event-scoped persistence, R-43) — ' +
        'set it in data/settings.json (e.g. "state-final-2027").'
      );
    }
  }

  // Event store: simulate keeps it ephemeral (temp dir, removed on stop) so a
  // dry run never writes data/; armed persists under the data dir (R-43).
  let simulateTmpRoot = null;
  let eventDir;
  let eventId = fixture ? fixture.eventId : settings.eventId;
  if (mode === 'simulate') {
    simulateTmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-sim-'));
    eventDir = path.join(simulateTmpRoot, 'events');
    eventId = eventId || `sim_${Date.now()}`;
  } else {
    eventDir = path.join(dataDir, 'events');
  }
  const eventStore = new EventStore({ dir: eventDir, logger: log });
  // Fixture replay (task-19): the bundle's events re-enter the ephemeral
  // store in order (append re-stamps seq 1..N), so startup recovery sees the
  // field state exactly as dumped.
  if (fixture) {
    for (const e of fixture.events) await eventStore.append(eventId, e.type, e.payload);
  }

  const orchestrator = new FleetOrchestrator({
    roster, mode, eventStore, eventId, settings,
    logger: log,
    tcMasterDeckId: settings.tcMasterDeckId ?? null,
    // TC freshness root: the monitor's sample cadence is what every pushed
    // readout carries, so 500 ms pushes need 500 ms samples behind them
    // (Kevin field round 8: clocks stepped unevenly at 1 Hz push / 1.5 s
    // sample). Revert knob: this one option.
    monitorIntervalMs: 500,
  });
  // Restore durable takes and tags at startup by replaying the event log
  // (field round 4, 2026-12-09 — a restart once lost every verified take
  // while tags survived as orphans). Takes load first so tags anchor to
  // real takes; a take whose verify never persisted stays unverified.
  const persistedEvents = await eventStore.readAll(eventId);
  if (orchestrator.takeManager) {
    orchestrator.takeManager.loadFromEvents(persistedEvents);
  }
  if (orchestrator.tagManager) {
    orchestrator.tagManager.loadFromEvents(persistedEvents);
  }
  // FMS seam (T5.3 / D-11): v1 = interface + mock. The adapter is always
  // present but DISARMED (settings.fms.enabled gates a future real client;
  // failover = revert to manual). postRollSec drives the match-stop re-arm.
  // Event component: eventName (SET/MENU) → eventId → 'fms' fallback; take
  // names stay {event}_{round}_{match}_{take}, D-9.
  const fmsAdapter = new FmsAdapter({
    orchestrator,
    event: settings.eventName || settings.eventId || 'fms',
    postRollSec: settings.fms?.postRollSec ?? 0,
  });
  orchestrator.fmsAdapter = fmsAdapter;
  const api = createApiServer({
    orchestrator, uiDir: UI_DIR, settingsStore, host, port: apiPort,
    daemonInfo: { version: readGitSha(), startedAt: new Date().toISOString() },
    logger: log,
  });
  const addr = await api.listen();
  const connectResults = await orchestrator.start();

  // Structured decision log (task-20): fleet events map to categories so a
  // reader can filter gate/verify/tag traffic without grep archaeology.
  const EVENT_CATEGORY = {
    'gate-abort': 'gate', 'record-all': 'gate',
    'seek': 'seek',
    'take-state': 'verify', 'playback-ended': 'verify', 'still-recording': 'verify',
    'tag-captured': 'tag', 'tag-duplicate': 'tag', 'tag-loaded': 'tag',
    'audit-error': 'error', 'monitor-error': 'error',
  };
  const onFleetEvent = (e) => {
    const category = EVENT_CATEGORY[e.type] ?? 'gate';
    log.info(category, e.type, e);
  };
  const onMonitorError = (e) => log.error('error', `tc monitor: ${e.message}`, { error: e });
  orchestrator.on('fleet-event', onFleetEvent);
  orchestrator.on('monitor-error', onMonitorError);
  // Log, dump, then exit: the handlers record the crash with its stack and
  // write a post-mortem (state snapshot + event index + deck command rings)
  // so a crash leaves evidence instead of silence, then preserve crash
  // semantics — a daemon that swallows exceptions limps on unknown. A failed
  // diagnostic never masks the crash it reports: the dump is best effort.
  const postMortemDir = path.join(opts.dataDir || path.join(REPO_ROOT, 'data'), 'postmortems');
  const safe = (fn) => {
    try {
      return fn();
    } catch {
      return null;
    }
  };
  const dumpPostMortem = async (kind, e) => {
    const at = new Date();
    const file = path.join(postMortemDir, `${kind}-${at.toISOString().replace(/[:.]/g, '-')}.json`);
    // The event index is async (a file read): safe() would capture the
    // promise, so it gets its own awaited try/catch — a corrupt or missing
    // log yields null, never a serialized Promise.
    let eventIndex = null;
    try {
      eventIndex = (await eventStore.readAll(eventId)).slice(-200).map((r) => ({ seq: r.seq, type: r.type, ts: r.ts }));
    } catch {
      eventIndex = null;
    }
    const payload = {
      kind,
      at: at.toISOString(),
      message: e?.message ?? String(e),
      stack: e?.stack ?? null,
      mode,
      state: safe(() => orchestrator.snapshot()),
      eventIndex,
      commands: safe(() => [...orchestrator.sessions.values()].map((s) => ({
        uniqueId: s.state.uniqueId ?? s.uniqueId,
        ring: s.commandRing(20),
      }))),
    };
    await fs.mkdir(postMortemDir, { recursive: true });
    await fs.writeFile(file, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    await prunePostMortems(postMortemDir);
    log.error('error', `post-mortem written to ${file}`, { file });
  };
  const onUncaught = (e) => {
    log.error('error', `uncaught exception: ${e.message}`, { error: e });
    dumpPostMortem('exception', e).catch(() => {}).finally(() => process.exit(1));
  };
  const onRejection = (e) => {
    log.error('error', `unhandled rejection: ${e?.message ?? String(e)}`, { error: e });
    dumpPostMortem('rejection', e).catch(() => {}).finally(() => process.exit(1));
  };
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onRejection);
  log.info('boot', `daemon [${mode}] listening on http://${addr.host}:${addr.port}`, {
    decks: connectResults.length,
    connected: connectResults.filter((r) => r.ok).length,
    faults: Boolean(opts.faults || fixture?.faults),
    fixture: Boolean(opts.fixture),
  });

  const stop = async () => {
    orchestrator.off('fleet-event', onFleetEvent);
    orchestrator.off('monitor-error', onMonitorError);
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onRejection);
    log.info('boot', 'shutting down');
    await api.close();
    await orchestrator.stop();
    await orchestrator.tagManager?.settle().catch(() => {});
    await fakeFleet?.stop();
    if (simulateTmpRoot) {
      await fs.rm(simulateTmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  };

  return { api, orchestrator, fmsAdapter, fakeFleet, settingsStore, eventStore, addr, connectResults, stop };
}

// ---- CLI ----
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const arg = (name) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : undefined;
  };
  const mode = process.argv.includes('--armed') ? 'armed' : 'simulate';
  try {
    const daemon = await startDaemon({
      mode,
      apiPort: arg('api-port') ? parseInt(arg('api-port'), 10) : undefined,
      host: arg('host'),
      decks: arg('decks') ? parseInt(arg('decks'), 10) : undefined,
      dataDir: arg('data-dir'),
      faults: arg('faults') ? JSON.parse(arg('faults')) : undefined,
      fixture: arg('fixture'),
      logLevel: arg('log-level'),
    });
    console.log(`hyperdeck daemon [${mode}] listening on http://${daemon.addr.host}:${daemon.addr.port}`);
    for (const r of daemon.connectResults) {
      console.log(`  deck ${r.key}: ${r.ok ? 'connected' : `FAILED (${r.error}) — reconnecting in background`}`);
    }
    const shutdown = async (sig) => {
      console.log(`${sig}: shutting down`);
      await daemon.stop();
      process.exit(0);
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  } catch (e) {
    console.error(`FATAL: ${e.message}`);
    process.exit(1);
  }
}
