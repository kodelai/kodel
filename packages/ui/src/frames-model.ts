/**
 * The window's side of a plugin's frame (TASK-RDET part 3): what it accepts from a frame and how it holds it in
 * place. Every message is checked here before the window acts on it: its shape, its pace, the height it asks for,
 * the title it sets (narrow text, 60 signs, always beside the plugin's name). Pure.
 */
import { cleanRichText } from "@kodel-ai/pipeline-core";
import type { PlaceKind } from "@kodel-ai/pipeline-core/plugins";

/** The kit this window speaks: a page written for a newer one is not shown. */
export const KIT = 1;

export const FRAME_LIMITS = {
  /** Live frames on one page; more wait until one goes out of sight. */
  live: 12,
  /** Messages a frame may send in a second; past it the frame is unloaded. */
  messagesPerSecond: 50,
  /** A message larger than this unloads the frame. */
  messageBytes: 256 * 1024,
  title: 60,
} as const;

/** The height a place gives a frame at most (px); a panel takes what it has. */
export const MAX_HEIGHT: Record<PlaceKind, number> = {
  step_cards: 480,
  run_sections: 600,
  panels: 4_000,
};
export const MIN_HEIGHT = 24;

/** A message of a frame, checked. */
export type FrameMessage =
  | { t: "host" }
  | { t: "connect"; kit: number }
  | { t: "call"; id: number; tool: string; args: Record<string, unknown> }
  | { t: "open"; url: string }
  | { t: "title"; text: string }
  | { t: "hide" }
  | { t: "show" }
  | { t: "resize"; h: number }
  | { t: "size"; h: number };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A message as a frame sent it, or undefined when it is none of the bridge's. */
export function readFrameMessage(data: unknown): FrameMessage | undefined {
  if (!isRecord(data) || typeof data.t !== "string") return undefined;
  switch (data.t) {
    case "host":
    case "hide":
    case "show":
      return { t: data.t };
    case "connect":
      return typeof data.kit === "number" && Number.isInteger(data.kit)
        ? { t: "connect", kit: data.kit }
        : undefined;
    case "call":
      return typeof data.id === "number" &&
        Number.isSafeInteger(data.id) &&
        typeof data.tool === "string" &&
        /^[a-z][a-z0-9_]{0,63}$/.test(data.tool) &&
        isRecord(data.args)
        ? { t: "call", id: data.id, tool: data.tool, args: data.args }
        : undefined;
    case "open":
      return typeof data.url === "string" && data.url.length <= 2048
        ? { t: "open", url: data.url }
        : undefined;
    case "title":
      return typeof data.text === "string"
        ? { t: "title", text: data.text.slice(0, 1_000) }
        : undefined;
    case "resize":
    case "size":
      return typeof data.h === "number" && Number.isFinite(data.h)
        ? { t: data.t, h: data.h }
        : undefined;
    default:
      return undefined;
  }
}

/** The height a frame gets: what it asks for, between the least and its place's most. */
export function clampHeight(place: PlaceKind, h: number): number {
  if (!Number.isFinite(h)) return MIN_HEIGHT;
  return Math.round(Math.min(MAX_HEIGHT[place], Math.max(MIN_HEIGHT, h)));
}

/** A frame's title: narrow text of 60 signs; empty is none. The plugin's name is always shown beside it. */
export function frameTitle(text: string): string | undefined {
  const t = cleanRichText(text).trim();
  if (t === "") return undefined;
  return t.length > FRAME_LIMITS.title ? `${t.slice(0, FRAME_LIMITS.title - 1)}…` : t;
}

/** The pace of a frame's messages: false once it sent too many in a second or one too large. */
export class FramePace {
  private times: number[] = [];
  constructor(private readonly now: () => number = Date.now) {}
  ok(data: unknown): boolean {
    const at = this.now();
    this.times = this.times.filter((t) => at - t < 1_000);
    this.times.push(at);
    if (this.times.length > FRAME_LIMITS.messagesPerSecond) return false;
    try {
      return JSON.stringify(data).length <= FRAME_LIMITS.messageBytes;
    } catch {
      return false;
    }
  }
}

/** The live frames of the page: a frame takes a place before it loads and gives it back when it goes. */
export class FrameBudget {
  private live = new Set<object>();
  take(owner: object): boolean {
    if (this.live.has(owner)) return true;
    if (this.live.size >= FRAME_LIMITS.live) return false;
    this.live.add(owner);
    return true;
  }
  give(owner: object): void {
    this.live.delete(owner);
  }
  get size(): number {
    return this.live.size;
  }
}

/** The person's switch: plugin pages off on this device. */
export const VIEWS_OFF_KEY = "kodel.pluginViews";
export const viewsOff = (store: Pick<Storage, "getItem"> | undefined): boolean =>
  store?.getItem(VIEWS_OFF_KEY) === "off";

/**
 * WebKit runs a sandboxed frame in the window's own process: a page that loops would freeze the window, the gate's
 * buttons with it. There a frame loads only when the person opens it.
 */
export const framesOnlyOnOpen = (userAgent: string): boolean =>
  /AppleWebKit/.test(userAgent) && !/Chrome|Chromium|Edg\//.test(userAgent);
