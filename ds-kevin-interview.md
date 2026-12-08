# Kevin Requirements Interview — Complete Record

**Project:** HyperDeck fleet controller (FIRST robotics video replay)
**Date:** 2026-12-07, ~08:00–13:30 PDT
**Interviewee:** Kevin (project owner)
**Interviewer:** AI agent (notetaker / clarifier)
**Method:** Multi-message free-form interview. Kevin described requirements in several passes; after each message the agent restated the conclusions, asked clarifying questions, and recorded numbered findings (R-01…R-39). This document is a complete record of the questions, discussion and conclusions.
**Independence note:** This record was written independently from the earlier `kevin-interview.md` / `hyperdeck-plan.md` pair (those were not read while producing it). The same interview is being recitaled here so the two versions can be compared.

**Outcome:** All interview questions are closed. The only remaining items are deliberate bench experiments; they are listed in `ds-hyperdeck-plan.md` §8.

---

## Round 0 — Framing

The agent opened with four framing questions.

| Question | Kevin's answer |
|---|---|
| Interface form factor? | **Local web UI** — browser dashboard served by the controller daemon, reachable from any machine on the LAN. |
| Who operates it, from where? | **Both / varies** — same interface used at the rack and remotely. |
| Scope of this planning round? | **Full v1** — daemon + UI planned together. |
| How to feed requirements? | "I am going to describe what I want over a series of messages. After each message, feel free to ask clarification questions or make suggestions. I expect many rounds of me saying things and you clarifying and taking notes. We will collect up many messages and interviews then organize them." |

**Conclusions:** interface = served web UI; dual operator context; full-v1 scope; iterative interview process agreed.

---

## Round 1 — Main panel shape (~08:24)

**Kevin:**
- Wants a **main panel at the top of the UI window** where most of the action happens.
- A **settings control** should open a second page in a **new browser tab**, so settings can be viewed and modified while the main panel stays available.
- Settings must allow parameter specification and **configuration management with save/load**. Parameter details to come later.
- Main panel controls: **record start/stop**, a **list of recordings available for playback**, a **jog/shuttle control**, and **playback start/stop**.
- Main-panel actions are all assumed to be **fan-out across all configured HyperDecks**.

**Agent questions raised (for later rounds):**
1. Partial-failure policy when one deck can't act.
2. Where TC master selection lives.
3. Whether the recordings list is merged fleet-wide or per-deck.
4. List metadata (start TC, duration, date, format).
5. Shuttle interaction model (wheel? buttons? both? keyboard?).
6. Whether jog/shuttle is allowed during playback.
7. Whether a per-deck status strip is wanted in the main panel.

**Conclusions:** R-01 (main panel layout), R-02 (settings in new tab), R-03 (config save/load), R-04 (main panel controls), R-05 (fan-out assumption).

---

## Round 2 — Fan-out policy, bottom UI, recordings list, shuttle concept (~08:41)

**Kevin:**
1. **Partial failure = policy (b):** proceed with the healthy decks and flag the ones that failed. A **bottom UI** will represent each individual HyperDeck and is a natural place to show status that is out of normal operation.
2. **TC master selection lives in settings.**
3. Fleet-wide videos use the **same filename on all decks** and are "very close in size." A **normalization function** will be needed so a single timecode is valid across the whole fleet (detail later). Main-panel playback is **fleet-wide**.
4. Each deck's representation can be **opened** to show a **per-deck clip list** with the same playback controls scoped to that deck. Independent deck use is a special case, not the normal mode.
5. **Shuttle concept:** a control **dragged right/left** to move through the clip. Typical clips are about **00:02:40:00**; the control should be scaled so one drag spans start to end. Deck position should update roughly **every 100 ms** (a guess, to be determined experimentally). Decks will shuttle through the video and **show previews of the frame they land on** — i.e., the deck output switches as the scrub moves.
6. **Status visibility:** agent's suggestion was "spot on"; the intent is to **mimic the front-panel controls** of the deck. An image will follow later. Open item.

**Conclusions:** R-06 (policy b + bottom UI, per-deck status home), R-07 (TC master in settings), R-08 (shared filenames + normalization, fleet-wide playback), R-09 (per-deck expanded view), R-10 (drag scrubber, 2:40 clips, ~100 ms updates, output preview), R-11 (front-panel mimicry, open).

---

## Round 3 — Mission context, images, shuttle semantics, keyframes (~12:08)

