/**
 * What the live screen of a plugin's sidecar shows (`live-screen.tsx`): its state as the messages of the node fold it,
 * where a click lands on the frame, and which keys go as keys. Pure.
 */
import type {
  ScreenDialog,
  ScreenHolder,
  ScreenIn,
  ScreenOut,
  ScreenPage,
} from "@kodel-ai/pipeline-core";

export type { ScreenIn, ScreenOut };

/** What the window shows of a screen, apart from its frame. */
export interface ScreenView {
  holder: ScreenHolder;
  pages: ScreenPage[];
  active: string;
  dialog: ScreenDialog | null;
  busy: string | null;
  handoff: string | null;
  /** How long the person's lease lasts without input. */
  idle_s?: number;
  /** The screen went away (its sidecar stopped). */
  closed?: string;
  /** What the last "Remember sign-in" did. */
  login?: { domain: string; saved: boolean; reason?: string };
}

export const EMPTY_SCREEN: ScreenView = {
  holder: "agent",
  pages: [],
  active: "",
  dialog: null,
  busy: null,
  handoff: null,
};

/** The view after one message of the node (a frame is the caller's). */
export function applyScreenOut(v: ScreenView, msg: ScreenOut): ScreenView {
  switch (msg.t) {
    case "state":
      return {
        holder: msg.holder,
        pages: msg.pages,
        active: msg.active,
        dialog: msg.dialog,
        busy: msg.busy,
        handoff: msg.handoff,
      };
    case "pages": {
      const { closed: _closed, ...rest } = v;
      return { ...rest, pages: msg.list, active: msg.active };
    }
    case "dialog":
      return { ...v, dialog: msg.dialog };
    case "busy":
      return { ...v, busy: msg.text };
    case "lease": {
      const { idle_s: _idle, ...rest } = v;
      return msg.idle_s === undefined
        ? { ...rest, holder: msg.holder }
        : { ...rest, holder: msg.holder, idle_s: msg.idle_s };
    }
    case "handoff":
      return { ...v, handoff: msg.reason };
    case "closed":
      return { ...v, pages: [], active: "", dialog: null, busy: null, closed: msg.reason };
    case "login":
      return {
        ...v,
        login: {
          domain: msg.domain,
          saved: msg.saved,
          ...(msg.reason === undefined ? {} : { reason: msg.reason }),
        },
      };
    default:
      return v;
  }
}

/**
 * Where a pointer event lands in the frame's own pixels, given how the picture is drawn inside its box (scaled to fit,
 * centered: `object-fit: contain`); `undefined` outside the picture.
 */
export function screenPoint(
  e: { clientX: number; clientY: number },
  box: { getBoundingClientRect(): { left: number; top: number; width: number; height: number } },
  frame: { w: number; h: number },
): { x: number; y: number } | undefined {
  const r = box.getBoundingClientRect();
  if (frame.w <= 0 || frame.h <= 0 || r.width <= 0 || r.height <= 0) return undefined;
  const scale = Math.min(r.width / frame.w, r.height / frame.h);
  const drawnW = frame.w * scale;
  const drawnH = frame.h * scale;
  const left = r.left + (r.width - drawnW) / 2;
  const top = r.top + (r.height - drawnH) / 2;
  const x = Math.round((e.clientX - left) / scale);
  const y = Math.round((e.clientY - top) / scale);
  if (x < 0 || y < 0 || x >= frame.w || y >= frame.h) return undefined;
  return { x, y };
}

/** Keys that edit or move go to the screen as keys; a character goes as text, through the field's `input`. */
const KEYS = new Set([
  "Enter",
  "Backspace",
  "Delete",
  "Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

/** The key a keydown sends as a key, with its modifiers; `undefined` for one that types a character. */
export function keyOf(e: {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
}): { key: string; mods: ("alt" | "ctrl" | "meta" | "shift")[] } | undefined {
  if (e.isComposing === true) return undefined;
  const mods: ("alt" | "ctrl" | "meta" | "shift")[] = [];
  if (e.altKey) mods.push("alt");
  if (e.ctrlKey) mods.push("ctrl");
  if (e.metaKey) mods.push("meta");
  if (e.shiftKey) mods.push("shift");
  // A shortcut (⌘A, Ctrl+C) is a key; a paste (⌘V) is the field's text, so it is left to the field.
  const shortcut = (e.ctrlKey || e.metaKey) && e.key.length === 1 && e.key.toLowerCase() !== "v";
  if (KEYS.has(e.key) || shortcut) return { key: e.key, mods };
  return undefined;
}

/** The path of the screen of a run's agent, or of a session started by hand, on the node. */
export function screenPath(
  where: { project: string; run: string } | { project: string; worker: string },
  plugin: string,
): string {
  const p = encodeURIComponent(where.project);
  return "run" in where
    ? `/v1/projects/${p}/runs/${encodeURIComponent(where.run)}/agent/screen/${encodeURIComponent(plugin)}`
    : `/v1/projects/${p}/workers/${encodeURIComponent(where.worker)}/screen/${encodeURIComponent(plugin)}`;
}
