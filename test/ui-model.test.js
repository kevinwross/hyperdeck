// T5.5.1: ui-model unit tests — every helper the prototype UI renders
// through, tested without a browser (the src/ui → src/shared boundary keeps
// the daemon out of this surface entirely).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sdFillTier, sdUsedPct, inUseSlot, storageSlots, slotLcdLabel,
  healthLight, tcRoleLabel, clampLabel, PRESET_LABEL_MAX, TAG_LABEL_MAX,
  clipNodeMeta, readyBannerText, shuttlePctToFrames, shuttleFramesToPct,
  jogStepFrames, formatJogFrames, setFilenamePreview, KEYFRAME_FRAMES,
} from '../src/shared/ui-model.js';

test('sdUsedPct + inUseSlot read `slot info` records (field round 9)', () => {
  const slot = { slotId: 1, status: 'mounted', blocked: false, remainingBytes: 110553858048, totalBytes: 128031129600 };
  const pct = sdUsedPct(slot);
  assert.ok(pct > 13.6 && pct < 13.7, `used pct ≈ 13.65, got ${pct}`);
  assert.equal(sdUsedPct({ remainingBytes: 100, totalBytes: 0 }), null);
  assert.equal(sdUsedPct({ remainingBytes: 300, totalBytes: 100 }), null, 'remaining > total is implausible');
  assert.equal(sdUsedPct(null), null);
  assert.equal(inUseSlot([slot]).slotId, 1);
  assert.equal(inUseSlot([{ slotId: 1, status: 'empty' }, { slotId: 2, status: 'mounted' }]).slotId, 2);
  assert.equal(inUseSlot([{ slotId: 1, status: 'mounted', blocked: true }]), null, 'blocked slots are not in use');
  assert.equal(inUseSlot([]), null);
});

test('storageSlots prefers the REST workingset (USB visible) and falls back to `slot info`', () => {
  // .151-shaped workingset (field round 11): empty slot 0 entry, sd2, usb768.
  const restDeck = {
    media: {
      source: 'rest',
      activeIndex: 2,
      workingset: [
        null,
        { activeDisk: false, clipCount: 5, deviceName: 'sd2', index: 1, remainingSpace: 128169017344, totalSpace: 128173735936, volume: 'Media' },
        { activeDisk: true, clipCount: 0, deviceName: 'usb768', index: 2, remainingSpace: 1042057658368, totalSpace: 1048575868928, volume: 'SSD' },
      ],
    },
    slots: [{ slotId: 1, device: 'sd1', status: 'mounted', blocked: false, remainingBytes: 1, totalBytes: 2 }],
  };
  const slots = storageSlots(restDeck);
  assert.equal(slots.length, 3, 'workingset length drives the gauge count');
  assert.equal(slots[0], null, 'null workingset entries stay null (empty slot)');
  assert.equal(slots[1].device, 'sd2');
  assert.equal(slots[1].active, false);
  assert.equal(slots[2].device, 'usb768');
  assert.equal(slots[2].active, true);
  assert.equal(Math.round(sdUsedPct(slots[2])), 1, 'USB sizes normalize onto the sdUsedPct fields');

  // Fallback: no REST plane → Ethernet `slot info` records, in-use = first mounted.
  const fb = storageSlots({ slots: restDeck.slots });
  assert.equal(fb.length, 1);
  assert.equal(fb[0].device, 'sd1');
  assert.equal(fb[0].active, true);
  assert.equal(fb[0].source, 'eth');

  assert.deepEqual(storageSlots({}), [], 'no telemetry at all → no gauges');
});

test('slotLcdLabel: SD 1 / SD 2, then USBC / NAS / EXT by device name', () => {
  assert.equal(slotLcdLabel({ device: 'sd1' }, 0), 'SD 1');
  assert.equal(slotLcdLabel({ device: 'sd2' }, 1), 'SD 2');
  assert.equal(slotLcdLabel({ device: 'usb768' }, 2), 'USBC');
  assert.equal(slotLcdLabel({ device: 'nas0' }, 2), 'NAS');
  assert.equal(slotLcdLabel({ device: 'mystery' }, 2), 'EXT 3');
  assert.equal(slotLcdLabel(null, 2), 'EXT 3');
});

test('SD fill tiers: green <90 · yellow ≥90 · red >95 (no telemetry → null)', () => {
  assert.equal(sdFillTier(0), 'green');
  assert.equal(sdFillTier(89.9), 'green');
  assert.equal(sdFillTier(90), 'yellow');
  assert.equal(sdFillTier(95), 'yellow', 'exactly 95% is yellow — the legend says red >95');
  assert.equal(sdFillTier(95.1), 'red');
  assert.equal(sdFillTier(100), 'red');
  assert.equal(sdFillTier(null), null);
  assert.equal(sdFillTier(-1), null);
});

test('health light: all-ready ✓ / one-short ⚠ / below ✕ / no-decks err', () => {
  assert.deepEqual(healthLight(4, 4), { tier: 'ok', icon: '✓', text: '4/4 ready' });
  assert.deepEqual(healthLight(3, 4), { tier: 'warn', icon: '⚠', text: '3/4 — check' });
  assert.deepEqual(healthLight(2, 4), { tier: 'err', icon: '✕', text: '2/4 — issues' });
  assert.deepEqual(healthLight(1, 2), { tier: 'warn', icon: '⚠', text: '1/2 — check' });
  assert.equal(healthLight(0, 0).tier, 'err');
});

