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
// Corrupt-line quarantine (finding 9): a read never throws on a corrupt or
// partial line. Each bad line is moved — never deleted — to a sidecar
// <eventId>.jsonl.corrupt (deterministic path: the event file's own directory,
// base name + ".corrupt"). Every quarantine run appends a timestamped header
// ("# quarantine run <ISO> from <file>"), then per bad line a
// "# line <N>: <problem>" marker with the raw line beneath it. The event file
// is then rewritten with only the intact lines, so replay and seq derivation
// count intact records only. Each quarantined line is logged at ERROR (file,
// 1-based line number, parse failure). A file with no corrupt lines is
// returned byte-for-byte untouched: no sidecar, no rewrite, no log, identical
// seqs. R-43 still holds — nothing is silently skipped: every quarantined line
// is preserved in the sidecar and announced loudly.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createLogger } from './log.js';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// Deterministic sidecar location for an event file's quarantined lines. Kept
// beside the event file (same directory, base name + ".corrupt") so an offline
// review of one event file finds its quarantine without cross-referencing.
function sidecarFor(file) {
  return `${file}.corrupt`;
}

/**
 * Parse and shape-check one JSONL line. Returns { rec, problem }: problem is
 * null for an intact record (rec set), or a string naming why the line is
 * corrupt (rec null). These are the diagnosis criteria — quarantine and
 * integrity() agree on what "corrupt" means.
 */
function parseEventLine(line) {
  let rec;
  try {
    rec = JSON.parse(line);
  } catch (e) {
    return { rec: null, problem: `unparseable JSON: ${e.message}` };
  }
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return { rec: null, problem: 'not a JSON object' };
  if (typeof rec.seq !== 'number' || !rec.type) return { rec: null, problem: 'missing seq/type' };
  return { rec, problem: null };
}

export class EventStore {
  /**
   * @param {{dir: string, logger?: object}} opts dir holds one .jsonl file per
   *   event. logger defaults to a stdout logger — NOT NOOP — so a quarantine is
   *   loud even when the caller does not wire one: finding 9 exists because
   *   silent corruption is unrecoverable. A wired daemon logger (index.js) is
   *   preferred and takes precedence when passed.
   */
  constructor({ dir, logger = null } = {}) {
    if (!dir) throw new Error('EventStore requires { dir }');
    this.dir = dir;
    this.log = logger ?? createLogger();
    this._locks = new Map(); // eventId → promise chain serializing appends
  }

  _fileFor(eventId) {
    if (!ID_RE.test(eventId)) {
      throw new Error(`invalid event id "${eventId}" (allowed: letters, digits, . _ -; must start alphanumeric)`);
    }
    return path.join(this.dir, `${eventId}.jsonl`);
  }

