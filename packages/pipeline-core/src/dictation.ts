import { z } from "zod/v3";
import { KodelError } from "./errors";

/**
 * A dictation engine: speech-to-text for the message field (`docs/voice.md`, "Dictation"). It takes a whole recording
 * and gives back its text; it knows nothing of kodel and holds no session. One adapter per engine, registered by id
 * on the node, so an engine is added without touching the routes or the window.
 *
 * Audio crosses this interface in one format whatever the engine takes: PCM, 16-bit signed little-endian, mono, at
 * `DICTATION_SAMPLE_RATE`. An adapter whose engine wants another format converts.
 */
export const DICTATION_SAMPLE_RATE = 16_000;

export interface DictationEngine {
  /** The adapter's id (`openai`, `local`). */
  readonly id: string;
  /** What it transcribes with, as shown to the person. */
  readonly model: string;
  /** Resolves with the text, or rejects with a `KodelError` that says what to do. */
  transcribe(pcm: Uint8Array, options: { language?: string; signal: AbortSignal }): Promise<string>;
}

/** An engine's id as the settings name it; which ids exist is the node's list (`DICTATION_ENGINES`). */
export const DICTATION_ENGINE_ID = /^[a-z][a-z0-9-]{0,31}$/;

/** The longest a recording may be, in seconds; a person may lower the limit, never raise it past this. */
export const DICTATION_MAX_SECONDS = 300;
export const DICTATION_DEFAULT_SECONDS = 120;

/**
 * The settings of dictation on a node. A local engine is a preset kodel knows (`LOCAL_PRESETS` in the node) with the
 * path of its model; a program of the person's own is not here: it is kept apart and only a terminal writes it.
 */
export interface DictationSettings {
  engine?: string;
  /** ISO-639-1 code the engine is told; absent, the engine detects it. */
  language?: string;
  /** The OpenAI transcription model; absent, the default. */
  model?: string;
  max_seconds: number;
  local?: { preset: string; model_path?: string };
}

export const DICTATION_SETTINGS_VERSION = 1;

export const dictationSettingsSchema = z
  .object({
    engine: z.string().regex(DICTATION_ENGINE_ID).optional(),
    language: z
      .string()
      .regex(/^[a-z]{2,3}$/)
      .optional(),
    model: z.string().min(1).max(100).optional(),
    max_seconds: z.number().int().min(5).max(DICTATION_MAX_SECONDS),
    local: z
      .object({
        preset: z.string().min(1).max(64),
        model_path: z.string().min(1).max(4096).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const storedSchema = z
  .object({ v: z.literal(DICTATION_SETTINGS_VERSION) })
  .merge(dictationSettingsSchema)
  .strict();

export const DEFAULT_DICTATION_SETTINGS: DictationSettings = {
  max_seconds: DICTATION_DEFAULT_SECONDS,
};

/** Reads the stored settings; nothing stored is the defaults. */
export function decodeDictationSettings(raw: unknown): DictationSettings {
  if (raw === undefined || raw === null) return { ...DEFAULT_DICTATION_SETTINGS };
  const v = (raw as { v?: unknown }).v;
  if (typeof v === "number" && v > DICTATION_SETTINGS_VERSION) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `the dictation settings are of version ${v}, written by a newer kodel: upgrade kodel`,
    );
  }
  const parsed = storedSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new KodelError(
      "CONFIG_INVALID",
      `the dictation settings cannot be read${issue ? ` (${issue.path.join(".") || "file"}: ${issue.message})` : ""}`,
    );
  }
  const { v: _v, ...settings } = parsed.data;
  return settings;
}

/** The stored form: every field, under the current version. */
export function encodeDictationSettings(settings: DictationSettings): Record<string, unknown> {
  const encoded = { v: DICTATION_SETTINGS_VERSION, ...settings };
  decodeDictationSettings(encoded);
  return encoded;
}

/** A program of the person's own for the local engine, written only by `kodel dictation command set`. */
export interface DictationCustomCommand {
  program: string;
  args: string[];
}

export const dictationCustomSchema = z
  .object({
    v: z.literal(1),
    program: z.string().min(1).max(4096),
    args: z.array(z.string().max(4096)).max(64),
  })
  .strict();
