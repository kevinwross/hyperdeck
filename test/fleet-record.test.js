// T2.2 + T2.3: fan-out record/stop (policy b, roll confirmation, stop flags)
// and the tiered pre-take gate (freshness vs full, master/slave/spread tiers),
// with fake-fleet fault injection. Persistence assertions go through the
// event-store (the only writer).
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeFleet, fakeUniqueId } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';
import { TAKE_STATUS, TakeManager } from '../src/daemon/take-manager.js';
import { HEALTH } from '../src/daemon/tc-monitor.js';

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

async function bootOrchestrator(t, { decks = 3, tcMasterDeckId = null, monitorIntervalMs = 200 } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-m2-'));
  const fleet = await startFakeFleet({ decks });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });
  const orch = new FleetOrchestrator({
    roster, mode: 'simulate', eventStore, eventId: 'test-event', tcMasterDeckId, monitorIntervalMs,
  });
  await orch.start();
  t.after(async () => {
    await orch.stop();
    await fleet.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  // Warm the monitor so the steady-state freshness gate applies.
  await waitFor(() => orch.monitor.isFresh(2000));
  return { fleet, orch, eventStore, dir, uids: fleet.decks.map((d) => d.uniqueId) };
}

test('recordAll → stopAll happy path: gate, roll confirmation, take verified, events persisted', async (t) => {
  const { orch, eventStore } = await bootOrchestrator(t);

  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  assert.equal(rec.gate.verdict, 'proceed');
  assert.equal(rec.gate.mode, 'freshness', 'warm monitor → steady-state freshness gate');
  assert.equal(rec.ok, true);
  assert.equal(rec.rolledCount, 3);
  assert.equal(orch.fleetMode, 'RECORDING');
  assert.equal(rec.take.status, TAKE_STATUS.RECORDING);
  // D-9 naming: commanded clip names carry the mac4 suffix, no extension.
  assert.deepEqual(
    rec.take.decks.map((d) => d.commandedClip).sort(),
    ['ev_r_1_1_0000', 'ev_r_1_1_0001', 'ev_r_1_1_0002'].sort()
  );

  await sleep(600); // let the take run briefly
  const stop = await orch.stopAll({ verifyDelayMs: 50 });
  assert.deepEqual(stop.stillRecording, [], 'every stop verified by readback');
  assert.ok(stop.results.every((r) => r.stopped === true));
  assert.equal(orch.fleetMode, 'IDLE');

  await orch.takeManager.settle();
  // The Start tag's offset backfill appends through the TAG manager, not the
  // take manager — settle it too or the log read races the backfill.
  await orch.tagManager.settle();
  const take = orch.takeManager.takes.get('ev_r_1_1');
  assert.equal(take.status, TAKE_STATUS.VERIFIED);
  assert.ok(take.startTc, 'verified take carries the fleet start TC');
  assert.ok(take.decks.every((d) => d.file && d.file.endsWith('.mp4')));

  const events = await eventStore.readAll('test-event');
  // tag-added: the automatic 'Start' tag recordAll opens every take with;
  // tag-updated/tag-backfill: verify settles startTc and the backfill fills
  // the Start offset (deterministic once both managers are settled).
  assert.deepEqual(events.map((e) => e.type), [
    'gate-verdict', 'take-created', 'take-disk', 'tag-added', 'take-stopped', 'take-verified', 'tag-updated', 'tag-backfill',
  ]);
});

test('recordAll stamps the recording disk; verify stamps foundOn; replay restores both (field round 13)', async (t) => {
  const { orch, eventStore } = await bootOrchestrator(t, { decks: 2 });
  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  const take = orch.takeManager.takes.get(rec.take.takeName);
  for (const d of take.decks) {
    assert.equal(d.disk.deviceName, 'sd1', 'fake /media/active names sd1');
    assert.equal(d.disk.workingsetIndex, 0);
    assert.equal(d.disk.volumeName, 'UNTITLED');
  }

  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
  for (const d of take.decks) {
    assert.equal(d.foundOn.deviceName, 'sd1', 'verify stamps where the clip was found');
    assert.equal(d.foundOn.workingsetIndex, 0);
  }

  const events = await eventStore.readAll('test-event');
  assert.ok(events.some((e) => e.type === 'take-disk'));
  const verified = events.find((e) => e.type === 'take-verified');
  assert.ok(verified.payload.decks.every((d) => d.disk && d.foundOn), 'verified payload carries both stamps');

  // Replay: a fresh TakeManager rebuilt from the log carries the stamps.
  const tm2 = new TakeManager({
    eventStore, eventId: 'test-event',
    readClips: async () => [], readActiveDisk: async () => null,
  });
  tm2.loadFromEvents(events);
  const replayed = tm2.takes.get(rec.take.takeName);
  assert.equal(replayed.decks[0].disk.deviceName, 'sd1');
  assert.equal(replayed.decks[0].foundOn.workingsetIndex, 0);
});

test('recordAll opens every take with an automatic Start tag; verify backfills its offset', async (t) => {
  const { orch, eventStore } = await bootOrchestrator(t, { decks: 2 });
  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });

  // The clip selector gets one live 'Start' tag per recording, anchored on
  // the new take; during recording the start TC is unknown → offset null.
  let tags = orch.tagManager.list({ match: 1 });
  assert.equal(tags.length, 1, 'exactly one tag: the automatic Start');
  assert.equal(tags[0].label, 'Start');
  assert.equal(tags[0].takeId, rec.take.takeName);
  assert.equal(tags[0].source, 'live');
  assert.equal(tags[0].offsetFrames, null);

  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
  // Verify settles startTc → the take listener backfills the Start offset.
  await waitFor(() => orch.tagManager.list({ match: 1 })[0]?.offsetFrames !== null, { timeout: 5000 });
  const [start] = orch.tagManager.list({ match: 1 });
  assert.equal(typeof start.offsetFrames, 'number');

  const events = await eventStore.readAll('test-event');
  assert.ok(events.some((e) => e.type === 'tag-added'));
});

