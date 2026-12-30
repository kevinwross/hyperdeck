// T1.3: deck-session against the fake server — connect/preamble/watchdog,
// state reads, verify-after-write record/stop, and reconnect → resync after
// a simulated socket drop.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { DeckSession, parseSlotInfo } from '../src/daemon/deck-session.js';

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

// Minimal Ethernet peer: sends the connection preamble, answers the
// watchdog handshake, then either stays silent (a deck that stopped
// answering) or replies with an empty response block — the two shapes that
// must never resolve as success.
function startSilentEthServer(mode) {
  const server = net.createServer((sock) => {
    sock.write('500 connection info:\r\nprotocol version: 1.19\r\n\r\n');
    sock.on('data', (d) => {
      const cmd = d.toString('utf8');
      if (cmd.includes('watchdog')) {
        sock.write('200 watchdog:\r\nstatus: ok\r\n\r\n');
      } else if (mode === 'empty') {
        sock.write('\n');
      }
      // mode 'silent': no reply at all.
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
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
  // Storage telemetry (field round 11): the REST /media plane is primary —
  // resync parses /media/workingset into state.media and reads the active
  // record target from /media/active.
  assert.equal(session.state.media.source, 'rest');
  assert.equal(session.state.media.workingset.length, 1);
  assert.equal(session.state.media.workingset[0].deviceName, 'sd1');
  assert.equal(session.state.media.workingset[0].activeDisk, true);
  assert.equal(session.state.media.workingset[0].totalSpace, 128031129600);
  assert.equal(session.state.media.activeIndex, 0);
});

test('storage telemetry falls back to Ethernet `slot info` when the REST media plane is down', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const deck = fleet.decks[0];
  await deck.dropRest();
  const session = makeSession(deck);
  t.after(() => session.close());

  await session.connect(); // Ethernet alone must still connect
  assert.equal(session.state.media.source, 'unavailable', 'failed REST media → fallback marker');
  assert.equal(session.state.slots.length, 1, 'Ethernet `slot info` fallback must parse');
  assert.equal(session.state.slots[0].slotId, 1);
  assert.equal(session.state.slots[0].status, 'mounted');
  assert.equal(session.state.slots[0].totalBytes, 128031129600);
});

test('parseSlotInfo reads bench-verbatim `slot info` replies', () => {
  const raw = [
    '500 connection info:',
    'protocol version: 1.19',
    'model: HyperDeck Studio HD Mini',
    '',
    '202 slot info:',
    'slot id: 1',
    'slot name: sd1',
    'device: sd1',
    'status: mounted',
    'volume name: UNTITLED',
    'recording time: 39269',
    'video format: 1080p60',
    'blocked: false',
    'remaining size: 232500625408',
    'total size: 255865126912',
    '',
  ].join('\n');
  assert.deepEqual(parseSlotInfo(raw), [{
    slotId: 1,
    slotName: 'sd1',
    device: 'sd1',
    status: 'mounted',
    volumeName: 'UNTITLED',
    recordingTimeSec: 39269,
    videoFormat: '1080p60',
    blocked: false,
    remainingBytes: 232500625408,
    totalBytes: 255865126912,
  }]);
  assert.deepEqual(parseSlotInfo('100 syntax error'), [], 'a refusal parses to no slots');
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
  // Real decks append `_{mac4}` to every clip name on disk (findings §20);
  // the fake reproduces that naming (fakeUniqueId(0) → mac4 "0000").
  assert.equal(clips[0].filePath, 'session-test_0000.mp4');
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

test('session diagnostics record the drop: counts, error, reconnects, plane (task-9)', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const deck = fleet.decks[0];
  const session = makeSession(deck);
  t.after(() => session.close());
  await session.connect();

  const before = session.diagnostics();
  assert.equal(before.connectCount, 1);
  assert.equal(before.mediaPlane, 'rest', 'the storage plane source is reported');
  assert.ok(before.uptimeSec !== null);

  deck.dropEthernet();
  await waitFor(() => session.state.connected === false, { timeout: 5000 });
  await waitFor(() => session.state.connected === true, { timeout: 10000 });

  const after = session.diagnostics();
  assert.ok(after.connectCount >= 2, 'the reconnect counted as a connect');
  assert.ok(after.reconnects.length >= 1, 'the scheduled reconnect is recorded');
  assert.ok(after.lastError, 'the drop left a last error');
  assert.ok(after.lastReconnectSec !== null && after.lastReconnectSec >= 0, 'the down→up gap is measured');
  assert.equal(after.downSince, null, 'a live socket reports no down-since');
});

test('probe passes whitelisted read-only commands through and refuses the rest (task-13)', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const session = makeSession(fleet.decks[0]);
  t.after(() => session.close());
  await session.connect();

  const trans = await session.probe('transport info');
  assert.ok(trans && typeof trans === 'object', 'transport info fields come back');
  const cfg = await session.probe('configuration');
  assert.ok('timecode input' in cfg, 'configuration fields come back');
  const slots = await session.probe('slot info');
  assert.ok(Array.isArray(slots), 'slot info parses to records');
  const tc = await session.probe('display timecode');
  assert.ok(tc && typeof tc.display === 'string', 'the REST display plane answers');

  await assert.rejects(session.probe('record: clip: nope'), /not whitelisted/);
  await assert.rejects(session.probe(''), /not whitelisted/);
});

test('command ring records both planes with latency and reply summaries (task-16)', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const session = makeSession(fleet.decks[0]);
  t.after(() => session.close());
  await session.connect();

  await session.send('transport info', { quietMs: 100 });
  await session.getConfiguration(); // Ethernet plane
  await session.getTimecode(); // REST plane

  const ring = session.commandRing();
  assert.ok(ring.length >= 3, 'connect + the three calls are in the ring');
  const eth = ring.filter((r) => r.plane === 'eth');
  const rest = ring.filter((r) => r.plane === 'rest');
  assert.ok(eth.length >= 1 && rest.length >= 1, 'both planes recorded');
  assert.ok(eth.every((r) => r.ok === true && Number.isFinite(r.ms) && typeof r.reply === 'string'));
  assert.ok(rest.every((r) => r.ok === true && r.status === 200));
  assert.ok(ring.every((r) => !Number.isNaN(Date.parse(r.at))));

  // A failed command is recorded, never swallowed.
  session.close();
  await sleep(50);
  await assert.rejects(session.send('transport info', { quietMs: 50, timeoutMs: 100 }));
  const after = session.commandRing();
  const failed = after[after.length - 1];
  assert.equal(failed.ok, false);
  assert.match(failed.error, /not connected/);

  assert.equal(session.commandRing(2).length, 2, 'limit slices to the newest');
});

test('formatPrepare refuses slot ids outside the 1-based Ethernet slot range', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const deck = fleet.decks[0];
  const session = makeSession(deck);
  t.after(() => session.close());

  // Validation precedes the wire: a bad id never reaches the deck — even on
  // an unconnected session. Slot id N is working-set index N-1; slot 0 does
  // not exist.
  for (const bad of [0, -1, 1.5, '1', undefined, null]) {
    await assert.rejects(session.formatPrepare(bad), /slot id/, `slot id ${String(bad)} must be refused`);
  }

  await session.connect();
  const token = await session.formatPrepare(1);
  assert.match(token ?? '', /^fmt-\d+$/, 'prepare returns the confirm token');
  assert.ok(
    deck.receivedCommands.some((c) => c.startsWith('format: slot id: 1 prepare:')),
    'the wire command carries the 1-based slot id',
  );
});

