// Fan-out record + TC-chain sync test across the four bench units.
//
// What it does:
//   1. TC liveness GATE — samples GET /transports/0/timecode on every unit
//      twice, 4 s apart. HARD gate (empirical-findings §11/§12): any read
//      failure, any non-advancing TC, or a lockstep spread > TC_SYNC_TOLERANCE_SEC
//      aborts the run BEFORE any recording. A frozen or diverging TC exposes a
//      dead chain early; a unit we cannot sample is a unit we cannot prove
//      synced (run-1 incident: a failed master read was ignored and the take
//      stamped seconds-divergent start TCs).
//   2. Pre-flight — aborts if any unit is already recording (never stops a
//      live take), waits for SDI signal, snapshots the clip list per unit.
//   3. Fan-out record — POST /transports/0/record {recording:true, clipName}
//      to all units as simultaneously as possible; confirms roll on every
//      unit (recording:true) and times each; records REC_SEC from the first
//      confirmed roll; stops all; verifies every stop.
//   4. Readback — diffs /clips per unit for the new file and reports its
//      start TC / duration / frame count / format, then a sync comparison
//      (start TC deltas in frames at each clip's own rate).
//
// REST discipline per empirical-findings §4: Connection: close, explicit
// Content-Length, 8 s timeouts, 3 retries on timeout/ECONNRESET/EPIPE.
//
// Usage: node probes/fanout-record.js [clipName=fanout] [seconds=15]
// NOTE: pass clipName WITHOUT the extension — the deck appends it
// ("fanout" -> fanout.mp4; "fanout.mp4" -> fanout.mp4.mp4).
// NOTE: the deck records at the SDI INPUT rate (findings §11), so check the
// input format you want before trusting the output format.
const http = require('http');

const HOSTS = [
  ['192.168.10.153', 'master (TC internal)'],
  ['192.168.10.227', 'slave (TC external)'],
  ['192.168.10.151', 'slave (TC external)'],
  ['192.168.10.238', 'slave (TC external)'],
];
const CLIP = process.argv[2] || 'fanout';
const REC_SEC = parseInt(process.argv[3], 10) || 15;
// Lockstep tolerance for the pre-take gate, in seconds. Sampling skew between
// units is tens of ms (single-threaded servers answer sequentially); real
// chain desync shows up as seconds. 1 s is generous against skew and still
// catches the §12 run-1 drift. Mixed rates are handled by comparing seconds.
const TC_SYNC_TOLERANCE_SEC = 1.0;
const BASE = '/control/api/v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function restOnce(host, method, path, body) {
  return new Promise((resolve, reject) => {
    const headers = { 'User-Agent': 'fanout-record', Connection: 'close' };
    let payload = null;
    if (body) {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { host, port: 80, path: BASE + path, method, timeout: 8000, headers },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let json = null;
          try { json = data ? JSON.parse(data) : null; } catch { /* empty 204 */ }
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout ' + method + ' ' + path)); });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
async function rest(host, method, path, body) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await restOnce(host, method, path, body); }
    catch (e) {
      lastErr = e;
      if (!/timeout|ECONNRESET|EPIPE/.test(String(e.message))) throw e;
      await sleep(500 * (attempt + 1)); // deck may be finalizing a file
    }
  }
  throw lastErr;
}

async function inputSignal(host) {
  try {
    const r = await rest(host, 'GET', '/transports/0/inputVideoFormat');
    return r.status === 200 && r.json && r.json.inputVideoFormat ? r.json.inputVideoFormat.name : null;
  } catch { return null; }
}
async function isRecording(host) {
  try {
    const r = await rest(host, 'GET', '/transports/0/record');
    return !!(r.json && r.json.recording);
  } catch { return null; }
}
async function clipSnapshot(host) {
  const r = await rest(host, 'GET', '/clips');
  const m = new Map();
  if (r.json && Array.isArray(r.json.clips)) for (const c of r.json.clips) m.set(c.filePath, c);
  return m;
}
async function tcSample(host) {
  try { const r = await rest(host, 'GET', '/transports/0/timecode'); return r.json || null; }
  catch { return null; }
}
// "1920x1080p60" -> 60, "1920x1080p29.97" -> 29.97
function fpsOf(videoFormatName) {
  const m = /p(\d+(?:\.\d+)?)/.exec(videoFormatName || '');
  return m ? parseFloat(m[1]) : null;
}
function tcToFrames(tc, fps) {
  if (!tc) return null;
  const p = tc.split(':').map(Number);
  return ((p[0] * 3600 + p[1] * 60 + p[2]) * fps) + p[3];
}

