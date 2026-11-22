// Test helpers: identities as Atelier and the iOS app build them, and WebSocket peers that
// record what the relay sends them.
import { exports } from "cloudflare:workers";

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
