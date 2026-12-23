// deck-session — per-deck control channel. The ONLY module that opens deck
// sockets / REST (architecture boundary; fleet-orchestrator reaches decks
// through this). One instance per configured deck, keyed by `unique id`.
//
// Bench-proven disciplines reused from probes/ (empirical-findings §4/§10):
//   Ethernet: one persistent socket per deck; wait for the "connection info"
//     preamble before any command; send `watchdog: period: 0` on every connect;
//     commands serialize over the socket (line-oriented); after any reconnect,
//     re-read state (resync) before trusting it.
//   REST: fresh connection per request (Connection: close), explicit
//     Content-Length, 8 s timeout, 3 retries on timeout/ECONNRESET/EPIPE with
//     500 ms·n backoff (deck servers are single-threaded; never storm one).
//   Verify after every write: record/stop poll the readback state, never
//     trust the ack (record ack ≠ rolling, 0.1–5.1 s).
import net from 'node:net';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { fpsFromFormatName } from '../shared/tc.js';

const ETH_CONNECT_TIMEOUT_MS = 6000;
const ETH_CMD_TIMEOUT_MS = 3000;
const ETH_CMD_QUIET_MS = 150;
const REST_TIMEOUT_MS = 8000;
const REST_RETRIES = 3;
const REST_BASE = '/control/api/v1';
const VERIFY_TIMEOUT_MS = 8000;
const VERIFY_POLL_MS = 250;
const RECONNECT_MAX_DELAY_MS = 5000;

/** Parse `key: value` lines (Ethernet response blocks) into an object. */
export function parseFields(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^([A-Za-z][A-Za-z0-9 _-]*):\s*(.*)$/.exec(line);
    if (m) out[m[1].trim()] = m[2].trim();
  }
  return out;
}

/**
 * Parse `slot info` replies (fw 9.0.2 Ethernet; verified on all four bench
 * decks 2026-12-09 field round 9 — the M5.5 gate missed this command name
 * after probing `sd info`/`storage info`/`disk info`). Replies enumerate
 * mounted slots as `N slot info:` blocks; sizes are bytes. Numeric fields
 * parse strictly; anything missing stays null so the UI gates, never guesses.
 * @param {string} text raw Ethernet response
 * @returns {Array<object>} one record per block, in reply order
 */
export function parseSlotInfo(text) {
  const out = [];
  const re = /^(\d+) slot info:\s*\r?\n((?:[A-Za-z][A-Za-z0-9 _-]*:[^\n]*\r?\n?)+)/gm;
  let m;
  while ((m = re.exec(String(text))) !== null) {
    const f = parseFields(m[2]);
    const num = (k) => {
      const n = parseInt(f[k] ?? '', 10);
      return Number.isFinite(n) ? n : null;
    };
    out.push({
      slotId: num('slot id') ?? Number(m[1]),
      slotName: f['slot name'] ?? null,
      device: f.device ?? null,
      status: f.status ?? null,
      volumeName: f['volume name'] ?? null,
      recordingTimeSec: num('recording time'),
      videoFormat: f['video format'] ?? null,
      blocked: f.blocked === 'true',
      remainingBytes: num('remaining size'),
      totalBytes: num('total size'),
    });
  }
  return out;
}

/** Read-only probe whitelist (task-13): the only commands the debugging
 *  surface may pass through a live session — a probe route must never be
 *  able to mutate a deck. Everything else refuses at the boundary. */
const PROBE_COMMANDS = Object.freeze(['transport info', 'slot info', 'configuration', 'display timecode']);

/** Bounded command ring size (task-16): enough for a gate + seek + verify
 *  round trip, small enough to stay trivial in memory. */
const CMD_RING_MAX = 100;