test('decision events persist: gate verdict, load refusal, tag error (audit trail)', async (t) => {
  const { orch, eventStore } = await bootOrchestrator(t, { decks: 2 });
  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  assert.equal(rec.ok, true);

  // Busy refusal (D-21): load while RECORDING refuses and persists why.
  const tags = await orch.tagManager.list({ match: 1 });
  const refused = await orch.loadTag(tags[0].id);
  assert.equal(refused.seeked, false);

  // Capture refusal: a FINALIZING take refuses tags and persists why.
  const take = orch.takeManager.takes.get(rec.take.takeName);
  take.status = TAKE_STATUS.FINALIZING;
  await assert.rejects(orch.captureTag({ label: 'x' }), /FINALIZING/);
  take.status = TAKE_STATUS.RECORDING;

  const events = await eventStore.readAll('test-event');
  const gate = events.find((e) => e.type === 'gate-verdict');
  assert.equal(gate.payload.verdict, 'proceed');
  assert.equal(gate.payload.mode, 'freshness');
  const refusal = events.find((e) => e.type === 'load-refusal');
  assert.match(refusal.payload.reason, /RECORDING/);
  const tagErr = events.find((e) => e.type === 'tag-error');
  assert.match(tagErr.payload.error, /FINALIZING/);

  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
});

test('dryRun gate probe: verdict and tiers without rolling (task-4)', async (t) => {
  const { fleet, orch, uids } = await bootOrchestrator(t, { tcMasterDeckId: fakeUniqueId(0) });

  // Healthy probe: proceed, no take, no take-numbering advance, no deck command.
  const probe = await orch.recordAll({ event: 'ev', round: 'r', match: 7, take: 1, dryRun: true });
  assert.equal(probe.dryRun, true);
  assert.equal(probe.ok, true);
  assert.equal(probe.gate.verdict, 'proceed');
  assert.equal(probe.take, null);
  assert.equal(orch.takeManager.takes.size, 0, 'a probe creates no take');
  assert.equal(orch.matchState.take, 1, 'a probe does not advance take numbering');
  assert.equal(orch.fleetMode, 'IDLE', 'a probe issues no deck command');

  // Frozen master: the probe reports the abort a live POST would hit, with tiers.
  fleet.decks[0].freezeTimecode();
  await waitFor(() => {
    const e = orch.monitor.snapshot().decks.find((d) => d.uniqueId === uids[0]);
    return e && e.health === HEALTH.FROZEN;
  });
  const bad = await orch.recordAll({ event: 'ev', round: 'r', match: 7, take: 1, dryRun: true });
  assert.equal(bad.ok, false);
  assert.equal(bad.gate.verdict, 'abort');
  assert.match(bad.gate.reason, /master/i);
  assert.equal(bad.tiers.masterBad, true);
  assert.equal(bad.tiers.slaveBad.length, 0);
  assert.equal(bad.tiers.spreadBad, false);
  assert.equal(orch.takeManager.takes.size, 0, 'an aborted probe creates no take');
  fleet.decks[0].unfreezeTimecode();
});

