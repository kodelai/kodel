/** @jsxImportSource preact */
/**
 * Dictation in the node's voice settings (`docs/voice.md`, "Dictation"). A provider is one card whatever it can do: a
 * voice provider that can also dictate (OpenAI) says so on its own card, and a program on this machine (whisper.cpp)
 * is a card of its own that only dictates. Above the cards one row says which provider dictation goes through; below
 * them, what this device does (its buttons and its push-to-talk key). A program of the person's own is shown and
 * never written here: it is set with `kodel dictation command set` in a terminal.
 */
import type { DictationSettingsView } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import {
  comboOf,
  comboWords,
  DEFAULT_PUSH_KEY,
  HIDDEN_EVENT,
  KEY_EVENT,
  readDictationHidden,
  readPushKey,
  writeDictationHidden,
  writePushKey,
} from "./dictation-model";
import { Picker } from "./picker";
import { PLAIN_TEXT } from "./prompt";
import { InfoTip } from "./settings-frame";
import { Modal, Switch } from "./ui";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The id of the engine that runs a program on this machine. */
export const LOCAL_ENGINE = "local";

/** What a provider can do, as the chips of its card show it; `on` marks what goes through it now. */
export function Capabilities(props: {
  voice?: { on: boolean };
  dictation?: { on: boolean };
  local?: boolean;
}) {
  return (
    <span class="ws-vs-caps">
      {props.voice ? <span class={`ws-vs-cap${props.voice.on ? " on" : ""}`}>Voice</span> : null}
      {props.dictation ? (
        <span class={`ws-vs-cap${props.dictation.on ? " on" : ""}`}>Dictation</span>
      ) : null}
      {props.local ? <span class="ws-vs-cap">On this machine</span> : null}
    </span>
  );
}

/**
 * The Dictation part of a provider's card: whether dictation goes through this provider (one at a time: turning it on
 * here turns it off on the other), the language it is told, and the card's own fields (`children`). The switch and the
 * language are saved at once, as a provider's own switch is.
 */
export function DictationBlock(props: {
  view: DictationSettingsView;
  engine: string;
  languages: { value: string; label: string }[];
  onView(view: DictationSettingsView): void;
  /** The provider is not saved yet: the switch waits for it. */
  pending?: boolean;
  /** Say why the engine cannot run, when the card does not say it already. */
  showProblem?: boolean;
  children?: ComponentChildren;
}) {
  const api = useClient();
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const save = (patch: Parameters<typeof api.saveDictation>[0]) => {
    setBusy(true);
    void api
      .saveDictation(patch)
      .then(
        (v) => {
          setError(undefined);
          props.onView(v);
        },
        (e: unknown) => setError(messageOf(e)),
      )
      .finally(() => setBusy(false));
  };
  const on = props.view.engine === props.engine;
  const status = props.view.engines.find((e) => e.id === props.engine);
  const other =
    !on && props.view.engine !== null
      ? props.view.engines.find((e) => e.id === props.view.engine)?.title
      : undefined;
  return (
    <div class="ws-vs-sub" data-part="dictation">
      <div class="ws-vs-sub-h">
        <div class="ws-vs-sub-t">
          <b>Dictation</b>
          <span>Speech to text in the message field</span>
        </div>
        <Switch
          id={`ws-dict-on-${props.engine}`}
          label="Use for dictation"
          title={
            on
              ? "Dictation goes through this provider: turn it off"
              : other
                ? `Dictation goes through ${other}: switch it here`
                : "Turn dictation on through this provider"
          }
          checked={on}
          disabled={busy || props.pending === true}
          onChange={(next) => save({ engine: next ? props.engine : null })}
        />
      </div>
      {other && props.pending !== true ? (
        <p class="ws-vs-hint">Dictation goes through {other} now; the switch moves it here.</p>
      ) : null}
      {on && status?.problem && props.showProblem ? (
        <p class="ws-bad ws-vs-problem">{status.problem}</p>
      ) : null}
      {props.children}
      {on ? (
        <div class="ws-vs-grid">
          <div class="ws-vs-field">
            <span class="ws-vs-lab">
              Language
              <InfoTip tip="The language you dictate in. Auto: the engine detects it." />
            </span>
            <Picker
              id="ws-dict-language"
              label="Dictation language"
              value={props.view.language ?? ""}
              options={props.languages}
              onChange={(language) => save({ language: language === "" ? null : language })}
            />
          </div>
        </div>
      ) : null}
      {error ? <p class="ws-bad ws-vs-err">{error}</p> : null}
    </div>
  );
}

