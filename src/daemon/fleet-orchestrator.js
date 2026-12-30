// fleet-orchestrator — owns the deck sessions, the fleet-mode state machine,
// the fan-out record/stop pipelines, and the pre-take gate. M5 adds
// solo/auto-fleet filtering (R-28/29), per-deck control legality (D-13),
// and roster add/remove (R-54); the FMS seam attaches via this.fmsAdapter.
//
// Boundaries: decks are reached ONLY through DeckSession (one per configured
// deck, keyed by `unique id`); persistence ONLY through the event-store (via
// take-manager). Single-writer (D-20): this is the only module issuing deck
// commands; api-server clients submit intents, they never touch sessions.
//
// Fan-out concurrency (architecture §1.1): commands go out concurrently — one
// in-flight per deck — with Promise.allSettled + per-deck timeout, so one bad
// deck never aborts the fan-out (partial-failure policy b, R-06b). Concurrent
// dispatch ≠ simultaneous roll: roll is confirmed per deck by polling record
// state (ack ≠ rolling, findings §2).
import { EventEmitter } from 'node:events';
import { DeckSession } from './deck-session.js';
import { TcMonitor, HEALTH } from './tc-monitor.js';
import { TakeManager, TAKE_STATUS } from './take-manager.js';
import { TagManager, TAG_SOURCES, PRESET_COUNT } from './tag-manager.js';
import { deckClipName, mac4FromUniqueId, sanitizeComponent } from '../shared/naming.js';
import { TcTimelineMap, clipUsable } from '../shared/position-map.js';
import { tcToFrames, formatFrames, lockstepSpreadSec } from '../shared/tc.js';
import { NOOP_LOGGER } from './log.js';

/** Per-deck ceiling for a fan-out command; the losing promise keeps running but is classified failed. */
const DEFAULT_DECK_TIMEOUT_MS = 10000;
/** Steady-state freshness window for the R-40 gate (T2.3: <2 s). */
const STEADY_FRESHNESS_MS = 2000;
/** Full two-sample lockstep gate spacing (plan §3.9: two samples, 4 s apart). */
const FULL_GATE_GAP_MS = 4000;
/** Per-deck transport actions legal only on a solo deck (D-13, T5.2). */
const DECK_CONTROL_ACTIONS = ['record', 'stop', 'play', 'jog', 'seek'];
/** Label of the automatic tag every fleet recording opens with (clip-selector convenience). */
const START_TAG_LABEL = 'Start';
/** Low-space alert threshold (T6.4 / R-48): remaining record time below this
 *  many seconds edge-triggers a low-space alert per deck+disk (clears with
 *  space-ok). The fill gauges show how full a disk is; this shows how long
 *  it can still record — the operational number for a disk swap. */
const LOW_SPACE_REMAINING_SEC = 600;
/** R-42 / T6.2: a failed stop is retried this many times before the alarm
 *  escalates — one lost `stop` (findings §4) must not pass silently, and a
 *  transient deck hiccup must not cry wolf either. */
const STOP_RETRY_ATTEMPTS = 2;
/** R-48 / T6.4: record-start capacity guard. A participant whose record
 *  target reports less than this many seconds of record time aborts the
 *  pre-take gate — a card that splits or loses a take mid-roll is the
 *  disaster the guard exists for (space-out failover is an open question,
 *  findings §9). The 600 s remaining-time alert (storage watch) warns
 *  earlier; this is the block. */
const RECORD_START_MIN_REMAINING_SEC = 120;
/** R-55 maintenance format: the Ethernet protocol's filesystem literals
 *  (bmd-hyperdeck.md, Formatting: `prepare: {exFAT/HFS+}`). Case-exact —
 *  the deck rejects anything else on this wire. (The REST API's
 *  `ExFAT`/`HFS` spelling is a different surface; this path speaks
 *  Ethernet.) */
const FORMAT_FILESYSTEMS = Object.freeze(['exFAT', 'HFS+']);
/** Fleet TC window tolerance (Kevin 2026-12-24): a deck whose clip start
 *  deviates from the take's start TC by more than this is OUTSIDE the fleet
 *  TC operation — excluded loudly (policy b), never clamped into. Inside the
 *  tolerance, starts are roll jitter and clamp to the fleet window (aligned).
 *  Evidence for the scale: fan-out probe ≤1 fr; the 2026-12-24 live batch
 *  1–5 fr typical, worst transient 26 fr (0.43 s) — 2 s is ~5× the worst
 *  observed jitter and ~1.2% of a typical 00:02:45 clip, so a fleet operation
 *  never silently skips more than 2 s of head content on the aligned decks. */
const FLEET_TC_WINDOW_TOLERANCE_SEC = 2;
/** Fleet configuration profile — the R-46 audit baseline (bench-verified
 *  2026-12-09 on fw 9.0.2). The audit compares against this and nothing
 *  else; writes stay on the R-46 never-do side of the line. */
