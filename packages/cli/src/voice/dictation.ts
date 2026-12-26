/**
 * Dictation on a node (`docs/voice.md`, "Dictation"): speech to text for the message field of a manager or a worker.
 * The window records, sends the audio in chunks and asks for the text when the person stops; an engine turns the whole
 * recording into text. The text goes into the field and nothing is sent.
 *
 *   <base>/voice/dictation.json      the settings: engine, language, model, the longest recording, the local preset
 *   <base>/dictation/custom.json     a program of the person's own for the local engine; only a terminal writes it
 *
 * An engine is one entry of `DICTATION_ENGINES`; a local program kodel knows is one entry of `LOCAL_PRESETS`. What a
 * call of the node may name is only what is listed there: an arbitrary program comes from `kodel dictation command set`.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  DEFAULT_DICTATION_SETTINGS,
  DICTATION_SAMPLE_RATE,
  type DictationCustomCommand,
  type DictationEngine,
  type DictationSettings,
  decodeDictationSettings,
  dictationCustomSchema,
  encodeDictationSettings,
  KodelError,
} from "@kodel-ai/pipeline-core";

export const OPENAI_TRANSCRIBE_URL = "https://api.openai.com/v1/audio/transcriptions";
export const OPENAI_DICTATION_MODEL = "gpt-4o-mini-transcribe";
/** What one chunk of audio may hold: its base64 and the JSON around it stay under the node's 64 KiB body limit. */
export const DICTATION_CHUNK_BYTES = 32 * 1024;
const BYTES_PER_SECOND = DICTATION_SAMPLE_RATE * 2;
const SESSION_IDLE_MS = 5 * 60_000;
const MAX_SESSIONS = 8;
const PROGRAM_TIMEOUT_MS = 120_000;
const PROGRAM_MAX_OUTPUT = 1024 * 1024;

export interface LocalPreset {
  id: string;
  title: string;
  program: string;
  /** Whether the person gives the path of a model file. */
  needsModel: boolean;
  /** The arguments, from the model path and the language; the WAV is the program's standard input. */
  args(input: { model?: string; language?: string }): string[];
}

/** The local programs kodel knows. A new one is one more entry here and a line in `docs/voice.md`. */
export const LOCAL_PRESETS: readonly LocalPreset[] = [
  {
    id: "whisper-cpp",
    title: "whisper.cpp",
    program: "whisper-cli",
    needsModel: true,
    args: ({ model, language }) => [
      "-m",
      model ?? "",
      // "-" is the standard input: the recording never touches the disk.
      "-f",
      "-",
      "-nt",
      "-np",
      // whisper-cli speaks English unless told otherwise: with no language set it is asked to detect it.
      "-l",
      language ?? "auto",
    ],
  },
];

export const localPresetOf = (id: string): LocalPreset | undefined =>
  LOCAL_PRESETS.find((p) => p.id === id);

