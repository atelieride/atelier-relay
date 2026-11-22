// Close codes of protocol §4.3.
export const CLOSE = {
  malformed: 4400,
  authFailed: 4401,
  notFound: 4404,
  timeout: 4408,
  replaced: 4409,
  closedByHost: 4410,
  tooLarge: 4413,
  tooMuch: 4429,
} as const;
