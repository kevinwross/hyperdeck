// M3 sim gate: seek frame-exactness, one-take-per-play with end detection,
// fleet speed (incl. mid-play change), solo masking with fleet-stop override
// (R-31), and solo stop-at-clip-end without advancing (R-32).
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';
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

async function boot(t, { decks = 2 } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-m3-'));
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
  const sessions = [...orch.sessions.values()];
  return { fleet, orch, eventStore, sessions, uids: fleet.decks.map((d) => d.uniqueId) };
}

/** Record → stop → settle, returning the verified take (has startTc + frameCounts). */
async function makeTake(orch, { event = 'ev', round = 'r', match = 1, take = 1, runMs = 700 } = {}) {
  const rec = await orch.recordAll({ event, round, match, take, commandedDurationSec: runMs / 1000 });
  assert.equal(rec.ok, true, 'recordAll must roll');
  // Let the take run its commanded duration: wait on the take's own clock
  // (startedAt) instead of a fixed sleep — a state-derived lower bound that
  // fails loudly on expiry instead of drifting with host load.
  const running = orch.takeManager.takes.get(rec.take.takeName);
  await waitFor(() => Date.now() - Date.parse(running.startedAt) >= runMs, { timeout: runMs + 10000 });
  const stop = await orch.stopAll({ verifyDelayMs: 50 });
  assert.deepEqual(stop.stillRecording, []);
  await orch.takeManager.settle();
  const finalized = orch.takeManager.takes.get(rec.take.takeName);
  assert.ok(finalized.startTc, 'verified take must carry startTc');
  return finalized;
}

test('seekFleet lands frame-exact on every deck (clip-table map + Ethernet goto + readback)', async (t) => {
  const { orch, sessions } = await boot(t);
  // The map is built from the clip table — a take must exist first.
  const take = await makeTake(orch, { runMs: 700 });
  const startTcFrames = tcToFrames(take.startTc, 60);

  // Target = the take's start TC → every deck lands exactly on its clip's
  // timeline in-point (delta 0 = frame-exact landing).
  const seek = await orch.seekFleet({ tc: take.startTc });
  assert.equal(seek.ok, true, `all decks must land frame-exact: ${JSON.stringify(seek.failed)}`);
  assert.ok(seek.results.every((r) => r.delta === 0));

  // Target 2 s past the (≈0.7 s) clip → clamped to the table's out-edge
  // (D-22: never fall through), and the clamped command still lands exact.
  const pastEnd = formatFrames(startTcFrames + 120, 60);
  const seek2 = await orch.seekFleet({ tc: pastEnd });
  assert.equal(seek2.ok, true, `clamped seek must land exact: ${JSON.stringify(seek2.failed)}`);
  for (const r of seek2.results) {
    assert.equal(r.delta, 0, `deck ${r.uniqueId} must land exactly`);
  }
});

test('playTake: bounded one-take play, end detected, playrange cleared after (R-47/D-2)', async (t) => {
  const { orch, sessions } = await boot(t);
  const take = await makeTake(orch);

  const events = [];
  orch.on('fleet-event', (e) => events.push(e));

  const play = await orch.playTake({ takeName: take.takeName });
  assert.equal(play.ok, true);
  assert.equal(play.started, sessions.length);
  assert.equal(orch.fleetMode, 'PLAYING');

  // Bounded: a playrange exists on every deck and brackets the take in-point.
  for (const s of sessions) {
    const pr = await s.getPlayRange();
    assert.ok(pr && Number.isFinite(pr.timelineIn) && pr.timelineOut > pr.timelineIn,
      `deck must carry a bounded playrange, got ${JSON.stringify(pr)}`);
    assert.equal((await s.isPlaying()), true);
  }

  // End-of-playback: the take is ~0.7 s long; the watcher must detect the
  // return to not-playing, clear the playranges, and return the fleet to IDLE.
  await waitFor(() => orch.fleetMode === 'IDLE', { timeout: 15000 });
  // The watcher flips the fleet to IDLE BEFORE the audit append and the
  // broadcast land, so poll for the event instead of assuming it arrived
  // with IDLE (the flake seen under back-to-back runs).
  await waitFor(() => events.some((e) => e.type === 'playback-ended'), { timeout: 5000 });
  assert.ok(events.some((e) => e.type === 'playback-ended'), 'playback-ended must be emitted');
  for (const s of sessions) {
    assert.equal(await s.getPlayRange(), null, 'playrange must be cleared after play');
    assert.equal(await s.isPlaying(), false);
  }
});

