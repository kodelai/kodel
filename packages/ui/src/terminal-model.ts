/**
 * The words of the Terminal window of a workspace (TASK-7GGE): pure, so the tests read them without a browser.
 */
import type { WorkspaceTerminalView } from "@kodel-ai/node-client";

/** How often the shells of a shown workspace are read again: one ends by itself (`exit`, its folder gone). */
export const TERMINAL_REFRESH_MS = 5_000;

/** A tab is named by its place: the node's name (`kt-…`) is its tooltip. */
export const shellTitle = (index: number): string => `Shell ${index + 1}`;

/** The badge of a shell that does not run; none for one that does. */
export function shellStateWords(
  t: Pick<WorkspaceTerminalView, "state" | "exit_code">,
): string | undefined {
  switch (t.state) {
    case "running":
      return undefined;
    case "starting":
      return "Starting";
    case "exited":
      return t.exit_code === undefined || t.exit_code === 0 ? "Exited" : `Exited ${t.exit_code}`;
    case "killed":
      return "Ended";
    case "lost":
      return "Lost";
  }
}

/** What the window says of a refusal of the node, in the person's words. */
export function terminalErrorWords(error: { code?: string; message?: string }): string {
  switch (error.code) {
    case "terminal_off":
      return "The terminal is off on this node. Turn it on in Settings › Sandbox › Terminal in workspaces.";
    case "not_here":
      return "No shell opens in the project's own checkout: open one in a workspace.";
    case "unknown_workspace":
      return "This workspace has no folder on the node any more: its run ended, or it was removed.";
    case "too_many":
      return error.message ?? "This workspace has too many shells open: close one first.";
    case "not_found":
      return "This node opens no shell: update kodel on it.";
    default:
      return error.message ?? "The shell did not start.";
  }
}

/**
 * The keys a phone's keyboard does not have, in the bar under the screen of a shell (phones only). Ctrl is held for
 * the next key typed on the keyboard; the arrows follow the mode the program asked for (`vim`, `less`: application
 * cursor keys).
 */
export type ExtraKey =
  | "esc"
  | "tab"
  | "ctrl"
  | "up"
  | "down"
  | "left"
  | "right"
  | "|"
  | "~"
  | "/"
  | "-";

/**
 * In the order of the bar's two rows of six, the arrows as an inverted T on the right, as on a keyboard:
 * `Esc | ~ / ↑ -` over `Tab Ctrl(two cells) ← ↓ →`.
 */
export const EXTRA_KEYS: { key: ExtraKey; label: string; title: string }[] = [
  { key: "esc", label: "Esc", title: "Escape" },
  { key: "|", label: "|", title: "|" },
  { key: "~", label: "~", title: "~" },
  { key: "/", label: "/", title: "/" },
  { key: "up", label: "↑", title: "Up" },
  { key: "-", label: "-", title: "-" },
  { key: "tab", label: "Tab", title: "Tab" },
  { key: "ctrl", label: "Ctrl", title: "Ctrl with the next key" },
  { key: "left", label: "←", title: "Left" },
  { key: "down", label: "↓", title: "Down" },
  { key: "right", label: "→", title: "Right" },
];

const ARROW: Record<"up" | "down" | "right" | "left", string> = {
  up: "A",
  down: "B",
  right: "C",
  left: "D",
};

/** What a key of the bar sends to the shell; Ctrl sends nothing, it is held instead. */
export function extraKeyBytes(key: ExtraKey, o: { applicationCursor: boolean }): string {
  switch (key) {
    case "esc":
      return "\x1b";
    case "tab":
      return "\t";
    case "ctrl":
      return "";
    case "up":
    case "down":
    case "right":
    case "left":
      return `${o.applicationCursor ? "\x1bO" : "\x1b["}${ARROW[key]}`;
    default:
      return key;
  }
}

/**
 * A key typed while Ctrl is held: a letter and `@[\]^_` (and `?`, space) become their control code, as a keyboard's
 * Ctrl makes them (Ctrl+C is 0x03). Anything else goes as it is.
 */
export function withCtrl(data: string): string {
  if (data.length !== 1) return data;
  const c = data.toUpperCase().charCodeAt(0);
  if (c >= 0x40 && c <= 0x5f) return String.fromCharCode(c & 0x1f);
  if (data === " ") return "\x00";
  if (data === "?") return "\x7f";
  return data;
}