test('re-verify repairs a stale degraded take and refuses in-flight takes (task-5)', async (t) => {
  const { orch } = await bootOrchestrator(t, { decks: 2 });
  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 5, take: 1 });
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
  const take = orch.takeManager.takes.get(rec.take.takeName);
  assert.equal(take.status, TAKE_STATUS.VERIFIED);

  // Stale state as _1_14 left it: the clip published after verify ran, so
  // the record says never-rolled with a confirmation-timeout anomaly.
  take.decks[0].rolled = false;
  take.decks[0].anomaly = 'roll failed (not confirmed within timeout)';
  take.status = TAKE_STATUS.DEGRADED;

  const repaired = await orch.takeManager.reVerify(take.takeName);
  assert.equal(repaired.status, TAKE_STATUS.VERIFIED, 're-verify finds the clip and re-verifies');
  assert.equal(repaired.decks[0].anomaly, null, 'stale anomaly cleared');
  assert.equal(repaired.decks[0].rolled, true, 'readback outranks the confirm flag');
  assert.ok(repaired.decks[0].file, 'deck record carries the clip file again');

  // In-flight refusal: a RECORDING take's verify is owned by finalize.
  const rec2 = await orch.recordAll({ event: 'ev', round: 'r', match: 5, take: 2 });
  await assert.rejects(orch.takeManager.reVerify(rec2.take.takeName), /in flight/);
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
});

test('verify-preview reports what verify would find without mutating the take (task-14)', async (t) => {
  const { fleet, orch } = await bootOrchestrator(t, { decks: 2 });
  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 9, take: 1 });
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
  const take = orch.takeManager.takes.get(rec.take.takeName);
  assert.equal(take.status, TAKE_STATUS.VERIFIED);

  // Clean table: preview agrees with the record.
  let preview = await orch.takeManager.verifyPreview(take.takeName);
  assert.equal(preview.status, TAKE_STATUS.VERIFIED);
  assert.equal(preview.wouldBeStatus, TAKE_STATUS.VERIFIED);
  assert.deepEqual(preview.anomalies, []);
  assert.ok(preview.decks.every((d) => d.file && Number.isFinite(d.frameCount)));

  // A deck's clips vanish (the _1_14 late-publish shape, inverted): the
  // preview sees the gap the record does not, without touching the record.
  const saved = [...fleet.decks[0].clips];
  fleet.decks[0].clips.length = 0;
  preview = await orch.takeManager.verifyPreview(take.takeName);
  assert.equal(take.status, TAKE_STATUS.VERIFIED, 'the record is untouched by a preview');
  assert.equal(preview.wouldBeStatus, TAKE_STATUS.DEGRADED);
  const gap = preview.decks.find((d) => d.uniqueId === fleet.decks[0].uniqueId);
  assert.match(gap.anomaly, /not found on readback/);
  fleet.decks[0].clips.push(...saved);

  // Restored: the gap closes and the verdict flips back.
  preview = await orch.takeManager.verifyPreview(take.takeName);
  assert.equal(preview.wouldBeStatus, TAKE_STATUS.VERIFIED);
  assert.deepEqual(preview.anomalies, []);
});

