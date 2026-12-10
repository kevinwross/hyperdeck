// T5.4: roster add/remove + discovery (R-54) — the discovery tool finds
// decks on the Ethernet plane (read-only `device info`); addDeck makes a
// found deck participate through the gate; removeDeck reconciles an
// in-flight take and drops the deck from roster + monitor.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';
import { TAKE_STATUS } from '../src/daemon/take-manager.js';
import { discoverDecks, expandRange } from '../tools/discover.js';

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

test('expandRange enumerates the octet range and refuses bad specs', () => {
  assert.deepEqual(expandRange('10.0.0.1-3'), ['10.0.0.1', '10.0.0.2', '10.0.0.3']);
  assert.deepEqual(expandRange('192.168.10.240-242'), ['192.168.10.240', '192.168.10.241', '192.168.10.242']);
  assert.throws(() => expandRange('10.0.0'), /bad --range/);
  assert.throws(() => expandRange('10.0.0.5-3'), /bad range/);
  assert.throws(() => expandRange('10.0.0.0-256'), /bad range/);
});

test('discovery finds decks on the Ethernet plane, read-only (R-54)', async (t) => {
  const fleet = await startFakeFleet({ decks: 2 });
  t.after(() => fleet.stop());
  for (const d of fleet.decks) {
    const found = await discoverDecks({ hosts: ['127.0.0.1'], ethPort: d.ethPort });
    assert.equal(found.length, 1);
    assert.equal(found[0].uniqueId, d.uniqueId, 'device info unique id read');
    assert.ok(found[0].deviceInfo && Object.keys(found[0].deviceInfo).length > 0);
  }
  // A closed port comes back as an error entry, never thrown.
  const dead = await discoverDecks({ hosts: ['127.0.0.1'], ethPort: 1 });
  assert.ok(dead[0].error, 'silent/dead host is reported');
  assert.equal(dead[0].uniqueId, undefined);
});

test('addDeck participates through the gate; removeDeck reconciles an in-flight take', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-roster-'));
  const fleet = await startFakeFleet({ decks: 2 });
  // startIndex 2: a deck whose unique id is NOT in the base roster's id space.
  const extra = await startFakeFleet({ decks: 1, startIndex: 2 });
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
    await extra.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await waitFor(() => orch.monitor.isFresh(2000));

  // Discovery found it; the operator confirms the add.
  const found = await discoverDecks({ hosts: ['127.0.0.1'], ethPort: extra.decks[0].ethPort });
  assert.equal(found[0].uniqueId, extra.decks[0].uniqueId);
  const added = await orch.addDeck({
    uniqueId: extra.decks[0].uniqueId, name: extra.decks[0].name,
    host: '127.0.0.1', ethPort: extra.decks[0].ethPort, restPort: extra.decks[0].restPort,
  });
  assert.equal(added.connected, true);
  await assert.rejects(
    orch.addDeck({ uniqueId: extra.decks[0].uniqueId, host: '127.0.0.1', ethPort: extra.decks[0].ethPort, restPort: extra.decks[0].restPort }),
    /already in roster/
  );

  // The added deck participates from the next fleet action (the gate is its
  // participation check — the monitor must prove it first).
  await waitFor(() => orch.monitor.isFresh(2000));
  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  assert.equal(rec.rolledCount, 3, 'the added deck rolled with the fleet');

  // Decommission mid-take: the in-flight take is reconciled (R-54).
  const removed = await orch.removeDeck(extra.decks[0].uniqueId, { reason: 'test decommission' });
  assert.equal(removed.removed, true);
  assert.equal(removed.reconciled, true, 'the in-flight take was reconciled');
  const take = orch.takeManager.takes.get('ev_r_1_1');
  assert.equal(take.status, TAKE_STATUS.DEGRADED);
  const deckEntry = take.decks.find((d) => d.uniqueId === extra.decks[0].uniqueId);
  assert.match(deckEntry.anomaly, /deck removed/);
  assert.equal(orch.sessions.size, 2);
  assert.equal(orch.monitor.snapshot().decks.length, 2, 'the monitor stopped sampling it');

  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
  await sleep(50);
});