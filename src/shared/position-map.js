// shared/position-map.js — per-deck TC↔timeline normalization (R-08, T3.1).
//
// Verified model (empirical-findings §1/§10, re-verified on 9.0.2):
// - Ethernet `goto: timeline: N` lands the `timeline` field at exactly N
//   (202/202, delta 0). Ethernet is the frame-exact plane; the deck's
//   readback — not our arithmetic — is the source of truth.
// - Ethernet `transport info` → `timecode` is CLIP-RELATIVE content TC
//   (position − clip_start − 1). Never use it for position.
// - Display/front-panel TC is the chain TC (wall-clock-like, e.g. 14:14:22:06
//   on the bench); timeline position is 0-based content frames. The two
//   coordinates are related THROUGH THE CLIP TABLE: each clip carries
//   `inTimecode` (chain TC at its start) and `timelineIn` (frames). Within a
//   clip, TC and timeline advance 1:1 at the deck rate.
// - A persistent ~1-frame representational offset exists BETWEEN control
//   planes (goto N ↔ REST N−1); readback-and-trim cancels it. This map works
//   purely in Ethernet timeline coordinates.
//
// The map is piecewise-linear over the clip table: toTimeline(tc) finds the
// clip containing tc and returns timelineIn + (tc − inTimecode) in frames.
// Targets outside the clip table clamp to the nearest boundary (D-22: never
// fall through to an adjacent take). Clip tables go stale (timeline rebuilds
// after every recording — findings §11) — rebuild before every fleet seek.
import { tcToFrames, formatFrames } from './tc.js';

export class TcTimelineMap {
  /**
   * @param {{clips: Array<{inTimecode?: string, timelineIn?: number, frameCount?: number}>, fps: number}} opts
   *   The deck's clip table (REST /timelines/0 clips[]). Clips without a
   *   usable (inTimecode, timelineIn, frameCount) triple are skipped; a table
   *   with no usable clips throws (seeking blind is worse than failing).
   */
  constructor({ clips, fps }) {
    if (!(fps > 0)) throw new Error('TcTimelineMap: fps must be positive');
    this.fps = fps;
    this.entries = [];
    for (const c of Array.isArray(clips) ? clips : []) {
      if (!clipUsable(c, fps)) continue;
      const inFrames = tcToFrames(c.inTimecode, fps);
      const timelineIn = Number(c.timelineIn);
      const frameCount = Number(c.frameCount);
      this.entries.push({
        inTimecode: c.inTimecode,
        inFrames,
        outFrames: inFrames + frameCount,
        tlIn: timelineIn,
        tlOut: timelineIn + frameCount,
      });
    }
    this.entries.sort((a, b) => a.inFrames - b.inFrames);
    if (this.entries.length === 0) {
      throw new Error('TcTimelineMap: clip table has no usable clips (empty or unreadable timeline)');
    }
  }

  /** Timeline bounds (for D-22 clamping of commanded targets). TC bounds are
   *  the first/last TC-sorted entries; timeline bounds are the min/max over
   *  every entry — a clip's timeline position does not follow its TC
   *  position, so the first/last rows can invert the timeline range. */
  bounds() {
    let minTl = Infinity;
    let maxTl = -Infinity;
    for (const e of this.entries) {
      if (e.tlIn < minTl) minTl = e.tlIn;
      if (e.tlOut > maxTl) maxTl = e.tlOut;
    }
    return {
      minTl,
      maxTl,
      minTc: formatFrames(this.entries[0].inFrames, this.fps),
      maxTc: formatFrames(this.entries[this.entries.length - 1].outFrames - 1, this.fps),
    };
  }

  /**
   * Absolute TC → timeline frames. Inside a clip: 1:1 from the clip's
   * (inTimecode, timelineIn) pair. Outside the table (before first / after
   * last / in a gap between clips): the NEAREST boundary in TC frames —
   * D-22 clamps, never falls through to an adjacent take.
   * @returns {number|null} null when the TC is unreadable
   */
  toTimeline(tc) {
    const tcFrames = tcToFrames(tc, this.fps);
    if (tcFrames === null) return null;
    for (const e of this.entries) {
      if (tcFrames >= e.inFrames && tcFrames < e.outFrames) {
        return e.tlIn + (tcFrames - e.inFrames);
      }
    }
    // Outside: nearest boundary by TC-frame distance.
    const first = this.entries[0];
    const last = this.entries[this.entries.length - 1];
    if (tcFrames < first.inFrames) return first.tlIn;
    if (tcFrames >= last.outFrames) return last.tlOut;
    // In a gap: find the neighbouring clips and pick the nearer edge.
    let prev = null;
    let next = null;
    for (const e of this.entries) {
      if (e.outFrames <= tcFrames) prev = e;
      if (e.inFrames > tcFrames && next === null) next = e;
    }
    const prevDist = prev ? tcFrames - prev.outFrames : Infinity;
    const nextDist = next ? next.inFrames - tcFrames : Infinity;
    return prevDist <= nextDist ? prev.tlOut : next.tlIn;
  }

  /** Timeline frames → absolute TC string (piecewise inverse; clamped outside). */
  toTc(timelineFrames) {
    if (!Number.isFinite(timelineFrames)) return null;
    for (const e of this.entries) {
      if (timelineFrames >= e.tlIn && timelineFrames < e.tlOut) {
        return formatFrames(e.inFrames + (timelineFrames - e.tlIn), this.fps);
      }
    }
    const b = this.bounds();
    return timelineFrames < b.minTl ? b.minTc : b.maxTc;
  }

  /** Clamp a timeline target into [minFrames, maxFrames] (D-22). */
  clamp(timelineFrames, minFrames = 0, maxFrames = Number.POSITIVE_INFINITY) {
    return Math.min(Math.max(timelineFrames, minFrames), maxFrames);
  }
}

/**
 * True when a clip-table entry carries a usable (inTimecode, timelineIn,
 * frameCount) triple — the constructor's own validity rule, exposed so
 * external readers (the /api/decks/:id/clips route) cannot drift from it.
 */
export function clipUsable(clip, fps) {
  const inFrames = tcToFrames(clip?.inTimecode, fps);
  const timelineIn = Number(clip?.timelineIn);
  const frameCount = Number(clip?.frameCount);
  return inFrames !== null && Number.isFinite(timelineIn) && Number.isFinite(frameCount) && frameCount > 0;
}
