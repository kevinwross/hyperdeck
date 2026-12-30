// Review finding 10 regression: the solo deckControl record path sanitizes
// clipName exactly like the fleet path (naming.js UNSAFE collapse — the
// route is unauthenticated in v1, D-24, so filesystem-hostile names must
// never reach the deck's file naming from a LAN client). The empty-name
// refusal survives sanitization, and the sanitized name is what the deck
// is actually commanded and files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';

async function bootOrchestrator(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-solo-name-'));
  const fleet = await startFakeFleet({ decks: 1 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });
  const orch = new FleetOrchestrator({
    roster, mode: 'simulate', eventStore, eventId: 'test-event', monitorIntervalMs: 200,
  });
  await orch.start();
  t.after(async () => {
    await orch.stop();
    await fleet.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { fleet, orch, uids: fleet.decks.map((d) => d.uniqueId) };
}

test('a hostile solo clipName is collapsed like the fleet path before it reaches the deck', async (t) => {
  const { orch, uids } = await bootOrchestrator(t);
  orch.setSolo(uids[0], true);

  const hostile = 'bad/../name\u0000:x';
  const rec = await orch.deckControl(uids[0], 'record', { clipName: hostile });
  assert.equal(rec.clipName, 'bad_.._name_x', 'UNSAFE characters collapse to "_" — the fleet path\'s own rule');
  assert.ok(!/[^A-Za-z0-9._-]/.test(rec.clipName), 'nothing filesystem-hostile survives sanitization');
  assert.equal(rec.result.rolled, true);

  // The deck itself was commanded the sanitized name, not the raw input.
  // (The record endpoint answers {recording} only on real firmware — the
  // commanded name is proven by the clip table below, findings §20.)
  const session = orch.sessions.get(uids[0]);
  const live = await session.getRecord();
  assert.equal(live.recording, true);

  // End to end: the clip the deck files carries only the sanitized name —
  // with the deck's own `_{mac4}` suffix (real naming, findings §20). The
  // solo record result reports the commanded name; the on-disk truth is the
  // clip table after finalize (the record endpoint names nothing on real
  // firmware, findings §20).
  await orch.deckControl(uids[0], 'stop');
  const clips = await session.getClips();
  assert.ok(clips.some((c) => c.filePath === 'bad_.._name_x_0000.mp4'), 'the deck file naming carries the sanitized name + mac4');
});

test('an empty clipName is still refused (the existing guard survives sanitization)', async (t) => {
  const { orch, uids } = await bootOrchestrator(t);
  orch.setSolo(uids[0], true);
  await assert.rejects(orch.deckControl(uids[0], 'record', { clipName: '' }), /clipName/);
  await assert.rejects(orch.deckControl(uids[0], 'record', {}), /clipName/);
});