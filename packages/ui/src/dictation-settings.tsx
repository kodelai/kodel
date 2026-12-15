/** @jsxImportSource preact */
/**
 * Dictation in the node's voice settings (`docs/voice.md`, "Dictation"): the engine that turns a recording into text,
 * the local program kodel knows (and the path of its model), a check that runs the engine on a second of silence, and
 * this device's push-to-talk key. A program of the person's own is shown and never written here: it is set with
 * `kodel dictation command set` in a terminal.
 */
import type { DictationSettingsView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import {
  comboOf,
  comboWords,
  DEFAULT_PUSH_KEY,
  readPushKey,
  writePushKey,
} from "./dictation-model";
import { Picker } from "./picker";
import { PLAIN_TEXT } from "./prompt";
import { InfoTip } from "./settings-frame";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const NONE = "none";

export function DictationSettingsCard() {
  const api = useClient();
  const [view, setView] = useState<DictationSettingsView | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [engine, setEngine] = useState<string>(NONE);
  const [preset, setPreset] = useState("");
  const [modelPath, setModelPath] = useState("");
  const [language, setLanguage] = useState("");
  const [seconds, setSeconds] = useState("120");
  const [note, setNote] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  const adopt = (v: DictationSettingsView) => {
    setView(v);
    setEngine(v.engine ?? NONE);
    setPreset(v.local?.preset ?? v.presets[0]?.id ?? "");
    setModelPath(v.local?.model_path ?? "");
    setLanguage(v.language ?? "");
    setSeconds(String(v.max_seconds));
  };
  useEffect(() => {
    let live = true;
    api.dictationSettings().then(
      (v) => live && adopt(v),
      (e: unknown) => live && setError(messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [api]);

  if (view === undefined)
    return error ? (
      <p class="ws-bad">{error}</p>
    ) : (
      <p class="ws-faint">Reading the dictation settings…</p>
    );

  const chosen = view.presets.find((p) => p.id === preset);
  const save = () => {
    setBusy(true);
    setError(undefined);
    setNote(undefined);
    const local =
      engine === "local" && chosen !== undefined
        ? {
            preset: chosen.id,
            ...(modelPath.trim() === "" ? {} : { model_path: modelPath.trim() }),
          }
        : undefined;
    void api
      .saveDictation({
        engine: engine === NONE ? null : engine,
        language: language.trim() === "" ? null : language.trim().toLowerCase(),
        max_seconds: Number(seconds),
        ...(local === undefined ? {} : { local }),
      })
      .then(
        (v) => {
          adopt(v);
          setNote("Saved.");
        },
        (e: unknown) => setError(messageOf(e)),
      )
      .finally(() => setBusy(false));
  };
  const check = () => {
    setBusy(true);
    setError(undefined);
    setNote(undefined);
    void api
      .checkDictation()
      .then(
        () => setNote("The engine starts and answers."),
        (e: unknown) => setError(messageOf(e)),
      )
      .finally(() => setBusy(false));
  };

  return (
    <div class="ws-vs-cards" id="ws-node-dictation">
      <div class="ws-srow">
        <div class="ws-srow-name">
          <span>Dictation</span>
          <InfoTip tip="The microphone in the message field: what you say becomes text in the field, and nothing is sent until you press Send." />
        </div>
        <div class="ws-srow-val">
          <Picker
            id="ws-dict-engine"
            label="Dictation engine"
            value={engine}
            options={[
              { value: NONE, label: "Off" },
              ...view.engines.map((e) => ({ value: e.id, label: e.title })),
            ]}
            onChange={setEngine}
          />
        </div>
      </div>
      {engine === "openai" ? (
        <p class="ws-faint">
          Uses the OpenAI key of the voice provider above. Your speech goes to OpenAI.
        </p>
      ) : null}
      {engine === "local" ? (
        <>
          <div class="ws-srow">
            <div class="ws-srow-name">
              <span>Program</span>
              <InfoTip tip="Runs on the node's machine; your speech does not leave it. Another program is set with `kodel dictation command set` in a terminal." />
            </div>
            <div class="ws-srow-val">
              <Picker
                id="ws-dict-preset"
                label="Local program"
                value={preset}
                options={view.presets.map((p) => ({ value: p.id, label: p.title }))}
                onChange={setPreset}
              />
            </div>
          </div>
          {chosen?.needs_model ? (
            <div class="ws-srow">
              <div class="ws-srow-name">
                <span>Model file</span>
              </div>
              <div class="ws-srow-val">
                <input
                  id="ws-dict-model"
                  type="text"
                  value={modelPath}
                  placeholder="/path/to/ggml-base.bin"
                  aria-label="Path of the model file on the node's machine"
                  {...PLAIN_TEXT}
                  onInput={(e) => setModelPath((e.target as HTMLInputElement).value)}
                />
              </div>
            </div>
          ) : null}
          {view.custom ? (
            <p class="ws-faint">
              A program of your own is set and runs instead:{" "}
              <code>{[view.custom.program, ...view.custom.args].join(" ")}</code>
            </p>
          ) : null}
        </>
      ) : null}
      <div class="ws-srow">
        <div class="ws-srow-name">
          <span>Language</span>
          <InfoTip tip="The language you dictate in, as a code such as ru or en. Empty: the engine detects it." />
        </div>
        <div class="ws-srow-val">
          <input
            id="ws-dict-language"
            type="text"
            value={language}
            maxLength={3}
            placeholder="auto"
            aria-label="Dictation language code"
            {...PLAIN_TEXT}
            onInput={(e) => setLanguage((e.target as HTMLInputElement).value)}
          />
        </div>
      </div>
      <div class="ws-srow">
        <div class="ws-srow-name">
          <span>Longest recording</span>
          <InfoTip tip="In seconds, 5 to 300. The window ends a recording a second before this." />
        </div>
        <div class="ws-srow-val">
          <input
            id="ws-dict-seconds"
            type="number"
            min={5}
            max={300}
            value={seconds}
            aria-label="Longest recording in seconds"
            onInput={(e) => setSeconds((e.target as HTMLInputElement).value)}
          />
        </div>
      </div>
      {view.problem && engine !== NONE ? <p class="ws-faint">{view.problem}</p> : null}
      <div class="ws-srow">
        <div class="ws-srow-name" />
        <div class="ws-srow-val">
          <button
            type="button"
            class="ws-btn primary"
            id="ws-dict-save"
            disabled={busy}
            onClick={save}
          >
            Save
          </button>
          <button
            type="button"
            class="ws-btn"
            id="ws-dict-check"
            disabled={busy || !view.ready}
            onClick={check}
          >
            Check
          </button>
        </div>
      </div>
      {note ? <p class="ws-faint">{note}</p> : null}
      {error ? <p class="ws-bad">{error}</p> : null}
      <PushKeyRow />
    </div>
  );
}

/** This device's push-to-talk key: press the new combination in the field. */
function PushKeyRow() {
  const [key, setKey] = useState(readPushKey);
  const [problem, setProblem] = useState<string | undefined>();
  return (
    <div class="ws-srow">
      <div class="ws-srow-name">
        <span>Push-to-talk key</span>
        <InfoTip tip="Hold it in the message field to record, let go to get the text. This device only." />
      </div>
      <div class="ws-srow-val">
        <input
          id="ws-dict-key"
          type="text"
          readOnly
          value={comboWords(key)}
          aria-label="Push-to-talk key: press the new combination"
          onKeyDown={(e) => {
            if (e.key === "Tab") return;
            e.preventDefault();
            const combo = comboOf(e);
            if (e.key === "Control" || e.key === "Alt" || e.key === "Shift" || e.key === "Meta")
              return;
            const why = writePushKey(combo);
            setProblem(why);
            if (why === undefined) setKey(combo);
          }}
        />
        <button
          type="button"
          class="ws-btn"
          onClick={() => {
            writePushKey(undefined);
            setKey(DEFAULT_PUSH_KEY);
            setProblem(undefined);
          }}
        >
          Reset
        </button>
        {problem ? <span class="ws-bad">{problem}</span> : null}
      </div>
    </div>
  );
}
