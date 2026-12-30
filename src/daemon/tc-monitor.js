// tc-monitor — background TC health sampling across the fleet (architecture
// §8; R-40). Samples every `intervalMs` (bench target 1–2 s, E-7 tunes it)
// via each deck's REST timecode endpoint — through DeckSession only, never
// raw sockets (architecture boundary).
//
// Per deck it classifies health:
//   ok         readable AND advancing between consecutive samples
//   frozen     readable but not advancing (the silent-desync signature,
//              findings §11/§12 — a hard gate failure, never ignored)
//   unreadable REST/TC read failed
//   offline    deck session not connected
//   unknown    first sample taken (advancing needs two)
//
// Fleet rollup: lockstep spread in SECONDS across readable decks (units may
// run different rates; fanout-record.js discipline). When spread ≤ tolerance
// the rolling `lastLockstepAt` timestamp updates — that is the "last
// verified in lockstep" the R-40 freshness gate consumes. Steady-state takes
// use this freshness; cold start / after fault / after idle use the full
// two-sample 4 s gate (T2.3), which calls sampleTwice().
//
// `reference locked` is deliberately NOT used as a TC indicator (findings §11).
import { EventEmitter } from 'node:events';
import { fpsFromFormatName, tcToSeconds, lockstepSpreadSec } from '../shared/tc.js';

/** Lockstep tolerance in seconds (same value the bench gate used, fanout-record.js). */
export const TC_SYNC_TOLERANCE_SEC = 1.0;

export const HEALTH = Object.freeze({
  OK: 'ok',
  FROZEN: 'frozen',
  UNREADABLE: 'unreadable',
  OFFLINE: 'offline',
  UNKNOWN: 'unknown',
});

const DEFAULT_FPS = 60;

export class TcMonitor extends EventEmitter {
  /**
   * @param {{sessions: import('./deck-session.js').DeckSession[], intervalMs?: number,
   *          toleranceSec?: number, defaultFps?: number}} opts
   */
  constructor({ sessions, intervalMs = 1500, toleranceSec = TC_SYNC_TOLERANCE_SEC, defaultFps = DEFAULT_FPS }) {
    super();
    if (!Array.isArray(sessions) || sessions.length === 0) {
      throw new Error('TcMonitor requires a non-empty sessions array');
    }
    if (!(intervalMs > 0) || !(toleranceSec > 0)) throw new Error('intervalMs and toleranceSec must be positive');
    this.sessions = sessions;
    this.intervalMs = intervalMs;
    this.toleranceSec = toleranceSec;
    this.defaultFps = defaultFps;
    this.lastLockstepAt = null; // epoch ms of last verified lockstep (R-40 freshness input)
    this.lastSpreadSec = null; // participant-scoped spread of the last freshness update (observability pairing)
    // Gate-participant predicate (orchestrator registers solo exclusion):
    // freshness rolls up over the predicate's matches only; null = every
    // session participates (standalone monitors keep whole-fleet semantics).
    this._participantFilter = null;
    this._state = new Map(); // session → entry (identity key; uniqueId can change on resync)
    this._fpsCache = new Map();
    this._timer = null;
    this._running = false;
    this._sampling = false;
    // Debug ring (task-8): recent sample passes — the exact inputs the gate
    // consumed — so full-vs-steady mode and spread verdicts are inspectable
    // post-hoc instead of only while someone was listening.
    this._ring = [];
    this._ringMax = 120;
    // All sampling goes through one promise chain: the background loop and
    // gate passes (sampleTwice) must never sample a deck concurrently — two
    // reads inside one TC frame would misread "prev" and fake a FROZEN deck.
    this._chain = Promise.resolve();
  }

  /** Serialize a sampling operation against the background loop. */
  _serialized(fn) {
    const result = this._chain.then(fn, fn);
    this._chain = result.catch(() => {});
    return result;
  }

  start() {
    if (this._running) return;
    this._running = true;
    this._tick();
  }

