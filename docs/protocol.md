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
("Reset" in Atelier's settings) unpairs every device. A device unpaired on the computer is told so (`bye` `revoked`);
a device that unpairs itself tells the computer (`unpair`, §6.2), which then forgets it too.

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
  sends file paths; it sees them only inside a conversation's entries and dialogs (§6.6), as Claude Code shows them.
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
| `{"t":"voice","view":VoiceView}` | voice mode (§6.7): to every device, after `state` when a voice is on, then on each change (coalesced, at most every 100 ms); a device reads a `view` of `null` as one with `phase` `off` |
| `{"t":"speech","c":SpeechCommand}` | to the device that has the voice only: what its ears and mouth do (§6.7) |
| `{"t":"ok","rid":N}` / `{"t":"created","rid":N,"id":…}` | success |
| `{"t":"error","rid":N,"code":"not-found"\|"invalid"\|"busy"\|"failed","message":"…"}` | failure; `message` is short, human, English |
| `{"t":"bye","reason":"revoked"\|"disabled"\|"quitting"}` | the host ends the channel |
| `{"t":"chat","id":…,"rid"?:N,"conversation":"…","entries":[Entry],"start"?:true,"pending"?:true}` | answer to `follow` (with its `rid`): the newest page of a Claude session's conversation, or with `before` the page just older than that entry; then, while the device follows it, without `rid`: the entries added or changed since, in order of `n` (§6.6) |
| `{"t":"dialog","rid":N,"id":…,"ask"?:"…","kind":"permission"\|"plan"\|"question"\|"menu","rows":["…"],"options":[Option],"several"?:true,"entry"?:n,"trust"?:true}` | answer to `dialog`: the dialog at the bottom of the session's screen (§6.6) |
| `{"t":"contextStep","rid":N,"id":…,"phase":"start"\|"mcp"\|"count","connected"?:n,"total"?:n}` | a `context` request's progress: the private copy of the session starting, its MCP servers connecting (`connected` of `total`), its tokens being counted. Sent only when it changes; none when the request joined an analysis already running |
| `{"t":"context","rid":N,"id":…,"report":ContextReport}` | answer to `context`: what fills the session's context (below) |
| `{"t":"changes","rid":N,"project":…,"repos":[Repo],"files":[ChangedFile],"more"?:n,"truncated"?:n}` | answer to `changes`: the files changed in a project, as Atelier's Changes lists them, and which session changed each (below) |
| `{"t":"diff","rid":N,"key":…,"hunks":[Hunk],"binary"?:true,"large"?:true,"cut"?:true}` | answer to `diff`: one changed file's difference against `HEAD` (below) |

```
ContextReport = { "at": ms, "model"?: string, "total": n, "max": n, "autoCompactAt"?: n, "buffer": n, "free": n,
  "resumed": boolean, "groups": { "system": n, "messages": n, "mcp": n, "memory": n, "skills": n },
  "system": [{ "name": string, "tokens": n }], "deferred": { "mcp": n, "system": n },
  "servers": [{ "name": string, "scope"?: string, "inContext": n, "loaded": n, "deferred": n, "deferredTokens": n }],
  "offline": n, "memory": [{ "name": string, "type": string, "tokens": n }],
  "skills": [{ "kind": "skill" | "agent", "source": string, "plugin"?: string, "count": n, "tokens": n }],
  "messages": { "tools": [{ "name": string, "tokens": n }], "otherTools": n, "toolsTotal": n, "user": n,
    "assistant": n, "attachments": n, "other": n } }
Changes = { "files": n, "added": n, "removed": n }   // added/removed: git's counts; files without counts add 0
Project = { "id": string, "name": string, "color": 1…12 | null, "open": boolean,   // 9…12 from a computer with twelve colors; a device from before reads them as none
            "changes"?: Changes }          // a project with an open window, read by git, and at least one changed file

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
  "ask"?: string,                       // while waiting, for anything but a usage-limit pause: a key of this
                                        // very wait, every kind (`wait` stays for the waits a row can answer)
  "lastMessageAt"?: number,             // ms: the last prompt or reply
  "model"?: string,                     // e.g. "Opus 5.5"
  "contextPct"?: number,                // 0…100: how much of the context window is used
  "mode"?: "plan" | "bypass",
  "agents"?: number,                    // subagents running
  "work"?: { "agents"?: number, "shells"?: number, "monitors"?: number, "tasks"?: number, "idle"?: true },
                                        // background work as the row's chip counts it; idle: only capped items remain
  "scheduled"?: number,                 // wake-ups set (cron jobs, loops)
  "wakeAt"?: number,                    // ms: the soonest wake-up that has a time; absent when none has one
  "background"?: Background,            // what runs and the wake-ups one by one (below); absent from earlier hosts
  "profile"?: string,                   // the terminal profile's label when not the default, ≤ 40 chars
  "worktree"?: true,                    // `folder` names a linked git worktree
  "account"?: string,                   // an Account id (from `usage`), only when not the default account
  "queued"?: number,                    // prompts devices sent while Claude worked, waiting on the computer (`say`)
  "folder"?: string,                    // the folder or worktree name when it isn't the project's root: a name, never a path
  "command"?: string,                   // plain terminals: the foreground program's name, e.g. "npm", never its arguments
  "ports"?: [{ "port": number, "name"?: string }],
  "pr"?: { "number": number, "title": string, "state": "open" | "draft" | "merged" | "closed",
           "checks"?: "pass" | "fail" | "pending" },
  "cost"?: { "usd": number, "added": number, "removed": number },
  "changes"?: Changes                   // a Claude session named (sure or as a candidate) by at least one changed file
}

Background = {                                        // as Atelier's Background popover lists it; at most 20 items
  "items": [{                                         // agents, each followed by what it launched (`nested`), then
    "kind": "agent" | "shell" | "monitor" | "other",  // shells, monitors and other tasks, servers among them
    "label": string,                                  // ≤ 120 chars
    "command"?: string,                               // a shell's or monitor's command (redacted, ≤ 200 chars) when
                                                      // the label describes it rather than being it
    "since"?: number,                                 // ms it started; absent for a subagent only the count knows
    "state": "running" | "idle" | "watcher" | "server",   // running: counts as work; idle: past its cap, runs, no
                                                      // longer counted; watcher: lasts the whole session; server:
                                                      // listens on `ports`
    "ports"?: [number],
    "nested"?: true,                                  // launched by the agent above it
    "waiting"?: true                                  // an agent done with its turn, waiting on work it launched
  }],
  "wakes": [{                                         // at most 10
    "label": string,                                  // a self-paced /loop's task ("Autonomous loop" without one),
                                                      // else the cron's label; ≤ 120 chars
    "loop"?: true, "recurring"?: true,
    "next": number | null,                            // ms; null without a time (a loop's wake-up that fired)
    "checking"?: true                                 // a loop's fired wake-up Claude is on now (it works or waits on
                                                      // the person); without it, that wake-up passed
  }]
}                                                     // no agent's last event: it would change at each tool call

Repo = { "id": string /* 16 chars */, "name": string, "branch": string | null, "worktree"?: true }

ChangedFile = { "key": string /* 22 chars */, "repo": string /* a Repo id */,
  "path": string,                    // relative to the repo, "/" separators, ≤ 512 chars
  "from"?: string,                   // the old relative path, for a rename
  "kind": "M" | "A" | "D" | "R" | "U" | "?",
  "added"?: n, "removed"?: n,
  "by": [{ "id": string,             // a terminal id
           "color": "#RRGGBB", "title": string /* ≤ 60 chars */,
           "unsure"?: true }] }      // every attribution of that terminal for the file is unsure (unclear or maybe)

Hunk = { "old": n, "new": n,         // the first old and the first new line number
         "lines": [string] }         // each: " " (context), "+" (added) or "-" (removed), then the text, ≤ 1000 chars,
                                     // cut with "…"

Resumable = { "id": string, "project": string, "title": string, "color": "#RRGGBB", "endedAt": number,
              "lastMessageAt"?: number, "account"?: string }

Features = {                                          // Atelier's switches for what a device may use; absent from
  "workspacesEverywhere": boolean,                    // earlier hosts (the device then goes by each `layout`)
  "activities": boolean,                              // Activities inside workspaces: one switch for every project
  "voice"?: boolean                                   // the device may start voice mode now (§6.7): the computer can
}                                                     // do it and it is turned on there; absent from earlier hosts

Layout = {
  "groupByState": boolean,
  "pins": [string],                                   // session, terminal and resumable ids
  "order": { "sessions": [string], "terminals": [string] },   // the manual order of rows
  "workspaces"?: {                                    // absent when workspaces are off in that project
    "active": string,                                 // the place in front
    "activities": boolean,                            // whether Atelier shows activities
    "places": [{ "id": string, "name": string, "color": 1…12, "folder"?: string,
                 "parent"?: string, "open": boolean }],   // sidebar order; `parent` marks an activity;
                                                      // a color 9…12 reads as none on a device from before twelve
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

Entry = { "n": number,                  // 1, 2, 3… in the order Claude Code wrote them; an entry sent again with the
                                        // same n replaces it (a tool call whose result came, an agent's report)
          "at": number | null,          // ms
          "interrupted"?: true,         // Esc stopped Claude here ("Interrupted · What should Claude do instead?")
          "k": "prompt" | "reply" | "tool" | "agent" | "question" | "answer" | "todos" | "compact", … }

  prompt:   "text": string              // what was typed, ≤ 16 KiB; a slash command as typed ("/model"); bash mode "! ls"
  reply:    "text": string              // Claude's Markdown, ≤ 32 KiB
  tool:     "tool": string,             // "Bash", "Edit", "mcp__github__get_issue"…
            "target"?: string,          // a path relative to the project (outside it, "~/…" or absolute), a
                                        // command's first line, a pattern, a URL; ≤ 160 chars
            "status": "running" | "ok" | "error",
            "summary"?: string,         // "12 lines", "+3 −1", "In background", "Rejected", "Interrupted", ≤ 80 chars
            "detail"?: string,          // ≤ 4 KiB / 80 lines: an edit's diff ("-…"/"+…"/" …" lines, from the call while
                                        // it waits, from the result once done), a command's output tail, an error;
                                        // ExitPlanMode: the plan's Markdown, ≤ 16 KiB
            "feedback"?: string         // the user's words when they rejected the call with feedback, ≤ 2 KiB
  agent:    "description": string, "status": "running" | "ok" | "error", "report"?: string   // ≤ 8 KiB
  question: "questions": [{ "header"?: string, "question": string, "several"?: true,
                            "options": [{ "label": string, "description"?: string }] }],
            "status": "running" | "ok" | "error"        // running: waiting for the answer
  answer:   "text": string              // one answer as given, or one "question → answer" line per question
  todos:    "items": [{ "text": string, "status": "pending" | "in_progress" | "completed" | string }]
  compact:  nothing more: the context was compacted here

Option = { "n": 1…9,                    // the digit that chooses it on the computer
           "label": string,             // as the dialog draws it (a wrapped label joined), ≤ 300 chars
           "field"?: true,              // choosing it puts the cursor in a text field: `choose` needs `text`
           "amend"?: true }             // it can carry text (Tab to amend): `choose` with `text` sends it, without
                                        // `text` it is chosen as it is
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
- `changes` (in a `Project` and a `Session`): how much is changed now, for the pill and the Changes button; absent
  when nothing is (a project without an open window has none, nor one whose window just opened until git has read each
  of its repositories). A host from before Changes sends none anywhere: the device then offers nothing of it. Counts
  are git's; a file without counts (untracked, binary) adds 0.
- `changes` (the message): at most 500 `files`, rows with a non-empty `by` first, then the others, each group by repo
  then path; `more` is how many were left out, `truncated` how many of those git's status itself left out (past its
  limit: thousands of untracked files), which no session is known to have made. `by` has one entry per terminal id, in
  the order Atelier keeps them; `unsure` when every attribution of that id for the file is unsure. The device never
  names a path: `key` is the first 22 characters of base64url(SHA-256(`"atelier-change-v1\0" + repoRoot + "\0" +
  rel`)) and `Repo.id` the first 16 of base64url(SHA-256(`"atelier-repo-v1\0" + repoRoot`)), both opaque to the
  device.
- `diff`: the old side is `HEAD:<from ?? path>` (none for `?` and `A`), the new side the file on disk (none for `D`).
  Either side over 1 MiB, or a difference too slow to find (Atelier's own Review calls that file too large to
  compare), gives `large` and no hunks; a NUL in the first 8 KiB of either gives `binary` and no hunks. Hunks carry 3
  context lines; at most 2000 lines in all of them (and 4 MiB of their JSON), past which `cut`. A symbolic link, or a
  path that leaves its repo, answers `binary` and nothing is read. The host serves only a file in the project's current
  changes and never follows a link to read one.
- `changes` and `diff` are read-only: nothing is committed, staged, discarded or sent to a session through them.
- `resumables`: the sessions Atelier offers to resume in those projects, newest first.
- `usage`: the default Claude account and every account configured in Atelier, with their 5-hour and 7-day limits when
  known (a window whose reset has passed is left out). Accounts are names and colors, never directories.
- `look`: Atelier's appearance, so a device can dress like the computer: the theme in use, its terminal settings and
  every theme with its colors resolved (no CSS, no `var()`). `colors` holds at least the interface tokens `bg-0`…`bg-3`,
  `bg-float`, `bg-sel`, `line`, `line-soft`, `line-strong`, `text`, `text-2`…`text-4`, `text-error`, `link`, `violet`,
  `violet-soft`, `violet-light`, `pink`, `brand`, `on-brand`, `waiting`, `working`, `done`, `error`, `ws-1`…`ws-12`
  (`ws-1`…`ws-8` from a computer before twelve colors), `person-1`…`person-8`, `worktree`, `worktree-text`, `abyss`, and the terminal tokens `term-bg`, `term-fg`,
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
| `{"t":"attach","rid":N,"id":…,"cols":C,"rows":R,"fit"?:true}` | start watching a terminal; the host resizes it to `C×R` (§6.3; with `fit`, not always), sends `snapshot`, then `out`, then `ok` |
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
| `{"t":"unpair","rid":N}` | this device forgets the computer: the host removes it as its own Remove does (from the allowlist, with its push registration), answers `ok`, then ends the channel with `bye` `revoked`. See "Unpairing on the device" below |
| `{"t":"workspace","rid":N,"project":…,"name"?:…}` | create a workspace in that project, as Atelier's New Workspace does, only where workspaces are on (the project's `layout` has `workspaces`, or `features.workspacesEverywhere`); answered with `created` and the new place's id |
| `{"t":"activity","rid":N,"project":…,"workspace":…,"name"?:…}` | create an activity in that workspace, as Atelier's New Activity does, only while `features.activities` is true; answered with `created` and the new place's id |
| `{"t":"renamePlace","rid":N,"project":…,"place":…,"name":…}` | rename a workspace or an activity (1…60 chars) |
| `{"t":"move","rid":N,"id":…,"place":…}` | move a session, terminal or resumable into a workspace or activity of its own project, as dragging its row there in Atelier does |
| `{"t":"closePlace","rid":N,"project":…,"place":…,"sessions"?:"move"\|"stop"}` | close a workspace or an activity as its Close… does in Atelier (the device asks its user first): what is in it moves (`move`, the default) to the workspace above (below, for the first) or, for an activity, to its workspace; `stop` stops it instead, its Claude sessions waiting under Resume. A project's last workspace stays (`error` `invalid`) |
| `{"t":"openWindow","rid":N,"project":…}` | open a listed project's window as opening a recent project in Atelier does (one already open comes to the front); `ok` once it is open |
| `{"t":"closeWindow","rid":N,"project":…,"sessions"?:"keep"\|"stop"}` | close a project's window as closing it in Atelier does (the device asks its user first); `ok` once it is gone, or when it was already closed. `sessions` answers Atelier's question about what is still busy in it: `keep` leaves its sessions and terminals running with the window closed, `stop` stops them (Claude sessions wait under Resume). Without it Atelier does what its setting says, and where that is to ask, it keeps them running when anything is busy. Refused (`error` `invalid`) while the window or one of its pop-outs has unsaved files |
| `{"t":"follow","rid":N,"id":…,"before"?:n}` | receive a Claude session's conversation: answered with `chat`, then `chat` without `rid` as it changes. With `before`, only the page older than entry `n`: what is followed doesn't change. Following again re-sends the newest page. Refused for a terminal not listed (`not-found`) or not a Claude session (`invalid` "This is not a Claude session."); a transcript that can't be read: `failed` "The conversation can't be read. Open the terminal.". A followed one that can't be read any more gets that `failed` once, with the `rid` of the `follow` its page answered; its entries come again once it reads |
| `{"t":"unfollow","id":…}` | stop receiving it (no answer) |
| `{"t":"say","rid":N,"id":…,"text":"…","images"?:["…"]}` | type a prompt into Claude's prompt on the computer and send it, as typing it there would (Claude Code queues it while it works). `text`: 1…16 KiB of UTF-8, no control characters but newline and tab; 0 bytes too when `images` has some. `images`: 1…5 references from `image` answers for this terminal, in order: the host pastes each image's file path alone (Claude Code shows it as `[Image #N]`), and once the prompt shows them all, the text (after a space), then Enter; a prompt with images is never joined with another one waiting. A reference is used up once its prompt is sent or waits on the computer (it stays usable after a refusal, for a retry). Refused `invalid` "The image isn't on the computer any more. Send it again." (a reference unknown, expired, used up, or another terminal's); `failed` "The image didn't reach Claude's prompt." (a marker that didn't show: no Enter). `ok` once Enter went, or `{"t":"ok","rid":N,"queued":true}` once it waits on the computer for Claude to be done (it goes then, the device there or not; the session's `queued` counts them). Never takes the size. Refused `busy` "This request is being answered" (an answer to the dialog is going through), "Answer Claude's request first." (a wait, but for a permission or plan request a device answered; a dialog or a menu on screen), "Text is typed in Claude's prompt on the computer." (text there not sent yet, or typed in a window just now), "Claude's prompt isn't on screen." (another view or mode), "Claude asked something meanwhile. Check the terminal." (a dialog showed before the Enter: the text stays in Claude's prompt, no Enter); `failed` "The text didn't reach Claude's prompt." |
| `{"t":"stop","rid":N,"id":…}` | interrupt Claude (Esc) while the screen shows it working (Claude Code's "esc to interrupt") and no dialog is on screen, whatever `state` says: `ok`. Refused `invalid` "Claude isn't working."; `busy` "Answer Claude's request first." (a dialog on screen, or a wait but for a permission or plan request a device answered), "Text is typed in Claude's prompt on the computer." (text there, or typed in a window just now) or "This request is being answered" |
| `{"t":"escape","rid":N,"id":…}` | close a menu (Esc) while the dialog at the bottom of the screen is a `menu` other than the trust dialog and the session waits for nothing: `ok`. Otherwise `invalid` "No menu to close." (the trust dialog, or a menu that names trust or an exit, where Esc exits Claude Code: "Answer in the terminal"); `busy` "Text is typed in Claude's prompt on the computer." (typed in a window just now), or "This request is being answered" while an answer goes through |
| `{"t":"dialog","rid":N,"id":…}` | read the dialog at the bottom of the screen: answered with `dialog`, or `error` `invalid` "Answer in the terminal" when there is none the host can read. None on screen once a device answered a permission or plan request (its tool running, or turned down with "No": no hook comes meanwhile, so the `ask` stays): `busy` "This request was answered already"; the device then shows no card and reads again once the `ask` changes. A question's next page keeps its `ask`: between pages, "Answer in the terminal" as when none is on screen |
| `{"t":"choose","rid":N,"id":…,"ask":"…","n":N,"label":"…","text"?:"…"}` | choose option `n` of the dialog a `dialog` answer showed with that `ask`. The host reads the screen again and types only if the Session's `ask` is still the part of `ask` before its `.`, the dialog on screen reads the same (the part after it), and option `n` has that `label`; else `busy` "The request changed". Plain option: its digit. `field`: its digit, then `text`, then Enter. `amend` with `text`: the arrows to it, Tab, `text`, Enter. `text`: 1…4 KiB, one line, no control characters. `ok` once the last key went |
| `{"t":"image","rid":N,"id":…,"type":"png"\|"jpeg","data":"…"}` | hand the computer an image for a listed terminal (a Claude session, or a terminal the device attached), for a `say` or a `paste` of that terminal. `data`: the image's bytes in base64url without padding (as every binary value, §1; nothing else is accepted), 1 byte…2 MiB once decoded, starting with the signature of the PNG or JPEG `type` names. The host keeps it in a file only the user can read, where Atelier keeps the images pasted into its own terminals (removed after a day), and answers `{"t":"ok","rid":N,"image":"…"}`: an opaque reference (1…64 characters) that names it in a `say` or `paste` of that terminal, on this channel, for 10 minutes, until used up. Refused `invalid` "This image can't be used." (another type, a wrong signature, too large), "Open this terminal before typing into it." (a terminal that isn't a Claude session and that the device hasn't attached); `failed` "The image could not be saved on the computer."; for a terminal not listed, `not-found` as `say` |
| `{"t":"paste","rid":N,"id":…,"image":"…"}` | paste an image into an attached terminal as Atelier's own Paste does: its file's path, bracketed when the program asked for bracketed paste; `ok` once typed, which uses the reference up. The device's later `input` and `paste` to that terminal are typed after it, in order. Takes the size as `input` does (§6.3). Refused `invalid` "Open this terminal before typing into it." (not attached), "The image isn't on the computer any more. Send it again."; `failed` "The image could not be pasted." (the screen couldn't be read to know how the program takes a paste) |
| `{"t":"context","rid":N,"id":…}` | what fills a Claude session's context, as Atelier's Context Usage analyses it: a private copy of the session on the computer (nothing sent to Claude, nothing saved) answers Claude Code's own count, the same numbers as `/context`; a few seconds, up to about a minute while MCP servers connect. `contextStep` messages while it runs, then `context`. Names and token counts only: a memory file by its file name, a server by its name with the number of its tools loaded, never a path, a command or a server's config; each list keeps its largest 40 rows. Refused as `follow` is; `invalid` "Claude isn't running in this session now."; `busy` "The computer is analyzing other sessions; try again in a moment." (phones' analyses run two at once, whichever phones and sessions); `failed` "Claude Code wasn't found on the computer.", "This session runs on a Claude account Atelier doesn't know.", "This version of Claude Code doesn't report its context.", "Claude Code didn't answer in time.", "The session couldn't be analyzed." |
| `{"t":"changes","rid":N,"project":…}` | the files changed in a listed project's repositories, as Atelier's Changes lists them, each with the sessions that changed it: answered with `changes`. Refused `not-found` as `follow` is for a project not listed; `invalid` "Open this project's window on the computer to see its changes." for a project without an open window; `busy` "Atelier is still reading this project's changes." when its window just opened (or Atelier just started) and git hasn't read each of its repositories yet: the host waits up to 5 s for that first, and the device shows it as loading and asks again; `failed` "Git couldn't read this project's changes." when git couldn't read a repository of it (git missing, a repository git refuses, a status that timed out) and the others have nothing to list, an empty list there reading as nothing changed (with files in the others, those files) |
| `{"t":"diff","rid":N,"project":…,"key":"…"}` | one file's difference, by the `key` a `changes` answer gave (22 characters of `A-Za-z0-9_-`): answered with `diff`. Refused `not-found` "That file is no longer changed." for a key unknown or no longer in the project's changes; `invalid` for a project without an open window and `busy` while git is still reading it, as `changes` |
| `{"t":"voiceStart","rid":N,"id":…,"resume"?:true}` | start voice mode on a Claude session with this device as its ears and mouth (§6.7), taking the voice from wherever it is; `resume`: back after the connection dropped, for the voice this device had. `ok` once the device listens (its `speech` answers to the `prepare` and `start` that follow); refused `invalid` with the reason as `message`: `unsupported` (`features.voice` false), `not-claude`, `setup` (voice mode turned off on the computer meanwhile), `failed` (the computer shows why), `gone` (a `resume` whose voice ended or went elsewhere: nothing starts); `not-found` as `say` |
| `{"t":"voiceStop"}` | end voice mode; only from the device that has the voice, ignored otherwise (no answer) |
| `{"t":"voiceMute","muted":B}`, `{"t":"voiceHold","on":B}`, `{"t":"voiceHush"}` | as Atelier's Mute, the held Space while muted (hold to talk) and a click on the voice (stop what it says); only from the device that has the voice, else `error` `invalid` with `rid` 0 |
| `{"t":"voiceChoose","n":1…9,"key":{"ask":…\|null,"page":…}}` | choose option `n` of the dialog the `VoiceView` shows with that `key`, as a click on it in Atelier; only from the device that has the voice |
| `{"t":"speech","e":SpeechEvent}` | what this device's ears and mouth report (§6.7); only for the voice it has, ignored otherwise |

`say`, `stop`, `escape`, `dialog` and `choose` are refused as `follow` is: `not-found` "This session is not on this
computer any more." for a terminal not listed, `invalid` "This is not a Claude session." for one that isn't.

`choose` refusals: `busy` "The request changed" (also when a window typed in the terminal just before), "This request
is being answered", "This request was answered already"; `invalid` "Answer in the terminal" (a menu, several choices, the cursor already in a field, no such option),
"This option needs text.", "This option takes no text."; `failed` "The answer didn't go through. Open the terminal."
(a field that didn't take the cursor or the text: keys stop there).

`cols` and `rows` are integers 2…1000. Input to a terminal the device has not attached is refused (`error`, `invalid`).

**Unpairing on the device.** The device forgets the computer at once (its list, its look, its push key) and tells it
with `unpair`: on the channel already open, or on a `device` channel of its own. When the computer is out of reach it
keeps only that pairing's device key, room, relay and host key, and sends `unpair` again whenever it can (while the app
is in the foreground), until the computer answers `ok`, closes the channel with `4401` or `denied` (it had removed the
device already), or presents another static key (its identity was reset); after 30 days it gives up. A host older
than `unpair` refuses it as not understood: the device then sends `push` with `token: null`, so the computer wakes it
no more, and forgets the pairing (that computer keeps listing it until it is removed there).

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
- `attach`, `resize`, and an `input` that types something (text, Enter, Backspace, Ctrl+C, a paste) resize the
  terminal to the device's last `C×R` when it differs. Any other `input` (arrows, Esc, Tab, mouse and focus reports,
  the terminal's own answers) leaves the size: a device that means such a key to take the size sends `resize` first.
  A device's terminal answers (focus, cursor, device and mode reports) are never the person's input.
- typing or resizing in an Atelier window takes the size back for that window;
- when the device detaches (or its channel ends) and an Atelier window shows the terminal, the window's last size is
  restored.

Every attached view learns about a size it doesn't own through `size`. The device then shows the terminal scaled
down to fit, with an action to take the size back.

An `attach` with `"fit":true` to a Claude session that is open in an Atelier window doesn't take the size: the
`snapshot` comes at the terminal's size (the device shows it fitted), and the device's own size is kept for later.
`resize`, or an `input` that types something, takes it, as for any attach. With no Atelier window having the terminal
open, or for a plain terminal, `fit` changes nothing. A device sends `fit` only to a host that answered `follow`.

### 6.4 Limits (host side)

- At most 200 messages per second and 1 MiB of `input` per second per channel; creating at most 10 sessions per
  minute per channel; `answer`, `rename`, `close`, `resume`, `dismiss`, `workspace`, `activity`, `renamePlace`, `move`,
  `closePlace`, `openWindow` and `closeWindow` together at most 30 per minute; `push` at most 5 per minute. Beyond: `error` with `busy`; sustained abuse closes the channel.
- `follow` and `dialog` together at most 120 per minute (beyond: `busy` "Too many requests; try again in a minute."); `say`,
  `stop`, `escape` and `choose` together at most 30 per minute, apart from the row actions' (beyond: `busy` "Too many
  changes at once; try again in a minute."); at most 16 sessions followed at once per channel (beyond: `busy` "Too many
  conversations open.").
- `image` at most 20 per minute and 12 MiB (decoded) per minute per channel (beyond: `busy` "Too many images at once;
  try again in a minute."); at most 10 references held per channel, the oldest going first. `paste` counts with
  `say`, `stop`, `escape` and `choose`. The relay's own budget (§4.3: 4 MiB per 10 s
  from a device) is the device's to keep: it sends one image at a time, as small as reads well (Claude's API scales
  larger ones down anyway), and waits when the next would exceed it.
- `context` at most 6 per minute per channel (beyond: `busy` "Too many analyses at once; try again in a minute.").
- `changes` at most 20 per minute and `diff` at most 60 per minute per channel (beyond: `busy` "Too many requests; try
  again in a moment."). That budget is the device's to keep: what it reads again by itself as the counts change goes
  at most once every 3 s, the last change always read.
- `voiceStart` at most 10 per minute; `voiceMute`, `voiceHold`, `voiceHush` and `voiceChoose` together at most 60 per
  minute; `speech` at most 20 per second, per channel (beyond: `busy`).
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

### 6.6 Conversation

- **Following.** `follow` answers with the newest page: at most 200 entries and 512 KiB of JSON (at least one entry).
  `start: true`: the page holds entry 1 (nothing older). `before: n` answers the page of entries older than `n`.
  While followed, the host sends `chat` without `rid` with every entry added or changed, in order of `n`, coalesced
  (at most every 100 ms) and split into messages of at most 512 KiB. A changed entry the device hasn't loaded (older
  than its oldest) may be kept or ignored: it comes with its page.
- **`conversation`** is an opaque key of what is followed: it changes when the terminal's Claude session changes
  (`/clear`, a resume in place), when the transcript is replaced by one that doesn't continue it, after a rewind, and
  after Esc before any reply to a prompt (Claude Code branches the transcript there as a rewind does).
  A `chat` with another key replaces everything the device holds: it carries the new conversation's newest page. A
  `before` page under another key is from the new conversation: the device starts over.
- **`pending: true`**: the session has no transcript yet (it is starting, or no prompt was sent yet); `entries` is
  empty and `start` true. Entries follow under the same key once Claude Code writes the file.
- **Reconnecting:** follow again; the newest page replaces entries of the same `n`; nothing older is lost (`before`).
- **Not shown:** Claude's thinking, Claude Code's own messages (hooks, reminders, command output), a subagent's own
  tool calls (only its report), queued prompts until Claude takes them. A prompt's images aren't sent: its text keeps
  Claude Code's `[Image #N]` markers where they were.
- **Answering.** When `waitingFor` is set, after sending a slash command, or while a followed conversation is `pending` (this is how the folder trust dialog gets its card), the device asks `dialog`. Its `kind`:
  `permission`, `plan` (a plan approval), `question` (Claude's question, one page at a time: each question, then the
  review page of several), `menu` (anything else: a slash command's menu, the trust dialog). `rows`: the dialog's own
  rows above its options as drawn (a menu: all its rows), at most 40 of 300 characters, the dashed rules left out.
  `entry`: the entry it is about when exactly one fits (the running question, the running ExitPlanMode, the one
  running call of the tool the session waits for whose request the dialog asks: a file named on the dialog's path or
  question row, never in the diff or content it shows; a command as a whole); absent otherwise (a subagent's request,
  two calls alike, a session waiting for another tool than the dialog's). `several`: the
  options are checkboxes (listed, but answered in the terminal). `trust`: the folder trust dialog. A `menu`'s
  `options` is always empty and it has no `ask` (nor does a dialog while the Session has none). `dialog.ask` starts
  with the Session's `ask` and a `.`: while
  the Session's `ask` is the same, the device may keep its card; after an answer, while the session still waits, it
  asks `dialog` again (the next question).

### 6.7 Voice

Voice mode is a spoken conversation with one Claude session at a time, for the whole computer: Atelier's own, with the
same brain, the same session control and the same words, whoever hears and speaks for it. A device can be its ears and
mouth: the device captures, recognizes and ends sentences on its own, and plays what the computer sends; the
computer does everything else (what was meant, what to do, what to say, in which voice). One device or the computer
has the voice at a time: the last one to start takes it, and every view says where it went.

- **Offering it.** The device shows voice mode only while `features.voice` is true. It changes with the computer's
  setting, at once: a `state` with the new value follows.
- **Starting.** `voiceStart` on a Claude session. The computer sends `speech` commands: `prepare` (the language), then
  `context` (words to expect) and `start` (in `voice` mode, with the end-of-utterance rules). The device answers
  `ready` for the language, then `listening` once its microphone is open; the `voiceStart` is answered `ok` then. A
  device still downloading its speech model sends `assets` with `installing` and its progress: each one gives the
  start more time, up to 3 minutes; otherwise it gives up after 15 s.
- **Talking.** While it listens the device sends `speechStart`, `volatile` (the words so far, at most 5 a second) and,
  for each sentence, one `utterance`. It ends a sentence as the computer's own helper does, with the numbers and words
  the `start` gives (`eou`: `min`, `max`, `hang`, `trailing`) and the rules the shared end-of-utterance vectors pin.
  The computer answers with `play` (PCM, 24 kHz 16-bit mono, at most 64 KiB of base64 each), `playEnd`, or `say`
  (the device's own voice speaks `text`; `voice` is an id from the device's `voices`, a language such as `it-IT` for
  its default voice, or empty; one the device doesn't have: the default voice of the language it was prepared for).
  Each id gets `playing` when its audio starts and `played` once it has all been heard or was cut by
  `stopPlayback`. A `play` with `cue` (a short sound) plays at once over the voice. `mute` and `unmute` close and
  reopen the microphone, each answered with `muted` (`by: "app"`; an `unmute` once the microphone gives sound again);
  the system's own mute (an AirPods stem) is `muted` with `by: "system"`. A `mute` with `send` ends the sentence in
  progress and sends it first. `stop` closes the microphone (`stopped`); `voices` is answered with `voices`.
- **What crosses the wire.** `SpeechCommand` and `SpeechEvent` are Atelier's speech helper's own messages, with its
  schemas: commands `prepare`, `start` (voice mode only), `context`, `stop`, `cancel`, `mute`, `unmute`, `play`,
  `playEnd`, `stopPlayback`, `say`, `voices`; events `ready`, `listening`, `mic`, `speechStart`, `volatile`,
  `utterance`, `playing`, `played`, `muted`, `assets`, `stopped`, `voices`, `error`. Never `level` or
  `playbackLevel`: the device draws its own from its audio. An `error` without `locale` ends voice mode (`mic-lost`,
  `mic-denied`, `internal`); one with `locale` answers the `prepare`. A device reads them as strictly as the helper
  does: a command with a field it doesn't know is no command. So a command gains a field only for a device whose
  `app` version (in its handshake payload) reads it, never for one that would drop the whole command.
- **Ending.** A voice the computer ends (not by a `voiceStop`) gets its stop cue when the computer's voice sounds
  are on (a `play` with `cue`), then the view `off`, then `stop` once the cue is heard (at most 600 ms). The device
  lets a cue that plays be heard to its end, under a second, before it closes its audio; the reply in progress stops
  at once.
- **Who drives it.** Only the device that has the voice sends controls (`voiceMute`, `voiceHold`, `voiceHush`,
  `voiceChoose`) and a `voiceStop` that counts. Any device may `voiceStart`, which takes the voice: the one that had
  it gets a `voice` view saying where it went, and no more `speech`.
- **The connection drops.** The computer pauses the voice: nothing is said, what it was saying is dropped, the brain
  stays, every view shows `paused` (the computer: "Reconnecting to <device>…"). Back within 30 s, the device sends
  `voiceStart` with `resume` for the same session: the computer takes the new channel, starts it again (`prepare`,
  `start`), and goes on with the unmute cue, muted if it was; what the person must hear that came meanwhile (a
  question, a permission, the end of a turn, an error) is said then. After 30 s voice mode ends; a later `resume` is
  `gone` and the device ends its own voice. A `resume` never takes the voice from the computer or another device. A
  plain `voiceStart` from the device that has the voice, on a new channel, goes on the same way.

```
VoiceView = {
  "phase": "off"|"starting"|"listening"|"hearing"|"thinking"|"speaking",
  "id": string|null,                                  // the session (a terminal id); null when off
  "title": string,                                    // the session's name
  "muted": boolean,
  "state": "working"|"idle"|"dialog"|"ended",         // what the session is doing
  "you": string,                                      // the person's words of this exchange, live while they speak
  "claude": string,                                   // what the voice says in this exchange, whole from its start
  "saying"?: { "from": number, "to": number },        // the clause being said now, [from, to) in `claude`
  "dialog": { "wait": "permission"|"question"|"plan"|"menu", "title": string, "question"?: string,
              "spoken"?: string,                      // the request as the voice reads it out
              "several": boolean, "options": [{ "n": number, "label": string, "field"?: true }],
              "key": { "ask": string|null, "page": string } } | null,   // the request to answer, by voice or a tap
  "error": string|null,                               // a notice shown once (why voice mode ended, where it went)
  "firstRun": boolean,                                // nothing said yet: the device may show hints
  "halfDuplex"?: true,                                // the microphone can't hear the person over the voice
  "fellBack"?: true,                                  // the computer's own voice took over in this exchange
  "device"?: { "name": string },                      // the device that has the voice; absent: the computer
  "paused"?: true                                     // its connection dropped: waiting for it to come back
}
```

## 7. Push notifications

The device can ask a host to wake it with notifications while the app is closed. The relay forwards them to Apple
Push Notification service (APNs); what they say is sealed for the device, so neither the relay nor Apple can read it.

- **Device**: generates `pushKey`, 32 random bytes, per paired host, kept in its Keychain where its notification
  service extension can read it, and sends `{"t":"push","token":<APNs device token, hex>,"env":<APNs environment of
  this build>,"key":<b64url pushKey>}`. `keyId = b64url(SHA-256("atelier-push-v1" ‖ pushKey)[0..8])` (11 chars).
- **Host**: keeps each device's token, env and `pushKey` (encrypted at rest, like its own identity), forgets them when
  the device is removed (in Atelier, or by its own `unpair`), unregisters or the relay reports the token dead, and
  decides when to notify (which events, and only while its user is away from the computer, as its settings say). Each notice is the plaintext
  `{"v":1,"kind":"waiting"|"done"|"error","title":…,"subtitle":<project name>,"body":…,"project":…,"id":<terminal id>,"at":<ms>,"wait"?:…}`
  (≤ 1024 bytes of UTF-8; `title` ≤ 80 chars, `body` ≤ 200). `wait` is only on a `waiting` notice about a permission
  the session's row can answer: the same key as that session's `wait` in `state` (§6.1), never cut to fit. The notice
  is sealed as
  `p = b64url(nonce ‖ AES-256-GCM(pushKey, nonce, plaintext, aad = "atelier-push-v1" ‖ keyId))` with a random 12-byte
  nonce. It sends the relay `{"t":"push","id":<16 random bytes, b64url>,"to":<token>,"env":…,"k":keyId,"p":p}`, plus
  `"c":<collapse key>` (≤ 64 chars of `[A-Za-z0-9_-]`) when a newer notice about the same session should replace an
  older one.
- **Relay**: accepts `push` only on an authenticated host connection, and checks its fields (`to`: 64…200 hex digits;
  `env`; `k`: 11 chars; `p`: ≤ 2048 chars of base64url; `c`). Per room at most 30 pushes a minute and 300 an hour;
  beyond, it answers status 429 and sends nothing. Otherwise it sends APNs `POST /3/device/<to>` on
  `api.push.apple.com` (`api.sandbox.push.apple.com` for `sandbox`) with a provider token (ES256 JWT from the relay's
  APNs key, key id and team id; reused for at most 50 minutes), `apns-topic` = the app's bundle id (the relay knows the App Store app's and the TestFlight
  app's and tries them in that order while APNs answers `DeviceTokenNotForTopic` or `TopicDisallowed`), `apns-push-type:
  alert`, `apns-priority: 10`, `apns-expiration` one hour ahead, `apns-collapse-id` = `c`, and the body
  `{"aps":{"alert":{"title":"Atelier","body":"A session needs you"},"sound":"default","mutable-content":1},"k":…,"p":…}`.
  It answers `{"t":"pushed","id":…,"status":<APNs HTTP status>,"reason":<APNs reason, when any>}`; a relay without
  APNs credentials answers status 503 with reason `NotConfigured`.
- **Device again**: the notification service extension finds `pushKey` by `k`, opens `p`, and shows its `title`,
  `subtitle` and `body`, threaded by project; a tap opens that session. When it cannot open `p` (unknown key, altered
  payload) the generic text stays. The app shows no banner for the session already on its screen. A notice with
  `wait` offers Allow and Deny: either opens the app, which answers with `answer` (§6.2, that `wait`) only after its
  own confirmation of that very request, and only while the session still waits for it. A device ignores the fields it
  doesn't know, so a notice with `wait` reads as before on a device from before it.
