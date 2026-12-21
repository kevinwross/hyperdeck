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

test('event-store: invalid ids and corrupt lines fail loudly', async (t) => {
  const dir = await tmpDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new EventStore({ dir });

  await assert.rejects(store.append('../escape', 'x', {}), /invalid event id/);
  await assert.rejects(store.append('evt', '', {}), /non-empty type/);

  await store.append('evt', 'take-created', { a: 1 });
  const file = path.join(dir, 'evt.jsonl');
  await fs.appendFile(file, '{"seq": 2, "broken\n', 'utf8');
  await assert.rejects(store.readAll('evt'), /corrupt record/);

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
