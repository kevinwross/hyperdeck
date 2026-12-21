// R-55 / T6.5: guarded fleet-format — typed confirmation, IDLE-only, the
// two-step token protocol per deck; clips clear with the disk; the decision
// persists like any audit record. Destructive by nature, so the guards are
// the feature: everything else refuses loudly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDaemon } from '../src/daemon/index.js';

async function boot(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-format-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const a = await startDaemon({ mode: 'simulate', apiPort: 0, decks: 2, dataDir: dir });
  t.after(() => a.stop());
  return a;
}

test('format refuses without the typed confirmation and outside IDLE', async (t) => {
  const a = await boot(t);
  await assert.rejects(a.orchestrator.maintenanceFormat({ confirm: 'yes' }), /FORMAT/);
  await a.orchestrator.recordAll({ event: 'ev', round: 'r', match: 1, commandedDurationSec: 0.5 });
  await assert.rejects(a.orchestrator.maintenanceFormat({ confirm: 'FORMAT' }), /IDLE/);
  await a.orchestrator.stopAll({ verifyDelayMs: 50 });
  await a.orchestrator.takeManager.settle();
});

test('IDLE format confirms every deck, clears the clips, and persists the decision', async (t) => {
  const a = await boot(t);
  await a.orchestrator.recordAll({ event: 'ev', round: 'r', match: 1, commandedDurationSec: 0.5 });
  await a.orchestrator.stopAll({ verifyDelayMs: 50 });
  await a.orchestrator.takeManager.settle();
  assert.ok(a.fakeFleet.decks.every((d) => d.clips.length > 0), 'clips exist before the format');

  const res = await a.orchestrator.maintenanceFormat({ confirm: 'FORMAT' });
  assert.equal(res.ok, true);
  assert.equal(res.results.length, 2);
  assert.ok(res.results.every((r) => r.prepared && r.confirmed && !r.error), 'both decks ran the two-step protocol');
  assert.ok(a.fakeFleet.decks.every((d) => d.clips.length === 0), 'the disks are gone with the clips');

  const persisted = await a.eventStore.readAll(a.orchestrator.eventId);
  assert.ok(persisted.some((e) => e.type === 'fleet-format'), 'the decision is persisted like any audit record');
});

test('POST /api/fleet/format drives the guarded path over HTTP', async (t) => {
  const a = await boot(t);
  const bad = await fetch(`http://127.0.0.1:${a.addr.port}/api/fleet/format`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: 'no' }),
  });
  assert.ok(bad.status >= 400, 'a missing typed confirmation is refused loudly');
  const ok = await fetch(`http://127.0.0.1:${a.addr.port}/api/fleet/format`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: 'FORMAT' }),
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.ok, true);
});