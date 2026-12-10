// slot-survey — read-only storage survey of the whole bench fleet (field
// round 12). For every deck in data/settings.json:
//   REST:   /media/workingset, /media/active, /media/external
//   Ethernet (one persistent socket, watchdog off, then closed):
//           `slot info`, `slot info: slot id: 1..3` (any-slot query form,
//           findings §17), `external drive list`, `nas list`.
// Read-only: no `slot select`, no `goto: slot id`, no PUT /media/active.
// Usage: node probes/slot-survey.js [ip ...]   (default: the settings roster)
import net from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function ethSession(host, port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    sock.setNoDelay(true);
    let buf = '';
    let ready = false;
    let pending = null; // { resolve } while one command is in flight
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('preamble timeout')); }, 6000);
    sock.on('data', (d) => {
      buf += d.toString();
      if (!ready) {
        if (buf.includes('connection info')) {
          ready = true;
          clearTimeout(timer);
          resolve({ sock, send });
        }
        return;
      }
      if (pending) {
        const p = pending;
        pending = null;
        p.resolve(buf.trim() || '(no reply)');
        buf = '';
      }
    });
    sock.once('error', (e) => { clearTimeout(timer); reject(e); });
    function send(cmd, ms = 1200) {
      return new Promise((res) => {
        const t = setTimeout(() => {
          if (pending) { pending = null; res('(timeout)'); }
        }, ms);
        pending = { resolve: (out) => { clearTimeout(t); res(out); } };
        buf = '';
        sock.write(`${cmd}\n`);
      });
    }
  });
}

async function rest(host, p) {
  try {
    const r = await fetch(`http://${host}/control/api/v1${p}`, { signal: AbortSignal.timeout(5000) });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) : null };
  } catch (e) {
    return { status: 0, error: e.message };
  }
}

const fmtGb = (b) => (Number.isFinite(b) ? `${(b / 1e9).toFixed(1)} GB` : '—');

async function surveyDeck(entry) {
  const { name, host } = entry;
  console.log(`\n==== ${name} (${host}) ====`);

  // REST media plane (the controller's primary).
  const ws = await rest(host, '/media/workingset');
  if (ws.status === 200 && ws.json) {
    console.log(`REST /media/workingset: size ${ws.json.size}`);
    (ws.json.workingset ?? []).forEach((e, i) => {
      console.log(e
        ? `  [${i}] ${e.deviceName} vol="${e.volume ?? ''}" active=${e.activeDisk} total=${fmtGb(e.totalSpace)} free=${fmtGb(e.remainingSpace)} clips=${e.clipCount}`
        : `  [${i}] (empty)`);
    });
  } else {
    console.log(`REST /media/workingset: HTTP ${ws.status} ${ws.error ?? ''}`);
  }
  const act = await rest(host, '/media/active');
  console.log(act.status === 204
    ? 'REST /media/active: 204 (no active disk)'
    : `REST /media/active: ${act.status} ${JSON.stringify(act.json ?? act.error ?? '')}`);
  const ext = await rest(host, '/media/external');
  if (ext.status === 200 && ext.json) {
    for (const d of ext.json.devices ?? []) {
      console.log(`REST /media/external: ${d.deviceName} vol="${d.volume ?? ''}" total=${fmtGb(d.totalSpace)} free=${fmtGb(d.remainingSpace)} clips=${d.clipCount}`);
    }
    if ((ext.json.devices ?? []).length === 0) console.log('REST /media/external: (none)');
  } else {
    console.log(`REST /media/external: HTTP ${ext.status} ${ext.error ?? ''}`);
  }

  // Ethernet plane (one socket; any-slot query form per findings §17).
  let ses;
  try {
    ses = await ethSession(host, 9993);
  } catch (e) {
    console.log(`ethernet: ${e.message}`);
    return;
  }
  try {
    await ses.send('watchdog: period: 0');
    for (const cmd of ['slot info', 'slot info: slot id: 1', 'slot info: slot id: 2', 'slot info: slot id: 3', 'external drive list', 'nas list']) {
      const out = await ses.send(cmd);
      const flat = out.replace(/\r?\n/g, ' | ');
      console.log(`ETH ${cmd} => ${flat.slice(0, 400)}`);
    }
  } finally {
    ses.sock.destroy();
  }
}

(async () => {
  const args = process.argv.slice(2);
  const roster = args.length
    ? args.map((ip) => ({ name: ip, host: ip }))
    : JSON.parse(readFileSync(path.join(ROOT, 'data', 'settings.json'), 'utf8')).decks;
  for (const d of roster) await surveyDeck(d);
  console.log('\nsurvey complete (read-only).');
})();