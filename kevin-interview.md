# Kevin Interview — HyperDeck Controller Requirements

**Date:** 2026-12-07, ~08:00–13:30 PDT · **Participants:** Kevin (project owner) + agent (lead)
**Process:** multi-message free-form interview. Kevin describes requirements; agent clarifies, suggests, and takes numbered notes (R-IDs). Conclusions were consolidated into `hyperdeck-plan.md` (v0.1) the same day.
**Companion artifacts:** front-panel photos and a jog/shuttle reference image were provided during the interview (see Round 3).

---

## Round 0 — Framing (agent's questions, Kevin's answers)

**Q:** Interface form factor? **A:** Local web UI (browser dashboard served by the controller).
**Q:** Operator context? **A:** Both — used at the rack *and* remotely, same interface.
**Q:** Scope of this planning round? **A:** Full v1 — daemon + UI together.
**Q:** How to feed requirements? **A (Kevin):** "I am going to describe what I want over a series of messages. After each message, feel free to ask clarification questions or make suggestions. I expect many rounds of me saying things and you clarifying and taking notes. We will collect up many messages and interviews then organize them."

---

## Round 1 — Main panel shape (~08:24)

**Kevin:** Envisions a **main panel at the top of the UI window** where most of the action happens. A **settings control** opens a second page in a **new browser tab** so settings can be viewed/modified while the main panel stays accessible. Settings includes parameter specification and **configuration management with save/load** (parameter details deferred). Main-panel controls: **record start/stop**, a **list of recordings available for playback**, a **jog/shuttle control**, and **playback start/stop**. All main-panel actions are assumed to be **fan-out to all decks**.

**Agent questions:** (1) partial-failure policy for fan-out? (2) TC master selection location? (3) recordings list — merged fleet-wide or per-deck? (4) list metadata? (5) shuttle interaction model? (6) shuttle valid during playback? (7) per-deck status visibility?

**Conclusions:** → R-01, R-02, R-03, R-04, R-05.

---

## Round 2 — Fan-out policy, bottom UI, shuttle concept (~08:41)

**Kevin:**
1. Partial failure = policy **(b)**: proceed with healthy decks, flag failures. A **bottom UI** will show a representation of each individual HyperDeck — a great place for out-of-normal status. Per-deck controls to be discussed later.
2. **TC master selection lives in settings.**
3. Fleet-wide video filenames are the **same across all decks**, sizes very close. A **normalization function** will be needed so one timecode is valid across the fleet (details later). Main-panel playback is **fleet-wide**. Each deck's representation can be **opened** to show a per-deck clip list with the same playback controls scoped to that deck; independent deck operation is a special case, not normal.
4. Shuttle: a control **dragged right/left** to move through the clip. Typical clips ~**00:02:40:00**; control scaled start→end. Deck position updates ~**every 100 ms** (a guess — needs experiment). Result: decks shuttle through the video and **outputs show the frame they land on** (output switching).
5. Status visibility: "spot on" — will **mimic the front-panel controls**; an image to come later. Open item.

**Agent questions:** shuttle = position scrubbing while stopped, or speed-based jog playback? absolute or relative drag mapping? shuttle during playback? which monitors? list = seek+play? missing-clip handling? front-panel mimicry scope?

**Conclusions:** → R-06 (policy b + bottom UI), R-07, R-08, R-09, R-10, R-11.

---

## Round 3 — Mission context, images, shuttle semantics, keyframes (~12:08)

**Kevin provided background:** the system will build **video replay for FIRST robotics contests** (high-school robotics). A typical event has **4–6 cameras, sometimes more**. A ~**2:30 round** is recorded, started by an operator **or an API call not yet defined**. During gameplay a human **producer** watches for interesting moments (game play, penalties) to discuss in the ~3-minute break between rounds. The producer may **tag timecodes** to visit quickly. Likely a **button on the main panel** for recording a list of 'highlight' candidates by timecode. Highlights relate to the clip details + video clip names. The fleet then moves to the highlight point, jogs back to a good starting spot, then plays. **The producer gets 10–15 seconds** — nothing complex allowed.

