/**
 * What a manager proposed about an automation and the person decides (`docs/automations.md`, "Proposals"): a new one,
 * a change of some of its fields, a delete, on or off. The node applies it, only when a person accepted it.
 *
 * A change holds the changing fields alone: the rest is taken by the node from the automation itself, so an agent that
 * read a redacted prompt cannot write it back. What the person accepts must be what they saw, so a text that
 * redaction would change, or that holds characters nobody sees, is refused when it is proposed.
 */
import { z } from "zod/v3";
import { redactDeep, redactText } from "../redact";
import { assertNoSecrets } from "../secret-fields";
import { EFFORTS } from "../sessions/events";
import {
  AUTOMATION_ARGUMENTS_MAX,
  AUTOMATION_ENGINES,
  AUTOMATION_NAME_MAX,
  AUTOMATION_PROMPT_MAX,
  type AutomationRun,
  type AutomationSpec,
  type AutomationTrigger,
  automationSpecSchema,
  automationZone,
  DEFAULT_AUTOMATION_LIMITS,
  nextStart,
} from "./automation";
import { AUTOMATION_ID, AUTOMATION_PROPOSAL_ID, AUTOMATION_PROPOSAL_KINDS } from "./ids";
import { type ScheduleSettings, scheduleSettingsSchema, scheduleWords, WEEKDAYS } from "./schedule";
import { readTrigger } from "./triggers";

export const AUTOMATION_PROPOSAL_VERSION = 1;
export const AUTOMATION_REASON_MAX = 2_000;
/** The trigger a proposed automation starts by: the node names it, never the agent. */
const NEW_TRIGGER = "t-main";

const scheduleInput = z
  .object({
    repeat: z.enum(["hourly", "daily", "weekly", "once"]),
    days: z.array(z.enum(WEEKDAYS)).min(1).max(7).optional(),
    time: z.string().max(5).optional(),
    date: z.string().max(10).optional(),
    time_zone: z.string().min(1).max(64).optional(),
  })
  .strict();

/** The fields of an automation as an agent names them; `null` empties an optional one. */
export const automationFieldsSchema = z
  .object({
    name: z.string().min(1).max(AUTOMATION_NAME_MAX),
    schedule: scheduleInput.describe(
      '{ repeat: "hourly" } · { repeat: "daily", time: "09:00" } · { repeat: "weekly", days: ["mon"], time } · { repeat: "once", date: "2026-12-31", time }. `time_zone` (Europe/Madrid) only when the person named one.',
    ),
    as: z
      .enum(["worker", "manager"])
      .describe("`worker` works in the files of one project; `manager` reads and looks after."),
    project: z
      .string()
      .min(1)
      .max(128)
      .nullable()
      .describe("The id of the project; `null` for a manager that looks after every project."),
    skill: z
      .string()
      .min(1)
      .max(65)
      .describe("The name a session calls the skill by, without the slash. It or `prompt`."),
    arguments: z.string().max(AUTOMATION_ARGUMENTS_MAX).nullable().describe("What the skill gets."),
    prompt: z.string().min(1).max(AUTOMATION_PROMPT_MAX),
    engine: z
      .enum(AUTOMATION_ENGINES)
      .nullable()
      .describe("Leave out for the node's default, with `model` and `effort`."),
    model: z.string().max(200).nullable(),
    effort: z.enum(EFFORTS).nullable(),
    budget_start: z.number().positive().max(10_000).nullable().describe("Dollars of one start."),
    budget_day: z.number().positive().max(10_000).nullable().describe("Dollars of one day."),
    overlap: z
      .enum(["wait", "fail"])
      .describe("The last start still goes: wait for it, or fail at once."),
    time_minutes: z
      .number()
      .int()
      .min(1)
      .max(24 * 60)
      .describe("How long one start may take."),
    missed: z
      .enum(["start", "skip"])
      .describe("The node was off at its time: start when it is back, or skip."),
    pause_after: z
      .number()
      .int()
      .min(1)
      .max(100)
      .describe("Pause after so many failures in a row."),
  })
  .partial()
  .strict();
export type AutomationFields = z.infer<typeof automationFieldsSchema>;
export type AutomationField = keyof AutomationFields;
export const AUTOMATION_FIELDS = Object.keys(automationFieldsSchema.shape) as AutomationField[];

const field = z.enum(AUTOMATION_FIELDS as [AutomationField, ...AutomationField[]]);

