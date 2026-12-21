// T3.1 unit: clip-table TC↔timeline normalization math (pure, no deck contact).
import test from 'node:test';
import assert from 'node:assert/strict';
import { TcTimelineMap, clipUsable } from '../src/shared/position-map.js';

test('clipUsable mirrors the map constructor validity rule (task-7)', () => {
  assert.equal(clipUsable({ inTimecode: '00:00:01:00', timelineIn: 60, frameCount: 600 }, 60), true);
  assert.equal(clipUsable({ inTimecode: 'not-a-tc', timelineIn: 60, frameCount: 600 }, 60), false);
  assert.equal(clipUsable({ inTimecode: '00:00:01:00', timelineIn: undefined, frameCount: 600 }, 60), false);
  assert.equal(clipUsable({ inTimecode: '00:00:01:00', timelineIn: 60, frameCount: 0 }, 60), false);
  assert.equal(clipUsable(null, 60), false);
});

// Two clips on one deck's timeline:
//   clip A: chain TC 00:00:10:00 .. 00:00:12:00 (120 fr) @ timeline 0
//   clip B: chain TC 00:00:20:00 .. 00:00:21:00 ( 60 fr) @ timeline 600
const CLIPS = [
  { inTimecode: '00:00:10:00', timelineIn: 0, frameCount: 120 },
  { inTimecode: '00:00:20:00', timelineIn: 600, frameCount: 60 },
];

test('toTimeline is 1:1 within a clip from its (inTimecode, timelineIn) pair', () => {
  const map = new TcTimelineMap({ clips: CLIPS, fps: 60 });
  assert.equal(map.toTimeline('00:00:10:00'), 0);
  assert.equal(map.toTimeline('00:00:11:00'), 60); // +1 s = +60 fr
  assert.equal(map.toTimeline('00:00:11:30'), 90); // +30 fr
  assert.equal(map.toTimeline('00:00:20:00'), 600); // clip B start
  assert.equal(map.toTimeline('00:00:20:30'), 630);
  assert.equal(map.toTimeline(null), null);
  assert.equal(map.toTimeline('garbage'), null);
});

test('targets outside the clip table clamp to the nearest boundary (D-22)', () => {
  const map = new TcTimelineMap({ clips: CLIPS, fps: 60 });
  // Before the first clip → first clip's in-point.
  assert.equal(map.toTimeline('00:00:00:00'), 0);
  // After the last clip → last clip's out-point (never past the table).
  assert.equal(map.toTimeline('01:00:00:00'), 660);
  // In the gap (TC 15 s: 300 fr after A's end, 300 fr before B's start — tie
  // goes to the previous clip's out-edge by the ≤ rule).
  assert.equal(map.toTimeline('00:00:15:00'), 120);
  // Gap nearer B → B's in-edge.
  assert.equal(map.toTimeline('00:00:19:00'), 600);
});

test('toTc inverts within clips and clamps outside', () => {
  const map = new TcTimelineMap({ clips: CLIPS, fps: 60 });
  assert.equal(map.toTc(0), '00:00:10:00');
  assert.equal(map.toTc(60), '00:00:11:00');
  assert.equal(map.toTc(600), '00:00:20:00');
  assert.equal(map.toTc(-10), '00:00:10:00'); // below table → first in-TC
  assert.equal(map.toTc(9999), '00:00:20:59'); // above table → last out-TC
  assert.equal(map.toTc(NaN), null);
  // Round-trip inside clip A.
  assert.equal(map.toTc(map.toTimeline('00:00:11:15')), '00:00:11:15');
});

test('bounds exposes the table edges for explicit clamping', () => {
  const map = new TcTimelineMap({ clips: CLIPS, fps: 60 });
  const b = map.bounds();
  assert.equal(b.minTl, 0);
  assert.equal(b.maxTl, 660);
  assert.equal(b.minTc, '00:00:10:00');
  assert.equal(b.maxTc, '00:00:20:59');
  assert.equal(map.clamp(-5, 0, 660), 0);
  assert.equal(map.clamp(700, 0, 660), 660);
  assert.equal(map.clamp(300, 0, 660), 300);
});

test('unusable clip tables fail loudly; partial tables skip bad clips', () => {
  assert.throws(() => new TcTimelineMap({ clips: [], fps: 60 }), /no usable clips/);
  assert.throws(() => new TcTimelineMap({ clips: CLIPS, fps: 0 }), /fps/);
  // One broken row (missing frameCount) is skipped, the good row still maps.
  const map = new TcTimelineMap({
    clips: [{ inTimecode: '00:00:10:00', timelineIn: 0 }, ...CLIPS],
    fps: 60,
  });
  assert.equal(map.toTimeline('00:00:10:00'), 0);
});

test('29.97-rate decks map through their own frame rate', () => {
  const map = new TcTimelineMap({
    clips: [{ inTimecode: '00:00:01:00', timelineIn: 0, frameCount: 60 }],
    fps: 29.97,
  });
  // +1 s of TC = +29.97 timeline frames at 29.97 fps (a 60 fps deck gives +60).
  const delta = map.toTimeline('00:00:02:00');
  assert.ok(Math.abs(delta - 29.97) < 1e-9, `expected ≈29.97, got ${delta}`);
});
