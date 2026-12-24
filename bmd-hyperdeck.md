# Blackmagic Design HyperDeck — Network Control Protocol Reference

Compiled 2026-12-05 from primary-source PDFs read page-by-page (rendered images), plus web research.

**Sources**
- `HyperDeckEthernetProtocol.pdf` — Blackmagic Design Developer Manual, released 23 Dec 2024, 25 pages. (https://documents.blackmagicdesign.com/DeveloperManuals/HyperDeckEthernetProtocol.pdf)
- `RESTAPIForHyperDeck.pdf` — Blackmagic Design Developer Manual, released 23 Dec 2024. (https://documents.blackmagicdesign.com/DeveloperManuals/RESTAPIForHyperDeck.pdf)
- Blackmagic developer SDK page: https://www.blackmagicdesign.com/developer/products/hyperdeck/sdk-and-software
- Blackmagic multicam page (hardware TC chaining): https://www.blackmagicdesign.com/jp/products/hyperdeckstudio/multicam

Page numbers below refer to printed page numbers of `HyperDeckEthernetProtocol.pdf` unless stated otherwise.

---

## 1. Control-plane overview

| Surface | Port | Notes |
|---|---|---|
| HyperDeck Ethernet Protocol | TCP **9993** | Line-oriented text protocol. The primary control plane. |
| FTP | 21 | Media file transfer. |
| HTTP / HTTPS | 80 / 443 | REST API (firmware 8.4+). |
| SSH | — | **Not present.** Open ports observed in the field: 21, 80, 443, 9993 (plus 5357 WSDD). |

There is no SSH server on HyperDecks. "Telnet-style" control is the Ethernet protocol on 9993; any TCP terminal (`nc`, `telnet`, PuTTY) can drive it.

---

## 2. Connection and session semantics (pp. 10–12)

- **Server listens on TCP port 9993.** (p. 10)
- **On connection, the server asynchronously delivers a preamble**:
  ```
  500 connection info:
  protocol version: {Version}
  model: {Model Name}
  ```
  (p. 11, "Connection response"). **Clients must read this before sending commands** — naive socket clients that send first get everything rejected (the classic failure mode reported by developers).
- **Connection limit**: "A limited number of clients may connect at a time. If too many clients attempt to connect concurrently, they will receive an error and be disconnected: `120 connection failed`." (p. 12) A controller must hold a small, stable connection pool — not connect/disconnect per command.
- **Line endings**: server lines separated by ASCII CR LF; client messages may be separated by LF or CR LF. (p. 10)
- **Watchdog**: `watchdog: period: {period in seconds}` — client connection timeout. (p. 7) If the client goes silent the deck reverts control; a controller must keep the watchdog alive or hold remote control.
- **Remote control state** (p. 12):
  - `remote: enable: {"true","false"}` — enable/disable remote control.
  - Any state change while remote access is disabled returns `111 remote control disabled`.
  - `remote: override: {"true","false"}` — override so remote access works irrespective of current remote state; **valid only for the currently connected client and only while the connection remains open**.
  - `remote` (no params) → `210 remote info:` with `enabled:` and `override:` values.
  - Async remote-state notifications are **disabled by default**; enable via `notify: remote:`; changes then emit `510 remote info:` async messages.
- **`quit`** — clean connection shutdown. (p. 12)
- **`ping`** — liveness check only. (p. 12)
- **`identify: enable: {true/false}`** — identify the device (front-panel indication). (p. 7) Useful for finding a deck physically in a rack.

---

## 3. Protocol syntax (pp. 9–10)

- **Single line**: `{Command name}: {Parameter}: {Value} {Parameter}: {Value} ...` terminated by a newline. Parameters usually optional.
- **Multiline**: same content, each `{Parameter}: {Value}` on its own line, terminated by a blank line. (Some commands are *multiline-only*, §8.)
- **Command combinations**: parameters may be combined in one command, e.g. `play: clip id: 3 speed: 200 loop: true single clip: true`, `configuration: video input: SDI audio input: XLR`, `slot select: slot id: 2 video format: NTSC`. (p. 9)
- **Response syntax**: three-digit code + text on the first line; if parameters follow, the first line ends with a colon and `{Parameter}: {Value}` pairs appear on subsequent lines until a blank line. (p. 10)

---

## 4. Response codes (pp. 10–11)

**Success**
- `200 ok` — simple acknowledgement.
- `201–299` — successful responses carrying parameters. Seen in the manual: `202 slot info`, `204 device info`, `206 disk list`, `209 notify`, `210 remote info`, `214 clips count`, `226 external drive info`.

**Failure (100–199)** (p. 11)
```
100 syntax error
101 unsupported parameter
102 invalid value
103 unsupported
104 disk full
105 no disk
106 disk error
107 timeline empty
108 internal error
109 out of range
110 no input
111 remote control disabled
112 clip not found
120 connection failed
121 authentication failed
122 authentication required
150 invalid state
151 invalid codec
160 invalid format
161 invalid token
162 format not prepared
163 parameterized single line command not supported
```

**Asynchronous (500–599)** (p. 11): server may push messages at any time, formatted `5xx {Response Text}:` + parameter lines + blank line. Examples: `500 connection info:` (on connect), `502 slot info:`, `510 remote info:`.

---

## 5. Timecode syntax (p. 12)

> "Timecodes are expressed as **non-drop-frame** timecode in the format: `HH:MM:SS:FF`."

Protocol timecode is NDF even when the deck is configured drop-frame; controllers must convert.

---

## 6. Command reference (pp. 3–7, tables)

### Transport / playback
| Command | Description |
|---|---|
| `play` | play from current timecode |
| `play: speed: {-5000 to 5000}` | play at specific speed (% of normal; negative = reverse) |
| `play: loop: {true/false}` | play in loops or stop-at-end |
| `play: single clip: {true/false}` | play current clip or all clips |
| `play: {clip id/clip/timecode/timeline/...}` | play from the specified position; see `goto` for parameter description; combinable with speed/loop/single clip |
| `play: clip id: {id} timecode: +{tc}` | play from a position offset from start of clip (p. 14) |
| `playrange` | query playrange setting |
| `playrange set: clip id: {n}` | play range = clip {n} only |
| `playrange set: clip id: {n} count: {m}` | play {m} clips starting from clip {n} |
| `playrange set: in: {inT} out: {outT}` | play between timecodes {inT} and {outT} |
| `playrange set: timeline in: {in} timeline out: {out}` | play timeline frame range |
| `playrange clear` | clear/reset play range |
| `play on startup` / `play on startup: enable:` / `play on startup: single clip:` | query/set startup play behaviour |
| `play option` / `play option: stop mode: {lastframe/nextframe/black}` | output frame when playback stops |
| `record` | record from current input |
| `record: name: {name}` | record named clip |
| `record spill` / `record: spill: slot id: {n}` | spill current recording to next/specified slot |
| `spill order` | query device order used for record spill |
| `stop` | stop playback or recording |
| `jog: timecode: {timecode}` / `jog: timecode: +{tc}` / `jog: timecode: -{tc}` | jog to / forward / backward (p. 6) |
| `shuttle: speed: {-5000 to 5000}` | shuttle with speed |
| `preview: enable: {true/false}` | switch preview/output mode; playback stops when entering preview; switching to playback not permitted during record (p. 13) |

### Goto family (pp. 5–6, 15)
| Command | Description |
|---|---|
| `goto: clip id: {start/end}` | goto first or last clip |
| `goto: clip id: {n}` | goto clip {n} |
| `goto: clip id: +{n}` / `goto: clip id: -{n}` | forward/back {n} clips (clamped at first/last) |
| `goto: clip: {start/end}` | goto start or end of current clip |
| `goto: clip: {n}` / `+{n}` / `-{n}` | frame position within current clip |
| `goto: timeline: {start/end}` | goto start or end of timeline |
| `goto: timeline: {n}` / `+{n}` / `-{n}` | frame position within timeline |
| **`goto: timecode: {timecode}`** | **goto absolute timecode position in timeline** |
| `goto: timecode: +{timecode}` / `goto: timecode: -{timecode}` | move forward/back a timecode duration |
| `goto: slot id: {n}` | goto slot {n} (equivalent to `slot select: slot id: {n}`) |
| `goto: clip id: {n} clip: {m}` | clip {n}, frame offset {m} within it |
| `goto: clip id: {n} timeline: {m}` | clip {n}, offset frame {m} within timeline |
| `goto: clip id: {n} timecode: {timecode}` | clip {n} offset by timecode; supports absolute and relative; **"use 'play' instead of 'goto' to play from sought position"** |

> p. 15 note: **only one parameter/value pair is allowed for each goto command** (single-line form).

### Timeline / clips
`clips count` · `clips get` · `clips get: clip id: {n}` · `clips get: clip id: {n} count: {m}` · `clips get: version: {1/2/3}` · `clips add: name: {name}` · `clips add: clip id: {n} name: {name}` · `clips add: in: {inT} out: {outT} name: {name}` · `clips add: frame in: {in} frame out: {out} name: {name}` · `clips remove: clip id: {n}` · `clips clear` · `clips rebuild` · `clip info` · `clip info: clip id: {n}` · `clip info: name: {name}`

`connection protocol: response version: {version}` changes output of `clips get` / `disk list` (v1 vs v2 field sets, p. 8).

### Device / slot / storage
`transport info` · `slot info` · `slot info: slot id: {n}` · `slot info: device: {device}` · `slot select: slot id: {n}` · `slot select: device: {device}` · `slot select: video format: {format}` · `slot unblock` / `slot unblock: slot id: {n}` / `slot unblock: device: {device}` · `external drive list` · `external drive select: device: {device}` · `external drive selected` · `cache info` · `dynamic range` · `dynamic range: playback override: {...}` · `dynamic range: record override: {...}` · `uptime`

### Configuration (pp. 6–7)
| Command | Description |
|---|---|
| `configuration` | query configuration settings |
| `configuration: video input: {SDI/4xSDI/HDMI/component/composite}` | video input source |
| `configuration: audio input: {embedded/XLR/RCA}` | audio input source |
| `configuration: file format: {format}` | H.265High_422, H.264High, H.264Medium, H.264Low, H.264High10_422, H.265High, H.265Medium, H.265Low, QuickTimeProResHQ, QuickTimeProRes, QuickTimeProResLT, QuickTimeProResProxy, DNxHR_HQX, DNxHR_SQ, QuickTimeDNxHR_SQ, DNxHR_LB, QuickTimeDNxHR_LB, DNxHD220x, QuickTimeDNxHD220x, DNxHD145, QuickTimeDNxHD145, DNxHD45, QuickTimeDNxHD45 |
| `configuration: audio codec: {PCM/AAC}` | audio codec |
| **`configuration: timecode input: {external/embedded/internal/preset/clip}`** | timecode input source |
| `configuration: timecode output: {clip/timeline}` | timecode output |
| `configuration: timecode preference: {default/dropframe/nondropframe}` | drop-frame preference when unspecified |
| `configuration: timecode preset: {timecode}` | set TC preset |
| `configuration: audio input channels: {n}` | number of audio channels recorded |
| **`configuration: record trigger: {none/recordbit/timecoderun}`** | record trigger mode — timecode-driven record start possible |
| `configuration: record prefix: {name}` | record prefix (UTF-8) |
| `configuration: record cache: {true/false}` | record cache (no effect if cache unsupported/installed/unformatted) |
| `configuration: append timestamp: {true/false}` | append timestamp to recorded filename |
| `configuration: usb spill: {true/false}` | spilling between USB disks |
| **`configuration: reference source: {auto/input/external}`** | reference (genlock) signal source |
| **`configuration: genlock input resync: {true/false}`** | enable/disable genlock input resync; when enabled sets reference source to auto/external |
| `configuration: default standard: {video format}` | default playback video format |
| `configuration: xlr input id: {n} xlr type: {line/mic}` | XLR input type (multiple in one command) |
| `configuration: xlr mapping: {none/n}` | map XLRs to channels from {n} |
| `configuration: rca mapping: {none/n}` | map RCAs to channels from {n} (e.g. `rca mapping: 9` maps RCA 1–2 to channels 9–10) |

### Utility / session / metadata
`commands` (XML enumeration, §9) · `help` / `?` · `identify: enable: {true/false}` · `watchdog: period: {seconds}` · `reboot` · `slate clips` · `slate project` · `slate lens` · `nas list` · `nas discovered` (mDNS) · `nas selected` · `nas deselect` · `remote` · `remote: enable:` · `remote: override:` · `notify` family (§7) · `authenticate:` (multiline-only, §8)

### Formatting (two-step, token-based)
`format: slot id: {n} prepare: {exFAT/HFS+} name: {name}` or `format: device: {device} prepare: ...` → returns token → `format: confirm: {token}`. Errors: `161 invalid token`, `162 format not prepared`.

---

## 7. Asynchronous notifications (pp. 4–5, 16)

`notify` with no parameters → `209 notify:` returning current state of every channel:
`transport, slot, remote, configuration, dropped frames, display timecode, timeline position, playrange, cache, dynamic range, slate, clips, disk, device info, nas` (all `{"true","false"}`).

Enable/disable per channel, e.g. `notify: transport: true`, `notify: timeline position: true`, `notify: remote: true`, `notify: configuration: true`. Multiple parameters allowed in one command.

Notable channels for a multi-deck controller:
- `notify: transport` — transport state changes.
- `notify: timeline position` — playback position ticks.
- `notify: dropped frames` — approximate dropped-frame count.
- `notify: remote` — remote-control state changes (`510 remote info:`).
- `notify: slot` — slot state changes (`502 slot info:`).
- `notify: clips` / `notify: disk` — two change types: **add** (partial update with list + insert positions) and **snapshot** (complete update of all clips).
- `notify: device info`, `notify: nas`, `notify: slate`, `notify: playrange`, `notify: cache`, `notify: dynamic range`, `notify: display timecode`, `notify: configuration`.

Async messages use 5xx codes with the same parameter format as their synchronous counterparts (`502 slot info:`, `510 remote info:`, …).

---

## 8. Multiline-only commands (pp. 8–9)

- **`authenticate:`** — authenticate user for secure access, followed by:
  - `username: {username}` (case sensitive)
  - `password: {password}` (case sensitive)
  Failures: `121 authentication failed`, `122 authentication required`.
- **`slate clips:`** — `reel: {n}` [1,999], `scene id: {id}`, `shot type: {WS/MS/CU/BCU/MCU/ECU/none}`, `take: {n}` [1,99], `take scenario: {PU/VFX/SER/none}`, `take auto inc: {true/false}`, `good take: {true/false}`, `environment: {interior/exterior}`, `day night: {day/night}`.
- **`slate project:`** — `project name:`, `camera: {index e.g. A}`, `director:`, `camera operator:` (UTF-8).
- **`slate lens:`** — `lens type:`, `iris:`, `focal length:`, `distance:`, `filter:`.
- **`nas add:`** — `url: {smb://server/path/to/share}`, optional `username:`/`password:` (default guest).
- **`nas remove:`** — `url:` (does not unmount if mounted).
- **`nas select:`** — mount asynchronously using matching bookmark credentials or guest; track via `slot info: device: network` or `notify: slot`.

---

## 9. Command enumeration via XML (pp. 9, 15)

`commands` returns a machine-readable list:
```
212 commands:
<commands>
  <command name="..."><parameter name="..."/>...</command>
  ...
</commands>
```
"More XML tokens and parameters may be added in later releases." — **use this per-deck for capability detection** instead of hard-coding command support (firmware differences matter; e.g. older firmware lacks newer commands).

---

## 10. Device / slot / clip queries (pp. 16–18)

- `device info` → `204 device info:` `protocol version`, `model`, `unique id`, `slot count`, `software version`, `name`.
- `slot info` (or `slot id:` / `device:`) → `202 slot info:` `slot id`, `slot name`, `device name`, `status: {empty,mounting,error,mounted}`, `volume name`, `recording time` (seconds available), `video format`, `blocked`, `remaining size` (bytes), `total size` (bytes).
- `external drive list` → `226 external drive info:` list of `device:` entries (USB/network drives usable in external slot).
- `disk list` (or `slot id:` / `device:`) → `206 disk list:` `slot id`, then per clip: `{clip index}: {name} {file format} {video format} {duration timecode}`. **Clip index starts from 1.**
- `clips count` → `214 clips count:` `clip count`.
- `transport info` → transport state incl. `display timecode`, `timecode`, `timeline` (per older manuals; verify version-specific fields).

---

## 11. Multi-deck synchronization notes (research + manual)

Blackmagic's own ISO-recording architecture (multicam page): stack the decks; **one master deck generates timecode + video reference and loops them to every other deck** (TC + ref loop-through), so all decks stamp identically timecode-aligned files. Plus/Pro models add **loopable remote outputs** so one physical button starts recording on all decks.

Manual-supported configuration levers for that architecture:
- `configuration: timecode input:` set every slave deck to `external` (chained TC), master keeps internal/generator.
- `configuration: reference source: {auto/input/external}` + `configuration: genlock input resync:` for the reference/genlock chain.
- `configuration: record trigger: {none/recordbit/timecoderun}` — record can be triggered by record bit or timecode run rather than a command, reducing fan-out jitter sensitivity.
- `configuration: timecode preference:` — one DF/NDF policy family-wide (protocol TC is NDF `HH:MM:SS:FF` regardless).

Software fan-out of `record` has per-deck latency jitter; with a shared TC source the *recorded files* remain frame-aligned even if commands land at slightly different instants. Playback *start* instant still jitters by command latency (no cross-deck hardware play trigger documented); recorded clips are TC-aligned so post sync is exact.

---

## 12. Practical controller guidance (verified constraints)

1. **Read the `500 connection info:` preamble before sending anything.**
2. **Pool connections** (one persistent TCP socket per deck); the deck caps concurrent clients (`120 connection failed`).
3. **Keep the watchdog alive** (`watchdog: period:`) or hold `remote: enable: true` / `remote: override: true` per connection.
4. **Timecodes in commands are NDF `HH:MM:SS:FF`** — convert from drop-frame.
5. **Enable notifications** (`notify: transport`, `notify: timeline position`, `notify: remote`) to verify fan-out state without polling.
6. **Use `commands` XML per deck** for capability detection across firmware versions.
7. `goto: timecode:` seeks; `play: timecode:` (or `play` after seek) plays from the sought position. One parameter pair per goto.
8. Authenticate with the multiline `authenticate:` command if the deck has a password configured (`122 authentication required`).

---

## 13. Timeline and transport queries (pp. 19–20)

**`clips get`** → `205 clips info:` — `clip count:`, then per clip `{Clip ID}: {Name} {Start timecode} {Duration timecode}`. In version 1 the start timecode is a clip timecode or a timeline timecode depending on the configured timecode output.

**`clips get: version: 2`** — more detailed, multiline per clip (name last, so embedded spaces parse cleanly):
```
{Clip ID}: {Clip start timecode} {Duration timecode} {inTimecode} {outTimecode}
  {name}
```

**`clips get: version: 3`** — replaces `{name}` with `{path to clip name}` including directories/subdirectories (models with recursive timelines).

**`transport info`** → `208 transport info:`:
```
status: {"preview", "stopped", "play", "forward", "rewind", "jog", "shuttle", "record"}
speed: {-5000..5000 %}
slot id: {Slot ID or "none"}
slot name: {"slot name"}
device name: {identifying name for disk device}
clip id: {Clip ID or "none"}
single clip: {"true", "false"}
display timecode: {timecode}
timecode: {timecode}
video format: {Video format}
loop: {"true", "false"}
timeline: {n}
input video format: {Video format}
dynamic range: {"off", "Rec709", "Rec2020_SDR", "HLG", "ST2084_300", "ST2084_500", "ST2084_800", "ST2084_1000", "ST2084_2000", "ST2084_4000", "ST2048" or "none"}
reference locked: {"false", "true"}
```
- `timecode` = timecode within the current timeline for playback, or the clip for record. `display timecode` = what the front panel shows; the two differ in some deck modes.
- **`reference locked`** reports genlock/reference lock state per deck — the field to monitor when verifying a synced rack. **[Correction 2026-12-23 — do not monitor this field for TC sync: it is not a TC indicator and read false throughout a perfectly TC-synced rack (handoff.md Update 2026-12-07; `hyperdeck-plan.md` §2). TC sync is proven by the pre-take lockstep sample, findings §11/§12.]**
- Async transport notifications are **disabled by default**; when enabled via `notify: transport:`, transport changes generate **`508 transport info:`** with the same parameters.

---

## 14. Video and file format support (p. 21)

**Video formats** (HyperDeck Extreme / Studio / Shuttle): 720p50, 720p5994, 720p60, 1080p23976, 1080p24, 1080p25, 1080p2997, 1080p30, 1080p60, 1080i50, 1080i5994, 1080i60.
Extreme HDR adds: NTSC, PAL, NTScp, PALp, 2160p23.98/24/25/29.97/30/50/59.94/60, 4Kp23976/24/25/2997/30, 4Kp50, 4Kp5994, 4Kp60.
Extreme 8K HDR adds: 4320p23.98/24/25/29.97/30/50/59.94/60, 8Kp23976, 8Kp24, 8Kp25.
Studio Pro/Plus add 4Kp23976/24/25/2997/30; Studio 4K Pro adds 4Kp50, 4Kp5994, 4Kp60.
"Video format support may depend on the file format selected and may vary between models and software releases."

**File formats** (all models): H.264High_SDI, H.264High, H.264Medium, H.264Low, QuickTimeProResHQ, QuickTimeProRes, QuickTimeProResLT, QuickTimeProResProxy, QuickTimeDNxHD220x, DNxHD220x, QuickTimeDNxHD145, DNxHD145, DNxHD45.
Studio 4K Pro and Extreme HDR also: H.265High_SDI, H.265High, H.265Medium, H.265Low, QuickTimeDNxHR_HQX, DNxHR_HQX, QuickTimeDNxHR_SQ, DNxHR_SQ, QuickTimeDNxHR_LB, DNxHR_LB.
"Supported file formats may vary between models and software releases."

---

## 15. Configuration query response (p. 22)

`configuration` → `211 configuration:` with all of:
`audio input`, `audio mapping`, `video input`, `file format`, `audio codec`, `timecode input: {"external","embedded","preset","clip"}`, `timecode output: {"clip","timeline"}`, `timecode preference`, `timecode preset`, `audio input channels`, `record trigger: {"none","recordbit","timecoderun"}`, `record prefix`, `record cache`, `append timestamp`, `reference source: {"auto","input","external"}`, `genlock input resync`, `usb spill`, `default standard`, `xlr mapping`, `rca mapping`, `xlr input id`, `xlr type`.

(Note: the p. 6 command table lists timecode input values as `external/embedded/internal/preset/clip` — the p. 22 query response shows four values without `internal`. Treat the query response as authoritative per firmware; capability-check via `commands` XML.)

---

## 16. Configuration updates, slot select, watchdog, NAS (pp. 23–25)

**Configuration updates** (p. 23):
- `configuration: video input: {SDI, HDMI, component}` — valid inputs vary between models.
- `xlr mapping` / `rca mapping` supersede `audio input`/`audio mapping`; e.g. `configuration: xlr mapping: none rca mapping: 9` maps RCAs 1–2 to channels 9–10 and unmapped XLRs; `configuration: xlr mapping: 1` maps XLRs 1–4 to channels 1–4. No effect on models lacking XLR/RCA inputs.
- `configuration: file format: {format}` — **may require a deck reset, which closes the client connection; the deck returns `213 deck rebooting` (instead of 200) before the connection closes.** Plan reconnect logic around this.
- Async configuration-change notifications disabled by default; when enabled, changes generate **`511 configuration:`**.

**Slot select** (p. 23): `slot select: slot id:`, `slot select: device:` (including USB drives not yet active), `slot select: video format:` — any combination. **Selecting a video format rescans the disk to reconstruct the timeline with all clips of that format.**

**Timeline add** (p. 24): `clips add: name: {clip name}` → `200 ok` or `lxx {error description}`. `clips clear` → `200 ok`.

**Watchdog** (p. 24): `watchdog: period: {period in seconds}` — the deck terminates the connection if the client is inactive for at least that period. **To avoid disconnection the client must send a command at least every (period) seconds. If the period is set to 0 or less, connection monitoring is disabled.**

**Network Area Storage** (p. 25):
- `nas discovered` (mDNS) → `225 nas host info:` listing discovered servers (e.g. CloudStoreMini.local, CloudStore80.local).
- `nas add:` with `url: smb://...` bookmarks a share; for password-protected shares include `username:`/`password:` — the manual recommends using the **secure mode of the Ethernet protocol** (the multiline `authenticate:` mechanism) so passwords are not sent as plaintext.
- `nas select:` mounts a share asynchronously; **only one share can be mounted at a time**; uses bookmark credentials or guest.
- After `nas select`, determine availability via `slot info: device: network` and its `url` field; with `notify: slot: true` an asynchronous notification arrives when mounted.
- `nas selected` queries the current share; if the remote server is unavailable/not responding the share is not mounted and `slot info` shows it unavailable.

---

# Part II — HyperDeck Control REST API (`RESTAPIForHyperDeck.pdf`, December 2024, 47 pages)

Covers HyperDeck Extreme, Shuttle, Studio. JSON over HTTP(S). Page numbers below are printed pages of that manual.

## 17. Transport Control API (pp. 2–7)

| Endpoint | Verb | Purpose / response |
|---|---|---|
| `/transports/0` | GET | 200: `mode` string — `InputPreview`, `InputRecord`, `Output` |
| `/transports/0` | PUT | param `mode` (`InputPreview`, `Output`) → 204 set / 400 fail |
| `/transports/0/stop` | GET | 200 boolean: true when mode is InputPreview, or Output with speed 0 |
| `/transports/0/stop` | PUT | **deprecated** |
| `/transports/0/stop` | POST | stop transport → 204 |
| `/transports/0/play` | GET | 200 boolean: true when Output mode and speed non-zero |
| `/transports/0/play` | PUT | **deprecated** |
| `/transports/0/play` | POST | start playing → 204 / 400 |
| `/transports/0/playback` | GET | 200: `type` (Play, Jog, Shuttle, Var), `loop` bool, `singleClip` bool, `speed` number (1.0 normal), **`position` integer — timeline position in video frames, 0 = first frame** |
| `/transports/0/playback` | PUT | same fields as params → 204 / 400 (**frame-position seek**) |
| `/transports/0/record` | GET | 200: `recording` bool (true = InputRecord mode) |
| `/transports/0/record` | PUT | **deprecated** |
| `/transports/0/record` | POST | param `clipName` optional → 204 recording started / 400 |
| `/transports/0/clipIndex` | GET | 200: `clipIndex` number \| null (0-based index of playing clip; null when no/empty timeline) |
| `/transports/0/timecode` | GET | 200: `display` string, `timeline` string (e.g. `00:00:03:22`) |
| `/transports/0/timecode/source` | GET | 200: `timecode` string — `Timeline`, `Clip` |
| `/transports/0/recordCache` | GET | 200: `status` (none/undetected/unformatted/idle/transferring/queued/recording/disabled), `remainingRecordingTime` seconds, `transferringDevice` |
| `/transports/0/recordCache/enabled` | GET/PUT | 200/204 — record cache enabled flag (no effect if unsupported/uninstalled/unformatted) |
| `/transports/0/record/spillOrder` | GET | 200: `devices[]` with `deviceName` in spill order |
| `/transports/0/record/spillToNewFile` | POST | 204 — spill to new file on active media |
| `/transports/0/record/spillToNextDevice` | POST | 204 — spill to next media device (or active if order empty) |

Note the manual's own quirks: `PUT /transports/0/stop` and `PUT /transports/0/play` are documented as deprecated in favor of POST; the `GET /transports/0/stop` and `/play` endpoints return bare booleans (stop = not moving; play = Output mode with non-zero speed).

---

## 18. Transport: input, clip, filename, trigger (REST pp. 8–11)

| Endpoint | Verb | Notes |
|---|---|---|
| `/transports/0/inputVideoFormat` | GET | 200: object \| null — `name` (e.g. 1920x1080p29.97), `frameRate` (23.98…120), `height`, `width`, `interlaced`; null when no input signal |
| `/transports/0/supportedInputVideoSources` | GET | 200: array — SDI, 4xSDI, HDMI, Component, Composite |
| `/transports/0/inputVideoSource` | GET | 200: current source string |
| `/transports/0/inputVideoSource` | PUT | param `inputVideoSource` → 204 / 400 invalid or unsupported |
| `/transports/0/clip` | GET | 200: object \| null — `clipUniqueId` int, `filePath` (relative to mount root), `fileSize` bytes, `codecFormat{codec,container}`, `videoFormat{name,frameRate,height,width,interlaced}`, `startTimecode`, `durationTimecode`, `frameCount` |
| `/transports/0/record/filenameConfiguration` | GET | 200: `filenamePrefix` (1–127 chars, HFS+/exFAT-safe), `appendTimestamp` bool (appends `_YYMMDDHHMM`) |
| `/transports/0/record/filenameConfiguration` | PUT | → 200 applied / 400 invalid |
| `/transports/0/record/trigger` | GET | 200: `recordTrigger` — **None, VideoStartStop, TimecodeRun** |
| `/transports/0/record/trigger` | PUT | → 200 applied |

## 19. System API (REST pp. 11–13)

- `GET /system` → 200: `codecFormat{codec,container}` + `videoFormat{...}` — only values the device supports/implements.
- `GET /system/product` → 200: `deviceName` (as shown in Setup), `productName`, `softwareVersion`.
- `GET /system/supportedCodecFormats` → 200: `codecs[]` of `{codec, container}`.
- `GET /system/codecFormat` → 200: current `{codec, container}`.
- `PUT /system/codecFormat` → 204 / 400. Caveats from the manual:
  - Some codecs play back but cannot be recorded to (e.g. H.264 in MOV) — omit `container` when setting such codecs.
  - Timeline-playback products: any codec within a family can be chosen; the timeline fills with all compatible clips of that family.
  - **H.264 and H.265 do not preserve the exact recorder configuration**: a clip recorded as H.264:High is reported as H.264:Medium in `GET /clips`.
- `GET /system/videoFormat` → 200: current system video format — the timeline format (`GET /timelines/0/videoFormat`) or the input format, depending on transport mode.

---

## 20. System API, continued (REST pp. 14–15)

- `PUT /system/videoFormat` — **deprecated**; prefer `PUT /timelines/0/videoFormat`. Params `name`, `frameRate`, `height`, `width`, `interlaced` → 204 / 400 / **409 operation unsupported in current state**.
- `GET /system/supportedVideoFormats` → 200: `formats[]` objects.
- `POST /system/reboot` → 204 rebooting immediately / 409 not possible in current state.
- `GET /system/uptime` → 200: `uptimeSeconds`.
- `PUT /system/identify` → param `enabled` bool → 204. **"If set to true, will exit identify mode after 10 seconds."**

## 21. Media API (REST pp. 15–19)

- `GET /media/workingset` → 200: `size` (fixed working-set size), `workingset[]` with `index`, `activeDisk`, `volume`, `deviceName` (null when slot empty), `remainingRecordTime` (s, current codec/format), `totalSpace` bytes, `remainingSpace` bytes, `clipCount`.
- `GET /media/active` → 200: `workingsetIndex`, `deviceName`; **204 when no media is active**.
- `PUT /media/active` → param `workingsetIndex` → 204 / 400 not possible in current state.
- `GET /media/devices/doformatSupportedFilesytems` (manual's spelling) → 200: array, e.g. `['ExFAT','HFS']`.
- `GET /media/devices/{deviceName}` → 200: `state` — **None, Scanning, Mounted, Uninitialised, Formatting, RaidComponent**; 400 invalid device name / 404 not found.
- `GET /media/devices/{deviceName}/doformat` → 200 prepare: returns `deviceName` + `key` (format key for the PUT; **key cannot be reused after a successful format**); 400 cannot format / 404.
- `PUT /media/devices/{deviceName}/doformat` → params `key`, `filesystem`, `volume` → 204 format successful / 400 invalid / 404.
- `GET /media/external` → 200: `devices[]` with `volume`, `deviceName`, `remainingRecordTime`, `totalSpace`, `remainingSpace`, `clipCount` — usable as `deviceName` in all other endpoints.
- `GET /media/external/selected` → 200: `selected` object \| null; 404 none selected.
- `PUT /media/external/selected` → param `selected.deviceName` → 204.
- `GET /media/nas/discovered` → 200: `hosts[]` with `hostName`, `friendlyName`, `ip`.

---

## 22. NAS bookmarks via REST (REST pp. 20–22)

- `GET /media/nas/bookmarks` → 200: `bookmarks[]` of `{url}`.
- `POST /media/nas/bookmarks` → params `url` (required), `username` (default `guest`), `password` (default `""`) → 204 / 400.
- `GET /media/nas/bookmarks/{url}` → 200 `{url}`; 404 not found. **Slashes in `{url}` must be percent-encoded as `%2F`.**
- `PUT /media/nas/bookmarks/{url}` → create/update bookmark with `username`/`password` → 204 / 400.
- `DELETE /media/nas/bookmarks/{url}` → 204.
- `GET /media/nas/selected` → 200: `selected` object \| null with `url`.
- `PUT /media/nas/selected` → param `selected` object \| null (**null clears the selection**) → 204 / 400 invalid / **409 cannot set or clear in this state**.

## 23. Timeline API (REST pp. 22–25)

- `GET /timelines/0` → 200 playback timeline: `clips[]` with
  - `clipUniqueId` (int; same clip added twice shares the id),
  - `frameCount` (frames on timeline),
  - `durationTimecode` (**differs from the `/clips` duration when `clipIn`/`frameCount` were specified at add time**),
  - `clipIn` (frame offset into the on-disk clip; 0 = first frame of clip on disk),
  - `inTimecode` (= clip start timecode + `clipIn` frames),
  - `timelineIn` (0-based timeline position; 0 = first frame of timeline),
  - `timelineInTimecode`.
  404 when no timeline/disk available.
- `DELETE /timelines/0` → **deprecated**; use `POST /timelines/0/clear` (204).
- `POST /timelines/0` → add clips: `insertBefore` (0 = beginning; omitted = end) + `clips` as objects `{clipUniqueId, clipIn?, frameCount?}` (cropping supported) or bare integer ids → 204.
- `POST /timelines/0/add` → **deprecated**; use `POST /timelines/0`; appends one or many `clipUniqueId`s to the end → 204.
- `POST /timelines/0/clear` → 204.
- `DELETE /timelines/0/clips/{timelineClipIndex}` → remove 0-based timeline clip index → 204.
- `GET /timelines/0/playRange` → 200: `playRange` object \| null with `timelineIn`, `timelineOut` (0-based frame numbers; null = whole timeline).

---

## 24. Timeline: play range, formats, rebuild (REST pp. 26–28)

- `PUT /timelines/0/playRange` → param `playRange` object \| null (**null clears; plays whole timeline**) with `timelineIn`, `timelineOut` (0-based frames) → 204.
- `POST /timelines/0/playRange/clear` → 204.
- `GET /timelines/0/videoFormat` → 200: `videoFormat` object \| null (null when no timeline): `name`, `frameRate`, `height`, `width`, `interlaced`.
- `PUT /timelines/0/videoFormat` → 204 / 400 invalid / **409 cannot be changed at this time**.
- `GET /timelines/0/defaultVideoFormat` → 200: default standard object.
- `PUT /timelines/0/defaultVideoFormat` → 204 / 400 invalid or unsupported.
- `POST /timelines/0/rebuild` → 204 — **rebuilds the timeline with default rules according to the default standard**.

## 25. Clips list and audio API (REST pp. 28–31)

- `GET /clips` → 200: clips on the **active disk**: `clipUniqueId`, `filePath` (relative to mount root), `fileSize`, `codecFormat{codec, container}`, `videoFormat{name, frameRate, height, width, interlaced}`, `startTimecode`, `durationTimecode`, `frameCount`. **404 when there is no active disk.**
- `GET /clips/devices/{deviceName}` → same per specified media device; 400 device not found / 500 failed to get clip info.
- `GET /audio/supportedRecordFormats` → 200: `supportedRecordFormats[]` with `format{codec: PCM|AAC, numChannels: 2,4,8,16,32,64}` and `available` (compatible with current recording configuration and video format).
- `GET /audio/recordFormat` → 200: configured `{codec, numChannels}`.
- `PUT /audio/recordFormat` → 204 / 400 invalid / 409 failed to set.
- `GET /monitoring/display` → 200: `displays[]`, e.g. `['LCD1','SDIA','HDMI']`.

---

## 26. Monitoring API (REST pp. 31–37)

Per-display helpers (display names from `GET /monitoring/display`), each GET returns `{enabled}` (or settings), PUT applies, with 404 unknown display / 400 invalid input / 422 unable to process:

- `/monitoring/{displayName}/cleanFeed` — clean feed enable.
- `/monitoring/{displayName}/displayLUT` — display LUT enable.
- `/monitoring/{displayName}/zebra` — zebra enable.
- `/monitoring/{displayName}/focusAssist` and global `/monitoring/focusAssist` — focus assist; settings `{mode: Peak|ColoredLines, color: Red|Green|Blue|White|Black, intensity: 0–100}`.
- `/monitoring/{displayName}/frameGuide` — frame guide enable (204/422).
- `/monitoring/frameGuideRatio` (GET/PUT) — ratio string e.g. `4:3`; presets at `/monitoring/frameGuideRatio/presets` → `['4:3','16:9','2.35:1']`.
- `/monitoring/{displayName}/frameGrids` — frame grids enable.

Relevance to multi-deck control: none directly; useful for field monitoring workflows.

---

## 27. Monitoring API, continued (REST pp. 38–40)

- `PUT /monitoring/{displayName}/frameGrids` → 204 / 422.
- `GET`/`PUT /monitoring/frameGrids` (global) → `frameGrids` array; values: **Thirds, Crosshair, Dot, Horizon**; 400 (check number/values), 422.
- `GET`/`PUT /monitoring/{displayName}/falseColor` → enabled; 404 / 204 / 422.
- `GET /monitoring/zebra` → `{highlight: {level}}`; `PUT /monitoring/zebra` → 204 / 400 / **500**.
- `GET /monitoring/supportedZebraLevels` → `levels`, e.g. `[40, 75, 100]`.
- `GET /event/list` → 200: `events[]` — the list of events subscribable via the websocket API.

## 28. Notification websocket — 1.0.0 (REST pp. 41–43)

A websocket service that notifies subscribers of device state changes.

**Subscribe message (user → device)**: `{ data: { action, properties[], values? }, type, id? }` where `action` ∈ `subscribe`, `unsubscribe`, `listSubscriptions`, `listProperties`, `websocketOpened`; `properties[]` are **REST-style property paths** — predefined enum or wildcard string. Predefined set:
`/media/workingset`, `/media/active`, `/system`, `/system/codecFormat`, `/system/videoFormat`, `/timelines/0`, `/timelines/0/videoFormat`, `/transports/0`, `/transports/0/stop`, `/transports/0/play`, `/transports/0/playback`, `/transports/0/record`, `/transports/0/timecode`, `/transports/0/timecode/source`, `/transports/0/clipIndex`, `/transports/0/inputVideoSource`, `/transports/0/inputVideoFormat`, `/media/external`, `/media/external/selected`, `/media/nas/discovered`, `/media/nas/bookmarks`.

**Response message (device → user)**: same envelope with `data.success` bool and `data.values` object (property → JSON value); `.id` optional echo for message tracking.

**Event message (device → user, push)**: `data.action: "propertyValueChanged"`, `data.property` (one of the paths above), `data.value` (the new JSON value), `type: "event"`.

Per-property event value JSON mirrors the corresponding GET response schemas (e.g. `/media/workingset` → `{size, workingset[]…}`; `/media/active` → `{workingsetIndex, deviceName}`; `/system` → `{codecFormat{…}, videoFormat}`; `/system/codecFormat` → `{codec, container}`).

**Design implication**: the REST world's equivalent of the Ethernet protocol's `notify:` channels is this websocket subscription — one connection per deck, subscribe to `/transports/0` (+ `/playback`, `/timecode`) and receive pushes on every state change.

---

## 29. Manual front matter and worked example (Ethernet manual pp. 1–2)

- Cover: "December 2024 Developer Information — HyperDeck Ethernet Protocol"; applies to HyperDeck Extreme, HyperDeck Shuttle, HyperDeck Studio.
- Intro: "text based protocol accessed by connecting to TCP port 9993 on HyperDeck models that have a built in Ethernet connection"; connect from Terminal (Mac) or PuTTY (Windows); **"The Protocol preamble will appear"** — the manual itself confirms the `500 connection info:` preamble on connect.
- The manual's own worked example (play 7 clips from clip number 5 onwards):
  1. `playrange set: clip id: 5 count: 7`
  2. `play` — clips 5 through 11 play back
  3. `playrange clear`
  4. `quit`
- The p. 2 command table opens with: `help` / `?`, `commands`, `device info`, `disk list`, `disk list: slot id: {n}`, `disk list: device: {device}` (**"device" and "slot id" parameters are mutually exclusive in all commands**; USB/network devices can be queried without being active), `quit`, `ping`, `preview: enable:`, `play`.

## 30. WebSocket event value schemas (REST pp. 44–47)

The last four pages enumerate the JSON value returned in `propertyValueChanged` events for each subscribable property, mirroring the matching GET response schemas:
`/timelines/0` (clips array with clipUniqueId/frameCount/durationTimecode/clipIn/inTimecode/timelineIn/timelineInTimecode), `/transports/0` (`mode`), `/transports/0/stop` (bool), `/transports/0/play` (bool), `/transports/0/playback` (`type`, `loop`, `singleClip`, `speed`, **`position` in video frames**), `/transports/0/record` (`recording`), `/transports/0/timecode` (`display`, `timeline`), `/transports/0/timecode/source`, `/transports/0/clipIndex`, `/media/external`, `/media/external/selected`, `/transports/0/inputVideoSource`, `/transports/0/inputVideoFormat`, `/timelines/0/videoFormat`, `/media/nas/discovered`, `/media/nas/bookmarks`.
No endpoints beyond those in §28; these pages only document the event payloads.

## 31. Coverage statement

All 25 pages of `HyperDeckEthernetProtocol.pdf` and all 47 pages of `RESTAPIForHyperDeck.pdf` were rendered (110 DPI) and read page-by-page on 2026-12-05. Everything above is transcribed from those primary sources. Claims that could not be verified from the PDFs (exact per-firmware command availability, hardware TC-chaining behavior) are flagged in §11–§12 and should be validated on real hardware.

## 32. Empirical probe: HyperDeck Studio HD Mini at 192.168.10.153 (software 8.5.2), 2026-12-05

> **Update 2026-12-06:** Deep empirical testing followed this initial probe — timed recordings, the full record→rewind→jog→play workflow, and 200+ point positioning sweeps on both control planes. Those findings (the verified positioning model, protocol/server quirks like the REST chunked-body hang and Ethernet watchdog behavior, timecode relationships, and the resulting controller rules) are compiled in **`docs/empirical-findings.md`**. This document remains the protocol reference (what the manuals say); the findings doc holds observed device behavior, which sometimes differs. Raw logs: `docs/record-test-results.md`, `docs/workflow-test-results.md`.

Read-only probe (no transport/record commands). Confirms and extends the manual findings on real hardware.

**Identity / state (Ethernet protocol, TCP 9993):**
- Preamble confirmed: `500 connection info:` with `protocol version: 1.18`, `model: HyperDeck Studio HD Mini`.
- `device info`: unique id `7c2e0d19cc1b`, slot count 3, **software version 8.5.2**, name "Wide Recorder".
- `transport info`: status `preview`, speed 0, slot `sd1` mounted (`UNTITLED`), clip 1, video 1080p30, dynamic range Rec709, **`reference locked: false`**, timecode 00:00:01:19.
- `slot info`: 236.7 GB free of 255.9 GB, recording time 69276 s, not blocked.
- `disk list`: 16 clips (15× "Playoff Match N.mp4" 1080p60 ~3:15 H.264 + `HyperDeck_0001.mp4` 1080p30 1:20); timeline holds 1 clip (`clips count: 1` counts *timeline* clips, not disk clips).
- `configuration`: **`timecode input: external`**, `timecode output: clip`, `record trigger: none`, `reference source: auto`, `genlock input resync: false`, file format H.264Medium, audio AAC, record cache on, usb spill on, default standard 1080p5994.
- `remote info`: enabled true, override false. `notify`: **all channels false** (notifications off by default, as documented).
- Response codes seen live that extend the manual's tables: `215 uptime:` and `219 playrange info:`; `disk list`/`transport info` also carry a `device:` field not shown in the Dec-2024 manual examples.

**Ports:** 21 open (`220 Hello, Blackmagic FTP Server`), 80, 443, 9993, 5357 open; 22, 23, 8080 closed/filtered. **No SSH — reconfirmed on hardware.**

**REST API — the base path the manual never states:** Blackmagic's own RESTControlDemo sample builds `server_url = ${protocol}://${hostname}/control/api/v1` and `wsURL = ${wsProtocol}://${hostname}/control/api/v1/event/websocket`. The bare documented paths (`/system/product`) 404 on the deck's HTTP server (Werkzeug-style 404 page on ports 80 and 5357); with the prefix they work.

**Live REST results (port 80):**
- `GET http://192.168.10.153/control/api/v1/system/product` → 200 `{deviceName: "Wide Recorder", productName: "HyperDeck Studio HD Mini", softwareVersion: "8.5.2"}`
- `.../transports/0` → 200 `{mode: "InputPreview"}`; `.../transports/0/playback` → 200 `{loop:false, position:0, singleClip:false, speed:0.0, type:"Play"}`; `.../transports/0/timecode` → 200 `{display:"00:00:00:00", timeline:"00:00:01:19"}` (agrees with Ethernet `transport info`).
- `.../clips` → 200 full clip JSON (`clipUniqueId`, `codecFormat {codec: "H264:Medium", container: "MP4"}`, `filePath`, `fileSize`, `frameCount`, `videoFormat`).
- **Websocket** `ws://…/control/api/v1/event/websocket` → HTTP 101 handshake; after sending a masked-text `subscribe` frame for `/transports/0` and `/transports/0/playback`, an event/response frame (99 bytes) arrived. The notification websocket is live.
- Sample demo also spells the format endpoint `/media/devices/doformatSupportedFilesystems` (manual's "Filesytems" is a typo).

**Port 443 anomaly:** TCP connects, but TLS requests time out for every client tried (plain IP, and with a fake SNI hostname), with the correct `/control/api/v1` prefix included. On this deck/firmware, HTTPS is open but not serving; **use port 80 for REST** (or investigate the deck's "network security" option). Unresolved.

**Version answer:** the deck runs 8.5.2 and REST works; community changelogs place the REST API's arrival at **8.4 (12 Apr 2024)** — the release that added network record/playback, NTP, HTTP/S file browsing and the network security option — with 8.4.1 on 18 Jul 2024; the formal REST manual was published 23 Dec 2024. The Ethernet protocol predates all of this (protocol version 1.18 here).

## 33. Integration: mapping the four multi-deck operations

| Operation | Ethernet protocol (TCP 9993) | REST API (HTTPS) |
|---|---|---|
| Record on all decks | fan-out `record` (or hardware record trigger; `configuration: record trigger: recordbit/timecoderun` makes record TC/video-driven) | fan-out `POST /transports/0/record` |
| Stop on all decks | fan-out `stop` | fan-out `POST /transports/0/stop` |
| Set playback position by timecode | `goto: timecode: HH:MM:SS:FF` (NDF; one param pair) | `PUT /transports/0/playback` with `position` in frames (convert TC→frames via frame rate); read back with `GET /transports/0/timecode` |
| Start playback at timecode | `play: timecode: <TC>` (or `goto: timecode:` then `play`) | `PUT /transports/0/playback` (position) then `POST /transports/0/play` |
| Verify fan-out state | `transport info` → `208` (incl. `reference locked`), async `508/502/510/511`, `notify:` channels | `GET /transports/0*`, websocket `propertyValueChanged` on `/transports/0*` subscriptions |

Sync backbone (both plans): chained master deck generating TC + reference to all slaves (`configuration: timecode input: external`, `configuration: reference source:`, `genlock input resync:`), one DF/NDF policy family-wide, identical firmware; monitor `reference locked` per deck to prove the chain is locked before a take. **[Correction 2026-12-23 — this advice is disproven: `reference locked` is a genlock indicator, not a TC indicator (it read false throughout a perfectly TC-synced rack — handoff.md Update 2026-12-07; hyperdeck-plan.md §2). Chain TC sync is proven by the pre-take lockstep sample, findings §11/§12; see the §13 correction.]**
