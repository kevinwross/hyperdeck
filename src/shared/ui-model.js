// ui-model — pure display/decision helpers for the M5.5 prototype UI
// (prototypes/hyperdeck-controller.html is the design of record). Kept in
// src/shared so the browser surface is unit-testable without one (M4
// selector-model precedent) and the daemon never touches it.
//
// Everything here is display math or label text: no I/O, no deck contact,
// no daemon imports. Where the prototype legend and its mock code disagree,
// the plan text (hyperdeck-impl.md T5.5.1) wins and the deviation is noted.

/** SD-fill thresholds (plan T5.5.1 / prototype legend): green <90% ·
 *  yellow ≥90% · red >95%. (The prototype mock used ≥95 for red; the legend
 *  says >95 — the legend/plan is authoritative, so exactly 95% is yellow.) */
export const SD_FILL_WARN_PCT = 90;
export const SD_FILL_CRIT_PCT = 95;

/** Fill-tier class for an SD percentage (0–100). */
export function sdFillTier(pct) {
  if (!Number.isFinite(pct) || pct < 0) return null; // no telemetry → no tier
  if (pct > SD_FILL_CRIT_PCT) return 'red';
  if (pct >= SD_FILL_WARN_PCT) return 'yellow';
  return 'green';
}

/** One keyframe = 1 s of footage at the 60 fps fleet standard (prototype). */
export const KEYFRAME_FRAMES = 60;
/** Jog-wheel steps (prototype): forward nudges +1 frame, back jumps −1 keyframe. */
export const JOG_FORWARD_FRAMES = 1;
export const JOG_BACKWARD_FRAMES = -KEYFRAME_FRAMES;

/** Fleet health light (prototype Fleet Control): all-ready ✓ / one-short ⚠ /
 *  below ✕. `ready` counts TC-healthy decks (monitor HEALTH.OK); `total` the
 *  roster size. Zero decks is never "ready". */
export function healthLight(ready, total) {
  const r = Number.isFinite(ready) ? ready : 0;
  const t = Number.isFinite(total) ? total : 0;
  if (t <= 0) return { tier: 'err', icon: '✕', text: '0/0 — no decks' };
  if (r >= t) return { tier: 'ok', icon: '✓', text: `${r}/${t} ready` };
  if (r >= t - 1) return { tier: 'warn', icon: '⚠', text: `${r}/${t} — check` };
  return { tier: 'err', icon: '✕', text: `${r}/${t} — issues` };
}

/**
 * TC-role label for a deck card (prototype: master / slave-ext / slave-int).
 * Source of truth is the bench-verified `timecode input` configuration field
 * ('internal' | 'external'); the master is the roster's tcMasterDeckId.
 * @param {{isMaster?: boolean, tcInput?: string|null}} deck
 * Short forms on purpose: the long 'SLAVE · EXT' labels ran past the deck
 * LCD's allocated width in some browser configurations (Kevin, field round 8).
 * @returns {string} 'MASTER' | 'EXT' | 'INT' | '?'
 */
export function tcRoleLabel({ isMaster = false, tcInput = null } = {}) {
  if (isMaster) return 'MASTER';
  const input = String(tcInput ?? '').trim().toLowerCase();
  if (input === 'external') return 'EXT';
  if (input === 'internal') return 'INT';
  return '?'; // unverified/unknown — never guess a role
}

/** Label caps: preset buttons ≤8 chars (R-19 visual row), tag labels ≤16
 *  (R-20 edit limit, enforced daemon-side too). Clamp truncates, never pads. */
export const PRESET_LABEL_MAX = 8;
export const TAG_LABEL_MAX = 16;

