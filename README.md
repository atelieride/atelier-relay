# atelier-relay

The relay behind Atelier Remote: a Cloudflare Worker that lets the Atelier iOS app use an Atelier running on a
computer, wherever both are. Atelier (the **host**) and the iPhone app (the **device**) both dial out to the relay,
and it forwards bytes between them.

**What it is:** a switchboard for end-to-end encrypted traffic. Every byte between a device and its host is a Noise
message the relay cannot read or alter undetected ([docs/protocol.md](docs/protocol.md) §5). The relay only knows
which encrypted stream belongs to which room.

**What it is not:** it has no accounts, no users, no content and no history. It never sees plaintext, keys or
pairing codes. The only state it stores is a live pairing offer (`lookup` → room, with its expiry), deleted as soon
as the offer expires (at most 5 minutes) or is withdrawn. Apart from alarms for its own deadlines, nothing else is
written: rooms, channels and rate limits live in memory and in the open WebSockets. It logs no payloads, secrets or lookups, and Workers Logs are off
(`wrangler.jsonc`), since they would record request URLs.

The wire protocol is [docs/protocol.md](docs/protocol.md) (the relay implements §4). The design decisions are in
[docs/design.md](docs/design.md).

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
npm test            # Vitest inside the Workers runtime (workerd), every rule of protocol §4
npm run typecheck   # tsc, strict
```

Tests drive the real Worker over WebSockets (`exports.default.fetch` with `Upgrade: websocket`) and use
`runDurableObjectAlarm`, `runInDurableObject` and `evictDurableObject` to reach timeouts, inspect storage and check that
state survives hibernation. Time comes from `src/clock.ts`, which the tests freeze and move, so every expiry is exact
and no test waits on a real timer.

## Smoke test against a running relay

With the relay running (`npm run dev` in another terminal):

```sh
npm run smoke                                  # against http://localhost:8787
node scripts/smoke.mjs https://relay.example   # against any relay
```

It plays a host with a random roomSecret, a device channel and a pairing channel opened through an offer, exchanges
binary frames both ways and checks routing, status frames and close codes, then prints a PASS/FAIL line per check.
It needs nothing but Node 22 and uses random rooms only. It asks for 10 upgrades, so running it more than about five
times a minute from one address runs into the rate limit below (429).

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

- The traffic budget counts frames the relay receives on a connection. Keep-alives (`{"t":"ping"}` exactly) are
  answered by the runtime without waking the room and do not count. The host's connection carries all its channels,
  hence its larger budget (400 frames and about 3.3 MB per second in all); the host coalesces terminal output to stay
  far below it.
- The upgrade limit is a token bucket per address in a small Durable Object (`UpgradeGate`), kept in memory only. It
  works the same under `wrangler dev` and deployed. IPv6 clients count per /64. Requests refused before the upgrade
  (`400`, `405`, `426`) cost nothing.
- All numbers are in [src/limits.ts](src/limits.ts).

## How it is built

| File | What |
|---|---|
| `src/index.ts` | The Worker: validates every request, rate-limits upgrades, resolves lookups, hands upgrades to rooms. |
| `src/room.ts` | `Room`, one Durable Object per roomId: host auth, device channels, routing, status, offers, limits, timeouts. |
| `src/offer.ts` | `Offer`, one Durable Object per lookup: the index from a pairing lookup to its room, until it expires. |
| `src/gate.ts` | `UpgradeGate`, one Durable Object per client address: the upgrade token bucket. |
| `src/frames.ts` | Strict parsing of host and device text frames. |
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

## Deploying (later)

Deploying needs the product owner's Cloudflare login (`npx wrangler login`), then `npm run deploy`
(`wrangler deploy`), and the custom domain `relay.useatelier.dev` attached to the Worker. It runs on the Workers Free
plan. Nothing has been deployed from this repository yet.

## Maintaining

- Versions are pinned exactly and the lockfile is committed. `npm install` and `npm ci` work with npm 10 from the
  lockfile, but npm 10.9 fails to resolve this dependency tree from scratch (`Cannot read properties of null (reading
  'edgesOut')`): to add or upgrade a dependency, use `npx npm@11 install --save-exact --save-dev <pkg>@<version>`.
- `@cloudflare/vitest-pool-workers` (0.23.0, with Vitest 4.1.12) has been renamed `@cloudflare/vitest-plugin`. Its
  bundled workerd supports compatibility dates up to 2026-08-15, which is why `compatibility_date` stays at
  2026-08-01; move both together.
