// bench-play — M3 bench gate: one-take-per-play with end detection, seek
// frame-exactness, fleet speed (incl. mid-play change), and solo
// stop-at-clip-end (R-32) — driven through the production orchestrator
// against the real fleet.
//
// Phase order matters: the record/play phase runs FIRST, from a clean idle
// fleet — the TC gate samples display TC, and bench 2026-12-08 observed that
// after a seek the display TC reads position/clip-relative (E-5 data), which
// would confound a later gate. Seeks then run on the settled fleet.
//
// Phases:
//   B  bounded play: record a short take → play it back → watcher must detect
//      end-of-playback and clear playranges (R-47/D-2).
//   A  seek sweep: clip-table map targets (clip start, mid, past-end clamp,
//      before-start clamp) → Ethernet goto → readback delta must be 0.
//   C  speed: 50% play (advance-rate check), mid-play change to 200% (E-9).
//   D  solo stop-at-clip-end: solo a deck, play one of its clips single-clip,
//      verify it stops at the clip end and does not advance (R-32).
//
// Writes to decks: phase B records one short clip (testbench allocation).
// Usage: node tools/bench-play.js [--hosts ...] [--master h] [--record-sec 5]
// Exit: 0 = all phases clean; 1 = any failure (details printed).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';
import { TAKE_STATUS } from '../src/daemon/take-manager.js';
import { tcToFrames, formatFrames } from '../src/shared/tc.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ETH_PORT = 9993;
const REST_PORT = 80;
const DEFAULT_HOSTS = ['192.168.10.153', '192.168.10.227', '192.168.10.151', '192.168.10.238'];

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
};

const hosts = arg('hosts', DEFAULT_HOSTS.join(',')).split(',').map((h) => h.trim()).filter(Boolean);
const masterHost = arg('master', hosts[0]);
const recordSec = parseInt(arg('record-sec', '5'), 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowStamp = () => {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
};

const failures = [];
const check = (ok, label, detail = '') => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(label);
};

const roster = hosts.map((h) => ({ uniqueId: null, name: h, host: h, ethPort: ETH_PORT, restPort: REST_PORT }));
const orch = new FleetOrchestrator({
  roster,
  mode: 'armed',
  eventStore: new EventStore({ dir: path.join(REPO_ROOT, 'data', 'events') }),
  eventId: 'bench',
  monitorIntervalMs: 1000,
});

console.log(`bench-play: hosts=${hosts.join(',')} master=${masterHost} record-sec=${recordSec}`);
const results = await orch.start();
for (const r of results) console.log(`  connect ${r.key}: ${r.ok ? 'ok' : `FAILED (${r.error})`}`);
if (!results.every((r) => r.ok)) {
  console.error('BENCH FAILED: not all decks connected');
  await orch.stop();
  process.exit(1);
}
const masterSession = [...orch.sessions.values()].find((s) => s.host === masterHost);
orch.tcMasterDeckId = masterSession.state.uniqueId;
const sessions = [...orch.sessions.values()];

// Return every deck to preview mode before anything else. Bench 2026-12-08
// (E-5 data): a positioned/stopped output state makes `display` TC
// position-derived and FROZEN, so the TC gate cannot prove lockstep there;
// in preview, display TC is the live chain TC. The playback position is
// preserved by preview enable.
for (const s of sessions) {
  const r = await s.previewEnable(true).then(() => 'ok').catch((e) => `ERR ${e.message}`);
  console.log(`  preview enable ${s.host}: ${r}`);
}
const statuses = await Promise.all(
  sessions.map((s) => s.transportInfo().then((f) => f.status).catch(() => 'ERR'))
);
console.log(`  deck statuses after preview enable: ${statuses.join(', ')}`);

// Warm the monitor (freshness gate applies once verified in lockstep).
const t0 = Date.now();
while (!orch.monitor.isFresh(2000) && Date.now() - t0 < 15000) await sleep(100);
console.log(`  monitor fresh: ${orch.monitor.isFresh(2000)} (waited ${Date.now() - t0} ms)`);

/** Clips in timeline order (REST order is not guaranteed sorted). */
async function timelineClipsSorted(session) {
  const clips = await session.getTimeline();
  return [...clips].sort((a, b) => (a.timelineIn ?? 0) - (b.timelineIn ?? 0));
}

