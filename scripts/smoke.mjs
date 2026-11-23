#!/usr/bin/env node
// Smoke test for a running relay: plays a host and a few devices against it, checks routing,
// status frames, offers, pushes and close codes, and prints a PASS/FAIL report.
//
//   node scripts/smoke.mjs [relay base URL]      (default http://localhost:8787)
//
// Node 22+ (global WebSocket), no dependencies. Every room and lookup it uses is random, so it
// can run against any relay without touching anyone else's rooms. It asks for 10 upgrades, well
// inside the per-IP budget (a burst of 60, one more per second).
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";

const base = new URL(process.argv[2] ?? "http://localhost:8787");
const TIMEOUT_MS = 5000;

const b64url = (bytes) => Buffer.from(bytes).toString("base64url");

/** A host identity (protocol §1): roomId = b64url(SHA-256("atelier-room-v1" ‖ roomSecret)). */
function identity() {
  const secret = randomBytes(32);
  const roomId = b64url(createHash("sha256").update("atelier-room-v1").update(secret).digest());
  return { secret: b64url(secret), roomId };
}

function wsUrl(path) {
  const url = new URL(path, base);
  url.protocol = base.protocol === "https:" ? "wss:" : "ws:";
  return url;
}

/** `[channel id, 4 bytes big-endian][payload]` */
function framed(ch, payload) {
  const out = new Uint8Array(4 + payload.length);
  new DataView(out.buffer).setUint32(0, ch, false);
  out.set(payload, 4);
  return out;
}

const channelOf = (frame) => new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0, false);

const sockets = new Set();

/** A WebSocket client that records every message and the close, in order. */
class Peer {
  constructor(path) {
    this.inbox = [];
    this.waiters = [];
    this.closeInfo = null;
    this.closeWaiters = [];
    this.ws = new WebSocket(wsUrl(path));
    this.ws.binaryType = "arraybuffer";
    sockets.add(this.ws);
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(this), { once: true });
      this.ws.addEventListener("error", () => reject(new Error(`could not connect to ${path.split("/").slice(0, 3).join("/")}/…`)), { once: true });
    });
    this.ws.addEventListener("message", (event) => {
      const waiter = this.waiters.shift();
      if (waiter) waiter(event.data);
      else this.inbox.push(event.data);
    });
    this.ws.addEventListener("close", (event) => {
      sockets.delete(this.ws);
      this.closeInfo = { code: event.code, reason: event.reason };
      for (const w of this.closeWaiters.splice(0)) w(this.closeInfo);
    });
  }

  static async open(path) {
    return new Peer(path).ready;
  }

  next() {
    if (this.inbox.length) return Promise.resolve(this.inbox.shift());
    return new Promise((resolve, reject) => {
      const waiter = (m) => {
        clearTimeout(timer);
        resolve(m);
      };
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`no frame within ${TIMEOUT_MS} ms${this.closeInfo ? ` (closed ${this.closeInfo.code})` : ""}`));
      }, TIMEOUT_MS);
      this.waiters.push(waiter);
    });
  }

  async text() {
    const m = await this.next();
    if (typeof m !== "string") throw new Error(`expected a text frame, got ${m.byteLength} binary bytes`);
    return m;
  }

  async json() {
    return JSON.parse(await this.text());
  }

  async binary() {
    const m = await this.next();
    if (typeof m === "string") throw new Error(`expected a binary frame, got ${m}`);
    return new Uint8Array(m);
  }

  closed() {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`not closed within ${TIMEOUT_MS} ms`)), TIMEOUT_MS);
      this.closeWaiters.push((c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });
  }

  send(data) {
    this.ws.send(data);
  }

  sendJson(value) {
    this.ws.send(JSON.stringify(value));
  }

  close() {
    this.ws.close();
  }
}

/** The HTTP status a WebSocket upgrade gets: 101, or the refusal (404, 429…) before any upgrade. */
function upgradeStatus(path) {
  return new Promise((resolve, reject) => {
    const client = base.protocol === "https:" ? https : http;
    const req = client.request(new URL(path, base), {
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
      },
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode);
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error("timeout")));
    req.end();
  });
}

