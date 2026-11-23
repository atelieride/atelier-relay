// One Room per roomId (protocol §4): the host's socket, the device channels, the room's live
// offers and its push counters. Sockets use the WebSocket Hibernation API, so an idle room costs nothing: everything a
// socket needs after the object wakes up again lives in its attachment, and keep-alives are
// answered by the runtime without running this code.
import { DurableObject } from "cloudflare:workers";
import { apnsCredentials, sendPush } from "./apns";
import { secretOpensRoom } from "./auth";
import { clock } from "./clock";
import { CLOSE } from "./codes";
import { parseDeviceFrame, parseHostFrame, textTooLarge, type HostFrame, type PushFrame } from "./frames";
import {
  AUTH_TIMEOUT_MS,
  CHANNEL_HEADER_BYTES,
  DEVICE_MAX_BYTES,
  DEVICE_MAX_FRAMES,
  DEVICE_MAX_TEXT_BYTES,
  HOST_MAX_BYTES,
  HOST_MAX_FRAMES,
  HOST_MAX_TEXT_BYTES,
  HOST_WAIT_MS,
  MAX_BINARY_PAYLOAD,
  MAX_CHANNEL_ID,
  MAX_CHANNELS,
  MAX_OFFERS,
  TRAFFIC_WINDOW_MS,
} from "./limits";
import { countPush, windowsEnd, type PushWindows } from "./push";

export type ChannelKind = "device" | "pair";

interface SocketCommon {
  /** Key of the connection's traffic budget. */
  sid: string;
  /** The room's channel counter, copied into every socket so it survives hibernation. */
  nextCh: number;
  ended?: true;
}

interface HostState extends SocketCommon {
  role: "host";
  /** The room the URL named: what the auth frame's secret must hash to. */
  roomId: string;
  authed: boolean;
  /** Until auth, when the connection times out. */
  deadline: number;
}

interface ChannelState extends SocketCommon {
  role: "channel";
  ch: number;
  kind: ChannelKind;
  /** For a pair channel, the lookup it came through: the host needs it to pick the code. */
  lookup?: string;
  /** While the host is offline, when the channel stops waiting for it. */
  deadline: number | null;
}

type SocketState = HostState | ChannelState;

/** A live offer of this room, oldest first in storage. With the push counters, the room's only stored state. */
interface OfferEntry {
  lookup: string;
  expiresAt: number;
}

const OFFERS_KEY = "offers";
const PUSH_KEY = "push";

interface Live<S extends SocketState> {
  ws: WebSocket;
  state: S;
}

interface Budget {
  start: number;
  frames: number;
  bytes: number;
}

const PING = '{"t":"ping"}';
const PONG = '{"t":"pong"}';
const READY = '{"t":"ready"}';
const ONLINE = '{"t":"status","host":"online"}';
const OFFLINE = '{"t":"status","host":"offline"}';
const OPEN = 1; // WebSocket readyState
const HOST_TAG = "host";
const CHANNEL_TAG = "channel";
const channelTag = (ch: number) => `ch:${ch}`;

