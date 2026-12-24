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
  /** A workspace's screen: its sessions share it, one driver a page. */
  shared?: true;
  /** The session whose agent asked (`handoff`), in a workspace's screen. */
  handoffSession?: string;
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
        ...(msg.shared === true ? { shared: true as const } : {}),
        ...(msg.handoff_session === undefined ? {} : { handoffSession: msg.handoff_session }),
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
    case "handoff": {
      const { handoffSession: _was, ...rest } = v;
      return msg.reason !== null && msg.session !== undefined
        ? { ...rest, handoff: msg.reason, handoffSession: msg.session }
        : { ...rest, handoff: msg.reason };
    }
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
export function screenPath(where: ScreenWhere, plugin: string): string {
  const parts =
    "run" in where
      ? ["v1", "projects", where.project, "runs", where.run, "agent", "screen", plugin]
      : "worker" in where
        ? ["v1", "projects", where.project, "workers", where.worker, "screen", plugin]
        : ["v1", "projects", where.project, "workspaces", where.workspace, "screen", plugin];
  return `/${parts.map(encodeURIComponent).join("/")}`;
}

/**
 * Whose screen: a run's agent, a session started by hand, or a workspace (`run:<id>`, `session:<wid>`), whose browser
 * its sessions share and which runs without any.
 */
export type ScreenWhere =
  | { project: string; run: string }
  | { project: string; worker: string }
  | { project: string; workspace: string };

/** A screen's panel (`kind: "screen"` of the panels): whose it is, the plugin, the title it is shown with. */
export interface ScreenRef {
  where: ScreenWhere;
  plugin: string;
  title: string;
}

const SCREEN_SEP = "\u001f";

/** The id of a screen's panel: one screen is one panel. */
export function screenWinId(r: ScreenRef): string {
  const [kind, id] =
    "run" in r.where
      ? ["run", r.where.run]
      : "worker" in r.where
        ? ["worker", r.where.worker]
        : ["workspace", r.where.workspace];
  return [kind, id, r.plugin, r.title].join(SCREEN_SEP);
}

/** The screen a panel's id names, in its project; none for an id that is not one. */
export function screenRefOf(id: string, project: string): ScreenRef | undefined {
  const [kind, of, plugin, title, ...rest] = id.split(SCREEN_SEP);
  if (!of || !plugin || title === undefined || rest.length > 0) return undefined;
  if (kind === "run") return { where: { project, run: of }, plugin, title };
  if (kind === "worker") return { where: { project, worker: of }, plugin, title };
  if (kind === "workspace") return { where: { project, workspace: of }, plugin, title };
  return undefined;
}

/** Opens a screen's panel, or shows the one open (`workspace.tsx` listens). */
export const SCREEN_WINDOW_EVENT = "kodel:screen-window";
export interface ScreenWindowDetail {
  project: string;
  id: string;
  /** In a panel of its own, beside the one it was opened from (not inside it). */
  apart?: boolean;
}

export function openScreenWindow(r: ScreenRef, o: { apart?: boolean } = {}): void {
  window.dispatchEvent(
    new CustomEvent<ScreenWindowDetail>(SCREEN_WINDOW_EVENT, {
      detail: {
        project: r.where.project,
        id: screenWinId(r),
        ...(o.apart === true ? { apart: true } : {}),
      },
    }),
  );
}

/**
 * Who may use the page shown. A session's browser is its agent's: the person takes it over first (Take control). In a
 * workspace's browser only an agent's page is taken over; a page of nobody's, or none yet, is the person's at once.
 */
export function screenAccess(
  v: ScreenView,
  conn: "connecting" | "open" | "closed",
): { driving: boolean; agents: boolean; free: boolean } {
  const driving = v.holder === "person";
  const shared = v.shared === true;
  const active = v.pages.find((p) => p.id === v.active);
  const agents = !shared || active?.owner !== undefined;
  return { driving, agents, free: conn === "open" && shared && !driving && !agents };
}

/** The words of a screen's status line: who drives and what happens now. */
export function screenStatusWords(
  v: ScreenView,
  conn: "connecting" | "open" | "closed",
): { word: string; tone: "off" | "on" | "you" | "ask"; detail?: string } {
  if (conn !== "open") return { word: conn === "closed" ? "Stopped" : "Connecting", tone: "off" };
  if (v.holder === "person") return { word: "You drive", tone: "you" };
  if (v.handoff !== null) return { word: "Needs you", tone: "ask", detail: v.handoff };
  if (v.busy !== null) return { word: "Agent", tone: "on", detail: v.busy };
  const page = v.pages.find((p) => p.id === v.active);
  const host = page?.url === undefined ? undefined : hostOf(page.url);
  return host === undefined
    ? { word: "Idle", tone: "on" }
    : { word: "Idle", tone: "on", detail: host };
}

function hostOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.host : undefined;
  } catch {
    return undefined;
  }
}
