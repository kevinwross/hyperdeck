// T1.1 smoke: every module imports cleanly (ESM, case-exact specifiers) and
// the CLI guard in index.js keeps a bare import side-effect-free.
import test from 'node:test';
import assert from 'node:assert/strict';

const { parseFields } = await import('../src/daemon/deck-session.js');

test('all modules import and export their public surface', async () => {
  const ws = await import('../src/shared/ws-server.js');
  assert.equal(typeof ws.attachWebSocketServer, 'function');

  const daemon = await import('../src/daemon/index.js');
  assert.equal(typeof daemon.startDaemon, 'function');

  const session = await import('../src/daemon/deck-session.js');
  assert.equal(typeof session.DeckSession, 'function');

  const orch = await import('../src/daemon/fleet-orchestrator.js');
  assert.equal(typeof orch.FleetOrchestrator, 'function');

  const api = await import('../src/daemon/api-server.js');
  assert.equal(typeof api.createApiServer, 'function');

  const settings = await import('../src/daemon/settings-store.js');
  assert.equal(typeof settings.SettingsStore, 'function');
  assert.ok(settings.DEFAULT_SETTINGS);

  const events = await import('../src/daemon/event-store.js');
  assert.equal(typeof events.EventStore, 'function');

  const fake = await import('../tools/fake-deck-server.js');
  assert.equal(typeof fake.startFakeFleet, 'function');
  assert.equal(typeof fake.fakeUniqueId, 'function');
  assert.equal(typeof fake.formatFrames, 'function');
});

test('parseFields reads key: value blocks and skips bare lines', () => {
  const out = parseFields('device info\nname: FAKE-0\nunique id: 02:00:00:10:00:00\n');
  assert.equal(out.name, 'FAKE-0');
  assert.equal(out['unique id'], '02:00:00:10:00:00');
});