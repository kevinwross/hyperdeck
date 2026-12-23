// RFC 6455 conformance for the minimal shared WebSocket server: well-formed
// text round-trips, and every input violation closes the socket with the
// matching close code — 1002 (format), 1007 (invalid UTF-8), 1009 (too big).
// Clients are raw sockets writing hand-built masked frames, so the server's
// validation — not a browser's — is what these tests exercise.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { attachWebSocketServer } from '../src/shared/ws-server.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 5000, interval = 20 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('waitFor timed out');
    await sleep(interval);
  }
}

// ---- server under test ----------------------------------------------------

async function startServer() {
  const conns = [];
  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  attachWebSocketServer(server, '/ws', {
    onConnection: (conn) => {
      const c = { messages: [] };
      conn.on('message', (m) => { c.messages.push(m); conn.send(`echo: ${m}`); });
      conns.push(c);
    },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port, conns };
}

// ---- raw client ------------------------------------------------------------

const MASK = Buffer.from([0x37, 0x4c, 0x21, 0x6b]);

/** Build one masked client frame (the only shape RFC 6455 accepts inbound). */
function makeFrame(bytes, { fin = true, opcode = 1, rsv = 0, mask = true } = {}) {
  const payload = Buffer.from(bytes);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= MASK[i & 3];
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([(fin ? 0x80 : 0) | (rsv << 4) | opcode, (mask ? 0x80 : 0) | len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0) | (rsv << 4) | opcode;
    header[1] = (mask ? 0x80 : 0) | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0) | (rsv << 4) | opcode;
    header[1] = (mask ? 0x80 : 0) | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, mask ? MASK : Buffer.alloc(0), masked]);
}

/** A frame whose declared 64-bit length is never followed by a payload. */
function headerOnlyFrame(len, { fin = true, opcode = 1 } = {}) {
  const header = Buffer.alloc(10);
  header[0] = (fin ? 0x80 : 0) | opcode;
  header[1] = 0x80 | 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, MASK]);
}

/** Upgrade, then write frames and parse the server's (unmasked) replies. */
async function rawClient(port, path = '/ws') {
  const sock = net.connect({ host: '127.0.0.1', port });
  await new Promise((resolve, reject) => {
    sock.once('error', reject);
    let head = '';
    const onData = (d) => {
      head += d.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      sock.off('data', onData);
      if (head.startsWith('HTTP/1.1 101')) resolve();
      else reject(new Error(`upgrade failed: ${head.split('\r\n')[0]}`));
    };
    sock.on('data', onData);
    sock.write(
      `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\n` +
      'Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
      'Sec-WebSocket-Version: 13\r\n\r\n'
    );
  });

  const received = [];
  let buf = Buffer.alloc(0);
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 2) break;
      const opcode = buf[0] & 0x0f;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) break;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) break;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      if (buf.length < off + len) break;
      received.push({ opcode, payload: buf.subarray(off, off + len) });
      buf = buf.subarray(off + len);
    }
  });

  return {
    sock,
    received,
    send: (b) => sock.write(b),
    closeCode: async (timeoutMs = 3000) => {
      const t0 = Date.now();
      for (;;) {
        const cf = received.find((f) => f.opcode === 8);
        if (cf) return cf.payload.readUInt16BE(0);
        if (sock.destroyed) throw new Error('socket closed without a close frame');
        if (Date.now() - t0 > timeoutMs) throw new Error('no close frame received');
        await sleep(20);
      }
    },
  };
}

// ---- tests -----------------------------------------------------------------

test('well-formed text frames are delivered and echoed, 7-bit and 16-bit lengths', async (t) => {
  const srv = await startServer();
  t.after(() => srv.server.close());
  const cli = await rawClient(srv.port);
  t.after(() => cli.sock.destroy());

  cli.send(makeFrame('hello'));
  await waitFor(() => cli.received.some((f) => f.opcode === 1 && f.payload.toString() === 'echo: hello'));

  // 200 bytes → the 126 (16-bit length) form.
  const long = 'a'.repeat(200);
  cli.send(makeFrame(long));
  await waitFor(() => cli.received.some((f) => f.opcode === 1 && f.payload.toString() === `echo: ${long}`));

  assert.deepEqual(srv.conns[0].messages, ['hello', long]);
});

