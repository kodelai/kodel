/** @jsxImportSource preact */
/**
 * Dictation into the message field of a manager, a worker or a new session (`docs/voice.md`, "Dictation"): the
 * microphone button, the bar of how loud the person is, and the text that lands in the field. The recording is kept
 * in the window and goes to the node in chunks when the person stops; the text is put where the cursor stands and
 * nothing is sent: the field is the person's, and the send button is theirs.
 */
import type { NodeClient } from "@kodel-ai/node-client";
import type { RefObject } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { ClientContext, usePlatform } from "./context";
import {
  type AudioEnvironment,
  createDictation,
  type DictationState,
  openMicrophone,
} from "./dictation-controller";
import {
  comboOf,
  comboWords,
  DICTATION_RATE,
  KEY_EVENT,
  readPushKey,
  smoothLevel,
} from "./dictation-model";
import { micError } from "./voice-model";
import { hashOf } from "./workspace-model";

/** The longest recording a node that does not say otherwise takes, in seconds. */
const DEFAULT_MAX_S = 120;

export interface Dictation {
  /** The node was reached: the button is shown. */
  shown: boolean;
  /** An engine is chosen and can run; without it a press says where to set it up. */
  setUp: boolean;
  recording: boolean;
  /** The recording is with the node, which turns it into text. */
  working: boolean;
  /** What went wrong, in words that say what to do. */
  problem: string | undefined;
  level: { current: number };
  pushKey: string;
  down(): void;
  up(options?: { key?: boolean }): void;
  cancel(): void;
  dismiss(): void;
}

/** Whether the node has dictation: asked again when the page comes back, so a change in the settings shows. */
function useNodeDictation(api: NodeClient | undefined): {
  shown: boolean;
  setUp: boolean;
  maxSeconds: number;
} {
  const [state, setState] = useState({ shown: false, setUp: false, maxSeconds: DEFAULT_MAX_S });
  useEffect(() => {
    if (api === undefined || typeof api.node !== "function") {
      setState({ shown: false, setUp: false, maxSeconds: DEFAULT_MAX_S });
      return;
    }
    let gone = false;
    const ask = () =>
      api.node().then(
        (node) => {
          if (!gone)
            setState({
              shown: node !== undefined,
              setUp: node?.dictation !== undefined,
              maxSeconds: node?.dictation?.max_seconds ?? DEFAULT_MAX_S,
            });
        },
        () => undefined,
      );
    void ask();
    const again = () => {
      if (document.visibilityState === "visible") void ask();
    };
    document.addEventListener("visibilitychange", again);
    return () => {
      gone = true;
      document.removeEventListener("visibilitychange", again);
    };
  }, [api]);
  return state;
}

/**
 * The state of dictation for one field. `field` is the textarea the text goes into, `value` and `onInput` are the
 * place's own draft: a text is put in through `onInput`, as a typed one is.
 */
export function useDictation(
  field: RefObject<HTMLTextAreaElement>,
  value: string,
  onInput: (text: string) => void,
  scope?: string,
): Dictation {
  const api = useContext(ClientContext);
  const platform = usePlatform();
  const node = useNodeDictation(api);
  const [state, setState] = useState<DictationState>({
    recording: false,
    working: false,
    problem: undefined,
  });
  const [pushKey, setPushKey] = useState(readPushKey);
  const latest = useRef({ value, onInput, api, node, platform });
  latest.current = { value, onInput, api, node, platform };

  // One controller for the life of the field: it reads what changes (the draft, the node's word) through `latest`.
  const control = useRef<ControllerOf | undefined>(undefined);
  if (control.current === undefined) {
    control.current = createDictation({
      get api() {
        return latest.current.api;
      },
      open: (onBlock) => openMicrophone(browserAudio(), onBlock),
      explain: (error) => micError(error, latest.current.platform.micHelp).message,
      field: {
        value: () => latest.current.value,
        selection: () => {
          const el = field.current;
          return el === null ? undefined : { start: el.selectionStart, end: el.selectionEnd };
        },
        put: (text, cursor) => {
          latest.current.onInput(text);
          // The cursor goes after the text, once the field shows it.
          requestAnimationFrame(() => {
            field.current?.focus();
            field.current?.setSelectionRange(cursor, cursor);
          });
        },
      },
      isSetUp: () => latest.current.node.setUp,
      maxSeconds: () => latest.current.node.maxSeconds,
      now: Date.now,
      notify: setState,
    });
  }
  const ctl = control.current;

  useEffect(() => {
    const sync = () => setPushKey(readPushKey());
    window.addEventListener(KEY_EVENT, sync);
    return () => window.removeEventListener(KEY_EVENT, sync);
  }, []);

  // A recording ends with the field: nothing keeps the microphone open behind a screen that is gone.
  // The same box serves another manager or worker when the person moves on: the recording does not go along (`scope`).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `scope` is the trigger, not a value the effect reads
  useEffect(() => () => ctl.cancel(), [ctl, scope]);

  // The push-to-talk key and Esc, in the field itself: they work where the person writes and nowhere else.
  useEffect(() => {
    const el = field.current;
    if (el === null) return;
    const lastOf = (combo: string) => combo.split("+").pop() ?? "";
    const keyName = (e: KeyboardEvent) =>
      e.key === " " ? "Space" : e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const onDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && ctl.state().recording) {
        e.preventDefault();
        ctl.cancel();
        return;
      }
      if (comboOf(e) !== pushKey) return;
      e.preventDefault();
      if (!e.repeat) ctl.down();
    };
    const onUp = (e: KeyboardEvent) => {
      if (keyName(e) === lastOf(pushKey)) ctl.up({ key: true });
    };
    el.addEventListener("keydown", onDown);
    el.addEventListener("keyup", onUp);
    return () => {
      el.removeEventListener("keydown", onDown);
      el.removeEventListener("keyup", onUp);
    };
  }, [ctl, field, pushKey]);

  return {
    shown: node.shown,
    setUp: node.setUp,
    recording: state.recording,
    working: state.working,
    problem: state.problem,
    level: ctl.level,
    pushKey,
    down: ctl.down,
    up: ctl.up,
    cancel: ctl.cancel,
    dismiss: ctl.dismiss,
  };
}

