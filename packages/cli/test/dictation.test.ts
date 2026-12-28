/**
 * Dictation into the message field (`docs/voice.md`, "Dictation"): the engines behind one interface, a session that
 * takes a recording in chunks and gives back text, the routes that guard it and never take a program of their own,
 * the terminal-only command that sets one, and the window's side: how loud the person is, how a press becomes a
 * recording, where the text goes and which key may be push-to-talk.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DictationEngine,
  decodeDictationSettings,
  encodeDictationSettings,
} from "@kodel-ai/pipeline-core";
import { createDictation, openMicrophone } from "../../ui/src/dictation-controller";
import {
  chunksOf,
  comboOf,
  type DictationApi,
  floatToPcm16,
  HOLD_MS,
  IDLE,
  insertText,
  pressCancel,
  pressDown,
  pressUp,
  pushKeyProblem,
  rmsLevel,
  smoothLevel,
  toBase64,
} from "../../ui/src/dictation-model";
import { runCli } from "../src/cli";
import { HUMAN_ONLY_COMMANDS } from "../src/human-only";
import {
  createNodeDictation,
  DICTATION_CHUNK_BYTES,
  LOCAL_PRESETS,
  openAiDictationEngine,
  pcmToWav,
  programDictationEngine,
} from "../src/voice/dictation";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebRequest } from "../src/web/handler";
import { sourceOf } from "./web-source";

let base = "";
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "dictation-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const SECOND = new Uint8Array(32_000).fill(1);
const fakeEngine = (
  text: string,
  seen: { bytes?: number; language?: string } = {},
): DictationEngine => ({
  id: "fake",
  model: "fake-model",
  async transcribe(pcm, options) {
    seen.bytes = pcm.length;
    if (options.language !== undefined) seen.language = options.language;
    return text;
  },
});
const never = async () => undefined;

describe("the engines behind one interface", () => {
  test("dictation_session_returns_engine_text", async () => {
    const seen: { bytes?: number; language?: string } = {};
    const node = await createNodeDictation({
      base,
      openAiKey: never,
      engine: fakeEngine("hello there", seen),
    });
    const started = await node.start("ru");
    if (!started.ok) throw new Error("no session");
    expect(node.audio(started.id, SECOND).ok).toBe(true);
    expect(node.audio(started.id, SECOND).ok).toBe(true);
    const done = await node.finish(started.id);
    expect(done).toEqual({ ok: true, text: "hello there" });
    expect(seen).toEqual({ bytes: 64_000, language: "ru" });
    // The recording is gone once it is read.
    expect((await node.finish(started.id)).ok).toBe(false);
  });

  test("dictation_openai_engine_transcribes", async () => {
    const calls: { url: string; auth: string | null; model: unknown; type: unknown }[] = [];
    const engine = openAiDictationEngine({
      apiKey: "sk-test",
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const form = init?.body as FormData;
        calls.push({
          url: String(url),
          auth: new Headers(init?.headers).get("authorization"),
          model: form.get("model"),
          type: (form.get("file") as File).type,
        });
        return Response.json({ text: " hi " });
      }) as unknown as typeof fetch,
    });
    expect(
      await engine.transcribe(SECOND, { language: "en", signal: new AbortController().signal }),
    ).toBe("hi");
    expect(calls).toEqual([
      {
        url: "https://api.openai.com/v1/audio/transcriptions",
        auth: "Bearer sk-test",
        model: "gpt-4o-mini-transcribe",
        type: "audio/wav",
      },
    ]);
    const refused = openAiDictationEngine({
      apiKey: "bad",
      fetch: (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch,
    });
    await expect(
      refused.transcribe(SECOND, { signal: new AbortController().signal }),
    ).rejects.toThrow(/refused the key/);
  });

  test("dictation_local_engine_runs_and_fails_closed", async () => {
    const ran: { program: string; args: string[]; wav: boolean }[] = [];
    const engine = programDictationEngine({
      id: "local",
      model: "m",
      program: "whisper-cli",
      args: () => ["-f", "-"],
      run: async (program, args, stdin) => {
        // The recording is the program's standard input, as a WAV; no file is written for it.
        ran.push({
          program,
          args,
          wav: String.fromCharCode(...(stdin?.subarray(0, 4) ?? [])) === "RIFF",
        });
        return " words \n";
      },
    });
    expect(await engine.transcribe(SECOND, { signal: new AbortController().signal })).toBe("words");
    expect(ran).toEqual([{ program: "whisper-cli", args: ["-f", "-"], wav: true }]);
    const gone = programDictationEngine({
      id: "local",
      model: "m",
      program: "whisper-cli",
      args: () => [],
      run: async () => {
        throw new Error("whisper-cli is not installed on the node's machine");
      },
    });
    await expect(gone.transcribe(SECOND, { signal: new AbortController().signal })).rejects.toThrow(
      /not installed/,
    );
  });

  test("dictation_wav_has_a_header_that_names_its_format", () => {
    const wav = pcmToWav(new Uint8Array(100));
    const text = (a: number, b: number) => String.fromCharCode(...wav.subarray(a, b));
    expect(text(0, 4)).toBe("RIFF");
    expect(text(8, 12)).toBe("WAVE");
    expect(new DataView(wav.buffer).getUint32(24, true)).toBe(16_000);
    expect(wav.length).toBe(144);
  });

  test("dictation_rejects_over_limit", async () => {
    const node = await createNodeDictation({ base, openAiKey: never, engine: fakeEngine("x") });
    const started = await node.start();
    if (!started.ok) throw new Error("no session");
    const big = node.audio(started.id, new Uint8Array(DICTATION_CHUNK_BYTES + 1));
    expect(big).toMatchObject({ ok: false, code: "dictation_chunk_too_big" });
    await node.save({ max_seconds: 5 });
    for (let i = 0; i < 6; i++) node.audio(started.id, new Uint8Array(DICTATION_CHUNK_BYTES));
    const done = await node.finish(started.id);
    expect(done).toMatchObject({ ok: false, code: "dictation_too_long" });
    expect(node.audio("0".repeat(24), SECOND)).toMatchObject({
      code: "dictation_session_not_found",
    });
  });

  test("dictation_a_hanging_engine_is_given_up", async () => {
    const hanging: DictationEngine = {
      id: "slow",
      model: "slow",
      transcribe: (_pcm, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("the provider did not answer")));
        }),
    };
    const node = await createNodeDictation({
      base,
      openAiKey: never,
      engine: hanging,
      timeoutMs: 50,
    });
    const started = await node.start();
    if (!started.ok) throw new Error("no session");
    node.audio(started.id, SECOND);
    expect(await node.finish(started.id)).toMatchObject({
      ok: false,
      code: "dictation_engine_failed",
    });
  });

  test("dictation_without_an_engine_says_where_to_set_it_up", async () => {
    const node = await createNodeDictation({ base, openAiKey: never });
    const started = await node.start();
    expect(started).toMatchObject({ ok: false, code: "dictation_not_set_up" });
    expect(node.summary()).toBeUndefined();
  });
});

describe("the settings", () => {
  test("dictation_settings_roundtrip", async () => {
    const model = join(base, "ggml.bin");
    await writeFile(model, "x");
    const node = await createNodeDictation({ base, openAiKey: never });
    const saved = await node.save({
      engine: "local",
      local: { preset: "whisper-cpp", model_path: model },
    });
    expect(saved).toMatchObject({
      ok: true,
      settings: { engine: "local", ready: true, max_seconds: 120 },
    });
    const raw = JSON.parse(await readFile(join(base, "voice", "dictation.json"), "utf8"));
    expect(raw.v).toBe(1);
    expect(decodeDictationSettings(raw).local?.preset).toBe("whisper-cpp");
    expect((await stat(join(base, "voice", "dictation.json"))).mode & 0o777).toBe(0o600);
    // What names no preset, or a model that is no file, is refused and nothing is written.
    expect(await node.save({ local: { preset: "rm-rf" } })).toMatchObject({
      code: "dictation_preset_unknown",
    });
    expect(
      await node.save({ local: { preset: "whisper-cpp", model_path: "relative.bin" } }),
    ).toMatchObject({
      code: "dictation_model_path_invalid",
    });
    expect(await node.save({ local: { preset: "whisper-cpp", model_path: base } })).toMatchObject({
      code: "dictation_model_path_invalid",
    });
    expect(() => decodeDictationSettings({ v: 2 })).toThrow(/newer kodel/);
    expect(encodeDictationSettings({ max_seconds: 30 })).toEqual({ v: 1, max_seconds: 30 });
    expect(LOCAL_PRESETS.map((p) => p.id)).toContain("whisper-cpp");
  });

  test("dictation_local_engine_needs_a_program", async () => {
    const node = await createNodeDictation({ base, openAiKey: never });
    expect(await node.save({ engine: "local" })).toMatchObject({
      ok: false,
      code: "dictation_local_not_set",
    });
  });

  test("dictation_check_runs_on_silence", async () => {
    const model = join(base, "ggml.bin");
    await writeFile(model, "x");
    let heard = 0;
    const node = await createNodeDictation({
      base,
      openAiKey: never,
      run: async (_program, _args, _stdin, _signal) => {
        heard += 1;
        return "";
      },
    });
    await node.save({ engine: "local", local: { preset: "whisper-cpp", model_path: model } });
    expect(await node.check()).toEqual({ ok: true, text: "" });
    expect(heard).toBe(1);
  });

  test("dictation_each_engine_says_whether_it_can_run_and_one_is_checked_by_its_id", async () => {
    const model = join(base, "ggml.bin");
    await writeFile(model, "x");
    let heard = 0;
    const node = await createNodeDictation({
      base,
      openAiKey: never,
      run: async () => {
        heard += 1;
        return "";
      },
    });
    // A program on this machine is set up while dictation still goes nowhere: its card says it is ready.
    const saved = await node.save({ local: { preset: "whisper-cpp", model_path: model } });
    if (!saved.ok) throw new Error(saved.message);
    expect(saved.settings.engine).toBeNull();
    const byId = Object.fromEntries(saved.settings.engines.map((e) => [e.id, e]));
    expect(byId.local?.ready).toBe(true);
    expect(byId.openai?.ready).toBe(false);
    expect(byId.openai?.problem).toMatch(/OpenAI key/);
    // The card checks its own engine, not the one dictation goes through.
    expect(await node.check("local")).toEqual({ ok: true, text: "" });
    expect(heard).toBe(1);
    expect(await node.check("nope")).toMatchObject({ ok: false, code: "bad_request" });
    expect(await node.check()).toMatchObject({ ok: false, code: "dictation_not_set_up" });
  });

  test("dictation_a_program_of_the_persons_own_is_read_only_here", async () => {
    await mkdir(join(base, "dictation"), { recursive: true });
    await writeFile(
      join(base, "dictation", "custom.json"),
      JSON.stringify({ v: 1, program: "my-stt", args: ["--stdin"] }),
    );
    const ran: string[] = [];
    const node = await createNodeDictation({
      base,
      openAiKey: never,
      run: async (program) => {
        ran.push(program);
        return "mine";
      },
    });
    const saved = await node.save({ engine: "local" });
    expect(saved).toMatchObject({ ok: true, settings: { custom: { program: "my-stt" } } });
    const started = await node.start();
    if (!started.ok) throw new Error("no session");
    node.audio(started.id, SECOND);
    expect(await node.finish(started.id)).toEqual({ ok: true, text: "mine" });
    expect(ran).toEqual(["my-stt"]);
  });
});

const json = (r: { body?: unknown }) => JSON.parse(String(r.body)) as Record<string, unknown>;

const HOST = "node.example:4317";
async function routeNode() {
  const devices = new DeviceStore(join(base, "web"));
  const audit: string[] = [];
  const dictation = await createNodeDictation({
    base,
    openAiKey: async () => "sk-secret",
    engine: fakeEngine("said"),
  });
  const handler = createHandler({
    source: sourceOf([{ id: "a", api: await demoApi(Date.now()) }]),
    devices,
    assets: { html: "<html></html>", js: "app()", css: "body{}" },
    secureCookie: true,
    audit: (line) => audit.push(line),
    dictation,
  });
  const paired = await devices.redeemPairing((await devices.createPairing()).code, "laptop");
  if (!paired) throw new Error("the pairing failed");
  const call = (method: string, path: string, body?: unknown, auth = true) => {
    const url = new URL(path, `https://${HOST}`);
    const request: WebRequest = {
      method,
      path: url.pathname,
      query: url.searchParams,
      headers: {
        host: HOST,
        ...(method === "GET" ? {} : { "content-type": "application/json" }),
        ...(auth ? { authorization: `Bearer ${paired.credential}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ip: "203.0.113.7",
      peer: "203.0.113.7",
    };
    return handler.handle(request);
  };
  const api = {
    dictationStart: async (language?: string) =>
      json(await call("POST", "/v1/dictation", language === undefined ? {} : { language })) as {
        id: string;
      },
    dictationAudio: async (id: string, pcm: string) => {
      const r = await call("POST", `/v1/dictation/${id}/audio`, { pcm });
      if (r.status !== 200) throw new Error(String(json(r).message));
      return r;
    },
    dictationFinish: async (id: string) => {
      const r = json(await call("POST", `/v1/dictation/${id}/finish`, {}));
      if (r.ok !== true) throw new Error(String(r.message));
      return r as unknown as { text: string };
    },
    dictationCancel: async (id: string) => call("DELETE", `/v1/dictation/${id}`),
  };
  return { call, audit, api };
}

describe("the routes", () => {
  test("dictation_routes_guard_and_hide_key", async () => {
    const { call, audit } = await routeNode();
    expect((await call("GET", "/v1/node/dictation", undefined, false)).status).toBe(401);
    const started = json(await call("POST", "/v1/dictation", {}));
    expect(started.ok).toBe(true);
    const id = String(started.id);
    const sent = await call("POST", `/v1/dictation/${id}/audio`, {
      pcm: Buffer.from(SECOND).toString("base64"),
    });
    expect(sent.status).toBe(200);
    const done = await call("POST", `/v1/dictation/${id}/finish`, {});
    expect(json(done)).toMatchObject({ ok: true, text: "said" });
    expect((await call("POST", "/v1/dictation/nope/finish", {})).status).toBe(404);
    expect((await call("POST", `/v1/dictation/${"0".repeat(24)}/finish`, {})).status).toBe(404);
    // What was said never reaches the audit, and neither does the key.
    expect(audit.join("\n")).toContain("dictated a message");
    expect(audit.join("\n")).not.toContain("said");
    expect(JSON.stringify(json(await call("GET", "/v1/node/dictation")))).not.toContain(
      "sk-secret",
    );
  });

  test("dictation_api_cannot_set_arbitrary_program", async () => {
    const { call } = await routeNode();
    for (const body of [
      { command: { program: "sh", args: ["-c", "id"] } },
      { custom: { program: "sh", args: [] } },
      { local: { preset: "sh" } },
      { local: { preset: "whisper-cpp", program: "sh" } },
      { program: "sh" },
    ]) {
      const r = await call("POST", "/v1/node/dictation", body);
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
    }
    const settings = json(await call("GET", "/v1/node/dictation")) as {
      settings: { custom?: unknown };
    };
    expect(settings.settings.custom).toBeUndefined();
  });
});

/** A window's field and microphone as a test hands them in; the controller is the window's own. */
function window(options: {
  api: DictationApi | undefined;
  draft?: string;
  setUp?: boolean;
  maxSeconds?: number;
  openFails?: unknown;
}) {
  const log: string[] = [];
  const mic = { onBlock: undefined as ((s: Float32Array) => void) | undefined, stopped: 0 };
  let draft = options.draft ?? "";
  let clock = 0;
  const states: { recording: boolean; working: boolean; problem?: string | undefined }[] = [];
  const control = createDictation({
    api: options.api,
    open: async (onBlock) => {
      if (options.openFails !== undefined) throw options.openFails;
      mic.onBlock = onBlock;
      log.push("mic open");
      return {
        stop: () => {
          mic.stopped += 1;
        },
      };
    },
    explain: (error) => `mic: ${String(error)}`,
    field: {
      value: () => draft,
      selection: () => ({ start: draft.length, end: draft.length }),
      put: (value) => {
        log.push("field put");
        draft = value;
      },
    },
    isSetUp: () => options.setUp ?? true,
    maxSeconds: () => options.maxSeconds ?? 120,
    now: () => clock,
    notify: (st) => states.push({ ...st }),
  });
  const speak = (seconds: number, amplitude: number) => {
    // 16 000 samples a second, in blocks of 2048 as the browser's tap gives them.
    for (let left = seconds * 16_000; left > 0; left -= 2048)
      mic.onBlock?.(new Float32Array(Math.min(2048, left)).fill(amplitude));
  };
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 2));
  };
  /**
   * Until the condition holds, for a recording that goes through a real route of the node: a fixed wait is too short
   * under a loaded runner (`bun test --parallel` on two CPUs), where the audio, its file and the engine take longer.
   */
  const until = async (ok: () => boolean, ms = 5_000) => {
    const end = Date.now() + ms;
    while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  };
  return {
    control,
    mic,
    log,
    states,
    speak,
    settle,
    until,
    draft: () => draft,
    at: (ms: number) => {
      clock = ms;
    },
  };
}

