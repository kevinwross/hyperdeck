// Start-tag backfill: every verified take carries a Start anchor. The
// startup sweep backfills persisted tagless takes; the selector load path
// backfills lazily; unverified takes are skipped with a warning — an anchor
// there would be fabricated, not recorded. Synthesized tags carry offset 0
// at the verified head and source 'backfill' (distinguishable from live).
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDaemon } from '../src/daemon/index.js';
import { createLogger } from '../src/daemon/log.js';
import { dumpFixture } from '../tools/fixture.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 10000, interval = 50 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('waitFor timed out');
    await sleep(interval);
  }
}

/** Boot a simulate daemon with a capturing logger; returns the daemon. */
async function boot(t, lines, extra = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-starttag-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const logger = createLogger({ level: 'debug', stream: { write: (s) => lines.push(JSON.parse(s)) } });
  const a = await startDaemon({ mode: 'simulate', apiPort: 0, decks: 2, dataDir: dir, logger, ...extra });
  t.after(() => a.stop());
  return a;
}

/** Roll + settle a take, then strip its live Start tag. Returns the take. */
async function taglessVerifiedTake(a) {
  const rec = await a.orchestrator.recordAll({ event: 'ev', round: 'r', match: 1, commandedDurationSec: 0.5 });
  assert.equal(rec.ok, true);
  await a.orchestrator.stopAll({ verifyDelayMs: 50 });
  await a.orchestrator.takeManager.settle();
  const take = a.orchestrator.takeManager.takes.get(rec.take.takeName);
  assert.equal(take.status, 'verified');
  const live = a.orchestrator.tagManager.list({})
    .find((x) => x.takeId === take.takeName && x.label === 'Start');
  assert.ok(live, 'the recording opened with a live Start tag');
  await a.orchestrator.tagManager.remove(live.id);
  return take;
}

test('backfilled Start tag sits at offset 0 of the verified head, source backfill', async (t) => {
  const lines = [];
  const a = await boot(t, lines);
  const take = await taglessVerifiedTake(a);

  const created = await a.orchestrator.ensureStartTags([take]);
  assert.equal(created.length, 1);
  assert.equal(created[0].label, 'Start');
  assert.equal(created[0].source, 'backfill');
  assert.equal(created[0].offsetFrames, 0, 'offset 0 at the verified head');
  assert.equal(created[0].absTc, take.startTc);

  const again = await a.orchestrator.ensureStartTags([take]);
  assert.equal(again.length, 0, 'idempotent: an existing Start tag suppresses the write');
});

test('selector load backfills a tagless verified take lazily', async (t) => {
  const lines = [];
  const a = await boot(t, lines);
  const take = await taglessVerifiedTake(a);

  const res = await fetch(`http://127.0.0.1:${a.addr.port}/api/selector`);
  assert.equal(res.status, 200);
  const tree = await res.json();
  const node = tree.find((n) => n.take?.takeName === take.takeName);
  assert.ok(node, 'the take is in the served tree');
  const start = node.tags.find((x) => x.label === 'Start');
  assert.ok(start, 'the lazy load backfilled the Start anchor');
  assert.equal(start.source, 'backfill');
  assert.equal(start.offsetFrames, 0);
});

test('startup sweep backfills tagless verified takes replayed from the log', async (t) => {
  const lines = [];
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-starttag-sweep-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const logger = createLogger({ level: 'debug', stream: { write: (s) => lines.push(JSON.parse(s)) } });

  const a = await startDaemon({ mode: 'simulate', apiPort: 0, decks: 2, dataDir: path.join(dir, 'a'), logger });
  const take = await taglessVerifiedTake(a);
  await dumpFixture({
    eventStore: a.eventStore,
    eventId: a.orchestrator.eventId,
    settings: { eventName: 'ev', roundPrefix: 'r', matchNumber: 1, autoStopDurationSec: 0 },
    file: path.join(dir, 'fixture.json'),
  });
  await a.stop();

  const b = await startDaemon({
    mode: 'simulate', apiPort: 0, decks: 2, dataDir: path.join(dir, 'b'),
    fixture: path.join(dir, 'fixture.json'), logger,
  });
  t.after(() => b.stop());
  await waitFor(() => b.orchestrator.tagManager.list({})
    .some((x) => x.takeId === take.takeName && x.label === 'Start' && x.source === 'backfill'));
  const tag = b.orchestrator.tagManager.list({})
    .find((x) => x.takeId === take.takeName && x.label === 'Start');
  assert.equal(tag.source, 'backfill', 'the startup sweep synthesized the anchor');
  assert.equal(tag.offsetFrames, 0);
});

test('unverified take is skipped with a warning and no tag is fabricated', async (t) => {
  const lines = [];
  const a = await boot(t, lines);
  await a.orchestrator.recordAll({ event: 'ev', round: 'r', match: 1, commandedDurationSec: 0.5 });
  const take = [...a.orchestrator.takeManager.takes.values()].find((x) => x.status === 'recording');
  assert.ok(take, 'the take is still recording');
  assert.equal(take.startTc, null, 'no verified start TC yet');
  // The roll-time live Start tag exists; strip it so the take is genuinely
  // tagless — the unverified skip is what must happen, not a silent pass.
  const live = a.orchestrator.tagManager.list({})
    .find((x) => x.takeId === take.takeName && x.label === 'Start');
  if (live) await a.orchestrator.tagManager.remove(live.id);

  const created = await a.orchestrator.ensureStartTags([take]);
  assert.equal(created.length, 0, 'nothing is written for an unverified take');
  const warn = lines.find((l) => l.level === 'warn' && /no verified startTc/.test(l.message ?? ''));
  assert.ok(warn, 'the skip is logged as a warning naming the take');
  assert.equal(warn.takeName, take.takeName);
  assert.equal(
    a.orchestrator.tagManager.list({}).filter((x) => x.takeId === take.takeName && x.label === 'Start').length,
    0,
    'no Start tag exists for the unverified take',
  );
  await a.orchestrator.stopAll({ verifyDelayMs: 50 });
});