import { evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { channelOf, closeAll, connect, framed, newIdentity, openHost, roomStub, shiftClock, freezeClock, restoreClock, type Peer } from "./support";

afterEach(() => {
  closeAll();
  restoreClock();
});

interface Opened {
  t: "open";
  ch: number;
  kind: string;
}

async function openDevice(roomId: string, host?: Peer): Promise<{ device: Peer; ch: number }> {
  const device = await connect(`/v1/device/${roomId}`);
  if (!host) return { device, ch: -1 };
  const open = (await host.json()) as Opened;
  expect(open).toEqual({ t: "open", ch: expect.any(Number), kind: "device" });
  expect(await device.text()).toBe('{"t":"status","host":"online"}');
  return { device, ch: open.ch };
}

describe("device channels", () => {
  it("opens a channel: status online to the device, open to the host", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const device = await connect(`/v1/device/${id.roomId}`);
    expect(await device.text()).toBe('{"t":"status","host":"online"}');
    const open = (await host.json()) as Opened;
    expect(open.t).toBe("open");
    expect(open.kind).toBe("device");
    expect(Number.isInteger(open.ch) && open.ch > 0 && open.ch <= 0xffffffff).toBe(true);
  });

  it("tells a device the host is offline, then online with open to the host when it authenticates", async () => {
    const id = await newIdentity();
    const device = await connect(`/v1/device/${id.roomId}`);
    expect(await device.text()).toBe('{"t":"status","host":"offline"}');

    const host = await connect(`/v1/host/${id.roomId}`);
    host.sendJson({ t: "auth", secret: id.secret });
    expect(await host.json()).toEqual({ t: "ready" });
    expect(await host.json()).toEqual({ t: "open", ch: expect.any(Number), kind: "device" });
    expect(await device.text()).toBe('{"t":"status","host":"online"}');
    await device.quiet();
  });

  it("does not count a pending host as online", async () => {
    const id = await newIdentity();
    await connect(`/v1/host/${id.roomId}`);
    const device = await connect(`/v1/device/${id.roomId}`);
    expect(await device.text()).toBe('{"t":"status","host":"offline"}');
  });

  it("follows the host going offline and coming back", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const { device, ch } = await openDevice(id.roomId, host);

    host.close();
    expect(await device.text()).toBe('{"t":"status","host":"offline"}');

    const again = await openHost(id);
    expect(await again.json()).toEqual({ t: "open", ch, kind: "device" });
    expect(await device.text()).toBe('{"t":"status","host":"online"}');
  });

  it("tells the host when a device channel ends", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const { device, ch } = await openDevice(id.roomId, host);
    device.close();
    expect(await host.json()).toEqual({ t: "closed", ch });
  });

  it("forwards device frames to the host behind a 4-byte big-endian channel header", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const { device, ch } = await openDevice(id.roomId, host);
    device.send(new Uint8Array([1, 2, 3]));
    const frame = await host.binary();
    expect([...frame.slice(0, 4)]).toEqual([(ch >>> 24) & 255, (ch >>> 16) & 255, (ch >>> 8) & 255, ch & 255]);
    expect([...frame.slice(4)]).toEqual([1, 2, 3]);
  });

  it("delivers host frames to the channel they name, without the header", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const a = await openDevice(id.roomId, host);
    const b = await openDevice(id.roomId, host);
    expect(a.ch).not.toBe(b.ch);

    host.send(framed(b.ch, new Uint8Array([9, 8, 7])));
    expect([...(await b.device.binary())]).toEqual([9, 8, 7]);
    host.send(framed(a.ch, new Uint8Array([])));
    expect((await a.device.binary()).byteLength).toBe(0);
    await a.device.quiet();
    await b.device.quiet();

    a.device.send(new Uint8Array([5]));
    b.device.send(new Uint8Array([6]));
    const got = [await host.binary(), await host.binary()].map((f) => [channelOf(f), ...f.slice(4)]);
    expect(got).toEqual([
      [a.ch, 5],
      [b.ch, 6],
    ]);
  });

  it("drops host frames for a channel that does not exist", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const { device, ch } = await openDevice(id.roomId, host);
    host.send(framed(ch + 1000, new Uint8Array([1])));
    host.send(framed(ch, new Uint8Array([2])));
    expect([...(await device.binary())]).toEqual([2]);
    expect(host.isClosed).toBe(false);
  });

  it("drops device frames while the host is offline", async () => {
    const id = await newIdentity();
    const device = await connect(`/v1/device/${id.roomId}`);
    expect(await device.text()).toBe('{"t":"status","host":"offline"}');
    device.send(new Uint8Array([1, 1, 1]));
    const host = await openHost(id);
    const open = (await host.json()) as Opened;
    expect(await device.text()).toBe('{"t":"status","host":"online"}');
    device.send(new Uint8Array([2]));
    const frame = await host.binary();
    expect([channelOf(frame), ...frame.slice(4)]).toEqual([open.ch, 2]);
  });

  it("lets a device wait 10 minutes for an offline host, then closes it with 4408", async () => {
    freezeClock();
    const id = await newIdentity();
    const device = await connect(`/v1/device/${id.roomId}`);
    expect(await device.text()).toBe('{"t":"status","host":"offline"}');
    shiftClock(10 * 60_000 - 1);
    await runDurableObjectAlarm(roomStub(id.roomId));
    expect(device.isClosed).toBe(false);
    shiftClock(10 * 60_000);
    expect(await runDurableObjectAlarm(roomStub(id.roomId))).toBe(true);
    expect((await device.closed()).code).toBe(4408);
  });

  it("restarts the 10-minute wait each time the host goes offline, and stops it while online", async () => {
    freezeClock();
    const id = await newIdentity();
    const host = await openHost(id);
    const { device } = await openDevice(id.roomId, host);
    shiftClock(30 * 60_000);
    await runDurableObjectAlarm(roomStub(id.roomId));
    expect(device.isClosed).toBe(false);

    host.close();
    expect(await device.text()).toBe('{"t":"status","host":"offline"}');
    shiftClock(30 * 60_000 + 10 * 60_000 - 1);
    await runDurableObjectAlarm(roomStub(id.roomId));
    expect(device.isClosed).toBe(false);
    shiftClock(30 * 60_000 + 10 * 60_000);
    await runDurableObjectAlarm(roomStub(id.roomId));
    expect((await device.closed()).code).toBe(4408);
  });

  it("never reuses a channel id within a room's life, hibernation included", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const first = await openDevice(id.roomId, host);
    const second = await openDevice(id.roomId, host);
    second.device.close();
    expect(await host.json()).toEqual({ t: "closed", ch: second.ch });

    await evictDurableObject(roomStub(id.roomId));
    const third = await openDevice(id.roomId, host);
    expect(third.ch).toBeGreaterThan(second.ch);

    // Hibernated sockets keep working: the host is still authenticated and routing still holds.
    host.send(framed(first.ch, new Uint8Array([4])));
    expect([...(await first.device.binary())]).toEqual([4]);
    first.device.send(new Uint8Array([5]));
    const frame = await host.binary();
    expect([channelOf(frame), ...frame.slice(4)]).toEqual([first.ch, 5]);
  });

  it("never reuses a channel id while the host is offline either", async () => {
    const id = await newIdentity();
    const a = await connect(`/v1/device/${id.roomId}`);
    const b = await connect(`/v1/device/${id.roomId}`);
    b.close();
    await b.closed();
    await evictDurableObject(roomStub(id.roomId));
    const c = await connect(`/v1/device/${id.roomId}`);
    const host = await openHost(id);
    const ids = [(await host.json()) as Opened, (await host.json()) as Opened].map((o) => o.ch);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    // a got the first id, b the second, c must not have b's.
    expect(Math.max(...ids) - Math.min(...ids)).toBeGreaterThanOrEqual(2);
    a.close();
    c.close();
  });

  it("answers ping on device channels and closes them with 4400 on any other text frame", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    for (const frame of ['{"t":"auth","secret":"x"}', "hello", '{"t":"ping","x":1}', '{"t":"offer"}']) {
      const { device } = await openDevice(id.roomId, host);
      device.send('{"t":"ping"}');
      expect(await device.text()).toBe('{"t":"pong"}');
      device.send(frame);
      expect((await device.closed()).code, frame).toBe(4400);
      expect(await host.json()).toMatchObject({ t: "closed" });
    }
  });
});

