import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { addressKey } from "../src/address";
import { BASE, freezeClock, randomId, randomIp, restoreClock, shiftClock, upgrade } from "./support";

afterEach(() => restoreClock());

/** An upgrade that the relay answers without opening anything: a pairing lookup nobody offered. */
async function attempt(ip: string): Promise<number> {
  return (await upgrade(`/v1/pair/${randomId()}`, ip)).status;
}

describe("per-IP upgrade rate limit", () => {
  it("lets a burst of 60 upgrades through, then answers 429 before any upgrade", async () => {
    freezeClock();
    const ip = randomIp();
    for (let i = 0; i < 60; i++) expect(await attempt(ip), `upgrade ${i + 1}`).toBe(404);
    for (const role of ["host", "device", "pair"]) {
      const res = await upgrade(`/v1/${role}/${randomId()}`, ip);
      expect(res.status, role).toBe(429);
      expect(res.webSocket).toBeNull();
      expect(res.headers.get("retry-after")).toBe("1");
    }
    expect(await attempt(randomIp())).toBe(404);
  });

  it("refills one upgrade per second, up to the burst", async () => {
    freezeClock();
    const ip = randomIp();
    for (let i = 0; i < 60; i++) await attempt(ip);
    expect(await attempt(ip)).toBe(429);
    shiftClock(1_000);
    expect(await attempt(ip)).toBe(404);
    expect(await attempt(ip)).toBe(429);
    shiftClock(4_000);
    for (let i = 0; i < 3; i++) expect(await attempt(ip)).toBe(404);
    expect(await attempt(ip)).toBe(429);
    shiftClock(3_600_000);
    for (let i = 0; i < 60; i++) expect(await attempt(ip)).toBe(404);
    expect(await attempt(ip)).toBe(429);
  });

  it("counts an IPv6 /64 as one client", async () => {
    freezeClock();
    const prefix = `2001:db8:${randomIp().split(".").slice(1, 3).join(":")}`;
    for (let i = 0; i < 30; i++) await attempt(`${prefix}::${i + 1}`);
    for (let i = 0; i < 30; i++) await attempt(`${prefix}:ffff:${i}::1`);
    expect(await attempt(`${prefix}::abcd`)).toBe(429);
    expect(await attempt(`${prefix.replace("2001:db8", "2001:db9")}::1`)).toBe(404);
  });

  it("does not count requests refused before the upgrade", async () => {
    freezeClock();
    const ip = randomIp();
    const headers = { "CF-Connecting-IP": ip };
    for (let i = 0; i < 10; i++) {
      expect((await exports.default.fetch(`${BASE}/v1/device/${randomId()}`, { headers })).status).toBe(426);
      expect((await exports.default.fetch(`${BASE}/v1/device/bad`, { headers: { ...headers, Upgrade: "websocket" } })).status).toBe(400);
    }
    // Had those 20 counted, the last 20 of these would be refused.
    for (let i = 0; i < 60; i++) expect(await attempt(ip)).toBe(404);
  });
});

describe("address keys", () => {
  it("keeps IPv4 addresses whole and reduces IPv6 ones to their /64", () => {
    expect(addressKey("203.0.113.7")).toBe("203.0.113.7");
    expect(addressKey("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:DB8:1:2::9")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:0db8:0001:0002:ffff::")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(addressKey("::1")).toBe("0:0:0:0::/64");
    expect(addressKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(addressKey(null)).toBe("unknown");
  });
});
