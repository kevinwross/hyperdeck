// T1.3: deck-session against the fake server — connect/preamble/watchdog,
// state reads, verify-after-write record/stop, and reconnect → resync after
// a simulated socket drop.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { DeckSession } from '../src/daemon/deck-session.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 10000, interval = 100 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('waitFor timed out');
    await sleep(interval);
  }
}

function makeSession(deck) {
  return new DeckSession({
    uniqueId: deck.uniqueId,
    name: deck.name,
    host: '127.0.0.1',
    ethPort: deck.ethPort,
    restPort: deck.restPort,
  });
}

test('session connects, sends watchdog-off, and resyncs state', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const deck = fleet.decks[0];
  const session = makeSession(deck);
  t.after(() => session.close());

  await session.connect();
  assert.equal(session.state.connected, true);
  assert.ok(deck.receivedCommands.includes('watchdog: period: 0'), 'watchdog must be disabled on connect');
  assert.equal(session.state.uniqueId, deck.uniqueId);
  assert.equal(session.state.deviceInfo.model, 'HyperDeck Studio HD Mini');
  assert.match(session.state.timecode ?? '', /^\d{2}:\d{2}:\d{2}:\d{2}$/);
  assert.equal(session.state.recording, false);
});

test('session record/stop verify against the readback state, not the ack', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const session = makeSession(fleet.decks[0]);
  t.after(() => session.close());
  await session.connect();

  const rec = await session.record('session-test');
  assert.equal(rec.rolled, true);
  assert.ok(rec.ms >= 0);
  assert.equal((await session.getRecord()).recording, true);

  const stop = await session.stop();
  assert.equal(stop.stopped, true);
  assert.equal((await session.getRecord()).recording, false);

  const clips = await session.getClips();
  assert.equal(clips.length, 1);
  assert.equal(clips[0].filePath, 'session-test.mp4');
});

test('session survives a socket drop: reconnect → resync with fresh state', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const deck = fleet.decks[0];
  const session = makeSession(deck);
  t.after(() => session.close());
  await session.connect();
  const tcBefore = session.state.timecode;

  let dropped = false;
  session.on('disconnected', () => { dropped = true; });
  deck.dropEthernet();
  assert.equal(await waitFor(() => dropped), true, 'disconnect must be reported');
  assert.equal(session.state.connected, false);

  // Reconnect loop (backoff starts at 500 ms) must restore the session and
  // resync — timecode must have advanced past the pre-drop reading.
  await waitFor(() => session.state.connected === true, { timeout: 10000 });
  await waitFor(() => session.state.timecode && session.state.timecode !== tcBefore, { timeout: 5000 });
  assert.equal(session.state.uniqueId, deck.uniqueId, 'resync must re-read device info');
});