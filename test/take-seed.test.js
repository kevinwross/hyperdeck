// Take-name uniqueness across daemon sessions (Kevin field report
// 2026-12-09): take numbering resets per session while the event log
// persists, so a restart reused take names and persisted tags landed under
// the new session's take (mixed sessions in one node). The start() seed
// lifts the counter past the highest persisted take for the match context.
// Startup replay (field round 4, 2026-12-09) rebuilds persisted verified /
// stopped takes from the event log; adopting a take still RECORDING at
// restart stays M6/T6.1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';
import { startDaemon } from '../src/daemon/index.js';
import { dumpFixture } from '../tools/fixture.js';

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

const settings = { eventName: 'ev', roundPrefix: 'r', matchNumber: 1, autoStopDurationSec: 0 };

test('fixture dump/load reproduces field state: takes, tags, and take seeding (task-19)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-fixture-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // Session A: roll a real take, settle it, dump the bundle.
  const a = await startDaemon({ mode: 'simulate', apiPort: 0, decks: 2, dataDir: path.join(dir, 'a') });
  const rec = await a.orchestrator.recordAll({ event: 'ev', round: 'r', match: 1, take: 1, commandedDurationSec: 0.5 });
  assert.equal(rec.ok, true);
  await a.orchestrator.stopAll({ verifyDelayMs: 50 });
  await a.orchestrator.takeManager.settle();
  const takeName = rec.take.takeName;
  const takeA = a.orchestrator.takeManager.takes.get(takeName);
  // Settings carry the match context so session B seeds past the replayed
  // take (take-seed contract) rather than reusing ev_r_1_1.
  const dump = await dumpFixture({
    eventStore: a.eventStore,
    eventId: a.orchestrator.eventId,
    settings: { eventName: 'ev', roundPrefix: 'r', matchNumber: 1, autoStopDurationSec: 0 },
    file: path.join(dir, 'fixture.json'),
  });
  assert.ok(dump.records >= 4, 'the bundle carries the take/tag/gate events');
  await a.stop();

  // Session B boots from the fixture: state replays, seeding works.
  const b = await startDaemon({ mode: 'simulate', apiPort: 0, decks: 2, dataDir: path.join(dir, 'b'), fixture: path.join(dir, 'fixture.json') });
  t.after(() => b.stop());
  const takeB = b.orchestrator.takeManager.takes.get(takeName);
  assert.ok(takeB, 'the recorded take replays from the fixture');
  assert.equal(takeB.status, takeA.status);
  assert.equal(takeB.startTc, takeA.startTc);
  assert.ok(
    b.orchestrator.tagManager.list({}).some((tag) => tag.label === 'Start'),
    'the automatic Start tag replays too'
  );
  // Take numbering seeds past the replayed take (the take-seed contract).
  const rec2 = await b.orchestrator.recordAll({ event: 'ev', round: 'r', match: 1 });
  assert.ok(rec2.take.takeName.endsWith('_2'), `seeding continues past the fixture take (got ${rec2.take.takeName})`);
  await b.orchestrator.stopAll({ verifyDelayMs: 50 });
  await b.orchestrator.takeManager.settle();
});

