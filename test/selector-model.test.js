// selector-model — T4.3 logic under test without a browser: newest-first
// tree, CURRENT/DEGRADED badges, orphan surfacing, preset labels, ready bar.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSelectorTree, takeBadge, presetLabels, readyBarText } from '../src/shared/selector-model.js';

const takes = [
  { takeName: 'ev_r_1_1', status: 'verified', startedAt: '2026-12-08T10:00:00.000Z' },
  { takeName: 'ev_r_1_2', status: 'degraded', startedAt: '2026-12-08T11:00:00.000Z' },
  { takeName: 'ev_r_2_1', status: 'recording', startedAt: '2026-12-08T12:00:00.000Z' },
];
const tags = [
  { takeId: 'ev_r_1_1', offsetFrames: 300, absTc: '00:10:05:00', label: 'score', deleted: false },
  { takeId: 'ev_r_1_1', offsetFrames: 60, absTc: '00:10:01:00', label: 'early', deleted: false },
  { takeId: 'ev_r_1_2', offsetFrames: null, absTc: '00:11:02:00', label: 'penalty', deleted: false },
  { takeId: 'ev_r_1_2', offsetFrames: 10, absTc: '00:11:00:10', label: 'ghost', deleted: true },
  { takeId: 'ev_r_9_9', offsetFrames: 5, absTc: '00:00:05:00', label: 'orphaned', deleted: false },
];

test('tree is newest-first with CURRENT/DEGRADED badges', () => {
  const tree = buildSelectorTree(takes, tags);
  assert.deepEqual(tree.map((n) => n.take.takeName), ['ev_r_2_1', 'ev_r_1_2', 'ev_r_1_1', '(unanchored)']);
  assert.deepEqual(tree.map((n) => n.badge), ['RECORDING', 'DEGRADED', 'CURRENT', 'ORPHAN']);
});

test('tags sort newest-first (absolute TC desc) within a take; deleted tags are excluded; nulls last', () => {
  const tree = buildSelectorTree(takes, tags);
  const first = tree.find((n) => n.take.takeName === 'ev_r_1_1');
  assert.deepEqual(first.tags.map((t) => t.label), ['score', 'early']); // 00:10:05 before 00:10:01
  const second = tree.find((n) => n.take.takeName === 'ev_r_1_2');
  assert.deepEqual(second.tags.map((t) => t.label), ['penalty']); // deleted 'ghost' excluded
});

test('orphan tags (take missing from the list) surface under an ORPHAN node', () => {
  // ev_r_1_1 and ev_r_1_2 are known; ev_r_9_9's take is not.
  const tree = buildSelectorTree([takes[0], takes[1]], tags);
  const orphanNode = tree.find((n) => n.badge === 'ORPHAN');
  assert.ok(orphanNode, 'an ORPHAN node must exist');
  assert.deepEqual(orphanNode.tags.map((t) => t.label), ['orphaned']);
  // With no takes at all, every live tag is orphaned (nothing is hidden).
  const allOrphans = buildSelectorTree([], tags);
  assert.equal(allOrphans.length, 1);
  assert.deepEqual(allOrphans[0].tags.map((t) => t.label), ['penalty', 'score', 'early', 'orphaned']);
});

test('takes without tags still appear (the tree is the take list)', () => {
  const tree = buildSelectorTree(takes, []);
  assert.equal(tree.length, 3);
  assert.deepEqual(tree.map((n) => n.take.takeName), ['ev_r_2_1', 'ev_r_1_2', 'ev_r_1_1']);
});

test('takeBadge maps verified/degraded and passes other statuses through', () => {
  assert.equal(takeBadge({ status: 'verified' }), 'CURRENT');
  assert.equal(takeBadge({ status: 'degraded' }), 'DEGRADED');
  assert.equal(takeBadge({ status: 'recording' }), 'RECORDING');
  assert.equal(takeBadge(null), '—');
});

test('presetLabels: six buttons, settings labels win, empties fall back to P1..P6', () => {
  assert.deepEqual(presetLabels(['penalty', 'score', '', '', '', '']), ['penalty', 'score', 'P3', 'P4', 'P5', 'P6']);
  assert.deepEqual(presetLabels(null), ['P1', 'P2', 'P3', 'P4', 'P5', 'P6']);
  assert.deepEqual(presetLabels(['a', 'b'], 2), ['a', 'b']);
});

test('readyBarText renders file @ TC only for a seeked load', () => {
  assert.equal(readyBarText(null), null);
  assert.equal(readyBarText({ seeked: false }), null);
  assert.equal(
    readyBarText({ seeked: true, file: 'ev_r_1_1_0000.mp4', targetTc: '00:10:03:00' }),
    'READY TO PLAY · ev_r_1_1_0000.mp4 @ 00:10:03:00'
  );
  assert.equal(readyBarText({ seeked: true, takeName: 'ev_r_1_1', targetTc: '00:10:03:00' }),
    'READY TO PLAY · ev_r_1_1 @ 00:10:03:00');
});