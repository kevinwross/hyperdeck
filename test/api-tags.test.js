// T4.3 (API side): the tag surface over HTTP — capture (POST /api/tags),
// list + match scoping (GET /api/tags?match=), label edit (PATCH), delete +
// undo restore (DELETE + POST /api/tags/restore), export (POST /api/export),
// load-tag route validation, and the WS push of tag mutations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeFleet } from '../tools/fake-deck-server.js';
import { FleetOrchestrator } from '../src/daemon/fleet-orchestrator.js';
import { createApiServer } from '../src/daemon/api-server.js';
import { EventStore } from '../src/daemon/event-store.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'ui');

async function waitFor(fn, { timeout = 8000, interval = 100 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('waitFor timed out');
    await sleep(interval);
  }
}

async function boot(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-api-tags-'));
  const fleet = await startFakeFleet({ decks: 2 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const eventStore = new EventStore({ dir: path.join(dir, 'events') });
  const orchestrator = new FleetOrchestrator({
    roster, mode: 'simulate', eventStore, eventId: 'api-tags-test', monitorIntervalMs: 200,
    settings: { tagLabels: ['penalty', 'score', '', '', '', ''], preRollSec: 3 },
  });
  const api = createApiServer({ orchestrator, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
  const addr = await api.listen();
  t.after(async () => {
    await api.close();
    await orchestrator.stop();
    await orchestrator.tagManager?.settle().catch(() => {});
    await fleet.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await orchestrator.start();
  return { base: `http://127.0.0.1:${addr.port}`, orchestrator, addr, eventStore };
}

const post = (base, p, body) =>
  fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
const patch = (base, p, body) =>
  fetch(`${base}${p}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });

test('tag API round-trip: capture, scope, edit, delete+undo, export, WS push', async (t) => {
  const { base, orchestrator } = await boot(t);

  // Capture without a take refuses loudly (400, not 500).
  let r = await post(base, '/api/tags', { label: 'score' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /no take to tag/);

  // A take exists (created directly — no recording needed for the API surface).
  const participants = [...orchestrator.sessions.values()].map((s) => ({ uniqueId: orchestrator._uid(s), name: s.state.name }));
  const take = await orchestrator.takeManager.createTake({
    event: 'ev', round: 'r', match: 1, take: 1, participants, commandedDurationSec: 10,
  });

  // Capture via preset index (settings label 'score').
  r = await post(base, '/api/tags', { takeName: take.takeName, presetIndex: 1 });
  assert.equal(r.status, 200);
  let captured = await r.json();
  assert.equal(captured.duplicate, false);
  assert.equal(captured.tag.label, 'score');
  assert.equal(captured.tag.presetLabelId, 1);
  assert.equal(captured.tag.takeId, take.takeName);
  // (Duplicate suppression is exact-match on (takeId, absTc, label) — proven
  // at unit level in tag-manager.test.js; via HTTP the TC clock advances
  // between calls, so two captures are legitimately distinct tags.)

  // WS push: the capture surfaces to subscribers.
  const ws = new WebSocket(`ws://127.0.0.1:${(new URL(base)).port}/ws`);
  t.after(() => { if (ws.readyState < WebSocket.CLOSING) ws.close(); });
  const messages = [];
  ws.addEventListener('message', (ev) => messages.push(JSON.parse(ev.data)));
  await waitFor(() => ws.readyState === WebSocket.OPEN);
  await waitFor(() => messages.some((m) => m.type === 'state'));
  const wsBefore = messages.length;
  r = await post(base, '/api/tags', { takeName: take.takeName, label: 'crazy' });
  assert.equal(r.status, 200);
  await waitFor(() => messages.slice(wsBefore).some((m) => m.tag?.label === 'crazy'), { timeout: 5000 });

  // List + match scoping.
  let tags = await (await fetch(`${base}/api/tags`)).json();
  assert.equal(tags.length, 2);
  tags = await (await fetch(`${base}/api/tags?match=1`)).json();
  assert.equal(tags.length, 2);
  tags = await (await fetch(`${base}/api/tags?match=2`)).json();
  assert.equal(tags.length, 0);

  // Param discipline + take filter (review 2026-12-29 finding 5): an unknown
  // query param is refused by name; `take=` filters to one take's tags.
  const badParam = await fetch(`${base}/api/tags?takeName=x`);
  assert.equal(badParam.status, 400);
  assert.match((await badParam.json()).error, /unknown query param "takeName"/);
  tags = await (await fetch(`${base}/api/tags?take=${encodeURIComponent(take.takeName)}`)).json();
  assert.equal(tags.length, 2, 'the take filter returns exactly that take\'s tags');
  tags = await (await fetch(`${base}/api/tags?take=no_such_take`)).json();
  assert.equal(tags.length, 0);

  // Label edit: happy path, cap enforcement, missing field.
  const full = await (await fetch(`${base}/api/tags`)).json();
  const editId = full.find((x) => x.label === 'crazy').id;
  r = await patch(base, `/api/tags/${editId}`, { label: 'good score!' });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).label, 'good score!');
  r = await patch(base, `/api/tags/${editId}`, { label: 'x'.repeat(17) });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /exceeds 16/);
  r = await patch(base, `/api/tags/${editId}`, {});
  assert.equal(r.status, 400);

  // Delete + undo restore.
  r = await fetch(`${base}/api/tags/${editId}`, { method: 'DELETE' });
  assert.equal(r.status, 200);
  const del = await r.json();
  assert.equal(del.tag.deleted, true);
  assert.ok(del.undoToken);
  tags = await (await fetch(`${base}/api/tags`)).json();
  assert.equal(tags.length, 1, 'deleted tag leaves the default list');
  r = await post(base, '/api/tags/restore', {});
  assert.equal(r.status, 400);
  r = await post(base, '/api/tags/restore', { undoToken: del.undoToken });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).deleted, false);
  tags = await (await fetch(`${base}/api/tags`)).json();
  assert.equal(tags.length, 2);
  r = await post(base, '/api/tags/restore', { undoToken: 'bogus' });
  assert.equal(r.status, 400);

  // Export: json + csv; bad format refuses.
  r = await post(base, '/api/export', { format: 'json' });
  assert.equal(r.status, 200);
  let ex = await r.json();
  assert.equal(ex.contentType, 'application/json');
  const parsed = JSON.parse(ex.content);
  assert.equal(parsed.tags.length, 2);
  assert.equal(parsed.takes[0].takeName, take.takeName);
  r = await post(base, '/api/export', { format: 'csv' });
  ex = await r.json();
  assert.match(ex.content.split('\n')[0], /^takeName,matchId,offsetFrames,absTc,label/);
  r = await post(base, '/api/export', { format: 'pdf' });
  assert.equal(r.status, 400);

  // load-tag route validates its body (seek path itself is orchestration-tested).
  r = await post(base, '/api/fleet/load-tag', {});
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /tagId/);

  // Snapshot carries the tag surface for the UI.
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.tags.count, 2);
  assert.deepEqual(state.settings.tagLabels.slice(0, 2), ['penalty', 'score']);
  assert.equal(state.settings.preRollSec, 3);
  assert.equal(state.loaded, null);
  ws.close();
});

