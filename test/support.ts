// Test helpers: identities as Atelier and the iOS app build them, and WebSocket peers that
// record what the relay sends them.
import { env, exports } from "cloudflare:workers";
import { vi } from "vitest";
import { clock } from "../src/clock";

export const BASE = "https://relay.test";

export function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}

/** A random 32-byte value in the relay's path parameter form (a lookup, or an unknown roomId). */
export function randomId(): string {
  return b64url(randomBytes(32));
}

/** A fresh client address, so tests never share an upgrade rate-limit bucket by accident. */
export function randomIp(): string {
  const [a, b, c] = randomBytes(3);
  return `10.${a}.${b}.${c}`;
}

export interface Identity {
  secret: string;
  roomId: string;
}

/** A host identity as protocol §1 defines it: roomId = b64url(SHA-256("atelier-room-v1" ‖ roomSecret)). */
export async function newIdentity(): Promise<Identity> {
  const secret = randomBytes(32);
  const prefix = new TextEncoder().encode("atelier-room-v1");
  const input = new Uint8Array(prefix.length + secret.length);
  input.set(prefix);
  input.set(secret, prefix.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return { secret: b64url(secret), roomId: b64url(digest) };
}

export function roomStub(roomId: string) {
  return env.ROOMS.get(env.ROOMS.idFromName(roomId));
}

let frozenAt: number | null = null;

/** Stops the relay's clock at the current time, so deadlines can be reached exactly with shiftClock. */
export function freezeClock(): void {
  const at = Date.now();
  frozenAt = at;
  vi.spyOn(clock, "now").mockImplementation(() => at);
}

/** Sets the relay's clock `ms` past the frozen time (or past the real time when not frozen). */
export function shiftClock(ms: number): void {
  const base = frozenAt;
  vi.spyOn(clock, "now").mockImplementation(() => (base ?? Date.now()) + ms);
}

/** Back to the real clock; for afterEach. */
export function restoreClock(): void {
  frozenAt = null;
  vi.restoreAllMocks();
}

export interface CloseInfo {
  code: number;
  reason: string;
}

const open = new Set<Peer>();

/** One WebSocket client: every message and the close are recorded in order. */
export class Peer {
  private readonly inbox: Array<string | ArrayBuffer> = [];
  private readonly waiters: Array<(m: string | ArrayBuffer) => void> = [];
  private closeInfo: CloseInfo | null = null;
  private readonly closeWaiters: Array<(c: CloseInfo) => void> = [];

  constructor(readonly ws: WebSocket) {
    open.add(this);
    ws.binaryType = "arraybuffer";
    ws.accept();
    ws.addEventListener("message", (event) => {
      const waiter = this.waiters.shift();
      if (waiter) waiter(event.data);
      else this.inbox.push(event.data);
    });
    ws.addEventListener("close", (event) => {
      open.delete(this);
      this.closeInfo = { code: event.code, reason: event.reason };
      for (const w of this.closeWaiters.splice(0)) w(this.closeInfo);
      try {
        ws.close();
      } catch {
        // already closed
      }
    });
  }

  next(ms = 2000): Promise<string | ArrayBuffer> {
    const queued = this.inbox.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const waiter = (m: string | ArrayBuffer) => {
        clearTimeout(timer);
        resolve(m);
      };
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`no message within ${ms} ms${this.closeInfo ? ` (closed ${this.closeInfo.code})` : ""}`));
      }, ms);
      this.waiters.push(waiter);
    });
  }

  async json(ms?: number): Promise<unknown> {
    const m = await this.next(ms);
    if (typeof m !== "string") throw new Error(`expected a text frame, got ${m.byteLength} binary bytes`);
    return JSON.parse(m);
  }

  async text(ms?: number): Promise<string> {
    const m = await this.next(ms);
    if (typeof m !== "string") throw new Error(`expected a text frame, got ${m.byteLength} binary bytes`);
    return m;
  }

  async binary(ms?: number): Promise<Uint8Array> {
    const m = await this.next(ms);
    if (typeof m === "string") throw new Error(`expected a binary frame, got ${m}`);
    return new Uint8Array(m);
  }

  /** Resolves with the close the relay sent; rejects when none comes within `ms`. */
  closed(ms = 2000): Promise<CloseInfo> {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`not closed within ${ms} ms`)), ms);
      this.closeWaiters.push((c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });
  }

  /** Resolves once `ms` pass with nothing received; rejects with what arrived otherwise. */
  async quiet(ms = 100): Promise<void> {
    try {
      const m = await this.next(ms);
      throw new Error(`unexpected frame: ${typeof m === "string" ? m : `${m.byteLength} binary bytes`}`);
    } catch (e) {
      if (!(e instanceof Error) || !e.message.startsWith("no message")) throw e;
    }
  }

  get isClosed(): boolean {
    return this.closeInfo !== null;
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    this.ws.send(data);
  }

  sendJson(value: unknown): void {
    this.ws.send(JSON.stringify(value));
  }

  close(code = 1000): void {
    try {
      this.ws.close(code);
    } catch {
      // already closed
    }
  }
}

/** Closes every peer a test left open. */
export function closeAll(): void {
  for (const peer of open) peer.close();
  open.clear();
}

export async function upgrade(path: string, ip = randomIp()): Promise<Response> {
  return exports.default.fetch(BASE + path, { headers: { Upgrade: "websocket", "CF-Connecting-IP": ip } });
}

export async function connect(path: string, ip?: string): Promise<Peer> {
  const res = await upgrade(path, ip);
  if (res.status !== 101 || !res.webSocket) throw new Error(`upgrade refused: ${res.status} ${await res.text()}`);
  return new Peer(res.webSocket);
}

/** A host connection that has authenticated and received `ready`. */
export async function openHost(id: Identity): Promise<Peer> {
  const host = await connect(`/v1/host/${id.roomId}`);
  host.sendJson({ t: "auth", secret: id.secret });
  const ready = await host.json();
  if (JSON.stringify(ready) !== '{"t":"ready"}') throw new Error(`expected ready, got ${JSON.stringify(ready)}`);
  return host;
}

/** `[channel id, 4 bytes big-endian][payload]`, as binary frames between host and relay carry it. */
export function framed(ch: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + payload.length);
  new DataView(out.buffer).setUint32(0, ch, false);
  out.set(payload, 4);
  return out;
}

export function channelOf(frame: Uint8Array): number {
  return new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0, false);
}