export const automationProposalSchema = z
  .object({
    v: z.literal(AUTOMATION_PROPOSAL_VERSION),
    id: z.string().regex(AUTOMATION_PROPOSAL_ID),
    kind: z.enum(AUTOMATION_PROPOSAL_KINDS),
    /** The automation it is about. A new one has its id from the start: accepted twice, it is made once. */
    automation: z.string().regex(AUTOMATION_ID),
    /** Its name when this was proposed. */
    name: z.string().min(1).max(AUTOMATION_NAME_MAX),
    /** The revision it was made from; a new automation has none. */
    rev: z.number().int().positive().optional(),
    /** The projects it concerns, the old and the new one of a move; `node`: also every project of the node. */
    projects: z.array(z.string().min(1).max(128)).max(2),
    node: z.literal(true).optional(),
    spec: automationSpecSchema.optional(),
    fields: automationFieldsSchema.optional(),
    /** Why, in the manager's words. */
    reason: z.string().max(AUTOMATION_REASON_MAX),
    by: z
      .object({
        role: z.literal("manager"),
        /** The manager conversation that proposed it. */
        session: z.string().min(1).max(200).optional(),
        /** The first session of its chain of resumes: a later proposal of it about the same automation replaces this. */
        conversation: z.string().min(1).max(200).optional(),
        /** The MCP access (token id) a client over HTTP proposed it with. */
        access: z.string().min(1).max(200).optional(),
      })
      .strict(),
    proposed_at: z.number().int().nonnegative(),
    decision: z
      .object({
        outcome: z.enum(["accepted", "discarded", "replaced", "outdated"]),
        at: z.number().int().nonnegative(),
        by: z.string().min(1).max(200),
        /** The fields the person accepted other than they were proposed. */
        edited: z.array(field),
        /** Whether a new automation was turned on with it. */
        enabled: z.boolean().optional(),
        replaced_by: z.string().regex(AUTOMATION_PROPOSAL_ID).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    const wrong =
      p.kind === "create"
        ? p.spec === undefined || p.rev !== undefined || p.fields !== undefined
        : p.rev === undefined ||
          p.spec !== undefined ||
          (p.kind === "change") !== (p.fields !== undefined);
    if (wrong) ctx.addIssue({ code: "custom", message: `not what a ${p.kind} holds` });
  });
export type AutomationProposal = z.infer<typeof automationProposalSchema>;

export type AutomationProposalDecode =
  | { ok: true; proposal: AutomationProposal }
  | { ok: false; code: "CANNOT_READ" | "NEWER_FORMAT"; why: string };

export function decodeAutomationProposal(raw: unknown): AutomationProposalDecode {
  const v = (raw as { v?: unknown } | null)?.v;
  if (typeof v === "number" && v > AUTOMATION_PROPOSAL_VERSION) {
    return { ok: false, code: "NEWER_FORMAT", why: `written by a newer kodel (version ${v})` };
  }
  const read = automationProposalSchema.safeParse(raw);
  if (read.success) return { ok: true, proposal: read.data };
  const issue = read.error.issues[0];
  return {
    ok: false,
    code: "CANNOT_READ",
    why: `${issue?.path.join(".") || "record"}: ${issue?.message ?? "invalid"}`,
  };
}

export function encodeAutomationProposal(proposal: AutomationProposal): string {
  const checked = automationProposalSchema.parse(proposal);
  assertNoSecrets(checked, "the automation proposal");
  return `${JSON.stringify(checked, null, 2)}\n`;
}

// ── the texts of an agent

/**
 * Characters a person does not see in a text they accept: those that turn its direction around, spaces of no width,
 * the tag characters and the controls. A joiner stays: emoji and some scripts are written with it.
 */
const UNSEEN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters refused
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u3164\ufeff\uffa0]|[\u{e0000}-\u{e0fff}]/u;
const NEW_LINE = /[\r\n\t\u2028\u2029]/;

/** Why a text an agent wrote is not kept for the person to accept; nothing when it can be. */
export function agentTextProblem(what: string, text: string, lines: boolean): string | undefined {
  if (UNSEEN.test(text)) return `${what} holds characters a person does not see: write it without`;
  if (!lines && NEW_LINE.test(text)) return `${what} is one line of text`;
  if (/\[REDACTED(?::[^\]]*)?\]/.test(text)) {
    return `${what} holds [REDACTED]: you read a text with a secret taken out. Leave this field out to keep it as it is`;
  }
  if (redactText(text) !== text) {
    return `${what} looks like it holds a secret: never put one in an automation`;
  }
  return undefined;
}

