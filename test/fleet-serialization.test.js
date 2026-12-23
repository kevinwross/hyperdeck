// Finding 18: fleet-level serialization — two concurrent recordAll calls must
// not both enter the gate (the second used to die on the internal take-exists
// error). One mutating roll at a time; the lock releases when the roll settles.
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

async function bootOrchestrator(t, { decks = 2, monitorIntervalMs = 200 } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-ser-'));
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
  return { orch, eventStore };
}

test('a concurrent recordAll is refused cleanly, not by the internal take-exists error', async (t) => {
  const { orch } = await bootOrchestrator(t);

  const [first, second] = await Promise.allSettled([
    orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 }),
    orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 2 }),
  ]);
  assert.equal(first.status, 'fulfilled', 'the first roll proceeds');
  assert.equal(second.status, 'rejected', 'the concurrent roll is refused');
  assert.match(
    second.reason.message,
    /fleet operation in progress/,
    'the refusal names the in-progress operation, not take-exists',
  );
  assert.doesNotMatch(second.reason.message, /take already exists/);
  assert.equal(orch.fleetMode, 'RECORDING', 'the winning roll owns the mode');

  // The lock released with the settled roll: the mode guard now owns refusals.
  const third = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 3 })
    .then(() => null, (e) => e);
  assert.match(third.message, /already RECORDING/);

  await orch.stopAll({ verifyDelayMs: 50 });
});

test('the lock releases after a refused roll settles, so a later roll is not blocked', async (t) => {
  const { orch } = await bootOrchestrator(t);

  const [first, second] = await Promise.allSettled([
    orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 }),
    orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 2 }),
  ]);
  assert.equal(second.reason.message.includes('in progress'), true);
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();

  // Fleet back to IDLE: a fresh roll must pass the lock (and the mode guards).
  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 3 });
  assert.equal(rec.ok, true, 'a roll after the lock released succeeds');
  await orch.stopAll({ verifyDelayMs: 50 });
});
