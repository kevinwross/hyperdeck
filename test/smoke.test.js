// T1.1 smoke: every module imports cleanly (ESM, case-exact specifiers) and
// the CLI guard in index.js keeps a bare import side-effect-free.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const { parseFields } = await import('../src/daemon/deck-session.js');

test('all modules import and export their public surface', async () => {
  const ws = await import('../src/shared/ws-server.js');
  assert.equal(typeof ws.attachWebSocketServer, 'function');

  const daemon = await import('../src/daemon/index.js');
  assert.equal(typeof daemon.startDaemon, 'function');

  const session = await import('../src/daemon/deck-session.js');
  assert.equal(typeof session.DeckSession, 'function');

  const orch = await import('../src/daemon/fleet-orchestrator.js');
  assert.equal(typeof orch.FleetOrchestrator, 'function');

  const api = await import('../src/daemon/api-server.js');
  assert.equal(typeof api.createApiServer, 'function');

  const settings = await import('../src/daemon/settings-store.js');
  assert.equal(typeof settings.SettingsStore, 'function');
  assert.ok(settings.DEFAULT_SETTINGS);

  const events = await import('../src/daemon/event-store.js');
  assert.equal(typeof events.EventStore, 'function');

  const fake = await import('../tools/fake-deck-server.js');
  assert.equal(typeof fake.startFakeFleet, 'function');
  assert.equal(typeof fake.fakeUniqueId, 'function');
  assert.equal(typeof fake.formatFrames, 'function');
});

test('parseFields reads key: value blocks and skips bare lines', () => {
  const out = parseFields('device info\nname: FAKE-0\nunique id: 02:00:00:10:00:00\n');
  assert.equal(out.name, 'FAKE-0');
  assert.equal(out['unique id'], '02:00:00:10:00:00');
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 10000, interval = 50 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('waitFor timed out');
    await sleep(interval);
  }
}

test('structured logger: levels filter, JSON shape, error stacks (task-20)', async () => {
  const { createLogger, LEVELS } = await import('../src/daemon/log.js');
  const lines = [];
  const stream = { write: (s) => lines.push(s) };

  const info = createLogger({ level: 'info', stream });
  info.debug('gate', 'hidden at info');
  assert.equal(lines.length, 0, 'debug is filtered at info');
  info.info('gate', 'visible');
  const rec = JSON.parse(lines[0]);
  assert.equal(rec.level, 'info');
  assert.equal(rec.category, 'gate');
  assert.equal(rec.message, 'visible');
  assert.ok(!Number.isNaN(Date.parse(rec.ts)), 'records carry a timestamp');

  info.error('error', 'boom', { error: new Error('stacked') });
  const errRec = JSON.parse(lines[1]);
  assert.equal(errRec.level, 'error');
  assert.match(errRec.error.stack, /Error: stacked/, 'error records carry the stack');

  const debugLogger = createLogger({ level: 'debug', stream });
  debugLogger.debug('ws', 'state');
  assert.equal(JSON.parse(lines[2]).level, 'debug');

  assert.throws(() => createLogger({ level: 'nope' }), /unknown log level/);
  assert.equal(LEVELS.error, 0, 'levels order error first');
});

test('startDaemon logs boot and decision categories through the injected logger (task-20)', async (t) => {
  const { startDaemon } = await import('../src/daemon/index.js');
  const { createLogger } = await import('../src/daemon/log.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-log-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const lines = [];
  const logger = createLogger({ level: 'debug', stream: { write: (s) => lines.push(s) } });
  const daemon = await startDaemon({ mode: 'simulate', apiPort: 0, decks: 2, dataDir: dir, logger });
  t.after(() => daemon.stop());

  const boot = lines.map((l) => JSON.parse(l)).find((r) => r.category === 'boot' && /listening/.test(r.message));
  assert.ok(boot, 'the boot banner is logged structured');
  assert.equal(boot.decks, 2);

  await waitFor(() => daemon.orchestrator.monitor.isFresh(2000));
  await daemon.orchestrator.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  const gateRec = lines.map((l) => JSON.parse(l)).find((r) => r.category === 'gate' && r.message === 'record-all');
  assert.ok(gateRec, 'the record decision lands in the gate category');
  await daemon.orchestrator.stopAll({ verifyDelayMs: 50 });
  await daemon.orchestrator.takeManager.settle();
});

test('post-mortem dump lands under data/ when the daemon crashes (task-21)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-crash-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const script = [
    "import { startDaemon } from './src/daemon/index.js';",
    "const d = await startDaemon({ mode: 'simulate', apiPort: 0, decks: 1, dataDir: process.argv[1] });",
    "setTimeout(() => { throw new Error('crash test'); }, 800);",
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir]);
  const code = await new Promise((resolve) => {
    child.on('exit', (c) => resolve(c));
    const killer = setTimeout(() => child.kill(), 20000);
    child.on('exit', () => clearTimeout(killer));
  });
  assert.equal(code, 1, 'the crash exits nonzero');
  const files = await fs.readdir(path.join(dir, 'postmortems'));
  assert.equal(files.length, 1, 'exactly one post-mortem file');
  const dump = JSON.parse(await fs.readFile(path.join(dir, 'postmortems', files[0]), 'utf8'));
  assert.equal(dump.kind, 'exception');
  assert.match(dump.message, /crash test/);
  assert.ok(dump.stack, 'the crash stack is in the dump');
  assert.ok(dump.state, 'the state snapshot is in the dump');
  assert.ok(Array.isArray(dump.eventIndex), 'the event index is in the dump');
  assert.ok(Array.isArray(dump.commands) && dump.commands.length === 1, 'deck command rings are in the dump');
});

test('post-mortem pruning keeps the newest dumps (housekeeping)', async (t) => {
  const { prunePostMortems, POSTMORTEM_KEEP } = await import('../src/daemon/index.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-pm-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (let i = 0; i < 25; i++) {
    await fs.writeFile(path.join(dir, `exception-${String(i).padStart(2, '0')}.json`), '{}');
  }
  const removed = await prunePostMortems(dir, 5);
  assert.equal(removed, 20, 'the oldest twenty go');
  const left = (await fs.readdir(dir)).sort();
  assert.deepEqual(left, ['exception-20.json', 'exception-21.json', 'exception-22.json', 'exception-23.json', 'exception-24.json'], 'the newest five stay');
  assert.equal(POSTMORTEM_KEEP, 20, 'the daemon-wide cap is twenty');
});

test('GET /api/selftest runs the in-process sanity checks (task-24)', async (t) => {
  const { startDaemon } = await import('../src/daemon/index.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-selftest-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { NOOP_LOGGER } = await import('../src/daemon/log.js');
  const daemon = await startDaemon({ mode: 'simulate', apiPort: 0, decks: 2, dataDir: dir, logger: NOOP_LOGGER });
  t.after(() => daemon.stop());
  const base = `http://127.0.0.1:${daemon.addr.port}`;

  const report = await (await fetch(`${base}/api/selftest`)).json();
  assert.equal(report.ok, true, `all checks pass: ${JSON.stringify(report.checks)}`);
  const names = report.checks.map((c) => c.name);
  assert.ok(names.includes('event-store round-trip'));
  assert.ok(names.includes('tc parse/format round-trip'));
  assert.ok(names.includes('settings masking'));
  assert.ok(names.includes('deck sessions connected'));
  assert.ok(report.checks.every((c) => c.ok === true && typeof c.detail === 'string'));
});
