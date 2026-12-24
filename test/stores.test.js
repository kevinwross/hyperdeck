// T1.5: settings-store + event-store round-trips (save→reload preserves
// takes/tags/settings), corrupt-line loud failure, and atomic-save shape.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SettingsStore, DEFAULT_SETTINGS } from '../src/daemon/settings-store.js';
import { EventStore } from '../src/daemon/event-store.js';

async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-test-'));
}

test('settings-store: missing file → defaults; save→reload round-trip', async (t) => {
  const dir = await tmpDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  const store = new SettingsStore({ file });

  const fresh = await store.load();
  assert.deepEqual(fresh, DEFAULT_SETTINGS);
  await assert.rejects(fs.stat(file), 'load must not create the file');

  const custom = {
    ...structuredClone(DEFAULT_SETTINGS),
    decks: [{ uniqueId: '02:00:00:10:00:AA', name: 'cam-1', host: '192.168.10.153', ethPort: 9993, restPort: 80 }],
    tcMasterDeckId: '02:00:00:10:00:AA',
    preRollSec: 5,
    tagLabels: ['penalty', 'score', 'defense', 'offense', 'crazy', 'note'],
  };
  await store.save(custom);
  const reloaded = await store.load();
  assert.deepEqual(reloaded, custom);

  await assert.rejects(() => store.save(null), /settings object/);
  await assert.rejects(() => store.save([1, 2]), /settings object/);
});

test('settings-store: malformed file fails loudly', async (t) => {
  const dir = await tmpDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  await fs.writeFile(file, '{ not json', 'utf8');
  const store = new SettingsStore({ file });
  await assert.rejects(store.load(), /not valid JSON/);
  await fs.writeFile(file, '[1,2,3]', 'utf8');
  await assert.rejects(store.load(), /JSON object/);
});

test('event-store: append→readAll round-trip survives reopen; order and payloads intact', async (t) => {
  const dir = await tmpDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const event = '2026-12-08-qualif-m1';
  const store = new EventStore({ dir });

  const r1 = await store.append(event, 'take-created', { takeName: 'event_qualif_1_1', decks: 4 });
  const r2 = await store.append(event, 'tag-added', { takeId: r1.payload.takeName, offsetFrames: 5400, label: 'score' });
  const r3 = await store.append(event, 'settings-changed', { preRollSec: 3 });
  assert.deepEqual([r1.seq, r2.seq, r3.seq], [1, 2, 3]);
  assert.ok(r1.ts && r2.ts && r3.ts);

  // Reopen (fresh instance, same dir) — the file is the source of truth.
  const reopened = new EventStore({ dir });
  const all = await reopened.readAll(event);
  assert.equal(all.length, 3);
  assert.deepEqual(all.map((r) => r.type), ['take-created', 'tag-added', 'settings-changed']);
  assert.deepEqual(all[1].payload, { takeId: 'event_qualif_1_1', offsetFrames: 5400, label: 'score' });
  assert.deepEqual(await reopened.listEvents(), [event]);

  // Concurrent appends serialize (single-writer lock): seqs stay unique.
  await Promise.all([
    store.append(event, 'audit', { i: 1 }),
    store.append(event, 'audit', { i: 2 }),
    store.append(event, 'audit', { i: 3 }),
  ]);
  const after = await reopened.readAll(event);
  const seqs = new Set(after.map((r) => r.seq));
  assert.equal(seqs.size, after.length, 'seq must be unique per record');
});

