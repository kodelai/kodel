/**
 * What dictation does, apart from the screen (`dictation.tsx`, `docs/voice.md`): a press becomes a recording, the
 * recording becomes text on the node, the text goes into the field. Every outside thing (the microphone, the node, the
 * field, the clock) is handed in, so the whole path runs in a test as it runs in the window. Nothing here can send a
 * message: the field's own send button is the only way a message goes.
 */
import {
  DICTATION_RATE,
  type DictationApi,
  dictate,
  floatToPcm16,
  IDLE,
  insertText,
  type PressEffect,
  type PressState,
  pressCancel,
  pressDown,
  pressUp,
  rmsLevel,
} from "./dictation-model";

/** A microphone that is open: it calls `onBlock` with samples until it is stopped. */
export interface OpenMicrophone {
  stop(): void;
}

/** The pieces of the browser that `openMicrophone` needs; a test hands in its own. */
export interface AudioEnvironment {
  getUserMedia(): Promise<{ getTracks(): { stop(): void }[] }>;
  /** Builds the graph that calls `onBlock`; throws when the browser cannot (a rate the device does not take). */
  tap(
    stream: { getTracks(): { stop(): void }[] },
    onBlock: (samples: Float32Array) => void,
  ): { close(): void };
}

/**
 * Opens the microphone and starts to hand out its blocks. When the audio graph cannot be built the microphone is let
 * go before the error goes up: a failed start never leaves it on.
 */
export async function openMicrophone(
  env: AudioEnvironment,
  onBlock: (samples: Float32Array) => void,
): Promise<OpenMicrophone> {
  const stream = await env.getUserMedia();
  let graph: { close(): void };
  try {
    graph = env.tap(stream, onBlock);
  } catch (error) {
    for (const track of stream.getTracks()) track.stop();
    throw error;
  }
  return {
    stop() {
      graph.close();
      for (const track of stream.getTracks()) track.stop();
    },
  };
}

export interface DictationState {
  recording: boolean;
  working: boolean;
  problem: string | undefined;
  /** Something to know that is not a failure: the recording reached its limit and was ended, its text still comes. */
  notice?: string | undefined;
}

export interface DictationDeps {
  api: DictationApi | undefined;
  /** Opens the microphone; its blocks go to `onBlock`. Rejects with what the browser said. */
  open(onBlock: (samples: Float32Array) => void): Promise<OpenMicrophone>;
  /** The error of the microphone in the person's words. */
  explain(error: unknown): string;
  /** The field the text goes into: the person's own draft, which only this puts text into. */
  field: {
    value(): string;
    selection(): { start: number; end: number } | undefined;
    put(value: string, cursor: number): void;
  };
  isSetUp(): boolean;
  maxSeconds(): number;
  now(): number;
  /** The state changed: the screen shows it. */
  notify(state: DictationState): void;
}

export interface Dictation {
  readonly level: { current: number };
  state(): DictationState;
  down(): void;
  /** `key`: the push-to-talk key was let go, which ends the recording however short the press was. */
  up(options?: { key?: boolean }): void;
  /**
   * Ends the recording and puts its text in the field (the Stop button, Esc, Send while recording): true once a text
   * was put there, false when there was nothing to put. Never sends: a Send that ends a recording sends the field itself.
   */
  end(): Promise<boolean>;
  cancel(): void;
  dismiss(): void;
}

const NOT_SET_UP = "Dictation isn't set up: add a dictation provider in Settings → Voice.";

export function createDictation(deps: DictationDeps): Dictation {
  const level = { current: 0 };
  let press: PressState = IDLE;
  let state: DictationState = { recording: false, working: false, problem: undefined };
  let mic: { stop(): Uint8Array; abort(): void } | undefined;
  const set = (change: Partial<DictationState>) => {
    state = { ...state, ...change };
    deps.notify(state);
  };

  let epoch = 0;
  const finish = async (pcm: Uint8Array): Promise<boolean> => {
    if (deps.api === undefined || pcm.length === 0) return false;
    const mine = epoch;
    set({ working: true });
    try {
      const text = await dictate(deps.api, pcm);
      if (mine !== epoch) return false;
      const current = deps.field.value();
      const at = deps.field.selection();
      const start = Math.min(at?.start ?? current.length, current.length);
      const end = Math.min(at?.end ?? current.length, current.length);
      const put = insertText(current, start, end, text);
      if (put.value !== current) {
        deps.field.put(put.value, put.cursor);
        return true;
      }
      if (text.trim() === "")
        set({ problem: "Nothing was heard: speak closer to the microphone and try again." });
      return false;
    } catch (error) {
      // The draft stays as it was: nothing was put in the field.
      set({ problem: error instanceof Error ? error.message : String(error) });
      return false;
    } finally {
      if (mine === epoch) set({ working: false });
    }
  };

  const stopAndSend = (): Promise<boolean> => {
    press = IDLE;
    const pcm = mic?.stop();
    return pcm === undefined ? Promise.resolve(false) : finish(pcm);
  };

  const begin = async () => {
    set({ problem: undefined, notice: undefined });
    if (!deps.isSetUp()) {
      press = IDLE;
      set({ problem: NOT_SET_UP });
      return;
    }
    const pieces: Uint8Array[] = [];
    let bytes = 0;
    let over = false;
    // One second short of the node's limit: a recording that reaches it is ended here and still fits.
    const limit = Math.max(1, deps.maxSeconds() - 1) * DICTATION_RATE * 2;
    let opened: OpenMicrophone;
    try {
      opened = await deps.open((samples) => {
        level.current = rmsLevel(samples);
        const piece = floatToPcm16(samples);
        pieces.push(piece);
        bytes += piece.length;
        if (!over && bytes >= limit) {
          over = true;
          set({
            notice: `Recordings last ${deps.maxSeconds()} seconds at most: this one was ended there and its text put in the field.`,
          });
          void stopAndSend();
        }
      });
    } catch (error) {
      press = IDLE;
      set({ problem: deps.explain(error) });
      return;
    }
    // The press was let go, or cancelled, while the microphone was asked for: nothing is recorded.
    if (press.mode === "idle") {
      opened.stop();
      return;
    }
    const release = () => {
      level.current = 0;
      opened.stop();
      mic = undefined;
      set({ recording: false });
    };
    mic = {
      stop() {
        release();
        const all = new Uint8Array(bytes);
        let at = 0;
        for (const p of pieces) {
          all.set(p, at);
          at += p.length;
        }
        return all;
      },
      abort: release,
    };
    set({ recording: true });
  };

  const apply = (next: { state: PressState; effect: PressEffect }) => {
    press = next.state;
    if (next.effect === "start") void begin();
    else if (next.effect === "stop") {
      if (mic === undefined) press = IDLE;
      else void stopAndSend();
    } else if (next.effect === "cancel") {
      mic?.abort();
      press = IDLE;
    }
  };

  return {
    level,
    state: () => state,
    down() {
      if (state.working) return;
      apply(pressDown(press, deps.now()));
    },
    up: (options) => apply(pressUp(press, deps.now(), options?.key === true)),
    end() {
      if (mic !== undefined) return stopAndSend();
      // The microphone is still being asked for: nothing was recorded, so nothing is kept.
      apply(pressCancel(press));
      return Promise.resolve(false);
    },
    cancel() {
      // What is with the node is dropped too: its text must not land in a field that is no longer this one.
      epoch++;
      if (state.working) set({ working: false });
      apply(pressCancel(press));
    },
    dismiss: () => set({ problem: undefined, notice: undefined }),
  };
}
