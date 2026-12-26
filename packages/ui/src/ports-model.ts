/**
 * The words of the ports of a workspace (TASK-WS, `docs/workspaces.md`, "Ports"): what the window says of a forward,
 * kept apart from the screen so that a test reads them.
 */
import type { ForwardItemView } from "@kodel-ai/node-client";

/** The dot of a forward: running (its program listens) or stopped, and what its tooltip says. */
export function forwardState(f: ForwardItemView): { tone: "ok" | "off"; tip: string } {
  if (f.status !== "open") {
    return { tone: "off", tip: f.reason ? `Stopped: ${f.reason}` : "Stopped" };
  }
  return {
    tone: "ok",
    tip:
      f.visibility === "public" ? "Running, open to anyone with the link" : "Running, open to you",
  };
}

/** What it is: its label, else the port. */
export function forwardTitle(f: ForwardItemView): string {
  return f.label === undefined || f.label === "" ? `Port ${f.port}` : f.label;
}

/** The forwards of one workspace that are worth showing: the open ones, then the ones that stopped, newest first. */
export function forwardsOf(
  list: ForwardItemView[],
  workspace: string | undefined,
): ForwardItemView[] {
  if (workspace === undefined) return [];
  const mine = list.filter((f) => f.workspace === workspace && f.status !== "closed");
  return [...mine.filter((f) => f.status === "open"), ...mine.filter((f) => f.status !== "open")];
}

/**
 * The link of a forward to copy for its owner: the node's opener, good on any paired device of the person. None where
 * the window does not know the node's address a browser reaches (the desktop's own node).
 */
export function openerLink(nodeAddress: string | undefined, id: string): string | undefined {
  if (nodeAddress === undefined) return undefined;
  try {
    const url = new URL(nodeAddress);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return `${url.origin}/fwd/${id}`;
  } catch {
    return undefined;
  }
}

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|.*\.localhost)$/;

/**
 * The link to copy for the owner: from the address this window reached the node at, unless that is the node's own
 * machine (`localhost`), which no other device of the person opens; then the node's own, where it knows a better one.
 */
export function ownerLink(
  nodeAddress: string | undefined,
  forward: ForwardItemView,
): string | undefined {
  const mine = openerLink(nodeAddress, forward.id);
  if (mine === undefined || forward.opener === undefined) return mine ?? forward.opener;
  return LOOPBACK.test(new URL(mine).hostname) ? forward.opener : mine;
}

/** Under a port opened as a sandboxed preview (the node opens ports from afar under a path, TASK-TH8Q). */
export const PORT_PREVIEW_NOTE =
  "Opened as a preview: no browser storage, and links that start with / do not work. For a full app: Settings → Ports → Ports.";
