/**
 * The analyzer's settings of a project (TASK-JVAR): which engine reads the tasks, with which model and effort, the
 * prompt the person wrote, and how many tasks at the top of the Backlog it keeps analyzed (`ahead`).
 *
 * The node keeps them in `<state base>/trust/<project>/analyzer/settings.json`, beside the person's trust records and,
 * like them, outside the history base an agent's sandbox opens: the prompt is an instruction to an agent and the
 * engine and model decide what a call costs, so an agent of a run must not be able to change them. Only a person's
 * action writes them.
 *
 * Machine-local state with one codec: `decode` ignores unknown optional fields of a known `v` and refuses a newer `v`
 * with "upgrade kodel"; `encode` writes every field or refuses.
 */
import { z } from "zod/v3";
import { effortProblem } from "../engine-efforts";
import { EFFORTS } from "../sessions/events";

export const ANALYZER_SETTINGS_VERSION = 1;

export const ANALYZER_ENGINES = ["claude", "codex", "opencode"] as const;
export type AnalyzerEngine = (typeof ANALYZER_ENGINES)[number];

export const ANALYZER_AHEAD_DEFAULT = 20;
export const ANALYZER_AHEAD_MAX = 200;
/** The longest prompt a person may write. */
export const ANALYZER_PROMPT_MAX = 16_000;
/** A model's name as the engines take it (`sonnet`, `gpt-5.1`, `anthropic/claude-sonnet-4-5`): never one that starts with `-`. */
const modelName = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][\w.:/@[\]-]*$/, "a model's name: letters, digits and . _ - : / @ [ ]");

export const analyzerSettingsSchema = z
  .object({
    v: z.number().int().positive(),
    enabled: z.boolean(),
    engine: z.enum(ANALYZER_ENGINES),
    /** Absent: the engine's own default model. */
    model: modelName.optional(),
    /** Absent: the engine's own default effort. */
    effort: z.enum(EFFORTS).optional(),
    /** How many tasks at the top of the Backlog the analyzer keeps analyzed by itself. */
    ahead: z.number().int().min(1).max(ANALYZER_AHEAD_MAX),
    /** The person's prompt; absent: kodel's default prompt. */
    prompt: z.string().min(1).max(ANALYZER_PROMPT_MAX).optional(),
    /** When a person last changed them, and who (the device or `cli`). */
    changed_at: z.string().optional(),
    changed_by: z.string().max(200).optional(),
  })
  .strict();

export type AnalyzerSettings = z.infer<typeof analyzerSettingsSchema>;

/** The settings of a project that has none yet: off, claude with sonnet at low effort (the cheapest that held). */
export const DEFAULT_ANALYZER_SETTINGS: AnalyzerSettings = {
  v: ANALYZER_SETTINGS_VERSION,
  enabled: false,
  engine: "claude",
  model: "sonnet",
  effort: "low",
  ahead: ANALYZER_AHEAD_DEFAULT,
};

/** Why these settings cannot be used, in words for the person; nothing when they can. */
export function analyzerSettingsProblem(settings: AnalyzerSettings): string | undefined {
  if (settings.effort !== undefined) {
    const problem = effortProblem(settings.engine, settings.effort);
    if (problem !== undefined) return problem;
    // opencode takes an effort only as a variant of a named model (provider/model).
    if (
      settings.engine === "opencode" &&
      (settings.model === undefined || !settings.model.includes("/"))
    ) {
      return "opencode takes an effort only with a model named as provider/model";
    }
  }
  if (settings.prompt !== undefined && settings.prompt.trim() === "") {
    return "the prompt is empty: leave it out to use kodel's default prompt";
  }
  return undefined;
}

export type AnalyzerSettingsDecode =
  | { ok: true; settings: AnalyzerSettings }
  | { ok: false; code: "CANNOT_READ" | "NEWER_FORMAT"; why: string };

/** The settings from the parsed file. */
export function decodeAnalyzerSettings(raw: unknown): AnalyzerSettingsDecode {
  return decodeLenient(raw, analyzerSettingsSchema, ANALYZER_SETTINGS_VERSION, (settings) => ({
    ok: true,
    settings,
  }));
}

