// Review finding 5 regression: the R-40 freshness rollup (lastLockstepAt)
// reflects GATE PARTICIPANTS only — the orchestrator registers solo decks
// as non-participants, so one unhealthy/diverged solo deck never blocks the
// freshness timestamp and a record rides the freshness gate instead of
// paying the full two-sample gate (R-40 latency). A diverged PARTICIPANT
// still blocks freshness (the silent-desync abort semantics survive), and
// the single-deck fleet's vacuous-spread case still holds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';
import { HEALTH } from '../src/daemon/tc-monitor.js';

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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-fresh-'));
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

test('an unhealthy solo deck never blocks freshness — the record uses the freshness gate', async (t) => {
  const { fleet, orch, uids } = await bootOrchestrator(t);
  orch.setSolo(uids[0], true);
  orch.setAutoFleet(uids[0], false); // stay solo for this test
  fleet.decks[0].freezeTimecode();
  await waitFor(() => {
    const e = orch.monitor.snapshot().decks.find((d) => d.uniqueId === uids[0]);
    return e && e.health === HEALTH.FROZEN;
  });

  // The frozen deck is outside the gate's participant set: the freshness
  // timestamp keeps refreshing. Before the fix it pinned here (the whole-
  // fleet rollup refused to verify lockstep) and every record paid the
  // full two-sample gate.
  const pinned = orch.monitor.snapshot().lastLockstepAt;
  await waitFor(() => orch.monitor.snapshot().lastLockstepAt > pinned, { timeout: 4000 });
  assert.ok(orch.monitor.isFresh(2000), 'a frozen solo deck does not age the fleet out of freshness');

  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  assert.equal(rec.gate.mode, 'freshness', 'the record rides the freshness gate, not the full gate');
  assert.equal(rec.ok, true);
  assert.equal(rec.rolledCount, 2, 'the solo deck is masked from the fan-out');
  assert.deepEqual(rec.gate.badDecks, [], 'the frozen solo deck is not a participant, so not bad');

  await sleep(300);
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
  fleet.decks[0].unfreezeTimecode();
});

test('a diverged participant still blocks freshness — the full gate takes over', async (t) => {
  const { fleet, orch } = await bootOrchestrator(t);
  // 5 s of chain divergence while the deck keeps advancing: the
  // silent-desync signature. No solo decks here — every deck is a gate
  // participant, so the rollup must still refuse to verify lockstep.
  fleet.decks[1].offsetTimecode(5 * 60);
  await waitFor(() => !orch.monitor.isFresh(2000), { timeout: 8000 });

  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1, fullGateGapMs: 200 });
  assert.equal(rec.gate.mode, 'full');
  assert.equal(rec.gate.verdict, 'abort', 'a diverged participant aborts by default (D-1 spread tier)');
  assert.match(rec.gate.reason, /spread/i);
  await orch.takeManager.settle();
});

test('a single-deck fleet keeps the vacuous-spread semantics: its own health is the lockstep statement', async (t) => {
  const { fleet, orch } = await bootOrchestrator(t, { decks: 1 });
  await waitFor(() => orch.monitor.isFresh(2000));

  fleet.decks[0].freezeTimecode();
  await waitFor(() => {
    const e = orch.monitor.snapshot().decks[0];
    return e && e.health === HEALTH.FROZEN;
  });
  await waitFor(() => !orch.monitor.isFresh(2000), { timeout: 4000 });
  fleet.decks[0].unfreezeTimecode();
  await waitFor(() => orch.monitor.isFresh(2000), { timeout: 4000 });
});