// Strict parsing of the text frames hosts and devices may send (protocol §4.1, §4.2). A frame
// that is not exactly one of these shapes is malformed: no missing fields, no extra ones.
import { isId } from "./ids";
import { MAX_CHANNEL_ID, OFFER_TTL_MAX_S, OFFER_TTL_MIN_S } from "./limits";

export type HostFrame =
  | { t: "auth"; secret: string }
  | { t: "offer"; lookup: string; ttl: number }
  | { t: "withdraw"; lookup: string }
  | { t: "close"; ch: number; code?: number }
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
