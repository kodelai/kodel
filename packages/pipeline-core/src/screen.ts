/**
 * The live screen of a plugin's sidecar (docs/plans/browser_design.md, B and C; docs/plugins.md, "The screen"): what
 * goes between the screen of an agent's session (its sidecar, through the worker's server and the session's holder)
 * and a person's window (through the node), both ways. Pure: the shapes, their checks, the profiles of a viewer.
 *
 * - Out (to the window): frames, only while someone watches; the pages and the open dialog; what the agent does now;
 *   who drives the screen; the agent's request for the person.
 * - In (from the window): what is watched and how; a frame shown; the person's input, only while they drive; their
 *   answer to a dialog; taking the screen and giving it back.
 *
 * A message from a window is untrusted: it is checked here before anything acts on it (fail closed).
 */
import { z } from "zod/v3";

/** Who drives the screen now. */
export type ScreenHolder = "agent" | "person";

export const SCREEN_LIMITS = {
  /** A text the person types at once. */
  text: 4_000,
  /** A key's name (`Enter`, `a`, `ArrowLeft`). */
  key: 32,
  /** An address the person goes to. */
  url: 2_048,
  /** A page's title or address as the window shows it. */
  label: 500,
  /** Pages listed. */
  pages: 32,
  /** A dialog's message. */
  message: 2_000,
  /** The note a person gives with the screen. */
  note: 2_000,
  /** A frame's side, in pixels. */
  side: 8_192,
  /** Without input from the person who drives, the screen goes back to the agent after this. */
  idle_s: 15 * 60,
  /** A frame not acknowledged by every viewer within this is acknowledged to the source all the same. */
  ack_ms: 1_000,
} as const;

/**
 * How a viewer is shown the screen: the whole screen, a small preview, or its state only, with no frame (a status line
 * beside a session: who drives, what the agent does, its request).
 */
export type ScreenProfile = "full" | "preview" | "status";

/** What the source is asked to send, for the viewers there are (`null`: nobody watches). */
export interface ScreenCast {
  quality: number;
  max_width: number;
  max_fps?: number;
}

/** A profile's frames: JPEG quality and width; a preview at most 2 a second. */
export const SCREEN_PROFILES: Record<Exclude<ScreenProfile, "status">, ScreenCast> = {
  full: { quality: 60, max_width: 1280 },
  preview: { quality: 40, max_width: 320, max_fps: 2 },
};

/** What the source sends for a set of viewers: the largest any of them asks, a rate limit only when all preview. */
export function castFor(profiles: readonly ScreenProfile[]): ScreenCast | null {
  if (!profiles.some((p) => p !== "status")) return null;
  if (profiles.includes("full")) return { ...SCREEN_PROFILES.full };
  return { ...SCREEN_PROFILES.preview };
}

const int = (max: number) => z.number().int().min(0).max(max);

