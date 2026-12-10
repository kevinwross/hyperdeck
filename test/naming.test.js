// D-9 naming grammar: construction, sanitisation, mac4 derivation, readback strip.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeComponent, mac4FromUniqueId, makeTakeName, deckClipName, stripDeckSuffix,
} from '../src/shared/naming.js';

test('sanitizeComponent collapses filesystem-hostile characters', () => {
  assert.equal(sanitizeComponent('wednesday qualif'), 'wednesday_qualif');
  assert.equal(sanitizeComponent('a/b:c*?'), 'a_b_c_');
  assert.equal(sanitizeComponent('clean-name_1.2'), 'clean-name_1.2');
});

test('mac4FromUniqueId takes the last 4 hex digits, uppercase', () => {
  assert.equal(mac4FromUniqueId('02:00:00:10:00:AA'), '00AA');
  assert.equal(mac4FromUniqueId('a4:2b:b0:11:22:33'), '2233');
  assert.equal(mac4FromUniqueId('02:00:00:10:00:0f'), '000F');
  assert.equal(mac4FromUniqueId('zz'), null, 'too few hex digits → null, never a guess');
  assert.equal(mac4FromUniqueId(null), null);
});

test('makeTakeName joins event_round_match_take and rejects empty parts', () => {
  assert.equal(
    makeTakeName({ event: 'riverrun', round: 'Qualification', match: 12, take: 3 }),
    'riverrun_Qualification_12_3'
  );
  assert.equal(
    makeTakeName({ event: 'semi final', round: 'Final', match: 1, take: 1 }),
    'semi_final_Final_1_1'
  );
  assert.throws(() => makeTakeName({ event: '', round: 'r', match: 1, take: 1 }), /non-empty/);
});

test('deckClipName appends _mac4 without extension; stripDeckSuffix recovers the take name', () => {
  const takeName = makeTakeName({ event: 'ev', round: 'r', match: 1, take: 2 });
  const clip = deckClipName(takeName, '02:00:00:10:00:AA');
  assert.equal(clip, 'ev_r_1_2_00AA');
  // Deck appends the extension itself (probe-verified); readback sees it.
  assert.equal(stripDeckSuffix(`${clip}.mp4`), takeName);
  assert.equal(stripDeckSuffix('ev_r_1_2_00AA'), takeName);
  // A file with no deck suffix round-trips unchanged.
  assert.equal(stripDeckSuffix('B0001Clip.mp4'), 'B0001Clip');
  // mac4 failure is loud, not a silent mis-name.
  assert.throws(() => deckClipName(takeName, 'zz'), /mac4/);
});