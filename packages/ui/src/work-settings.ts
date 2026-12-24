/**
 * How long Work keeps what ended (a run done or failed, a session that exited), in days: a setting of this device
 * (`app.work.keep_days`), which the node never sees. The left column reads it and offers to change it under Done.
 */
import { useEffect, useState } from "preact/hooks";
import { WORK_KEEP_DAYS } from "./workspace-model";

const KEY = "kodel.work.keep_days";
const EVENT = "kodel-work-settings";

/** The days a person can pick; a setting proposed outside them is kept as it is, within 1 to 30. */
export const WORK_KEEP_CHOICES: readonly number[] = [1, 2, 7];

const valid = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 30;

export function readWorkKeepDays(): number {
  try {
    const kept = Number(globalThis.localStorage?.getItem(KEY));
    return valid(kept) ? kept : WORK_KEEP_DAYS;
  } catch {
    return WORK_KEEP_DAYS;
  }
}

export function writeWorkKeepDays(days: number): void {
  if (!valid(days)) return;
  try {
    globalThis.localStorage?.setItem(KEY, String(days));
  } catch {
    // Kept for this page only: the column reads it again below.
  }
  (globalThis as { dispatchEvent?: (event: Event) => boolean }).dispatchEvent?.(new Event(EVENT));
}

/** The days, read again when this window changes them (here, or by a proposal it applied). */
export function useWorkKeepDays(): number {
  const [days, setDays] = useState(readWorkKeepDays);
  useEffect(() => {
    const again = () => setDays(readWorkKeepDays());
    addEventListener(EVENT, again);
    addEventListener("storage", again);
    return () => {
      removeEventListener(EVENT, again);
      removeEventListener("storage", again);
    };
  }, []);
  return days;
}
