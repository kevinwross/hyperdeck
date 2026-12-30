// R-51 / T6.3: the audit log carries action, actor, time, duration, result
// and gate details, and exports after the event. actor is explicit at the
// call site ('rest' for client-submitted actions, 'daemon:<reason>' for
// automatic ones) and never guessed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDaemon } from '../src/daemon/index.js';
import { auditRecordOf, AUDIT_TYPES } from '../src/daemon/audit-log.js';

test('audit records normalize action/actor/duration/result/gate', () => {
  const rec = auditRecordOf({
    ts: '2026-12-21T13:00:00.000Z',
    type: 'gate-verdict',
    payload: { verdict: 'abort', mode: 'full', reason: 'x', badDecks: ['u1'], degraded: false, durationMs: 4100, actor: 'rest' },
  });
  assert.equal(rec.action, 'gate-verdict');
  assert.equal(rec.actor, 'rest');
  assert.equal(rec.durationMs, 4100);
  assert.equal(rec.result, 'abort');
  assert.equal(rec.gate.verdict, 'abort');
  assert.deepEqual(rec.gate.badDecks, ['u1']);

  const refusal = auditRecordOf({ ts: 't', type: 'load-refusal', payload: { reason: 'busy', actor: 'rest' } });
  assert.equal(refusal.result, 'refused: busy');
  assert.equal(refusal.gate, null);
  assert.equal(refusal.durationMs, null);
  assert.ok(AUDIT_TYPES.includes('stop-failure-alarm'));

  // Review 2026-12-29 finding 2: the types added after the list's first cut
  // (take aborts, maintenance formats, captures) survive the export filter.
  assert.ok(AUDIT_TYPES.includes('take-aborted'));
  assert.ok(AUDIT_TYPES.includes('fleet-format'));
  assert.ok(AUDIT_TYPES.includes('tag-captured'));
  const aborted = auditRecordOf({ ts: 't', type: 'take-aborted', payload: { reason: 'no deck confirmed the roll', actor: 'daemon' } });
  assert.equal(aborted.result, 'aborted: no deck confirmed the roll');
  const formatted = auditRecordOf({ ts: 't', type: 'fleet-format', payload: { results: [{ confirmed: true }, { confirmed: false }], actor: 'rest' } });
  assert.equal(formatted.result, 'formatted 1/2 deck(s)');
  const captured = auditRecordOf({ ts: 't', type: 'tag-captured', payload: { tag: { label: 'penalty', absTc: '01:02:03:04' }, actor: 'rest' } });
  assert.equal(captured.result, 'tagged penalty @ 01:02:03:04');
});

test('the export carries actor, duration and gate from a live stop failure', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-audit-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const a = await startDaemon({ mode: 'simulate', apiPort: 0, decks: 2, dataDir: dir });
  t.after(() => a.stop());
  for (const d of a.fakeFleet.decks) d.setFaults({ refuseStop: true });

  await a.orchestrator.recordAll({ event: 'ev', round: 'r', match: 1, commandedDurationSec: 0.5, actor: 'rest' });
  const stop = await a.orchestrator.stopAll({ verifyDelayMs: 50, actor: 'rest' });
  assert.ok(stop.stillRecording.length > 0, 'the refusing decks stay flagged');

  const res = await fetch(`http://127.0.0.1:${a.addr.port}/api/audit-log`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition') ?? '', /attachment; filename="hyperdeck-audit-log\.json"/);
  const records = await res.json();

  const alarm = records.find((r) => r.action === 'stop-failure-alarm');
  assert.ok(alarm, 'the alarm is in the export');
  assert.equal(alarm.actor, 'rest', 'the actor rode the call site');
  assert.match(alarm.result, /^alarm after \d+ attempts$/);
  assert.ok(Number.isFinite(alarm.durationMs), 'the stop phase duration rides the record');
  assert.ok(alarm.ts, 'the event timestamp rides the record');

  const gate = records.find((r) => r.action === 'gate-verdict');
  assert.ok(gate, 'the gate verdict is in the export');
  assert.equal(gate.actor, 'rest');
  assert.ok(gate.gate && typeof gate.gate.verdict === 'string', 'gate details ride the record');
  assert.ok(Number.isFinite(gate.durationMs), 'the gate run duration rides the record');

  const nd = await fetch(`http://127.0.0.1:${a.addr.port}/api/audit-log?format=ndjson`);
  assert.match(nd.headers.get('content-type') ?? '', /application\/x-ndjson/);
  const lines = (await nd.text()).trim().split('\n').filter(Boolean);
  assert.equal(lines.length, records.length);
  assert.equal(JSON.parse(lines[0]).action, records[0].action);
});

test('captures and takes that abort ride the export (review 2026-12-29 finding 2)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-audit2-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const a = await startDaemon({ mode: 'simulate', apiPort: 0, decks: 2, dataDir: dir });
  t.after(() => a.stop());

  // A capture during a recording is a decision: it must persist like one.
  await a.orchestrator.recordAll({ event: 'ev', round: 'r', match: 1, commandedDurationSec: 0.5, actor: 'rest' });
  const captured = await a.orchestrator.captureTag({ label: 'audit-tag', actor: 'rest' });
  assert.equal(captured.duplicate, false);
  await a.orchestrator.stopAll({ verifyDelayMs: 50, actor: 'rest' });

  // A take that rolls nowhere aborts; the abort persists like every other
  // take transition and must survive the export filter.
  for (const d of a.fakeFleet.decks) d.setFaults({ unconfirmedRecord: true });
  const aborted = await a.orchestrator.recordAll({ event: 'ev', round: 'r', match: 2, commandedDurationSec: 0.5, actor: 'rest' });
  assert.equal(aborted.ok, false, 'a zero-roll take does not become a recording');
  const abortedTake = a.orchestrator.takeManager.takes.get(aborted.take.takeName);
  assert.equal(abortedTake.status, 'aborted');
  for (const d of a.fakeFleet.decks) d.setFaults({ unconfirmedRecord: false });
  // A zero-roll take leaves the mode as it found it; settle to IDLE so the
  // format guard's IDLE-only check exercises the clean path.
  await a.orchestrator._setFleetMode('IDLE');

  const res = await fetch(`http://127.0.0.1:${a.addr.port}/api/audit-log`);
  const records = await res.json();
  const cap = records.find((r) => r.action === 'tag-captured');
  assert.ok(cap, 'the capture is in the export');
  assert.equal(cap.actor, 'rest');
  assert.match(cap.result, /^tagged audit-tag @ /);
  const abort = records.find((r) => r.action === 'take-aborted');
  assert.ok(abort, 'the aborted take is in the export');
  assert.match(abort.result, /^aborted: /);

  // The maintenance format is a decision too: the export carries it with the
  // route's actor and a confirmed/total result.
  const fmt = await fetch(`http://127.0.0.1:${a.addr.port}/api/fleet/format`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: 'FORMAT' }),
  });
  assert.equal(fmt.status, 200);
  const fmtRecords = await (await fetch(`http://127.0.0.1:${a.addr.port}/api/audit-log`)).json();
  const format = fmtRecords.find((r) => r.action === 'fleet-format');
  assert.ok(format, 'the maintenance format is in the export');
  assert.equal(format.actor, 'rest', 'the actor rode the route');
  assert.equal(format.result, 'formatted 2/2 deck(s)');
});