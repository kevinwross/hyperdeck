// audit-log — R-51: the append-only log of actions (action, actor/client,
// time, duration, result, gate details), exportable after the event. The
// event store is the only writer of persistence, so audit records ARE
// decision events; this module owns their shape and the export view.
//
// actor values are explicit at the call site and never guessed: 'rest' /
// 'ws' for client-submitted actions, 'daemon:<reason>' for automatic ones
// (auto-stop, playback watcher, adoption), 'daemon' when the origin is the
// daemon itself with no client behind it.
/** Decision-event types that form the audit log. */
export const AUDIT_TYPES = Object.freeze([
  'gate-verdict',
  'tag-error',
  'tag-captured',
  'load-refusal',
  'take-adopted',
  'orphan-recording',
  'take-aborted',
  'still-recording',
  'stop-failure-alarm',
  'fleet-format',
  'preview-restored',
  'playback-ended',
]);

/** The R-51 record shape for one persisted decision event. */
export function auditRecordOf(event) {
  const p = event.payload ?? {};
  return {
    ts: event.ts ?? null,
    action: event.type,
    actor: p.actor ?? 'daemon',
    durationMs: Number.isFinite(p.durationMs) ? p.durationMs : null,
    result: resultOf(event.type, p),
    gate: event.type === 'gate-verdict'
      ? {
        verdict: p.verdict ?? null,
        mode: p.mode ?? null,
        reason: p.reason ?? null,
        badDecks: p.badDecks ?? [],
        degraded: p.degraded ?? false,
      }
      : null,
  };
}

function resultOf(type, p) {
  switch (type) {
    case 'gate-verdict': return p.verdict ?? null;
    case 'load-refusal': return `refused: ${p.reason ?? 'unknown'}`;
    case 'tag-error': return `error: ${p.error ?? 'unknown'}`;
    case 'tag-captured': return p.tag ? `tagged ${p.tag.label ?? 'unnamed'} @ ${p.tag.absTc ?? '?'}` : 'captured';
    case 'take-aborted': return `aborted: ${p.reason ?? 'unknown'}`;
    case 'still-recording': return `flagged ${(p.uniqueIds ?? []).length} deck(s)`;
    case 'stop-failure-alarm': return `alarm after ${p.attempts ?? '?'} attempts`;
    case 'fleet-format': {
      const results = Array.isArray(p.results) ? p.results : [];
      const confirmed = results.filter((r) => r.confirmed).length;
      return `formatted ${confirmed}/${results.length} deck(s)`;
    }
    case 'take-adopted': return 'adopted';
    case 'orphan-recording': return 'orphaned';
    case 'preview-restored': return 'restored';
    case 'playback-ended': return 'ended';
    default: return 'recorded';
  }
}

/** Persisted audit records, oldest first (the event store's order). */
export async function readAuditRecords(eventStore, eventId) {
  const all = await eventStore.readAll(eventId);
  return all.filter((e) => AUDIT_TYPES.includes(e.type)).map(auditRecordOf);
}
