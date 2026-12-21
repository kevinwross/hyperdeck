// T1.4: api-server — /api/state snapshot, static UI serving, WS push of
// state + deck-state, and the M1 read-only stance (POST → 405).
import test from 'node:test';
import assert from 'node:assert/strict';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { createApiServer } from '../src/daemon/api-server.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