**Kevin — background:** the system constructs a **video replay for FIRST robotics contests**. A typical event has **4–6 cameras, sometimes more**. When a ~2:30 round starts, recording begins — either by an operator or by an **API call that is not yet defined**. During gameplay a human **producer** watches for interesting things to talk about during the ~3-minute break between rounds (interesting gameplay, penalties, etc.). The producer may **tag timecodes** during recording to revisit quickly. Likely a **button on the main panel** that records 'highlight' candidates by timecode. A highlight relates to the clip details plus the video clip names. The fleet moves to the highlight point, is jogged back to a good starting spot, then plays. **The producer has only 10–15 seconds** between the end of recording and the playback decision, so nothing complex is allowed.

**Kevin — images supplied:** (1) a reference image defining **jog** (frame-by-frame precision; playback stops when the control stops) vs **shuttle** (continuous playback speed; rolls until stopped; typically a spring-loaded ring over a free-spinning jog wheel); (2) a photo of the actual **4-unit test bench** stacked in its case — physical arrangement can differ; (3) a close-up of one unit's **front panel**: play, stop, record, search, rewind, fast-forward buttons, MENU/SET, large TC readout, format and slot indicators, audio gauges, and a joystick wheel.

**Kevin — R-10 semantics and vocabulary:**
1. Per the reference image: **shuttle = running through footage quickly**; **jog = fine control**.
2. (Out of order, but important) The fleet's outputs feed **individual monitors** and then a **video switcher**; one or more outputs compose the broadcast video. **The operator watches all feeds at the same time.**
3. His control naturally differs from a real deck: a spring-loaded shuttle ring is hard to simulate as a rotating knob. Proposal: **replace shuttle with the absolute drag**, and use the **mouse wheel for jogging** to fine-tune down to the frame. "I could be wrong on this point, but we can learn about it when we try it for real."
4. **During playback:** no fleet shuttle. Playback **speed changes are allowed** (preset speed buttons vs a slider — to be decided experimentally). **Per-unit shuttle/jog during playback** may be enabled.
5. **Playback speed:** wants selectable speed including **slow motion**. Units can play **in reverse**, but they **jump to keyframes when reversed**, while forward playback is frame-by-frame. Reverse was not useful for display, but works for jogging; **jogging backward steps back in keyframe increments**. Open question: what determines the keyframe frequency — can it be read from the deck via TC, or must it be guessed?

**Agent answer to the keyframe question:** already answered empirically — the keyframe grid is **1 second of footage** (`clip_start + fps·k`; 60 frames at 1080p60, 30 frames at 1080p30), verified on firmware 8.5.2 and 9.0.2 with H.264Medium. The deck does not expose GOP through either API, so the controller uses the verified constant and readback as truth. Kevin's reverse keyframe jumps are consistent with a 1 s grid. Caveat flagged: Ethernet **reverse** jog (`jog: timecode: −TC`) had not yet been verified as frame-exact — only the forward direction had. Pending bench test.

**Conclusions:** R-12 (mission context, 10–15 s constraint), R-13 (highlight tagging, fleet→highlight→jog-back→play), R-14 (drag shuttle + wheel jog, to validate), R-15 (no fleet shuttle during playback; speed changes allowed; per-unit jog possible), R-16 (switcher-fed monitors, simultaneous fleet updates), R-17 (speed incl. slow-mo; reverse keyframe behavior; keyframe = 1 s, verified), R-18 (bottom-UI mimicry, open).

---

## Round 4 — Tag system details, FMS (~12:45)

**Kevin:**
1. **Tag buttons:** likes the agent's label idea. Envision a group of about **6 buttons** — penalty, score, good defense, good offense, crazy, noteworthy. Pressing one **records the TC master's position** and adds the tag. Keyboard text entry would be too hard for the producer at speed. **Labels programmable in system settings.**
2. **Tag retention and editing:** tags are kept **for the whole event**. The tag list relates to the specific match, so the UI should **narrow the choices** during playback. Wants **post-hoc label editing** so there is a record of why something was tagged — useful for a **post-game recap or halftime-show playlist**.
3. **Jog-back ergonomics:** jump **−3 seconds** when a playback tag is selected (changeable setting), then jog forward. The best value will come from experience.
4. **Speed control use case:** switching to **slow motion** during a good playback ("we might be playing at normal speed then the producer switches to 'slow motion' during a good playback"). This also surfaced a new requirement: **tagging while viewing already-recorded footage**, not just live — the producer picks a better spot and tags quickly.
5. **Per-unit shuttle/jog during playback is a real feature:** "the producer finding another camera angle on some interesting action on the field and wanting to queue it up while the rest of the playback is happening. Sort of a 'Let us look from a different angle' narrative." Done through the individual deck controls.
6. **FMS:** the playfield is run by **FMS (FIRST Field Management System)**, which has **notification APIs to tell us when a match begins**. The shape is not yet known (privately held), but this trigger is **equal in importance to the Start button** on the fleet.

