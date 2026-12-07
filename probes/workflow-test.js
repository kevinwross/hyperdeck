// Production-workflow test: record 30s -> rewind last clip -> jog fwd ~24s
// (timed at the 3x setting) -> jog back 3s (frame-exact) -> jog fwd 27 frames
// (frame-exact) -> play 12s -> stop -> wait 5s. Repeated N times on one plane.
//
// Usage: node probes/workflow-test.js <ethernet|rest> [iterations=5] [host=192.168.10.153] [fps=30]
//
// Firmware facts this harness is built around (all empirically verified on
// sw 8.5.2, 1080p30 timeline, see docs/record-test-results.md):
// - Ethernet `jog: timecode: ±TC` is frame-exact (±0). `goto: timeline: N`
//   lands stably at N-1 (1-frame offset). `play: speed: 300` ("3x") actually
//   averages ~4.7x and oscillates per second.
// - REST `PUT /transports/0/playback {position}` lands stably but offset
//   (observed -11, +9, +12 in different sessions). Jog type speed 3.0
//   averages ~6.9x. No relative-move primitive: seeks are absolute only.
// - Therefore every move is followed by a verify-and-correct servo loop
//   (max 3 corrections, accept |error| <= 1 frame). Correction counts and
//   landed deltas are reported — they are the reliability datapoints.
//
// NOTE: 443/HTTPS intentionally unused (deck accepts TCP on 443 but never
// completes TLS; HTTPS not required on this private network).
const net = require('net');
const http = require('http');

const PLANE = (process.argv[2] || 'ethernet').toLowerCase();
const ITERS = parseInt(process.argv[3], 10) || 5;
const HOST = process.argv[4] || '192.168.10.153';
const BASE = '/control/api/v1';
const FPS = parseInt(process.argv[5], 10) || 30; // timeline frame rate (30 or 60)
const REC_SEC = 30;
const JOG_FWD_SEC = 24;      // footage seconds
const JOG_BACK_SEC = 3;
const FRAME_JOG = 27;        // frames
const PLAY_SEC = 12;
const GAP_SEC = 5;
const JUNK = 8;              // wall seconds for the timed 3x jog phase (24s footage / 3x)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- frames <-> TC (NDF, at FPS) ----------
function framesToTC(f) {
  const neg = f < 0; f = Math.abs(f);
  const ff = f % FPS, s = Math.floor(f / FPS);
  const tc = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60, ff]
    .map((v) => String(v).padStart(2, '0')).join(':');
  return (neg ? '-' : '') + tc;
}

// ---------- REST ----------
// 'Connection: close' + one retry: Node's default keep-alive agent reuses
// sockets the deck's server has closed after idle periods (observed as 5 s
// hangs on /transports/0/playback after the timed-jog sleep). Fresh connection
// per request plus a single retry makes this robust.
function restOnce(method, path, body) {
  return new Promise((resolve, reject) => {
    // CRITICAL: always send Content-Length with a body. Node defaults to
    // Transfer-Encoding: chunked for req.write(string), and the deck's
    // single-threaded Werkzeug server HANGS on chunked bodies (then resets the
    // connection, blocking all subsequent requests until it drains). Verified:
    // chunked PUT -> timeout+ECONNRESET; same PUT with Content-Length -> 204 in 23ms.
    const headers = { 'User-Agent': 'workflow-test', Connection: 'close' };
    let payload = null;
    if (body) {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { host: HOST, port: 80, path: BASE + path, method, timeout: 5000, headers },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let json = null;
          try { json = data ? JSON.parse(data) : null; } catch { /* 204 */ }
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
      await sleep(400 * (attempt + 1)); // deck may be busy finalizing a recorded file
    }
  }
  throw lastErr;
}
const restPos = async () => (await rest('GET', '/transports/0/playback')).json.position;
const restRecording = async () => (await rest('GET', '/transports/0/record')).json?.recording === true;
async function restPutPlayback(obj) { return rest('PUT', '/transports/0/playback', obj); }
async function clipSnapshot() {
  const r = await rest('GET', '/clips');
  return new Map((r.json?.clips || []).map((c) => [c.filePath, c]));
}
async function timelineClips() {
  const r = await rest('GET', '/timelines/0');
  return r.json?.clips || [];
}

// ---------- Ethernet ----------
function ethClient(host) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port: 9993 });
    let buf = Buffer.alloc(0), lastByte = 0, ready = false, closed = false, lastErr = null;
    const fail = (e) => { if (!ready) { ready = true; clearTimeout(timer); s.destroy(); reject(e); } };
    const timer = setTimeout(() => fail(new Error('connect/preamble timeout')), 6000);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]); lastByte = Date.now();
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
    s.on('close', () => { closed = true; fail(lastErr || new Error('socket closed')); });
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
      buf = Buffer.alloc(0);
      return out;
    }
  });
}
const ethStatus = async (eth) => {
  const info = await eth.send('transport info', { timeoutMs: 2000 });
  const m = info.match(/^status:\s*(.+)$/m);
  return m ? m[1].trim() : null;
};

