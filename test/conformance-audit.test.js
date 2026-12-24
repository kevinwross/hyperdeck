// R-46 / T6.5: fleet conformance audit — read-only configuration-vs-profile
// report per deck, with the deckid confirm (unique id is the MAC in hex
// form; the clip-name mac4 suffix derives from it). Declared per-deck TC
// input intent wins over the role default; a mismatch fails until declared.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDaemon } from '../src/daemon/index.js';

async function boot(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-conf-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const a = await startDaemon({ mode: 'simulate', apiPort: 0, decks: 2, dataDir: dir });
  t.after(() => a.stop());
  return a;
}

test('conformance audit passes a conforming fleet and reports the mac4 derivation', async (t) => {
  const a = await boot(t);
  const report = await a.orchestrator.conformanceAudit();
  assert.equal(report.pass, true, 'the fake fleet conforms to the profile');
  assert.equal(report.decks.length, 2);
  for (const deck of report.decks) {
    const uid = deck.checks.find((c) => c.field === 'unique id (MAC hex form)');
    assert.ok(uid && uid.ok, 'the deckid confirm passes on a hex-form unique id');
    assert.ok(deck.notes.some((n) => n.includes('mac4 =')), 'the mac4 derivation is reported');
    const tc = deck.checks.find((c) => c.field === 'timecode input');
    assert.ok(tc && tc.ok, 'role-default TC input expectation matches the fake chain config');
  }
});

test('a wrong profile surfaces per-deck diffs instead of a silent pass', async (t) => {
  const a = await boot(t);
  const report = await a.orchestrator.conformanceAudit({ profile: { fileFormat: 'NotAFormat' } });
  assert.equal(report.pass, false);
  for (const deck of report.decks) {
    const fail = deck.checks.find((c) => c.field === 'file format' && !c.ok);
    assert.ok(fail, 'the mismatched field is named with expected vs actual');
    assert.equal(fail.expected, 'NotAFormat');
  }
});

test('declared TC input intent wins over the role default', async (t) => {
  const a = await boot(t);
  const uid = [...a.orchestrator.sessions.keys()][0];
  // The expected TC input is observed through the audit report's own diff —
  // the 'timecode input' check names expected vs actual, and the notes flag
  // a missing declaration — never through the orchestrator's private method.
  const tcInputView = async () => {
    const report = await a.orchestrator.conformanceAudit();
    const deck = report.decks.find((d) => d.uniqueId === uid);
    assert.ok(deck, 'the audit reports every roster deck');
    const check = deck.checks.find((c) => c.field === 'timecode input');
    assert.ok(check, 'the audit names the expected TC input per deck');
    return { check, deck };
  };

  // Undeclared: role default (no master configured → chain-slave expectation).
  let { check, deck } = await tcInputView();
  assert.equal(check.expected, 'external', 'an undeclared non-master expects chain-external');
  assert.equal(check.actual, 'external');
  assert.equal(check.ok, true, 'the fake chain config matches the role default');
  assert.ok(deck.notes.some((n) => /undeclared/.test(n)), 'the report flags the intent undeclared');

  // Master role: the expected input flips to internal — visible in the diff.
  a.orchestrator.tcMasterDeckId = uid;
  ({ check, deck } = await tcInputView());
  assert.equal(check.expected, 'internal', 'master defaults to internal');
  assert.equal(check.ok, false, 'the deck reports external: the mismatch is named, not passed');

  // Declared intent wins over the role default, and the undeclared flag
  // clears — the declaration is now observable in the report itself.
  a.orchestrator.roster.find((e) => e.uniqueId === uid).tcInput = 'external';
  ({ check, deck } = await tcInputView());
  assert.equal(check.expected, 'external', 'the declared intent is the expected value');
  assert.equal(check.ok, true);
  assert.ok(!deck.notes.some((n) => /undeclared/.test(n)), 'a declared intent is no longer flagged');
});

test('GET /api/conformance serves the audit report', async (t) => {
  const a = await boot(t);
  const res = await fetch(`http://127.0.0.1:${a.addr.port}/api/conformance`);
  assert.equal(res.status, 200);
  const report = await res.json();
  assert.equal(report.pass, true);
  assert.equal(report.decks.length, 2);
});
