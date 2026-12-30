// Fake HyperDeck fleet server — simulates N decks without hardware (R-50).
//
// Simulates, per deck:
//   - Ethernet control protocol on a TCP port (real decks: 9993): on connect the
//     deck sends a preamble containing "connection info"; commands are plain
//     lines terminated by \n; responses are `key: value` text blocks. Supports:
//     `device info`, `transport info`, `watchdog: period: N`, `goto: timeline: N`.
//     The exact real-deck response wording is bench-pending; this fake mirrors
//     the observed discipline from probes/ (line commands, key:value blocks).
//   - REST API on an HTTP port (real decks: 80, base /control/api/v1):
//     GET/POST /transports/0/record, POST /transports/0/stop,
//     GET /transports/0/timecode, GET /transports/0/inputVideoFormat,
//     GET /transports/0/record, GET /clips, GET /system/product,
//     GET /media/workingset, GET /media/active, GET /media/external.
//   - WebSocket at /websocket on the REST port: pushes {type:'deck-state', deck}
//     on connect and on every recording-state change.
//
// Timecode advances at 60 fps from a fleet-shared epoch, so all simulated decks
// are in lockstep by construction (the TC-chain property the gates assume).
//
// Importable: startFakeFleet({ decks, host }) — tests boot it in-process.
// CLI: node tools/fake-deck-server.js [--decks 4] [--host 127.0.0.1]
//      [--eth-port 9993] [--rest-port 9893]   (port 0 = OS-assigned)
import net from 'node:net';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { attachWebSocketServer } from '../src/shared/ws-server.js';
import { formatFrames, tcToFrames } from '../src/shared/tc.js';
import { mac4FromUniqueId } from '../src/shared/naming.js';

const FPS = 60;
const VIDEO_FORMAT = '1920x1080p60';
const REST_BASE = '/control/api/v1';
const PREAMBLE = 'connection info: fake hyperdeck (hyperdeck-fleet-controller test server)\n';

// Canonical TC formatter lives in src/shared/tc.js; re-exported for tests/tools.
export { formatFrames };

/** Deterministic MAC-format unique id for deck `index` (stable across restarts). */
export function fakeUniqueId(index) {
  return ['02', '00', '00', '10', '00', index.toString(16).padStart(2, '0').toUpperCase()].join(':');
}

class FakeDeck {
  constructor(index, epochMs) {
    this.index = index;
    this.epochMs = epochMs;
    this.uniqueId = fakeUniqueId(index);
    this.name = `FAKE-${index}`;
    this.recording = false;
    // Fault injection (task-18): rehearse policy (b) and gate paths without
    // hardware. slowMs delays every REST response; refuseRecord answers the
    // record POST with 400; unconfirmedRecord acks without rolling (the
    // confirmation poll then sees nothing — the timeout signature);
    // refuseStop answers the stop POST with 500 (the R-42 stop-failure path);
    // lowSpaceSec overrides the reported remaining record time (the R-48
    // record-start guard reads the same field the storage watch alerts on).
    this.faults = { slowMs: 0, refuseRecord: false, unconfirmedRecord: false, refuseStop: false, lowSpaceSec: null };
    // Input video format name (REST /transports/0/inputVideoFormat and clip
    // records). Per-deck so tests can change the rate and exercise the
    // session's fps cache/epoch (recording follows the INPUT rate).
    this.videoFormat = VIDEO_FORMAT;
    this._formatTokens = new Set(); // two-step format protocol (R-55)
    this._formatSeq = 0;
    this.clipName = null;
    this.recordStartMs = null;
    this.recordStartFrames = 0;
    this.clips = [];
    this.clipSeq = 0;
    this.ethConnections = [];
    this.receivedCommands = []; // per most recent ethernet connection
    this.wsClients = new Set();
    this.ethServer = null;
    this.restServer = null;
    this.ethPort = null;
    this.restPort = null;
    this._frozenFrames = null; // fault injection: frozen TC (findings §11/§12)
    this._tcOffsetFrames = 0;  // fault injection: diverged-chain TC offset
    // TWO coordinates, like the real chain (findings §1/§5):
    //  1. wall/chain TC clock — nowFrames(): epoch-based, always advancing
    //     (free TC). Feeds REST timecode display, clip startTimecode, and the
    //     tc-monitor lockstep. Bench evidence: clip startTc is wall TC
    //     (e.g. 14:14:22:06), not a 0-based position.
    //  2. timeline position — this._pos: 0-based content frames. Static when
    //     idle; `goto`/playback-set move it; playback advances it at speed;
    //     bounds auto-stop leave it at the bound. Ethernet `timeline` field
    //     and REST playback `position` both report it.
    // Clips append at the timeline end (timeline auto-rebuild, findings §11)
    // with their timelineIn stored at record start.
    this._pos = 0;
    this._recordTimelineIn = 0;
    this.playing = false;
    this.speedPct = 100; // Ethernet %-of-normal (REST speed = /100)
    this.singleClip = false;
    this.loop = false;
    this.playRange = null; // {timelineIn, timelineOut} frames | null
    this._playAnchor = null; // {pos, atMs} while playing
    this._singleClipEnd = Infinity;
  }

