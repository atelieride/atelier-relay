import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import {
  channelOf,
  closeAll,
  connect,
  framed,
  newIdentity,
  openHost,
  randomId,
  roomStub,
  freezeClock,
  restoreClock,
  shiftClock,
  upgrade,
  type Peer,
} from "./support";

afterEach(() => {
  closeAll();
  restoreClock();
});

function offerStub(lookup: string) {
  return env.OFFERS.get(env.OFFERS.idFromName(lookup));
}

/** Sends an offer and waits until the room has handled it (a later ping is answered after it). */
async function offer(host: Peer, lookup: string, ttl = 60): Promise<void> {
  host.sendJson({ t: "offer", lookup, ttl });
  await settle(host);
}

async function withdraw(host: Peer, lookup: string): Promise<void> {
  host.sendJson({ t: "withdraw", lookup });
  await settle(host);
}

/** Frames are handled in order: once a ping spelled differently from the auto-answered one gets its pong, everything before it is done. */
async function settle(host: Peer): Promise<void> {
  host.send('{ "t": "ping" }');
  expect(await host.text()).toBe('{"t":"pong"}');
}

async function pairStatus(lookup: string): Promise<number> {
  const res = await upgrade(`/v1/pair/${lookup}`);
  res.webSocket?.accept();
  res.webSocket?.close();
  return res.status;
}

