// TC-comparison probe: is an INTERNAL-clock deck (off the TC chain) accurate
// enough vs the chain? Samples GET /transports/0/timecode on every unit N times
// over an interval and reports the frame delta of each unit vs the master,
// highlighting the internal-clock unit (.151) and its drift over the window.
// Read-only: no record, no config writes.
//
// Usage: node probes/tc-compare.js [samples=12] [intervalMs=5000] [fps=60]
const http = require('http');

const HOSTS = [
  ['192.168.10.153', 'master'],
  ['192.168.10.227', 'chain-slave'],
  ['192.168.10.238', 'chain-slave'],
  ['192.168.10.151', 'INTERNAL(off-chain)'],
];
const INTERNAL = '192.168.10.151';
const SAMPLES = parseInt(process.argv[2] || '12', 10);
const INTERVAL = parseInt(process.argv[3] || '5000', 10);
const FPS = parseFloat(process.argv[4] || '60');
const BASE = '/control/api/v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function restOnce(host, method, path) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host, port: 80, path: BASE + path, method, timeout: 8000,
        headers: { 'User-Agent': 'tc-compare', Connection: 'close' } },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let json = null;
          try { json = data ? JSON.parse(data) : null; } catch { /* empty */ }
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout ' + method + ' ' + path)); });
    req.on('error', reject);
    req.end();
  });
}
async function rest(host, method, path) {
  let lastErr;
  for (let a = 0; a < 3; a++) {
    try { return await restOnce(host, method, path); }
    catch (e) {
      lastErr = e;
      if (!/timeout|ECONNRESET|EPIPE/.test(String(e.message))) throw e;
      await sleep(500 * (a + 1));
    }
  }
  throw lastErr;
}
function frames(tc, fps) {
  if (!tc) return null;
  const p = String(tc).split(':').map(Number);
  if (p.some(isNaN)) return null;
  return Math.round(((p[0] * 3600 + p[1] * 60 + p[2]) * fps) + p[3]);
}

/** Hard per-sample deadline: a hung REST socket must never stall the whole
 *  soak (seen 2026-12-21: one connection wedged with the socket timeout
 *  never firing, freezing the sample loop for half an hour). A missed
 *  sample records nulls and the loop continues. */
function withSampleDeadline(promise, ms, label) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

(async () => {
  console.log(`TC compare: ${SAMPLES} samples x ${INTERVAL}ms @${FPS}fps. Internal unit = ${INTERNAL}\n`);
  const intDeltas = [];   // .151 display frames - master display frames, per sample
  const chainDeltas = { '192.168.10.227': [], '192.168.10.238': [] };
  for (let i = 0; i < SAMPLES; i++) {
    const res = (await withSampleDeadline(Promise.all(HOSTS.map(async ([h]) => {
      try { const r = await rest(h, 'GET', '/transports/0/timecode'); return { h, tc: r.json && r.json.display }; }
      catch (e) { return { h, tc: null, err: e.message }; }
    })), 15000, `sample ${i}`)) ?? HOSTS.map(([h]) => ({ h, tc: null, err: 'sample deadline' }));
    const master = frames(res.find(r => r.h === '192.168.10.153').tc, FPS);
    const parts = res.map(r => {
      const f = frames(r.tc, FPS);
      const d = (f !== null && master !== null) ? (f - master) : null;
      if (r.h === INTERNAL && d !== null) intDeltas.push(d);
      if (chainDeltas[r.h] && d !== null) chainDeltas[r.h].push(d);
      return `${r.h.split('.').pop()}:${r.tc || 'ERR'}${d !== null ? ` (${d >= 0 ? '+' : ''}${d})` : ''}`;
    });
    console.log(`#${String(i).padStart(2)}  ` + parts.join('  '));
    if (i < SAMPLES - 1) await sleep(INTERVAL);
  }

  const stat = (arr) => {
    if (!arr.length) return 'n/a';
    const mn = Math.min(...arr), mx = Math.max(...arr);
    const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
    const drift = arr[arr.length - 1] - arr[0];
    return `min ${mn} / max ${mx} / mean ${mean.toFixed(1)} frames; drift over window ${drift >= 0 ? '+' : ''}${drift} fr`;
  };
  console.log('\n===== SUMMARY (delta vs master, frames) =====');
  console.log(`${INTERNAL} (internal clock): ${stat(intDeltas)}`);
  for (const h of Object.keys(chainDeltas)) console.log(`${h} (chain): ${stat(chainDeltas[h])}`);
  const ok = intDeltas.length && Math.max(...intDeltas.map(Math.abs)) <= 2 * FPS && Math.abs(intDeltas[intDeltas.length - 1] - intDeltas[0]) <= FPS;
  console.log(intDeltas.length === 0
    ? '\nVERDICT: no usable internal-clock samples — the soak measured nothing; re-run with the chain TC source live.'
    : ok
      ? '\nVERDICT: internal-clock unit tracks the chain within ~2 frames and is stable over the window — acceptable for replay purposes.'
      : '\nVERDICT: internal-clock unit is NOT within tolerance / is drifting — do not treat as chain-accurate.');
})();