test('playTake without takeName plays the loaded take; refuses loudly with nothing loaded', async (t) => {
  const { orch, sessions } = await boot(t);
  const take = await makeTake(orch);

  // Name omitted with nothing loaded: refuse, never guess a take.
  await assert.rejects(() => orch.playTake({}), /play needs takeName, or a loaded take/);

  // The UI's PLAY contract, over the API: an omitted name plays the loaded take.
  orch.loaded = { tagId: 't1', takeName: take.takeName, targetTc: take.startTc, file: null, seeked: true };
  const play = await orch.playTake({});
  assert.equal(play.ok, true);
  assert.equal(play.started, sessions.length);
  await waitFor(() => orch.fleetMode === 'IDLE', { timeout: 15000 });
});

test('playTake continues a READY load from the scrubbed position, not the clip head (field report 2026-12-29)', async (t) => {
  const { orch, sessions } = await boot(t);
  // A take long enough to scrub into the middle of.
  const take = await makeTake(orch, { runMs: 5000 });
  const startTcFrames = tcToFrames(take.startTc, 60);
  // 1 s into the 5 s take — a mid-clip position well inside the clip. (The
  // fake's wall-clock recording lands ~5 s; seeking beyond it would clamp
  // to the table end and fail the position assertion.)
  const midTc = formatFrames(startTcFrames + 60, 60); // 1 s in

  // READY at a mid-clip position (what the shuttle scrub + tag load produce).
  const seek = await orch.seekFleet({ tc: midTc });
  assert.equal(seek.ok, true, `seek must land: ${JSON.stringify(seek.failed)}`);
  orch.loaded = { tagId: 't1', takeName: take.takeName, targetTc: seek.targetTc, file: null, seeked: true };

  const play = await orch.playTake({});
  assert.equal(play.ok, true);
  assert.equal(play.started, sessions.length);
  // The play in-point is the scrub position in TIMELINE frames: the clip's
  // timeline offset from its own start (timelineIn + the TC delta within the
  // clip), not an absolute chain-TC frame.
  const targetFrames = tcToFrames(seek.targetTc, 60) - startTcFrames;
  for (const r of play.results) {
    assert.equal(r.fromLoadedTc, true, `deck ${r.uniqueId} must play from the loaded TC`);
    assert.ok(Math.abs(r.inFrames - targetFrames) <= 2,
      `deck ${r.uniqueId} must be commanded at the scrubbed position, got ${r.inFrames} (want ~${targetFrames})`);
  }
  // The deck's position at play start sits at (or just past) the scrubbed
  // in-point — the fake advances position from the wall clock, so allow a
  // small elapsed-time tolerance rather than pinning to the exact frame.
  for (const s of sessions) {
    const pb = await s.getPlayback();
    assert.ok(pb.position >= targetFrames - 2,
      `deck must start at or past the scrubbed position, got ${pb.position}`);
    const pr = await s.getPlayRange();
    assert.ok(pr && pr.timelineIn <= targetFrames, 'the playrange still starts at the clip head');
  }
  await waitFor(() => orch.fleetMode === 'IDLE', { timeout: 15000 });
});

test('playTake with an explicit different takeName ignores another take\'s loaded position', async (t) => {
  const { orch } = await boot(t);
  const takeA = await makeTake(orch, { take: 1, runMs: 1500 });
  const takeB = await makeTake(orch, { take: 2, runMs: 1500 });

  // Load take A at a mid position, then play take B explicitly: B must start
  // from its own head, never from A's scrub position.
  const startA = tcToFrames(takeA.startTc, 60);
  const seek = await orch.seekFleet({ tc: formatFrames(startA + 400, 60) });
  orch.loaded = { tagId: 't1', takeName: takeA.takeName, targetTc: seek.targetTc, file: null, seeked: true };

  const play = await orch.playTake({ takeName: takeB.takeName });
  assert.equal(play.ok, true);
  for (const r of play.results) {
    assert.equal(r.fromLoadedTc, false, 'an explicit different take plays from its head');
  }
  await waitFor(() => orch.fleetMode === 'IDLE', { timeout: 15000 });
});

