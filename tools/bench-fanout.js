// bench-fanout — T2.5 bench integration: one clean fan-out record/stop driven
// by the production orchestrator (gate → issue → roll confirmation → take
// record → stop → async post-take verify), against the real deck fleet.
//
// This is the milestone's bench gate: it must run clean (start TCs within
// tolerance, sane durations, stops verified) before M2 closes. It writes to
// the decks (records a short clip) — the testbench allocation covers it.
//
// Usage: node tools/bench-fanout.js [--hosts h1,h2,...] [--master h]
//        [--seconds 15] [--event bench]
// Defaults mirror probes/fanout-record.js (the bench-proven discipline).
// Exit: 0 = clean verified take; 1 = anything else (details printed).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';
import { TAKE_STATUS } from '../src/daemon/take-manager.js';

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
const seconds = parseInt(arg('seconds', '15'), 10);
const event = arg('event', 'bench');
if (!Number.isInteger(seconds) || seconds < 3) {
  console.error('FATAL: --seconds must be an integer >= 3');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowStamp = () => {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
};

const roster = hosts.map((h) => ({ uniqueId: null, name: h, host: h, ethPort: ETH_PORT, restPort: REST_PORT }));
const eventStore = new EventStore({ dir: path.join(REPO_ROOT, 'data', 'events') });
const orch = new FleetOrchestrator({
  roster,
  mode: 'armed',
  eventStore,
  eventId: 'bench',
  monitorIntervalMs: 1000,
});

const fail = async (msg) => {
  console.error(`BENCH FAILED: ${msg}`);
  await orch.stop().catch(() => {});
  process.exit(1);
};

console.log(`bench-fanout: hosts=${hosts.join(',')} master=${masterHost} seconds=${seconds}`);
const results = await orch.start();
for (const r of results) {
  console.log(`  connect ${r.key}: ${r.ok ? 'ok' : `FAILED (${r.error})`}`);
}
if (!results.every((r) => r.ok)) await fail('not all decks connected');

// TC master by unique id (DHCP-drift trap: never key by IP at runtime).
const masterSession = [...orch.sessions.values()].find((s) => s.host === masterHost);
orch.tcMasterDeckId = masterSession.state.uniqueId;
console.log(`  tc master: ${masterHost} = ${orch.tcMasterDeckId}`);

// Preflight: refuse if anything is already recording (a bench run never stops
// a live take — stop it first with the daemon or the runbook); every deck has
// input signal. Check all sessions first so every busy deck is named.
const busy = [];
for (const s of orch.sessions.values()) {
  const rec = await s.getRecord().catch(() => null);
  if (rec && rec.recording === true) busy.push(s.host);
}
if (busy.length) await fail(`already recording: ${busy.join(', ')} — refusing to stop a live take; stop it first with the daemon or the runbook (docs/runbook.md)`);
for (const s of orch.sessions.values()) {
  const fmt = await s.getInputVideoFormat().catch(() => null);
  if (!fmt || /none/i.test(fmt)) await fail(`${s.host}: no input signal (${fmt})`);
  console.log(`  preflight ${s.host}: input=${fmt}`);
}

// Wait for monitor freshness so the steady-state path is exercised only when
// genuinely verified; the first take of a cold session takes the full gate.
const t0 = Date.now();
while (!orch.monitor.isFresh(2000) && Date.now() - t0 < 15000) await sleep(100);
console.log(`  monitor fresh: ${orch.monitor.isFresh(2000)} (waited ${Date.now() - t0} ms)`);

const take = `t${nowStamp()}`;
console.log(`recordAll (take=${take}, commanded=${seconds}s) — full gate expected on cold start`);
const rec = await orch.recordAll({
  event, round: 'test', match: 0, take,
  commandedDurationSec: seconds,
  coldStart: true, // first take of the session: two-sample 4 s lockstep gate (D-3)
});
console.log(`  gate: ${JSON.stringify(rec.gate)}`);
for (const r of rec.results) {
  console.log(`  roll ${r.uniqueId}: ${r.rolled ? `ok (t+${r.rollMs} ms)` : `FAILED (${r.error ?? 'not confirmed'})`}`);
}
if (!rec.ok) await fail('no deck rolled — take not started');

console.log(`recording ${seconds}s …`);
await sleep(seconds * 1000 + 500);

console.log('stopAll …');
const stop = await orch.stopAll();
for (const r of stop.results) {
  console.log(`  stop ${r.uniqueId}: ${r.stopped === true ? 'verified' : `NOT VERIFIED (${r.error ?? 'still recording'})`}`);
}
if (stop.stillRecording.length > 0) await fail(`STILL RECORDING: ${stop.stillRecording.join(', ')} (R-42)`);

console.log('settling post-take verify (clip finalize delay + readback) …');
await orch.takeManager.settle();
const finalTake = orch.takeManager.takes.get(rec.take.takeName);
console.log(`take ${finalTake.takeName}: ${finalTake.status}`);
for (const d of finalTake.decks) {
  console.log(`  ${d.uniqueId}: file=${d.file} startTc=${d.startTc} frames=${d.frameCount}${d.anomaly ? `  ANOMALY: ${d.anomaly}` : ''}`);
}
if (finalTake.startTc) console.log(`  fleet startTc: ${finalTake.startTc}`);

await orch.stop();
if (finalTake.status !== TAKE_STATUS.VERIFIED) {
  console.error('BENCH FAILED: take did not verify clean');
  process.exit(1);
}
console.log('BENCH CLEAN: gate passed, all decks rolled, stops verified, take verified.');
process.exit(0);