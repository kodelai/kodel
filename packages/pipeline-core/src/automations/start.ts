/**
 * A start of an automation (`firing` in the design): what was to run, whom it ran as, how it ended and what it cost.
 * One folder a start, `<state base>/automations/<automation>/starts/<start>/`:
 *
 * - `start.json`: the record below, written by the node alone;
 * - `end.json`: who ended it first, the agent (`automation_finish`) or kodel. Made exclusively, so there is one;
 * - `artifacts.jsonl`, `created.jsonl` and `artifacts/`: what the session's own server wrote while the agent worked.
 *
 * The id of a planned start is made of its trigger and its time, so the same time never starts twice.
 */
import { z } from "zod/v3";
import { decodeLenient } from "../analysis/settings";
import { AUTOMATION_ID, automationRunSchema, TRIGGER_ID } from "./automation";

export const START_VERSION = 1;
/** `s-` a planned start (its time and trigger), `m-` one a person asked for. */
export const START_ID = /^(?:s-[0-9a-z]{8,10}-[0-9a-z]{4}|m-[0-9a-z]{8,10}-[0-9a-z]{4})$/;

export const plannedStartId = (trigger: string, planned: number): string =>
  `s-${planned.toString(36).padStart(9, "0")}-${trigger.slice(2)}`;
export const manualStartId = (at: number, random: string): string =>
  `m-${at.toString(36).padStart(9, "0")}-${random}`;

export const OUTCOMES = ["done", "nothing", "failed", "no_result", "skipped", "stopped"] as const;
export type StartOutcome = (typeof OUTCOMES)[number];

export const SUMMARY_MAX = 300;
export const LINKS_MAX = 20;

const moment = z.number().int().nonnegative();
const link = z
  .object({
    title: z.string().min(1).max(200),
    url: z
      .string()
      .max(2000)
      .regex(/^https?:\/\/[^\s"'<>]+$/, "a link is http or https"),
  })
  .strict();

export const costSchema = z
  .object({
    usd: z.number().nonnegative(),
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    /** Some turns said tokens and kodel has no price for the model: `usd` is not the whole cost. */
    unpriced: z.literal(true).optional(),
  })
  .strict();
export type StartCost = z.infer<typeof costSchema>;

export const automationStartSchema = z
  .object({
    v: z.number().int().positive(),
    id: z.string().regex(START_ID),
    automation: z.string().regex(AUTOMATION_ID),
    by: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("trigger"),
          trigger: z.string().regex(TRIGGER_ID),
          /** The trigger's kind at that time: the trigger may be gone since. */
          name: z.string().max(64),
          planned: moment,
          /** Made up after the node was off. */
          late: z.literal(true).optional(),
        })
        .strict(),
      z.object({ kind: z.literal("person") }).strict(),
    ]),
    asked_at: moment,
    /**
     * `queued`: waits for the last start or for a free place. `starting`: the intention, written before the session is
     * made: a node that finds one with no session never starts it again. `running`: a session works. `closed`: over.
     */
    state: z.enum(["queued", "starting", "running", "closed"]),
    waits_for: z.enum(["last", "place"]).optional(),
    /** Since when it waits for a place. */
    waits_since: moment.optional(),
    /** Later planned starts that joined it while it waited. */
    joined: z.number().int().nonnegative().optional(),
    /** What it runs, as the automation said at that time. */
    run: automationRunSchema,
    /** The first message, redacted. */
    message: z.string().max(40_000),
    /** The hash of the skill's files, to compare results before and after a change of it. */
    skill_hash: z.string().max(100).optional(),
    time_minutes: z.number().int().positive(),
    budget: z.number().positive().optional(),
    /** The session: its first record, its name and, for a worker, its branch. */
    session: z
      .object({
        id: z.string().max(64),
        name: z.string().max(200),
        engine: z.string().max(64),
        model: z.string().max(200).optional(),
        branch: z.string().max(300).optional(),
      })
      .strict()
      .optional(),
    started_at: moment.optional(),
    reminded_at: moment.optional(),
    cost: costSchema.optional(),
    /** How long the agent's turns took, in milliseconds. */
    work_ms: z.number().int().nonnegative().optional(),
    /** Ended, and the turn that ended it still runs: its cost is not known yet. */
    settling: z.literal(true).optional(),
    outcome: z.enum(OUTCOMES).optional(),
    closed_at: moment.optional(),
    /** The agent's line, redacted: its words, not checked. */
    summary: z.string().max(SUMMARY_MAX).optional(),
    /** kodel's words: why it failed, was skipped or stopped. */
    reason: z.string().max(1000).optional(),
    /** The agent ended with a question for the person. */
    question: z.literal(true).optional(),
    main: z.string().max(100).optional(),
    links: z.array(link).max(LINKS_MAX).optional(),
    /** It could not begin (no sign-in, no skill): not a failure of the work. */
    cannot_start: z.literal(true).optional(),
    /** A failure that counts for the pause. */
    counted: z.literal(true).optional(),
    changes: z
      .object({
        files: z.number().int().nonnegative(),
        added: z.number().int().nonnegative(),
        removed: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    /** When a person first opened its result or its session. */
    seen_at: moment.optional(),
  })
  .strict();
