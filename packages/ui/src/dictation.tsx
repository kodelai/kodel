/** @jsxImportSource preact */
/**
 * Dictation into the message field of a manager, a worker or a new session (`docs/voice.md`, "Dictation"): the
 * microphone button, the wave of the person's voice while it records, and the text that lands in the field. The
 * recording is kept in the window and goes to the node in chunks when the person stops; the text is put where the
 * cursor stands. Nothing here sends: the field's own Send does, also when it is pressed during a recording.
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
  HIDDEN_EVENT,
  KEY_EVENT,
  readDictationHidden,
  readPushKey,
  smoothLevel,
  writeDictationHidden,
} from "./dictation-model";
import { micError } from "./voice-model";
import { hashOf } from "./workspace-model";

/** The longest recording a node that does not say otherwise takes, in seconds. */
const DEFAULT_MAX_S = 120;

export interface Dictation {
  /** The node was reached and this device does not hide the button: the button is shown. */
  shown: boolean;
  /** An engine is chosen and can run; without it a press says where to set it up. */
  setUp: boolean;
  recording: boolean;
  /** The recording is with the node, which turns it into text. */
  working: boolean;
  /** What went wrong, in words that say what to do. */
  problem: string | undefined;
  /** Something to know that is not a failure (the recording reached its limit). */
  notice: string | undefined;
  level: { current: number };
  pushKey: string;
  down(): void;
  up(options?: { key?: boolean }): void;
  /** Stops and puts the text in the field; true once a text was put there. */
  end(): Promise<boolean>;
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
  const [hidden, setHidden] = useState(readDictationHidden);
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
    const syncHidden = () => setHidden(readDictationHidden());
    window.addEventListener(KEY_EVENT, sync);
    window.addEventListener(HIDDEN_EVENT, syncHidden);
    return () => {
      window.removeEventListener(KEY_EVENT, sync);
      window.removeEventListener(HIDDEN_EVENT, syncHidden);
    };
  }, []);

  // A recording ends with the field: nothing keeps the microphone open behind a screen that is gone.
  // The same box serves another manager or worker when the person moves on: the recording does not go along (`scope`).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `scope` is the trigger, not a value the effect reads
  useEffect(() => () => ctl.cancel(), [ctl, scope]);

  // The push-to-talk key starts a recording in the field itself: it works where the person writes and nowhere else.
  // Its release is heard on the whole page from that press on: the field folds away while it records, and the key may
  // be let go while the microphone is still opening (the browser's prompt), before the recording has begun.
  const keyHeld = useRef(false);
  useEffect(() => {
    const el = field.current;
    if (el === null) return;
    const lastOf = (combo: string) => combo.split("+").pop() ?? "";
    const keyName = (e: KeyboardEvent) =>
      e.key === " " ? "Space" : e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const onDown = (e: KeyboardEvent) => {
      if (comboOf(e) !== pushKey || ctl.state().recording) return;
      e.preventDefault();
      if (e.repeat) return;
      keyHeld.current = true;
      ctl.down();
    };
    const onUp = (e: KeyboardEvent) => {
      if (!keyHeld.current || keyName(e) !== lastOf(pushKey)) return;
      keyHeld.current = false;
      ctl.up({ key: true });
    };
    el.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp, true);
    return () => {
      el.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp, true);
    };
  }, [ctl, field, pushKey]);

  // While it records the field is folded away under the wave, so the keys that end it are heard on the whole page:
  // Esc stops it and puts the text in, a press of the push-to-talk key ends a recording a click left on.
  const recording = state.recording;
  useEffect(() => {
    if (!recording) return;
    const onDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        void ctl.end();
        return;
      }
      if (comboOf(e) !== pushKey) return;
      e.preventDefault();
      if (e.repeat) return;
      keyHeld.current = true;
      ctl.down();
    };
    window.addEventListener("keydown", onDown, true);
    return () => window.removeEventListener("keydown", onDown, true);
  }, [ctl, recording, pushKey]);

  return {
    shown: node.shown && !hidden,
    setUp: node.setUp,
    recording: state.recording,
    working: state.working,
    problem: state.problem,
    notice: state.notice,
    level: ctl.level,
    pushKey,
    down: ctl.down,
    up: ctl.up,
    end: ctl.end,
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

function StopIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="4.5" y="4.5" width="7" height="7" rx="1.5" fill="currentColor" />
    </svg>
  );
}

/**
 * The button: a click switches the recording on and a second click ends it with the text in the field; held longer
 * than a moment it is push-to-talk and ends when it is let go (`pressUp`). While it records it is the Stop button, in
 * the same place, so a held press is let go on the button it started on. A keyboard press of the button is a click.
 * A press that cannot record (nothing set up, a microphone that does not open, an engine that failed) opens a small
 * window over the button, as the voice's does.
 */
