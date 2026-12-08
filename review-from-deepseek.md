# Review — HyperDeck Fleet Controller plan (v0.2)

**Reviewer:** DeepSeek (agent) · **Date:** 2026-12-08 · **Requested by:** Kevin
**Reviewed set:** [`hyperdeck-plan.md`](hyperdeck-plan.md) (v0.2, current working copy), [`handoff.md`](handoff.md), [`testbench.md`](testbench.md), [`docs/empirical-findings.md`](docs/empirical-findings.md), [`ds-hyperdeck-plan.md`](ds-hyperdeck-plan.md), [`ds-kevin-interview.md`](ds-kevin-interview.md), [`bmd-hyperdeck.md`](bmd-hyperdeck.md), and the three files in [`prototypes/`](prototypes/).

**Verdict.** This is a strong requirements + UI baseline. The empirical discipline behind it (verified positioning model, TC-chain failure modes, gate design) is better than most production plans I see, and the UI prototype answers questions that are usually left ambiguous. But it is **not yet an executable plan**: it is a requirements doc with a UI section, and the load-bearing subsystems — record-start timing, playback coordination, state persistence, live-event resilience, and the semantics of the prototype's new controls — are either unaddressed or internally contradictory. Most of those are one-page decisions away, not redesigns.

**If you change only five things:**

1. Add a **record-start timing budget / fast-path** (P0-1). The current gate design costs ~4 s before a take and the FMS path can lose the first several seconds of a match.
2. Resolve the **gate-failure policy contradiction** — "abort on any read failure" vs partial-failure policy (b) (P0-2). Today the plan says both.
3. Promote the **"a stopped deck's output shows the seek position"** assumption to a must-prove bench experiment before any more UI is built on it (P0-3). It is the foundation of the whole scrub/preview experience and is nowhere recorded as observed.
4. Add the missing **fleet mode state machine + command-legality matrix** (P0-6). The plan currently describes controls but not which controls are legal in which mode, which is where most live-show bugs will come from.
5. Add **persistence and controller-failure handling** (P0-7): tags, takes, config, and what happens when the daemon dies mid-record. A live event is the acceptance test, and the current plan has no failure story for the controller itself.

---

## 1. What the plan gets right (keep this)