  /** Current timeline position in frames (auto-stops at bounds when playing). */
  position() {
    if (this.playing && this._playAnchor) {
      const rate = FPS * (this.speedPct / 100);
      const raw = this._playAnchor.pos + ((Date.now() - this._playAnchor.atMs) / 1000) * rate;
      const out = this.effectiveOut();
      if (Number.isFinite(out) && raw >= out) {
        this._pos = out;
        this.playing = false;
        this._playAnchor = null;
        this.broadcastState();
        return out;
      }
      return raw;
    }
    return this._pos;
  }

  /** Hard bound for playback: min of playrange out, single-clip end, timeline end. */
  effectiveOut() {
    const bounds = [];
    if (this.playRange && Number.isFinite(this.playRange.timelineOut)) bounds.push(this.playRange.timelineOut);
    if (this.singleClip && Number.isFinite(this._singleClipEnd)) bounds.push(this._singleClipEnd);
    const end = this.timelineEndFrames();
    if (end > 0) bounds.push(end);
    return bounds.length ? Math.min(...bounds) : Infinity;
  }

  /** Timeline end = last clip's end (clips append end-to-end). */
  timelineEndFrames() {
    return this.clips.reduce((acc, c) => Math.max(acc, (c.timelineIn || 0) + (c.frameCount || 0)), 0);
  }

  /** Timeline view of recorded clips, each at its stored timelineIn. */
  timelineClips() {
    return this.clips.map((c, i) => ({
      clipUniqueId: i + 1,
      frameCount: c.frameCount,
      timelineIn: c.timelineIn || 0,
      inTimecode: c.startTimecode,
      durationTimecode: c.durationTimecode,
      videoFormat: c.videoFormat,
    }));
  }

  clipEndAt(frames) {
    const clip = this.timelineClips().find((c) => frames >= c.timelineIn && frames < c.timelineIn + c.frameCount);
    return clip ? clip.timelineIn + clip.frameCount : Infinity;
  }

  startPlayback({ speedPct, singleClip, loop, timeline } = {}) {
    if (timeline !== undefined) {
      if (this.playing) this._playAnchor = { pos: timeline, atMs: Date.now() };
      else this._pos = timeline;
    }
    if (speedPct !== undefined) this.speedPct = speedPct;
    this.singleClip = singleClip ?? false;
    this.loop = loop ?? false;
    const pos = this.position();
    this._singleClipEnd = this.singleClip ? this.clipEndAt(Math.floor(pos)) : Infinity;
    this._playAnchor = { pos, atMs: Date.now() };
    this.playing = true;
    this.broadcastState();
  }

  stopPlayback() {
    if (!this.playing) return;
    this._pos = this.position();
    this.playing = false;
    this._playAnchor = null;
    this.broadcastState();
  }

  /** Wall/chain TC clock in frames — always advancing unless frozen. */
  nowFrames() {
    if (this._frozenFrames !== null) return this._frozenFrames;
    return Math.floor(((Date.now() - this.epochMs) / 1000) * FPS) + this._tcOffsetFrames;
  }

  /** Fault injection: freeze the TC (non-advancing = the silent-desync signature). */
  freezeTimecode() {
    this._frozenFrames = this.nowFrames();
  }

