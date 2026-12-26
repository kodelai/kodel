/**
 * The settings of a project's Dispatcher (TASK-NBWQ): whether it chooses and orders what Autostart puts in the Queue,
 * how many candidates it reads (`n`), whether it analyzes them first, the engine, model and effort of its call, the
 * person's prompt, and the most it may spend in a day.
 *
 * The node keeps them in `<state base>/trust/<project>/dispatcher/settings.json`, outside the folder an agent's sandbox
 * opens: the prompt is an instruction to an agent, and the engine and model decide what a call costs. Machine-local
 * state with one codec; settings that cannot be read mean the Dispatcher is off with an error (fail closed).
 */
import { z } from "zod/v3";
import { effortProblem } from "../engine-efforts";
import { EFFORTS } from "../sessions/events";
import { DISPATCH_PROMPT_MAX, DISPATCHER_SETTINGS_VERSION } from "./dispatch";

export const DISPATCHER_ENGINES = ["claude", "codex", "opencode"] as const;
export type DispatcherEngine = (typeof DISPATCHER_ENGINES)[number];

export const DISPATCH_N_MAX = 200;

const modelName = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][\w.:/@[\]-]*$/, "a model's name: letters, digits and . _ - : / @ [ ]");

export const dispatcherSettingsSchema = z
  .object({
    v: z.number().int().positive(),
    enabled: z.boolean(),
    n: z.number().int().min(1).max(DISPATCH_N_MAX),
    reconsider: z.boolean(),
    analyze: z.boolean(),
    engine: z.enum(DISPATCHER_ENGINES),
    model: modelName.optional(),
    effort: z.enum(EFFORTS).optional(),
    prompt: z.string().min(1).max(DISPATCH_PROMPT_MAX).optional(),
    /** The most the analysis and the Dispatcher of the project may cost in a day; only a person changes it. */
    budget_usd: z.number().min(0).max(1_000),
    changed_at: z.string().max(100).optional(),
    changed_by: z.string().max(200).optional(),
  })
  .passthrough();

export type DispatcherSettings = z.infer<typeof dispatcherSettingsSchema>;

export const DEFAULT_DISPATCHER_SETTINGS: DispatcherSettings = {
  v: DISPATCHER_SETTINGS_VERSION,
  enabled: true,
  n: 20,
  reconsider: false,
  analyze: true,
  engine: "claude",
  model: "sonnet",
  effort: "low",
  budget_usd: 5,
};

export type DispatcherSettingsDecode =
  | { ok: true; settings: DispatcherSettings }
  | { ok: false; why: string };

const KEYS = [
  "v",
  "enabled",
  "n",
  "reconsider",
  "analyze",
  "engine",
  "model",
  "effort",
  "prompt",
  "budget_usd",
  "changed_at",
  "changed_by",
] as const;

export function decodeDispatcherSettings(raw: unknown): DispatcherSettingsDecode {
  const v = (raw as { v?: unknown } | null)?.v;
  if (typeof v === "number" && v > DISPATCHER_SETTINGS_VERSION) {
    return { ok: false, why: `written by a newer kodel (v ${v}); upgrade kodel` };
  }
  const parsed = dispatcherSettingsSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      why: `${issue?.path.join(".") || "settings"}: ${issue?.message ?? "invalid"}`,
    };
  }
  const s = parsed.data;
  if (s.effort !== undefined) {
    const problem = effortProblem(s.engine, s.effort);
    if (problem !== undefined) return { ok: false, why: problem };
  }
  if (s.prompt !== undefined && s.prompt.trim() === "") {
    return { ok: false, why: "the prompt is empty: leave it out to use kodel's default prompt" };
  }
  const out: Record<string, unknown> = {};
  for (const key of KEYS) if (s[key] !== undefined) out[key] = s[key];
  return { ok: true, settings: out as DispatcherSettings };
}

export function encodeDispatcherSettings(settings: DispatcherSettings): string {
  const read = decodeDispatcherSettings(settings);
  if (!read.ok) throw new Error(`the Dispatcher's settings cannot be written: ${read.why}`);
  return `${JSON.stringify(read.settings, null, 2)}\n`;
}

/** A change: a field left out keeps its value; `null` clears `model`, `effort` or `prompt`. */
export interface DispatcherSettingsPatch {
  enabled?: boolean;
  n?: number;
  reconsider?: boolean;
  analyze?: boolean;
  engine?: DispatcherEngine;
  model?: string | null;
  effort?: DispatcherSettings["effort"] | null;
  prompt?: string | null;
  budget_usd?: number;
}

export function applyDispatcherSettingsPatch(
  settings: DispatcherSettings,
  patch: DispatcherSettingsPatch,
  by: { at: string; who: string },
): DispatcherSettingsDecode {
  const next: Record<string, unknown> = { ...settings };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  next.changed_at = by.at;
  next.changed_by = by.who;
  return decodeDispatcherSettings(next);
}
