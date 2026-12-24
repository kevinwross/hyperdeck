// take-manager — take records and post-take verification (architecture §6
// steps 5–6; T2.4). Persistence goes through the event-store ONLY (boundary);
// clip readback comes from an injected `readClips(uniqueId)` callback owned by
// the orchestrator's deck-sessions (take-manager never opens a socket).
//
// Verification is asynchronous by design: finalize() records the stop and
// returns immediately; the verify pass flips the take to verified/degraded in
// the background (deck servers are single-threaded — verification must never
// block the stop response or the UI). The post-take gate can only FLAG, never
// un-record (D-1).
//
// Verify checks (fanout-record.js §4 discipline):
//   - every participant's clip exists with the commanded {takeName}_{mac4}
//     name — newest match wins when a retake reused the name
//   - startTimecode present on every clip
//   - start TCs match across decks within tolerance (compared in SECONDS at
//     each clip's own rate — units may differ)
//   - duration vs commanded within max(2 s, 25 %) (§12 rule 3 sanity)
import { EventEmitter } from 'node:events';
import { makeTakeName, deckClipName, stripDeckSuffix, mac4FromUniqueId, sanitizeComponent } from '../shared/naming.js';
import { tcToSeconds } from '../shared/tc.js';

export const TAKE_STATUS = Object.freeze({
  RECORDING: 'recording',
  FINALIZING: 'finalizing',
  VERIFIED: 'verified',
  DEGRADED: 'degraded',
  ABORTED: 'aborted',
});

export const START_TC_TOLERANCE_SEC = 1.0; // same tolerance as the pre-take gate

function durationOffCommand(frameCount, fps, commandedSec) {
  if (!commandedSec || !fps || !frameCount) return false;
  const durSec = frameCount / fps;
  return Math.abs(durSec - commandedSec) > Math.max(2, commandedSec * 0.25);
}

/**
 * The newer of two same-named clips. `clipUniqueId` is the deck's monotonic
 * clip counter (real hardware, bench 2026-12-08) and is decisive when both
 * entries carry it; entries without it (fixtures) fall back to
 * startTimecode — zero-padded TC strings order chronologically within a day.
 */
function newerClip(a, b) {
  if (Number.isFinite(a.clipUniqueId) && Number.isFinite(b.clipUniqueId)) {
    return b.clipUniqueId > a.clipUniqueId ? b : a;
  }
  return (b.startTimecode ?? '') > (a.startTimecode ?? '') ? b : a;
}

export class TakeManager extends EventEmitter {
  /**
   * @param {{eventStore: import('./event-store.js').EventStore, eventId: string,
   *          readClips: (uniqueId: string) => Promise<Array<{filePath: string, clipUniqueId?: number, startTimecode?: string, frameCount?: number, videoFormat?: {name?: string}}>>>,
   *          readActiveDisk?: (uniqueId: string) => Promise<{deviceName?: string|null, workingsetIndex?: number|null}|null>}} opts
   *   readActiveDisk (optional, field round 13): the deck's current record
   *   target, read at verify time to stamp where each clip was FOUND.
   */
  constructor({ eventStore, eventId, readClips, readActiveDisk = null }) {
    super();
    if (!eventStore || !eventId) throw new Error('TakeManager requires { eventStore, eventId }');
    if (typeof readClips !== 'function') throw new Error('TakeManager requires a readClips(uniqueId) callback');
    this.eventStore = eventStore;
    this.eventId = eventId;
    this.readClips = readClips;
    this.readActiveDisk = readActiveDisk;
    this.takes = new Map(); // takeName → take
    this._pending = new Set(); // in-flight verify promises (settle() for tests/shutdown)
  }