  /** Fault injection: release a frozen TC. */
  unfreezeTimecode() {
    this._frozenFrames = null;
  }

  /**
   * Fault injection: shift the wall/chain TC clock by `frames` (a diverged
   * chain — advancing but offset: the spread-failure signature). Position
   * and clips are untouched; only the TC readouts move.
   */
  offsetTimecode(frames) {
    this._tcOffsetFrames += frames;
  }

  /** Fault injection: take the REST side down (unreadable deck). Ethernet stays up. */
  async dropRest() {
    const server = this.restServer;
    this.restServer = null;
    if (server) await closeServer(server);
  }

  /** Fault injection (task-18): merge a fault patch at runtime. */
  setFaults(patch) {
    Object.assign(this.faults, patch ?? {});
    return { ...this.faults };
  }

  /** Fault injection: the configured REST response delay, if any. */
  async _faultDelay() {
    const ms = this.faults?.slowMs ?? 0;
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  }

  timecode() {
    return formatFrames(this.nowFrames(), FPS);
  }

  snapshot() {
    return {
      uniqueId: this.uniqueId,
      name: this.name,
      index: this.index,
      ethPort: this.ethPort,
      restPort: this.restPort,
      status: this.playing ? 'play' : this.recording ? 'recording' : 'stopped',
      recording: this.recording,
      clipName: this.clipName,
      playing: this.playing,
      speedPct: this.speedPct,
      position: Math.round(this.position()),
      playRange: this.playRange,
      timecode: this.timecode(),
      timeline: Math.round(this.position()),
    };
  }

  startRecording(clipName) {
    if (this.recording) throw new Error('already recording');
    this.recording = true;
    this.clipName = clipName || null;
    this.recordStartMs = Date.now();
    this.recordStartFrames = this.nowFrames(); // wall/chain TC at roll
    this._recordTimelineIn = this.timelineEndFrames(); // clip appends at timeline end
    this.broadcastState();
  }

  stopRecording() {
    if (!this.recording) return;
    const frames = Math.max(1, this.nowFrames() - this.recordStartFrames);
    this.clipSeq += 1;
    // Real decks append `_{mac4}` to every clip name on disk (bench
    // 2026-12-29: `review-solo-test` files as `review-solo-test_CC1B.mp4`).
    // The fake must reproduce that naming or tests pass against a contract
    // the hardware never provides.
    const mac4 = mac4FromUniqueId(this.uniqueId);
    const base = this.clipName ? (mac4 ? `${this.clipName}_${mac4}` : this.clipName) : null;
    this.clips.push({
      filePath: base ? `${base}.mp4` : `B${String(this.clipSeq).padStart(4, '0')}Clip.mp4`,
      clipUniqueId: this.clipSeq, // monotonic per deck, as on real hardware
      startTimecode: formatFrames(this.recordStartFrames, FPS),
      durationTimecode: formatFrames(frames, FPS),
      frameCount: frames,
      timelineIn: this._recordTimelineIn,
      videoFormat: { name: this.videoFormat },
    });
    this.recording = false;
    this.clipName = null;
    this.recordStartMs = null;
    this.broadcastState();
  }

  broadcastState() {
    const msg = JSON.stringify({ type: 'deck-state', deck: this.snapshot() });
    for (const client of this.wsClients) client.send(msg);
  }

  /** Force-close all ethernet connections (reconnect/resync testing). */
  dropEthernet() {
    for (const conn of this.ethConnections) conn.destroy();
    this.ethConnections = [];
  }

