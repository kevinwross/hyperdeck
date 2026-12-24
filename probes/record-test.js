// One timed record experiment on one control plane, with verification.
// Usage: node probes/record-test.js <ethernet|rest> [durationSec=30] [host=192.168.10.153]
//
// Sequence: guard (deck must not already be recording) -> snapshot clip list ->
// start record -> measure start latency (poll until deck reports recording) ->
// poll status every ~2-5 s -> stop at the duration mark -> VERIFY stopped
// (retry, then REST fallback) -> final status -> diff clip list for the new
// file and report exact frame count / duration / size.
//
// Ethernet reader: waits for bytes then a 200 ms quiet period (max 3 s) instead
// of a fixed sleep — the deck's responses can be split/slow while a recording
// spins up, and a fixed window silently lost stop commands in an earlier version.
//
// NOTE: 443/HTTPS intentionally unused — deck accepts TCP on 443 but never
// completes TLS; HTTPS is not required on this private network.
const net = require('net');
const http = require('http');

const PLANE = (process.argv[2] || 'ethernet').toLowerCase();
const DUR_SEC = parseInt(process.argv[3], 10) || 30;
const HOST = process.argv[4] || '192.168.10.153';
const DUR = DUR_SEC * 1000;
const BASE = '/control/api/v1';
const POLLS_AT = [2, 5, 10, 15, 20, 25].filter((s) => s < DUR_SEC);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- REST ----------
// 'Connection: close' + explicit Content-Length + retries: the deck's
// single-threaded server can be busy (e.g. finalizing a just-recorded file)
// and hang; a timed-out request is retried on a fresh connection. Chunked
// bodies are never used (they hang the server — see empirical-findings §4).
function restOnce(method, path, body) {
  return new Promise((resolve, reject) => {
    const headers = { 'User-Agent': 'record-test', Connection: 'close' };
    let payload = null;
    if (body) {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { host: HOST, port: 80, path: BASE + path, method, timeout: 8000, headers },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let json = null;
          try { json = data ? JSON.parse(data) : null; } catch { /* 204 empty body */ }
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on('timeout', () => { req.destroy(); reject(new Error('rest timeout ' + method + ' ' + path)); });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
async function rest(method, path, body) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await restOnce(method, path, body);
    } catch (e) {
      lastErr = e;
      if (!/timeout|ECONNRESET|EPIPE/.test(String(e.message))) throw e;
      await sleep(500 * (attempt + 1)); // deck may be finalizing a file
    }
  }
  throw lastErr;
}

async function clipSnapshot() {
  const r = await rest('GET', '/clips');
  return new Map((r.json?.clips || []).map((c) => [c.filePath, c]));
}

async function isRecording() {
  const r = await rest('GET', '/transports/0/record');
  return r.json?.recording === true;
}

// ---------- Ethernet client ----------
function ethClient(host) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port: 9993 });
    let buf = Buffer.alloc(0);
    let lastByte = 0;
    let ready = false;
    let closed = false;
    let lastErr = null;
    const fail = (e) => { if (!ready) { ready = true; clearTimeout(timer); s.destroy(); reject(e); } };
    const timer = setTimeout(() => fail(new Error('connect/preamble timeout')), 6000);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      lastByte = Date.now();
      if (!ready && buf.toString().includes('connection info')) {
        ready = true; clearTimeout(timer);
        resolve({
          send,
          get closed() { return closed; },
          destroy: () => s.destroy(),
        });
      }
    });
    s.on('error', (e) => { lastErr = e; fail(e); });
    s.on('close', () => { closed = true; fail(lastErr || new Error('socket closed before preamble')); });

    async function send(cmd, { quietMs = 200, timeoutMs = 3000 } = {}) {
      if (closed) throw new Error('ethernet socket closed');
      const mark = buf.length;
      s.write(cmd + '\n');
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        await sleep(25);
        if (buf.length > mark && Date.now() - lastByte >= quietMs) break;
      }
      const out = buf.slice(mark).toString();
      buf = Buffer.alloc(0); // consume everything, incl. any stale prefix
      return out;
    }
  });
}

function parseEth(info) {
  const get = (k) => (info.match(new RegExp('^' + k.replace(/ /g, '\\s+') + ':\\s*(.+)$', 'm')) || [])[1]?.trim();
  return { status: get('status'), timecode: get('timecode'), display: get('display timecode'), speed: get('speed') };
}