export type AutomationStart = z.infer<typeof automationStartSchema>;

/** `end.json`: the one end of a start. */
export const startEndSchema = z
  .object({
    v: z.number().int().positive(),
    at: moment,
    by: z.enum(["agent", "kodel"]),
    outcome: z.enum(OUTCOMES),
    summary: z.string().max(SUMMARY_MAX).optional(),
    reason: z.string().max(1000).optional(),
    question: z.literal(true).optional(),
    main: z.string().max(100).optional(),
    links: z.array(link).max(LINKS_MAX).optional(),
    counted: z.literal(true).optional(),
  })
  .strict();
export type StartEnd = z.infer<typeof startEndSchema>;

/** `state.json` of an automation: up to when each trigger's times are accounted for. Earlier ones never start. */
export const automationCursorSchema = z
  .object({ v: z.number().int().positive(), until: z.record(moment) })
  .strict();
export type AutomationCursor = z.infer<typeof automationCursorSchema>;

/** One thing kodel saw the session create through kodel's own tools (`created.jsonl`). */
export const createdSchema = z
  .object({
    v: z.number().int().positive(),
    at: moment,
    kind: z.enum(["task", "run", "pipeline", "skill", "plugin", "settings"]),
    /** The task's key, the run's id or the proposal's. */
    id: z.string().min(1).max(200),
    project: z.string().max(128).optional(),
    title: z.string().max(300).optional(),
  })
  .strict();
export type AutomationCreated = z.infer<typeof createdSchema>;

type Decode<T> =
  | { ok: true; value: T }
  | { ok: false; code: "CANNOT_READ" | "NEWER_FORMAT"; why: string };

const codec = <T>(schema: z.ZodType<T>) => ({
  decode: (raw: unknown): Decode<T> =>
    decodeLenient(raw, schema, START_VERSION, (value) => ({ ok: true as const, value })),
  encode: (value: T): string => JSON.stringify(schema.parse(value)),
});

export const startCodec = codec<AutomationStart>(automationStartSchema);
export const startEndCodec = codec<StartEnd>(startEndSchema);
export const cursorCodec = codec<AutomationCursor>(automationCursorSchema);
export const createdCodec = codec<AutomationCreated>(createdSchema);

/** Whether it still holds the automation: later starts wait for it or fail. */
export const startIsOpen = (start: AutomationStart): boolean =>
  start.state !== "closed" || start.settling === true;

/** Failures in a row that lead to the pause, newest first: starts by hand and skips neither count nor reset. */
export function failuresInARow(starts: readonly AutomationStart[], since: number): number {
  const closed = starts
    .filter((s) => s.state === "closed" && s.closed_at !== undefined && s.closed_at >= since)
    .sort((a, b) => (b.closed_at ?? 0) - (a.closed_at ?? 0) || (a.id < b.id ? 1 : -1));
  let count = 0;
  for (const start of closed) {
    if (start.outcome === "done" || start.outcome === "nothing") break;
    if (start.counted === true) count++;
  }
  return count;
}

/** A result the person has not opened: a finished work or a question, never "nothing found". */
export const isNewResult = (start: AutomationStart): boolean =>
  start.state === "closed" &&
  start.seen_at === undefined &&
  (start.outcome === "done" || start.question === true);
