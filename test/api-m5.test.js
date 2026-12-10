// T5.1/T5.2/T5.3 (API side): the M5 surface over HTTP — deck flags
// (POST /api/decks/:id/{solo,autoFleet}), the D-13-gated per-deck control
// route, and the FMS seam (POST /api/fms arm/disarm, /api/external/record
// match-start, /api/external/match-stop). Orchestrator-level behavior is
// covered by solo-fleet/deck-control/fms.test.js; this covers the wiring.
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

async function boot(t, { withFms = false } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-api-m5-'));
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });
  const orchestrator = new FleetOrchestrator({
    roster, mode: 'simulate', eventStore, eventId: 'api-m5-test', monitorIntervalMs: 200,
  });
  if (withFms) {
    orchestrator.fmsAdapter = new FmsAdapter({
      orchestrator, event: 'fms_ev', postRollSec: 0, verifyDelayMs: 50,
    });
  }
  const api = createApiServer({ orchestrator, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
  const addr = await api.listen();
  t.after(async () => {
    await api.close();
    await orchestrator.stop();
    await orchestrator.takeManager?.settle().catch(() => {});
    await fleet.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await orchestrator.start();
  await waitFor(() => orchestrator.monitor.isFresh(2000));
  return { base: `http://127.0.0.1:${addr.port}`, orchestrator, uids: fleet.decks.map((d) => d.uniqueId) };
}

const post = (base, p, body) =>
  fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });

test('deck flag + control routes: solo/autoFleet wire through; control is D-13 gated', async (t) => {
  const { base, orchestrator, uids } = await boot(t);
  const id = encodeURIComponent(uids[0]);

  // Flags validate at the boundary and reach the orchestrator.
  let r = await post(base, `/api/decks/${id}/solo`, {});
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /solo \(boolean\)/);
  r = await post(base, `/api/decks/${id}/solo`, { solo: true });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).solo, true);
  r = await post(base, `/api/decks/${id}/autoFleet`, { autoFleet: true });
  assert.equal(r.status, 200);
  const snap = await (await fetch(`${base}/api/state`)).json();
  const deck = snap.decks.find((d) => d.uniqueId === uids[0]);
  assert.equal(deck.solo, true);
  assert.equal(deck.autoFleet, true);

  // Control on a fleet (non-solo) deck is refused — D-13, as a 400 answer.
  r = await post(base, `/api/decks/${encodeURIComponent(uids[1])}/control`, { action: 'play' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /not solo.*D-13/s);

  // Control on the solo deck is live: record rolls (readback-verified).
  r = await post(base, `/api/decks/${id}/control`, { action: 'record', clipName: 'api_solo' });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).result.rolled, true);
  r = await post(base, `/api/decks/${id}/control`, { action: 'stop' });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).stopped, true);

  // Unknown action + unknown deck are loud.
  r = await post(base, `/api/decks/${id}/control`, { action: 'teleport' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /unknown deck control action/);
  r = await post(base, '/api/decks/nope/control', { action: 'play' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /unknown deck/);

  // Cleanup: the auto-fleet flag would rejoin this deck at the next
  // synchronizing action; clear it so the boot teardown stays deterministic.
  await post(base, `/api/decks/${id}/autoFleet`, { autoFleet: false });
  await post(base, `/api/decks/${id}/solo`, { solo: false });
});

test('FMS seam routes: refusal without an adapter, arm + match-start/stop over HTTP', async (t) => {
  // No adapter configured → every FMS route refuses loudly.
  const plain = await boot(t);
  let r = await post(plain.base, '/api/fms', { armed: true });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /not configured/);
  r = await post(plain.base, '/api/external/record', { matchId: 1 });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /not configured/);
  r = await post(plain.base, '/api/external/match-stop', { matchId: 1 });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /not configured/);

  // With the adapter: arm, match-start auto-starts a scoped take,
  // match-stop halts it (postRollSec 0 → immediate).
  const { base, orchestrator } = await boot(t, { withFms: true });
  r = await post(base, '/api/fms', { armed: true });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).armed, true);

  r = await post(base, '/api/external/record', { matchId: 3, round: 'semi' });
  assert.equal(r.status, 200);
  const started = await r.json();
  assert.equal(started.ok, true);
  assert.equal(started.rolledCount, 2);
  const take = orchestrator.takeManager.takes.get(started.takeName);
  assert.equal(take.matchId, '3', 'match scoping reaches the take record (R-36)');

  r = await post(base, '/api/external/match-stop', { matchId: 3 });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).stopped, true);
  await orchestrator.takeManager.settle();
});