/** PCM16 mono as a WAV file: the form every engine reads. */
export function pcmToWav(pcm: Uint8Array, rate = DICTATION_SAMPLE_RATE): Uint8Array {
  const out = new Uint8Array(44 + pcm.length);
  const view = new DataView(out.buffer);
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(at + i, s.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + pcm.length, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

const failed = (message: string) => new KodelError("INVALID_ARGUMENTS", message);

/** OpenAI's transcription: the whole recording as a WAV, one request. */
export function openAiDictationEngine(options: {
  apiKey: string;
  model?: string;
  fetch?: typeof fetch;
  url?: string;
}): DictationEngine {
  const model = options.model ?? OPENAI_DICTATION_MODEL;
  const fetcher = options.fetch ?? fetch;
  return {
    id: "openai",
    model,
    async transcribe(pcm, { language, signal }) {
      const form = new FormData();
      form.set("model", model);
      form.set("response_format", "json");
      if (language !== undefined) form.set("language", language);
      form.set(
        "file",
        new Blob([Buffer.from(pcmToWav(pcm))], { type: "audio/wav" }),
        "dictation.wav",
      );
      let response: Response;
      try {
        response = await fetcher(options.url ?? OPENAI_TRANSCRIBE_URL, {
          method: "POST",
          headers: { authorization: `Bearer ${options.apiKey}` },
          body: form,
          signal,
        });
      } catch (error) {
        throw failed(
          `OpenAI could not be reached (${error instanceof Error ? error.message : String(error)}): check the node's connection`,
        );
      }
      if (response.status === 401 || response.status === 403)
        throw failed("OpenAI refused the key: replace it in Settings → Voice");
      if (!response.ok) throw failed(`OpenAI answered ${response.status} to the transcription`);
      const body = (await response.json().catch(() => ({}))) as { text?: unknown };
      return typeof body.text === "string" ? body.text.trim() : "";
    },
  };
}

export type ProgramRunner = (
  program: string,
  args: string[],
  stdin: Uint8Array | undefined,
  signal: AbortSignal,
) => Promise<string>;

/**
 * A program of the machine, started with no shell. The recording goes in as a WAV on its standard input and its
 * standard output is the text: nothing is written to a file, so no speech stays on the disk if the node dies.
 */
export function programDictationEngine(options: {
  id: string;
  model: string;
  program: string;
  args(input: { language?: string }): string[];
  run?: ProgramRunner;
}): DictationEngine {
  const run = options.run ?? runProgram;
  return {
    id: options.id,
    model: options.model,
    async transcribe(pcm, { language, signal }) {
      const args = options.args(language === undefined ? {} : { language });
      return (await run(options.program, args, pcmToWav(pcm), signal)).trim();
    },
  };
}

export const runProgram: ProgramRunner = (program, args, stdin, signal) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      program,
      args,
      {
        timeout: PROGRAM_TIMEOUT_MS,
        maxBuffer: PROGRAM_MAX_OUTPUT,
        signal,
        windowsHide: true,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error === null) return resolve(stdout);
        const code = (error as NodeJS.ErrnoException).code;
        if (signal.aborted) return reject(failed("the dictation was cancelled"));
        if (code === "ENOENT")
          return reject(failed(`${program} is not installed on the node's machine`));
        const tail = stderr.trim().split("\n").slice(-1)[0] ?? "";
        reject(failed(`${program} failed${tail === "" ? "" : `: ${tail.slice(0, 200)}`}`));
      },
    );
    child.stdin?.on("error", () => undefined);
    if (stdin !== undefined) child.stdin?.end(Buffer.from(stdin));
    else child.stdin?.end();
  });

/** What an engine entry builds its engine from. */
export interface EngineContext {
  settings: DictationSettings;
  openAiKey(): Promise<string | undefined>;
  custom(): Promise<DictationCustomCommand | undefined>;
  fetch?: typeof fetch;
  run?: ProgramRunner;
}

export type EngineBuilt = { ok: true; engine: DictationEngine } | { ok: false; message: string };

export interface DictationEngineEntry {
  /** The id the settings name it by (`^[a-z][a-z0-9-]{0,31}$`). */
  id: string;
  title: string;
  /** The engine for these settings, or what is missing, in words that say what to do. */
  build(context: EngineContext): Promise<EngineBuilt>;
}

/**
 * The engines a node can have. A new engine is one entry here (its id, its title and how it is built) and its adapter;
 * the settings, the routes and the window take any id this list has.
 */
export const DICTATION_ENGINES: readonly DictationEngineEntry[] = [
  {
    id: "openai",
    title: "OpenAI",
    async build({ settings, openAiKey, fetch: fetcher }) {
      const key = await openAiKey();
      if (key === undefined) {
        return {
          ok: false,
          message: "Dictation through OpenAI needs the OpenAI key: add it in Settings → Voice.",
        };
      }
      return {
        ok: true,
        engine: openAiDictationEngine({
          apiKey: key,
          ...(settings.model === undefined ? {} : { model: settings.model }),
          ...(fetcher === undefined ? {} : { fetch: fetcher }),
        }),
      };
    },
  },
  {
    id: "local",
    title: "A program on this machine",
    async build({ settings, custom, run }) {
      const own = await custom();
      if (own !== undefined) {
        return {
          ok: true,
          engine: programDictationEngine({
            id: "local",
            model: own.program,
            program: own.program,
            args: () => own.args,
            ...(run === undefined ? {} : { run }),
          }),
        };
      }
      const preset =
        settings.local === undefined ? undefined : localPresetOf(settings.local.preset);
      if (preset === undefined || settings.local === undefined) {
        return {
          ok: false,
          message:
            "The local engine has no program: add one in Settings → Voice, or run `kodel dictation command set` in a terminal.",
        };
      }
      const modelPath = settings.local.model_path;
      if (preset.needsModel && modelPath === undefined)
        return { ok: false, message: `${preset.title} needs the path of a model file.` };
      return {
        ok: true,
        engine: programDictationEngine({
          id: "local",
          model: preset.title,
          program: preset.program,
          args: ({ language }) =>
            preset.args({
              ...(modelPath === undefined ? {} : { model: modelPath }),
              ...(language === undefined ? {} : { language }),
            }),
          ...(run === undefined ? {} : { run }),
        }),
      };
    },
  },
];

