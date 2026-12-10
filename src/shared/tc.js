// shared/tc.js — timecode math used by daemon, UI, and tests (architecture
// §12: src/shared depends on nothing project-internal).
//
// Conventions (from the bench-proven probes):
// - TC strings are "HH:MM:SS:FF" at the deck's frame rate.
// - Frame math is done at each deck's OWN rate (units may differ); cross-deck
//   comparisons happen in SECONDS (frames / fps), per fanout-record.js.
// - "reference locked" is never a TC indicator (empirical-findings §11).

/**
 * Frames → "HH:MM:SS:FF" at `fps` (negative clamps to zero).
 * Canonical formatter; tools/fake-deck-server.js re-exports it.
 */
export function formatFrames(frames, fps = 60) {
  const f = Math.max(0, Math.round(frames));
  const rate = Math.round(fps);
  const ff = f % rate;
  const totalSec = Math.floor(f / rate);
  const ss = totalSec % 60;
  const mm = Math.floor(totalSec / 60) % 60;
  const hh = Math.floor(totalSec / 3600);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(hh)}:${p2(mm)}:${p2(ss)}:${p2(ff)}`;
}

/**
 * Frame rate from a video format name, e.g. "1920x1080p60" → 60,
 * "1920x1080p29.97" → 29.97. Null when the name carries no rate.
 */
export function fpsFromFormatName(name) {
  const m = /p(\d+(?:\.\d+)?)/.exec(String(name ?? ''));
  return m ? parseFloat(m[1]) : null;
}

/**
 * "HH:MM:SS:FF" → frames at `fps` (float; 29.97-rate math stays fractional).
 * Null/invalid input → null (callers treat null as "unreadable", never 0).
 */
export function tcToFrames(tc, fps) {
  if (!tc || !fps) return null;
  const p = String(tc).split(':').map(Number);
  if (p.length !== 4 || p.some((n) => Number.isNaN(n))) return null;
  return (p[0] * 3600 + p[1] * 60 + p[2]) * fps + p[3];
}

/** Frames → "HH:MM:SS:FF" at `fps` (fractional frames rounded). */
export function framesToTc(frames, fps) {
  if (frames === null || frames === undefined || !fps) return null;
  return formatFrames(frames, fps);
}

/** "HH:MM:SS:FF" → seconds at `fps`. Null when unreadable. */
export function tcToSeconds(tc, fps) {
  const f = tcToFrames(tc, fps);
  return f === null ? null : f / fps;
}

/**
 * Lockstep spread across sampled decks, in seconds (the cross-rate-safe
 * comparison). Returns null when fewer than 2 decks have readable samples.
 * @param {Array<{seconds: number|null}>} samples
 */
export function lockstepSpreadSec(samples) {
  const secs = samples.map((s) => s.seconds).filter((s) => s !== null);
  if (secs.length < 2) return null;
  return Math.max(...secs) - Math.min(...secs);
}