test('stamp override persists with a reason, logs old vs new, and replays at startup (task-15)', async (t) => {
  const { orch, eventStore } = await bootOrchestrator(t, { decks: 2 });
  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 10, take: 1 });
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
  const take = orch.takeManager.takes.get(rec.take.takeName);
  const uid = take.decks[0].uniqueId;

  // Refusals: no reason, unknown deck, no-op override.
  await assert.rejects(
    orch.takeManager.stampTake(take.takeName, { decks: [{ uniqueId: uid, file: 'x.mp4' }] }),
    /reason/
  );
  await assert.rejects(
    orch.takeManager.stampTake(take.takeName, { decks: [{ uniqueId: 'nope' }], reason: 'why' }),
    /unknown deck/
  );
  await assert.rejects(
    orch.takeManager.stampTake(take.takeName, { decks: [{ uniqueId: uid, file: take.decks[0].file }], reason: 'why' }),
    /changed nothing/
  );

  const stamped = await orch.takeManager.stampTake(take.takeName, {
    decks: [{ uniqueId: uid, disk: { deviceName: 'sd2', workingsetIndex: 1, volumeName: 'MANUAL' } }],
    reason: 'clip moved to sd2 mid-take; verify stamped the wrong slot',
  });
  assert.equal(stamped.changes.length, 1);
  assert.equal(stamped.changes[0].before.disk.deviceName, 'sd1', 'old vs new is in the audit record');
  assert.equal(stamped.changes[0].after.disk.deviceName, 'sd2');
  assert.equal(take.decks[0].disk.deviceName, 'sd2');

  const events = await eventStore.readAll('test-event');
  const stampedEvent = events.find((e) => e.type === 'take-stamped');
  assert.ok(stampedEvent, 'the override persists as an audited event');
  assert.match(stampedEvent.payload.reason, /sd2/);

  // Replay: a fresh manager rebuilt from the log keeps the override.
  const tm2 = new TakeManager({
    eventStore, eventId: 'test-event',
    readClips: async () => [], readActiveDisk: async () => null,
  });
  tm2.loadFromEvents(events);
  const replayed = tm2.takes.get(take.takeName);
  assert.equal(replayed.decks[0].disk.deviceName, 'sd2');
});

test('readClipsFor shows both clip planes with per-clip map usability (task-7)', async (t) => {
  const { orch, uids } = await bootOrchestrator(t, { decks: 2 });
  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 8, take: 1 });
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();

  const view = await orch.readClipsFor(uids[0]);
  assert.equal(view.uniqueId, uids[0]);
  assert.ok(view.fps > 0);
  assert.ok(!Number.isNaN(Date.parse(view.ts)));
  assert.ok(view.clips.some((c) => c.filePath === rec.take.decks[0].file), '/clips plane carries the take clip');
  // /timelines/0 entries carry (inTimecode, timelineIn, frameCount), not
  // filePath: match the take clip by its verified in-TC.
  const entry = view.timeline.find((c) => c.inTimecode === rec.take.decks[0].startTc);
  assert.ok(entry, 'timeline plane lists the take clip');
  assert.equal(entry.usable, true, 'a fully published clip is map-usable');
  assert.equal(view.mapBuildable, true);
  assert.equal(view.mapReason, null);

  await assert.rejects(orch.readClipsFor('no-such-deck'), /unknown deck/);
});

test('partial failure (b): a dead deck is flagged, healthy decks still roll, take degrades', async (t) => {
  const { fleet, orch, uids } = await bootOrchestrator(t);

  await fleet.decks[1].dropRest();
  await waitFor(() => {
    const e = orch.monitor.snapshot().decks.find((d) => d.uniqueId === uids[1]);
    return e && e.health === HEALTH.UNREADABLE;
  });

  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 2, take: 1 });
  assert.equal(rec.gate.verdict, 'proceed', 'slave-bad degrades, never aborts (D-1)');
  assert.equal(rec.gate.degraded, true);
  assert.deepEqual(rec.gate.badDecks, [uids[1]]);
  assert.equal(rec.ok, true);
  assert.equal(rec.rolledCount, 2);
  assert.equal(rec.failedCount, 1);
  const failed = rec.results.find((r) => !r.rolled);
  assert.equal(failed.uniqueId, uids[1]);
  assert.ok(failed.error, 'failure is classified with a reason');

  const stop = await orch.stopAll({ verifyDelayMs: 50 });
  assert.deepEqual(stop.stillRecording, [uids[1]], 'unverifiable stop is flagged, never assumed ok');

  await orch.takeManager.settle();
  const take = orch.takeManager.takes.get('ev_r_2_1');
  assert.equal(take.status, TAKE_STATUS.DEGRADED);
  const deadDeck = take.decks.find((d) => d.uniqueId === uids[1]);
  assert.ok(deadDeck.anomaly, 'the failed deck carries an anomaly flag');
});

