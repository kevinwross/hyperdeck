// selector-model — pure data logic for the clip-selector UI (T4.3), kept
// project-shared so it is unit-testable without a browser. The UI imports it
// (the src/ui → src/shared boundary); the daemon imports it only to expose
// the same tree read-only at GET /api/selector, so external readers never
// diverge from the rendered screen. No deck access from this module.
//
// Tree contract: takes newest-first (startedAt desc), each with its tags in
// newest-first order (absolute TC desc, Kevin 2026-12-09); tags whose take is
// missing (e.g. restored from the event log before M6 take recovery) surface
// under an ORPHAN node — never silently hidden. Badges: verified → CURRENT,
// degraded → DEGRADED (impl T4.3).

/** Badge for a take row. */
export function takeBadge(take) {
  if (!take) return '—';
  if (take.status === 'verified') return 'CURRENT';
  if (take.status === 'degraded') return 'DEGRADED';
  return String(take.status ?? '—').toUpperCase();
}

/**
 * Newest-first tag order (Kevin 2026-12-09): absolute TC descending.
 * Canonical zero-padded TC strings compare lexicographically =
 * chronologically; tags without a TC sort last (offsets may still be
 * unbackfilled).
 */
function byNewestFirst(a, b) {
  const at = a.absTc ?? '';
  const bt = b.absTc ?? '';
  if (!at && bt) return 1;
  if (at && !bt) return -1;
  return at < bt ? 1 : at > bt ? -1 : 0;
}

/**
 * Build the selector tree from take records + tag records.
 * @param {Array<{takeName: string, status?: string, startedAt?: string}>} takes
 * @param {Array<{takeId: string, deleted?: boolean, offsetFrames?: number|null, absTc?: string}>} tags
 * @returns {Array<{take: object, badge: string, tags: Array}>} newest-first
 */
export function buildSelectorTree(takes, tags) {
  const byTake = new Map();
  for (const t of tags ?? []) {
    if (!t || t.deleted) continue;
    if (!byTake.has(t.takeId)) byTake.set(t.takeId, []);
    byTake.get(t.takeId).push(t);
  }
  for (const list of byTake.values()) list.sort(byNewestFirst);
  const known = new Set();
  const nodes = (takes ?? [])
    .filter((take) => take && take.takeName)
    .map((take) => {
      known.add(take.takeName);
      return { take, badge: takeBadge(take), tags: byTake.get(take.takeName) ?? [] };
    })
    .sort((a, b) => {
      const aa = a.take.startedAt ?? '';
      const bb = b.take.startedAt ?? '';
      if (aa !== bb) return aa < bb ? 1 : -1; // newest first
      return a.take.takeName < b.take.takeName ? 1 : -1;
    });
  // Orphan tags (take not in the list): surface, don't hide.
  const orphans = [];
  for (const [takeId, list] of byTake) {
    if (!known.has(takeId)) orphans.push(...list);
  }
  if (orphans.length > 0) {
    orphans.sort(byNewestFirst);
    nodes.push({
      take: { takeName: '(unanchored)', status: null, startedAt: '' },
      badge: 'ORPHAN',
      tags: orphans,
    });
  }
  return nodes;
}

/**
 * Preset button labels (R-19: six programmable labels; the row caps at 8
 * chars visually — truncation is the UI's job, the data stays intact).
 * Empty/unset labels fall back to P1..P6 placeholders.
 */
export function presetLabels(tagLabels, count = 6) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const label = Array.isArray(tagLabels) ? String(tagLabels[i] ?? '').trim() : '';
    out.push(label || `P${i + 1}`);
  }
  return out;
}

/** READY TO PLAY bar text (plan §UI): `READY TO PLAY · file @ TC`, or null. */
export function readyBarText(loaded) {
  if (!loaded || !loaded.seeked) return null;
  const file = loaded.file || loaded.takeName || '—';
  return `READY TO PLAY · ${file} @ ${loaded.targetTc ?? '—'}`;
}