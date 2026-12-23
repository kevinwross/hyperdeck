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

test('format refuses while a solo deck is recording — fleetMode cannot hide a roll (finding 2)', async (t) => {
  const a = await boot(t);
  const uids = a.fakeFleet.decks.map((d) => d.uniqueId);
  a.orchestrator.setSolo(uids[0], true);
  a.orchestrator.setAutoFleet(uids[0], false);
  assert.equal(a.orchestrator.fleetMode, 'IDLE', 'a solo roll does not move the fleet rollup');
  const soloRec = await a.orchestrator.deckControl(uids[0], 'record', { clipName: 'solo_own' });
  assert.equal(soloRec.result.rolled, true);
  assert.equal(a.orchestrator.snapshot().decks.find((d) => d.uniqueId === uids[0]).recording, true);

  await assert.rejects(
    a.orchestrator.maintenanceFormat({ confirm: 'FORMAT' }),
    /recording|stop failure/i,
    'a recording deck blocks the format even while the fleet reads IDLE',
  );

  // A clean stop (R-31 reaches every deck) reopens the guarded path.
  await a.orchestrator.stopAll({ verifyDelayMs: 50 });
  const res = await a.orchestrator.maintenanceFormat({ confirm: 'FORMAT' });
  assert.equal(res.ok, true);
});

test('format validates filesystem + volume before touching any deck (finding 10)', async (t) => {
  const a = await boot(t);
  await a.orchestrator.recordAll({ event: 'ev', round: 'r', match: 1, commandedDurationSec: 0.5 });
  await a.orchestrator.stopAll({ verifyDelayMs: 50 });
  await a.orchestrator.takeManager.settle();
  assert.ok(a.fakeFleet.decks.every((d) => d.clips.length > 0), 'clips exist before the refused formats');

  // Ethernet protocol literals, case-exact — the REST `ExFAT`/`HFS` spelling
  // is a different surface and is refused on this wire.
  await assert.rejects(a.orchestrator.maintenanceFormat({ confirm: 'FORMAT', filesystem: 'ExFAT' }), /filesystem/i);
  await assert.rejects(a.orchestrator.maintenanceFormat({ confirm: 'FORMAT', filesystem: 'FAT32' }), /filesystem/i);
  // Volume rides `name: {volume}` — non-empty, ≤64 chars, no control chars,
  // no ':' (which would terminate the parameter value).
  await assert.rejects(a.orchestrator.maintenanceFormat({ confirm: 'FORMAT', volume: '' }), /volume/i);
  await assert.rejects(a.orchestrator.maintenanceFormat({ confirm: 'FORMAT', volume: 'a'.repeat(65) }), /volume/i);
  await assert.rejects(a.orchestrator.maintenanceFormat({ confirm: 'FORMAT', volume: 'bad\u0001name' }), /volume/i);
  await assert.rejects(a.orchestrator.maintenanceFormat({ confirm: 'FORMAT', volume: 'a:b' }), /volume/i);

  assert.ok(a.fakeFleet.decks.every((d) => d.clips.length > 0), 'the bad requests never reached the decks');
});

test('format derives the 1-based slot id from the active disk — never guesses 0 (finding 10)', async (t) => {
  const a = await boot(t);
  const sessions = [...a.orchestrator.sessions.values()];
  assert.equal(sessions[0].state?.media?.activeIndex, 0, 'the active-disk read populated state.media');

  const res = await a.orchestrator.maintenanceFormat({ confirm: 'FORMAT' });
  assert.equal(res.ok, true, `slot derivation: ${JSON.stringify(res.results)}`);

  // A deck with no active disk refuses loudly instead of guessing slot 0.
  sessions[1].state.media.activeIndex = null;
  const res2 = await a.orchestrator.maintenanceFormat({ confirm: 'FORMAT' });
  assert.equal(res2.ok, false, 'the broken deck fails the fleet result');
  const broken = res2.results.find((r) => r.uniqueId === sessions[1].state.uniqueId);
  assert.match(broken.error, /slot|active disk/i);
  const healthy = res2.results.find((r) => r.uniqueId === sessions[0].state.uniqueId);
  assert.equal(healthy.confirmed, true, 'the healthy deck still formats (policy b)');
});