test('tiered gate: frozen TC master aborts the take; override proceeds degraded', async (t) => {
  const { fleet, orch, uids } = await bootOrchestrator(t, { tcMasterDeckId: fakeUniqueId(0) });

  fleet.decks[0].freezeTimecode();
  await waitFor(() => {
    const e = orch.monitor.snapshot().decks.find((d) => d.uniqueId === uids[0]);
    return e && e.health === HEALTH.FROZEN;
  });

  const aborted = await orch.recordAll({ event: 'ev', round: 'r', match: 3, take: 1 });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.gate.verdict, 'abort');
  assert.match(aborted.gate.reason, /master/i);
  assert.equal(orch.fleetMode, 'IDLE');
  assert.equal(orch.takeManager.takes.size, 0, 'an aborted gate creates no take');

  const overridden = await orch.recordAll({ event: 'ev', round: 'r', match: 3, take: 1, overrideGates: true });
  assert.equal(overridden.ok, true);
  assert.equal(overridden.gate.overrideUsed, true);
  assert.equal(overridden.gate.degraded, true);

  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
  fleet.decks[0].unfreezeTimecode();
});

test('spread failure aborts by default (full gate), override proceeds degraded', async (t) => {
  const { fleet, orch } = await bootOrchestrator(t);
  // Diverge deck 1's chain TC by 5 s while it keeps advancing: the
  // silent-desync signature that is neither frozen nor unreadable. The
  // diverged chain stops verifying in lockstep: once the last-good timestamp
  // ages out (>2 s), the freshness gate no longer applies and the full
  // two-sample gate takes over — that is the D-3 mechanism under test.
  fleet.decks[1].offsetTimecode(5 * 60);
  // The diverged chain stops verifying in lockstep: once the last-good
  // timestamp ages out (>2 s), the freshness gate no longer applies and the
  // full two-sample gate takes over — that is the D-3 mechanism under test.
  await waitFor(() => !orch.monitor.isFresh(2000), { timeout: 8000 });

  const aborted = await orch.recordAll({ event: 'ev', round: 'r', match: 4, take: 1, fullGateGapMs: 200 });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.gate.mode, 'full');
  assert.equal(aborted.gate.verdict, 'abort');
  assert.match(aborted.gate.reason, /spread/i);

  const overridden = await orch.recordAll({ event: 'ev', round: 'r', match: 4, take: 1, overrideGates: true, fullGateGapMs: 200 });
  assert.equal(overridden.ok, true);
  assert.equal(overridden.gate.overrideUsed, true);

  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
});

// T2.4 regression (bench 2026-12-08): a retake reuses the take name after a
// daemon restart; the deck keeps the older clip and renames the new file with
// a collision suffix ({takeName}_{mac4}_{NNNN}). Verify must match both the
// commanded name and the deck's rename, and anchor to the NEWEST clip — or
// the take inherits a stale start TC and frame count (offsets minutes off).
async function bootTakeManager(t, clipsByUid) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-tvm-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return new TakeManager({
    eventStore: new EventStore({ dir }),
    eventId: 'test-event',
    readClips: async (uid) => clipsByUid[uid] ?? [],
  });
}

const UID_AA = '02:00:00:10:00:AA'; // mac4 = 00AA
const CLIP_AA = 'ev_r_1_1_00AA.mp4';
const CLIP_AA_COLLIDED = 'ev_r_1_1_00AA_0001.mp4'; // the deck's rename on name reuse
const F60 = { name: '1920x1080p60' };

