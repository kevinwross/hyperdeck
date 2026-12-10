// bench-solo-fms — M5 bench gate: solo masking + fleet-stop override +
// auto-fleet rejoin + FMS mock auto-start/stop, on the real fleet through
// the production orchestrator + adapter.
//
// Phases:
//   S1  solo masks the fleet record (R-28); fleet stop applies to everyone
//       (R-31 — the solo deck is in the stop set even when not recording)
//   S2  the solo deck records itself (D-13 transport live when solo); the
//       fleet record still masks it; fleet stop stops its recording (R-31)
//   S3  auto-fleet rejoins at record-start (R-29/R-34: resync + participate)
//   F   FMS mock: arm → match-start auto-starts a scoped take → duplicate
//       ignored → match-stop defers by post-roll → auto-stop fires (D-11)
//
// Writes to decks: three short takes + one solo recording (testbench
// allocation). E-19 note: a deck can refuse/unconfirm record while
// finalizing the previous file — the runner keeps a generous window after
// each stop and reports any refusal honestly (policy b, never assumed).
// Usage: node tools/bench-solo-fms.js [--hosts ...] [--master h]
// Exit: 0 = all phases clean; 1 = any failure (details printed).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';
import { FmsAdapter } from '../src/daemon/fms-adapter.js';
import { FmsMock } from '../src/daemon/fms-mock.js';
import { TAKE_STATUS } from '../src/daemon/take-manager.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ETH_PORT = 9993;
const REST_PORT = 80;
const DEFAULT_HOSTS = ['192.168.10.153', '192.168.10.227', '192.168.10.151', '192.168.10.238'];
// Solo target: 192.168.10.227 (7c2e0d16836e). .238 (7c2e0d193a1e) carries
// the E-19 finalize quirk and stays out of the solo write phases.
const SOLO_UID = '7c2e0d16836e';
const RUN_STAMP = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
};

const hosts = arg('hosts', DEFAULT_HOSTS.join(',')).split(',').map((h) => h.trim()).filter(Boolean);
const masterHost = arg('master', hosts[0]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').slice(0, 15);

const failures = [];
const check = (ok, label, detail = '') => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(label);
};
const note = (msg) => console.log(`        ${msg}`);
const warnUnrolled = (results) => {
  for (const r of results ?? []) {
    if (r.rolled === false) console.log(`  WARN deck ${r.uniqueId} did not roll: ${r.error ?? 'roll unconfirmed'} (E-19?)`);
  }
};

const roster = hosts.map((h) => ({ uniqueId: null, name: h, host: h, ethPort: ETH_PORT, restPort: REST_PORT }));
const orch = new FleetOrchestrator({
  roster,
  mode: 'armed',
  eventStore: new EventStore({ dir: path.join(REPO_ROOT, 'data', 'events') }),
  eventId: `bench-solo-fms-${RUN_STAMP}`,
  monitorIntervalMs: 1000,
});
const adapter = new FmsAdapter({ orchestrator: orch, event: 'bench_fms', postRollSec: 2 });
orch.fmsAdapter = adapter;
const mock = new FmsMock(adapter);
const deckSnap = (uid) => orch.snapshot().decks.find((d) => d.uniqueId === uid);

console.log(`bench-solo-fms: hosts=${hosts.join(',')} master=${masterHost} solo=${SOLO_UID}`);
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
if (!deckSnap(SOLO_UID)) {
  console.error(`BENCH FAILED: solo target ${SOLO_UID} not in roster`);
  await orch.stop();
  process.exit(1);
}

for (const s of sessions) {
  const r = await s.previewEnable(true).then(() => 'ok').catch((e) => `ERR ${e.message}`);
  console.log(`  preview enable ${s.host}: ${r}`);
}
const t0 = Date.now();
while (!orch.monitor.isFresh(2000) && Date.now() - t0 < 15000) await sleep(100);
console.log(`  monitor fresh: ${orch.monitor.isFresh(2000)} (waited ${Date.now() - t0} ms)`);

// ---- S1: solo masks the fleet record; fleet stop applies to everyone ----
console.log('\nS1: solo masks fleet record (R-28); fleet stop includes everyone (R-31)');
{
  orch.setSolo(SOLO_UID, true);
  check(deckSnap(SOLO_UID).solo === true, 'solo flag set', SOLO_UID);
  const rec1 = await orch.recordAll({
    event: 'bench', round: 'solo', match: 0, take: 1,
    commandedDurationSec: 6, coldStart: true,
  });
  warnUnrolled(rec1.results);
  check(rec1.ok && rec1.rolledCount === 3, 'fleet record masked the solo deck (3/4 rolled)',
    `rolled ${rec1.rolledCount}/4${rec1.ok ? '' : ` gate=${JSON.stringify(rec1.gate)}`}`);
  check(!rec1.results.some((r) => r.uniqueId === SOLO_UID), 'no command result for the solo deck');
  await sleep(600);
  const stop1 = await orch.stopAll({ verifyDelayMs: 4000 });
  check(stop1.stillRecording.length === 0, 'stops verified', stop1.stillRecording.join(',') || 'none');
  check(stop1.results.some((r) => r.uniqueId === SOLO_UID), 'fleet stop INCLUDED the solo deck (R-31)');
  await orch.takeManager.settle();
}

