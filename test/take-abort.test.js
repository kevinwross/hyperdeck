// Review finding 2 regression: a fleet take that fails to roll on ANY deck
// is ABORTED — terminal and persisted like every other take transition —
// never left as a RECORDING zombie. The fleet never enters RECORDING for a
// dead take, the next recordAll is not shadowed by it, stopAll does not
// finalize it, and tag capture has nothing to attach to. Fake fleet, every
// deck refuses the roll.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';
import { TAKE_STATUS, TakeManager } from '../src/daemon/take-manager.js';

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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-abort-'));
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

test('a zero-roll take is ABORTED: the fleet never enters RECORDING and the abort persists', async (t) => {
  const { fleet, orch, eventStore } = await bootOrchestrator(t);
  for (const d of fleet.decks) d.setFaults({ refuseRecord: true });

  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  assert.equal(rec.ok, false);
  assert.equal(rec.rolledCount, 0);
  assert.equal(rec.take.status, TAKE_STATUS.ABORTED);
  assert.equal(orch.fleetMode, 'IDLE', 'a take that never rolled does not put the fleet in RECORDING');
  assert.equal(orch.takeManager.activeTake, null, 'the aborted take never occupies the active-take slot');

  const take = orch.takeManager.takes.get('ev_r_1_1');
  assert.equal(take.status, TAKE_STATUS.ABORTED);
  assert.ok(take.endedAt, 'the abort stamps an end time like every terminal transition');
  assert.ok(take.decks.every((d) => d.anomaly), 'every refusing deck keeps its roll-failure anomaly');

  // Tag attachment skips it: with no live take, capture refuses by name.
  await assert.rejects(orch.captureTag({ label: 'x' }), /no take to tag/);

  const events = await eventStore.readAll('test-event');
  const aborted = events.find((e) => e.type === 'take-aborted');
  assert.ok(aborted, 'the abort persists as a decision event, like every other take transition');
  assert.match(aborted.payload.reason, /no deck confirmed the roll/);
  assert.ok(!events.some((e) => e.type === 'take-stopped' || e.type === 'take-verified'),
    'a dead take is never finalized or verified');
});

test('an aborted take does not shadow the next recording, and stopAll leaves it terminal', async (t) => {
  const { fleet, orch, eventStore } = await bootOrchestrator(t);
  for (const d of fleet.decks) d.setFaults({ refuseRecord: true });
  await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  for (const d of fleet.decks) d.setFaults({ refuseRecord: false });

  // The zombie would have shadowed this roll before the fix: the next real
  // take rolls, enters RECORDING, and owns the active-take slot.
  const rec2 = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 2 });
  assert.equal(rec2.ok, true);
  assert.equal(rec2.rolledCount, 3);
  assert.equal(orch.fleetMode, 'RECORDING');
  assert.equal(orch.takeManager.activeTake?.takeName, 'ev_r_1_2');

  await sleep(300);
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();

  // stopAll finalized the live take — the aborted one stays terminal.
  assert.equal(orch.takeManager.takes.get('ev_r_1_1').status, TAKE_STATUS.ABORTED,
    'the aborted take is never finalized by stopAll');
  assert.ok([TAKE_STATUS.VERIFIED, TAKE_STATUS.DEGRADED].includes(orch.takeManager.takes.get('ev_r_1_2').status),
    'the live take settles normally');

  const events = await eventStore.readAll('test-event');
  const stoppedNames = events.filter((e) => e.type === 'take-stopped').map((e) => e.payload.takeName);
  assert.deepEqual(stoppedNames, ['ev_r_1_2'], 'only the live take was stopped/finalized');
});

test('replay keeps an aborted take terminal — a restart never revives it as in-flight', async (t) => {
  const { fleet, orch, eventStore } = await bootOrchestrator(t, { decks: 2 });
  for (const d of fleet.decks) d.setFaults({ refuseRecord: true });
  await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });

  const events = await eventStore.readAll('test-event');
  const tm = new TakeManager({ eventStore, eventId: 'test-event', readClips: async () => [] });
  tm.loadFromEvents(events);
  const replayed = tm.takes.get('ev_r_1_1');
  assert.equal(replayed.status, TAKE_STATUS.ABORTED, 'the replayed take stays terminal');
  assert.equal(tm.activeTake, null, 'a replayed abort never shadows the next take');
  await assert.rejects(tm.reVerify('ev_r_1_1'), /aborted/, 're-verify refuses a take that never rolled');
  await assert.rejects(tm.abortTake('ev_r_1_1', 'again'), /cannot abort/, 'abort owns RECORDING takes only');
});