export class Room extends DurableObject<Cloudflare.Env> {
  /** Next channel id. Never reused while any socket of the room stays connected. */
  private nextCh = 1;
  /** Inbound traffic per connection, by sid. Windows are short, so losing them to hibernation is harmless. */
  private readonly budgets = new Map<string, Budget>();
  /** Sockets already ended here, so a late close event does not end them twice. */
  private readonly gone = new Set<string>();
  /** The alarm currently set: a time, null for none, undefined while unknown (after waking up). */
  private alarmAt: number | null | undefined = undefined;
  /** Events run one at a time, in arrival order, even across the awaits inside them. */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    for (const ws of ctx.getWebSockets()) {
      const state = ws.deserializeAttachment() as SocketState | null;
      if (state) this.nextCh = Math.max(this.nextCh, state.nextCh);
    }
  }

  override fetch(request: Request): Promise<Response> {
    return this.serial(() => this.accept(request));
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Binary frames arrive as ArrayBuffer when the socket asks for it; a socket restored from
    // hibernation may be back to the runtime's default, Blob.
    const data = message as string | ArrayBuffer | Blob;
    return this.serial(async () => this.receive(ws, data instanceof Blob ? await data.arrayBuffer() : data));
  }

  override webSocketClose(ws: WebSocket): Promise<void> {
    return this.serial(() => this.lost(ws));
  }

  override webSocketError(ws: WebSocket): Promise<void> {
    return this.serial(() => this.lost(ws));
  }

  override alarm(): Promise<void> {
    return this.serial(() => this.expire());
  }

  private serial<T>(task: () => T | Promise<T>): Promise<T> {
    const run = this.tail.then(task);
    this.tail = run.catch(() => undefined);
    return run;
  }

  // Connections

  private async accept(request: Request): Promise<Response> {
    const [, role, param] = new URL(request.url).pathname.split("/");
    if (role === "host" && param) return this.acceptHost(param);
    if (role === "device") return this.acceptChannel("device");
    if (role === "pair" && param) {
      // The index pointed here, but the room decides: the offer may have just been withdrawn.
      if (!this.liveOffers().some((o) => o.lookup === param)) return new Response("not found", { status: 404 });
      return this.acceptChannel("pair", param);
    }
    return new Response("not found", { status: 404 });
  }

  private async acceptHost(roomId: string): Promise<Response> {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    server.binaryType = "arraybuffer";
    this.ctx.acceptWebSocket(server, [HOST_TAG]);
    const state: HostState = {
      role: "host",
      sid: `h:${crypto.randomUUID()}`,
      roomId,
      authed: false,
      deadline: clock.now() + AUTH_TIMEOUT_MS,
      nextCh: this.nextCh,
    };
    server.serializeAttachment(state);
    await this.reschedule();
    return new Response(null, { status: 101, webSocket: client });
  }

  private async acceptChannel(kind: ChannelKind, lookup?: string): Promise<Response> {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    if (this.channels().length >= MAX_CHANNELS || this.nextCh > MAX_CHANNEL_ID) {
      server.accept();
      server.close(CLOSE.tooMuch, "too many channels");
      return new Response(null, { status: 101, webSocket: client });
    }

    const ch = this.nextCh++;
    for (const live of this.sockets()) live.ws.serializeAttachment({ ...live.state, nextCh: this.nextCh } satisfies SocketState);
    const host = this.host();
    server.binaryType = "arraybuffer";
    this.ctx.acceptWebSocket(server, [CHANNEL_TAG, channelTag(ch)]);
    const state: ChannelState = {
      role: "channel",
      sid: `c:${ch}`,
      nextCh: this.nextCh,
      ch,
      kind,
      ...(lookup !== undefined ? { lookup } : {}),
      deadline: host ? null : clock.now() + HOST_WAIT_MS,
    };
    server.serializeAttachment(state);

    if (host) {
      send(host.ws, openFrame(state));
      send(server, ONLINE);
    } else {
      send(server, OFFLINE);
      await this.reschedule();
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  // Frames

  private async receive(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const state = this.stateOf(ws);
    if (!state) return;
    const live = { ws, state };
    if (tooLarge(state, message)) return this.end(live, CLOSE.tooLarge, "frame too large");
    const size = typeof message === "string" ? message.length : message.byteLength;
    if (this.overBudget(state, size)) return this.end(live, CLOSE.tooMuch, "too much traffic");
    if (state.role === "host") return this.fromHost({ ws, state }, message);
    return this.fromChannel({ ws, state }, message);
  }

  private async fromHost(host: Live<HostState>, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") {
      if (!host.state.authed) return this.end(host, CLOSE.authFailed, "authenticate first");
      return this.forwardToChannel(host, message);
    }

    const frame = parseHostFrame(message);
    if (!frame) return this.end(host, CLOSE.malformed, "malformed frame");
    if (frame.t === "ping") return send(host.ws, PONG);
    if (!host.state.authed) {
      if (frame.t !== "auth") return this.end(host, CLOSE.authFailed, "authenticate first");
      return this.authenticate(host, frame.secret);
    }
    return this.command(host, frame);
  }

  private async command(host: Live<HostState>, frame: Exclude<HostFrame, { t: "ping" }>): Promise<void> {
    switch (frame.t) {
      case "auth":
        return this.end(host, CLOSE.malformed, "already authenticated");
      case "close": {
        const channel = this.channel(frame.ch);
        if (!channel) return; // already gone: the host gets (or got) its `closed`
        const code = frame.code !== undefined && frame.code >= 4000 && frame.code <= 4999 ? frame.code : CLOSE.closedByHost;
        return this.end(channel, code, "closed by host");
      }
      case "offer":
        return this.offer(host.state.roomId, frame.lookup, frame.ttl);
      case "withdraw":
        return this.withdraw(host.state.roomId, frame.lookup);
      case "push":
        return this.push(host, frame);
    }
  }

  // Push notifications (protocol §7)

  private async push(host: Live<HostState>, frame: PushFrame): Promise<void> {
    const credentials = apnsCredentials(this.env);
    if (!credentials) return send(host.ws, pushedFrame(frame.id, 503, "NotConfigured"));
    const counted = countPush(this.ctx.storage.kv.get<PushWindows>(PUSH_KEY), clock.now());
    if (!counted) return send(host.ws, pushedFrame(frame.id, 429));
    this.ctx.storage.kv.put(PUSH_KEY, counted);
    await this.reschedule();
    // APNs answers in its own time, outside the room's queue: frames keep flowing meanwhile.
    this.ctx.waitUntil(
      sendPush(credentials, frame).then(
        ({ status, reason }) => send(host.ws, pushedFrame(frame.id, status, reason)),
        () => send(host.ws, pushedFrame(frame.id, 502, "Unreachable")),
      ),
    );
  }

  // Offers

  private async offer(roomId: string, lookup: string, ttl: number): Promise<void> {
    const expiresAt = clock.now() + ttl * 1000;
    // Another room holding this lookup keeps it; the offer then does nothing here either.
    // A device resolving the lookup meanwhile waits: the room handles one event at a time.
    if (!(await this.offerIndex(lookup).claim(roomId, expiresAt).catch(() => false))) return;

    const kept = this.liveOffers().filter((o) => o.lookup !== lookup);
    const replaced = kept.splice(0, Math.max(0, kept.length - (MAX_OFFERS - 1)));
    this.saveOffers([...kept, { lookup, expiresAt }]);
    await this.reschedule();
    for (const old of replaced) await this.offerIndex(old.lookup).release(roomId).catch(() => undefined);
  }

  private async withdraw(roomId: string, lookup: string): Promise<void> {
    const offers = this.liveOffers();
    if (!offers.some((o) => o.lookup === lookup)) return;
    this.saveOffers(offers.filter((o) => o.lookup !== lookup));
    await this.reschedule();
    await this.offerIndex(lookup).release(roomId).catch(() => undefined);
  }

  private liveOffers(): OfferEntry[] {
    const now = clock.now();
    return (this.ctx.storage.kv.get<OfferEntry[]>(OFFERS_KEY) ?? []).filter((o) => o.expiresAt > now);
  }

  private saveOffers(offers: OfferEntry[]): void {
    if (offers.length === 0) this.ctx.storage.kv.delete(OFFERS_KEY);
    else this.ctx.storage.kv.put(OFFERS_KEY, offers);
  }

  private offerIndex(lookup: string) {
    return this.env.OFFERS.get(this.env.OFFERS.idFromName(lookup));
  }

  private async fromChannel(channel: Live<ChannelState>, message: string | ArrayBuffer): Promise<void> {
    if (typeof message === "string") {
      if (!parseDeviceFrame(message)) return this.end(channel, CLOSE.malformed, "malformed frame");
      return send(channel.ws, PONG);
    }
    const host = this.host();
    if (!host) return; // nobody to deliver to: the device learnt the host is offline from `status`
    const frame = new Uint8Array(CHANNEL_HEADER_BYTES + message.byteLength);
    new DataView(frame.buffer).setUint32(0, channel.state.ch, false);
    frame.set(new Uint8Array(message), CHANNEL_HEADER_BYTES);
    send(host.ws, frame);
  }

  private async forwardToChannel(host: Live<HostState>, message: ArrayBuffer): Promise<void> {
    if (message.byteLength < CHANNEL_HEADER_BYTES) return this.end(host, CLOSE.malformed, "missing channel header");
    const ch = new DataView(message).getUint32(0, false);
    const channel = this.channel(ch);
    if (!channel) return; // a channel that just ended; its `closed` is on the way to the host
    send(channel.ws, message.slice(CHANNEL_HEADER_BYTES));
  }

  private async authenticate(pending: Live<HostState>, secret: string): Promise<void> {
    const ok = await secretOpensRoom(secret, pending.state.roomId);
    if (!this.stateOf(pending.ws)) return; // gone while hashing
    if (!ok) return this.end(pending, CLOSE.authFailed, "authentication failed");

    const previous = this.host();
    pending.ws.serializeAttachment({ ...pending.state, authed: true, deadline: 0, nextCh: this.nextCh } satisfies HostState);
    if (previous) {
      this.markEnded(previous);
      close(previous.ws, CLOSE.replaced, "replaced by a newer host connection");
    }

    send(pending.ws, READY);
    const channels = this.channels();
    for (const { state } of channels) send(pending.ws, openFrame(state));
    for (const channel of channels) {
      // After a replacement the devices talk to a new host session: offline then online tells them to start over.
      if (previous) send(channel.ws, OFFLINE);
      send(channel.ws, ONLINE);
      if (channel.state.deadline !== null) channel.ws.serializeAttachment({ ...channel.state, deadline: null } satisfies ChannelState);
    }
    await this.reschedule();
  }

  // Endings

  private async lost(ws: WebSocket): Promise<void> {
    const state = this.stateOf(ws, { includeClosing: true });
    if (state) await this.ended({ ws, state });
    try {
      ws.close();
    } catch {
      // already closed
    }
    if (this.gone.size > 64) this.forgetGone();
  }

  /** Drops ended sockets the runtime no longer lists: no event can come for them any more. */
  private forgetGone(): void {
    const listed = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const state = ws.deserializeAttachment() as SocketState | null;
      if (state) listed.add(state.sid);
    }
    for (const sid of this.gone) if (!listed.has(sid)) this.gone.delete(sid);
  }

  /** Closes a socket with `code` and runs what its ending means for the room. */
  private async end(live: Live<SocketState>, code: number, reason: string): Promise<void> {
    close(live.ws, code, reason);
    await this.ended(live);
  }

  private markEnded({ ws, state }: Live<SocketState>): void {
    this.gone.add(state.sid);
    this.budgets.delete(state.sid);
    try {
      ws.serializeAttachment({ ...state, ended: true } satisfies SocketState);
    } catch {
      // the runtime already dropped the socket
    }
  }

  private async ended(live: Live<SocketState>): Promise<void> {
    const wasHost = live.state.role === "host" && live.state.authed;
    this.markEnded(live);
    if (wasHost) {
      const deadline = clock.now() + HOST_WAIT_MS;
      for (const channel of this.channels()) {
        send(channel.ws, OFFLINE);
        channel.ws.serializeAttachment({ ...channel.state, deadline } satisfies ChannelState);
      }
    } else if (live.state.role === "channel") {
      const host = this.host();
      if (host) send(host.ws, JSON.stringify({ t: "closed", ch: live.state.ch }));
    }
    await this.reschedule();
  }

  // Deadlines: one alarm, set to the earliest of them.

  private async expire(): Promise<void> {
    this.alarmAt = null; // the alarm that woke us is consumed
    const now = clock.now();
    for (const live of this.sockets()) {
      const { state } = live;
      if (state.role === "host" && !state.authed && state.deadline <= now) {
        await this.end(live, CLOSE.timeout, "authentication timeout");
      } else if (state.role === "channel" && state.deadline !== null && state.deadline <= now) {
        await this.end(live, CLOSE.timeout, "host offline");
      }
    }
    this.saveOffers(this.liveOffers());
    const windows = this.ctx.storage.kv.get<PushWindows>(PUSH_KEY);
    if (windows && windowsEnd(windows) <= now) this.ctx.storage.kv.delete(PUSH_KEY);
    await this.reschedule();
  }

  private nextDeadline(): number | null {
    let next: number | null = null;
    const consider = (deadline: number | null) => {
      if (deadline !== null && (next === null || deadline < next)) next = deadline;
    };
    for (const { state } of this.sockets()) {
      consider(state.role === "host" ? (state.authed ? null : state.deadline) : state.deadline);
    }
    // Stored offers and push counters get an alarm too, so their storage is emptied when they expire.
    for (const o of this.ctx.storage.kv.get<OfferEntry[]>(OFFERS_KEY) ?? []) consider(o.expiresAt);
    const windows = this.ctx.storage.kv.get<PushWindows>(PUSH_KEY);
    if (windows) consider(windowsEnd(windows));
    return next;
  }

  private async reschedule(): Promise<void> {
    const next = this.nextDeadline();
    if (next === this.alarmAt) return;
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
    this.alarmAt = next;
  }

  // Lookups

  private stateOf(ws: WebSocket, { includeClosing = false } = {}): SocketState | null {
    if (!includeClosing && ws.readyState !== OPEN) return null;
    const state = ws.deserializeAttachment() as SocketState | null;
    if (!state || state.ended || this.gone.has(state.sid)) return null;
    return state;
  }

  /** Open sockets that have not ended, optionally only those with `tag`. */
  private sockets(tag?: string): Live<SocketState>[] {
    const out: Live<SocketState>[] = [];
    for (const ws of this.ctx.getWebSockets(tag)) {
      const state = this.stateOf(ws);
      if (state) out.push({ ws, state });
    }
    return out;
  }

  /** The authenticated host connection, if any. */
  private host(): Live<HostState> | null {
    for (const live of this.sockets(HOST_TAG)) if (live.state.role === "host" && live.state.authed) return live as Live<HostState>;
    return null;
  }

  private channels(): Live<ChannelState>[] {
    return this.sockets(CHANNEL_TAG).filter((live): live is Live<ChannelState> => live.state.role === "channel");
  }

  private channel(ch: number): Live<ChannelState> | null {
    const [live] = this.sockets(channelTag(ch));
    return live?.state.role === "channel" ? (live as Live<ChannelState>) : null;
  }

  /** Counts one frame against the connection's budget: a device's, or the larger one of the host that carries every channel. */
  private overBudget(state: SocketState, bytes: number): boolean {
    const now = clock.now();
    let budget = this.budgets.get(state.sid);
    if (!budget || now - budget.start >= TRAFFIC_WINDOW_MS) {
      budget = { start: now, frames: 0, bytes: 0 };
      this.budgets.set(state.sid, budget);
    }
    budget.frames += 1;
    budget.bytes += bytes;
    const [maxFrames, maxBytes] = state.role === "host" ? [HOST_MAX_FRAMES, HOST_MAX_BYTES] : [DEVICE_MAX_FRAMES, DEVICE_MAX_BYTES];
    return budget.frames > maxFrames || budget.bytes > maxBytes;
  }
}