async function verifyOneClipTake(t, clips) {
  const tm = await bootTakeManager(t, { [UID_AA]: clips });
  await tm.createTake({
    event: 'ev', round: 'r', match: 1, take: 1,
    participants: [{ uniqueId: UID_AA, name: 'deck' }],
    commandedDurationSec: 8,
  });
  await tm.markRollResults('ev_r_1_1', [{ uniqueId: UID_AA, rolled: true }]);
  await tm.finalize('ev_r_1_1', { verifyDelayMs: 0 });
  await tm.settle();
  return tm.takes.get('ev_r_1_1');
}

test('verify anchors a reused take name to the newest clipUniqueId (deck collision rename)', async (t) => {
  const stale = { filePath: CLIP_AA, clipUniqueId: 90, startTimecode: '10:00:00:00', frameCount: 100, videoFormat: F60 };
  const fresh = { filePath: CLIP_AA_COLLIDED, clipUniqueId: 96, startTimecode: '10:05:00:00', frameCount: 480, videoFormat: F60 };
  // Stale exact-name clip listed first (list order must not decide): 100 fr
  // would also trip the duration check, so VERIFIED + 480 fr proves the
  // renamed fresh clip won.
  const take = await verifyOneClipTake(t, [stale, fresh]);
  assert.equal(take.status, TAKE_STATUS.VERIFIED);
  assert.equal(take.startTc, '10:05:00:00');
  assert.equal(take.decks[0].frameCount, 480);
  assert.equal(take.decks[0].file, CLIP_AA_COLLIDED);
});

test('verify newest-clip fallback without clipUniqueId uses startTimecode', async (t) => {
  // Fixture-style entries (no clipUniqueId): the later TC wins even when
  // it is listed first.
  const stale = { filePath: CLIP_AA, startTimecode: '10:00:00:00', frameCount: 100, videoFormat: F60 };
  const fresh = { filePath: CLIP_AA_COLLIDED, startTimecode: '10:05:00:00', frameCount: 480, videoFormat: F60 };
  const take = await verifyOneClipTake(t, [fresh, stale]);
  assert.equal(take.status, TAKE_STATUS.VERIFIED);
  assert.equal(take.startTc, '10:05:00:00');
  assert.equal(take.decks[0].frameCount, 480);
});

test('recordAll refuses without persistence and while already RECORDING', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-m2b-'));
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(async () => { await fleet.stop(); await fs.rm(dir, { recursive: true, force: true }); });
  const orch = new FleetOrchestrator({
    roster: [{ uniqueId: fleet.decks[0].uniqueId, host: '127.0.0.1', ethPort: fleet.decks[0].ethPort, restPort: fleet.decks[0].restPort }],
    mode: 'simulate',
  });
  await orch.start();
  t.after(() => orch.stop());
  await assert.rejects(
    orch.recordAll({ event: 'e', round: 'r', match: 1, take: 1 }),
    /eventStore\+eventId/
  );
});

test('fault injection: a refusing deck degrades the take per policy (b) (task-18)', async (t) => {
  const { fleet, orch } = await bootOrchestrator(t, { decks: 3 });
  fleet.decks[1].setFaults({ refuseRecord: true });

  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 2, take: 1 });
  assert.equal(rec.ok, true, 'healthy decks still roll');
  assert.equal(rec.rolledCount, 2);
  assert.equal(rec.failedCount, 1);
  assert.equal(orch.fleetMode, 'RECORDING');

  const take = orch.takeManager.takes.get(rec.take.takeName);
  const flagged = take.decks.find((d) => d.uniqueId === fleet.decks[1].uniqueId);
  assert.equal(flagged.rolled, false);
  assert.match(flagged.anomaly, /roll failed/);

  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
  assert.equal(take.status, TAKE_STATUS.DEGRADED, 'a refused deck degrades the take');
});

