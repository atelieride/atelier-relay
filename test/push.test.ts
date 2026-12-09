import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { transport } from "../src/apns";
import { clock } from "../src/clock";
import { fromB64url } from "../src/ids";
import {
  b64url,
  channelOf,
  closeAll,
  connect,
  framed,
  freezeClock,
  newIdentity,
  openHost,
  randomBytes,
  restoreClock,
  roomStub,
  shiftClock,
  type Peer,
} from "./support";

/** The Worker's bindings, which the Room reads its APNs credentials from. */
const bindings = env as unknown as Record<string, string>;
const NO_CREDENTIALS = { APNS_KEY_P8: "", APNS_KEY_ID: "", APNS_TEAM_ID: "" };
/** The topics wrangler.jsonc gives the relay, put back after a test that sets its own. */
const TOPICS = bindings.APNS_TOPIC;

afterEach(() => {
  closeAll();
  restoreClock();
  Object.assign(bindings, NO_CREDENTIALS, { APNS_TOPIC: TOPICS });
});

const KEY_ID = "KEY1234567";
const TEAM_ID = "TEAM987654";

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

interface FakeApns {
  /** The public half of the key the relay signs with. */
  publicKey: CryptoKey;
  /** Every request the relay sent, in order. */
  sent: Sent[];
}

/** Gives the relay an APNs key made for this test, and puts a fake APNs behind it that answers with `answer`. */
async function fakeApns(answer: (sent: Sent) => Response | Promise<Response> = () => new Response(null, { status: 200 })): Promise<FakeApns> {
  const { privateKey, publicKey } = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", privateKey)) as ArrayBuffer);
  const lines = btoa(String.fromCharCode(...pkcs8)).match(/.{1,64}/g) ?? [];
  // As Apple hands it out: a .p8 file, PEM with 64-symbol lines.
  const pem = ["-----BEGIN PRIVATE KEY-----", ...lines, "-----END PRIVATE KEY-----", ""].join("\n");
  Object.assign(bindings, { APNS_KEY_P8: pem, APNS_KEY_ID: KEY_ID, APNS_TEAM_ID: TEAM_ID });

  const sent: Sent[] = [];
  vi.spyOn(transport, "fetch").mockImplementation(async (url, init) => {
    // As fetch would send it, headers it adds by itself included.
    const request = new Request(url, init);
    const seen: Sent = { url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body: await request.text() };
    sent.push(seen);
    return answer(seen);
  });
  return { publicKey, sent };
}

const json = (value: unknown, status: number) => new Response(JSON.stringify(value), { status });

/** The provider token's header and claims, once its ES256 signature checks out against `publicKey`. */
async function verifiedToken(authorization: string | undefined, publicKey: CryptoKey): Promise<{ header: unknown; claims: unknown }> {
  const token = /^bearer (.+)$/.exec(authorization ?? "")?.[1] ?? "";
  const [header = "", claims = "", signature = ""] = token.split(".");
  const signed = new TextEncoder().encode(`${header}.${claims}`);
  const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, fromB64url(signature), signed);
  expect(valid, "the token's signature").toBe(true);
  const decode = (part: string) => JSON.parse(new TextDecoder().decode(fromB64url(part))) as unknown;
  return { header: decode(header), claims: decode(claims) };
}

const nowSeconds = () => Math.floor(clock.now() / 1000);

/** A well-formed push frame (protocol §7), with `fields` replacing or adding to it. */
function pushFrame(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    t: "push",
    id: b64url(randomBytes(16)),
    to: "a1".repeat(32),
    env: "sandbox",
    k: b64url(randomBytes(8)),
    p: b64url(randomBytes(300)),
    ...fields,
  };
}

/** Sends a push and returns the relay's answer to it. */
async function push(host: Peer, fields: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const frame = pushFrame(fields);
  host.sendJson(frame);
  const answer = (await host.json()) as Record<string, unknown>;
  expect(answer).toMatchObject({ t: "pushed", id: frame.id });
  return answer;
}

