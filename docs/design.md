# Atelier Remote: design (v1)

The wire protocol is in [protocol.md](protocol.md); this document says what we build around it and why.

## Intent

Atelier users run many Claude Code sessions on their computer. When they step away, they want to keep an eye on those
sessions and act on them from their iPhone: see which session waits for them, open it, answer, type, start a new
one. This is meant for every Atelier user eventually (App Store), so it is built properly and securely from the start.

## Goals (v1)

- Pair an iPhone with an Atelier by **QR code** or by **typing a 12-symbol code**. No accounts.
- From the phone: projects, their sessions and each session's state, live; open a session's terminal full screen,
  read and type (with the keys an iPhone lacks); start a new Claude session or terminal in a project.
- Works at home and away: both sides dial out to a **relay**, which forwards end-to-end encrypted traffic it cannot
  read. During development the relay runs on the developer's Mac; later it is deployed to Cloudflare with the same
  code.
- Atelier shows that a phone is connected (footer pill) and which sessions are open on it (a phone badge on the tab
  and the sidebar row).
- Atelier lists paired devices and can remove any; removing closes its connection at once.

## Non-goals (v1)

- Push notifications while the app is closed (needs an APNs sender; the relay is where it will live).
- Using the phone while Atelier is quit (Atelier must run; its windows may be closed).
- Editor, files, git, diffs, Source Control, Settings from the phone. Closing or renaming sessions from the phone.
- Accounts, multi-user sharing, Android, a direct LAN connection.

## Anti-goals (failure even if it works)

