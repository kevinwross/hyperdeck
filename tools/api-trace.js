// api-trace — drive a running daemon's HTTP API on a deterministic schedule
// and record timestamped state snapshots (M5.5 field rounds, 2026-12-09:
// "start a fleet operation via the api then read the state back on a
// deterministic schedule"). Debugging support: every step is explicit in
// the scenario and every snapshot is a read-only GET /api/state — the tool
// never touches decks directly (the daemon stays the single writer, D-20).
//
// Usage:
//   node tools/api-trace.js --base http://127.0.0.1:8383 --scenario scenario.json [--out trace.jsonl] [--tail-ms 12000]
//
// Scenario JSON:
//   { "sampleMs": 1000,
//     "steps": [ { "label": "play", "method": "POST", "path": "/api/fleet/play", "body": {...} }, ... ] }
// Steps run sequentially (each awaited); state is sampled every `sampleMs`
// throughout the run plus a `tailMs` window after the last step. Each JSONL
// line: { ms, step, result?, state } where state is the compact projection
// below. A failing step records its error and continues (policy b).
import { promises as fs, createWriteStream } from 'node:fs';
import path from 'node:path';

const arg = (name, fallback = undefined) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
};

/** Compact projection of /api/state — the fields the field rounds kept asking about. */
function project(s) {
  return {
    fleetMode: s.fleetMode,
    loaded: s.loaded ? { tagId: s.loaded.tagId, targetTc: s.loaded.targetTc, file: s.loaded.file } : null,
    take: s.take ? { takeName: s.take.takeName, status: s.take.status } : null,
    decks: (s.decks || []).map((d) => ({
      uid: (d.uniqueId || '').slice(-4),
      conn: d.connected,
      status: d.status,
      rec: d.recording,
      tc: d.timecode,
      tcInput: d.tcInput,
    })),
    monitor: (s.tc?.decks || []).map((e) => ({
      uid: (e.uniqueId || '').slice(-4),
      health: e.health,
      tc: e.tc,
      sampleAgeMs: e.lastSampleAt ? Date.now() - e.lastSampleAt : null,
    })),
    spreadSec: s.tc?.lastSpreadSec ?? null,
  };
}

async function main() {
  const base = arg('base');
  const scenarioFile = arg('scenario');
  if (!base || !scenarioFile) {
    console.error('usage: node tools/api-trace.js --base <url> --scenario <file.json> [--out <file>] [--tail-ms N]');
    process.exit(1);
  }
  const scenario = JSON.parse(await fs.readFile(path.resolve(scenarioFile), 'utf8'));
  const sampleMs = Number.isFinite(scenario.sampleMs) && scenario.sampleMs > 0 ? scenario.sampleMs : 1000;
  const tailMs = Number(arg('tail-ms', '12000') ? arg('tail-ms') : 12000);
  const out = arg('out', 'api-trace.jsonl');

  const lines = [];
  const t0 = Date.now();
  // Stream every line to disk as it happens: a long watch run must be
  // readable mid-flight (field rounds catch mis-renders live, not at exit).
  const stream = createWriteStream(path.resolve(out), { flags: 'w' });
  const emit = (obj) => {
    const line = JSON.stringify(obj);
    lines.push(line);
    stream.write(line + '\n');
  };
  let stepLabel = '(idle)';
  const record = async (step) => {
    let state;
    try {
      const res = await fetch(`${base}/api/state`);
      state = project(await res.json());
    } catch (e) {
      state = { error: e.message };
    }
    emit({ ms: Date.now() - t0, step: step ?? stepLabel, state });
  };

  const sampler = setInterval(() => { record().catch(() => {}); }, sampleMs);
  await record('(start)');
  for (const step of scenario.steps ?? []) {
    stepLabel = step.label ?? `${step.method ?? 'GET'} ${step.path}`;
    let result = null;
    try {
      const res = await fetch(`${base}${step.path}`, {
        method: step.method ?? 'GET',
        headers: { 'Content-Type': 'application/json' },
        body: step.body !== undefined ? JSON.stringify(step.body) : undefined,
      });
      result = { status: res.status, body: await res.json().catch(() => null) };
    } catch (e) {
      result = { error: e.message };
    }
    emit({ ms: Date.now() - t0, step: stepLabel, call: { method: step.method ?? 'GET', path: step.path }, result });
    await record(`${stepLabel} done`);
    if (Number.isFinite(step.waitMs)) await new Promise((r) => setTimeout(r, step.waitMs));
  }
  await new Promise((r) => setTimeout(r, tailMs));
  clearInterval(sampler);
  await record('(end)');
  stream.end();
  // Compact console table so a run is readable without the file.
  for (const line of lines) {
    const r = JSON.parse(line);
    if (r.state?.fleetMode === undefined && !r.call) continue;
    if (r.call) {
      console.log(`+${String(r.ms).padStart(6)}ms  CALL ${r.call.method} ${r.call.path} -> ${r.result?.status ?? r.result?.error}`);
      continue;
    }
    const s = r.state;
    if (s.error) { console.log(`+${String(r.ms).padStart(6)}ms  ${r.step}: state error ${s.error}`); continue; }
    console.log(`+${String(r.ms).padStart(6)}ms  ${r.step.padEnd(14)} ${String(s.fleetMode).padEnd(9)} decks ${s.decks.map((d) => `${d.uid}:${d.status}${d.rec ? '*' : ''}`).join(' ')} | monitor ${s.monitor.map((m) => `${m.uid}:${m.health}`).join(' ')} | spread ${s.spreadSec === null ? '—' : `${(s.spreadSec * 1000).toFixed(0)}ms`}`);
  }
  console.log(`trace written: ${path.resolve(out)} (${lines.length} lines)`);
}

main().catch((e) => {
  console.error(`api-trace FATAL: ${e.message}`);
  process.exit(1);
});