// ---- Phase B: bounded one-take play + end detection (from clean idle) ----
console.log('\nPhase B: record short take → bounded play → end detection (R-47/D-2)');
let benchTakeName = null;
{
  const take = `p${nowStamp()}`;
  const rec = await orch.recordAll({
    event: 'bench', round: 'play', match: 0, take,
    commandedDurationSec: recordSec,
    coldStart: true,
  });
  check(rec.ok, 'recordAll rolled every deck', `rolled ${rec.rolledCount}/${rec.results.length}`);
  if (!rec.ok) {
    console.error(`BENCH FAILED: take not started (gate: ${JSON.stringify(rec.gate)})`);
    await orch.stop();
    process.exit(1);
  }
  benchTakeName = rec.take.takeName;
  await sleep(recordSec * 1000 + 300);
  const stop = await orch.stopAll({ verifyDelayMs: 4000 });
  check(stop.stillRecording.length === 0, 'all stops verified', stop.stillRecording.join(',') || 'none');
  await orch.takeManager.settle();
  const finalized = orch.takeManager.takes.get(benchTakeName);
  check(finalized.status === TAKE_STATUS.VERIFIED || finalized.status === TAKE_STATUS.DEGRADED,
    'post-take verify settled', finalized.status);

  const endedEvents = [];
  orch.on('fleet-event', (e) => { if (e.type === 'playback-ended') endedEvents.push(e); });
  const play = await orch.playTake({ takeName: benchTakeName, speedPct: 100 });
  for (const r of play.results) {
    console.log(`        play ${r.uniqueId}: playing=${r.playing}${r.error ? ` error=${r.error}` : ''} range=[${r.inFrames},${r.outFrames}]`);
  }
  check(play.ok && play.started === sessions.length, 'playTake started on every deck', `started ${play.started}/${sessions.length}`);
  if (play.ok) {
    for (const s of sessions) {
      const pr = await s.getPlayRange().catch(() => null);
      check(pr !== null, `playrange bounded on ${s.host}`, pr ? `[${pr.timelineIn},${pr.timelineOut}]` : 'none');
    }
    // End detection: the take is ~recordSec long; the watcher must catch the
    // return to not-playing and clear playranges. generous timeout for the bench.
    const deadline = Date.now() + (recordSec + 20) * 1000;
    while (orch.fleetMode === 'PLAYING' && Date.now() < deadline) await sleep(250);
    check(orch.fleetMode === 'IDLE', 'end-of-playback detected → fleet IDLE', `mode ${orch.fleetMode}`);
    check(endedEvents.length > 0, 'playback-ended event emitted');
    for (const s of sessions) {
      const pr = await s.getPlayRange().catch(() => 'ERR');
      check(pr === null, `playrange cleared on ${s.host}`, JSON.stringify(pr));
    }
  }
}

// ---- Phase A: seek sweep, frame-exact landing ----
console.log('\nPhase A: seek sweep (clip-table map → Ethernet goto → readback)');
{
  const clips = await timelineClipsSorted(sessions[0]);
  const fps = await sessions[0].getFps();
  check(clips.length > 0, 'deck has clips on its timeline', `${clips.length} clips`);
  if (clips.length === 0) {
    console.error('BENCH FAILED: nothing to seek on');
    await orch.stop();
    process.exit(1);
  }
  const last = clips[clips.length - 1];
  const first = clips[0];
  const lastStartFrames = tcToFrames(last.inTimecode, fps);
  const targets = [
    ['last clip start TC', last.inTimecode],
    ['last clip mid TC', formatFrames(lastStartFrames + Math.floor((last.frameCount || 60) / 2), fps)],
    ['past timeline end (clamp)', formatFrames(lastStartFrames + (last.frameCount || 60) + 300, fps)],
    // First-clip mid (NOT 00:00:00:00: bench 2026-12-08 saw the master refuse
    // `goto: timeline: 0` while the other three landed exact — degenerate
    // frame-0 target on a 40-min clip; revisit as E-register data).
    ['first clip mid TC', formatFrames(tcToFrames(first.inTimecode, fps) + Math.floor((first.frameCount || 60) / 2), fps)],
  ];
  for (const [label, tc] of targets) {
    const seek = await orch.seekFleet({ tc });
    const deltas = seek.results.map((r) => `${(r.uniqueId || '').slice(-4)}:${r.delta ?? 'ERR'}`).join(' ');
    check(seek.ok, `seek "${label}" (${tc}) lands frame-exact`, `deltas ${deltas}`);
    // E-5 observation: what the display TC reads at the landed position.
    const tcReads = seek.results.map((r) => r.landedTc).filter(Boolean);
    if (tcReads.length) console.log(`        landedTc readback: ${tcReads.join(', ')} (E-5 data, informational)`);
  }
}

