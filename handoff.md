# HyperDeck Multi-Deck Control — Project Handoff

**Written:** 2026-12-06 · **Status:** research complete, implementation not started · **Handoff from:** an abandoned DSH session

You are taking over a project to design (and later build) a controller that operates a rack of 4–8 Blackmagic Design HyperDeck recorders: start/stop recording on all decks with one command, and play back synchronized footage by timecode. Read this file first, then read `bmd-hyperdeck.md` (the full protocol reference distilled from both official manuals). Everything below is verified unless marked otherwise.

---

## 1. Mission (the user's exact requirements)

1. **Record-all:** one command starts recording on 4–8 decks (4–8 channels).
2. **Stop-all:** one command stops them all.
3. **Seek:** one command sets each deck's playback position to a timecode.
4. **Play-at-TC:** one command starts playback at a specific timecode, synchronized across decks.

The user asked for a **plan first, no implementation yet**. The design phase is done (see §5); the next step is agreeing on the timecode architecture and then prototyping on one deck.

## 2. What is already done

- Both Blackmagic developer manuals were downloaded, rendered page-by-page, and read in full:
  - `HyperDeck Ethernet Protocol` (25 pages, December 2024)
  - `REST API for HyperDeck` (47 pages, December 2024)
  - Copies: `docs/HyperDeckEthernetProtocol.pdf`, `docs/RESTAPIForHyperDeck.pdf`