**Agent questions raised:** (1) tag click during playback = interrupt? (2) highlight list scope and placement (3) jog-back = pre-roll buttons + wheel? (4) speed fleet-wide or per-deck? (5) should the record-trigger API be defined in v1?

**Conclusions:** R-19 (six tag buttons, programmable labels, master TC), R-20 (event-wide tags, match scoping, editable labels, recaps), R-21 (−3 s pre-roll, configurable), R-22 (fleet-wide speed incl. slow-mo), R-23 (tagging during recorded-footage review), R-24 (different-angle per-deck feature), R-25 (FMS seam, equal importance to Start).

---

## Round 5 — Tag-click semantics and the current-video state (~12:55)

**Kevin:** during playback, clicking a tag in the fleet **jumps the whole fleet to that location and stops**. The **current video's tag list takes priority** in the list. **Clicking a tag makes that video the current one.** If nothing is selected, the **last recorded video is the current one by default**.

**Agent response:** the answer made sense; the interaction implies a **fleet-wide "current take" state** that drives the scrubber's clip range, the tag list default scope, play/seek targets, and the deck representations. Re-asked the still-open questions (different-angle rejoin, FMS auto-start vs scoping, tag-button count).

**Conclusions:** R-26 (tag-click = interrupt + fleet jump + stop; current-take priority; last-recording default), R-27 (derived: explicit current-take state).

---

## Round 6 — Solo formalized (~13:00)

**Kevin:** introduces the term officially. **Solo** = a deck operating independently from the fleet. Each HyperDeck control should have a **solo button**; when true, it **disables fleet commands** for that deck. A second toggle, **auto-fleet**: when true, the deck turns off solo and **rejoins the fleet on the next fleet record action**; when false, the solo state stays as-is.

**Agent questions:** (1) fleet stop vs a solo deck that is recording — override? (2) rejoin timing — record only, or any synchronizing action? (3) re-run TC gates on rejoin? (4) persist solo/auto-fleet in the configuration?

**Conclusions:** R-28 (solo definition and toggle), R-29 (auto-fleet toggle and rejoin trigger), R-30 (derived: solo interacts with gates, targets and deck representations).

---

## Round 7 — Solo answers; conflicts identified (~13:20)

**Kevin:**
1. **Stop-recording is an exception to solo:** "most of our other logic [is] the fleet recording in unison. Though we understand there is a ± several frames difference, the overall idea is that they act as a fleet when recording... So I think stop recording would be an exception to the solo rule." **During playback, a solo unit stops at the end of the current video** and does not proceed to the next recorded video.
2. **Rejoin happens at the next fleet action.** A deck solo during a recording "may be out of sync with the rest of the fleet until a good rejoin place is found. Start of the next fleet action seems right to me although it could be that any seek which synchronizes the rest of the fleet is also a valid place to rejoin. Hmmm.... Any synchronizing fleet action seems like the right play. I am easily convince[d] to do something else if you have a stronger opinion."
3. State that could change during a solo operation and affect readiness to rejoin: **current timecode from playback and current playback speed**. He doesn't want other changes allowed, and trusts the agent to spot conflicts. **Not opposed to re-running the TC chain gate.**
4. **Not persisted:** going solo is a possible way for an operator to do something more complex, but there are built-in mechanisms for resetting state automatically, so the state should **not** be preserved in configuration. It won't be used often; can change later.

**Agent refinements and conflicts found:**
- Rejoin should trigger only at **synchronizing actions**: fleet record-start, seek, play-at-TC. Stop and speed changes should not yank a solo deck back (stop applies to all anyway).
- **Conflict — clip-set divergence:** a solo deck can record on its own, so its clip list diverges from the fleet's. The R-08 normalization must tolerate **per-deck clip-set differences**, not just ±frames size jitter.
- **Conflict — speed:** rejoin must **reset playback speed** to the fleet's current/default speed.
- **Conflict — master:** the TC master should **never be soloed** (UI refuses or warns); the physical TC feed is independent of command-level solo, but front-panel changes on a soloed master could shift the chain's meaning.
- **Conflict — end-of-playback:** the controller must **detect playback end** (return to preview) to update state and enforce the solo stop-at-clip-end rule.

**Conclusions:** R-31 (fleet stop overrides solo), R-32 (solo stops at end of current video), R-33 (rejoin at next synchronizing action; set refined to record-start/seek/play-at-TC), R-34 (rejoin procedure: TC gate + speed reset + state re-read), R-35 (not persisted in config).

---

## Round 8 — FMS and tag-button decisions (~13:25)

Presented as two structured choices.

**Kevin:**
1. **FMS scope: both auto-start and scoping.** An FMS match-start notification automatically begins a fleet recording, and FMS also drives match identity/numbering for tag scoping and the recordings list. The main-panel Start button remains as manual trigger/override.
2. **Tag buttons: fixed six, editable labels.** No configurable count, no hiding/reordering.

