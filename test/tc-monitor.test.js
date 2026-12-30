// T2.1: tc-monitor — TC math units + health/lockstep sampling against the
// fake fleet, with fault injection (frozen TC, REST down, offline session).
import test from 'node:test';
import assert from 'node:assert/strict';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { DeckSession } from '../src/daemon/deck-session.js';
import { TcMonitor, HEALTH, TC_SYNC_TOLERANCE_SEC } from '../src/daemon/tc-monitor.js';
import {
  fpsFromFormatName, tcToFrames, formatFrames, framesToTc, tcToSeconds, lockstepSpreadSec,
} from '../src/shared/tc.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 8000, interval = 50 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('waitFor timed out');
    await sleep(interval);
  }
}

test('shared/tc.js: parsing, formatting, and lockstep spread', () => {
  assert.equal(fpsFromFormatName('1920x1080p60'), 60);
  assert.equal(fpsFromFormatName('1920x1080p29.97'), 29.97);
  assert.equal(fpsFromFormatName('none'), null);
  assert.equal(tcToFrames('00:00:01:00', 60), 60);
  assert.equal(tcToFrames('01:00:00:00', 60), 216000); // 1 h × 60 fps
  assert.equal(tcToFrames(null, 60), null);
  assert.equal(tcToFrames('garbage', 60), null);
  assert.equal(formatFrames(0), '00:00:00:00');
  assert.equal(formatFrames(3661), '00:01:01:01'); // 3661 frames @60 = 61 s + 1 fr
  assert.equal(framesToTc(tcToFrames('00:00:42:17', 60), 60), '00:00:42:17');
  assert.equal(tcToSeconds('00:00:02:00', 60), 2);
  assert.equal(lockstepSpreadSec([{ seconds: 1 }, { seconds: 1.5 }, { seconds: null }]), 0.5);
  assert.equal(lockstepSpreadSec([{ seconds: 1 }, { seconds: null }]), null);
});

