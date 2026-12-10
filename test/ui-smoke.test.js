// T5.5.7 UI smoke test (scripted form of the gate's "UI served + data flow"):
// the M5.5 prototype surface is served (Fleet Control card, clip selector,
// deck zone, MENU/SET/device modals, export row), app.js wires the daemon
// surface it renders from, and the shared models are served under /shared/
// with traversal + extension guards. Deeper DOM behavior needs a browser
// (bench eyeball, Kevin); the display math is unit-tested in ui-model.test.js
// and the data layer in the api tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDaemon } from '../src/daemon/index.js';

test('UI shell serves the M5.5 prototype surface with guarded shared modules', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyperdeck-ui-'));
  const daemon = await startDaemon({ mode: 'simulate', apiPort: 0, decks: 2, dataDir: dir });
  t.after(() => daemon.stop());
  const base = `http://${daemon.addr.host}:${daemon.addr.port}`;

  // (a) index.html carries the prototype surface: top zone (Fleet Control +
  // Clip Selector), deck zone, and the three modals.
  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  const html = await home.text();
  // Fleet Control card.
  assert.match(html, /id="btnRec"/);
  assert.match(html, /id="btnStop"/);
  assert.match(html, /id="btnPlay"/);
  assert.match(html, /id="btnAutoStop"/);
  assert.match(html, /id="btnAdd10"/);
  assert.match(html, /id="btnFms"/);
  assert.match(html, /id="fcEvent"/);
  assert.match(html, /id="fcMatch"/);
  assert.match(html, /id="fcTc"/);
  assert.match(html, /id="fcElapsed"/);
  assert.match(html, /id="fcCountdown"/);
  assert.match(html, /id="fcFms"/);
  assert.match(html, /id="fcHealth"/);
  assert.match(html, /data-act="shuttle"/);
  assert.match(html, /data-act="jog"/);
  assert.match(html, /data-pct="25"/);
  // Clip selector.
  assert.match(html, /id="csTags"/);
  assert.match(html, /id="csReady"/);
  assert.match(html, /id="csList"/);
  assert.match(html, /data-export="json"/);
  assert.match(html, /data-export="csv"/);
  assert.match(html, /data-export="m3u8"/);
  // Deck zone + modals.
  assert.match(html, /id="fleet"/);
  assert.match(html, /id="menuBack"/);
  assert.match(html, /id="setBack"/);
  assert.match(html, /id="modalBack"/);
  assert.match(html, /id="setPreview"/);
  assert.match(html, /id="prefixList"/);
  assert.match(html, /type="module" src="\/app\.js"/);

  // (b) app.js wires the daemon surface it renders from.
  const appRes = await fetch(`${base}/app.js`);
  assert.equal(appRes.status, 200);
  assert.match(appRes.headers.get('content-type'), /text\/javascript/);
  const app = await appRes.text();
  assert.match(app, /\/shared\/ui-model\.js/);
  assert.match(app, /\/shared\/selector-model\.js/);
  assert.match(app, /\/api\/fleet\/record/);
  assert.match(app, /\/api\/fleet\/autostop/);
  assert.match(app, /\/api\/fleet\/extend/);
  assert.match(app, /\/api\/fleet\/load-tag/);
  assert.match(app, /\/api\/fleet\/seek/);
  assert.match(app, /\/api\/fleet\/speed/);
  assert.match(app, /\/api\/fms/);
  assert.match(app, /\/api\/settings/);
  assert.match(app, /\/api\/tags\/restore/);
  assert.match(app, /\/api\/export/);
  assert.match(app, /\/api\/decks\/\$\{encodeURIComponent/);

  // (c) the shared models are served as JS.
  const um = await fetch(`${base}/shared/ui-model.js`);
  assert.equal(um.status, 200);
  assert.match(um.headers.get('content-type'), /text\/javascript/);
  assert.match(await um.text(), /healthLight/);
  const sm = await fetch(`${base}/shared/selector-model.js`);
  assert.equal(sm.status, 200);
  assert.match(await sm.text(), /buildSelectorTree/);

  // (d) guards: encoded traversal, non-.js extensions, missing files.
  const trav = await fetch(`${base}/shared/..%2Fpackage.json`);
  assert.ok(trav.status === 403 || trav.status === 404, `encoded traversal must not serve (got ${trav.status})`);
  const nonJs = await fetch(`${base}/shared/ui-model.json`);
  assert.equal(nonJs.status, 403, 'only .js is served from /shared/');
  const missing = await fetch(`${base}/shared/nope.js`);
  assert.equal(missing.status, 404);

  // (e) the data layer the UI renders from answers (end-to-end with the daemon).
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.mode, 'simulate');
  assert.ok(state.settings, 'settings carry tagLabels + preRollSec for the preset row');
  assert.ok(Array.isArray(state.settings.tagLabels));
  assert.equal(state.loaded, null);
  // M5.5 Fleet Control feeds: match context + auto-stop + TC master id.
  assert.ok(state.match && typeof state.match.match === 'number', 'snapshot carries match context');
  assert.ok(state.autoStop && typeof state.autoStop.on === 'boolean', 'snapshot carries auto-stop state');
  assert.ok('tcMasterDeckId' in state, 'snapshot carries the TC master id');
  // FMS state + masked settings read.
  const fms = await (await fetch(`${base}/api/fms`)).json();
  assert.equal(fms.armed, false);
  const cfg = await (await fetch(`${base}/api/settings`)).json();
  assert.ok(cfg && typeof cfg === 'object', 'GET /api/settings answers');
  assert.equal(cfg.fms.key, '', 'empty key stays empty (masking only hides non-empty values)');
  assert.deepEqual(await (await fetch(`${base}/api/tags`)).json(), []);
  assert.ok(Array.isArray(await (await fetch(`${base}/api/takes`)).json()));

  // Simulate stays clean: no data/ writes.
  await assert.rejects(fs.stat(path.join(dir, 'settings.json')), 'simulate must not write settings');
});