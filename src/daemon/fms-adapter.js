// fms-adapter — the FMS seam (D-11 / R-25 / R-36). The real FMS API is
// privately held; v1 defines the interface plus a mock for rehearsals
// (D-11). The adapter translates match notifications into fleet actions:
//
//   match-start → auto-start a fleet take. The match identity/numbering
//                 drives tag scoping (R-20/R-36) and the recordings list.
//   match-stop  → auto-stop, re-arming the post-roll countdown (plan §7
//                 MENU: when FMS signals stop, recording continues for
//                 postRollSec instead of halting instantly; a re-arming
//                 match-start cancels the pending stop).
//
// Idempotent on duplicate / out-of-sequence events (D-11): a duplicate
// match-start is ignored, a stop for a non-rolling match is ignored.
// Failover on connection loss = revert to manual (settings.fms.failover):
// the adapter simply stops receiving notifications; the manual path
// (main-panel REC / stopAll) never changes.
//
// Boundaries: fleet actions go ONLY through the orchestrator (D-20);
// persistence goes through the orchestrator's take-manager (event-store
// is the only writer). This module owns no sockets and no files.
import { EventEmitter } from 'node:events';

export class FmsAdapter extends EventEmitter {
  /**
   * @param {{orchestrator: import('./fleet-orchestrator.js').FleetOrchestrator,
   *          event?: string, postRollSec?: number, verifyDelayMs?: number}} opts
   *   event: the take-name event component for FMS-driven takes (the
   *     settings eventId is the pragmatic stand-in until MENU owns event
   *     naming; take names stay {event}_{round}_{match}_{take}, D-9).
   *   verifyDelayMs: stopAll's post-stop readback delay — real decks need
   *     ~4 s to finalize a file; tests with instant fixtures lower it.
   */
  constructor({ orchestrator, event = 'fms', postRollSec = 0, verifyDelayMs = 4000 } = {}) {
    super();
    if (!orchestrator) throw new Error('FmsAdapter requires { orchestrator }');
    this.orchestrator = orchestrator;
    this.event = event;
    this.postRollSec = Number.isFinite(postRollSec) && postRollSec > 0 ? postRollSec : 0;
    this.verifyDelayMs = Number.isFinite(verifyDelayMs) && verifyDelayMs >= 0 ? verifyDelayMs : 4000;
    this.armed = false;      // main-panel FMS arm/disarm (R-25); default disarmed
    this.matchId = null;     // current match (FMS-set; SET modal is the manual override)
    this.round = null;
    this.takeName = null;    // the FMS-started take while it rolls
    this._postRoll = null;   // {timer, matchId} while a post-roll stop pends
  }

  /**
   * Live settings update (finding 6): PUT /api/settings changes
   * fms.postRollSec / eventName after boot — the adapter follows instead of
   * keeping the startup values. Same normalization as the constructor:
   * postRollSec is a finite positive number or 0; event falls back to 'fms'
   * when empty. An in-flight take keeps its own values; the new ones apply
   * to the next match-start. Undefined keys are left untouched.
   */
  update({ postRollSec, event } = {}) {
    if (postRollSec !== undefined) {
      this.postRollSec = Number.isFinite(postRollSec) && postRollSec > 0 ? postRollSec : 0;
    }
    if (event !== undefined) {
      this.event = typeof event === 'string' && event ? event : 'fms';
    }
    return { event: this.event, postRollSec: this.postRollSec };
  }

  snapshot() {
    return {
      armed: this.armed,
      matchId: this.matchId,
      round: this.round,
      takeName: this.takeName,
      recording: this.takeName !== null,
      postRollSec: this.postRollSec,
      postRollPending: this._postRoll !== null,
    };
  }

  /** FMS arm/disarm. Disarm cancels a pending post-roll stop (revert to
   *  manual); an in-flight take keeps rolling until the operator stops it. */
  setArmed(on) {
    this.armed = !!on;
    if (!this.armed) this._cancelPostRoll('disarmed');
    this.emit('fms-state', this.snapshot());
    return this.snapshot();
  }

