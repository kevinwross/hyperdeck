// Read-only REST + websocket probe for HyperDeck. GETs and one subscribe only —
// no mutating calls.
//
// NOTE on 443/HTTPS: HyperDeck units accept TCP connections on 443 but never
// complete the TLS handshake (verified empirically on 192.168.10.153, sw 8.5.2).
// The decks sit behind a good firewall on a private network segment where HTTPS
// is not a requirement, so everything here uses plain HTTP/WS on port 80.
// Do not add 443/HTTPS probes back.
//
// Usage: node probes/probe2.js [host]   (default host: 192.168.10.153)
const http = require('http');
const net = require('net');
const crypto = require('crypto');

const HOST = process.argv[2] || '192.168.10.153';
const BASE = '/control/api/v1';

// ---------- REST GETs ----------
function get(path) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: HOST, port: 80, path: BASE + path, method: 'GET', timeout: 5000, headers: { 'User-Agent': 'dsh-probe (read-only)' } },
      (res) => {
        let body = '';
        res.on('data', (c) => { if (body.length < 4000) body += c; });
        res.on('end', () => resolve(`http://${HOST}:80${BASE}${path} -> ${res.statusCode}\n${body.trim().slice(0, 800)}`));
      }
    );
    req.on('timeout', () => { req.destroy(); resolve(`http://${HOST}:80${BASE}${path} -> TIMEOUT`); });
    req.on('error', (e) => resolve(`http://${HOST}:80${BASE}${path} -> ERR ${e.code}`));
    req.end();
  });
}

// ---------- Websocket probe ----------
// Handshake on port 80, send one subscribe, then listen for a window and decode
// server frames (server->client frames are unmasked, so payload decodes directly).
function wsProbe(listenMs = 5000) {
  sectionTitle();
  return new Promise((resolve) => {
    const key = crypto.randomBytes(16).toString('base64');
    const sock = net.connect({ host: HOST, port: 80 });
    let out = [];
    let handshook = false;
    let buf = Buffer.alloc(0);
    let done = false;

    const finish = (why) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(`ws://${HOST}:80${BASE}/event/websocket -> ${why}`);
    };
    const timer = setTimeout(() => finish(handshook ? `handshake OK; decoded frames: ${out.length ? JSON.stringify(out) : 'none in window'}` : 'no handshake within window'), listenMs + 3000);

    sock.on('connect', () => {
      sock.write(
        `GET ${BASE}/event/websocket HTTP/1.1\r\nHost: ${HOST}:80\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });

    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!handshook) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return; // headers not complete yet
        const head = buf.slice(0, idx).toString('latin1');
        buf = buf.slice(idx + 4);
        if (!/^HTTP\/1\.[01] 101/.test(head.split('\r\n')[0])) {
          finish(head.split('\r\n')[0] || 'non-101 response');
          return;
        }
        handshook = true;
        // Subscribe request (masked text frame, per RFC 6455 client requirement).
        // Envelope per the deck's own AsyncAPI schema (served at
        // /control/HyperDeckWSControl.yaml): client messages use type "request"
        // (NOT "subscribe" — the deck rejects that with
        // "Unknown or unsupported message type"). Optional numeric id is echoed
        // back in the response for tracking.
        const msg = JSON.stringify({
          data: { action: 'subscribe', properties: ['/transports/0', '/transports/0/playback'] },
          type: 'request',
          id: 1,
        });
        const payload = Buffer.from(msg);
        const mask = crypto.randomBytes(4);
        const masked = Buffer.from(payload);
        for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
        const header = payload.length < 126
          ? Buffer.from([0x81, 0x80 | payload.length])
          : (() => { const h = Buffer.alloc(4); h[0] = 0x81; h[1] = 0x80 | 126; h.writeUInt16BE(payload.length, 2); return h; })();
        sock.write(Buffer.concat([header, mask, masked]));
        out.push('<< subscribe sent');
      }
      // Decode buffered frames (server->client: unmasked).
      for (;;) {
        if (buf.length < 2) break;
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf[1] & 0x80) { /* masked server frame: not per spec; bail rather than guess */ finish('received masked server frame (unexpected)'); return; }
        if (buf.length < off + len) break;
        const payload = buf.slice(off, off + len);
        buf = buf.slice(off + len);
        if (opcode === 0x8) { finish('server sent close frame'); return; }
        if (opcode === 0x9 || opcode === 0xa) continue; // ignore ping/pong; probe is short-lived
        if (opcode === 0x1) out.push(payload.toString('utf8'));
        else out.push(`frame opcode ${opcode}, ${payload.length} bytes`);
      }
    });

    sock.on('error', (e) => finish('ERR ' + e.code));
  });
}

function sectionTitle() { console.log('\n===== WEBSOCKET (port 80) ====='); }

(async () => {
  console.log('===== REST via /control/api/v1 =====');
  console.log(await get('/system/product'));
  console.log(await get('/transports/0'));
  console.log(await get('/transports/0/playback'));
  console.log(await get('/transports/0/timecode'));
  console.log(await get('/clips'));
  console.log(await wsProbe());
  console.log('\nPROBE2 COMPLETE');
  process.exit(0);
})();