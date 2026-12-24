# HyperDeck Multi-Deck Control — Project Handoff (v2)

**Written:** 2026-12-06 (evening, America/Los_Angeles) · **Replaces:** the original handoff of the same name (preserved in git history, commit `d60f4fb`)
**Status:** research + empirical validation complete · implementation M1–M6 task list complete (**Gate M6 pending**; debugging-surface program complete 2026-12-21 — `hyperdeck-impl.md` owns milestone status) · **For:** a fresh session on a different machine
**Canonical plan:** `hyperdeck-plan.md` (v0.3) is the current plan. Phase 0 (TC chain + selectable master) is **resolved** — chain verified on the bench, master-selection settled; see the plan's §3.2 / §4.

**Update 2026-12-06 (late evening):** the test bench is now **4 units** — see `testbench.md` for the surveyed roster (3 recorders + `.153`, the designated **TC master**; chain liveness *not yet confirmed*). Fleet firmware has been updated to **9.0.2 / protocol 1.19**. **Re-verification on 9.0.2 is done for positioning, recording and the full workflow — all match the 8.5.2 model** (see `docs/empirical-findings.md` §10). Key refinement: the REST keyframe grid is **1 second of footage** (30 fr @30 fps, 60 fr @60 fps), not a fixed 30 frames. Not yet re-tested on 9.0.2: the watchdog default and the chunked-body hang (clients should still disable the watchdog and always send Content-Length). Planning decisions since this handoff: frames internally / timecode at the boundary and across decks; per-deck sync tiers (TC-chained / reference-only / standalone) with an offset-map contingency for non-TC units; capability profiles instead of firmware-version branching.

**Update 2026-12-07:** the bench **TC chain is now verified end-to-end** — 4-unit daisy chain (`.153 → .227 → .238 → .151`, TC-out→TC-in), `.153` master on `timecode input: internal`, the other three `external`; fan-out recordings start within **≤1 frame at 1080p60** (`docs/empirical-findings.md` §11, repro `probes/fanout-record.js`). Fleet unified on 1080p60 (slot/timeline/`default standard`). Two corrections to the verified model: **recordings follow the SDI *input* rate**, not the deck's configured format (§10's contrary claim flagged there), and decks can hold **frozen hours-old TC** while still acking/rolling/recording — the controller must sample TC lockstep across the fleet before coordinated records (`reference locked` is a genlock indicator only; it read false throughout, including perfect TC sync). New implementation requirement from Kevin: **selectable TC master** — see §6 Phase 0. Same day: chain failure modes verified (head disconnect → silent TC loss on all downstream recorders; automatic re-lock on reconnect) and a timezone discriminator proved slave TCs are feed-derived, not clock-derived (§11).

---

## 0. Orientation — first 15 minutes

(The project is already cloned on this machine; `git pull` if you want the latest.)

1. **Read in this order:** this file → `docs/empirical-findings.md` (the verified model — the single most valuable doc) → `bmd-hyperdeck.md` (protocol reference; at minimum §2 connection semantics, §6 commands, §11 gotos/play, §13 transport info, §32–33).
2. **Verify the test deck is reachable from this machine** (`192.168.10.153`), then run the read-only probe: `node probes/probe.js 192.168.10.153`. Requirements: Node.js (developed on v26; anything modern works — probes are dependency-free) and git.
3. If the deck is unreachable, ask the user before assuming anything — all empirical results below were measured on that LAN.

## 1. Mission (the user's requirements, unchanged)

A controller for a rack of **4–8 Blackmagic HyperDeck** recorders:

1. **Record-all:** one command starts recording on all decks.
2. **Stop-all:** one command stops them all.
3. **Seek:** one command sets each deck's playback position to a timecode.
4. **Play-at-TC:** one command starts playback at a timecode, synchronized across decks.

