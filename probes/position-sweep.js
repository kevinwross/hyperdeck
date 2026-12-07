// Position sweep: for x in [from..to], PUT position x via REST, read back the
// landed position y and the timecode t, report x, y, delta=y-x, t.
// Usage: node probes/position-sweep.js [from=25000] [to=25100] [host] [fps=30]
//
// NOTE: 443/HTTPS intentionally unused (deck accepts TCP on 443 but never
// completes TLS; HTTPS not required on this private network). REST writes must
// carry Content-Length (chunked bodies hang the deck's single-threaded server).
const http = require('http');
const HOST = process.argv[4] || '192.168.10.153';
const FROM = parseInt(process.argv[2], 10) || 25000;
const TO = parseInt(process.argv[3], 10) || 25100;
const FPS = parseInt(process.argv[5], 10) || 30; // timeline frame rate for TC->frames
const BASE = '/control/api/v1';
const SETTLE_MS = 450; // wait after PUT before reading back (deck is single-threaded)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function req(method, path, body) {
  return new Promise((resolve, reject) => {
    const headers = { 'User-Agent': 'position-sweep', Connection: 'close' };
    let payload = null;
    if (body) {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload); // never chunk
    }
    const r = http.request({ host: HOST, port: 80, path: BASE + path, method, timeout: 6000, headers }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let j = null; try { j = d ? JSON.parse(d) : null; } catch { /* 204 */ } resolve({ status: res.statusCode, json: j }); });
    });
    r.on('timeout', () => { r.destroy(); reject(new Error('timeout ' + method + ' ' + path)); });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}
async function reqRetry(method, path, body) {
  let last;
  for (let i = 0; i < 3; i++) {
    try { return await req(method, path, body); } catch (e) { last = e; await sleep(250); }
  }
  throw last;
}
// timeline "HH:MM:SS:FF" -> frames at FPS (NDF)
function tcToFrames(tc) {
  if (!tc) return null;
  const p = tc.split(':').map(Number);
  return ((p[0] * 3600 + p[1] * 60 + p[2]) * FPS) + p[3];
}

(async () => {
  console.log('x,y,delta,t_timeline,t_frames');
  for (let x = FROM; x <= TO; x++) {
    try {
      await reqRetry('PUT', '/transports/0/playback', { position: x });
      await sleep(SETTLE_MS);
      const pb = await reqRetry('GET', '/transports/0/playback');
      const y = pb.json.position;
      const tc = await reqRetry('GET', '/transports/0/timecode');
      const t = tc.json.timeline;
      console.log(`${x},${y},${y - x},${t},${tcToFrames(t)}`);
    } catch (e) {
      console.log(`${x},ERR,ERR,ERR,${String((e && e.message) || e)}`);
    }
  }
})().catch((e) => { console.error('FATAL', String((e && e.message) || e)); process.exit(1); });