test('fleet speed: presets apply fleet-wide; mid-play change takes effect (R-22/E-9)', async (t) => {
  const { orch, sessions } = await boot(t);
  const take = await makeTake(orch, { runMs: 2500 }); // long enough to observe speed

  const play = await orch.playTake({ takeName: take.takeName, speedPct: 50 });
  assert.equal(play.ok, true);
  for (const s of sessions) {
    const pb = await s.getPlayback();
    assert.equal(pb.speed, 0.5, 'slow-mo preset must apply');
  }
  // Position advances at half rate. The fake derives playback position from
  // the wall clock (anchor + elapsed × 60 fps × speed), so the robust
  // assertion is the observed RATE: a fixed frame window after a fixed sleep
  // breaks on a loaded host where the sleep overshoots. Half speed must stay
  // far below 1× (60 fps) and clearly above a stall.
  const p1 = (await sessions[0].getPlayback()).position;
  const t1 = Date.now();
  await sleep(300);
  const p2 = (await sessions[0].getPlayback()).position;
  const advanced = p2 - p1;
  const elapsedSec = (Date.now() - t1) / 1000;
  assert.ok(advanced >= 4, `half-speed play must advance (got ${advanced} frames)`);
  assert.ok(advanced / elapsedSec >= 15 && advanced / elapsedSec <= 45,
    `half-speed advance rate out of range: ${(advanced / elapsedSec).toFixed(1)} fps over ${elapsedSec.toFixed(2)} s (expect ~30 = ½ × 60)`);

  // Mid-play change to 2x.
  const speeds = await orch.setSpeedFleet(200);
  assert.ok(speeds.every((s) => s.error === undefined || s.playing === true || s.speed !== null));
  for (const s of sessions) {
    const pb = await s.getPlayback();
    assert.equal(pb.speed, 2, 'mid-play speed change must apply fleet-wide');
  }

  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
});

test('solo masks fleet commands; fleet stop still reaches the solo deck (R-28/R-31)', async (t) => {
  const { orch, uids } = await boot(t);
  orch.setSolo(uids[0], true);
  assert.equal(orch.isSolo(orch._findSession(uids[0])), true);
  // Masking is the explicit opt-out under the plan's default-ON auto-fleet:
  // a solo deck with auto-fleet left implicit rejoins at seek (D-23).
  orch.setAutoFleet(uids[0], false);

  const seek = await orch.seekFleet({ tc: '00:00:00:00' });
  assert.equal(seek.results.length, 1, 'solo deck must not receive fleet seeks');
  assert.equal(seek.results[0].uniqueId, uids[1]);

  const stop = await orch.stopAll({ verifyDelayMs: 50 });
  assert.equal(stop.results.length, 2, 'fleet stop applies to EVERY deck incl. solo (R-31)');
  assert.ok(stop.results.some((r) => r.uniqueId === uids[0]));

  // Unknown deck is loud.
  assert.throws(() => orch.setSolo('NOPE', true), /unknown deck/);
});

test('R-32: a solo deck playing stops at its clip end and does not advance', async (t) => {
  const { orch, fleet, sessions } = await boot(t, { decks: 1 });
  const session = sessions[0];
  // Two clips on the deck's timeline.
  await makeTake(orch, { take: 1, runMs: 500 });
  await makeTake(orch, { take: 2, runMs: 500 });
  const clips = await session.getTimeline();
  assert.equal(clips.length, 2, 'two clips must exist on the timeline');
  const [clip1, clip2] = clips;
  assert.ok(clip2.timelineIn >= clip1.timelineIn + clip1.frameCount, 'clips must not overlap');

  // Solo the deck, seek to clip 1's start, play single-clip.
  orch.setSolo(session.state.uniqueId, true);
  await session.gotoTimeline(clip1.timelineIn);
  await session.play({ singleClip: true });
  assert.equal(await session.isPlaying(), true);

  // It must stop at clip 1's end — and STAY there (no advance into clip 2).
  await waitFor(async () => (await session.isPlaying()) === false, { timeout: 10000 });
  const clip1End = clip1.timelineIn + clip1.frameCount;
  const posAtStop = (await session.getPlayback()).position;
  assert.ok(posAtStop <= clip1End,
    `must stop at clip end, position ${posAtStop} vs end ${clip1End}`);
  await sleep(300);
  const posLater = (await session.getPlayback()).position;
  assert.equal(posLater, posAtStop, 'a stopped solo deck must NOT advance (R-32)');
  assert.ok(posLater < clip2.timelineIn + clip2.frameCount || posLater <= clip1End,
    'position must remain at the clip-1 boundary');
  void fleet;
});

