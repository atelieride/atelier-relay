import { runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { closeAll, connect, newIdentity, openHost, roomStub, shiftClock, freezeClock, restoreClock } from "./support";

afterEach(() => {
  closeAll();
  restoreClock();
});

describe("host authentication", () => {
  it("answers ready to the right roomSecret", async () => {
    const id = await newIdentity();
    const host = await connect(`/v1/host/${id.roomId}`);
    host.sendJson({ t: "auth", secret: id.secret });
    expect(await host.text()).toBe('{"t":"ready"}');
    await host.quiet();
  });

  it("closes with 4401 when the secret does not hash to the roomId", async () => {
    const id = await newIdentity();
    const other = await newIdentity();
    const host = await connect(`/v1/host/${id.roomId}`);
    host.sendJson({ t: "auth", secret: other.secret });
    expect((await host.closed()).code).toBe(4401);
  });

  it("closes with 4401 when the first frame is anything but auth", async () => {
    const id = await newIdentity();
    const binary = await connect(`/v1/host/${id.roomId}`);
    binary.send(new Uint8Array([0, 0, 0, 1, 42]));
    expect((await binary.closed()).code).toBe(4401);

    const offer = await connect(`/v1/host/${id.roomId}`);
    offer.sendJson({ t: "offer", lookup: id.roomId, ttl: 60 });
    expect((await offer.closed()).code).toBe(4401);
  });

  it("closes with 4400 when the auth frame is malformed", async () => {
    const id = await newIdentity();
    const frames = [
      "not json",
      "[]",
      "null",
      '"auth"',
      JSON.stringify({ t: "auth" }),
      JSON.stringify({ t: "auth", secret: 42 }),
      JSON.stringify({ t: "auth", secret: "short" }),
      JSON.stringify({ t: "auth", secret: id.secret, extra: true }),
      JSON.stringify({ secret: id.secret }),
    ];
    for (const frame of frames) {
      const host = await connect(`/v1/host/${id.roomId}`);
      host.send(frame);
      expect((await host.closed()).code, frame).toBe(4400);
    }
  });

  it("closes with 4408 when no auth arrives within 10 s", async () => {
    freezeClock();
    const id = await newIdentity();
    const host = await connect(`/v1/host/${id.roomId}`);
    shiftClock(9_000);
    await runDurableObjectAlarm(roomStub(id.roomId));
    expect(host.isClosed).toBe(false);
    shiftClock(10_000);
    expect(await runDurableObjectAlarm(roomStub(id.roomId))).toBe(true);
    expect((await host.closed()).code).toBe(4408);
  });

  it("keeps an authenticated host past the auth timeout", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    shiftClock(60_000);
    await runDurableObjectAlarm(roomStub(id.roomId));
    await host.quiet();
    expect(host.isClosed).toBe(false);
  });

  it("closes an authenticated host with 4400 on unknown or malformed text frames", async () => {
    const id = await newIdentity();
    for (const frame of [
      "",
      "x",
      "{}",
      "[]",
      '"ping"',
      '{"t":1}',
      '{"t":"ready"}',
      '{"t":"open","ch":1,"kind":"device"}',
      '{"t":"status","host":"online"}',
      '{"t":"ping","x":1}',
      '{"t":"hello"}',
      '{"t":"offer","lookup":"x","ttl":60,"__proto__":{}}',
    ]) {
      const host = await openHost(id);
      host.send(frame);
      expect((await host.closed()).code, frame).toBe(4400);
    }
  });

  it("answers a second auth with 4400", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    host.sendJson({ t: "auth", secret: id.secret });
    expect((await host.closed()).code).toBe(4400);
  });

  it("replaces the older host with a newer authenticated one (4409)", async () => {
    const id = await newIdentity();
    const first = await openHost(id);
    const second = await openHost(id);
    expect((await first.closed()).code).toBe(4409);
    expect(second.isClosed).toBe(false);
  });

  it("does not let a failed or pending connection disturb the authenticated host", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const pending = await connect(`/v1/host/${id.roomId}`);
    const intruder = await connect(`/v1/host/${id.roomId}`);
    intruder.sendJson({ t: "auth", secret: (await newIdentity()).secret });
    expect((await intruder.closed()).code).toBe(4401);
    await host.quiet();
    expect(host.isClosed).toBe(false);
    expect(pending.isClosed).toBe(false);
  });
});

describe("keep-alive", () => {
  it("answers ping with pong, before and after auth", async () => {
    const id = await newIdentity();
    const host = await connect(`/v1/host/${id.roomId}`);
    host.send('{"t":"ping"}');
    expect(await host.text()).toBe('{"t":"pong"}');
    host.sendJson({ t: "auth", secret: id.secret });
    expect(await host.text()).toBe('{"t":"ready"}');
    host.send('{"t":"ping"}');
    expect(await host.text()).toBe('{"t":"pong"}');
  });

  it("answers the exact ping frame without running the room's code", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    host.send('{"t":"ping"}');
    expect(await host.text()).toBe('{"t":"pong"}');
    const { runInDurableObject } = await import("cloudflare:test");
    const answered = await runInDurableObject(roomStub(id.roomId), (_room, state) =>
      state.getWebSockets().map((ws) => state.getWebSocketAutoResponseTimestamp(ws)),
    );
    expect(answered.some((t) => t !== null)).toBe(true);
  });

  it("answers a ping spelled differently from the code path too", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    host.send('{ "t": "ping" }');
    expect(await host.text()).toBe('{"t":"pong"}');
  });
});