test('still-recording escalation persists and broadcasts (task-22)', async (t) => {
  const { fleet, orch, eventStore } = await bootOrchestrator(t, { decks: 2 });
  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 3, take: 1 });
  assert.equal(rec.ok, true);

  // An unreadable deck cannot verify its stop: the escalation fires.
  await fleet.decks[0].dropRest();
  const broadcast = [];
  orch.on('fleet-event', (e) => broadcast.push(e));
  const stop = await orch.stopAll({ verifyDelayMs: 50 });
  assert.ok(stop.stillRecording.includes(fleet.decks[0].uniqueId), 'the unreadable deck is flagged');
  await orch.takeManager.settle();

  const events = await eventStore.readAll('test-event');
  const esc = events.find((e) => e.type === 'still-recording');
  assert.ok(esc, 'the escalation persists as a decision event');
  assert.deepEqual(esc.payload.uniqueIds, [fleet.decks[0].uniqueId]);
  assert.ok(broadcast.some((e) => e.type === 'still-recording'), 'the escalation also broadcasts');
});

test('explicit preview restore persists and broadcasts (task-22)', async (t) => {
  const { orch, eventStore } = await bootOrchestrator(t, { decks: 2 });
  const broadcast = [];
  orch.on('fleet-event', (e) => broadcast.push(e));
  const restored = await orch.restorePreviewFleet();
  assert.ok(Object.values(restored).every((v) => v === true), 'the fake decks restore cleanly');
  const events = await eventStore.readAll('test-event');
  assert.ok(events.some((e) => e.type === 'preview-restored'), 'the restore persists');
  assert.ok(broadcast.some((e) => e.type === 'preview-restored'), 'the restore broadcasts');
});

test('startup recovery adopts an in-progress recording and finishes it (T6.1)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-t61-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });
  const fleet = await startFakeFleet({ decks: 2 });
  t.after(() => fleet.stop());
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));

  // Daemon A rolls a take and "dies" mid-record: stop() closes sockets but
  // never touches the decks, so the fake fleet keeps rolling.
  const a = new FleetOrchestrator({ roster, mode: 'simulate', eventStore, eventId: 't61', monitorIntervalMs: 200 });
  await a.start();
  await waitFor(() => a.monitor.isFresh(2000));
  const rec = await a.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  assert.equal(rec.ok, true);
  await a.stop();

  // Daemon B restarts on the same log: the take is in flight again and the
  // decks still roll its clips — it must be adopted, not duplicated. Replay
  // mirrors startDaemon (index.js): takes/tags rebuild before start().
  const b = new FleetOrchestrator({ roster, mode: 'simulate', eventStore, eventId: 't61', monitorIntervalMs: 200 });
  const persisted = await eventStore.readAll('t61');
  b.takeManager.loadFromEvents(persisted);
  b.tagManager.loadFromEvents(persisted);
  await b.start();
  const take = b.takeManager.takes.get(rec.take.takeName);
  assert.ok(take, 'the replayed take is in memory');
  assert.equal(take.status, TAKE_STATUS.RECORDING);
  assert.ok(take.adoptedAt, 'the take is adopted at startup');
  assert.equal(b.fleetMode, 'RECORDING', 'the fleet reports the adopted recording');
  const events = await eventStore.readAll('t61');
  assert.ok(events.some((e) => e.type === 'take-adopted'), 'adoption persists');
  assert.equal(b.takeManager.takes.size, 1, 'adoption never duplicates the take');

  // The normal path finishes it.
  const stop = await b.stopAll({ verifyDelayMs: 50 });
  assert.deepEqual(stop.stillRecording, []);
  await b.takeManager.settle();
  assert.ok([TAKE_STATUS.VERIFIED, TAKE_STATUS.DEGRADED].includes(take.status));
  await b.stop();
});

test('adoption infers the single in-flight take when decks report no clip name (review 2026-12-29 finding 1)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-adopt-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });
  const fleet = await startFakeFleet({ decks: 2 });
  t.after(() => fleet.stop());
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));

  const a = new FleetOrchestrator({ roster, mode: 'simulate', eventStore, eventId: 'adopt1', monitorIntervalMs: 200 });
  await a.start();
  await waitFor(() => a.monitor.isFresh(2000));
  const rec = await a.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  assert.equal(rec.ok, true);
  await a.stop();

  // Restart: the honest fake answers {recording} only — adoption must infer
  // the take from the event log (exactly one in-flight candidate, every
  // recording deck a participant), never from a clip name.
  const b = new FleetOrchestrator({ roster, mode: 'simulate', eventStore, eventId: 'adopt1', monitorIntervalMs: 200 });
  b.takeManager.loadFromEvents(await eventStore.readAll('adopt1'));
  await b.start();
  const take = b.takeManager.takes.get(rec.take.takeName);
  assert.ok(take.adoptedAt, 'the take is adopted by inference');
  assert.equal(b.fleetMode, 'RECORDING');
  const adopted = (await eventStore.readAll('adopt1')).find((e) => e.type === 'take-adopted');
  assert.equal(adopted.payload.via, 'event-log-inference', 'the audit record names the inference path');
  assert.equal(adopted.payload.decks.length, 2, 'both recording decks are adopted');
  await b.stopAll({ verifyDelayMs: 50 });
  await b.stop();
});