// ---------- Movement servos ----------
// Ethernet: goto (absolute) or jog:TC (relative), verify via REST position,
// correct with jog:TC deltas until |error| <= 1 (max 3 corrections).
async function ethMove(eth, target) {
  await eth.send(`goto: timeline: ${target}`);
  await sleep(400);
  let landed = await restPos();
  let corrections = 0;
  for (let i = 0; i < 3 && Math.abs(landed - target) > 1; i++) {
    const d = target - landed;
    await eth.send(`jog: timecode: ${d > 0 ? '+' : '-'}${framesToTC(Math.abs(d))}`);
    corrections++;
    await sleep(300);
    landed = await restPos();
  }
  return { target, landed, error: landed - target, corrections };
}
// REST: absolute PUT only. Verified behaviors: idle PUTs land with small
// deterministic offsets (observed -14..+6); repeated identical PUTs converge
// to the same landed value; but PUTs issued right after a timed jog were
// observed to be ignored for seconds in two smoke runs (not reproducible on
// an idle deck). So: settle-detect after stop, then linear-error-compensating
// PUTs (PUT target-error), recording the HTTP status and every landed value
// in a trace for diagnosis. Accept |error| <= 1, max 4 corrections.
async function restGetPlayback() {
  return (await rest('GET', '/transports/0/playback')).json;
}
async function restSettle(maxMs = 3500) {
  const t0 = Date.now();
  let last = -1;
  while (Date.now() - t0 < maxMs) {
    const pb = await restGetPlayback();
    if (pb.speed === 0 && pb.position === last) return true; // stopped AND stable
    last = pb.position;
    await sleep(350);
  }
  return false;
}
async function restMove(target) {
  await sleep(500);
  const trace = [];
  let landed = (await restGetPlayback()).position;
  trace.push({ put: null, landed });
  // PUT the true target. The deck applies position PUTs accurately once settled
  // (verified: PUT 22954 -> landed 22954 exactly). If a readback disagrees, we
  // learn the systematic offset (landed - putValue) and apply it once on the
  // next attempt — this corrects a settle offset without the oscillation that
  // the old "v = target - error" formula caused (it overshot by the error and
  // bounced forever). Max 3 attempts; accept |error| <= 1.
  let offset = 0;
  let corrections = 0;
  for (let i = 0; i < 3 && Math.abs(landed - target) > 1; i++) {
    const v = target - offset;
    const r = await restPutPlayback({ position: v });
    await sleep(450);
    landed = (await restGetPlayback()).position;
    offset = landed - v; // learn systematic offset for next attempt
    corrections++;
    trace.push({ put: v, status: r.status, landed, learnedOffset: offset });
  }
  return { target, landed, error: landed - target, corrections, trace };
}

// ---------- Input signal guard ----------
// The bench SDI source proved intermittent (deck answers `110 no input` and
// reports `input video format: none` during outages). Wait for signal before
// recording, and check record acks — never assume a record command took.
let ethRef = null; // set by main(); used by inputSignal() for the ethernet plane
async function inputSignal() {
  if (PLANE === 'ethernet') {
    // caller passes eth via closure variable ethRef set in main
    const info = await ethRef.send('transport info', { timeoutMs: 2000 });
    const m = info.match(/^input video format:\s*(.+)$/m);
    return m ? m[1].trim() : null;
  }
  try {
    const r = await rest('GET', '/transports/0/inputVideoFormat');
    if (r.status === 200 && r.json && r.json.inputVideoFormat) return r.json.inputVideoFormat.name;
    return null; // 404 or empty = no input
  } catch { return null; }
}
async function waitForSignal(maxMs = 30000) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < maxMs) {
    last = await inputSignal();
    if (last && !/none/i.test(last)) return last;
    await sleep(1500);
  }
  return last;
}

