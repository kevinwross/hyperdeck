// Findings 11 / 6: a settings PUT re-derives settings-owned values without
// clobbering runtime state — auto-stop keeps its toggle/extension while the
// persisted budget is unchanged, an explicit null eventName clears the event,
// and the live FMS adapter follows postRollSec/eventName instead of keeping
// the startup values.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';
import { FmsAdapter } from '../src/daemon/fms-adapter.js';

async function boot(t, settings = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-settings-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });
  const orch = new FleetOrchestrator({
    roster, mode: 'simulate', eventStore, eventId: 'test-event', monitorIntervalMs: 200,
    settings,
  });
  await orch.start();
  t.after(() => orch.stop());
  return orch;
}

test('a same-value settings PUT preserves the runtime auto-stop toggle (finding 11)', async (t) => {
  const orch = await boot(t, { autoStopDurationSec: 300 });
  orch.setAutoStop(false);
  assert.equal(orch.autoStopSnapshot().on, false, 'the operator turned auto-stop off');

  orch.applySettings({ autoStopDurationSec: 300 });
  assert.equal(orch.autoStopSnapshot().on, false, 'a same-value PUT must not clobber the toggle');

  orch.setAutoStop(true);
  orch.extendAutoStop(10);
  assert.equal(orch.autoStop.budgetSec, 310, 'the operator extended the budget');
  orch.applySettings({ autoStopDurationSec: 300 });
  assert.equal(orch.autoStop.budgetSec, 310, 'a same-value PUT must not clobber the extension');

  // A changed persisted budget is a new decision: re-derive.
  orch.applySettings({ autoStopDurationSec: 600 });
  assert.equal(orch.autoStop.budgetSec, 600);
  assert.equal(orch.autoStop.on, true);

  // Explicit off in settings re-derives to a disabled budget.
  orch.applySettings({ autoStopDurationSec: null });
  assert.equal(orch.autoStop.on, false);
  assert.equal(orch.autoStop.budgetSec, null);
});

test('applySettings: an explicit null/empty eventName clears; an absent key leaves (finding 11)', async (t) => {
  const orch = await boot(t, { eventName: 'initial' });
  assert.equal(orch.matchState.event, 'initial');

  orch.applySettings({ eventName: 'match-42' });
  assert.equal(orch.matchState.event, 'match-42');

  orch.applySettings({});
  assert.equal(orch.matchState.event, 'match-42', 'an absent key leaves the event');

  orch.applySettings({ eventName: null });
  assert.equal(orch.matchState.event, null, 'an explicit null clears the event');

  orch.applySettings({ eventName: 'x' });
  orch.applySettings({ eventName: '' });
  assert.equal(orch.matchState.event, null, 'an empty string clears too');
});

test('the live FMS adapter follows settings postRollSec/eventName (finding 6)', async (t) => {
  const orch = await boot(t);
  const fms = new FmsAdapter({ orchestrator: orch, event: 'boot-event', postRollSec: 2 });
  orch.fmsAdapter = fms;
  assert.equal(fms.postRollSec, 2);
  assert.equal(fms.event, 'boot-event');

  orch.applySettings({ fms: { postRollSec: 5 }, eventName: 'match-42' });
  assert.equal(fms.postRollSec, 5, 'postRollSec is hot-reloadable');
  assert.equal(fms.event, 'match-42', 'the event name follows settings');

  // Normalization matches the constructor: non-positive → 0; empty → 'fms'.
  orch.applySettings({ fms: { postRollSec: -3 }, eventName: null, eventId: null });
  assert.equal(fms.postRollSec, 0);
  assert.equal(fms.event, 'fms');
});