export function DictationButton(props: { id: string; dictation: Dictation; disabled?: boolean }) {
  const d = props.dictation;
  const box = useRef<HTMLSpanElement>(null);
  const pop = (d.problem !== undefined || d.notice !== undefined) && !d.recording && !d.working;
  useEffect(() => {
    if (!pop) return;
    const outside = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) d.dismiss();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") d.dismiss();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", key);
    };
  }, [pop, d.dismiss]);
  if (!d.shown) return null;
  const title = d.recording
    ? "Stop dictation (Esc)"
    : d.working
      ? "Turning the recording into text…"
      : `Dictate (hold ${comboWords(d.pushKey)})`;
  return (
    <span class="ws-mic-box" ref={box}>
      <button
        type="button"
        id={props.id}
        class={`ws-mic dict${d.recording ? " on" : ""}${d.setUp ? "" : " off"}${d.working ? " busy" : ""}`}
        aria-pressed={d.recording}
        aria-label={d.recording ? "Stop dictation" : "Dictate"}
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
        {d.recording ? <StopIcon /> : d.working ? <span class="ws-dict-spin" /> : <MicIcon />}
      </button>
      {pop ? (
        <div class="ws-mic-pop" role="dialog" aria-label="Dictation">
          {!d.setUp ? (
            <>
              <b>Dictation isn't set up</b>
              <p>Add a dictation provider in the node's settings to dictate into this field.</p>
              <div class="ws-mic-pop-acts">
                <a
                  class="ws-btn primary"
                  href={hashOf({ kind: "readiness", section: "voice" })}
                  onClick={d.dismiss}
                >
                  Set up dictation
                </a>
                <button
                  type="button"
                  class="ws-btn"
                  onClick={() => {
                    d.dismiss();
                    writeDictationHidden(true);
                  }}
                >
                  Hide button
                </button>
              </div>
            </>
          ) : d.problem === undefined ? (
            <>
              <b>Recording ended at the limit</b>
              <p>{d.notice}</p>
              <div class="ws-mic-pop-acts">
                <span />
                <button type="button" class="ws-btn" onClick={d.dismiss}>
                  Dismiss
                </button>
              </div>
            </>
          ) : (
            <>
              <b>Dictation didn't work</b>
              <p>{d.problem}</p>
              <div class="ws-mic-pop-acts">
                <a
                  class="ws-btn"
                  href={hashOf({ kind: "readiness", section: "voice" })}
                  onClick={d.dismiss}
                >
                  Settings
                </a>
                <button type="button" class="ws-btn" onClick={d.dismiss}>
                  Dismiss
                </button>
              </div>
            </>
          )}
        </div>
      ) : null}
    </span>
  );
}

/** How many bars the wave keeps, and how often a new one comes in from the right. */
const WAVE_BARS = 96;
const WAVE_STEP_MS = 50;

/**
 * The wave of the recording, in the place of the field: a bar a moment, coming in from the right, as tall as the
 * person was loud; where nothing was said yet it is a dotted line.
 */
export function DictationWave(props: { dictation: Dictation }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const level = props.dictation.level;
  const recording = props.dictation.recording;
  useEffect(() => {
    if (!recording) return;
    const bars: number[] = [];
    let shown = 0;
    let last = 0;
    let frame = requestAnimationFrame(function step(now) {
      shown = smoothLevel(shown, level.current);
      if (now - last >= WAVE_STEP_MS) {
        last = now;
        bars.push(shown);
        if (bars.length > WAVE_BARS) bars.shift();
        draw(canvas.current, bars);
      }
      frame = requestAnimationFrame(step);
    });
    draw(canvas.current, bars);
    return () => cancelAnimationFrame(frame);
  }, [recording, level]);
  return <canvas class="ws-dict-wave" ref={canvas} role="img" aria-label="Recording" />;
}

function draw(el: HTMLCanvasElement | null, bars: number[]) {
  if (el === null) return;
  const ratio = window.devicePixelRatio || 1;
  const width = el.clientWidth;
  const height = el.clientHeight;
  if (el.width !== Math.round(width * ratio) || el.height !== Math.round(height * ratio)) {
    el.width = Math.round(width * ratio);
    el.height = Math.round(height * ratio);
  }
  const ctx = el.getContext("2d");
  if (ctx === null) return;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = getComputedStyle(el).color;
  const pitch = 4;
  const bar = 2;
  const middle = height / 2;
  const slots = Math.floor(width / pitch);
  for (let i = 0; i < slots; i++) {
    // The newest bar is at the right edge; older ones move left.
    const value = bars[bars.length - slots + i];
    const x = i * pitch;
    if (value === undefined || value < 0.04) {
      ctx.fillRect(x, middle - 0.5, bar, 1);
      continue;
    }
    const h = Math.max(2, Math.min(height, value * height * 1.6));
    ctx.fillRect(x, middle - h / 2, bar, h);
  }
}
