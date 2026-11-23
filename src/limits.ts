// Every number protocol §4 fixes, plus the upgrade rate limit it leaves to the relay.

/** A host's first frame must be `auth` within this time (4408 otherwise). */
export const AUTH_TIMEOUT_MS = 10_000;
/** How long a device channel may wait for an offline host (4408 afterwards). */
export const HOST_WAIT_MS = 10 * 60_000;

/** Device channels (kinds `device` and `pair` together) per room; the next one closes with 4429. */
export const MAX_CHANNELS = 8;
/** Channel ids are unsigned 32-bit; 0 is never handed out. */
export const MAX_CHANNEL_ID = 0xffff_ffff;

/** Live offers per room; a third replaces the oldest. */
export const MAX_OFFERS = 2;
export const OFFER_TTL_MIN_S = 1;
export const OFFER_TTL_MAX_S = 300;

/** One Noise message per binary frame. Frames from the host also carry the 4-byte channel header. */
export const MAX_BINARY_PAYLOAD = 65_535;
export const CHANNEL_HEADER_BYTES = 4;
/** Text frames, in UTF-8 bytes. The host's are larger: a `push` carries a sealed payload. */
export const DEVICE_MAX_TEXT_BYTES = 1024;
export const HOST_MAX_TEXT_BYTES = 4096;

/** The fields of a host's `push` (protocol §7), in characters. */
export const PUSH_ID_CHARS = 22; // 16 random bytes in base64url
export const PUSH_TOKEN_MIN_HEX = 64; // the APNs device token, in hex digits
export const PUSH_TOKEN_MAX_HEX = 200;
export const PUSH_KEY_ID_CHARS = 11; // 8 bytes of SHA-256 in base64url
export const PUSH_PAYLOAD_MAX_CHARS = 2048; // the sealed notice, base64url
export const PUSH_COLLAPSE_MAX_CHARS = 64; // APNs' limit for apns-collapse-id

/** Pushes per room (protocol §7); beyond either limit the relay answers `pushed` 429 and sends nothing. */
export const PUSHES_PER_MINUTE = 30;
export const PUSHES_PER_HOUR = 300;
export const PUSH_MINUTE_MS = 60_000;
export const PUSH_HOUR_MS = 60 * 60_000;

/** APNs: a provider token is reused for at most this long (APNs rejects one older than an hour). */
export const APNS_TOKEN_REUSE_MS = 50 * 60_000;
/** How long APNs keeps trying to deliver a notification to a device that is offline. */
export const APNS_EXPIRATION_S = 3600;
/** How long the relay waits for APNs to answer before answering the host 502. */
export const APNS_TIMEOUT_MS = 10_000;

/** Traffic a connection may send to the relay per window (4429 beyond). */
export const TRAFFIC_WINDOW_MS = 10_000;
export const DEVICE_MAX_FRAMES = 400;
export const DEVICE_MAX_BYTES = 4 * 1024 * 1024;
/** The host connection carries every channel of its room, so it gets ten times a device's frames. */
export const HOST_MAX_FRAMES = 4000;
export const HOST_MAX_BYTES = 32 * 1024 * 1024;

/**
 * New WebSocket upgrades per client IP (IPv6: per /64), a token bucket: a burst of 60, then one
 * more each second. Generous enough for a household or a carrier NAT reconnecting after a relay
 * restart, tight enough that one address cannot flood rooms or guess at offers.
 */
export const UPGRADE_BURST = 60;
export const UPGRADE_REFILL_PER_S = 1;
