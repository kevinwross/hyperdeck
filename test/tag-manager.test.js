// tag-manager — T4.1 (take-anchored tags D-4: create/edit/delete+undo/
// dedupe/match scoping) + T4.4 (CSV/JSON/playlist export) + durability
// (loadFromEvents rebuild). Persistence is verified through the event log.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventStore } from '../src/daemon/event-store.js';
import { TagManager, TAG_SOURCES, LABEL_MAX } from '../src/daemon/tag-manager.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tagmgr-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const eventStore = new EventStore({ dir });
  const tm = new TagManager({ eventStore, eventId: 'tagtest' });
  t.after(() => tm.settle());
  return { eventStore, tm, dir };
}

const takeA = {
  takeName: 'ev_r1_1_1', matchId: '1', startTc: '00:10:00:00', status: 'verified',
  startedAt: '2026-12-08T10:00:00.000Z', commandedDurationSec: 10,
  decks: [{ uniqueId: 'uid-a', expectedFile: 'ev_r1_1_1_A.mp4', frameCount: 600, fps: 60 }],
};
const takeB = {
  takeName: 'ev_r1_2_1', matchId: '2', startTc: null, status: 'recording',
  startedAt: '2026-12-08T11:00:00.000Z', commandedDurationSec: 5, decks: [],
};

test('capture creates a take-anchored tag with derived offsetFrames and persists tag-added', async (t) => {
  const { eventStore, tm } = await fixture(t);
  const { tag, duplicate } = await tm.capture({
    take: takeA, absTc: '00:10:05:00', label: 'score', presetLabelId: 0,
    source: TAG_SOURCES.REVIEW, takeFile: 'ev_r1_1_1_A', fps: 60,
  });
  assert.equal(duplicate, false);
  assert.equal(tag.takeId, 'ev_r1_1_1');
  assert.equal(tag.matchId, '1');
  assert.equal(tag.offsetFrames, 300); // 5 s at 60 fps from the take start
  assert.equal(tag.absTc, '00:10:05:00');
  assert.equal(tag.label, 'score');
  assert.equal(tag.presetLabelId, 0);
  assert.equal(tag.takeFile, 'ev_r1_1_1_A');
  assert.equal(tag.source, 'review');
  assert.equal(tag.deleted, false);
  const events = await eventStore.readAll('tagtest');
  assert.equal(events.filter((e) => e.type === 'tag-added').length, 1);
  assert.equal(events[0].payload.tag.id, tag.id);
});

test('live capture during a recording has no offset yet; backfillTakeStart fills it durably', async (t) => {
  const { eventStore, tm } = await fixture(t);
  const { tag } = await tm.capture({
    take: takeB, absTc: '00:11:02:30', label: 'penalty',
    source: TAG_SOURCES.LIVE, takeFile: 'ev_r1_2_1_B',
  });
  assert.equal(tag.offsetFrames, null); // take not verified yet
  const filled = await tm.backfillTakeStart('ev_r1_2_1', '00:11:00:00', 60);
  assert.equal(filled, 1);
  assert.equal(tm.get(tag.id).offsetFrames, 150); // 2.5 s at 60 fps
  const events = await eventStore.readAll('tagtest');
  assert.ok(events.some((e) => e.type === 'tag-updated'));
  assert.ok(events.some((e) => e.type === 'tag-backfill' && e.payload.takeName === 'ev_r1_2_1'));
});

test('duplicate suppression: same take + absTc + label returns the existing tag', async (t) => {
  const { eventStore, tm } = await fixture(t);
  const args = { take: takeA, absTc: '00:10:05:00', label: 'score', source: TAG_SOURCES.REVIEW, fps: 60 };
  const first = await tm.capture(args);
  const second = await tm.capture(args);
  assert.equal(second.duplicate, true);
  assert.equal(second.tag.id, first.tag.id);
  const events = await eventStore.readAll('tagtest');
  assert.equal(events.filter((e) => e.type === 'tag-added').length, 1);
  // A different label at the same TC is a distinct tag (not a duplicate).
  const third = await tm.capture({ ...args, label: 'crazy' });
  assert.equal(third.duplicate, false);
});