describe("offers and pairing channels", () => {
  it("answers 404 without an upgrade when no live offer has the lookup", async () => {
    const res = await upgrade(`/v1/pair/${randomId()}`);
    expect(res.status).toBe(404);
    expect(res.webSocket).toBeNull();
  });

  it("opens a channel of kind pair in the room that offered the lookup", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const lookup = randomId();
    await offer(host, lookup);

    const device = await connect(`/v1/pair/${lookup}`);
    expect(await device.text()).toBe('{"t":"status","host":"online"}');
    const open = (await host.json()) as { t: string; ch: number; kind: string };
    expect(open).toEqual({ t: "open", ch: expect.any(Number), kind: "pair", lookup });

    device.send(new Uint8Array([1, 2]));
    const frame = await host.binary();
    expect([channelOf(frame), ...frame.slice(4)]).toEqual([open.ch, 1, 2]);
    host.send(framed(open.ch, new Uint8Array([3])));
    expect([...(await device.binary())]).toEqual([3]);
  });

  it("stops resolving a withdrawn offer, and keeps the pair channels it opened", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const lookup = randomId();
    await offer(host, lookup);
    const device = await connect(`/v1/pair/${lookup}`);
    const { ch } = (await host.json()) as { ch: number };
    expect(await device.text()).toBe('{"t":"status","host":"online"}');

    await withdraw(host, lookup);
    expect(await pairStatus(lookup)).toBe(404);

    host.send(framed(ch, new Uint8Array([8])));
    expect([...(await device.binary())]).toEqual([8]);
  });

  it("expires an offer after its ttl", async () => {
    freezeClock();
    const id = await newIdentity();
    const host = await openHost(id);
    const short = randomId();
    const long = randomId();
    await offer(host, short, 1);
    await offer(host, long, 300);

    shiftClock(999);
    expect(await pairStatus(short)).toBe(101);
    await host.json(); // open
    shiftClock(1_000);
    expect(await pairStatus(short)).toBe(404);

    shiftClock(299_999);
    expect(await pairStatus(long)).toBe(101);
    shiftClock(300_000);
    expect(await pairStatus(long)).toBe(404);
  });

  it("accepts ttl 1…300 and closes the host with 4400 for anything else", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    await offer(host, randomId(), 1);
    await offer(host, randomId(), 300);
    expect(host.isClosed).toBe(false);

    for (const ttl of [0, 301, -1, 1.5, "60", null]) {
      const h = await openHost(id);
      h.sendJson({ t: "offer", lookup: randomId(), ttl });
      expect((await h.closed()).code, String(ttl)).toBe(4400);
    }
  });

  it("closes the host with 4400 for malformed offer and withdraw frames", async () => {
    const id = await newIdentity();
    for (const frame of [
      { t: "offer", lookup: "short", ttl: 60 },
      { t: "offer", ttl: 60 },
      { t: "offer", lookup: randomId() },
      { t: "offer", lookup: randomId(), ttl: 60, room: "x" },
      { t: "withdraw" },
      { t: "withdraw", lookup: 42 },
      { t: "withdraw", lookup: randomId(), ttl: 1 },
    ]) {
      const host = await openHost(id);
      host.sendJson(frame);
      expect((await host.closed()).code, JSON.stringify(frame)).toBe(4400);
    }
  });

  it("keeps at most 2 live offers per room: a third replaces the oldest", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const [a, b, c] = [randomId(), randomId(), randomId()];
    await offer(host, a);
    await offer(host, b);
    await offer(host, c);
    expect(await pairStatus(a)).toBe(404);
    expect(await pairStatus(b)).toBe(101);
    expect(await pairStatus(c)).toBe(101);
  });

  it("refreshes an offer made again: new expiry, and it becomes the newest", async () => {
    freezeClock();
    const id = await newIdentity();
    const host = await openHost(id);
    const [a, b, c] = [randomId(), randomId(), randomId()];
    await offer(host, a, 10);
    await offer(host, b, 10);
    shiftClock(5_000);
    await offer(host, a, 10);
    await offer(host, c, 10);
    // b was the oldest once a was offered again.
    expect(await pairStatus(b)).toBe(404);
    shiftClock(12_000);
    expect(await pairStatus(a)).toBe(101);
  });

  it("names in each pair channel's open the lookup it came through", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const [a, b] = [randomId(), randomId()];
    await offer(host, a);
    await offer(host, b);
    await connect(`/v1/pair/${b}`);
    expect(await host.json()).toEqual({ t: "open", ch: expect.any(Number), kind: "pair", lookup: b });
    await connect(`/v1/pair/${a}`);
    expect(await host.json()).toEqual({ t: "open", ch: expect.any(Number), kind: "pair", lookup: a });
    await connect(`/v1/device/${id.roomId}`);
    expect(await host.json()).toEqual({ t: "open", ch: expect.any(Number), kind: "device" });

    // A replacing host gets the same opens, the lookup still named after the offer is withdrawn.
    await withdraw(host, a);
    const next = await openHost(id);
    const opens = [await next.json(), await next.json(), await next.json()];
    expect(opens).toEqual([
      { t: "open", ch: expect.any(Number), kind: "pair", lookup: b },
      { t: "open", ch: expect.any(Number), kind: "pair", lookup: a },
      { t: "open", ch: expect.any(Number), kind: "device" },
    ]);
  });

  it("counts an offer made twice once", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const [a, b] = [randomId(), randomId()];
    await offer(host, a);
    await offer(host, a);
    await offer(host, b);
    expect(await pairStatus(a)).toBe(101);
    expect(await pairStatus(b)).toBe(101);
  });

  it("ignores a withdraw for a lookup the room does not have", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    await withdraw(host, randomId());
    expect(host.isClosed).toBe(false);
  });

  it("does not let another room take over a live lookup", async () => {
    const owner = await openHost(await newIdentity());
    const other = await openHost(await newIdentity());
    const lookup = randomId();
    await offer(owner, lookup);
    await offer(other, lookup);

    await connect(`/v1/pair/${lookup}`);
    expect(await owner.json()).toMatchObject({ t: "open", kind: "pair" });
    await other.quiet();

    // Once the owner withdraws it, the lookup is free again.
    await withdraw(owner, lookup);
    await offer(other, lookup);
    await connect(`/v1/pair/${lookup}`);
    expect(await other.json()).toMatchObject({ t: "open", kind: "pair" });
  });

  it("refuses a pair channel the room itself no longer offers", async () => {
    const id = await newIdentity();
    const lookup = randomId();
    // The lookup index says this room, but the room has no such offer (it was withdrawn meanwhile).
    expect(await offerStub(lookup).claim(id.roomId, Date.now() + 60_000)).toBe(true);
    expect(await pairStatus(lookup)).toBe(404);
  });

  it("keeps offers while the host is offline: the pair channel waits for it", async () => {
    const id = await newIdentity();
    const host = await openHost(id);
    const lookup = randomId();
    await offer(host, lookup);
    host.close();
    await host.closed().catch(() => undefined);

    const device = await connect(`/v1/pair/${lookup}`);
    expect(await device.text()).toBe('{"t":"status","host":"offline"}');
    const again = await openHost(id);
    // The open sent on ready names the lookup too, so the host knows which code the device used.
    expect(await again.json()).toEqual({ t: "open", ch: expect.any(Number), kind: "pair", lookup });
    expect(await device.text()).toBe('{"t":"status","host":"online"}');
  });

  it("keeps nothing once offers are gone", async () => {
    freezeClock();
    const id = await newIdentity();
    const host = await openHost(id);
    const [expiring, withdrawn] = [randomId(), randomId()];
    await offer(host, expiring, 5);
    await offer(host, withdrawn, 60);
    await withdraw(host, withdrawn);

    shiftClock(5_000);
    await runDurableObjectAlarm(roomStub(id.roomId));
    await runDurableObjectAlarm(offerStub(expiring));

    const roomKeys = await runInDurableObject(roomStub(id.roomId), (_room, state) => [...state.storage.kv.list()]);
    expect(roomKeys).toEqual([]);
    for (const lookup of [expiring, withdrawn]) {
      const kept = await runInDurableObject(offerStub(lookup), async (_offer, state) => ({
        keys: [...state.storage.kv.list()],
        alarm: await state.storage.getAlarm(),
      }));
      expect(kept, lookup).toEqual({ keys: [], alarm: null });
    }
  });
});
