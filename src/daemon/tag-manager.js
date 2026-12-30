// tag-manager — take-anchored tags (R-44 / D-4), match scoping (R-20),
// label edit, delete + short undo + duplicate suppression (R-44 / R-56),
// and one-click export CSV/JSON/playlist (T4.4).
//
// Boundary: persistence goes through the event-store ONLY; this module never
// opens a deck socket. Callers (the orchestrator) pass the anchor data — the
// take record, the TC master's current `display` TC, the master's commanded
// clip name — because only the orchestrator owns deck sessions and takes.
//
// Take-anchored model (D-4): every tag stores `offsetFrames` from the take's
// start TC plus the cached absolute TC, so tags survive master resets/swaps
// and the 24 h wrap. Live captures during a recording have no verified
// start TC yet → offsetFrames is null and backfilled when verify settles
// (backfillTakeStart). Absolute TC is the source of truth; offsets are derived.
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { tcToFrames } from '../shared/tc.js';
import { sanitizeComponent } from '../shared/naming.js';

export const TAG_SOURCES = Object.freeze({ LIVE: 'live', REVIEW: 'review', BACKFILL: 'backfill' });
export const LABEL_MAX = 16;          // in-place tag label edit cap (plan §UI)
export const PRESET_LABEL_MAX = 8;    // preset button row cap (plan §UI; settings-side)
export const UNDO_WINDOW_MS = 10_000; // R-44 "short undo" (process-lifetime; not persisted)
export const PRESET_COUNT = 6;        // R-19 fixed six tag buttons

const EXPORT_CONTENT_TYPE = Object.freeze({
  json: 'application/json',
  csv: 'text/csv',
  m3u8: 'application/x-mpegURL',
});

function validTc(tc, fps) {
  return typeof tc === 'string' && tcToFrames(tc, fps) !== null;
}

