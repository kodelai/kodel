/**
 * An automation: when (`on`), what and by whom (`run`) and within which bounds (`limits`). The node keeps it in
 * `<state base>/automations/<id>/automation.json`, outside what an agent's sandbox opens: its text is an instruction
 * to an agent nobody watches, and only a person's action writes it.
 *
 * Machine-local state with one codec: `decode` ignores unknown fields of a known `v` and refuses a newer `v`;
 * `encode` writes a valid automation or refuses.
 */
import { z } from "zod/v3";
import { decodeLenient } from "../analysis/settings";
import { effortProblem } from "../engine-efforts";
import { EFFORTS } from "../sessions/events";
import { readTrigger } from "./triggers";

export const AUTOMATION_VERSION = 1;
export const AUTOMATION_ID = /^a-[0-9a-z]{8}$/;
export const TRIGGER_ID = /^t-[0-9a-z]{4}$/;
export const AUTOMATION_NAME_MAX = 120;
export const AUTOMATION_PROMPT_MAX = 16_000;
export const AUTOMATION_ARGUMENTS_MAX = 4_000;
export const AUTOMATION_TRIGGERS_MAX = 20;
export const AUTOMATION_TIME_DEFAULT = 60;
export const AUTOMATION_PAUSE_DEFAULT = 3;
/** Starts by its triggers in one hour, whatever they ask for. */
export const AUTOMATION_STARTS_AN_HOUR = 10;

export const AUTOMATION_ENGINES = ["claude", "codex", "opencode"] as const;
export type AutomationEngine = (typeof AUTOMATION_ENGINES)[number];

const money = z.number().positive().max(10_000);
/** The words a person wrote on one line: no control characters. */
const line = (max: number) =>
  z
    .string()
    .max(max)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters refused
    .regex(/^[^\u0000-\u001f\u007f-\u009f]*$/, "one line of text");

export const automationTriggerSchema = z
  .object({
    id: z.string().regex(TRIGGER_ID),
    trigger: z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/),
    settings: z.record(z.unknown()),
  })
  .strict();
export type AutomationTrigger = z.infer<typeof automationTriggerSchema>;

export const automationRunSchema = z
  .object({
    as: z.enum(["worker", "manager"]),
    /** The project it works in; none: a manager that looks after every project of the node. */
    project: z
      .object({ id: z.string().min(1).max(128), uuid: z.string().max(64).optional() })
      .strict()
      .optional(),
    /** The name the session calls the skill by (`/kodel-analyze`), without the slash. Exactly one of it and `prompt`. */
    skill: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,63}$/, "a skill's name")
      .optional(),
    arguments: line(AUTOMATION_ARGUMENTS_MAX).optional(),
    prompt: z.string().min(1).max(AUTOMATION_PROMPT_MAX).optional(),
    /** Absent: the default engine; its default model; that model's usual effort. */
    engine: z.enum(AUTOMATION_ENGINES).optional(),
    model: z
      .string()
      .max(200)
      .regex(/^[A-Za-z0-9][\w.:/@[\]-]*$/, "a model's name: letters, digits and . _ - : / @ [ ]")
      .optional(),
    effort: z.enum(EFFORTS).optional(),
  })
  .strict();
export type AutomationRun = z.infer<typeof automationRunSchema>;

export const automationLimitsSchema = z
  .object({
    /** Dollars after which no next turn begins; both budgets are needed to turn it on. */
    budget_start: money.optional(),
    /** Dollars of one day (of the trigger's time zone) after which no next start begins. */
    budget_day: money.optional(),
    /** The last start still goes: `wait` for it (one waits, later ones join it) or `fail` at once. */
    overlap: z.enum(["wait", "fail"]),
    time_minutes: z
      .number()
      .int()
      .min(1)
      .max(24 * 60),
    /** A planned start the node was off for: made up once when it is back, or skipped. */
    missed: z.enum(["start", "skip"]),
    /** How many failures in a row pause it. */
    pause_after: z.number().int().min(1).max(100),
  })
  .strict();
export type AutomationLimits = z.infer<typeof automationLimitsSchema>;

export const DEFAULT_AUTOMATION_LIMITS: AutomationLimits = {
  overlap: "wait",
  time_minutes: AUTOMATION_TIME_DEFAULT,
  missed: "start",
  pause_after: AUTOMATION_PAUSE_DEFAULT,
};

/** What a person writes of an automation: the form, and the body of the API's create and change. */
export const automationSpecSchema = z
  .object({
    name: line(AUTOMATION_NAME_MAX).refine((name) => name.trim() !== "", {
      message: "give it a name",
    }),
    on: z.array(automationTriggerSchema).max(AUTOMATION_TRIGGERS_MAX),
    run: automationRunSchema,
    limits: automationLimitsSchema,
  })
  .strict();
