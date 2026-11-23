import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { b64url, closeAll, connect, newIdentity, openHost, randomBytes, restoreClock, roomStub, type Peer } from "./support";

afterEach(() => {
  closeAll();
  restoreClock();
});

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