test('a restarted daemon seeds the take counter past persisted take names', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-seed-'));
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });

  // Session 1: one take rolls and persists as ev_r_1_1.
  const orch1 = new FleetOrchestrator({
    roster, mode: 'simulate', eventStore, eventId: 'seed-test', monitorIntervalMs: 200, settings,
  });
  await orch1.start();
  await waitFor(() => orch1.monitor.isFresh(2000));
  const rec = await orch1.recordAll({ commandedDurationSec: 0.5 });
  assert.equal(rec.ok, true);
  assert.equal(rec.take.takeName, 'ev_r_1_1');
  // Let the take run its commanded duration — on the take's own clock, not
  // a fixed sleep, so the beat is a state-derived lower bound.
  const take1 = orch1.takeManager.takes.get(rec.take.takeName);
  await waitFor(() => Date.now() - Date.parse(take1.startedAt) >= 500, { timeout: 10000 });
  await orch1.stopAll({ verifyDelayMs: 50 });
  await orch1.takeManager.settle();
  await orch1.stop();

  // Session 2 (same event log): the counter must start past the persisted
  // take, so the next take is ev_r_1_2 — not a name collision.
  const orch2 = new FleetOrchestrator({
    roster, mode: 'simulate', eventStore, eventId: 'seed-test', monitorIntervalMs: 200, settings,
  });
  await orch2.start();
  await waitFor(() => orch2.monitor.isFresh(2000));
  assert.equal(orch2.matchState.take, 2, 'counter seeded past the persisted take');
  const rec2 = await orch2.recordAll({ commandedDurationSec: 0.5 });
  assert.equal(rec2.ok, true);
  assert.equal(rec2.take.takeName, 'ev_r_1_2', 'second session takes the next free name');
  const take2 = orch2.takeManager.takes.get(rec2.take.takeName);
  await waitFor(() => Date.now() - Date.parse(take2.startedAt) >= 500, { timeout: 10000 });
  await orch2.stopAll({ verifyDelayMs: 50 });
  await orch2.takeManager.settle();

  // The persisted take names are distinct — tags stay associated with the
  // session that captured them.
  const persisted = (await eventStore.readAll('seed-test'))
    .filter((r) => r.type === 'take-created')
    .map((r) => r.payload.takeName);
  assert.deepEqual(persisted, ['ev_r_1_1', 'ev_r_1_2']);

  await orch2.stop();
  await fleet.stop();
  await fs.rm(dir, { recursive: true, force: true });
});

test('startup replay rebuilds verified takes from the event log', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-replay-'));
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });

  // Session 1: one take rolls, stops, verifies as ev_r_1_1.
  const orch1 = new FleetOrchestrator({
    roster, mode: 'simulate', eventStore, eventId: 'replay-test', monitorIntervalMs: 200, settings,
  });
  await orch1.start();
  await waitFor(() => orch1.monitor.isFresh(2000));
  const rec = await orch1.recordAll({ commandedDurationSec: 0.5 });
  assert.equal(rec.ok, true);
  const take1 = orch1.takeManager.takes.get(rec.take.takeName);
  await waitFor(() => Date.now() - Date.parse(take1.startedAt) >= 500, { timeout: 10000 });
  await orch1.stopAll({ verifyDelayMs: 50 });
  await orch1.takeManager.settle();
  await orch1.stop();

  // Session 2 boot: the replay must rebuild the verified take, including
  // its startTc, per-deck readback, and the durationFrames readout.
  const orch2 = new FleetOrchestrator({
    roster, mode: 'simulate', eventStore, eventId: 'replay-test', monitorIntervalMs: 200, settings,
  });
  orch2.takeManager.loadFromEvents(await eventStore.readAll('replay-test'));
  const take = orch2.takeManager.takes.get('ev_r_1_1');
  assert.ok(take, 'the persisted take must be rebuilt');
  assert.equal(take.status, 'verified');
  assert.ok(take.startTc, 'rebuilt take must carry its start TC');
  const frames = take.decks.map((d) => d.frameCount).filter((n) => Number.isFinite(n));
  assert.ok(frames.length > 0, 'rebuilt decks must carry verified frame counts');
  assert.equal(take.durationFrames, Math.max(...frames), 'durationFrames = max verified frame count');
  assert.ok(take.decks.every((d) => d.file), 'rebuilt decks must carry their verified file names');

  // A take whose verify never persisted must not claim verified.
  orch2.takeManager.loadFromEvents([
    { type: 'take-created', ts: '2026-12-09T00:00:00.000Z', payload: { takeName: 'ev_r_1_9', matchId: '1', decks: [] } },
    { type: 'take-stopped', ts: '2026-12-09T00:00:01.000Z', payload: { takeName: 'ev_r_1_9', endedAt: '2026-12-09T00:00:01.000Z' } },
  ]);
  assert.equal(orch2.takeManager.takes.get('ev_r_1_9').status, 'finalizing',
    'an unverified stopped take stays finalizing');

  await fleet.stop();
  await fs.rm(dir, { recursive: true, force: true });
});