  handleEthCommand(conn, cmd) {
    this.receivedCommands.push(cmd);
    if (cmd.startsWith('watchdog')) {
      return 'watchdog: ok\n';
    }
    if (cmd === 'device info') {
      return [
        'device info',
        `name: ${this.name}`,
        `unique id: ${this.uniqueId}`,
        'model: HyperDeck Studio HD Mini',
        'firmware: 9.0.2',
        '',
      ].join('\n');
    }
    if (cmd === 'configuration') {
      // Bench-verified 2026-12-09 on fw 9.0.2 (.153): `configuration` returns
      // TC input/output, timecode preference/preset, video input, file format.
      // Fake mirrors the real field names; `timecode input` is external because
      // the fake simulates a TC chain.
      return [
        'configuration',
        'timecode input: external',
        'timecode output: clip',
        'timecode preference: default',
        'timecode preset: 00:00:00:00',
        'video input: SDI',
        'file format: H.264Medium',
        '',
      ].join('\n');
    }
    if (cmd === 'slot info') {
      // Bench-verified 2026-12-09 (field round 9, all four decks): `slot info`
      // enumerates mounted slots with remaining/total bytes. The real reply
      // carries a `500 connection info` preamble and a `202 slot info` header;
      // the fake mirrors both so parsers see field-faithful text.
      return [
        '500 connection info:',
        'protocol version: 1.19',
        'model: HyperDeck Studio HD Mini',
        '',
        '202 slot info:',
        'slot id: 1',
        'slot name: sd1',
        'device: sd1',
        'status: mounted',
        'volume name: UNTITLED',
        'recording time: 18646',
        'video format: 1080p60',
        'blocked: false',
        'remaining size: 110553858048',
        'total size: 128031129600',
        '',
      ].join('\n');
    }
    if (cmd === 'transport info') {
      const pos = Math.round(this.position());
      return [
        'transport info',
        `status: ${this.playing ? 'play' : this.recording ? 'record' : 'preview'}`,
        `speed: ${this.speedPct}`,
        // Fidelity notes: on real decks Ethernet `timecode` is clip-relative
        // (position − clip_start − 1) and `display timecode` is the chain TC;
        // the fake keeps `timecode` as the chain TC too. `timeline` is the
        // 0-based position (the goto/playrange coordinate space).
        `timecode: ${this.timecode()}`,
        `display timecode: ${this.timecode()}`,
        `timeline: ${pos}`,
        '',
      ].join('\n');
    }
    const goto = /^goto:\s*timeline:\s*(-?\d+)$/.exec(cmd);
    if (goto) {
      const target = parseInt(goto[1], 10);
      if (this.playing) this._playAnchor = { pos: target, atMs: Date.now() };
      else this._pos = target;
      return `goto: timeline: ${target}\n`;
    }
    // playrange commands (checked before `play` because 'playrange' starts with 'play')
    if (cmd === 'playrange') {
      return this.playRange
        ? `playrange info: in: ${this.playRange.timelineIn} out: ${this.playRange.timelineOut}\n`
        : 'playrange info: none\n';
    }
    const prTimeline = /^playrange set:\s*timeline in:\s*(-?\d+)\s*timeline out:\s*(-?\d+)$/.exec(cmd);
    if (prTimeline) {
      this.playRange = { timelineIn: parseInt(prTimeline[1], 10), timelineOut: parseInt(prTimeline[2], 10) };
      return `playrange set: ${this.playRange.timelineIn} ${this.playRange.timelineOut}\n`;
    }
    const prClip = /^playrange set:\s*clip id:\s*(\d+)$/.exec(cmd);
    if (prClip) {
      const clip = this.timelineClips()[parseInt(prClip[1], 10) - 1];
      if (!clip) return 'error: no such clip id\n';
      this.playRange = { timelineIn: clip.timelineIn, timelineOut: clip.timelineIn + clip.frameCount };
      return `playrange set: clip ${prClip[1]}\n`;
    }
    if (cmd === 'playrange clear') {
      this.playRange = null;
      return 'playrange clear\n';
    }
    // Guarded maintenance format (R-55): two-step token protocol — prepare
    // returns a token, confirm spends it; confirming clears the clip list
    // because the disk is gone. Errors follow the deck's `error:` field.
    if (cmd.startsWith('format')) {
      if (cmd.includes('confirm:')) {
        const m = /confirm:\s*([^\s]+)/.exec(cmd);
        const token = m ? m[1] : null;
        if (!token || !this._formatTokens.has(token)) return 'format confirm:\nerror: invalid token (161)\n';
        this._formatTokens.delete(token);
        this.clips = [];
        return 'format confirm:\nstatus: ok\n';
      }
      if (!/prepare:/.test(cmd)) return 'format prepare:\nerror: missing prepare (162)\n';
      // Slot id is mandatory and 1-based (slot id N is working-set index
      // N-1): a missing, non-numeric, or non-positive id is a protocol
      // error the fake must reject like the deck does, not paper over.
      const slotM = /slot id:\s*(\S+)/.exec(cmd);
      const slot = slotM ? Number(slotM[1]) : NaN;
      if (!slotM || !Number.isInteger(slot) || slot < 1) {
        return `format prepare:\nerror: ${slotM ? `invalid slot id: ${slotM[1]}` : 'missing slot id'}\n`;
      }
      const token = `fmt-${++this._formatSeq}`;
      this._formatTokens.add(token);
      return `format prepare:\ntoken: ${token}\n`;
    }
    // play (with combinable parameters, manual p.9)
    if (cmd === 'play' || cmd.startsWith('play:')) {
      const speedM = /speed:\s*(-?\d+)/.exec(cmd);
      const singleM = /single clip:\s*(true|false)/.exec(cmd);
      const loopM = /loop:\s*(true|false)/.exec(cmd);
      const tlM = /timeline:\s*(-?\d+)/.exec(cmd); // playrange handled above; safe here
      const timeline = tlM ? parseInt(tlM[1], 10) : undefined;
      this.startPlayback({
        speedPct: speedM ? parseInt(speedM[1], 10) : undefined,
        singleClip: singleM ? singleM[1] === 'true' : undefined,
        loop: loopM ? loopM[1] === 'true' : undefined,
        timeline,
      });
      return `play ok: speed ${this.speedPct} single ${this.singleClip}\n`;
    }
    if (cmd === 'stop') {
      this.stopPlayback();
      if (this.recording) this.stopRecording();
      return 'stop ok\n';
    }
    // preview mode: the fake is idle-preview by default; accept + ack (the
    // real deck's display-TC behavior difference is E-5 data, not simulated).
    const preview = /^preview:\s*enable:\s*(true|false)$/.exec(cmd);
    if (preview) {
      return '200 ok\n';
    }
    // Relative jog only: `jog: timecode: ±TC`. Absolute jog is bench-pending
    // (E-register) and not simulated.
    const jog = /^jog:\s*timecode:\s*([+-])([\d:]+)$/.exec(cmd);
    if (jog) {
      const deltaFrames = tcToFrames(jog[2], FPS);
      if (deltaFrames === null) return 'error: bad jog timecode\n';
      const signed = jog[1] === '-' ? -deltaFrames : deltaFrames;
      const target = Math.round(this.position()) + signed;
      if (this.playing) this._playAnchor = { pos: target, atMs: Date.now() };
      else this._pos = target;
      return `jog ok: ${target}\n`;
    }
    return `error: unknown command: ${cmd}\n`;
  }

