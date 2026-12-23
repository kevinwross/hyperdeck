// T5.1: solo / auto-fleet state (R-28/29/31/34) — solo masks fleet commands
// except stop; auto-fleet rejoins at synchronizing actions (record/seek/
// play-at-TC); rejoin refuses while the deck is still recording; speed
// changes skip solo decks. Fake-fleet state-machine tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';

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

async function bootOrchestrator(t, { decks = 3, monitorIntervalMs = 200 } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-m5-'));
  const fleet = await startFakeFleet({ decks });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });
  const orch = new FleetOrchestrator({
    roster, mode: 'simulate', eventStore, eventId: 'test-event', monitorIntervalMs,
  });
  await orch.start();
  t.after(async () => {
    await orch.stop();
    await fleet.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await waitFor(() => orch.monitor.isFresh(2000));
  return { fleet, orch, eventStore, uids: fleet.decks.map((d) => d.uniqueId) };
}

const deckSnap = (orch, uid) => orch.snapshot().decks.find((d) => d.uniqueId === uid);

test('solo masks fleet record, but fleet stop overrides solo (R-28/R-31)', async (t) => {
  const { orch, uids } = await bootOrchestrator(t);
  orch.setSolo(uids[0], true);
  // Auto-fleet defaults ON (R-29): masking a deck from fleet commands now
  // requires the explicit opt-out — see the default-ON test below.
  orch.setAutoFleet(uids[0], false);

  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  assert.equal(rec.ok, true);
  assert.equal(rec.rolledCount, 2, 'the solo deck is masked from the fan-out');
  assert.ok(!rec.results.some((r) => r.uniqueId === uids[0]), 'no result row for the solo deck');

  await sleep(300);
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();

  // A solo deck records itself (D-13: transport live only when solo).
  const soloRec = await orch.deckControl(uids[0], 'record', { clipName: 'solo_own' });
  assert.equal(soloRec.result.rolled, true);
  assert.equal(deckSnap(orch, uids[0]).recording, true);

  // R-31: fleet stop applies to EVERY deck, solo or not.
  const stop = await orch.stopAll({ verifyDelayMs: 50 });
  assert.deepEqual(stop.stillRecording, []);
  assert.ok(stop.results.some((r) => r.uniqueId === uids[0]), 'stopAll includes the solo deck');
  assert.equal(deckSnap(orch, uids[0]).recording, false, 'the solo recording actually stopped');
});

test('auto-fleet rejoins at record-start and participates, gated like any deck (R-29/R-34)', async (t) => {
  const { orch, uids } = await bootOrchestrator(t);
  const rejoins = [];
  orch.on('fleet-event', (e) => { if (e.type === 'rejoin') rejoins.push(e); });
  orch.setSolo(uids[1], true);
  orch.setAutoFleet(uids[1], true);

  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  assert.equal(rec.rolledCount, 3, 'the rejoining deck participates');
  assert.equal(rec.results.some((r) => r.uniqueId === uids[1] && r.rolled), true);
  assert.equal(deckSnap(orch, uids[1]).solo, false, 'solo cleared by the rejoin');
  assert.deepEqual(rejoins.at(-1).rejoined, [uids[1]]);
  assert.equal(rejoins.at(-1).action, 'record');

  await sleep(300);
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
});

test('auto-fleet rejoin refuses while the deck is still recording (plan §8.3)', async (t) => {
  const { orch, uids } = await bootOrchestrator(t);
  const rejoins = [];
  orch.on('fleet-event', (e) => { if (e.type === 'rejoin') rejoins.push(e); });
  orch.setSolo(uids[0], true);
  orch.setAutoFleet(uids[0], true);
  // The solo deck records itself.
  await orch.deckControl(uids[0], 'record', { clipName: 'mid_solo' });
  assert.equal(deckSnap(orch, uids[0]).recording, true);

  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  assert.equal(rec.rolledCount, 2, 'the recording solo deck does not rejoin; the others roll');
  assert.equal(deckSnap(orch, uids[0]).solo, true, 'the refused deck stays solo');
  const refusal = rejoins.at(-1).refused.find((r) => r.uniqueId === uids[0]);
  assert.ok(refusal, 'the refusal is emitted, never silent');
  assert.match(refusal.reason, /still recording/);

  // R-31 cleans up the solo recording.
  await orch.stopAll({ verifyDelayMs: 50 });
  assert.equal(deckSnap(orch, uids[0]).recording, false);
  await orch.takeManager.settle();
});

test('fleet speed masks solo decks (R-28) and reports them skipped', async (t) => {
  const { orch, uids } = await bootOrchestrator(t);
  orch.setSolo(uids[2], true);
  const results = await orch.setSpeedFleet(50);
  const soloEntry = results.find((r) => r.uniqueId === uids[2]);
  assert.match(soloEntry.skipped, /solo/);
  const applied = results.filter((r) => r.uniqueId !== undefined && !('skipped' in r));
  assert.equal(applied.length, 2, 'the non-solo decks got the speed change');
  orch.setSolo(uids[2], false);
});

test('auto-fleet rejoins at seek and lands in the seek set (R-29)', async (t) => {
  const { orch, uids } = await bootOrchestrator(t);
  // A recorded take gives the clip table something to seek against.
  await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  await sleep(300);
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
  const take = orch.takeManager.takes.get('ev_r_1_1');

  orch.setSolo(uids[0], true);
  orch.setAutoFleet(uids[0], true);
  const seek = await orch.seekFleet({ tc: take.startTc });
  assert.equal(deckSnap(orch, uids[0]).solo, false, 'rejoined before the seek');
  const entry = seek.results.find((r) => r.uniqueId === uids[0]);
  assert.ok(entry, 'the rejoining deck is in the seek set');
  assert.equal(entry.ok, true, 'and the seek is frame-exact after rejoin');
});

test('auto-fleet defaults ON — a solo deck rejoins at record-start without an explicit toggle (R-29)', async (t) => {
  const { orch, uids } = await bootOrchestrator(t);
  orch.setSolo(uids[0], true);
  assert.equal(orch.isAutoFleet(orch._findSession(uids[0])), true, 'unset auto-fleet reads ON');

  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  assert.equal(rec.rolledCount, 3, 'the solo deck rejoined and participates');
  assert.equal(deckSnap(orch, uids[0]).autoFleet, true, 'the snapshot reports the default');
  await sleep(300);
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();

  // An explicit opt-out is authoritative: the deck stays masked.
  orch.setSolo(uids[0], true);
  orch.setAutoFleet(uids[0], false);
  const rec2 = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 2 });
  assert.equal(rec2.rolledCount, 2, 'explicit auto-fleet false keeps the deck solo');
  assert.equal(deckSnap(orch, uids[0]).solo, true, 'the opted-out deck stays solo');
  await sleep(300);
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
});

test('pre-take gate spread is participant-scoped — a diverged solo TC cannot abort the take (finding 5)', async (t) => {
  const { fleet, orch, uids } = await bootOrchestrator(t, { decks: 3 });
  orch.setSolo(uids[0], true);
  orch.setAutoFleet(uids[0], false); // stay solo for this test
  fleet.decks[0].offsetTimecode(180); // ~3 s at 60 fps — advancing but diverged

  // coldStart forces the two-sample path — the one that read the monitor's
  // global spread (the manifesting bug: the freshness rollup freezes on
  // spread failure and would mask it). The verdict is over the take's decks.
  const rec = await orch.recordAll({
    event: 'ev', round: 'r', match: 1, take: 1, coldStart: true, fullGateGapMs: 150,
  });
  assert.equal(rec.ok, true, `the diverged solo deck must not abort the take: ${rec.gate?.reason}`);
  assert.equal(rec.rolledCount, 2, 'the two participants roll');
  assert.equal(rec.gate.mode, 'full', 'the gate ran the two-sample path');
  assert.ok(rec.gate.spreadSec === null || rec.gate.spreadSec < 1,
    `participant spread must stay inside tolerance, got ${rec.gate.spreadSec}`);
  await sleep(300);
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
});