// ---------- Phases ----------
async function recordPhase(eth) {
  if (await restRecording()) {
    await rest('POST', '/transports/0/stop');
    for (let i = 0; i < 20 && await restRecording(); i++) await sleep(500);
  }
  const before = await clipSnapshot();
  const t0 = Date.now();
  let startLatencyMs = null;
  let ack = null;
  // Wait for SDI signal, then record with ack verification and retries.
  const sig = await waitForSignal();
  if (!sig || /none/i.test(sig)) return { failed: 'no input signal after 30s wait', startLatencyMs: null, file: null, frames: null, stopOk: null, rewindTarget: null };
  for (let attempt = 0; attempt < 3; attempt++) {
    if (PLANE === 'ethernet') {
      ack = (await eth.send('record')).trim().split('\n')[0];
      if (/^200/.test(ack)) break;
      await sleep(2000);
      await waitForSignal(5000);
    } else {
      const r = await rest('POST', '/transports/0/record');
      ack = 'HTTP ' + r.status;
      if (r.status < 300) break;
      await sleep(2000);
      await waitForSignal(5000);
    }
  }
  if (!ack || !(/^200/.test(ack) || /^HTTP 2/.test(ack))) {
    return { failed: 'record rejected: ' + ack, startLatencyMs: null, file: null, frames: null, stopOk: null, rewindTarget: null };
  }
  while (Date.now() - t0 < 8000) {
    const recording = PLANE === 'ethernet' ? (await ethStatus(eth)) === 'record' : await restRecording();
    if (recording) { startLatencyMs = Date.now() - t0; break; }
    await sleep(250);
  }
  if (startLatencyMs === null) {
    // Deck acked but never entered record state — stop and report.
    if (PLANE === 'ethernet') await eth.send('stop'); else await rest('POST', '/transports/0/stop');
    return { failed: 'acked but never entered record state', startLatencyMs: null, file: null, frames: null, stopOk: null, rewindTarget: null, ack };
  }
  const wait = REC_SEC * 1000 - (Date.now() - t0);
  if (wait > 0) await sleep(wait);
  if (PLANE === 'ethernet') await eth.send('stop');
  else await rest('POST', '/transports/0/stop');
  await sleep(800);
  // Verify stopped (Ethernet retries; REST fallback for both planes).
  let stopOk = false;
  for (let i = 0; i < 3 && !stopOk; i++) {
    stopOk = !(PLANE === 'ethernet' ? (await ethStatus(eth)) === 'record' : await restRecording());
    if (!stopOk) {
      if (PLANE === 'ethernet') await eth.send('stop');
      await rest('POST', '/transports/0/stop');
      await sleep(600);
    }
  }
  await sleep(2000); // let the file finalize
  const after = await clipSnapshot();
  const fresh = [];
  for (const [name, c] of after) if (!before.has(name)) fresh.push(c);
  const file = fresh[0] || null;
  // Locate the new clip on the timeline (rebuild can lag; poll up to 10s).
  let rewindTarget = null;
  if (file) {
    const t1 = Date.now();
    while (Date.now() - t1 < 10000) {
      const tl = await timelineClips();
      const entry = tl.find((c) => c.clipUniqueId === file.clipUniqueId);
      if (entry) { rewindTarget = entry.timelineIn; break; }
      await sleep(1000);
    }
  }
  return { startLatencyMs, ack, file: file ? file.filePath : null, frames: file ? file.frameCount : null, stopOk, rewindTarget };
}

async function timedJogPhase(eth, fromPos) {
  // Faithful-to-workflow timed jog at the "3x" setting, then measure where it landed.
  const t0 = Date.now();
  let settled = null;
  if (PLANE === 'ethernet') {
    await eth.send('play: speed: 300');
    await sleep(JUNK * 1000);
    await eth.send('stop');
  } else {
    await restPutPlayback({ type: 'Jog', speed: 3.0 });
    await sleep(JUNK * 1000);
    await rest('POST', '/transports/0/stop');
    settled = await restSettle(); // wait for speed==0 AND stable position
  }
  await sleep(600);
  const landed = await restPos();
  return {
    intendedFootageFrames: JOG_FWD_SEC * FPS, elapsedMs: Date.now() - t0,
    landedDelta: landed - fromPos, effectiveRateX: +((landed - fromPos) / FPS / (JUNK)).toFixed(2),
    settled: PLANE === 'rest' ? settled : null,
  };
}

async function playPhase(eth) {
  const startPos = await restPos();
  const t0 = Date.now();
  if (PLANE === 'ethernet') await eth.send('play');
  else await rest('POST', '/transports/0/play');
  await sleep(6000);
  const midStatus = PLANE === 'ethernet' ? await ethStatus(eth) : (await rest('GET', '/transports/0/playback')).json.speed;
  const wait = PLAY_SEC * 1000 - (Date.now() - t0);
  if (wait > 0) await sleep(wait);
  if (PLANE === 'ethernet') await eth.send('stop');
  else await rest('POST', '/transports/0/stop');
  await sleep(700);
  const endPos = await restPos();
  const advanced = endPos - startPos;
  const stillPlaying = PLANE === 'ethernet' ? (await ethStatus(eth)) === 'play' : (await restRecording(), (await rest('GET', '/transports/0/playback')).json.speed > 0);
  return {
    startPos, endPos, advancedFrames: advanced, expectedFrames: PLAY_SEC * FPS,
    midStatus, stillPlayingAtStop: stillPlaying,
    hitTimelineEndEarly: advanced < PLAY_SEC * FPS - 10,
    stopLatencyMs: Date.now() - t0 - PLAY_SEC * 1000,
  };
}