test('a command that never gets a reply fails instead of resolving as success', async (t) => {
  const { server, port } = await startSilentEthServer('silent');
  t.after(() => server.close());
  const session = new DeckSession({
    uniqueId: 'silent-deck', name: 'silent-deck', host: '127.0.0.1', ethPort: port, restPort: 1,
  });
  t.after(() => session.close());

  await session._connectEth(); // preamble + watchdog handshake only
  await assert.rejects(
    session.send('transport info', { timeoutMs: 150, quietMs: 50 }),
    (err) => {
      assert.match(err.message, /ethernet timeout: no reply to "transport info" within 150ms/);
      assert.match(err.message, /silent-deck 127\.0\.0\.1:/, 'the error names the deck');
      return true;
    },
  );
});

test('an empty response block fails loudly instead of reading as zero fields', async (t) => {
  const { server, port } = await startSilentEthServer('empty');
  t.after(() => server.close());
  const session = new DeckSession({
    uniqueId: 'empty-deck', name: 'empty-deck', host: '127.0.0.1', ethPort: port, restPort: 1,
  });
  t.after(() => session.close());

  await session._connectEth();
  await assert.rejects(session.transportInfo(), /empty response block/);
});

test('the fps cache follows the deck input format and fpsEpoch marks every change', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const deck = fleet.decks[0];
  const session = makeSession(deck);
  t.after(() => session.close());

  await session.connect();
  // connect's resync already read the input format: the cache is populated
  // and the epoch moved exactly once — no getFps() call has happened yet.
  assert.equal(session.fpsEpoch, 1);

  assert.equal(await session.getFps(), 60);
  assert.equal(session.fpsEpoch, 1, 'a cache hit must not bump the epoch');

  // The deck changes its input format; resync must invalidate the cache.
  deck.videoFormat = '1920x1080p29.97';
  await session.resync();
  assert.equal(session.fpsEpoch, 2, 'a resolved-rate change bumps the epoch');
  assert.equal(await session.getFps(), 29.97);
  assert.equal(session.fpsEpoch, 2, 'a cache hit must not bump the epoch');
});

test('a deck that reconnects mid-recording keeps its deck-reported status', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const deck = fleet.decks[0];
  const session = makeSession(deck);
  t.after(() => session.close());
  await session.connect();

  await session.record('status-test');
  await waitFor(() => deck.recording === true, { timeout: 5000 });

  // Drop the socket: the auto-reconnect resyncs, and the fake reports
  // `record` while rolling — the status must come back as RECORD, not be
  // flattened to IDLE by the reconnect path.
  deck.dropEthernet();
  await waitFor(() => session.state.connected === false, { timeout: 5000 });
  await waitFor(() => session.state.connected === true, { timeout: 10000 });
  assert.equal(session.state.status, 'RECORD');
});
