/**
 * Dictation into the message field, apart from the screen (`dictation.tsx`, `docs/voice.md`): how loud the person is,
 * how a press of the button or the key becomes a recording, where the text goes in the field and which key may be
 * the push-to-talk key.
 */

/** The audio rate the node takes for dictation (`DICTATION_SAMPLE_RATE` of the node). */
export const DICTATION_RATE = 16_000;
/** What one chunk may hold, in bytes of PCM16: its base64 stays under the node's limit of a body. */
export const DICTATION_CHUNK_BYTES = 32 * 1024;
/** A press held longer than this is push-to-talk; a shorter one switches the recording on until the next press. */
export const HOLD_MS = 400;

/** How loud one block of samples is, 0 to 1: the root of the mean square, scaled up as speech is quiet. */
export function rmsLevel(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += (samples[i] ?? 0) ** 2;
  return Math.min(1, Math.sqrt(sum / samples.length) * 6);
}

/** Up at once, down slowly: a word shows whole. */
export const smoothLevel = (shown: number, now: number): number => Math.max(now, shown * 0.85);

/** Float samples as PCM16 little-endian. */
export function floatToPcm16(input: ArrayLike<number>): Uint8Array {
  const out = new DataView(new ArrayBuffer(input.length * 2));
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i] ?? 0));
    out.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(out.buffer);
}

/** Bytes as base64, in pieces so that a long chunk does not overflow the call stack. */
export function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** A byte stream cut into chunks the node accepts. */
export function chunksOf(bytes: Uint8Array, size = DICTATION_CHUNK_BYTES): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += size) out.push(bytes.subarray(at, at + size));
  return out;
}

/** Where a press stands. `pending`: the recording started and it is not known yet whether the press is held. */
export type PressMode = "idle" | "pending" | "toggle" | "hold";
export interface PressState {
  mode: PressMode;
  downAt?: number;
}
/** What the screen does after an event: start the recording, stop it and ask for the text, or throw it away. */
export type PressEffect = "start" | "stop" | "cancel" | undefined;

export const IDLE: PressState = { mode: "idle" };

/** A press of the button or the key goes down: starts a recording, or ends one the last press left on. */
export function pressDown(
  state: PressState,
  at: number,
): { state: PressState; effect: PressEffect } {
  if (state.mode === "idle") return { state: { mode: "pending", downAt: at }, effect: "start" };
  if (state.mode === "toggle") return { state: IDLE, effect: "stop" };
  // A key repeats while it is held: the repeats change nothing.
  return { state, effect: undefined };
}

/**
 * The press is let go: held long enough it ends the recording (push-to-talk), else the recording stays on. The
 * push-to-talk key is always push-to-talk (`pure`): letting it go ends the recording however short the press was.
 */
export function pressUp(
  state: PressState,
  at: number,
  pure = false,
): { state: PressState; effect: PressEffect } {
  if (state.mode !== "pending") return { state, effect: undefined };
  if (pure || at - (state.downAt ?? at) >= HOLD_MS) return { state: IDLE, effect: "stop" };
  return { state: { mode: "toggle" }, effect: undefined };
}

/** Esc, or the field going away: the recording is thrown away and nothing goes in the field. */
export function pressCancel(state: PressState): { state: PressState; effect: PressEffect } {
  return state.mode === "idle" ? { state, effect: undefined } : { state: IDLE, effect: "cancel" };
}

/** The text put into the field where the cursor stands (or over what is selected), with spaces kept apart. */
export function insertText(
  value: string,
  start: number,
  end: number,
  text: string,
): { value: string; cursor: number } {
  const added = text.trim();
  if (added === "") return { value, cursor: end };
  const before = value.slice(0, start);
  const after = value.slice(end);
  const lead = before !== "" && !/\s$/.test(before) ? " " : "";
  const tail = after !== "" && !/^\s/.test(after) ? " " : "";
  const next = `${before}${lead}${added}${tail}${after}`;
  return { value: next, cursor: before.length + lead.length + added.length };
}

/** The push-to-talk key, as "Control+Space": modifiers in a fixed order, then the key. */
export const DEFAULT_PUSH_KEY = "Control+Space";

const MODIFIERS = ["Control", "Alt", "Shift", "Meta"] as const;
/** What the system or the browser takes: a key that is one of these cannot start a recording. */
const TAKEN = new Set([
  "Control+c",
  "Control+v",
  "Control+x",
  "Control+a",
  "Control+z",
  "Control+y",
  "Control+w",
  "Control+t",
  "Control+r",
  "Control+l",
  "Meta+c",
  "Meta+v",
  "Meta+x",
  "Meta+a",
  "Meta+z",
  "Meta+w",
  "Meta+t",
  "Meta+r",
  "Meta+q",
  "Alt+F4",
]);
const BARE_OK = new Set(["F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12"]);

