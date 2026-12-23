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
// - Input validation: RSV bits zero, known opcodes, control frames
//   unfragmented with payload ≤125 bytes, frame and reassembled-message
//   size ≤ MAX_MESSAGE_BYTES, valid UTF-8 in text frames.
//
// Failure mode: a protocol violation closes the socket with a best-effort
// close frame carrying the matching code (1002 format error, 1007 invalid
// UTF-8, 1009 too big); the close event fires.
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// Received frame and reassembled-message size cap. The largest real
// inbound traffic is the periodic full-state snapshot push: ≈2–4 KB per
// deck, a 16-deck roster stays well under 100 KB. 1 MiB gives >10× headroom
// while bounding what a buggy or hostile client can make the server buffer —
// a declared length is rejected before any payload is read.
const MAX_MESSAGE_BYTES = 1024 * 1024;

/** Build a protocol-violation error carrying the RFC 6455 close code. */
function protoError(closeCode, message) {
  const err = new Error(message);
  err.closeCode = closeCode;
  return err;
}

// One fatal decoder: invalid UTF-8 in a text frame is a 1007 violation,
// not a replacement-character mess on the wire.
const fatalUtf8 = new TextDecoder('utf-8', { fatal: true });

function decodeText(payload) {
  try {
    return fatalUtf8.decode(payload);
  } catch {
    throw protoError(1007, 'text frame is not valid UTF-8');
  }
}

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
  let fragLen = 0; // running total of the in-flight fragmented message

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
        if (!frame) break; // incomplete; wait for more bytes
        buf = buf.subarray(frame.consumed);
        handleFrame(frame);
      } catch (err) {
        closeWithError(err);
        return;
      }
      if (!open) return;
    }
  });
  socket.on('error', finish);
  socket.on('close', finish);

  /** Close after a protocol violation: best-effort close frame, then gone. */
  const closeWithError = (err) => {
    if (!open) return;
    open = false;
    const code = Number.isInteger(err?.closeCode) ? err.closeCode : 1002;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code, 0);
    if (!socket.destroyed) {
      socket.write(Buffer.concat([Buffer.from([0x88, 2]), payload]), () => socket.end());
    }
    ee.emit('close');
  };

  function handleFrame(frame) {
    if (frame.opcode >= 8) {
      // Control frames (parseFrame guarantees: unfragmented, payload ≤125).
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
      if (fragOpcode === null) throw protoError(1002, 'continuation frame without a start');
      fragLen += frame.payload.length;
      if (fragLen > MAX_MESSAGE_BYTES) {
        throw protoError(1009, `fragmented message exceeds ${MAX_MESSAGE_BYTES} bytes`);
      }
      fragChunks.push(frame.payload);
      if (frame.fin) {
        const full = Buffer.concat(fragChunks);
        const opcode = fragOpcode;
        fragOpcode = null;
        fragChunks = [];
        fragLen = 0;
        if (opcode === 1) ee.emit('message', decodeText(full));
      }
      return;
    }
    // Data frame (1 = text, 2 = binary).
    if (!frame.fin) {
      if (fragOpcode !== null) throw protoError(1002, 'interleaved fragmented messages');
      fragOpcode = frame.opcode;
      fragChunks = [frame.payload];
      fragLen = frame.payload.length;
      return;
    }
    if (frame.opcode === 1) ee.emit('message', decodeText(frame.payload));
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
 * @throws {Error} with `closeCode` set (1002 format, 1009 too big) on
 *   protocol violation (RSV bits, unknown opcode, bad control frame,
 *   unmasked client frame, declared length over the cap).
 */
function parseFrame(buf) {
  if (buf.length < 2) return null;
  const first = buf[0];
  const second = buf[1];
  const fin = (first & 0x80) !== 0;
  const rsv = first & 0x70;
  const opcode = first & 0x0f;
  const masked = (second & 0x80) !== 0;
  let len = second & 0x7f;
  let offset = 2;
  if (rsv !== 0) throw protoError(1002, 'reserved bits must be zero (no extension negotiated)');
  if (opcode >= 8) {
    // Control frames: never fragmented, payload ≤125 bytes.
    if (!fin) throw protoError(1002, 'fragmented control frame');
    if (len > 125) throw protoError(1002, 'control frame payload over 125 bytes');
  } else if (opcode === 3 || (opcode >= 11 && opcode <= 15)) {
    throw protoError(1002, `unknown opcode ${opcode}`);
  }
  if (len === 126) {
    if (buf.length < offset + 2) return null;
    len = buf.readUInt16BE(offset);
    offset += 2;
  } else if (len === 127) {
    if (buf.length < offset + 8) return null;
    const big = buf.readBigUInt64BE(offset);
    len = Number(big);
    offset += 8;
  }
  // Reject an over-cap length BEFORE waiting for the payload — a declared
  // huge length must not make the server buffer the client's stream.
  if (len > MAX_MESSAGE_BYTES) {
    throw protoError(1009, `frame length ${len} exceeds ${MAX_MESSAGE_BYTES} byte limit`);
  }
  if (!masked) throw protoError(1002, 'client frames must be masked');
  if (buf.length < offset + 4 + len) return null;
  const mask = buf.subarray(offset, offset + 4);
  offset += 4;
  const payload = Buffer.from(buf.subarray(offset, offset + len));
  for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
  return { fin, opcode, payload, consumed: offset + len };
}
