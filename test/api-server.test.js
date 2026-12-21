// T1.4: api-server — /api/state snapshot, static UI serving, WS push of
// state + deck-state, and the M1 read-only stance (POST → 405).
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { createApiServer } from '../src/daemon/api-server.js';
import { EventStore } from '../src/daemon/event-store.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'ui');

async function waitFor(fn, { timeout = 8000, interval = 100 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('waitFor timed out');
    await sleep(interval);
  }
}

test('api-server serves state, UI, and WS pushes', async (t) => {
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const orchestrator = new FleetOrchestrator({ roster, mode: 'simulate' });
  const api = createApiServer({ orchestrator, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
  const addr = await api.listen();
  t.after(async () => {
    await api.close();
    await orchestrator.stop();
    await fleet.stop();
  });

  const results = await orchestrator.start();
  assert.ok(results.every((r) => r.ok), 'all decks must connect');

  const base = `http://127.0.0.1:${addr.port}`;

  // GET /api/state
  const stateRes = await fetch(`${base}/api/state`);
  assert.equal(stateRes.status, 200);
  const state = await stateRes.json();
  assert.equal(state.mode, 'simulate');
  assert.equal(state.fleetMode, 'IDLE');
  assert.equal(state.decks.length, 2);
  assert.ok(state.decks.every((d) => d.connected === true));

  // GET /api/decks
  const decks = await (await fetch(`${base}/api/decks`)).json();
  assert.equal(decks.length, 2);

  // Static UI
  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /text\/html/);
  assert.match(await home.text(), /HyperDeck Fleet Controller/);
  const css = await fetch(`${base}/styles.css`);
  assert.equal(css.status, 200);
  const missing = await fetch(`${base}/package.json`);
  assert.equal(missing.status, 404, 'files outside uiDir must not be served');

  // M3 command routes exist and validate their body (empty → 400, not 500).
  const post = await fetch(`${base}/api/fleet/record`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '' });
  assert.equal(post.status, 400);
  const postUnknown = await fetch(`${base}/api/fleet/nope`, { method: 'POST' });
  assert.equal(postUnknown.status, 405);

  // WS: initial state snapshot, then a deck-state push when a deck records.
  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`);
  t.after(() => { if (ws.readyState < WebSocket.CLOSING) ws.close(); });
  const messages = [];
  ws.addEventListener('message', (ev) => messages.push(JSON.parse(ev.data)));
  await waitFor(() => ws.readyState === WebSocket.OPEN);
  await waitFor(() => messages.some((m) => m.type === 'state' && m.state.decks.length === 2));

  const session = [...orchestrator.sessions.values()][0];
  await session.record('ws-push-test');
  await waitFor(() => messages.some((m) => m.type === 'deck-state' && m.deck.recording === true), { timeout: 12000 });
  await session.stop();
  ws.close();
});

test('WS pushes a full state snapshot at 1 Hz with no deck events (field round 7)', async (t) => {
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const orchestrator = new FleetOrchestrator({ roster, mode: 'simulate' });
  const api = createApiServer({ orchestrator, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
  const addr = await api.listen();
  t.after(async () => {
    await api.close();
    await orchestrator.stop();
    await fleet.stop();
  });
  await orchestrator.start();

  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`);
  t.after(() => { if (ws.readyState < WebSocket.CLOSING) ws.close(); });
  const states = [];
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === 'state') states.push(m);
  });
  await waitFor(() => ws.readyState === WebSocket.OPEN);
  // The connect snapshot is the first; two more must arrive within ~3 s with
  // no deck activity at all — the event-only push channel left zero behind
  // (field round 7: health lights and TC readouts froze mid-play).
  await waitFor(() => states.length >= 3, { timeout: 6000 });
  assert.equal(states[states.length - 1].state.decks.length, 2);
});

