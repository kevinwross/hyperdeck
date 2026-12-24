// Fleet TC window (Kevin 2026-12-24): a take-scoped fleet TC operation must
// target a TC valid inside EVERY included deck's clip — clamped up to the
// latest clip start (aligned landing, no per-deck divergence), with decks
// whose start deviates beyond FLEET_TC_WINDOW_TOLERANCE_SEC (2 s) excluded
// loudly and never commanded, and an empty included window refused loudly.
// Pins the prior semantics too: a TC below a deck's clip start clamps, never
// fails (position-map toTimeline nearest-boundary rule).
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';
import { TAKE_STATUS } from '../src/daemon/take-manager.js';
import { tcToFrames, formatFrames } from '../src/shared/tc.js';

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

async function bootOrchestrator(t, { decks = 3 } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-tcw-'));
  const fleet = await startFakeFleet({ decks });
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
  await waitFor(() => orch.monitor.isFresh(2000));
  return { orch, eventStore, fleet, uids: roster.map((d) => d.uniqueId) };
}

// Record a short take, capture an early tag, stop and settle. Returns the
// settled take record for start-TC manipulation.
async function recordedTake(orch, uids, { commandedDurationSec = 8 } = {}) {
  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1, commandedDurationSec });
  assert.equal(rec.ok, true, 'recordAll must roll');
  await sleep(700);
  const cap = await orch.captureTag({ label: 'early' });
  const stop = await orch.stopAll({ verifyDelayMs: 50 });
  assert.deepEqual(stop.stillRecording, []);
  await orch.takeManager.settle();
  const take = orch.takeManager.takes.get(rec.take.takeName);
  assert.ok(take.status === TAKE_STATUS.VERIFIED || take.status === TAKE_STATUS.DEGRADED,
    `take must settle (got ${take.status})`);
  return { take, tag: cap.tag };
}

function shiftStart(take, index, frames) {
  const base = tcToFrames(take.decks[0].startTc, 60);
  take.decks[index].startTc = formatFrames(base + frames, 60);
}

// A bare prototype instance for the pure window arithmetic: the constructor
// requires a non-empty roster, but _fleetTcWindow only needs _uid/_deckName.
function bareOrchestrator() {
  const orch = Object.create(FleetOrchestrator.prototype);
  orch._uid = (session) => session.state.uniqueId;
  orch._deckName = (uid) => uid;
  return orch;
}

// ---- unit: _fleetTcWindow arithmetic ----

function stubSession(uid) { return { state: { uniqueId: uid } }; }

test('window spans latest start to earliest end when all starts are within tolerance', () => {
  const orch = bareOrchestrator();
  const take = {
    startTc: '00:01:00:00', commandedDurationSec: 8,
    decks: [
      { uniqueId: 'A', startTc: '00:01:00:00', frameCount: 480, fps: 60 },
      { uniqueId: 'B', startTc: '00:01:00:20', frameCount: 480, fps: 60 },
      { uniqueId: 'C', startTc: '00:01:00:10', frameCount: 500, fps: 60 },
    ],
  };
  const w = orch._fleetTcWindow(take, [stubSession('A'), stubSession('B'), stubSession('C')]);
  assert.equal(w.lo, tcToFrames('00:01:00:20', 60), 'lo is the latest start');
  assert.equal(w.hi, tcToFrames('00:01:00:00', 60) + 480, 'hi is the earliest end');
  assert.deepEqual(w.excluded, [], 'nothing excluded inside tolerance');
});

test('a deck starting beyond the tolerance is excluded by name and offset, not clamped into', () => {
  const orch = bareOrchestrator();
  const take = {
    startTc: '00:01:00:00', commandedDurationSec: 165,
    decks: [
      { uniqueId: 'A', startTc: '00:01:00:00', frameCount: 9900, fps: 60 },
      { uniqueId: 'B', startTc: '00:01:00:00', frameCount: 9900, fps: 60 },
      { uniqueId: 'C', startTc: '00:01:32:00', frameCount: 9900, fps: 60 }, // 32 s late (Kevin's example)
    ],
  };
  const w = orch._fleetTcWindow(take, [stubSession('A'), stubSession('B'), stubSession('C')]);
  assert.equal(w.excluded.length, 1, 'the 32 s-late deck is excluded');
  assert.equal(w.excluded[0].uniqueId, 'C');
  assert.match(w.excluded[0].reason, /deviates 32\.0 s from the take start \(tolerance 2 s\)/);
  assert.equal(w.lo, tcToFrames('00:01:00:00', 60), 'window spans the included decks only');
});

test('a deck starting far BEFORE the anchor is excluded symmetrically', () => {
  const orch = bareOrchestrator();
  const take = {
    startTc: '00:01:00:00', commandedDurationSec: 8,
    decks: [
      { uniqueId: 'A', startTc: '00:01:00:00', frameCount: 480, fps: 60 },
      { uniqueId: 'B', startTc: '00:00:50:00', frameCount: 480, fps: 60 }, // 10 s early
    ],
  };
  const w = orch._fleetTcWindow(take, [stubSession('A'), stubSession('B')]);
  assert.equal(w.excluded.length, 1);
  assert.equal(w.excluded[0].uniqueId, 'B');
  assert.equal(w.lo, tcToFrames('00:01:00:00', 60));
});