/**
 * The card of a program on this machine: whisper.cpp with the path of its model, or the program of the person's own
 * when one is set in a terminal. `adding`: the card of a provider that is not saved yet.
 */
export function LocalDictationCard(props: {
  view: DictationSettingsView;
  preset: string;
  adding?: boolean;
  open: boolean;
  languages: { value: string; label: string }[];
  onOpen(): void;
  onView(view: DictationSettingsView): void;
  onCancel?(): void;
}) {
  const api = useClient();
  const { view } = props;
  const preset = view.presets.find((p) => p.id === props.preset);
  const kept = view.local?.preset === props.preset ? view.local : undefined;
  const [modelPath, setModelPath] = useState(kept?.model_path ?? "");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [removing, setRemoving] = useState(false);
  useEffect(() => setModelPath(kept?.model_path ?? ""), [kept?.model_path]);

  const status = view.engines.find((e) => e.id === LOCAL_ENGINE);
  const inUse = view.engine === LOCAL_ENGINE;
  const custom = view.custom;
  const title = custom && props.adding !== true ? "Your program" : (preset?.title ?? props.preset);
  const dirty = props.adding === true || modelPath.trim() !== (kept?.model_path ?? "");
  const needsModel = preset?.needs_model === true && modelPath.trim() === "";
  const badge =
    props.adding === true
      ? { text: "Not saved", tone: "wait" }
      : status?.ready
        ? { text: "Ready", tone: "done" }
        : { text: "Needs setup", tone: "wait" };

  const work = async (step: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    setNote(undefined);
    try {
      await step();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    void work(async () => {
      const v = await api.saveDictation({
        local: {
          preset: props.preset,
          ...(modelPath.trim() === "" ? {} : { model_path: modelPath.trim() }),
        },
        // The first provider that can dictate is the one dictation goes through.
        ...(view.engine === null ? { engine: LOCAL_ENGINE } : {}),
      });
      props.onView(v);
    });
  const check = () =>
    void work(async () => {
      await api.checkDictation(LOCAL_ENGINE);
      setNote("Works: the program starts and answers.");
    });
  const remove = () =>
    void work(async () => {
      props.onView(
        await api.saveDictation({
          local: null,
          ...(inUse && custom === undefined ? { engine: null } : {}),
        }),
      );
    });

  if (!props.open && props.adding !== true) {
    return (
      <button
        type="button"
        class="ws-vs-card ws-vs-folded"
        data-provider="local"
        onClick={props.onOpen}
      >
        <b>{title}</b>
        <Capabilities dictation={{ on: inUse }} local />
        <span class={`ws-cn-badge t-${badge.tone}`}>
          <span class={`ws-dot d-${badge.tone}`} />
          {badge.text}
        </span>
        <span class="ws-sp" />
        <span class="ws-vs-chev" aria-hidden="true">
          ›
        </span>
      </button>
    );
  }

  return (
    <article class="ws-vs-card" data-provider="local">
      <div class="ws-vs-top">
        <b>{title}</b>
        <Capabilities dictation={{ on: inUse }} local />
        <span class={`ws-cn-badge t-${badge.tone}`}>
          <span class={`ws-dot d-${badge.tone}`} />
          {badge.text}
        </span>
      </div>
      {status?.problem && props.adding !== true ? (
        <p class="ws-bad ws-vs-problem">{status.problem}</p>
      ) : null}
      {custom ? (
        <p class="ws-vs-hint">
          Runs <code>{[custom.program, ...custom.args].join(" ")}</code>, set in a terminal with{" "}
          <code>kodel dictation command set</code>. Your speech does not leave this machine.
        </p>
      ) : (
        <>
          <p class="ws-vs-hint">
            Runs <code>{preset?.program ?? props.preset}</code> on the node's machine: your speech
            does not leave it.
          </p>
          {preset?.needs_model ? (
            <div class="ws-vs-field">
              <span class="ws-vs-lab">
                Model file
                <InfoTip tip="The path of a ggml model on the node's machine, for example ggml-small.bin." />
              </span>
              <input
                id="ws-dict-model"
                class="ws-ap-input"
                type="text"
                value={modelPath}
                placeholder="/path/to/ggml-small.bin"
                aria-label="Path of the model file on the node's machine"
                {...PLAIN_TEXT}
                onInput={(e) => setModelPath((e.target as HTMLInputElement).value)}
              />
            </div>
          ) : null}
        </>
      )}
      <DictationBlock
        view={view}
        engine={LOCAL_ENGINE}
        languages={props.languages}
        onView={props.onView}
        pending={props.adding === true}
      />
      {note ? <p class="ws-faint">{note}</p> : null}
      {error ? <p class="ws-bad ws-vs-err">{error}</p> : null}
      <div class="ws-vs-foot">
        {custom && props.adding !== true && kept === undefined ? (
          <span />
        ) : (
          <button
            type="button"
            class="ws-btn ws-vs-remove"
            disabled={busy}
            onClick={() => (props.adding ? props.onCancel?.() : setRemoving(true))}
          >
            {props.adding ? "Cancel" : "Remove"}
          </button>
        )}
        <span class="ws-sp" />
        {props.adding ? null : (
          <button
            type="button"
            class="ws-btn"
            id="ws-dict-check"
            disabled={busy || status?.ready !== true || dirty}
            title={
              dirty
                ? "Save first"
                : status?.ready
                  ? "Run it on a second of silence"
                  : status?.problem
            }
            onClick={check}
          >
            Check
          </button>
        )}
        {custom && props.adding !== true ? null : (
          <button
            type="button"
            class="ws-btn primary"
            id="ws-dict-save"
            disabled={busy || !dirty || needsModel}
            title={
              needsModel
                ? "Give the path of the model file"
                : !dirty
                  ? "Nothing changed"
                  : undefined
            }
            onClick={save}
          >
            {busy ? "Saving…" : "Save"}
          </button>
        )}
      </div>
      {removing ? (
        <Modal
          usage="dictation_remove"
          title={`Remove ${title}?`}
          onClose={() => setRemoving(false)}
          actions={
            <>
              <button type="button" class="ws-btn" onClick={() => setRemoving(false)}>
                Cancel
              </button>
              <button
                type="button"
                class="ws-btn ws-vs-danger"
                onClick={() => {
                  setRemoving(false);
                  remove();
                }}
              >
                Remove
              </button>
            </>
          }
        >
          <p>
            The node forgets the program and its model file.
            {inUse ? " Dictation stays off until you choose another provider." : ""}
          </p>
        </Modal>
      ) : null}
    </article>
  );
}

/** Whether this device shows the dictation button in the message fields. */
export function DictationButtonRow() {
  const [hidden, setHidden] = useState(readDictationHidden);
  useEffect(() => {
    const sync = () => setHidden(readDictationHidden());
    window.addEventListener(HIDDEN_EVENT, sync);
    return () => window.removeEventListener(HIDDEN_EVENT, sync);
  }, []);
  return (
    <div class="ws-srow ws-vs-device">
      <div class="ws-srow-name">
        <span>Show the dictation button</span>
        <InfoTip tip="The microphone in the message field of a manager, a worker and a new session." />
      </div>
      <div class="ws-srow-val">
        <Switch
          id="ws-dict-show"
          label="Show the dictation button on this device"
          checked={!hidden}
          onChange={(on) => writeDictationHidden(!on)}
        />
      </div>
    </div>
  );
}

/** This device's push-to-talk key: press the new combination in the field; the × in it goes back to the default. */
export function PushKeyRow() {
  const [key, setKey] = useState(readPushKey);
  const [problem, setProblem] = useState<string | undefined>();
  useEffect(() => {
    const sync = () => setKey(readPushKey());
    window.addEventListener(KEY_EVENT, sync);
    return () => window.removeEventListener(KEY_EVENT, sync);
  }, []);
  return (
    <div class="ws-srow ws-vs-device">
      <div class="ws-srow-name">
        <span>Push-to-talk key</span>
        <InfoTip tip="Hold it in the message field to dictate, let go to get the text. Click the field and press a new combination." />
      </div>
      <div class="ws-srow-val">
        <span class="ws-dict-key">
          <input
            id="ws-dict-key"
            type="text"
            readOnly
            value={comboWords(key)}
            aria-label="Push-to-talk key: press the new combination"
            onKeyDown={(e) => {
              if (e.key === "Tab") return;
              e.preventDefault();
              if (e.key === "Control" || e.key === "Alt" || e.key === "Shift" || e.key === "Meta")
                return;
              const combo = comboOf(e);
              const why = writePushKey(combo);
              setProblem(why);
              if (why === undefined) setKey(combo);
            }}
          />
          {key !== DEFAULT_PUSH_KEY ? (
            <button
              type="button"
              class="ws-dict-key-reset"
              aria-label={`Reset to ${comboWords(DEFAULT_PUSH_KEY)}`}
              title={`Reset to ${comboWords(DEFAULT_PUSH_KEY)}`}
              onClick={() => {
                writePushKey(undefined);
                setKey(DEFAULT_PUSH_KEY);
                setProblem(undefined);
              }}
            >
              ×
            </button>
          ) : null}
        </span>
        {problem ? <span class="ws-bad">{problem}</span> : null}
      </div>
    </div>
  );
}
