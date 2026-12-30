// UI (M5.5): the prototype surface (prototypes/hyperdeck-controller.html is
// the design of record) wired live to the daemon. Pure display/decision logic
// lives in /shared/ui-model.js + /shared/selector-model.js + /shared/tc.js
// (unit-tested without a browser; the src/ui → src/shared boundary keeps the
// daemon out of this surface). The daemon is the only writer (D-20): this UI
// submits intents over the HTTP/WS surface and renders what comes back.
//
// Gated by design (never faked, loud reasons in titles/toasts):
//  - Storage gauges (3 slots: SD 1, SD 2, USB/NAS): REST /media/workingset
//    primary, Ethernet `slot info` fallback (verified on all four bench decks,
//    field rounds 9/11, 2026-12-09). The identify pin remains gated: fw 9.0.2
//    rejects `identify: enable|disable`.
//    (bench 2026-12-09: `disk info`/`identify: enable` → 100 syntax error).
//  - Shuttle + jog: live scrubs (R-10) — throttled absolute-TC seeks while
//    the gesture is active (one in flight, latest position/offset wins),
//    final frame-exact seek on release/settle.
//  - Per-deck Menu/Set: Menu opens the device-config popup (settings write,
//    restart-required); Set is TBD (§6.2) and renders disabled.
import {
  healthLight, tcRoleLabel, clampLabel, PRESET_LABEL_MAX, TAG_LABEL_MAX,
  clipNodeMeta, readyBannerText, shuttlePctToFrames, shuttleFramesToPct, formatJogFrames,
  sdFillTier, sdUsedPct, storageSlots, slotLcdLabel,
  setFilenamePreview, KEYFRAME_FRAMES,
} from '/shared/ui-model.js';
import { buildSelectorTree, presetLabels } from '/shared/selector-model.js';
import { tcToFrames, formatFrames } from '/shared/tc.js';

const els = {
  mode: document.getElementById('mode-badge'),
  ws: document.getElementById('ws-status'),
  fleet: document.getElementById('fleet'),
  csTags: document.getElementById('csTags'),
  csReady: document.getElementById('csReady'),
  csList: document.getElementById('csList'),
  undoBar: document.getElementById('undo-bar'),
  toast: document.getElementById('toast'),
  fcEvent: document.getElementById('fcEvent'),
  fcMatch: document.getElementById('fcMatch'),
  fcStatus: document.getElementById('fcStatus'),
  fcTc: document.getElementById('fcTc'),
  fcElapsed: document.getElementById('fcElapsed'),
  fcDecks: document.getElementById('fcDecks'),
  fcAutoStopLabel: document.getElementById('fcAutoStopLabel'),
  fcCountdown: document.getElementById('fcCountdown'),
  fcFms: document.getElementById('fcFms'),
  btnRec: document.getElementById('btnRec'),
  btnStop: document.getElementById('btnStop'),
  btnPlay: document.getElementById('btnPlay'),
  btnAutoStop: document.getElementById('btnAutoStop'),
  autoStopSub: document.getElementById('autoStopSub'),
  btnAdd10: document.getElementById('btnAdd10'),
  btnFms: document.getElementById('btnFms'),
  fmsSub: document.getElementById('fmsSub'),
  cellShuttle: document.getElementById('cellShuttle'),
  cellJog: document.getElementById('cellJog'),
  fcHealth: document.getElementById('fcHealth'),
  fcHealthText: document.getElementById('fcHealthText'),
};

// --- client state ---
let cachedState = null;      // /api/state snapshot (+ lastSnapshotAt for countdown math)
let lastSnapshotAt = 0;
let fmsState = null;         // /api/fms
let settings = null;         // /api/settings (masked — the FMS key never reaches the UI)
let takes = [];              // /api/takes
let tags = [];               // /api/tags
let currentTakeName = null;  // R-26 current clip (click selects; default = newest take)
const expanded = new Set();  // clip-selector nodes expanded
const userCollapsed = new Set(); // nodes the operator collapsed (auto-expand respects it)
let treeInitialized = false;
let editing = false;         // inline tag-label edit in progress (guards re-render)
let pendingRefresh = false;
let refreshTimer = null;
let undoTimer = null;
let toastTimer = null;
const cardEls = new Map();   // uniqueId → {root, ...refs} deck-card DOM cache
let shuttleInFlight = 0;     // fleet shuttle: seeks outstanding (drag tail guard)

// --- transport helpers ---
async function getJson(p) {
  const res = await fetch(p);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function sendJson(p, method, body) {
  const res = await fetch(p, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data;
}

const postJson = (p, body) => sendJson(p, 'POST', body);
const putJson = (p, body) => sendJson(p, 'PUT', body);
const patchJson = (p, body) => sendJson(p, 'PATCH', body);

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Keyboard activation for the div-based controls (a11y pass, T6.7): every
// control is focusable (tabindex in markup) and Enter/Space trigger the same
// click path the pointer uses. Disabled controls keep focus but refuse.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const el = e.target;
  if (!(el instanceof HTMLElement)) return;
  if (!el.matches('.fcbtn, .dbtn, .lcd-btn, .spd')) return;
  if (el.classList.contains('disabled')) return;
  e.preventDefault();
  el.click();
});

function toast(msg, isError = false) {
  els.toast.textContent = msg;
  els.toast.className = isError ? 'toast toast-err' : 'toast';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 4500);
}

const fmtSec = (s) => {
  const n = Math.max(0, Math.floor(s));
  return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
};

// --- refresh (state + fms + settings + takes + tags; debounced, edit-aware) ---
function refreshSoon() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refresh().catch((e) => toast(`refresh: ${e.message}`, true));
  }, 150);
}

async function refresh() {
  if (editing) { pendingRefresh = true; return; }
  const [state, fms, cfg, t, g] = await Promise.all([
    getJson('/api/state'),
    getJson('/api/fms').catch(() => null),
    getJson('/api/settings').catch(() => null),
    getJson('/api/takes'),
    getJson('/api/tags'),
  ]);
  cachedState = state;
  lastSnapshotAt = Date.now();
  fmsState = fms;
  settings = cfg;
  takes = Array.isArray(t) ? t : [];
  tags = Array.isArray(g) ? g : [];
  renderAll();
  pendingRefresh = false;
}

function renderAll() {
  if (!cachedState) return;
  // Mode badge: armed = amber (live hardware caution), simulate = green.
  els.mode.textContent = cachedState.mode ? cachedState.mode.toUpperCase() : '—';
  els.mode.className = `badge ${cachedState.mode === 'armed' ? 'off' : 'on'}`;
  renderFleetControl();
  renderPresets();
  renderReady();
  renderTree();
  renderDecks();
}

function deckKey(deck) {
  return deck.uniqueId || deck.name || `${deck.host}:${deck.ethPort ?? '?'}`;
}

// Current take for PLAY / shuttle range / review tagging (R-26: the click
// selects; with no selection the newest recording is current by default).
function currentTake() {
  // The recording take is current while it rolls (plan §4.4): its head
  // carries CURRENT and stays expanded regardless of selection or a prior
  // collapse — an active recording is never hidden behind a stale pick.
  const rec = takes.find((t) => t.status === 'recording');
  if (rec) return rec;
  if (currentTakeName) {
    const t = takes.find((x) => x.takeName === currentTakeName);
    if (t) return t;
  }
  return [...takes].sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')))[0] ?? null;
}

function playableTake() {
  const t = currentTake();
  if (!t || !t.startTc) return null;
  if (t.status !== 'verified' && t.status !== 'degraded') return null;
  return t;
}

// fps for TC math: the monitor samples it per deck; fall back to the fleet
// standard (60) only when no sample exists — TC math with a wrong fps would
// mis-place a seek, so callers surface failures instead of guessing silently.
function masterFps() {
  const s = cachedState;
  const uid = s?.tcMasterDeckId;
  const entry = s?.tc?.decks?.find((e) => e.uniqueId === uid);
  return entry?.fps ?? null;
}

// ---- Fleet Control card (T5.5.2) ----

