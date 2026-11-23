import { afterEach, describe, expect, it } from "vitest";
import {
  channelOf,
  closeAll,
  connect,
  framed,
  freezeClock,
  newIdentity,
  openHost,
  randomId,
  restoreClock,
  shiftClock,
  type Peer,
} from "./support";

afterEach(() => {
  closeAll();
  restoreClock();
});

async function openDevice(roomId: string, host: Peer): Promise<{ device: Peer; ch: number }> {
  const device = await connect(`/v1/device/${roomId}`);
  const open = (await host.json()) as { ch: number };
  expect(await device.text()).toBe('{"t":"status","host":"online"}');
  return { device, ch: open.ch };
}

/** A ping padded with JSON whitespace to exactly `bytes` UTF-8 bytes: valid, so only its size matters. */
function paddedPing(bytes: number): string {
  const frame = '{"t":"ping"' + " ".repeat(bytes - 12) + "}";
  expect(new TextEncoder().encode(frame).byteLength).toBe(bytes);
  return frame;
}

async function settle(peer: Peer): Promise<void> {
  peer.send('{ "t": "ping" }');
  expect(await peer.text()).toBe('{"t":"pong"}');
}

describe("channel cap", () => {
  it("allows 8 channels per room, device and pair together, and closes the 9th with 4429", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const lookup = randomId();
    host.sendJson({ t: "offer", lookup, ttl: 60 });
    await settle(host);

    const channels: Peer[] = [];
    for (let i = 0; i < 6; i++) channels.push((await openDevice(id.roomId, host)).device);
    for (let i = 0; i < 2; i++) {
      channels.push(await connect(`/v1/pair/${lookup}`));
      expect(await host.json()).toMatchObject({ t: "open", kind: "pair" });
    }

    const ninth = await connect(`/v1/device/${id.roomId}`);
    expect((await ninth.closed()).code).toBe(4429);
    const ninthPair = await connect(`/v1/pair/${lookup}`);
    expect((await ninthPair.closed()).code).toBe(4429);
    await host.quiet();

    channels[0]!.close();
    expect(await host.json()).toMatchObject({ t: "closed" });
    await openDevice(id.roomId, host);
  });
});

describe("frame sizes", () => {
  it("forwards a device payload of 65535 bytes and closes the channel with 4413 beyond", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const { device, ch } = await openDevice(id.roomId, host);
    device.send(new Uint8Array(65_535).fill(7));
    const frame = await host.binary();
    expect(frame.byteLength).toBe(4 + 65_535);
    expect(channelOf(frame)).toBe(ch);

    device.send(new Uint8Array(65_536));
    expect((await device.closed()).code).toBe(4413);
    expect(await host.json()).toEqual({ t: "closed", ch });
  });

  it("forwards a host payload of 65535 bytes and closes the host with 4413 beyond", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const { device, ch } = await openDevice(id.roomId, host);
    host.send(framed(ch, new Uint8Array(65_535).fill(3)));
    expect((await device.binary()).byteLength).toBe(65_535);

    host.send(framed(ch, new Uint8Array(65_536)));
    expect((await host.closed()).code).toBe(4413);
  });

  it("reports an oversized frame as too large even when it also exhausts the traffic budget", async () => {
    freezeClock();
    const id = await newIdentity();
    const host = await openHost(id);
    const { device } = await openDevice(id.roomId, host);
    const big = new Uint8Array(65_535);
    for (let i = 0; i < 63; i++) device.send(big);
    for (let i = 0; i < 63; i++) await host.binary();
    device.send(new Uint8Array(200_000));
    expect((await device.closed()).code).toBe(4413);
  });

  it("closes the host with 4400 on a binary frame shorter than the channel header", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    host.send(new Uint8Array([0, 0, 1]));
    expect((await host.closed()).code).toBe(4400);
  });

  it("accepts host text frames of 4096 bytes and closes with 4413 beyond, counting UTF-8 bytes", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    host.send(paddedPing(4096));
    expect(await host.text()).toBe('{"t":"pong"}');
    host.send(paddedPing(4097));
    expect((await host.closed()).code).toBe(4413);

    const again = await openHost(id);
    // 2049 characters, 4098 bytes.
    again.send("é".repeat(2049));
    expect((await again.closed()).code).toBe(4413);
  });

  it("accepts device text frames of 1024 bytes and closes with 4413 beyond, counting UTF-8 bytes", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const first = await openDevice(id.roomId, host);
    first.device.send(paddedPing(1024));
    expect(await first.device.text()).toBe('{"t":"pong"}');
    first.device.send(paddedPing(1025));
    expect((await first.device.closed()).code).toBe(4413);
    expect(await host.json()).toEqual({ t: "closed", ch: first.ch });

    const { device } = await openDevice(id.roomId, host);
    // 513 characters, 1026 bytes.
    device.send("é".repeat(513));
    expect((await device.closed()).code).toBe(4413);
  });

  it("closes a host that sends a text frame over 4096 bytes before auth with 4413", async () => {
    const id = await newIdentity();
    const host = await connect(`/v1/host/${id.roomId}`);
    host.send(JSON.stringify({ t: "auth", secret: id.secret }) + " ".repeat(4096));
    expect((await host.closed()).code).toBe(4413);
  });
});

