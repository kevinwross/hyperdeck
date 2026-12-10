// sd-probe — read-only hunt for an SD slot / fill source on fw 9.0.2.
// The M5.5 gate (findings §17) found none via `sd info` / REST /system/storage;
// Kevin's field round 9 asks for fill gauges + active-slot readout, so this
// re-probes the candidate commands/endpoints sequentially, read-only, and
// prints every reply verbatim. Usage: node probes/sd-probe.js [ip]
const net = require('net');

const ip = process.argv[2] || '192.168.10.153';
const ETH_CMDS = ['slot info', 'sd info', 'storage info', 'disk info', 'slot info: 1', 'slots info'];
const REST_PATHS = ['/system/storage', '/system/storage/sd', '/system/slots', '/media/0', '/system/settings'];

function ethProbe(cmd, ms = 900) {
  return new Promise((resolve) => {
    const sock = net.connect(9993, ip);
    let out = '';
    const done = (tag) => { sock.destroy(); resolve(`${cmd} => ${tag}: ${out.trim() || '(no reply)'}`); };
    sock.setTimeout(ms);
    sock.on('connect', () => sock.write(`${cmd}\n`));
    sock.on('data', (d) => { out += d.toString(); });
    sock.on('timeout', () => done('timeout'));
    sock.on('error', (e) => resolve(`${cmd} => error: ${e.message}`));
    sock.on('close', () => { if (out) done('closed'); });
    setTimeout(() => done(out ? 'closed' : 'no-reply'), ms);
  });
}

async function restProbe(path) {
  try {
    const res = await fetch(`http://${ip}/control/api/v1${path}`, { signal: AbortSignal.timeout(4000) });
    const body = await res.text();
    return `REST ${path} => ${res.status}: ${body.slice(0, 200)}`;
  } catch (e) {
    return `REST ${path} => error: ${e.message}`;
  }
}

(async () => {
  const window = Number(process.argv[3]) || 900;
  const only = process.argv[4] === 'slots-only';
  for (const cmd of (only ? ['slot info'] : ETH_CMDS)) console.log(await ethProbe(cmd, window));
  if (!only) for (const p of REST_PATHS) console.log(await restProbe(p));
})();