  listenEthernet(host, port) {
    return new Promise((resolve, reject) => {
      const server = net.createServer((conn) => {
        this.ethConnections.push(conn);
        conn.on('close', () => {
          const i = this.ethConnections.indexOf(conn);
          if (i >= 0) this.ethConnections.splice(i, 1);
        });
        conn.setNoDelay(true);
        conn.write(PREAMBLE);
        let buf = '';
        conn.on('data', (d) => {
          buf += d.toString('utf8');
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const cmd = buf.slice(0, idx).replace(/\r$/, '').trim();
            buf = buf.slice(idx + 1);
            if (!cmd) continue;
            try {
              conn.write(this.handleEthCommand(conn, cmd));
            } catch (e) {
              conn.write(`error: ${e.message}\n`);
            }
          }
        });
        conn.on('error', () => conn.destroy());
      });
      server.on('error', reject);
      server.listen({ host, port }, () => {
        this.ethServer = server;
        this.ethPort = server.address().port;
        resolve();
      });
    });
  }

  async handleRest(req, res) {
    await this._faultDelay();
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const sendJson = (status, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
    };
    const send204 = () => {
      res.writeHead(204);
      res.end();
    };
    if (p === `${REST_BASE}/system/product`) return sendJson(200, { product: 'fake-hyperdeck' });
    if (p === `${REST_BASE}/transports/0/timecode`) {
      // display = chain TC (front panel); timeline = the landed position's
      // content TC (findings §1: REST timecode reflects where you actually are).
      return sendJson(200, { display: this.timecode(), timeline: formatFrames(Math.round(this.position()), FPS) });
    }
    if (p === `${REST_BASE}/transports/0/inputVideoFormat`) {
      return sendJson(200, { inputVideoFormat: { name: this.videoFormat } });
    }
    if (p === `${REST_BASE}/transports/0/record` && req.method === 'GET') {
      // Real fw 9.0.2 answers {recording} only — no clip name (findings §20).
      // The fake must not fabricate a field the real deck lacks, or adoption
      // tests pass against a contract the hardware never provides.
      return sendJson(200, { recording: this.recording });
    }
    if (p === `${REST_BASE}/transports/0/record` && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let parsed = null;
        try { parsed = body ? JSON.parse(body) : null; } catch { /* fall through to 400 */ }
        if (!parsed || typeof parsed.recording !== 'boolean') {
          return sendJson(400, { error: 'expected JSON body {recording: boolean}' });
        }
        if (parsed.recording) {
          if (this.recording) return sendJson(409, { error: 'already recording' });
          if (this.faults.refuseRecord) return sendJson(400, { error: 'record refused (fault injection)' });
          if (this.faults.unconfirmedRecord) {
            // Ack without rolling: the roll-confirmation poll never sees
            // recording:true — the timeout signature, not a refusal.
            return send204();
          }
          this.startRecording(typeof parsed.clipName === 'string' ? parsed.clipName : null);
        } else {
          this.stopRecording();
        }
        send204();
      });
      return undefined;
    }
    if (p === `${REST_BASE}/transports/0/stop` && req.method === 'POST') {
      if (this.faults.refuseStop) return sendJson(500, { error: 'stop refused (fault injection)' });
      this.stopPlayback();
      this.stopRecording();
      return send204();
    }
    if (p === `${REST_BASE}/clips`) {
      return sendJson(200, { clips: this.clips });
    }
    // ---- Storage media plane (field round 11; shapes bench-verified on
    // .151/.227 2026-12-09). One mounted sd1 with bench-verbatim sizes; no
    // external devices (the fake has no USB/NAS).
    if (p === `${REST_BASE}/media/workingset`) {
      return sendJson(200, {
        size: 1,
        workingset: [{
          activeDisk: true,
          clipCount: this.clips.length,
          deviceName: 'sd1',
          index: 0,
          remainingRecordTime: this.faults.lowSpaceSec == null ? 18646 : this.faults.lowSpaceSec,
          remainingSpace: 110553858048,
          totalSpace: 128031129600,
          volume: 'UNTITLED',
        }],
      });
    }
    if (p === `${REST_BASE}/media/active`) {
      return sendJson(200, { deviceName: 'sd1', workingsetIndex: 0 });
    }
    if (p === `${REST_BASE}/media/external`) {
      return sendJson(200, { devices: [] });
    }
    // ---- M3: playback / timeline routes ----
    if (p === `${REST_BASE}/transports/0/playback`) {
      if (req.method === 'GET') {
        return sendJson(200, {
          type: 'Play',
          loop: this.loop,
          singleClip: this.singleClip,
          speed: this.speedPct / 100,
          position: Math.round(this.position()),
        });
      }
      if (req.method === 'PUT') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          let parsed = null;
          try { parsed = body ? JSON.parse(body) : null; } catch { /* 400 below */ }
          if (!parsed || typeof parsed !== 'object') return sendJson(400, { error: 'expected JSON object' });
          if (parsed.position !== undefined) {
            const pos = Math.round(parsed.position);
            if (this.playing) this._playAnchor = { pos, atMs: Date.now() };
            else this._pos = pos;
          }
          if (parsed.speed !== undefined) this.speedPct = Math.round(parsed.speed * 100);
          if (parsed.singleClip !== undefined) this.singleClip = !!parsed.singleClip;
          if (parsed.loop !== undefined) this.loop = !!parsed.loop;
          send204();
        });
        return undefined;
      }
    }
    if (p === `${REST_BASE}/transports/0/play`) {
      if (req.method === 'GET') return sendJson(200, this.playing); // bare boolean, per manual
      if (req.method === 'POST') {
        this.startPlayback({});
        return send204();
      }
    }
    if (p === `${REST_BASE}/timelines/0`) {
      if (req.method === 'GET') return sendJson(200, { clips: this.timelineClips() });
    }
    if (p === `${REST_BASE}/timelines/0/playRange`) {
      if (req.method === 'GET') return sendJson(200, { playRange: this.playRange });
      if (req.method === 'PUT') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          let parsed = null;
          try { parsed = body ? JSON.parse(body) : null; } catch { /* 400 below */ }
          if (!parsed || typeof parsed !== 'object' || !('playRange' in parsed)) {
            return sendJson(400, { error: 'expected {playRange: {...}|null}' });
          }
          this.playRange = parsed.playRange;
          send204();
        });
        return undefined;
      }
    }
    if (p === `${REST_BASE}/timelines/0/playRange/clear` && req.method === 'POST') {
      this.playRange = null;
      return send204();
    }
    return sendJson(404, { error: `no route: ${req.method} ${p}` });
  }

  listenRest(host, port) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handleRest(req, res).catch((e) => {
          if (!res.headersSent) res.writeHead(500);
          res.end(`internal error: ${e.message}`);
        });
      });
      server.on('error', reject);
      attachWebSocketServer(server, '/websocket', {
        onConnection: (conn) => {
          this.wsClients.add(conn);
          conn.send({ type: 'deck-state', deck: this.snapshot() });
          conn.on('close', () => this.wsClients.delete(conn));
          conn.on('message', () => { /* read-only push channel; client messages ignored */ });
        },
      });
      server.listen({ host, port }, () => {
        this.restServer = server;
        this.restPort = server.address().port;
        resolve();
      });
    });
  }

  async stop() {
    this.dropEthernet();
    for (const client of this.wsClients) client.close();
    this.wsClients.clear();
    await closeServer(this.ethServer);
    await closeServer(this.restServer);
  }
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
    // Force-close keep-alive/upgrade sockets so close() settles.
    server.closeAllConnections?.();
  });
}