/** First non-empty line of an Ethernet reply, capped — a summary, not a dump. */
function summarizeReply(text) {
  const line = String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean)[0] ?? null;
  return line ? line.slice(0, 160) : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class DeckSession extends EventEmitter {
  /**
   * @param {{uniqueId: string, name?: string, host: string, ethPort: number, restPort: number}} rosterEntry
   */
  constructor(rosterEntry) {
    super();
    if (!rosterEntry || !rosterEntry.host || !rosterEntry.ethPort || !rosterEntry.restPort) {
      throw new Error('deck-session requires { uniqueId, host, ethPort, restPort }');
    }
    this.uniqueId = rosterEntry.uniqueId || null; // confirmed from `device info` on resync
    this.name = rosterEntry.name || rosterEntry.uniqueId || 'deck';
    this.host = rosterEntry.host;
    this.ethPort = rosterEntry.ethPort;
    this.restPort = rosterEntry.restPort;
    this.state = {
      uniqueId: this.uniqueId,
      name: this.name,
      host: this.host,
      connected: false,
      status: 'OFFLINE', // OFFLINE | CONNECTING | IDLE | RECORDING (eth status field)
      recording: false,
      timecode: null,
      timeline: null,
      tcInput: null, // `timecode input` from `configuration` (M5.5 deck cards)
      fileFormat: null, // `file format` from `configuration` (M5.5 deck LCD row)
      referenceLocked: null, // `reference locked` from transport info (health detail)
      slots: [], // Ethernet `slot info` fallback: fill/status/slot id (field round 9)
      // REST /media working set (field round 11): the primary storage plane —
      // enumerates every disk slot INCLUDING USB/NAS devices, which Ethernet
      // `slot info` never shows. { workingset: [entry|null], activeIndex, source }
      media: null,
      deviceInfo: {},
    };
    this._socket = null;
    this._buf = Buffer.alloc(0);
    this._lastByteMs = 0;
    this._closing = false;
    this._sendChain = Promise.resolve();
    this._reconnectTimer = null;
    this._reconnectAttempt = 0;
    this._slotTimer = null;
    this._cmdRing = []; // debug ring (task-16): last N commands + replies
    // fps cache + change epoch: getFps() caches the resolved input rate and
    // resync() re-reads it; fpsEpoch increments on every resolved-rate
    // change so long-running consumers (tc-monitor) detect format changes
    // without polling.
    this._fps = null;
    this.fpsEpoch = 0;
    // Session diagnostics (task-9): the reconnect record a flapping network
    // leaves behind — connect count, attempts, last error, scheduled
    // reconnects, and the current socket's uptime — inspectable after the
    // fact via GET /api/decks/:id/session.
    this._diag = {
      connectCount: 0,
      attempts: 0,
      lastError: null, // {message, ts, phase}
      reconnects: [],  // {at, backoffMs}, newest last, bounded to 20
      connectedSinceMs: null,
      closedAtMs: null,
      lastReconnectMs: null, // most recent down→up gap
    };
  }

  snapshot() {
    return {
      ...this.state,
      deviceInfo: { ...this.state.deviceInfo },
      slots: this.state.slots.map((s) => ({ ...s })),
      media: this.state.media
        ? { ...this.state.media, workingset: this.state.media.workingset.map((e) => (e ? { ...e } : null)) }
        : null,
    };
  }

  _emitState() {
    this.emit('state', this.snapshot());
  }

  /**
   * Ethernet `configuration` → deck configuration fields (`timecode input:
   * internal|external`, `timecode output`, `file format`, …). Verified on the
   * bench 2026-12-09 (read-only probe): this is the TC-input-role source for
   * the deck cards' master/slave labels.
   */
  async getConfiguration() {
    return this._checkedFields(await this.send('configuration', { quietMs: 200 }));
  }

  /**
   * Read-only probe (task-13): one whitelisted command through this
   * session's own planes (Ethernet line protocol for the first three, the
   * REST display plane for the timecode) — so bench questions answer
   * without a second socket or pausing the daemon. Non-whitelisted
   * commands refuse loudly at the boundary.
   * @param {string} command one of PROBE_COMMANDS
   */
  async probe(command) {
    if (!PROBE_COMMANDS.includes(command)) {
      throw new Error(`probe command not whitelisted: ${JSON.stringify(command)} (allowed: ${PROBE_COMMANDS.join(', ')})`);
    }
    switch (command) {
      case 'configuration':
        return this.getConfiguration();
      case 'display timecode':
        return this.getTimecode();
      case 'transport info':
        return this._checkedFields(await this.send('transport info', { quietMs: 200 }));
      case 'slot info':
        return parseSlotInfo(await this.send('slot info', { quietMs: 200 }));
      default:
        throw new Error(`probe command not whitelisted: ${JSON.stringify(command)}`);
    }
  }

  /** Bounded command-ring append (task-16); failures are recorded, never swallowed. */
  _ringPush(entry) {
    this._cmdRing.push(entry);
    if (this._cmdRing.length > CMD_RING_MAX) this._cmdRing.splice(0, this._cmdRing.length - CMD_RING_MAX);
  }

  /**
   * Debug ring read (task-16): the deck's recent commands on both planes —
   * command, plane, latency, ok/error, reply summary or HTTP status.
   * Newest last; `limit` caps (0 = the whole bounded ring).
   */
  commandRing(limit = 0) {
    const out = this._cmdRing.slice();
    return limit > 0 ? out.slice(-limit) : out;
  }

  /**
   * Cache a freshly sampled display TC (the TC monitor's REST read, at its
   * cadence) and push state, so UI TC readouts stay live between deck
   * events. Equality-guarded: a frozen readout (positioned deck) emits once.
   * `display` semantics: chain TC in preview/idle, position-relative when
   * positioned/stopped (findings §14) — the same plane the monitor trusts.
   */
  applyTimecodeSample(tc) {
    if (typeof tc !== 'string' || !tc) return;
    if (this.state.timecode === tc) return;
    this.state.timecode = tc;
    this._emitState();
  }

  /**
   * Connect the Ethernet channel and resync state. Resolves when the deck is
   * ready; on first failure it rejects AND leaves a background reconnect loop
   * running (callers may ignore the rejection — the session keeps retrying).
   */
  async connect() {
    this._closing = false;
    try {
      await this._connectEth();
      this._reconnectAttempt = 0;
      // Default the status BEFORE resync: resync reads the deck's transport
      // status and overwrites this when the deck provides one — a deck that
      // reconnects mid-recording must read RECORD, not be flattened to IDLE.
      // IDLE survives only when the deck gave no status.
      this.state.status = 'IDLE';
      await this.resync();
      const now = Date.now();
      this._diag.connectCount += 1;
      this._diag.attempts += 1;
      if (this._diag.closedAtMs !== null) {
        this._diag.lastReconnectMs = now - this._diag.closedAtMs;
        this._diag.closedAtMs = null;
      }
      this._diag.connectedSinceMs = now;
      this.state.connected = true;
      this._emitState();
      this.startSlotPoller();
      this.emit('ready');
    } catch (e) {
      this._recordError(e, 'connect');
      this._scheduleReconnect();
      throw e;
    }
  }

  /** Record the newest error with its phase; never swallowed, never silent. */
  _recordError(e, phase) {
    this._diag.lastError = {
      message: e?.message ?? String(e),
      ts: new Date().toISOString(),
      phase,
    };
  }

  _connectEth() {
    return new Promise((resolve, reject) => {
      this._diag.attempts += 1;
      const socket = net.connect({ host: this.host, port: this.ethPort });
      socket.setNoDelay(true);
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new Error(`connect/preamble timeout (${this.host}:${this.ethPort})`));
        }
      }, ETH_CONNECT_TIMEOUT_MS);

      const onData = (d) => {
        this._buf = Buffer.concat([this._buf, d]);
        this._lastByteMs = Date.now();
        if (!settled && this._buf.toString('utf8', 0, Math.min(this._buf.length, 4096)).includes('connection info')) {
          settled = true;
          clearTimeout(timer);
          this._socket = socket;
          this._wireSocket(socket);
          // Watchdog off on every connect, then resync happens in connect().
          this.send('watchdog: period: 0')
            .then(() => resolve())
            .catch((err) => { settled = true; reject(err); });
        }
      };
      socket.on('data', onData);
      socket.once('error', (e) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(e);
        }
      });
      socket.once('close', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`socket closed before preamble (${this.host}:${this.ethPort})`));
        }
      });
    });
  }

  _wireSocket(socket) {
    // The data listener is already attached by _connectEth (single appender
    // to this._buf); here we only handle the down path.
    const down = (why) => {
      if (this._closing) return;
      if (this._socket !== socket) return;
      this._socket = null;
      this.state.connected = false;
      this.state.status = 'OFFLINE';
      this._diag.closedAtMs = Date.now();
      this._recordError(why, 'socket');
      this._emitState();
      this.emit('disconnected', why);
      this._scheduleReconnect();
    };
    socket.once('error', (e) => down(e));
    socket.once('close', () => down(new Error('socket closed')));
  }

  _scheduleReconnect() {
    if (this._closing || this._reconnectTimer) return;
    const delay = Math.min(500 * 2 ** this._reconnectAttempt, RECONNECT_MAX_DELAY_MS);
    this._reconnectAttempt += 1;
    this._diag.reconnects.push({ at: new Date().toISOString(), backoffMs: delay });
    if (this._diag.reconnects.length > 20) this._diag.reconnects.splice(0, this._diag.reconnects.length - 20);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this.state.status = 'CONNECTING';
      this._emitState();
      this._buf = Buffer.alloc(0);
      this.connect().catch(() => { /* loop continues via _scheduleReconnect */ });
    }, delay);
    this._reconnectTimer.unref?.();
  }

  /**
   * Send one Ethernet command on the persistent socket and collect the
   * response block (quiet-period delimited, like probes/position-sweep-eth.js).
   * Commands serialize over the socket (one in-flight per deck).
   * @param {string} cmd
   * @param {{quietMs?: number, timeoutMs?: number}} [opts]
   * @returns {Promise<string>} raw response text
   * @throws {Error} when the command expires — silence is a failure, never
   *   a response (an empty reply parses to zero fields and reads as success).
   */
  /**
   * Ring-recorded wrapper (task-16): every Ethernet command lands in the
   * debug ring with latency and a reply summary; callers unchanged.
   */
  send(cmd, opts = {}) {
    const started = Date.now();
    const result = this._send(cmd, opts);
    result.then(
      (text) => this._ringPush({
        plane: 'eth', command: cmd, at: new Date(started).toISOString(),
        ms: Date.now() - started, ok: true, reply: summarizeReply(text),
      }),
      (e) => this._ringPush({
        plane: 'eth', command: cmd, at: new Date(started).toISOString(),
        ms: Date.now() - started, ok: false, error: e?.message ?? String(e),
      })
    );
    return result;
  }

  _send(cmd, { quietMs = ETH_CMD_QUIET_MS, timeoutMs = ETH_CMD_TIMEOUT_MS } = {}) {
    const run = async () => {
      const socket = this._socket;
      if (!socket || socket.destroyed) throw new Error('ethernet socket not connected');
      const mark = this._buf.length;
      socket.write(`${cmd}\n`);
      const start = Date.now();
      let answered = false;
      while (Date.now() - start < timeoutMs) {
        await sleep(20);
        if (this._buf.length > mark && Date.now() - this._lastByteMs >= quietMs) { answered = true; break; }
      }
      const out = this._buf.subarray(mark).toString('utf8');
      this._buf = Buffer.alloc(0);
      if (!answered) {
        throw new Error(`ethernet timeout: no reply to "${cmd}" within ${timeoutMs}ms (deck ${this.name} ${this.host}:${this.ethPort})`);
      }
      return out;
    };
    // Chain even on failure so one bad command never wedges the socket.
    const result = this._sendChain.then(run, run);
    this._sendChain = result.catch(() => {});
    return result;
  }

  /** Re-read all state after (re)connect. Never trust pre-reconnect state. */
  async resync() {
    if (!this._socket) throw new Error('resync requires a connected socket');
    const devRaw = await this.send('device info');
    const dev = parseFields(devRaw);
    if (dev['unique id']) this.state.uniqueId = dev['unique id'];
    if (dev.name) this.state.name = dev.name;
    this.state.deviceInfo = dev;
    const trans = await this.transportInfo(); // retry-hardened (field-less reads are a race, findings §10)
    // `display timecode` is the chain TC in preview/idle. The bare `timecode`
    // field goes stale/position-related on real decks (bench 2026-12-09:
    // frozen at the last recording's TC while the chain ran hours ahead) —
    // prefer display, fall back to timecode.
    this.state.timecode = trans['display timecode'] ?? trans.timecode ?? null;
    const timeline = parseInt(trans.timeline ?? '', 10);
    this.state.timeline = Number.isNaN(timeline) ? null : timeline;
    if (trans.status) this.state.status = trans.status.toUpperCase();
    this.state.referenceLocked = trans['reference locked'] ?? null;
    // TC-input role (M5.5 deck cards): `timecode input` from `configuration`
    // (bench-verified 2026-12-09). A config-read failure is not fatal for
    // state — the role simply shows as unknown.
    try {
      const cfg = await this.getConfiguration();
      this.state.tcInput = cfg['timecode input'] ?? null;
      this.state.fileFormat = cfg['file format'] ?? null;
    } catch {
      this.state.tcInput = null;
      this.state.fileFormat = null;
    }
    // Re-read the input format here: a rate change must invalidate the
    // getFps() cache (recording follows the INPUT rate — a stale cache
    // mis-lands positioning math). A failed read is not fatal: the cached
    // rate survives and fpsEpoch stays put.
    try {
      const fps = fpsFromFormatName(await this.getInputVideoFormat());
      if (fps) this._setFps(fps);
    } catch {
      // REST unreachable is not fatal for Ethernet resync; cache survives.
    }
    // Verify recording state over REST too (Ethernet status may lag).
    try {
      const rec = await this.getRecord();
      this.state.recording = !!rec.recording;
    } catch {
      // REST unreachable is not fatal for Ethernet resync; state stays as read.
    }
    await this.refreshSlots(); // best effort: a silent deck keeps prior slots
    this._emitState();
    return this.snapshot();
  }

  /**
   * Read storage telemetry. PRIMARY: REST /media/workingset + /media/active
   * (field round 11, verified on .151/.227) — enumerates every working-set
   * disk slot including USB/NAS devices, with the active record target.
   * FALLBACK: Ethernet `slot info` (active slot only, SD slots only) when the
   * REST media plane does not answer. Best effort everywhere — a deck that
   * answers neither keeps its previous read and the UI renders it gated.
   */
  async refreshSlots() {
    try {
      const ws = await this.getWorkingSet();
      let activeIndex = null;
      try {
        const active = await this.getActiveMedia();
        activeIndex = Number.isInteger(active?.workingsetIndex) ? active.workingsetIndex : null;
      } catch {
        // 204 (no active disk) or unreachable: the workingset's own
        // activeDisk flags remain the per-entry signal.
      }
      this.state.media = {
        workingset: Array.isArray(ws.workingset) ? ws.workingset : [],
        activeIndex,
        source: 'rest',
      };
      return;
    } catch (e) {
      this.state.media = { workingset: [], activeIndex: null, source: 'unavailable', error: e.message };
    }
    try {
      this.state.slots = parseSlotInfo(await this.send('slot info'));
    } catch {
      // keep previous slots; the UI gates the readout
    }
  }

  /** 5 s slot poller: fill changes slowly; one cheap Ethernet read per tick. */
  startSlotPoller() {
    if (this._slotTimer) return;
    this._slotTimer = setInterval(() => { this.refreshSlots(); }, 5000);
    this._slotTimer.unref?.();
  }

  // ---- REST client (fresh connection + Content-Length + retries) ----

  _restOnce(method, path, body) {
    return new Promise((resolve, reject) => {
      const headers = { 'User-Agent': 'hyperdeck-daemon', Connection: 'close' };
      let payload = null;
      if (body !== undefined) {
        payload = JSON.stringify(body);
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }
      const req = http.request(
        { host: this.host, port: this.restPort, path: REST_BASE + path, method, timeout: REST_TIMEOUT_MS, headers },
        (res) => {
          let data = '';
          res.on('data', (c) => { data += c; });
          res.on('end', () => {
            let json = null;
            try { json = data ? JSON.parse(data) : null; } catch { /* empty body (204) */ }
            resolve({ status: res.statusCode, json });
          });
        }
      );
      req.on('timeout', () => { req.destroy(); reject(new Error(`timeout ${method} ${path}`)); });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  /**
   * Ring-recorded wrapper (task-16): every REST call lands in the debug
   * ring with latency and HTTP status; retry internals unchanged.
   */
  async rest(method, path, body) {
    const started = Date.now();
    try {
      const r = await this._restWithRetries(method, path, body);
      this._ringPush({
        plane: 'rest', command: `${method} ${path}`, at: new Date(started).toISOString(),
        ms: Date.now() - started, ok: true, status: r.status ?? null,
      });
      return r;
    } catch (e) {
      this._ringPush({
        plane: 'rest', command: `${method} ${path}`, at: new Date(started).toISOString(),
        ms: Date.now() - started, ok: false, error: e?.message ?? String(e),
      });
      throw e;
    }
  }

  async _restWithRetries(method, path, body) {
    let lastErr;
    for (let attempt = 0; attempt < REST_RETRIES; attempt++) {
      try {
        return await this._restOnce(method, path, body);
      } catch (e) {
        lastErr = e;
        // Classify by error CODE, not message text: a reset connection surfaces
        // as "socket hang up" with code ECONNRESET — matching only the message
        // would throw through on the most common transient failure.
        const retryable = /timeout|ECONNRESET|EPIPE/.test(`${e.code ?? ''} ${e.message ?? ''}`);
        if (!retryable) throw e;
        await sleep(500 * (attempt + 1));
      }
    }
    throw lastErr;
  }

  async getRecord() {
    const r = await this.rest('GET', '/transports/0/record');
    if (r.status !== 200 || !r.json) throw new Error(`getRecord failed: HTTP ${r.status}`);
    return r.json;
  }

  /**
   * GET /media/workingset → { size, workingset: [entry|null, ...] }. Entry:
   * { activeDisk, clipCount, deviceName, index, remainingRecordTime,
   * remainingSpace, totalSpace, volume } (bytes). Verified live on .151/.227
   * field round 11; entries are null for empty slots.
   */
  async getWorkingSet() {
    const r = await this.rest('GET', '/media/workingset');
    if (r.status !== 200 || !r.json) throw new Error(`getWorkingSet failed: HTTP ${r.status}`);
    return r.json;
  }

  /**
   * GET /media/active → { deviceName, workingsetIndex } — the current record
   * target. 204 means no disk is active; treated as "no target", not failure.
   */
  async getActiveMedia() {
    const r = await this.rest('GET', '/media/active');
    if (r.status === 204) return null;
    if (r.status !== 200 || !r.json) throw new Error(`getActiveMedia failed: HTTP ${r.status}`);
    return r.json;
  }

  async getTimecode() {
    const r = await this.rest('GET', '/transports/0/timecode');
    if (r.status !== 200 || !r.json) throw new Error(`getTimecode failed: HTTP ${r.status}`);
    return r.json;
  }

  /** SDI input format name (e.g. "1920x1080p60"); recording follows the INPUT rate (findings §11). */
  async getInputVideoFormat() {
    const r = await this.rest('GET', '/transports/0/inputVideoFormat');
    if (r.status !== 200 || !r.json) throw new Error(`getInputVideoFormat failed: HTTP ${r.status}`);
    return r.json.inputVideoFormat?.name ?? null;
  }

  /**
   * Deck frame rate from the input format, cached. resync() re-reads the
   * input format and updates the cache when the rate changes; every change
   * of the resolved rate increments `fpsEpoch` so long-running consumers
   * (tc-monitor) can detect a format change without polling. Throws when the
   * rate cannot be determined — positioning math without a known rate is
   * guesswork, and guesswork mis-lands footage.
   */
  async getFps() {
    if (this._fps) return this._fps;
    const name = await this.getInputVideoFormat();
    const fps = fpsFromFormatName(name);
    if (!fps) throw new Error(`cannot determine frame rate from input format "${name}"`);
    this._setFps(fps);
    return this._fps;
  }

  /** Cache a resolved frame rate; increment fpsEpoch when the value changes. */
  _setFps(fps) {
    if (fps === this._fps) return;
    this._fps = fps;
    this.fpsEpoch += 1;
  }

  // ---- M3: positioning & playback primitives ----
  // Ethernet = control plane + frame-exact positioning (findings §1); REST =
  // status/verification (keyframe-quantized positioning — coarse only).

  /**
   * Parsed Ethernet `transport info` fields (timeline, display timecode,
   * status, speed…). The deck's single-threaded server can answer with a
   * field-less block under timing pressure (findings §10: "a reader-side
   * race, not firmware") — re-read up to 3 times before failing.
   */
  async transportInfo() {
    let last = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const fields = this._checkedFields(await this.send('transport info', { quietMs: 200 }));
      // A real transport info always carries status/speed/timeline; an empty
      // or field-less block is the race signature → retry.
      if (Object.keys(fields).length > 0) return fields;
      last = fields;
      await sleep(200);
    }
    throw new Error('transport info returned no fields after 3 reads (deck busy?)');
  }

  /**
   * Ethernet responses carry `error: ...` when a command is rejected.
   * Treat that as a thrown failure — never return it as data (a swallowed
   * rejection once cost a silent playTake failure in testing).
   */
  _checkedFields(text) {
    // An empty reply is a failure, not data: it parses to zero fields and
    // would silently read as success.
    if (!text || !text.trim()) throw new Error('deck returned an empty response block');
    const fields = parseFields(text);
    if (fields.error) throw new Error(`deck rejected command: ${fields.error}`);
    return fields;
  }

  /**
   * Guarded maintenance format (R-55), step 1 of the two-step token
   * protocol: prepare the slot's card and receive the confirm token. A deck
   * that rejects the prepare throws (error: field); a prepare without a
   * token returns null so callers surface it instead of guessing.
   * @param {number} slotId 1-based Ethernet slot id — slot id N is
   *   working-set index N-1 (findings §17); there is no slot 0.
   */
  async formatPrepare(slotId, { filesystem = 'exFAT', volume = 'HYPERDECK' } = {}) {
    if (!Number.isInteger(slotId) || slotId < 1) {
      throw new Error(
        `formatPrepare: slot id must be a positive integer (1-based Ethernet slot id; slot id N is working-set index N-1), got ${JSON.stringify(slotId)}`
      );
    }
    const fields = this._checkedFields(await this.send(`format: slot id: ${slotId} prepare: ${filesystem} name: ${volume}`));
    return fields.token ?? null;
  }

  /** Step 2: spend the prepare token. The disk is gone and the clip list
   *  clears with it; a stale or unknown token throws (deck error field). */
  async formatConfirm(token) {
    if (!token) throw new Error('formatConfirm requires a token');
    this._checkedFields(await this.send(`format: confirm: ${token}`));
    return true;
  }

  /**
   * Frame-exact seek (the only plane that lands off-keyframe). Commands
   * `goto: timeline: n` (one parameter pair — p.15 rule) and verifies the
   * landing by readback: the deck, not the arithmetic, is the source of
   * truth (findings §2 rule 3). The single-threaded server can drop or lag
   * a move under timing pressure (bench 2026-12-08: one goto never applied),
   * so a mismatched landing re-commands the goto, up to 3 attempts.
   * @param {number} timelineFrames
   * @returns {Promise<{commanded: number, landed: number|null, landedTc: string|null, attempts: number, fields: object}>}
   */
  async gotoTimeline(timelineFrames) {
    if (!Number.isFinite(timelineFrames)) throw new Error('gotoTimeline requires a finite frame number');
    const commanded = Math.round(timelineFrames);
    let fields = null;
    let landed = null;
    let attempts = 0;
    for (attempts = 1; attempts <= 3; attempts++) {
      this._checkedFields(await this.send(`goto: timeline: ${commanded}`));
      await sleep(150); // let the move settle before reading (position-sweep discipline)
      fields = await this.transportInfo();
      const read = parseInt(fields.timeline ?? '', 10);
      landed = Number.isNaN(read) ? null : read;
      if (landed === commanded) break;
    }
    return {
      commanded,
      landed,
      landedTc: fields['display timecode'] ?? null,
      attempts,
      fields,
    };
  }

  /**
   * Start playback. Parameters combine in one command (manual p.9:
   * `play: clip id: 3 speed: 200 loop: true single clip: true`).
   * @param {{speedPct?: number, singleClip?: boolean, loop?: boolean, timeline?: number}} [opts]
   *   speedPct: -5000..5000 (% of normal; negative = reverse; 100 = normal).
   */
  async play({ speedPct, singleClip = false, loop = false, timeline } = {}) {
    const params = [];
    if (timeline !== undefined) params.push(`timeline: ${Math.round(timeline)}`);
    if (speedPct !== undefined) {
      if (!Number.isFinite(speedPct) || speedPct < -5000 || speedPct > 5000) {
        throw new Error(`play speedPct out of range (-5000..5000): ${speedPct}`);
      }
      params.push(`speed: ${Math.round(speedPct)}`);
    }
    if (loop) params.push('loop: true');
    if (singleClip) params.push('single clip: true');
    const cmd = params.length > 0 ? `play: ${params.join(' ')}` : 'play';
    return this._checkedFields(await this.send(cmd));
  }

  /** Ethernet stop (stops playback or recording). */
  async ethStop() {
    return this._checkedFields(await this.send('stop'));
  }

  /**
   * Switch the deck to preview mode (`preview: enable: true`; manual §13:
   * playback stops when entering preview). Bench 2026-12-08 (E-5 data): in
   * preview the REST/Ethernet `display` TC is the live chain TC and advances;
   * in a positioned/stopped output state it reads the position's content TC
   * and is FROZEN — so the TC gate can only prove lockstep in preview.
   * The playback position itself is preserved.
   */
  async previewEnable(on = true) {
    return this._checkedFields(await this.send(`preview: enable: ${on ? 'true' : 'false'}`));
  }

  /** Set a bounded play range on the timeline (D-2: one take per PLAY). */
  async playrangeSetTimeline(inFrames, outFrames) {
    if (!Number.isFinite(inFrames) || !Number.isFinite(outFrames) || outFrames <= inFrames) {
      throw new Error(`playrangeSetTimeline requires in < out (got ${inFrames}, ${outFrames})`);
    }
    return this._checkedFields(await this.send(`playrange set: timeline in: ${Math.round(inFrames)} timeline out: ${Math.round(outFrames)}`));
  }

  /** Set the play range to one clip by 1-based clip id. */
  async playrangeSetClip(clipId) {
    if (!Number.isInteger(clipId) || clipId < 1) throw new Error(`playrangeSetClip requires a positive clip id: ${clipId}`);
    return this._checkedFields(await this.send(`playrange set: clip id: ${clipId}`));
  }

  /** Clear the play range (must run after every bounded play — D-2/R-47). */
  async playrangeClear() {
    return this._checkedFields(await this.send('playrange clear'));
  }

  /** Query the playrange (`playrange info:` response, code 219 observed live). */
  async playrangeGet() {
    return this._checkedFields(await this.send('playrange'));
  }

  /**
   * Jog by absolute or relative timecode (`jog: timecode: {tc}` / `±{tc}`).
   * Forward direction frame-exact (verified); reverse-jog frame-exactness is
   * a pending bench check (plan §2 / R-17) — callers must read back.
   */
  async jogTimecode(tc) {
    return this._checkedFields(await this.send(`jog: timecode: ${tc}`));
  }

  // ---- REST: playback status & coarse positioning ----

  /** GET /transports/0/playback → {type, loop, singleClip, speed (1.0 = normal), position (frames)}. */
  async getPlayback() {
    const r = await this.rest('GET', '/transports/0/playback');
    if (r.status !== 200 || !r.json) throw new Error(`getPlayback failed: HTTP ${r.status}`);
    return r.json;
  }

  /** PUT /transports/0/playback — frame-position seek / speed / flags (keyframe-quantized). */
  async setPlayback(fields) {
    const r = await this.rest('PUT', '/transports/0/playback', fields);
    if (r.status !== 204 && r.status !== 200) throw new Error(`setPlayback failed: HTTP ${r.status}`);
    return r.json;
  }

  /** POST /transports/0/play — start playback. */
  async startPlay() {
    const r = await this.rest('POST', '/transports/0/play');
    if (r.status !== 204 && r.status !== 200) throw new Error(`startPlay failed: HTTP ${r.status}`);
  }

  /** GET /transports/0/play — bare boolean: true when Output mode with non-zero speed. */
  async isPlaying() {
    const r = await this.rest('GET', '/transports/0/play');
    if (r.status !== 200) throw new Error(`isPlaying failed: HTTP ${r.status}`);
    return r.json === true;
  }

  /** GET /timelines/0/playRange → {timelineIn, timelineOut} | null. */
  async getPlayRange() {
    const r = await this.rest('GET', '/timelines/0/playRange');
    if (r.status !== 200 || !r.json) throw new Error(`getPlayRange failed: HTTP ${r.status}`);
    return r.json.playRange ?? null;
  }

  /** PUT /timelines/0/playRange — set bounds or null to clear (whole timeline). */
  async setPlayRange(range) {
    const r = await this.rest('PUT', '/timelines/0/playRange', { playRange: range ?? null });
    if (r.status !== 204 && r.status !== 200) throw new Error(`setPlayRange failed: HTTP ${r.status}`);
  }

  /**
   * GET /timelines/0 → the playback timeline: clips[] with clipUniqueId,
   * frameCount, timelineIn, inTimecode, durationTimecode. Source of truth
   * for take bounds and (M4) the clip selector.
   */
  async getTimeline() {
    const r = await this.rest('GET', '/timelines/0');
    if (r.status !== 200 || !r.json || !Array.isArray(r.json.clips)) {
      throw new Error(`getTimeline failed: HTTP ${r.status}`);
    }
    return r.json.clips;
  }

  async getClips() {
    const r = await this.rest('GET', '/clips');
    if (r.status !== 200 || !r.json || !Array.isArray(r.json.clips)) {
      throw new Error(`getClips failed: HTTP ${r.status}`);
    }
    return r.json.clips;
  }

  /**
   * Start recording with an explicit clip name (D-9: never auto-numbering),
   * then VERIFY roll by polling the readback state — the ack proves nothing
   * (record ack ≠ rolling, up to 5.1 s).
   * @param {string} clipName without extension (deck appends .mp4)
   * @returns {Promise<{rolled: boolean, ms: number|null}>}
   */
  async record(clipName) {
    const t0 = Date.now();
    const ack = await this.rest('POST', '/transports/0/record', { recording: true, clipName });
    if (ack.status !== 204 && ack.status !== 200) {
      throw new Error(`record ack failed: HTTP ${ack.status}`);
    }
    const deadline = t0 + VERIFY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        const rec = await this.getRecord();
        if (rec.recording === true) {
          this.state.recording = true;
          this._emitState();
          return { rolled: true, ms: Date.now() - t0 };
        }
      } catch { /* keep polling; deck may be busy */ }
      await sleep(VERIFY_POLL_MS);
    }
    return { rolled: false, ms: null };
  }

  /**
   * Stop playback and verify it (readback, not ack). REST stop halts both
   * playback and recording on real decks; this path verifies the play side.
   * @returns {Promise<{stopped: boolean}>}
   */
  async stopPlayback() {
    const ack = await this.rest('POST', '/transports/0/stop');
    if (ack.status !== 204 && ack.status !== 200) {
      throw new Error(`stopPlayback ack failed: HTTP ${ack.status}`);
    }
    const deadline = Date.now() + VERIFY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        if (!(await this.isPlaying())) return { stopped: true };
      } catch { /* keep polling */ }
      await sleep(VERIFY_POLL_MS);
    }
    return { stopped: false };
  }

  /**
   * Stop recording and verify it actually stopped (R-42: never leave a deck
   * recording). M1 reports the outcome; escalation/alarm is M6 (T6.2).
   * @returns {Promise<{stopped: boolean}>}
   */
  async stop() {
    const ack = await this.rest('POST', '/transports/0/stop');
    if (ack.status !== 204 && ack.status !== 200) {
      throw new Error(`stop ack failed: HTTP ${ack.status}`);
    }
    const deadline = Date.now() + VERIFY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        const rec = await this.getRecord();
        if (rec.recording === false) {
          this.state.recording = false;
          this._emitState();
          return { stopped: true };
        }
      } catch { /* keep polling */ }
      await sleep(VERIFY_POLL_MS);
    }
    return { stopped: false };
  }

  /**
   * Session diagnostics (task-9): connect history, the last error with its
   * phase, scheduled reconnects with backoff, and the current socket's
   * uptime — the record a flapping network leaves behind.
   */
  diagnostics() {
    const now = Date.now();
    const d = this._diag;
    return {
      uniqueId: this.state.uniqueId ?? this.uniqueId,
      status: this.state.status,
      connected: this.state.connected,
      connectCount: d.connectCount,
      attempts: d.attempts,
      connectedSince: d.connectedSinceMs !== null ? new Date(d.connectedSinceMs).toISOString() : null,
      uptimeSec: d.connectedSinceMs !== null && this.state.connected
        ? Math.round((now - d.connectedSinceMs) / 100) / 10
        : null,
      downSince: d.closedAtMs !== null ? new Date(d.closedAtMs).toISOString() : null,
      lastReconnectSec: d.lastReconnectMs !== null ? d.lastReconnectMs / 1000 : null,
      lastError: d.lastError,
      reconnects: d.reconnects.slice(),
      mediaPlane: this.state.media?.source ?? null,
    };
  }

  /** Close this session permanently (no reconnect). */
  async close() {
    this._closing = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._slotTimer) {
      clearInterval(this._slotTimer);
      this._slotTimer = null;
    }
    const socket = this._socket;
    this._socket = null;
    if (socket && !socket.destroyed) socket.destroy();
    this.state.connected = false;
    this.state.status = 'OFFLINE';
    this._emitState();
  }
}
