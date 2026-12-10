// bench-tags — M4 bench gate: tag during a live record, click-loads-ready
// (D-21/D-22), and export round-trip — on the real fleet, through the
// production orchestrator.
//
// Phases:
//   1  tag during record: record a short take; capture presets + an explicit
//      label WHILE rolling (live source). Verify: absTc advances with the
//      chain (E-5 field data), offsets backfill on verify and are sane.
//   2  click loads ready: loadTag(mid-take tag) → frame-exact fleet seek →
//      READY + loaded shape; then a second recording makes the click inert
//      (D-21: seeked false, reason names the mode).
//   3  export round-trip: json/csv/m3u8 written to data/exports/, re-read
//      from disk, parsed, counts verified.
//
// Writes to decks: phase 1 records one short clip; phase 2 starts/stops a
// second short take (testbench allocation).
// Usage: node tools/bench-tags.js [--hosts ...] [--master h]
// Exit: 0 = all phases clean; 1 = any failure (details printed).
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';
import { TAKE_STATUS } from '../src/daemon/take-manager.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ETH_PORT = 9993;
const REST_PORT = 80;
const DEFAULT_HOSTS = ['192.168.10.153', '192.168.10.227', '192.168.10.151', '192.168.10.238'];
const SETTINGS = {
  tagLabels: ['penalty', 'score', 'good defense', 'crazy', 'noteworthy', 'watch'],
  preRollSec: 2,
};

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

const roster = hosts.map((h) => ({ uniqueId: null, name: h, host: h, ethPort: ETH_PORT, restPort: REST_PORT }));
const orch = new FleetOrchestrator({
  roster,
  mode: 'armed',
  eventStore: new EventStore({ dir: path.join(REPO_ROOT, 'data', 'events') }),
  eventId: 'bench-tags',
  monitorIntervalMs: 1000,
  settings: SETTINGS,
});

console.log(`bench-tags: hosts=${hosts.join(',')} master=${masterHost}`);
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

// Return every deck to preview (E-5: display TC is chain-TC only in preview;
// positioned/stopped decks read position-relative and look frozen).
for (const s of sessions) {
  const r = await s.previewEnable(true).then(() => 'ok').catch((e) => `ERR ${e.message}`);
  console.log(`  preview enable ${s.host}: ${r}`);
}
const t0 = Date.now();
while (!orch.monitor.isFresh(2000) && Date.now() - t0 < 15000) await sleep(100);
console.log(`  monitor fresh: ${orch.monitor.isFresh(2000)} (waited ${Date.now() - t0} ms)`);