test('adoption refuses to guess with two in-flight takes and nameless decks', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-adopt2-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });
  const fleet = await startFakeFleet({ decks: 2 });
  t.after(() => fleet.stop());
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));

  const a = new FleetOrchestrator({ roster, mode: 'simulate', eventStore, eventId: 'adopt2', monitorIntervalMs: 200 });
  await a.start();
  await waitFor(() => a.monitor.isFresh(2000));
  // Two takes rolled and left in flight: the replayed log then carries two
  // RECORDING candidates for the decks' nameless record state.
  await a.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  // The decks keep rolling take 1's clips; create take 2 as a second
  // participant-identical candidate without a second roll (the decks are
  // busy, but the log is what adoption reads).
  await a.takeManager.createTake({
    event: 'ev', round: 'r', match: 1, take: 2,
    participants: [...a.sessions.values()].map((s) => ({ uniqueId: a._uid(s), name: s.state.name })),
  });
  await a.stop();

  const b = new FleetOrchestrator({ roster, mode: 'simulate', eventStore, eventId: 'adopt2', monitorIntervalMs: 200 });
  b.takeManager.loadFromEvents(await eventStore.readAll('adopt2'));
  const broadcasts = [];
  b.on('fleet-event', (e) => broadcasts.push(e));
  await b.start();
  // Nameless decks + two candidates: nothing is adopted, every recording deck
  // is surfaced as an orphan, and the fleet does NOT claim RECORDING.
  assert.equal(b.fleetMode, 'IDLE', 'an ambiguous adoption never claims the fleet is recording');
  const orphans = broadcasts.find((e) => e.type === 'orphan-recording');
  assert.ok(orphans, 'the recording decks are surfaced as orphans');
  assert.equal(orphans.decks.length, 2);
  const adoptedEvents = (await eventStore.readAll('adopt2')).filter((e) => e.type === 'take-adopted');
  assert.equal(adoptedEvents.length, 0, 'nothing is adopted by guesswork');
  await b.stop();
});

test('low-space alert edge-triggers per deck+disk and clears (T6.4 partial)', async (t) => {
  const { orch, uids } = await bootOrchestrator(t, { decks: 2 });
  const events = [];
  orch.on('fleet-event', (e) => events.push(e));
  const session = orch.sessions.get(uids[0]);
  session.state.media = {
    workingset: [{ activeDisk: true, clipCount: 1, deviceName: 'sd1', index: 0, remainingRecordTime: 300, remainingSpace: 1e9, totalSpace: 2e9 }],
    activeIndex: 0, source: 'test',
  };

  await orch._checkLowSpace();
  const low = events.filter((e) => e.type === 'low-space');
  assert.equal(low.length, 1, 'one alert per deck+disk');
  assert.equal(low[0].uniqueId, uids[0]);
  assert.equal(low[0].remainingRecordTimeSec, 300);

  await orch._checkLowSpace();
  assert.equal(events.filter((e) => e.type === 'low-space').length, 1, 'edge-triggered: no repeat while low');

  session.state.media.workingset[0].remainingRecordTime = 3600;
  await orch._checkLowSpace();
  assert.ok(events.some((e) => e.type === 'space-ok' && e.uniqueId === uids[0]), 'clearing fires space-ok once');
  await orch._checkLowSpace();
  assert.equal(events.filter((e) => e.type === 'space-ok').length, 1, 'space-ok is edge-triggered too');
});
