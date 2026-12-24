// event-store quarantine (finding 9): a corrupt or partial JSONL line must not
// brick boot. These tests describe the behavior Kevin approved — QUARANTINE +
// LOUD WARN — against the real file system in a temp dir: corrupt lines move to
// a deterministic sidecar (data preserved), replay and seq derivation count
// intact records only, every quarantined line is logged at ERROR, integrity()
// reports the quarantine, and a clean file is untouched byte-for-byte.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventStore } from '../src/daemon/event-store.js';
import { createLogger } from '../src/daemon/log.js';

async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-quarantine-'));
}

// A logger that captures every structured record so a test can assert on the
// loud-warn contract without polluting stdout.
function captureLogger() {
  const records = [];
  const logger = createLogger({ level: 'debug', stream: { write: (s) => records.push(JSON.parse(s)) } });
  return { records, logger };
}

test('a corrupt line among intact records is quarantined, replay stays contiguous, boot survives', async (t) => {
  const dir = await tmpDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { records: logs, logger } = captureLogger();
  const store = new EventStore({ dir, logger });
  const event = 'rack-2026';
  const file = path.join(dir, `${event}.jsonl`);
  const sidecar = `${file}.corrupt`;

  // 3 intact (seq 1-3) + 1 corrupt garbage line + 2 intact (seq 4-5). The torn
  // line sits at 1-based line 4; the intact records keep their original seqs.
  const corruptLine = '{"seq": 4, "broken';
  const lines = [];
  for (let seq = 1; seq <= 3; seq++) lines.push(JSON.stringify({ seq, ts: 't', type: 'take-created', payload: { seq } }));
  lines.push(corruptLine);
  for (const seq of [4, 5]) lines.push(JSON.stringify({ seq, ts: 't', type: 'tag-added', payload: { seq } }));
  await fs.writeFile(file, lines.map((l) => `${l}\n`).join(''), 'utf8');

  // Boot replay: the 5 intact records come back, corrupt line skipped, seqs contiguous.
  const replayed = await store.readAll(event);
  assert.equal(replayed.length, 5, 'the 5 intact records replay');
  assert.deepEqual(replayed.map((r) => r.seq), [1, 2, 3, 4, 5], 'intact seqs are contiguous and unchanged');

  // The sidecar preserves the corrupt line with its original line number and a timestamped run header.
  const sidecarText = await fs.readFile(sidecar, 'utf8');
  assert.match(sidecarText, /^# quarantine run \S+ from /m, 'timestamped run header');
  assert.ok(sidecarText.includes('# line 4:'), 'the original 1-based line number is recorded');
  assert.ok(sidecarText.includes(corruptLine), 'the raw corrupt line is preserved, never deleted');

  // Loud ERROR per quarantined line, naming file + line + parse failure.
  const errors = logs.filter((r) => r.level === 'error' && r.category === 'event-store');
  assert.ok(errors.length >= 1, 'at least one ERROR logged');
  const lineErr = errors.find((r) => r.line === 4);
  assert.ok(lineErr, 'an ERROR names the corrupt line number');
  assert.equal(lineErr.file, file);
  assert.match(lineErr.problem, /unparseable/);
  assert.equal(lineErr.sidecar, sidecar);

  // integrity() keeps diagnosing and additionally reports the quarantine.
  const report = await store.integrity(event);
  assert.deepEqual(report.corrupt, [], 'the rewritten event file is clean');
  assert.equal(report.records, 5);
  assert.equal(report.quarantine.lines, 1, 'integrity reports the quarantined line count');
  assert.equal(report.quarantine.sidecar, sidecar, 'integrity reports the deterministic sidecar path');
});

test('a clean event file is returned byte-for-byte with no sidecar, no log, and identical seqs', async (t) => {
  const dir = await tmpDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { records: logs, logger } = captureLogger();
  const store = new EventStore({ dir, logger });
  const event = 'clean-2026';
  const file = path.join(dir, `${event}.jsonl`);

  // Deliberately non-normalized formatting (extra spaces, key order) so a
  // byte-for-byte rewrite would be detectable.
  const raw =
    '{"seq":1, "ts":"a", "type":"x", "payload":{}}\n' +
    '{"seq":2,"ts":"b","type":"y","payload":{"k":[1,2]}}\n';
  await fs.writeFile(file, raw, 'utf8');

  const replayed = await store.readAll(event);
  assert.equal(replayed.length, 2);
  assert.deepEqual(replayed.map((r) => r.seq), [1, 2]);

  const after = await fs.readFile(file, 'utf8');
  assert.equal(after, raw, 'a clean file is not rewritten — bytes are identical');
  assert.deepEqual(logs, [], 'a clean read produces no log noise');
  await assert.rejects(fs.stat(`${file}.corrupt`), 'no sidecar is created for a clean file');

  const report = await store.integrity(event);
  assert.equal(report.records, 2);
  assert.deepEqual(report.corrupt, []);
  assert.equal(report.quarantine, null, 'no quarantine is reported for a clean file');
});

test('a truncated last line from power loss is quarantined and the next append reuses its seq', async (t) => {
  const dir = await tmpDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { records: logs, logger } = captureLogger();
  const store = new EventStore({ dir, logger });
  const event = 'power-2026';
  const file = path.join(dir, `${event}.jsonl`);

  // Two committed records, then a torn third (mid-write, truncated, no trailing
  // newline) — the realistic power-loss shape.
  const committed =
    `${JSON.stringify({ seq: 1, ts: 'a', type: 'take-created', payload: { n: 1 } })}\n` +
    `${JSON.stringify({ seq: 2, ts: 'b', type: 'take-created', payload: { n: 2 } })}\n`;
  const torn = JSON.stringify({ seq: 3, ts: 'c', type: 'take-created', payload: { n: 3 } }).slice(0, 30);
  await fs.writeFile(file, committed + torn, 'utf8');

  const replayed = await store.readAll(event);
  assert.equal(replayed.length, 2, 'only the committed records replay');
  assert.deepEqual(replayed.map((r) => r.seq), [1, 2]);

  const sidecarText = await fs.readFile(`${file}.corrupt`, 'utf8');
  assert.ok(sidecarText.includes(torn), 'the torn line is preserved in the sidecar');
  assert.ok(logs.some((r) => r.level === 'error' && r.category === 'event-store'), 'the torn line is logged');

  // seq derivation counts intact records only: the torn seq-3 never committed,
  // so the next append correctly takes seq 3.
  const rec = await store.append(event, 'take-created', { n: 9 });
  assert.equal(rec.seq, 3, "the next record reuses the torn record's seq");
  const all = await store.readAll(event);
  assert.deepEqual(all.map((r) => r.seq), [1, 2, 3]);
});

test('a second corrupt line appends a new run header; the sidecar accumulates, nothing is deleted', async (t) => {
  const dir = await tmpDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { logger } = captureLogger();
  const store = new EventStore({ dir, logger });
  const event = 'multi-2026';
  const file = path.join(dir, `${event}.jsonl`);
  const sidecar = `${file}.corrupt`;

  await fs.writeFile(file, `${JSON.stringify({ seq: 1, ts: 'a', type: 'x', payload: {} })}\nnot-json-one\n`, 'utf8');
  await store.readAll(event); // quarantines "not-json-one"
  await fs.appendFile(file, `${JSON.stringify({ seq: 2, ts: 'b', type: 'y', payload: {} })}\nnot-json-two\n`, 'utf8');
  await store.readAll(event); // quarantines "not-json-two" in a second run

  const sidecarText = await fs.readFile(sidecar, 'utf8');
  const runs = sidecarText.split('\n').filter((l) => l.startsWith('# quarantine run '));
  assert.equal(runs.length, 2, 'each quarantining run appends its own timestamped header');
  assert.ok(sidecarText.includes('not-json-one') && sidecarText.includes('not-json-two'), 'both bad lines are preserved');

  const report = await store.integrity(event);
  assert.equal(report.quarantine.lines, 2, 'integrity counts every line ever quarantined');
});

test('a quarantined middle record does not collide seqs on the next append', async (t) => {
  const dir = await tmpDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { logger } = captureLogger();
  const store = new EventStore({ dir, logger });
  const event = 'gap-ev';
  const file = path.join(dir, `${event}.jsonl`);

  // Intact seqs 1, 2, 4, 5 with the seq-3 record torn out: a record-count next
  // seq would be 4+1 = 5 — colliding with the live seq 5. max(intact)+1 issues 6.
  const lines = [1, 2].map((seq) => JSON.stringify({ seq, ts: 't', type: 'a', payload: { seq } }));
  lines.push('{"seq": 3, "torn');
  lines.push(...[4, 5].map((seq) => JSON.stringify({ seq, ts: 't', type: 'a', payload: { seq } })));
  await fs.writeFile(file, lines.map((l) => `${l}\n`).join(''), 'utf8');

  const replayed = await store.readAll(event);
  assert.deepEqual(replayed.map((r) => r.seq), [1, 2, 4, 5], 'the intact seqs survive with the gap');

  const next = await store.append(event, 'b', {});
  assert.equal(next.seq, 6, 'the next seq is max(intact)+1 — a count would collide with 5');

  const all = await store.readAll(event);
  const seqs = all.map((r) => r.seq);
  assert.deepEqual(seqs, [1, 2, 4, 5, 6]);
  assert.equal(new Set(seqs).size, seqs.length, 'no seq collision');
});