// ---- Phase 1: tag during a live record ----
console.log('\nPhase 1: tag during record (live source, E-5 field data)');
let takeName = null;
{
  const rec = await orch.recordAll({
    event: 'bench', round: 'tags', match: 0, take: 1,
    commandedDurationSec: 8,
    coldStart: true,
  });
  check(rec.ok, 'recordAll rolled every deck', `rolled ${rec.rolledCount}/${rec.results.length}`);
  if (!rec.ok) {
    console.error(`BENCH FAILED: take not started (gate: ${JSON.stringify(rec.gate)})`);
    await orch.stop();
    process.exit(1);
  }
  takeName = rec.take.takeName;

  // Capture while rolling: presets at two moments + an explicit label.
  const first = await orch.captureTag({ presetIndex: 1 }); // 'score'
  check(first.tag.source === 'live', 'capture during recording is source=live', first.tag.source);
  check(first.tag.offsetFrames === null, 'live capture has no offset yet (start TC unverified)');
  const tc1 = first.tag.absTc;
  await sleep(3000);
  const second = await orch.captureTag({ presetIndex: 0 }); // 'penalty'
  const tc2 = second.tag.absTc;
  check(tc2 > tc1, `master display TC advanced during recording (E-5 field data)`, `${tc1} → ${tc2}`);
  await sleep(3000); // land the explicit tag ~6 s in, inside the 4–10 s window
  const third = await orch.captureTag({ label: 'bench explicit' });
  check(third.tag.label === 'bench explicit' && third.tag.presetLabelId === null, 'explicit label capture');
  // Duplicate semantics on hardware are timing-dependent (the TC clock
  // advances between HTTP calls) — observe, don't assert (dedupe itself is
  // unit-tested with fixed TCs).
  const dup = await orch.captureTag({ label: 'bench explicit' });
  console.log(`        duplicate probe: ${dup.duplicate ? 'suppressed (same TC frame)' : 'distinct tag (TC advanced between calls)'}`);

  await sleep(3000);
  const stop = await orch.stopAll({ verifyDelayMs: 4000 });
  check(stop.stillRecording.length === 0, 'all stops verified', stop.stillRecording.join(',') || 'none');
  await orch.takeManager.settle();
  const take = orch.takeManager.takes.get(takeName);
  check(take.status === TAKE_STATUS.VERIFIED || take.status === TAKE_STATUS.DEGRADED,
    'post-take verify settled', take.status);

  // E-8 data: what state do decks sit in right after a recording stops?
  const postStatus = await Promise.all(sessions.map(async (s) => {
    try { return (await s.transportInfo()).status ?? '?'; } catch { return 'ERR'; }
  }));
  console.log(`        deck statuses right after stop: ${postStatus.join(', ')}`);

  // Offsets backfill once the start TC is known.
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const all = [first, second, third].every((c) => orch.tagManager.get(c.tag.id).offsetFrames !== null);
    if (all) break;
    await sleep(200);
  }
  await orch.tagManager.settle();
  const fps = 60;
  for (const c of [first, second, third]) {
    const tag = orch.tagManager.get(c.tag.id);
    const sane = tag.offsetFrames !== null && tag.offsetFrames >= -5 && tag.offsetFrames <= 12 * fps;
    check(sane, `offset backfilled + sane for "${tag.label}"`, `offset=${tag.offsetFrames} absTc=${tag.absTc}`);
  }
  // Captures landed ~0 s / ~3 s / ~6 s into the take: offsets must be
  // strictly increasing and the last one inside a 4–10 s window.
  const o1 = orch.tagManager.get(first.tag.id).offsetFrames;
  const o2 = orch.tagManager.get(second.tag.id).offsetFrames;
  const o3 = orch.tagManager.get(third.tag.id).offsetFrames;
  if (o1 !== null && o2 !== null && o3 !== null) {
    check(o1 < o2 && o2 < o3, 'offsets increase with capture time', `${o1} < ${o2} < ${o3}`);
    check(o3 >= 240 && o3 <= 600, 'last offset tracks elapsed time (4–10 s window)', `${o3} fr`);
  }

  // Return decks to preview before the next gate (E-5: a stopped, positioned
  // deck reads position-relative/frozen display TC — the gate cannot prove
  // lockstep there). previewEnable preserves position; it is a no-op if the
  // deck already sits in preview.
  for (const s of sessions) {
    await s.previewEnable(true).catch(() => {});
  }
  const t1 = Date.now();
  while (!orch.monitor.isFresh(2000) && Date.now() - t1 < 15000) await sleep(100);
  console.log(`  monitor fresh after stop + preview: ${orch.monitor.isFresh(2000)} (waited ${Date.now() - t1} ms)`);
}

