/**
 * What starts an automation: a list of triggers, each of a `kind` with settings of its own. A kind is an adapter
 * registered here by its name, so the runner knows nothing of schedules: an event of kodel or of a plugin becomes a
 * new kind. This build has one kind, `schedule`.
 */
import {
  lastOf,
  nextOf,
  type ScheduleSettings,
  scheduleSettingsSchema,
  scheduleWords,
} from "./schedule";

export interface TriggerKind<S = unknown> {
  kind: string;
  /** The settings checked, or why they are refused. */
  parse(settings: unknown): { ok: true; settings: S } | { ok: false; why: string };
  words(settings: S): string;
  /** The zone the person reads its times in, when it has one: the day of a budget is a day of that zone. */
  timeZone?(settings: S): string | undefined;
  /** For a kind the clock starts: the first moment after `ms`, and the last one at or before it. */
  clock?: {
    next(settings: S, ms: number): number | undefined;
    last(settings: S, ms: number): number | undefined;
  };
}

const schedule: TriggerKind<ScheduleSettings> = {
  kind: "schedule",
  parse(settings) {
    const read = scheduleSettingsSchema.safeParse(settings);
    if (read.success) return { ok: true, settings: read.data };
    const issue = read.error.issues[0];
    const where = issue?.path.join(".") ?? "";
    return { ok: false, why: `${where === "" ? "" : `${where}: `}${issue?.message ?? "invalid"}` };
  },
  words: scheduleWords,
  timeZone: (settings) => settings.time_zone,
  clock: { next: nextOf, last: lastOf },
};

const KINDS = new Map<string, TriggerKind<never>>([
  [schedule.kind, schedule as unknown as TriggerKind<never>],
]);

/** The kind with its settings read, or why the trigger cannot be used by this build. */
export function readTrigger(trigger: { trigger: string; settings: unknown }):
  | {
      ok: true;
      words: string;
      timeZone?: string;
      next?(ms: number): number | undefined;
      last?(ms: number): number | undefined;
    }
  | { ok: false; why: string } {
  const kind = KINDS.get(trigger.trigger);
  if (kind === undefined) {
    return { ok: false, why: `this kodel has no trigger "${trigger.trigger}"` };
  }
  const read = kind.parse(trigger.settings);
  if (!read.ok) return { ok: false, why: `${trigger.trigger}: ${read.why}` };
  const { settings } = read;
  const zone = kind.timeZone?.(settings);
  const clock = kind.clock;
  return {
    ok: true,
    words: kind.words(settings),
    ...(zone === undefined ? {} : { timeZone: zone }),
    ...(clock === undefined
      ? {}
      : { next: (ms) => clock.next(settings, ms), last: (ms) => clock.last(settings, ms) }),
  };
}