test('editLabel enforces the 16-char cap and stamps editedAt', async (t) => {
  const { tm } = await fixture(t);
  const { tag } = await tm.capture({ take: takeA, absTc: '00:10:05:00', label: 'score', source: TAG_SOURCES.REVIEW, fps: 60 });
  const long = 'x'.repeat(LABEL_MAX + 1);
  await assert.rejects(tm.editLabel(tag.id, long), /exceeds 16/);
  const edited = await tm.editLabel(tag.id, 'good score!');
  assert.equal(edited.label, 'good score!');
  assert.ok(edited.editedAt);
  await assert.rejects(tm.editLabel('nope', 'x'), /unknown tag/);
});

test('delete + undo: window restores exactly, expiry refuses (R-44/R-56)', async (t) => {
  const { eventStore, tm } = await fixture(t);
  const { tag } = await tm.capture({ take: takeA, absTc: '00:10:05:00', label: 'score', source: TAG_SOURCES.REVIEW, fps: 60 });
  const del = await tm.remove(tag.id, { undoWindowMs: 60 });
  assert.equal(del.tag.deleted, true);
  assert.ok(del.undoToken);
  const restored = await tm.restore(del.undoToken);
  assert.equal(restored.deleted, false);
  assert.equal(restored.id, tag.id);
  // Expired window refuses; the tag stays deleted (excluded from list) and a
  // second delete refuses.
  const del2 = await tm.remove(tag.id, { undoWindowMs: 30 });
  await sleep(80);
  await assert.rejects(tm.restore(del2.undoToken), /expired|unknown/);
  await assert.rejects(tm.restore('not-a-token'), /unknown or expired/);
  assert.equal(tm.list().length, 0);
  await assert.rejects(tm.remove(tag.id), /already deleted/);
  const events = await eventStore.readAll('tagtest');
  assert.ok(events.some((e) => e.type === 'tag-deleted'));
  assert.ok(events.some((e) => e.type === 'tag-restored'));
});

test('list is match-scoped and deterministically ordered (R-20)', async (t) => {
  const { tm } = await fixture(t);
  await tm.capture({ take: takeA, absTc: '00:10:08:00', label: 'late', source: TAG_SOURCES.REVIEW, fps: 60 });
  await tm.capture({ take: takeA, absTc: '00:10:02:00', label: 'early', source: TAG_SOURCES.REVIEW, fps: 60 });
  await tm.capture({ take: takeB, absTc: '00:11:01:00', label: 'm2tag', source: TAG_SOURCES.LIVE });
  const all = tm.list();
  assert.deepEqual(all.map((x) => x.label).sort(), ['early', 'late', 'm2tag']);
  // Within a take: offset order (early before late).
  const aTags = all.filter((x) => x.takeId === 'ev_r1_1_1');
  assert.deepEqual(aTags.map((x) => x.label), ['early', 'late']);
  const m2 = tm.list({ match: '2' });
  assert.equal(m2.length, 1);
  assert.equal(m2[0].label, 'm2tag');
  assert.equal(tm.list({ match: '9' }).length, 0);
});

test('export json joins take context and honors match scope', async (t) => {
  const { tm } = await fixture(t);
  await tm.capture({ take: takeA, absTc: '00:10:05:00', label: 'score', source: TAG_SOURCES.REVIEW, fps: 60 });
  await tm.capture({ take: takeB, absTc: '00:11:01:00', label: 'm2tag', source: TAG_SOURCES.LIVE });
  const ex = await tm.export({ format: 'json', takes: [takeA, takeB] });
  assert.equal(ex.contentType, 'application/json');
  assert.match(ex.filename, /^tags_tagtest\.json$/);
  const parsed = JSON.parse(ex.content);
  assert.equal(parsed.tags.length, 2);
  const aTag = parsed.tags.find((x) => x.takeId === 'ev_r1_1_1');
  assert.equal(aTag.takeStatus, 'verified');
  assert.equal(aTag.offsetFrames, 300);
  const scoped = await tm.export({ format: 'json', match: '2', takes: [takeA, takeB] });
  const scopedParsed = JSON.parse(scoped.content);
  assert.equal(scopedParsed.tags.length, 1);
  assert.equal(scopedParsed.tags[0].label, 'm2tag');
  assert.match(scoped.filename, /_match2\.json$/);
});

