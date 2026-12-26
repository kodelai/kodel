/**
 * The Queue of a project (TASK-NBWQ): the tasks given to the factory, which the node starts from the top, and what the
 * node keeps beside them (pins, holds, the runs it watches, the Dispatcher's last answer).
 *
 * The node keeps it in `<state base>/queue/<project>/queue.json`, outside the history base an agent's sandbox opens and
 * outside the trust folder whose top files rebuild a project when they change. Machine-local state with one codec:
 * `decode` ignores unknown optional fields of a known `v` and refuses a newer `v` with "upgrade kodel"; `encode`
 * writes every field or refuses.
 */
import { z } from "zod/v3";

export const QUEUE_RECORD_VERSION = 1;

export const QUEUE_LIMITS = {
  entries: 1_000,
  pins: 50,
  holds: 5_000,
  released: 5_000,
  watch: 1_000,
  past: 200,
  dismissed: 1_000,
  pairs: 50,
} as const;

/** Who put a task in the Queue. */
export const QUEUE_BY = ["person", "manager", "autostart", "dispatcher"] as const;
export type QueueBy = (typeof QUEUE_BY)[number];

/**
 * Why a task is held: put by a person or a manager, or by the node after a run that left the task open. `pr_closed`:
 * the pull request of its last run was closed without a merge and the task is open again (F25 of the GitHub e2e): the
 * work was turned down, so Autostart does not do it again until a person starts it or lets go of the hold.
 */
export const HOLD_WHY = [
  "person",
  "manager",
  "run_failed",
  "run_cancelled",
  "run_ended_open",
  "pr_closed",
] as const;
export type HoldWhy = (typeof HOLD_WHY)[number];

const key = z.string().min(1).max(300);
const at = z.number().int().nonnegative();
const who = z.string().min(1).max(200);
const pair = z.tuple([key, key]);

const entrySchema = z
  .object({
    key,
    by: z.enum(QUEUE_BY),
    who: who.optional(),
    at,
    /** The place given when it was put in: new entries go after the ones there; only Reconsider rewrites them. */
    place: z.number(),
  })
  .passthrough();

/**
 * A hold's reason this kodel does not know (written by a newer one, that added a kind) is read as a hold after a run:
 * the task stays held, and the rest of the Queue is read, instead of refusing the whole record and stopping the
 * project's Queue and Autostart.
 */
const holdWhy = z.preprocess(
  (value) =>
    typeof value === "string" &&
    value.length > 0 &&
    !(HOLD_WHY as readonly string[]).includes(value)
      ? "run_ended_open"
      : value,
  z.enum(HOLD_WHY),
);

const holdSchema = z
  .object({
    key,
    why: holdWhy,
    run: z.string().min(1).max(100).optional(),
    who: who.optional(),
    at,
  })
  .passthrough();

const answerSchema = z
  .object({
    at,
    engine: z.string().min(1).max(50),
    model: z.string().min(1).max(200).optional(),
    effort: z.string().min(1).max(20).optional(),
    prompt_hash: z.string().min(1).max(100),
    order: z.array(key).max(QUEUE_LIMITS.entries),
    apart: z.array(pair).max(QUEUE_LIMITS.pairs),
    after: z.array(pair).max(QUEUE_LIMITS.pairs),
  })
  .passthrough();

const stateSchema = z
  .object({
    input_hash: z.string().max(100).optional(),
    last_error: z.string().max(2_000).optional(),
    failures: z.number().int().nonnegative(),
    stopped: z.boolean(),
    next_try: at.optional(),
  })
  .passthrough();

export const queueRecordSchema = z
  .object({
    v: z.number().int().positive(),
    entries: z.array(entrySchema).max(QUEUE_LIMITS.entries),
    pins: z.array(key).max(QUEUE_LIMITS.pins),
    hold: z.array(holdSchema).max(QUEUE_LIMITS.holds),
    released: z.array(key).max(QUEUE_LIMITS.released),
    /** "Hold new tasks": every task of the Backlog is held but those in `released`. */
    hold_new: z.boolean(),
    /** The runs the node waits for: when one ends with its task open, the task is held once. */
    watch: z
      .array(z.object({ key, run: z.string().min(1).max(100) }).passthrough())
      .max(QUEUE_LIMITS.watch),
    /** Pinned tasks started past their links, for the run's card. */
    past: z
      .array(
        z
          .object({ run: z.string().min(1).max(100), key, before: z.array(key).max(20) })
          .passthrough(),
      )
      .max(QUEUE_LIMITS.past),
    answer: answerSchema.optional(),
    /** `after` pairs a person took away: the Dispatcher's next answers do not set them again. */
    dismissed: z.array(pair).max(QUEUE_LIMITS.dismissed),
    state: stateSchema.optional(),
    /** When a person said to start past an engine's limit: a limit an agent met at or before it holds no start. */
    limits_passed_at: at.optional(),
  })
  .passthrough();