test('set RSV bits close the connection with 1002', async (t) => {
  const srv = await startServer();
  t.after(() => srv.server.close());
  const cli = await rawClient(srv.port);
  t.after(() => cli.sock.destroy());

  cli.send(makeFrame('x', { rsv: 1 }));
  assert.equal(await cli.closeCode(), 1002);
});

test('unknown opcodes close the connection with 1002', async (t) => {
  const srv = await startServer();
  t.after(() => srv.server.close());
  const cli = await rawClient(srv.port);
  t.after(() => cli.sock.destroy());

  cli.send(makeFrame('x', { opcode: 3 }));
  assert.equal(await cli.closeCode(), 1002);
});

test('unmasked client frames close the connection with 1002', async (t) => {
  const srv = await startServer();
  t.after(() => srv.server.close());
  const cli = await rawClient(srv.port);
  t.after(() => cli.sock.destroy());

  cli.send(makeFrame('x', { mask: false }));
  assert.equal(await cli.closeCode(), 1002);
});

test('a control frame over 125 bytes or fragmented closes with 1002', async (t) => {
  const srv = await startServer();
  t.after(() => srv.server.close());
  const cli = await rawClient(srv.port);
  t.after(() => cli.sock.destroy());

  // Ping with a 126-byte payload: control frames cap at 125.
  cli.send(makeFrame(Buffer.alloc(126), { opcode: 9 }));
  assert.equal(await cli.closeCode(), 1002);
});

test('a fragmented control frame closes with 1002', async (t) => {
  const srv = await startServer();
  t.after(() => srv.server.close());
  const cli = await rawClient(srv.port);
  t.after(() => cli.sock.destroy());

  cli.send(makeFrame(Buffer.alloc(4), { opcode: 9, fin: false }));
  assert.equal(await cli.closeCode(), 1002);
});

test('a continuation frame without a start closes with 1002', async (t) => {
  const srv = await startServer();
  t.after(() => srv.server.close());
  const cli = await rawClient(srv.port);
  t.after(() => cli.sock.destroy());

  cli.send(makeFrame('orphan', { opcode: 0 }));
  assert.equal(await cli.closeCode(), 1002);
});

test('invalid UTF-8 in a text frame closes with 1007', async (t) => {
  const srv = await startServer();
  t.after(() => srv.server.close());
  const cli = await rawClient(srv.port);
  t.after(() => cli.sock.destroy());

  cli.send(makeFrame(Buffer.from([0x68, 0x69, 0xff, 0xfe]))); // "hi" + bad bytes
  assert.equal(await cli.closeCode(), 1007);
});

test('a declared frame length over the cap closes with 1009 before any payload', async (t) => {
  const srv = await startServer();
  t.after(() => srv.server.close());
  const cli = await rawClient(srv.port);
  t.after(() => cli.sock.destroy());

  // 2 MiB declared, payload never sent: the server must reject on the
  // header alone instead of buffering the client's stream.
  cli.send(headerOnlyFrame(2 * 1024 * 1024));
  assert.equal(await cli.closeCode(), 1009);
});

test('a fragmented message whose total passes the cap closes with 1009', async (t) => {
  const srv = await startServer();
  t.after(() => srv.server.close());
  const cli = await rawClient(srv.port);
  t.after(() => cli.sock.destroy());

  // First fragment exactly at the cap, one byte over in the continuation.
  cli.send(makeFrame(Buffer.alloc(1024 * 1024, 0x61), { fin: false }));
  cli.send(makeFrame('b', { fin: true, opcode: 0 }));
  assert.equal(await cli.closeCode(), 1009);
});

test('fragmented text reassembles across byte boundaries into one message', async (t) => {
  const srv = await startServer();
  t.after(() => srv.server.close());
  const cli = await rawClient(srv.port);
  t.after(() => cli.sock.destroy());

  // "héllo wörld 🎬" split mid-codepoint and mid-word.
  const full = 'héllo wörld 🎬';
  const bytes = Buffer.from(full, 'utf8');
  cli.send(makeFrame(bytes.subarray(0, 2), { fin: false })); // 'h' + half of é
  cli.send(makeFrame(bytes.subarray(2, 7), { fin: false, opcode: 0 }));
  cli.send(makeFrame(bytes.subarray(7), { fin: true, opcode: 0 }));

  await waitFor(() => srv.conns[0]?.messages[0] === full);
  assert.equal(srv.conns[0].messages.length, 1, 'fragments must yield one message');
});