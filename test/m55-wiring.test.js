// T5.5.2/T5.5.6 wiring: the HTTP surface the prototype UI drives —
// auto-stop toggle/extend routes, the FMS state read, and the D-13-gated
// per-deck `seek` action the deck-card shuttle commits through (TC →
// clip-table map → Ethernet goto → readback, the same machinery as
// seekFleet). Orchestrator-level behavior is covered in
// auto-stop-settings.test.js; this covers the routes + the new action.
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
import { FmsAdapter } from '../src/daemon/fms-adapter.js';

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

async function boot(t, { withFms = false, settings = null } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-m55-'));
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });
  const orch = new FleetOrchestrator({
    roster, mode: 'simulate', eventStore, eventId: 'm55-wiring', monitorIntervalMs: 200, settings,
  });
  if (withFms) orch.fmsAdapter = new FmsAdapter({ orchestrator: orch, event: 'fms_ev', verifyDelayMs: 50 });
  const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'ui');
  const api = createApiServer({ orchestrator: orch, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
  const addr = await api.listen();
  t.after(async () => {
    await api.close();
    await orch.stop();
    await orch.takeManager?.settle().catch(() => {});
    await fleet.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await orch.start();
  await waitFor(() => orch.monitor.isFresh(2000));
  return { base: `http://127.0.0.1:${addr.port}`, orch, uids: fleet.decks.map((d) => d.uniqueId) };
}

const post = (base, p, body) =>
  fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });

/** Record → stop → settle, returning the verified take (has startTc). */
async function makeTake(orch, { runMs = 700 } = {}) {
  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1, commandedDurationSec: runMs / 1000 });
  assert.equal(rec.ok, true, 'recordAll must roll');
  await sleep(runMs);
  const stop = await orch.stopAll({ verifyDelayMs: 50 });
  assert.deepEqual(stop.stillRecording, []);
  await orch.takeManager.settle();
  const finalized = orch.takeManager.takes.get(rec.take.takeName);
  assert.ok(finalized.startTc, 'verified take must carry startTc');
  return finalized;
}

test('autostop/extend routes drive the orchestrator budget over HTTP', async (t) => {
  const { base, orch } = await boot(t, { settings: { autoStopDurationSec: 150 } });
  assert.equal(orch.autoStop.on, true);

  // Toggle off/on.
  let r = await post(base, '/api/fleet/autostop', {});
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /on \(boolean\)/);
  r = await post(base, '/api/fleet/autostop', { on: false });
  assert.equal((await r.json()).on, false);
  r = await post(base, '/api/fleet/autostop', { on: true });
  assert.equal((await r.json()).on, true);

  // +10 s extend through the route.
  r = await post(base, '/api/fleet/extend', { seconds: 10 });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).budgetSec, 160);
  r = await post(base, '/api/fleet/extend', { seconds: '10' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /seconds \(number\)/);

  // The snapshot the UI renders from carries both.
  const snap = await (await fetch(`${base}/api/state`)).json();
  assert.equal(snap.autoStop.on, true);
  assert.equal(snap.autoStop.budgetSec, 160);
});

test('GET /api/fms reads the adapter state; refuses loudly without one', async (t) => {
  const plain = await boot(t);
  let r = await fetch(`${plain.base}/api/fms`);
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /not configured/);

  const { base } = await boot(t, { withFms: true });
  r = await fetch(`${base}/api/fms`);
  assert.equal(r.status, 200);
  const fms = await r.json();
  assert.equal(fms.armed, false);
  assert.equal(fms.recording, false);
});

test('stopAll restores preview on every deck (live TC readout after a take)', async (t) => {
  // Findings §14: a positioned/stopped deck reads a frozen position TC, so
  // without a preview restore the LCD readout and the monitor's advancing
  // check stay stale after every take (Kevin 2026-12-09 field report).
  const { orch, uids } = await boot(t);
  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1, commandedDurationSec: 0.7 });
  assert.equal(rec.ok, true, 'recordAll must roll');
  await sleep(700);
  const stop = await orch.stopAll({ verifyDelayMs: 50 });
  assert.deepEqual(stop.stillRecording, []);
  assert.equal(stop.results.length, uids.length);
  for (const r of stop.results) {
    assert.equal(r.previewRestored, true, `preview must be restored on ${r.uniqueId}`);
  }
  await orch.takeManager.settle();
});

test('playback end restores preview (frozen position-TC trap, findings §14)', async (t) => {
  const { orch, uids } = await boot(t);
  const take = await makeTake(orch, { runMs: 500 });
  // Spy the preview primitive per deck (the fake acks it; the assertion is
  // that the watcher path calls it at all).
  const previewCalls = [];
  for (const s of orch.sessions.values()) {
    const uid = s.state.uniqueId;
    s.previewEnable = async () => { previewCalls.push(uid); return {}; };
  }
  const play = await orch.playTake({ takeName: take.takeName });
  assert.equal(play.ok, true, 'playTake must start');
  await waitFor(() => orch.fleetMode === 'IDLE', { timeout: 15000 });
  for (const uid of uids) {
    assert.ok(previewCalls.includes(uid), `preview restored on ${uid} at playback end`);
  }
  await orch.takeManager.settle();
});

test('POST /api/fleet/preview restores preview fleet-wide (findings §14 trap)', async (t) => {
  const { base, uids } = await boot(t);
  const r = await post(base, '/api/fleet/preview', {});
  assert.equal(r.status, 200);
  const body = await r.json();
  for (const uid of uids) assert.equal(body[uid], true, `preview restored on ${uid}`);
});

test('per-deck seek (shuttle commit): D-13 gated, lands frame-exact on a solo deck', async (t) => {
  const { orch, uids } = await boot(t);
  const take = await makeTake(orch);

  // Fleet (non-solo) deck: refused — D-13.
  await assert.rejects(
    () => orch.deckControl(uids[1], 'seek', { tc: take.startTc }),
    /not solo.*D-13/s,
  );

  // Solo deck: the shuttle commit lands exactly (goto readback delta 0).
  orch.setSolo(uids[0], true);
  const landed = await orch.deckControl(uids[0], 'seek', { tc: take.startTc });
  assert.equal(landed.ok, true, `solo seek must land frame-exact: ${JSON.stringify(landed)}`);
  assert.equal(landed.delta, 0);

  // An unmappable TC is refused loudly (never guessed).
  await assert.rejects(
    () => orch.deckControl(uids[0], 'seek', { tc: 'not-a-tc' }),
    /unreadable|TC/i,
  );
  await assert.rejects(() => orch.deckControl(uids[0], 'seek', {}), /requires tc/);
});