test('GET /api/audit returns the bounded request ring with method, path, status, duration', async (t) => {
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const orchestrator = new FleetOrchestrator({ roster, mode: 'simulate' });
  const api = createApiServer({ orchestrator, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
  const addr = await api.listen();
  t.after(async () => {
    await api.close();
    await orchestrator.stop();
    await fleet.stop();
  });
  await orchestrator.start();
  const base = `http://127.0.0.1:${addr.port}`;

  await fetch(`${base}/api/state`);
  await fetch(`${base}/api/decks`);
  const audit = await (await fetch(`${base}/api/audit`)).json();
  assert.ok(Array.isArray(audit.requests), 'audit returns a request ring');
  assert.equal(audit.count, audit.requests.length);
  const paths = audit.requests.map((r) => r.path);
  assert.ok(paths.includes('/api/state'), 'prior reads are in the ring');
  assert.ok(paths.includes('/api/decks'));
  const entry = audit.requests.find((r) => r.path === '/api/state');
  assert.equal(entry.method, 'GET');
  assert.equal(entry.status, 200);
  assert.ok(entry.durationMs >= 0);
  assert.ok(!Number.isNaN(Date.parse(entry.ts)), 'ts is ISO');
});

test('GET /api/events tails the event store, scoped and validated (task-6)', async (t) => {
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));

  // Persistence-less server refuses loudly (events are durable-state only).
  const bareOrch = new FleetOrchestrator({ roster, mode: 'simulate' });
  const bareApi = createApiServer({ orchestrator: bareOrch, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
  const bareAddr = await bareApi.listen();
  t.after(async () => {
    await bareApi.close();
    await bareOrch.stop();
    await fleet.stop();
  });
  await bareOrch.start();
  const bare = await fetch(`http://127.0.0.1:${bareAddr.port}/api/events`);
  assert.equal(bare.status, 400);
  assert.match((await bare.json()).error, /persistence/);

  // With persistence: the tail answers since/limit/lastSeq and validates.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-tail-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });
  const orchestrator = new FleetOrchestrator({ roster, mode: 'simulate', eventStore, eventId: 'tail-test' });
  const api = createApiServer({ orchestrator, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
  const addr = await api.listen();
  t.after(async () => {
    await api.close();
    await orchestrator.stop();
  });
  await orchestrator.start();
  const base = `http://127.0.0.1:${addr.port}`;
  await eventStore.append('tail-test', 'gate-verdict', { verdict: 'proceed' });
  await eventStore.append('tail-test', 'tag-added', { tag: { label: 'x' } });
  await eventStore.append('tail-test', 'gate-verdict', { verdict: 'abort' });

  const all = await (await fetch(`${base}/api/events?since=0`)).json();
  assert.equal(all.count, 3);
  assert.equal(all.lastSeq, 3);
  assert.deepEqual(all.events.map((e) => e.type), ['gate-verdict', 'tag-added', 'gate-verdict']);
  const tail = await (await fetch(`${base}/api/events?since=2`)).json();
  assert.equal(tail.count, 1);
  const capped = await (await fetch(`${base}/api/events?since=0&limit=2`)).json();
  assert.equal(capped.count, 2);
  assert.equal(capped.lastSeq, 2);
  const bad = await fetch(`${base}/api/events?since=abc`);
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /since/);
});

test('GET /api/events/integrity scans the store and reports ok/corrupt (task-17)', async (t) => {
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-integ-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });
  const orchestrator = new FleetOrchestrator({ roster, mode: 'simulate', eventStore, eventId: 'integ-test' });
  const api = createApiServer({ orchestrator, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
  const addr = await api.listen();
  t.after(async () => {
    await api.close();
    await orchestrator.stop();
    await fleet.stop();
  });
  await orchestrator.start();
  const base = `http://127.0.0.1:${addr.port}`;
  await eventStore.append('integ-test', 'gate-verdict', { verdict: 'proceed' });

  let report = await (await fetch(`${base}/api/events/integrity`)).json();
  assert.equal(report.ok, true);
  assert.equal(report.records, 1);

  await fs.appendFile(path.join(dir, 'events', 'integ-test.jsonl'), '{ broken\n', 'utf8');
  report = await (await fetch(`${base}/api/events/integrity`)).json();
  assert.equal(report.ok, false);
  assert.equal(report.corrupt.length, 1);
  assert.equal(report.corrupt[0].line, 2);
});

test('GET /api/decks/:id/clips answers both clip planes; unknown deck refuses (task-7)', async (t) => {
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const orchestrator = new FleetOrchestrator({ roster, mode: 'simulate' });
  const api = createApiServer({ orchestrator, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
  const addr = await api.listen();
  t.after(async () => {
    await api.close();
    await orchestrator.stop();
    await fleet.stop();
  });
  await orchestrator.start();
  const base = `http://127.0.0.1:${addr.port}`;

  const ok = await (await fetch(`${base}/api/decks/${encodeURIComponent(roster[0].uniqueId)}/clips`)).json();
  assert.equal(ok.uniqueId, roster[0].uniqueId);
  assert.ok(Array.isArray(ok.clips), '/clips plane present');
  assert.ok(Array.isArray(ok.timeline), 'timeline plane present');
  assert.equal(typeof ok.mapBuildable, 'boolean');
  assert.ok(ok.timeline.every((c) => typeof c.usable === 'boolean'), 'per-clip usability flags');

  const missing = await fetch(`${base}/api/decks/no-such-deck/clips`);
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).error, /unknown deck/);
});

test('GET /api/monitor returns the sample ring and current snapshot (task-8)', async (t) => {
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const orchestrator = new FleetOrchestrator({ roster, mode: 'simulate' });
  const api = createApiServer({ orchestrator, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
  const addr = await api.listen();
  t.after(async () => {
    await api.close();
    await orchestrator.stop();
    await fleet.stop();
  });
  await orchestrator.start();
  const base = `http://127.0.0.1:${addr.port}`;

  await waitFor(() => orchestrator.monitor.sampleHistory().length >= 1, { timeout: 8000 });
  const m = await (await fetch(`${base}/api/monitor?limit=3`)).json();
  assert.ok(Number.isFinite(m.intervalMs) && Number.isFinite(m.toleranceSec));
  assert.ok(Array.isArray(m.passes) && m.passes.length >= 1 && m.passes.length <= 3);
  assert.ok(m.current.decks.length === 2, 'current snapshot carries the fleet');

  const bad = await fetch(`${base}/api/monitor?limit=9999`);
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /limit/);
});

test('GET /api/decks/:id/session returns the connect record; unknown deck refuses (task-9)', async (t) => {
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const orchestrator = new FleetOrchestrator({ roster, mode: 'simulate' });
  const api = createApiServer({ orchestrator, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
  const addr = await api.listen();
  t.after(async () => {
    await api.close();
    await orchestrator.stop();
    await fleet.stop();
  });
  await orchestrator.start();
  const base = `http://127.0.0.1:${addr.port}`;

  const ok = await (await fetch(`${base}/api/decks/${encodeURIComponent(roster[0].uniqueId)}/session`)).json();
  assert.equal(ok.uniqueId, roster[0].uniqueId);
  assert.equal(ok.connected, true);
  assert.ok(ok.connectCount >= 1);
  assert.ok(Array.isArray(ok.reconnects));

  const missing = await fetch(`${base}/api/decks/no-such-deck/session`);
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).error, /unknown deck/);
});

test('GET /api/ws-replay returns the recent WS push ring (task-11)', async (t) => {
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const orchestrator = new FleetOrchestrator({ roster, mode: 'simulate' });
  const api = createApiServer({ orchestrator, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
  const addr = await api.listen();
  t.after(async () => {
    await api.close();
    await orchestrator.stop();
    await fleet.stop();
  });
  await orchestrator.start();
  const base = `http://127.0.0.1:${addr.port}`;

  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`);
  t.after(() => { if (ws.readyState < WebSocket.CLOSING) ws.close(); });
  const msgs = [];
  ws.addEventListener('message', (ev) => msgs.push(JSON.parse(ev.data)));
  await waitFor(() => ws.readyState === WebSocket.OPEN);
  await waitFor(() => msgs.some((m) => m.type === 'state'));

  // A deterministic deck-state push: setSolo emits one.
  orchestrator.setSolo(roster[0].uniqueId, true);
  await waitFor(() => msgs.some((m) => m.type === 'deck-state'), { timeout: 5000 });

  const ring = await (await fetch(`${base}/api/ws-replay?n=10`)).json();
  assert.ok(ring.pushes.length >= 2, 'the connect snapshot and the deck-state push are in the ring');
  const types = ring.pushes.map((p) => p.head.type);
  assert.ok(types.includes('state') && types.includes('deck-state'));
  const stateHead = ring.pushes.find((p) => p.head.type === 'state').head;
  assert.equal(typeof stateHead.seq, 'number', 'state pushes summarize with the snapshot seq');
  assert.ok(Array.isArray(stateHead.decks) && stateHead.decks.length === 2);

  const bad = await fetch(`${base}/api/ws-replay?n=0`);
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /n must be/);
});

test('POST /api/decks/:id/probe passes whitelisted commands and refuses the rest (task-13)', async (t) => {
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const orchestrator = new FleetOrchestrator({ roster, mode: 'simulate' });
  const api = createApiServer({ orchestrator, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
  const addr = await api.listen();
  t.after(async () => {
    await api.close();
    await orchestrator.stop();
    await fleet.stop();
  });
  await orchestrator.start();
  const base = `http://127.0.0.1:${addr.port}`;
  const post = (p, body) => fetch(`${base}${p}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
  });

  const ok = await post(`/api/decks/${encodeURIComponent(roster[0].uniqueId)}/probe`, { command: 'transport info' });
  assert.equal(ok.status, 200);
  assert.ok(await ok.json());

  const denied = await post(`/api/decks/${encodeURIComponent(roster[0].uniqueId)}/probe`, { command: 'record: clip: x' });
  assert.equal(denied.status, 400);
  assert.match((await denied.json()).error, /not whitelisted/);

  const noCmd = await post(`/api/decks/${encodeURIComponent(roster[0].uniqueId)}/probe`, {});
  assert.equal(noCmd.status, 400);
  assert.match((await noCmd.json()).error, /command/);

  const unknown = await post('/api/decks/no-such-deck/probe', { command: 'transport info' });
  assert.equal(unknown.status, 400);
  assert.match((await unknown.json()).error, /unknown deck/);
});

test('GET /api/decks/:id/commands returns the command ring; unknown deck refuses (task-16)', async (t) => {
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const orchestrator = new FleetOrchestrator({ roster, mode: 'simulate' });
  const api = createApiServer({ orchestrator, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
  const addr = await api.listen();
  t.after(async () => {
    await api.close();
    await orchestrator.stop();
    await fleet.stop();
  });
  await orchestrator.start();
  const base = `http://127.0.0.1:${addr.port}`;

  const ok = await (await fetch(`${base}/api/decks/${encodeURIComponent(roster[0].uniqueId)}/commands?limit=5`)).json();
  assert.ok(Array.isArray(ok.commands));
  assert.ok(ok.commands.length >= 1, 'connect traffic is in the ring');
  assert.ok(ok.commands.every((c) => c.plane === 'eth' || c.plane === 'rest'));

  const missing = await fetch(`${base}/api/decks/no-such-deck/commands`);
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).error, /unknown deck/);

  const bad = await fetch(`${base}/api/decks/${encodeURIComponent(roster[0].uniqueId)}/commands?limit=999`);
  assert.equal(bad.status, 400);
});
