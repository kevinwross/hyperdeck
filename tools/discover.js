// discover — R-54 roster discovery: scans candidate hosts on Ethernet
// (default 9993), reads `device info` through a read-only DeckSession, and
// lists the decks found with their configured/unconfigured state against
// the settings roster. READ-ONLY: `device info` is the only command sent.
//
// Usage: node tools/discover.js [--ips h1,h2,...] [--range A.B.C.START-END]
//        [--port 9993] [--settings path]
// Exit: 0 = at least one deck found; 1 = nothing found or bad arguments.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DeckSession } from '../src/daemon/deck-session.js';
import { SettingsStore } from '../src/daemon/settings-store.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Expand 'A.B.C.START-END' (e.g. 192.168.10.1-254) into the host list.
 * Throws on a malformed spec — discovery never guesses an address space.
 */
export function expandRange(spec) {
  const m = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.(\d{1,3})-(\d{1,3})$/.exec(String(spec).trim());
  if (!m) {
    throw new Error(`bad --range (expected A.B.C.START-END, e.g. 192.168.10.1-254): ${JSON.stringify(spec)}`);
  }
  const [, base, startStr, endStr] = m;
  const start = parseInt(startStr, 10);
  const end = parseInt(endStr, 10);
  if (start < 1 || end > 255 || start > end) {
    throw new Error(`bad range ${startStr}-${endStr} (octets 1..255, start <= end)`);
  }
  const out = [];
  for (let i = start; i <= end; i++) out.push(`${base}.${i}`);
  return out;
}

/**
 * Scan hosts concurrently; one read-only session per host. A host that does
 * not answer (or is not a HyperDeck — the preamble never arrives) comes back
 * as {host, error}, never thrown. connect() carries its own preamble timeout
 * (6 s) and close() stops the background reconnect loop.
 * @returns {Promise<Array<{host: string, uniqueId?: string, name?: string, deviceInfo?: object, error?: string}>>}
 */
export async function discoverDecks({ hosts, ethPort = 9993 } = {}) {
  if (!Array.isArray(hosts) || hosts.length === 0) throw new Error('discoverDecks requires hosts');
  const settled = await Promise.allSettled(hosts.map(async (host) => {
    const session = new DeckSession({ uniqueId: null, host, ethPort, restPort: 80 });
    try {
      await session.connect();
      const snap = session.snapshot();
      const info = snap.deviceInfo ?? {};
      return {
        host,
        uniqueId: snap.uniqueId ?? info['unique id'] ?? null,
        name: snap.name ?? info.name ?? null,
        deviceInfo: info,
      };
    } finally {
      await session.close().catch(() => {});
    }
  }));
  return hosts.map((host, i) => (
    settled[i].status === 'fulfilled'
      ? settled[i].value
      : { host, error: settled[i].reason?.message ?? String(settled[i].reason) }
  ));
}

// ---- CLI ----
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const arg = (name, fallback) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
  };
  try {
    let hosts = [];
    if (process.argv.includes('--ips')) {
      hosts = arg('ips').split(',').map((h) => h.trim()).filter(Boolean);
    } else if (process.argv.includes('--range')) {
      hosts = expandRange(arg('range'));
    } else {
      throw new Error('provide --ips h1,h2,... or --range A.B.C.START-END');
    }
    const ethPort = parseInt(arg('port', '9993'), 10);
    if (!Number.isInteger(ethPort) || ethPort <= 0 || ethPort > 65535) throw new Error(`bad --port: ${arg('port')}`);

    const settingsFile = arg('settings', path.join(REPO_ROOT, 'data', 'settings.json'));
    const settings = await new SettingsStore({ file: settingsFile }).load();
    const configured = new Set();
    for (const d of settings.decks ?? []) {
      if (d.uniqueId) configured.add(d.uniqueId);
      if (d.host) configured.add(d.host);
    }

    console.log(`discover: ${hosts.length} host(s) on eth port ${ethPort} (settings: ${settingsFile})`);
    const found = await discoverDecks({ hosts, ethPort });
    let deckCount = 0;
    for (const r of found) {
      if (r.error) {
        console.log(`  ${r.host.padEnd(16)} — no reply (${r.error})`);
        continue;
      }
      deckCount += 1;
      const isConfigured = configured.has(r.uniqueId) || configured.has(r.host);
      console.log(`  ${r.host.padEnd(16)} ${String(r.uniqueId ?? '(no unique id)').padEnd(14)} ${String(r.name ?? '—').padEnd(16)} ${isConfigured ? 'configured' : 'UNCONFIGURED'}  ${JSON.stringify(r.deviceInfo)}`);
    }
    console.log(`\n${deckCount} deck(s) replied; ${found.length - deckCount} host(s) silent.`);
    if (deckCount > 0) {
      console.log('Add an UNCONFIGURED deck to settings decks[] (R-54): {uniqueId, name, host, ethPort: ' + ethPort + ', restPort: 80}');
    }
    process.exit(deckCount > 0 ? 0 : 1);
  } catch (e) {
    console.error(`discover: ${e.message}`);
    process.exit(1);
  }
}