  /**
   * Highest take number persisted for a match context (naming.js grammar:
   * `{event}_{round}_{match}_{take}`). Take numbering resets per daemon
   * session while the event log persists — without this seed a restart
   * reuses take names and persisted tags mis-associate with the new take
   * (Kevin field report 2026-12-09). Full startup recovery (adopting
   * in-progress takes) is M6/T6.1; this only keeps take names unique.
   * @param {{event: string, round: string, match: string|number}} context
   */
  async highestPersistedTakeNumber({ event, round, match }) {
    const prefix = [event, round, match].map((p) => sanitizeComponent(p)).join('_') + '_';
    let max = 0;
    for (const rec of await this.eventStore.readAll(this.eventId)) {
      if (rec.type !== 'take-created') continue;
      const name = rec.payload?.takeName ?? '';
      if (!name.startsWith(prefix)) continue;
      const n = parseInt(name.slice(prefix.length), 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
    return max;
  }

  get activeTake() {
    for (const take of this.takes.values()) {
      if (take.status === TAKE_STATUS.RECORDING || take.status === TAKE_STATUS.FINALIZING) return take;
    }
    return null;
  }

  /**
   * Create a take at roll time (status `recording`) with the expected
   * per-deck files. `gate` carries the pre-take gate outcome (degraded k/n).
   * @returns {Promise<object>} the stored take record
   */
  async createTake({ event, round, match, take, participants, gate = null, commandedDurationSec = null }) {
    const takeName = makeTakeName({ event, round, match, take });
    if (this.takes.has(takeName)) throw new Error(`take already exists: ${takeName}`);
    const decks = participants.map((p) => {
      const clipName = deckClipName(takeName, p.uniqueId);
      return {
        uniqueId: p.uniqueId,
        name: p.name ?? p.uniqueId,
        commandedClip: clipName,
        expectedFile: `${clipName}.mp4`,
        rolled: false,
        file: null,
        startTc: null,
        frameCount: null,
        anomaly: null,
        // Disk coordinates (field round 13): `disk` = where the deck was
        // recording at roll; `foundOn` = where verify found the clip. A deck
        // that fails over to another slot on empty loses track of earlier
        // recordings otherwise — these stamps are the only stable pointer.
        disk: null,
        foundOn: null,
      };
    });
    const record = {
      id: takeName,
      takeName,
      matchId: String(match),
      status: TAKE_STATUS.RECORDING,
      startedAt: new Date().toISOString(),
      endedAt: null,
      commandedDurationSec,
      gate: gate ? { mode: gate.mode, degraded: gate.degraded, badDecks: gate.badDecks } : null,
      startTc: null,
      durationFrames: null,
      decks,
    };
    this.takes.set(takeName, record);
    await this.eventStore.append(this.eventId, 'take-created', {
      takeName, matchId: record.matchId, commandedDurationSec,
      decks: decks.map((d) => ({ uniqueId: d.uniqueId, expectedFile: d.expectedFile })),
      gate: record.gate,
    });
    this.emit('take', { ...record, decks: record.decks.map((d) => ({ ...d })) });
    return record;
  }

  /** Mark which decks actually rolled (roll confirmation, policy b flagging). */
  async markRollResults(takeName, results) {
    const take = this.takes.get(takeName);
    if (!take) throw new Error(`unknown take: ${takeName}`);
    for (const r of results) {
      const deck = take.decks.find((d) => d.uniqueId === r.uniqueId);
      if (!deck) continue;
      deck.rolled = !!r.rolled;
      if (!r.rolled) deck.anomaly = deck.anomaly || 'roll failed (not confirmed within timeout)';
    }
    this.emit('take', { ...take });
  }

  /**
   * Abort a take that never rolled (review finding 2): a zero-roll take has
   * no recording to finalize, and leaving it RECORDING lets it shadow the
   * next real take — activeTake returns the first in-flight take, so live
   * tags would attach to it, stopAll would finalize it, and auto-stop would
   * measure elapsed from its start. ABORTED is terminal like verified/
   * degraded: the decision persists as a take-aborted event (same event
   * discipline as every other take transition), and the in-flight consumers
   * (activeTake/stopAll/auto-stop/tag anchoring) skip it by status.
   * @param {string} takeName
   * @param {string} reason why the take aborted — required, persisted
   */
  async abortTake(takeName, reason) {
    const take = this.takes.get(takeName);
    if (!take) throw new Error(`unknown take: ${takeName}`);
    if (take.status !== TAKE_STATUS.RECORDING) {
      throw new Error(`cannot abort a ${take.status} take (${takeName}) — abort owns RECORDING takes`);
    }
    if (typeof reason !== 'string' || !reason.trim()) {
      throw new Error('abortTake requires a reason (an aborted take persists its decision)');
    }
    take.status = TAKE_STATUS.ABORTED;
    take.endedAt = new Date().toISOString();
    await this.eventStore.append(this.eventId, 'take-aborted', {
      takeName, reason: reason.trim(), endedAt: take.endedAt,
    });
    this.emit('take', { ...take });
    return take;
  }

  /**
   * Stamp the disk each deck was recording to at roll time (field round 13):
   * the workingset coordinate read from /media/active right after the roll.
   * A deck that fails over to another slot when the active one fills loses
   * track of which physical disk holds which take otherwise — the stamp (and
   * the verify-time `foundOn`) are the only stable pointers to the footage.
   * Entries without a disk leave the record null; nothing is guessed.
   */
  async markDiskResults(takeName, results) {
    const take = this.takes.get(takeName);
    if (!take) throw new Error(`unknown take: ${takeName}`);
    const stamped = [];
    for (const r of results ?? []) {
      const deck = take.decks.find((d) => d.uniqueId === r.uniqueId);
      if (!deck || !r.disk) continue;
      deck.disk = r.disk;
      stamped.push({ uniqueId: deck.uniqueId, ...r.disk });
    }
    if (stamped.length === 0) return take;
    await this.eventStore.append(this.eventId, 'take-disk', { takeName, decks: stamped });
    this.emit('take', { ...take });
    return take;
  }

  /**
   * Stop bookkeeping: mark finalizing, persist, and kick off async verify.
   * Returns immediately — verify flips status in the background.
   *
   * verifyDelayMs: real decks need seconds to finalize a clip after stop
   * (single-threaded servers; fanout-record.js waits 4 s before readback),
   * so verify waits that long before reading clips. Tests pass a small value.
   */
  async finalize(takeName, { commandedDurationSec = null, verifyDelayMs = 4000 } = {}) {
    const take = this.takes.get(takeName);
    if (!take) throw new Error(`unknown take: ${takeName}`);
    if (take.status !== TAKE_STATUS.RECORDING) return take;
    take.status = TAKE_STATUS.FINALIZING;
    take.endedAt = new Date().toISOString();
    if (commandedDurationSec) take.commandedDurationSec = commandedDurationSec;
    await this.eventStore.append(this.eventId, 'take-stopped', { takeName, endedAt: take.endedAt });
    this.emit('take', { ...take });
    const verify = (async () => {
      if (verifyDelayMs > 0) await new Promise((r) => setTimeout(r, verifyDelayMs));
      return this._verify(take, { allowUnrolled: false });
    })().catch(async (e) => {
      // Verification infrastructure failure is itself a degrade, never silence.
      take.status = TAKE_STATUS.DEGRADED;
      for (const d of take.decks) d.anomaly = d.anomaly || `verify error: ${e.message}`;
      await this.eventStore.append(this.eventId, 'take-degraded', {
        takeName, reason: 'verify error', error: e.message,
      }).catch(() => {});
      this.emit('take', { ...take });
    });
    this._pending.add(verify);
    verify.finally(() => this._pending.delete(verify));
    return take;
  }

  /**
   * Post-take verification: readback per deck, cross-deck start agreement,
   * duration truth, status recomputation, persisted verdict event.
   *
   * allowUnrolled (re-verify only, task-5): decks the first pass flagged
   * "never rolled" are read back anyway — roll confirmation timing out is
   * not the same as no footage (field case _1_14: the master's clip
   * published after verify ran). A clip found on readback outranks the
   * confirmation flag: the deck demonstrably rolled.
   */
  async _verify(take, { allowUnrolled = false } = {}) {
    const anomalies = [];
    // Per-deck readback.
    for (const deck of take.decks) {
      if (!deck.rolled && !allowUnrolled) {
        anomalies.push(`${deck.uniqueId}: never rolled`);
        continue;
      }
      // A fresh pass replaces stale anomalies from an earlier one; failure
      // paths below set them again, so nothing goes silent.
      deck.anomaly = null;
      let clips;
      try {
        clips = await this.readClips(deck.uniqueId);
      } catch (e) {
        deck.anomaly = `clip read failed: ${e.message}`;
        anomalies.push(`${deck.uniqueId}: ${deck.anomaly}`);
        continue;
      }
      const clip = this._matchClip(clips, deck, take);
      if (!clip) {
        deck.anomaly = `clip ${deck.expectedFile} not found on readback`;
        anomalies.push(`${deck.uniqueId}: ${deck.anomaly}`);
        continue;
      }
      deck.file = clip.filePath;
      deck.frameCount = clip.frameCount ?? null;
      if (!deck.rolled) deck.rolled = true; // readback outranks the confirm flag
      // Where the clip was FOUND (field round 13): the deck's record target at
      // verify time. Aim (disk at roll) and landing can differ when the deck
      // failed over mid-take — the mismatch is recorded, never judged: a move
      // during recording is the deck doing its job, not an anomaly.
      if (this.readActiveDisk) {
        try {
          const active = await this.readActiveDisk(deck.uniqueId);
          deck.foundOn = active
            ? {
              deviceName: active.deviceName ?? null,
              workingsetIndex: Number.isInteger(active.workingsetIndex) ? active.workingsetIndex : null,
            }
            : null;
        } catch { /* foundOn is best effort; the clip match stands alone */ }
      }
      if (!clip.startTimecode) {
        deck.anomaly = 'startTimecode missing on readback';
        anomalies.push(`${deck.uniqueId}: ${deck.anomaly}`);
        continue;
      }
      deck.startTc = clip.startTimecode;
      const fpsMatch = /p(\d+(?:\.\d+)?)/.exec(clip.videoFormat?.name || '');
      deck.fps = fpsMatch ? parseFloat(fpsMatch[1]) : null;
      if (durationOffCommand(clip.frameCount, deck.fps, take.commandedDurationSec)) {
        deck.anomaly = `duration ${clip.frameCount}fr off commanded ${take.commandedDurationSec}s (§12 rule 3)`;
        anomalies.push(`${deck.uniqueId}: ${deck.anomaly}`);
      }
    }
    // Cross-deck start-TC agreement, in seconds at each clip's own rate.
    // A single-deck take has nothing to compare against: its start TC is
    // taken as-is (the spread tier is vacuous, like the monitor's).
    const starts = take.decks.filter((d) => d.startTc && d.fps);
    if (starts.length >= 1) {
      const earliest = starts.reduce((a, b) => (tcToSeconds(b.startTc, b.fps) < tcToSeconds(a.startTc, a.fps) ? b : a));
      take.startTc = earliest.startTc;
      if (starts.length >= 2) {
        const secs = starts.map((d) => tcToSeconds(d.startTc, d.fps));
        const spread = Math.max(...secs) - Math.min(...secs);
        if (spread > START_TC_TOLERANCE_SEC) {
          anomalies.push(`start TC spread ${(spread * 1000).toFixed(0)} ms > tolerance ${START_TC_TOLERANCE_SEC * 1000} ms`);
          for (const d of starts) d.anomaly = d.anomaly || 'start TC divergent across fleet';
        }
      }
    }
    // Duration readout: the verified clips' own frame counts are the truth
    // (commanded duration can be null — field round 4, 2026-12-09: verified
    // takes rendered "—" because durationFrames was never set).
    const verifiedFrames = take.decks.map((d) => d.frameCount).filter((n) => Number.isFinite(n));
    if (verifiedFrames.length > 0) take.durationFrames = Math.max(...verifiedFrames);
    const gateDegraded = !!take.gate?.degraded;
    take.status = anomalies.length > 0 || gateDegraded ? TAKE_STATUS.DEGRADED : TAKE_STATUS.VERIFIED;
    await this.eventStore.append(this.eventId,
      take.status === TAKE_STATUS.VERIFIED ? 'take-verified' : 'take-degraded',
      {
        takeName: take.takeName,
        status: take.status,
        startTc: take.startTc,
        anomalies,
        decks: take.decks.map((d) => ({ uniqueId: d.uniqueId, file: d.file, startTc: d.startTc, frameCount: d.frameCount, anomaly: d.anomaly, disk: d.disk ?? null, foundOn: d.foundOn ?? null })),
      }
    );
    this.emit('take', { ...take, decks: take.decks.map((d) => ({ ...d })) });
    return take;
  }

  /**
   * Re-run verification on demand for a SETTLED take (debugging surface,
   * task-5): clips published after the original verify ran are picked up on
   * the second pass. Refuses while the take is still moving — finalize's
   * async verify owns RECORDING/FINALIZING takes. Persists a fresh
   * take-verified/take-degraded event (same types the first pass writes),
   * so replay and audit see the newest verdict.
   */
  async reVerify(takeName) {
    const take = this.takes.get(takeName);
    if (!take) throw new Error(`unknown take: ${takeName}`);
    if (take.status === TAKE_STATUS.ABORTED) {
      throw new Error(`cannot re-verify an aborted take (${takeName}) — it never rolled`);
    }
    if (take.status === TAKE_STATUS.RECORDING || take.status === TAKE_STATUS.FINALIZING) {
      throw new Error(`cannot re-verify a ${take.status} take (${takeName}) — verify is in flight`);
    }
    return this._verify(take, { allowUnrolled: true });
  }

  /**
   * Match a deck's take clip in a clip table: commanded name or collision
   * rename, newest wins (findings §15) — the single matching rule verify and
   * verify-preview share. Null when nothing matches.
   */
  _matchClip(clips, deck, take) {
    const mac4 = mac4FromUniqueId(deck.uniqueId);
    // A retake reuses the take name after a daemon restart; the deck keeps
    // the older clip and renames the new file with a collision suffix
    // ({takeName}_{mac4}_{NNNN}, bench 2026-12-08). Match both the
    // commanded name and the deck's rename, then take the newest —
    // first-match would anchor the take to a stale clip.
    const matches = clips.filter((c) => {
      if (typeof c.filePath !== 'string') return false;
      if (!mac4) return stripDeckSuffix(c.filePath) === take.takeName;
      const base = c.filePath.replace(/\.[A-Za-z0-9]+$/, '');
      const prefix = `${take.takeName}_${mac4}`;
      return base === prefix ||
        (base.startsWith(`${prefix}_`) && /^\d{4}$/.test(base.slice(prefix.length + 1)));
    });
    return matches.length > 0 ? matches.reduce((a, b) => newerClip(a, b)) : null;
  }

  /**
   * Verify preview (task-14): what post-take verify WOULD find right now —
   * per-deck clip match (file, frameCount, startTc, fps), readback failures
   * and anomalies, and the status verify would assign — computed without
   * mutating the take or persisting anything. Read-only sibling of
   * reVerify (task-5): "is the record stale, and would a repair help?"
   * answers without running the repair.
   */
  async verifyPreview(takeName) {
    const take = this.takes.get(takeName);
    if (!take) throw new Error(`unknown take: ${takeName}`);
    if (take.status === TAKE_STATUS.ABORTED) {
      throw new Error(`cannot preview verify of an aborted take (${takeName}) — it never rolled`);
    }
    if (take.status === TAKE_STATUS.RECORDING || take.status === TAKE_STATUS.FINALIZING) {
      throw new Error(`cannot preview verify of an in-flight take (${takeName}): verify owns it`);
    }
    const anomalies = [];
    const decks = [];
    for (const deck of take.decks) {
      const row = {
        uniqueId: deck.uniqueId,
        rolled: deck.rolled,
        file: deck.file ?? null,
        frameCount: deck.frameCount ?? null,
        startTc: deck.startTc ?? null,
        fps: deck.fps ?? null,
        anomaly: null,
      };
      let clips;
      try {
        clips = await this.readClips(deck.uniqueId);
      } catch (e) {
        row.anomaly = `clip read failed: ${e.message}`;
        anomalies.push(`${deck.uniqueId}: ${row.anomaly}`);
        decks.push(row);
        continue;
      }
      const clip = this._matchClip(clips, deck, take);
      if (!clip) {
        row.anomaly = `clip ${deck.expectedFile} not found on readback`;
        anomalies.push(`${deck.uniqueId}: ${row.anomaly}`);
        decks.push(row);
        continue;
      }
      row.file = clip.filePath;
      row.frameCount = clip.frameCount ?? null;
      const fpsMatch = /p(\d+(?:\.\d+)?)/.exec(clip.videoFormat?.name || '');
      row.fps = fpsMatch ? parseFloat(fpsMatch[1]) : null;
      if (!clip.startTimecode) {
        row.anomaly = 'startTimecode missing on readback';
        anomalies.push(`${deck.uniqueId}: ${row.anomaly}`);
      } else {
        row.startTc = clip.startTimecode;
        if (durationOffCommand(clip.frameCount, row.fps, take.commandedDurationSec)) {
          row.anomaly = `duration ${clip.frameCount}fr off commanded ${take.commandedDurationSec}s (§12 rule 3)`;
          anomalies.push(`${deck.uniqueId}: ${row.anomaly}`);
        }
      }
      decks.push(row);
    }
    // Cross-deck start agreement, mirroring _verify (single-deck takes have
    // nothing to compare against).
    const starts = decks.filter((d) => d.startTc && d.fps);
    if (starts.length >= 2) {
      const secs = starts.map((d) => tcToSeconds(d.startTc, d.fps));
      const spread = Math.max(...secs) - Math.min(...secs);
      if (spread > START_TC_TOLERANCE_SEC) {
        anomalies.push(`start TC spread ${(spread * 1000).toFixed(0)} ms > tolerance ${START_TC_TOLERANCE_SEC * 1000} ms`);
      }
    }
    const wouldBeStatus = anomalies.length > 0 || take.gate?.degraded
      ? TAKE_STATUS.DEGRADED
      : TAKE_STATUS.VERIFIED;
    return { takeName, status: take.status, wouldBeStatus, anomalies, decks };
  }

  /**
   * Manual stamp override (task-15): set disk/file/foundOn stamps on a
   * take's deck records when the record is known-stale (a clip landed after
   * verify ran and readback cannot see it, or a stamp was simply wrong).
   * The reason is REQUIRED — unexplained overrides are how records drift —
   * and every change persists as a take-stamped event carrying old vs new,
   * so audit sees exactly what moved and startup replay keeps it.
   * @param {string} takeName
   * @param {{decks: Array<{uniqueId: string, disk?: object|null, file?: string|null, foundOn?: object|null}>, reason?: string}} patch
   */
  async stampTake(takeName, { decks = null, reason = null } = {}) {
    const take = this.takes.get(takeName);
    if (!take) throw new Error(`unknown take: ${takeName}`);
    if (typeof reason !== 'string' || !reason.trim()) {
      throw new Error('stamp override requires a reason (unexplained overrides are how records drift)');
    }
    if (!Array.isArray(decks) || decks.length === 0) {
      throw new Error('stamp override requires a non-empty decks array');
    }
    const changes = [];
    for (const entry of decks) {
      const deck = take.decks.find((d) => d.uniqueId === entry?.uniqueId);
      if (!deck) throw new Error(`unknown deck on take ${takeName}: ${entry?.uniqueId}`);
      const before = { disk: deck.disk ?? null, file: deck.file ?? null, foundOn: deck.foundOn ?? null };
      if (entry.disk !== undefined) deck.disk = entry.disk;
      if (entry.file !== undefined) deck.file = entry.file;
      if (entry.foundOn !== undefined) deck.foundOn = entry.foundOn;
      const after = { disk: deck.disk ?? null, file: deck.file ?? null, foundOn: deck.foundOn ?? null };
      if (JSON.stringify(before) !== JSON.stringify(after)) changes.push({ uniqueId: deck.uniqueId, before, after });
    }
    if (changes.length === 0) throw new Error('stamp override changed nothing — nothing to persist');
    await this.eventStore.append(this.eventId, 'take-stamped', {
      takeName,
      reason: reason.trim(),
      at: new Date().toISOString(),
      changes,
    });
    this.emit('take', { ...take });
    return { takeName, reason: reason.trim(), changes };
  }

  /**
   * Rebuild the takes map from the persisted event log at boot (field round 4,
   * 2026-12-09: after a daemon restart the selector lost every verified take
   * and `play` refused all of them, while tags survived as orphans). Replays
   * take-created / take-stopped / take-verified / take-degraded in log order.
   * A take whose verify never landed keeps its stopped status — recovery never
   * assumes a verify that was not persisted (policy b).
   * @param {Array<{type: string, ts: string, payload: object}>} events
   */
  loadFromEvents(events) {
    for (const rec of events) {
      const p = rec.payload ?? {};
      if (rec.type === 'take-created') {
        if (this.takes.has(p.takeName)) continue;
        this.takes.set(p.takeName, {
          id: p.takeName,
          takeName: p.takeName,
          matchId: p.matchId,
          status: TAKE_STATUS.RECORDING,
          startedAt: rec.ts,
          endedAt: null,
          commandedDurationSec: p.commandedDurationSec ?? null,
          gate: p.gate ?? null,
          startTc: null,
          durationFrames: null,
          // A verified file is itself the proof of the roll; created-only
          // takes stay rolled=true too because verify later re-flags decks
          // whose read failed, so the flag never hides an anomaly.
          decks: (p.decks ?? []).map((d) => ({
            uniqueId: d.uniqueId,
            name: d.uniqueId,
            commandedClip: d.expectedFile ? d.expectedFile.replace(/\.mp4$/, '') : null,
            expectedFile: d.expectedFile ?? null,
            rolled: true,
            file: null,
            startTc: null,
            frameCount: null,
            anomaly: null,
            disk: null,
            foundOn: null,
          })),
        });
      } else if (rec.type === 'take-disk') {
        const take = this.takes.get(p.takeName);
        if (!take) continue;
        for (const d of p.decks ?? []) {
          const deck = take.decks.find((x) => x.uniqueId === d.uniqueId);
          if (!deck) continue;
          deck.disk = {
            deviceName: d.deviceName ?? null,
            workingsetIndex: Number.isInteger(d.workingsetIndex) ? d.workingsetIndex : null,
            volumeName: d.volumeName ?? null,
          };
        }
      } else if (rec.type === 'take-stamped') {
        // Manual stamp overrides (task-15) replay so a restart keeps them.
        const take = this.takes.get(p.takeName);
        if (!take) continue;
        for (const ch of p.changes ?? []) {
          const deck = take.decks.find((x) => x.uniqueId === ch.uniqueId);
          if (!deck) continue;
          if (ch.after?.disk !== undefined) deck.disk = ch.after.disk;
          if (ch.after?.file !== undefined) deck.file = ch.after.file;
          if (ch.after?.foundOn !== undefined) deck.foundOn = ch.after.foundOn;
        }
      } else if (rec.type === 'take-stopped') {
        const take = this.takes.get(p.takeName);
        if (!take) continue;
        if (take.status === TAKE_STATUS.RECORDING) take.status = TAKE_STATUS.FINALIZING;
        take.endedAt = p.endedAt ?? take.endedAt;
      } else if (rec.type === 'take-aborted') {
        // A zero-roll take's abort (review finding 2): replay keeps it
        // terminal so a restart never revives it as in-flight.
        const take = this.takes.get(p.takeName);
        if (!take) continue;
        if (take.status === TAKE_STATUS.RECORDING) take.status = TAKE_STATUS.ABORTED;
        take.endedAt = p.endedAt ?? take.endedAt;
      } else if (rec.type === 'take-verified' || rec.type === 'take-degraded') {
        const take = this.takes.get(p.takeName);
        if (!take) continue;
        if (!p.status) {
          // reconcileDeckRemoval's degrade carries no status/decks — mirror
          // the live behavior: an in-flight take degrades with the reason.
          if (take.status === TAKE_STATUS.RECORDING || take.status === TAKE_STATUS.FINALIZING) {
            take.status = TAKE_STATUS.DEGRADED;
          }
          continue;
        }
        take.status = p.status;
        take.startTc = p.startTc ?? null;
        for (const d of p.decks ?? []) {
          const deck = take.decks.find((x) => x.uniqueId === d.uniqueId);
          if (!deck) continue;
          deck.file = d.file ?? deck.file;
          deck.startTc = d.startTc ?? deck.startTc;
          deck.frameCount = d.frameCount ?? deck.frameCount;
          deck.anomaly = d.anomaly ?? deck.anomaly;
          deck.disk = d.disk ?? deck.disk;
          deck.foundOn = d.foundOn ?? deck.foundOn;
        }
        const frames = (p.decks ?? []).map((d) => d.frameCount).filter((n) => Number.isFinite(n));
        if (frames.length > 0) take.durationFrames = Math.max(...frames);
      }
    }
  }

  /** Await all in-flight verify passes (tests; graceful shutdown). */
  async settle() {
    while (this._pending.size > 0) {
      await Promise.allSettled([...this._pending]);
    }
  }

  /**
   * Reconcile a take whose deck was decommissioned mid-take (R-54/T5.4):
   * flag the deck, degrade an in-flight take with the removal reason, and
   * persist the reconcile. A later verify pass still runs its own readback
   * (the removed deck's clip read fails → anomaly → degraded); this makes
   * the degrade immediate and names the cause.
   * @returns {Promise<object|null>} the updated take, or null when the take
   *   or deck is unknown to it (nothing to reconcile)
   */
  async reconcileDeckRemoval(takeName, uniqueId, reason) {
    const take = this.takes.get(takeName);
    if (!take) return null;
    const deck = take.decks.find((d) => d.uniqueId === uniqueId);
    if (!deck) return null;
    deck.anomaly = deck.anomaly || `deck removed mid-take: ${reason}`;
    const inFlight = take.status === TAKE_STATUS.RECORDING || take.status === TAKE_STATUS.FINALIZING;
    if (inFlight && take.status !== TAKE_STATUS.DEGRADED) {
      take.status = TAKE_STATUS.DEGRADED;
      await this.eventStore.append(this.eventId, 'take-degraded', {
        takeName, reason: 'deck removed', uniqueId,
      });
      this.emit('take', { ...take });
    }
    return take;
  }
}
