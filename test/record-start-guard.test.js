// R-48 / T6.4: record-start capacity guard — a participant whose record
// target reports under the threshold aborts the pre-take gate and the take
// never starts; the 600 s remaining-time alert (storage watch) warns earlier
// on the same field. Fault: lowSpaceSec overrides the reported remaining
// record time on the fake deck's workingset.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDaemon } from '../src/daemon/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 12000, interval = 250 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('waitFor timed out');
    await sleep(interval);
  }
}

test('record start aborts the gate on a low record target and proceeds once freed', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-r48-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const a = await startDaemon({ mode: 'simulate', apiPort: 0, decks: 2, dataDir: dir });
  t.after(() => a.stop());
  const sessions = [...a.orchestrator.sessions.values()];

  // The guard reads the deck's own workingset telemetry; poll the same
  // observable state field it reads (never the orchestrator's private
  // accessor), and take the clean default from the fixture's own reported
  // value instead of a hardcoded constant (finding 15: the assertion tracks
  // the fake's workingset default at its source).
  const remainingSec = (s) => {
    const ws = s.state?.media?.workingset;
    const entry = Array.isArray(ws) ? (ws.find((e) => e?.activeDisk) ?? ws[0] ?? null) : null;
    return Number.isFinite(entry?.remainingRecordTime) ? entry.remainingRecordTime : null;
  };
  await waitFor(() => sessions.every((s) => remainingSec(s) !== null), { timeout: 12000 });
  const cleanSecs = remainingSec(sessions[0]);

  for (const d of a.fakeFleet.decks) d.setFaults({ lowSpaceSec: 60 });
  await waitFor(() => remainingSec(sessions[0]) === 60);

  const gate = await a.orchestrator.runPreTakeGate({ participants: sessions });
  assert.equal(gate.verdict, 'abort', 'a low record target aborts the gate');
  assert.match(gate.reason ?? '', /R-48/);
  assert.match(gate.reason ?? '', /60 s|below 120 s/);
  assert.match(gate.reason ?? '', /1 min/, 'the guard names the remaining minutes');

  const rec = await a.orchestrator.recordAll({ event: 'ev', round: 'r', match: 1, commandedDurationSec: 0.5 });
  assert.equal(rec.ok, false, 'the low card refuses to roll');
  assert.equal(a.orchestrator.takeManager.takes.size, 0, 'no take exists after the refusal');

  for (const d of a.fakeFleet.decks) d.setFaults({ lowSpaceSec: null });
  await waitFor(() => remainingSec(sessions[0]) === cleanSecs);

  const gate2 = await a.orchestrator.runPreTakeGate({ participants: sessions });
  assert.equal(gate2.verdict, 'proceed', 'a freed record target rolls');
});
