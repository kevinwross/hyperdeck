# Local Test Bench — Inventory & Status

**Surveyed:** 2026-12-06 ~21:10 PDT (read-only probe, `probes/probe.js`, against all units)
**Subnet:** 192.168.10.x (DHCP — addresses may change; identify decks by `unique id`, not IP or name)

---

## 1. Bench roster

| IP address | Role | Reachable | Model | Firmware | Protocol | Unique id | Deck name |
|---|---|---|---|---|---|---|---|
| 192.168.10.238 | recorder | yes | HyperDeck Studio HD Mini | 9.0.2 | 1.19 | `7c2e0d193a1e` | "HyperDeck 91" |
| 192.168.10.227 | recorder | yes | HyperDeck Studio HD Mini | 9.0.2 | 1.19 | `7c2e0d16836e` | "Wide Recorder" ⚠ duplicate |
| 192.168.10.151 | recorder | yes | HyperDeck Studio HD Mini | 9.0.2 | 1.19 | `7c2e0d19cc19` | "HyperDeck 92" |
| 192.168.10.153 | **TC master** (per Kevin) | yes | HyperDeck Studio HD Mini | 9.0.2 | 1.19 | `7c2e0d19cc1b` | "Wide Recorder" ⚠ duplicate |

All four units surveyed and reachable. (An earlier survey listed the 4th unit at `192.168.10.228`, which did not respond — corrected address is `192.168.10.238`.)

## 2. Per-unit detail (probed units)

### 192.168.10.238 — "HyperDeck 91" (`7c2e0d193a1e`)
- **Transport:** preview, timeline frame 1, slot sd1 (`Media`)
- **Media:** 128 GB card, ~113.4 GB free, 18 timeline clips — 18× `HyperDeck_000N.mp4`, mostly ~2:50 long, 1080p60
- **Video:** slot/timeline 1080p60 · input 1080p30 present · H.264Medium/AAC · default standard 1080i60
- **Timecode:** **input `internal`** (only unit not set to external), output `clip`, NDF · clip TC reads **12:50:23:17** · display TC ≈ wall clock · **`reference locked: false`**
- **Config notes:** record prefix `HyperDeck`, remote enabled, genlock resync false, record trigger none, reference source auto
- **Uptime:** ~32 min at probe time

### 192.168.10.227 — "Wide Recorder" (`7c2e0d16836e`)
- **Transport:** preview, timeline frame 1, slot sd1 (`UNTITLED`)
- **Media:** 128 GB card, ~113.3 GB free, 18 timeline clips
- **Video:** slot/timeline 1080p60 · input 1080p30 present · H.264Medium/AAC
- **Timecode:** input `external`, output `clip`, NDF preset 00:00:00:00 · clip TC reads **12:50:23:19** · **`reference locked: false`**
- **Config notes:** record prefix `HyperDeck`, remote enabled, **`genlock input resync: true`** (only unit with this on), record trigger none, reference source auto
- **Uptime:** ~5 min at probe time (recently powered/rebooted)

### 192.168.10.151 — "HyperDeck 92" (`7c2e0d19cc19`)
- **Transport:** preview, timeline frame 1, slot sd1 (`UNTITLED`)
- **Media:** 64 GB card, ~49.2 GB free, 18 timeline clips
- **Video:** slot/timeline 1080p60 · input 1080p30 present · H.264Medium/AAC
- **Timecode:** input `external`, output `clip`, NDF · clip TC reads **12:50:23:18** · display TC reads **21:06:25:26** (≈ wall clock — the documented display/timeline divergence case, live) · **`reference locked: false`**
- **Config notes:** record prefix `HyperDeck`, remote enabled, genlock resync false, record trigger none
- **Uptime:** ~29 min at probe time

### 192.168.10.153 — "Wide Recorder" (`7c2e0d19cc1b`) — designated TC master
- **Transport:** preview, timeline frame 1, slot sd1 (`UNTITLED`)
- **Media:** 255.9 GB card, ~235.4 GB free, 15 timeline clips (was 34 at the 1080p30-era survey — see §3.4)
- **Video:** slot/timeline 1080p60 · input 1080p30 present · H.264Medium/AAC
- **Timecode:** input `external`, output `clip`, NDF · **TC reads 00:00:00:00** · **`reference locked: false`**
- **Config notes:** record prefix `testbench` (the old test fixture), remote enabled, genlock resync false, record trigger none
- **Uptime:** ~8 min at probe time

## 3. Observations & open items (planning-relevant)

1. **Firmware jumped fleet-wide: 8.5.2 → 9.0.2, protocol 1.18 → 1.19.** Every empirical model in `docs/empirical-findings.md` (positioning, REST keyframe snapping, watchdog, chunked hang, record ack latency) was verified on 8.5.2 and **must be re-validated on 9.0.2** before the controller treats any of it as current. Uptimes of 5–29 min suggest a recent update/reboot cycle. **Re-verification status (2026-12-06): positioning re-verified on 9.0.2/1080p60 (see `docs/empirical-findings.md` §10); recording + workflow re-runs in progress.**
2. **TC master status not confirmed by the probe.** `.153` reports its own TC as `00:00:00:00` and `reference locked: false`. `.227`, `.151` and `.238` all read clip TC ≈ `12:50:23:17–19` (within 2 frames) — but note this may be **stamped content TC of the first clip on each card** (all recorded from the same source), not proof of a *live* TC feed; `.238` shows `timecode input: internal` yet reads the same values, which supports the clip-content interpretation. **Verify the physical chain and the master's front-panel TC state directly.** `reference locked: false` on all units also suggests reference (genlock) is not chained — possibly TC-only chaining, or nothing chained at all.
3. **Duplicate deck names:** `.153` and `.227` are both "Wide Recorder". The controller must key on `unique id`; recommend renaming decks on the bench for human operators.
4. **Video format is now 1080p60 everywhere** (previous tests ran 1080p30 on `.153`). `.153`'s timeline rebuilt to the 15× 1080p60 clips; the 33 `testbench_*` 1080p30 clips are off-timeline (card free space essentially unchanged, so files are likely still on disk). The keyframe/GOP model (30-frame grid) was measured at 1080p30 — **re-verified 2026-12-06 on 9.0.2: GOP = 60 frames (1 s) at 1080p60 on both `.153` and `.238`, same nearest/ties-down rules; see `docs/empirical-findings.md` §10.**
5. **TC input config is inconsistent:** `.227`, `.151`, `.153` are set to `timecode input: external`, but `.238` is `internal`. If `.153` is the master and the others are slaves, `.238` needs `external` too — or there's a different intended topology. Confirm against the physical cabling.
6. `.227` is the only unit with `genlock input resync: true` — worth understanding why (possibly leftover config from whoever racked it).
7. **Cards differ:** `.153` 255.9 GB (`UNTITLED`), `.227`/`.238` 128 GB (`UNTITLED`/`Media`), `.151` 64 GB (`UNTITLED`). `.151` at ~49 GB free is the tightest — fine for testing, watch it during long records.

## 4. Raw probe output

Full unfiltered probe logs (this survey): `session-state/files/probe-192.168.10.{227,151,153,228}.txt`
Reproduce any unit: `node probes/probe.js <ip>`

---
*This file describes the bench as surveyed. Update the roster table when DHCP leases change or the 4th unit is found; re-probe after any firmware update before trusting §2.*