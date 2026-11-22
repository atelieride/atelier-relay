// Host authentication (protocol §1, §4.1): the secret must hash to the roomId of the URL.
import { fromB64url } from "./ids";

const DOMAIN = new TextEncoder().encode("atelier-room-v1");

/** `roomId == b64url(SHA-256("atelier-room-v1" ‖ secret))`, compared in constant time. Both are canonical ids. */
export async function secretOpensRoom(secret: string, roomId: string): Promise<boolean> {
  const secretBytes = fromB64url(secret);
  const input = new Uint8Array(DOMAIN.length + secretBytes.length);
  input.set(DOMAIN);
  input.set(secretBytes, DOMAIN.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  const expected = fromB64url(roomId);
  return digest.byteLength === expected.byteLength && crypto.subtle.timingSafeEqual(digest, expected);
}
