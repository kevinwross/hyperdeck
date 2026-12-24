// Round-trip contract (code-review-2026-12-23 finding 6): formatFrames and
// tcToFrames are inverses within one frame at integer AND fractional rates.
// Before the fix, formatFrames decomposed at round(fps) while tcToFrames
// multiplied by the true fractional rate, so frame-exact TC targets built
// through formatFrames drifted ~3.6 s/hour at 29.97. The 60 fps fleet
// standard (tools/fake-deck-server.js, existing tests) must not shift a byte.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tcToFrames, formatFrames } from '../src/shared/tc.js';

// Deterministic boundary spread per rate: zero, the display-rate edges,
// each whole-TC-second boundary ±1 (the carry region), a sweep of one full
// second, and the one-hour boundary ±1.
function boundaryFrames(fps) {
  const rate = Math.round(fps);
  const ns = [0, 1, 2, rate - 1, rate, rate + 1];
  for (let s = 1; s <= 4; s += 1) {
    const base = Math.round(s * fps);
    ns.push(base - 1, base, base + 1);
  }
  for (let n = 0; n <= Math.ceil(fps) + 1; n += 1) ns.push(Math.round(3 * fps) + n);
  const hour = Math.round(3600 * fps);
  ns.push(hour - 1, hour, hour + 1);
  return [...new Set(ns.filter((n) => Number.isFinite(n) && n >= 0))].sort((a, b) => a - b);
}

function assertRoundTrip(fps) {
  for (const n of boundaryFrames(fps)) {
    const tc = formatFrames(n, fps);
    const back = tcToFrames(tc, fps);
    assert.ok(back !== null, `${tc} must parse at ${fps} fps`);
    assert.ok(Math.abs(back - n) <= 1,
      `round-trip at ${n} frames gave ${tc} → ${back} (Δ ${back - n})`);
    const ff = Number(tc.slice(-2));
    assert.ok(ff < Math.round(fps),
      `FF ${ff} outside 0..${Math.round(fps) - 1} in ${tc} (display carry rule)`);
  }
}

test('formatFrames and tcToFrames are inverses within one frame at 60 fps', () => {
  assertRoundTrip(60);
});

test('formatFrames and tcToFrames are inverses within one frame at 59.94 fps', () => {
  assertRoundTrip(59.94);
});

test('formatFrames and tcToFrames are inverses within one frame at 29.97 fps', () => {
  assertRoundTrip(29.97);
  // The exact drift case from code-review-2026-12-23 finding 6.
  const start = tcToFrames('01:00:00:00', 29.97);
  const round = tcToFrames(formatFrames(start, 29.97), 29.97);
  assert.ok(Math.abs(round - start) <= 1, `1 h @ 29.97 round-tripped ${start} → ${round}`);
});

test('formatFrames and tcToFrames are inverses within one frame at 23.976 fps', () => {
  assertRoundTrip(23.976);
});

// The pre-fix formatter: integer-rate modulo decomposition. Pinned here so a
// future change to the fractional scheme cannot silently move 60 fps output.
function legacyFormat60(frames) {
  const f = Math.max(0, Math.round(frames));
  const ff = f % 60;
  const totalSec = Math.floor(f / 60);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(Math.floor(totalSec / 3600))}:${p2(Math.floor(totalSec / 60) % 60)}:${p2(totalSec % 60)}:${p2(ff)}`;
}

test('60 fps output is byte-identical to the pre-fix formatter', () => {
  for (let n = 0; n <= 20000; n += 1) {
    assert.equal(formatFrames(n), legacyFormat60(n), `default fps, frame ${n}`);
    assert.equal(formatFrames(n, 60), legacyFormat60(n), `explicit 60, frame ${n}`);
  }
  for (const n of [3600 * 60, 3600 * 60 + 59, 86400 * 60 - 1]) {
    assert.equal(formatFrames(n), legacyFormat60(n), `frame ${n}`);
  }
});

test('negative frame counts clamp to zero at fractional rates', () => {
  for (const fps of [59.94, 29.97, 23.976]) {
    assert.equal(formatFrames(-5, fps), '00:00:00:00');
    assert.equal(formatFrames(-0.4, fps), '00:00:00:00');
  }
});