// Read-only HyperDeck investigation probe. No mutating commands.
//
// NOTE on 443/HTTPS: HyperDeck units accept TCP connections on 443 but never
// complete the TLS handshake (verified empirically on 192.168.10.153, sw 8.5.2;
// plain-IP and fake-SNI attempts both hang). The decks sit behind a good firewall
// on a private network segment where HTTPS is not a requirement, so everything
// here uses plain HTTP on port 80. Do not add 443/HTTPS probes back.
//
// Usage: node probes/probe.js [host]   (default host: 192.168.10.153)
const net = require('net');
const http = require('http');

const HOST = process.argv[2] || '192.168.10.153';

function section(title) { console.log('\n===== ' + title + ' ====='); }

// ---------- Port scan ----------
// 443 intentionally excluded: the port accepts TCP but TLS never completes (see header note).
section('PORT SCAN');
const ports = [21, 22, 23, 80, 5357, 8080, 9993];

function portScan() {
  return new Promise((resolve) => {
    let pending = ports.length;
    for (const p of ports) {
      const s = net.connect({ host: HOST, port: p });
      s.setTimeout(2000);
      const done = (msg) => { console.log(`port ${p}: ${msg}`); s.destroy(); if (--pending === 0) resolve(); };
      s.on('connect', () => done('OPEN'));
      s.on('timeout', () => done('timeout (filtered?)'));
      s.on('error', (e) => done(`closed (${e.code})`));
    }
  });
}

// ---------- FTP banner ----------
function ftpBanner() {
  section('FTP BANNER (port 21)');
  return new Promise((resolve) => {
    const s = net.connect({ host: HOST, port: 21 });
    // Banner can take ~1-2 s on this firmware, and may be slower right after the
    // port scan opened/closed its own connection to 21 — give it room.
    s.setTimeout(6000);
    s.on('data', (d) => { console.log('FTP banner: ' + JSON.stringify(d.toString().trim().slice(0, 120))); s.destroy(); resolve(); });
    s.on('timeout', () => { console.log('FTP: no banner'); s.destroy(); resolve(); });
    s.on('error', (e) => { console.log('FTP: ' + e.code); s.destroy(); resolve(); });
  });
}

// ---------- Ethernet protocol 9993 ----------
// Queries are read-only. All notify flags are off by default, so nothing is pushed
// unsolicited; each command below gets its own response block.
function ethernet() {
  section('HYPERDECK ETHERNET PROTOCOL (9993)');
  const CMDS = [
    'device info', 'transport info', 'slot info', 'disk list', 'clips count',
    'configuration', 'remote', 'notify', 'uptime', 'playrange',
  ];
  const GAP_MS = 900;   // spacing between commands
  const SETTLE_MS = 400; // quiet period after the last command before closing

  return new Promise((resolve) => {
    const s = net.connect({ host: HOST, port: 9993 });
    s.setTimeout(4000);
    let log = '';
    let preambleSeen = false;
    let i = 0;
    let quiet = null;

    const finish = () => { console.log(log.trim() || '(no data)'); s.destroy(); resolve(); };

    s.on('data', (d) => {
      log += d.toString();
      if (!preambleSeen && log.includes('connection info')) {
        preambleSeen = true; // 500 preamble arrived before commands are accepted
        scheduleNext();
      }
      // Reset the quiet timer whenever data arrives.
      if (i >= CMDS.length) {
        clearTimeout(quiet);
        quiet = setTimeout(finish, SETTLE_MS);
      }
    });

    function scheduleNext() {
      if (i >= CMDS.length) { quiet = setTimeout(finish, SETTLE_MS); return; }
      s.write(CMDS[i++] + '\n');
      setTimeout(scheduleNext, GAP_MS);
    }

    s.on('timeout', finish);
    s.on('error', (e) => { console.log('ethernet: ' + e.code); resolve(); });
  });
}

// ---------- REST sanity probes (port 80, plain HTTP) ----------
// Base path is /control/api/v1 — the bare documented paths 404 (discovered from
// Blackmagic's RESTControlDemo sample). The bare-path probe below re-verifies that.
function restGet(port, path) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: HOST, port, path, method: 'GET', timeout: 4000, headers: { 'User-Agent': 'dsh-probe (read-only)' } },
      (res) => {
        let body = '';
        res.on('data', (c) => { if (body.length < 2000) body += c; });
        res.on('end', () => resolve({ url: `http://${HOST}:${port}${path}`, status: res.statusCode, body: body.trim() }));
      }
    );
    req.on('timeout', () => { req.destroy(); resolve({ url: `http://${HOST}:${port}${path}`, status: 'TIMEOUT', body: '' }); });
    req.on('error', (e) => resolve({ url: `http://${HOST}:${port}${path}`, status: 'ERR ' + e.code, body: '' }));
    req.end();
  });
}

async function restSanity() {
  section('REST SANITY (port 80, /control/api/v1)');
  const probes = [
    // Bare path is expected to 404 — kept as a regression check on the base-path discovery.
    ['/system/product', 'bare path (expected 404)'],
    ['/control/api/v1/system/product', 'prefixed (should be 200)'],
    ['/control/api/v1/transports/0/timecode', 'prefixed (should be 200)'],
  ];
  for (const [path, note] of probes) {
    const r = await restGet(80, path);
    console.log(`${r.url} -> ${r.status} ${note}${r.body ? '\n' + r.body.slice(0, 300) : ''}`);
  }
  // Port 5357 serves Werkzeug (404s on everything) — informational only.
  const w = await restGet(5357, '/');
  console.log(`${w.url} -> ${w.status} (Werkzeug service, informational)`);
}

(async () => {
  await portScan();
  await ftpBanner();
  await ethernet();
  await restSanity();
  console.log('\nPROBE COMPLETE');
  process.exit(0);
})();