// T5.5.5: daemon support for the prototype UI — auto-stop countdown
// (toggle + extend + timer-driven fleet stop), match/session context
// (record naming defaults, take increment, match change resets take),
// settings consumption (applySettings), the settings API (GET masked per
// R-49, PUT validated + round-tripped, loud refusals), and deck TC-input
// telemetry (`configuration` → state.tcInput, read-only verified on bench).
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { DeckSession } from '../src/daemon/deck-session.js';
import { createApiServer } from '../src/daemon/api-server.js';
import { EventStore } from '../src/daemon/event-store.js';
import { SettingsStore, DEFAULT_SETTINGS } from '../src/daemon/settings-store.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'ui');

async function waitFor(fn, { timeout = 10000, interval = 100 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('waitFor timed out');
    await sleep(interval);
  }
}

/** Boot an orchestrator + API over a 2-deck fake fleet with a settings store. */
async function boot(t, { settings = null, withStore = true } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-autostop-'));
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });
  const settingsStore = withStore ? new SettingsStore({ file: path.join(dir, 'settings.json') }) : null;
  const merged = { ...structuredClone(DEFAULT_SETTINGS), decks: roster, eventId: 'auto-stop-test', ...(settings || {}) };
  const orchestrator = new FleetOrchestrator({
    roster, mode: 'simulate', eventStore, eventId: 'auto-stop-test', monitorIntervalMs: 200, settings: merged,
  });
  const api = createApiServer({ orchestrator, uiDir: UI_DIR, settingsStore, host: '127.0.0.1', port: 0 });
  const addr = await api.listen();
  const events = [];
  orchestrator.on('fleet-event', (e) => events.push(e));
  t.after(async () => {
    await api.close();
    await orchestrator.stop();
    await orchestrator.takeManager?.settle().catch(() => {});
    await fleet.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await orchestrator.start();
  await waitFor(() => orchestrator.monitor.isFresh(2000));
  return {
    base: `http://127.0.0.1:${addr.port}`, orchestrator, events, settingsStore, dir,
    uids: fleet.decks.map((d) => d.uniqueId),
  };
}

const post = (base, p, body) =>
  fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
const put = (base, p, body) =>
  fetch(`${base}${p}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });

// ---- Auto-stop countdown (D-10) ----

test('auto-stop: RECORDING past the budget fires exactly one fleet stop', async (t) => {
  const { base, orchestrator, events } = await boot(t, { settings: { autoStopDurationSec: 2 } });
  assert.equal(orchestrator.autoStop.on, true);
  assert.equal(orchestrator.autoStop.budgetSec, 2);

  const rec = await post(base, '/api/fleet/record', {});
  assert.equal(rec.status, 200);
  assert.equal((await rec.json()).ok, true);
  assert.equal(orchestrator.fleetMode, 'RECORDING');

  // The 1 s timer must stop the fleet once the 2 s budget elapses.
  await waitFor(() => orchestrator.fleetMode === 'IDLE');
  const autoStops = events.filter((e) => e.type === 'auto-stop');
  assert.equal(autoStops.length, 1, `exactly one auto-stop event (got ${autoStops.length})`);
  assert.ok(autoStops[0].elapsedSec >= 2, 'elapsed reaches the budget');
  await orchestrator.takeManager.settle();
  // The take was finalized by the auto-stop path.
  const take = [...orchestrator.takeManager.takes.values()].at(-1);
  assert.ok(take.status !== 'RECORDING', `take left RECORDING (status ${take.status})`);
});

test('auto-stop: extend pushes the deadline out; toggle-off never fires', async (t) => {
  const { base, orchestrator, events } = await boot(t, { settings: { autoStopDurationSec: 2 } });

  // Extend validation is loud at the orchestrator boundary.
  assert.throws(() => orchestrator.extendAutoStop(0), /auto-stop extend/);
  assert.throws(() => orchestrator.extendAutoStop(-5), /auto-stop extend/);
  assert.throws(() => orchestrator.extendAutoStop(3601), /auto-stop extend/);
  assert.throws(() => orchestrator.extendAutoStop('10'), /auto-stop extend/);

  // Toggle off: no budget overrun stop happens even past 2 s.
  orchestrator.setAutoStop(false);
  const snapOff = await (await fetch(`${base}/api/state`)).json();
  assert.equal(snapOff.autoStop.on, false);
  await post(base, '/api/fleet/record', {});
  // The behavior is genuinely time-based (a disabled budget must never stop
  // the fleet): wait on the take's own elapsed clock — the field the
  // auto-stop tick reads — past the disabled budget plus one 1 s tick
  // period, so a misfiring tick would already have fired. Polls with a loud
  // timeout instead of sleeping a fixed 3200 ms.
  const activeOff = orchestrator.takeManager.activeTake;
  await waitFor(() => (Date.now() - Date.parse(activeOff.startedAt)) / 1000 >= 3.2, { timeout: 15000 });
  assert.equal(orchestrator.fleetMode, 'RECORDING', 'auto-stop off never stops the fleet');
  assert.equal(events.filter((e) => e.type === 'auto-stop').length, 0);
  await post(base, '/api/fleet/stop', {});
  await orchestrator.takeManager.settle();

  // Toggle on + extend: the budget grows, the deadline moves past 2 s.
  orchestrator.setAutoStop(true);
  orchestrator.extendAutoStop(10);
  assert.equal(orchestrator.autoStop.budgetSec, 12);
  const rec = await post(base, '/api/fleet/record', {});
  assert.equal((await rec.json()).ok, true);
  // Past the OLD 2 s deadline — waited on the take's own clock (disabled
  // budget + one tick period) instead of a fixed sleep — the extended
  // budget must still hold.
  const active = orchestrator.takeManager.activeTake;
  await waitFor(() => (Date.now() - Date.parse(active.startedAt)) / 1000 >= 3.2, { timeout: 15000 });
  assert.equal(orchestrator.fleetMode, 'RECORDING', 'extended budget survives past the old deadline');
  // Remaining seconds are visible in the snapshot while recording and are
  // derived from the extended budget: assert the countdown against the
  // take's own clock (elapsed read AFTER the fetch, so the lower bound is
  // exact), not a wall-clock constant.
  const snap = await (await fetch(`${base}/api/state`)).json();
  const elapsedSec = (Date.now() - Date.parse(active.startedAt)) / 1000;
  assert.equal(snap.autoStop.budgetSec, 12, 'the snapshot carries the extended budget');
  assert.ok(snap.autoStop.remainingSec !== null, 'countdown visible while RECORDING');
  assert.ok(snap.autoStop.remainingSec >= 12 - elapsedSec && snap.autoStop.remainingSec <= 12,
    `remaining tracks the extended budget (got ${snap.autoStop.remainingSec} at ${elapsedSec.toFixed(1)} s elapsed)`);
  await post(base, '/api/fleet/stop', {});
  await orchestrator.takeManager.settle();
});

test('auto-stop: extend refuses when there is no budget to extend', (t) => {
  return boot(t, { settings: { autoStopDurationSec: 0 } }).then(({ orchestrator }) => {
    assert.equal(orchestrator.autoStop.on, false);
    assert.equal(orchestrator.autoStop.budgetSec, null);
    assert.throws(() => orchestrator.extendAutoStop(10), /no budget to extend/);
  });
});

// ---- Match/session context (record naming defaults) ----

test('match context: record defaults come from matchState; take increments; match change resets take', async (t) => {
  const { base, orchestrator } = await boot(t, {
    settings: { eventName: 'tryout', roundPrefix: 'Qualification', matchNumber: 4 },
  });
  assert.deepEqual(orchestrator.matchState, { event: 'tryout', round: 'Qualification', match: 4, take: 1 });

  // Bare POST (no opts): naming comes from the session state.
  const r1 = await post(base, '/api/fleet/record', {});
  assert.equal((await r1.json()).ok, true);
  assert.equal(orchestrator.matchState.take, 2, 'take incremented after the first REC');
  await post(base, '/api/fleet/stop', {});
  await orchestrator.takeManager.settle();

  const r2 = await post(base, '/api/fleet/record', {});
  assert.equal((await r2.json()).ok, true);
  assert.equal(orchestrator.matchState.take, 3);
  await post(base, '/api/fleet/stop', {});
  await orchestrator.takeManager.settle();

  // Explicit opts override the defaults and do NOT move the counter.
  const r3 = await post(base, '/api/fleet/record', { match: 99, take: 7 });
  assert.equal((await r3.json()).ok, true);
  assert.equal(orchestrator.matchState.take, 3, 'explicit take leaves the counter alone');
  await post(base, '/api/fleet/stop', {});
  await orchestrator.takeManager.settle();

  // A new match resets the take numbering.
  orchestrator.setMatchContext({ match: 5 });
  assert.equal(orchestrator.matchState.take, 1);
  assert.equal(orchestrator.matchState.match, 5);
  assert.throws(() => orchestrator.setMatchContext({ match: 0 }), /match must be a positive number/);
});

test('match context: record without an event name refuses loudly', async (t) => {
  const { orchestrator } = await boot(t, { settings: { eventName: null, eventId: 'auto-stop-test' } });
  // matchState.event falls back to the eventId — naming still resolves.
  assert.equal(orchestrator.matchState.event, 'auto-stop-test');
  orchestrator.matchState.event = null;
  await assert.rejects(() => orchestrator.recordAll({}), /requires an event name/);
});

// ---- Settings consumption ----

test('applySettings re-derives auto-stop budget, labels, pre-roll and match state', async (t) => {
  const { orchestrator } = await boot(t, { settings: { autoStopDurationSec: 150 } });
  const out = orchestrator.applySettings({
    eventName: 'finals', roundPrefix: 'Final', matchNumber: 2,
    autoStopDurationSec: 0, tagLabels: ['a', 'b', 'c', 'd', 'e', 'f'], preRollSec: 5,
  });
  assert.equal(out.match.event, 'finals');
  assert.equal(out.match.round, 'Final');
  assert.equal(out.match.match, 2);
  assert.equal(orchestrator.autoStop.on, false, 'blank/0 budget = manual stop');
  assert.equal(orchestrator.preRollSec, 5);
  assert.deepEqual(orchestrator.tagLabels, ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.throws(() => orchestrator.applySettings(null), /settings object/);
});

// ---- Settings API (R-49: the FMS key is never echoed) ----

test('settings API: both routes refuse loudly without a settings store', async (t) => {
  const plain = await boot(t, { withStore: false });
  let r = await fetch(`${plain.base}/api/settings`);
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /requires a settings store/);
  r = await put(plain.base, '/api/settings', { eventName: 'x' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /requires a settings store/);
  const prov = await fetch(`${plain.base}/api/settings/provenance`);
  assert.equal(prov.status, 400);
  assert.match((await prov.json()).error, /requires a settings store/);
});

test('settings provenance marks file-sourced vs default keys and masks the key (task-10)', async (t) => {
  const { base } = await boot(t);

  // No file yet: every key defaults, no write time, no file.
  let prov = await (await fetch(`${base}/api/settings/provenance`)).json();
  assert.equal(prov.fileExists, false);
  assert.equal(prov.lastWrite, null);
  assert.equal(prov.source.preRollSec, 'default');
  assert.equal(prov.source.fms, 'default');

  // PUT saves the merged profile: the file is authoritative from here on.
  await put(base, '/api/settings', { preRollSec: 7, fms: { key: 'secret-2' } });
  prov = await (await fetch(`${base}/api/settings/provenance`)).json();
  assert.equal(prov.fileExists, true);
  assert.ok(!Number.isNaN(Date.parse(prov.lastWrite)), 'lastWrite is the file mtime');
  assert.equal(prov.source.preRollSec, 'file');
  assert.equal(prov.source.fms, 'file');
  assert.equal(prov.source.autoStopDurationSec, 'file', 'the saved profile carries every key');

  // Masking survives provenance (R-49).
  assert.equal(prov.settings.fms.key, '••••••••');
  assert.ok(!JSON.stringify(prov).includes('secret-2'), 'key absent from the provenance response');
});

test('settings API: masked GET, validated PUT, orchestrator re-derivation', async (t) => {
  const { base, orchestrator, settingsStore, dir } = await boot(t, {
    settings: { fms: { enabled: true, host: 'fms.local', key: '', failover: 'manual', postRollSec: 0 } },
  });

  // PUT stores the key; the response never echoes it (R-49).
  let r = await put(base, '/api/settings', { fms: { key: 'super-secret-1' } });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.settings.fms.key, '••••••••');
  assert.ok(!JSON.stringify(body).includes('super-secret-1'), 'key absent from the response');
  const stored = JSON.parse(await fs.readFile(path.join(dir, 'settings.json'), 'utf8'));
  assert.equal(stored.fms.key, 'super-secret-1', 'the gitignored file keeps the real key');

  // GET stays masked.
  const got = await (await fetch(`${base}/api/settings`)).json();
  assert.equal(got.fms.key, '••••••••');

  // Unknown keys and bad values are refused loudly — never silently dropped.
  r = await put(base, '/api/settings', { bogusKey: 1 });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /unknown settings key: bogusKey/);
  r = await put(base, '/api/settings', { fms: { bogus: 1 } });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /unknown settings.fms key/);
  r = await put(base, '/api/settings', { matchNumber: 0 });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /settings.matchNumber/);
  r = await put(base, '/api/settings', 'not-an-object');
  assert.equal(r.status, 400);

  // A valid PUT merges, saves, and re-derives orchestrator state.
  r = await put(base, '/api/settings', { eventName: 'qualifiers', roundPrefix: 'Elimination', matchNumber: 3, autoStopDurationSec: 0 });
  assert.equal(r.status, 200);
  const applied = (await r.json()).applied;
  assert.equal(applied.match.event, 'qualifiers');
  assert.equal(applied.match.round, 'Elimination');
  assert.equal(applied.match.match, 3);
  assert.equal(applied.autoStop.on, false);
  assert.equal(orchestrator.matchState.event, 'qualifiers');
  const stored2 = JSON.parse(await fs.readFile(path.join(dir, 'settings.json'), 'utf8'));
  assert.equal(stored2.fms.key, 'super-secret-1', 'merge preserved the untouched key');

  // Roster-key changes report that a restart is required.
  r = await put(base, '/api/settings', { tcMasterDeckId: 'x' });
  assert.deepEqual((await r.json()).restartRequired, ['tcMasterDeckId']);
});

test('settings API: malformed decks/tagLabels are refused loudly; nothing persists', async (t) => {
  const { base, dir } = await boot(t);
  const file = path.join(dir, 'settings.json');
  await put(base, '/api/settings', { eventName: 'seed' });
  const before = await fs.readFile(file, 'utf8');

  // A decks entry must carry what the DeckSession constructor refuses to boot
  // without — a typo'd roster used to persist and crash the next --armed boot
  // instead of being refused here (the review's `{decks: [{}]}` repro).
  let r = await put(base, '/api/settings', { decks: [{}] });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /settings\.decks\[0\]\.host/);
  r = await put(base, '/api/settings', { decks: [{ host: '', ethPort: 9000, restPort: 80 }] });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /settings\.decks\[0\]\.host/);
  r = await put(base, '/api/settings', { decks: [{ host: 'h', ethPort: 0, restPort: 80 }] });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /settings\.decks\[0\]\.ethPort/);
  r = await put(base, '/api/settings', { decks: [{ host: 'h', ethPort: '9000', restPort: 80 }] });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /settings\.decks\[0\]\.ethPort/);
  r = await put(base, '/api/settings', { decks: [{ host: 'h', ethPort: 9000, restPort: 70000 }] });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /settings\.decks\[0\]\.restPort/);
  r = await put(base, '/api/settings', { decks: 'nope' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /settings\.decks/);

  // tagLabels: one label per preset slot (six) — the count is the cap.
  r = await put(base, '/api/settings', { tagLabels: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /settings\.tagLabels/);
  r = await put(base, '/api/settings', { tagLabels: ['a', 2] });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /settings\.tagLabels\[1\]/);

  // Every refusal left the saved profile untouched — validation precedes the
  // load/merge/save.
  assert.equal(await fs.readFile(file, 'utf8'), before);

  // The boundary cases still save: exactly six labels, and a deck entry with
  // the constructor's shape (uniqueId optional — confirmed on resync).
  r = await put(base, '/api/settings', { tagLabels: ['a', 'b', 'c', 'd', 'e', 'f'] });
  assert.equal(r.status, 200);
  r = await put(base, '/api/settings', { decks: [{ host: '10.0.0.5', ethPort: 9000, restPort: 80, name: 'cam-1' }] });
  assert.equal(r.status, 200);
  const stored = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(stored.tagLabels, ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.equal(stored.decks[0].host, '10.0.0.5');
});

// ---- Deck TC-input telemetry (read-only bench-verified primitive) ----

test('deck session: configuration read feeds state.tcInput (fake deck mirrors the bench fields)', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  const session = new DeckSession({
    uniqueId: fleet.decks[0].uniqueId, name: fleet.decks[0].name,
    host: '127.0.0.1', ethPort: fleet.decks[0].ethPort, restPort: fleet.decks[0].restPort,
  });
  t.after(async () => { await session.close(); await fleet.stop(); });
  await session.connect();
  await session.resync();
  assert.equal(session.state.tcInput, 'external');
  const cfg = await session.getConfiguration();
  assert.equal(cfg['timecode input'], 'external');
  assert.equal(cfg['file format'], 'H.264Medium');
});
