// Review finding 3 regression: a null tcMasterDeckId (the shipped settings
// default) or one pointing at a removed deck keeps the fallback WORKING —
// the record proceeds, tags anchor to the first roster deck — but the
// master-abort tier's loss is explicit, never silent: a warn-level log at
// the gate and at tag anchoring, the gate result's masterTier, and the
// snapshot's tcMaster block. A configured, live master says nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeFleet, fakeUniqueId } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';
import { createLogger } from '../src/daemon/log.js';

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

async function bootOrchestrator(t, { decks = 2, tcMasterDeckId = null } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-master-'));
  const fleet = await startFakeFleet({ decks });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });
  const logLines = [];
  const logger = createLogger({ level: 'info', stream: { write: (s) => logLines.push(s) } });
  const orch = new FleetOrchestrator({
    roster, mode: 'simulate', eventStore, eventId: 'test-event', tcMasterDeckId, monitorIntervalMs: 200, logger,
  });
  await orch.start();
  t.after(async () => {
    await orch.stop();
    await fleet.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await waitFor(() => orch.monitor.isFresh(2000));
  const warns = () => logLines.map((l) => JSON.parse(l)).filter((r) => r.level === 'warn');
  return { fleet, orch, eventStore, warns, uids: fleet.decks.map((d) => d.uniqueId) };
}

test('null TC master (the shipped default): warns, flags snapshot + gate, record proceeds', async (t) => {
  const { orch, warns } = await bootOrchestrator(t, { tcMasterDeckId: null });

  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  assert.equal(rec.ok, true, 'the fallback never refuses to record (Kevin, 2026-12-23)');
  assert.match(rec.gate.masterTier, /^inactive/, 'the gate result carries the inactive master tier');
  assert.match(rec.gate.masterTier, /unconfigured/);

  const snap = orch.snapshot();
  assert.equal(snap.tcMaster.configured, false);
  assert.equal(snap.tcMaster.active, false);
  assert.match(snap.tcMaster.reason, /unconfigured/);

  const w = warns();
  assert.ok(w.some((r) => r.category === 'gate' && /master tier inactive/.test(r.message)),
    'the gate warns on every roll while the master tier is inactive');
  assert.ok(w.some((r) => r.category === 'tag' && /falls back to the first roster deck/.test(r.message)),
    'tag anchoring warns on its deliberate fallback');

  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
});

test('stale TC master uid (deck removed): same loud fallback — warn, flag, record proceeds', async (t) => {
  const { orch, warns } = await bootOrchestrator(t, { tcMasterDeckId: '02:00:00:DE:AD:BE:EF' });

  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  assert.equal(rec.ok, true);
  assert.match(rec.gate.masterTier, /stale/);

  const snap = orch.snapshot();
  assert.equal(snap.tcMaster.configured, true, 'the id IS configured — it just no longer resolves');
  assert.equal(snap.tcMaster.active, false);
  assert.match(snap.tcMaster.reason, /does not resolve/);

  const w = warns();
  assert.ok(w.some((r) => r.category === 'gate' && /master tier inactive/.test(r.message)));
  assert.ok(w.some((r) => r.category === 'tag' && /falls back to the first roster deck/.test(r.message)));

  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
});

test('configured live master: no master warning, tier active, snapshot flag clean', async (t) => {
  const { orch, warns } = await bootOrchestrator(t, { tcMasterDeckId: fakeUniqueId(0) });

  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  assert.equal(rec.ok, true);
  assert.equal(rec.gate.masterTier, 'active');

  const snap = orch.snapshot();
  assert.equal(snap.tcMaster.configured, true);
  assert.equal(snap.tcMaster.active, true);
  assert.equal(snap.tcMaster.reason, null);

  assert.ok(!warns().some((r) => /master tier inactive|falls back to the first roster deck/.test(r.message)),
    'a configured master that resolves to a live deck says nothing');

  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
});