  /**
   * Read an event file and quarantine corrupt lines instead of throwing.
   *
   * Intact records come back parsed, oldest first. Corrupt lines are moved to
   * the sidecar (data preserved, never deleted), the event file is rewritten
   * with the intact lines only, and each quarantined line is logged at ERROR.
   * A file with no corrupt lines is returned as-is — no rewrite, no sidecar,
   * no log — so a clean store behaves byte-for-byte as before. Missing file →
   * empty.
   *
   * Concurrency: append() calls this under the per-file lock, so a quarantine
   * rewrite is serialized with other appends. readAll() does not take the lock;
   * at boot it runs before the API serves, and after the first quarantine the
   * file is clean, so the rewrite window is a single pass over a corrupt file.
   *
   * @returns {Promise<{records: object[], quarantined: number}>} intact parsed
   *   records and the count of lines quarantined by this call.
   */
  async _readIntact(file) {
    let text;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return { records: [], quarantined: 0 };
      throw e;
    }
    const lines = text.split('\n');
    const intactRaw = [];
    const records = [];
    const corrupt = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      const { rec, problem } = parseEventLine(line);
      if (problem === null) {
        intactRaw.push(line);
        records.push(rec);
      } else {
        corrupt.push({ lineNo: i + 1, line, problem });
      }
    }
    if (corrupt.length === 0) return { records, quarantined: 0 };

    // Quarantine. Order matters: write the sidecar FIRST so the corrupt lines
    // are preserved before the event file is rewritten — a failed sidecar write
    // throws and leaves the event file untouched (fail loud, never lose data).
    const sidecar = sidecarFor(file);
    let run = `# quarantine run ${new Date().toISOString()} from ${file}\n`;
    for (const c of corrupt) run += `# line ${c.lineNo}: ${c.problem}\n${c.line}\n`;
    await fs.appendFile(sidecar, run, 'utf8');
    // Rewrite with the intact lines verbatim (byte-preserving), each newline-terminated.
    await fs.writeFile(file, intactRaw.map((l) => `${l}\n`).join(''), 'utf8');

    for (const c of corrupt) {
      this.log.error('event-store', 'quarantined corrupt event line', {
        file, line: c.lineNo, problem: c.problem, excerpt: c.line.slice(0, 120), sidecar,
      });
    }
    this.log.error('event-store', `quarantined ${corrupt.length} corrupt line(s) from ${file}`, {
      file, sidecar, quarantined: corrupt.length,
    });
    return { records, quarantined: corrupt.length };
  }

  /**
   * Append one record. Returns the stored record ({seq, ts, type, payload}).
   * seq counts intact records only: any corrupt lines are quarantined first, so
   * a torn write never shifts the sequence of the records after it.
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
      const { records } = await this._readIntact(file);
      // seq continues past the HIGHEST intact seq: a record count would
      // collide with an existing seq when a MIDDLE record was quarantined
      // (intact 1,2,4,5 counts 4 and would reissue 5).
      const seq = records.reduce((m, r) => Math.max(m, r.seq), 0) + 1;
      const record = { seq, ts: new Date().toISOString(), type, payload };
      await fs.appendFile(file, JSON.stringify(record) + '\n', 'utf8');
      return record;
    });
    this._locks.set(eventId, run.catch(() => {}));
    return run;
  }

  /**
   * Read all records of an event, oldest first. Missing event → []. Corrupt or
   * partial lines are quarantined to the sidecar (never thrown), so a power-loss
   * torn write degrades to "the incomplete record is gone, the rest replay"
   * instead of bricking boot.
   */
  async readAll(eventId) {
    const file = this._fileFor(eventId);
    const { records } = await this._readIntact(file);
    return records;
  }

  /**
   * Tail read: records with seq > `since`, oldest first, capped at `limit`
   * (0 = uncapped). Missing event → []. Corrupt lines quarantine exactly like
   * readAll. Backs the read-only /api/events tail.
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
   * an excerpt, and the count of intact records. This diagnoses WITHOUT
   * mutating — it never quarantines — so the read path and this scan can be
   * compared. It additionally reports any quarantine sidecar already present
   * (its path and line count), keeping the source of truth checkable after a
   * repair. Missing file → clean zero-record scan.
   * @param {string} eventId event scope to scan
   */
  async integrity(eventId) {
    const file = this._fileFor(eventId);
    let text;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return { eventId, file, records: 0, corrupt: [], quarantine: null };
      throw e;
    }
    const lines = text.split('\n');
    const corrupt = [];
    let records = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      const { problem } = parseEventLine(line);
      if (problem) corrupt.push({ line: i + 1, problem, excerpt: line.slice(0, 120) });
      else records++;
    }
    const quarantine = await this._quarantineReport(file);
    return { eventId, file, records, corrupt, quarantine };
  }

  /**
   * Report the quarantine sidecar for an event file (read-only diagnosis): its
   * deterministic path and the number of lines ever quarantined to it (counted
   * from the "# line " markers). null when no sidecar exists. Never mutates.
   */
  async _quarantineReport(file) {
    const sidecar = sidecarFor(file);
    let text;
    try {
      text = await fs.readFile(sidecar, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
    let lines = 0;
    for (const line of text.split('\n')) {
      if (line.startsWith('# line ')) lines++;
    }
    return { sidecar, lines };
  }
}