describe("traffic budget", () => {
  it("allows 400 frames per 10 s on a device connection and closes it with 4429 beyond", async () => {
    freezeClock();
    const id = await newIdentity();
    const host = await openHost(id);
    const { device, ch } = await openDevice(id.roomId, host);
    for (let i = 0; i < 400; i++) device.send(new Uint8Array([i & 255]));
    for (let i = 0; i < 400; i++) expect(channelOf(await host.binary())).toBe(ch);
    device.send(new Uint8Array([1]));
    expect((await device.closed()).code).toBe(4429);
    expect(await host.json()).toEqual({ t: "closed", ch });
  });

  it("starts a new budget every 10 s", async () => {
    freezeClock();
    const id = await newIdentity();
    const host = await openHost(id);
    const { device } = await openDevice(id.roomId, host);
    for (let i = 0; i < 400; i++) device.send(new Uint8Array([1]));
    for (let i = 0; i < 400; i++) await host.binary();
    shiftClock(10_000);
    for (let i = 0; i < 400; i++) device.send(new Uint8Array([2]));
    for (let i = 0; i < 400; i++) await host.binary();
    expect(device.isClosed).toBe(false);
  });

  it("allows 4 MiB per 10 s on a connection and closes it with 4429 beyond", async () => {
    freezeClock();
    const id = await newIdentity();
    const host = await openHost(id);
    const { device } = await openDevice(id.roomId, host);
    // 64 × 65535 bytes is 64 bytes short of 4 MiB.
    const big = new Uint8Array(65_535);
    for (let i = 0; i < 64; i++) device.send(big);
    for (let i = 0; i < 64; i++) await host.binary();
    device.send(new Uint8Array(64));
    expect((await host.binary()).byteLength).toBe(4 + 64);
    device.send(new Uint8Array(1));
    expect((await device.closed()).code).toBe(4429);
  });

  it("gives the host connection 4000 frames per 10 s, then closes it with 4429", async () => {
    freezeClock();
    const id = await newIdentity();
    const host = await openHost(id);
    const { device, ch } = await openDevice(id.roomId, host);
    // auth was the first of the 4000.
    for (let i = 0; i < 3999; i++) host.send(framed(ch, new Uint8Array([1])));
    for (let i = 0; i < 3999; i++) await device.binary();
    expect(host.isClosed).toBe(false);
    host.send(framed(ch, new Uint8Array([1])));
    expect((await host.closed()).code).toBe(4429);
    expect(await device.text()).toBe('{"t":"status","host":"offline"}');
  });

  it("gives the host connection 32 MiB per 10 s, then closes it with 4429", async () => {
    freezeClock();
    const id = await newIdentity();
    const host = await openHost(id);
    const { device, ch } = await openDevice(id.roomId, host);
    const auth = JSON.stringify({ t: "auth", secret: id.secret }).length;
    const full = framed(ch, new Uint8Array(65_535));
    // 511 full frames, then one that brings the total (auth included) to exactly 32 MiB.
    for (let i = 0; i < 511; i++) host.send(full);
    host.send(framed(ch, new Uint8Array(32 * 1024 * 1024 - auth - 511 * full.byteLength - 4)));
    for (let i = 0; i < 512; i++) await device.binary();
    expect(host.isClosed).toBe(false);
    host.send(framed(ch, new Uint8Array(0)));
    expect((await host.closed()).code).toBe(4429);
  });

  it("does not count keep-alives answered by the runtime", async () => {
    freezeClock();
    const id = await newIdentity();
    const host = await openHost(id);
    const { device } = await openDevice(id.roomId, host);
    for (let i = 0; i < 500; i++) device.send('{"t":"ping"}');
    for (let i = 0; i < 500; i++) expect(await device.text()).toBe('{"t":"pong"}');
    device.send(new Uint8Array([1]));
    await host.binary();
    expect(device.isClosed).toBe(false);
  });
});