- **Empirical grounding.** Every architectural rule traces to a measured fact, with confidence labels and repro commands ([`docs/empirical-findings.md`](docs/empirical-findings.md)). The split — Ethernet for control/precision, REST/websocket for status/verification — is validated end-to-end, not assumed ([empirical-findings.md:110-114](docs/empirical-findings.md#L110-L114)).
- **Gates as first-class pipeline stages** rather than afterthoughts ([hyperdeck-plan.md:127-131](hyperdeck-plan.md#L127-L131)). The pre-take TC lockstep gate and post-take `startTimecode` check are exactly the right response to the failure modes verified in [empirical-findings.md:184-197](docs/empirical-findings.md#L184-L197).
- **Requirement IDs preserved through the interview** ([hyperdeck-plan.md:43-123](hyperdeck-plan.md#L43-L123)). This is the thing that makes the doc reviewable at all.
- **An explicit out-of-scope list** ([hyperdeck-plan.md:200-203](hyperdeck-plan.md#L200-L203)) and an explicit open-item register with a status key ([hyperdeck-plan.md:207-246](hyperdeck-plan.md#L207-L246)). Most plans hide these.
- **A UI prototype that made choices** — status-light icons, tag tree, solo gating, identify pin. A concrete interaction baseline is worth more than a wireframe debate, and the merged page is a sensible artifact (`prototypes/hyperdeck-controller.html`).
- **Solo/auto-fleet semantics** are unusually well specified for a v0.x requirements doc ([hyperdeck-plan.md:57-64](hyperdeck-plan.md#L57-L64)), and the derived conflicts (clip-set divergence, speed reset, master must not solo) were caught `(hyperdeck-plan.md:63-66)`.

---

## 2. Must resolve before the architecture plan (P0)

### P0-1. Record-start timing: the gate design and the FMS trigger are in conflict

**Problem.** The pre-take gate as specified samples every unit twice ~4 s apart ([hyperdeck-plan.md:127](hyperdeck-plan.md#L127), [empirical-findings.md:181](docs/empirical-findings.md#L181), implemented that way at [`probes/fanout-record.js:123-159`](probes/fanout-record.js#L123-L159)). On top of that, roll latency is 0.1–5.1 s ([empirical-findings.md:47](docs/empirical-findings.md#L47)), and in the unhealthy post-idle state it was 3.6 s on all four units with durations overshooting by up to 12 s ([empirical-findings.md:226-231](docs/empirical-findings.md#L226-L231)). So an FMS-driven match start can lose **~5–10 s of a 2:30 match** before media rolls — and the FMS notification is the one trigger where you cannot tell the match to wait.

**Why it matters.** This is a product-level defect, not an implementation detail: the first seconds of a match are exactly when autonomous routines happen, and those are prime replay material. It also undermines "FMS trigger is equal in importance to Start" ([hyperdeck-plan.md:73](hyperdeck-plan.md#L73)).

**Recommendation.** Separate *proving sync* from *responding to a trigger*:

- Run a **background TC health monitor** (e.g. sample every 1–2 s across the fleet, cheap REST `GET /transports/0/timecode` or an Ethernet `transport info` poll), and keep a rolling "last verified in lockstep" timestamp and per-deck health. This is also the natural source for a persistent "TC HEALTH" indicator in the UI, which the plan currently lacks.
- At trigger time, the gate becomes a **freshness check** on that evidence (last good sample < ~2 s old, all participants green) plus a single confirmation sample — target **< 500 ms** to command issuance.
- Reserve the two-sample 4 s gate for **cold start / after a fault / after idle**, and make the resulting risk explicit in the UI (e.g. "chain unverified — record anyway / wait").
- Add a **numeric budget** to the requirements: FMS notification → record command issued ≤ N ms, and record confirmed rolling ≤ M s. Then measure it on the bench. Right now no latency number exists anywhere in the plan, even though "10–15 seconds" is the core UX constraint ([hyperdeck-plan.md:15](hyperdeck-plan.md#L15)).

This is also the cheapest way to satisfy the "post-idle transient" warning ([empirical-findings.md:237](docs/empirical-findings.md#L237)) without paying 4 s every take.

### P0-2. Gate-failure policy contradicts the partial-failure policy

**Problem.** [hyperdeck-plan.md:65](hyperdeck-plan.md#L65) (R-06b) says a fan-out action proceeds with healthy decks and flags failures. [hyperdeck-plan.md:127](hyperdeck-plan.md#L127) says the pre-take gate aborts on **any** read failure, and [empirical-findings.md:240](docs/empirical-findings.md#L240) says "do not record on its behalf". Those are incompatible when 3 of 4 decks are healthy and the master (or a slave) is unreadable at match start.

**Why it matters.** You will hit this at a real event, and the operator will have to decide under time pressure with no stated rule. Both answers are defensible: recording 3/4 is better than recording nothing; recording without a verified master means the take has no trustworthy TC anchor.

**Recommendation.** Define a three-tier policy, keyed on *which* deck fails:

| Failure | Take outcome |
|---|---|
| **TC master** unreadable, frozen, or non-advancing | **Abort** the fleet take (or prompt the operator to record anyway with a "DEGRADED — no master" warning). The master is the TC and file-list anchor; without it the take is not replayable. |
| **One or more slaves** unreadable / non-advancing | **Proceed** with the healthy participants, mark the take `DEGRADED k/n` at creation (not only after the fact), and surface it loudly in the deck strip. |
| Spread > tolerance among readable units | **Abort by default**, because this is the silent-desync signature ([empirical-findings.md:226-231](docs/empirical-findings.md#L226-L231)); offer an operator override that records and marks the take degraded. |

Then say explicitly what the post-take gate can and cannot do: it can only **flag** (you cannot un-record). This must be one of the §6.2 decisions, not an implementation choice.

### P0-3. The "output shows the landed frame" assumption is unverified and load-bearing

**Problem.** The entire shuttle/preview design rests on this sentence: decks "shuttle through the video and their outputs show the landed frame" ([hyperdeck-plan.md:90](hyperdeck-plan.md#L90)), and the fleet update requirement is motivated by the switcher-fed monitors ([hyperdeck-plan.md:181](hyperdeck-plan.md#L181)). But no document records an observation of the SDI output after a seek. The bench reported transport status `preview` while idle ([bmd-hyperdeck.md:572](bmd-hyperdeck.md#L572)), and the protocol has separate `preview: enable:` ([bmd-hyperdeck.md:132](bmd-hyperdeck.md#L132)) and `play option: stop mode: {lastframe/nextframe/black}` ([bmd-hyperdeck.md:124](bmd-hyperdeck.md#L124)) mechanisms — which is direct evidence that "what the output shows while stopped" is a *mode*, not a given.

**Why it matters.** If a stopped deck in InputPreview shows the **live input**, then dragging the fleet shuttle changes TC numbers but the producer's monitors show the field, and the whole 10–15 s replay loop breaks. If instead the deck must be in Output mode to show frames, then during recording the monitors may stop showing live input — a different but equally large product consequence, and possibly a per-deck "preview vs output" control that the UI does not have.

**Recommendation.** Make this the **first** bench experiment (E-1 below) and do it before the architecture plan: seek while stopped → observe SDI output on a monitor at each `play option: stop mode` value and each `preview` mode; repeat during a jog and after a playback stop. Record the answer in `docs/empirical-findings.md` as a new §13. If the answer is "output follows seek only in Output mode", the plan needs a new UI requirement (a mode indicator/toggle per deck, and a policy for recording-time output).

### P0-4. Playback scope and cross-deck start synchronisation are undefined

**Problem.** [hyperdeck-plan.md:62](hyperdeck-plan.md#L62) (R-32) says a solo deck stops at the end of the current video "and does not advance to the next recorded video (fleet decks would)". That implies fleet playback runs **through the timeline across clip boundaries**. But the whole product is per-take replay: the current-take state ([hyperdeck-plan.md:81-82](hyperdeck-plan.md#L81-L82)) drives the scrubber range and play targets. Nothing states whether PLAY plays one take or continues into the next one. Relatedly, the plan never addresses **playback start skew**: commands fan out with per-deck latency jitter, so decks will start frames apart, which matters when the producer is cutting between angles.

**Why it matters.** Different answers produce very different implementations: `play: single clip: true` / `playrange set: in/out` per take (recommended) vs timeline playback with automatic take advancement (which then mutates "current take" mid-playback and confuses tag scoping). Playback skew is the same class of defect as record skew, and the plan measures neither.

**Recommendation.**

- State the rule: **one take per PLAY** (seek to the take's in-point, `play` with `single clip: true`, or set a `playrange` bounded to the take and clear it after). Fleet playback never crosses into the next recording. If you keep timeline playback instead, define what "current take" means while it crosses a boundary.
- Add an experiment: measure **play start skew across 4 decks** (5 trials), and try the `playrange` pre-arm mitigation already suggested in [`handoff.md:115`](handoff.md#L115). Set an acceptance number (e.g. ≤ 2 frames spread) before the UI treats it as "near-simultaneous".
- Define end-of-playback detection precisely, including the `preview` vs `stopped` ambiguity ([bmd-hyperdeck.md:295](bmd-hyperdeck.md#L295)) and playrange-end vs timeline-end. R-32 depends entirely on this.

### P0-5. The TC master is overloaded, and its selection implies physics the software cannot do

**Problem.** Three roles are fused into "TC master": (a) the chain head configured `timecode input: internal`, (b) the source of truth for the recordings list ([hyperdeck-plan.md:170](hyperdeck-plan.md#L170)), and (c) the tagging clock ([hyperdeck-plan.md:110](hyperdeck-plan.md#L110)). Yet "TC master selection lives in settings" ([hyperdeck-plan.md:58](hyperdeck-plan.md#L58)) is not a software setting: the designated unit must be **physically rewired** to the head of the daisy chain, and the controller can at most write `timecode input` on each deck. Nothing in the plan says so, and nothing validates topology (the lockstep gate proves sync, not who is upstream).

**Why it matters.** Two distinct failure modes:

- **Master change / reset.** If the master's generator is reset, rebooted, or the master is swapped mid-event (which the settings page invites), the absolute TC timeline that every tag references **jumps**. All existing tags silently point at the wrong footage. This is a data-integrity bug, not a UI bug.
- **Master failure.** If the master is offline, full, or missing the take, the recordings list is empty/wrong — because it is defined as "the master's clip list".

**Recommendation.**

- Store tags **take-anchored**: `{takeId, offsetFramesFromTakeStartTc}` plus the absolute TC as a derived/cached value. That makes tags survive master resets, master swaps, and 24 h TC wrap. This is a small change now and very expensive later.
- Split the roles in the model: `tcMasterDeckId` (chain head), `fileListReferenceDeckId` (defaults to master, can differ), and derive the recordings list from **controller take records**, reconciled against deck clip lists — not from whatever happens to be on one deck. This also fixes the "master's card has pre-existing clips" problem (the plan says extra files on *other* decks are ignored, but says nothing about extra files on the master: [hyperdeck-plan.md:170](hyperdeck-plan.md#L170)).
- Add a **TC continuity guard**: alarm if the master's TC goes backwards/jumps or stops advancing mid-session, and refuse/confirm a master change while tags exist for the event.
- Add a **chain commissioning flow** (settings wizard): pick master → instruct cabling → write `timecode input` on all participants → run the lockstep test → show per-deck pass/fail. Otherwise the settings page is a footgun that requires the operator to know the wiring.
- Decide **non-chainable decks** explicitly. [hyperdeck-plan.md:58](hyperdeck-plan.md#L58) waves them through a capability profile, but the offset-map contingency in [empirical-findings.md:218](docs/empirical-findings.md#L218) (re-anchor per clip, detect boundaries) is a real feature with real risk. For v1 I would **exclude** non-chainable decks with a loud warning, and defer the offset map.

### P0-6. No fleet mode state machine or command-legality matrix

**Problem.** The plan describes controls, not states. Fragments exist — "tag loading disabled during recording" ([hyperdeck-plan.md:174](hyperdeck-plan.md#L174)), "shuttle + jog gray out during playback" ([hyperdeck-plan.md:183](hyperdeck-plan.md#L183)), "fleet stop overrides solo" ([hyperdeck-plan.md:61](hyperdeck-plan.md#L61)) — but there is no consolidated list of modes and legal commands. Meanwhile the prototype makes **every deck transport button clickable** — Play, Stop, Rec, Menu, Set, Search (`prototypes/hyperdeck-controller.html:807-815`, handlers at `prototypes/hyperdeck-controller.html:868-877`) — including Rec/Play on a **non-soloed** deck, which would break fleet unison. §4.2 says "which elements are controls vs status displays: largely resolved" ([hyperdeck-plan.md:51](hyperdeck-plan.md#L51)) but then never states the resolution.

**Why it matters.** Almost every live-show bug is an illegal action in a valid-looking state: seeking a deck while it records, playing while a take is being verified, soloing mid-record, rejoining while the deck is still recording, changing TC input during a take. The UI needs a rulebook, not just a layout.

**Recommendation.** Add two small tables to the plan and make them implementation requirements:

1. **Fleet modes:** `IDLE / RECORDING / FINALIZING / READY / PLAYING / FAULT`, with allowed transitions and the fleet-level controls valid in each (RET, STOP, PLAY, AUTO STOP, +10s, FMS, MENU, SET, shuttle, jog, tag press, tag click, tag label edit, settings write).
2. **Per-deck controls:** for each of Play/Stop/Rec/Search/Back/Fwd/Menu/Set/identify/shuttle/jog/speed, define *control vs status* and the gating rule (my suggestion: per-deck transport controls act **only** on a soloed deck; on a fleet deck they are status readouts. Rec on a non-solo deck is the one I would make impossible, not merely disabled-with-a-warning).

Then add a **rejoin-vs-state table**: what happens when auto-fleet wants to rejoin a deck that is still recording, is mid-jog, is in a failed state, or is playing a different take. [hyperdeck-plan.md:63](hyperdeck-plan.md#L63) (R-34) says "re-run the gate, reset speed, re-read state" but not "refuse if recording".

### P0-7. No persistence, no controller-failure story

**Problem.** Nothing in `hyperdeck-plan.md` says where tags, takes, config profiles, match numbers, or the event record live, or what happens when the controller process dies. The only persistence mention is R-35 (solo state is *not* persisted) and "settings save/load" (R-03). The separate [ds-hyperdeck-plan.md:222-230](ds-hyperdeck-plan.md#L222-L230) has a data-model sketch and recommends daemon-side tag persistence — but the v0.2 plan explicitly declares that document out of scope ([hyperdeck-plan.md:5](hyperdeck-plan.md#L5)), so that content would be lost. Meanwhile the **prototype already says** settings are "saved to the controller profile" (`prototypes/hyperdeck-controller.html:337`) and the FMS key is "stored locally — see security note in the plan" (`prototypes/hyperdeck-controller.html:370`) — and there is **no security note in the plan**. That is a dangling cross-reference today.

**Why it matters.** A browser refresh, a daemon restart, or an OS update mid-event must not lose the event's tags or leave four decks recording into full cards. This is the difference between a demo and a tool you can run for a weekend.

**Recommendation.** Add a "Persistence & recovery" requirement group:

- **Durable event store** (append-only JSON/JSONL or SQLite) for takes, tags, match numbers, settings; written on every mutation; reloaded at startup; event-scoped file per event.
- **Crash recovery:** on startup, discover decks already recording, **adopt** the in-progress recording as a take (bind its clip name, start TC from the clip readback), and never silently start a second take. This is the single most important recovery case.
- **Stop-failure escalation:** repeated stop attempts → audible/visual alarm → per-deck "STILL RECORDING" state. The findings already record a lost `stop` leaving a recording running ([empirical-findings.md:67](docs/empirical-findings.md#L67)).
- **Backup/export** of the event store (one button / one command) so a hotel-laptop failure doesn't lose the tag history.
- **Retention guard:** refuse or warn at record start when an SD card is below a threshold, and show *remaining record time* rather than only a percent-full bar (see P1-6).
- **Single-writer daemon**: the daemon is the only thing that talks to decks; multiple browser tabs/clients are read/submit clients. Say so.

### P0-8. Filename composition is an open item with hidden prerequisites

**Problem.** [hyperdeck-plan.md:227](hyperdeck-plan.md#L227) asks whether "prefix + match + take" is byte-identical and "does the deck record-prefix layer on top?". Two things make this urgent and larger than it looks:

- **Live tag binding.** [hyperdeck-plan.md:171](hyperdeck-plan.md#L171) says pressing a tag captures "the current filename". During recording that name must be **known**; with auto-numbering it is not (the file isn't in `/clips` until finalization, and numbering depends on each card's existing clip count). So explicit naming via `record: name:` / REST `clipName` is not a nicety — it is required for the central interaction.
- **`append timestamp`** appends `_YYMMDDHHMM` to the filename ([bmd-hyperdeck.md:406](bmd-hyperdeck.md#L406)). If it is enabled on any deck, filenames diverge (and deck clocks are not synchronized — there is no NTP path in either API, [empirical-findings.md:212](docs/empirical-findings.md#L212)). Same class of risk: a deck that has leftover clips and relies on auto-numbering produces a different name.

**Recommendation.** Decide the naming spec in the plan, not in code:

- Explicit name per take, issued identically to every deck (`record: name: ...` / `clipName`); never rely on auto-numbering for fleet takes.
- Fleet conformance: `record prefix` irrelevant/cleared, `append timestamp` **off** on every deck (part of the conformance audit, P1-4).
- Full name grammar with a uniqueness guarantee: `{event?}_{round}_{match}_{take}` — current prototype implies `Qualification_12_Take1` (`prototypes/hyperdeck-controller.html:401`). Note that without an event/day token, day 2's "Qualification_12" collides with day 1's on the same cards. Recommend an event/day token, or per-event folders if you ever add egress.
- Sanitization rules (exFAT/HFS+-safe, [bmd-hyperdeck.md:406](bmd-hyperdeck.md#L406)), length cap, invalid-character set, and collision behavior.
- Bench experiment: what the deck does when the name already exists (overwrite / append suffix / error) — this decides whether Take numbers must be managed centrally.

---

## 3. Design gaps that will bite during implementation (P1)

### 3.1 Record pipeline and sync

- **Post-take verification must be asynchronous.** File finalization can take seconds and the deck's HTTP server is single-threaded; the findings already record a timeout while finalizing a 24 MB file ([empirical-findings.md:162](docs/empirical-findings.md#L162)). The plan's post-take gate ([hyperdeck-plan.md:128](hyperdeck-plan.md#L128)) must not block the stop response or the UI; verify in the background and update the take to `verified/degraded` when it lands. Say this explicitly or someone will write it synchronously.
- **Durations differ a lot in the unhealthy state** — 15.0 s to 27.2 s for a 15 s command ([empirical-findings.md:228](docs/empirical-findings.md#L228)). R-08's "near-identical sizes" ([hyperdeck-plan.md:80](hyperdeck-plan.md#L80)) is therefore a *healthy-state* observation, not a requirement. Post-take checks should compare `startTimecode` and `frameCount` with explicit tolerances, and treat size as a weak signal only. Also: per-deck clip length differences mean a shared scrubber range is not valid on every deck — normalization must clamp per deck and the deck card must show "position outside this deck's clip" rather than lying.
- **No "already recording" policy.** [ds-hyperdeck-plan.md:204](ds-hyperdeck-plan.md#L204) says "transport guard: nothing already recording (or reconcile per policy)" — the policy is still unnamed. Define it: exclude + flag, or stop-then-start (destructive, needs confirm). This happens in practice after a failed stop.
- **Roll confirmation for 4–8 decks at once** needs a definition of "rolled" (status `record`/`recording: true`) and a timeout with per-deck failure classification. Add numbers.
- **Mid-take failures:** card full, card removed, deck reboot, input loss, deck rebooted by a config change ([bmd-hyperdeck.md:345](bmd-hyperdeck.md#L345) notes `file format` changes can reboot the deck and close the connection). The plan has no "recording interrupted" state. This is worth a short failure table.

### 3.2 Playback, replay and the 10–15 s loop

- **Pre-roll boundary behaviour is undefined.** −3 s on a tag near the start of a clip lands in the previous take ([hyperdeck-plan.md:101](hyperdeck-plan.md#L101)). Decide: clamp to clip start (recommended), or fall through into the previous clip (probably not). Same for the last tag near the clip end and for `preRoll` > clip length.
- **Tag click semantics are ambiguous.** R-26 says clicking a tag "jumps the fleet to the tag location and stops" ([hyperdeck-plan.md:81](hyperdeck-plan.md#L81)); R-21 says selecting a tag auto-applies the −3 s offset ([hyperdeck-plan.md:101](hyperdeck-plan.md#L101)); the prototype loads the tag but performs no seek (`prototypes/hyperdeck-controller.html:489-496`). Decide: does the click **seek now** (to `tag − preRoll`), or only mark it ready and seek at PLAY? I recommend seek-now — it uses the producer's decision window productively and makes "ready to play" literal.
- **Playback skew and pre-arm** — see P0-4.
- **End-of-playback → state update → "solo stops at clip end"** (R-32) is a three-way interaction (deck state, solo flag, playrange) that deserves a sequence, not a sentence.
- **The "different angle" workflow needs a script.** Solo → does the soloed deck keep playing to the end (per R-32)? → operator must stop it → scrub → play. Meanwhile auto-fleet is **on by default** ([hyperdeck-plan.md:64](hyperdeck-plan.md#L64)), so the *next* play-at-TC will rejoin that deck and reset its speed ([hyperdeck-plan.md:63](hyperdeck-plan.md#L63)) — exactly when the producer wanted the queued angle. **This default interacts badly with the feature it was designed for.** At minimum, ask Kevin whether solo should also switch auto-fleet off (or whether the different-angle flow uses a different "hold" mode).

### 3.3 Tags, takes and data

- **No delete/undo for tags.** Six instant buttons and no confirmation is right, but mis-presses are certain. Add delete + a short undo window, and de-duplicate identical tag+label within a few frames. Also define what happens to tags if the take is later marked degraded/aborted.
- **Tag source of truth during live recording.** Define exactly which master field is "the master's position" — `display timecode`, `timecode.timeline`, or the clip timecode. The two views can diverge ([empirical-findings.md:80-81](docs/empirical-findings.md#L80-L81)), and Ethernet's `timecode` is clip-relative ([empirical-findings.md:24](docs/empirical-findings.md#L24)). Add this to the tag spec and verify it while recording.
- **Tag scope and the match model.** FMS drives match identity; the manual SET overrides it. Define precedence (FMS wins when armed?), idempotency on duplicate FMS start/stop, and what happens on an out-of-sequence event (stop without start, start while recording, two starts).
- **No export.** R-20 motivates post-hoc labels for "post-game recap / halftime-show playlist generation" ([hyperdeck-plan.md:111](hyperdeck-plan.md#L111)) but no export requirement exists. Add a one-click/one-endpoint export (CSV/JSON, maybe a simple EDL/m3u-style play list with deck + file + TC + label) — cheap, and it is the actual output of the feature.
- **Empty and first-run states** are unspecified: no decks configured, no takes yet, no input signal, FMS unreachable, settings tab open with unsaved edits, second client connected. Add a UI states requirement.

### 3.4 UI state and control semantics

- **Status model is undefined.** "Status light ✓/⚠/✕" and "fleet health by decks-ready" ([hyperdeck-plan.md:153](hyperdeck-plan.md#L153), [hyperdeck-plan.md:163](hyperdeck-plan.md#L163)) have no definition. Define a per-deck status **precedence list** (offline → no signal → format mismatch → disk low → TC unhealthy → still recording → degraded → attention) and a precise `decks-ready` predicate (online + remote enabled + input present + format == fleet format + not solo + disk OK + TC healthy). Without this, the lights will be guessed at in code.
- **"Record prefix / name / IP" in the deck popup are not all writable.** `name` has no documented write path in either API, and IP is network config, not a deck command ([bmd-hyperdeck.md:106-187](bmd-hyperdeck.md#L106-L187), [bmd-hyperdeck.md:411-431](bmd-hyperdeck.md#L411-L431)). Only `timecode input` and `record prefix` are settable. Mark name/IP read-only (or make them controller-side labels) before this becomes a broken control.
- **Deck-menu writes during a take are dangerous.** Changing `timecode input` on a slave mid-take can break the chain silently, and findings suggest config writes may restart the TC engine ([empirical-findings.md:186](docs/empirical-findings.md#L186)). Gate deck-config writes behind mode checks and confirmations.
- **Two settings surfaces overlap.** The fleet MENU modal (event/FMS/auto-stop) and the R-02 settings tab (parameters/save-load) will duplicate concepts; the tag-label setup page is a third ([hyperdeck-plan.md:230](hyperdeck-plan.md#L230)). Publish an information architecture: which parameter lives in which surface, and which of them is the authoritative editor.
- **Two-tab / multi-client concurrency** is unaddressed. Settings saved in tab B while tab A records; producer and operator both clicking. Define last-write-wins by daemon state + a visible "settings changed" banner, or a single-writer model.
- **Accessibility and input devices.** Fine for a dark control room, but transport states are colour-only (Rec red / Play+Stop green), the deck buttons are `div`s (not focusable buttons, so no keyboard/tab operation), and mouse-wheel jog is assumed (the prototype reads raw `wheel` events — trackpads and different OS wheel deltas will behave differently; accumulate and normalise `deltaY`). If the rack has a touchscreen, drag/wheel semantics need a touch story.
- **`−1 keyframe` on wheel-down is premature.** §4.5 states the asymmetric jog as settled ([hyperdeck-plan.md:182](hyperdeck-plan.md#L182)) while the reverse-jog exactness experiment is still open ([hyperdeck-plan.md:220](hyperdeck-plan.md#L220)). If reverse jog turns out frame-exact, the natural symmetric behaviour is better and the UI baseline changes. Mark this as contingent, and add a fallback UI (e.g. a shift-modifier or step-size selector) so the ergonomics don't depend on one unverified fact.

### 3.5 Fleet configuration, topology and conformance

- **No config-conformance audit.** The fleet must share format, TC input roles, TC output, timecode preference, record trigger, append-timestamp off, remote enabled, notify state. The bench itself is already inconsistent (`.227` has `genlock input resync: true`, and different timezones/prefixes; [`testbench.md:19`](testbench.md#L19)). Add a **session preflight** that reads `configuration` from every deck, compares to the profile, and shows pass/fail with an optional "apply" (never automatic). This would have caught the very bench anomalies the findings document.
- **Guardrails.** The controller holds APIs that can format disks, clear timelines, and reboot decks. Add an explicit "never do" list to the plan: no `format`, no `clips remove/clear`, no `file format` change (reboot), no `reboot`, no `reference source` change, no deck name/IP writes — plus dry-run mode gating every write (carried from [handoff.md:114](handoff.md#L114)).
- **Supported fleet envelope.** §1 says 4–8 decks ([hyperdeck-plan.md:12](hyperdeck-plan.md#L12)), §4.1 says 4–12 ([hyperdeck-plan.md:142](hyperdeck-plan.md#L142)), the bench is 4 identical HD Minis. State the supported envelope (model, firmware, format) and the admission policy for a heterogeneous deck. "Capability profiles" is the right mechanism but it is not a v1 feature; say so.
- **Discovery/enrollment is missing.** DHCP means addresses drift ([testbench.md:4](testbench.md#L4)), and the roster must key on `unique id` ([hyperdeck-plan.md:123](hyperdeck-plan.md#L123)). There is no requirement for first-run discovery/scan, DHCP reservations, or an "address changed" repair flow. Add one: scan a subnet on 9993, read `device info`, match by unique id, flag unknown/absent decks.

### 3.6 Operations, resilience and security

- **The plan assumes a controller host but never specifies it.** Which machine, which OS, which Node version, network interfaces (deck LAN vs FMS LAN), static addressing, auto-start on boot, kiosk browser, UPS, and what the operator does if the host dies. The user said "both at the rack and remotely" ([kevin-interview.md:12](kevin-interview.md#L12)), so the remote path (Wi-Fi, latency, browser sleep) needs a stated expectation too.
- **Security/auth is absent.** [ds-hyperdeck-plan.md:193](ds-hyperdeck-plan.md#L193) has "private LAN, plain HTTP, no internet exposure assumed" — but the v0.2 plan supersedes that document without carrying the statement forward. Meanwhile the UI stores an FMS API key (`prototypes/hyperdeck-controller.html:370`) and the daemon will accept unauthenticated commands from anything on the LAN. At minimum: trust-boundary statement, bind address, optional shared-secret/PIN, safe handling of the FMS credential (not in a world-readable JSON, not logged), and "no destructive action from a remote client without confirm".
- **Audit log / observability.** Add a requirement for an event log (action, actor/client, time, duration, result, gate details) exportable after the event. This is how you debug "why did deck 3's take start 2 s late" without re-running it.
- **Rehearsal / test mode.** Dry-run is mentioned only in the next-steps list ([hyperdeck-plan.md:254](hyperdeck-plan.md#L254)). Make it a requirement (R) with two modes: `simulate` (no deck writes, mock fleet for UI training/demo) and `armed` (real). Plus a **fake HyperDeck server** for development/testing without the bench — that is also the only way to test 8–12 decks and failure injection.
- **No definition of done / event-readiness checklist.** Add: N clean takes, M tag→replay cycles, failure drills (pull a cable, freeze TC, kill the daemon, fill a card), and a dress rehearsal with the producer.

### 3.7 Capacity and media

- **No disk/capacity plan.** Event days are long; 4–8 decks at H.264Medium 1080p60 ([empirical-findings.md:53](docs/empirical-findings.md#L53) gives 10.7 Mbps at p30; p60 will be higher) fill cards faster than people expect, `.151`'s 64 GB card is already the tightest ([testbench.md:63](testbench.md#L63)), and FTP/NAS egress is explicitly out of scope ([hyperdeck-plan.md:202](hyperdeck-plan.md#L202)). The UI's percent-full bars ([hyperdeck-plan.md:148](hyperdeck-plan.md#L148)) are a display, not a policy. Add: expected bitrate/hours per card, `remainingRecordTime`-based alerts with three levels, a **record-start guard** (warn/confirm below threshold), and a stated operational answer for emptying or swapping cards between sessions. This is a real risk of the "no egress in v1" decision rather than a nit.
- **`append timestamp` / record prefix conformance** already covered in P0-8.

---

## 4. Requirements coverage and traceability

**Coverage check against the interview index ([kevin-interview.md:144-184](kevin-interview.md#L144-L184)).** All 39 IDs are represented except:

| ID | Status in v0.2 |
|---|---|
| R-30 (derived: solo interacts with gates/targets/deck views) | mentioned in passing ([hyperdeck-plan.md:59-66](hyperdeck-plan.md#L59-L66)) but not stated as a requirement |
| R-33 (rejoin at next synchronizing action) | folded into R-34, not cited |
| R-37 (six fixed buttons, editable labels) | implied by R-19; not cited |
| R-16 (switcher/compositing context) | cited only parenthetically; no requirement row |

Recommendation: add a **traceability table** — `R-ID → plan section → prototype element → acceptance test`. It costs an hour and it is the only way to prove the implementation covers the interview.

**Provenance is doing too much work in §6.3.** [hyperdeck-plan.md:236-246](hyperdeck-plan.md#L236-L246) lists as "confirmed during prototyping" a set of behaviours that were largely **invented by the agent in the prototype**, not stated by Kevin: AUTO STOP timers with +10 s extension, FMS post-roll, the FMS/auto-stop relationship, the SET modal, DEGRADED badges, "tag click loads but doesn't auto-play", the identify pin, the SD fill thresholds. They may well be right, but "confirmed during prototyping" reads as "Kevin approved", and the only party who can confirm a behaviour is Kevin. Add a **source column** to that list: `interview` / `prototype proposal (needs sign-off)` / `derived`. Then have Kevin sign off on the prototype-originated behaviours explicitly — especially AUTO STOP, because `prototypes/hyperdeck-controller.html:370` already asserts "FMS controls recording start **and** stop; auto-stop duration is the manual/fallback default", which quietly resolves the §6.2 open item "FMS auto-stop duration" ([hyperdeck-plan.md:228](hyperdeck-plan.md#L228)) without a decision being recorded.

**Scope cuts need sign-off.** R-09's per-deck clip list ([hyperdeck-plan.md:83](hyperdeck-plan.md#L83)) is a stated requirement; deferring it is a scope cut. Today it appears only as "DEFERRED" inside §6.2 ([hyperdeck-plan.md:233](hyperdeck-plan.md#L233)). Same for R-03's full settings page, which is still undelivered as a design ([hyperdeck-plan.md:231](hyperdeck-plan.md#L231)). Put both in the out-of-scope/section-cut list with an explicit "agreed with Kevin on <date>" line.

**Missing requirements I would add** (suggested IDs; fold into §3 rather than creating a new section):

| Proposed | Requirement |
|---|---|
| R-40 | **Record-start latency budget:** FMS trigger → commands issued ≤ N ms; roll confirmed ≤ M s; the gate must not add more than X s on the steady-state path (see P0-1). |
| R-41 | **Gate-failure policy:** master failure aborts; participant failure degrades; spread failure aborts by default with override (P0-2). |
| R-42 | **Never leave a deck recording:** stop verification with escalation + alarm; visible "STILL RECORDING" state (P0-7). |
| R-43 | **Event durability:** takes/tags/config persisted on every mutation; restart recovers and adopts in-progress recordings (P0-7). |
| R-44 | **Tag data:** take-anchored TC storage, delete/undo, duplicate suppression, export (P0-5, §3.3). |
| R-45 | **Status model:** per-deck status precedence and the `decks-ready` predicate (P1 §3.4). |
| R-46 | **Fleet conformance audit + write guardrails** (P1 §3.5). |
| R-47 | **Playback scope:** one take per play; explicit end-of-playback state machine (P0-4). |
| R-48 | **Capacity guard + remaining-time alerts** (§3.7). |
| R-49 | **Access control & credential handling** for the UI and FMS key (§3.6). |
| R-50 | **Dry-run/simulate mode + fake deck server + rehearsal checklist** (§3.6). |
| R-51 | **Audit log/export** (§3.6). |
| R-52 | **Supported fleet envelope & admission policy** for heterogeneous decks (§3.5). |

**Non-functional requirements are entirely absent.** The plan has no latency targets (tag press → visual feedback, tag click → fleet ready, fleet play start skew), no reliability targets (max acceptable downtime, recovery time), no browser/resolution support statement, and no accessibility statement. One short NFR table would make the acceptance criteria measurable.

---

## 5. Problems with the document set itself

1. **The plan supersedes the only document that contains the architecture.** [hyperdeck-plan.md:5](hyperdeck-plan.md#L5) declares `ds-hyperdeck-plan.md` / `ds-kevin-interview.md` "not part of this document". But `ds-hyperdeck-plan.md` holds the component architecture, the operations pipeline, the per-deck state machine, the data model sketch, the milestone/acceptance table, the 10-item experiment plan, and the risk register ([ds-hyperdeck-plan.md:130-297](ds-hyperdeck-plan.md#L130-L297)). Superseding it without folding that material in means the project's next step ("architecture plan") starts from a document that has none of it, and the *reviewable* source of truth shrinks. Either **fold the still-valid content into v0.3**, or keep the ds-* files as deliberate inputs with a one-line "what was carried over / what was rejected and why".
2. **`handoff.md` is stale in a way that will waste a fresh session's time.** It still calls Phase 0 (TC/reference architecture) "the only hard decision" and "still an open decision" ([handoff.md:44](handoff.md#L44), [handoff.md:112](handoff.md#L112)), while the chain is verified and Kevin's selectable-master requirement is settled ([empirical-findings.md:215-216](docs/empirical-findings.md#L215-L216)). It also still says "implementation not started" (true) and describes the bench as 4 units (true). Mark resolved items as resolved so nobody re-litigates the chain.
3. **`testbench.md` contradicts itself.** The 2026-12-07 addendum says `.153` is the internal-TC master and `.238` was switched to external ([testbench.md:19](testbench.md#L19), [testbench.md:61](testbench.md#L61)), but the per-unit sections still show `.153` as `external` ([testbench.md:51](testbench.md#L51)) and `.238` as `internal` ([testbench.md:27](testbench.md#L27)). Add a "current verified config (2026-12-07)" table and mark the surveyed snapshot as historical. Also [testbench.md:67](testbench.md#L67) points at `session-state/files/...`, which is gitignored — those logs are not in the repo.
4. **Terminology drift across documents.** "current video" / "current take" / "current file" / "recording" / "take" / "clip" are used interchangeably, and "master" means three different things (chain head, TC source, file-list reference). Add a **glossary** and normalise the terms in the plan: *take* = one fleet-wide recording; *clip* = one file on one deck; *master* = chain head; *reference deck* = file-list source of truth; *current take* = replay target.
5. **No decision log.** §6.3 records *that* things were confirmed, never *when*, *by whom*, or *on what evidence*. A small table (date, decision, decided by, evidence link) is the difference between a plan you can defend and a plan you have to reconstruct.
6. **The document is outgrowing itself.** v0.2 folds UI into requirements and is ~250 lines with five more topics queued. Recommend splitting into an index plus: `plan` (mission/requirements), `architecture`, `ui-spec`, `decisions`, `experiments`, `runbook`, `test-plan`. Keep the requirement IDs in one place and link.
7. **Consistency nits** (see Appendix A) — including one factual mismatch worth fixing now: §2's ack-latency range says 0.1–5.1 s ([hyperdeck-plan.md:30](hyperdeck-plan.md#L30)); the findings give 1.0–5.1 s for Ethernet and 0.09–5.1 s for REST ([empirical-findings.md:47](docs/empirical-findings.md#L47)).

---

## 6. Proposed additions to the §6 registers

### 6.1 Experiments ([hyperdeck-plan.md:213-221](hyperdeck-plan.md#L213-L221)) — add and prioritise

| E-ID | Experiment | Decision it unblocks | Priority |
|---|---|---|---|
| E-1 | **Stopped-deck output:** does SDI output follow `goto`/jog while stopped, at each `play option: stop mode` and `preview: enable` setting? | Whether the scrub/preview UX is even possible; whether recording-time output changes (P0-3) | **P0** |
| E-2 | **Play-start skew across 4 decks** (+ `playrange` pre-arm, `single clip: true`) | Fleet play synchronization and its acceptance number (P0-4) | **P0** |
| E-3 | **Explicit naming:** same `clipName` on all decks; `append timestamp` on/off; name collision behaviour; prefix interaction | Filename spec and live tag binding (P0-8) | **P0** |
| E-4 | **`goto: timecode:` exactness** (only `goto: timeline:` and `jog: timecode:` are verified) | Whether the controller can address by TC directly or must map TC→timeline per deck | **P0** |
| E-5 | **TC field identity during recording:** which of `display` / `timeline` / clip TC is the master's "position" for tags | Tag semantics (§3.3) | **P0** |
| E-6 | **Record-start latency budget end-to-end** (trigger → commands → rolling), steady state and first-after-idle | P0-1's numeric budget | **P0** |
| E-7 | **TC monitor cadence vs deck load** (1 s / 2 s polling across 4–8 decks; REST vs Ethernet) | Background health monitor design (P0-1) | P1 |
| E-8 | **End-of-playback transitions:** `preview` vs `stopped`, clip end vs timeline end, playrange end, solo stop at clip end | R-32, end detection, UI states (P0-4) | P1 |
| E-9 | **`play: speed` semantics:** accepted values, slow-mo accuracy, mid-play change, reverse display behaviour | R-22 speed presets | P1 |
| E-10 | **10 Hz shuttle fan-out on 4 decks:** deck responsiveness, monitor latency, socket health, dropped commands | R-10 tick rate and the "near-simultaneous" claim | P1 |
| E-11 | **Timeline rebuild after a take:** what `/clips` and `/timelines/0` look like, how fast the master reflects the new file, TC→timeline mapping stability | Records-list refresh + normalization design | P1 |
| E-12 | **Disk-full behaviour:** what happens when the card fills mid-take (record stops? corrupt file? error?), and at 90/95 % | Capacity guards (§3.7) | P1 |
| E-13 | **Fault injection:** kill daemon mid-record; pull the chain cable mid-take; remove a card; reboot a deck; freeze TC | Recovery requirements (P0-7) | P1 |
| E-14 | **Post-idle transient catch rate:** does a continuous monitor predict the bad take before it happens? | P0-1, gate hardening | P1 |
| E-15 | **Per-deck jog during playback** (does it affect only the soloed deck?) | R-15/R-24 workflow (§3.2) | P2 |
| E-16 | **8–12 deck scale test** (bench + simulated decks) for fan-out and UI load | Supported fleet envelope (R-52) | P2 |

All of these should live in one register with an owner, a status column, and the decision each one unblocks; duplicating them across docs (as now, between [hyperdeck-plan.md:213-221](hyperdeck-plan.md#L213-L221) and [ds-hyperdeck-plan.md:253-266](ds-hyperdeck-plan.md#L253-L266)) guarantees drift.

### 6.2 Decisions ([hyperdeck-plan.md:225-234](hyperdeck-plan.md#L225-L234)) — add

| D-ID | Decision | Recommended default |
|---|---|---|
| D-1 | Gate-failure policy (P0-2) | master aborts; participant degrades; spread aborts with override |
| D-2 | Playback scope (P0-4) | one take per play, `single clip`/`playrange`, no cross-take advance |
| D-3 | Recording-start path (P0-1) | continuous monitor + freshness gate; cold-start 4 s gate only after fault/idle |
| D-4 | Tag data model (P0-5) | take-anchored offsets + absolute TC cache |
| D-5 | Master-change policy (P0-5) | blocked while tags exist for the event; explicit confirm + TC continuity check |
| D-6 | Controller stack & UI framework | Node daemon (reuse probe disciplines) + vanilla JS port of the merged prototype; revisit only if the UI needs state-heavy components |
| D-7 | Persistence (P0-7) | SQLite or append-only JSONL per event; backup button |
| D-8 | Restart recovery (P0-7) | adopt in-progress recordings; never start a duplicate take |
| D-9 | File naming grammar (P0-8) | explicit `{event}_{round}_{match}_{take}`; append-timestamp off; sanitisation rules |
| D-10 | Auto-stop semantics | **maximum** duration (safety net), not expected match length; FMS/operator stop is the normal stop; default generous (e.g. 5–10 min) with prominent countdown and +10 s |
| D-11 | FMS contract | event/match id, round type, state transitions, start/stop timestamps, idempotency, auth; mock FMS server for rehearsals |
| D-12 | Status model / `decks-ready` | precedence list + predicate (P1 §3.4) |
| D-13 | Per-deck transport semantics | controls only when solo; status-only otherwise; Rec impossible on a fleet deck (P0-6) |
| D-14 | Settings IA | one authoritative editor per parameter; no duplication between MENU, settings tab, tag page |
| D-15 | Auth & credential storage | LAN trust statement + optional PIN; FMS key in a restricted file, never logged |
| D-16 | Deployment host | rack-mounted mini PC / laptop, auto-start, static IP reservation, UPS; documented fallback path |
| D-17 | Non-chainable decks | excluded in v1 with a warning; offset map deferred |
| D-18 | Supported fleet envelope | 4–8 × HD Mini class, firmware 9.x, 1080p60; heterogeneous decks admitted with warning only |
| D-19 | R-09 per-deck clip list | explicit scope cut for v1, agreed with Kevin |
| D-20 | Multi-client concurrency | daemon single-writer; UI clients read+submit; settings change banner |

---

## 7. Suggested structure for the next revision

Rather than growing v0.2, I would split and index:

```
hyperdeck-plan.md          ← mission, requirements (R-IDs), out of scope, NFRs, acceptance criteria
hyperdeck-architecture.md  ← daemon/UI architecture, state machines, data model, gates, recovery
hyperdeck-ui-spec.md       ← the §4 material + states/legality matrix + empty/error states
hyperdeck-decisions.md     ← decision log (date, decision, by, evidence)
hyperdeck-experiments.md   ← E-1..E-16 register with status and results
hyperdeck-runbook.md       ← event-day operation, rehearsal, fault procedures
```

And add these sections to the plan itself, in this order: **operating cycle (match day)**, **state & data model (required concepts)**, **non-functional requirements**, **persistence & recovery**, **security & deployment**, **capacity**, **acceptance criteria / event readiness**.

The **operating cycle** section is the one I most miss: a timeline of `idle → armed → recording → finalizing → review/tagging → ready → playing → next match` with the 10–15 s replay loop spelled out as a numbered operator script. It would expose the timing conflicts (P0-1, P0-4) immediately and it is the best acceptance-test source you will get.

---

## 8. Questions for Kevin (decisions only he can make)

1. **Record start:** is it acceptable that a fleet take starts rolling a few seconds after the FMS match-start signal (current gate + roll latency), or must the controller be pre-armed/continuous so that the first seconds of the match are always captured?
2. **Gate failure at match start:** if the TC master is unreadable but 3 of 4 decks are healthy, should the fleet record 3/4 and mark it degraded, or refuse the take?
3. **Playback scope:** should PLAY ever continue into the next match's recording, or is replay always exactly one take? (R-32 implies the former; the product implies the latter.)
4. **Auto-stop:** is AUTO STOP a *safety net* (generous max, normal stop is manual/FMS) or the *expected* stop at 2:30? A 2:30 default will cut a long or delayed match.
5. **Auto-fleet default vs the different-angle feature:** with auto-fleet on by default, the next play-at-TC will rejoin a deck the producer just soloed to queue an angle. Should soloing a deck also turn auto-fleet off, or should there be a distinct "hold" state?
6. **Tapeless/retention:** with no FTP/NAS egress in v1, how are cards emptied or swapped during a multi-day event? (This decides whether the capacity guard is a warning or a hard gate.)
7. **Per-deck controls:** should the deck-card Play/Stop/Rec buttons be live controls, or status readouts that only respond when the deck is solo?
8. **Master changes:** may the TC master be changed during an event (previously recorded tags would shift), or is master selection a pre-event-only configuration?
9. **Tag deletion:** should the producer be able to delete a mis-pressed tag, and is an undo window acceptable?
10. **Concurrency:** who else will have the UI open during a match (operator, producer, maybe a second producer)? Should settings edits be locked to one client?
11. **Deployment:** what machine will run the daemon, and is it acceptable that this machine is a single point of failure with a documented manual fallback?
12. **Per-deck clip list (R-09):** is deferring it out of v1 acceptable, or does it matter for the "different angle" workflow?

---

## 9. Concrete edit checklist

**`hyperdeck-plan.md`**
- [ ] P0-1…P0-8 resolved or turned into decisions with recommendations.
- [ ] Add NFR table, operating-cycle section, state/data model, persistence/recovery, security/deployment, capacity, acceptance criteria.
- [ ] Add traceability matrix (R-ID → section → prototype → test) and fill R-16/R-30/R-33/R-37.
- [ ] Add source/provenance column to §6.3 and get sign-off on prototype-originated behaviours (AUTO STOP, post-roll, DEGRADED, SET modal, ready-to-play).
- [ ] Add gate-failure policy, record-start budget, tag data model, status model, per-deck control semantics to §3.
- [ ] Fix §2 ack range (0.1–5.1 → 1.0–5.1 Ethernet / 0.09–5.1 REST).
- [ ] Mark the wheel-down keyframe behaviour as contingent on the reverse-jog experiment.
- [ ] Record the FMS start/stop answer from the prototype (or delete it from the prototype hint) and resolve §6.2 accordingly.
- [ ] Add the missing "security note" the prototype refers to, or remove the reference.
- [ ] Number the derived requirements (e.g. `DR-01`, not `D-` which is used for decisions here) so they can be verified.

**`handoff.md`**
- [ ] Mark Phase 0 resolved (chain verified, selectable master settled) and point at the plan.
- [ ] Add a "current canonical plan: `hyperdeck-plan.md` v0.3" banner at the top.

**`testbench.md`**
- [ ] Fix the `.153`/`.238` TC-input contradiction; add a "current verified config" table.
- [ ] Note that `session-state/` logs are not committed, or commit a redacted copy.

**`ds-hyperdeck-plan.md` / `ds-kevin-interview.md`**
- [ ] Decide: fold into the main line, or keep as labelled inputs with a "carried over / rejected" note. Do not leave two plans disagreeing.

**`prototypes/hyperdeck-controller.html`**
- [ ] Make per-deck transport controls reflect the intended control/status split (once decided).
- [ ] Fix the dangling "security note in the plan" hint.
- [ ] Note that mock filenames imply a naming grammar that is still open.

---

## Appendix A — consistency / nit list

| Where | Issue |
|---|---|
| [`hyperdeck-plan.md:12`](hyperdeck-plan.md#L12) vs [`:142`](hyperdeck-plan.md#L142) | fleet size 4–8 vs grid "4–12 units" |
| [`hyperdeck-plan.md:30`](hyperdeck-plan.md#L30) | ack latency range differs from [`empirical-findings.md:47`](docs/empirical-findings.md#L47) |
| [`hyperdeck-plan.md:80`](hyperdeck-plan.md#L80) | "near-identical sizes" contradicted by [`empirical-findings.md:228`](docs/empirical-findings.md#L228) in the unhealthy state |
| [`hyperdeck-plan.md:127`](hyperdeck-plan.md#L127) vs [`:65`](hyperdeck-plan.md#L65) | abort-on-any-read-failure vs partial-failure policy |
| [`hyperdeck-plan.md:160`](hyperdeck-plan.md#L160) | "AUTO STOP (gates +10s…)" — unclear wording; "adds"? |
| [`hyperdeck-plan.md:182`](hyperdeck-plan.md#L182) vs [`:220`](hyperdeck-plan.md#L220) | wheel-down keyframe step asserted as settled while reverse-jog exactness is still an experiment |
| [`hyperdeck-plan.md:174`](hyperdeck-plan.md#L174) | "loads … ready to play" vs R-26 "jumps … and stops" vs R-21 pre-roll — seek timing undefined |
| [`hyperdeck-plan.md:228`](hyperdeck-plan.md#L228) vs [`prototypes/hyperdeck-controller.html:370`](prototypes/hyperdeck-controller.html#L370) | FMS auto-stop duration listed OPEN but the prototype already asserts FMS controls start and stop |
| [`hyperdeck-plan.md:230`](hyperdeck-plan.md#L230) | tag-label setup page is a third settings surface, no IA |
| [`hyperdeck-plan.md:233`](hyperdeck-plan.md#L233) | R-09 deferred without an explicit scope-cut sign-off |
| [`hyperdeck-plan.md:238-246`](hyperdeck-plan.md#L238-L246) | "confirmed during prototyping" mixes Kevin-confirmed with agent-proposed |
| [`hyperdeck-plan.md`](hyperdeck-plan.md) | no trailing newline; no changelog; no decision log |
| [`testbench.md:27`](testbench.md#L27), [`:51`](testbench.md#L51) | stale TC-input values contradict the 2026-12-07 addendum |
| [`handoff.md:44`](handoff.md#L44), [`:112`](handoff.md#L112) | Phase 0 described as still open |
| [`ds-hyperdeck-plan.md:193`](ds-hyperdeck-plan.md#L193) | security/deployment statement about to be lost with the supersession |
| [`prototypes/hyperdeck-controller.html:370`](prototypes/hyperdeck-controller.html#L370) | references a "security note in the plan" that does not exist |
| [`prototypes/hyperdeck-controller.html:807-877`](prototypes/hyperdeck-controller.html#L807-L877) | per-deck transport buttons are live controls with no solo/state gating |
| [`prototypes/hyperdeck-controller.html:489`](prototypes/hyperdeck-controller.html#L489) | tag load is blocked during recording (matches the plan) but there is no distinct "cannot seek while recording" rule for the fleet |
| [`hyperdeck-plan.md:123`](hyperdeck-plan.md#L123) | parameter list defers "solo-related defaults if ever persisted" — R-35 already decided not persisted |
| [`hyperdeck-plan.md:111`](hyperdeck-plan.md#L111) | R-20 recap/playlist use case has no export requirement |
