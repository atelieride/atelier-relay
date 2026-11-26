# Atelier Remote protocol, version 1

Atelier Remote lets the Atelier iOS app use the Atelier running on a computer: list its projects and sessions, attach
to a terminal, type into it, start new sessions. Three parties take part:

- **Host**: Atelier on the computer (Electron main process).
- **Device**: the Atelier iOS app.
- **Relay**: a WebSocket service that forwards opaque bytes between them. It never sees plaintext: every byte between
  device and host is end-to-end encrypted with the Noise protocol. A malicious relay can drop, delay or reorder
  traffic (denial of service) but cannot read it, alter it undetected, or impersonate either side.

The host never accepts inbound connections: it dials out to the relay, like the device.

All binary values in JSON and URLs are **base64url without padding** (RFC 4648 §5). All JSON is UTF-8.

## 1. Identities

| Name | What | Where it lives |
|---|---|---|
| `roomSecret` | 32 random bytes, the host's proof of owning its room on the relay | Host only, encrypted at rest |
| `roomId` | `b64url(SHA-256("atelier-room-v1" ‖ roomSecret))` (43 chars) | Host, relay, paired devices |
| `hostStatic` | X25519 key pair, the host's Noise identity | Host only (private), devices pin the public key |
| `deviceStatic` | X25519 key pair, the device's Noise identity, generated on the device | Device Keychain (private, this device only); host allowlist (public) |