// ---- S2: the solo deck records itself; fleet stop stops it ----
console.log('\nS2: solo deck records itself (D-13); fleet stop stops the recording (R-31)');
{
  await sleep(4000); // E-19: generous finalize window before the next record
  const soloRec = await orch.deckControl(SOLO_UID, 'record', { clipName: `bench_solo_${stamp()}` });
  check(soloRec.result?.rolled === true, 'solo deck rolled its own recording');
  await sleep(500);
  const rec2 = await orch.recordAll({
    event: 'bench', round: 'solo', match: 0, take: 2,
    commandedDurationSec: 4, coldStart: false,
  });
  warnUnrolled(rec2.results);
  check(rec2.ok && rec2.rolledCount === 3, 'fleet record still masks the recording solo deck',
    `rolled ${rec2.rolledCount}/4${rec2.ok ? '' : ` gate=${JSON.stringify(rec2.gate)}`}`);
  await sleep(400);
  const stop2 = await orch.stopAll({ verifyDelayMs: 4000 });
  check(stop2.stillRecording.length === 0, 'all stops verified (incl. the solo recording)',
    stop2.stillRecording.join(',') || 'none');
  await sleep(300);
  check(deckSnap(SOLO_UID).recording === false, 'the solo recording actually stopped');
  await orch.takeManager.settle();
}

// ---- S3: auto-fleet rejoins at record-start ----
console.log('\nS3: auto-fleet rejoins at record-start (R-29/R-34)');
{
  orch.setAutoFleet(SOLO_UID, true);
  const rejoins = [];
  const listener = (e) => { if (e.type === 'rejoin') rejoins.push(e); };
  orch.on('fleet-event', listener);
  await sleep(4000); // E-19 window
  const rec3 = await orch.recordAll({
    event: 'bench', round: 'solo', match: 0, take: 3,
    commandedDurationSec: 4, coldStart: false,
  });
  warnUnrolled(rec3.results);
  check(rec3.ok && rec3.rolledCount === 4, 'the rejoining deck rolled with the fleet',
    `rolled ${rec3.rolledCount}/4${rec3.ok ? '' : ` gate=${JSON.stringify(rec3.gate)}`}`);
  const last = rejoins.at(-1);
  check(Boolean(last?.rejoined?.includes(SOLO_UID)), 'rejoin emitted for the deck', JSON.stringify(last ?? null));
  check(deckSnap(SOLO_UID).solo === false, 'solo cleared by the rejoin');
  orch.off('fleet-event', listener);
  await sleep(400);
  await orch.stopAll({ verifyDelayMs: 4000 });
  await orch.takeManager.settle();
  const t1 = Date.now();
  while (!orch.monitor.isFresh(2000) && Date.now() - t1 < 15000) await sleep(100);
}

// ---- F: FMS mock auto-start/stop with post-roll ----
console.log('\nF: FMS mock — arm, match-start auto-starts, duplicate ignored, post-roll auto-stop (D-11)');
{
  adapter.setArmed(true);
  await sleep(4000); // E-19 window
  const started = await mock.matchStart(1, 'bench');
  check(started.ok === true && started.rolledCount === 4, 'match-start auto-started the fleet take',
    JSON.stringify(started));
  const fmsTake = orch.takeManager.takes.get(started.takeName);
  check(fmsTake?.matchId === '1', 'FMS take carries the match identity (R-36)', fmsTake?.matchId ?? '(none)');

  const dup = await mock.matchStart(1, 'bench');
  check(dup.ignored === 'duplicate', 'duplicate match-start ignored (D-11)', JSON.stringify(dup));

  const stopped = await mock.matchStop(1);
  check(stopped.postRoll === 2, 'match-stop deferred by the 2 s post-roll', JSON.stringify(stopped));
  const tF = Date.now();
  while (adapter.snapshot().takeName !== null && Date.now() - tF < 20000) await sleep(200);
  check(adapter.snapshot().takeName === null, 'auto-stop fired after the post-roll', `waited ${Date.now() - tF} ms`);
  check(orch.fleetMode === 'IDLE', 'fleet returned to IDLE', orch.fleetMode);
  await orch.takeManager.settle();
  const fmsFinal = orch.takeManager.takes.get(started.takeName);
  check(fmsFinal?.status === TAKE_STATUS.VERIFIED || fmsFinal?.status === TAKE_STATUS.DEGRADED,
    'FMS take settled', fmsFinal?.status ?? '(none)');
}

// Cleanup: settle, return decks to preview.
await orch.stopAll({ verifyDelayMs: 500 }).catch(() => {});
await orch.takeManager?.settle();
for (const sess of sessions) {
  await sess.previewEnable(true).catch(() => {});
}
await orch.stop();

console.log(`\n${failures.length === 0 ? 'BENCH CLEAN' : `BENCH FAILED: ${failures.length} check(s): ${failures.join('; ')}`}`);
process.exit(failures.length === 0 ? 0 : 1);