function renderFleetControl() {
  const s = cachedState;
  if (!s) return;
  const match = s.match ?? {};
  const auto = s.autoStop ?? {};
  const mode = s.fleetMode;

  els.fcEvent.textContent = `EVENT: ${match.event ?? '—'}`;
  els.fcMatch.textContent = `MATCH ${match.match ?? '—'} · TAKE ${match.take ?? '—'}`;

  const statusEl = els.fcStatus;
  if (mode === 'RECORDING') { statusEl.className = 'fc-status rec'; statusEl.textContent = '● REC'; }
  else if (mode === 'PLAYING') { statusEl.className = 'fc-status play'; statusEl.textContent = '▶ PLAY'; }
  else if (mode === 'READY') { statusEl.className = 'fc-status play'; statusEl.textContent = '▶ READY'; }
  else if (mode === 'FINALIZING') { statusEl.className = 'fc-status stop'; statusEl.textContent = '■ FINALIZE'; }
  else { statusEl.className = 'fc-status stop'; statusEl.textContent = '■ IDLE'; }

  // Fleet TC = the TC master's live readout (the chain's source of truth).
  const masterUid = s.tcMasterDeckId;
  const masterDeck = (s.decks || []).find((d) => d.uniqueId === masterUid);
  const monitorMaster = (s.tc?.decks || []).find((e) => e.uniqueId === masterUid);
  els.fcTc.textContent = monitorMaster?.tc || masterDeck?.timecode || '--:--:--:--';

  // Elapsed / budget line. While RECORDING the countdown source of truth is
  // the daemon's autoStop.remainingSec, aged by the time since this snapshot.
  const recording = mode === 'RECORDING';
  const ageSec = recording ? (Date.now() - lastSnapshotAt) / 1000 : 0;
  let elapsedText;
  let countdownText = '';
  if (recording && auto.on && auto.budgetSec != null && auto.remainingSec != null) {
    const remaining = Math.max(0, auto.remainingSec - ageSec);
    elapsedText = `elapsed ${fmtSec(auto.budgetSec - remaining)} / ${fmtSec(auto.budgetSec)}`;
    countdownText = fmtSec(remaining);
  } else if (recording && s.take?.startedAt) {
    const elapsed = (Date.now() - Date.parse(s.take.startedAt)) / 1000;
    elapsedText = `elapsed ${fmtSec(elapsed)}${auto.budgetSec ? ` / ${fmtSec(auto.budgetSec)}` : ' (manual)'}`;
  } else {
    elapsedText = `standby${auto.budgetSec ? ` · budget ${fmtSec(auto.budgetSec)}` : ' · manual'}`;
  }
  els.fcElapsed.textContent = elapsedText;

  const readyCount = (s.tc?.decks || []).filter((e) =>
    effectiveHealth((s.decks || []).find((d) => d.uniqueId === e.uniqueId) ?? {}, e, mode).tier === 'ok').length;
  const total = (s.decks || []).length;
  els.fcDecks.textContent = `${readyCount}/${total} decks`;
  const hl = healthLight(readyCount, total);
  els.fcHealth.className = `status-light ${hl.tier}`;
  els.fcHealth.textContent = hl.icon;
  els.fcHealthText.textContent = hl.text;

  els.fcFms.className = `fc-fms${fmsState?.armed ? ' armed' : ''}`;
  els.fcFms.textContent = fmsState?.armed ? 'FMS ARMED' : 'FMS OFF';

  els.btnRec.className = 'fcbtn' + (mode === 'RECORDING' ? ' rec-active' : '');
  els.btnStop.className = 'fcbtn' + (mode === 'IDLE' ? ' stop-active' : '');
  const play = playableTake();
  els.btnPlay.className = 'fcbtn' + (mode === 'PLAYING' ? ' play-active' : '') + (play && mode !== 'RECORDING' ? '' : ' disabled');
  els.btnPlay.title = play
    ? `Play the current take: ${play.takeName}`
    : 'PLAY needs the current take verified (record + stop + verify first)';
  els.btnAutoStop.className = 'fcbtn' + (auto.on ? ' autostop-active' : '');
  els.autoStopSub.textContent = auto.on ? 'on' : 'off';
  const add10Usable = auto.on && auto.budgetSec != null;
  els.btnAdd10.className = 'fcbtn' + (add10Usable ? '' : ' disabled');
  els.btnAdd10.title = add10Usable ? 'Extend the auto-stop budget by 10 s' : 'AUTO STOP has no budget to extend (set a duration in MENU)';
  if (add10Usable) els.btnAdd10.removeAttribute('aria-disabled');
  else els.btnAdd10.setAttribute('aria-disabled', 'true');
  els.btnFms.className = 'fcbtn' + (fmsState?.armed ? ' armed' : '');
  els.fmsSub.textContent = fmsState?.armed ? 'armed' : 'off';

  // AUTO STOP LCD row + countdown.
  if (auto.on && auto.budgetSec != null) {
    els.fcAutoStopLabel.className = 'fc-autostop on';
    els.fcAutoStopLabel.textContent = 'AUTO STOP';
    if (!countdownText && recording && auto.remainingSec != null) countdownText = fmtSec(auto.remainingSec);
    els.fcCountdown.textContent = recording ? countdownText : '';
  } else {
    els.fcAutoStopLabel.className = 'fc-autostop';
    els.fcAutoStopLabel.textContent = 'AUTO STOP · off';
    els.fcCountdown.textContent = '';
  }

  // Shuttle/jog grey out during playback (R-15) — and during recording,
  // where a seek would yank the recording position (documented deviation).
  const transportBusy = mode === 'PLAYING' || mode === 'RECORDING';
  els.cellShuttle.classList.toggle('disabled', transportBusy);
  els.cellJog.classList.toggle('disabled', transportBusy);

  // Fleet speed grid active state.
  for (const b of document.querySelectorAll('#fcSpeeds .spd')) {
    b.classList.toggle('active', Number(b.dataset.pct) === s.fleetSpeedPct);
  }

  syncFleetShuttleDisplay();
}

// Fleet Control button wiring (T5.5.2).
els.btnRec.addEventListener('click', async () => {
  try {
    const r = await postJson('/api/fleet/record', {});
    if (r.ok) toast(`REC: ${r.rolledCount} deck(s) rolling · ${r.take.takeName}`);
    else toast(`REC refused: ${r.gate?.reason ?? 'no deck rolled'}`, true);
  } catch (e) { toast(e.message, true); }
  refreshSoon();
});
els.btnStop.addEventListener('click', async () => {
  try {
    const r = await postJson('/api/fleet/stop', {});
    const still = (r.stillRecording || []).length;
    toast(still ? `STOP done — STILL RECORDING: ${r.stillRecording.join(', ')}` : 'STOP: fleet halted', still ? true : false);
  } catch (e) { toast(e.message, true); }
  refreshSoon();
});
els.btnPlay.addEventListener('click', async () => {
  const t = playableTake();
  if (!t) { toast('PLAY needs the current take verified (record + stop + verify first)', true); return; }
  try {
    const r = await postJson('/api/fleet/play', { takeName: t.takeName });
    toast(r.ok ? `PLAY: ${r.started} deck(s) playing ${t.takeName}` : `PLAY incomplete: ${r.failed} deck(s) failed`, !r.ok);
  } catch (e) { toast(e.message, true); }
  refreshSoon();
});
els.btnAutoStop.addEventListener('click', async () => {
  const on = !(cachedState?.autoStop?.on);
  try {
    const r = await postJson('/api/fleet/autostop', { on });
    toast(`AUTO STOP ${r.on ? 'on' : 'off'}${r.budgetSec != null ? ` · budget ${fmtSec(r.budgetSec)}` : ''}`);
  } catch (e) { toast(e.message, true); }
  refreshSoon();
});
els.btnAdd10.addEventListener('click', async () => {
  try {
    const r = await postJson('/api/fleet/extend', { seconds: 10 });
    toast(`+10 s · budget ${fmtSec(r.budgetSec)}`);
  } catch (e) { toast(e.message, true); }
  refreshSoon();
});
els.btnFms.addEventListener('click', async () => {
  const armed = !(fmsState?.armed);
  try {
    const r = await postJson('/api/fms', { armed });
    toast(`FMS ${r.armed ? 'ARMED' : 'disarmed'}`);
  } catch (e) { toast(e.message, true); }
  refreshSoon();
});
for (const b of document.querySelectorAll('#fcSpeeds .spd')) {
  b.addEventListener('click', async () => {
    const speedPct = Number(b.dataset.pct);
    try {
      await postJson('/api/fleet/speed', { speedPct });
      toast(`Fleet speed ${b.dataset.speed}`);
    } catch (e) { toast(e.message, true); }
    refreshSoon();
  });
}

// ---- Fleet shuttle + jog (live drag scrub; verified goto primitive) ----

// Fleet shuttle: live drag scrub (R-10 — deck positions update while the
// operator drags, ~10 Hz, so the switcher view stays coherent per R-16).
// The drag fires throttled `/api/fleet/seek` posts (one in flight at a
// time); release fires a final seek at the exact pointer position and waits
// for the drag tail to settle before re-enabling. Seeks are absolute TC
// targets, so a skipped or superseded tick is harmless — the next tick
// carries the pointer's true position. The final seek is frame-exact.
const SHUTTLE_TICK_MS = 100; // R-10 tick-rate guess (E-10); settings shuttleTickMs
let shuttleTimer = null;
let shuttlePendingPct = null;

function shuttleTargetTc(pct) {
  const t = currentTake();
  const fps = masterFps();
  if (!t?.startTc || !t.durationFrames) return null;
  const frames = shuttlePctToFrames(pct, t.durationFrames);
  if (frames === null || !fps) return null;
  const startFrames = tcToFrames(t.startTc, fps);
  if (startFrames === null) return null;
  return { tc: formatFrames(startFrames + frames, fps), takeName: t.takeName };
}

function shuttleSendSeek(pct) {
  const target = shuttleTargetTc(pct);
  if (!target) return; // unready take: the release path toasts once
  shuttleInFlight += 1;
  postJson('/api/fleet/seek', { tc: target.tc })
    .then((r) => { if (!r.ok) toast(`shuttle: ${r.failed.length} deck(s) missed (${r.failed.map((f) => f.error ?? f.delta).join(', ')})`, true); })
    .catch((e) => toast(e.message, true))
    .finally(() => { shuttleInFlight -= 1; refreshSoon(); });
}

function fleetShuttleCommit(pct) {
  // Release: fire the final seek at the exact pointer position, then wait
  // out the drag tail (any in-flight tick) so the last commanded position
  // is the pointer's, never a stale tick's.
  const target = shuttleTargetTc(pct);
  if (!target) {
    toast('Fleet shuttle needs a verified current take (start TC + duration)', true);
    return;
  }
  shuttleInFlight += 1;
  postJson('/api/fleet/seek', { tc: target.tc })
    .then((r) => { if (!r.ok) toast(`shuttle: ${r.failed.length} deck(s) missed (${r.failed.map((f) => f.error ?? f.delta).join(', ')})`, true); })
    .catch((e) => toast(e.message, true))
    .finally(() => { shuttleInFlight -= 1; refreshSoon(); });
}

// Fleet jog: live frame scrub — same tick discipline as the shuttle (R-10).
// The jog accumulates frame deltas from the wheel/drag; while the gesture is
// active a throttled absolute seek fires from the master's live TC + the
// accumulated offset (one in flight, latest offset wins), so the decks move
// frame-by-frame with the operator instead of only on settle. Release fires
// the final frame-exact seek at the accumulated offset.
let jogTimer = null;
let jogPendingOff = null;
let jogInFlight = 0;