/** The answer to the host's push `id`: APNs' HTTP status, or the relay's own, and the reason when there is one. */
function pushedFrame(id: string, status: number, reason?: string): string {
  return JSON.stringify(reason !== undefined ? { t: "pushed", id, status, reason } : { t: "pushed", id, status });
}

/** `{"t":"open",…}` for the host: a pair channel also names the lookup it came through. */
function openFrame(state: ChannelState): string {
  return JSON.stringify(
    state.lookup !== undefined ? { t: "open", ch: state.ch, kind: state.kind, lookup: state.lookup } : { t: "open", ch: state.ch, kind: state.kind },
  );
}

/** Text over 4096 UTF-8 bytes from the host or 1024 from a device, or a binary payload over 65535 bytes (behind the channel header, from the host). */
function tooLarge(state: SocketState, message: string | ArrayBuffer): boolean {
  const host = state.role === "host";
  if (typeof message === "string") return textTooLarge(message, host ? HOST_MAX_TEXT_BYTES : DEVICE_MAX_TEXT_BYTES);
  return message.byteLength > (host ? CHANNEL_HEADER_BYTES : 0) + MAX_BINARY_PAYLOAD;
}

function send(ws: WebSocket, data: string | ArrayBuffer | Uint8Array): void {
  try {
    ws.send(data);
  } catch {
    // the socket is closing; its close event takes care of the rest
  }
}

function close(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // already closed
  }
}