export function clampLabel(label, max) {
  const s = String(label ?? '');
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * Clip-selector row meta (prototype: `match · start · dur · decks`) + the
 * CURRENT/DEGRADED badge + tag count. `start`/`dur` are null until the
 * post-take verify settles — the row shows '—' for those, never a guess.
 * @param {object} take take record (take-manager shape)
 * @param {{fps?: number|null}} [opts] fps turns durationFrames into seconds
 */
export function clipNodeMeta(take, { fps = null } = {}) {
  if (!take) return null;
  const startTc = take.startTc ?? null;
  let dur = null;
  if (take.durationFrames != null) {
    dur = Number.isFinite(fps) && fps > 0
      ? `${(take.durationFrames / fps).toFixed(1)} s`
      : `${take.durationFrames} fr`;
  }
  return {
    match: take.matchId ?? '—',
    start: startTc ?? '—',
    dur: dur ?? '—',
    decks: Array.isArray(take.decks) ? take.decks.length : 0,
    tagCount: 0, // callers fill from the selector tree (tags per node)
    badge: takeBadgeOf(take),
  };
}

/** Badge text for a take row (selector-model takeBadge contract, restated so
 *  ui-model stays dependency-free per the shared-boundary rule). */
function takeBadgeOf(take) {
  if (!take) return '—';
  if (take.status === 'verified') return 'CURRENT';
  if (take.status === 'degraded') return 'DEGRADED';
  return String(take.status ?? '—').toUpperCase();
}

/**
 * READY bar banner text (prototype Clip Selector):
 * `READY TO PLAY · file @ tc — press PLAY on Fleet Control`, or null when
 * nothing is loaded. `loaded` is the orchestrator's loaded shape
 * ({file, targetTc, takeName}).
 */
export function readyBannerText(loaded) {
  if (!loaded || !loaded.seeked) return null;
  const file = loaded.file || loaded.takeName || '—';
  const tc = loaded.targetTc ?? '—';
  return `READY TO PLAY · ${file} @ ${tc} — press PLAY on Fleet Control`;
}

/** Shuttle position (prototype: absolute drag 0–100%) ↔ frames within a span.
 *  Scrub commits on release via the verified `goto: timeline` primitive (the
 *  documented deviation from the prototype's live drag — deck servers are
 *  single-threaded and E-10 is open); these helpers only do the mapping. */
export function shuttlePctToFrames(pct, totalFrames) {
  if (!Number.isFinite(pct) || !Number.isFinite(totalFrames) || totalFrames <= 0) return null;
  const clamped = Math.min(1, Math.max(0, pct / 100));
  return Math.round(clamped * totalFrames);
}

export function shuttleFramesToPct(frames, totalFrames) {
  if (!Number.isFinite(frames) || !Number.isFinite(totalFrames) || totalFrames <= 0) return null;
  return Math.min(100, Math.max(0, (frames / totalFrames) * 100));
}

/** Jog-wheel step for a direction ('forward' → +1 fr, 'backward' → −60 fr).
 *  Unknown direction throws — the wheel has exactly two directions. */
export function jogStepFrames(direction) {
  if (direction === 'forward') return JOG_FORWARD_FRAMES;
  if (direction === 'backward') return JOG_BACKWARD_FRAMES;
  throw new Error(`jog direction must be 'forward' or 'backward' (got ${JSON.stringify(direction)})`);
}

/** Jog offset readout ('+1 fr' / '−60 fr'; prototype shows the signed frame
 *  count next to the self-centering handle). */
export function formatJogFrames(frames) {
  const n = Number.isFinite(frames) ? frames : 0;
  return `${n >= 0 ? '+' : '−'}${Math.abs(n)} fr`;
}

/**
 * SET-modal live filename preview (prototype: `Clip files: {prefix}_{match}_…`).
 * Shows the D-9 take-name prefix (round + match); the trailing `_…` stands
 * for the take number and the per-deck `_{mac4}` suffix (naming.js grammar).
 */
export function setFilenamePreview({ prefix, match } = {}) {
  const p = String(prefix ?? '').trim();
  if (!p) throw new Error('filename preview requires a prefix (roundPrefix)');
  if (match === undefined || match === null || String(match).trim() === '') {
    throw new Error('filename preview requires a match number');
  }
  return `Clip files: ${p}_${String(match).trim()}_…`;
}