// The relay's only source of time, so tests can move it to check timeouts and expiry.
export const clock = {
  now(): number {
    return Date.now();
  },
};