/** The person's input on the screen, as the window sends it. Coordinates are in the frame's pixels. */
export const screenInputSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("click"),
      x: int(SCREEN_LIMITS.side),
      y: int(SCREEN_LIMITS.side),
      button: z.enum(["left", "middle", "right"]),
      count: z.number().int().min(1).max(3),
    })
    .strict(),
  z
    .object({
      kind: z.literal("wheel"),
      x: int(SCREEN_LIMITS.side),
      y: int(SCREEN_LIMITS.side),
      dy: z.number().int().min(-10_000).max(10_000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("key"),
      key: z.string().min(1).max(SCREEN_LIMITS.key),
      mods: z.array(z.enum(["alt", "ctrl", "meta", "shift"])).max(4),
    })
    .strict(),
  z.object({ kind: z.literal("text"), text: z.string().min(1).max(SCREEN_LIMITS.text) }).strict(),
  z
    .object({
      kind: z.literal("navigate"),
      url: z
        .string()
        .max(SCREEN_LIMITS.url)
        .regex(/^https?:\/\//i, "only an http or https address"),
    })
    .strict(),
  z.object({ kind: z.literal("page"), id: z.string().min(1).max(64) }).strict(),
  /** The active page's history: back, forward, or load it again. */
  z.object({ kind: z.literal("history"), go: z.enum(["back", "forward", "reload"]) }).strict(),
  /** A new page, empty or at an address, which becomes the active one. */
  z
    .object({
      kind: z.literal("new_page"),
      url: z
        .string()
        .max(SCREEN_LIMITS.url)
        .regex(/^https?:\/\//i, "only an http or https address")
        .optional(),
    })
    .strict(),
  /** Closes a page; an agent keeps its last one, a workspace's browser may have no page of nobody's left. */
  z.object({ kind: z.literal("close_page"), id: z.string().min(1).max(64) }).strict(),
  /**
   * The size of the window's picture, in CSS pixels: a page the person uses (theirs, or nobody's in a workspace's
   * browser) is laid out at it; an agent's page keeps its own and is scaled.
   */
  z
    .object({
      kind: z.literal("size"),
      w: z.number().int().min(320).max(3840),
      h: z.number().int().min(200).max(2160),
    })
    .strict(),
]);
export type ScreenInputMessage = z.infer<typeof screenInputSchema>;

/** A message from a window. */
export const screenInSchema = z.discriminatedUnion("t", [
  /** Watch the screen (or change how): `off` stops. */
  z
    .object({ t: z.literal("watch"), profile: z.enum(["full", "preview", "status", "off"]) })
    .strict(),
  /** The window showed this frame. */
  z.object({ t: z.literal("ack"), seq: z.number().int().min(0) }).strict(),
  z.object({ t: z.literal("input"), e: screenInputSchema }).strict(),
  z
    .object({
      t: z.literal("dialog"),
      id: z.string().min(1).max(64),
      accept: z.boolean(),
      text: z.string().max(SCREEN_LIMITS.text).optional(),
    })
    .strict(),
  /**
   * The person takes the screen: in a workspace's browser one page (`page`, the active one when absent), else all of
   * it.
   */
  z.object({ t: z.literal("take"), page: z.string().min(1).max(64).optional() }).strict(),
  /** The person gives it back (a page, or all they hold), with a note for the agent it goes back to. */
  z
    .object({
      t: z.literal("give"),
      page: z.string().min(1).max(64).optional(),
      note: z.string().max(SCREEN_LIMITS.note).optional(),
    })
    .strict(),
  /** The person keeps the sign-in of the active page for the project (its domain's cookies and storage). */
  z.object({ t: z.literal("login") }).strict(),
]);
export type ScreenIn = z.infer<typeof screenInSchema>;

/** A page of the screen as the window lists it. */
export interface ScreenPage {
  id: string;
  title: string;
  url?: string;
  /**
   * In a workspace's browser: the agent's session the page is worked in (`kx-…`, `kw-…`); absent: nobody's (a page
   * the person opened, or one a session left).
   */
  owner?: string;
  /** The person drives this page now. */
  held?: true;
}

/** An open dialog of the screen. */
export interface ScreenDialog {
  id: string;
  kind: "alert" | "confirm" | "prompt" | "other";
  message: string;
  default?: string;
  /** Accepted by the plugin itself (an alert that held a call). */
  auto?: true;
}

/** A message to a window. A frame's JPEG goes as base64 beside it. */
export type ScreenOut =
  | { t: "frame"; seq: number; w: number; h: number; jpeg: string }
  | { t: "pages"; list: ScreenPage[]; active: string }
  | { t: "dialog"; dialog: ScreenDialog | null }
  | { t: "busy"; text: string | null }
  /**
   * Who drives the active page (or the whole screen); `idle_s`: how long the person's lease lasts without input. The
   * pages that follow say which pages the person holds.
   */
  | { t: "lease"; holder: ScreenHolder; idle_s?: number }
  /** An agent asked the person for the screen (`reason`, from its `session`), or that request is over (`null`). */
  | { t: "handoff"; reason: string | null; session?: string }
  /** Everything at once, to a window that comes. */
  | {
      t: "state";
      plugin: string;
      holder: ScreenHolder;
      pages: ScreenPage[];
      active: string;
      dialog: ScreenDialog | null;
      busy: string | null;
      handoff: string | null;
      /** The session whose agent asked (a workspace's browser). */
      handoff_session?: string;
      /** A workspace's browser: its sessions share it, one driver a page. */
      shared?: true;
    }
  /** The screen is gone (its sidecar stopped). */
  | { t: "closed"; reason: string }
  /** The sign-in of a domain was kept for the project (or why not). */
  | { t: "login"; domain: string; saved: boolean; reason?: string };

/** A window's message, checked; `undefined` for one that does not hold. */
export function parseScreenIn(raw: unknown): ScreenIn | undefined {
  const parsed = screenInSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

const clip = (text: unknown, max: number): string =>
  typeof text === "string" ? text.slice(0, max) : "";

/** The pages a plugin reported, cut to what a window shows. */
export function screenPagesOf(list: unknown): ScreenPage[] {
  if (!Array.isArray(list)) return [];
  const out: ScreenPage[] = [];
  for (const item of list.slice(0, SCREEN_LIMITS.pages)) {
    const p = item as { id?: unknown; title?: unknown; url?: unknown; owner?: unknown };
    if (typeof p?.id !== "string" || p.id === "") continue;
    out.push({
      id: p.id.slice(0, 64),
      title: clip(p.title, SCREEN_LIMITS.label),
      ...(typeof p.url === "string" ? { url: p.url.slice(0, SCREEN_LIMITS.url) } : {}),
      ...(typeof p.owner === "string" && p.owner !== "" ? { owner: p.owner.slice(0, 64) } : {}),
    });
  }
  return out;
}

/** A dialog a plugin reported, cut; `null` for one that closed or does not hold. */
export function screenDialogOf(raw: unknown): ScreenDialog | null {
  const d = raw as {
    id?: unknown;
    kind?: unknown;
    message?: unknown;
    default?: unknown;
    closed?: unknown;
    auto?: unknown;
  };
  if (typeof d?.id !== "string" || d.closed === true) return null;
  const kind = ["alert", "confirm", "prompt"].includes(String(d.kind))
    ? (d.kind as ScreenDialog["kind"])
    : "other";
  return {
    id: d.id.slice(0, 64),
    kind,
    message: clip(d.message, SCREEN_LIMITS.message),
    ...(typeof d.default === "string" ? { default: d.default.slice(0, SCREEN_LIMITS.text) } : {}),
    ...(d.auto === true ? { auto: true as const } : {}),
  };
}

/** The host of an address, without its path or query: what the journal keeps of a page the person had open. */
export function screenHostOf(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.host : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The notifications of the worker's server that carry the screen to the session's holder and back, beside MCP: the
 * holder's bridge takes them out of what the engine sees, and drops any the engine sends.
 */
export const SCREEN_OUT_METHOD = "notifications/kodel/screen";
export const SCREEN_IN_METHOD = "notifications/kodel/screen-in";
/** What the bridge never passes between the engine and the server. */
export const KODEL_NOTIFICATION_PREFIX = "notifications/kodel/";
/**
 * A file a plugin's tool shows the person in a session with no run (`ctx.attach`): from the server to the holder,
 * which keeps it and tells the feed (`files.shared`). Params: `{ plugin, name, bytes }`, the bytes in base64.
 */
export const FILE_OUT_METHOD = "notifications/kodel/file";

/** The context mark of a question that asks the person for the screen: the window offers the screen beside it. */
export const SCREEN_QUESTION_CONTEXT = "kodel:screen";