function jogTargetTc(offsetFrames) {
  const s = cachedState;
  const fps = masterFps();
  const masterUid = s?.tcMasterDeckId;
  const masterDeck = (s?.decks || []).find((d) => d.uniqueId === masterUid);
  const monitorMaster = (s?.tc?.decks || []).find((e) => e.uniqueId === masterUid);
  const tc = monitorMaster?.tc || masterDeck?.timecode;
  if (!tc || !fps) return null;
  const base = tcToFrames(tc, fps);
  if (base === null) return null;
  return formatFrames(base + offsetFrames, fps);
}

function jogSendSeek(offsetFrames) {
  const target = jogTargetTc(offsetFrames);
  if (!target) return; // unready master TC: the release path toasts once
  jogInFlight += 1;
  postJson('/api/fleet/seek', { tc: target })
    .then((r) => { if (!r.ok) toast(`jog: ${r.failed.length} deck(s) missed`, true); })
    .catch((e) => toast(e.message, true))
    .finally(() => { jogInFlight -= 1; refreshSoon(); });
}

function fleetJogCommit(offsetFrames) {
  // Release: final frame-exact seek at the accumulated offset.
  const target = jogTargetTc(offsetFrames);
  if (!target) {
    toast('Fleet jog needs the TC master live TC + fps', true);
    return;
  }
  jogInFlight += 1;
  postJson('/api/fleet/seek', { tc: target })
    .then((r) => { if (!r.ok) toast(`jog: ${r.failed.length} deck(s) missed`, true); })
    .catch((e) => toast(e.message, true))
    .finally(() => { jogInFlight -= 1; refreshSoon(); });
}

// Shuttle position readout (field round 4, 2026-12-09: Kevin expected the
// fleet shuttle to sit at the loaded position, not 0). READY/PLAYING hold a
// position TC inside the current take; map it onto the shuttle span.
// Display-only — the drag's throttled seeks are the only writers of deck
// positions while dragging; this never fights an operator scrub.
function syncFleetShuttleDisplay() {
  const s = cachedState;
  if (!s || fleetShuttleDragging) return;
  if (s.fleetMode !== 'READY' && s.fleetMode !== 'PLAYING') {
    // IDLE with nothing loaded: the shuttle is idle. Reset the readout so a
    // finished playback never leaves a stale 100% parked on the control
    // (the deck sits positioned at the take end; the readout tracks the
    // LOADED position, and there is none once playback ends).
    if (!s.loaded) {
      fleetShuttleTrack.querySelector('.fillbar').style.width = '0%';
      fleetShuttleTrack.querySelector('.handle').style.left = '0%';
      fleetShuttleVal.textContent = '0%';
    }
    return;
  }
  const t = playableTake();
  const fps = masterFps();
  if (!t?.startTc || !t.durationFrames || !fps) return;
  const uid = s.tcMasterDeckId;
  const tc = (s.tc?.decks || []).find((e) => e.uniqueId === uid)?.tc
    || (s.decks || []).find((d) => d.uniqueId === uid)?.timecode;
  if (!tc) return;
  const posFrames = tcToFrames(tc, fps);
  const startFrames = tcToFrames(t.startTc, fps);
  if (posFrames === null || startFrames === null) return;
  const pct = shuttleFramesToPct(posFrames - startFrames, t.durationFrames);
  if (pct === null) return;
  fleetShuttleTrack.querySelector('.fillbar').style.width = `${pct}%`;
  fleetShuttleTrack.querySelector('.handle').style.left = `${pct}%`;
  fleetShuttleVal.textContent = `${Math.round(pct)}%`;
}

const fleetShuttleTrack = document.querySelector('.fleet-control [data-act="shuttle"]');
const fleetShuttleVal = document.querySelector('.fleet-control [data-shuttle-val]');
let fleetShuttleDragging = false;