/** RFC 4180 field escaping for CSV export. */
function csvField(value) {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Operator-facing disk label for a take-deck record (field round 13): the
 * roll-time stamp when present, else the verify-time find. Null when the deck
 * never answered /media — exports say "unknown", never guess.
 */
function diskLabel(deck) {
  const disk = deck?.disk ?? deck?.foundOn ?? null;
  if (!disk) return null;
  return `${disk.deviceName ?? '?'}/${disk.volumeName || '?'}`;
}

/** Disk holding the file a tag points at (its deck record; master fallback). */
function diskLabelOfTake(take, takeFile) {
  const decks = take?.decks ?? [];
  const deck = decks.find((d) => {
    const commanded = d.commandedClip ?? (d.expectedFile ? d.expectedFile.replace(/\.mp4$/, '') : null);
    return commanded === takeFile;
  }) ?? decks[0];
  return diskLabel(deck);
}

/** Distinct disk labels across a take's decks — where the footage lives. */
function diskLabelsOfTake(take) {
  const labels = new Set();
  for (const d of take?.decks ?? []) {
    const label = diskLabel(d);
    if (label) labels.add(label);
  }
  return [...labels];
}

export class TagManager extends EventEmitter {
  /**
   * @param {{eventStore: import('./event-store.js').EventStore, eventId: string}} opts
   */
  constructor({ eventStore, eventId }) {
    super();
    if (!eventStore || !eventId) throw new Error('TagManager requires { eventStore, eventId }');
    this.eventStore = eventStore;
    this.eventId = eventId;
    this.tags = new Map();   // tagId → tag record
    this._undo = new Map();  // undoToken → { id, expiresAt }
    this._pending = new Set();
    this._seq = 0;
  }

  _append(type, payload) {
    const p = this.eventStore.append(this.eventId, type, payload);
    this._pending.add(p);
    // Remove from _pending on success OR failure without leaving a derived
    // rejection unhandled (callers still see the rejection via the returned
    // promise; settle() classifies failures with allSettled).
    p.then(
      () => this._pending.delete(p),
      () => this._pending.delete(p)
    );
    return p;
  }

  /** Await all in-flight persistence (tests / shutdown). */
  async settle() {
    while (this._pending.size > 0) {
      await Promise.allSettled([...this._pending]);
    }
  }

  /**
   * Capture a tag on a take. `take` is the take record (read-only here);
   * `absTc` is the TC master's current display TC at press time; `fps` is
   * required when `take.startTc` is known (offset derivation) — live captures
   * during a recording pass startTc: null and get backfilled later.
   * Duplicate suppression (R-44): an existing live tag with the same
   * (takeId, absTc, label) is returned instead of creating a second one.
   * @returns {Promise<{tag: object, duplicate: boolean}>}
   */
  async capture({ take, absTc, label, presetLabelId = null, source, takeFile = null, fps = null }) {
    if (!take || !take.takeName) throw new Error('capture requires a take with a takeName');
    if (!validTc(absTc, fps ?? 60)) throw new Error(`capture requires a parseable absTc (got ${JSON.stringify(absTc)})`);
    if (typeof label !== 'string') throw new Error('capture requires a string label');
    if (label.length > LABEL_MAX) throw new Error(`label exceeds ${LABEL_MAX} chars (${label.length})`);
    if (!Object.values(TAG_SOURCES).includes(source)) throw new Error(`capture source must be one of ${Object.values(TAG_SOURCES).join('/')} (got ${JSON.stringify(source)})`);
    if (presetLabelId !== null && (!Number.isInteger(presetLabelId) || presetLabelId < 0 || presetLabelId >= PRESET_COUNT)) {
      throw new Error(`presetLabelId must be null or 0..${PRESET_COUNT - 1} (got ${JSON.stringify(presetLabelId)})`);
    }
    const useFps = fps ?? 60;
    let offsetFrames = null;
    if (take.startTc) {
      if (validTc(take.startTc, useFps)) {
        offsetFrames = tcToFrames(absTc, useFps) - tcToFrames(take.startTc, useFps);
      }
    }
    const existing = this._findDuplicate(take.takeName, absTc, label);
    if (existing) return { tag: existing, duplicate: true };

    const tag = {
      id: `tag_${++this._seq}_${randomUUID().slice(0, 8)}`,
      takeId: take.takeName,
      matchId: take.matchId != null ? String(take.matchId) : null,
      offsetFrames,
      absTc,
      label,
      presetLabelId,
      takeFile: takeFile !== null ? String(takeFile) : null,
      source,
      createdAt: new Date().toISOString(),
      editedAt: null,
      deleted: false,
      deletedAt: null,
    };
    this.tags.set(tag.id, tag);
    await this._append('tag-added', { tag: structuredClone(tag) });
    this.emit('tag', { kind: 'tag-added', tag: structuredClone(tag) });
    return { tag: structuredClone(tag), duplicate: false };
  }

  _findDuplicate(takeId, absTc, label) {
    for (const t of this.tags.values()) {
      if (!t.deleted && t.takeId === takeId && t.absTc === absTc && t.label === label) return t;
    }
    return null;
  }

  /**
   * Backfill offsetFrames for a take's tags once its start TC is verified
   * (live captures during a recording have none yet). Persists one
   * tag-updated event per filled tag; returns the number filled.
   */
  async backfillTakeStart(takeName, startTc, fps = 60) {
    if (typeof takeName !== 'string' || !takeName) throw new Error('backfillTakeStart requires a takeName');
    if (!validTc(startTc, fps)) throw new Error(`backfillTakeStart requires a parseable startTc (got ${JSON.stringify(startTc)})`);
    const startFrames = tcToFrames(startTc, fps);
    let count = 0;
    for (const t of this.tags.values()) {
      if (t.takeId === takeName && t.offsetFrames === null && !t.deleted && validTc(t.absTc, fps)) {
        t.offsetFrames = tcToFrames(t.absTc, fps) - startFrames;
        t.editedAt = new Date().toISOString();
        count++;
        await this._append('tag-updated', { tag: structuredClone(t) });
        this.emit('tag', { kind: 'tag-updated', tag: structuredClone(t) });
      }
    }
    if (count > 0) {
      await this._append('tag-backfill', { takeName, startTc, fps, count });
    }
    return count;
  }

  /**
   * Tags, deterministic order: takeId asc, then offsetFrames asc (nulls last,
   * tie-break absTc). `match` filters by matchId; `takeId` filters by take
   * (the selector's per-take view); deleted tags are excluded unless
   * `includeDeleted`.
   */
  list({ match = null, takeId = null, includeDeleted = false } = {}) {
    const out = [];
    for (const t of this.tags.values()) {
      if (t.deleted && !includeDeleted) continue;
      if (match !== null && String(t.matchId) !== String(match)) continue;
      if (takeId !== null && t.takeId !== takeId) continue;
      out.push(t);
    }
    out.sort((a, b) => {
      if (a.takeId !== b.takeId) return a.takeId < b.takeId ? -1 : 1;
      const ao = a.offsetFrames, bo = b.offsetFrames;
      if (ao !== null && bo !== null && ao !== bo) return ao - bo;
      if (ao !== bo) return ao === null ? 1 : -1;
      return a.absTc < b.absTc ? -1 : a.absTc > b.absTc ? 1 : 0;
    });
    return structuredClone(out);
  }

  get(id) {
    const t = this.tags.get(id);
    return t ? structuredClone(t) : null;
  }

  /** In-place label edit (R-20): ≤16 chars, saved on confirm. */
  async editLabel(id, label) {
    const t = this.tags.get(id);
    if (!t) throw new Error(`unknown tag: ${id}`);
    if (t.deleted) throw new Error(`tag is deleted: ${id}`);
    if (typeof label !== 'string') throw new Error('label must be a string');
    if (label.length > LABEL_MAX) throw new Error(`label exceeds ${LABEL_MAX} chars (${label.length})`);
    if (label === t.label) return structuredClone(t);
    t.label = label;
    t.editedAt = new Date().toISOString();
    await this._append('tag-updated', { tag: structuredClone(t) });
    this.emit('tag', { kind: 'tag-updated', tag: structuredClone(t) });
    return structuredClone(t);
  }

  /**
   * Delete with a short undo window (R-44 / R-56). The tag is marked deleted
   * (not removed) so restore is exact; the undo token lives in memory only —
   * a restart loses pending undos (documented trade-off; the tag itself and
   * its deletion are durable).
   * @returns {Promise<{tag: object, undoToken: string, expiresAt: number}>}
   */
  async remove(id, { undoWindowMs = UNDO_WINDOW_MS } = {}) {
    const t = this.tags.get(id);
    if (!t) throw new Error(`unknown tag: ${id}`);
    if (t.deleted) throw new Error(`tag already deleted: ${id}`);
    t.deleted = true;
    t.deletedAt = new Date().toISOString();
    const undoToken = randomUUID();
    const expiresAt = Date.now() + undoWindowMs;
    this._undo.set(undoToken, { id, expiresAt });
    await this._append('tag-deleted', { id, takeId: t.takeId, undoToken, expiresAt });
    this.emit('tag', { kind: 'tag-deleted', id, takeId: t.takeId, undoToken, expiresAt });
    return { tag: structuredClone(t), undoToken, expiresAt };
  }

  /** Restore a tag inside its undo window. Expired/unknown tokens throw. */
  async restore(undoToken) {
    this._sweepUndo();
    const entry = this._undo.get(undoToken);
    if (!entry) throw new Error('undo token unknown or expired (R-44 undo window)');
    const t = this.tags.get(entry.id);
    if (!t) throw new Error(`undo target gone: ${entry.id}`);
    t.deleted = false;
    t.deletedAt = null;
    this._undo.delete(undoToken);
    await this._append('tag-restored', { tag: structuredClone(t) });
    this.emit('tag', { kind: 'tag-restored', tag: structuredClone(t) });
    return structuredClone(t);
  }

  _sweepUndo() {
    const now = Date.now();
    for (const [token, e] of this._undo) {
      if (e.expiresAt <= now) this._undo.delete(token);
    }
  }

  /**
   * One-click export (R-44 / T4.4): tags (+ the take records the caller
   * passes for join context) as JSON, CSV, or a review playlist (M3U8).
   * Playlist entries are tags in chronological order per take: #EXTINF spans
   * from the tag to the next tag in the same take (last tag: take end;
   * unknown duration: -1), URI = the captured take file.
   * @param {{format: 'json'|'csv'|'m3u8', match?: string|null, takes?: Array}} opts
   * @returns {Promise<{format: string, filename: string, contentType: string, content: string}>}
   */
  async export({ format, match = null, takes = [] } = {}) {
    if (!Object.hasOwn(EXPORT_CONTENT_TYPE, format)) {
      throw new Error(`export format must be one of ${Object.keys(EXPORT_CONTENT_TYPE).join('/')} (got ${JSON.stringify(format)})`);
    }
    const tags = this.list({ match });
    const takeById = new Map(takes.map((t) => [t.takeName, t]));
    const joined = tags.map((tag) => {
      const take = takeById.get(tag.takeId);
      return { ...tag, takeStatus: take ? take.status : null, takeDisk: take ? diskLabelOfTake(take, tag.takeFile) : null };
    });
    const stamp = sanitizeComponent(this.eventId);
    const scope = match !== null && match !== '' ? `_match${sanitizeComponent(String(match))}` : '';
    const base = `tags_${stamp}${scope}`;
    let content;
    let filename;
    if (format === 'json') {
      filename = `${base}.json`;
      content = JSON.stringify({
        event: this.eventId,
        exportedAt: new Date().toISOString(),
        match: match !== null ? String(match) : null,
        takes: takes.map((t) => ({
          takeName: t.takeName, matchId: t.matchId ?? null, status: t.status ?? null,
          startTc: t.startTc ?? null, commandedDurationSec: t.commandedDurationSec ?? null,
          decks: (t.decks ?? []).map((d) => ({
            uniqueId: d.uniqueId, expectedFile: d.expectedFile ?? null, file: d.file ?? null,
            frameCount: d.frameCount ?? null, disk: d.disk ?? null, foundOn: d.foundOn ?? null,
          })),
        })),
        tags: joined,
      }, null, 2) + '\n';
    } else if (format === 'csv') {
      filename = `${base}.csv`;
      const header = ['takeName', 'matchId', 'offsetFrames', 'absTc', 'label', 'presetLabelId', 'source', 'takeFile', 'takeStatus', 'takeDisk', 'createdAt'];
      const rows = joined.map((t) => [
        t.takeId, t.matchId, t.offsetFrames, t.absTc, t.label, t.presetLabelId, t.source, t.takeFile, t.takeStatus, t.takeDisk, t.createdAt,
      ].map(csvField).join(','));
      content = header.join(',') + '\n' + rows.join('\n') + (rows.length ? '\n' : '');
    } else {
      filename = `${base}.m3u8`;
      content = this._playlist(joined, takeById);
    }
    return { format, filename, contentType: EXPORT_CONTENT_TYPE[format], content };
  }

  _playlist(tags, takeById) {
    const lines = ['#EXTM3U'];
    // Group by take, takes in chronological order (startedAt), tags within a
    // take in offset order (list() order).
    const byTake = new Map();
    for (const t of tags) {
      if (!byTake.has(t.takeId)) byTake.set(t.takeId, []);
      byTake.get(t.takeId).push(t);
    }
    const takeNames = [...byTake.keys()].sort((a, b) => {
      const ta = takeById.get(a), tb = takeById.get(b);
      const aa = ta?.startedAt ?? '', bb = tb?.startedAt ?? '';
      return aa < bb ? -1 : aa > bb ? 1 : a < b ? -1 : 1;
    });
    for (const name of takeNames) {
      const take = takeById.get(name);
      const takeTags = byTake.get(name);
      // Where the footage lives (field round 13): the take's disk stamps, so
      // a playlist reader knows which physical disk to mount.
      const disks = diskLabelsOfTake(take);
      if (disks.length > 0) lines.push(`# footage on: ${disks.join(' · ')}`);
      // Span math is in frames, so every division uses the take's deck rate —
      // a hardcoded 60 mis-sizes spans on a 29.97 fleet. The rate is the
      // first deck that reports one.
      const takeFps = (take?.decks ?? []).find((d) => Number.isFinite(d?.fps) && d.fps > 0)?.fps ?? null;
      // Take end in frames (for the last tag's duration): verified frame
      // counts, else the commanded duration at the take rate. No rate known →
      // no estimate → the last tag keeps #EXTINF:-1 (the m3u8 unknown-
      // duration marker), never a silent 60 fps guess.
      let endFrames = null;
      if (take) {
        let maxFrames = 0, fps = null;
        for (const d of take.decks ?? []) {
          if (d.frameCount && d.fps) {
            maxFrames = Math.max(maxFrames, d.frameCount);
            fps = d.fps;
          }
        }
        if (maxFrames && fps) endFrames = maxFrames;
        else if (take.commandedDurationSec && takeFps !== null) {
          endFrames = Math.round(take.commandedDurationSec * takeFps);
        }
      }
      for (let i = 0; i < takeTags.length; i++) {
        const t = takeTags[i];
        let dur = -1;
        if (t.offsetFrames !== null && takeFps !== null) {
          if (i + 1 < takeTags.length && takeTags[i + 1].offsetFrames !== null) {
            dur = (takeTags[i + 1].offsetFrames - t.offsetFrames) / takeFps;
          } else if (endFrames !== null) {
            dur = Math.max(0, (endFrames - t.offsetFrames) / takeFps);
          }
        }
        const title = t.label || t.takeFile || t.takeId;
        lines.push(`#EXTINF:${dur < 0 ? -1 : dur.toFixed(2)},${title}`);
        const file = t.takeFile ? `${t.takeFile}.mp4` : `${t.takeId}.mp4`;
        lines.push(file);
      }
    }
    return lines.join('\n') + '\n';
  }

  /**
   * Rebuild tag state from the durable event log (daemon startup). Replays
   * tag-added/tag-updated/tag-deleted/tag-restored in order; tag-backfill
   * events are audit-only (their updates are already tag-updated records).
   * Undo tokens are NOT reconstructible (in-memory by design).
   * @returns {number} tags loaded
   */
  loadFromEvents(events) {
    let loaded = 0;
    for (const e of events ?? []) {
      const p = e.payload ?? {};
      if (e.type === 'tag-added' && p.tag) {
        this.tags.set(p.tag.id, structuredClone(p.tag));
        loaded++;
      } else if (e.type === 'tag-updated' && p.tag) {
        this.tags.set(p.tag.id, structuredClone(p.tag));
      } else if (e.type === 'tag-deleted') {
        const t = this.tags.get(p.id);
        if (t) { t.deleted = true; t.deletedAt = p.deletedAt ?? e.ts ?? null; }
      } else if (e.type === 'tag-restored' && p.tag) {
        const t = this.tags.get(p.tag.id);
        if (t) { t.deleted = false; t.deletedAt = null; }
        else this.tags.set(p.tag.id, structuredClone(p.tag));
      }
      // tag-backfill: audit-only.
    }
    return loaded;
  }

  /** For /api/state: counts + pending undo visibility. */
  snapshot() {
    this._sweepUndo();
    return {
      count: [...this.tags.values()].filter((t) => !t.deleted).length,
      pendingUndo: this._undo.size,
    };
  }
}