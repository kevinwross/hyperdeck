// T1.2: the fake deck server answers device info / transport info over the
// Ethernet line protocol, record/stop/clips over REST, and pushes deck-state
// over its WebSocket.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startFakeFleet, fakeUniqueId, formatFrames } from '../tools/fake-deck-server.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 8000, interval = 100 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('waitFor timed out');
    await sleep(interval);
  }
}

/** Raw Ethernet client: wait for preamble, then query commands one at a time. */
async function ethConnect(host, port) {
  const s = net.connect({ host, port });
  s.setNoDelay(true);
  let buf = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('preamble timeout')), 5000);
    const onData = (d) => {
      buf += d.toString();
      if (buf.includes('connection info')) {
        clearTimeout(timer);
        s.off('data', onData);
        resolve();
      }
    };
    s.on('data', onData);
    s.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
  const send = (cmd, waitMs = 300) => new Promise((resolve) => {
    let out = '';
    const onData = (d) => { out += d.toString(); };
    s.on('data', onData);
    s.write(`${cmd}\n`);
    setTimeout(() => { s.off('data', onData); resolve(out); }, waitMs);
  });
  return { send, close: () => s.destroy() };
}

function tcToFrames(tc, fps = 60) {
  const p = String(tc).split(':').map(Number);
  return (p[0] * 3600 + p[1] * 60 + p[2]) * fps + p[3];
}

test('fake fleet: REST record/stop/clips round-trip and advancing timecode', async (t) => {
  const fleet = await startFakeFleet({ decks: 2 });
  t.after(() => fleet.stop());
  const deck = fleet.decks[0];
  const base = `http://127.0.0.1:${deck.restPort}/control/api/v1`;

  // Timecode advances at 60 fps (lockstep clock).
  const tc1 = await (await fetch(`${base}/transports/0/timecode`)).json();
  await sleep(200);
  const tc2 = await (await fetch(`${base}/transports/0/timecode`)).json();
  assert.match(tc1.display, /^\d{2}:\d{2}:\d{2}:\d{2}$/);
  assert.ok(tcToFrames(tc2.display) > tcToFrames(tc1.display), 'timecode must advance');

  // Record → rolling → stop → clip readback.
  let res = await fetch(`${base}/transports/0/record`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recording: true, clipName: 'unittest' }),
  });
  assert.equal(res.status, 204);
  let rec = await (await fetch(`${base}/transports/0/record`)).json();
  assert.equal(rec.recording, true);
  // Real fw 9.0.2 answers {recording} only — the fake must not fabricate a
  // clip name (findings §20): adoption runs on the real contract.
  assert.equal(rec.clipName, undefined);

  res = await fetch(`${base}/transports/0/stop`, { method: 'POST' });
  assert.equal(res.status, 204);
  rec = await (await fetch(`${base}/transports/0/record`)).json();
  assert.equal(rec.recording, false);

  const clips = await (await fetch(`${base}/clips`)).json();
  assert.equal(clips.clips.length, 1);
  // Real decks append `_{mac4}` to every clip name on disk (findings §20);
  // the fake reproduces that naming.
  assert.equal(clips.clips[0].filePath, 'unittest_0000.mp4');
  assert.match(clips.clips[0].startTimecode, /^\d{2}:\d{2}:\d{2}:\d{2}$/);
  assert.ok(clips.clips[0].frameCount >= 1);
});

test('fake fleet: ethernet line protocol answers device/transport info + watchdog', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const deck = fleet.decks[0];

  const eth = await ethConnect('127.0.0.1', deck.ethPort);
  t.after(() => eth.close());

  const devInfo = await eth.send('device info');
  assert.match(devInfo, /unique id: /);
  assert.ok(devInfo.includes(deck.uniqueId));
  assert.ok(devInfo.includes('model:'));

  const transInfo = await eth.send('transport info');
  assert.match(transInfo, /timecode: \d{2}:\d{2}:\d{2}:\d{2}/);
  assert.match(transInfo, /timeline: \d+/);

  await eth.send('watchdog: period: 0');
  assert.ok(deck.receivedCommands.includes('watchdog: period: 0'));

  const gotoRes = await eth.send('goto: timeline: 12345');
  assert.match(gotoRes, /goto: timeline: 12345/);
  const after = await eth.send('transport info');
  assert.match(after, /timeline: 12\d{3}/);
});

test('fake fleet: websocket pushes deck-state on connect and on record change', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const deck = fleet.decks[0];
  const base = `http://127.0.0.1:${deck.restPort}/control/api/v1`;

  const ws = new WebSocket(`ws://127.0.0.1:${deck.restPort}/websocket`);
  t.after(() => { if (ws.readyState < WebSocket.CLOSING) ws.close(); });
  const messages = [];
  ws.addEventListener('message', (ev) => messages.push(JSON.parse(ev.data)));
  await waitFor(() => ws.readyState === WebSocket.OPEN);
  await waitFor(() => messages.some((m) => m.type === 'deck-state'));
  assert.equal(messages[0].deck.uniqueId, deck.uniqueId);

  await fetch(`${base}/transports/0/record`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recording: true, clipName: 'wstest' }),
  });
  await waitFor(() => messages.some((m) => m.type === 'deck-state' && m.deck.recording === true));
  await fetch(`${base}/transports/0/stop`, { method: 'POST' });
  await waitFor(() => messages.filter((m) => m.type === 'deck-state').at(-1).deck.recording === false);
  ws.close();
});