/** The key as `Control+Space` from a keyboard event; `Space` is the key's name, not " ". */
export function comboOf(
  e: Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">,
): string {
  const mods = [
    e.ctrlKey ? "Control" : "",
    e.altKey ? "Alt" : "",
    e.shiftKey ? "Shift" : "",
    e.metaKey ? "Meta" : "",
  ].filter(Boolean);
  const key = e.key === " " ? "Space" : e.key.length === 1 ? e.key.toLowerCase() : e.key;
  return MODIFIERS.some((m) => m === key) ? mods.join("+") : [...mods, key].join("+");
}

/** Why a combination cannot be the push-to-talk key, or `undefined` when it can. */
export function pushKeyProblem(combo: string): string | undefined {
  const parts = combo.split("+");
  const key = parts[parts.length - 1] ?? "";
  const mods = parts.slice(0, -1);
  if (key === "" || MODIFIERS.some((m) => m === key))
    return "Press the key together with Ctrl, Alt or ⌘, not a modifier alone.";
  if (["Enter", "Escape", "Tab", "Backspace", "Delete"].includes(key))
    return `${key} is used in the field: choose another key.`;
  if (mods.length === 0 && !BARE_OK.has(key))
    return "A key with no Ctrl, Alt or ⌘ would be typed into the field: add one, or use a function key.";
  if (TAKEN.has(combo))
    return `${combo.replace("Control", "Ctrl")} is taken by the system or the browser.`;
  return undefined;
}

/** Whether a keyboard event is the push-to-talk key. */
export const isPushKey = (
  e: Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">,
  combo: string,
): boolean => comboOf(e) === combo;

/** The combination in words for a button's title: `Control+Space` as `Ctrl+Space`. */
export const comboWords = (combo: string): string =>
  combo.replace("Control", "Ctrl").replace("Meta", "⌘");

const KEY_STORE = "kodel.dictation.key";
export const KEY_EVENT = "kodel:dictation-key";

/** The push-to-talk key of this device. */
export function readPushKey(storage: Pick<Storage, "getItem"> | undefined = safeStorage()): string {
  const kept = storage?.getItem(KEY_STORE);
  return kept && pushKeyProblem(kept) === undefined ? kept : DEFAULT_PUSH_KEY;
}

/** Keeps the key, or forgets it (`undefined`: back to the default); a combination that cannot be one is refused. */
export function writePushKey(
  combo: string | undefined,
  storage: Pick<Storage, "setItem" | "removeItem"> | undefined = safeStorage(),
): string | undefined {
  if (combo === undefined || combo === DEFAULT_PUSH_KEY) storage?.removeItem(KEY_STORE);
  else {
    const problem = pushKeyProblem(combo);
    if (problem !== undefined) return problem;
    storage?.setItem(KEY_STORE, combo);
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(KEY_EVENT));
  return undefined;
}

const HIDDEN_STORE = "kodel.dictation.hidden";
export const HIDDEN_EVENT = "kodel:dictation-hidden";

/** Whether this device hides the dictation button. */
export function readDictationHidden(
  storage: Pick<Storage, "getItem"> | undefined = safeStorage(),
): boolean {
  return storage?.getItem(HIDDEN_STORE) === "1";
}

export function writeDictationHidden(
  hidden: boolean,
  storage: Pick<Storage, "setItem" | "removeItem"> | undefined = safeStorage(),
): void {
  if (hidden) storage?.setItem(HIDDEN_STORE, "1");
  else storage?.removeItem(HIDDEN_STORE);
  if (typeof window !== "undefined") window.dispatchEvent(new Event(HIDDEN_EVENT));
}

function safeStorage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/** What `dictate` needs of the node's client. */
export interface DictationApi {
  dictationStart(language?: string): Promise<{ id: string }>;
  dictationAudio(id: string, pcm: string): Promise<unknown>;
  dictationFinish(id: string): Promise<{ text: string }>;
  dictationCancel(id: string): Promise<unknown>;
}

/**
 * A recording to text: opened on the node, sent in chunks, ended. On a failure the recording on the node is dropped and
 * the error goes up; nothing was put anywhere, so the person's draft is as it was.
 */
export async function dictate(api: DictationApi, pcm: Uint8Array): Promise<string> {
  let id: string | undefined;
  try {
    id = (await api.dictationStart()).id;
    for (const chunk of chunksOf(pcm)) await api.dictationAudio(id, toBase64(chunk));
    const { text } = await api.dictationFinish(id);
    id = undefined;
    return text;
  } catch (error) {
    if (id !== undefined) void api.dictationCancel(id).catch(() => undefined);
    throw error;
  }
}