- The relay, or anyone on the network, able to read or alter what flows between phone and computer.
- Atelier accepting inbound connections or listening on any port.
- A paired phone usable by whoever picks it up unlocked: the app locks behind Face ID / passcode.
- Any change to `atelierd` (a change there forces an `atelierd` restart that closes users' sessions).
- Tests touching the developer's own Atelier, Keychain, clipboard, or the user's simulators.

## Constraints from Atelier

- Network from the main process only, in modules allowed by `tests/integration/connectors-readonly.test.ts` (the
  relay client is added there with its reason; the token `WebSocket` must not appear elsewhere in `src/`).
- Secrets at rest through `safeStorage` via the existing secret store (`secretStoreFor`, faked in e2e with
  `ATELIER_TEST_FAKE_SAFE_STORAGE=1`). If encryption is unavailable, remote access stays unavailable (never plaintext
  keys).
- Files under `ATELIER_HOME` written atomically 0600 and listed in `tests/integration/write-apis.test.ts`.
- New source files and specs get their line in `tests/e2e/areas.ts`; new `window.atelier` methods get demo answers
  (inert, `notInDemo`); menu items get palette entries and keep `shortcuts-menu` green; comments stand on their own;
  `public-tree` stays green.
- Test-only switches go through `devEnv()` (e.g. `ATELIER_TEST_RELAY_URL`).

## Approaches considered

1. **Relay with end-to-end encryption (chosen).** Both sides dial out; works anywhere; the computer opens no port;
   one code path to build and test; same model as other remote-control products. Costs a small hosted service later
   (Cloudflare Workers + Durable Objects, free tier at first).
2. **Direct LAN connection first, relay later.** Faster on the same Wi-Fi, but Atelier would listen on the network
   (the riskiest part), needs Local Network permissions on both sides, and works only at home. Rejected.
3. **Tailscale-style bring-your-own network.** No service to run, but every user must install and configure a VPN.
   Rejected for an App Store product; a self-hosted relay covers the "no third party" case later.

Pairing by account was set aside for later; QR and typed code first (decided with the product owner).

## Decisions

### Relay (`atelier-relay`)

- Cloudflare Worker in TypeScript with Durable Objects using the WebSocket Hibernation API: one `Room` object per
  `roomId`, one small object per pairing `lookup` (or a room-side index) to resolve offers, auto-responded keep-alives
  so idle rooms cost nothing.
- `npm run dev` runs it locally with `wrangler dev` (workerd) on 127.0.0.1, reachable from the Simulator at
  `http://localhost:8787`; `npm run dev:lan` (`--ip 0.0.0.0`) adds a phone on the same Wi-Fi at
  `http://<Mac LAN IP>:8787`.
- Tests with Vitest in the Workers runtime (`@cloudflare/vitest-pool-workers`), covering every rule in protocol §4:
  auth, replacement, offers and expiry, routing, framing, limits, close codes.
- Deployment (`wrangler deploy`, domain `relay.useatelier.dev`) is a later step that needs the product owner's
  Cloudflare login.

### Atelier (Mac side)

- New main-process module `src/main/remote/` (the name `companion` is taken by Ask):
  - `noise.ts`: Noise XX / XXpsk3 over `node:crypto` (X25519, AES-256-GCM, SHA-256, HMAC), validated against
    the official cacophony vectors for both protocol names, plus interop vectors it generates for the iOS app.
  - `code.ts`: pairing code generation (CSPRNG), normalisation, formatting, PBKDF2 derivation (protocol §2).
  - `identity.ts`: `roomSecret` and `hostStatic`, created on first enable, stored encrypted via the secret store.
  - `devices.ts`: `ATELIER_HOME/remote/devices.json` (0600): `{ id, name, model, key, pairedAt, lastSeenAt }`.
  - `relay-link.ts`: the only file with a WebSocket (Node's global client); auth, reconnect with jittered backoff,
    channel multiplexing. Relay URLs: `https` anywhere, `http` only to loopback and private addresses.
  - `channel.ts`: one Noise session per device channel, fragmentation, strict zod schemas for every message, the
    limits of protocol §6.4.
  - `remote-hub.ts`: state publishing (from `TerminalHub.allTerminals()` / `onTerminals`, open windows, recent
    projects, project colors), attach/detach/input/resize as a non-window watcher of `TerminalHub`, session creation
    through a hub method modelled on `createAutomatedSession` (with `freshEnv`, the same `sessionCommand` /
    terminal profile the UI uses, cwd = project root), the size policy of protocol §6.3, pairing (code lifetime,
    attempts, the confirmation round-trip with the renderer), device removal.
- Settings: `remoteAccess` (boolean, default false) and `remoteRelay` (string URL, default
  `https://relay.useatelier.dev`); test override `ATELIER_TEST_RELAY_URL` through `devEnv()`. With `remoteAccess`
  off, no relay connection exists.
- UI (Aurora, existing patterns):
  - Settings › **iPhone**: "Allow access from iPhone" toggle; "Pair iPhone…"; paired devices (model, connected now
    or last seen, Remove); Relay server field with a hint.
  - **Pairing sheet** (modal): QR code (inline SVG), the code in JetBrains Mono (`7K4Q-9MXD-2HTR`), a countdown that
    renews the code by itself, two short steps. When a phone presents the code, the sheet turns into the question
    "Allow iPhone 16 Pro to use Atelier?" with Allow / Deny; success closes it with a toast "iPhone paired".
  - **Footer pill** while a device is connected (phone icon, soft glow); tooltip names the devices; click opens
    Settings › iPhone.
  - **Phone badge** on tabs and sidebar rows of terminals a device is attached to (like the popped-out marker).
  - Menu item and palette command "Pair iPhone…".
- Tests: unit tests per module (vectors, schemas, stores, relay link against an in-process test relay built on the
  `ws` dev dependency); a Playwright e2e with a fake phone (Node, using `noise.ts`) through the test relay: pair by
  code, Allow, receive state, attach, type `echo`, see the output, pill and badge visible (screenshots through
  `look()`), remove the device and see the phone dropped.

### iOS app (`atelier-ios`)

- SwiftUI, iOS 18+, iPhone first (iPad works). Project generated by XcodeGen from `project.yml` (binary fetched by a
  script into the repo, git-ignored, checksum-verified; the generated project is committed so Xcode opens it as is).
- Dependencies: **SwiftTerm** (MIT) for the terminal. Crypto with CryptoKit (X25519, AES.GCM, SHA-256, HMAC) and
  CommonCrypto (PBKDF2). No other third-party code.
- Keys in the Keychain (`WhenUnlockedThisDeviceOnly`, never synced). App lock with Face ID / passcode at launch and
  after a minute in the background; a privacy cover hides content in the app switcher. No terminal content in logs.
- Screens: Welcome (Scan QR / Enter code) → Pairing (waiting for "Allow" on the computer) → Sessions (projects with
  their color, sessions with state dot and label, waiting ones stand out; computer name and connection state on
  top; "+" for New session: project + Claude or Terminal) → Terminal (SwiftTerm full screen, Aurora colors, JetBrains
  Mono, accessory bar Esc · Tab · Ctrl · arrows · ⇧⏎ · paste; "Fit to iPhone" when another view owns the size) →
  Settings (paired computers and Unpair, app lock, about; Debug builds: relay override).
- Default relay: Release `https://relay.useatelier.dev`; Debug `http://localhost:8787`. ATS exceptions for local
  networking only in Debug.
- Tests: unit tests for Noise (cacophony + interop vectors), code derivation, framing and message coding; UI tests
  against an in-app fake host.

## Local end-to-end check (the milestone)

1. `atelier-relay`: `npm run dev` (relay on port 8787).
2. A dev Atelier from the Atelier worktree with its own temporary `ATELIER_HOME`, relay set to
   `http://localhost:8787`, remote access on.
3. The app in a dedicated Simulator (never the existing ones): Enter code → Allow on the computer → sessions appear →
   open one → type → it shows in Atelier; Atelier shows the pill and the badge. Screenshots of both sides.
4. Then on the real iPhone (installed by cable): relay set to the Mac's LAN address on both sides, scan the QR.

## Left to the builders

Exact component structure, file names inside each module, styling details within Aurora, reconnect timings, how the
fake host and the fake phone are organised, and anything protocol.md and this document leave open, as long as it
keeps their rules.