The host generates `roomSecret` and `hostStatic` the first time remote access is enabled. Removing the identity
("Reset" in Atelier's settings) unpairs every device.

## 2. Pairing code

- 12 symbols of Crockford base32 (`0123456789ABCDEFGHJKMNPQRSTVWXYZ`), 60 bits from a CSPRNG.
- Shown as three groups of four: `7K4Q-9MXD-2HTR`.
- Input normalisation (device): uppercase; drop spaces and `-`; map `O`→`0`, `I`→`1`, `L`→`1`; anything else outside
  the alphabet, or a length other than 12, is invalid.
- Key derivation, identical on both sides:
  `dk = PBKDF2-HMAC-SHA256(password = the 12 normalised ASCII symbols, salt = "atelier-pair-v1", iterations = 100000, length = 64)`
  - `lookup = b64url(dk[0..32])`: the name under which the relay finds the host for this code.
  - `psk = dk[32..64]`: the Noise pre-shared key of the pairing handshake.
- A code lives **5 minutes** and is **single use**. The host invalidates it after a successful pairing, after 5 failed
  pairing handshakes, when its pairing sheet closes, or when it expires; the sheet shows a fresh code by itself.

Why 60 bits and a slow KDF: the relay sees `lookup`, and an active relay sees one handshake attempt. Either lets it test
code guesses offline, one PBKDF2 per guess: about 2^76 SHA-256 compressions for the whole space, far beyond what
anyone can spend in the 5-minute life of a code.

## 3. QR code

The QR code is a URL:

```
atelier://pair?v=1&c=<code, 12 symbols>&r=<relay base URL, percent-encoded>&k=<b64url hostStatic public key>&n=<host name, percent-encoded>
```

- `c` is the same code the sheet shows as text.
- `r` lets a host use a relay other than the app's default (self-hosting, local development).
- `k` pins the host: after the handshake the device aborts unless the host's static key equals `k`. Pairing by QR is
  therefore safe even against unlimited computing power; pairing by typed code relies on §2.
- Release builds of the app accept only `https` relays. Debug builds also accept `http` to `localhost`, `127.0.0.1`,
  `::1` and private (RFC 1918 / ULA) addresses.

## 4. Relay

Base URL, e.g. `https://relay.useatelier.dev` or `http://localhost:8787`. WebSocket endpoints (`ws(s)://` + path):

| Path | Who | Notes |
|---|---|---|
| `GET /v1/host/{roomId}` | host | must authenticate first (below) |
| `GET /v1/device/{roomId}` | paired device | reconnects |
| `GET /v1/pair/{lookup}` | device pairing | `404` (no upgrade) when no live offer has that lookup |
| `GET /v1/health` | anyone | plain `200 ok`, no WebSocket |

Path parameters are 43-char base64url strings; anything else is `400`.

### 4.1 Host connection

1. After the upgrade the host's first message must be the text frame
   `{"t":"auth","secret":"<b64url roomSecret>"}` within 10 s. The relay checks
   `roomId == b64url(SHA-256("atelier-room-v1" ‖ secret))`; on failure it closes with `4401`.
2. The relay answers `{"t":"ready"}`, then one `open` per device already waiting:
   `{"t":"open","ch":N,"kind":"device"}` or `{"t":"open","ch":N,"kind":"pair","lookup":"…"}` (the offer the device
   came through, so the host knows which code's prologue and psk to use).
3. A newer authenticated host connection for the same room replaces the older one, which is closed with `4409`.

Host → relay text frames:

| Frame | Meaning |
|---|---|
| `{"t":"offer","lookup":"…","ttl":S}` | make `lookup` resolve to this room for `S` seconds (1…300). At most 2 live offers per room; a third replaces the oldest. |
| `{"t":"withdraw","lookup":"…"}` | remove an offer now |
| `{"t":"close","ch":N,"code":C}` | close device channel `N` with close code `C` (4000…4999) |
| `{"t":"ping"}` | keep-alive; the relay answers `{"t":"pong"}` without waking any state |
| `{"t":"push","id":"…","to":"…","env":"sandbox"\|"production","k":"…","p":"…","c":"…"}` | send a push notification to a device (§7); `c` (collapse key) is optional |

Relay → host text frames: `ready`, `open` (above), `{"t":"closed","ch":N}` when a device channel ends, `pong`,
`{"t":"pushed","id":"…","status":S,"reason":"…"}` once per `push` (§7).

Binary frames in both directions carry device traffic: `[channel id, 4 bytes big-endian][payload]`.

### 4.2 Device connection

- `/v1/device/{roomId}` opens a channel of kind `device`; `/v1/pair/{lookup}` resolves the offer and opens a channel of
  kind `pair` in that room. The relay picks the channel id `N` (unsigned 32-bit, never reused within a room's life).
- The relay sends the device `{"t":"status","host":"online"|"offline"}` at once and whenever it changes. A device may
  wait for an offline host for up to 10 minutes (then `4408`). When the host comes online the relay sends it `open`.
- Binary frames from the device are forwarded to the host with the channel header, and vice versa without it.
- `{"t":"ping"}` → `{"t":"pong"}` as for the host.

### 4.3 Limits and close codes

- Binary payload ≤ 65535 bytes (one Noise message); text frames ≤ 1024 bytes from a device and ≤ 4096 bytes from
  the host (a `push` carries a sealed payload); anything larger closes with `4413`.
- At most 8 device channels per room (`4429` beyond). Traffic sent to the relay, per 10 s: a device connection at
  most 400 frames and 4 MiB; the host connection, which carries every channel, at most 4000 frames and 32 MiB
  (`4429` beyond). Per IP, new WebSocket upgrades are rate limited (`429` before the upgrade).
- The host coalesces terminal output (one `out` per terminal at most every ~16 ms) so a busy screen stays far below
  its budget.
- Unknown or malformed text frames close with `4400`.

| Code | Meaning |
|---|---|
| 4400 | malformed frame |
| 4401 | host authentication failed |
| 4404 | room or offer not found |
| 4408 | timeout (auth, or waiting for the host) |
| 4409 | replaced by a newer host connection |
| 4410 | closed by the host (`close` frame); the host's own code is passed through when in 4000…4999 |
| 4413 | frame too large |
| 4429 | too many channels or too much traffic |

### 4.4 What the relay keeps

Nothing about content. Live offers (`lookup` → room, with expiry) are the only state, and they expire within 5
minutes, plus the per-room push counters of §7. Push tokens and sealed payloads pass through without being stored.
Logs carry no payloads, no secrets, no lookups and no push tokens.

## 5. Secure channel (Noise)

Each device channel runs one Noise handshake, device as **initiator**, host as **responder**
([Noise spec rev. 34](https://noiseprotocol.org/noise.html)):

| Channel kind | Protocol name |
|---|---|
| `pair` | `Noise_XXpsk3_25519_AESGCM_SHA256` with `psk` from §2 |
| `device` | `Noise_XX_25519_AESGCM_SHA256` |

The cipher is AES-256-GCM with Noise's AESGCM nonce: 32 bits of zeros, then the 64-bit counter **big-endian**. (It is
AES-GCM rather than ChaCha20-Poly1305 because Electron's crypto, BoringSSL, has no ChaCha20-Poly1305 through
`createCipheriv`; both phones and computers have AES in hardware.)

- **Prologue**: `"atelier-remote-v1" ‖ 0x00 ‖ kind ‖ 0x00 ‖ id`, where `kind` is `pair` or `device` and `id` is the
  lookup or the roomId of the URL the device opened (ASCII). Both sides build it from what they know independently:
  the host from the channel kind the relay announced and its own offers/roomId.
- **Message 1** (device → host, `e`): payload empty.
- **Message 2** (host → device, `e, ee, s, es`): payload = host hello, JSON `{"v":1,"name":""}`. It goes before
  the host knows the device (anyone holding a roomId or a pairing lookup can start a handshake), so it says nothing of
  the computer: who it is comes in `welcome` (§6.1), once the device is let in. `name` stays, empty, for the first
  devices, which refuse a message 2 without it. A device ignores the payload's fields and takes an empty payload as
  the same. Earlier hosts sent `name`, `app` and `platform` here; a device may show that name until `welcome`.
- **Message 3** (device → host, `s, se` [+ `psk`]): payload = device hello, JSON
  `{"v":1,"name":"<device name>","model":"<hardware model, e.g. iPhone17,1>","app":"<app version>"}`.
- **Pinning**: a device that already knows the host (QR `k`, or a previous pairing) aborts when the host's static
  key differs. On `device` channels the host closes the channel (`4401`) unless the device's static key is in its
  allowlist.
- **Pairing decision**: on a `pair` channel the host asks its user to confirm (device name and model shown). Allow →
  the device joins the allowlist, the code dies, the offer is withdrawn, and the first transport message is
  `welcome` (§6) carrying the `roomId` the device uses from then on. Deny, or no answer within 60 s → `denied` and
  close.
- Each Noise message travels in exactly one binary relay frame. Any decryption or parsing failure closes the channel.
- **Transport framing**: each transport plaintext starts with one byte, `0x00` for the last fragment of an
  application message and `0x01` for a fragment followed by more; the rest is a fragment of the message's UTF-8 JSON.
  A fragment carries at most 65535 − 16 − 1 bytes. A reassembled message is at most 8 MiB.
- A channel ends after 2^32 transport messages in either direction (the device reconnects).

## 6. Application messages

Every application message is one JSON object with a string field `t`. Unknown fields are rejected by the host
(strict schemas) and ignored by the device (forward compatibility). Requests that expect an answer carry `rid`, a
positive integer chosen by the device; the answer repeats it.

Identifiers:
- `project`: an opaque string the host assigns (`b64url(SHA-256(canonical project root))[0..16]`); the device never
  sees or sends file paths.
- `id`: an atelierd terminal id, as the host lists it.

### 6.1 Host → device

| Message | When |
|---|---|
| `{"t":"welcome","host":{"name":…,"platform":…,"app":…},"room":"<roomId>"}` | first message on every accepted channel, and where the device learns who the computer is (`app`: its Atelier version, absent from earlier hosts); `room` only on `pair` channels |
| `{"t":"denied","reason":"declined"\|"expired"\|"unknown-device"\|"disabled"}` | pairing refused; the channel closes right after |
| `{"t":"state","projects":[Project],"sessions":[Session],"resumables":[Resumable],"features":Features}` | right after `welcome`, then whenever anything in it changes (coalesced, at most every 200 ms) |
| `{"t":"layout","project":…,"layout":Layout\|null}` | after the first `state`, once per listed project, then whenever a project's layout changes (§6.5) |
| `{"t":"usage","accounts":[Account]}` | after the first `state`, then whenever it changes (coalesced, at most every second) |
| `{"t":"look","theme":…,"terminalColors":…,"terminal":Terminal,"themes":[Theme]}` | after the first `state`, then whenever Atelier's appearance changes (absent from earlier hosts: the device keeps its own look) |
| `{"t":"snapshot","id":…,"cols":C,"rows":R,"data":"…"}` | answer to `attach`: the terminal's screen as escape sequences |
| `{"t":"out","id":…,"data":"…"}` | terminal output after the snapshot, in order, nothing lost or duplicated |
| `{"t":"size","id":…,"cols":C,"rows":R}` | the terminal's size changed (another view took it, §6.3) |
| `{"t":"exit","id":…}` | the terminal ended |
| `{"t":"ok","rid":N}` / `{"t":"created","rid":N,"id":…}` | success |
| `{"t":"error","rid":N,"code":"not-found"\|"invalid"\|"busy"\|"failed","message":"…"}` | failure; `message` is short, human, English |
| `{"t":"bye","reason":"revoked"\|"disabled"\|"quitting"}` | the host ends the channel |

```
Project = { "id": string, "name": string, "color": 1…8 | null, "open": boolean }

Session = {
  "id": string, "project": string, "title": string, "claude": boolean,
  "state": "idle" | "running" | "waiting" | "done" | "error",
  "waitingFor"?: "permission" | "question",
  "createdAt": number,                  // ms
  "section": "needs" | "review" | "working" | "idle",
  "color": "#RRGGBB",                   // the session's own color (its avatar in Atelier)
  "starting"?: true,                    // a Claude session still starting (it reads as a Claude session already)
  "unread"?: true,                      // finished or stopped, not looked at in Atelier yet
  "detail"?: string,                    // the second line Atelier shows for it, ≤ 120 chars (below)
  "permission"?: string,                // while waiting for a permission: what for, e.g. "Bash npm test", ≤ 60 chars
  "wait"?: string,                      // while waiting for a permission the row may answer: a key of this very wait
  "lastMessageAt"?: number,             // ms: the last prompt or reply
  "model"?: string,                     // e.g. "Opus 5.5"
  "contextPct"?: number,                // 0…100: how much of the context window is used
  "mode"?: "plan" | "bypass",
  "agents"?: number,                    // subagents running
  "work"?: { "agents"?: number, "shells"?: number, "monitors"?: number, "tasks"?: number, "idle"?: true },
                                        // background work as the row's chip counts it; idle: only capped items remain
  "scheduled"?: number,                 // wake-ups set (cron jobs, loops)
  "wakeAt"?: number,                    // ms: the soonest wake-up that has a time; absent when none has one
  "profile"?: string,                   // the terminal profile's label when not the default, ≤ 40 chars
  "worktree"?: true,                    // `folder` names a linked git worktree
  "account"?: string,                   // an Account id (from `usage`), only when not the default account
  "folder"?: string,                    // the folder or worktree name when it isn't the project's root: a name, never a path
  "command"?: string,                   // plain terminals: the foreground program's name, e.g. "npm", never its arguments
  "ports"?: [{ "port": number, "name"?: string }],
  "pr"?: { "number": number, "title": string, "state": "open" | "draft" | "merged" | "closed",
           "checks"?: "pass" | "fail" | "pending" },
  "cost"?: { "usd": number, "added": number, "removed": number }
}

Resumable = { "id": string, "project": string, "title": string, "color": "#RRGGBB", "endedAt": number,
              "lastMessageAt"?: number, "account"?: string }

Features = {                                          // Atelier's switches for what a device may use; absent from
  "workspacesEverywhere": boolean,                    // earlier hosts (the device then goes by each `layout`)
  "activities": boolean                               // Activities inside workspaces: one switch for every project
}

Layout = {
  "groupByState": boolean,
  "pins": [string],                                   // session, terminal and resumable ids
  "order": { "sessions": [string], "terminals": [string] },   // the manual order of rows
  "workspaces"?: {                                    // absent when workspaces are off in that project
    "active": string,                                 // the place in front
    "activities": boolean,                            // whether Atelier shows activities
    "places": [{ "id": string, "name": string, "color": 1…8, "folder"?: string,
                 "parent"?: string, "open": boolean }],   // sidebar order; `parent` marks an activity
    "members": { "<session, terminal or resumable id>": "<place id>" }
  }
}

Look = {                                             // how Atelier looks on this computer
  "theme": string,                                   // the id of the theme it wears, one of `themes`
  "terminalColors": "theme" | "dark",                // "dark": a light theme's terminals take its `dark` theme's colors
  "terminal": { "font": string,                      // the terminal font's family name, e.g. "JetBrains Mono"
                "size": 10…24, "lineHeight": 1…1.6,  // points; a multiple of the font's own line
                "cursor": "bar" | "block" | "underline", "blink": boolean },
  "themes": [Theme]                                  // every theme Atelier has, in Settings' order
}

Theme = { "id": string, "name": string, "appearance": "dark" | "light",
          "dark": string,                            // the dark theme whose terminals "Always dark" borrows (itself if dark)
          "colors": { "<token>": "#RRGGBB" | "#RRGGBBAA" } }   // finished colors, tokens without their leading "--"

Account = { "id": string, "name": string, "color": 1…8 | null, "default": boolean,
            "fiveHour"?: { "pct": number, "resetsAt": number /* ms */ },
            "sevenDay"?: { "pct": number, "resetsAt": number },
            "updatedAt"?: number }
```

- `projects`: every project with an open window, every project with a live terminal, then Atelier's recent projects,
  without duplicates, in that order. `open` says whether its window is open. `color` is the project's window color
  (null when project colors are off). The device lists the projects whose window is open, as Atelier shows them on the
  computer, and offers the others to open (`openWindow`), saying when sessions still run in one.
- `sessions`: the terminals Atelier shows in those projects (popped-out ones included). `state` is the state Atelier
  shows the user (background work counts as running; a limit-paused session is idle). `waitingFor`, `permission` and
  `wait` are present only while waiting; `wait` only for a permission that can be answered from the row (not a plan
  approval), and it stays the same for the whole wait (later events of the same wait, such as a subagent's, don't
  change it). `section` is the group Atelier's sidebar puts it in when grouping by state:
  `needs` (waiting for a permission or a question, or stopped with an error other than a usage limit), `review` (done
  and unread), `working` (running, or paused at a usage limit), `idle` (the rest).
- `detail` is the same line as Atelier's sidebar row, in English: "Compacting…", "Needs permission: Bash npm test",
  "Has a question", "Usage limit · continues at 15:45", "Stopped: Rate limit", "In background · tests", what it is
  doing ("Edit README.md"), "Starting…".
- `resumables`: the sessions Atelier offers to resume in those projects, newest first.
- `usage`: the default Claude account and every account configured in Atelier, with their 5-hour and 7-day limits when
  known (a window whose reset has passed is left out). Accounts are names and colors, never directories.
- `look`: Atelier's appearance, so a device can dress like the computer: the theme in use, its terminal settings and
  every theme with its colors resolved (no CSS, no `var()`). `colors` holds at least the interface tokens `bg-0`…`bg-3`,
  `bg-float`, `bg-sel`, `line`, `line-soft`, `line-strong`, `text`, `text-2`…`text-4`, `text-error`, `link`, `violet`,
  `violet-soft`, `violet-light`, `pink`, `brand`, `on-brand`, `waiting`, `working`, `done`, `error`, `ws-1`…`ws-8`,
  `person-1`…`person-8`, `worktree`, `worktree-text`, `abyss`, and the terminal tokens `term-bg`, `term-fg`,
  `term-cursor`, `term-sel`, `ansi-0`…`ansi-15`; a device ignores tokens it doesn't know and falls back on its own for
  one it misses. `brand` is the theme's one solid fill (buttons, bars, the mark), not always the middle of `violet` and
  `pink`; `bg-sel` is a selected row's background. A computer from before these two sends neither: a device then takes
  the middle of `violet` and `pink`, and `violet` at 12%. A theme a device doesn't know by id still comes with all its
  colors. `font` is a family name of the computer's: a device without that font uses its own monospaced one.
- `layout`: how the project's sidebar is arranged, as its window last showed it; `null` while Atelier has never shown
  that project with iPhone access on. Ids in it that no longer exist are ignored.

### 6.2 Device → host

| Message | Effect |
|---|---|
| `{"t":"attach","rid":N,"id":…,"cols":C,"rows":R}` | start watching a terminal; the host resizes it to `C×R` (§6.3), sends `snapshot`, then `out`, then `ok` |
| `{"t":"detach","id":…}` | stop watching |
| `{"t":"input","id":…,"data":"…"}` | type into an attached terminal (≤ 64 KiB per message) |
| `{"t":"resize","id":…,"cols":C,"rows":R}` | the device's view changed size |
| `{"t":"create","rid":N,"project":…,"kind":"claude"\|"terminal","place"?:…,"account"?:…}` | start a session in a listed project, exactly as Atelier's own New Session / New Terminal would there (same command, account, flags and profile); answered with `created`. `place`: a workspace or activity of that project's layout, which the new row joins; `account`: an Account id (Claude sessions only). When the project's window is closed, it opens, as for `openWindow`. |
| `{"t":"answer","rid":N,"id":…,"wait":"…","choice":"allow"\|"deny"}` | answer a permission request without attaching. The host acts only if the session is still waiting for a permission with that same `wait` (otherwise `error` `busy` "The request changed"). Allow chooses the option the prompt on screen labels as allowing once ("Yes"), never a "don't ask again" one; when the screen shows no such option, `error` `invalid` "Open the session to answer". Deny is Esc |
| `{"t":"rename","rid":N,"id":…,"name":"…"}` | rename a session or terminal as Atelier's Rename does (≤ 60 chars; `""` gives back the automatic name) |
| `{"t":"close","rid":N,"id":…}` | close a session or terminal as closing its tab in Atelier does (the device asks its user first) |
| `{"t":"resume","rid":N,"id":…}` | resume a listed resumable; answered with `created` and the new terminal's id. When the project's window is closed, it opens, as for `openWindow` |
| `{"t":"dismiss","rid":N,"id":…}` | dismiss a listed resumable |
| `{"t":"push","rid":N,"token":"…"\|null,"env":"sandbox"\|"production","key":"…"}` | register this device for push notifications (§7), replacing an earlier registration; `token: null` unregisters (`env` and `key` then left out) |
| `{"t":"workspace","rid":N,"project":…,"name"?:…}` | create a workspace in that project, as Atelier's New Workspace does, only where workspaces are on (the project's `layout` has `workspaces`, or `features.workspacesEverywhere`); answered with `created` and the new place's id |
| `{"t":"activity","rid":N,"project":…,"workspace":…,"name"?:…}` | create an activity in that workspace, as Atelier's New Activity does, only while `features.activities` is true; answered with `created` and the new place's id |
| `{"t":"renamePlace","rid":N,"project":…,"place":…,"name":…}` | rename a workspace or an activity (1…60 chars) |
| `{"t":"move","rid":N,"id":…,"place":…}` | move a session, terminal or resumable into a workspace or activity of its own project, as dragging its row there in Atelier does |
| `{"t":"closePlace","rid":N,"project":…,"place":…,"sessions"?:"move"\|"stop"}` | close a workspace or an activity as its Close… does in Atelier (the device asks its user first): what is in it moves (`move`, the default) to the workspace above (below, for the first) or, for an activity, to its workspace; `stop` stops it instead, its Claude sessions waiting under Resume. A project's last workspace stays (`error` `invalid`) |
| `{"t":"openWindow","rid":N,"project":…}` | open a listed project's window as opening a recent project in Atelier does (one already open comes to the front); `ok` once it is open |
| `{"t":"closeWindow","rid":N,"project":…,"sessions"?:"keep"\|"stop"}` | close a project's window as closing it in Atelier does (the device asks its user first); `ok` once it is gone, or when it was already closed. `sessions` answers Atelier's question about what is still busy in it: `keep` leaves its sessions and terminals running with the window closed, `stop` stops them (Claude sessions wait under Resume). Without it Atelier does what its setting says, and where that is to ask, it keeps them running when anything is busy. Refused (`error` `invalid`) while the window or one of its pop-outs has unsaved files |

`cols` and `rows` are integers 2…1000. Input to a terminal the device has not attached is refused (`error`, `invalid`).

Workspaces and activities live in the project's window: for `workspace`, `activity`, `renamePlace`, `move` and
`closePlace` the host opens that project's window when it is closed, applies the change there exactly as its own menus
and drags would, and the device sees the result in the next `layout`. Omitted names get Atelier's defaults ("Workspace
N", "New activity").

Features are switched on and off only on the computer: the device offers New Workspace and New Activity only where
they are on, and the host never turns one on for a device. A `workspace` where workspaces are off, or an `activity`
while activities are off, is refused (`error` `invalid`, saying so) and changes nothing. With `workspacesEverywhere`, a
project whose last `layout` has no `workspaces` (its window closed since that switch went on) still takes a
`workspace`: its window opens with workspaces on, its rows together in "Workspace 1", then the new one follows.

A host older than a message answers it `error` `invalid` "This message is not one Atelier understands.": the device
then says that Atelier on that computer needs an update for it.

### 6.3 Terminal size

A terminal has one size. The view that most recently attached, resized, or typed owns it:
- `attach` and `input` from the device resize the terminal to the device's last `C×R` when it differs;
- typing or resizing in an Atelier window takes the size back for that window;
- when the device detaches (or its channel ends) and an Atelier window shows the terminal, the window's last size is
  restored.

Every attached view learns about a size it doesn't own through `size`. The device then shows the terminal scaled
down to fit, with an action to take the size back.

### 6.4 Limits (host side)

- At most 200 messages per second and 1 MiB of `input` per second per channel; creating at most 10 sessions per
  minute per channel; `answer`, `rename`, `close`, `resume`, `dismiss`, `workspace`, `activity`, `renamePlace`, `move`,
  `closePlace`, `openWindow` and `closeWindow` together at most 30 per minute; `push` at most 5 per minute. Beyond: `error` with `busy`; sustained abuse closes the channel.
- When more than 8 MiB of output is queued for a channel (a slow link), the host closes the channel; the device
  reconnects and attaches again.
- The device can't name paths, commands, accounts' directories or profiles: only listed projects, places, accounts,
  terminals and resumables.

### 6.5 Grouping on the device

The device arranges a project's rows as Atelier's sidebar does, from `layout`, `sessions` and `resumables`, under a
head per project with an open window (one the device may fold, as its own):

- **Groups.** With `workspaces`: one group per workspace (a place without `parent`), in `places` order; inside it its
  activities (places whose `parent` is that workspace) when activities are on (`features.activities`, else the
  layout's `activities`), each a group of its own, then the workspace's own rows. A row belongs to `members[id]` when
  that place exists, otherwise to `active`. Without `workspaces` (or with `layout` null), the project is one group
  without a head. A group's `open` is where its fold starts; folding on the device is the device's own.
- **Sections in a group**, in this order:
  - Claude sessions (`claude` true). With `groupByState`: the sections Needs you, Ready for review, Working, Idle (by
    `section`); in each, pinned rows first, then the row that entered that section most recently (the device keeps
    when it saw each row enter; rows first seen together order by `lastMessageAt`, newest first). Idle differs: after
    its pinned rows come the rows not in `order.sessions` (most recently entered first), then the rows in
    `order.sessions` in that order. Without `groupByState`: one section "Sessions" in manual order.
  - Resume: the group's resumables, pinned first, then newest first.
  - Terminals: plain terminals in manual order.
- **Manual order**: rows listed in `order.sessions` / `order.terminals` in that order, then the others oldest first;
  pinned rows (`pins`) before the rest.
- **A folded group's dot**: the first that applies of waiting (a row in Needs you), working, done (a row in Ready for
  review), something to resume.

## 7. Push notifications

The device can ask a host to wake it with notifications while the app is closed. The relay forwards them to Apple
Push Notification service (APNs); what they say is sealed for the device, so neither the relay nor Apple can read it.

- **Device**: generates `pushKey`, 32 random bytes, per paired host, kept in its Keychain where its notification
  service extension can read it, and sends `{"t":"push","token":<APNs device token, hex>,"env":<APNs environment of
  this build>,"key":<b64url pushKey>}`. `keyId = b64url(SHA-256("atelier-push-v1" ‖ pushKey)[0..8])` (11 chars).
- **Host**: keeps each device's token, env and `pushKey` (encrypted at rest, like its own identity), forgets them when
  the device is removed, unregisters or the relay reports the token dead, and decides when to notify (which events, and
  only while its user is away from the computer, as its settings say). Each notice is the plaintext
  `{"v":1,"kind":"waiting"|"done"|"error","title":…,"subtitle":<project name>,"body":…,"project":…,"id":<terminal id>,"at":<ms>}`
  (≤ 1024 bytes of UTF-8; `title` ≤ 80 chars, `body` ≤ 200), sealed as
  `p = b64url(nonce ‖ AES-256-GCM(pushKey, nonce, plaintext, aad = "atelier-push-v1" ‖ keyId))` with a random 12-byte
  nonce. It sends the relay `{"t":"push","id":<16 random bytes, b64url>,"to":<token>,"env":…,"k":keyId,"p":p}`, plus
  `"c":<collapse key>` (≤ 64 chars of `[A-Za-z0-9_-]`) when a newer notice about the same session should replace an
  older one.
- **Relay**: accepts `push` only on an authenticated host connection, and checks its fields (`to`: 64…200 hex digits;
  `env`; `k`: 11 chars; `p`: ≤ 2048 chars of base64url; `c`). Per room at most 30 pushes a minute and 300 an hour;
  beyond, it answers status 429 and sends nothing. Otherwise it sends APNs `POST /3/device/<to>` on
  `api.push.apple.com` (`api.sandbox.push.apple.com` for `sandbox`) with a provider token (ES256 JWT from the relay's
  APNs key, key id and team id; reused for at most 50 minutes), `apns-topic` = the app's bundle id, `apns-push-type:
  alert`, `apns-priority: 10`, `apns-expiration` one hour ahead, `apns-collapse-id` = `c`, and the body
  `{"aps":{"alert":{"title":"Atelier","body":"A session needs you"},"sound":"default","mutable-content":1},"k":…,"p":…}`.
  It answers `{"t":"pushed","id":…,"status":<APNs HTTP status>,"reason":<APNs reason, when any>}`; a relay without
  APNs credentials answers status 503 with reason `NotConfigured`.
- **Device again**: the notification service extension finds `pushKey` by `k`, opens `p`, and shows its `title`,
  `subtitle` and `body`, threaded by project; a tap opens that session. When it cannot open `p` (unknown key, altered
  payload) the generic text stays. The app shows no banner for the session already on its screen.
