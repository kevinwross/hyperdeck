// Gate M1 item (2): simulate boot — the daemon boots in simulate mode with
// zero real-deck contact, serves the UI, answers /api/state, and pushes over
// WS. This is the scripted form of the gate's "simulate boot script green".
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDaemon } from '../src/daemon/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 10000, interval = 100 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('waitFor timed out');
    await sleep(interval);
  }
}

test('simulate boot: UI served, /api/state returns, WS pushes', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-boot-'));
  const daemon = await startDaemon({ mode: 'simulate', apiPort: 0, decks: 3, dataDir: dir });
  t.after(() => daemon.stop());

  const base = `http://${daemon.addr.host}:${daemon.addr.port}`;

  // (a) UI served.
  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /HyperDeck Fleet Controller/);

  // (b) /api/state returns the simulated fleet, all decks connected.
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.mode, 'simulate');
  assert.equal(state.decks.length, 3);
  assert.ok(state.decks.every((d) => d.connected === true && d.timecode), 'every deck connected with a timecode');

  // (b2) Daemon identity block: version stamp + boot info + a snapshot
  // sequence that grows per assembly (a client can detect a push it missed).
  assert.ok(state.daemon, 'state carries a daemon block');
  assert.equal(typeof state.daemon.version, 'string');
  assert.ok(!Number.isNaN(Date.parse(state.daemon.startedAt)), 'startedAt parses as ISO');
  assert.ok(state.daemon.uptimeSec >= 0);
  const state2 = await (await fetch(`${base}/api/state`)).json();
  assert.ok(state2.daemon.seq > state.daemon.seq, 'snapshot seq grows per assembly');

  // (c) WS push: initial state, then a live deck-state when a deck records.
  const ws = new WebSocket(`ws://${daemon.addr.host}:${daemon.addr.port}/ws`);
  t.after(() => { if (ws.readyState < WebSocket.CLOSING) ws.close(); });
  const messages = [];
  ws.addEventListener('message', (ev) => messages.push(JSON.parse(ev.data)));
  await waitFor(() => ws.readyState === WebSocket.OPEN);
  await waitFor(() => messages.some((m) => m.type === 'state'));

  const session = [...daemon.orchestrator.sessions.values()][0];
  await session.record('boot-test');
  await waitFor(() => messages.some((m) => m.type === 'deck-state' && m.deck.recording === true), { timeout: 12000 });

  // Simulate mode must not have touched the settings file.
  await assert.rejects(fs.stat(path.join(dir, 'settings.json')), 'simulate must not write settings');
  ws.close();
});

test('armed mode without a roster fails loudly (no silent fallback)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-armed-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await assert.rejects(
    startDaemon({ mode: 'armed', apiPort: 0, dataDir: dir }),
    /non-empty roster/
  );
});