/** The text of the settings as stored. Throws for settings with an unknown field or ones that cannot be used. */
export function encodeAnalyzerSettings(settings: AnalyzerSettings): string {
  const parsed = analyzerSettingsSchema.parse(settings);
  const problem = analyzerSettingsProblem(parsed);
  if (problem !== undefined) throw new Error(problem);
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

/** A person's change of the settings: only the keys given change; `null` clears `model`, `effort` or `prompt`. */
export const analyzerSettingsPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    engine: z.enum(ANALYZER_ENGINES).optional(),
    model: modelName.nullable().optional(),
    effort: z.enum(EFFORTS).nullable().optional(),
    ahead: z.number().int().min(1).max(ANALYZER_AHEAD_MAX).optional(),
    prompt: z.string().max(ANALYZER_PROMPT_MAX).nullable().optional(),
  })
  .strict();

export type AnalyzerSettingsPatch = z.infer<typeof analyzerSettingsPatchSchema>;

/** The settings after a person's change. An empty or blank prompt means the default prompt. */
export function applyAnalyzerSettingsPatch(
  was: AnalyzerSettings,
  patch: AnalyzerSettingsPatch,
  by: { at: string; by: string },
): AnalyzerSettings {
  const next: AnalyzerSettings = { ...was, v: ANALYZER_SETTINGS_VERSION };
  if (patch.enabled !== undefined) next.enabled = patch.enabled;
  if (patch.engine !== undefined) next.engine = patch.engine;
  if (patch.ahead !== undefined) next.ahead = patch.ahead;
  if (patch.model === null) delete next.model;
  else if (patch.model !== undefined) next.model = patch.model;
  if (patch.effort === null) delete next.effort;
  else if (patch.effort !== undefined) next.effort = patch.effort;
  if (patch.prompt === null || (patch.prompt !== undefined && patch.prompt.trim() === ""))
    delete next.prompt;
  else if (patch.prompt !== undefined) next.prompt = patch.prompt;
  next.changed_at = by.at;
  next.changed_by = by.by;
  return next;
}

const at = (root: unknown, path: (string | number)[]): unknown => {
  let cursor = root;
  for (const key of path) {
    if (typeof cursor !== "object" || cursor === null) return undefined;
    cursor = (cursor as Record<string | number, unknown>)[key];
  }
  return cursor;
};

/**
 * Parse `raw` with `schema`, dropping unknown keys at every level of a known `v` (builds of different age read one
 * file) and refusing a newer `v`. Shared by the analyzer's machine-local records.
 */
export function decodeLenient<T, R>(
  raw: unknown,
  schema: z.ZodType<T>,
  version: number,
  ok: (value: T) => R,
): R | { ok: false; code: "CANNOT_READ" | "NEWER_FORMAT"; why: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, code: "CANNOT_READ", why: "not an object" };
  }
  const v = (raw as { v?: unknown }).v;
  if (typeof v !== "number" || !Number.isInteger(v)) {
    return { ok: false, code: "CANNOT_READ", why: "no v" };
  }
  if (v > version) {
    return {
      ok: false,
      code: "NEWER_FORMAT",
      why: `v ${v}: written by a newer kodel, upgrade kodel`,
    };
  }
  const candidate: unknown = structuredClone(raw);
  for (let round = 0; round < 8; round++) {
    const parsed = schema.safeParse(candidate);
    if (parsed.success) return ok(parsed.data);
    let changed = false;
    for (const issue of parsed.error.issues) {
      if (issue.code !== "unrecognized_keys") continue;
      const holder = at(candidate, issue.path);
      if (holder !== null && typeof holder === "object") {
        for (const key of issue.keys) delete (holder as Record<string, unknown>)[key];
        changed = true;
      }
    }
    if (!changed) {
      const first = parsed.error.issues[0];
      return {
        ok: false,
        code: "CANNOT_READ",
        why: `${first?.path.join(".") || "?"}: ${first?.message ?? "invalid"}`,
      };
    }
  }
  return { ok: false, code: "CANNOT_READ", why: "too many unknown fields" };
}
