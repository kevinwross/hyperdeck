// Ethernet position sweep: for x in [from..to], send `goto: timeline: x`, then
// read `transport info` and report x, y (timeline field), delta=y-x, t (timecode),
// t_frames (timecode converted at the timeline frame rate).
// Usage: node probes/position-sweep-eth.js [from=25000] [to=25100] [host] [fps=30]
//
// One persistent socket (watchdog disabled) for the whole sweep. Read-only except
// for the goto moves themselves. 443/HTTPS intentionally unused.
const net = require('net');
const HOST = process.argv[4] || '192.168.10.153';
const FROM = parseInt(process.argv[2], 10) || 25000;
const TO = parseInt(process.argv[3], 10) || 25100;
const FPS = parseInt(process.argv[5], 10) || 30; // timeline frame rate for TC->frames

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ethClient(host) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port: 9993 });
    let buf = Buffer.alloc(0), lastByte = 0, ready = false, closed = false, lastErr = null;
    const fail = (e) => { if (!ready) { ready = true; clearTimeout(timer); s.destroy(); reject(e); } };
    const timer = setTimeout(() => fail(new Error('connect/preamble timeout')), 6000);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]); lastByte = Date.now();
      if (!ready && buf.toString().includes('connection info')) {
        ready = true; clearTimeout(timer);
        resolve({ send, get closed() { return closed; }, destroy: () => s.destroy() });
      }
    });
    s.on('error', (e) => { lastErr = e; fail(e); });
    s.on('close', () => { closed = true; fail(lastErr || new Error('socket closed')); });
    async function send(cmd, { quietMs = 150, timeoutMs = 3000 } = {}) {
      if (closed) throw new Error('ethernet socket closed');
      const mark = buf.length;
      s.write(cmd + '\n');
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        await sleep(20);
        if (buf.length > mark && Date.now() - lastByte >= quietMs) break;
      }
      const out = buf.slice(mark).toString();
      buf = Buffer.alloc(0);
      return out;
    }
  });
}

function field(info, name) {
  const m = info.match(new RegExp('^' + name + ':\\s*(.+)$', 'm'));
  return m ? m[1].trim() : null;
}
function tcToFrames(tc) {
  if (!tc) return null;
  const p = tc.split(':').map(Number);
  return ((p[0] * 3600 + p[1] * 60 + p[2]) * FPS) + p[3];
}

(async () => {
  const eth = await ethClient(HOST);
  await eth.send('watchdog: period: 0');
  console.log('x,y_timeline,delta,t_timecode,t_frames');
  for (let x = FROM; x <= TO; x++) {
    try {
      await eth.send(`goto: timeline: ${x}`);
      await sleep(120);
      const info = await eth.send('transport info', { quietMs: 150 });
      const yRaw = field(info, 'timeline');
      const t = field(info, 'timecode');
      const y = yRaw === null ? null : parseInt(yRaw, 10);
      const tf = tcToFrames(t);
      const delta = (y === null || isNaN(y)) ? 'ERR' : (y - x);
      console.log(`${x},${y},${delta},${t},${tf}`);
    } catch (e) {
      console.log(`${x},ERR,ERR,ERR,${String((e && e.message) || e)}`);
    }
  }
  eth.destroy();
})().catch((e) => { console.error('FATAL', String((e && e.message) || e)); process.exit(1); });