**Kevin provided images:** (1) an online description distinguishing **jog** (frame-by-frame, stops when you stop moving) vs **shuttle** (continuous speed, keeps rolling until stopped; jog/shuttle wheels stack two controls); (2) a photo of the **actual 4-unit test bench stacked** in the rack; (3) a **closeup of one unit's front panel** (play/stop/record/search/rew/ff buttons, MENU/SET, big TC readout, format + slot indicators, gauges, joystick wheel).

**Kevin on R-10 semantics:**
1. Vocabulary per the image: shuttle = running through footage quickly; jog = fine control.
2. (Out of order) The fleet's outputs feed a **video switcher**; one or more outputs compose the video; **the operator watches all feeds simultaneously**.
3. The spring-loaded shuttle ring is hard to simulate as a rotating knob → **replace shuttle with an absolute drag**; use the **mouse wheel for jogging** down to the frame. "I could be wrong on this point, but we can learn about it when we try it for real."
4. **During playback:** no fleet shuttle; playback **speed changes allowed** (known-speed buttons vs slider — experiment later). **Per-unit shuttle/jog during playback may be enabled.**
5. Playback **speed selection** wanted, including **slow motion**. Units can play in **reverse** but jump to keyframes in reverse (forward plays frame-by-frame). Reverse not useful for display but works for jogging; reverse jog backs up in keyframe increments. Open question: what determines keyframe frequency — readable from the deck or guessed?

**Kevin on R-11:** wants to discuss further; presented the bench photos as evidence of the real arrangement.

**Agent answer to the keyframe question:** already verified — the keyframe grid is **1 second of footage** (`clip_start + fps·k`), 60 fr @60 fps / 30 fr @30 fps, verified on 8.5.2 and 9.0.2, H.264Medium. Not exposed via API; readback is source of truth. Reverse keyframe jumps are consistent with a 1 s grid. Flagged: Ethernet reverse-jog (`jog: timecode: −TC`) frame-exactness unverified — pending bench test.

**Agent questions:** tag mechanics (label at tag time? clip-name binding?); highlight list scope/placement; jog-back ergonomics; speed fleet-wide vs per-deck; record-trigger API scope.

**Conclusions:** → R-12 (mission), R-13 (tags), R-14, R-15, R-16, R-17, R-18.

---

## Round 4 — Tag system details, FMS (~12:45)

**Kevin:**
1. Likes the tag-label idea: a group of **~6 tag buttons** (penalty, score, good defense, good offense, crazy, noteworthy); pressing one **records the TC master's position** and adds the tag. Keyboard entry would be too hard for the producer. **Labels programmable in system settings.**
2. Tags kept **for the whole event**; the tag list relates to the specific match → **narrow choices during playback**. Want the ability to **edit labels after the fact** — a record of why it was tagged; useful for **post-game recap / halftime-show playlist** generation.
3. Jog-back: **jump −3 seconds** (changeable setting) when a playback tag is set, then jog forward. Best value from experience.
4. Speed control: interesting for **switching to slow motion** mid-playback ("we might be playing at normal speed then the producer switches to 'slow motion' during a good playback"). This also informs: **want to add tags while looking at already-recorded footage**, not just live — the producer picking a better spot for a tag quickly.
5. (R-15) Per-unit shuttle/jog during playback is **a real feature**: "the producer finding another camera angle on some interesting action on the field and wanting to queue it up while the rest of the playback is happening. Sort of a 'Let us look from a different angle' narrative." Done via the individual deck controls.
6. The playfield is run by **FMS** (FIRST Field Management System), which has **notification APIs for match start**. Shape not yet known (privately held), but this trigger is **equal in importance to the Start button** on the fleet.