describe("from the recording to the field", () => {
  test("dictation_end_to_end_no_autosend", async () => {
    // The node is the real handler with a fake engine; the window is the real controller with a fake microphone.
    const { api } = await routeNode();
    const w = window({ api, draft: "fix the" });
    // Push-to-talk: hold the key, speak, let go.
    w.at(0);
    w.control.down();
    await w.settle();
    expect(w.control.state().recording).toBe(true);
    w.speak(1, 0.2);
    // The level follows the voice while the recording runs, and falls with the silence.
    expect(w.control.level.current).toBeGreaterThan(0.5);
    w.speak(1, 0);
    expect(w.control.level.current).toBe(0);
    w.at(HOLD_MS + 100);
    w.control.up();
    await w.until(() => w.draft() !== "fix the" && !w.control.state().working);
    expect(w.control.state()).toEqual({ recording: false, working: false, problem: undefined });
    expect(w.draft()).toBe("fix the said");
    // The only thing the dictation did to the field is put the text in; the controller has no way to send.
    expect(w.log).toEqual(["mic open", "field put"]);
    expect(w.mic.stopped).toBe(1);
  });

  test("dictation_toggle_starts_on_a_click_and_stops_on_the_next", async () => {
    const { api } = await routeNode();
    const w = window({ api });
    w.at(0);
    w.control.down();
    await w.settle();
    w.at(50);
    w.control.up();
    // A short click left the recording on.
    expect(w.control.state().recording).toBe(true);
    w.speak(1, 0.2);
    w.at(3000);
    w.control.down();
    await w.until(() => w.draft() !== "" && !w.control.state().working);
    expect(w.control.state().recording).toBe(false);
    expect(w.draft()).toBe("said");
  });

  test("dictation_the_push_key_ends_the_recording_however_short_the_press", async () => {
    const { api } = await routeNode();
    const w = window({ api });
    w.at(0);
    w.control.down();
    await w.settle();
    w.speak(1, 0.2);
    // The key let go after 50 ms: unlike a click on the button, this is not a toggle.
    w.at(50);
    w.control.up({ key: true });
    await w.until(() => w.draft() !== "" && !w.control.state().working);
    expect(w.control.state().recording).toBe(false);
    expect(w.draft()).toBe("said");
    expect(pressUp({ mode: "pending", downAt: 0 }, 50, true).effect).toBe("stop");
  });

  test("dictation_a_recording_cancelled_for_another_field_puts_nothing_in_it", async () => {
    const { api } = await routeNode();
    const w = window({ api, draft: "other draft" });
    w.at(0);
    w.control.down();
    await w.settle();
    w.speak(1, 0.2);
    w.at(HOLD_MS + 1);
    w.control.up();
    // The person moved on to another conversation while the node was working.
    w.control.cancel();
    await w.settle();
    expect(w.draft()).toBe("other draft");
    expect(w.control.state().working).toBe(false);
    // A recording that was still going is thrown away as well.
    w.control.down();
    await w.settle();
    expect(w.control.state().recording).toBe(true);
    w.control.cancel();
    expect(w.control.state().recording).toBe(false);
    expect(w.draft()).toBe("other draft");
  });

  test("dictation_error_keeps_draft", async () => {
    const api: DictationApi = {
      dictationStart: async () => ({ id: "x".repeat(24) }),
      dictationAudio: async () => ({}),
      dictationFinish: async (): Promise<{ text: string }> => {
        throw new Error("whisper-cli is not installed on the node's machine");
      },
      dictationCancel: async () => ({}),
    };
    const w = window({ api, draft: "my words" });
    w.control.down();
    await w.settle();
    w.speak(1, 0.3);
    w.at(HOLD_MS + 1);
    w.control.up();
    await w.settle();
    expect(w.draft()).toBe("my words");
    expect(w.log).toEqual(["mic open"]);
    expect(w.control.state().problem).toMatch(/not installed/);
    expect(w.control.state().working).toBe(false);
    expect(w.mic.stopped).toBe(1);
    w.control.dismiss();
    expect(w.control.state().problem).toBeUndefined();
  });

  test("dictation_a_microphone_that_does_not_start_says_so_and_records_nothing", async () => {
    const w = window({ api: undefined, openFails: "NotAllowed" });
    w.control.down();
    await w.settle();
    expect(w.control.state()).toEqual({
      recording: false,
      working: false,
      problem: "mic: NotAllowed",
    });
    // The press is over: the next one starts again.
    w.control.down();
    await w.settle();
    expect(w.control.state().problem).toBe("mic: NotAllowed");
  });

  test("dictation_not_set_up_says_where_to_set_it_up", async () => {
    const w = window({ api: undefined, setUp: false });
    w.control.down();
    await w.settle();
    expect(w.control.state().problem).toMatch(/Settings → Voice/);
    expect(w.log).toEqual([]);
  });

  test("dictation_stop_puts_the_text_in_and_says_so_without_sending", async () => {
    const { api } = await routeNode();
    const w = window({ api, draft: "fix the" });
    w.control.down();
    await w.settle();
    w.speak(1, 0.2);
    // Stop (or Esc, or Send while recording) ends the recording; it answers once the text is in the field.
    expect(await w.control.end()).toBe(true);
    expect(w.draft()).toBe("fix the said");
    expect(w.control.state().recording).toBe(false);
    expect(w.log).toEqual(["mic open", "field put"]);
  });

  test("dictation_stop_before_the_microphone_opens_records_nothing", async () => {
    const { api } = await routeNode();
    const w = window({ api, draft: "kept" });
    w.control.down();
    expect(await w.control.end()).toBe(false);
    await w.settle();
    expect(w.control.state().recording).toBe(false);
    expect(w.draft()).toBe("kept");
  });

  test("dictation_cancel_throws_the_recording_away", async () => {
    let calls = 0;
    const api: DictationApi = {
      dictationStart: async () => {
        calls += 1;
        return { id: "x" };
      },
      dictationAudio: async () => ({}),
      dictationFinish: async () => ({ text: "never" }),
      dictationCancel: async () => ({}),
    };
    const w = window({ api, draft: "kept" });
    w.control.down();
    await w.settle();
    w.speak(1, 0.2);
    w.control.cancel();
    await w.settle();
    expect(w.control.state().recording).toBe(false);
    expect(w.mic.stopped).toBe(1);
    expect(calls).toBe(0);
    expect(w.draft()).toBe("kept");
  });

  test("dictation_a_recording_ends_itself_before_the_limit_the_node_sets", async () => {
    const { api } = await routeNode();
    const w = window({ api, maxSeconds: 5 });
    w.control.down();
    await w.settle();
    w.speak(8, 0.2);
    await w.until(() => !w.control.state().recording && w.draft() !== "");
    expect(w.control.state().recording).toBe(false);
    // Reaching the limit is not a failure: it is a notice, and the text still lands.
    expect(w.control.state().problem).toBeUndefined();
    expect(w.control.state().notice).toMatch(/5 seconds at most/);
    // What it sent fits the limit: the node did not refuse it as too long.
    expect(w.draft()).toBe("said");
    expect(w.mic.stopped).toBe(1);
  });

  test("dictation_a_failed_audio_graph_lets_the_microphone_go", async () => {
    const stopped: string[] = [];
    const stream = { getTracks: () => [{ stop: () => stopped.push("track") }] };
    await expect(
      openMicrophone(
        {
          getUserMedia: async () => stream,
          tap: () => {
            throw new Error("NotSupportedError");
          },
        },
        () => undefined,
      ),
    ).rejects.toThrow(/NotSupported/);
    expect(stopped).toEqual(["track"]);
    const open = await openMicrophone(
      { getUserMedia: async () => stream, tap: () => ({ close: () => stopped.push("graph") }) },
      () => undefined,
    );
    open.stop();
    expect(stopped).toEqual(["track", "graph", "track"]);
  });

  test("dictation_the_window_has_no_way_to_send", () => {
    const src = (file: string) => readFileSync(join(import.meta.dir, "../../ui/src", file), "utf8");
    for (const file of ["dictation-controller.ts", "dictation.tsx", "dictation-model.ts"])
      expect(src(file)).not.toMatch(/onSend|canSend|\.send\(/);
  });

  test("dictation_whisper_is_asked_to_detect_the_language_when_none_is_set", () => {
    const preset = LOCAL_PRESETS.find((p) => p.id === "whisper-cpp");
    expect(preset?.args({ model: "m" }).slice(-2)).toEqual(["-l", "auto"]);
    expect(preset?.args({ model: "m", language: "ru" }).slice(-2)).toEqual(["-l", "ru"]);
  });

  test("dictation_an_engine_added_to_the_list_can_be_chosen_without_other_edits", async () => {
    const node = await createNodeDictation({ base, openAiKey: never });
    expect(await node.save({ engine: "my-engine" })).toMatchObject({
      ok: false,
      code: "bad_request",
    });
    const { DICTATION_ENGINES } = await import("../src/voice/dictation");
    // The ids the settings take are the list's: the request schema accepts any well-formed id, and the list decides.
    expect(DICTATION_ENGINES.map((e) => e.id)).toEqual(["openai", "local"]);
    expect(decodeDictationSettings({ v: 1, max_seconds: 30, engine: "my-engine" }).engine).toBe(
      "my-engine",
    );
  });

  test("dictation_the_node_tells_the_window_the_longest_recording", async () => {
    const node = await createNodeDictation({ base, openAiKey: never, engine: fakeEngine("x") });
    await node.save({ engine: "openai", max_seconds: 30 });
    // The first `GET /v1/node` after the save already carries the new limit.
    expect(node.summary()).toEqual({ engine: "fake", max_seconds: 30 });
  });
});

describe("the terminal-only command at a terminal", () => {
  async function run(args: string[], interactive: boolean) {
    let out = "";
    let err = "";
    const code = await runCli(args, {
      cwd: base,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      interactive,
      environment: { KODEL_STATE_DIR: base },
      confirm: async () => true,
      select: async () => [],
    });
    return { code, out, err };
  }

  test("dictation_command_set_needs_terminal", async () => {
    const file = join(base, "dictation", "custom.json");
    const refused = await run(["dictation", "command", "set", "my-stt", "--stdin"], false);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("for a person at a terminal");
    expect(
      await stat(file).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    const done = await run(["dictation", "command", "set", "my-stt", "--stdin"], true);
    expect(done.code).toBe(0);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      v: 1,
      program: "my-stt",
      args: ["--stdin"],
    });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    // `show` only reads, and so is the agent's.
    expect((await run(["dictation", "command", "show"], false)).out).toContain("my-stt --stdin");
    expect((await run(["dictation", "command", "clear"], false)).code).not.toBe(0);
    expect((await run(["dictation", "command", "clear"], true)).code).toBe(0);
    expect(
      await stat(file).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });

  test("dictation_command_show_reads_a_broken_file_as_none", async () => {
    await mkdir(join(base, "dictation"), { recursive: true });
    await writeFile(join(base, "dictation", "custom.json"), '{"v":1,"program":');
    const shown = await run(["dictation", "command", "show"], false);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain("no program of your own is set");
  });
});

describe("the terminal-only command", () => {
  test("dictation_has_no_agent_tool_and_command_is_person_only", async () => {
    expect(HUMAN_ONLY_COMMANDS).toContain("dictation command set");
    expect(HUMAN_ONLY_COMMANDS).toContain("dictation command clear");
    const agents = await readFile(join(import.meta.dir, "..", "..", "..", "AGENTS.md"), "utf8");
    expect(agents).toContain("dictation command set|clear");
    expect(agents).toContain("/v1/node/dictation");
  });
});

describe("the window's side", () => {
  test("dictation_level_follows_signal", () => {
    expect(rmsLevel(new Float32Array(512))).toBe(0);
    expect(rmsLevel(new Float32Array(512).fill(0.1))).toBeCloseTo(0.6, 5);
    expect(rmsLevel(new Float32Array(512).fill(0.9))).toBe(1);
    // Up at once, down slowly.
    expect(smoothLevel(0.2, 0.8)).toBe(0.8);
    expect(smoothLevel(0.8, 0)).toBeCloseTo(0.68, 5);
  });

  test("dictation_pcm_is_chunked_for_the_node", () => {
    const pcm = floatToPcm16(new Float32Array([0, 1, -1]));
    expect([...pcm]).toEqual([0, 0, 0xff, 0x7f, 0x00, 0x80]);
    expect(chunksOf(new Uint8Array(70_000)).map((c) => c.length)).toEqual([32_768, 32_768, 4_464]);
    expect(toBase64(new Uint8Array([104, 105]))).toBe("aGk=");
  });

  test("dictation_modes_toggle_and_push_to_talk", () => {
    // Toggle: a short press starts, the next press stops.
    let r = pressDown(IDLE, 0);
    expect(r.effect).toBe("start");
    r = pressUp(r.state, 100);
    expect(r.effect).toBeUndefined();
    expect(r.state.mode).toBe("toggle");
    r = pressDown(r.state, 5_000);
    expect(r.effect).toBe("stop");
    expect(r.state.mode).toBe("idle");
    // Push-to-talk: held past the moment, it stops when it is let go; key repeats change nothing.
    r = pressDown(IDLE, 0);
    expect(pressDown(r.state, 50).effect).toBeUndefined();
    r = pressUp(r.state, HOLD_MS + 1);
    expect(r.effect).toBe("stop");
    // Esc throws the recording away.
    r = pressDown(IDLE, 0);
    expect(pressCancel(r.state).effect).toBe("cancel");
    expect(pressCancel(IDLE).effect).toBeUndefined();
  });

  test("dictation_inserts_text_without_send", () => {
    expect(insertText("", 0, 0, " hello ")).toEqual({ value: "hello", cursor: 5 });
    expect(insertText("fix the bug", 11, 11, "now")).toEqual({
      value: "fix the bug now",
      cursor: 15,
    });
    expect(insertText("a  c", 2, 2, "b")).toEqual({ value: "a b c", cursor: 3 });
    expect(insertText("one three", 3, 3, "two")).toEqual({ value: "one two three", cursor: 7 });
    expect(insertText("keep", 4, 4, "   ")).toEqual({ value: "keep", cursor: 4 });
    // What is selected is replaced.
    expect(insertText("say XXX now", 4, 7, "hi")).toEqual({ value: "say hi now", cursor: 6 });
  });

  test("dictation_push_to_talk_key_is_overridable", () => {
    const e = (
      key: string,
      mods: Partial<Record<"ctrlKey" | "altKey" | "shiftKey" | "metaKey", boolean>> = {},
    ) => ({
      key,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      ...mods,
    });
    expect(comboOf(e(" ", { ctrlKey: true }))).toBe("Control+Space");
    expect(comboOf(e("K", { altKey: true, shiftKey: true }))).toBe("Alt+Shift+k");
    expect(pushKeyProblem("Control+Space")).toBeUndefined();
    expect(pushKeyProblem("Alt+k")).toBeUndefined();
    expect(pushKeyProblem("F9")).toBeUndefined();
    expect(pushKeyProblem("k")).toMatch(/typed into the field/);
    expect(pushKeyProblem("Control+v")).toMatch(/taken/);
    expect(pushKeyProblem("Control+Enter")).toMatch(/used in the field/);
    expect(pushKeyProblem("Control")).toMatch(/modifier/);
  });
});

describe("where the microphone stands", () => {
  const src = (file: string) => readFileSync(join(import.meta.dir, "../../ui/src", file), "utf8");

  test("dictation_mic_in_manager_worker_and_start", () => {
    // One field for every place: the button is in it, so a manager, a worker and a new session all have it.
    expect(src("prompt-box.tsx")).toContain("<DictationButton");
    expect(src("prompt-box.tsx")).toContain(
      "useDictation(field, props.value, props.onInput, props.scope)",
    );
    for (const file of ["conversation.tsx", "home.tsx"]) expect(src(file)).toContain("<PromptBox");
    for (const file of ["manager.tsx", "worker.tsx"]) expect(src(file)).toContain("<Conversation");
  });
});