  stop() {
    this._running = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  /**
   * Roster add/remove at an event (T5.4 / R-54): the monitor samples
   * whatever sessions the orchestrator keeps. A freshly added deck is
   * UNKNOWN until its first sample proves health (the gate's cold-start
   * path covers it). Removal drops the deck from sampling and its caches.
   */
  addSession(session) {
    if (!this.sessions.includes(session)) this.sessions.push(session);
  }

  removeSession(session) {
    const i = this.sessions.indexOf(session);
    if (i >= 0) this.sessions.splice(i, 1);
    this._state.delete(session);
    this._fpsCache.delete(session);
  }

  /**
   * Register the gate-participant predicate (the orchestrator registers
   * "not solo"). Freshness (`lastLockstepAt`) is computed over the
   * predicate's matches only — a solo deck's health or divergence must
   * never block the R-40 freshness gate, or every fleet record pays the
   * full two-sample gate (review finding 5). The fleet-wide spread stays
   * in the ring and the sample event for observability. Pass null to
   * restore whole-fleet semantics.
   */
  setParticipantFilter(fn) {
    if (fn !== null && typeof fn !== 'function') throw new Error('participant filter must be a function or null');
    this._participantFilter = fn;
  }

  /** Sample results narrowed to the gate participants (results align with this.sessions by index). */
  _participantResults(results) {
    if (!this._participantFilter) return results;
    return this.sessions
      .map((s, i) => [s, results[i]])
      .filter(([s]) => this._participantFilter(s))
      .map(([, r]) => r);
  }

  _tick() {
    if (!this._running) return;
    // Overlap guard: a slow sample delays the next tick, never stacks.
    // (sampleOnce serializes itself against gate passes via _chain.)
    if (!this._sampling) {
      this._sampling = true;
      this.sampleOnce()
        .catch((e) => this.emit('error', e)) // never swallow: monitor failure is loud
        .finally(() => { this._sampling = false; });
    }
    if (this._running) {
      this._timer = setTimeout(() => this._tick(), this.intervalMs);
      this._timer.unref?.();
    }
  }

  /** One sample across all decks (parallel across decks; one read per deck). */
  async sampleOnce() {
    return this._serialized(async () => {
      const results = await Promise.all(this.sessions.map((s) => this._sampleDeck(s)));
      const readable = (r) => ({ seconds: r.health === HEALTH.OK || r.health === HEALTH.UNKNOWN ? r.seconds : null });
      // Fleet-wide spread: observability only (ring + /api/monitor rollup).
      const spread = lockstepSpreadSec(results.map(readable));
      const ok = spread !== null && spread <= this.toleranceSec;
      const at = Date.now();
      // "Last verified in lockstep" requires PROVEN health: a first sample is
      // UNKNOWN (advancing unproven) and must not satisfy the R-40 freshness
      // gate, or a cold-start take would skip the full gate. Freshness
      // reflects GATE PARTICIPANTS only (review finding 5): the
      // orchestrator registers solo decks as non-participants, so a solo
      // deck's health or divergence never blocks lastLockstepAt. A
      // single-participant fleet has no spread to prove — its own health is
      // the lockstep statement (the gate's spread tier is vacuously
      // satisfied there), same as a single-deck fleet.
      const participants = this._participantResults(results);
      const participantSpread = lockstepSpreadSec(participants.map(readable));
      const allOk = participants.every((r) => r.health === HEALTH.OK);
      if (allOk && (participants.length === 1 || (participantSpread !== null && participantSpread <= this.toleranceSec))) {
        this.lastLockstepAt = at;
        this.lastSpreadSec = participantSpread;
      }
      const lockstep = { spreadSec: spread, ok, toleranceSec: this.toleranceSec, at };
      this.emit('sample', { results, lockstep });
      this._ring.push({
        at,
        lockstep: { spreadSec: spread, ok, toleranceSec: this.toleranceSec },
        decks: results.map((r) => ({ uniqueId: r.uniqueId, health: r.health, tc: r.tc, seconds: r.seconds })),
      });
      if (this._ring.length > this._ringMax) this._ring.splice(0, this._ring.length - this._ringMax);
      return { results, lockstep };
    });
  }

  /**
   * Full two-sample gate sample: two sampleOnce() passes `gapMs` apart
   * (the 4 s lockstep gate uses gapMs=4000). Returns both passes; the gate
   * (T2.3) applies the tiered policy. The gap is NOT held inside the
   * sampling chain — the background loop may sample between the passes.
   */
  async sampleTwice({ gapMs = 4000 } = {}) {
    const first = await this.sampleOnce();
    await new Promise((r) => setTimeout(r, gapMs));
    const second = await this.sampleOnce();
    return { first, second };
  }

  async _sampleDeck(session) {
    const key = session;
    const prev = this._state.get(key);
    const entry = prev
      ? { ...prev }
      : { uniqueId: session.uniqueId, health: HEALTH.UNKNOWN, tc: null, seconds: null, fps: null, lastSampleAt: null, judgedAt: null };
    const healthBefore = entry.health;

    if (!session.state.connected) {
      entry.health = HEALTH.OFFLINE;
      entry.tc = null;
      entry.seconds = null;
      entry.lastSampleAt = Date.now();
    } else {
      try {
        const fps = await this._fpsOf(session);
        const tcJson = await session.getTimecode();
        // Keep the session's TC cache live for UI readouts between deck
        // events (the monitor cadence is the refresh rate).
        session.applyTimecodeSample(tcJson?.display);
        const seconds = tcToSeconds(tcJson?.display, fps);
        entry.fps = fps;
        if (seconds === null) {
          // Readable HTTP but no usable TC → same class as a failed read.
          entry.health = HEALTH.UNREADABLE;
          entry.seconds = null;
        } else {
          const prevSeconds = prev?.seconds ?? null;
          const prevJudgedAt = prev?.judgedAt ?? null;
          // Two samples inside one TC frame (< 2 frames apart) prove nothing
          // about advancing — a same-frame collision must not fake FROZEN.
          // Such a sample absorbs: it updates the reading, keeps the prior
          // health verdict, and does NOT move judgedAt (the gap accumulates
          // toward the next re-judgement).
          const minGapMs = 2000 / fps;
          const gapMs = prevJudgedAt === null ? Infinity : Date.now() - prevJudgedAt;
          entry.tc = tcJson.display;
          entry.seconds = seconds;
          if (prevSeconds === null) {
            entry.health = HEALTH.UNKNOWN; // first readable sample; advancing unproven
            entry.judgedAt = Date.now();
          } else if (seconds > prevSeconds) {
            entry.health = HEALTH.OK;
            entry.judgedAt = Date.now();
          } else if (gapMs >= minGapMs) {
            entry.health = HEALTH.FROZEN;
            entry.judgedAt = Date.now();
          }
          // else: absorbed (same-frame collision) — health/judgedAt unchanged.
        }
        entry.lastSampleAt = Date.now();
        // Clock drift (task-23): deck TC elapsed vs daemon wall elapsed over
        // a ≥3 s window — frame quantization (±1 frame ≈ ±17 ms at 60 fps)
        // bounds healthy drift at a few thousand ppm; a frozen or drifting
        // deck separates by orders of magnitude.
        if (seconds !== null) {
          entry._wallSamples = entry._wallSamples ?? [];
          entry._wallSamples.push({ wallMs: Date.now(), seconds });
          // Cap must span the drift window at the fastest cadence: 100 samples
          // covers ≥10 s at 100 ms, so a ≥3 s window always exists in-ring.
          if (entry._wallSamples.length > 100) entry._wallSamples.splice(0, entry._wallSamples.length - 100);
          const oldest = entry._wallSamples.find((s) => Date.now() - s.wallMs >= 3000);
          const newest = entry._wallSamples[entry._wallSamples.length - 1];
          if (oldest && newest && newest.wallMs - oldest.wallMs >= 3000) {
            const ratio = (newest.seconds - oldest.seconds) / ((newest.wallMs - oldest.wallMs) / 1000);
            entry.driftPpm = Math.round((ratio - 1) * 1e6);
          }
        }
      } catch {
        entry.health = HEALTH.UNREADABLE;
        entry.tc = null;
        entry.seconds = null;
        entry.lastSampleAt = Date.now();
      }
    }

    entry.uniqueId = session.state.uniqueId ?? session.uniqueId;
    this._state.set(key, entry);
    if (entry.health !== healthBefore) {
      this.emit('health', { uniqueId: entry.uniqueId, from: healthBefore, to: entry.health, entry: { ...entry } });
    }
    return { ...entry };
  }

  async _fpsOf(session) {
    // SDI rate changes are real (findings §11): deck-session increments
    // `fpsEpoch` whenever the resolved input rate changes, so the cache is
    // epoch-keyed — a stale rate mis-scales TC→seconds and misclassifies
    // frozen vs advancing. Sessions without the field (defensive) read 0.
    const epoch = Number.isFinite(session.fpsEpoch) ? session.fpsEpoch : 0;
    const cached = this._fpsCache.get(session);
    if (cached && cached.epoch === epoch) return cached.fps;
    let fps = null;
    try {
      fps = fpsFromFormatName(await session.getInputVideoFormat());
    } catch {
      // Format unreadable this tick: return null (the sample degrades to
      // UNREADABLE) and cache NOTHING — the next tick retries instead of
      // pinning a wrong rate forever (finding 7).
      return null;
    }
    // No input signal: the format read answers null (REST contract). The
    // default rate keeps TC→seconds computable, but it is never cached —
    // a rate that arrives later must not inherit this default.
    if (!fps) return this.defaultFps;
    this._fpsCache.set(session, { fps, epoch });
    return fps;
  }

  /** R-40 freshness: true when the fleet was verified in lockstep within `maxAgeMs`. */
  isFresh(maxAgeMs) {
    return this.lastLockstepAt !== null && Date.now() - this.lastLockstepAt <= maxAgeMs;
  }

  /**
   * Debug ring (task-8): recent sample passes, oldest first, capped at
   * `limit` (0 = the whole bounded ring). Each pass carries the lockstep
   * verdict and per-deck {uniqueId, health, tc, seconds}.
   */
  sampleHistory(limit = 0) {
    const out = this._ring.slice();
    return limit > 0 ? out.slice(-limit) : out;
  }

  /**
   * Immutable snapshot for the API/UI health indicator (R-45 feeds).
   * `_`-prefixed internals (the drift `_wallSamples` ring) stay private:
   * the snapshot is the API/WS surface, and pushing ~100 raw samples per
   * deck at the 500 ms cadence is tens of KB no client consumes (review
   * 2026-12-29 finding 3). `driftPpm` is the derived answer clients need.
   */
  snapshot() {
    return {
      intervalMs: this.intervalMs,
      toleranceSec: this.toleranceSec,
      lastLockstepAt: this.lastLockstepAt,
      lastSpreadSec: this.lastSpreadSec,
      decks: this.sessions.map((s) => {
        const e = this._state.get(s);
        if (!e) {
          return { uniqueId: s.state.uniqueId ?? s.uniqueId, health: HEALTH.UNKNOWN, tc: null, seconds: null, fps: null, lastSampleAt: null, judgedAt: null, lastSampleAgeMs: null, driftPpm: null };
        }
        const out = {};
        for (const [k, v] of Object.entries(e)) {
          if (k.startsWith('_')) continue;
          out[k] = v;
        }
        out.lastSampleAgeMs = e.lastSampleAt !== null ? Date.now() - e.lastSampleAt : null;
        out.driftPpm = e.driftPpm ?? null;
        return out;
      }),
    };
  }
}
