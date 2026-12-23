// R-42 / T6.2: a failed stop is retried a bounded number of times, then
// escalates to a persisted alarm with a visible STILL RECORDING state; a
// clean stop clears it. Fault injection (refuseStop) stands in for a lost
// `stop` (findings §4) without hardware.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDaemon } from '../src/daemon/index.js';

test('stop failure retries, escalates to a persisted alarm, and clears on a clean stop', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-r42-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const a = await startDaemon({ mode: 'simulate', apiPort: 0, decks: 2, dataDir: dir });
  t.after(() => a.stop());
  const events = [];
  a.orchestrator.on('fleet-event', (e) => events.push(e));
  for (const d of a.fakeFleet.decks) d.setFaults({ refuseStop: true });

  const rec = await a.orchestrator.recordAll({ event: 'ev', round: 'r', match: 1, commandedDurationSec: 0.5 });
  assert.equal(rec.ok, true);

  const stop = await a.orchestrator.stopAll({ verifyDelayMs: 50 });
  assert.ok(stop.stillRecording.length > 0, 'the refusing decks stay flagged');

  const alarms = events.filter((e) => e.type === 'stop-failure-alarm');
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].attempts, 3, 'one pass plus two retries');
  assert.deepEqual(alarms[0].uniqueIds, stop.stillRecording);

  // The alarm survives the WS channel: persisted as a decision event.
  const persisted = await a.eventStore.readAll(a.orchestrator.eventId);
  assert.ok(persisted.some((e) => e.type === 'stop-failure-alarm'), 'the alarm is persisted');

  // Visible state on the snapshot (deck cards read it).
  const snap = a.orchestrator.snapshot();
  assert.ok(snap.stopFailure, 'snapshot carries the STILL RECORDING state');
  assert.deepEqual(snap.stopFailure.uniqueIds, stop.stillRecording);

  // A clean stop clears the visible state.
  for (const d of a.fakeFleet.decks) d.setFaults({ refuseStop: false });
  const stop2 = await a.orchestrator.stopAll({ verifyDelayMs: 50 });
  assert.deepEqual(stop2.stillRecording, []);
  assert.equal(a.orchestrator.snapshot().stopFailure, null, 'a clean stop clears the alarm state');
});

test('a failed stop keeps the fleet mode honest — no IDLE claim while a deck rolls (finding 16)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-r42-mode-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const a = await startDaemon({ mode: 'simulate', apiPort: 0, decks: 2, dataDir: dir });
  t.after(() => a.stop());
  for (const d of a.fakeFleet.decks) d.setFaults({ refuseStop: true });

  const rec = await a.orchestrator.recordAll({ event: 'ev', round: 'r', match: 1, commandedDurationSec: 0.5 });
  assert.equal(rec.ok, true);
  assert.equal(a.orchestrator.fleetMode, 'RECORDING');

  const stop = await a.orchestrator.stopAll({ verifyDelayMs: 50 });
  assert.ok(stop.stillRecording.length > 0, 'the refusing decks stay flagged');
  assert.equal(a.orchestrator.fleetMode, 'RECORDING', 'a still-rolling fleet is not IDLE');

  // A clean stop is the only path back to IDLE.
  for (const d of a.fakeFleet.decks) d.setFaults({ refuseStop: false });
  const stop2 = await a.orchestrator.stopAll({ verifyDelayMs: 50 });
  assert.deepEqual(stop2.stillRecording, []);
  assert.equal(a.orchestrator.fleetMode, 'IDLE', 'a clean stop returns the fleet to IDLE');
});