describe("push frames", () => {
  it("answers a relay without APNs credentials with 503 NotConfigured, echoing the id", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const frame = pushFrame({ c: "session-1" });
    host.sendJson(frame);
    expect(await host.json()).toEqual({ t: "pushed", id: frame.id, status: 503, reason: "NotConfigured" });
    expect(await push(host, { env: "production" })).toMatchObject({ status: 503, reason: "NotConfigured" });
    // Nothing to send, so nothing to count either.
    const keys = await runInDurableObject(roomStub(id.roomId), (_room, state) => [...state.storage.kv.list()].map(([key]) => key));
    expect(keys).toEqual([]);
  });

  it("accepts every field at its bounds", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    for (const fields of [
      { to: "0".repeat(64) },
      { to: "F".repeat(200) },
      { to: "0123456789abcdefABCDEF".repeat(4).slice(0, 64) },
      { env: "production" },
      { k: "-_AZaz09-_A" },
      { p: "A" },
      { p: "-_".repeat(1024) },
      { c: "x" },
      { c: "A-z_0".repeat(13).slice(0, 64) },
      { id: "-".repeat(22) },
    ]) {
      expect(await push(host, fields), JSON.stringify(fields)).toMatchObject({ status: 503 });
    }
    expect(host.isClosed).toBe(false);
  });

  it("fits the largest push in a host text frame", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const frame = pushFrame({ to: "f".repeat(200), p: "p".repeat(2048), c: "c".repeat(64) });
    expect(new TextEncoder().encode(JSON.stringify(frame)).byteLength).toBeGreaterThan(1024);
    host.sendJson(frame);
    expect(await host.json()).toMatchObject({ t: "pushed", id: frame.id });
  });

  it("closes the host with 4400 on a malformed push", async () => {
    const id = await newIdentity();
    const frames: Record<string, unknown>[] = [
      pushFrame({ id: undefined }),
      pushFrame({ to: undefined }),
      pushFrame({ env: undefined }),
      pushFrame({ k: undefined }),
      pushFrame({ p: undefined }),
      pushFrame({ extra: 1 }),
      pushFrame({ id: 7 }),
      pushFrame({ id: "a".repeat(21) }),
      pushFrame({ id: "a".repeat(23) }),
      pushFrame({ id: "a".repeat(21) + "=" }),
      pushFrame({ to: "0".repeat(63) }),
      pushFrame({ to: "0".repeat(201) }),
      pushFrame({ to: "g".repeat(64) }),
      pushFrame({ to: " " + "0".repeat(64) }),
      pushFrame({ to: 1 }),
      pushFrame({ env: "development" }),
      pushFrame({ env: "Sandbox" }),
      pushFrame({ k: "a".repeat(10) }),
      pushFrame({ k: "a".repeat(12) }),
      pushFrame({ k: "a".repeat(10) + "+" }),
      pushFrame({ p: "" }),
      pushFrame({ p: "a".repeat(2049) }),
      pushFrame({ p: "ab+/" }),
      pushFrame({ p: "abc=" }),
      pushFrame({ p: 42 }),
      pushFrame({ c: "" }),
      pushFrame({ c: "a".repeat(65) }),
      pushFrame({ c: "a.b" }),
      pushFrame({ c: "a b" }),
      pushFrame({ c: null }),
      pushFrame({ c: 5 }),
    ];
    for (const frame of frames) {
      const host = await openHost(id);
      host.sendJson(frame);
      expect((await host.closed()).code, JSON.stringify(frame)).toBe(4400);
    }
  });

  it("closes a host that sends push before authenticating with 4401", async () => {
    const id = await newIdentity();
    const host = await connect(`/v1/host/${id.roomId}`);
    host.sendJson(pushFrame());
    expect((await host.closed()).code).toBe(4401);
  });

  it("closes a device channel that sends push with 4400", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const device = await connect(`/v1/device/${id.roomId}`);
    expect(await device.text()).toBe('{"t":"status","host":"online"}');
    expect(await host.json()).toMatchObject({ t: "open" });
    device.sendJson(pushFrame());
    expect((await device.closed()).code).toBe(4400);
    await host.json();
    await host.quiet();
  });
});