- The complete distilled reference is **`bmd-hyperdeck.md`** (32 sections: connection semantics, every command/endpoint, response codes, notifications, sync notes, and an empirical probe section §32).
- A **live deck was probed read-only** at `192.168.10.153` (details in §4). Both control planes were exercised: the Ethernet text protocol on 9993 and the REST API on port 80 under `/control/api/v1` (the base path the manual omits; discovered from Blackmagic's RESTControlDemo sample).
- A **side project** was completed: the `pdf-reader` DSH tool (see §10) — not required for the HyperDeck work, but the outcome of reading the manuals.
- **No controller code exists yet.** No files have been written beyond the reference doc, probe scripts, and docs in this folder.

## 3. Protocol facts that drive the design (condensed)

Full detail in `bmd-hyperdeck.md`; these are the load-bearing ones:

**Ethernet protocol (TCP 9993)** — the mature control plane:
- On connect the deck sends a `500 connection info:` preamble (`protocol version`, `model`) **before accepting commands** — read it first.
- Limited concurrent clients; excess clients get `120 connection failed`. Hold one persistent socket per deck.
- Line-oriented text. Timecodes are **non-drop-frame `HH:MM:SS:FF`**.
- **`goto: timecode: <TC>`** seeks within the timeline (only one parameter pair per goto).
- **`play: timecode: <TC>`** starts playback from a timecode in a single command (or `goto` then `play`).
- `playrange set: in: <TC> out: <TC>` bounds playback; `playrange clear` resets.
- `transport info` returns state incl. **`reference locked: {true/false}`** and the current `timecode`.
- `notify: transport/slot/remote/configuration/timeline position/...: true` enables async 5xx pushes (all **off by default**).
- `watchdog: period: <s>` — the deck drops silent clients; **period ≤ 0 disables the watchdog**.
- `remote: enable: true` required for remote control; `remote: override: true` is per-connection only.
- Multi-line `authenticate:` exists (username/password) — only needed if the deck is password-protected (it wasn't on the probed deck).
- `commands` returns an XML capability list per deck — **use it for firmware feature detection** instead of assuming.
- Configuration levers for sync: `configuration: timecode input: {external/embedded/...}`, `timecode output:`, `timecode preference: {dropframe/nondropframe}`, `reference source: {auto/input/external}`, `genlock input resync:`, and **`record trigger: {none/recordbit/timecoderun}`** (record can be triggered by record bit or timecode run).
- `215 uptime:` and `219 playrange info:` responses exist live (not in the manual's tables).

**REST API (HTTP port 80)** — newer, JSON:
- Base path is **`/control/api/v1`** (e.g. `http://<ip>/control/api/v1/system/product`). The bare documented paths 404.
- `PUT /transports/0/playback` with **`position` in video frames** (frame-accurate seek); `GET /transports/0/timecode` returns `display` and `timeline` strings.
- Notification websocket at `ws://<ip>/control/api/v1/event/websocket` (subscribe → `propertyValueChanged` events).
- REST appeared in HyperDeck software **8.4 (12 Apr 2024)**; the probed deck runs 8.5.2.

**Hardware sync (from Blackmagic's multicam docs):** stack the decks; one master deck generates timecode + video reference and loops them to all slaves (TC + ref loop-through), so recorded clips are frame-aligned even if software `record` commands land at slightly different instants. Plus/Pro models have loopable remote outputs for one-button physical record start.

## 4. The live deck (read-only probe, 2026-12-05)

| Fact | Value |
|---|---|
| Address | `192.168.10.153` |
| Model | HyperDeck Studio HD Mini |
| Name / unique id | "Wide Recorder" / `7c2e0d19cc1b` |
| Software / protocol | **8.5.2** / protocol version 1.18 |
| Slots | 3; slot 1 (`sd1`, volume `UNTITLED`) mounted, 236.7 GB free of 255.9 GB |
| Media | 16 clips: 15× "Playoff Match N.mp4" (1080p60, ~3:15, H.264) + `HyperDeck_0001.mp4` (1080p30, 1:20) |
| Transport | `preview` / stopped, timeline has 1 clip |
| Timecode | display `00:00:00:00`, timeline `00:00:01:19` |
| Config | timecode input **external**, output clip, record trigger none, reference source auto, genlock resync false, remote **enabled**, notify **all off** |
| Sync state | **`reference locked: false`** — no external TC/ref locked at probe time |
| Ports | 21 (FTP, `220 Hello, Blackmagic FTP Server`), 80 (HTTP/REST), 443 (**open but TLS dead**), 9993 (protocol), 5357 (Werkzeug HTTP, 404s); 22/23/8080 closed — **no SSH** |

Operational note: the deck shows uptime resets and sports-match clips — it appears to be **in production use**. Treat it as live equipment: no record/play/stop on it without the owner's explicit permission.

Caveat: this is one deck and one model. The fleet's models/firmware are unknown; run the probe loop against each before assuming behavior.

## 5. Proposed architecture (the plan that was delivered)

- **Phase 0 — Timecode architecture (the only hard decision).** Pick a single TC source for the rack: chained master deck (TC + reference loop-through) or external LTC/genlock into all decks. Configure every deck identically: `timecode input`, `timecode preference` (one DF/NDF policy family-wide), same firmware. Without this, "play at timecode X" means different things on different decks.
- **Phase 1 — Controller service.** Small daemon (Python or Node; both fine): one persistent connection per deck to 9993; read `500 connection info:`; keep the watchdog alive; reconnect and re-sync on drop; expose `record-all`, `stop-all`, `seek <TC>`, `play-at <TC>`; **fan out in parallel, then verify** via `transport info` / notifications and only report success when all decks agree. REST websocket is an alternative verification channel.
- **Phase 2 — Playback sync semantics.** `seek` = `goto: timecode:` verified. `play-at` = `goto: timecode:` (+ optional `play`) or single-command `play: timecode: <TC>`. Be honest about limits: playback **start instant** jitters by command latency across decks; there is no hardware play trigger. Mitigations: (a) recorded files are TC-aligned regardless, so post-production sync is exact; (b) pre-arm each deck with `playrange` in-point at the target TC so a late `play` still starts at the right frame.
- **Phase 3 — Hardware complement.** If Plus/Pro models: loop remote outputs for a frame-exact record trigger; use TC/reference chaining as the sync backbone; software orchestrates around the hardware trigger.
- **Phase 4 — Media egress.** FTP (port 21) for pulling clips; `disk list` / `slot info` to enumerate.

## 6. Open questions (must be settled with the user)

1. **Models in the rack** — HD Mini / Studio HD Plus / 4K Pro / Extremes? Determines remote-output loop and 4K/8K formats.
2. **Timecode source** — chained master deck vs external LTC/genlock box.
3. **Required sync tightness for playback** — is frame-aligned *recording* enough (post-synced), or must live multi-deck playback start frame-exactly? The latter is the hardest requirement and may need hardware help.
4. **Controller language/host** — no preference recorded; Python is the natural default.
5. **Is the 192.168.10.153 deck the target or just a test unit?** It is in production use.

## 7. Recommended next actions (in order)

1. Read `bmd-hyperdeck.md` (at minimum §2, §6, §11, §32).
2. Probe the actual fleet read-only (adapt `probes/probe.js`): capture model, firmware, config, `reference locked`, ports for every deck.
3. Decide Phase 0 with the user; write down the config baseline as an acceptance checklist.
4. Build the controller skeleton with a **dry-run mode**: connection pool, preamble handling, watchdog keeper, fan-out, verification. Run dry-run against the live deck first (read-only commands only).
5. With the owner present, validate `goto: timecode:` + `play` semantics on one deck (expect minor per-firmware differences).
6. Measure playback start jitter across two decks; try the `playrange` pre-arm mitigation.
7. Only then consider the hardware remote-loop path and FTP egress.

## 8. Cautions

- **Do not** issue record/stop/play on live decks without explicit permission — the probed unit is in production.
- **Do not** assume the REST API on 443: on the probed deck 443 accepts TCP but never completes TLS (tested with plain IP and fake SNI); use port 80 with the `/control/api/v1` prefix. 8.4+ is required for REST at all.
- **Do not** hardcode command support by firmware version — use the `commands` XML response per deck.
- **Do not** assume drop-frame: protocol timecodes are NDF `HH:MM:SS:FF`.
- Keep one persistent connection per deck; do not connect/disconnect per command (connection cap + `120 connection failed`).
- Notifications are off by default; enable only what you need and consume the 5xx pushes or poll `transport info`.
- If a deck's `remote` state is disabled, commands return `111 remote control disabled` — check `remote` first.

## 9. Environment / how to run things

- Project folder: `C:\Users\kevin\repos\hyperdeck`; reference doc `bmd-hyperdeck.md`; PDFs in `docs/`; probe scripts in `probes/`.
- Node.js v26 is available on this machine; `node probes/probe.js 192.168.10.153` runs the full read-only probe (ports → Ethernet queries → REST probes).
- `node probes/probe2.js 192.168.10.153` exercises REST `/control/api/v1` and the websocket handshake.
- Quick PowerShell read-only snippet:
  ```powershell
  $c = New-Object Net.Sockets.TcpClient('192.168.10.153', 9993)
  $s = $c.GetStream(); Start-Sleep -Milliseconds 600
  $b = New-Object byte[] 8192
  $n = $s.Read($b,0,8192); [Text.Encoding]::ASCII.GetString($b,0,$n)   # preamble
  $cmd = [Text.Encoding]::ASCII.GetBytes("device info`n")
  $s.Write($cmd,0,$cmd.Length); Start-Sleep -Milliseconds 600
  $n = $s.Read($b,0,8192); [Text.Encoding]::ASCII.GetString($b,0,$n)   # 204 device info
  $c.Close()
  ```
- REST: `Invoke-RestMethod http://192.168.10.153/control/api/v1/system/product` (verify reachability before building on it).
- `probes/test-pdf-reader.mjs` is a harness for the pdf-reader tool (paths inside are absolute to the old workspace — adjust or ignore).

## 10. Side project delivered: dsh-pdf-reader

- Location: `C:\Users\kevin\repos\dshtools\dsh-pdf-reader\` — a dependency-free DSH tool bundle (`@local/dsh-tool-pdf-reader`) that extracts PDF text page-by-page using only Node built-ins.
- Installed into the `web` DSH profile via `link:` spec; tool name `pdf-reader`, params `{input, pages?}`.
- Validated on both manuals: 25/25 and 47/47 pages in ~25–30 ms, correct text.
- The dshtools repo (its README/INSTALL.md) was updated; **changes are uncommitted** at handoff time. `install.ps1` auto-discovers any folder whose package.json declares `dsh.bundle`, so no script edits were needed.
- Related lesson: an earlier session died with HTTP 400 "43 image placeholders but 42 image inputs" after rendering many PDF pages as images. Prefer `pdf-reader` text extraction over render-to-image in this project; if rendering images, keep the count modest.

## 11. Artifact inventory

| Path | What it is |
|---|---|
| `bmd-hyperdeck.md` | Full protocol reference (32 sections, both manuals + live probe) — **required reading** |
| `docs/HyperDeckEthernetProtocol.pdf` | Official Ethernet protocol manual (25 pp., Dec 2024) |
| `docs/RESTAPIForHyperDeck.pdf` | Official REST API manual (47 pp., Dec 2024) |
| `probes/probe.js` | Read-only probe: port scan, FTP banner, 9993 queries, REST bare-path probes |
| `probes/probe2.js` | REST `/control/api/v1` GETs + websocket handshake probe |
| `probes/test-pdf-reader.mjs` | Offline test harness for the pdf-reader tool |
| `C:\Users\kevin\repos\dshtools\dsh-pdf-reader\` | The pdf-reader DSH bundle (index.js, package.json, cordis.patch.yml, locale, icon) |

## 12. Appendix — the four operations mapped to both protocols

| Operation | Ethernet (9993) | REST (HTTP 80, `/control/api/v1`) |
|---|---|---|
| Record all | fan-out `record` (or `configuration: record trigger: recordbit/timecoderun` + hardware trigger) | fan-out `POST /transports/0/record` |
| Stop all | fan-out `stop` | fan-out `POST /transports/0/stop` |
| Seek by TC | `goto: timecode: HH:MM:SS:FF` (NDF) | `PUT /transports/0/playback` with `position` in frames |
| Play at TC | `play: timecode: <TC>` (or `goto` + `play`) | `PUT /transports/0/playback` (position) then `POST /transports/0/play` |
| Verify | `transport info` (`208`, incl. `reference locked`), `notify:`/5xx pushes | `GET /transports/0*`, websocket `propertyValueChanged` |

Winning combination for the design as it stands: **Ethernet protocol for the control plane** (mature, complete, verified live) with **hardware TC/reference chaining for sync**, and REST/websocket as an optional status/event layer once firmware ≥ 8.4 is guaranteed fleet-wide.
