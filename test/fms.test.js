// T5.3: the FMS seam (D-11 / R-25 / R-36) — the mock match-start
// auto-starts a take with match scoping; match-stop re-arms the post-roll
// countdown; duplicates / out-of-sequence events are ignored; disarm
// reverts to manual. Fake-fleet + in-process mock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';
import { FmsAdapter } from '../src/daemon/fms-adapter.js';
import { FmsMock } from '../src/daemon/fms-mock.js';
import { TAKE_STATUS } from '../src/daemon/take-manager.js';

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

async function bootFms(t, { postRollSec = 0 } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-fms-'));
  const fleet = await startFakeFleet({ decks: 3 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });
  const orch = new FleetOrchestrator({
    roster, mode: 'simulate', eventStore, eventId: 'test-event', monitorIntervalMs: 200,
  });
  await orch.start();
  const adapter = new FmsAdapter({ orchestrator: orch, event: 'fms_ev', postRollSec, verifyDelayMs: 50 });
  orch.fmsAdapter = adapter;
  const mock = new FmsMock(adapter);
  t.after(async () => {
    await orch.stop();
    await fleet.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await waitFor(() => orch.monitor.isFresh(2000));
  return { orch, adapter, mock, uids: fleet.decks.map((d) => d.uniqueId) };
}

test('mock match-start auto-starts a take with match scoping; duplicates ignored (D-11)', async (t) => {
  const { orch, adapter, mock } = await bootFms(t);
  adapter.setArmed(true);

  const started = await mock.matchStart(7, 'qualif');
  assert.equal(started.ok, true);
  assert.equal(started.rolledCount, 3, 'the FMS trigger rolled the fleet');
  const take = orch.takeManager.takes.get(started.takeName);
  assert.equal(take.matchId, '7', 'the match identity drives scoping (R-36)');

  // A tag captured during the FMS take is scoped to that match (R-20).
  const tag = await orch.captureTag({ label: 'fms goal' });
  assert.ok(orch.tagManager.list({ match: '7' }).some((tg) => tg.id === tag.tag.id));
  assert.equal(orch.tagManager.list({ match: '8' }).length, 0);

  // Duplicate match-start while rolling → ignored, no second take.
  const takesBefore = orch.takeManager.takes.size;
  const dup = await mock.matchStart(7, 'qualif');
  assert.equal(dup.ignored, 'duplicate');
  assert.equal(orch.takeManager.takes.size, takesBefore);

  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
});

test('match-stop re-arms the post-roll countdown; a re-arming start cancels the stop', async (t) => {
  const { orch, adapter, mock } = await bootFms(t, { postRollSec: 1 });
  adapter.setArmed(true);
  const started = await mock.matchStart(8, 'final');
  assert.equal(started.ok, true);

  // Stop defers by postRollSec — the take keeps rolling (plan §7 MENU).
  const stopped = await mock.matchStop(8);
  assert.equal(stopped.postRoll, 1);
  assert.equal(adapter.snapshot().postRollPending, true);
  assert.equal(orch.fleetMode, 'RECORDING');

  // Re-arm: the same match lives on → the pending stop is cancelled.
  const rearmed = await mock.matchStart(8, 'final');
  assert.equal(rearmed.ignored, 'post-roll re-armed');
  assert.equal(adapter.snapshot().postRollPending, false);
  assert.equal(orch.fleetMode, 'RECORDING');

  // Stop again; let the countdown run out this time.
  await mock.matchStop(8);
  await waitFor(() => adapter.snapshot().takeName === null, { timeout: 5000 });
  assert.equal(orch.fleetMode, 'IDLE');
  await orch.takeManager.settle();
  const take = orch.takeManager.takes.get(started.takeName);
  assert.ok([TAKE_STATUS.VERIFIED, TAKE_STATUS.DEGRADED].includes(take.status));
});

test('out-of-sequence and idle stops are ignored; a different match while rolling is refused', async (t) => {
  const { orch, adapter, mock } = await bootFms(t);
  adapter.setArmed(true);
  // Nothing rolling (armed, but no take).
  assert.equal((await mock.matchStop(99)).ignored, 'not rolling');

  const started = await mock.matchStart(9, 'q');
  assert.equal(started.ok, true);

  // Out-of-sequence stop (a match that is not rolling) → ignored.
  assert.equal((await mock.matchStop(10)).ignored, 'out-of-sequence');
  // A different match start while 9 rolls → refused (operator stops first).
  const refused = await mock.matchStart(10, 'q');
  assert.equal(refused.refused, 'different match rolling');
  assert.equal(orch.takeManager.takes.size, 1);

  await mock.matchStop(9);
  assert.equal(adapter.snapshot().takeName, null);
  await orch.takeManager.settle();
});

test('disarmed adapter ignores notifications; disarm cancels post-roll but the take keeps rolling', async (t) => {
  const { orch, adapter, mock } = await bootFms(t, { postRollSec: 1 });
  // Disarmed by default (R-25: FMS is armed explicitly).
  assert.equal((await mock.matchStart(5)).ignored, 'disarmed');

  adapter.setArmed(true);
  const started = await mock.matchStart(5, 'r');
  assert.equal(started.ok, true);
  await mock.matchStop(5);
  assert.equal(adapter.snapshot().postRollPending, true);

  // Disarm mid-post-roll: the stop is cancelled; the manual path takes over.
  adapter.setArmed(false);
  assert.equal(adapter.snapshot().postRollPending, false);
  assert.equal(orch.fleetMode, 'RECORDING', 'the in-flight take keeps rolling until the operator stops it');
  assert.equal((await mock.matchStop(5)).ignored, 'disarmed');

  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
});