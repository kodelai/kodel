/**
 * When a schedule starts work: `hourly`, `daily`, `weekly` or `once`, in a time zone the person named. Pure: the
 * caller gives the moment, the zone's rules are the runtime's own (`Intl`).
 *
 * The changes of the clock: a local time that does not exist (spring) moves to the first moment that does, one that
 * comes twice (autumn) counts once, the first time. An hour is a real hour, so `hourly` never skips or repeats one.
 */
import { z } from "zod/v3";

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Whether the runtime knows this time zone. */
export function timeZoneKnown(zone: string): boolean {
  try {
    formatOf(zone);
    return true;
  } catch {
    return false;
  }
}

const timeZone = z
  .string()
  .min(1)
  .max(64)
  .refine(timeZoneKnown, { message: "not a time zone this node knows (Europe/Madrid, UTC)" });
const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "a time is HH:MM, 00:00 to 23:59");
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "a date is YYYY-MM-DD")
  .refine(
    (text) => {
      const [y, m, d] = parts(text);
      const at = new Date(Date.UTC(y, m - 1, d));
      return at.getUTCFullYear() === y && at.getUTCMonth() === m - 1 && at.getUTCDate() === d;
    },
    { message: "there is no such date" },
  );

export const scheduleSettingsSchema = z.discriminatedUnion("repeat", [
  z.object({ repeat: z.literal("hourly"), time_zone: timeZone }).strict(),
  z.object({ repeat: z.literal("daily"), time, time_zone: timeZone }).strict(),
  z
    .object({
      repeat: z.literal("weekly"),
      days: z
        .array(z.enum(WEEKDAYS))
        .min(1, "choose a day")
        .max(7)
        .refine((days) => new Set(days).size === days.length, { message: "a day is named twice" }),
      time,
      time_zone: timeZone,
    })
    .strict(),
  z.object({ repeat: z.literal("once"), date, time, time_zone: timeZone }).strict(),
]);
export type ScheduleSettings = z.infer<typeof scheduleSettingsSchema>;

function parts(text: string): [number, number, number] {
  const [y, m, d] = text.split("-").map(Number);
  return [y ?? 0, m ?? 0, d ?? 0];
}

const formats = new Map<string, Intl.DateTimeFormat>();
function formatOf(zone: string): Intl.DateTimeFormat {
  const known = formats.get(zone);
  if (known !== undefined) return known;
  const made = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    calendar: "gregory",
    numberingSystem: "latn",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  formats.set(zone, made);
  return made;
}

/** The local clock at `ms`, as if it were UTC: the difference to `ms` is the zone's offset. */
function localAsUtc(ms: number, zone: string): number {
  const got: Record<string, number> = {};
  for (const part of formatOf(zone).formatToParts(new Date(ms))) {
    if (part.type !== "literal") got[part.type] = Number(part.value);
  }
  return Date.UTC(
    got.year ?? 1970,
    (got.month ?? 1) - 1,
    got.day ?? 1,
    got.hour ?? 0,
    got.minute ?? 0,
    got.second ?? 0,
  );
}

const offsetAt = (ms: number, zone: string): number =>
  localAsUtc(ms, zone) - Math.floor(ms / 1000) * 1000;

/** The moment a local time names (`local` as UTC milliseconds): the first of two, or the first valid one after a gap. */
export function momentOf(local: number, zone: string): number {
  const before = offsetAt(local - DAY_MS, zone);
  const after = offsetAt(local + DAY_MS, zone);
  const valid = [local - before, local - after].filter((at) => localAsUtc(at, zone) === local);
  if (valid.length > 0) return Math.min(...valid);
  // The clock jumps over it: the moment of the jump, which is the first the clock shows after it.
  let low = local - DAY_MS;
  let high = local + DAY_MS;
  while (high - low > 1000) {
    const middle = Math.floor((low + high) / 2000) * 1000;
    if (middle <= low) break;
    if (offsetAt(middle, zone) === before) low = middle;
    else high = middle;
  }
  return high;
}

/** The local calendar day at `ms`, as `YYYY-MM-DD`. */
export function localDay(ms: number, zone: string): string {
  return new Date(localAsUtc(ms, zone)).toISOString().slice(0, 10);
}

/** The first moment of the local day after the one `ms` is in. */
export function nextLocalDay(ms: number, zone: string): number {
  const [y, m, d] = parts(localDay(ms, zone));
  return momentOf(Date.UTC(y, m - 1, d + 1), zone);
}

const floorHour = (ms: number, zone: string): number => {
  const local = localAsUtc(ms, zone);
  return Math.floor(ms / 1000) * 1000 - (local % HOUR_MS);
};

/** The moments of a schedule with a time of the day, on the days around `ms`, in order. */
function around(
  settings: Exclude<ScheduleSettings, { repeat: "hourly" }>,
  ms: number,
  from: number,
  to: number,
): number[] {
  const zone = settings.time_zone;
  const [hour, minute] = settings.time.split(":").map(Number);
  if (settings.repeat === "once") {
    const [y, m, d] = parts(settings.date);
    return [momentOf(Date.UTC(y, m - 1, d, hour, minute), zone)];
  }
  const [y, m, d] = parts(localDay(ms, zone));
  const out: number[] = [];
  for (let shift = from; shift <= to; shift++) {
    const day = new Date(Date.UTC(y, m - 1, d + shift, hour, minute));
    if (settings.repeat === "weekly") {
      const name = WEEKDAYS[(day.getUTCDay() + 6) % 7] as Weekday;
      if (!settings.days.includes(name)) continue;
    }
    out.push(momentOf(day.getTime(), zone));
  }
  return out;
}

/** The first moment of the schedule after `ms`; nothing when it has none left. */
export function nextOf(settings: ScheduleSettings, ms: number): number | undefined {
  if (settings.repeat === "hourly") {
    const next = floorHour(ms, settings.time_zone) + HOUR_MS;
    // A zone that moved by half an hour in between: the top of the hour as the clock shows it now.
    const top = floorHour(next, settings.time_zone);
    return top > ms ? top : next;
  }
  return around(settings, ms, -1, 8).find((at) => at > ms);
}

/** The last moment of the schedule at or before `ms`; nothing when it had none. */
export function lastOf(settings: ScheduleSettings, ms: number): number | undefined {
  if (settings.repeat === "hourly") return floorHour(ms, settings.time_zone);
  return around(settings, ms, -8, 1)
    .filter((at) => at <= ms)
    .at(-1);
}

const DAY_WORDS: Record<Weekday, string> = {
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
  sun: "Sun",
};
export const weekdayWord = (day: Weekday): string => DAY_WORDS[day];

/** The schedule in words, without its zone: `Every Mon, Wed at 09:00`. */
export function scheduleWords(settings: ScheduleSettings): string {
  switch (settings.repeat) {
    case "hourly":
      return "Every hour";
    case "daily":
      return `Every day at ${settings.time}`;
    case "weekly": {
      const days = WEEKDAYS.filter((day) => settings.days.includes(day));
      return days.length === 7
        ? `Every day at ${settings.time}`
        : `Every ${days.map(weekdayWord).join(", ")} at ${settings.time}`;
    }
    case "once": {
      const [y, m, d] = parts(settings.date);
      const day = new Intl.DateTimeFormat("en-GB", {
        timeZone: "UTC",
        day: "numeric",
        month: "short",
        year: "numeric",
      }).format(new Date(Date.UTC(y, m - 1, d)));
      return `Once, ${day} at ${settings.time}`;
    }
  }
}