**Agent questions:** (1) tag-click during playback = interrupt? (2) highlight list scope/placement? (3) jog-back = pre-roll buttons + wheel? (4) speed fleet-wide or per-deck? (5) define the record-trigger API in v1?

**Conclusions:** → R-19 (six buttons, programmable labels, master TC), R-20 (event-wide tags, match scoping, post-hoc label editing), R-21 (−3 s pre-roll, configurable), R-22 (fleet-wide speed incl. slow-mo), R-23 (tagging during playback/review), R-24 (different-angle = real feature), R-25 (FMS seam, equal importance).

---

## Round 5 — Tag-click semantics & current-video state (~12:55)

**Kevin:** During playback, clicking a tag in the fleet **jumps the whole fleet to that location and stops**. The **current video's tag list takes priority**. **Clicking a tag makes that video the current.** If nothing is selected, the **last recorded video defaults to being current**.

**Agent:** confirmed this makes sense and derived the **"current take" state** concept (drives scrubber range, tag scope, play/seek targets, deck representations). Re-asked: different-angle rejoin semantics; FMS auto-start vs scoping; tag-button count.

**Conclusions:** → R-26, R-27 (derived).

---

## Round 6 — Solo formalized (~13:0x)

**Kevin:** Introduces the term officially: **solo** = a deck operating independently from the fleet. Each HyperDeck control gets a **solo button**; when true it **disables fleet commands** for that deck. A second toggle, **auto-fleet**: true → the deck turns off solo and **rejoins the fleet on the next fleet record action**; false → solo state stays as-is.

**Agent questions:** (1) fleet stop vs solo recording deck — override? (2) rejoin timing: record only, or any synchronizing action? (3) re-run TC gates on rejoin? (4) persist solo/auto-fleet in config?

**Conclusions:** → R-28, R-29, R-30 (derived: solo interacts with gates/targets).

---

## Round 7 — Solo answers & conflict spotting (~13:20)

**Kevin:**
1. The fleet's core logic is recording in unison (±several frames); playback is different by design. **Stop-recording is the exception to the solo rule.** During playback, a **solo unit stops at the end of the current video** and does not proceed to the next recorded video.
2. **Rejoin happens at the next fleet action.** A deck that goes solo during a recording may be out of sync until a good rejoin place is found. Leaning: "**any synchronizing fleet action** seems like the right play" — open to a stronger opinion.
3. State that could change during solo and affect join readiness: **current timecode from playback, current playback speed**. Doesn't want other changes allowed; trusts the agent to spot conflicts. **Not opposed to re-running the TC chain gate.**
4. Solo is a way for an operator to do something more complex, with **built-in mechanisms for resetting state automatically** → **do not preserve in configuration**; won't be used often; can change later.

**Agent refinements & conflicts spotted:**
- Rejoin trigger refined to **synchronizing actions only**: record-start, seek, play-at-TC (not stop/speed).
- **Conflict 1:** a solo deck can record on its own → its clip list diverges → **normalization must handle per-deck clip-set differences**, not just ±frames.
- **Conflict 2:** rejoin should **reset playback speed** to fleet default.
- **Conflict 3:** **TC master should never be soloed** (UI refuse/warn).
- **Conflict 4:** controller must **detect end-of-playback** (deck returns to preview) to enforce R-32.
- Asked to confirm rejoin set and defaults (solo off, auto-fleet on).

**Conclusions:** → R-31 (stop overrides solo), R-32 (solo stops at clip end), R-33 (rejoin at synchronizing action), R-34 (rejoin = TC gate + speed reset + re-read), R-35 (not persisted).

---

## Round 8 — FMS & tag-button decisions (~13:2x)

**Kevin (via structured questions):**
- **FMS scope:** *Both auto-start + scoping* — FMS match-start auto-starts a fleet recording **and** drives match identity/numbering for tag scoping and the recordings list; main-panel Start remains as manual trigger/override.
- **Tag buttons:** *Fixed six, editable labels* — no configurable count, no hiding/reordering.

