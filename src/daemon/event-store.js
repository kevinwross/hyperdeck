// event-store — durable append-only persistence (D-7: per-event JSONL, pure
// JS, zero native deps; backup = copy the file). The ONLY writer of
// persistence (architecture boundary): other modules call append(), never
// touch files.
//
// Layout: <dir>/<eventId>.jsonl — one JSON record per line:
//   { seq, ts, type, payload }
// seq is 1-based per event file, assigned under an in-process per-file lock
// (single-writer daemon, D-20: one process owns appends).
//
// Reads fail loudly on a corrupt line (line number + content excerpt) —
// a silently skipped record is a silently lost take/tag (R-43).
import { promises as fs } from 'node:fs';
import path from 'node:path';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export class EventStore {
  /** @param {{dir: string}} opts directory holding one .jsonl file per event */
  constructor({ dir }) {
    if (!dir) throw new Error('EventStore requires { dir }');
    this.dir = dir;
    this._locks = new Map(); // eventId → promise chain serializing appends
  }

  _fileFor(eventId) {
    if (!ID_RE.test(eventId)) {
      throw new Error(`invalid event id "${eventId}" (allowed: letters, digits, . _ -; must start alphanumeric)`);
    }
    return path.join(this.dir, `${eventId}.jsonl`);
  }

  /**
   * Append one record. Returns the stored record ({seq, ts, type, payload}).
   * @param {string} eventId event scope (e.g. '2026-12-08-wednesday-qualif')
   * @param {string} type record type (e.g. 'take-created', 'tag-added', 'settings-changed')
   * @param {object} payload free-form JSON-serializable record data
   */
  async append(eventId, type, payload) {
    if (!type || typeof type !== 'string') throw new Error('append requires a non-empty type');
    const file = this._fileFor(eventId);
    const prev = this._locks.get(eventId) || Promise.resolve();
    const run = prev.then(async () => {
      await fs.mkdir(this.dir, { recursive: true });
      let seq = 1;
      try {
        const text = await fs.readFile(file, 'utf8');
        const lines = text.split('\n').filter((l) => l.trim().length > 0);
        seq = lines.length + 1;
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      const record = { seq, ts: new Date().toISOString(), type, payload };
      await fs.appendFile(file, JSON.stringify(record) + '\n', 'utf8');
      return record;
    });
    this._locks.set(eventId, run.catch(() => {}));
    return run;
  }

  /**
   * Read all records of an event, oldest first. Missing event → [].
   * A corrupt line throws with its line number (fail loud).
   */
  async readAll(eventId) {
    const file = this._fileFor(eventId);
    let text;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
    const out = [];
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch (e) {
        throw new Error(`corrupt record at ${file}:${i + 1}: ${e.message}`);
      }
      if (typeof rec.seq !== 'number' || !rec.type) {
        throw new Error(`corrupt record at ${file}:${i + 1}: missing seq/type`);
      }
      out.push(rec);
    }
    return out;
  }

  /** List event ids present in the store (sorted). */
  /**
   * Tail read: records with seq > `since`, oldest first, capped at `limit`
   * (0 = uncapped). Missing event → []. Corrupt lines throw exactly like
   * readAll (fail loud). Backs the read-only /api/events tail.
   */
  async readSince(eventId, since = 0, limit = 0) {
    const all = await this.readAll(eventId);
    const out = all.filter((r) => r.seq > since);
    return limit > 0 ? out.slice(0, limit) : out;
  }

  /** List event ids present in the store (sorted). */
  async listEvents() {
    let entries;
    try {
      entries = await fs.readdir(this.dir);
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
    return entries
      .filter((n) => n.endsWith('.jsonl'))
      .map((n) => n.slice(0, -'.jsonl'.length))
      .sort();
  }

  /**
   * Integrity scan (task-17): walk the event file line by line and report
   * every unparseable or shape-invalid line with its 1-based line number,
   * an excerpt, and the count of intact records. The read path fails loudly
   * on the FIRST bad line; diagnosis wants the whole picture — how many,
   * where — without mutating anything. Missing file → clean zero-record scan.
   * @param {string} eventId event scope to scan
   */
  async integrity(eventId) {
    const file = this._fileFor(eventId);
    let text;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return { eventId, file, records: 0, corrupt: [] };
      throw e;
    }
    const lines = text.split('\n');
    const corrupt = [];
    let records = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      let problem = null;
      let rec = null;
      try {
        rec = JSON.parse(line);
      } catch (e) {
        problem = `unparseable JSON: ${e.message}`;
      }
      if (!problem && (!rec || typeof rec !== 'object' || Array.isArray(rec))) problem = 'not a JSON object';
      if (!problem && (typeof rec.seq !== 'number' || !rec.type)) problem = 'missing seq/type';
      if (problem) corrupt.push({ line: i + 1, problem, excerpt: line.slice(0, 120) });
      else records++;
    }
    return { eventId, file, records, corrupt };
  }
}