describe("host close frames", () => {
  it("closes the channel with the host's code when it is in 4000…4999, then reports closed", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const { device, ch } = await openDevice(id.roomId, host);
    host.sendJson({ t: "close", ch, code: 4321 });
    expect((await device.closed()).code).toBe(4321);
    expect(await host.json()).toEqual({ t: "closed", ch });
  });

  it("closes with 4410 when the code is missing or outside 4000…4999", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    for (const extra of [{}, { code: 1000 }, { code: 3999 }, { code: 5000 }]) {
      const { device, ch } = await openDevice(id.roomId, host);
      host.sendJson({ t: "close", ch, ...extra });
      expect((await device.closed()).code, JSON.stringify(extra)).toBe(4410);
      expect(await host.json()).toEqual({ t: "closed", ch });
    }
  });

  it("ignores a close for a channel that does not exist", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    host.sendJson({ t: "close", ch: 123456, code: 4000 });
    await host.quiet();
    expect(host.isClosed).toBe(false);
  });

  it("closes the host with 4400 on a malformed close frame", async () => {
    const id = await newIdentity();
    for (const frame of [
      { t: "close" },
      { t: "close", ch: -1 },
      { t: "close", ch: 2 ** 32 },
      { t: "close", ch: 1.5 },
      { t: "close", ch: "1" },
      { t: "close", ch: 1, code: 4000.5 },
      { t: "close", ch: 1, code: "4000" },
      { t: "close", ch: 1, code: 4000, why: "x" },
    ]) {
      const host = await openHost(id);
      host.sendJson(frame);
      expect((await host.closed()).code, JSON.stringify(frame)).toBe(4400);
    }
  });
});

describe("host replacement", () => {
  it("announces every channel to the new host and has the devices start over", async () => {
    const id = await newIdentity();
    const first = await openHost(id);
    const { device, ch } = await openDevice(id.roomId, first);
    const second = await openHost(id);
    expect((await first.closed()).code).toBe(4409);
    expect(await second.json()).toEqual({ t: "open", ch, kind: "device" });
    expect(await device.text()).toBe('{"t":"status","host":"offline"}');
    expect(await device.text()).toBe('{"t":"status","host":"online"}');

    device.send(new Uint8Array([7]));
    const frame = await second.binary();
    expect([channelOf(frame), ...frame.slice(4)]).toEqual([ch, 7]);
  });
});
