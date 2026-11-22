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

Relay → host text frames: `ready`, `open` (above), `{"t":"closed","ch":N}` when a device channel ends, `pong`.

Binary frames in both directions carry device traffic: `[channel id, 4 bytes big-endian][payload]`.

### 4.2 Device connection

- `/v1/device/{roomId}` opens a channel of kind `device`; `/v1/pair/{lookup}` resolves the offer and opens a channel of
  kind `pair` in that room. The relay picks the channel id `N` (unsigned 32-bit, never reused within a room's life).
- The relay sends the device `{"t":"status","host":"online"|"offline"}` at once and whenever it changes. A device may
  wait for an offline host for up to 10 minutes (then `4408`). When the host comes online the relay sends it `open`.
- Binary frames from the device are forwarded to the host with the channel header, and vice versa without it.
- `{"t":"ping"}` → `{"t":"pong"}` as for the host.

### 4.3 Limits and close codes

- Binary payload ≤ 65535 bytes (one Noise message); text frames ≤ 1024 bytes; anything larger closes with `4413`.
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
minutes. Logs carry no payloads, no secrets, and no lookups.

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
- **Message 2** (host → device, `e, ee, s, es`): payload = host hello, JSON
  `{"v":1,"name":"<computer name>","app":"<Atelier version>","platform":"darwin"|"win32"}`.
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
| `{"t":"welcome","host":{"name":…,"platform":…},"room":"<roomId>"}` | first message on every accepted channel; `room` only on `pair` channels |
| `{"t":"denied","reason":"declined"\|"expired"\|"unknown-device"\|"disabled"}` | pairing refused; the channel closes right after |
| `{"t":"state","projects":[Project],"sessions":[Session]}` | right after `welcome`, then whenever anything in it changes (coalesced, at most every 200 ms) |
| `{"t":"snapshot","id":…,"cols":C,"rows":R,"data":"…"}` | answer to `attach`: the terminal's screen as escape sequences |
| `{"t":"out","id":…,"data":"…"}` | terminal output after the snapshot, in order, nothing lost or duplicated |
| `{"t":"size","id":…,"cols":C,"rows":R}` | the terminal's size changed (another view took it, §6.3) |
| `{"t":"exit","id":…}` | the terminal ended |
| `{"t":"ok","rid":N}` / `{"t":"created","rid":N,"id":…}` | success |
| `{"t":"error","rid":N,"code":"not-found"\|"invalid"\|"busy"\|"failed","message":"…"}` | failure; `message` is short, human, English |
| `{"t":"bye","reason":"revoked"\|"disabled"\|"quitting"}` | the host ends the channel |

```
Project = { "id": string, "name": string, "color": 1…8 | null, "open": boolean }
Session = { "id": string, "project": string, "title": string, "claude": boolean,
            "state": "idle" | "running" | "waiting" | "done" | "error",
            "waitingFor"?: "permission" | "question", "createdAt": number /* ms */ }
```

- `projects`: every project with an open window, every project with a live terminal, then Atelier's recent projects,
  without duplicates, in that order. `open` says whether its window is open. `color` is the project's window color
  (null when project colors are off).
- `sessions`: the terminals Atelier shows in those projects (popped-out ones included). `state` is the state Atelier
  shows the user (background work counts as running; a limit-paused session is idle). `waitingFor` is present only
  while waiting.

### 6.2 Device → host

| Message | Effect |
|---|---|
| `{"t":"attach","rid":N,"id":…,"cols":C,"rows":R}` | start watching a terminal; the host resizes it to `C×R` (§6.3), sends `snapshot`, then `out`, then `ok` |
| `{"t":"detach","id":…}` | stop watching |
| `{"t":"input","id":…,"data":"…"}` | type into an attached terminal (≤ 64 KiB per message) |
| `{"t":"resize","id":…,"cols":C,"rows":R}` | the device's view changed size |
| `{"t":"create","rid":N,"project":…,"kind":"claude"\|"terminal"}` | start a session in a listed project, exactly as Atelier's own New Session / New Terminal would there (same command, account, flags and profile); answered with `created` |

`cols` and `rows` are integers 2…1000. Input to a terminal the device has not attached is refused (`error`, `invalid`).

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
  minute per channel. Beyond: `error` with `busy`; sustained abuse closes the channel.
- When more than 8 MiB of output is queued for a channel (a slow link), the host closes the channel; the device
  reconnects and attaches again.
- The device can't name paths, commands, accounts or profiles: only listed projects and terminals.