test('export csv: header, rows, and RFC4180 quoting for label commas', async (t) => {
  const { tm } = await fixture(t);
  await tm.capture({ take: takeA, absTc: '00:10:05:00', label: 'score, great', source: TAG_SOURCES.REVIEW, fps: 60 });
  const ex = await tm.export({ format: 'csv', takes: [takeA] });
  assert.equal(ex.contentType, 'text/csv');
  const lines = ex.content.trim().split('\n');
  assert.equal(lines[0], 'takeName,matchId,offsetFrames,absTc,label,presetLabelId,source,takeFile,takeStatus,takeDisk,createdAt');
  assert.ok(lines[1].startsWith('ev_r1_1_1,1,300,00:10:05:00,"score, great",'));
  assert.ok(lines[1].includes(',review,,verified,'), `csv row must carry source/takeFile(empty)/status: ${lines[1]}`);
});

test('export m3u8 playlist: chronological spans + take files', async (t) => {
  const { tm } = await fixture(t);
  await tm.capture({ take: takeA, absTc: '00:10:08:00', label: 'second', source: TAG_SOURCES.REVIEW, fps: 60 });
  await tm.capture({ take: takeA, absTc: '00:10:05:00', label: 'first', source: TAG_SOURCES.REVIEW, fps: 60 });
  const ex = await tm.export({ format: 'm3u8', takes: [takeA] });
  assert.equal(ex.contentType, 'application/x-mpegURL');
  const lines = ex.content.trim().split('\n');
  assert.equal(lines[0], '#EXTM3U');
  // Offset order: first (300) then second (480). Spans: first→second = 3.00 s;
  // second→take end (600 fr) = 2.00 s. No takeFile captured → takeId fallback.
  assert.equal(lines[1], '#EXTINF:3.00,first');
  assert.equal(lines[2], 'ev_r1_1_1.mp4');
  assert.equal(lines[3], '#EXTINF:2.00,second');
});

test('export m3u8: spans divide by the deck rate, not a hardcoded 60', async (t) => {
  const { tm } = await fixture(t);
  const take = {
    takeName: 'ev_r1_3_1', matchId: '3', startTc: '00:10:00:00', status: 'verified',
    startedAt: '2026-12-08T12:00:00.000Z', commandedDurationSec: 10,
    decks: [{ uniqueId: 'uid-c', expectedFile: 'ev_r1_3_1_C.mp4', frameCount: 300, fps: 29.97 }],
  };
  await tm.capture({ take, absTc: '00:10:05:00', label: 'first', source: TAG_SOURCES.REVIEW, fps: 29.97 });
  await tm.capture({ take, absTc: '00:10:10:00', label: 'second', source: TAG_SOURCES.REVIEW, fps: 29.97 });
  const ex = await tm.export({ format: 'm3u8', takes: [take] });
  // Offsets at 29.97: first = 149.85 fr, second = 299.7 fr. Span
  // first→second = 149.85/29.97 = 5.00 s (a hardcoded 60 reads 2.50 s);
  // second→take end (300 verified frames) = 0.3/29.97 ≈ 0.01 s.
  const lines = ex.content.trim().split('\n');
  assert.equal(lines[1], '#EXTINF:5.00,first');
  assert.equal(lines[2], 'ev_r1_3_1.mp4');
  assert.equal(lines[3], '#EXTINF:0.01,second');
});

