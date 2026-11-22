// Base64url (RFC 4648 §5, no padding) and the relay's 32-byte identifiers: roomId, lookup, roomSecret.

/**
 * A canonical base64url encoding of exactly 32 bytes: 43 symbols, the last one with its two
 * padding bits at zero. Anything else is refused, so two different strings never name the same
 * room or offer.
 */
const ID = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

export function isId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

export function fromB64url(value: string): Uint8Array {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toB64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