**Conclusions:** → R-36, R-37.

---

## Round 9 — Final confirmations (~13:30)

**Kevin:**
1. **Rejoin trigger set agreed:** fleet record-start / seek / play-at-TC (not stop, not speed).
2. **Defaults agreed:** solo = off, auto-fleet = on at session start.

**Conclusions:** → R-38, R-39. All interview questions closed; remaining items are the deliberate **experiment-then-decide** list (shuttle tick rate, drag/wheel ergonomics, speed presets, pre-roll value, front-panel mapping, TC normalization, reverse-jog verification) — tracked in `hyperdeck-plan.md` §5.

---

## Index of conclusions (R-IDs)

| ID | One-line conclusion |
|---|---|
| R-01 | Main panel at top of window; most action there |
| R-02 | Settings opens in a new browser tab; main panel stays usable |
| R-03 | Settings: parameters + config save/load (details deferred) |
| R-04 | Main panel: record start/stop, recordings list, jog/shuttle, playback start/stop |
| R-05 | All main-panel actions are fan-out to all decks |
| R-06 | Partial failure = proceed with healthy decks + flag failures; bottom UI shows per-deck representations |
| R-07 | TC master selection in settings |
| R-08 | Same filename fleet-wide; normalization function needed; fleet-wide playback |
| R-09 | Per-deck view: clip list + scoped playback controls; solo use is special-case |
| R-10 | Shuttle = absolute drag scrubber, ~100 ms updates (experiment), outputs show landed frames |
| R-11 | Status mimics front-panel controls (open item) |
| R-12 | FIRST replay mission; 2:30 rounds; 10–15 s producer decisions |
| R-13 | Highlight tags by TC; fleet → highlight → jog back → play |
| R-14 | Shuttle = drag; jog = mouse wheel (validate in practice) |
| R-15 | During playback: no fleet shuttle; speed changes allowed; per-unit jog via solo |
| R-16 | Outputs feed a switcher; operator watches all feeds → near-simultaneous fleet updates |
| R-17 | Speeds incl. slow-mo; reverse jumps keyframes; keyframe grid = 1 s (verified); reverse-jog check pending |
| R-18 | Bottom-UI deck cards mimic front panel (mapping open) |
| R-19 | Six fixed tag buttons, programmable labels, records TC master position |
| R-20 | Tags event-wide, match-scoped, labels editable post-hoc (recap/halftime playlists) |
| R-21 | Pre-roll offset −3 s default (configurable) on tag playback |
| R-22 | Fleet-wide speed control incl. slow motion mid-playback |
| R-23 | Tagging also while viewing recorded footage |
| R-24 | "Different angle": solo one deck mid-playback via deck controls |
| R-25 | FMS match-start trigger; API privately held; adapter seam in v1 |
| R-26 | Tag click interrupts playback; fleet jumps + stops; current-video priority; last recording default |
| R-27 | Derived: "current take" state drives scrubber/scope/targets |
| R-28 | Solo = deck independent of fleet; solo toggle disables fleet commands for that deck |
| R-29 | Auto-fleet toggle: rejoins fleet at next synchronizing action |
| R-30 | Derived: solo interacts with gates, targets, bottom-UI placement |
| R-31 | Fleet stop overrides solo |
| R-32 | Solo unit stops at end of current video during playback |
| R-33 | Rejoin at next synchronizing fleet action |
| R-34 | Rejoin: TC gate + speed reset + state re-read |
| R-35 | Solo/auto-fleet not persisted in config |
| R-36 | FMS = auto-start + match scoping; button as override |
| R-37 | Tag buttons fixed six, editable labels |
| R-38 | Rejoin trigger set = record-start / seek / play-at-TC |
| R-39 | Defaults: solo off, auto-fleet on |