**Conclusions:** R-36 (FMS = auto-start + scoping), R-37 (six fixed buttons, editable labels).

---

## Round 9 — Final confirmations (~13:30)

**Kevin:**
1. **Rejoin trigger set agreed:** fleet record-start / seek / play-at-TC (not stop, not speed changes).
2. **Defaults agreed:** solo = off, auto-fleet = on at session start.

**Conclusions:** R-38, R-39. Interview closed; remaining work is the bench-experiment list in `ds-hyperdeck-plan.md` §8.

---

## Conclusions index

| ID | Conclusion |
|---|---|
| R-01 | Main panel at the top of the UI window; most action happens there |
| R-02 | Settings control opens a second page in a new browser tab; main panel stays usable |
| R-03 | Settings: parameter specification + configuration management with save/load |
| R-04 | Main panel controls: record start/stop, recordings list, jog/shuttle, playback start/stop |
| R-05 | All main-panel actions are fan-out to all decks in the configuration |
| R-06 | Partial failure = proceed with healthy decks and flag failures; bottom UI represents each deck and hosts out-of-normal status |
| R-07 | TC master selection is a settings parameter |
| R-08 | Fleet-wide recordings share a filename and are near-identical in size; a normalization function maps one TC across the fleet; main-panel playback is fleet-wide |
| R-09 | Each deck's bottom-UI representation opens a per-deck clip list with scoped playback controls; independent operation is a special case |
| R-10 | Shuttle = absolute drag scrubber spanning the clip (~2:40 typical); deck position updates ~every 100 ms (experiment); deck outputs preview the landed frame |
| R-11 | Status display mimics the deck front-panel controls (open item pending image/mapping) |
| R-12 | FIRST robotics replay mission: 4–6 cameras, ~2:30 rounds, 10–15 s producer decisions, API or operator record trigger |
| R-13 | Highlight tags recorded by timecode; playback flow = fleet → highlight → jog back → play |
| R-14 | Shuttle replaced by absolute drag; jog via mouse wheel (validate in practice) |
| R-15 | During playback: no fleet shuttle; speed changes allowed (buttons vs slider TBD); per-unit jog possible via solo |
| R-16 | Deck outputs feed a video switcher; operator watches all feeds simultaneously; fleet updates must be near-simultaneous |
| R-17 | Playback speed selection incl. slow motion; reverse jumps keyframes (forward is frame-by-frame); keyframe frequency = 1 s of footage (verified); reverse Ethernet jog check pending |
| R-18 | Bottom-UI deck representations mimic the front panel geometry (mapping of controls vs status open) |
| R-19 | Six fixed tag buttons with programmable labels; pressing one records the TC master's position + label |
| R-20 | Tags persist for the event; match scoping narrows the list; labels editable after the fact for recap/halftime playlists |
| R-21 | Selecting a tag applies a pre-roll offset (default −3 s, configurable), then jog forward |
| R-22 | Fleet-wide speed control, including slow-motion switching mid-playback |
| R-23 | Tagging also works while viewing already-recorded footage |
| R-24 | "Different angle": solo one deck mid-playback and queue a different camera via its deck controls |
| R-25 | FMS match-start trigger is equal in importance to the fleet Start button; API details privately held |
| R-26 | Clicking a fleet tag interrupts playback, jumps the fleet and stops; current video's tags take priority; clicking a tag makes its video current; default current = last recorded video |
| R-27 | Derived: explicit fleet-wide "current take" state drives scrubber scope, tag scope, play/seek targets and deck views |
| R-28 | Solo (official term): a deck operating independently; solo toggle disables fleet commands for that deck |
| R-29 | Auto-fleet toggle: when true, the deck rejoins the fleet at the next synchronizing action; when false, stays solo |
| R-30 | Derived: solo interacts with verification gates, command targets and the bottom-UI deck representation |
| R-31 | Fleet stop overrides solo: stop-recording always stops every deck |
| R-32 | A solo unit during playback stops at the end of the current video; it does not advance to the next |
| R-33 | Rejoin occurs at the next synchronizing fleet action |
| R-34 | Rejoin procedure: re-run TC-chain gate, reset playback speed, re-read deck state |
| R-35 | Solo/auto-fleet state is not persisted in configuration — session-only |
| R-36 | FMS does both auto-start recording and match identity/scoping; Start button remains as override |
| R-37 | Tag buttons are fixed at six with editable labels |
| R-38 | Rejoin trigger set = record-start / seek / play-at-TC (not stop or speed) |
| R-39 | Session defaults: solo off, auto-fleet on |