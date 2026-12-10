// shared/naming.js — the D-9 file-naming grammar (single owner; take-manager
// and the clip-selector readback both go through here).
//
// Grammar:
//   take name      = {event}_{round}_{match}_{take}   (shared by the fleet)
//   on-deck file   = {takeName}_{mac4}                (deck appends .mp4 —
//                    pass clipName WITHOUT extension; verified in probes)
//   mac4           = last 4 hex digits of the deck's MAC / `unique id`
//                    (the stable key; IPs drift — testbench §1)
//   readback       = strip `_{mac4}` + extension to recover the take name
//
// All components are sanitised: filesystem-hostile characters collapse to "_".
const UNSAFE = /[^A-Za-z0-9._-]+/g;

/** Sanitise one name component for filesystem use. */
export function sanitizeComponent(part) {
  return String(part ?? '').replace(UNSAFE, '_');
}

/**
 * Last 4 hex digits of a MAC-format unique id, uppercase.
 * "02:00:00:10:00:AA" → "00AA". Null when the id carries fewer than 4 hex
 * digits (never guess — callers must surface it, not silently name files).
 */
export function mac4FromUniqueId(uniqueId) {
  const hex = String(uniqueId ?? '').replace(/[^0-9A-Fa-f]/g, '');
  if (hex.length < 4) return null;
  return hex.slice(-4).toUpperCase();
}

/**
 * Build the fleet-shared take name.
 * @param {{event: string, round: string, match: string|number, take: string|number}} parts
 */
export function makeTakeName({ event, round, match, take }) {
  const parts = [event, round, match, take].map((p) => {
    const s = sanitizeComponent(p);
    if (!s) throw new Error(`take name parts must be non-empty (got "${p}")`);
    return s;
  });
  return parts.join('_');
}

/**
 * The on-deck clipName for a take (no extension — the deck appends .mp4).
 * @param {string} takeName from makeTakeName
 * @param {string} uniqueId deck MAC-format unique id
 * @returns {string} `{takeName}_{mac4}`
 * @throws when mac4 cannot be derived (fail loud, never mis-name footage)
 */
export function deckClipName(takeName, uniqueId) {
  const mac4 = mac4FromUniqueId(uniqueId);
  if (!mac4) throw new Error(`cannot derive mac4 from unique id "${uniqueId}"`);
  return `${sanitizeComponent(takeName)}_${mac4}`;
}

/**
 * Recover the take name from an on-deck file name (readback, R-08/D-9).
 * Strips the extension and one trailing `_{mac4}` segment when present.
 * @param {string} fileName e.g. "event_qualif_1_2_00AA.mp4"
 */
export function stripDeckSuffix(fileName) {
  const base = String(fileName ?? '').replace(/\.[A-Za-z0-9]+$/, '');
  const stripped = base.replace(/_[0-9A-Fa-f]{4}$/, '');
  // Only treat it as a deck suffix when something remains (a take name is
  // never empty); otherwise the file simply had no suffix.
  return stripped.length > 0 ? stripped : base;
}