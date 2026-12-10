<div align="center">

<img src="docs/images/mark.svg" width="88" height="88" alt="Atelier">

# Atelier Relay

**It forwards what it cannot read.**

The switchboard between [Atelier](https://github.com/atelieride/atelier) on your computer and
[Atelier for iPhone](https://github.com/atelieride/atelier-ios): both dial out to it, wherever they are, and it passes
end-to-end encrypted bytes between them. No accounts, no content, no history.

[Atelier for iPhone](https://github.com/atelieride/atelier-ios) ·
[App Store](https://apps.apple.com/app/atelier-ide/id6845129532) · [Atelier](https://github.com/atelieride/atelier) ·
[Protocol](docs/protocol.md) · [Design](docs/design.md) · [Privacy](https://useatelier.dev/privacy#iphone)

[![relay.useatelier.dev](https://img.shields.io/website?url=https%3A%2F%2Frelay.useatelier.dev%2Fv1%2Fhealth&label=relay.useatelier.dev&up_message=online&up_color=34D399&down_color=EC4899)](https://relay.useatelier.dev/v1/health)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-1B1B2E)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-EC4899)
![Noise end to end](https://img.shields.io/badge/Noise-end--to--end-34D399)
[![MIT license](https://img.shields.io/badge/license-MIT-8B5CF6)](LICENSE)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/relay-dark.svg">
  <img src="docs/images/relay-light.svg" width="100%" alt="Atelier on the computer and Atelier IDE on the iPhone both dial out to Atelier Relay over WebSockets; a Noise channel, end-to-end encrypted, runs from one to the other over it. All the relay keeps: which connections share a room, a pairing lookup for 5 minutes at most, two push counters for an hour at most.">
</picture>

| The relay sees | It never sees |
|---|---|
| Which connections belong to the same room, and their IP addresses | Your sessions, terminals, conversations or pictures |
| The size and timing of the encrypted frames | What you type or say, or what Claude answers |
| A pairing lookup, until its offer expires (5 minutes at most) | A pairing code, or the keys that encrypt the traffic |
| A room's two push counters, forgotten within the hour | A notification's text: it is sealed for the phone |
| The phone's push token, passed to Apple with each notice, never stored | Your projects, your files or your Claude accounts |

It logs none of it: no payloads, secrets, lookups or push tokens.

## How it works

Atelier (the **host**) and the iPhone app (the **device**) both dial out to the relay, which forwards bytes between
them: the app reaches an Atelier running on a computer, wherever both are.

**What it is:** a switchboard for end-to-end encrypted traffic. Every byte between a device and its host is a Noise
message the relay cannot read or alter undetected ([docs/protocol.md](docs/protocol.md) §5). The relay only knows
which encrypted stream belongs to which room.

**What it is not:** it has no accounts, no users, no content and no history. It never sees plaintext, keys or
pairing codes. It stores two things only: a live pairing offer (`lookup` → room, with its expiry), deleted as soon
as the offer expires (at most 5 minutes) or is withdrawn, and a room's push counters (four numbers), deleted once
their hour is over. Apart from alarms for its own deadlines, nothing else is written: rooms, channels and the other
rate limits live in memory and in the open WebSockets. Push notifications pass through to Apple sealed for the
device, and their tokens are never stored. It logs no payloads, secrets, lookups or push tokens, and Workers Logs
are off (`wrangler.jsonc`), since they would record request URLs.

The wire protocol is [docs/protocol.md](docs/protocol.md) (the relay implements §4 and its part of §7). The design
decisions are in [docs/design.md](docs/design.md).

## Run it locally

Node 22 or later.

```sh
npm install
npm run dev
```

`npm run dev` is `wrangler dev --ip 127.0.0.1 --port 8787`: the relay at `http://localhost:8787`, for Atelier on the
same Mac and for the iOS Simulator, and for nothing else on the network.

`npm run dev:lan` listens on every interface instead (macOS may ask whether to accept incoming connections), adding
`http://<the Mac's LAN address>:8787` for an iPhone on the same Wi-Fi (wrangler prints the addresses).

Check it with `curl http://localhost:8787/v1/health` (answers `ok`). Local Durable Object state goes to `.wrangler/`
(git-ignored). No Cloudflare account or login is needed to run it locally.

## Test

```sh
npm test            # Vitest inside the Workers runtime (workerd), every rule of protocol §4 and §7
npm run typecheck   # tsc, strict
```

Tests drive the real Worker over WebSockets (`exports.default.fetch` with `Upgrade: websocket`) and use
`runDurableObjectAlarm`, `runInDurableObject` and `evictDurableObject` to reach timeouts, inspect storage and check that
state survives hibernation. Time comes from `src/clock.ts`, which the tests freeze and move, so every expiry is exact
and no test waits on a real timer. APNs is a fake behind `transport` in `src/apns.ts`, and the tests sign with a P-256
key they generate. `vitest.config.ts` blanks the APNs bindings, since the test pool also reads `.dev.vars`.

## Smoke test against a running relay

With the relay running (`npm run dev` in another terminal):

```sh
npm run smoke                                  # against http://localhost:8787
node scripts/smoke.mjs https://relay.example   # against any relay
```

It plays a host with a random roomSecret, a device channel and a pairing channel opened through an offer, exchanges
binary frames both ways and checks routing, status frames, a push and close codes, then prints a PASS/FAIL line per
check. It needs nothing but Node 22 and uses random rooms only. It asks for 10 upgrades, so running it more than
about five times a minute from one address runs into the rate limit below (429).

The push goes to an all-zero device token, which belongs to no device. A relay without APNs credentials answers
`503 NotConfigured`. A relay with them hands the push to APNs, which should refuse the token with
`400 BadDeviceToken`; that answer proves the credentials and the connection to APNs work.

## Endpoints

| Path | Who | |
|---|---|---|
| `GET /v1/host/{roomId}` | Atelier | WebSocket; first frame `{"t":"auth","secret":…}` within 10 s |
| `GET /v1/device/{roomId}` | paired iPhone | WebSocket; opens a channel of kind `device` |
| `GET /v1/pair/{lookup}` | pairing iPhone | WebSocket; opens a channel of kind `pair` (its `open` names the lookup), or `404` before the upgrade |
| `GET /v1/health` | anyone | plain `200 ok` |

Path parameters must be the canonical base64url form of 32 bytes (43 symbols); anything else is `400`. Other paths are
`404`, other methods `405`, a WebSocket endpoint asked without an upgrade `426`.

## Limits

| Limit | Value | Beyond |
|---|---|---|
| Host authentication | first frame within 10 s | close `4408` |
| A device waiting for an offline host | 10 minutes | close `4408` |
| Device channels per room (`device` and `pair` together) | 8 | close `4429` |
| Live offers per room | 2, `ttl` 1…300 s | a third replaces the oldest |
| Binary payload | 65535 bytes (plus the 4-byte channel header from the host) | close `4413` |
| Text frame | 1024 UTF-8 bytes from a device, 4096 from the host (a `push` carries a sealed payload) | close `4413` |
| Traffic a device connection sends, per 10 s | 400 frames and 4 MiB | close `4429` |
| Traffic the host connection sends (all its channels), per 10 s | 4000 frames and 32 MiB | close `4429` |
| New WebSocket upgrades per client address | burst of 60, then 1 per second | HTTP `429`, `Retry-After: 1` |
| Pushes per room | 30 a minute and 300 an hour | `pushed` with status `429`, nothing sent |

- The traffic budget counts frames the relay receives on a connection. Keep-alives (`{"t":"ping"}` exactly) are
  answered by the runtime without waking the room and do not count. The host's connection carries all its channels,
  hence its larger budget (400 frames and about 3.3 MB per second in all); the host coalesces terminal output to stay
  far below it.
- The upgrade limit is a token bucket per address in a small Durable Object (`UpgradeGate`), kept in memory only. It
  works the same under `wrangler dev` and deployed. IPv6 clients count per /64. Requests refused before the upgrade
  (`400`, `405`, `426`) cost nothing.
- The push limits are two fixed windows, each starting with the first push after the previous one ended. They are
  stored, so they hold across hibernation, and refused pushes do not count.
- All numbers are in [src/limits.ts](src/limits.ts).

## Push notifications

Atelier asks the relay to wake a device with a `push` frame. The relay sends it to Apple Push Notification service
(APNs) and answers `{"t":"pushed","id":…,"status":S,"reason":…}` (protocol §7). The notification's text is sealed
for the device: the relay forwards it without reading it.

| Status | Meaning |
|---|---|
| APNs' own: `200`, `400 BadDeviceToken`, `410 Unregistered`, … | what APNs answered |
| `429` | the room's push limit (above) |
| `502 Unreachable`, `502 Timeout` | APNs could not be reached, or did not answer within 10 s |
| `503 NotConfigured` | the relay has no APNs credentials, or its key does not load |

The relay needs an APNs authentication key from developer.apple.com: the `.p8` file, its 10-character key id, and
the team id. The key works for both APNs environments and for every app of the team. The topics, the apps' bundle ids
(`dev.useatelier.app`, the App Store app, then `dev.useatelier.ios`, the TestFlight app), are the plain var
`APNS_TOPIC` in `wrangler.jsonc`, separated by spaces or commas: a push is tried with each in turn while APNs answers
`DeviceTokenNotForTopic` or `TopicDisallowed`, since the host doesn't say which app a device token is for.

**Locally**, the secrets go in `.dev.vars` (git-ignored), with the `.p8` file's lines inside double quotes:

```sh
APNS_KEY_P8="-----BEGIN PRIVATE KEY-----
<the lines of the .p8 file>
-----END PRIVATE KEY-----"
APNS_KEY_ID=<key id>
APNS_TEAM_ID=<team id>
```

Under `wrangler dev`, though, the relay can't reach APNs. workerd's local `fetch` speaks HTTP/1.1, and APNs speaks
HTTP/2 only, so a configured local relay answers `502 Unreachable`. Without `.dev.vars` it answers
`503 NotConfigured`, which is what the smoke test expects. The tests never need either: they use a fake APNs.

**On Cloudflare** (the product owner, with the Cloudflare login of *Deploying*), each secret is set once:

```sh
npx wrangler secret put APNS_KEY_P8 < AuthKey_<key id>.p8
npx wrangler secret put APNS_KEY_ID
npx wrangler secret put APNS_TEAM_ID
```

Then `node scripts/smoke.mjs https://relay.useatelier.dev` should report that the relay reached APNs
(`400 BadDeviceToken`). If it reports `502`, the deployed Worker can't reach APNs over HTTP/2 either.

- The provider token (an ES256 JWT that WebCrypto signs) is shared by every room in an isolate, and reused for at
  most 50 minutes, or until APNs reports `ExpiredProviderToken`. APNs refuses a key whose tokens are renewed more
  often than every 20 minutes.
- The request to APNs runs beside the room's queue, so terminal traffic keeps flowing while APNs answers. `pushed`
  goes to the connection that sent the `push`; if that connection is gone, the answer is dropped.
- Without credentials the relay counts nothing: it has nothing to send. Its own `429` carries no reason. Of APNs'
  error bodies, only a single-word `reason` is passed on.

## How it is built

| File | What |
|---|---|
| `src/index.ts` | The Worker: validates every request, rate-limits upgrades, resolves lookups, hands upgrades to rooms. |
| `src/room.ts` | `Room`, one Durable Object per roomId: host auth, device channels, routing, status, offers, pushes, limits, timeouts. |
| `src/offer.ts` | `Offer`, one Durable Object per lookup: the index from a pairing lookup to its room, until it expires. |
| `src/gate.ts` | `UpgradeGate`, one Durable Object per client address: the upgrade token bucket. |
| `src/frames.ts` | Strict parsing of host and device text frames, `push` included. |
| `src/apns.ts` | The APNs client: credentials, the ES256 provider token, one request per push, the answer for the host. |
| `src/push.ts` | The per-room push limits: two counted windows. |
| `src/auth.ts` | The roomSecret check (SHA-256, constant-time comparison). |
| `src/ids.ts`, `src/address.ts` | Base64url ids; rate-limit keys from client addresses. |
| `src/limits.ts`, `src/codes.ts`, `src/clock.ts` | The protocol's numbers, close codes, and the clock tests move. |

Rooms use the WebSocket Hibernation API: an idle room costs nothing, each socket keeps what it needs in its
attachment (including the channel counter, so ids are never reused while anyone is connected), and pings are
auto-answered. All Durable Objects are SQLite-backed, the kind the Workers Free plan offers.

Behaviour the protocol leaves to the relay:

- A host `close` frame without a code, or with one outside 4000…4999, closes the channel with `4410`.
- The host gets `closed` for every channel that ends while it is connected, including the ones it closed itself.
- After a host replacement (`4409`) every device gets `status` offline then online: the new host session needs a new
  handshake, and the new host gets `open` for every channel.
- Binary frames from a device while its host is offline are dropped; host frames for a channel that no longer exists
  are dropped (the host is not closed for that race).
- A live lookup stays with the room that offered it first; another room's offer for it has no effect.
- Offers survive the host disconnecting until they expire or are withdrawn; a device pairing meanwhile waits for the
  host like any other channel.
- `4404` is never sent: unknown lookups are refused with HTTP `404` before the upgrade, and a device may wait for a
  host that has not connected yet (its room exists as soon as anyone connects).

## Deploying

The relay is live at `https://relay.useatelier.dev`, on the Workers Free plan of the Cloudflare account that holds the
`useatelier.dev` zone. It has no other address: `workers_dev` and `preview_urls` are off. Every write to that account
(a deploy, a secret, a domain, a setting) needs the product owner's explicit OK, and nothing that costs money is ever
turned on.

1. `npx wrangler login` (the product owner's account; `npx wrangler whoami` shows what it sees).
   The account's id stays out of this public repository: `.env` (git-ignored) holds
   `CLOUDFLARE_ACCOUNT_ID=<the id whoami shows>`, which wrangler reads, so a deploy can't land on another account.
2. `npm run typecheck && npm test`, then `npx wrangler deploy --dry-run`: the bindings it lists are the three Durable
   Objects and `APNS_TOPIC`, nothing else.
3. `npm run deploy` (`wrangler deploy`): it uploads the Worker and keeps the custom domain `relay.useatelier.dev`
   attached (DNS record and certificate made by Cloudflare).
4. `curl https://relay.useatelier.dev/v1/health` answers `ok`, then `npm run smoke -- https://relay.useatelier.dev`.

The APNs secrets of *Push notifications* are not set yet: until they are, a `push` is answered `503 NotConfigured`.

## Maintaining

- Versions are pinned exactly and the lockfile is committed. `npm install` and `npm ci` work with npm 10 from the
  lockfile, but npm 10.9 fails to resolve this dependency tree from scratch (`Cannot read properties of null (reading
  'edgesOut')`): to add or upgrade a dependency, use `npx npm@11 install --save-exact --save-dev <pkg>@<version>`.
- `@cloudflare/vitest-pool-workers` (0.23.0, with Vitest 4.1.12) has been renamed `@cloudflare/vitest-plugin`. Its
  bundled workerd supports compatibility dates up to 2026-08-15, which is why `compatibility_date` stays at
  2026-08-01; move both together.

## License

[MIT](LICENSE) © Francesco Musso.

Atelier is an independent project, not affiliated with Anthropic or Apple. Claude is a trademark of Anthropic;
iPhone, iPad, App Store and Apple Push Notification service are trademarks of Apple Inc.
