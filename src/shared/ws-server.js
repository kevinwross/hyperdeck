// Minimal RFC 6455 WebSocket server (text frames only), zero dependencies.
//
// Contract:
// - attachWebSocketServer(httpServer, path, { onConnection }) handles 'upgrade'
//   requests for exactly `path`; other upgrades are destroyed.
// - onConnection(conn, req) receives an EventEmitter connection with:
//     'message' (string payload of finished text messages),
//     'close'   (fired once after the socket is gone),
//     conn.send(payload)  — object → JSON text frame; string → text frame,
//     conn.close()        — sends a close frame and ends the socket.
// - Supports fragmented text messages, ping/pong, and 16/64-bit payload
//   lengths. Server→client frames are unmasked (per RFC). Client frames are
//   always masked and are unmasked here. Binary messages are not emitted
//   (no consumer in this project); they are ignored.
//
// Failure mode: malformed frames destroy the socket (close event fires).
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * Attach WebSocket upgrade handling to an http.Server.
 * @param {import('node:http').Server} httpServer
 * @param {string} path URL pathname that accepts upgrades (e.g. '/ws').
 * @param {{ onConnection?: (conn: EventEmitter, req: import('node:http').IncomingMessage) => void }} [handlers]
 */
export function attachWebSocketServer(httpServer, path, { onConnection } = {}) {
  httpServer.on('upgrade', (req, socket) => {
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (pathname !== path || !key || upgrade !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.setNoDelay(true);
    const conn = makeConnection(socket);
    if (onConnection) onConnection(conn, req);
  });
}

function makeConnection(socket) {
  const ee = new EventEmitter();
  let buf = Buffer.alloc(0);
  let open = true;
  // Fragment reassembly state (text messages only).
  let fragOpcode = null;
  let fragChunks = [];

  const finish = () => {
    if (!open) return;
    open = false;
    socket.destroy();
    ee.emit('close');
  };

  socket.on('data', (chunk) => {
    if (!open) return;
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      let frame;
      try {
        frame = parseFrame(buf);
      } catch {
        finish();
        return;
      }
      if (!frame) break; // incomplete; wait for more bytes
      buf = buf.subarray(frame.consumed);
      handleFrame(frame);
      if (!open) return;
    }
  });
  socket.on('error', finish);
  socket.on('close', finish);

  function handleFrame(frame) {
    if (frame.opcode >= 8) {
      // Control frames.
      if (frame.opcode === 8) {
        sendFrame(0x88, Buffer.alloc(0)); // close echo, best effort
        finish();
      } else if (frame.opcode === 9) {
        sendFrame(0xa, frame.payload); // ping → pong
      }
      // pong (10): ignored.
      return;
    }
    if (frame.opcode === 0) {
      // Continuation.
      if (fragOpcode === null) return finish();
      fragChunks.push(frame.payload);
      if (frame.fin) {
        const full = Buffer.concat(fragChunks);
        const opcode = fragOpcode;
        fragOpcode = null;
        fragChunks = [];
        if (opcode === 1) ee.emit('message', full.toString('utf8'));
      }
      return;
    }
    // Data frame (1 = text, 2 = binary).
    if (!frame.fin) {
      if (fragOpcode !== null) return finish(); // interleaved fragments
      fragOpcode = frame.opcode;
      fragChunks = [frame.payload];
      return;
    }
    if (frame.opcode === 1) ee.emit('message', frame.payload.toString('utf8'));
    // Binary (2): ignored — no consumer in this project.
  }

  function sendFrame(opcode, payload) {
    if (!open || socket.destroyed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    socket.write(Buffer.concat([header, payload]));
  }

  ee.send = (payload) => {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    sendFrame(0x1, Buffer.from(text, 'utf8'));
  };
  ee.close = () => {
    if (!open) return;
    sendFrame(0x8, Buffer.alloc(0));
    finish();
  };
  return ee;
}

/**
 * Parse one frame from the front of `buf`.
 * @returns {{fin: boolean, opcode: number, payload: Buffer, consumed: number} | null}
 *   null when the buffer does not yet hold a full frame.
 * @throws {Error} on protocol violation (e.g. unmasked client frame).
 */
function parseFrame(buf) {
  if (buf.length < 2) return null;
  const first = buf[0];
  const second = buf[1];
  const fin = (first & 0x80) !== 0;
  const opcode = first & 0x0f;
  const masked = (second & 0x80) !== 0;
  let len = second & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < offset + 2) return null;
    len = buf.readUInt16BE(offset);
    offset += 2;
  } else if (len === 127) {
    if (buf.length < offset + 8) return null;
    const big = buf.readBigUInt64BE(offset);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('frame too large');
    len = Number(big);
    offset += 8;
  }
  if (!masked) throw new Error('client frames must be masked');
  if (buf.length < offset + 4 + len) return null;
  const mask = buf.subarray(offset, offset + 4);
  offset += 4;
  const payload = Buffer.from(buf.subarray(offset, offset + len));
  for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
  return { fin, opcode, payload, consumed: offset + len };
}