(function wireFleetShuttle() {
  const track = document.querySelector('.fleet-control [data-act="shuttle"]');
  const val = document.querySelector('.fleet-control [data-shuttle-val]');
  let pct = 0;
  const set = (clientX) => {
    const r = track.getBoundingClientRect();
    pct = Math.max(0, Math.min(100, ((clientX - r.left) / r.width) * 100));
    track.querySelector('.fillbar').style.width = pct + '%';
    track.querySelector('.handle').style.left = pct + '%';
    val.textContent = Math.round(pct) + '%';
  };
  track.addEventListener('pointerdown', (e) => {
    if (els.cellShuttle.classList.contains('disabled')) return;
    fleetShuttleDragging = true;
    set(e.clientX);
    // Live drag scrub (R-10): every pointermove updates the readout and
    // schedules a throttled seek — one in flight at a time, the latest
    // pointer position wins, superseded ticks are simply dropped (seeks are
    // absolute targets, so a dropped tick is harmless: the next one carries
    // the true position).
    const move = (ev) => {
      set(ev.clientX);
      shuttlePendingPct = pct;
      if (shuttleTimer || shuttleInFlight > 0) return;
      shuttleTimer = setTimeout(() => {
        shuttleTimer = null;
        const p = shuttlePendingPct;
        shuttlePendingPct = null;
        if (p !== null) shuttleSendSeek(p);
      }, SHUTTLE_TICK_MS);
    };
    const up = (ev) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      set(ev.clientX);
      clearTimeout(shuttleTimer);
      shuttleTimer = null;
      shuttlePendingPct = null;
      fleetShuttleDragging = false;
      fleetShuttleCommit(pct); // release: final frame-exact seek at the pointer
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
})();

(function wireFleetJog() {
  const track = document.querySelector('.fleet-control [data-act="jog"]');
  const handle = track.querySelector('.handle');
  const val = document.querySelector('.fleet-control [data-jog-val]');
  let off = 0;
  let commitTimer = null;
  const upd = () => { val.textContent = formatJogFrames(off); };
  const recenter = (d) => {
    clearTimeout(handle._rc);
    handle._rc = setTimeout(() => { handle.classList.add('centering'); handle.style.left = '50%'; }, d || 0);
  };
  const commit = () => {
    clearTimeout(commitTimer);
    commitTimer = null;
    clearTimeout(jogTimer);
    jogTimer = null;
    jogPendingOff = null;
    if (off !== 0) {
      const n = off;
      off = 0;
      upd();
      fleetJogCommit(n);
    }
  };
  track.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (els.cellJog.classList.contains('disabled')) return;
    const forward = e.deltaY < 0;
    off += forward ? 1 : -KEYFRAME_FRAMES;
    upd();
    handle.classList.remove('centering');
    handle.style.left = (forward ? 56 : 44) + '%';
    recenter(90);
    clearTimeout(commitTimer);
    commitTimer = setTimeout(commit, 300); // wheel settles → commit
    jogScheduleTick(); // live: decks move frame-by-frame while scrolling
  }, { passive: false });
  track.addEventListener('pointerdown', (e) => {
    if (els.cellJog.classList.contains('disabled')) return;
    handle.classList.remove('centering');
    clearTimeout(handle._rc);
    let lastX = e.clientX;
    const move = (ev) => {
      off += ev.clientX - lastX;
      lastX = ev.clientX;
      upd();
      const r = track.getBoundingClientRect();
      handle.style.left = Math.max(3, Math.min(97, ((ev.clientX - r.left) / r.width) * 100)) + '%';
      jogScheduleTick(); // live: decks move frame-by-frame while dragging
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      recenter(0);
      commit(); // drag release → commit
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
})();

// Live jog tick: while a wheel/drag gesture is active, fire a throttled
// absolute seek from the master's live TC + the accumulated offset (same
// discipline as the shuttle — one in flight, latest offset wins). Called
// from both the wheel and drag paths; the settle/release commit fires the
// final frame-exact seek at the accumulated offset.
function jogScheduleTick() {
  jogPendingOff = off;
  if (jogTimer || jogInFlight > 0) return;
  jogTimer = setTimeout(() => {
    jogTimer = null;
    const p = jogPendingOff;
    jogPendingOff = null;
    if (p !== null && p !== 0) jogSendSeek(p);
  }, SHUTTLE_TICK_MS);
}

// ---- Clip selector (T5.5.3) ----

function renderPresets() {
  const labels = presetLabels(settings?.tagLabels ?? cachedState?.settings?.tagLabels);
  els.csTags.textContent = '';
  labels.forEach((label, i) => {
    const shown = clampLabel(label, PRESET_LABEL_MAX);
    const b = document.createElement('div');
    b.className = 'tag-btn';
    b.textContent = shown;
    b.title = `Tag the current take: ${label}${label.length > PRESET_LABEL_MAX ? ' (shown clamped)' : ''}`;
    b.addEventListener('click', () => capturePreset(i));
    els.csTags.appendChild(b);
  });
}

async function capturePreset(presetIndex) {
  try {
    const t = currentTake();
    // Review tagging attaches to the reviewed file (R-26): when not
    // recording, the current take is explicit; while recording the daemon's
    // active take is the target anyway.
    const body = cachedState?.fleetMode === 'RECORDING' || !t
      ? { presetIndex }
      : { presetIndex, takeName: t.takeName };
    const r = await postJson('/api/tags', body);
    toast(r.duplicate ? `Already tagged: ${r.tag.label}` : `Tagged: ${r.tag.label} @ ${r.tag.absTc}`);
  } catch (e) { toast(e.message, true); }
  refreshSoon();
}

function renderReady() {
  const text = cachedState ? readyBannerText(cachedState.loaded) : null;
  if (text) {
    const m = text.match(/^READY TO PLAY · (.+) @ (.+) — press PLAY on Fleet Control$/);
    els.csReady.innerHTML = m
      ? `READY TO PLAY · <span class="rt">${escapeHtml(m[1])}</span> @ <span class="rt">${escapeHtml(m[2])}</span> — press PLAY on Fleet Control`
      : escapeHtml(text);
    els.csReady.classList.add('show');
  } else {
    els.csReady.classList.remove('show');
  }
}

function renderTree() {
  if (editing) return; // never clobber an inline label edit
  const nodes = buildSelectorTree(takes, tags);
  els.csList.textContent = '';
  if (nodes.length === 0) {
    const p = document.createElement('div');
    p.className = 'cs-tag';
    p.style.cssText = 'cursor:default;color:#5a5a66;border-style:dashed';
    p.textContent = 'No takes yet — record one, then tag it.';
    els.csList.appendChild(p);
    return;
  }
  // First render expands the newest take; user toggles persist after that.
  if (!treeInitialized) {
    expanded.add(nodes[0].take.takeName);
    treeInitialized = true;
  }
  const cur = currentTake();
  // Current/recording file is expanded by default (plan §4.4): auto-expand
  // when the current selection moves (a new take rolls), unless the operator
  // explicitly collapsed this node.
  // A recording take overrides an operator collapse; any other collapse is
  // respected (the operator's pick stands until they change it).
  if (cur && !expanded.has(cur.takeName) && (cur.status === 'recording' || !userCollapsed.has(cur.takeName))) {
    expanded.add(cur.takeName);
  }
  for (const node of nodes) {
    const name = node.take.takeName;
    const isOpen = expanded.has(name);
    const isCurrent = cur && cur.takeName === name;
    const meta = clipNodeMeta(node.take);
    const el = document.createElement('div');
    el.className = 'cs-node' + (isCurrent ? ' current' : '');
    el.innerHTML = `
      <div class="cs-head">
        <span class="cs-toggle" title="${isOpen ? 'collapse' : 'expand'}">${isOpen ? '▼' : '▶'}</span>
        <span class="cs-head-main">
          <span class="cs-name">${escapeHtml(name)}</span>
          <span class="cs-meta">M${escapeHtml(meta.match)} · ${escapeHtml(meta.start)} · ${escapeHtml(meta.dur)} · ${meta.decks} decks</span>
          ${isCurrent ? '<span class="cs-badge cs-current-tag">CURRENT</span>' : ''}
          ${meta.badge === 'DEGRADED' ? '<span class="cs-badge cs-degraded">DEGRADED</span>' : ''}
          <span class="cs-tagcount" title="tags">${node.tags.length}</span>
        </span>
      </div>`;
    el.querySelector('.cs-head').addEventListener('click', () => {
      // Head click: make current (R-26) + expand. Toggle arrow collapses.
      currentTakeName = name;
      expanded.add(name);
      renderTree();
    });
    el.querySelector('.cs-toggle').addEventListener('click', (e) => {
      e.stopPropagation();
      if (expanded.has(name)) {
        expanded.delete(name);
        userCollapsed.add(name);
      } else {
        expanded.add(name);
        userCollapsed.delete(name);
      }
      renderTree();
    });
    if (isOpen) {
      const wrap = document.createElement('div');
      wrap.className = 'cs-tagwrap';
      if (!node.tags.length) {
        const none = document.createElement('div');
        none.className = 'cs-tag';
        none.style.cssText = 'cursor:default;color:#5a5a66;border-style:dashed';
        none.textContent = 'no tags yet';
        wrap.appendChild(none);
      } else {
        for (const tag of node.tags) wrap.appendChild(renderTagRow(tag, node));
      }
      el.appendChild(wrap);
    }
    els.csList.appendChild(el);
  }
}

function renderTagRow(tag, node) {
  const loaded = cachedState?.loaded?.tagId === tag.id;
  const row = document.createElement('div');
  row.className = 'cs-tag' + (loaded ? ' loaded' : '');
  row.dataset.tagId = tag.id;
  if (tag.source === 'backfill') {
    row.title = 'Synthesized Start anchor: offset 0 at the take head (not a live capture)';
  }

  const tc = document.createElement('span');
  tc.className = 'cs-tag-tc';
  const off = tag.offsetFrames !== null && tag.offsetFrames !== undefined ? ` +${tag.offsetFrames}f` : '';
  tc.textContent = `${tag.absTc ?? '--:--:--:--'}${off}`;

  const label = document.createElement('span');
  label.className = 'cs-tag-label';
  label.textContent = tag.label || '(untitled)';
  label.title = 'Double-click to edit (≤16 chars)';
  label.addEventListener('click', (e) => e.stopPropagation());
  label.addEventListener('dblclick', (e) => { e.stopPropagation(); startLabelEdit(label, tag); });

  const hint = document.createElement('span');
  hint.className = 'cs-tag-hint';
  hint.textContent = loaded ? 'READY' : 'load';

  const del = document.createElement('span');
  del.className = 'cs-tag-del';
  del.textContent = '×';
  del.title = 'Delete tag (10 s undo window, R-56)';
  del.addEventListener('click', (e) => { e.stopPropagation(); deleteTag(tag); });

  row.append(tc, label, hint, del);
  // Tag click → load-ready (D-21: the daemon decides — inert during rec/play).
  row.addEventListener('click', () => loadTag(tag, node));
  return row;
}

function startLabelEdit(labelEl, tag) {
  editing = true;
  const input = document.createElement('input');
  input.value = tag.label ?? '';
  input.maxLength = TAG_LABEL_MAX;
  labelEl.classList.add('editing');
  labelEl.textContent = '';
  labelEl.appendChild(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    editing = false;
    if (save) {
      const next = input.value.slice(0, TAG_LABEL_MAX);
      if (next !== (tag.label ?? '')) {
        try {
          await patchJson(`/api/tags/${tag.id}`, { label: next });
          toast(`Label: ${next || '(untitled)'}`);
        } catch (e) { toast(e.message, true); }
      }
    }
    renderTree();
    if (pendingRefresh) { pendingRefresh = false; refresh().catch(() => {}); }
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

async function loadTag(tag, node) {
  try {
    // Review flow (R-26): clicking a tag makes its file current too.
    if (node?.take?.takeName) currentTakeName = node.take.takeName;
    const r = await postJson('/api/fleet/load-tag', { tagId: tag.id });
    if (r.seeked) {
      const excluded = r.loaded?.excluded ?? [];
      if (excluded.length > 0) {
        toast(`Loaded @ ${r.targetTc} on ${ (cachedState?.decks?.length ?? 0) - excluded.length }/${cachedState?.decks?.length ?? '?'} decks — EXCLUDED: ${excluded.map((e) => `${e.name ?? e.uniqueId}: ${e.reason}`).join('; ')}`, true);
      } else {
        toast(`Loaded @ ${r.targetTc} — press PLAY on Fleet Control`);
      }
    } else {
      toast(r.reason || 'Not loaded (fleet busy)', false);
    }
  } catch (e) { toast(e.message, true); }
  refreshSoon();
}

async function deleteTag(tag) {
  try {
    const res = await fetch(`/api/tags/${tag.id}`, { method: 'DELETE' });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
    toast(`Deleted: ${tag.label || tag.id}`);
    showUndo(data);
  } catch (e) { toast(e.message, true); }
  refreshSoon();
}

function showUndo(del) {
  if (!del?.undoToken) return;
  clearInterval(undoTimer);
  const expiresAt = del.expiresAt ?? Date.now() + 10000;
  const render = () => {
    const left = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
    els.undoBar.textContent = '';
    const msg = document.createElement('span');
    msg.textContent = left > 0 ? `Undo deletion (${left}s)` : 'Undo window closed';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Undo';
    btn.disabled = left <= 0;
    btn.addEventListener('click', async () => {
      clearInterval(undoTimer);
      els.undoBar.classList.add('hidden');
      try {
        await postJson('/api/tags/restore', { undoToken: del.undoToken });
        toast('Restored');
      } catch (e) { toast(e.message, true); }
      refreshSoon();
    });
    els.undoBar.append(msg, document.createTextNode(' '), btn);
  };
  els.undoBar.classList.remove('hidden');
  render();
  undoTimer = setInterval(() => {
    if (Date.now() >= expiresAt) {
      clearInterval(undoTimer);
      els.undoBar.classList.add('hidden');
      return;
    }
    render();
  }, 500);
}

// Export (R-44): one click → download.
for (const btn of document.querySelectorAll('#export-row button[data-export]')) {
  btn.addEventListener('click', async () => {
    try {
      const ex = await postJson('/api/export', { format: btn.dataset.export });
      const blob = new Blob([ex.content], { type: ex.contentType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = ex.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast(`Exported ${ex.filename}`);
    } catch (e) { toast(e.message, true); }
  });
}

// ---- Deck cards (T5.5.4) ----

const SD_GATED_TITLE = 'No storage telemetry from this deck — neither the REST /media plane nor Ethernet `slot info` answered. Fill, LED, and SD label render empty, never faked.';
const fmtGb = (bytes) => `${(bytes / 1e9).toFixed(1)} GB`;
const IDENTIFY_GATED_TITLE = 'identify GATED — fw 9.0.2 protocol rejects `identify: enable|disable` (bench 2026-12-09: 100 syntax error). No verified primitive to bind.';

function deckHealthInfo(deck, s) {
  const entry = (s.tc?.decks || []).find((e) => e.uniqueId === deck.uniqueId);
  const { health, tier } = effectiveHealth(deck, entry, s.fleetMode);
  if (tier === 'ok') return health === 'positioned' ? { tier: 'ok', icon: '✓', text: 'Held · ready' } : { tier: 'ok', icon: '✓', text: 'OK' };
  if (health === 'offline') return { tier: 'err', icon: '✕', text: 'Offline' };
  if (health === 'frozen' || health === 'unreadable') return { tier: 'warn', icon: '⚠', text: health === 'frozen' ? 'TC frozen' : 'TC unreadable' };
  return { tier: 'warn', icon: '⚠', text: 'Unknown' };
}

function deckModeInfo(deck, s) {
  if (deck.recording) return { cls: 'rec', label: '● REC' };
  // fw 9.0.2 reports transport status IDLE during record AND bounded play
  // (field round 4 trace, 2026-12-09) — the fleet mode is the play signal.
  if (s?.fleetMode === 'PLAYING') return { cls: 'play', label: '▶ PLAY' };
  const st = String(deck.status ?? '').toLowerCase();
  // Preview/idle runs the LIVE chain TC (findings §14) — showing it as STOP
  // next to an advancing clock read "stopped but running" (Kevin 2026-12-09).
  // STOP means the deck holds a position (frozen position TC).
  if (st.includes('play')) return { cls: 'play', label: '▶ PLAY' };
  if (st.includes('preview') || st.includes('idle')) return { cls: 'stop', label: '■ IDLE' };
  if (st.includes('stop')) return { cls: 'stop', label: '■ STOP' };
  return { cls: 'stop', label: `■ ${deck.status || '—'}` };
}

function renderDecks() {
  const s = cachedState;
  if (!s) return;
  const decks = s.decks || [];
  // Drop cards for decks no longer in the roster.
  for (const [key, card] of cardEls) {
    if (!decks.some((d) => deckKey(d) === key)) {
      card.root.remove();
      cardEls.delete(key);
    }
  }
  for (const deck of decks) {
    const key = deckKey(deck);
    let card = cardEls.get(key);
    if (!card) {
      card = buildDeckCard(deck, s);
      cardEls.set(key, card);
      els.fleet.appendChild(card.root);
    }
    updateDeckCard(card, deck, s);
  }
}

function buildDeckCard(deck, s) {
  const root = document.createElement('div');
  root.className = 'deck';
  root.dataset.deck = deck.uniqueId || deck.name || deck.host;
  root.innerHTML = `
    <div class="sd-col">
      <div class="sd-slots">
        ${[0, 1, 2].map((i) => `
          <div class="sd-slot">
            <div class="sd-led"></div>
            <div class="sd-tube"><div class="sd-fill" style="height:0%"></div></div>
            <div class="sd-name">${i + 1}</div>
            <div class="sd-pct"></div>
          </div>`).join('')}
      </div>
      <div class="identify-pin gated" title="${escapeHtml(IDENTIFY_GATED_TITLE)}">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/></svg>
      </div>
    </div>

      <div class="btn-grid">
        <div class="dbtn" data-act="play" tabindex="0" role="button"><span class="ic">▶</span>Play</div>
        <div class="dbtn" data-act="stop" tabindex="0" role="button"><span class="ic">■</span>Stop</div>
        <div class="dbtn" data-act="rec" tabindex="0" role="button"><span class="ic">●</span>Rec</div>
        <div class="dbtn disabled" data-act="search" tabindex="0" role="button" aria-disabled="true" title="Per-deck clip list deferred (R-09, D-19)">Search</div>
        <div class="dbtn" data-act="back" tabindex="0" role="button"><span class="ic">|◀</span>Back</div>
      <div class="dbtn" data-act="fwd" tabindex="0" role="button"><span class="ic">▶|</span>Fwd</div>
      <div class="dbtn" data-act="menu" tabindex="0" role="button">Menu</div>
      <div class="dbtn disabled" data-act="set" tabindex="0" role="button" aria-disabled="true" title="Set purpose TBD (plan §6.2)">Set</div>
    </div>

    <div class="lcd-zone">
      <div class="lcd">
        <div class="lcd-row1">
          <span class="lcd-mode stop"></span>
          <span class="lcd-format">—</span>
          <span class="lcd-sd">SD —</span>
          <span class="lcd-ip"></span>
        </div>
        <div class="lcd-tc-row">
          <span class="tc-role" title="timecode role (verified configuration readback)"></span>
          <span class="lcd-tc">--:--:--:--</span>
        </div>
        <div class="lcd-btns">
          <div class="lcd-btn" data-act="solo" tabindex="0" role="button">SOLO</div>
          <div class="lcd-btn" data-act="auto" tabindex="0" role="button">AUTO-FLEET</div>
        </div>
      </div>

      <div class="controls">
        <div>
          <div class="ctl-label"><span>Shuttle</span><span class="val" data-shuttle-val>0%</span></div>
          <div class="track" data-act="shuttle"><div class="fillbar" style="width:0%"></div><div class="handle" style="left:0%"></div></div>
        </div>
        <div>
          <div class="ctl-label"><span>Jog <span style="opacity:.6">(scroll)</span></span><span class="val" data-jog-val>+0 fr</span></div>
          <div class="jog-hints"><span>&lt;&lt;&lt;</span><span>&gt;&gt;&gt;</span></div>
          <div class="track jog-track" data-act="jog"><div class="handle" style="left:50%"></div></div>
        </div>
      </div>
    </div>

    <div class="status-col">
      <div class="status-light err" title="">✕</div>
      <div class="status-text">—</div>
      <div class="still-rec-badge" style="display:none">STILL REC</div>
      <div class="deck-name"></div>
      <div class="speed-grid">
        ${['¼x|25', '½x|50', '1x|100', '2x|200'].map((p) => {
          const [label, pct] = p.split('|');
          return `<div class="spd" data-speed="${label}" data-pct="${pct}" tabindex="0" role="button">${label}</div>`;
        }).join('')}
      </div>
    </div>`;

  const card = {
    root,
    mode: root.querySelector('.lcd-mode'),
    format: root.querySelector('.lcd-format'),
    sd: root.querySelector('.lcd-sd'),
    sdSlots: [...root.querySelectorAll('.sd-slot')].map((slotEl) => ({
      led: slotEl.querySelector('.sd-led'),
      tube: slotEl.querySelector('.sd-tube'),
      fill: slotEl.querySelector('.sd-fill'),
      pct: slotEl.querySelector('.sd-pct'),
    })),
    ip: root.querySelector('.lcd-ip'),
    role: root.querySelector('.tc-role'),
    tc: root.querySelector('.lcd-tc'),
    soloBtn: root.querySelector('[data-act="solo"]'),
    autoBtn: root.querySelector('[data-act="auto"]'),
    light: root.querySelector('.status-light'),
    statusText: root.querySelector('.status-text'),
    stillRec: root.querySelector('.still-rec-badge'),
    name: root.querySelector('.deck-name'),
    controls: root.querySelector('.controls'),
    dbtns: [...root.querySelectorAll('.dbtn')],
    shuttleVal: root.querySelector('[data-shuttle-val]'),
    shuttleTrack: root.querySelector('.track[data-act="shuttle"]'),
    jogVal: root.querySelector('[data-jog-val]'),
    jogTrack: root.querySelector('[data-act="jog"]'),
    speeds: [...root.querySelectorAll('.speed-grid .spd')],
  };
  wireDeckCard(card, deck);
  return card;
}

function deckControl(uid, body) {
  return postJson(`/api/decks/${encodeURIComponent(uid)}/control`, body);
}

function wireDeckCard(card, deck) {
  const key = deckKey(deck);
  card.light.addEventListener('click', () => openHealthDetail(deck.uniqueId));

  // Transport grid — D-13: live only on a solo deck; Menu is a settings
  // popup (always openable); Search/Set render disabled with loud reasons.
  for (const b of card.dbtns) {
    b.addEventListener('click', async () => {
      const act = b.dataset.act;
      if (act === 'menu') { openDeckModal(key); return; }
      if (act === 'search' || act === 'set') return; // disabled by design
      const live = cachedState?.decks.find((d) => deckKey(d) === key);
      if (!live?.solo || !live?.uniqueId) {
        toast(`D-13: ${key} is not solo — transport is status-only on fleet decks`, true);
        return;
      }
      try {
        if (act === 'rec') {
          const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
          const clipName = `solo_${String(live.name || key).replace(/[^A-Za-z0-9]+/g, '_')}_${stamp}`;
          const r = await deckControl(live.uniqueId, { action: 'record', clipName });
          toast(`${key}: recording as ${clipName}${r.result?.rolled ? '' : ' (roll unconfirmed)'}`, !r.result?.rolled);
        } else if (act === 'stop') {
          await deckControl(live.uniqueId, { action: 'stop' });
          toast(`${key}: stopped`);
        } else if (act === 'play') {
          await deckControl(live.uniqueId, { action: 'play' });
          toast(`${key}: play`);
        } else if (act === 'back' || act === 'fwd') {
          // Jog = the verified relative `jog: timecode: ±` primitive:
          // Back = −1 keyframe, Fwd = +1 frame (prototype wheel semantics).
          const fps = masterFpsForDeck(live);
          const frames = act === 'fwd' ? 1 : -KEYFRAME_FRAMES;
          const rel = formatFrames(Math.abs(frames), fps);
          await deckControl(live.uniqueId, { action: 'jog', tc: `${frames >= 0 ? '+' : '-'}${rel}` });
          toast(`${key}: jog ${frames >= 0 ? '+' : '−'}${Math.abs(frames)} fr`);
        }
      } catch (e) { toast(`${key}: ${e.message}`, true); }
      refreshSoon();
    });
  }

  card.soloBtn.addEventListener('click', async () => {
    const live = cachedState?.decks.find((d) => deckKey(d) === key);
    if (!live?.uniqueId) return;
    try {
      await postJson(`/api/decks/${encodeURIComponent(live.uniqueId)}/solo`, { solo: !live.solo });
    } catch (e) { toast(`solo: ${e.message}`, true); }
    refreshSoon();
  });
  card.autoBtn.addEventListener('click', async () => {
    const live = cachedState?.decks.find((d) => deckKey(d) === key);
    if (!live?.uniqueId) return;
    try {
      await postJson(`/api/decks/${encodeURIComponent(live.uniqueId)}/autoFleet`, { autoFleet: !live.autoFleet });
    } catch (e) { toast(`auto-fleet: ${e.message}`, true); }
    refreshSoon();
  });

  // Speed presets: solo-only (plan §4.2); applies via play-at-speed on the
  // solo deck (mid-play change is verified, E-9).
  for (const b of card.speeds) {
    b.addEventListener('click', async () => {
      const live = cachedState?.decks.find((d) => deckKey(d) === key);
      if (!live?.solo || !live?.uniqueId) {
        toast('Speed presets are solo-only (plan §4.2)', true);
        return;
      }
      try {
        await deckControl(live.uniqueId, { action: 'play', speedPct: Number(b.dataset.pct) });
        toast(`${key}: speed ${b.dataset.speed}`);
      } catch (e) { toast(e.message, true); }
      refreshSoon();
    });
  }

  // Shuttle: solo deck, live drag scrub (R-10, same tick discipline as the
  // fleet shuttle) — every move schedules a throttled per-deck seek (one in
  // flight, latest position wins); release fires the final frame-exact seek
  // at the pointer via the verified per-deck seek primitive.
  let pct = 0;
  let deckShuttleTimer = null;
  let deckShuttlePending = null;
  let deckShuttleInFlight = 0;
  const setShuttle = (clientX) => {
    const r = card.shuttleTrack.getBoundingClientRect();
    pct = Math.max(0, Math.min(100, ((clientX - r.left) / r.width) * 100));
    card.shuttleTrack.querySelector('.fillbar').style.width = pct + '%';
    card.shuttleTrack.querySelector('.handle').style.left = pct + '%';
    card.shuttleVal.textContent = Math.round(pct) + '%';
  };
  const deckShuttleSeek = async (p) => {
    const live = cachedState?.decks.find((d) => deckKey(d) === key);
    const t = currentTake();
    const fps = live ? masterFpsForDeck(live) : null;
    if (!live?.uniqueId || !t?.startTc || !t.durationFrames || !fps) return false;
    const frames = shuttlePctToFrames(p, t.durationFrames);
    const startFrames = tcToFrames(t.startTc, fps);
    if (startFrames === null || frames === null) return false;
    const tc = formatFrames(startFrames + frames, fps);
    deckShuttleInFlight += 1;
    try {
      const r = await deckControl(live.uniqueId, { action: 'seek', tc });
      if (!r.ok) toast(`${key}: shuttle landing off by ${r.delta} frames`, true);
    } catch (err) { toast(`${key}: ${err.message}`, true); }
    finally { deckShuttleInFlight -= 1; refreshSoon(); }
    return true;
  };
  card.shuttleTrack.addEventListener('pointerdown', (e) => {
    if (card.controls.classList.contains('disabled')) return;
    setShuttle(e.clientX);
    const move = (ev) => {
      setShuttle(ev.clientX);
      deckShuttlePending = pct;
      if (deckShuttleTimer || deckShuttleInFlight > 0) return;
      deckShuttleTimer = setTimeout(() => {
        deckShuttleTimer = null;
        const p = deckShuttlePending;
        deckShuttlePending = null;
        if (p !== null) deckShuttleSeek(p);
      }, SHUTTLE_TICK_MS);
    };
    const up = async (ev) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setShuttle(ev.clientX);
      clearTimeout(deckShuttleTimer);
      deckShuttleTimer = null;
      deckShuttlePending = null;
      const live = cachedState?.decks.find((d) => deckKey(d) === key);
      const t = currentTake();
      const fps = live ? masterFpsForDeck(live) : null;
      if (!live?.uniqueId || !t?.startTc || !t.durationFrames || !fps) {
        toast('Deck shuttle needs a verified current take + fps sample', true);
        return;
      }
      await deckShuttleSeek(pct); // release: final frame-exact seek at the pointer
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  // Jog: self-centering drag + asymmetric wheel (up +1 fr, down −60 fr),
  // live frame scrub (R-10, same tick discipline as the shuttle) — while the
  // gesture is active a throttled per-deck seek fires from the deck's live TC
  // + accumulated offset (one in flight, latest offset wins); release fires
  // the final frame-exact seek at the accumulated offset.
  let off = 0;
  let commitTimer = null;
  let deckJogTimer = null;
  let deckJogPending = null;
  let deckJogInFlight = 0;
  const updJog = () => { card.jogVal.textContent = formatJogFrames(off); };
  const recenter = (d) => {
    const handle = card.jogTrack.querySelector('.handle');
    clearTimeout(handle._rc);
    handle._rc = setTimeout(() => { handle.classList.add('centering'); handle.style.left = '50%'; }, d || 0);
  };
  const deckJogSeek = async (n) => {
    const live = cachedState?.decks.find((d) => deckKey(d) === key);
    const fps = live ? masterFpsForDeck(live) : null;
    const base = live ? tcToFrames(live.timecode, fps) : null;
    if (!live?.uniqueId || base === null) return false;
    deckJogInFlight += 1;
    try {
      const rel = formatFrames(Math.abs(n), fps);
      await deckControl(live.uniqueId, { action: 'jog', tc: `${n >= 0 ? '+' : '-'}${rel}` });
    } catch (e) { toast(`${key}: ${e.message}`, true); }
    finally { deckJogInFlight -= 1; refreshSoon(); }
    return true;
  };
  const deckJogScheduleTick = () => {
    deckJogPending = off;
    if (deckJogTimer || deckJogInFlight > 0) return;
    deckJogTimer = setTimeout(() => {
      deckJogTimer = null;
      const p = deckJogPending;
      deckJogPending = null;
      if (p !== null && p !== 0) deckJogSeek(p);
    }, SHUTTLE_TICK_MS);
  };
  const commitJog = async () => {
    clearTimeout(commitTimer);
    commitTimer = null;
    clearTimeout(deckJogTimer);
    deckJogTimer = null;
    deckJogPending = null;
    if (off === 0) return;
    const n = off;
    off = 0;
    updJog();
    const live = cachedState?.decks.find((d) => deckKey(d) === key);
    const fps = live ? masterFpsForDeck(live) : null;
    const base = live ? tcToFrames(live.timecode, fps) : null;
    if (!live?.uniqueId || base === null) { toast(`${key}: jog needs a readable live TC`, true); return; }
    try {
      const rel = formatFrames(Math.abs(n), fps);
      await deckControl(live.uniqueId, { action: 'jog', tc: `${n >= 0 ? '+' : '-'}${rel}` });
    } catch (e) { toast(`${key}: ${e.message}`, true); }
    refreshSoon();
  };
  card.jogTrack.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (card.controls.classList.contains('disabled')) return;
    const forward = e.deltaY < 0;
    off += forward ? 1 : -KEYFRAME_FRAMES;
    updJog();
    const handle = card.jogTrack.querySelector('.handle');
    handle.classList.remove('centering');
    handle.style.left = (forward ? 56 : 44) + '%';
    recenter(90);
    clearTimeout(commitTimer);
    commitTimer = setTimeout(commitJog, 300);
    deckJogScheduleTick(); // live: deck moves frame-by-frame while scrolling
  }, { passive: false });
  card.jogTrack.addEventListener('pointerdown', (e) => {
    if (card.controls.classList.contains('disabled')) return;
    const handle = card.jogTrack.querySelector('.handle');
    handle.classList.remove('centering');
    clearTimeout(handle._rc);
    let lastX = e.clientX;
    const move = (ev) => {
      off += ev.clientX - lastX;
      lastX = ev.clientX;
      updJog();
      const r = card.jogTrack.getBoundingClientRect();
      handle.style.left = Math.max(3, Math.min(97, ((ev.clientX - r.left) / r.width) * 100)) + '%';
      deckJogScheduleTick(); // live: deck moves frame-by-frame while dragging
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      recenter(0);
      commitJog();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
}

// Per-deck fps: this deck's monitor sample, else the fleet master's, else
// null (callers surface the failure — never guess a rate for TC math).
function masterFpsForDeck(deck) {
  const s = cachedState;
  const entry = (s?.tc?.decks || []).find((e) => e.uniqueId === deck.uniqueId);
  return entry?.fps ?? masterFps();
}

function updateDeckCard(card, deck, s) {
  const key = deckKey(deck);
  const mode = deckModeInfo(deck, s);
  card.mode.className = `lcd-mode ${mode.cls}`;
  card.mode.textContent = mode.label;
  card.format.textContent = deck.fileFormat ?? '—';
  // R-42 / T6.2: the visible STILL RECORDING state while a deck's stop
  // failed its retries; the snapshot carries attempts and the last error.
  const stopFail = (s.stopFailure?.uniqueIds || []).includes(deck.uniqueId)
    ? ((s.stopFailure.failures || []).find((f) => f.uniqueId === deck.uniqueId) ?? null)
    : null;
  card.stillRec.style.display = stopFail ? '' : 'none';
  if (stopFail) {
    card.stillRec.title = `STILL RECORDING — stop failed ${stopFail.attempts}× (R-42) · last error: ${stopFail.lastError ?? 'unverified'}`;
  }
  // Storage column (field round 11): REST /media workingset is primary (three
  // slots, USB/NAS included); Ethernet `slot info` is the fallback. The LCD
  // label names the ACTIVE disk (SD 1 / SD 2 / USBC); a deck that answers
  // neither plane keeps every gauge gated-empty — never faked.
  const slots = storageSlots(deck);
  const active = slots.find((sl) => sl && sl.active) ?? null;
  card.sd.textContent = active ? slotLcdLabel(active, active.index) : 'SD —';
  card.sd.title = active
    ? `${slotLcdLabel(active, active.index)} · ${active.device ?? '—'} · volume ${active.volume ?? '—'}${active.clipCount != null ? ` · ${active.clipCount} clips` : ''}${active.source === 'rest' ? ' · /media/active' : ' · `slot info` fallback'}`
    : (deck.media?.source === 'rest'
      ? 'No active disk — /media/active reports no record target on this deck.'
      : SD_GATED_TITLE);
  card.sdSlots.forEach((refs, i) => {
    const slot = slots.find((sl) => sl && sl.index === i) ?? null;
    const used = sdUsedPct(slot);
    const tier = sdFillTier(used);
    refs.fill.style.height = used == null ? '0%' : `${used.toFixed(1)}%`;
    refs.fill.className = `sd-fill${tier === 'yellow' ? ' warn' : tier === 'red' ? ' crit' : ''}`;
    refs.pct.textContent = used == null ? '' : `${Math.round(used)}%`;
    refs.led.classList.toggle('on', !!slot && slot.active);
    const name = slot ? slotLcdLabel(slot, i) : `Slot ${i + 1}`;
    if (slot && used != null) {
      refs.tube.classList.remove('gated');
      refs.tube.title = `${name} (${slot.device ?? '—'}): ${used.toFixed(1)}% used · ${fmtGb(slot.remainingBytes)} free of ${fmtGb(slot.totalBytes)}${slot.volume ? ` · volume ${slot.volume}` : ''}${slot.clipCount != null ? ` · ${slot.clipCount} clips` : ''}`;
    } else {
      refs.tube.classList.add('gated');
      const restPlane = deck.media?.source === 'rest';
      refs.tube.title = !slot
        ? (restPlane
          ? `Slot ${i + 1} is empty on this deck's working set (/media/workingset reports no disk)`
          : (i === 0
            ? SD_GATED_TITLE
            : `Ethernet \`slot info\` fallback on this deck enumerates only slot 1 — no slot ${i + 1} to display`))
        : `${name}: the deck reported no usable sizes — gauge gated, never faked`;
    }
  });
  card.ip.textContent = deck.host ?? '—';
  card.ip.title = deck.host ?? '';

  const isMaster = s.tcMasterDeckId && deck.uniqueId === s.tcMasterDeckId;
  const role = tcRoleLabel({ isMaster, tcInput: deck.tcInput });
  card.role.textContent = role;
  card.role.className = `tc-role ${isMaster ? 'master' : deck.tcInput === 'external' ? 'ext' : deck.tcInput === 'internal' ? 'int' : ''}`;
  card.tc.textContent = deck.timecode ?? '--:--:--:--';

  card.root.classList.toggle('soloed', deck.solo === true);
  card.soloBtn.classList.toggle('solo-on', deck.solo === true);
  card.autoBtn.classList.toggle('on', deck.autoFleet === true);

  const h = deckHealthInfo(deck, s);
  card.light.className = `status-light ${h.tier}`;
  card.light.title = h.text;
  card.light.textContent = h.icon;
  card.statusText.textContent = h.text;
  card.name.textContent = deck.name || deck.uniqueId || key;

  // D-13: transport buttons live only when solo; shuttle/jog too (§8.3 —
  // solo decks stay live during fleet playback, R-15/R-24).
  const usable = deck.solo === true && Boolean(deck.uniqueId) && deck.connected !== false;
  for (const b of card.dbtns) {
    const act = b.dataset.act;
    if (act === 'menu') { b.classList.remove('disabled'); b.title = 'Device configuration popup'; continue; }
    if (act === 'search' || act === 'set') continue; // disabled by design (titles set at build)
    b.classList.toggle('disabled', !usable);
    if (usable) b.removeAttribute('aria-disabled');
    else b.setAttribute('aria-disabled', 'true');
    b.title = usable
      ? `Solo deck: ${act} is live (D-13)`
      : (deck.uniqueId ? 'Status-only on fleet decks (D-13) — solo to enable' : 'Waiting for unique id');
  }
  // State colors: Rec red while recording, Play green while playing,
  // Stop green while stopped (plan §4.2).
  const recBtn = card.dbtns.find((b) => b.dataset.act === 'rec');
  const playBtn = card.dbtns.find((b) => b.dataset.act === 'play');
  const stopBtn = card.dbtns.find((b) => b.dataset.act === 'stop');
  recBtn.classList.toggle('rec-active', deck.recording === true);
  playBtn.classList.toggle('play-active', mode.cls === 'play');
  stopBtn.classList.toggle('stop-active', mode.cls === 'stop');

  // Shuttle/jog: live when solo (incl. mid-playback), greyed on fleet decks.
  card.controls.classList.toggle('disabled', !usable);
  card.controls.title = usable ? '' : 'Shuttle/jog are status-only on fleet decks (§8.3) — solo to enable';

  for (const b of card.speeds) {
    b.classList.toggle('disabled', !usable);
    if (usable) b.removeAttribute('aria-disabled');
    else b.setAttribute('aria-disabled', 'true');
    b.title = usable ? `Play this solo deck at ${b.dataset.speed}` : 'Speed presets are solo-only (plan §4.2)';
  }
}

// ---- Health detail (Kevin 2026-12-09: click a status box for the why) ----

function healthTierOf(deck, entry) {
  const health = deck.connected === false ? 'offline' : entry?.health ?? 'unknown';
  const tier = health === 'ok' ? 'ok' : health === 'offline' ? 'err' : 'warn';
  return { health, tier };
}

// READY parks every participating deck positioned+stopped: the position TC
// is frozen BY DESIGN (findings §14 / §17 addendum 2), so grading that
// freeze as a fault lit a healthy ready fleet yellow→red (Kevin, field
// round 4). In READY the held readout IS the ready signal; frozen stays a
// fault in every other mode.
function effectiveHealth(deck, entry, mode) {
  const base = healthTierOf(deck, entry);
  if (base.health === 'frozen' && mode === 'READY') return { health: 'positioned', tier: 'ok' };
  return base;
}

function healthReason(health) {
  switch (health) {
    case 'ok': return 'TC advancing between consecutive samples; fleet lockstep within tolerance.';
    case 'frozen': return 'TC readable but NOT advancing. A positioned/stopped deck reads a frozen position TC (findings §14) — stopAll restores preview so the readout returns to the live chain TC.';
    case 'positioned': return 'Positioned for READY (load-tag seek): the held position TC is frozen by design (findings §14) — green means ready to play; the live chain TC resumes on preview/PLAY.';
    case 'unreadable': return 'REST/Ethernet TC read failed on the last sample.';
    case 'offline': return 'Deck session not connected (Ethernet socket down) — the reconnect loop owns it.';
    default: return 'First readable sample taken; advancing not yet proven (needs two samples).';
  }
}

const agoText = (ts) => (ts == null ? '—' : `${Math.max(0, Math.round((Date.now() - ts) / 1000))} s ago`);

function openHealthDetail(focusUniqueId) {
  const s = cachedState;
  if (!s) { toast('No daemon state yet', true); return; }
  const tc = s.tc ?? { decks: [] };
  const decks = s.decks || [];
  const entryOf = (uid) => (tc.decks || []).find((e) => e.uniqueId === uid);
  const rows = decks.map((deck) => {
    const entry = entryOf(deck.uniqueId);
    const { health, tier } = effectiveHealth(deck, entry, s.fleetMode);
    const row = document.createElement('div');
    row.className = 'hrow';
    const light = document.createElement('div');
    light.className = `status-light ${tier}`;
    light.textContent = tier === 'ok' ? '✓' : tier === 'warn' ? '⚠' : '✕';
    const main = document.createElement('div');
    main.className = 'hrow-main';
    const name = document.createElement('div');
    name.className = 'hrow-name';
    name.textContent = `${deck.name || deck.uniqueId || deckKey(deck)}${deck.uniqueId && deck.uniqueId === s.tcMasterDeckId ? ' · TC master' : ''}`;
    const why = document.createElement('div');
    why.className = 'hrow-why';
    why.textContent = `${health.toUpperCase()} — ${healthReason(health)}`;
    main.append(name, why);
    const meta = document.createElement('div');
    meta.className = 'hrow-meta';
    meta.textContent = [
      `tc ${entry?.tc ?? '--:--:--:--'}`,
      `sampled ${agoText(entry?.lastSampleAt)}`,
      `ref locked ${deck.referenceLocked ?? '—'}`,
      deck.recording ? 'RECORDING' : `status ${deck.status ?? '—'}`,
    ].join(' · ');
    row.append(light, main, meta);
    return row;
  });
  const ready = decks.filter((d) => effectiveHealth(d, entryOf(d.uniqueId), s.fleetMode).tier === 'ok').length;
  const spread = tc.lastSpreadSec;
  document.getElementById('healthTitle').textContent = focusUniqueId
    ? `Deck health — ${focusUniqueId}`
    : `Fleet health — ${ready}/${decks.length} ready`;
  document.getElementById('healthSubtitle').textContent = focusUniqueId
    ? 'Sampled by the TC monitor through the deck session (REST display), classified per deck.'
    : `lockstep spread ${spread == null ? '—' : `${(spread * 1000).toFixed(0)} ms`} vs tolerance ${(tc.toleranceSec * 1000) | 0} ms · last verified lockstep ${tc.lastLockstepAt ? agoText(tc.lastLockstepAt) : 'never'} · click a deck light for its detail`;
  const body = document.getElementById('healthBody');
  body.textContent = '';
  for (const row of rows) body.appendChild(row);
  openModal('healthBack');
}

document.getElementById('healthClose').addEventListener('click', () => closeModal('healthBack'));
els.fcHealth.addEventListener('click', () => openHealthDetail(null));

// ---- Modals (T5.5.7) ----

const openModal = (id) => document.getElementById(id).classList.add('show');
const closeModal = (id) => document.getElementById(id).classList.remove('show');
for (const m of document.querySelectorAll('.modal-back')) {
  m.addEventListener('click', (e) => { if (e.target === m) m.classList.remove('show'); });
}

// MENU — fleet settings (event/recording/FMS) → PUT /api/settings.
function openMenuModal() {
  const st = settings ?? {};
  document.getElementById('fEvent').value = st.eventName ?? '';
  const dur = st.autoStopDurationSec;
  document.getElementById('fDuration').value = dur ? fmtSec(dur) : '';
  document.getElementById('fMatch').value = String(st.matchNumber ?? cachedState?.match?.match ?? 1);
  document.getElementById('fFmsHost').value = st.fms?.host ?? '';
  const keyEl = document.getElementById('fFmsKey');
  keyEl.value = '';
  keyEl.placeholder = st.fms?.key ? '(stored — leave blank to keep)' : '(none set)';
  document.getElementById('fFailover').value = st.fms?.failover ?? 'manual';
  document.getElementById('fPostRoll').value = String(st.fms?.postRollSec ?? 0);
  openModal('menuBack');
}

function parseDuration(text) {
  const s = String(text ?? '').trim();
  if (!s) return null; // blank = manual stop
  const m = /^(\d{1,3}):([0-5]?\d)$/.exec(s);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  if (/^\d{1,4}$/.test(s)) return Number(s);
  throw new Error(`auto-stop duration must be MM:SS or seconds (got "${s}")`);
}

document.getElementById('menuCancel').addEventListener('click', () => closeModal('menuBack'));
document.getElementById('menuSave').addEventListener('click', async () => {
  try {
    let durationSec;
    try { durationSec = parseDuration(document.getElementById('fDuration').value); }
    catch (e) { toast(e.message, true); return; }
    const matchNumber = parseInt(document.getElementById('fMatch').value, 10);
    if (!Number.isInteger(matchNumber) || matchNumber < 1) { toast('Match number must be a positive integer', true); return; }
    const postRoll = parseInt(document.getElementById('fPostRoll').value, 10);
    if (!Number.isInteger(postRoll) || postRoll < 0) { toast('FMS post-roll must be 0 or more seconds', true); return; }
    const patch = {
      eventName: document.getElementById('fEvent').value.trim() || null,
      autoStopDurationSec: durationSec,
      matchNumber,
      fms: {
        host: document.getElementById('fFmsHost').value.trim(),
        failover: document.getElementById('fFailover').value,
        postRollSec: postRoll,
      },
    };
    const key = document.getElementById('fFmsKey').value;
    if (key) patch.fms.key = key; // only sent when the operator typed a new one
    const r = await putJson('/api/settings', patch);
    toast('Settings saved' + (r.restartRequired?.length ? ` — restart required for: ${r.restartRequired.join(', ')}` : ''));
    closeModal('menuBack');
  } catch (e) { toast(e.message, true); }
  refreshSoon();
});

// SET — match/prefix override → PUT /api/settings.
function openSetModal() {
  document.getElementById('setPrefix').value = settings?.roundPrefix ?? cachedState?.match?.round ?? 'Qualification';
  document.getElementById('setMatch').value = String(settings?.matchNumber ?? cachedState?.match?.match ?? 1);
  updateSetPreview();
  openModal('setBack');
}

function updateSetPreview() {
  const el = document.getElementById('setPreview');
  try {
    el.textContent = setFilenamePreview({
      prefix: document.getElementById('setPrefix').value,
      match: document.getElementById('setMatch').value,
    });
  } catch {
    el.textContent = 'Clip files: …';
  }
}
document.getElementById('setPrefix').addEventListener('input', updateSetPreview);
document.getElementById('setMatch').addEventListener('input', updateSetPreview);
document.getElementById('setCancel').addEventListener('click', () => closeModal('setBack'));
document.getElementById('setSave').addEventListener('click', async () => {
  try {
    const matchNumber = parseInt(document.getElementById('setMatch').value, 10);
    if (!Number.isInteger(matchNumber) || matchNumber < 1) { toast('Match number must be a positive integer', true); return; }
    const r = await putJson('/api/settings', {
      roundPrefix: document.getElementById('setPrefix').value.trim() || 'Qualification',
      matchNumber,
    });
    toast('Match context saved' + (r.restartRequired?.length ? ` — restart required for: ${r.restartRequired.join(', ')}` : ''));
    closeModal('setBack');
  } catch (e) { toast(e.message, true); }
  refreshSoon();
});

// Deck config popup — name/IP write to settings decks[] (restart-required);
// unique id / TC input / record prefix are read-only or gated (v1).
let deckModalKey = null;
function openDeckModal(key) {
  deckModalKey = key;
  const deck = (cachedState?.decks || []).find((d) => deckKey(d) === key);
  if (!deck) { toast('Deck no longer in roster', true); return; }
  document.getElementById('modalTitle').textContent = `Device Configuration — ${deck.name || key}`;
  document.getElementById('mName').value = deck.name ?? '';
  document.getElementById('mIp').value = deck.host ?? '';
  document.getElementById('mUid').value = deck.uniqueId ?? '(waiting for unique id)';
  const tcSel = document.getElementById('mTcInput');
  tcSel.innerHTML = '';
  const opt = document.createElement('option');
  opt.textContent = deck.tcInput ?? '— (unknown)';
  tcSel.appendChild(opt);
  openModal('modalBack');
}
document.getElementById('deckCancel').addEventListener('click', () => closeModal('modalBack'));
document.getElementById('deckSave').addEventListener('click', async () => {
  try {
    if (!deckModalKey || !settings) throw new Error('settings unavailable');
    const decks = Array.isArray(settings.decks) ? structuredClone(settings.decks) : [];
    const entry = decks.find((d) => (d.uniqueId && d.uniqueId === deckModalKey) || d.name === deckModalKey || `${d.host}` === deckModalKey);
    if (!entry) throw new Error(`deck not in the settings roster: ${deckModalKey}`);
    const name = document.getElementById('mName').value.trim();
    const ip = document.getElementById('mIp').value.trim();
    if (!name) throw new Error('deck name must not be empty');
    if (!ip) throw new Error('IP address must not be empty');
    entry.name = name;
    entry.host = ip;
    const r = await putJson('/api/settings', { decks });
    toast(`Device saved — restart required for: ${(r.restartRequired || []).join(', ') || 'nothing'}`, (r.restartRequired || []).length > 0);
    closeModal('modalBack');
  } catch (e) { toast(e.message, true); }
  refreshSoon();
});

// MENU / SET openers (Fleet Control grid).
document.querySelector('.fc-grid [data-act="menu"]').addEventListener('click', openMenuModal);
document.querySelector('.fc-grid [data-act="set"]').addEventListener('click', openSetModal);

// ---- WebSocket (live pushes) ----
function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.onopen = () => {
    els.ws.textContent = 'WS live';
    els.ws.className = 'badge ws-on';
  };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    // A render-loop bug must surface loudly (toast), never freeze the
    // surface silently — Kevin's 2026-12-09 field report: a dead handler
    // left every TC readout frozen while the countdown kept ticking.
    try {
      routeWsMessage(msg);
    } catch (e) {
      toast(`WS render error: ${e.message}`, true);
    }
  };
  ws.onclose = () => {
    els.ws.textContent = 'WS offline — retrying';
    els.ws.className = 'badge ws-off';
    setTimeout(connectWs, 2000);
  };
}

// Message routing, kept out of the socket closure so a handler bug throws
// into the toast guard above instead of killing the connection silently.
function routeWsMessage(msg) {
  if (msg.type === 'state') {
    cachedState = msg.state;
    lastSnapshotAt = Date.now();
    renderAll();
  } else if (msg.type === 'deck-state') {
    // Fast path: update the cached deck + its card without a full refresh.
    if (cachedState) {
      const i = (cachedState.decks || []).findIndex((d) => deckKey(d) === deckKey(msg.deck));
      if (i >= 0) cachedState.decks[i] = msg.deck;
    }
    if (cachedState) updateDeckCardFor(msg.deck);
  } else if (msg.type === 'fleet-mode') {
    if (cachedState) cachedState = { ...cachedState, fleetMode: msg.fleetMode };
    renderFleetControl();
    refreshSoon();
  } else if (msg.type === 'fleet-event') {
    handleFleetEvent(msg);
  } else if (msg.type === 'tag-error') {
    toast(`Tag error: ${msg.error}`, true);
  }
}

function updateDeckCardFor(deck) {
  const card = cardEls.get(deckKey(deck));
  if (card && cachedState) { updateDeckCard(card, deck, cachedState); return; }
  // Card miss means the deck's identity moved under the cache: a card built
  // before the deck's uniqueId arrives is keyed by deckKey's name/host
  // fallback, so the uid-bearing push cannot find it — and the cachedState
  // roster entry is stale by the same mismatch (its index lookup uses the
  // same key), so re-rendering from cache would drop the push anyway.
  // Reconcile through the full snapshot path instead. The uid-keyed steady
  // state always hits the cache above.
  if (cachedState) refreshSoon();
}

// Fleet events worth a loud toast (everything else just refreshes).
function handleFleetEvent(msg) {
  const t = msg.type;
  if (t === 'auto-stop') {
    toast(`AUTO STOP fired at ${fmtSec(msg.elapsedSec)} (budget ${fmtSec(msg.budgetSec)}) — fleet stopped`, true);
  } else if (t === 'gate-abort') {
    toast(`Pre-take gate aborted: ${msg.gate?.reason ?? 'see state'}`, true);
  } else if (t === 'still-recording') {
    toast(`STILL RECORDING: ${(msg.uniqueIds || []).join(', ')} — stop did not verify`, true);
  } else if (t === 'stop-failure-alarm') {
    toast(`STOP ALARM (R-42): STILL RECORDING after ${msg.attempts} attempts: ${(msg.uniqueIds || []).join(', ')}`, true);
  } else if (t === 'record-all' && msg.results) {
    const failed = msg.results.filter((r) => !r.rolled);
    if (failed.length) toast(`Roll unconfirmed: ${failed.map((f) => f.uniqueId).join(', ')}`, true);
  } else if (t === 'rejoin') {
    if ((msg.refused || []).length) toast(`Rejoin refused: ${msg.refused.map((r) => `${r.uniqueId} (${r.reason})`).join(', ')}`, true);
  } else if (t === 'fms-error' || t === 'fms-refused' || t === 'fms-ignored') {
    toast(`FMS: ${msg.error ?? msg.reason ?? t}`, true);
  } else if (t === 'fms-match-start' || t === 'fms-match-stop' || t === 'fms-state' || t === 'fms-post-roll-cancelled') {
    getJson('/api/fms').then((f) => { fmsState = f; renderFleetControl(); }).catch(() => {});
  }
  refreshSoon();
}

// 1 Hz countdown/elapsed tick between pushes (the daemon snapshot ages
// between events; WS pushes carry the authoritative reset).
setInterval(() => {
  if (cachedState && (cachedState.fleetMode === 'RECORDING' || cachedState.fleetMode === 'PLAYING')) {
    renderFleetControl();
  }
}, 1000);

refresh().catch((e) => {
  els.fleet.innerHTML = `<p style="color:#ffb4ae">Daemon state unavailable: ${escapeHtml(e.message)}</p>`;
});
connectWs();