const FLEET_PROFILE = Object.freeze({
  fileFormat: 'H.264Medium',
  videoInput: 'SDI',
  timecodeOutput: 'clip',
  timecodePreference: 'default',
  appendTimestamp: 'false',
  recordTrigger: 'none',
});

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms: ${label}`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export class FleetOrchestrator extends EventEmitter {
  /**
   * @param {{roster: object[], mode?: string, eventStore?: import('./event-store.js').EventStore,
   *          eventId?: string, tcMasterDeckId?: string|null, monitorIntervalMs?: number,
   *          settings?: object|null, logger?: object|null}} opts
   */
  constructor({ roster = [], mode = 'simulate', eventStore = null, eventId = null, tcMasterDeckId = null, monitorIntervalMs = 1500, settings = null, logger = null } = {}) {
    super();
    if (!Array.isArray(roster)) throw new Error('roster must be an array');
    if (roster.length === 0) throw new Error('roster must not be empty (enroll decks first, R-54)');
    this.mode = mode;
    this.fleetMode = 'IDLE'; // fleet state machine (architecture §3)
    this.tcMasterDeckId = tcMasterDeckId;
    this.sessions = new Map(); // key: roster uniqueId (pre-discovery) → DeckSession
    this.roster = roster; // retained for audits: declared per-deck intent (tcInput)
    for (const entry of roster) {
      const session = new DeckSession(entry);
      this.sessions.set(entry.uniqueId || entry.name || `${entry.host}:${entry.ethPort}`, session);
      session.on('state', (snap) => this.emit('deck-state', snap));
    }
    this.monitor = new TcMonitor({ sessions: [...this.sessions.values()], intervalMs: monitorIntervalMs });
    this.monitor.on('error', (e) => this.emit('monitor-error', e));
    // Review finding 5: the monitor's freshness rollup (lastLockstepAt)
    // reflects GATE PARTICIPANTS only — solo decks are not gate
    // participants, so their health or divergence never blocks the R-40
    // freshness gate (every fleet record would otherwise pay the full
    // two-sample gate).
    this.monitor.setParticipantFilter((session) => !this.isSolo(session));
    this.takeManager = null;
    this.tagManager = null;
    this.eventStore = null; // audit-trail appends (decision events), task-2
    this.eventId = null;
    this.log = logger ?? NOOP_LOGGER;
    // Fire-and-forget tag backfills (event-store writes): tracked so stop()
    // settles them before teardown — a dangling append races cleanup.
    this._backfills = new Set();
    this._lowSpace = new Set(); // edge-trigger keys (uid/device) for low-space alerts
    this._stopFailures = new Map(); // uid → {attempts, lastError, at}; the visible STILL RECORDING state
    this._storageWatch = null;
    if (eventStore) {
      if (!eventId) throw new Error('eventStore requires an eventId');
      this.eventStore = eventStore;
      this.eventId = eventId;
      this.takeManager = new TakeManager({
        eventStore,
        eventId,
        readClips: (uniqueId) => this._readClips(uniqueId),
        readActiveDisk: (uniqueId) => this._readActiveDisk(uniqueId),
      });
      this.tagManager = new TagManager({ eventStore, eventId });
      // Tag mutations reach WS clients through the fleet-event channel.
      this.tagManager.on('tag', (evt) => this.emit('fleet-event', evt));
      // Take status changes (verify settling verified/degraded) reach WS
      // clients too — the clip selector's badges depend on them.
      this.takeManager.on('take', (take) => this.emit('fleet-event', {
        type: 'take-state', takeName: take.takeName, status: take.status, startTc: take.startTc ?? null,
      }));
      // Live-captured tags have no offset until the take's start TC is
      // verified — backfill them the moment it becomes known.
      this.takeManager.on('take', (take) => {
        if (!take.startTc || !this.tagManager) return;
        const fps = take.decks.find((d) => d.fps)?.fps ?? 60;
        const p = this.tagManager.backfillTakeStart(take.takeName, take.startTc, fps)
          .catch(async (e) => {
            this.emit('tag-error', { takeName: take.takeName, error: e.message });
            // Awaited so the backfill promise (tracked in _backfills, drained
            // by stop()) does not resolve while its audit append is in flight.
            await this._auditDecision('tag-error', { takeName: take.takeName, error: e.message, phase: 'backfill' }, 'daemon:tag-backfill');
          })
          .finally(() => this._backfills.delete(p));
        this._backfills.add(p);
      });
    }
    // Settings-derived values (architecture §5). The orchestrator consumes
    // settings; it never owns the settings file.
    this.preRollSec = Number.isFinite(settings?.preRollSec) ? settings.preRollSec : 3;
    this.tagLabels = Array.isArray(settings?.tagLabels)
      ? settings.tagLabels.slice(0, PRESET_COUNT)
      : new Array(PRESET_COUNT).fill('');
    // M5.5 match/session state (Fleet Control card): record naming defaults
    // come from here; FMS onMatchStart and the SET modal override at runtime.
    this.matchState = {
      event: settings?.eventName || settings?.eventId || null,
      round: settings?.roundPrefix ?? 'Qualification',
      match: settings?.matchNumber ?? 1,
      take: 1,
    };
    // M5.5 auto-stop budget (D-10): 0/blank settings = manual stop only. The
    // 1 s timer ticks while RECORDING; elapsed is wall-clock from the active
    // take's startedAt; overrun fires exactly one fleet stop.
    const autoSec = Number.isFinite(settings?.autoStopDurationSec) && settings.autoStopDurationSec > 0
      ? settings.autoStopDurationSec
      : null;
    this.autoStop = { on: autoSec !== null, budgetSec: autoSec };
    // The persisted budget last applied (finding 11): applySettings re-derives
    // auto-stop only when this moves, so a same-value PUT preserves the
    // runtime toggle/extension.
    this._autoStopConfiguredSec = autoSec;
    this._autoStopTimer = null;
    this._autoStopFired = false;
    // M3/M5 state: solo (R-28) + auto-fleet (R-29) flags, fleet speed
    // (% of normal; 100 = 1x), and the playback watcher.
    this.solo = new Map(); // uniqueId → bool (default false, R-35/R-39)
    this.autoFleet = new Map(); // uniqueId → bool (default ON, R-29: an explicit false opts out)
    // Fleet-level serialization lock (finding 18): the RECORDING mode check in
    // recordAll cannot see a concurrent call — RECORDING is set only after roll
    // confirmation — so two rolls both enter the gate and the loser dies on the
    // internal take-exists error. One mutating roll at a time; stopAll stays
    // exempt because an R-42 escalation must never wait behind a roll.
    this._recordInFlight = false;
    this.fleetSpeedPct = 100;
    this._watcher = null;
    this._watchedDecks = new Set();
    // Tag-click load-ready state (T4.2 / D-21): set by loadTag, cleared by
    // record/stop/play transitions.
    this.loaded = null;
    // FMS seam (T5.3 / D-11): assigned by the daemon wiring (startDaemon);
    // null until then — API routes refuse loudly.
    this.fmsAdapter = null;
  }

  // ---- Solo / auto-fleet (R-28/29/31/34, T5.1) ----

  /** Toggle solo for a deck. Solo decks are masked from fleet commands
   *  (record/seek/play/speed); fleet STOP always applies (R-31 — stopAll
   *  never filters). The manual toggle is an unconditional operator
   *  override; the AUTO-fleet rejoin is the gated path (_rejoinAutoFleet). */
  setSolo(uniqueId, on) {
    const session = this._findSession(uniqueId);
    if (!session) throw new Error(`unknown deck: ${uniqueId}`);
    this.solo.set(uniqueId, !!on);
    this.emit('deck-state', session.snapshot());
    return { uniqueId, solo: !!on };
  }

  isSolo(session) {
    return this.solo.get(this._uid(session)) === true;
  }

  /** Toggle auto-fleet (R-29): the deck exits solo and rejoins at the next
   *  synchronizing fleet action — record-start, seek, or play-at-TC. Stop
   *  and speed changes never trigger rejoin (R-29). */
  setAutoFleet(uniqueId, on) {
    const session = this._findSession(uniqueId);
    if (!session) throw new Error(`unknown deck: ${uniqueId}`);
    this.autoFleet.set(this._uid(session), !!on);
    this.emit('deck-state', session.snapshot());
    return { uniqueId: this._uid(session), autoFleet: !!on };
  }

  isAutoFleet(session) {
    // Default ON (plan §8.3 / R-29): a solo deck rejoins the fleet at the
    // next synchronizing action unless the operator explicitly opts out.
    return this.autoFleet.get(this._uid(session)) !== false;
  }

  /**
   * Rejoin solo decks with auto-fleet on at a synchronizing fleet action
   * (R-29: record-start / seek / play-at-TC). Rejoin procedure (R-34):
   * re-read deck state (resync), reset playback speed to the fleet speed,
   * and leave the deck in the action's participant set so the pre-take
   * gate covers it. A deck that is STILL RECORDING refuses rejoin and
   * stays solo until it stops (plan §8.3). Per-deck failures are flagged,
   * never silent (policy b).
   * @returns {Promise<{rejoined: string[], refused: Array<{uniqueId: string, reason: string}>}>}
   */
  async _rejoinAutoFleet(action) {
    const rejoined = [];
    const refused = [];
    for (const session of [...this.sessions.values()]) {
      const uid = this._uid(session);
      if (!this.isSolo(session) || !this.isAutoFleet(session)) continue;
      let recording = false;
      try { recording = (await session.getRecord()).recording === true; } catch { /* unreadable → resync below verifies */ }
      if (recording) {
        refused.push({ uniqueId: uid, reason: 'still recording (rejoin refuses mid-record)' });
        continue;
      }
      try {
        await session.resync(); // R-34: re-read deck state
        if (await session.isPlaying().catch(() => false)) {
          await session.play({ speedPct: this.fleetSpeedPct }); // R-34: speed reset
        }
      } catch (e) {
        refused.push({ uniqueId: uid, reason: `rejoin failed: ${e.message}` });
        continue;
      }
      this.solo.set(uid, false);
      rejoined.push(uid);
      this.emit('deck-state', session.snapshot());
    }
    if (rejoined.length > 0 || refused.length > 0) {
      this.emit('fleet-event', { type: 'rejoin', action, rejoined, refused });
    }
    return { rejoined, refused };
  }

  /** Fleet speed as a percentage (25/50/100/200 …). Applies to the next play
   *  and, when playing, immediately (mid-play change, R-22/E-9). Solo decks
   *  are masked (R-28: fleet commands do not apply) and reported skipped. */
  async setSpeedFleet(speedPct, { perDeckTimeoutMs = DEFAULT_DECK_TIMEOUT_MS } = {}) {
    if (!Number.isFinite(speedPct) || speedPct < -5000 || speedPct > 5000 || speedPct === 0) {
      throw new Error(`fleet speed must be -5000..5000 (nonzero), got ${speedPct}`);
    }
    this.fleetSpeedPct = speedPct;
    const targets = [...this.sessions.values()].filter((s) => !this.isSolo(s) && s.state.recording === false);
    const results = await Promise.allSettled(
      targets.map(async (session) => {
        const playing = await withTimeout(session.isPlaying(), perDeckTimeoutMs, `isPlaying ${session.host}`);
        if (playing) {
          await withTimeout(session.play({ speedPct }), perDeckTimeoutMs, `speed ${speedPct}`);
        }
        const pb = await session.getPlayback().catch(() => null);
        return { uniqueId: this._uid(session), playing, speed: pb?.speed ?? null };
      })
    );
    const out = results.map((r) => (
      r.status === 'fulfilled' ? r.value : { error: r.reason?.message ?? String(r.reason) }
    ));
    for (const s of [...this.sessions.values()]) {
      if (this.isSolo(s)) out.push({ uniqueId: this._uid(s), skipped: 'solo (R-28)' });
    }
    return out;
  }

  get deckCount() {
    return this.sessions.size;
  }

  // ---- Match/session context + auto-stop (M5.5, D-10) ----

  /**
   * Update the match/session state (FMS onMatchStart or the SET modal).
   * A change of `match` resets the take counter to 1 — a new match is a new
   * numbering run. event/round are strings (take-name components).
   */
  setMatchContext({ event = null, round = null, match = null } = {}) {
    if (match !== null) {
      if (!Number.isFinite(match) || match < 1) {
        throw new Error(`match must be a positive number (got ${JSON.stringify(match)})`);
      }
      if (match !== this.matchState.match) {
        this.matchState.match = match;
        this.matchState.take = 1;
      }
    }
    if (typeof event === 'string' && event) this.matchState.event = event;
    if (typeof round === 'string' && round) this.matchState.round = round;
    return { ...this.matchState };
  }

  /** Enable/disable the auto-stop budget. The budget value survives a toggle
   *  off and on (the operator's setting, not this call's business). */
  setAutoStop(on) {
    this.autoStop.on = !!on;
    this.emit('fleet-event', { type: 'auto-stop-state', autoStop: this.autoStopSnapshot() });
    return this.autoStopSnapshot();
  }

  /** Extend the running auto-stop budget by N seconds (Fleet Control +10 s).
   *  Loud validation: finite, 0 < seconds ≤ 3600, and the budget must be on. */
  extendAutoStop(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 3600) {
      throw new Error(`auto-stop extend must be a number in (0, 3600] (got ${JSON.stringify(seconds)})`);
    }
    if (!this.autoStop.on || this.autoStop.budgetSec === null) {
      throw new Error('auto-stop has no budget to extend — set settings.autoStopDurationSec or enable it first');
    }
    this.autoStop.budgetSec += seconds;
    this.emit('fleet-event', { type: 'auto-stop-state', autoStop: this.autoStopSnapshot() });
    return this.autoStopSnapshot();
  }

  /** Consume a saved settings profile (api-server PUT /api/settings): the
   *  orchestrator re-derives every settings-owned value from the new profile.
   *  Exception: auto-stop keeps its runtime toggle/extension while the
   *  persisted budget is unchanged (a same-value PUT is not a new decision).
   *  The roster is NOT re-read here — roster changes need a restart/roster
   *  flow (settings writer's domain). */
  applySettings(next) {
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      throw new Error('applySettings requires a settings object');
    }
    if (Number.isFinite(next.preRollSec) && next.preRollSec >= 0) this.preRollSec = next.preRollSec;
    if (Array.isArray(next.tagLabels)) this.tagLabels = next.tagLabels.slice(0, PRESET_COUNT);
    // The persisted budget re-derives auto-stop only when it CHANGES: a PUT
    // carrying the same duration must not clobber the runtime toggle
    // (setAutoStop(false)) or an operator extension (extendAutoStop) — the
    // runtime state owns on/budget until the configured budget itself moves.
    if (next.autoStopDurationSec !== undefined) {
      const autoSec = Number.isFinite(next.autoStopDurationSec) && next.autoStopDurationSec > 0
        ? next.autoStopDurationSec
        : null;
      if (autoSec !== this._autoStopConfiguredSec) {
        this.autoStop = { on: autoSec !== null, budgetSec: autoSec };
        this._autoStopConfiguredSec = autoSec;
      }
    }
    // An explicit null/empty eventName clears the event (a PUT can unset a
    // field); an absent key leaves it — setMatchContext keeps its
    // partial-update semantics for the runtime paths.
    if (typeof next.eventName === 'string' && next.eventName) this.matchState.event = next.eventName;
    else if (next.eventName === null || next.eventName === '') this.matchState.event = null;
    if (typeof next.roundPrefix === 'string' && next.roundPrefix) this.matchState.round = next.roundPrefix;
    if (Number.isFinite(next.matchNumber) && next.matchNumber >= 1) this.setMatchContext({ match: next.matchNumber });
    // The live FMS adapter follows settings (finding 6): postRollSec and the
    // event name are hot-reloadable. index.js derives both the same way at
    // boot; the adapter owns the normalization.
    if (this.fmsAdapter?.update) {
      this.fmsAdapter.update({
        postRollSec: next.fms?.postRollSec ?? 0,
        event: next.eventName || next.eventId || 'fms',
      });
    }
    this.emit('fleet-event', { type: 'auto-stop-state', autoStop: this.autoStopSnapshot() });
    return { match: { ...this.matchState }, autoStop: this.autoStopSnapshot() };
  }

  /** Auto-stop state for snapshots/WS: the live remaining seconds while
   *  RECORDING (wall-clock from the active take's startedAt), else null. */
  autoStopSnapshot() {
    let elapsedSec = null;
    const active = this.takeManager?.activeTake;
    if (this.fleetMode === 'RECORDING' && active?.startedAt) {
      elapsedSec = (Date.now() - Date.parse(active.startedAt)) / 1000;
    }
    const remainingSec = this.autoStop.on && this.autoStop.budgetSec !== null && elapsedSec !== null
      ? Math.max(0, Math.ceil(this.autoStop.budgetSec - elapsedSec))
      : null;
    return { on: this.autoStop.on, budgetSec: this.autoStop.budgetSec, remainingSec };
  }

  _startAutoStopTimer() {
    if (this._autoStopTimer) return;
    this._autoStopTimer = setInterval(() => this._tickAutoStop(), 1000);
    this._autoStopTimer.unref?.();
  }

  _stopAutoStopTimer() {
    if (this._autoStopTimer) {
      clearInterval(this._autoStopTimer);
      this._autoStopTimer = null;
    }
  }

  /** Countdown tick (1 s): while RECORDING with auto-stop on, elapsed ≥ budget
   *  fires exactly one fleet stop. The fired flag blocks re-entry until the
   *  stop-all settles (fleetMode flips to IDLE there; a failed stop-all
   *  surfaces via monitor-error, and the flag clears in finally). */
  _tickAutoStop() {
    if (this._autoStopFired) return;
    if (!this.autoStop.on || this.fleetMode !== 'RECORDING') return;
    if (this.autoStop.budgetSec === null) return;
    const active = this.takeManager?.activeTake;
    if (!active?.startedAt) return;
    const elapsedSec = (Date.now() - Date.parse(active.startedAt)) / 1000;
    if (elapsedSec < this.autoStop.budgetSec) return;
    this._autoStopFired = true;
    this.emit('fleet-event', {
      type: 'auto-stop',
      takeName: active.takeName,
      elapsedSec: Math.round(elapsedSec),
      budgetSec: this.autoStop.budgetSec,
    });
    this.stopAll({ actor: 'daemon:auto-stop' })
      .catch((e) => this.emit('monitor-error', e))
      .finally(() => { this._autoStopFired = false; });
  }

  // ---- Tags (M4, T4.1/T4.2: capture + gated load-ready) ----

  /**
   * Audit-trail decision event (debugging surface): persists what the fleet
   * decided and why, so "why did that refuse" survives the WS-only event
   * channel. Best effort by design — an audit append that fails must not
   * break the operation it records, so the failure is named and routed to
   * the fleet-event channel instead of being swallowed.
   *
   * actor (R-51) is explicit at the call site and never guessed: 'rest'/'ws'
   * for client-submitted actions, 'daemon:<reason>' for automatic ones.
   */
  async _auditDecision(type, payload, actor = 'daemon') {
    if (!this.eventStore) return;
    try {
      await this.eventStore.append(this.eventId, type, { ...payload, actor });
    } catch (e) {
      this.emit('fleet-event', { type: 'audit-error', auditType: type, error: e.message });
    }
  }

  /**
   * Capture a tag on the current take (preset button or explicit label).
   * The anchor TC is the TC master's current `display` TC at press time;
   * during a recording that is the live chain TC (source `live`, offsets
   * backfilled when verify settles); otherwise it is the reviewed position
   * (source `review`). Gating per architecture §3: tag press is live in
   * RECORDING and in review; FINALIZING refuses (files are finalizing).
   *
   * @param {{presetIndex?: number|null, label?: string|null, takeName?: string|null}} opts
   *   presetIndex: 0..5 (R-19 six buttons; label comes from settings.tagLabels
   *   unless an explicit label is given). takeName: review-tag a specific
   *   take; default = the active take.
   */
  /** Public capture with the audit trail: every refusal persists a tag-error
   *  decision event before it propagates. */
  async captureTag(opts) {
    try {
      return await this._captureTag(opts);
    } catch (e) {
      await this._auditDecision('tag-error', { error: e.message, takeName: opts?.takeName ?? null, phase: 'capture' }, opts?.actor ?? 'daemon');
      throw e;
    }
  }

  async _captureTag({ presetIndex = null, label = null, takeName = null, actor = 'daemon' } = {}) {
    if (!this.tagManager) throw new Error('captureTag requires an eventStore+eventId (R-43)');
    let take;
    if (takeName) {
      take = this.takeManager.takes.get(takeName);
      if (!take) throw new Error(`unknown take: ${takeName}`);
    } else {
      take = this.takeManager.activeTake;
      if (!take) throw new Error('no take to tag — pass takeName (review) or start a recording first');
    }
    if (take.status === TAKE_STATUS.FINALIZING) {
      throw new Error('cannot tag during FINALIZING (files finalizing)');
    }
    const source = take.status === TAKE_STATUS.RECORDING ? TAG_SOURCES.LIVE : TAG_SOURCES.REVIEW;

    let resolvedLabel = label;
    if (presetIndex !== null) {
      if (!Number.isInteger(presetIndex) || presetIndex < 0 || presetIndex >= PRESET_COUNT) {
        throw new Error(`presetIndex must be 0..${PRESET_COUNT - 1} (got ${JSON.stringify(presetIndex)})`);
      }
      resolvedLabel = label ?? this.tagLabels[presetIndex] ?? '';
    }
    if (typeof resolvedLabel !== 'string' || resolvedLabel.length === 0) {
      throw new Error('tag capture requires a label (preset labels live in settings.tagLabels)');
    }

    const master = this._tcAnchorSession();
    const tcJson = await master.getTimecode();
    const absTc = tcJson?.display;
    const masterUid = this._uid(master);
    const masterDeck = take.decks.find((d) => d.uniqueId === masterUid) ?? take.decks[0];
    let fps = take.decks.find((d) => d.fps)?.fps ?? null;
    if (fps === null) {
      try { fps = await master.getFps(); } catch { fps = null; }
    }
    const result = await this.tagManager.capture({
      take,
      absTc,
      label: resolvedLabel,
      presetLabelId: presetIndex,
      source,
      takeFile: masterDeck?.commandedClip ?? null,
      fps,
    });
    // R-51: a capture is a decision — the export must see it, not just the
    // WS broadcast. Duplicates are not decisions (nothing was recorded).
    if (!result.duplicate) {
      await this._auditDecision('tag-captured', { takeName: take.takeName, tag: result.tag }, actor);
    }
    this.emit('fleet-event', { type: result.duplicate ? 'tag-duplicate' : 'tag-captured', tag: result.tag });
    return result;
  }

  /**
   * Automatic 'Start' tag for a freshly rolling take: anchored at the TC
   * master's display TC read right after roll confirmation, so the clip
   * selector can always jump to a recording's beginning. startTc is unknown
   * during recording, so offsetFrames lands null and the take's backfill
   * fills it when verify settles — same lifecycle as a live capture.
   * @param {object} take the take record (read-only here)
   */
  async _captureStartTag(take) {
    const master = this._tcAnchorSession();
    const tcJson = await master.getTimecode();
    const absTc = tcJson?.display;
    const masterUid = this._uid(master);
    const masterDeck = take.decks.find((d) => d.uniqueId === masterUid) ?? take.decks[0];
    let fps = take.decks.find((d) => d.fps)?.fps ?? null;
    if (fps === null) {
      try { fps = await master.getFps(); } catch { fps = null; }
    }
    return this.tagManager.capture({
      take,
      absTc,
      label: START_TAG_LABEL,
      source: TAG_SOURCES.LIVE,
      takeFile: masterDeck?.commandedClip ?? null,
      fps,
    });
  }

  /** Any non-deleted 'Start' tag on the take, whatever its source. */
  _hasStartTag(takeName) {
    return this.tagManager.list({}).some(
      (t) => t.takeId === takeName && t.label === START_TAG_LABEL && !t.deleted,
    );
  }

  /**
   * Synthesize a missing 'Start' tag for a take whose start TC is verified.
   * Offset is exactly 0 at startTc (the take head) and the tag carries
   * source 'backfill', so synthesized anchors stay distinguishable from
   * live captures. Idempotent: any non-deleted 'Start' tag on the take
   * suppresses the write. A take without a verified startTc is skipped with
   * a warning — an anchor there would be fabricated, not recorded.
   * @returns {Promise<object|string|null>} the tag when created; a skip
   *   reason otherwise; null when a Start tag already existed
   */
  async _backfillStartTag(take) {
    if (this._hasStartTag(take.takeName)) return null;
    if (!take.startTc) {
      this.log.warn('tag', `Start tag not synthesized for ${take.takeName}: no verified startTc`, { takeName: take.takeName });
      return 'skipped-unverified';
    }
    const master = this._tcAnchorSession();
    const masterUid = master ? this._uid(master) : null;
    const masterDeck = take.decks.find((d) => d.uniqueId === masterUid) ?? take.decks[0];
    let fps = take.decks.find((d) => d.fps)?.fps ?? null;
    if (fps === null && master) {
      try { fps = await master.getFps(); } catch { fps = null; }
    }
    if (fps === null) fps = 60; // fixture decks without fps; offset 0 is fps-independent
    const result = await this.tagManager.capture({
      take,
      absTc: take.startTc,
      label: START_TAG_LABEL,
      source: TAG_SOURCES.BACKFILL,
      takeFile: masterDeck?.commandedClip ?? null,
      fps,
    });
    this.emit('fleet-event', { type: 'tag-captured', tag: result.tag, backfilled: true });
    return result.tag;
  }

  /**
   * Ensure every given take carries a 'Start' tag — the startup sweep and
   * the lazy selector-load path both call this. Best effort per policy (b):
   * a failing backfill surfaces as tag-error and never blocks the caller.
   * @returns {Promise<object[]>} the tags it created
   */
  async ensureStartTags(takes) {
    if (!this.tagManager) return [];
    const missing = takes.filter((t) => !this._hasStartTag(t.takeName));
    const results = await Promise.allSettled(missing.map((t) => this._backfillStartTag(t)));
    const created = [];
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status === 'fulfilled') {
        if (r.value && r.value.id) created.push(r.value);
      } else {
        this.emit('tag-error', { takeName: missing[i].takeName, error: r.reason?.message ?? String(r.reason) });
      }
    }
    return created;
  }

  /**
   * Tag-click load-ready (T4.2 / D-21 / D-22 / R-21): seek the fleet to
   * `tag − preRollSec` and enter READY — but ONLY when the fleet is not
   * recording or playing (during rec/play the click does not seek). The
   * target is clamped into the take's own TC bounds (D-22: never fall through
   * to an adjacent take). PLAY still starts playback explicitly (R-47);
   * this never auto-plays.
   * @returns {Promise<{seeked: boolean, targetTc?: string, loaded?: object, reason?: string}>}
   */
  /** Public load-ready with the audit trail: busy refusals and throws both
   *  persist a load-refusal decision event. */
  async loadTag(tagId, { perDeckTimeoutMs = DEFAULT_DECK_TIMEOUT_MS, actor = 'daemon' } = {}) {
    try {
      return await this._loadTag(tagId, { perDeckTimeoutMs, actor });
    } catch (e) {
      await this._auditDecision('load-refusal', { tagId, reason: e.message, phase: 'throw' }, actor);
      throw e;
    }
  }

  async _loadTag(tagId, { perDeckTimeoutMs = DEFAULT_DECK_TIMEOUT_MS, actor = 'daemon' } = {}) {
    if (!this.tagManager) throw new Error('loadTag requires an eventStore+eventId');
    const tag = this.tagManager.get(tagId);
    if (!tag) throw new Error(`unknown tag: ${tagId}`);
    if (tag.deleted) throw new Error(`tag is deleted: ${tagId}`);
    const take = this.takeManager?.takes.get(tag.takeId);
    if (!take) throw new Error(`take not loaded (startup recovery is M6/T6.1): ${tag.takeId}`);
    // D-21: inert during rec/play (mark-ready only — the UI surfaces the reason).
    if (this.fleetMode === 'RECORDING' || this.fleetMode === 'PLAYING') {
      const reason = `fleet is ${this.fleetMode}; tag click does not seek (D-21)`;
      await this._auditDecision('load-refusal', { tagId, reason, phase: 'busy' }, actor);
      return { seeked: false, reason, tagId };
    }
    if (!take.startTc) {
      throw new Error(`take ${take.takeName} is not verified yet (no start TC) — load after verify settles`);
    }
    const fps = take.decks.find((d) => d.fps)?.fps
      ?? (await (() => {
        const master = this._tcAnchorSession();
        return master.getFps();
      })());
    const startFrames = tcToFrames(take.startTc, fps);
    const tagFrames = tcToFrames(tag.absTc, fps);
    if (startFrames === null || tagFrames === null) throw new Error(`tag load: unparseable TC (start ${take.startTc}, tag ${tag.absTc})`);
    let endFrames = 0;
    for (const d of take.decks) {
      if (d.frameCount && d.fps) endFrames = Math.max(endFrames, d.frameCount);
    }
    if (endFrames === 0 && take.commandedDurationSec) endFrames = Math.round(take.commandedDurationSec * fps);
    const preRollFrames = Math.max(0, Math.round(this.preRollSec * fps));
    // D-22: clamp into [take start, take end] — never fall through.
    const lo = startFrames;
    const hi = endFrames > 0 ? startFrames + endFrames : Number.POSITIVE_INFINITY;
    const target = Math.min(Math.max(tagFrames - preRollFrames, lo), hi);
    // Fleet TC window (Kevin 2026-12-24): the target must be a TC valid inside
    // EVERY included participant's clip. seekFleet clamps it into the window
    // (single source of truth) and the window's excluded decks — starts
    // deviating beyond FLEET_TC_WINDOW_TOLERANCE_SEC from the take start — are
    // named in the load result and never commanded (policy b). An empty window
    // (included ranges do not overlap) refuses loudly before any seek.
    const fleetWindow = this._fleetTcWindow(take, this._participants());
    if (fleetWindow && fleetWindow.lo > fleetWindow.hi) {
      throw new Error(`tag load: fleet TC window empty — deck clip ranges do not overlap; no TC is valid across all decks (tag ${tag.absTc})`);
    }
    const targetTc = formatFrames(target, fps);

    const seek = await this.seekFleet({ tc: targetTc, tcWindow: fleetWindow, skipUids: fleetWindow?.excluded ?? [], perDeckTimeoutMs });
    if (seek.failed.length === seek.results.length) {
      const detail = seek.failed.map((f) => `${this._deckName(f.uniqueId)}: ${f.error ?? f.delta ?? 'miss'}`).join(', ');
      throw new Error(`tag load seek incomplete (${detail})`);
    }
    // Partial READY with loud exclusion (Kevin, field round 13): a deck that
    // cannot position (empty timeline — media removed or never recorded) is
    // EXCLUDED, never silently dropped and never allowed to abort the load.
    // The UI names every excluded deck on the ready banner and the toast;
    // playTake's policy (b) flags the same decks at play time.
    const excluded = seek.failed.map((f) => ({
      uniqueId: f.uniqueId,
      name: this._deckName(f.uniqueId),
      reason: f.error ?? f.delta ?? 'miss',
    }));
    this.loaded = {
      tagId,
      takeName: tag.takeId,
      targetTc: seek.targetTc,
      file: tag.takeFile ? `${tag.takeFile}.mp4` : null,
      seeked: true,
      windowClamped: seek.windowClamped,
      excluded,
    };
    this._setFleetMode('READY');
    this.emit('fleet-event', { type: 'tag-loaded', ...this.loaded, results: seek.results });
    return { seeked: true, targetTc: seek.targetTc, windowClamped: seek.windowClamped, loaded: this.loaded, results: seek.results };
  }

  /** Operator-facing deck name for a uid (falls back to the uid itself). */
  _deckName(uid) {
    return this._findSession(uid)?.state.name ?? uid;
  }

  _uid(session) {
    return session.state.uniqueId ?? session.uniqueId;
  }

  _findSession(uniqueId) {
    for (const s of this.sessions.values()) {
      if (this._uid(s) === uniqueId) return s;
    }
    return null;
  }

  /**
   * The TC master's configuration state (review finding 3): `active` is true
   * only when the configured master id resolves to a live session — the D-1
   * master-abort tier keys off it. `reason` names why the tier cannot fire
   * when it is not: unconfigured (the shipped settings default) or stale
   * (the id points at a deck no longer in the roster). The fallbacks are
   * deliberate and warned at their use sites (gate, tag anchoring) and
   * surfaced in snapshot.tcMaster — the degradation is never silent.
   * @returns {{configured: boolean, active: boolean, reason: string|null}}
   */
  _tcMasterStatus() {
    if (!this.tcMasterDeckId) {
      return { configured: false, active: false, reason: 'tcMasterDeckId is unconfigured (settings default)' };
    }
    if (!this._findSession(this.tcMasterDeckId)) {
      return { configured: true, active: false, reason: `tcMasterDeckId "${this.tcMasterDeckId}" does not resolve to a deck in the roster (stale)` };
    }
    return { configured: true, active: true, reason: null };
  }

  /**
   * The deck tags anchor to: the configured TC master when it resolves to a
   * live session, else the first roster deck. The fallback is deliberate
   * (Kevin's loud-fallback decision, review finding 3): keep it working,
   * make it explicit — warned here and surfaced in snapshot.tcMaster / the
   * gate's masterTier, never silent.
   */
  _tcAnchorSession() {
    const master = this.tcMasterDeckId ? this._findSession(this.tcMasterDeckId) : null;
    if (master) return master;
    const status = this._tcMasterStatus();
    this.log.warn('tag', `tag anchor falls back to the first roster deck — ${status.reason}`, { tcMasterDeckId: this.tcMasterDeckId });
    return [...this.sessions.values()][0];
  }

  async _readClips(uniqueId) {
    const session = this._findSession(uniqueId);
    if (!session) throw new Error(`no session for unique id ${uniqueId}`);
    return session.getClips();
  }

  /**
   * The deck's current record target (field round 13): /media/active plus the
   * workingset volume name. Throws when the session is gone or the deck does
   * not answer — callers treat it as best effort.
   */
  async _readActiveDisk(uniqueId) {
    const session = this._findSession(uniqueId);
    if (!session) throw new Error(`no session for unique id ${uniqueId}`);
    const active = await session.getActiveMedia();
    if (!active) return null;
    let volumeName = null;
    try {
      const ws = await session.getWorkingSet();
      volumeName = ws.workingset?.[active.workingsetIndex]?.volume ?? null;
    } catch { /* volume name is nice-to-have; the coordinate stands alone */ }
    return {
      deviceName: active.deviceName ?? null,
      workingsetIndex: Number.isInteger(active.workingsetIndex) ? active.workingsetIndex : null,
      volumeName,
    };
  }

  /**
   * Debugging surface (task-7): what the deck shows the daemon right now, on
   * both planes — /clips (verify's matching table) and /timelines/0 (the
   * timeline map's table) — with per-clip map usability on the timeline
   * table, judged by the map's own predicate. Live, one read-only request
   * per plane through the deck's own session; ts timestamps the answer.
   * @param {string} uniqueId deck unique id
   */
  async readClipsFor(uniqueId) {
    const session = this._findSession(uniqueId);
    if (!session) throw new Error(`unknown deck: ${uniqueId}`);
    const fps = await session.getFps();
    const clips = await this._readClips(uniqueId);
    const table = await session.getTimeline();
    const timeline = (Array.isArray(table) ? table : []).map((c) => ({ ...c, usable: clipUsable(c, fps) }));
    const mapBuildable = timeline.some((c) => c.usable);
    return {
      uniqueId,
      fps,
      ts: new Date().toISOString(),
      clips,
      timeline,
      mapBuildable,
      mapReason: mapBuildable ? null : 'timeline table has no usable clips (TcTimelineMap would refuse)',
    };
  }

  /** Debugging surface (task-9): one deck session's connect/reconnect record. */
  sessionDiagnostics(uniqueId) {
    const session = this._findSession(uniqueId);
    if (!session) throw new Error(`unknown deck: ${uniqueId}`);
    return session.diagnostics();
  }

  /** Debugging surface (task-13): one whitelisted read-only probe through
   *  the deck's own session — the single-writer socket discipline stays. */
  async probeDeck(uniqueId, command) {
    const session = this._findSession(uniqueId);
    if (!session) throw new Error(`unknown deck: ${uniqueId}`);
    return session.probe(command);
  }

  /** Debugging surface (task-16): one deck's recent commands on both planes
   *  — command, latency, ok/error, reply summary or HTTP status. */
  deckCommands(uniqueId, limit = 0) {
    const session = this._findSession(uniqueId);
    if (!session) throw new Error(`unknown deck: ${uniqueId}`);
    return session.commandRing(limit);
  }

  /**
   * Seek dry-run (task-12): per-deck timeline landing for a TC WITHOUT
   * issuing goto/play — the map each deck would build, the timeline frame
   * the TC lands on, whether the target clamps outside the clip table
   * (D-22), and which decks a real seek would exclude (map build failure or
   * unreadable TC). Predicts load/seek outcomes before committing to them.
   * @param {{tc?: string, deckIds?: string[]|null}} opts
   */
  async seekPreview({ tc = null, deckIds = null } = {}) {
    if (typeof tc !== 'string' || !tc) throw new Error('seek-preview requires a tc string');
    const sessions = deckIds
      ? [...this.sessions.values()].filter((s) => deckIds.includes(this._uid(s)))
      : this._participants();
    if (sessions.length === 0) throw new Error('seek-preview: no decks to preview');
    const decks = [];
    const excluded = [];
    for (const session of sessions) {
      const uid = this._uid(session);
      const name = session.state.name;
      try {
        const map = await this._buildMap(session);
        const frames = tcToFrames(tc, map.fps);
        if (frames === null) {
          excluded.push({ uniqueId: uid, name, reason: 'TC unreadable at the deck rate' });
          continue;
        }
        const b = map.bounds();
        const lo = tcToFrames(b.minTc, map.fps);
        const hi = tcToFrames(b.maxTc, map.fps);
        decks.push({
          uniqueId: uid,
          name,
          fps: map.fps,
          timeline: map.toTimeline(tc),
          clamped: frames < lo || frames > hi,
        });
      } catch (e) {
        excluded.push({ uniqueId: uid, name, reason: e.message });
      }
    }
    return { tc, decks, excluded };
  }

  /**
   * Participants of a fleet command: every deck except solo ones (R-28).
   * Auto-fleet rejoin runs at each synchronizing action's call site
   * (record/seek/play — async, so not here); fleet STOP must never filter
   * (R-31) — stopAll uses the full session list, not this.
   */
  _participants() {
    return [...this.sessions.values()].filter((s) => !this.isSolo(s));
  }

  // ---- Per-deck control (T5.2, D-13) ----

  /**
   * Per-deck transport control. D-13: transport is LIVE only on a solo
   * deck — on fleet decks the buttons are status readouts and Rec is
   * impossible. Fleet STOP is the only fleet-wide override (R-31) and goes
   * through stopAll, never this method.
   * Actions: `record` {clipName} · `stop` · `play` {speedPct?} · `jog` {tc}.
   */
  async deckControl(uniqueId, action, opts = {}) {
    const session = this._findSession(uniqueId);
    if (!session) throw new Error(`unknown deck: ${uniqueId}`);
    if (!DECK_CONTROL_ACTIONS.includes(action)) {
      throw new Error(`unknown deck control action: ${JSON.stringify(action)} (expected ${DECK_CONTROL_ACTIONS.join(' | ')})`);
    }
    if (!this.isSolo(session)) {
      throw new Error(`deck ${uniqueId} is not solo — transport is status-only on fleet decks (D-13); solo it first, or fleet STOP covers every deck (R-31)`);
    }
    const uid = this._uid(session);
    switch (action) {
      case 'record': {
        if (typeof opts.clipName !== 'string' || !opts.clipName) {
          throw new Error('record requires clipName (string) — solo recordings are named by the caller');
        }
        // Review finding 10: the solo path sanitizes the clip name exactly
        // like every fleet take name does (naming.js UNSAFE collapse) —
        // the route is unauthenticated in v1 (D-24), so filesystem-hostile
        // names must never reach the deck's file naming from a LAN client.
        // A name that sanitizes to empty is refused, not rolled under a
        // fallback name.
        const clipName = sanitizeComponent(opts.clipName);
        if (!clipName) {
          throw new Error(`clipName ${JSON.stringify(opts.clipName)} collapses to empty after sanitization — refusing to record`);
        }
        return { uniqueId: uid, action, clipName, result: await session.record(clipName) };
      }
      case 'stop': {
        const r = await session.stop();
        const pb = await session.stopPlayback().catch(() => ({ stopped: null }));
        return { uniqueId: uid, action, stopped: r.stopped, playbackStopped: pb.stopped };
      }
      case 'play':
        return { uniqueId: uid, action, result: await session.play({ speedPct: opts.speedPct ?? this.fleetSpeedPct }) };
      case 'jog': {
        if (typeof opts.tc !== 'string' || !opts.tc) throw new Error('jog requires tc (string HH:MM:SS:FF)');
        return { uniqueId: uid, action, result: await session.jogTimecode(opts.tc) };
      }
      case 'seek': {
        // TC-addressed scrub commit (M5.5 shuttle): the deck's clip table
        // converts TC → timeline, Ethernet `goto` moves it (the only
        // frame-exact plane), readback verifies the landing. The UI drives
        // this as a live drag scrub (R-10): throttled absolute-TC seeks
        // while dragging, final frame-exact seek on release.
        if (typeof opts.tc !== 'string' || !opts.tc) throw new Error('seek requires tc (string HH:MM:SS:FF)');
        const map = await this._buildMap(session);
        const target = map.toTimeline(opts.tc);
        if (target === null) throw new Error(`TC "${opts.tc}" unreadable at ${uid}`);
        const landed = await session.gotoTimeline(target);
        return {
          uniqueId: uid, action,
          commanded: landed.commanded, landed: landed.landed,
          delta: landed.landed === null ? null : landed.landed - landed.commanded,
          ok: landed.landed === landed.commanded,
        };
      }
    }
  }

  // ---- Roster add/remove (T5.4, R-54) ----

  /**
   * Add a deck found at an event (R-54 add flow): connect + read state.
   * The deck participates from the next fleet action, where the pre-take
   * gate is its participation check (a bad deck degrades or aborts per
   * D-1). TC-role configuration and the conformance audit (R-46) are
   * operator/M6 concerns. Runtime join — persisting to the settings
   * roster is the settings writer's job (MENU/M6).
   */
  async addDeck({ uniqueId = null, name = null, host, ethPort = 9993, restPort = 80 }, { timeoutMs = DEFAULT_DECK_TIMEOUT_MS } = {}) {
    if (!host) throw new Error('addDeck requires host');
    for (const s of this.sessions.values()) {
      const clash = (uniqueId && this._uid(s) === uniqueId) || (!uniqueId && s.host === host);
      if (clash) throw new Error(`deck already in roster: ${host} (${this._uid(s) ?? 'no unique id yet'})`);
    }
    const key = uniqueId || name || `${host}:${ethPort}`;
    const session = new DeckSession({ uniqueId, name, host, ethPort, restPort });
    session.on('state', (snap) => this.emit('deck-state', snap));
    this.sessions.set(key, session);
    this.monitor.addSession(session);
    try {
      await withTimeout(session.connect(), timeoutMs, `connect ${host}`);
    } catch (e) {
      // The session stays registered (its reconnect loop owns it), but the
      // add is reported loudly — never a silent partial join.
      this.emit('fleet-event', { type: 'deck-add-failed', key, host, error: e.message });
      throw e;
    }
    this.emit('fleet-event', { type: 'deck-added', key, uniqueId: this._uid(session), host });
    return { key, uniqueId: this._uid(session), connected: true };
  }

  /**
   * Remove (decommission) a deck. R-54: reconcile any in-flight take —
   * best-effort stop the deck if it is recording (never leave an orphan),
   * flag the take degraded with the removal reason, then drop the session
   * from roster + monitor.
   */
  async removeDeck(uniqueId, { reason = 'decommissioned', timeoutMs = DEFAULT_DECK_TIMEOUT_MS } = {}) {
    let key = null;
    let session = null;
    for (const [k, s] of this.sessions) {
      if (this._uid(s) === uniqueId || k === uniqueId) { key = k; session = s; break; }
    }
    if (!session) throw new Error(`unknown deck: ${uniqueId}`);
    const uid = this._uid(session);
    let reconciled = null;
    const active = this.takeManager?.activeTake;
    if (active && active.decks.some((d) => d.uniqueId === uid)) {
      await withTimeout(session.stop(), timeoutMs, `stop ${uid}`).catch(() => {});
      reconciled = await this.takeManager.reconcileDeckRemoval(active.takeName, uid, reason).catch(() => null);
    }
    this.monitor.removeSession(session);
    this.sessions.delete(key);
    this.solo.delete(uid);
    this.autoFleet.delete(uid);
    await session.close().catch(() => {});
    this.emit('fleet-event', { type: 'deck-removed', uniqueId: uid, key, reconciled: reconciled !== null });
    return { uniqueId: uid, removed: true, reconciled: reconciled !== null };
  }

  /**
   * Connect all sessions concurrently (one failure never blocks the others —
   * sessions keep their own reconnect loops).
   * @returns {Promise<Array<{key: string, ok: boolean, error?: string}>>}
   */
  async start() {
    const results = await Promise.all(
      [...this.sessions.entries()].map(async ([key, session]) => {
        try {
          await session.connect();
          return { key, ok: true };
        } catch (e) {
          return { key, ok: false, error: e.message };
        }
      })
    );
    // Seed the take counter past persisted take names (naming uniqueness
    // across daemon sessions — TakeManager.highestPersistedTakeNumber).
    if (this.takeManager && this.matchState.event) {
      const max = await this.takeManager.highestPersistedTakeNumber(this.matchState);
      if (max + 1 > this.matchState.take) this.matchState.take = max + 1;
    }
    this.monitor.start();
    await this._adoptInFlight();
    // Startup sweep: every persisted take carries a Start anchor (the lazy
    // selector-load path covers takes that appear later). Fire-and-forget —
    // boot never waits on a tag write.
    this.ensureStartTags([...(this.takeManager?.takes.values() ?? [])])
      .catch((e) => this.emit('tag-error', { error: e.message }));
    this._startStorageWatch();
    this._startAutoStopTimer();
    this.emit('started', results);
    return results;
  }

  /**
   * Startup recovery (T6.1 / D-8): the decks keep rolling while the daemon
   * is down, so a restart finds in-flight takes whose clips are still
   * recording. Adopt them — mark adoptedAt, report the fleet RECORDING,
   * persist take-adopted — so stop/verify/autostop operate on the real take
   * instead of orphaning it. A deck recording a clip name no in-flight take
   * owns is an orphan recording: surfaced (orphan-recording), never wrapped
   * in a new take (never duplicate). A take whose verify died mid-flight
   * stays FINALIZING and waits for the operator's re-verify.
   */
  async _adoptInFlight() {
    if (!this.takeManager) return;
    const inFlight = [...this.takeManager.takes.values()]
      .filter((t) => t.status === TAKE_STATUS.RECORDING || t.status === TAKE_STATUS.FINALIZING);
    const recordings = [];
    for (const session of this.sessions.values()) {
      try {
        const rec = await session.getRecord();
        if (rec && rec.recording === true) {
          recordings.push({ uid: this._uid(session), clipName: rec.clipName ?? null });
        }
      } catch { /* unreadable at adoption: the take stays as replayed */ }
    }
    const strip = (n) => (typeof n === 'string' ? n.replace(/\.mp4$/i, '') : null);
    let adopted = 0;
    for (const take of inFlight) {
      const names = new Set(take.decks.map((d) => strip(d.commandedClip ?? d.expectedFile)).filter(Boolean));
      const matched = recordings.filter((r) => r.clipName && names.has(strip(r.clipName)));
      if (matched.length === 0) continue;
      take.adoptedAt = new Date().toISOString();
      adopted += 1;
      this.emit('fleet-event', { type: 'take-adopted', takeName: take.takeName, decks: matched.map((m) => m.uid) });
      await this._auditDecision('take-adopted', { takeName: take.takeName, decks: matched.map((m) => m.uid) }, 'daemon:adoption');
    }
    const owned = new Set();
    for (const take of inFlight) for (const d of take.decks) owned.add(strip(d.commandedClip ?? d.expectedFile));
    const orphans = recordings.filter((r) => !r.clipName || !owned.has(strip(r.clipName)));
    if (orphans.length > 0) {
      this.emit('fleet-event', { type: 'orphan-recording', decks: orphans.map((o) => o.uid), clipNames: orphans.map((o) => o.clipName) });
      await this._auditDecision('orphan-recording', { decks: orphans.map((o) => o.uid), clipNames: orphans.map((o) => o.clipName) }, 'daemon:adoption');
    }
    if (adopted > 0) this._setFleetMode('RECORDING');
  }

  /**
   * Startup adoption of takes still rolling while the daemon was down
   * (T6.1 / D-8). Two matching passes, in order:
   *  1. Clip-name match — a deck that reports its recording clip name
   *     (the fake deck does; real fw 9.0.2 does NOT: GET
   *     /transports/0/record answers {recording:true} only, findings §20)
   *     matches the in-flight take whose commanded clips own that name.
   *  2. Event-log inference fallback (review 2026-12-29, finding 1) — when
   *     no deck names its clip, exactly ONE in-flight take exists, and every
   *     recording deck is a participant of it: adopt it. The decks are
   *     rolling, the only candidate take is the one they rolled; nothing is
   *     guessed. Two+ candidates with nameless decks never adopt: the take
   *     cannot be told apart, and the operator resolves it (fleet STOP, then
   *     the orphan event names the decks).
   * Decks recording a clip no in-flight take owns are orphans: surfaced
   * (orphan-recording), never wrapped in a new take.
   */
  async _adoptInFlight() {
    if (!this.takeManager) return;
    const inFlight = [...this.takeManager.takes.values()]
      .filter((t) => t.status === TAKE_STATUS.RECORDING || t.status === TAKE_STATUS.FINALIZING);
    const recordings = [];
    for (const session of this.sessions.values()) {
      try {
        const rec = await session.getRecord();
        if (rec && rec.recording === true) {
          recordings.push({ uid: this._uid(session), clipName: rec.clipName ?? null });
        }
      } catch { /* unreadable at adoption: the take stays as replayed */ }
    }
    const strip = (n) => (typeof n === 'string' ? n.replace(/\.mp4$/i, '') : null);
    const named = recordings.filter((r) => r.clipName);
    const adoptedNames = new Set();
    let adopted = 0;
    for (const take of inFlight) {
      const names = new Set(take.decks.map((d) => strip(d.commandedClip ?? d.expectedFile)).filter(Boolean));
      const matched = named.filter((r) => names.has(strip(r.clipName)));
      if (matched.length === 0) continue;
      take.adoptedAt = new Date().toISOString();
      adopted += 1;
      for (const m of matched) adoptedNames.add(strip(m.clipName));
      this.emit('fleet-event', { type: 'take-adopted', takeName: take.takeName, decks: matched.map((m) => m.uid) });
      await this._auditDecision('take-adopted', { takeName: take.takeName, decks: matched.map((m) => m.uid) }, 'daemon:adoption');
    }
    // Fallback (finding 1): nameless decks + exactly one in-flight take +
    // every recording deck is a participant → adopt that take.
    if (named.length === 0 && recordings.length > 0 && inFlight.length === 1) {
      const take = inFlight[0];
      const participants = new Set(take.decks.map((d) => d.uniqueId));
      if (recordings.every((r) => participants.has(r.uid))) {
        take.adoptedAt = new Date().toISOString();
        adopted += 1;
        this.emit('fleet-event', { type: 'take-adopted', takeName: take.takeName, decks: recordings.map((r) => r.uid), via: 'event-log-inference' });
        await this._auditDecision('take-adopted', { takeName: take.takeName, decks: recordings.map((r) => r.uid), via: 'event-log-inference' }, 'daemon:adoption');
        this.log.info('adoption', `in-flight take adopted by event-log inference (decks report no clip name on this firmware): ${take.takeName}`, { takeName: take.takeName });
      }
    }
    const owned = new Set();
    for (const take of inFlight) for (const d of take.decks) owned.add(strip(d.commandedClip ?? d.expectedFile));
    // Orphan classification: a named clip no take owns, or — when no take was
    // adopted by any pass — a nameless recording deck that inference did not
    // claim either (two+ candidates, or a participant mismatch).
    const orphanDecks = recordings.filter((r) => {
      if (r.clipName) return !owned.has(strip(r.clipName)) && !adoptedNames.has(strip(r.clipName));
      return adopted === 0;
    });
    if (orphanDecks.length > 0) {
      this.emit('fleet-event', { type: 'orphan-recording', decks: orphanDecks.map((o) => o.uid), clipNames: orphanDecks.map((o) => o.clipName) });
      await this._auditDecision('orphan-recording', { decks: orphanDecks.map((o) => o.uid), clipNames: orphanDecks.map((o) => o.clipName) }, 'daemon:adoption');
    }
    if (adopted > 0) this._setFleetMode('RECORDING');
  }

  /** Immutable snapshot for GET /api/state and WS subscribers. */
  snapshot() {
    return {
      fleetMode: this.fleetMode,
      mode: this.mode,
      fleetSpeedPct: this.fleetSpeedPct,
      generatedAt: new Date().toISOString(),
      decks: [...this.sessions.values()].map((s) => ({ ...s.snapshot(), solo: this.isSolo(s), autoFleet: this.isAutoFleet(s) })),
      tc: this.monitor.snapshot(),
      take: this.takeManager ? (this.takeManager.activeTake ? { ...this.takeManager.activeTake } : null) : null,
      loaded: this.loaded,
      tags: this.tagManager ? this.tagManager.snapshot() : null,
      match: { ...this.matchState },
      autoStop: this.autoStopSnapshot(),
      tcMasterDeckId: this.tcMasterDeckId,
      // Review finding 3: master-abort tier visibility. `tcMaster.active` is
      // true only when the configured master resolves to a live deck;
      // `reason` names why the D-1 master tier cannot fire when it is not.
      // The fallbacks (record proceeds, tags anchor to the first roster
      // deck) are deliberate and warned — see _tcMasterStatus.
      tcMaster: this._tcMasterStatus(),
      settings: { tagLabels: this.tagLabels, preRollSec: this.preRollSec },
      // R-42 / T6.2: the visible STILL RECORDING state — decks whose stop
      // failed retries; null once a clean stop clears it.
      stopFailure: this._stopFailures.size > 0
        ? { uniqueIds: [...this._stopFailures.keys()], failures: [...this._stopFailures.values()] }
        : null,
    };
  }

  _setFleetMode(next) {
    if (this.fleetMode === next) return;
    this.fleetMode = next;
    this.emit('fleet-mode', { fleetMode: next });
  }

  // ---- Pre-take gate (T2.3, tiered per D-1 / R-41) ----

  /**
   * Run the pre-take gate over `participants`.
   *
   * Steady state: monitor freshness (< STEADY_FRESHNESS_MS since last verified
   * lockstep) + every participant healthy on the last sample.
   * Cold start / after fault / after idle (or never-fresh monitor): the full
   * two-sample gate `fullGateGapMs` apart — advancing + lockstep on both.
   *
   * Tiered failure (D-1): TC master bad → abort (override available);
   * participant (slave) bad → proceed, take marked DEGRADED k/n at creation;
   * spread bad → abort by default, override proceeds degraded.
   *
   * @param {{participants: DeckSession[], coldStart?: boolean, override?: boolean,
   *          fullGateGapMs?: number}} opts
   * @returns {Promise<{verdict: 'proceed'|'abort', mode: 'freshness'|'full', degraded: boolean,
   *   badDecks: string[], spreadSec: number|null, overrideUsed: boolean, reason: string|null}>}
   */
  async runPreTakeGate({ participants, coldStart = false, override = false, fullGateGapMs = FULL_GATE_GAP_MS } = {}) {
    if (!Array.isArray(participants) || participants.length === 0) {
      throw new Error('gate requires at least one participant');
    }
    let mode;
    let badDecks = [];
    let spreadSec = null;

    if (!coldStart && this.monitor.isFresh(STEADY_FRESHNESS_MS)) {
      mode = 'freshness';
      const snap = this.monitor.snapshot();
      badDecks = participants
        .filter((s) => {
          const e = snap.decks.find((d) => d.uniqueId === this._uid(s));
          return !e || e.health !== HEALTH.OK;
        })
        .map((s) => this._uid(s));
      // Participant-scoped (finding 5): the spread measures the decks this
      // take rolls on. A solo deck with a diverged chain must not poison the
      // verdict — the health filter mirrors sampleOnce (OK/UNKNOWN count).
      spreadSec = lockstepSpreadSec(participants.map((s) => {
        const e = snap.decks.find((d) => d.uniqueId === this._uid(s));
        const readable = e && (e.health === HEALTH.OK || e.health === HEALTH.UNKNOWN);
        return { seconds: readable ? e.seconds : null };
      }));
    } else {
      mode = 'full';
      const { first, second } = await this.monitor.sampleTwice({ gapMs: fullGateGapMs });
      const byUid = (results) => new Map(results.map((r) => [r.uniqueId, r]));
      const f = byUid(first.results);
      const s2 = byUid(second.results);
      badDecks = [];
      for (const p of participants) {
        const uid = this._uid(p);
        const a = f.get(uid);
        const b = s2.get(uid);
        const readable = (e) => e && (e.health === HEALTH.OK || e.health === HEALTH.UNKNOWN);
        const advancing = a && b && a.seconds !== null && b.seconds !== null && b.seconds > a.seconds;
        if (!readable(a) || !readable(b) || !advancing) badDecks.push(uid);
      }
      // Participant-scoped (finding 5): sampleTwice samples every session
      // including solo decks; the gate's spread is over the take's decks only.
      const participantUids = new Set(participants.map((s) => this._uid(s)));
      spreadSec = lockstepSpreadSec(
        second.results
          .filter((r) => participantUids.has(r.uniqueId))
          .map((r) => ({
            seconds: r.health === HEALTH.OK || r.health === HEALTH.UNKNOWN ? r.seconds : null,
          }))
      );
    }

    const toleranceSec = this.monitor.toleranceSec;
    const masterUid = this.tcMasterDeckId;
    const masterBad = masterUid ? badDecks.includes(masterUid) : false;
    const slaveBad = badDecks.filter((u) => u !== masterUid);
    const spreadBad = spreadSec !== null && spreadSec > toleranceSec;

    // Review finding 3: the master-abort tier is only meaningful when the
    // configured master resolves to a live deck. An unconfigured (shipped
    // default) or stale master id silences the tier — that silence is
    // logged and rides in the gate result, never taken quietly. The gate
    // still proceeds: this warns, it does not refuse (Kevin, 2026-12-23).
    const masterStatus = this._tcMasterStatus();
    if (!masterStatus.active) {
      this.log.warn('gate', `TC master tier inactive — ${masterStatus.reason}; the D-1 master-abort tier cannot fire this roll`, { tcMasterDeckId: this.tcMasterDeckId });
    }

    const result = {
      mode,
      badDecks,
      spreadSec,
      overrideUsed: false,
      reason: null,
      degraded: false,
      verdict: 'proceed',
      masterTier: masterStatus.active ? 'active' : `inactive (${masterStatus.reason})`,
    };
    // R-48 / T6.4: record-start capacity guard, checked before TC health —
    // a full card is a reason not to roll regardless of clock health. An
    // unreadable storage plane never blocks: the storage watch already flags
    // what it can see, and the guard does not guess.
    const lowDecks = [];
    for (const p of participants) {
      const secs = this._remainingRecordTimeSec(p);
      if (secs !== null && secs < RECORD_START_MIN_REMAINING_SEC) {
        lowDecks.push(`${this._uid(p)} (${Math.round(secs / 60)} min)`);
      }
    }
    if (lowDecks.length > 0) {
      result.verdict = 'abort';
      result.reason = `record target low: ${lowDecks.join(', ')} below ${RECORD_START_MIN_REMAINING_SEC} s (R-48)`;
      return result;
    }
    if (masterBad && !override) {
      result.verdict = 'abort';
      result.reason = `TC master ${masterUid} unreadable/frozen/offline (D-1: abort; override available)`;
      return result;
    }
    if (spreadBad && !override) {
      result.verdict = 'abort';
      result.reason = `TC spread ${(spreadSec * 1000).toFixed(0)} ms > tolerance ${(toleranceSec * 1000) | 0} ms (silent-desync signature; override available)`;
      return result;
    }
    if (masterBad || spreadBad) result.overrideUsed = true;
    if (slaveBad.length > 0 || masterBad || spreadBad) {
      result.degraded = true;
      if (!result.reason) {
        result.reason = `proceeding DEGRADED ${participants.length - slaveBad.length}/${participants.length} (bad: ${slaveBad.join(', ') || masterUid})`;
      }
    }
    return result;
  }

  // ---- Fan-out record / stop (T2.2) ----

  /**
   * Fleet record-all: gate → issue record with explicit clipName
   * (`{takeName}_{mac4}`, D-9) concurrently → confirm roll per deck by
   * polling (ack ≠ rolling) → create the take record. Partial-failure policy
   * (b): healthy decks roll; failed decks are flagged, never abort the take.
   * A take that rolls opens with an automatic 'Start' tag (clip-selector
   * convenience); the tag is best effort — failure surfaces as tag-error.
   *
   * @param {{event?: string, round?: string|number, match?: string|number, take?: string|number,
   *          commandedDurationSec?: number|null, coldStart?: boolean, overrideGates?: boolean,
   *          perDeckTimeoutMs?: number, fullGateGapMs?: number}} opts
   *   event/round/match/take default to the current matchState (Fleet Control
   *   card / FMS context); an explicit value overrides the default.
   */
  async recordAll(opts) {
    if (this._recordInFlight) {
      throw new Error('fleet operation in progress — a record roll is already underway; wait for it to settle');
    }
    this._recordInFlight = true;
    try {
      return await this._recordAllLocked(opts);
    } finally {
      this._recordInFlight = false;
    }
  }

  /** The roll body; recordAll holds the fleet-level serialization lock around it. */
  async _recordAllLocked(opts) {
    const {
      event = this.matchState.event,
      round = this.matchState.round,
      match = this.matchState.match,
      take = this.matchState.take,
      commandedDurationSec = null,
      coldStart = false,
      overrideGates = false,
      perDeckTimeoutMs = DEFAULT_DECK_TIMEOUT_MS,
      fullGateGapMs = FULL_GATE_GAP_MS,
      dryRun = false,
    } = opts || {};
    if (!event) throw new Error('recordAll requires an event name — set settings.eventName/eventId (Fleet Control card or SET modal)');
    if (this.fleetMode === 'RECORDING') throw new Error('fleet is already RECORDING');
    // Finding 8: REC over a live playback is refused by the daemon, not just
    // hidden by the UI — recording mid-PLAYING would stomp the take's clips.
    if (this.fleetMode === 'PLAYING') throw new Error(`cannot record while ${this.fleetMode} — stop playback first`);
    if (!this.takeManager) {
      throw new Error('recordAll requires an eventStore+eventId (persistence is not optional, R-43)');
    }
    // dryRun: read-only gate probe — no rejoin, no take, no deck command.
    if (!dryRun) await this._rejoinAutoFleet('record'); // R-29: record-start synchronizes
    const participants = this._participants();
    if (participants.length === 0) throw new Error('no decks in roster');

    const gateT0 = Date.now();
    const gate = await this.runPreTakeGate({ participants, coldStart, override: overrideGates, fullGateGapMs });
    // Audit trail: every gate run persists its verdict — aborts included,
    // because "why did REC refuse" is the question the event answers after
    // the fact, when no listener was connected. Probes are deliberate and
    // answered synchronously, so they stay out of the decision log.
    if (!dryRun) await this._auditDecision('gate-verdict', {
      verdict: gate.verdict,
      mode: gate.mode ?? null,
      reason: gate.reason ?? null,
      badDecks: gate.badDecks ?? [],
      degraded: gate.degraded ?? false,
      durationMs: Date.now() - gateT0,
      context: { event, round, match, take },
    }, opts?.actor ?? 'daemon');
    if (dryRun) {
      // Per-deck tiers (D-1): master vs slave vs spread, straight from the
      // gate — the probe answers "would REC roll, and which deck is bad"
      // without the hazard of a live POST recording when the gate passes.
      const masterUid = this.tcMasterDeckId;
      return {
        dryRun: true,
        ok: gate.verdict === 'proceed',
        gate,
        tiers: {
          master: masterUid ?? null,
          masterBad: masterUid ? gate.badDecks.includes(masterUid) : false,
          slaveBad: gate.badDecks.filter((u) => u !== masterUid),
          spreadBad: gate.spreadSec !== null && gate.spreadSec > this.monitor.toleranceSec,
        },
        take: null,
        results: [],
      };
    }
    if (gate.verdict !== 'proceed') {
      this.emit('fleet-event', { type: 'gate-abort', gate });
      return { ok: false, gate, take: null, results: [] };
    }

    const takeRecord = await this.takeManager.createTake({
      event, round, match, take,
      participants: participants.map((s) => ({ uniqueId: this._uid(s), name: s.state.name })),
      gate,
      commandedDurationSec,
    });
    // The next fleet REC is the next take in this match (take 1 is the first).
    if (take === this.matchState.take) this.matchState.take += 1;

    // Issue concurrently: one in-flight command per deck (architecture §1.1).
    const settled = await Promise.allSettled(
      participants.map(async (session) => {
        const uid = this._uid(session);
        const clipName = deckClipName(takeRecord.takeName, uid);
        const r = await withTimeout(session.record(clipName), perDeckTimeoutMs, `record ${clipName}`);
        return { uniqueId: uid, rolled: r.rolled, rollMs: r.ms };
      })
    );
    const results = settled.map((r, i) => (
      r.status === 'fulfilled'
        ? r.value
        : { uniqueId: this._uid(participants[i]), rolled: false, error: r.reason?.message ?? String(r.reason) }
    ));
    await this.takeManager.markRollResults(takeRecord.takeName, results);

    // Roll-time disk stamp (field round 13): the workingset coordinate of the
    // disk each deck was actually recording to, read right after the roll
    // confirms. Best effort per deck — a deck that does not answer /media
    // stays unstamped; nothing is guessed.
    const diskStamped = await Promise.allSettled(
      participants.map(async (session, i) => {
        if (!results[i]?.rolled) return null;
        const disk = await this._readActiveDisk(this._uid(session));
        return disk ? { uniqueId: this._uid(session), disk } : null;
      })
    );
    await this.takeManager.markDiskResults(
      takeRecord.takeName,
      diskStamped.filter((r) => r.status === 'fulfilled').map((r) => r.value).filter(Boolean)
    );

    const rolledCount = results.filter((r) => r.rolled).length;
    if (rolledCount > 0) {
      this._setFleetMode('RECORDING');
      this.loaded = null; // a new recording supersedes any loaded tag state
      // Every recording that rolls opens with a 'Start' tag on the new take.
      // Best effort: the take is already rolling, so a tag failure (master
      // silent, etc.) is reported as tag-error and never aborts the take.
      try {
        await this._captureStartTag(takeRecord);
      } catch (e) {
        this.emit('tag-error', { takeName: takeRecord.takeName, error: e.message });
      }
    } else {
      // Review finding 2: zero decks rolled — the take never became a
      // recording. Mark it ABORTED (terminal, persisted like every other
      // take transition) so it never shadows the next real take:
      // activeTake, stopAll, auto-stop, and tag anchoring all key off take
      // status. fleetMode stays put (IDLE — a RECORDING fleet was refused
      // before the roll), and no Start tag is captured for a dead take.
      const firstError = results.find((r) => r.error)?.error ?? null;
      const reason = `no deck confirmed the roll (${results.length} participant${results.length === 1 ? '' : 's'}${firstError ? `; first failure: ${firstError}` : ''})`;
      await this.takeManager.abortTake(takeRecord.takeName, reason);
    }
    this.emit('fleet-event', { type: 'record-all', take: takeRecord.takeName, results, gate });
    return {
      ok: rolledCount > 0,
      gate,
      take: { ...takeRecord },
      results,
      rolledCount,
      failedCount: results.length - rolledCount,
    };
  }

  /**
   * Fleet stop-all. R-31: stop applies to EVERY deck, solo or not — this path
   * must never filter participants. Verifies each stop by readback; decks that
   * did not verify are flagged STILL RECORDING (escalation/alarm is M6/T6.2,
   * R-42 — never leave a deck recording). Finalizes the active take; post-take
   * verify runs async and never blocks this call.
   */
  /**
   * Seconds of record time left on a deck's active record target, or null
   * when the storage plane is unreadable. The capacity guard reads this; the
   * storage watch (600 s alert) reads the same field.
   */
  _remainingRecordTimeSec(session) {
    const ws = session.state?.media?.workingset;
    if (!Array.isArray(ws)) return null;
    const entry = ws.find((e) => e && e.activeDisk) ?? ws[0] ?? null;
    const secs = entry?.remainingRecordTime;
    return Number.isFinite(secs) ? secs : null;
  }

  /**
   * Fleet conformance audit (R-46): read each deck's `configuration` and
   * compare it against the fleet profile — read-only, never automatic: the
   * report is the deliverable and every write path stays behind the R-46
   * never-do list. Per-deck expected TC input: the roster's declared
   * `tcInput` when present, else the TC role default (master internal,
   * chain slaves external); a mismatch fails until the intent is declared.
   * The deckid confirm: the unique id IS the deck MAC in hex form and the
   * clip-name mac4 suffix derives from it (naming.js).
   * @param {{profile?: object}} [opts] profile override (tests)
   * @returns {Promise<{pass: boolean, decks: object[]}>}
   */
  async conformanceAudit(opts = {}) {
    const profile = opts.profile ?? FLEET_PROFILE;
    const decks = [];
    for (const session of this.sessions.values()) {
      const uid = this._uid(session);
      const entry = { uniqueId: uid, name: session.state.name ?? null, checks: [], notes: [], pass: true };
      let cfg = null;
      try {
        cfg = await session.getConfiguration();
      } catch (e) {
        entry.pass = false;
        entry.checks.push({ field: 'configuration', expected: 'readable', actual: `unreadable: ${e.message}`, ok: false });
      }
      if (cfg) {
        const expected = this._expectedTcInput(uid);
        const pinned = [
          ['file format', profile.fileFormat, cfg['file format']],
          ['video input', profile.videoInput, cfg['video input']],
          ['timecode output', profile.timecodeOutput, cfg['timecode output']],
          ['timecode preference', profile.timecodePreference, cfg['timecode preference']],
          ['timecode input', expected.value, cfg['timecode input']],
        ];
        let tcCheck = null;
        for (const [field, want, got] of pinned) {
          const ok = got === want;
          const check = { field, expected: want, actual: got ?? null, ok };
          entry.checks.push(check);
          if (field === 'timecode input') tcCheck = check;
          if (!ok) entry.pass = false;
        }
        // Fields the profile pins only when the deck reports them (fakes and
        // older firmware omit some; absence is not a mismatch).
        for (const field of ['append timestamp', 'record trigger']) {
          const want = profile[field === 'append timestamp' ? 'appendTimestamp' : 'recordTrigger'];
          if (cfg[field] !== undefined && want !== undefined && cfg[field] !== want) {
            entry.checks.push({ field, expected: want, actual: cfg[field], ok: false });
            entry.pass = false;
          }
        }
        if (tcCheck && !tcCheck.ok && !expected.declared) {
          entry.notes.push('TC input mismatched and intent undeclared: declare tcInput in settings decks[] to pin it');
        } else if (tcCheck && !expected.declared) {
          entry.notes.push('TC input intent undeclared (role default matched): declare tcInput in settings decks[] to pin it');
        }
      }
      // The deckid confirm: unique id carries the deck MAC — bare 12 hex
      // digits on real decks, colon-separated on the fake fleet; both are
      // MAC form and mac4 derives from either (naming.js strips non-hex).
      const macForm = /^(?:[0-9a-f]{12}|(?:[0-9a-f]{2}:){5}[0-9a-f]{2})$/i.test(uid);
      entry.checks.push({ field: 'unique id (MAC hex form)', expected: '12 hex digits', actual: uid, ok: macForm });
      if (!macForm) entry.pass = false;
      else entry.notes.push(`mac4 = ${mac4FromUniqueId(uid)} — clip names carry it as the deck suffix`);
      decks.push(entry);
    }
    return { pass: decks.every((d) => d.pass), decks };
  }

  /** Expected TC input for a deck: declared intent wins over the role default. */
  _expectedTcInput(uid) {
    const declared = this.roster.find((e) => e.uniqueId === uid)?.tcInput ?? null;
    if (declared) return { value: declared, declared: true };
    return { value: uid === this.tcMasterDeckId ? 'internal' : 'external', declared: false };
  }

  /**
   * Guarded fleet-format maintenance (R-55): operator-invoked, typed
   * confirmation, IDLE-only (never during a take), two-step token format per
   * deck. Deliberately outside R-46's never-do list — that governs automatic
   * writes, this is human action — but logged like any decision: the audit
   * event carries every deck's outcome. Clip clearing is inherent to format;
   * tag lists reset with the next event context (a fresh eventId), never by
   * clearing persisted tags — destructive data is not automated.
   * @param {{confirm?: string, filesystem?: string, volume?: string}} opts
   */
  async maintenanceFormat({ confirm, filesystem = 'exFAT', volume = 'HYPERDECK', actor = 'daemon' } = {}) {
    if (confirm !== 'FORMAT') {
      throw new Error('maintenanceFormat requires confirm: "FORMAT" (typed confirmation, R-55)');
    }
    if (this.fleetMode !== 'IDLE') {
      throw new Error(`maintenanceFormat refuses outside IDLE (fleet is ${this.fleetMode}) — never during a take`);
    }
    // fleetMode is a fleet-level rollup: a solo deck recording through
    // deckControl never moves it off IDLE, and a failed stop leaves the
    // alarm state honest while the mode may still read IDLE. Any deck that
    // is rolling — or whose last stop failed — blocks the format: clip
    // clearing is inherent to format and destructive data is never automated.
    const rolling = [...this.sessions.values()].filter((s) => {
      const uid = this._uid(s);
      return s.state.recording === true || this._stopFailures.has(uid);
    });
    if (rolling.length > 0) {
      const names = rolling.map((s) => this._deckName(this._uid(s))).join(', ');
      throw new Error(`maintenanceFormat refuses while a deck is recording or has an unresolved stop failure: ${names}`);
    }
    // The Ethernet protocol whitelist (bmd-hyperdeck.md, Formatting):
    // `prepare: {exFAT/HFS+}` — case-exact literals; the deck rejects the
    // REST API's `ExFAT`/`HFS` spelling on this wire. Validate before the
    // two-step token exchange: a bad value fails here, not deck-by-deck.
    if (!FORMAT_FILESYSTEMS.includes(filesystem)) {
      throw new Error(`maintenanceFormat: filesystem must be one of ${FORMAT_FILESYSTEMS.join(' | ')} (case-exact Ethernet literals), got ${JSON.stringify(filesystem)}`);
    }
    // The volume rides the command as `name: {volume}` — the deck would take
    // a control char or a ':' (which terminates the parameter value) at the
    // worst possible moment. Same fail-early rule.
    if (typeof volume !== 'string' || volume.length === 0 || volume.length > 64 || /[\u0000-\u001f\u007f-\u009f:]/.test(volume)) {
      throw new Error('maintenanceFormat: volume must be a non-empty name of 1–64 characters, no control characters, no ":" (Ethernet `name:` value)');
    }
    const results = [];
    for (const session of this.sessions.values()) {
      const uid = this._uid(session);
      const entry = { uniqueId: uid, name: session.state.name ?? null, prepared: false, confirmed: false, error: null };
      try {
        // The slot id is 1-based (`slot id: {n}`, no slot 0): slot id N is
        // working-set index N-1 (empirical findings §17). Derive it from the
        // deck's own active-disk read — never guess.
        const activeIndex = session.state?.media?.activeIndex;
        if (!Number.isInteger(activeIndex) || activeIndex < 0) {
          throw new Error(`no active disk slot on ${this._deckName(uid)} — cannot derive the slot id (refresh storage first)`);
        }
        const token = await session.formatPrepare(activeIndex + 1, { filesystem, volume });
        if (!token) throw new Error('prepare returned no token');
        entry.prepared = true;
        await session.formatConfirm(token);
        entry.confirmed = true;
      } catch (e) {
        entry.error = e.message ?? String(e);
      }
      results.push(entry);
    }
    await this._auditDecision('fleet-format', { results, filesystem, volume }, actor);
    this.emit('fleet-event', { type: 'fleet-format', results });
    return { ok: results.every((r) => r.confirmed), results };
  }

  async stopAll({ perDeckTimeoutMs = DEFAULT_DECK_TIMEOUT_MS, verifyDelayMs = 4000, actor = 'daemon' } = {}) {
    this._stopWatcher();
    const stopT0 = Date.now();
    const sessions = [...this.sessions.values()]; // everyone — no solo filter (R-31)
    const results = new Map();
    // Concurrent fan-out (finding 15): one slow or hung deck must not delay
    // the stop of healthy ones. _stopDeckOnce stays the unit — per-deck
    // timeout, retry, escalation, and result shape are unchanged.
    const settled = await Promise.all(sessions.map(async (session) => {
      const uid = this._uid(session);
      try {
        return await this._stopDeckOnce(session, perDeckTimeoutMs);
      } catch (e) {
        return { uniqueId: uid, stopped: false, error: e.message ?? String(e) };
      }
    }));
    for (const r of settled) results.set(r.uniqueId, r);
    // R-42: bounded retries before the alarm — a transient refusal (deck busy
    // finalizing, findings §15) gets a second chance; a persistent one must
    // escalate loudly rather than sit in a toast nobody saw.
    let attempts = 1;
    for (let i = 0; i < STOP_RETRY_ATTEMPTS; i++) {
      const failed = [...results.values()].filter((r) => r.stopped !== true);
      if (failed.length === 0) break;
      attempts += 1;
      // Lagging decks retry concurrently too (finding 15).
      const retried = await Promise.all(failed.map(async (r) => {
        const session = sessions.find((s) => this._uid(s) === r.uniqueId);
        if (!session) return r;
        try {
          return await this._stopDeckOnce(session, perDeckTimeoutMs);
        } catch (e) {
          return { ...r, stopped: false, error: e.message ?? String(e) };
        }
      }));
      for (const r of retried) results.set(r.uniqueId, r);
    }
    const list = [...results.values()];
    const stillRecording = list.filter((r) => r.stopped !== true).map((r) => r.uniqueId);
    if (stillRecording.length > 0) {
      this.emit('fleet-event', { type: 'still-recording', uniqueIds: stillRecording });
      // Escalation is a decision: persist it too (task-22) — a WS-only alarm
      // vanishes the moment the last client disconnects.
      await this._auditDecision('still-recording', { uniqueIds: stillRecording, durationMs: Date.now() - stopT0 }, actor);
      // R-42 / T6.2: retries exhausted → alarm. Persisted like the flag, on
      // the deck cards as the visible STILL RECORDING state (snapshot).
      const failures = stillRecording.map((uid) => {
        const r = results.get(uid);
        return { uniqueId: uid, attempts, lastError: r?.error ?? null, at: new Date().toISOString() };
      });
      for (const f of failures) this._stopFailures.set(f.uniqueId, f);
      this.log.error('stop', `STILL RECORDING after ${attempts} stop attempts: ${stillRecording.join(', ')}`, { failures });
      this.emit('fleet-event', { type: 'stop-failure-alarm', uniqueIds: stillRecording, attempts, failures });
      await this._auditDecision('stop-failure-alarm', { uniqueIds: stillRecording, attempts, failures, durationMs: Date.now() - stopT0 }, actor);
    } else if (this._stopFailures.size > 0) {
      this._stopFailures.clear(); // a clean stop clears the visible alarm state
    }
    // D-2/R-47: bounded playranges are cleared after play — a stop ends the
    // play, so clear here too (best effort; next playTake re-bounds anyway).
    await this.clearPlayRanges().catch(() => {});

    const active = this.takeManager?.activeTake;
    if (active) {
      await this.takeManager.finalize(active.takeName, { commandedDurationSec: active.commandedDurationSec, verifyDelayMs });
    }
    this.loaded = null;
    // Honest mode (finding 16): a failed stop means a deck may still be
    // rolling — do not claim IDLE. The STILL RECORDING alarm state
    // (_stopFailures → snapshot.stopFailure) carries the truth until a clean
    // stop clears it; a clean stop is the only path back to IDLE.
    if (stillRecording.length === 0) this._setFleetMode('IDLE');
    this.emit('fleet-event', { type: 'stop-all', results: list, stillRecording });
    return { results: list, stillRecording };
  }

  /**
   * One stop attempt against a deck: the stop endpoint halts recording AND
   * playback, both sides verified by readback; preview restore brings the
   * `display` TC back to the live chain (findings §14). A failed preview is
   * flagged in the result, never fatal (policy (b)).
   */
  async _stopDeckOnce(session, perDeckTimeoutMs) {
    const uid = this._uid(session);
    const r = await withTimeout(session.stop(), perDeckTimeoutMs, `stop ${uid}`);
    const pb = await withTimeout(session.stopPlayback(), perDeckTimeoutMs, `stopPlayback ${uid}`)
      .catch(() => ({ stopped: null }));
    const pv = await withTimeout(session.previewEnable(true), perDeckTimeoutMs, `preview ${uid}`)
      .then(() => true)
      .catch(() => false);
    return { uniqueId: uid, stopped: r.stopped, playbackStopped: pb.stopped, previewRestored: pv };
  }

  // ---- Seek / play / speed (M3, T3.1–T3.4) ----

  /**
   * Build a fresh TC→timeline map for one deck (R-08 normalization).
   * The map is piecewise-linear over the deck's clip table (inTimecode ↔
   * timelineIn pairs — the only bridge between chain TC and timeline frames;
   * findings §1/§5). Clip tables go stale after every recording (timeline
   * rebuild, findings §11) → rebuild before every fleet seek. The goto itself
   * rides the Ethernet plane (the only frame-exact one) and is verified by
   * readback; the map only converts coordinates.
   * @param {DeckSession} session
   * @param {Array} [clips] optional pre-fetched clip table (reused by callers
   *   that already waited for a specific clip to appear)
   * @returns {Promise<import('../shared/position-map.js').TcTimelineMap>}
   */
  async _buildMap(session, clips = null) {
    const fps = await session.getFps();
    const table = clips ?? (await session.getTimeline());
    return new TcTimelineMap({ clips: table, fps });
  }

  /**
   * Wait until a deck's /timelines/0 publishes a fully usable entry for this
   * deck's take clip; return {entry, maxTl} (maxTl = the table's timeline
   * end). Bench 2026-12-08 (slave decks): the timeline rebuild publishes the
   * clip entry (inTimecode + frameCount) BEFORE assigning timelineIn — a map
   * built from that partial table skips the entry and TC lookups fall through
   * to the stale table end (in == out). The entry's own timelineIn is also
   * the only reliable in-point: the take clip does NOT necessarily land at
   * the timeline end (bench: the newest take sat mid-table — timeline order
   * is not chronological), and the fleet-wide startTc is not this deck's
   * clip in-TC (decks roll up to 1 s apart).
   *
   * Match: inTimecode === deck.startTc (verified equal to the /clips
   * startTimecode on all four bench decks) + frameCount when known + finite
   * timelineIn. Most recent placement wins among matches. Fails loudly at
   * the timeout (policy b: per deck).
   */
  async _waitTakeClip(session, deckEntry, { timeoutMs = 15000, pollMs = 400 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const clips = await session.getTimeline();
      const matches = clips.filter((c) =>
        c.inTimecode === deckEntry.startTc &&
        (deckEntry.frameCount == null || c.frameCount === deckEntry.frameCount) &&
        Number.isFinite(c.timelineIn));
      if (matches.length > 0) {
        const entry = matches.reduce((a, b) => (b.timelineIn > a.timelineIn ? b : a));
        const maxTl = clips.reduce(
          (m, c) => (Number.isFinite(c.timelineIn) ? Math.max(m, c.timelineIn + (c.frameCount || 0)) : m), 0);
        return { entry, maxTl };
      }
      if (Date.now() > deadline) {
        throw new Error(`take clip not usable on /timelines/0 after ${timeoutMs} ms: ${deckEntry.commandedClip} (inTc ${deckEntry.startTc}, ${deckEntry.frameCount} fr)`);
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  /**
   * Fleet TC window for a take-scoped operation (Kevin 2026-12-24, from
   * prior-application experience: fleet TC setting only worked when every
   * deck held a valid TC inside its own clip). The largest common valid TC
   * range across the participating decks: lo = the LATEST clip-start TC,
   * hi = the EARLIEST clip-end TC (frames at the take's fps, chain-TC
   * domain). A target inside this window is valid inside every included
   * deck's clip, so all included decks receive the same TC and land on the
   * same content moment — no per-deck clamping divergence.
   *
   * Outlier exclusion (Kevin 2026-12-24): a deck whose clip start deviates
   * from the take's start TC (the anchor) by more than
   * FLEET_TC_WINDOW_TOLERANCE_SEC is NOT part of this fleet TC operation —
   * it is listed in `excluded` (name + offset + reason) and left out of
   * lo/hi. Inside the tolerance, starts are roll jitter and clamp; outside
   * it, the offset is a different recording moment (late join, anomaly) and
   * dragging the fleet into the clip would silently skip head content
   * (Kevin's example: a 32 s-late deck on a 00:02:45 take would skip ~20%
   * of three decks' clips — exclusion names the deck instead).
   *
   * lo > hi means the included decks' ranges do not overlap: no fleet-valid
   * TC exists and the caller must refuse loudly. Returns null when no deck
   * carries a usable start TC (nothing to window; callers keep their
   * un-windowed behavior).
   * @param {object} take the take record
   * @param {Array} sessions the participating DeckSessions
   * @returns {{lo: number, hi: number, fps: number, excluded: Array}|null}
   */
  _fleetTcWindow(take, sessions) {
    const fps = take.decks.find((d) => d.fps)?.fps ?? null;
    if (!fps) return null;
    const anchorFrames = tcToFrames(take.startTc, fps);
    const tolFrames = Math.round(FLEET_TC_WINDOW_TOLERANCE_SEC * fps);
    let lo = -Infinity;
    let hi = Infinity;
    let usable = 0;
    const excluded = [];
    for (const session of sessions) {
      const uid = this._uid(session);
      const deck = take.decks.find((d) => d.uniqueId === uid);
      if (!deck) continue;
      const startFrames = tcToFrames(deck.startTc, fps);
      if (startFrames === null) continue;
      if (anchorFrames !== null && Math.abs(startFrames - anchorFrames) > tolFrames) {
        const offsetSec = Math.abs(startFrames - anchorFrames) / fps;
        excluded.push({
          uniqueId: uid,
          name: this._deckName(uid),
          reason: `start TC ${deck.startTc} deviates ${offsetSec.toFixed(1)} s from the take start (tolerance ${FLEET_TC_WINDOW_TOLERANCE_SEC} s) — outside the fleet TC window`,
        });
        continue;
      }
      const frames = deck.frameCount
        ?? (take.commandedDurationSec ? Math.round(take.commandedDurationSec * fps) : null);
      lo = Math.max(lo, startFrames);
      if (frames) hi = Math.min(hi, startFrames + frames);
      usable += 1;
    }
    if (usable === 0) return null;
    return { lo, hi, fps, excluded };
  }

  /**
   * Fleet seek to an absolute timecode (the TC master's coordinate). Every
   * participant rebuilds its clip-table map (fresh read), converts TC →
   * timeline, clamps into bounds (D-22), then commands Ethernet `goto` — the
   * only frame-exact plane (findings §1) — and verifies the landing by
   * readback: the deck, not the arithmetic, is the source of truth. Policy
   * (b): one bad deck never blocks the others.
   *
   * @param {{tc: string, bounds?: {inFrames: number, outFrames: number}, tcWindow?: {lo: number, hi: number, fps: number}|null, skipUids?: Array, perDeckTimeoutMs?: number}} opts
   *   bounds clamps the target into the take (D-22: never fall through).
   *   tcWindow clamps the target into the fleet's largest common valid TC
   *   range (Kevin 2026-12-24): every deck then receives the same TC that is
   *   valid inside its own clip — no per-deck clamping divergence. An empty
   *   window (lo > hi) refuses loudly before any deck command.
   *   skipUids: window-excluded decks (from _fleetTcWindow.excluded) — they
   *   receive a result entry naming the reason and are NEVER commanded.
   */
  async seekFleet({ tc, bounds = null, tcWindow = null, skipUids = [], perDeckTimeoutMs = DEFAULT_DECK_TIMEOUT_MS } = {}) {
    if (!tc) throw new Error('seekFleet requires a target timecode');
    // Finding 8: seeking a busy fleet is refused by name — the UI never
    // offers it, and a goto over a rolling deck moves its chain TC mid-take
    // (D-21 covers tag-load; this is the command plane).
    if (this.fleetMode === 'RECORDING' || this.fleetMode === 'PLAYING') {
      throw new Error(`cannot seek while ${this.fleetMode} — fleet is busy`);
    }
    // Fleet TC window: clamp the target once, fleet-wide, before the fan-out.
    let effectiveTc = tc;
    let windowClamped = false;
    if (tcWindow) {
      if (tcWindow.lo > tcWindow.hi) {
        throw new Error(
          `fleet TC window empty — deck clip ranges do not overlap (lo ${formatFrames(tcWindow.lo, tcWindow.fps)} > hi ${formatFrames(tcWindow.hi, tcWindow.fps)}); no TC is valid across all decks`);
      }
      const targetFrames = tcToFrames(tc, tcWindow.fps);
      if (targetFrames === null) throw new Error(`TC "${tc}" unreadable`);
      const clamped = Math.min(Math.max(targetFrames, tcWindow.lo), tcWindow.hi);
      if (clamped !== targetFrames) {
        effectiveTc = formatFrames(clamped, tcWindow.fps);
        windowClamped = true;
      }
    }
    await this._rejoinAutoFleet('seek'); // R-29: seek-at-TC synchronizes
    const participants = this._participants();
    if (participants.length === 0) throw new Error('no participating decks (all solo?)');
    const settled = await Promise.allSettled(
      participants.map(async (session) => {
        const uid = this._uid(session);
        const skipped = skipUids.find((s) => s.uniqueId === uid);
        if (skipped) {
          // Window-excluded: named, reasoned, never commanded (policy b).
          return { uniqueId: uid, ok: false, excluded: true, error: skipped.reason };
        }
        const map = await withTimeout(this._buildMap(session), perDeckTimeoutMs, `map ${uid}`);
        let target = map.toTimeline(effectiveTc);
        if (target === null) throw new Error(`TC "${effectiveTc}" unreadable at ${uid}`);
        if (bounds) target = map.clamp(target, bounds.inFrames, bounds.outFrames);
        const landed = await withTimeout(session.gotoTimeline(target), perDeckTimeoutMs, `goto ${uid}`);
        const delta = landed.landed === null ? null : landed.landed - landed.commanded;
        return {
          uniqueId: uid,
          commanded: landed.commanded,
          landed: landed.landed,
          delta,
          // Frame-exact acceptance: the timeline readback equals the command.
          ok: landed.landed === landed.commanded,
        };
      })
    );
    const results = settled.map((r, i) => (
      r.status === 'fulfilled'
        ? r.value
        : { uniqueId: this._uid(participants[i]), ok: false, error: r.reason?.message ?? String(r.reason) }
    ));
    this.emit('fleet-event', { type: 'seek', tc: effectiveTc, requestedTc: tc, windowClamped, results });
    return { results, ok: results.every((r) => r.ok), failed: results.filter((r) => !r.ok), targetTc: effectiveTc, requestedTc: tc, windowClamped };
  }

  /**
   * Play one take fleet-wide (R-47/D-2: one take per PLAY, never crossing
   * into the next recording). Per deck: anchor → seek to the play in-point →
   * bound the playrange to the take → play at the fleet speed → verify the
   * play state by readback. Starts the end-of-playback watcher.
   *
   * The in-point is the loaded position when this play continues a READY
   * load (Kevin field report 2026-12-29: scrub the shuttle to a mid-clip TC,
   * press PLAY, and the fleet must start THERE — not at the clip head). The
   * loaded targetTc is converted through each deck's own clip map and
   * clamped into the take's [in, out] range (D-22); a deck that cannot
   * convert falls back to the clip head, named in the result (policy b).
   *
   * @param {{takeName?: string, speedPct?: number, perDeckTimeoutMs?: number}} opts
   *   takeName omitted = play the currently loaded take (the UI's PLAY contract);
   *   nothing loaded refuses loudly instead of guessing a take.
   */
  async playTake({ takeName = null, speedPct = null, perDeckTimeoutMs = DEFAULT_DECK_TIMEOUT_MS } = {}) {
    // The loaded position belongs to the loaded take only: an explicit
    // takeName that differs from the loaded take plays that take from its
    // head, never from another take's scrub position.
    const loadedTakeName = this.loaded?.takeName ?? null;
    const name = takeName ?? loadedTakeName;
    if (!name) throw new Error('play needs takeName, or a loaded take (load a tag first)');
    const playFromLoadedTc = name === loadedTakeName ? this.loaded?.targetTc ?? null : null;
    const take = this.takeManager?.takes.get(name);
    if (!take) throw new Error(`unknown take: ${name}`);
    if (!take.startTc) throw new Error(`take ${name} has no start TC yet (post-take verify pending)`);
    // Finding 8: PLAY over any busy mode is refused by the daemon — a re-play
    // mid-PLAYING would re-bound playranges under a live take. (The review
    // spec says "PLAY only from READY"; the suite plays from IDLE with an
    // explicit takeName, so IDLE stays legal and busy modes refuse.)
    if (this.fleetMode === 'RECORDING' || this.fleetMode === 'PLAYING') {
      throw new Error(`cannot play while ${this.fleetMode}`);
    }
    const speed = speedPct ?? this.fleetSpeedPct;
    await this._rejoinAutoFleet('play'); // R-29: play-at-TC synchronizes
    const participants = this._participants();
    if (participants.length === 0) throw new Error('no participating decks (all solo?)');
    this.loaded = null; // PLAYING supersedes the READY-to-play state

    const settled = await Promise.allSettled(
      participants.map(async (session) => {
        const uid = this._uid(session);
        const deck = take.decks.find((d) => d.uniqueId === uid);
        if (!deck) throw new Error(`no deck record for ${uid} in take ${name}`);
        // The take clip's own timeline entry is the range anchor (bench
        // 2026-12-08): wait for /timelines/0 to publish it fully, then bound
        // the playrange from its timelineIn — no timeline-order assumptions,
        // no fleet-startTc gap lookups.
        const { entry, maxTl } = await this._waitTakeClip(session, deck);
        const fps = await session.getFps();
        const frames = deck.frameCount ?? (take.commandedDurationSec ? Math.round(take.commandedDurationSec * fps) : null);
        const clipIn = entry.timelineIn;
        // D-22 clamp against the same fetched table; the verified clip's own
        // end wins when it is shorter than the commanded duration.
        const outFrames = frames ? Math.min(clipIn + frames, maxTl) : undefined;
        // The play in-point: the clip head, or the loaded scrub position when
        // this play continues a READY load (field report 2026-12-29). The
        // loaded TC is converted through this deck's own clip map and clamped
        // into [clipIn, out]; a deck that cannot convert falls back to the
        // head, named in the result (policy b — one bad deck never blocks).
        let inFrames = clipIn;
        let fromLoadedTc = false;
        if (playFromLoadedTc) {
          try {
            const map = await this._buildMap(session);
            const target = map.toTimeline(playFromLoadedTc);
            if (target !== null) {
              inFrames = outFrames !== undefined
                ? map.clamp(target, clipIn, outFrames)
                : Math.max(target, clipIn);
              fromLoadedTc = true;
            }
          } catch { /* fall back to the clip head; the result flags it */ }
        }
        if (outFrames !== undefined) {
          await withTimeout(session.playrangeSetTimeline(clipIn, outFrames), perDeckTimeoutMs, `playrange ${uid}`);
        }
        await withTimeout(session.gotoTimeline(inFrames), perDeckTimeoutMs, `goto ${uid}`);
        // Play from the in-point in the same command (manual p.9 combinable
        // parameters): a bare `play` resumes at the deck's current position,
        // but passing `timeline:` pins the start explicitly — the playrange
        // still bounds the take, the goto/readback already verified the
        // landing, and the parameter makes the start deterministic.
        await withTimeout(session.play({ speedPct: speed, timeline: inFrames }), perDeckTimeoutMs, `play ${uid}`);
        // Verify playback actually started (readback, not ack).
        const deadline = Date.now() + 3000;
        let playing = false;
        while (Date.now() < deadline) {
          try {
            playing = await session.isPlaying();
            if (playing) break;
          } catch { /* keep polling */ }
          await new Promise((r) => setTimeout(r, 100));
        }
        return { uniqueId: uid, inFrames, outFrames: outFrames ?? null, fromLoadedTc, playing };
      })
    );
    const results = settled.map((r, i) => (
      r.status === 'fulfilled'
        ? r.value
        : { uniqueId: this._uid(participants[i]), playing: false, error: r.reason?.message ?? String(r.reason) }
    ));
    const started = results.filter((r) => r.playing);
    if (started.length > 0) {
      this._setFleetMode('PLAYING');
      this._watchedDecks = new Set(started.map((r) => r.uniqueId));
      this._startWatcher();
    }
    this.emit('fleet-event', { type: 'play', takeName, speed, results });
    return { ok: started.length > 0, results, started: started.length, failed: results.length - started.length };
  }

  /**
   * Operator-explicit fleet-wide preview restore (M5.5 field ops): the
   * frozen stopped+positioned trap (findings §14) can be entered outside
   * stopAll/playback-end (e.g. decks left positioned by an earlier session),
   * so the operator needs a way to restore live readouts through the
   * daemon's own sessions — never a competing socket (one persistent socket
   * per deck). NOT automatic at boot: a reviewed position's readout is
   * intentional (plan §4.4).
   */
  async restorePreviewFleet({ actor = 'daemon' } = {}) {
    const restored = await this._restorePreview([...this.sessions.values()].map((s) => this._uid(s)));
    // Operator-explicit restore is a decision: persist + broadcast (task-22).
    await this._auditDecision('preview-restored', { restored }, actor);
    this.emit('fleet-event', { type: 'preview-restored', restored });
    return restored;
  }

  /**
   * Best-effort preview restore (findings §14): a stopped + positioned deck
   * reads a frozen position TC; `preview: enable: true` brings the live
   * chain TC back (position preserved). Policy (b): per-deck failures are
   * reported in the returned map, never fatal to the caller.
   * @param {string[]} uniqueIds
   * @returns {Promise<Object<string, boolean>>} uid → restored
   */
  async _restorePreview(uniqueIds) {
    const out = {};
    for (const uid of uniqueIds) {
      const session = this._findSession(uid);
      if (!session) continue;
      try {
        await withTimeout(session.previewEnable(true), DEFAULT_DECK_TIMEOUT_MS, `preview ${uid}`);
        out[uid] = true;
      } catch {
        out[uid] = false;
      }
    }
    return out;
  }

  /** Clear bounded playranges on every deck (D-2: cleared after play). */
  async clearPlayRanges() {
    const results = await Promise.allSettled(
      [...this.sessions.values()].map(async (session) => {
        await session.playrangeClear();
        return { uniqueId: this._uid(session), cleared: true };
      })
    );
    return results.map((r) => (r.status === 'fulfilled' ? r.value : { error: r.reason?.message }));
  }

  /**
   * End-of-playback watcher (T3.4/R-47): polls the decks that started playing
   * until none report playing, then clears playranges and returns the fleet
   * to IDLE. E-8's preview-vs-stopped nuance is bench-pending; `isPlaying()`
   * (Output mode with non-zero speed) is the detection signal for now.
   *
   * Each iteration is tracked in `this._watcherInflight` so stop() can await
   * it: the playback-end branch ends in an event-store append and rides
   * session operations, so it must complete before shutdown resolves —
   * otherwise that append outlives stop() and races temp-dir cleanup (the
   * ENOTEMPTY teardown flake) or is lost at process exit.
   */
  _startWatcher() {
    if (this._watcher) return;
    this._watcher = setInterval(() => {
      const run = this._watcherTick();
      this._watcherInflight = run;
      run.finally(() => { if (this._watcherInflight === run) this._watcherInflight = null; });
    }, 250);
    this._watcher.unref?.();
  }

  /** One watcher iteration; tracked by _startWatcher so stop() drains it. */
  async _watcherTick() {
    try {
      const probes = await Promise.allSettled(
        [...this.sessions.values()]
          .filter((s) => this._watchedDecks.has(this._uid(s)))
          .map(async (session) => ({ uniqueId: this._uid(session), playing: await session.isPlaying() }))
      );
      const states = probes
        .filter((r) => r.status === 'fulfilled')
        .map((r) => r.value);
      if (states.length > 0 && states.every((s) => s.playing === false)) {
        this._stopWatcher();
        await this.clearPlayRanges().catch(() => {});
        // Natural playback end leaves the decks stopped + positioned →
        // frozen position TC (findings §14); restore preview so the
        // readouts return to the live chain TC (same restore stopAll does).
        const preview = await this._restorePreview(states.map((s) => s.uniqueId));
        this.loaded = null;
        this._setFleetMode('IDLE');
        // The restore result rides in the decision record (task-22): the
        // watcher's restore is part of playback-end, not a separate call.
        await this._auditDecision('playback-ended', { decks: states.map((s) => s.uniqueId), preview }, 'daemon:playback-watch');
        this.emit('fleet-event', { type: 'playback-ended', decks: states.map((s) => s.uniqueId), preview });
      }
    } catch (e) {
      this.emit('monitor-error', e); // watcher failures are loud, never silent
    }
  }

  /** Low-space watch (T6.4 / R-48): poll the decks' storage telemetry on a
   *  slow cadence and edge-trigger alerts; the 5 s poller in deck-session
   *  keeps state.media fresh, this reads it. */
  _startStorageWatch() {
    if (this._storageWatch) return;
    this._storageWatch = setInterval(() => {
      this._checkLowSpace().catch(() => {}); // a bad read never kills the watch
    }, 15000);
    this._storageWatch.unref?.();
  }

  _stopStorageWatch() {
    if (this._storageWatch) clearInterval(this._storageWatch);
    this._storageWatch = null;
  }

  /** Edge-triggered low-space alerting: one low-space per deck+disk until it
   *  clears, then one space-ok. Numbers ride in the event for the manual. */
  async _checkLowSpace() {
    for (const session of this.sessions.values()) {
      const uid = this._uid(session);
      const media = session.state.media;
      const entries = Array.isArray(media?.workingset) ? media.workingset.filter(Boolean) : [];
      for (const e of entries) {
        const key = `${uid}/${e.deviceName ?? e.index}`;
        const secs = e.remainingRecordTime;
        const low = Number.isFinite(secs) && secs < LOW_SPACE_REMAINING_SEC;
        if (low && !this._lowSpace.has(key)) {
          this._lowSpace.add(key);
          this.emit('fleet-event', {
            type: 'low-space', uniqueId: uid, device: e.deviceName ?? null, index: e.index ?? null,
            remainingRecordTimeSec: secs,
          });
        } else if (!low && this._lowSpace.delete(key)) {
          this.emit('fleet-event', { type: 'space-ok', uniqueId: uid, device: e.deviceName ?? null, index: e.index ?? null });
        }
      }
    }
  }

  _stopWatcher() {
    if (this._watcher) {
      clearInterval(this._watcher);
      this._watcher = null;
    }
    this._watchedDecks = new Set();
  }

  /** Close every session, stop the monitor and watcher, settle pending verifies. */
  async stop() {
    this._stopAutoStopTimer();
    this._stopWatcher();
    // Drain the watcher's in-flight iteration first: its playback-end branch
    // ends in an event-store append and rides session operations, so it must
    // complete before sessions close and shutdown resolves (else the append
    // outlives stop() and races temp-dir cleanup / process exit).
    if (this._watcherInflight) await this._watcherInflight.catch(() => {});
    this._stopStorageWatch();
    this.monitor.stop();
    await Promise.all([...this.sessions.values()].map((s) => s.close()));
    await this.takeManager?.settle();
    // Tag backfills are event-store writes kicked off by verify — settle them
    // before the tag drain so the appends they trigger are caught.
    if (this._backfills.size > 0) await Promise.allSettled([...this._backfills]);
    // Tag mutations are event-store writes too (tag-added/updated/deleted/
    // restored, backfilled Start anchors) — drain them so persistence never
    // outlives the shutdown.
    await this.tagManager?.settle();
  }
}

export { TAKE_STATUS };