export function agentFieldsProblem(fields: AutomationFields): string | undefined {
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== "string") continue;
    const problem = agentTextProblem(`\`${name}\``, value, name === "prompt");
    if (problem !== undefined) return problem;
  }
  return JSON.stringify(redactDeep(fields)) === JSON.stringify(fields)
    ? undefined
    : "a field looks like it holds a secret: never put one in an automation";
}

// ── fields and the automation they make

/** The trigger a form edits: the first schedule. The others are only kept. */
export function editedTrigger(on: readonly AutomationTrigger[]): number {
  return on.findIndex(
    (t) => t.trigger === "schedule" && scheduleSettingsSchema.safeParse(t.settings).success,
  );
}

const editedSchedule = (spec: AutomationSpec): ScheduleSettings | undefined => {
  const read = scheduleSettingsSchema.safeParse(spec.on[editedTrigger(spec.on)]?.settings);
  return read.success ? read.data : undefined;
};

/** The project of a spec with its lasting id, where the caller knows it. */
export type ProjectRef = NonNullable<AutomationRun["project"]>;

/**
 * The automation `fields` make of `base` (none: a new one). Fields that cannot be together leave with the one that
 * replaces them: a prompt takes the skill's place with its arguments, another engine that of the model and effort.
 */
export function applyAutomationFields(
  base: AutomationSpec | undefined,
  fields: AutomationFields,
  nodeZone: string,
  projectOf: (id: string) => ProjectRef = (id) => ({ id }),
): { ok: true; spec: AutomationSpec } | { ok: false; why: string } {
  if (fields.skill !== undefined && fields.prompt !== undefined) {
    return { ok: false, why: "name one of `skill` and `prompt`" };
  }
  const run: Record<string, unknown> = base === undefined ? { as: "worker" } : { ...base.run };
  const put = (name: string, value: unknown) => {
    if (value === undefined) return;
    if (value === null || value === "") delete run[name];
    else run[name] = value;
  };
  if (fields.prompt !== undefined) {
    delete run.skill;
    delete run.arguments;
  }
  if (fields.skill !== undefined) delete run.prompt;
  if (fields.engine !== undefined && (fields.engine ?? undefined) !== run.engine) {
    delete run.model;
    delete run.effort;
  }
  put("as", fields.as);
  if (fields.project !== undefined) {
    put("project", fields.project === null ? null : projectOf(fields.project));
  }
  put("skill", fields.skill?.replace(/^\//, ""));
  put("arguments", fields.arguments?.trim() ?? fields.arguments);
  put("prompt", fields.prompt);
  put("engine", fields.engine);
  put("model", fields.model);
  put("effort", fields.effort);

  const limits: Record<string, unknown> = { ...(base?.limits ?? DEFAULT_AUTOMATION_LIMITS) };
  for (const name of [
    "budget_start",
    "budget_day",
    "overlap",
    "time_minutes",
    "missed",
    "pause_after",
  ] as const) {
    if (fields[name] === null) delete limits[name];
    else if (fields[name] !== undefined) limits[name] = fields[name];
  }

  let on: AutomationTrigger[] = [...(base?.on ?? [])];
  if (fields.schedule !== undefined) {
    const at = editedTrigger(on);
    const was = base === undefined ? undefined : editedSchedule(base);
    const read = scheduleSettingsSchema.safeParse({
      ...fields.schedule,
      time_zone: fields.schedule.time_zone ?? was?.time_zone ?? nodeZone,
    });
    if (!read.success) {
      const issue = read.error.issues[0];
      return {
        ok: false,
        why: `schedule${issue?.path.length ? `.${issue.path.join(".")}` : ""}: ${issue?.message ?? "invalid"}`,
      };
    }
    if (at >= 0) on = on.map((t, i) => (i === at ? { ...t, settings: read.data } : t));
    else {
      const taken = new Set(on.map((t) => t.id));
      let id = NEW_TRIGGER;
      for (let i = 0; taken.has(id); i++) id = `t-${i.toString(36).padStart(4, "0")}`;
      on = [...on, { id, trigger: "schedule", settings: read.data }];
    }
  }
  const spec = automationSpecSchema.safeParse({
    name: fields.name?.trim() ?? base?.name ?? "",
    on,
    run,
    limits,
  });
  if (spec.success) return { ok: true, spec: spec.data };
  const issue = spec.error.issues[0];
  return {
    ok: false,
    why: `${issue?.path.at(-1) ?? "automation"}: ${issue?.message ?? "invalid"}`,
  };
}

/** The value of every field of a spec, comparable as text. */
function valuesOf(spec: AutomationSpec): Record<AutomationField, string | undefined> {
  const { run, limits } = spec;
  const schedule = editedSchedule(spec);
  const text = (value: string | number | undefined) =>
    value === undefined ? undefined : String(value);
  return {
    name: spec.name,
    schedule:
      schedule === undefined ? undefined : `${scheduleWords(schedule)} (${schedule.time_zone})`,
    as: run.as === "worker" ? "Worker" : "Manager",
    project: run.project?.id ?? "Every project",
    skill: run.skill === undefined ? undefined : `/${run.skill}`,
    arguments: run.arguments,
    prompt: run.prompt,
    engine: run.engine,
    model: run.model,
    effort: run.effort,
    budget_start:
      limits.budget_start === undefined ? undefined : `$${limits.budget_start.toFixed(2)}`,
    budget_day: limits.budget_day === undefined ? undefined : `$${limits.budget_day.toFixed(2)}`,
    overlap: limits.overlap === "wait" ? "Wait for it" : "Fail at once",
    time_minutes: `${limits.time_minutes} min`,
    missed: limits.missed === "start" ? "Start when the node is back" : "Skip",
    pause_after: text(limits.pause_after),
  };
}

export interface AutomationChange {
  field: AutomationField;
  /** The values in words; none where the field was, or becomes, empty. */
  was?: string;
  becomes?: string;
}

/** What differs between two specs, field by field: computed from the automations, never from an agent's words. */
export function automationChanges(
  was: AutomationSpec,
  becomes: AutomationSpec,
): AutomationChange[] {
  const [a, b] = [valuesOf(was), valuesOf(becomes)];
  return AUTOMATION_FIELDS.filter((name) => a[name] !== b[name]).map((name) => ({
    field: name,
    ...(a[name] === undefined ? {} : { was: a[name] }),
    ...(b[name] === undefined ? {} : { becomes: b[name] }),
  }));
}

/** The most of a long text a list of changes repeats: the form has it whole. */
const CHANGE_WORDS = 200;
const cut = (text: string): string =>
  text.length > CHANGE_WORDS ? `${text.slice(0, CHANGE_WORDS - 1)}…` : text;
/** As `automationChanges`, for a list a person skims. */
export const shortAutomationChanges = (
  was: AutomationSpec,
  becomes: AutomationSpec,
): AutomationChange[] =>
  automationChanges(was, becomes).map((c) => ({
    field: c.field,
    ...(c.was === undefined ? {} : { was: cut(c.was) }),
    ...(c.becomes === undefined ? {} : { becomes: cut(c.becomes) }),
  }));

/** Each trigger in words. */
export const triggerWords = (on: readonly AutomationTrigger[]): string[] =>
  on.map((t) => {
    const read = readTrigger(t);
    return read.ok ? read.words : t.trigger;
  });

/** What an automation does in a few words, computed from its definition. */
export interface AutomationFacts {
  /** Each trigger in words. */
  when: string[];
  time_zone: string;
  /** `/skill`; none: a prompt. */
  skill?: string;
  as: "worker" | "manager";
  /** None: a manager of every project. */
  project?: string;
  budget_start?: number;
  budget_day?: number;
}
export const automationFacts = (spec: AutomationSpec, nodeZone: string): AutomationFacts => ({
  when: triggerWords(spec.on),
  time_zone: automationZone(spec, nodeZone),
  ...(spec.run.skill === undefined ? {} : { skill: `/${spec.run.skill}` }),
  as: spec.run.as,
  ...(spec.run.project === undefined ? {} : { project: spec.run.project.id }),
  ...(spec.limits.budget_start === undefined ? {} : { budget_start: spec.limits.budget_start }),
  ...(spec.limits.budget_day === undefined ? {} : { budget_day: spec.limits.budget_day }),
});

/** The same spec: nothing a change of it would write. The lasting id of a project is the node's to add. */
export function sameAutomationSpec(a: AutomationSpec, b: AutomationSpec): boolean {
  const flat = (spec: AutomationSpec) => JSON.stringify([valuesOf(spec), spec.on, spec.limits]);
  return flat(a) === flat(b);
}

/** Its schedule has no time left: only a `once` in the past. */
export const timeHasPassed = (spec: AutomationSpec, now: number): boolean =>
  spec.on.length > 0 && nextStart(spec.on, now) === undefined;

/** Whom a proposal came from, for a later one of the same conversation to replace it; none for a client over HTTP. */
export const proposalConversation = (by: AutomationProposal["by"]): string | undefined =>
  by.conversation ?? by.session;
