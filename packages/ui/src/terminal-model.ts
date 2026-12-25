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