(async () => {
  const report = [];

  // ---- 1. TC liveness GATE: sampled twice, advancing, lockstep (hard abort) ----
  console.log('===== TC LIVENESS GATE (samples 4 s apart, aborts on failure) =====');
  const fpsPerHost = new Map();
  await Promise.all(HOSTS.map(async ([h]) => {
    fpsPerHost.set(h, fpsOf(await inputSignal(h)) || 60);
  }));
  const s1 = await Promise.all(HOSTS.map(async ([h]) => [h, await tcSample(h)]));
  await sleep(4000);
  const s2 = await Promise.all(HOSTS.map(async ([h]) => [h, await tcSample(h)]));
  let gateFail = false;
  for (let i = 0; i < HOSTS.length; i++) {
    const [host, role] = HOSTS[i];
    const fps = fpsPerHost.get(host) || 60;
    const a = s1[i][1], b = s2[i][1];
    if (!a || !b) {
      console.log(`${host} [${role}]: TC READ FAILED — cannot prove sync`);
      gateFail = true;
      continue;
    }
    const advancing = tcToFrames(b.display, fps) > tcToFrames(a.display, fps);
    console.log(`${host} [${role}]: display ${a.display} -> ${b.display} | timeline ${a.timeline} -> ${b.timeline}${advancing ? '' : '  <-- NOT ADVANCING'}`);
    if (!advancing) gateFail = true;
  }
  if (!gateFail) {
    // lockstep spread at sample 2, in seconds (units may be at different rates)
    const secs = s2.map(([h, tc], i) => ({ h, sec: tcToFrames(tc.display, fpsPerHost.get(h) || 60) / (fpsPerHost.get(h) || 60) }));
    const spread = Math.max(...secs.map((s) => s.sec)) - Math.min(...secs.map((s) => s.sec));
    console.log(`lockstep spread at sample 2: ${(spread * 1000).toFixed(0)} ms (tolerance ${TC_SYNC_TOLERANCE_SEC * 1000} ms)`);
    if (spread > TC_SYNC_TOLERANCE_SEC) {
      console.log('CHAIN NOT IN LOCKSTEP — aborting');
      gateFail = true;
    }
  }
  if (gateFail) {
    console.log('\nTC LIVENESS GATE FAILED — not recording. Re-sample / fix the chain, then re-run (findings §12).');
    process.exit(1);
  }
  console.log('gate passed — all units advancing and lockstep\n');

  // ---- 2. Pre-flight: refuse if recording, signal present, clip snapshot ----
  // Refuse, never stop: a probe pointed at a live deck must not kill an
  // in-flight take. Check every unit first so all busy hosts are named.
  const busy = [];
  for (const [host] of HOSTS) {
    if ((await isRecording(host)) === true) busy.push(host);
  }
  if (busy.length) {
    console.error(`REFUSING TO RUN — already recording: ${busy.join(', ')}. Stop the recording first with the daemon or the runbook (docs/runbook.md); probes never stop a live take.`);
    process.exit(1);
  }
  for (const [host, role] of HOSTS) {
    let sig = null;
    for (let i = 0; i < 6 && (!sig || /none/i.test(sig)); i++) {
      sig = await inputSignal(host);
      if (!sig || /none/i.test(sig)) await sleep(1500);
    }
    const before = await clipSnapshot(host);
    report.push({ host, role, signal: sig, before, skip: !sig || /none/i.test(sig) });
    console.log(`preflight ${host} [${role}]: signal=${sig}, clips=${before.size}${report.at(-1).skip ? ' — SKIPPED (no input)' : ''}`);
  }

  const active = report.filter((r) => !r.skip);
  if (!active.length) { console.log('NO UNITS HAVE INPUT SIGNAL — aborting'); process.exit(1); }

  // ---- 3. Fan-out record ----
  const tStart = Date.now();
  await Promise.all(active.map(async (r) => {
    try {
      const resp = await rest(r.host, 'POST', '/transports/0/record', { recording: true, clipName: CLIP });
      r.ack = 'HTTP ' + resp.status;
    } catch (e) { r.ack = 'ERR ' + e.message; }
  }));
  console.log(`record commands sent at t+0: ` + active.map((r) => `${r.host}=${r.ack}`).join(', '));

  for (let i = 0; i < 32; i++) {
    await Promise.all(active.map(async (r) => {
      if (!r.rolled && (await isRecording(r.host)) === true) r.rolled = Date.now() - tStart;
    }));
    if (active.every((r) => r.rolled)) break;
    await sleep(250);
  }
  for (const r of active) console.log(`roll ${r.host}: ${r.rolled === undefined ? 'NEVER ROLLED' : 't+' + r.rolled + ' ms'}`);

  const firstRoll = Math.min(...active.filter((r) => r.rolled !== undefined).map((r) => r.rolled));
  const wait = firstRoll + REC_SEC * 1000 - (Date.now() - tStart);
  if (wait > 0) await sleep(wait);
  await Promise.all(active.map((r) => rest(r.host, 'POST', '/transports/0/stop').catch(() => {})));
  console.log('stop commands sent');
  await sleep(1500);
  for (const r of active) {
    let ok = false;
    for (let i = 0; i < 3 && !ok; i++) {
      ok = (await isRecording(r.host)) === false;
      if (!ok) { await rest(r.host, 'POST', '/transports/0/stop').catch(() => {}); await sleep(800); }
    }
    r.stopped = ok;
  }
  console.log('stopped: ' + active.map((r) => `${r.host}=${r.stopped ? 'ok' : 'FAILED'}`).join(', '));
  await sleep(4000); // let files finalize (single-threaded servers)

  // ---- 4. Readback + sync comparison ----
  console.log('\n===== RESULTS =====');
  for (const r of active) {
    let after;
    try { after = await clipSnapshot(r.host); } catch (e) { console.log(`${r.host}: clips read failed: ${e.message}`); continue; }
    const fresh = [];
    for (const [name, c] of after) if (!r.before.has(name)) fresh.push(c);
    r.result = { fresh };
    console.log(`${r.host} [${r.role}]:`);
    for (const c of fresh) {
      // duration-vs-commanded sanity (§12 rule 3): stop/roll latency varies
      // with deck state; a clip far off the commanded length flags the same
      // unhealthy state as TC drift.
      const fps = fpsOf(c.videoFormat && c.videoFormat.name) || 60;
      const durSec = (c.frameCount || 0) / fps;
      const off = Math.abs(durSec - REC_SEC) > Math.max(2, REC_SEC * 0.25)
        ? '  <-- DURATION OFF COMMAND (§12 rule 3)' : '';
      console.log(`  NEW CLIP: ${c.filePath} | start TC ${c.startTimecode} | dur ${c.durationTimecode} | ${c.frameCount} fr | ${c.videoFormat && c.videoFormat.name}${off}`);
    }
    if (!fresh.length) console.log('  (no new clip found)');
  }

  console.log('\n===== SYNC COMPARISON (start TC -> frames at each clip\'s own rate) =====');
  const starts = [];
  for (const r of active) {
    const c = (r.result && r.result.fresh) || [];
    const hit = c.find((x) => x.filePath && x.filePath.toLowerCase().startsWith(CLIP.toLowerCase())) || c[0];
    if (hit && hit.startTimecode) {
      const fps = fpsOf(hit.videoFormat && hit.videoFormat.name) || 60;
      starts.push({ host: r.host, role: r.role, file: hit.filePath, tc: hit.startTimecode, fps, fr: tcToFrames(hit.startTimecode, fps) });
    } else {
      starts.push({ host: r.host, role: r.role, file: null, tc: null });
    }
  }
  const valid = starts.filter((s) => s.fr !== undefined);
  for (const s of starts) console.log(`${s.host} [${s.role}]: ${s.tc || 'n/a'}${s.fps ? ' @' + s.fps + 'fps' : ''} (${s.file || 'no clip'})`);
  if (valid.length >= 2) {
    // compare in seconds (units may be at different rates)
    const secs = valid.map((s) => ({ ...s, sec: s.fr / s.fps }));
    const base = secs.reduce((a, b) => (b.sec < a.sec ? b : a));
    console.log('delta vs earliest (seconds):');
    for (const s of secs) {
      const d = s.sec - base.sec;
      console.log(`  ${s.host}: ${d >= 0 ? '+' : ''}${(d * 1000).toFixed(1)} ms (${s.fr - Math.round(base.sec * s.fps)} fr @${s.fps})`);
    }
  }
  process.exit(0);
})();