  /**
   * match-start: auto-start a fleet take for this match. Idempotent (D-11):
   * a duplicate start (same match already rolling) is ignored; a start for
   * a DIFFERENT match while one rolls is refused (operator stops first —
   * out-of-sequence). A start during the same match's post-roll countdown
   * re-arms it (cancels the pending stop). Refusals/ignores are emitted,
   * never silent.
   */
  async onMatchStart({ matchId, round = null } = {}) {
    if (matchId === undefined || matchId === null || matchId === '') {
      throw new Error('onMatchStart requires matchId');
    }
    if (!this.armed) {
      this.emit('fms-ignored', { event: 'match-start', matchId, reason: 'FMS disarmed' });
      return { ignored: 'disarmed', matchId };
    }
    if (this._postRoll && String(this._postRoll.matchId) === String(matchId)) {
      this._cancelPostRoll('match-start re-armed');
      this.emit('fms-post-roll-cancelled', { matchId });
      return { ignored: 'post-roll re-armed', matchId };
    }
    if (this.takeName !== null) {
      if (String(this.matchId) === String(matchId)) {
        this.emit('fms-duplicate', { event: 'match-start', matchId, takeName: this.takeName });
        return { ignored: 'duplicate', matchId, takeName: this.takeName };
      }
      this.emit('fms-refused', {
        event: 'match-start', matchId,
        reason: `match ${this.matchId} still rolling (${this.takeName}) — stop it first`,
      });
      return { refused: 'different match rolling', matchId };
    }
    // Take numbering: the next free take within this match (session-scoped;
    // restart adoption of in-progress takes is M6/T6.1).
    const prior = this.orchestrator.takeManager
      ? [...this.orchestrator.takeManager.takes.values()].filter((t) => t.matchId === String(matchId)).length
      : 0;
    // Sync the Fleet Control card's session state with the FMS match context.
    // matchId feeds the numeric match only when numeric — FMS identifiers are
    // opaque strings, and the take name above uses matchId directly.
    const numericMatch = Number(matchId);
    this.orchestrator.setMatchContext({
      event: this.event,
      round,
      match: Number.isFinite(numericMatch) && numericMatch >= 1 ? numericMatch : null,
    });
    const rec = await this.orchestrator.recordAll({
      event: this.event, round: round ?? 'r', match: matchId, take: prior + 1,
    });
    if (!rec.ok) {
      this.emit('fms-error', { event: 'match-start', matchId, error: rec.gate?.reason ?? 'record did not roll' });
      return { ok: false, matchId, gate: rec.gate ?? null };
    }
    this.matchId = matchId;
    this.round = round;
    this.takeName = rec.take.takeName;
    this.emit('fms-match-start', {
      matchId, round, takeName: this.takeName,
      rolledCount: rec.rolledCount, gate: rec.gate,
    });
    return { ok: true, matchId, takeName: this.takeName, rolledCount: rec.rolledCount };
  }

  /**
   * match-stop: auto-stop with the post-roll re-arm (plan §7 MENU). With
   * postRollSec > 0 the take keeps rolling for that long instead of
   * halting instantly; a re-arming match-start cancels the stop. With
   * postRollSec = 0 the stop is immediate. Idempotent on duplicates and
   * out-of-sequence stops (D-11): a stop for a non-rolling match — or any
   * stop while disarmed — is ignored and emitted.
   */
  async onMatchStop({ matchId } = {}) {
    if (!this.armed) {
      this.emit('fms-ignored', { event: 'match-stop', matchId: matchId ?? null, reason: 'FMS disarmed' });
      return { ignored: 'disarmed' };
    }
    if (this.takeName === null) {
      this.emit('fms-ignored', { event: 'match-stop', matchId: matchId ?? null, reason: 'no FMS take rolling' });
      return { ignored: 'not rolling' };
    }
    if (matchId !== undefined && matchId !== null && String(matchId) !== String(this.matchId)) {
      this.emit('fms-ignored', {
        event: 'match-stop', matchId, reason: `out-of-sequence (rolling match ${this.matchId})`,
      });
      return { ignored: 'out-of-sequence' };
    }
    if (this._postRoll) {
      this.emit('fms-duplicate', { event: 'match-stop', matchId: this.matchId });
      return { ignored: 'duplicate', postRollPending: true };
    }
    if (this.postRollSec > 0) {
      const timer = setTimeout(() => {
        this._postRoll = null;
        this._executeStop('post-roll elapsed').catch((e) => {
          this.emit('fms-error', { event: 'match-stop', error: e.message });
        });
      }, this.postRollSec * 1000);
      timer.unref?.();
      this._postRoll = { timer, matchId: this.matchId };
      this.emit('fms-post-roll', { matchId: this.matchId, seconds: this.postRollSec, takeName: this.takeName });
      return { postRoll: this.postRollSec, matchId: this.matchId };
    }
    await this._executeStop('match-stop');
    return { stopped: true, matchId: this.matchId };
  }

  async _executeStop(cause) {
    const takeName = this.takeName;
    const matchId = this.matchId;
    const stop = await this.orchestrator.stopAll({ verifyDelayMs: this.verifyDelayMs });
    this.takeName = null;
    this.emit('fms-match-stop', { matchId, cause, takeName, stillRecording: stop.stillRecording });
    // Match identity persists (recordings list / tag scoping, D-11) until
    // the next match-start or disarm; the take record keeps its matchId.
    return { takeName, stillRecording: stop.stillRecording };
  }

  _cancelPostRoll(reason) {
    if (!this._postRoll) return null;
    clearTimeout(this._postRoll.timer);
    const matchId = this._postRoll.matchId;
    this._postRoll = null;
    this.emit('fms-post-roll-cancelled', { matchId, reason });
    return matchId;
  }
}