describe("APNs requests", () => {
  it("sends APNs the request of protocol §7 and answers with its status", async () => {
    freezeClock();
    const apns = await fakeApns();
    const host = await openHost(await newIdentity());
    const frame = pushFrame({ c: "session-7" });
    host.sendJson(frame);
    expect(await host.json()).toEqual({ t: "pushed", id: frame.id, status: 200 });

    expect(apns.sent).toHaveLength(1);
    const [sent] = apns.sent;
    expect(sent?.url).toBe(`https://api.sandbox.push.apple.com/3/device/${frame.to}`);
    expect(sent?.method).toBe("POST");
    expect(sent?.headers).toEqual({
      authorization: expect.stringMatching(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/),
      // The first of wrangler.jsonc's topics: the App Store app's.
      "apns-topic": "dev.useatelier.app",
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-expiration": String(nowSeconds() + 3600),
      "apns-collapse-id": "session-7",
    });
    expect(sent?.body).toBe(
      `{"aps":{"alert":{"title":"Atelier","body":"A session needs you"},"sound":"default","mutable-content":1},"k":"${frame.k}","p":"${frame.p}"}`,
    );
  });

  it("sends production pushes to api.push.apple.com, without apns-collapse-id when there is no c", async () => {
    const apns = await fakeApns();
    const host = await openHost(await newIdentity());
    const frame = pushFrame({ env: "production" });
    host.sendJson(frame);
    expect(await host.json()).toEqual({ t: "pushed", id: frame.id, status: 200 });
    expect(apns.sent[0]?.url).toBe(`https://api.push.apple.com/3/device/${frame.to}`);
    expect(Object.keys(apns.sent[0]?.headers ?? {}).sort()).toEqual([
      "apns-expiration",
      "apns-priority",
      "apns-push-type",
      "apns-topic",
      "authorization",
    ]);
  });

  it("signs the provider token with ES256 from the relay's key, key id and team id", async () => {
    freezeClock();
    const apns = await fakeApns();
    const host = await openHost(await newIdentity());
    await push(host);
    expect(await verifiedToken(apns.sent[0]?.headers.authorization, apns.publicKey)).toEqual({
      header: { alg: "ES256", kid: KEY_ID },
      claims: { iss: TEAM_ID, iat: nowSeconds() },
    });
  });

  it("reuses the provider token for 50 minutes, in every room, then signs a new one", async () => {
    freezeClock();
    const apns = await fakeApns();
    const host = await openHost(await newIdentity());
    const other = await openHost(await newIdentity());
    await push(host);
    const issuedAt = nowSeconds();
    await push(other);
    shiftClock(50 * 60_000 - 1);
    await push(host);
    shiftClock(50 * 60_000);
    await push(other);

    const [first, ...rest] = apns.sent.map((s) => s.headers.authorization);
    expect(rest.slice(0, 2)).toEqual([first, first]);
    expect(rest[2]).not.toBe(first);
    expect((await verifiedToken(rest[2], apns.publicKey)).claims).toEqual({ iss: TEAM_ID, iat: issuedAt + 50 * 60 });
  });

  it("signs a new provider token once APNs says the last one expired", async () => {
    freezeClock();
    let expired = true;
    const apns = await fakeApns(() => (expired ? json({ reason: "ExpiredProviderToken" }, 403) : new Response(null, { status: 200 })));
    const host = await openHost(await newIdentity());
    expect(await push(host)).toMatchObject({ status: 403, reason: "ExpiredProviderToken" });
    expired = false;
    shiftClock(60_000);
    expect(await push(host)).toMatchObject({ status: 200 });
    const [first, second] = apns.sent.map((s) => s.headers.authorization);
    expect(second).not.toBe(first);
    expect((await verifiedToken(second, apns.publicKey)).claims).toMatchObject({ iat: nowSeconds() });
  });

  it("tries each app's topic in turn while APNs says the device token belongs to another app", async () => {
    Object.assign(bindings, { APNS_TOPIC: " dev.useatelier.app,dev.useatelier.ios " });
    const apns = await fakeApns((sent) =>
      sent.headers["apns-topic"] === "dev.useatelier.ios" ? new Response(null, { status: 200 }) : json({ reason: "DeviceTokenNotForTopic" }, 400),
    );
    const host = await openHost(await newIdentity());
    expect(await push(host)).toMatchObject({ status: 200 });
    expect(apns.sent.map((s) => s.headers["apns-topic"])).toEqual(["dev.useatelier.app", "dev.useatelier.ios"]);
    // The same notice to the same token: only the topic changes.
    expect(apns.sent[1]?.url).toBe(apns.sent[0]?.url);
    expect(apns.sent[1]?.body).toBe(apns.sent[0]?.body);
  });

  it("goes on past an app that can't take pushes yet", async () => {
    Object.assign(bindings, { APNS_TOPIC: "dev.useatelier.app dev.useatelier.ios" });
    const apns = await fakeApns((sent) =>
      sent.headers["apns-topic"] === "dev.useatelier.ios" ? new Response(null, { status: 200 }) : json({ reason: "TopicDisallowed" }, 400),
    );
    const host = await openHost(await newIdentity());
    expect(await push(host)).toMatchObject({ status: 200 });
    expect(apns.sent.map((s) => s.headers["apns-topic"])).toEqual(["dev.useatelier.app", "dev.useatelier.ios"]);
  });

  it("stops at the first topic whose answer is about the token itself, and passes on the last one's otherwise", async () => {
    Object.assign(bindings, { APNS_TOPIC: "dev.useatelier.app dev.useatelier.ios" });
    let reason = "Unregistered";
    const apns = await fakeApns(() => json({ reason }, reason === "Unregistered" ? 410 : 400));
    const host = await openHost(await newIdentity());
    expect(await push(host)).toMatchObject({ status: 410, reason: "Unregistered" });
    expect(apns.sent).toHaveLength(1);
    reason = "DeviceTokenNotForTopic";
    expect(await push(host)).toMatchObject({ status: 400, reason: "DeviceTokenNotForTopic" });
    expect(apns.sent.slice(1).map((s) => s.headers["apns-topic"])).toEqual(["dev.useatelier.app", "dev.useatelier.ios"]);
  });

  it("passes APNs errors through: the status, and the reason when it is one", async () => {
    // Made when APNs answers: a body made in the test's own request could not be read by the room.
    const answers: Array<[() => Response, Record<string, unknown>]> = [
      [() => json({ reason: "Unregistered", timestamp: 1795400000000 }, 410), { status: 410, reason: "Unregistered" }],
      [() => json({ reason: "BadDeviceToken" }, 400), { status: 400, reason: "BadDeviceToken" }],
      [() => json({ reason: "TooManyRequests" }, 429), { status: 429, reason: "TooManyRequests" }],
      [() => new Response("<html>Service Unavailable</html>", { status: 503 }), { status: 503 }],
      [() => json({ reason: "Not a reason" }, 400), { status: 400 }],
      [() => json({ reason: "A".repeat(65) }, 400), { status: 400 }],
      [() => json({ reason: 42 }, 500), { status: 500 }],
      [() => json(["reason"], 500), { status: 500 }],
    ];
    let next = 0;
    await fakeApns(() => answers[next++]![0]());
    const host = await openHost(await newIdentity());
    for (const [, expected] of answers) {
      const frame = pushFrame();
      host.sendJson(frame);
      expect(await host.json()).toEqual({ t: "pushed", id: frame.id, ...expected });
    }
  });

  it("answers 502 when APNs cannot be reached, and the room goes on", async () => {
    const failures = [new TypeError("Network connection lost."), new DOMException("The operation timed out.", "TimeoutError")];
    let next = 0;
    await fakeApns(() => Promise.reject(failures[next++]));
    const id = await newIdentity();
    const host = await openHost(id);
    expect(await push(host)).toMatchObject({ status: 502, reason: "Unreachable" });
    expect(await push(host)).toMatchObject({ status: 502, reason: "Timeout" });

    const device = await connect(`/v1/device/${id.roomId}`);
    expect(await device.text()).toBe('{"t":"status","host":"online"}');
    const { ch } = (await host.json()) as { ch: number };
    device.send(new Uint8Array([9]));
    const frame = await host.binary();
    expect([channelOf(frame), ...frame.slice(4)]).toEqual([ch, 9]);
    host.send(framed(ch, new Uint8Array([8])));
    expect([...(await device.binary())]).toEqual([8]);
  });

  it("answers 503 NotConfigured while a credential is missing or the key cannot be used, sending nothing", async () => {
    const apns = await fakeApns();
    const host = await openHost(await newIdentity());
    bindings.APNS_TEAM_ID = "";
    expect(await push(host)).toEqual(expect.objectContaining({ status: 503, reason: "NotConfigured" }));
    bindings.APNS_TEAM_ID = TEAM_ID;
    for (const broken of ["not a key", "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n"]) {
      bindings.APNS_KEY_P8 = broken;
      expect(await push(host)).toEqual(expect.objectContaining({ status: 503, reason: "NotConfigured" }));
    }
    expect(apns.sent).toEqual([]);
  });

  it("reads a key whose PEM lines came through as literal \\n, as a one-line secret may hold them", async () => {
    const apns = await fakeApns();
    bindings.APNS_KEY_P8 = bindings.APNS_KEY_P8!.trim().replaceAll("\n", "\\n");
    const host = await openHost(await newIdentity());
    expect(await push(host)).toMatchObject({ status: 200 });
    await verifiedToken(apns.sent[0]?.headers.authorization, apns.publicKey);
  });

  it("keeps routing device traffic while APNs takes its time", async () => {
    let answer: (status: number) => void = () => undefined;
    const apns = await fakeApns(() => new Promise<Response>((resolve) => (answer = (status) => resolve(new Response(null, { status })))));
    const id = await newIdentity();
    const host = await openHost(id);
    const device = await connect(`/v1/device/${id.roomId}`);
    await device.text();
    const { ch } = (await host.json()) as { ch: number };

    const frame = pushFrame();
    host.sendJson(frame);
    device.send(new Uint8Array([1]));
    expect(channelOf(await host.binary())).toBe(ch);
    host.send(framed(ch, new Uint8Array([2])));
    expect([...(await device.binary())]).toEqual([2]);

    await vi.waitFor(() => expect(apns.sent).toHaveLength(1));
    await host.quiet();
    // From inside the room, where APNs' answer arrives: a socket only takes I/O from its own context.
    await runInDurableObject(roomStub(id.roomId), () => answer(200));
    expect(await host.json()).toEqual({ t: "pushed", id: frame.id, status: 200 });
  });

  it("logs nothing about a push", async () => {
    const logged = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level));
    const outcomes = [() => new Response(null, { status: 200 }), () => json({ reason: "BadDeviceToken" }, 400)];
    let next = 0;
    await fakeApns(() => outcomes[next++]?.() ?? Promise.reject(new TypeError("Network connection lost.")));
    const host = await openHost(await newIdentity());
    for (let i = 0; i < 3; i++) await push(host, { c: "c" });
    bindings.APNS_KEY_P8 = "not a key";
    await push(host);
    for (const spy of logged) expect(spy).not.toHaveBeenCalled();
  });
});