function expectEqual(actual, expected, what) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}

async function openHost(id) {
  const host = await Peer.open(`/v1/host/${id.roomId}`);
  host.sendJson({ t: "auth", secret: id.secret });
  expectEqual(await host.json(), { t: "ready" }, "first frame after auth");
  return host;
}

/** Waits until the relay has handled everything the host sent before (frames are handled in order). */
async function settle(host) {
  host.send('{ "t": "ping" }');
  expectEqual(await host.json(), { t: "pong" }, "answer to ping");
}

// The checks share one room, in order, the way a real session unfolds.

const id = identity();
const state = {};
const checks = [
  ["health answers 200 ok", async () => {
    const res = await fetch(new URL("/v1/health", base));
    expectEqual([res.status, await res.text()], [200, "ok"], "health");
  }],
  ["a malformed path parameter is 400, an unknown path 404", async () => {
    expectEqual(await upgradeStatus("/v1/device/not-an-id"), 400, "bad id");
    expectEqual((await fetch(new URL("/v1/nothing", base))).status, 404, "unknown path");
  }],
  ["a host with the wrong secret is closed with 4401", async () => {
    const intruder = await Peer.open(`/v1/host/${id.roomId}`);
    intruder.sendJson({ t: "auth", secret: identity().secret });
    expectEqual((await intruder.closed()).code, 4401, "close code");
  }],
  ["the host authenticates and gets ready", async () => {
    state.host = await openHost(id);
  }],
  ["ping is answered with pong", async () => {
    state.host.send('{"t":"ping"}');
    expectEqual(await state.host.json(), { t: "pong" }, "answer");
  }],
  ["a push is answered: 503 NotConfigured without APNs credentials, 400 BadDeviceToken with them", async () => {
    // An all-zero device token belongs to no device: a relay with credentials hands it to APNs,
    // which refuses it. Nothing reaches anyone either way.
    const push = { t: "push", id: b64url(randomBytes(16)), to: "0".repeat(64), env: "sandbox", k: b64url(randomBytes(8)), p: b64url(randomBytes(64)) };
    state.host.sendJson(push);
    const answer = await state.host.json();
    const reachedApns = { t: "pushed", id: push.id, status: 400, reason: "BadDeviceToken" };
    if (JSON.stringify(answer) === JSON.stringify(reachedApns)) return "the relay has APNs credentials and reached APNs";
    if (answer.status === 502) {
      throw new Error(`${JSON.stringify(answer)}: the relay has APNs credentials but cannot reach APNs (never under wrangler dev, whose fetch speaks HTTP/1.1 while APNs speaks HTTP/2 only)`);
    }
    expectEqual(answer, { t: "pushed", id: push.id, status: 503, reason: "NotConfigured" }, "answer to push");
    return "the relay has no APNs credentials";
  }],
  ["a device channel opens: status online to it, open to the host", async () => {
    state.device = await Peer.open(`/v1/device/${id.roomId}`);
    expectEqual(await state.device.json(), { t: "status", host: "online" }, "device status");
    const open = await state.host.json();
    expectEqual([open.t, open.kind, Number.isInteger(open.ch)], ["open", "device", true], "open frame");
    state.deviceCh = open.ch;
  }],
  ["binary frames flow both ways, with the channel header on the host side only", async () => {
    state.device.send(new Uint8Array([1, 2, 3]));
    const up = await state.host.binary();
    expectEqual([channelOf(up), ...up.slice(4)], [state.deviceCh, 1, 2, 3], "device → host");
    state.host.send(framed(state.deviceCh, new Uint8Array([4, 5, 6])));
    expectEqual([...(await state.device.binary())], [4, 5, 6], "host → device");
  }],
  ["an offer resolves its lookup: a pair channel opens in the room, its open naming the lookup", async () => {
    state.lookup = b64url(randomBytes(32));
    state.host.sendJson({ t: "offer", lookup: state.lookup, ttl: 60 });
    await settle(state.host);
    state.pair = await Peer.open(`/v1/pair/${state.lookup}`);
    expectEqual(await state.pair.json(), { t: "status", host: "online" }, "pair status");
    const open = await state.host.json();
    expectEqual([open.t, open.kind, open.lookup], ["open", "pair", state.lookup], "open frame");
    if (open.ch === state.deviceCh) throw new Error("the pair channel reused the device channel's id");
    state.pairCh = open.ch;
  }],
  ["frames on two channels reach only their own channel", async () => {
    state.host.send(framed(state.pairCh, new Uint8Array([7])));
    expectEqual([...(await state.pair.binary())], [7], "host → pair");
    state.pair.send(new Uint8Array([8]));
    const up = await state.host.binary();
    expectEqual([channelOf(up), ...up.slice(4)], [state.pairCh, 8], "pair → host");
    if (state.device.inbox.length) throw new Error("the device channel received a frame meant for the pair channel");
  }],
  ["a withdrawn offer and an unknown lookup are 404 before any upgrade", async () => {
    state.host.sendJson({ t: "withdraw", lookup: state.lookup });
    await settle(state.host);
    expectEqual(await upgradeStatus(`/v1/pair/${state.lookup}`), 404, "withdrawn lookup");
    expectEqual(await upgradeStatus(`/v1/pair/${b64url(randomBytes(32))}`), 404, "unknown lookup");
  }],
  ["a device closing its channel is reported to the host", async () => {
    state.pair.close();
    expectEqual(await state.host.json(), { t: "closed", ch: state.pairCh }, "closed frame");
  }],
  ["a host close frame closes the channel with the host's code", async () => {
    state.host.sendJson({ t: "close", ch: state.deviceCh, code: 4321 });
    expectEqual((await state.device.closed()).code, 4321, "device close code");
    expectEqual(await state.host.json(), { t: "closed", ch: state.deviceCh }, "closed frame");
  }],
  ["devices follow the host going offline and coming back", async () => {
    const device = await Peer.open(`/v1/device/${id.roomId}`);
    expectEqual(await device.json(), { t: "status", host: "online" }, "status");
    const { ch } = await state.host.json();
    state.host.close();
    expectEqual(await device.json(), { t: "status", host: "offline" }, "status after the host left");
    state.host = await openHost(id);
    expectEqual(await state.host.json(), { t: "open", ch, kind: "device" }, "open on the new host");
    expectEqual(await device.json(), { t: "status", host: "online" }, "status after the host came back");
    state.waiting = device;
  }],
  ["a newer host replaces the older one (4409)", async () => {
    const newer = await openHost(id);
    expectEqual((await state.host.closed()).code, 4409, "older host close code");
    state.host = newer;
  }],
  ["a malformed frame closes with 4400, an oversized one with 4413", async () => {
    state.host.send('{"t":"hello"}');
    expectEqual((await state.host.closed()).code, 4400, "malformed");
    const host = await openHost(id);
    // 4097 bytes: one more than a host text frame may carry.
    host.send(`{"t":"ping"${" ".repeat(4085)}}`);
    expectEqual((await host.closed()).code, 4413, "oversized");
  }],
];

console.log(`atelier-relay smoke test against ${base.origin}\n`);
let passed = 0;
let failed = false;
for (const [name, run] of checks) {
  try {
    const note = await run();
    passed += 1;
    console.log(`  PASS  ${name}${note ? `\n        ${note}` : ""}`);
  } catch (error) {
    failed = true;
    console.log(`  FAIL  ${name}\n        ${error instanceof Error ? error.message : String(error)}`);
    // Later checks build on earlier ones: stop at the first failure.
    break;
  }
}
for (const ws of sockets) ws.close();

console.log(failed ? `\nFAIL (${passed}/${checks.length} passed before the failure)` : `\nPASS (${passed}/${checks.length})`);
process.exitCode = failed ? 1 : 0;