type ControllerOf = ReturnType<typeof createDictation>;

/** The browser's microphone, as a recording takes it: 16 kHz mono, with the browser's own noise handling. */
function browserAudio(): AudioEnvironment {
  return {
    async getUserMedia() {
      if (typeof navigator.mediaDevices?.getUserMedia !== "function") throw "unavailable";
      return navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    },
    tap(stream, onBlock) {
      const ctx = new AudioContext({ sampleRate: DICTATION_RATE });
      try {
        const input = ctx.createMediaStreamSource(stream as MediaStream);
        // A ScriptProcessor needs no module file: the page's policy allows no worklet from a blob.
        const tap = ctx.createScriptProcessor(2048, 1, 1);
        const silent = ctx.createGain();
        silent.gain.value = 0;
        tap.onaudioprocess = (ev) => onBlock(ev.inputBuffer.getChannelData(0));
        input.connect(tap);
        tap.connect(silent);
        silent.connect(ctx.destination);
        return {
          close() {
            tap.onaudioprocess = null;
            void ctx.close().catch(() => undefined);
          },
        };
      } catch (error) {
        void ctx.close().catch(() => undefined);
        throw error;
      }
    },
  };
}

function MicIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      aria-hidden="true"
    >
      <rect x="6" y="2" width="4" height="7" rx="2" />
      <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2" stroke-linecap="round" />
    </svg>
  );
}

/**
 * The button: a click switches the recording on and a second click ends it; held longer than a moment it is
 * push-to-talk and ends when it is let go (`pressUp`). A keyboard press of the button is a click.
 */
export function DictationButton(props: { id: string; dictation: Dictation; disabled?: boolean }) {
  const d = props.dictation;
  if (!d.shown) return null;
  const title = d.recording
    ? "End the dictation (or let go)"
    : d.working
      ? "Turning the recording into text…"
      : `Dictate: click to start and stop, or hold (${comboWords(d.pushKey)} in the field)`;
  return (
    <button
      type="button"
      id={props.id}
      class={`ws-mic dict${d.recording ? " on" : ""}${d.setUp ? "" : " off"}${d.working ? " busy" : ""}`}
      aria-pressed={d.recording}
      aria-label={d.recording ? "End the dictation" : "Dictate"}
      title={title}
      disabled={props.disabled === true || d.working}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
        d.down();
      }}
      onPointerUp={() => d.up()}
      onPointerCancel={() => d.cancel()}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (!e.repeat) d.down();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          d.up();
        }
      }}
    >
      <MicIcon />
    </button>
  );
}

/** The bar over the field while the person records: how loud they are, so they see the microphone hears them. */
export function LevelBar(props: { dictation: Dictation }) {
  const d = props.dictation;
  const fill = useRef<HTMLSpanElement>(null);
  const [seconds, setSeconds] = useState(0);
  const recording = d.recording;
  const level = d.level;
  useEffect(() => {
    if (!recording) {
      if (fill.current) fill.current.style.transform = "scaleX(0)";
      return;
    }
    const startedAt = Date.now();
    setSeconds(0);
    const clock = setInterval(() => setSeconds(Math.floor((Date.now() - startedAt) / 1000)), 500);
    let shown = 0;
    let frame = requestAnimationFrame(function step() {
      shown = smoothLevel(shown, level.current);
      if (fill.current) fill.current.style.transform = `scaleX(${shown})`;
      frame = requestAnimationFrame(step);
    });
    return () => {
      clearInterval(clock);
      cancelAnimationFrame(frame);
    };
  }, [recording, level]);
  if (!d.recording && !d.working && d.problem === undefined) return null;
  if (d.problem !== undefined && !d.recording && !d.working) {
    return (
      <div class="ws-dict-row ws-dict-problem" role="alert">
        <span>{d.problem}</span>
        {!d.setUp ? (
          <a href={hashOf({ kind: "readiness", section: "voice" })} onClick={d.dismiss}>
            Set up
          </a>
        ) : null}
        <button type="button" class="ws-dict-x" aria-label="Dismiss" onClick={d.dismiss}>
          ×
        </button>
      </div>
    );
  }
  return (
    <div class="ws-dict-row" role="status">
      {d.recording ? (
        <>
          <span class="ws-dict-rec">Recording</span>
          <span class="ws-dict-level" aria-hidden="true">
            <span class="ws-dict-fill" ref={fill} />
          </span>
          <span class="ws-dict-clock">
            {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
          </span>
        </>
      ) : (
        <span class="ws-dict-rec">Turning it into text…</span>
      )}
    </div>
  );
}
