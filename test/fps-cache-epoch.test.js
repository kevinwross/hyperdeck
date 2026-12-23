// Finding 7: the monitor's fps cache is epoch-keyed — an SDI rate change
// (deck-session bumps `fpsEpoch` on every resolved-rate change) must
// re-derive the rate, and a failed or default read is never cached: the
// next tick retries instead of pinning a wrong rate forever.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TcMonitor } from '../src/daemon/tc-monitor.js';

function fakeDeck(uniqueId) {
  const deck = {
    uniqueId,
    fpsEpoch: 0,
    state: { connected: true, uniqueId },
    formatCalls: 0,
    failFormat: false,
    format: '1920x1080p60',
    async getInputVideoFormat() {
      deck.formatCalls += 1;
      if (deck.failFormat) throw new Error('REST down');
      return deck.format; // the name string, as deck-session.getInputVideoFormat returns it
    },
    async getTimecode() {
      return { display: '00:00:01:00' };
    },
    applyTimecodeSample() {},
  };
  return deck;
}

function monitorFor(decks) {
  return new TcMonitor({ sessions: decks, intervalMs: 100, toleranceSec: 1, defaultFps: 60 });
}

test('an fpsEpoch bump re-derives the cached rate (SDI change, findings §11)', async () => {
  const deck = fakeDeck('A');
  const mon = monitorFor([deck]);
  let res = await mon.sampleOnce();
  assert.equal(res.results[0].fps, 60);

  // Same epoch → the cache answers without a re-read.
  const calls = deck.formatCalls;
  res = await mon.sampleOnce();
  assert.equal(res.results[0].fps, 60);
  assert.equal(deck.formatCalls, calls, 'a same-epoch sample hits the cache');

  // The rate changes and deck-session bumps the epoch → re-derive.
  deck.format = '1920x1080p29.97';
  deck.fpsEpoch = 1;
  res = await mon.sampleOnce();
  assert.equal(res.results[0].fps, 29.97, 'a stale fps must not survive an epoch bump');
});

test('a failed format read caches nothing — the next tick retries (finding 7)', async () => {
  const deck = fakeDeck('A');
  const mon = monitorFor([deck]);
  deck.failFormat = true;
  let res = await mon.sampleOnce();
  assert.equal(res.results[0].fps, null, 'an unreadable format degrades the sample');
  assert.equal(res.results[0].health, 'unreadable');

  deck.failFormat = false;
  res = await mon.sampleOnce();
  assert.equal(res.results[0].fps, 60, 'the next tick recovers instead of a pinned default');
});

test('the default rate is never cached — a rate that arrives later wins (finding 7)', async () => {
  const deck = fakeDeck('A');
  const mon = monitorFor([deck]);
  deck.format = null; // no input signal — the format read answers null (REST contract)
  let res = await mon.sampleOnce();
  assert.equal(res.results[0].fps, 60, 'no-signal decks still compute seconds at the default');

  deck.format = '1920x1080p25';
  res = await mon.sampleOnce();
  assert.equal(res.results[0].fps, 25, 'the default must not have been cached');
});