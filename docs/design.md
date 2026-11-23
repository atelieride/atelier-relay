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

## v1.1: the phone shows what the sidebar shows

Decided with the product owner after trying v1 on the Simulator: the phone should carry everything Atelier knows
about sessions, arranged as the desktop arranges it, plus push notifications, before anything goes online. Protocol
§6.1, §6.2, §6.5 and §7 hold the contract.

### Goals

- **The same arrangement as the sidebar**: workspaces, their activities (in their colors), and the sections Needs you
  / Ready for review / Working / Idle when grouping by state, Resume, Terminals; pins and manual order as on the Mac.
- **Everything a row shows on the Mac**: the session's color, what it is doing or waiting for, the context ring, model,
  account, Plan/Bypass, subagents, ports, the pull request and its checks, cost, "28m ago"; and on top the 5-hour and
  7-day limits of each Claude account with the time to reset.
- **Actions**: Allow / Deny a permission straight from the row (acted on only while that same request is still
  pending), Resume and Dismiss, Rename, Close (confirmed on the phone), New session inside a workspace or activity with
  a choice of account.
- **Push notifications** with the app closed: a session waiting, finished, stopped with an error. The phone rings
  **only while the user is away from the Mac** (the Mac idle for 2 minutes or its screen locked); Settings › iPhone in
  Atelier chooses the events (all three on by default; "finished" honours Atelier's "only after working for") and can
  turn the "only when away" rule off. The text is sealed for the phone: neither the relay nor Apple reads it. A tap
  opens the session.
- **iPhone Duo from the start**: folded, the content fills the left and the actions sit in a vertical rail on the
  right, under the clock, where the system puts its own status column and Dock; unfolded, the list and the terminal
  side by side. Touch ID unlocks it. Every screen is checked on an iPhone 17 Pro simulator and on an iPhone Duo one.

### Non-goals (still)

Editor, files, diffs, git, Settings from the phone; Ask; answering a question (AskUserQuestion) or a plan from the row
(they open the terminal); actions inside a notification; Android; accounts.

### Decisions

**Atelier.**
- Workspaces, activities, pins, manual order and group-by-state live in each project window's renderer
  (localStorage). The project's main window sends a snapshot of them to main whenever they change (one new IPC,
  strict schema, app pages only); main keeps the last one per project, persists it in `ATELIER_HOME/remote/layouts.json`
  (0600, atomic) so the phone has it while the window is closed, and sends `layout`. Nothing in the desktop's own
  behaviour changes.
- `section` and `detail` are computed in main with the same rules as the sidebar's grouping and row subtitle; a test
  holds main's results equal to the renderer's for every state.
- `wait` is a digest of the terminal id and the session's current wait (its state, wait kind, activity and last
  update), so an `answer` meant for an earlier request is refused.
- New sessions from the phone join their `place` through the project's window when it is open; otherwise they land
  where Atelier puts new rows (the place in front).
- Push decisions reuse Atelier's own notification trackers (waiting, finished after the minimum working time,
  error), grouped the same way, at most one notice per session every 30 s. "Away" comes from the system's idle time
  and lock state.
- The account list and usage come from Atelier's accounts and the status-line usage it already collects: names and
  colors only.

**iOS app.**
- The grouping of §6.5 as a pure, unit-tested model in AtelierCore; the views only draw it.
- A notification service extension target and an app group shared with the app, for the push keys. The app asks for
  notification permission after the first pairing, with a short explanation, and registers with the host on every
  connection (tokens change).
- Adaptive layout by size class and by the window's safe area: the Duo's folded screen has its status column on the
  right, which becomes the action rail. A dedicated "Atelier Test Duo" simulator (never the user's own Duo).

**Relay.**
- `push` on the host connection; APNs over HTTPS with an ES256 provider token signed by WebCrypto from secrets
  (`APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_TOPIC`), never logged; per-room counters as the only new
  state. The first step is a spike proving APNs is reachable from `wrangler dev` and from a deployed Worker (APNs
  speaks HTTP/2 only).

### What the product owner provides, when the code is ready

On developer.apple.com: the App ID `dev.useatelier.ios` with Push Notifications and an App Group, the extension's App ID,
and an APNs authentication key (`.p8`, its key id, the team id). Until then pushes are tested with `simctl push`
(the extension and the tap) and the relay against a mocked APNs.