test('tag routes on a persistence-less orchestrator refuse loudly', async (t) => {
  const fleet = await startFakeFleet({ decks: 1 });
  const roster = fleet.decks.map((d) => ({
    uniqueId: d.uniqueId, name: d.name, host: '127.0.0.1', ethPort: d.ethPort, restPort: d.restPort,
  }));
  const orchestrator = new FleetOrchestrator({ roster, mode: 'simulate' }); // no eventStore
  const api = createApiServer({ orchestrator, uiDir: UI_DIR, host: '127.0.0.1', port: 0 });
  const addr = await api.listen();
  t.after(async () => {
    await api.close();
    await orchestrator.stop();
    await fleet.stop();
  });
  const base = `http://127.0.0.1:${addr.port}`;

  // GET lists empty (nothing to list); writes refuse with the reason.
  assert.deepEqual(await (await fetch(`${base}/api/tags`)).json(), []);
  let r = await post(base, '/api/tags', { label: 'x' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /persistence/);
  r = await patch(base, '/api/tags/any', { label: 'x' });
  assert.equal(r.status, 400);
  r = await fetch(`${base}/api/tags/any`, { method: 'DELETE' });
  assert.equal(r.status, 400);
  r = await post(base, '/api/export', { format: 'json' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /persistence/);
});

test('GET /api/selector returns the rendered selector tree, match-scoped', async (t) => {
  const { base, orchestrator } = await boot(t);
  const participants = [...orchestrator.sessions.values()].map((s) => ({ uniqueId: orchestrator._uid(s), name: s.state.name }));
  const take = await orchestrator.takeManager.createTake({
    event: 'ev', round: 'r', match: 1, take: 1, participants, commandedDurationSec: 10,
  });
  take.status = 'verified'; // badge CURRENT on the tree (takeBadge contract)
  await orchestrator.tagManager.capture({ take, absTc: '00:00:05:00', label: 'sel', source: 'review' });

  const tree = await (await fetch(`${base}/api/selector?match=1`)).json();
  assert.equal(tree.length, 1, 'one take node');
  assert.equal(tree[0].take.takeName, take.takeName);
  assert.equal(tree[0].badge, 'CURRENT');
  assert.equal(tree[0].tags.length, 1);
  assert.equal(tree[0].tags[0].label, 'sel');

  const other = await (await fetch(`${base}/api/selector?match=2`)).json();
  assert.deepEqual(other, [], 'other matches stay scoped out');
});