async function bootMonitor(t, deckCount = 3, intervalMs = 100) {
  const fleet = await startFakeFleet({ decks: deckCount });
  const sessions = fleet.decks.map((d) => new DeckSession({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  for (const s of sessions) await s.connect();
  const monitor = new TcMonitor({ sessions, intervalMs });
  const errors = [];
  monitor.on('error', (e) => errors.push(e));
  monitor.start();
  t.after(async () => {
    monitor.stop();
    await Promise.all(sessions.map((s) => s.close()));
    await fleet.stop();
  });
  return { fleet, sessions, monitor, errors };
}

test('monitor refreshes each session\'s display-TC cache (live UI readout)', async (t) => {
  const { sessions } = await bootMonitor(t, 2, 100);
  await waitFor(() => sessions[0].state.timecode !== null);
  assert.match(sessions[0].state.timecode, /^\d{2}:\d{2}:\d{2}:\d{2}$/);
  // The cache tracks the REST display plane and advances as the monitor
  // keeps sampling (the fake chain TC runs) — UI readouts stay live
  // between deck events.
  const first = sessions[0].state.timecode;
  await waitFor(() => sessions[0].state.timecode !== first, { timeout: 3000 });
  const direct = await sessions[0].getTimecode();
  assert.ok(direct.display, 'REST display readable');
});

test('monitor reports per-deck health ok and fleet lockstep across the fake fleet', async (t) => {
  const { monitor, errors } = await bootMonitor(t, 3);
  await waitFor(() => {
    const snap = monitor.snapshot();
    return snap.decks.length === 3
      && snap.decks.every((d) => d.health === HEALTH.OK)
      && snap.lastLockstepAt !== null;
  });
  const snap = monitor.snapshot();
  assert.ok(snap.lastSpreadSec <= TC_SYNC_TOLERANCE_SEC, 'fake fleet is lockstep by construction');
  assert.ok(snap.decks.every((d) => d.fps === 60 && d.tc));
  assert.deepEqual(errors, [], 'monitor must not emit errors in the happy path');
});

test('frozen TC is detected as a gate-worthy health failure, and recovers', async (t) => {
  const { fleet, monitor } = await bootMonitor(t, 2);
  await waitFor(() => monitor.snapshot().decks.every((d) => d.health === HEALTH.OK));

  fleet.decks[0].freezeTimecode();
  await waitFor(() => {
    const d0 = monitor.snapshot().decks.find((d) => d.uniqueId === fleet.decks[0].uniqueId);
    return d0.health === HEALTH.FROZEN;
  });
  // The healthy deck stays ok; lockstep can no longer be proven.
  const mid = monitor.snapshot();
  const healthy = mid.decks.find((d) => d.uniqueId === fleet.decks[1].uniqueId);
  assert.equal(healthy.health, HEALTH.OK);
  assert.ok(mid.lastSpreadSec === null || mid.lastSpreadSec > TC_SYNC_TOLERANCE_SEC
    || mid.decks.some((d) => d.health !== HEALTH.OK), 'frozen deck must not count as lockstep');

  fleet.decks[0].unfreezeTimecode();
  await waitFor(() => {
    const d0 = monitor.snapshot().decks.find((d) => d.uniqueId === fleet.decks[0].uniqueId);
    return d0.health === HEALTH.OK;
  }, { timeout: 10000 });
});

test('unreadable REST → health unreadable; never-connected session → offline', async (t) => {
  const { fleet, monitor } = await bootMonitor(t, 2);
  await waitFor(() => monitor.snapshot().decks.every((d) => d.health === HEALTH.OK));

  await fleet.decks[1].dropRest();
  await waitFor(() => {
    const d1 = monitor.snapshot().decks.find((d) => d.uniqueId === fleet.decks[1].uniqueId);
    return d1.health === HEALTH.UNREADABLE;
  });

  // A session that never connected classifies as offline.
  const dead = new DeckSession({ uniqueId: 'DEAD-1', host: '127.0.0.1', ethPort: fleet.decks[0].ethPort, restPort: fleet.decks[0].restPort });
  const m2 = new TcMonitor({ sessions: [dead], intervalMs: 50 });
  const first = await m2.sampleOnce();
  assert.equal(first.results[0].health, HEALTH.OFFLINE);
  await dead.close();
});

test('sampleTwice provides the two-pass data the full gate consumes', async (t) => {
  const { monitor } = await bootMonitor(t, 2, 500);
  monitor.stop(); // sampleTwice is explicit; the loop must not interfere
  const { first, second } = await monitor.sampleTwice({ gapMs: 150 });
  assert.equal(first.results.length, 2);
  assert.equal(second.results.length, 2);
  // Frames advanced between passes (the gate's advancing check).
  for (let i = 0; i < 2; i++) {
    assert.ok(second.results[i].seconds > first.results[i].seconds, 'TC must advance between gate samples');
  }
});

test('sample ring records recent passes with lockstep verdicts (task-8)', async (t) => {
  const { monitor } = await bootMonitor(t, 2, 100);
  await waitFor(() => monitor.sampleHistory().length >= 2);
  const passes = monitor.sampleHistory();
  assert.ok(passes.length >= 2, 'the ring accumulates passes');
  const pass = passes[passes.length - 1];
  assert.ok(Number.isFinite(pass.at), 'each pass carries a wall timestamp');
  assert.equal(pass.decks.length, 2);
  assert.ok(pass.decks.every((d) => d.uniqueId && d.health), 'per-deck health/tc recorded');
  assert.equal(typeof pass.lockstep.ok, 'boolean', 'the lockstep verdict is in the ring');
  assert.equal(monitor.sampleHistory(1).length, 1, 'limit slices to the newest pass');
});

test('monitor reports sample age and clock drift per deck (task-23)', async (t) => {
  const { fleet, sessions, monitor } = await bootMonitor(t, 2, 100);
  // A ≥3 s window is needed before drift means anything.
  await waitFor(() => monitor.snapshot().decks.every((d) => d.driftPpm !== null), { timeout: 10000 });
  for (const d of monitor.snapshot().decks) {
    assert.ok(Math.abs(d.driftPpm) < 20000, `healthy deck drifts ~0 (got ${d.driftPpm} ppm)`);
    assert.ok(d.lastSampleAgeMs !== null && d.lastSampleAgeMs < 1000, 'sample age is fresh');
  }

  // A frozen deck stops advancing: its TC-vs-wall ratio collapses.
  fleet.decks[0].freezeTimecode();
  await waitFor(() => {
    const d = monitor.snapshot().decks.find((x) => x.uniqueId === sessions[0].state.uniqueId);
    return d && d.driftPpm !== null && d.driftPpm < -500000;
  }, { timeout: 10000 });
  const snap = monitor.snapshot();
  const frozen = snap.decks.find((x) => x.uniqueId === sessions[0].state.uniqueId);
  const healthy = snap.decks.find((x) => x.uniqueId !== sessions[0].state.uniqueId);
  assert.ok(frozen.driftPpm < -500000, 'frozen deck reads as large negative drift');
  assert.ok(Math.abs(healthy.driftPpm) < 20000, 'the other deck stays healthy');
  fleet.decks[0].unfreezeTimecode();
});

test('the snapshot carries no _-prefixed internals (review 2026-12-29 finding 3)', async (t) => {
  const { monitor } = await bootMonitor(t, 2, 100);
  // The drift ring populates after the first samples; the snapshot must
  // never expose it — the API/WS surface carries derived fields only.
  await waitFor(() => monitor.snapshot().decks.every((d) => d.driftPpm !== null), { timeout: 10000 });
  for (const d of monitor.snapshot().decks) {
    for (const key of Object.keys(d)) {
      assert.ok(!key.startsWith('_'), `snapshot deck entry leaks private field ${key}`);
    }
  }
});
