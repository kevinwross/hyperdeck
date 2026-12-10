// T5.2: per-deck control legality (D-13) — transport is live only on a solo
// deck; on fleet decks the buttons are status readouts and Rec is impossible.
// Fleet STOP is the only fleet-wide override (R-31) and goes through
// stopAll, never deckControl.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function bootSoloDeck(t) {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const orch = new FleetOrchestrator({
    roster: [{
      uniqueId: fleet.decks[0].uniqueId, name: fleet.decks[0].name,
      host: '127.0.0.1', ethPort: fleet.decks[0].ethPort, restPort: fleet.decks[0].restPort,
    }],
    mode: 'simulate',
  });
  await orch.start();
  t.after(() => orch.stop());
  return { orch, uid: fleet.decks[0].uniqueId };
}

test('per-deck transport refuses on fleet decks (D-13)', async (t) => {
  const { orch, uid } = await bootSoloDeck(t);
  await assert.rejects(orch.deckControl(uid, 'play'), /not solo.*D-13/s);
  await assert.rejects(orch.deckControl(uid, 'record', { clipName: 'x' }), /not solo/);
  await assert.rejects(orch.deckControl(uid, 'stop'), /not solo/);
  await assert.rejects(orch.deckControl(uid, 'jog', { tc: '+00:00:05:00' }), /not solo/);
});

test('per-deck transport is live when solo (D-13)', async (t) => {
  const { orch, uid } = await bootSoloDeck(t);
  orch.setSolo(uid, true);

  // Record → verify roll by readback → stop → verify stopped.
  const rec = await orch.deckControl(uid, 'record', { clipName: 'solo_live' });
  assert.equal(rec.action, 'record');
  assert.equal(rec.result.rolled, true);
  const st = await orch.deckControl(uid, 'stop');
  assert.equal(st.stopped, true);

  // Play + jog are live too (state verified by the session readbacks).
  // Jog uses the relative form: absolute jog is bench-pending (E-register),
  // so the fake deck does not simulate it.
  const played = await orch.deckControl(uid, 'play', { speedPct: 100 });
  assert.ok(played.result, 'play returned the deck response');
  await orch.deckControl(uid, 'stop');
  const jogged = await orch.deckControl(uid, 'jog', { tc: '+00:00:05:00' });
  assert.ok(jogged.result, 'jog returned the deck response');
  await sleep(50);
});

test('deckControl validation is loud at the boundary', async (t) => {
  const { orch, uid } = await bootSoloDeck(t);
  orch.setSolo(uid, true);
  await assert.rejects(orch.deckControl(uid, 'record', {}), /clipName/);
  await assert.rejects(orch.deckControl(uid, 'record', { clipName: 42 }), /clipName/);
  await assert.rejects(orch.deckControl(uid, 'jog', {}), /tc/);
  await assert.rejects(orch.deckControl(uid, 'teleport'), /unknown deck control action/);
  await assert.rejects(orch.deckControl('no-such-deck', 'play'), /unknown deck/);
});