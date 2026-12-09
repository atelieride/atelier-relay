// Apple Push Notification service (protocol §7): the relay's credentials, its provider token, and
// one notification request per push. The relay forwards the sealed notice without reading it, and
// nothing here is ever logged: not the key, not the tokens, not the payloads.
import { clock } from "./clock";
import type { PushFrame } from "./frames";
import { fromB64url, toB64url } from "./ids";
import { APNS_EXPIRATION_S, APNS_TIMEOUT_MS, APNS_TOKEN_REUSE_MS } from "./limits";

export interface ApnsCredentials {
  /** The APNs authentication key, PKCS #8 in PEM (the .p8 file). */
  keyP8: string;
  keyId: string;
  teamId: string;
  /**
   * The apps' bundle ids, in the order they are tried: a device token belongs to one app, and the
   * host doesn't say which (the App Store app and the TestFlight one share the relay).
   */
  topics: string[];
}

/** What the relay answers the host: APNs' HTTP status and reason, or the relay's own. */
export interface PushAnswer {
  status: number;
  reason?: string;
}

/** The relay's APNs credentials, or null while any of them is missing. */
export function apnsCredentials(env: Cloudflare.Env): ApnsCredentials | null {
  const keyP8 = env.APNS_KEY_P8?.trim();
  const keyId = env.APNS_KEY_ID?.trim();
  const teamId = env.APNS_TEAM_ID?.trim();
  // One bundle id or several, separated by spaces or commas.
  const topics = (env.APNS_TOPIC ?? "").split(/[\s,]+/).filter((topic) => topic !== "");
  return keyP8 && keyId && teamId && topics.length > 0 ? { keyP8, keyId, teamId, topics } : null;
}

/** Where requests to APNs leave the relay; the tests put a fake APNs here. */
export const transport = {
  fetch(url: string, init: RequestInit): Promise<Response> {
    return fetch(url, init);
  },
};

const HOSTS = { sandbox: "api.sandbox.push.apple.com", production: "api.push.apple.com" } as const;

/** What a notification says until the device's extension opens the sealed notice, or when it cannot. */
const ALERT = { title: "Atelier", body: "A session needs you" };

/** APNs reasons are single words such as BadDeviceToken; anything else in an error body is not passed on. */
const REASON = /^[A-Za-z]{1,64}$/;

const encoder = new TextEncoder();

/** Sends one push to APNs. Never throws: every failure is an answer for the host. */
export async function sendPush(credentials: ApnsCredentials, push: PushFrame): Promise<PushAnswer> {
  let token: string;
  try {
    token = await providerToken(credentials);
  } catch {
    // A key that does not import or sign is as good as none.
    return { status: 503, reason: "NotConfigured" };
  }

  let answer: PushAnswer = { status: 503, reason: "NotConfigured" };
  for (const topic of credentials.topics) {
    answer = await sendTo(topic, token, push);
    if (answer.reason === undefined || !ANOTHER_APP.has(answer.reason)) break;
  }
  return answer;
}

/**
 * The answers that send a push on to the next topic: the token is another app's, or this app can't
 * take pushes yet (its App ID without Push Notifications), which mustn't stop the other app's.
 */
const ANOTHER_APP = new Set(["DeviceTokenNotForTopic", "TopicDisallowed"]);

/** One request to APNs for `topic`. */
async function sendTo(topic: string, token: string, push: PushFrame): Promise<PushAnswer> {
  const headers: Record<string, string> = {
    authorization: `bearer ${token}`,
    "apns-topic": topic,
    "apns-push-type": "alert",
    "apns-priority": "10",
    "apns-expiration": String(Math.floor(clock.now() / 1000) + APNS_EXPIRATION_S),
  };
  if (push.c !== undefined) headers["apns-collapse-id"] = push.c;
  // Bytes rather than a string, so fetch adds no content-type of its own.
  const body = encoder.encode(
    JSON.stringify({ aps: { alert: ALERT, sound: "default", "mutable-content": 1 }, k: push.k, p: push.p }),
  );

  let response: Response;
  try {
    response = await transport.fetch(`https://${HOSTS[push.env]}/3/device/${push.to}`, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(APNS_TIMEOUT_MS),
    });
  } catch (error) {
    return { status: 502, reason: errorName(error) === "TimeoutError" ? "Timeout" : "Unreachable" };
  }

  const reason = await reasonOf(response);
  if (reason === "ExpiredProviderToken") await forgetToken(token);
  return reason !== undefined ? { status: response.status, reason } : { status: response.status };
}

function errorName(error: unknown): unknown {
  return typeof error === "object" && error !== null && "name" in error ? error.name : undefined;
}

/** The reason of an APNs error answer (`{"reason":"BadDeviceToken"}`), when it has a well-formed one. */
async function reasonOf(response: Response): Promise<string | undefined> {
  if (response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return undefined;
  }
  const reason = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as { reason?: unknown }).reason : undefined;
  return typeof reason === "string" && REASON.test(reason) ? reason : undefined;
}

// The provider token

interface Minted {
  credentials: ApnsCredentials;
  issuedAt: number;
  token: Promise<string>;
}

/**
 * The last provider token, shared by every room in this isolate: APNs refuses a key's tokens when
 * they are renewed too often (more than once every 20 minutes), and rejects them after an hour.
 */
let minted: Minted | null = null;

function providerToken(credentials: ApnsCredentials): Promise<string> {
  const now = clock.now();
  if (minted && sameKey(minted.credentials, credentials)) {
    const age = now - minted.issuedAt;
    if (age >= 0 && age < APNS_TOKEN_REUSE_MS) return minted.token;
  }
  const entry: Minted = { credentials, issuedAt: now, token: signToken(credentials, now) };
  minted = entry;
  // A key that failed to sign is tried again on the next push.
  entry.token.catch(() => {
    if (minted === entry) minted = null;
  });
  return entry.token;
}

/** Drops the cached token if it is still `token`: a newer one may already be in use. */
async function forgetToken(token: string): Promise<void> {
  const entry = minted;
  if (entry && (await entry.token.catch(() => null)) === token && minted === entry) minted = null;
}

function sameKey(a: ApnsCredentials, b: ApnsCredentials): boolean {
  return a.keyP8 === b.keyP8 && a.keyId === b.keyId && a.teamId === b.teamId;
}

/** An ES256 JWT: header `{alg, kid}`, claims `{iss: team id, iat}`, signed with the APNs key. */
async function signToken(credentials: ApnsCredentials, now: number): Promise<string> {
  const key = await crypto.subtle.importKey("pkcs8", pemBytes(credentials.keyP8), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const header = jsonPart({ alg: "ES256", kid: credentials.keyId });
  const claims = jsonPart({ iss: credentials.teamId, iat: Math.floor(now / 1000) });
  // WebCrypto's ECDSA signature is r ‖ s, the form JWS uses.
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(`${header}.${claims}`));
  return `${header}.${claims}.${toB64url(new Uint8Array(signature))}`;
}

function jsonPart(value: unknown): string {
  return toB64url(encoder.encode(JSON.stringify(value)));
}

/** The DER bytes of a PEM key, without its armor lines, whitespace, or literal `\n` (a key pasted on one line). */
function pemBytes(pem: string): Uint8Array {
  return fromB64url(pem.replace(/-----[A-Z ]+-----/g, "").replace(/\\n|\s/g, ""));
}