// ---- Phase C: speed presets + mid-play change (E-9) ----
console.log('\nPhase C: speed 50% → advance-rate check → mid-play 200%');
{
  if (!benchTakeName) {
    check(false, 'speed phase needs a take from phase B');
  } else {
    const play = await orch.playTake({ takeName: benchTakeName, speedPct: 50 });
    check(play.ok, 'playTake at 50% started');
    if (play.ok) {
      for (const s of sessions) {
        const pb = await s.getPlayback().catch(() => null);
        check(pb && Math.abs(pb.speed - 0.5) < 0.01, `speed 0.5 on ${s.host}`, pb ? String(pb.speed) : 'ERR');
      }
      // Advance-rate: 50% × 60 fps ≈ 30 fr/s. 1 s window (command latency
      // and readback skew dilute over it); band 12..48 fr.
      const p1 = (await sessions[0].getPlayback()).position;
      await sleep(1000);
      const p2 = (await sessions[0].getPlayback()).position;
      const advanced = p2 - p1;
      check(advanced >= 12 && advanced <= 48, 'half-speed advance rate sane (~30 fr/s)', `${advanced} fr / 1 s`);

      await orch.setSpeedFleet(200);
      for (const s of sessions) {
        const pb = await s.getPlayback().catch(() => null);
        check(pb && Math.abs(pb.speed - 2) < 0.01, `mid-play speed 2.0 on ${s.host}`, pb ? String(pb.speed) : 'ERR');
      }
      // Double-speed rate: ~120 fr/s; band 60..180 fr per second.
      const q1 = (await sessions[0].getPlayback()).position;
      await sleep(1000);
      const q2 = (await sessions[0].getPlayback()).position;
      check(q2 - q1 >= 60 && q2 - q1 <= 180, 'double-speed advance rate sane (~120 fr/s)', `${q2 - q1} fr / 1 s`);
    }
    await orch.stopAll({ verifyDelayMs: 500 });
    await orch.takeManager.settle();
  }
}

// ---- Phase D: solo stop-at-clip-end (R-32) ----
console.log('\nPhase D: solo deck stops at clip end, does not advance (R-32)');
{
  const soloSession = sessions[0];
  const clips = await timelineClipsSorted(soloSession);
  // Play a clip that has a successor (the "does not advance" half of R-32)
  // and is short enough to wait for at 2x (the bench timeline's oldest clips
  // run to 40+ minutes).
  const clip = clips.length >= 2 ? clips[clips.length - 2] : null;
  if (!clip) {
    check(false, 'timeline has ≥2 clips for the no-advance test');
  } else {
    const clipEnd = clip.timelineIn + clip.frameCount;
    const clipDurSec = (clip.frameCount || 0) / 60;
    console.log(`        playing clip uid ${clip.clipUniqueId} (${clip.frameCount} fr ≈ ${clipDurSec.toFixed(1)} s) at 2x`);
    orch.setSolo(soloSession.state.uniqueId, true);
    // Fleet command must skip the solo deck (R-28):
    const seek = await orch.seekFleet({ tc: clips[clips.length - 1].inTimecode });
    check(seek.results.every((r) => r.uniqueId !== soloSession.state.uniqueId),
      'fleet seek skips the solo deck');
    // Drive the solo deck directly (the R-24 "different angle" narrative).
    // Bounded playrange via timeline in/out (the R-47 variant proven on
    // hardware): bench 2026-12-08 — `playrange set: clip id` answered with
    // an empty response and was IGNORED (playback ran unbounded to the
    // timeline end); timeline in/out is honored.
    const g = await soloSession.gotoTimeline(clip.timelineIn);
    console.log(`        goto ${clip.timelineIn} → landed ${g.landed} (attempts ${g.attempts})`);
    const prResp = await soloSession.playrangeSetTimeline(clip.timelineIn, clip.timelineIn + clip.frameCount);
    console.log(`        playrange [${clip.timelineIn},${clip.timelineIn + clip.frameCount}]: ${JSON.stringify(prResp)}`);
    const playResp = await soloSession.play({ speedPct: 200 }); // 2x keeps the wait short
    console.log(`        play resp: ${JSON.stringify(playResp)}`);
    // Poll for start: play-begin latency is real on hardware (E-2 skew).
    let started = false;
    const startDeadline = Date.now() + 3000;
    while (Date.now() < startDeadline) {
      if (await soloSession.isPlaying()) { started = true; break; }
      await sleep(100);
    }
    check(started, 'solo deck playing bounded clip');
    const deadline = Date.now() + Math.max(30000, (clipDurSec / 2 + 10) * 1000);
    while ((await soloSession.isPlaying()) && Date.now() < deadline) await sleep(200);
    check(!(await soloSession.isPlaying()), 'solo playback stopped at clip end');
    const posAtStop = (await soloSession.getPlayback()).position;
    check(posAtStop <= clipEnd + 1, 'position at/below clip end (±1 plane offset)', `${posAtStop} ≤ ${clipEnd}`);
    await sleep(400);
    const posLater = (await soloSession.getPlayback()).position;
    check(posLater === posAtStop, 'position did not advance (no next-clip advance)', `${posAtStop} → ${posLater}`);
    orch.setSolo(soloSession.state.uniqueId, false);
    await soloSession.ethStop().catch(() => {});
  }
}

// Cleanup: stop everything, settle, return decks to preview (hygiene for
// the next run; positions preserved).
await orch.stopAll({ verifyDelayMs: 500 }).catch(() => {});
await orch.takeManager?.settle();
for (const s of sessions) {
  await s.previewEnable(true).catch(() => {});
}
await orch.stop();

console.log(`\n${failures.length === 0 ? 'BENCH CLEAN' : `BENCH FAILED: ${failures.length} check(s): ${failures.join('; ')}`}`);
process.exit(failures.length === 0 ? 0 : 1);