test('seek-preview predicts landings, clamps, and exclusions without touching decks (task-12)', async (t) => {
  const { orch } = await boot(t, { decks: 2 });
  const take = await makeTake(orch);
  assert.ok(take.startTc, 'verified take carries startTc');

  // At the take start: every deck predicts a landing inside its table.
  const view = await orch.seekPreview({ tc: take.startTc });
  assert.equal(view.decks.length, 2);
  assert.ok(view.decks.every((d) => Number.isFinite(d.timeline)), 'every deck predicts a landing');
  assert.ok(view.decks.every((d) => d.clamped === false), 'inside the table, no clamp');
  assert.equal(view.excluded.length, 0);

  // Before the first clip: the D-22 clamp is predicted, not discovered.
  const early = await orch.seekPreview({ tc: '00:00:00:00' });
  assert.ok(early.decks.every((d) => d.clamped === true), 'a pre-table target clamps');

  // Garbage TC: every deck excluded with a loud reason, nothing predicted.
  const bad = await orch.seekPreview({ tc: 'not-a-tc' });
  assert.equal(bad.decks.length, 0);
  assert.equal(bad.excluded.length, 2);
  assert.match(bad.excluded[0].reason, /unreadable/i);

  // No deck command: the fleet never left IDLE.
  assert.equal(orch.fleetMode, 'IDLE');
});

test('playback end persists and broadcasts the decision with its preview map (task-22)', async (t) => {
  const { orch, eventStore } = await boot(t, { decks: 2 });
  const take = await makeTake(orch, { runMs: 700 });
  const broadcast = [];
  orch.on('fleet-event', (e) => broadcast.push(e));
  await orch.playTake({ takeName: take.takeName });
  await waitFor(() => orch.fleetMode === 'IDLE', { timeout: 15000 });
  // The broadcast rides AFTER the persisted decision record (the watcher
  // awaits the audit append before emitting), so once the broadcast is
  // visible the event-store read below is race-free.
  await waitFor(() => broadcast.some((e) => e.type === 'playback-ended'), { timeout: 5000 });
  await orch.takeManager.settle();

  const events = await eventStore.readAll('test-event');
  const ended = events.filter((e) => e.type === 'playback-ended');
  assert.ok(ended.length >= 1, 'playback end persists as a decision event');
  assert.ok(Array.isArray(ended[0].payload.decks), 'the payload carries the played decks');
  assert.ok(ended[0].payload.preview && typeof ended[0].payload.preview === 'object', 'the watcher\'s restore rides in the payload');
  assert.ok(broadcast.some((e) => e.type === 'playback-ended'), 'playback end also broadcasts');
});

// Shutdown-drain regression (the ENOTEMPTY teardown flake): the playback
// watcher's iteration ends in an event-store append, so stop() must await the
// in-flight iteration before resolving — otherwise the append outlives stop()
// and races the temp-dir cleanup (or is lost at process exit). The tick is
// gated here so the in-flight state is deterministic, not timing-dependent.
test('stop() drains the in-flight watcher iteration before resolving', async (t) => {
  const { orch } = await boot(t);
  let release;
  const gate = new Promise((r) => { release = r; });
  orch._watcherTick = async () => { await gate; };
  orch._startWatcher();
  try {
    await sleep(300); // the 250 ms interval fires once and picks up the gated tick
    let resolved = false;
    const stopping = orch.stop().then(() => { resolved = true; });
    await sleep(150);
    assert.equal(resolved, false, 'stop() must wait for the in-flight watcher iteration');
    release();
    await stopping;
    assert.equal(resolved, true, 'stop() resolves once the watcher iteration completes');
  } finally {
    release(); // never leave the gate dangling — the harness teardown stop() must not hang
  }
});