export type QueueRecord = z.infer<typeof queueRecordSchema>;
export type QueueEntry = QueueRecord["entries"][number];
export type QueueHold = QueueRecord["hold"][number];
export type DispatchAnswer = NonNullable<QueueRecord["answer"]>;

export type QueueRecordDecode =
  | { ok: true; record: QueueRecord }
  | { ok: false; code: "CANNOT_READ" | "NEWER_FORMAT"; why: string };

export function emptyQueueRecord(): QueueRecord {
  return {
    v: QUEUE_RECORD_VERSION,
    entries: [],
    pins: [],
    hold: [],
    released: [],
    hold_new: false,
    watch: [],
    past: [],
    dismissed: [],
  };
}

/** Reads a stored record; a field it does not know is dropped. */
export function decodeQueueRecord(raw: unknown): QueueRecordDecode {
  const v = (raw as { v?: unknown } | null)?.v;
  if (typeof v === "number" && v > QUEUE_RECORD_VERSION) {
    return {
      ok: false,
      code: "NEWER_FORMAT",
      why: `the queue was written by a newer kodel (v ${v}); upgrade kodel`,
    };
  }
  const parsed = queueRecordSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      code: "CANNOT_READ",
      why: `the queue cannot be read: ${issue?.path.join(".") || "record"}: ${issue?.message ?? "invalid"}`,
    };
  }
  return { ok: true, record: pick(parsed.data) };
}

/** Writes every field or refuses. */
export function encodeQueueRecord(record: QueueRecord): string {
  const parsed = queueRecordSchema.safeParse(record);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`the queue cannot be written: ${issue?.path.join(".")}: ${issue?.message}`);
  }
  return `${JSON.stringify(pick(parsed.data), null, 2)}\n`;
}

/** The known fields only, in a fixed order. */
function pick(r: QueueRecord): QueueRecord {
  return {
    v: r.v,
    entries: r.entries.map((e) => ({
      key: e.key,
      by: e.by,
      ...(e.who === undefined ? {} : { who: e.who }),
      at: e.at,
      place: e.place,
    })),
    pins: [...r.pins],
    hold: r.hold.map((h) => ({
      key: h.key,
      why: h.why,
      ...(h.run === undefined ? {} : { run: h.run }),
      ...(h.who === undefined ? {} : { who: h.who }),
      at: h.at,
    })),
    released: [...r.released],
    hold_new: r.hold_new,
    watch: r.watch.map((w) => ({ key: w.key, run: w.run })),
    past: r.past.map((p) => ({ run: p.run, key: p.key, before: [...p.before] })),
    ...(r.answer === undefined
      ? {}
      : {
          answer: {
            at: r.answer.at,
            engine: r.answer.engine,
            ...(r.answer.model === undefined ? {} : { model: r.answer.model }),
            ...(r.answer.effort === undefined ? {} : { effort: r.answer.effort }),
            prompt_hash: r.answer.prompt_hash,
            order: [...r.answer.order],
            apart: r.answer.apart.map(([a, b]) => [a, b] as [string, string]),
            after: r.answer.after.map(([a, b]) => [a, b] as [string, string]),
          },
        }),
    dismissed: r.dismissed.map(([a, b]) => [a, b] as [string, string]),
    ...(r.state === undefined
      ? {}
      : {
          state: {
            ...(r.state.input_hash === undefined ? {} : { input_hash: r.state.input_hash }),
            ...(r.state.last_error === undefined ? {} : { last_error: r.state.last_error }),
            failures: r.state.failures,
            stopped: r.state.stopped,
            ...(r.state.next_try === undefined ? {} : { next_try: r.state.next_try }),
          },
        }),
    ...(r.limits_passed_at === undefined ? {} : { limits_passed_at: r.limits_passed_at }),
  };
}