export type AutomationSpec = z.infer<typeof automationSpecSchema>;

export const automationSchema = automationSpecSchema
  .extend({
    v: z.number().int().positive(),
    id: z.string().regex(AUTOMATION_ID),
    /** Grows with every change of the spec: a change made from an older one is refused. */
    rev: z.number().int().positive(),
    enabled: z.boolean(),
    /** When it was last turned on: failures before it do not count for the pause. */
    enabled_at: z.number().int().nonnegative().optional(),
    /** kodel turned it off after failures in a row; gone once a person turns it on. */
    paused: z
      .object({
        at: z.number().int().nonnegative(),
        failures: z.number().int().positive(),
        /** The last start that failed. */
        start: z.string().max(64),
      })
      .strict()
      .optional(),
    created_at: z.number().int().nonnegative(),
    changed_at: z.number().int().nonnegative(),
    changed_by: z.string().max(200),
    /** Deleted: it is in no list and never starts; its history stays. */
    deleted_at: z.number().int().nonnegative().optional(),
  })
  .strict();
export type Automation = z.infer<typeof automationSchema>;

/** Why this spec cannot be kept, in words for the person; nothing when it can. */
export function automationProblem(spec: AutomationSpec): string | undefined {
  const { run } = spec;
  if ((run.skill === undefined) === (run.prompt === undefined)) {
    return "choose one of a skill and a prompt";
  }
  if (run.prompt !== undefined && run.prompt.trim() === "") return "write the prompt";
  if (run.arguments !== undefined && run.skill === undefined) return "only a skill takes arguments";
  if (run.as === "worker" && run.project === undefined) return "a worker works in one project";
  if (run.engine === undefined && (run.model !== undefined || run.effort !== undefined)) {
    return "a model or an effort needs its engine named";
  }
  if (run.engine !== undefined && run.effort !== undefined) {
    const problem = effortProblem(run.engine, run.effort);
    if (problem !== undefined) return problem;
  }
  if (run.engine === "opencode") {
    if (run.model !== undefined && !run.model.includes("/")) {
      return "opencode names a model as provider/model";
    }
    if (run.effort !== undefined && run.model === undefined) {
      return "opencode takes an effort only with a model";
    }
  }
  if (new Set(spec.on.map((t) => t.id)).size !== spec.on.length) return "two triggers have one id";
  for (const trigger of spec.on) {
    const read = readTrigger(trigger);
    if (!read.ok) return read.why;
  }
  return undefined;
}

/** What is missing to turn it on; nothing when it can be. */
export function automationOnProblem(spec: AutomationSpec): string | undefined {
  if (spec.on.length === 0) return "say when it starts";
  if (spec.limits.budget_start === undefined || spec.limits.budget_day === undefined) {
    return "set both budgets";
  }
  return automationProblem(spec);
}

export type AutomationDecode =
  | { ok: true; automation: Automation }
  | { ok: false; code: "CANNOT_READ" | "NEWER_FORMAT"; why: string };

export const decodeAutomation = (raw: unknown): AutomationDecode =>
  decodeLenient(raw, automationSchema, AUTOMATION_VERSION, (automation) => ({
    ok: true,
    automation,
  }));

export function encodeAutomation(automation: Automation): string {
  const parsed = automationSchema.parse(automation);
  const problem = automationProblem({
    name: parsed.name,
    on: parsed.on,
    run: parsed.run,
    limits: parsed.limits,
  });
  if (problem !== undefined) throw new Error(problem);
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

/** The person's words of a spec, without what the node keeps beside it. */
export const specOf = (automation: Automation): AutomationSpec => ({
  name: automation.name,
  on: automation.on,
  run: automation.run,
  limits: automation.limits,
});

/** The first message of a session it starts. */
export function firstMessage(run: AutomationRun, args?: string): string {
  if (run.skill === undefined) return run.prompt ?? "";
  const words = (args ?? run.arguments ?? "").trim();
  return words === "" ? `/${run.skill}` : `/${run.skill} ${words}`;
}

/** The time zone its days are counted in: its first trigger's, else the node's. */
export function automationZone(automation: Pick<AutomationSpec, "on">, nodeZone: string): string {
  for (const trigger of automation.on) {
    const read = readTrigger(trigger);
    if (read.ok && read.timeZone !== undefined) return read.timeZone;
  }
  return nodeZone;
}

/** The first moment after `ms` any of its triggers plans. */
export function nextStart(on: readonly AutomationTrigger[], ms: number): number | undefined {
  let first: number | undefined;
  for (const trigger of on) {
    const read = readTrigger(trigger);
    const at = read.ok ? read.next?.(ms) : undefined;
    if (at !== undefined && (first === undefined || at < first)) first = at;
  }
  return first;
}