test('window is null when no deck carries a usable start TC', () => {
  const orch = bareOrchestrator();
  const take = { startTc: null, decks: [{ uniqueId: 'A', startTc: null, fps: 60 }] };
  assert.equal(orch._fleetTcWindow(take, [stubSession('A')]), null);
});

// ---- integration: loadTag clamps, excludes, refuses ----

test('loadTag clamps the fleet target up to the latest included start; all decks land aligned', async (t) => {
  const { orch, uids } = await bootOrchestrator(t);
  const { take, tag } = await recordedTake(orch, uids);
  // Deck B rolls 26 fr late — within tolerance: jitter, so clamp (not exclude).
  shiftStart(take, 1, 26);
  const res = await orch.loadTag(tag.id);
  assert.equal(res.seeked, true);
  assert.equal(res.windowClamped, true, 'the target was clamped into the window');
  const anchor = tcToFrames(take.startTc, 60);
  assert.equal(res.targetTc, formatFrames(anchor + 26, 60), 'effective target is the latest start');
  assert.deepEqual(res.loaded.excluded, [], 'nothing excluded inside tolerance');
  assert.ok(res.results.every((r) => r.ok), 'every included deck positioned');
  // Alignment: with the decks' uniform clip tables, the clamped target maps to
  // the same timeline offset on every deck — commanded frames are equal.
  const commanded = res.results.map((r) => r.commanded);
  assert.equal(new Set(commanded).size, 1, `all decks commanded to the same timeline point: ${commanded}`);
  await orch.stopAll({ verifyDelayMs: 50 });
});

test('loadTag excludes a deck beyond tolerance by name and reason; the rest load clean', async (t) => {
  const { orch, uids } = await bootOrchestrator(t);
  const { take, tag } = await recordedTake(orch, uids);
  // Deck C starts 30 s late — outside the 2 s tolerance: excluded, never commanded.
  shiftStart(take, 2, 30 * 60);
  const res = await orch.loadTag(tag.id);
  assert.equal(res.seeked, true);
  const excluded = res.results.filter((r) => r.excluded);
  assert.equal(excluded.length, 1, 'exactly one deck excluded');
  assert.equal(excluded[0].uniqueId, uids[2]);
  assert.match(excluded[0].error, /deviates 30\.0 s from the take start \(tolerance 2 s\)/);
  assert.equal(res.loaded.excluded.length, 1, 'the exclusion rides the load result banner surface');
  assert.equal(res.loaded.excluded[0].uniqueId, uids[2]);
  const positioned = res.results.filter((r) => !r.excluded);
  assert.ok(positioned.every((r) => r.ok), 'the included decks position');
  assert.equal(orch.fleetMode, 'READY');
  await orch.stopAll({ verifyDelayMs: 50 });
});

test('loadTag refuses loudly when the included ranges do not overlap (empty window)', async (t) => {
  const { orch, uids } = await bootOrchestrator(t, { decks: 2 });
  const { take, tag } = await recordedTake(orch, uids);
  // Both within tolerance (100 fr = 1.67 s) but B starts past A's end: no
  // TC is valid across both — the load must refuse, not clamp anyone.
  take.decks[0].frameCount = 90;
  shiftStart(take, 1, 100);
  take.decks[1].frameCount = 90;
  await assert.rejects(orch.loadTag(tag.id), /fleet TC window empty/);
});

// ---- pins: prior semantics preserved ----

test('a TC below every clip start clamps and never fails a deck (pre-window semantics)', async (t) => {
  const { orch } = await bootOrchestrator(t, { decks: 2 });
  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1, commandedDurationSec: 2 });
  assert.equal(rec.ok, true);
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
  // Far below any clip on the table: every deck clamps to its first clip
  // boundary — positioning succeeds, no deck fails.
  const seek = await orch.seekFleet({ tc: '00:00:00:00' });
  assert.ok(seek.results.every((r) => r.ok), `all decks clamp, none fails: ${JSON.stringify(seek.failed)}`);
  assert.equal(seek.windowClamped, false, 'no window given — no clamping reported');
});

test('seekFleet applies an explicit tcWindow and honors skipUids without commanding them', async (t) => {
  const { orch, uids } = await bootOrchestrator(t, { decks: 2 });
  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1, commandedDurationSec: 2 });
  assert.equal(rec.ok, true);
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
  const anchor = tcToFrames(rec.take.startTc ?? '00:00:00:00', 60);
  const lo = anchor + 60; // 1 s above any plausible target
  const seek = await orch.seekFleet({
    tc: '00:00:00:00',
    tcWindow: { lo, hi: lo + 600, fps: 60 },
    skipUids: [{ uniqueId: uids[1], reason: 'test exclusion' }],
  });
  assert.equal(seek.targetTc, formatFrames(lo, 60), 'target clamped up to the window floor');
  assert.equal(seek.windowClamped, true);
  const skipped = seek.results.find((r) => r.uniqueId === uids[1]);
  assert.equal(skipped.excluded, true);
  assert.equal(skipped.error, 'test exclusion');
  const moved = seek.results.find((r) => r.uniqueId === uids[0]);
  assert.ok(moved.ok, 'the non-skipped deck positioned at the clamped target');
});