test('fake fleet: media plane mirrors the bench-verified REST shapes', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const base = `http://127.0.0.1:${fleet.decks[0].restPort}/control/api/v1`;

  const ws = await (await fetch(`${base}/media/workingset`)).json();
  assert.equal(ws.size, 1);
  assert.equal(ws.workingset[0].deviceName, 'sd1');
  assert.equal(ws.workingset[0].activeDisk, true);
  assert.equal(ws.workingset[0].totalSpace, 128031129600);

  const active = await (await fetch(`${base}/media/active`)).json();
  assert.deepEqual(active, { deviceName: 'sd1', workingsetIndex: 0 });

  const ext = await (await fetch(`${base}/media/external`)).json();
  assert.deepEqual(ext.devices, [], 'the fake has no USB/NAS devices');
});

test('fakeUniqueId is MAC-format and stable; formatFrames round-trips', () => {
  const id = fakeUniqueId(3);
  assert.match(id, /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/);
  assert.equal(fakeUniqueId(3), id);
  assert.equal(formatFrames(0), '00:00:00:00');
  assert.equal(formatFrames(60), '00:00:01:00');
  assert.equal(formatFrames(3600), '00:01:00:00');
});

test('fault injection: refuse, unconfirmed record, and slow responses (task-18)', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const deck = fleet.decks[0];
  const base = `http://127.0.0.1:${deck.restPort}/control/api/v1`;
  const record = (body) => fetch(`${base}/transports/0/record`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  // Refusal: the record POST answers 400, nothing rolls.
  deck.setFaults({ refuseRecord: true });
  let r = await record({ recording: true, clipName: 'fault-refuse' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /refused/);
  assert.equal((await (await fetch(`${base}/transports/0/record`)).json()).recording, false);

  // Unconfirmed: 204 but the recording flag never sets — the timeout signature.
  deck.setFaults({ refuseRecord: false, unconfirmedRecord: true });
  r = await record({ recording: true, clipName: 'fault-unconfirmed' });
  assert.equal(r.status, 204);
  assert.equal((await (await fetch(`${base}/transports/0/record`)).json()).recording, false);

  // Slow: responses actually wait.
  deck.setFaults({ unconfirmedRecord: false, slowMs: 300 });
  const t0 = Date.now();
  await fetch(`${base}/transports/0/timecode`);
  assert.ok(Date.now() - t0 >= 250, 'a slow deck really delays its replies');
  deck.setFaults({ slowMs: 0 });

  // Boot-level faults apply to every deck of the fleet.
  const fleet2 = await startFakeFleet({ decks: 2, faults: { refuseRecord: true } });
  t.after(() => fleet2.stop());
  for (const d of fleet2.decks) {
    const rr = await fetch(`http://127.0.0.1:${d.restPort}/control/api/v1/transports/0/record`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recording: true }),
    });
    assert.equal(rr.status, 400, 'boot-level faults reach every deck');
  }
});

test('fake fleet: format prepare validates the 1-based slot id and the two-step confirm round-trips', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const deck = fleet.decks[0];
  const eth = await ethConnect('127.0.0.1', deck.ethPort);
  t.after(() => eth.close());

  // Slot id is mandatory and 1-based (slot id N is working-set index N-1);
  // the fake refuses bad ids like the deck instead of papering over them.
  const refusals = [
    ['format: slot id: 0 prepare: exFAT name: X', /error: invalid slot id: 0/],
    ['format: slot id: -1 prepare: exFAT name: X', /error: invalid slot id: -1/],
    ['format: slot id: abc prepare: exFAT name: X', /error: invalid slot id: abc/],
    ['format: prepare: exFAT name: X', /error: missing slot id/],
  ];
  for (const [cmd, re] of refusals) {
    assert.match(await eth.send(cmd), re, `refused: ${cmd}`);
  }

  // Valid prepare → token → confirm → ok.
  const prep = await eth.send('format: slot id: 1 prepare: exFAT name: HYPERDECK');
  const token = /token: (\S+)/.exec(prep)?.[1];
  assert.ok(token, `prepare returns a token: ${prep}`);
  assert.match(await eth.send(`format: confirm: ${token}`), /status: ok/);

  // An unknown token is refused (protocol behavior, not a new rule).
  assert.match(await eth.send('format: confirm: nope'), /error: invalid token/);
});

test('fake fleet: clip records and inputVideoFormat carry the deck video format', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  t.after(() => fleet.stop());
  const deck = fleet.decks[0];
  const base = `http://127.0.0.1:${deck.restPort}/control/api/v1`;
  deck.videoFormat = '1920x1080p29.97';

  await fetch(`${base}/transports/0/record`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recording: true, clipName: 'fmt-test' }),
  });
  await fetch(`${base}/transports/0/stop`, { method: 'POST' });
  const clips = await (await fetch(`${base}/clips`)).json();
  assert.equal(clips.clips[0].videoFormat.name, '1920x1080p29.97');

  const fmt = await (await fetch(`${base}/transports/0/inputVideoFormat`)).json();
  assert.equal(fmt.inputVideoFormat.name, '1920x1080p29.97');
});