export interface DictationView {
  engine: string | null;
  language?: string;
  model?: string;
  max_seconds: number;
  local?: { preset: string; model_path?: string };
  /** The program of the person's own, read only here. */
  custom?: DictationCustomCommand;
  /** Whether what is chosen can be used now, and what to do when it cannot. */
  ready: boolean;
  problem?: string;
  /** Every engine kodel has, and whether it could run with these settings: a card of the window says so. */
  engines: { id: string; title: string; ready: boolean; problem?: string }[];
  presets: { id: string; title: string; program: string; needs_model: boolean }[];
}

export interface DictationPatch {
  engine?: string | null;
  language?: string | null;
  model?: string | null;
  max_seconds?: number;
  local?: { preset: string; model_path?: string } | null;
}

export type DictationResult<T> =
  | ({ ok: true } & T)
  | { ok: false; status: number; code: string; message: string };

type Failed = { ok: false; status: number; code: string; message: string };
const fail = (status: number, code: string, message: string): Failed => ({
  ok: false,
  status,
  code,
  message,
});

export interface NodeDictation {
  /** What `GET /v1/node` says: the engine in use, when dictation is set up and can run. */
  summary(): { engine: string; max_seconds: number } | undefined;
  settings(): Promise<DictationResult<{ settings: DictationView }>>;
  save(patch: DictationPatch): Promise<DictationResult<{ settings: DictationView }>>;
  /** Runs the engine (the chosen one, or `engine` of the list) on a second of silence: whether it starts and answers. */
  check(engine?: string): Promise<DictationResult<{ text: string }>>;
  start(language?: string): Promise<DictationResult<{ id: string }>>;
  audio(id: string, pcm: Uint8Array): DictationResult<object>;
  finish(id: string): Promise<DictationResult<{ text: string }>>;
  cancel(id: string): DictationResult<object>;
}

export interface NodeDictationOptions {
  base: string;
  /** The key the OpenAI voice provider keeps, when it has one. */
  openAiKey(): Promise<string | undefined>;
  fetch?: typeof fetch;
  /** For tests: a program is not started, this answers instead. */
  run?: ProgramRunner;
  /** For tests: the engine to use whatever the settings say. */
  engine?: DictationEngine;
  /** How long one transcription may take before it is given up; for tests, shorter. */
  timeoutMs?: number;
}

interface Session {
  chunks: Uint8Array[];
  bytes: number;
  language?: string;
  timer: ReturnType<typeof setTimeout>;
  abort: AbortController;
}