test('export m3u8: the take-end estimate uses the deck rate; no known rate → #EXTINF:-1', async (t) => {
  const { tm } = await fixture(t);
  // No verified frame count → the end is the commanded duration at the deck
  // rate: round(10 × 29.97) = 300 fr; offset 0 → 300/29.97 = 10.01 s
  // (a hardcoded 60 reads 600/60 = 10.00).
  const takeEst = {
    takeName: 'ev_r1_4_1', matchId: '4', startTc: '00:20:00:00', status: 'recording',
    startedAt: '2026-12-08T13:00:00.000Z', commandedDurationSec: 10,
    decks: [{ uniqueId: 'uid-d', expectedFile: 'ev_r1_4_1_D.mp4', frameCount: null, fps: 29.97 }],
  };
  await tm.capture({ take: takeEst, absTc: '00:20:00:00', label: 'start', source: TAG_SOURCES.REVIEW, fps: 29.97 });
  const ex = await tm.export({ format: 'm3u8', takes: [takeEst] });
  assert.match(ex.content, /^#EXTINF:10\.01,start$/m);

  // No deck reports a rate → the end is unknown: the last tag keeps the
  // m3u8 unknown-duration marker rather than a silent 60 fps guess.
  const takeNoFps = {
    ...takeEst, takeName: 'ev_r1_5_1', matchId: '5',
    decks: [{ uniqueId: 'uid-e', expectedFile: 'ev_r1_5_1_E.mp4', frameCount: null, fps: null }],
  };
  await tm.capture({ take: takeNoFps, absTc: '00:30:00:00', label: 'x', source: TAG_SOURCES.REVIEW, fps: 29.97 });
  const ex2 = await tm.export({ format: 'm3u8', takes: [takeNoFps] });
  assert.match(ex2.content, /^#EXTINF:-1,x$/m);
});

test('export surfaces the recording disk (field round 13): csv column, json stamps, m3u8 comment', async (t) => {
  const { tm } = await fixture(t);
  const take = structuredClone(takeA);
  take.decks = [{
    uniqueId: 'uid-a', expectedFile: 'ev_r1_1_1_A.mp4', frameCount: 600, fps: 60,
    disk: { deviceName: 'sd1', workingsetIndex: 0, volumeName: 'UNTITLED' },
    foundOn: { deviceName: 'sd1', workingsetIndex: 0 },
  }];
  await tm.capture({ take, absTc: '00:10:05:00', label: 'score', source: TAG_SOURCES.REVIEW, fps: 60 });
  const csv = await tm.export({ format: 'csv', takes: [take] });
  const [header, row] = csv.content.trim().split('\n');
  assert.match(header, /,takeStatus,takeDisk,createdAt$/);
  assert.match(row, /,verified,sd1\/UNTITLED,/);
  const json = JSON.parse((await tm.export({ format: 'json', takes: [take] })).content);
  assert.equal(json.takes[0].decks[0].disk.volumeName, 'UNTITLED');
  assert.equal(json.takes[0].decks[0].foundOn.workingsetIndex, 0);
  const m3u8 = await tm.export({ format: 'm3u8', takes: [take] });
  assert.match(m3u8.content, /^# footage on: sd1\/UNTITLED$/m);
});

test('export rejects unknown formats loudly', async (t) => {
  const { tm } = await fixture(t);
  await assert.rejects(tm.export({ format: 'pdf' }), /format must be one of/);
});

test('capture validation fails loudly at the boundary', async (t) => {
  const { tm } = await fixture(t);
  await assert.rejects(tm.capture({ take: takeA, absTc: 'not-a-tc', label: 'x', source: TAG_SOURCES.REVIEW }), /parseable absTc/);
  await assert.rejects(tm.capture({ take: takeA, absTc: '00:10:05:00', label: 'x', source: 'maybe' }), /source must be/);
  await assert.rejects(tm.capture({ take: takeA, absTc: '00:10:05:00', label: 'x'.repeat(17), source: TAG_SOURCES.REVIEW }), /exceeds 16/);
  await assert.rejects(tm.capture({ take: takeA, absTc: '00:10:05:00', label: 'x', source: TAG_SOURCES.REVIEW, presetLabelId: 6 }), /presetLabelId/);
  await assert.rejects(tm.capture({ take: null, absTc: '00:10:05:00', label: 'x', source: TAG_SOURCES.REVIEW }), /requires a take/);
});

test('loadFromEvents rebuilds tag state (incl. deletions) from the durable log', async (t) => {
  const { eventStore, tm } = await fixture(t);
  const { tag } = await tm.capture({ take: takeA, absTc: '00:10:05:00', label: 'score', source: TAG_SOURCES.REVIEW, fps: 60 });
  const { tag: tag2 } = await tm.capture({ take: takeB, absTc: '00:11:01:00', label: 'm2', source: TAG_SOURCES.LIVE });
  await tm.backfillTakeStart('ev_r1_2_1', '00:11:00:00', 60);
  await tm.remove(tag2.id);
  await tm.settle();

  const rebuilt = new TagManager({ eventStore, eventId: 'tagtest' });
  const loaded = rebuilt.loadFromEvents(await eventStore.readAll('tagtest'));
  assert.equal(loaded, 2);
  const live = rebuilt.list();
  assert.equal(live.length, 1); // tag2 deleted → excluded
  assert.equal(live[0].id, tag.id);
  assert.equal(live[0].offsetFrames, 300);
  const inclDeleted = rebuilt.list({ includeDeleted: true });
  assert.equal(inclDeleted.length, 2);
  const del = inclDeleted.find((x) => x.id === tag2.id);
  assert.equal(del.deleted, true);
  // The backfilled offset survives the rebuild.
  assert.equal(rebuilt.get(tag2.id).offsetFrames, 60);
  assert.equal(rebuilt.snapshot().count, 1);
});