/**
 * Start a fake fleet.
 * @param {{decks?: number, host?: string, ethPort?: number, restPort?: number}} [opts]
 *   ethPort/restPort are base ports; deck i uses base+i. Base 0 = every deck
 *   gets an OS-assigned port (test mode). startIndex offsets the deck indices
 *   (and thus unique ids) — used to boot a deck that is NOT in another
 *   fleet's roster (T5.4 add/remove tests).
 * @returns {Promise<{decks: FakeDeck[], stop: () => Promise<void>}>}
 */
export async function startFakeFleet({ decks = 4, host = '127.0.0.1', ethPort = 0, restPort = 0, startIndex = 0, faults = null } = {}) {
  if (!Number.isInteger(decks) || decks < 1) throw new Error('decks must be a positive integer');
  const epochMs = Date.now();
  const list = [];
  for (let i = 0; i < decks; i++) list.push(new FakeDeck(startIndex + i, epochMs));
  if (faults) for (const d of list) d.setFaults(faults);
  const portFor = (base, i) => (base === 0 ? 0 : base + i);
  await Promise.all(list.map((d, i) => d.listenEthernet(host, portFor(ethPort, i))));
  await Promise.all(list.map((d, i) => d.listenRest(host, portFor(restPort, i))));
  return {
    decks: list,
    stop: async () => {
      await Promise.all(list.map((d) => d.stop()));
    },
  };
}

// ---- CLI ----
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const arg = (name, fallback) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
  };
  const fleet = await startFakeFleet({
    decks: parseInt(arg('decks', '4'), 10),
    host: arg('host', '127.0.0.1'),
    ethPort: parseInt(arg('eth-port', '9993'), 10),
    restPort: parseInt(arg('rest-port', '9893'), 10),
  });
  console.log(`fake fleet up: ${fleet.decks.length} deck(s)`);
  for (const d of fleet.decks) {
    console.log(`  deck ${d.index}: ${d.name} ${d.uniqueId}  ethernet 127.0.0.1:${d.ethPort}  rest http://127.0.0.1:${d.restPort}${REST_BASE}  ws ws://127.0.0.1:${d.restPort}/websocket`);
  }
  const shutdown = () => { fleet.stop().then(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