export async function createNodeDictation(options: NodeDictationOptions): Promise<NodeDictation> {
  const file = join(options.base, "voice", "dictation.json");
  const customFile = dictationCustomPath(options.base);
  const sessions = new Map<string, Session>();
  const timeoutMs = options.timeoutMs ?? PROGRAM_TIMEOUT_MS;

  const read = async (): Promise<DictationSettings> => {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { ...DEFAULT_DICTATION_SETTINGS };
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new KodelError("CONFIG_INVALID", `${file} is not JSON`);
    }
    return decodeDictationSettings(raw);
  };
  const write = async (settings: DictationSettings): Promise<void> => {
    await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(encodeDictationSettings(settings), null, 2)}\n`);
    } finally {
      await handle.close();
    }
    try {
      await rename(tmp, file);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  };
  const readCustom = async (): Promise<DictationCustomCommand | undefined> => {
    try {
      const parsed = dictationCustomSchema.safeParse(
        JSON.parse(await readFile(customFile, "utf8")),
      );
      return parsed.success ? { program: parsed.data.program, args: parsed.data.args } : undefined;
    } catch {
      return undefined;
    }
  };

  /** The engine the settings name, or why there is none. */
  const engineOf = async (settings: DictationSettings): Promise<EngineBuilt> => {
    if (options.engine !== undefined) return { ok: true, engine: options.engine };
    const entry = DICTATION_ENGINES.find((e) => e.id === settings.engine);
    if (entry === undefined) {
      return {
        ok: false,
        message: "Dictation isn't set up: add a dictation provider in Settings → Voice.",
      };
    }
    return entry.build({
      settings,
      openAiKey: options.openAiKey,
      custom: readCustom,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.run === undefined ? {} : { run: options.run }),
    });
  };

  const view = async (settings: DictationSettings): Promise<DictationView> => {
    const found = await engineOf(settings);
    const custom = await readCustom();
    const engines = await Promise.all(
      DICTATION_ENGINES.map(async (e) => {
        const built = await engineOf({ ...settings, engine: e.id });
        return {
          id: e.id,
          title: e.title,
          ready: built.ok,
          ...(built.ok ? {} : { problem: built.message }),
        };
      }),
    );
    return {
      engine: settings.engine ?? null,
      ...(settings.language === undefined ? {} : { language: settings.language }),
      ...(settings.model === undefined ? {} : { model: settings.model }),
      max_seconds: settings.max_seconds,
      ...(settings.local === undefined ? {} : { local: settings.local }),
      ...(custom === undefined ? {} : { custom }),
      ready: found.ok,
      ...(found.ok ? {} : { problem: found.message }),
      engines,
      presets: LOCAL_PRESETS.map((p) => ({
        id: p.id,
        title: p.title,
        program: p.program,
        needs_model: p.needsModel,
      })),
    };
  };

  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work);
    queue = next.catch(() => undefined);
    return next;
  };
  const guarded = async <T extends object>(
    work: () => Promise<DictationResult<T>>,
  ): Promise<DictationResult<T>> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof KodelError) return fail(500, "dictation_error", error.message);
      throw error;
    }
  };
  const engineFailure = (error: unknown) =>
    fail(502, "dictation_engine_failed", error instanceof Error ? error.message : String(error));

  const drop = (id: string) => {
    const s = sessions.get(id);
    if (s === undefined) return undefined;
    clearTimeout(s.timer);
    sessions.delete(id);
    return s;
  };

  // `GET /v1/node` is answered at once: it says what the last look found, and looks again for the next one.
  let shown: { engine: string; max_seconds: number } | undefined;
  const refresh = async () => {
    const settings = await read().catch(() => undefined);
    if (settings === undefined || settings.engine === undefined) {
      shown = undefined;
      return;
    }
    const found = await engineOf(settings).catch(() => undefined);
    shown = found?.ok ? { engine: found.engine.id, max_seconds: settings.max_seconds } : undefined;
  };
  await refresh();

  return {
    summary() {
      void refresh();
      return shown;
    },
    settings: () =>
      guarded(async () => ({ ok: true, settings: await view(await read()) }) as const),
    save: (patch) =>
      serial(() =>
        guarded(async () => {
          const next: DictationSettings = { ...(await read()) };
          if (patch.engine !== undefined) {
            if (patch.engine === null) delete next.engine;
            else if (DICTATION_ENGINES.some((e) => e.id === patch.engine))
              next.engine = patch.engine;
            else return fail(400, "bad_request", "kodel knows no such dictation engine.");
          }
          if (patch.language !== undefined) {
            if (patch.language === null) delete next.language;
            else next.language = patch.language;
          }
          if (patch.model !== undefined) {
            if (patch.model === null) delete next.model;
            else next.model = patch.model;
          }
          if (patch.max_seconds !== undefined) next.max_seconds = patch.max_seconds;
          if (patch.local !== undefined) {
            if (patch.local === null) delete next.local;
            else {
              const preset = localPresetOf(patch.local.preset);
              if (preset === undefined)
                return fail(400, "dictation_preset_unknown", "kodel knows no such local program.");
              const path = patch.local.model_path;
              if (path !== undefined) {
                const isFile =
                  isAbsolute(path) &&
                  (await stat(path).then(
                    (s) => s.isFile(),
                    () => false,
                  ));
                if (!isFile) {
                  return fail(
                    400,
                    "dictation_model_path_invalid",
                    "The model must be the absolute path of a file that exists on the node's machine.",
                  );
                }
              }
              next.local = {
                preset: preset.id,
                ...(path === undefined ? {} : { model_path: path }),
              };
            }
          }
          if (
            next.engine === "local" &&
            next.local === undefined &&
            (await readCustom()) === undefined
          ) {
            return fail(
              409,
              "dictation_local_not_set",
              "Choose a local program first, or run `kodel dictation command set` in a terminal.",
            );
          }
          const parsed = decodeDictationSettings({ v: 1, ...next });
          await write(parsed);
          // `GET /v1/node` says the new settings from the next call on, not the one after it.
          await refresh();
          return { ok: true, settings: await view(parsed) } as const;
        }),
      ),
    check: (engine) =>
      guarded(async () => {
        const settings = await read();
        if (engine !== undefined && !DICTATION_ENGINES.some((e) => e.id === engine))
          return fail(400, "bad_request", `there is no dictation engine "${engine}"`);
        const found = await engineOf(engine === undefined ? settings : { ...settings, engine });
        if (!found.ok) return fail(409, "dictation_not_set_up", found.message);
        try {
          const text = await found.engine.transcribe(new Uint8Array(BYTES_PER_SECOND), {
            signal: AbortSignal.timeout(timeoutMs),
          });
          return { ok: true, text } as const;
        } catch (error) {
          return engineFailure(error);
        }
      }),
    start: (language) =>
      guarded(async () => {
        const settings = await read();
        const found = await engineOf(settings);
        if (!found.ok) return fail(409, "dictation_not_set_up", found.message);
        if (sessions.size >= MAX_SESSIONS) {
          return fail(
            429,
            "dictation_busy",
            "Too many recordings are open: try again in a moment.",
          );
        }
        const id = randomBytes(12).toString("hex");
        const abort = new AbortController();
        const timer = setTimeout(() => {
          sessions.delete(id);
          abort.abort();
        }, SESSION_IDLE_MS);
        timer.unref?.();
        const spoken = language ?? settings.language;
        sessions.set(id, {
          chunks: [],
          bytes: 0,
          ...(spoken === undefined ? {} : { language: spoken }),
          timer,
          abort,
        });
        return { ok: true, id } as const;
      }),
    audio(id, pcm) {
      const s = sessions.get(id);
      if (s === undefined) return fail(404, "dictation_session_not_found", "No such recording.");
      if (pcm.length > DICTATION_CHUNK_BYTES)
        return fail(413, "dictation_chunk_too_big", "A chunk of audio is too big.");
      // What the node keeps while a person records is bounded by the longest recording any setting allows.
      if (s.bytes + pcm.length > DICTATION_MAX_BYTES) {
        drop(id);
        return fail(413, "dictation_too_long", "The recording is too long: dictate it in parts.");
      }
      s.chunks.push(pcm);
      s.bytes += pcm.length;
      return { ok: true } as const;
    },
    async finish(id) {
      const s = drop(id);
      if (s === undefined) return fail(404, "dictation_session_not_found", "No such recording.");
      return guarded(async () => {
        const settings = await read();
        if (s.bytes > settings.max_seconds * BYTES_PER_SECOND) {
          return fail(
            413,
            "dictation_too_long",
            `The recording is longer than ${settings.max_seconds} seconds: dictate it in parts.`,
          );
        }
        if (s.bytes < BYTES_PER_SECOND / 10) return { ok: true, text: "" } as const;
        const found = await engineOf(settings);
        if (!found.ok) return fail(409, "dictation_not_set_up", found.message);
        const pcm = new Uint8Array(s.bytes);
        let at = 0;
        for (const c of s.chunks) {
          pcm.set(c, at);
          at += c.length;
        }
        try {
          const text = await found.engine.transcribe(pcm, {
            ...(s.language === undefined ? {} : { language: s.language }),
            // The recording is already off the session list, so nothing else can end this: a provider that hangs ends here.
            signal: AbortSignal.any([s.abort.signal, AbortSignal.timeout(timeoutMs)]),
          });
          return { ok: true, text } as const;
        } catch (error) {
          return engineFailure(error);
        }
      });
    },
    cancel(id) {
      const s = drop(id);
      if (s === undefined) return fail(404, "dictation_session_not_found", "No such recording.");
      s.abort.abort();
      return { ok: true } as const;
    },
  };
}

const DICTATION_MAX_BYTES = 300 * BYTES_PER_SECOND;

/** Where `kodel dictation command set` keeps the person's own program. */
export function dictationCustomPath(base: string): string {
  return join(base, "dictation", "custom.json");
}
