// Strict parsing of the text frames hosts and devices may send (protocol §4.1, §4.2, §7). A frame
// that is not exactly one of these shapes is malformed: no missing fields, no extra ones.
import { isId } from "./ids";
import {
  MAX_CHANNEL_ID,
  OFFER_TTL_MAX_S,
  OFFER_TTL_MIN_S,
  PUSH_COLLAPSE_MAX_CHARS,
  PUSH_ID_CHARS,
  PUSH_KEY_ID_CHARS,
  PUSH_PAYLOAD_MAX_CHARS,
  PUSH_TOKEN_MAX_HEX,
  PUSH_TOKEN_MIN_HEX,
} from "./limits";

/** A notification for a device: where APNs delivers it, and what the relay forwards without reading. */
export interface PushFrame {
  t: "push";
  id: string;
  /** The APNs device token, hex. */
  to: string;
  env: "sandbox" | "production";
  /** Which of the device's push keys sealed `p`. */
  k: string;
  /** The sealed notice. */
  p: string;
  /** The collapse key: a newer notice with the same one replaces the older. */
  c?: string;
}

export type HostFrame =
  | { t: "auth"; secret: string }
  | { t: "offer"; lookup: string; ttl: number }
  | { t: "withdraw"; lookup: string }
  | { t: "close"; ch: number; code?: number }
  | PushFrame
  | { t: "ping" };

export type DeviceFrame = { t: "ping" };

const encoder = new TextEncoder();

/** True when `text` takes more than `maxBytes` bytes of UTF-8. */
export function textTooLarge(text: string, maxBytes: number): boolean {
  // Every UTF-16 code unit takes at least one UTF-8 byte and at most three.
  if (text.length > maxBytes) return true;
  if (text.length * 3 <= maxBytes) return false;
  return encoder.encode(text).byteLength > maxBytes;
}

type Fields = Record<string, unknown>;

function parseObject(text: string): Fields | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Fields;
}

/** True when `o` has every required key and nothing beyond the required and optional ones. */
function exactly(o: Fields, required: readonly string[], optional: readonly string[] = []): boolean {
  for (const key of required) if (!Object.hasOwn(o, key)) return false;
  for (const key of Object.keys(o)) if (!required.includes(key) && !optional.includes(key)) return false;
  return true;
}

function isInteger(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v);
}

export function isChannelId(v: unknown): v is number {
  return isInteger(v) && v >= 0 && v <= MAX_CHANNEL_ID;
}

const PUSH_ID = new RegExp(`^[A-Za-z0-9_-]{${PUSH_ID_CHARS}}$`);
const PUSH_TOKEN = new RegExp(`^[0-9A-Fa-f]{${PUSH_TOKEN_MIN_HEX},${PUSH_TOKEN_MAX_HEX}}$`);
const PUSH_KEY_ID = new RegExp(`^[A-Za-z0-9_-]{${PUSH_KEY_ID_CHARS}}$`);
const PUSH_PAYLOAD = new RegExp(`^[A-Za-z0-9_-]{1,${PUSH_PAYLOAD_MAX_CHARS}}$`);
const PUSH_COLLAPSE = new RegExp(`^[A-Za-z0-9_-]{1,${PUSH_COLLAPSE_MAX_CHARS}}$`);

const matches = (v: unknown, pattern: RegExp): v is string => typeof v === "string" && pattern.test(v);

function parsePush(o: Fields): PushFrame | null {
  if (!exactly(o, ["t", "id", "to", "env", "k", "p"], ["c"])) return null;
  const { id, to, env, k, p, c } = o;
  if (!matches(id, PUSH_ID) || !matches(to, PUSH_TOKEN) || !matches(k, PUSH_KEY_ID) || !matches(p, PUSH_PAYLOAD)) return null;
  if (env !== "sandbox" && env !== "production") return null;
  if (c === undefined) return { t: "push", id, to, env, k, p };
  return matches(c, PUSH_COLLAPSE) ? { t: "push", id, to, env, k, p, c } : null;
}

export function parseHostFrame(text: string): HostFrame | null {
  const o = parseObject(text);
  if (!o) return null;
  switch (o.t) {
    case "auth":
      return exactly(o, ["t", "secret"]) && isId(o.secret) ? { t: "auth", secret: o.secret } : null;
    case "offer":
      return exactly(o, ["t", "lookup", "ttl"]) &&
        isId(o.lookup) &&
        isInteger(o.ttl) &&
        o.ttl >= OFFER_TTL_MIN_S &&
        o.ttl <= OFFER_TTL_MAX_S
        ? { t: "offer", lookup: o.lookup, ttl: o.ttl }
        : null;
    case "withdraw":
      return exactly(o, ["t", "lookup"]) && isId(o.lookup) ? { t: "withdraw", lookup: o.lookup } : null;
    case "close":
      if (!exactly(o, ["t", "ch"], ["code"]) || !isChannelId(o.ch)) return null;
      if (o.code === undefined) return { t: "close", ch: o.ch };
      return isInteger(o.code) ? { t: "close", ch: o.ch, code: o.code } : null;
    case "push":
      return parsePush(o);
    case "ping":
      return exactly(o, ["t"]) ? { t: "ping" } : null;
    default:
      return null;
  }
}

export function parseDeviceFrame(text: string): DeviceFrame | null {
  const o = parseObject(text);
  return o && o.t === "ping" && exactly(o, ["t"]) ? { t: "ping" } : null;
}