// ---------- Experiment ----------
async function main() {
  const result = { plane: PLANE, host: HOST, durationSec: DUR_SEC, polls: [], warnings: [], error: null };

  // Guard: refuse to run on top of an existing recording — a probe never stops
  // a live take. Abort here (exit 1, no stop command issued); stop the deck
  // first with the daemon or the runbook.
  if (await isRecording()) {
    throw new Error(`${HOST} is already recording — refusing to stop a live take; stop it first with the daemon or the runbook (docs/runbook.md)`);
  }

  const before = await clipSnapshot();
  const t0 = Date.now();
  let eth = null;

  if (PLANE === 'ethernet') {
    eth = await ethClient(HOST);
    // Disable the per-connection watchdog: the deck terminates connections whose
    // client is silent for >= period seconds (default period killed our socket
    // during inter-poll gaps, silently dropping the stop command). period <= 0
    // disables monitoring for this connection. Verified: "watchdog: period: 0"
    // returns "200 ok" on sw 8.5.2.
    result.watchdogAck = (await eth.send('watchdog: period: 0')).trim().split('\n')[0];
    result.recordAck = (await eth.send('record')).trim().split('\n')[0];
    // Start latency: poll until the deck actually reports recording.
    while (Date.now() - t0 < 8000) {
      const info = parseEth(await eth.send('transport info', { timeoutMs: 1500 }));
      if (info.status === 'record') { result.startLatencyMs = Date.now() - t0; break; }
      await sleep(300);
    }
    if (result.startLatencyMs === undefined) result.warnings.push('never observed status: record within 8 s');
    for (const t of POLLS_AT) {
      const wait = t * 1000 - (Date.now() - t0);
      if (wait > 0) await sleep(wait);
      const info = parseEth(await eth.send('transport info', { timeoutMs: 1500 }));
      result.polls.push({ atSec: +((Date.now() - t0) / 1000).toFixed(1), status: info.status, timecode: info.timecode });
    }
    const wait = DUR - (Date.now() - t0);
    if (wait > 0) await sleep(wait);
    result.stopAtSec = +((Date.now() - t0) / 1000).toFixed(1);
    // Stop with verification: retry Ethernet stop until the deck leaves record mode.
    for (let attempt = 1; attempt <= 3; attempt++) {
      result.stopAck = (await eth.send('stop')).trim().split('\n')[0] || '(empty)';
      await sleep(600);
      const info = parseEth(await eth.send('transport info', { timeoutMs: 1500 }));
      result.stopVerify = { attempt, status: info.status };
      if (info.status !== 'record') break;
      if (attempt === 3) {
        result.warnings.push('ethernet stop did not take effect; falling back to REST stop');
        await rest('POST', '/transports/0/stop');
        await sleep(600);
      }
    }
    const fin = parseEth(await eth.send('transport info', { timeoutMs: 1500 }));
    result.final = { status: fin.status, timecode: fin.timecode };
    eth.destroy();
  } else if (PLANE === 'rest') {
    result.recordAck = 'HTTP ' + (await rest('POST', '/transports/0/record')).status;
    while (Date.now() - t0 < 8000) {
      if (await isRecording()) { result.startLatencyMs = Date.now() - t0; break; }
      await sleep(200);
    }
    if (result.startLatencyMs === undefined) result.warnings.push('never observed recording: true within 8 s');
    for (const t of POLLS_AT) {
      const wait = t * 1000 - (Date.now() - t0);
      if (wait > 0) await sleep(wait);
      const [tr, rc, tc] = await Promise.all([
        rest('GET', '/transports/0'), rest('GET', '/transports/0/record'), rest('GET', '/transports/0/timecode'),
      ]);
      result.polls.push({
        atSec: +((Date.now() - t0) / 1000).toFixed(1),
        mode: tr.json?.mode, recording: rc.json?.recording, timecode: tc.json?.timeline,
      });
    }
    const wait = DUR - (Date.now() - t0);
    if (wait > 0) await sleep(wait);
    result.stopAtSec = +((Date.now() - t0) / 1000).toFixed(1);
    result.stopAck = 'HTTP ' + (await rest('POST', '/transports/0/stop')).status;
    await sleep(800);
    // Verify stopped.
    if (await isRecording()) {
      result.warnings.push('REST stop did not take effect; retrying');
      await rest('POST', '/transports/0/stop');
      await sleep(800);
    }
    const [tr, rc, tc] = await Promise.all([
      rest('GET', '/transports/0'), rest('GET', '/transports/0/record'), rest('GET', '/transports/0/timecode'),
    ]);
    result.final = { mode: tr.json?.mode, recording: rc.json?.recording, timecode: tc.json?.timeline };
    result.stopVerified = !(await isRecording());
  } else {
    throw new Error('plane must be "ethernet" or "rest"');
  }

  if (eth === null && PLANE === 'ethernet') { /* unreachable */ }
  if (PLANE === 'ethernet') {
    result.stopVerified = !(await isRecording());
    if (!result.stopVerified) result.warnings.push('deck STILL recording after fallback');
  }

  // Give the deck a moment to finalize the file, then diff the clip list.
  await sleep(2500);
  const after = await clipSnapshot();
  const fresh = [];
  for (const [name, c] of after) if (!before.has(name)) fresh.push(c);
  result.newClips = fresh.map((c) => ({
    filePath: c.filePath, frameCount: c.frameCount, durationTimecode: c.durationTimecode,
    fileSize: c.fileSize, videoFormat: c.videoFormat?.name,
  }));
  if (fresh.length === 0) result.warnings.push('no new clip appeared on disk');
  if (fresh.length > 1) result.warnings.push(fresh.length + ' new clips appeared (unexpected)');
  console.log(JSON.stringify(result, null, 2));
}

main().catch((e) => { console.log(JSON.stringify({ plane: PLANE, error: String((e && e.message) || e) })); process.exit(1); });