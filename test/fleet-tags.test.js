// T4.2: tag capture during recording (live source, offsets backfilled when
// verify settles), review capture with preset labels from settings, and the
// D-21/D-22 load-ready gate (inert during rec/play; clamped seek on idle;
// READY state + loaded shape). Persistence assertions go through the
// event-store (the only writer).
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { EventStore } from '../src/daemon/event-store.js';
import { TAKE_STATUS } from '../src/daemon/take-manager.js';
import { readyBannerText } from '../src/shared/ui-model.js';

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

async function bootOrchestrator(t, { decks = 2, monitorIntervalMs = 200, settings = null } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-m4-'));
  const fleet = await startFakeFleet({ decks });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });
  const orch = new FleetOrchestrator({
    roster, mode: 'simulate', eventStore, eventId: 'test-event', monitorIntervalMs, settings,
  });
  await orch.start();
  t.after(async () => {
    await orch.stop();
    await orch.tagManager?.settle().catch(() => {});
    await fleet.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await waitFor(() => orch.monitor.isFresh(2000));
  return { fleet, orch, eventStore, uids: fleet.decks.map((d) => d.uniqueId) };
}

test('captureTag refuses without a take, during FINALIZING, and on bad presets', async (t) => {
  const { orch } = await bootOrchestrator(t);
  await assert.rejects(orch.captureTag({ label: 'score' }), /no take to tag/);

  // FINALIZING refuses (architecture §3: tag press disabled while finalizing).
  const participants = [...orch.sessions.values()].map((s) => ({ uniqueId: orch._uid(s), name: s.state.name }));
  const take = await orch.takeManager.createTake({
    event: 'ev', round: 'r', match: 9, take: 9, participants, commandedDurationSec: 5,
  });
  take.status = TAKE_STATUS.FINALIZING;
  await assert.rejects(orch.captureTag({ takeName: take.takeName, label: 'x' }), /FINALIZING/);
  take.status = TAKE_STATUS.RECORDING;

  // Preset validation (no settings labels configured → empty label refuses).
  await assert.rejects(orch.captureTag({ takeName: take.takeName, presetIndex: 0 }), /requires a label/);
  await assert.rejects(orch.captureTag({ takeName: take.takeName, presetIndex: 6 }), /presetIndex/);
});

test('live capture during a recording backfills offsets when verify settles; review capture uses preset labels', async (t) => {
  const { orch, eventStore } = await bootOrchestrator(t, {
    settings: { tagLabels: ['penalty', 'score', '', '', '', ''], preRollSec: 2 },
  });

  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  assert.equal(rec.ok, true);

  // Live capture mid-recording: source live, no offset yet (start TC unknown).
  const live = await orch.captureTag({ presetIndex: 1 }); // settings label 'score'
  assert.equal(live.duplicate, false);
  assert.equal(live.tag.source, 'live');
  assert.equal(live.tag.label, 'score');
  assert.equal(live.tag.presetLabelId, 1);
  assert.equal(live.tag.offsetFrames, null);
  assert.equal(orch.fleetMode, 'RECORDING');

  await sleep(400);
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
  const takeName = rec.take.takeName;
  await waitFor(() => orch.tagManager.get(live.tag.id).offsetFrames !== null, { timeout: 5000 });
  // Drain the backfill's tag appends (tag-updated + tag-backfill) before
  // asserting on the event log.
  await orch.tagManager.settle();
  const filled = orch.tagManager.get(live.tag.id);
  const take = orch.takeManager.takes.get(takeName);
  assert.ok(filled.offsetFrames >= 0, 'offset from the verified start TC');
  assert.ok(filled.offsetFrames < 60 * 10, 'offset sane for a ~1 s take');

  // Review capture on the verified take: explicit takeName, offsets immediate.
  const review = await orch.captureTag({ takeName, label: 'crazy', presetIndex: null });
  assert.equal(review.tag.source, 'review');
  assert.ok(review.tag.offsetFrames !== null, 'verified take → offset derived at capture');
  assert.equal(review.tag.takeFile, take.decks[0].commandedClip, 'master deck commanded clip captured');

  const events = await eventStore.readAll('test-event');
  const types = events.map((e) => e.type);
  assert.ok(types.includes('tag-added'));
  assert.ok(types.includes('tag-updated'), 'backfill persisted as tag-updated');
  assert.ok(types.includes('tag-backfill'));
});

test('loadTag on idle seeks tag − preRoll (clamped, D-22), enters READY, sets loaded', async (t) => {
  const { orch } = await bootOrchestrator(t, { settings: { preRollSec: 2 } });

  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  const early = await orch.captureTag({ label: 'early' }); // offset ≈ 0 (< preRoll)
  // The mid tag must land > preRoll into the take: wait on the take's own
  // clock past preRoll + margin instead of a fixed 3500 ms sleep.
  const take = orch.takeManager.takes.get(rec.take.takeName);
  await waitFor(() => Date.now() - Date.parse(take.startedAt) >= 3000, { timeout: 15000 });
  const mid = await orch.captureTag({ label: 'mid' }); // offset ≈ 180 fr (> preRoll)
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
  // The backfill fills tags one at a time (each persists before the next):
  // wait for BOTH tags, then drain the tag appends.
  await waitFor(
    () => orch.tagManager.get(early.tag.id).offsetFrames !== null
      && orch.tagManager.get(mid.tag.id).offsetFrames !== null,
    { timeout: 5000 }
  );
  await orch.tagManager.settle();

  const session = [...orch.sessions.values()][0];
  const map = await orch._buildMap(session);

  // Mid tag: target = tag − 2 s, inside the take → frame-exact landing.
  const midOffset = orch.tagManager.get(mid.tag.id).offsetFrames;
  assert.ok(midOffset > 120, `test needs a mid-take offset > preRoll (got ${midOffset})`);
  const res = await orch.loadTag(mid.tag.id);
  assert.equal(res.seeked, true);
  assert.equal(orch.fleetMode, 'READY');
  assert.equal(orch.loaded.tagId, mid.tag.id);
  assert.equal(orch.loaded.takeName, take.takeName);
  assert.equal(orch.loaded.file, `${take.decks[0].commandedClip}.mp4`);
  // Landing checked through the same production mapping the seek used
  // (fake timelines start at 0; wall TC → timeline is the clip table's job).
  assert.equal((await session.getPlayback()).position, map.toTimeline(res.targetTc),
    'goto landed at tag − preRoll');

  // Early tag (offset < preRoll): clamped to the take start — never falls
  // through to an adjacent take (D-22).
  const res2 = await orch.loadTag(early.tag.id);
  assert.equal(res2.seeked, true);
  assert.equal(res2.targetTc, take.startTc, 'clamp lands exactly on the take start TC');
  assert.equal((await session.getPlayback()).position, map.toTimeline(res2.targetTc),
    'clamped seek lands on the take in-point');

  // Snapshot carries the load-ready state + settings + tag counts.
  // 3 tags: the automatic 'Start' (recordAll) + 'early' + 'mid'.
  const snap = orch.snapshot();
  assert.equal(snap.loaded.tagId, early.tag.id);
  assert.equal(snap.tags.count, 3);
  assert.equal(snap.settings.preRollSec, 2);
});

test('loadTag excludes empty-timeline decks and stays READY on the rest (field round 13)', async (t) => {
  const { fleet, orch } = await bootOrchestrator(t, { decks: 3, settings: { preRollSec: 2 } });
  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  // A real mid-take offset, waited on the take's own clock instead of a
  // fixed 3500 ms sleep.
  const take = orch.takeManager.takes.get(rec.take.takeName);
  await waitFor(() => Date.now() - Date.parse(take.startedAt) >= 3000, { timeout: 15000 });
  const mid = await orch.captureTag({ label: 'mid' });
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
  await waitFor(() => orch.tagManager.get(mid.tag.id).offsetFrames !== null, { timeout: 5000 });

  // Pull one deck's media: its timeline is empty, the map build fails, and
  // the deck is EXCLUDED — the other two still load and the fleet is READY.
  fleet.decks[1].clips.length = 0;
  const res = await orch.loadTag(mid.tag.id);
  assert.equal(res.seeked, true);
  assert.equal(orch.fleetMode, 'READY');
  assert.equal(orch.loaded.excluded.length, 1);
  assert.equal(orch.loaded.excluded[0].uniqueId, fleet.decks[1].uniqueId);
  assert.match(orch.loaded.excluded[0].reason, /no usable clips/);
  assert.equal(res.results.filter((r) => r.ok).length, 2, 'the other decks seeked');

  // The ready banner names the exclusion — loud, never silent.
  assert.match(readyBannerText(orch.loaded), /EXCLUDED: FAKE-1/);
});

test('loadTag is inert during RECORDING and PLAYING (D-21) and refuses unverified takes', async (t) => {
  const { orch } = await bootOrchestrator(t);

  const rec = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 1 });
  const cap = await orch.captureTag({ label: 'score' });
  // Let the take run a beat: a sub-100 ms recording yields a 1-frame clip,
  // whose bounded play (16 ms) finishes before the start-verification poll
  // can observe it. Real takes are seconds; the D-21 gate needs a playable one.
  await sleep(600);
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();
  await waitFor(() => orch.tagManager.get(cap.tag.id).offsetFrames !== null, { timeout: 5000 });
  await orch.tagManager.settle();

  // PLAYING: click does not seek.
  const play = await orch.playTake({ takeName: rec.take.takeName });
  assert.equal(play.ok, true, `playTake must start: ${JSON.stringify(play.results)}`);
  const busyPlay = await orch.loadTag(cap.tag.id);
  assert.equal(busyPlay.seeked, false);
  assert.match(busyPlay.reason, /PLAYING/);
  assert.equal(orch.fleetMode, 'PLAYING', 'busy click must not disturb the mode');
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();

  // RECORDING: click does not seek.
  const rec2 = await orch.recordAll({ event: 'ev', round: 'r', match: 1, take: 2 });
  assert.equal(rec2.ok, true);
  const busyRec = await orch.loadTag(cap.tag.id);
  assert.equal(busyRec.seeked, false);
  assert.match(busyRec.reason, /RECORDING/);
  await orch.stopAll({ verifyDelayMs: 50 });
  await orch.takeManager.settle();

  // Unverified take: loud refusal (no start TC to anchor the clamp).
  const participants = [...orch.sessions.values()].map((s) => ({ uniqueId: orch._uid(s), name: s.state.name }));
  const take9 = await orch.takeManager.createTake({
    event: 'ev', round: 'r', match: 9, take: 9, participants, commandedDurationSec: 5,
  });
  const orphan = await orch.tagManager.capture({
    take: take9, absTc: '00:00:05:00', label: 'x', source: 'review',
  });
  await assert.rejects(orch.loadTag(orphan.tag.id), /not verified yet/);
});