test('TC-role labels: master wins; config input drives slave-ext/int; unknown never guessed', () => {
  assert.equal(tcRoleLabel({ isMaster: true, tcInput: 'internal' }), 'MASTER');
  assert.equal(tcRoleLabel({ isMaster: false, tcInput: 'external' }), 'EXT');
  assert.equal(tcRoleLabel({ isMaster: false, tcInput: 'internal' }), 'INT');
  assert.equal(tcRoleLabel({ isMaster: false, tcInput: 'External' }), 'EXT');
  assert.equal(tcRoleLabel({ isMaster: false, tcInput: null }), '?');
  assert.equal(tcRoleLabel({}), '?');
});

test('label caps: presets ≤8, tags ≤16; clamp truncates and never pads', () => {
  assert.equal(PRESET_LABEL_MAX, 8);
  assert.equal(TAG_LABEL_MAX, 16);
  assert.equal(clampLabel('good defense', PRESET_LABEL_MAX), 'good def');
  assert.equal(clampLabel('penalty', PRESET_LABEL_MAX), 'penalty');
  assert.equal(clampLabel('x'.repeat(40), TAG_LABEL_MAX), 'x'.repeat(16));
  assert.equal(clampLabel(null, TAG_LABEL_MAX), '');
});

test('clip node meta: match · start · dur · decks; unsettled verify shows —', () => {
  const take = {
    takeName: 't', matchId: '12', status: 'verified', startTc: '07:54:16:40',
    durationFrames: 738, decks: [{}, {}, {}, {}],
  };
  const meta = clipNodeMeta(take, { fps: 60 });
  assert.equal(meta.match, '12');
  assert.equal(meta.start, '07:54:16:40');
  assert.equal(meta.dur, '12.3 s');
  assert.equal(meta.decks, 4);
  assert.equal(meta.badge, 'CURRENT');
  // Unverified: no start TC, no frames → dashes, not guesses.
  const pending = clipNodeMeta({ matchId: '1', status: 'recording', decks: [{}, {}] });
  assert.equal(pending.start, '—');
  assert.equal(pending.dur, '—');
  assert.equal(pending.badge, 'RECORDING');
  assert.equal(clipNodeMeta({ status: 'degraded', decks: [] }).badge, 'DEGRADED');
  assert.equal(clipNodeMeta(null), null);
  // Frames-only duration when fps is unknown.
  assert.equal(clipNodeMeta({ durationFrames: 120, decks: [] }).dur, '120 fr');
});

test('ready banner: full prototype text only when loaded; null otherwise', () => {
  assert.equal(readyBannerText(null), null);
  assert.equal(readyBannerText({ seeked: false }), null);
  assert.equal(
    readyBannerText({ seeked: true, file: 'qual_1_2_CC1B.mp4', targetTc: '07:54:10:00' }),
    'READY TO PLAY · qual_1_2_CC1B.mp4 @ 07:54:10:00 — press PLAY on Fleet Control',
  );
  // File falls back to the take name; TC falls back to a dash.
  assert.equal(
    readyBannerText({ seeked: true, takeName: 'qual_1_2', targetTc: null }),
    'READY TO PLAY · qual_1_2 @ — — press PLAY on Fleet Control',
  );
});

test('shuttle mapping: pct ↔ frames, clamped 0–100, invalid spans → null', () => {
  assert.equal(shuttlePctToFrames(50, 1000), 500);
  assert.equal(shuttlePctToFrames(0, 1000), 0);
  assert.equal(shuttlePctToFrames(100, 1000), 1000);
  assert.equal(shuttlePctToFrames(140, 1000), 1000, 'over-range clamps');
  assert.equal(shuttlePctToFrames(-20, 1000), 0, 'under-range clamps');
  assert.equal(shuttleFramesToPct(250, 1000), 25);
  assert.equal(shuttleFramesToPct(1200, 1000), 100);
  assert.equal(shuttlePctToFrames(50, 0), null);
  assert.equal(shuttleFramesToPct(10, null), null);
  assert.equal(shuttlePctToFrames(NaN, 1000), null);
});

test('jog steps: forward +1 fr, backward −1 keyframe (60 fr); readout is signed', () => {
  assert.equal(KEYFRAME_FRAMES, 60);
  assert.equal(jogStepFrames('forward'), 1);
  assert.equal(jogStepFrames('backward'), -60);
  assert.throws(() => jogStepFrames('sideways'), /forward.*backward/);
  assert.equal(formatJogFrames(1), '+1 fr');
  assert.equal(formatJogFrames(-60), '−60 fr');
  assert.equal(formatJogFrames(0), '+0 fr');
});

test('SET filename preview: D-9 prefix grammar, loud without prefix/match', () => {
  assert.equal(setFilenamePreview({ prefix: 'Qualification', match: 12 }), 'Clip files: Qualification_12_…');
  assert.equal(setFilenamePreview({ prefix: 'Semi final', match: '3' }), 'Clip files: Semi final_3_…');
  assert.throws(() => setFilenamePreview({ match: 1 }), /requires a prefix/);
  assert.throws(() => setFilenamePreview({ prefix: 'Final' }), /requires a match/);
  assert.throws(() => setFilenamePreview({ prefix: 'Final', match: '  ' }), /requires a match/);
});