describe("push limits", () => {
  /** Sends `count` pushes at once and expects every answer to have `status`. */
  async function pushes(host: Peer, count: number, status: number): Promise<void> {
    const frames = Array.from({ length: count }, () => pushFrame());
    for (const frame of frames) host.sendJson(frame);
    const answers = [];
    for (let i = 0; i < count; i++) answers.push((await host.json()) as { id: string; status: number });
    expect(answers.map((a) => a.status)).toEqual(Array(count).fill(status));
    expect(answers.map((a) => a.id).sort()).toEqual(frames.map((f) => f.id).sort());
  }

  async function refused(host: Peer): Promise<void> {
    const frame = pushFrame();
    host.sendJson(frame);
    expect(await host.json()).toEqual({ t: "pushed", id: frame.id, status: 429 });
  }

  it("allows 30 pushes a minute per room, then answers 429 and sends nothing", async () => {
    freezeClock();
    const apns = await fakeApns();
    const host = await openHost(await newIdentity());
    await pushes(host, 30, 200);
    await refused(host);
    shiftClock(60_000 - 1);
    await refused(host);
    expect(apns.sent).toHaveLength(30);
    shiftClock(60_000);
    await pushes(host, 30, 200);
    await refused(host);
    expect(apns.sent).toHaveLength(60);
  });

  it("allows 300 pushes an hour per room, refused ones not counted", async () => {
    freezeClock();
    const apns = await fakeApns();
    const host = await openHost(await newIdentity());
    await pushes(host, 30, 200);
    for (let i = 0; i < 5; i++) await refused(host);
    for (let minute = 1; minute < 10; minute++) {
      shiftClock(minute * 60_000);
      await pushes(host, 30, 200);
    }
    // A fresh minute, but the hour is full.
    shiftClock(10 * 60_000);
    await refused(host);
    shiftClock(60 * 60_000 - 1);
    await refused(host);
    expect(apns.sent).toHaveLength(300);
    shiftClock(60 * 60_000);
    await pushes(host, 30, 200);
    expect(apns.sent).toHaveLength(330);
  });

  it("keeps counting across hibernation", async () => {
    freezeClock();
    const apns = await fakeApns();
    const id = await newIdentity();
    const host = await openHost(id);
    await pushes(host, 30, 200);
    await evictDurableObject(roomStub(id.roomId));
    await refused(host);
    expect(apns.sent).toHaveLength(30);
  });

  it("counts each room on its own", async () => {
    freezeClock();
    await fakeApns();
    const busy = await openHost(await newIdentity());
    const quiet = await openHost(await newIdentity());
    await pushes(busy, 30, 200);
    await refused(busy);
    await pushes(quiet, 1, 200);
  });

  it("stores only two small counters, and forgets them once the hour is over", async () => {
    freezeClock();
    await fakeApns();
    const id = await newIdentity();
    const host = await openHost(id);
    await pushes(host, 1, 200);
    shiftClock(30_000);
    await pushes(host, 1, 200);
    const stored = () => runInDurableObject(roomStub(id.roomId), (_room, state) => [...state.storage.kv.list()]);
    const counters = await stored();
    expect(counters).toHaveLength(1);
    expect(JSON.stringify(counters).length).toBeLessThan(120);

    shiftClock(60 * 60_000 - 1);
    await runDurableObjectAlarm(roomStub(id.roomId));
    expect(await stored()).toEqual(counters);
    shiftClock(60 * 60_000);
    expect(await runDurableObjectAlarm(roomStub(id.roomId))).toBe(true);
    expect(await stored()).toEqual([]);
    expect(host.isClosed).toBe(false);
  });
});