test('event-store: invalid ids refuse; corrupt lines quarantine instead of bricking reads', async (t) => {
  const dir = await tmpDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new EventStore({ dir });

  await assert.rejects(store.append('../escape', 'x', {}), /invalid event id/);
  await assert.rejects(store.append('evt', '', {}), /non-empty type/);

  await store.append('evt', 'take-created', { a: 1 });
  const file = path.join(dir, 'evt.jsonl');
  await fs.appendFile(file, '{"seq": 2, "broken\n', 'utf8');
  // Finding 9: a corrupt line no longer bricks the read path — readAll
  // quarantines it to the sidecar and replays the intact records.
  const recs = await store.readAll('evt');
  assert.equal(recs.length, 1, 'the intact record survives');
  assert.equal(recs[0].seq, 1);
  const sidecarText = await fs.readFile(`${file}.corrupt`, 'utf8');
  assert.ok(sidecarText.includes('{"seq": 2, "broken'), 'the raw corrupt line is preserved');
  const after = await fs.readFile(file, 'utf8');
  assert.ok(!after.includes('broken'), 'the corrupt line left the event file');

  assert.deepEqual(await store.readAll('missing-event'), []);
  assert.deepEqual(await new EventStore({ dir: path.join(dir, 'nope') }).listEvents(), []);
});
test('event-store readSince tails by seq with a limit (task-6)', async (t) => {
  const dir = await tmpDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new EventStore({ dir });
  await store.append('tail-ev', 'a', { i: 1 });
  await store.append('tail-ev', 'b', { i: 2 });
  await store.append('tail-ev', 'c', { i: 3 });
  const all = await store.readSince('tail-ev', 0);
  assert.deepEqual(all.map((r) => r.seq), [1, 2, 3]);
  const tail = await store.readSince('tail-ev', 2);
  assert.deepEqual(tail.map((r) => r.type), ['c']);
  const capped = await store.readSince('tail-ev', 0, 2);
  assert.deepEqual(capped.map((r) => r.type), ['a', 'b']);
  assert.deepEqual(await store.readSince('missing-ev', 0), []);
});

test('integrity scan reports corrupt lines with numbers and excerpts, mutates nothing (task-17)', async (t) => {
  const dir = await tmpDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new EventStore({ dir });
  await store.append('scan-ev', 'a', { i: 1 });
  await store.append('scan-ev', 'b', { i: 2 });

  // Clean scan before tampering.
  let report = await store.integrity('scan-ev');
  assert.equal(report.records, 2);
  assert.deepEqual(report.corrupt, []);

  // Tamper: one unparseable line, one shape-invalid line, one missing seq.
  const file = path.join(dir, 'scan-ev.jsonl');
  await fs.appendFile(file, '{ not json\n', 'utf8');
  await fs.appendFile(file, '[1,2,3]\n', 'utf8');
  await fs.appendFile(file, JSON.stringify({ ts: 'x', type: 'c' }) + '\n', 'utf8');

  // Diagnosis BEFORE any read repairs it: integrity never quarantines, so the
  // whole picture is visible while the bad lines are still in the file.
  report = await store.integrity('scan-ev');
  assert.equal(report.records, 2, 'the intact records still count');
  assert.equal(report.corrupt.length, 3);
  assert.equal(report.corrupt[0].line, 3);
  assert.match(report.corrupt[0].problem, /unparseable/);
  assert.equal(report.corrupt[1].problem, 'not a JSON object');
  assert.equal(report.corrupt[2].problem, 'missing seq/type');
  assert.ok(report.corrupt.every((c) => typeof c.excerpt === 'string'));

  // Finding 9: an append after tampering still works — it quarantines the bad
  // lines first and takes the next seq past the highest intact one.
  const d = await store.append('scan-ev', 'd', { i: 4 });
  assert.equal(d.seq, 3, 'seq continues past the intact records, not the line count');

  report = await store.integrity('scan-ev');
  assert.equal(report.records, 3, 'the repaired file counts the intact records');
  assert.deepEqual(report.corrupt, []);
  assert.equal(report.quarantine.lines, 3, 'the sidecar reports every quarantined line');

  // The read path replays the repaired file.
  assert.equal((await store.readAll('scan-ev')).length, 3);

  // Missing event: clean zero-record scan, not an error.
  const missing = await store.integrity('never-written');
  assert.equal(missing.records, 0);
  assert.deepEqual(missing.corrupt, []);
});