// ---- Phase 2: click loads ready (D-21/D-22) ----
console.log('\nPhase 2: tag click → load-ready (idle seek; inert during record)');
{
  const tags = orch.tagManager.list({ match: '0' });
  const mid = tags.find((t) => t.offsetFrames !== null && t.offsetFrames > 120) ?? tags[0];
  check(Boolean(mid), 'a tag with a backfilled offset exists for loading');
  if (mid) {
    const res = await orch.loadTag(mid.id);
    check(res.seeked === true, 'idle click seeks (frame-exact per-deck deltas inside loadTag)');
    check(orch.fleetMode === 'READY', 'fleet entered READY', orch.fleetMode);
    check(orch.loaded?.tagId === mid.id, 'loaded state set', JSON.stringify(orch.loaded));
    // loadTag left the fleet positioned: stopped + positioned decks read
    // position-relative frozen display TC (E-5 / findings §14), which the
    // monitor would score master-bad → gate abort. Restore preview (position
    // preserved) and let the monitor re-verify lockstep before the next gate.
    for (const s of sessions) {
      await s.previewEnable(true).catch(() => {});
    }
    const t2 = Date.now();
    while (!orch.monitor.isFresh(2000) && Date.now() - t2 < 15000) await sleep(100);
    console.log(`  monitor fresh after seek + preview: ${orch.monitor.isFresh(2000)} (waited ${Date.now() - t2} ms)`);
    // D-21: a second recording makes the click inert.
    const rec2 = await orch.recordAll({
      event: 'bench', round: 'tags', match: 0, take: 2,
      commandedDurationSec: 3,
      coldStart: false, // steady-state freshness path
    });
    for (const r of rec2.results ?? []) {
      if (!r.rolled) console.log(`  WARN deck ${r.uniqueId} did not roll: ${r.error ?? 'roll unconfirmed'}`);
    }
    check(rec2.ok, 'second take rolled (inertness needs a RECORDING fleet)',
      `rolled ${rec2.rolledCount}${rec2.ok ? '' : ` gate=${JSON.stringify(rec2.gate)}`}`);
    if (rec2.ok) {
      const busy = await orch.loadTag(mid.id);
      check(busy.seeked === false, 'click inert during RECORDING (D-21)');
      check(/RECORDING/.test(busy.reason ?? ''), 'reason names the mode', busy.reason);
      await orch.stopAll({ verifyDelayMs: 500 });
      await orch.takeManager.settle();
    }
  }
}

// ---- Phase 3: export round-trip ----
console.log('\nPhase 3: export round-trip (json/csv/m3u8 → disk → parse)');
{
  const takes = [...orch.takeManager.takes.values()];
  const exportDir = path.join(REPO_ROOT, 'data', 'exports');
  await fs.mkdir(exportDir, { recursive: true });
  const s = stamp();
  for (const format of ['json', 'csv', 'm3u8']) {
    const ex = await orch.tagManager.export({ format, takes });
    const file = path.join(exportDir, `${s}.${format === 'm3u8' ? 'm3u8' : format}`);
    await fs.writeFile(file, ex.content, 'utf8');
    const back = await fs.readFile(file, 'utf8');
    check(back === ex.content, `${format} written + re-read identical`, path.relative(REPO_ROOT, file));
    if (format === 'json') {
      const parsed = JSON.parse(back);
      const liveTags = orch.tagManager.list().filter((t) => !t.deleted);
      check(parsed.tags.length === liveTags.length, 'json tag count matches live tags', `${parsed.tags.length}`);
      check(parsed.tags.every((t) => t.absTc && t.takeId && (t.offsetFrames !== null || t.source === 'live')),
        'json tags carry take-anchored TC + label');
    } else if (format === 'csv') {
      const lines = back.trim().split('\n');
      const liveTags = orch.tagManager.list();
      check(lines.length === liveTags.length + 1, 'csv rows = header + live tags', `${lines.length - 1} rows`);
      check(lines[0].startsWith('takeName,matchId,offsetFrames,absTc,label'), 'csv header');
    } else {
      const extinf = (back.match(/#EXTINF/g) || []).length;
      check(back.startsWith('#EXTM3U'), 'm3u8 header');
      check(extinf === orch.tagManager.list().length, 'playlist entries = live tags', `${extinf}`);
    }
  }
}

// Cleanup: settle, return decks to preview.
await orch.stopAll({ verifyDelayMs: 500 }).catch(() => {});
await orch.takeManager?.settle();
await orch.tagManager?.settle();
for (const sess of sessions) {
  await sess.previewEnable(true).catch(() => {});
}
await orch.stop();

console.log(`\n${failures.length === 0 ? 'BENCH CLEAN' : `BENCH FAILED: ${failures.length} check(s): ${failures.join('; ')}`}`);
process.exit(failures.length === 0 ? 0 : 1);