// ---------- Main ----------
async function main() {
  const report = { plane: PLANE, host: HOST, iterations: ITERS, fps: FPS, iterations_out: [], warnings: [] };
  let eth = PLANE === 'ethernet' ? await ethClient(HOST) : null;
  ethRef = eth;
  async function ensureEth() {
    if (PLANE !== 'ethernet') return;
    if (!eth || eth.closed) {
      eth = await ethClient(HOST);
      ethRef = eth;
      await eth.send('watchdog: period: 0');
    }
  }
  if (eth) {
    const ack = await eth.send('watchdog: period: 0');
    if (!ack.includes('200')) report.warnings.push('watchdog ack: ' + ack.trim());
  }
  for (let it = 1; it <= ITERS; it++) {
    const iter = { iteration: it };
    const t0 = Date.now();
    try {
      await ensureEth();
      // 1. Record (signal-guarded, ack-verified)
      const rec = await recordPhase(eth);
      Object.assign(iter, { record: rec });
      if (rec.failed || rec.rewindTarget === null) {
        report.warnings.push(`iter ${it}: skipped — ${rec.failed || 'no rewind target (clip not on timeline)'}`);
      } else {
        // 2. Rewind to last clip (frame-exact via servo)
        iter.rewind = await (PLANE === 'ethernet' ? ethMove(eth, rec.rewindTarget) : restMove(rec.rewindTarget));
        // 3. Timed jog fwd ~24s footage at the 3x setting, then servo to exact target
        iter.jogFwd = await timedJogPhase(eth, rec.rewindTarget);
        const fwdTarget = rec.rewindTarget + JOG_FWD_SEC * FPS;
        iter.jogFwdCorrect = await (PLANE === 'ethernet' ? ethMove(eth, fwdTarget) : restMove(fwdTarget));
        // 4. Jog back 3s (frame-exact)
        const backTarget = fwdTarget - JOG_BACK_SEC * FPS;
        iter.jogBack = await (PLANE === 'ethernet' ? ethMove(eth, backTarget) : restMove(backTarget));
        // 5. Jog fwd 27 frames (frame-exact)
        const startPt = backTarget + FRAME_JOG;
        iter.frameJog = await (PLANE === 'ethernet' ? ethMove(eth, startPt) : restMove(startPt));
        // 6. Play 12s, stop
        iter.play = await playPhase(eth);
      }
      iter.iterationSec = +((Date.now() - t0) / 1000).toFixed(1);
    } catch (e) {
      iter.error = String((e && e.message) || e);
      report.warnings.push(`iter ${it}: ${iter.error}`);
      // Try to recover to a safe idle state.
      try { await ensureEth(); } catch { /* ignore */ }
      try { await rest('POST', '/transports/0/stop'); } catch { /* ignore */ }
    }
    report.iterations_out.push(iter);
    console.log(JSON.stringify(iter));
    if (it < ITERS) await sleep(GAP_SEC * 1000);
  }
  if (eth) eth.destroy();
  console.log('SUMMARY ' + JSON.stringify({
    plane: PLANE, warnings: report.warnings,
    completedIterations: report.iterations_out.filter((b) => b.play && !b.error && !b.record?.failed).length,
    failedIterations: report.iterations_out.filter((b) => b.error || b.record?.failed).length,
    totalServoCorrections: report.iterations_out.reduce((a, b) => a +
      (b.rewind?.corrections || 0) + (b.jogFwdCorrect?.corrections || 0) + (b.jogBack?.corrections || 0) + (b.frameJog?.corrections || 0), 0),
    maxLandedError: Math.max(0, ...report.iterations_out.flatMap((b) =>
      [b.rewind, b.jogFwdCorrect, b.jogBack, b.frameJog].filter(Boolean).map((m) => Math.abs(m.error)))),
    allStopsOk: report.iterations_out.every((b) => b.record?.stopOk !== false && !b.error),
  }));
}

main().catch((e) => { console.log(JSON.stringify({ plane: PLANE, fatal: String((e && e.message) || e) })); process.exit(1); });