The real-world cadence (user's words): the production workflow is roughly **record → stop → rewind last clip → jog through footage → find a starting point → play back → stop, about every 3 minutes**. The full workflow was exercised end-to-end on the test bench on both control planes (see `docs/workflow-test-results.md`).

## 2. Current status

**Done:**
- Both official Blackmagic manuals read in full; distilled into `bmd-hyperdeck.md` (33 sections).
- The test-bench unit was probed read-only and then exercised extensively (user granted exclusive test-bench use; it will join the production rack later):
  - **Timed recordings:** 6 valid 30 s datapoints across both planes (plus 2 discarded artifacts of a harness bug, documented).
  - **Full workflow test:** 5 iterations per plane (record 30 s → rewind → timed 3x jog fwd ~24 s → jog back 3 s → jog fwd 27 frames → play 12 s → stop), zero failures after harness fixes.
  - **Positioning model:** two 101-point sweeps (frames 25000–25100 crossing a clip boundary, and 1000–1100 within one clip). The second sweep was **predicted from the model before running and matched 202/202** — the model is verified, not just observed.
- Test harnesses built (`probes/`), results documented (`docs/empirical-findings.md` = the recall layer; `docs/record-test-results.md`, `docs/workflow-test-results.md` = raw logs).
- Git repo initialized and pushed to GitHub (see §0).

**Not done:**
- **No controller code exists.** That is the next phase (§6). — **Superseded 2026-12-23:** the controller is implemented (M1–M6 task list complete; Gate M6 pending — see `hyperdeck-impl.md`).
- Phase 0 (timecode/reference architecture for the production rack) — **RESOLVED 2026-12-07/08**: TC daisy chain verified, selectable-master settled (`hyperdeck-plan.md` §3.2/§4); genlock/reference chaining still untested.
- The rest of the fleet is unprobed (models/firmware unknown).

## 3. The test-bench unit (your fixture)

| Fact | Value |
|---|---|
| Address | `192.168.10.153` (verify reachability from this machine) |
| Model / name / id | HyperDeck Studio HD Mini · "Wide Recorder" · `7c2e0d19cc1b` |
| Software / protocol | **8.5.2** / Ethernet protocol 1.18 / REST 1.0.0 |
| Media | sd1 mounted (`UNTITLED`), ~235 GB free of 255.9 GB; 32 `testbench_*.mp4` clips from our tests + 16 pre-existing clips |
| Timeline state | auto-rebuilt to 34 clips (1080p30 family), ends at frame ~29284; transport idle in preview |
| Config | timecode input **external** (nothing locked: `reference locked: false`), timecode output clip, record prefix **`testbench`**, record trigger none, reference source auto, remote **enabled**, notify channels **all off**, file format H.264Medium, NDF |
| Input | SDI, 1080p30 present — **but the bench SDI source proved intermittent** (a ~10 min outage on 2026-12-06 made the deck answer `110 no input`). Guard recordings with a signal check; if recordings suddenly fail, check the source before blaming code. |

More units will become available later; treat this one as the experimental fixture and re-probe every new unit before assuming behavior (per-firmware differences are a standing risk).

## 4. Load-bearing verified facts (full detail + evidence in `docs/empirical-findings.md`)

All sw-8.5.2-specific; re-validate on other firmware/models.

**Positioning — the two planes are fundamentally different (VERIFIED, 202 sweep points):**
- **Ethernet `goto: timeline: N` / `jog: timecode: ±TC` = frame-exact** (delta 0; verified 202/202). This is the precision tool.
- **REST `PUT /transports/0/playback {position}` = keyframe-quantized:** lands on the **nearest keyframe** of the containing clip's grid (`clip_start + GOP·k`, **GOP = 1 s of footage**: 30 frames @30 fps, 60 frames @60 fps at H.264Medium; re-verified on 9.0.2), **exact ties (±GOP/2) round down**, error ≤ ±GOP/2 mid-clip but **worse near clip tails** (−17 observed at 30 fps). No cross-clip snapping. Grid phase resets at clip boundaries. Predictable in advance (clip_start from `/timelines/0`), but **readback is the source of truth**.
- REST `timecode` always reflects the landed position. Ethernet `transport info`'s `timecode` field is **clip-relative** (= position − clip_start − 1) — use the **`timeline`** field for position on Ethernet.
- A consistent **~1-frame representational offset** exists between the planes' coordinates; readback-and-trim deltas cancel it.
- Controller pattern proven: coarse REST move → readback → Ethernet `jog: timecode` trim to exact frame. Or just use Ethernet.

**Recording:**
- **A record ack is not "rolling."** Ethernet `record`→`200 ok` and REST `POST /record`→204 precede actual roll by **0.1–5.1 s**. Poll `status: record` / `recording: true` before timing anything. Stop is accurate on both planes.
- **No SDI signal → deck refuses:** Ethernet `110 no input` + `input video format: none`.
- ~40 MB / 30 s ≈ **10.7 Mbps** (H.264Medium 1080p30). Prefix `testbench` → auto-numbered `testbench_0001.mp4`…; timeline auto-rebuilds after recording with all compatible clips, newest appended last.

**Transport control:**
- **Timed "3x" jog is not distance-accurate on either plane** (measured 2.9–3.3× in good runs; 4.7–12× bursts in bad ones; per-second deltas oscillate). Never trust timed jogs for distance — verify-and-correct or use frame-exact primitives.
- Playback runs off the timeline end when the start point is near the end (artifact of short test clips; expected with production-length clips).

**Ethernet protocol discipline:**
- Read the `500 connection info:` preamble before commands; line-oriented CR LF.
- **Connection limit** — hold one persistent socket per deck; excess clients get `120 connection failed`.
- **Watchdog:** the deck drops clients silent for ≥ `period` seconds — we observed a dropped socket **losing a `stop` command and leaving a recording running**. Send `watchdog: period: 0` on connect (verified `200 ok`) or keepalive < period. **After any reconnect, re-read state.**
- `remote` must be enabled (else `111`); extra live codes: `215 uptime`, `219 playrange info`, `110 no input`, `102 invalid value`.

**REST discipline:**
- Base path **`/control/api/v1`** (bare paths 404). Port 80 only — **443 accepts TCP but TLS never completes** (dead on this firmware; HTTPS not required on the private network).
- **Always send `Content-Length` on writes.** Node's default chunked encoding **hangs the deck's single-threaded Werkzeug server and blocks all subsequent requests** until it drains (verified).
- Writes return empty 204 bodies → **verify with GET**. Fresh connections (`Connection: close`) dodge stale-socket hangs. No request storms (single-threaded server).
- Notification websocket: `ws://…/control/api/v1/event/websocket`; client messages use `type: "request"` (NOT `"subscribe"` — the deck rejects that); schema served by the deck at `/control/HyperDeckWSControl.yaml` (copy in `docs/`).

**Timecode:** NDF `HH:MM:SS:FF` only; frames field range depends on rate (0–29 @30, 0–59 @60). `frames = (HH·3600+MM·60+SS)·fps + FF`. `display timecode` vs `timecode` can diverge in some deck modes (identical on this bench).

## 5. Harnesses (`probes/`, all dependency-free Node)

```
node probes/probe.js 192.168.10.153            # read-only: ports, FTP banner, Ethernet queries, REST sanity
node probes/probe2.js 192.168.10.153           # REST /control/api/v1 GETs + websocket handshake/subscribe
node probes/record-test.js <ethernet|rest> 30  # one timed record experiment with verification
node probes/workflow-test.js <ethernet|rest> 5 # full workflow, N iterations, JSON per iteration + SUMMARY
node probes/position-sweep-eth.js 1000 1100    # Ethernet position sweep (goto + transport info)
node probes/position-sweep.js 1000 1100        # REST position sweep (PUT + readback + timecode)
```
`probes/test-pdf-reader.mjs` is legacy (harness for a side-project DSH tool, absolute paths to the old workspace) — ignore it.

Known harness lessons baked into the scripts (keep them if you extend): quiet-period Ethernet reader (fixed sleeps lose responses), watchdog-off on connect, record-signal guard + ack checks, stop verification with retries, REST Content-Length + retries, iteration failures skip-and-continue (never abort the run), clip-diff via `/clips` snapshot before/after.

## 6. Recommended next actions (in order)

1. **On this machine:** run `probes/probe.js` against the deck and confirm the environment (Node version, reachability). Note: the old machine's sandbox had quirks (broken schannel HTTPS → git needed `http.sslBackend=openssl`; credential manager needed escalated approval to push; PowerShell child-output piping denied). Those were *that* sandbox's artifacts — this machine may differ; don't chase them unless you hit them.
2. **Phase 0 with the user — RESOLVED (2026-12-07/08):** the TC daisy-chain architecture is verified on the bench and the selectable-master requirement is settled (`hyperdeck-plan.md`); genlock/reference chaining and hardware record triggers remain untested. Original text below kept for history. Bench progress 2026-12-07: the TC daisy-chain architecture is **verified on the bench** (findings §11); genlock/reference chaining and hardware record triggers remain untested. **Implementation requirement (Kevin): the TC master must be selectable by the controller** — the designated master unit is physically wired at the head of the TC chain and configured `timecode input: internal`; every other chain participant is configured `external`. A unit that cannot participate in the TC chain falls back to its **internal TC** (flagged in its capability profile; expect drift vs. the chain — the offset-map contingency above applies). Chain behavior verified on the bench 2026-12-07 (findings §11): head disconnect zeroes all downstream slaves **silently** (they still record, with no start TC on the clips) and reconnect re-locks automatically within seconds — so the controller needs both gates: a pre-take TC-lockstep sample across the fleet and a post-take `startTimecode` verification. **Non-TC units (idea, untested — no such hardware on the bench):** recorders without TC jacks default to clip-relative TC (`00:00:00:00` at clip start); the controller can reconstruct absolute TC by anchoring the chain TC at record-start and adding clip-relative offsets, re-anchoring at each clip boundary (findings §11, implementation note).
3. **Fleet probe (read-only)** as units become available: adapt `probe.js`; capture model, firmware, config, `reference locked`, ports per deck. Never hardcode command support by firmware version — use the `commands` XML response.
4. **Phase 1 — controller skeleton** (the actual build): small daemon (Python or Node; no preference recorded — Node keeps the probes reusable). Requirements now firm from the experiments: connection pool with one persistent socket per deck; preamble handling; watchdog management; reconnect→re-read-state; record-start verification (never time from acks); input-signal guard; **Ethernet for control + precise positioning; REST/websocket for status/verification/events**; verify-after-every-write; **dry-run mode first**, exercised against the bench unit read-only.
5. **On-hardware validation with the owner present:** `goto: timecode:` + `play` semantics per firmware; measure playback start jitter across two decks; try the `playrange` pre-arm mitigation (bounds playback to a TC in-point so a late `play` still starts at the right frame).
6. **Later:** hardware remote-output looping for frame-exact record trigger (Plus/Pro models only), FTP egress (port 21) for pulling clips, `disk list`/`slot info` enumeration.

## 7. Cautions

- The bench unit is a dedicated test fixture (user's words: exclusive use until the project is done) — but still be gentle, and get explicit OK before anything unusual (format, config changes beyond the record prefix, reboot).
- Do not assume drop-frame; protocol TCs are NDF.
- Do not connect/disconnect per command (connection cap).
- Notifications are off by default; enable only what you need and consume the pushes or poll.
- Everything in §4 is firmware 8.5.2 / HD Mini specific — re-validate per unit.
- The old handoff's note about the deck being "in production use" is **superseded**: it is a test bench unit now, slated to join the production rack.

## 8. Side notes

- **Side project (not part of this repo):** `dsh-pdf-reader` — a dependency-free DSH tool bundle at `C:\Users\kevin\repos\dshtools\dsh-pdf-reader\` on the *old* machine, used to read the manuals. Not needed for HyperDeck work; if this machine lacks it, nothing here breaks (PDFs are in `docs/` and can be read with any PDF tool).
- **User/identity:** Kevin (`kevinwross`, kevinro@live.com). Communication style: direct, technical, incremental — he prefers being asked when a genuine decision point arises, and told when something contradicts expectations.
- **Git:** `origin` = `https://github.com/kevinwross/hyperdeck.git`, branch `main`. Commit history starts at `d60f4fb` (initial import). Pushes from a sandboxed agent environment may need credential-manager approval; from a normal terminal `git push` just works.

## 9. Artifact inventory

| Path | What it is |
|---|---|
| `handoff.md` | this file — orientation + status + next steps |
| `bmd-hyperdeck.md` | protocol reference distilled from both manuals (33 sections) — **required reading** |
| `docs/empirical-findings.md` | **the verified model** — positioning, recording, protocol quirks, controller rules, open questions — **read second** |
| `docs/record-test-results.md` | raw log: timed-record experiments (Ethernet vs REST) |
| `docs/workflow-test-results.md` | raw log: full workflow test + first positioning sweeps |
| `docs/HyperDeckEthernetProtocol.pdf` | official Ethernet protocol manual (25 pp., Dec 2024) |
| `docs/RESTAPIForHyperDeck.pdf` | official REST API manual (47 pp., Dec 2024) |
| `docs/HyperDeckWSControl.yaml` | websocket schema served by the deck itself (AsyncAPI 2.6.0) |
| `docs/HyperDeckRESTControl.yaml` | REST schema served by the deck itself (62 KB, full endpoint schemas) |
| `docs/RESTControlDemo.html` | BMD official single-file REST demo (Oct 2024, MIT) — prior art, see §10 |
| `testbench.md` | current 4-unit bench inventory, roles, firmware, open items |
| `probes/probe.js` | read-only port/Ethernet/REST probe |
| `probes/probe2.js` | REST + websocket probe |
| `probes/record-test.js` | timed record experiment (one plane, verified) |
| `probes/workflow-test.js` | full workflow test, N iterations per plane |
| `probes/position-sweep-eth.js` / `position-sweep.js` | position sweeps (Ethernet / REST) |
| `probes/test-pdf-reader.mjs` | legacy side-project harness — ignore |

## 10. Prior art — BMD RESTControlDemo (`docs/RESTControlDemo.html`)

Blackmagic's official single-file REST demo (dated 2024-10-21, MIT-licensed). Reviewed 2026-12-06 for controller-design ideas.

**Worth borrowing:**
1. **Device-as-profile abstraction** — device classes (`HyperDeckDevice`, `HyperDeck83Device`, `CameraDevice`, …) are objects carrying their own endpoint map + poll-route list, selected at runtime by *probing what responds* (`/system/product` check with fallback chain), never by version number. Matches our capability-profile design for the mixed fleet.
2. **Single state cache fed by both planes** — everything reads one `apiState` cache keyed by REST route; websocket `propertyValueChanged` events and polling write into the same cache; UI never fetches live. Validates our REST/websocket = status plane split. Poll only routes with no websocket equivalent (they note `/system/videoFormat` has none).
3. **Subscribe = initial snapshot** — the deck returns current `values` for every property in the subscribe response; a fresh subscription replaces an initial GET storm. Useful for reconnect logic.
4. **Reconnect → reinstate subscriptions** — subscriptions are saved on socket close and re-sent on reopen. Same discipline as our reconnect → re-read-state rule (ours also re-sends `watchdog: period: 0`).
5. **Clip-based seeking via `timelineIn`** — their seek is `PUT /transports/0/playback {position: clip.timelineIn}` using `/timelines/0` clip data (`timelineIn`, `timelineInTimecode`, `inTimecode`); confirms the fields our TC→(clip, frame) resolution layer needs.

**Where it falls short for us (keeps our architecture as-is):**
- No verification anywhere (fire-and-forget record/seek; no readback) — unacceptable for record-all / play-at-TC automation where ack ≠ rolling.
- REST-only positioning — inherits the keyframe quantization (±15 frames); no Ethernet frame-exact plane.
- Uses deprecated `PUT /transports/0/play|record|stop` for the camera class (their own comment); endpoint semantics vary by device class — another reason profiles beat version checks.
- Single-device: no fan-out, no watchdog handling, no dry-run.

**Verdict:** prior art for the profile-based device abstraction and the websocket-first state cache with subscribe-as-snapshot. It changes nothing in our verified architecture; it reinforces that Blackmagic's own demo skips the verification our experiments proved necessary.