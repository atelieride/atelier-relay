// The per-room push limits of protocol §7: at most 30 pushes a minute and 300 an hour. Two fixed
// windows, each starting with the first push after the previous one ended. The room stores them so
// they hold across hibernation, and deletes them once both are over.
import { PUSH_HOUR_MS, PUSH_MINUTE_MS, PUSHES_PER_HOUR, PUSHES_PER_MINUTE } from "./limits";

export interface PushWindows {
  minuteStart: number;
  /** Pushes sent since `minuteStart`. */
  minute: number;
  hourStart: number;
  /** Pushes sent since `hourStart`. */
  hour: number;
}

/** The windows with one more push at `now`, or null when either is full: that push is refused and not counted. */
export function countPush(windows: PushWindows | undefined, now: number): PushWindows | null {
  const minuteOpen = windows !== undefined && now - windows.minuteStart < PUSH_MINUTE_MS;
  const hourOpen = windows !== undefined && now - windows.hourStart < PUSH_HOUR_MS;
  const minute = minuteOpen ? windows.minute : 0;
  const hour = hourOpen ? windows.hour : 0;
  if (minute >= PUSHES_PER_MINUTE || hour >= PUSHES_PER_HOUR) return null;
  return {
    minuteStart: minuteOpen ? windows.minuteStart : now,
    minute: minute + 1,
    hourStart: hourOpen ? windows.hourStart : now,
    hour: hour + 1,
  };
}

/** When both windows are over: from then on the counters say nothing and can go. */
export function windowsEnd(windows: PushWindows): number {
  return Math.max(windows.minuteStart + PUSH_MINUTE_MS, windows.hourStart + PUSH_HOUR_MS);
}
