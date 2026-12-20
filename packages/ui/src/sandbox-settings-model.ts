/**
 * The node's sandbox as its section of the settings shows it (TASK-8K3T): the comparison of the modes, and each
 * engine's line of sign-in. Pure: a test reads it without a browser.
 */
import type { EngineSignInView, NodeSandboxView, SandboxModeName } from "@kodel-ai/node-client";

export const MODES: readonly SandboxModeName[] = ["none", "disk", "docker"];
export const MODE_NAMES: Readonly<Record<SandboxModeName, string>> = {
  none: "None",
  disk: "Disk",
  docker: "Docker",
};

export interface CompareRow {
  label: string;
  cells: Record<SandboxModeName, string>;
  /** A cell that says the mode does not work here, shown as a problem. */
  bad?: Partial<Record<SandboxModeName, boolean>>;
}

/** The comparison of the modes: whether each works here first, then what each isolates and what it costs. */
export function compareRows(sandbox: NodeSandboxView | undefined): CompareRow[] {
  const here: Record<SandboxModeName, string> = { none: "", disk: "", docker: "" };
  const bad: Partial<Record<SandboxModeName, boolean>> = {};
  for (const mode of MODES) {
    const b = sandbox?.backends.find((x) => x.mode === mode);
    if (b === undefined) {
      here[mode] = "…";
      continue;
    }
    if (b.ok) {
      here[mode] =
        mode === "none"
          ? "Yes"
          : b.backend === "seatbelt"
            ? "Yes, Seatbelt"
            : b.backend === "bwrap"
              ? "Yes, bubblewrap"
              : `Yes${b.version === undefined ? "" : `, Docker ${b.version}`}`;
    } else {
      here[mode] =
        `No: ${b.reason ?? "it does not work"}${b.hint === undefined ? "" : ` (${b.hint})`}`;
      bad[mode] = true;
    }
  }
  return [
    { label: "Works on this machine", cells: here, bad },
    {
      label: "Files",
      cells: {
        none: "All you can reach",
        disk: "Its workspace and the shared folders",
        docker: "Its workspace and the shared folders, in a container",
      },
    },
    { label: "Network", cells: { none: "Open", disk: "Open", docker: "Open" } },
    {
      label: "Memory and CPU",
      cells: { none: "Not limited", disk: "Not limited", docker: "Limited per workspace setup" },
    },
    {
      label: "Each session starts",
      cells: { none: "At once", disk: "At once", docker: "A container, a few seconds" },
    },
  ];
}

/** An engine's line: whether it is signed in for the sandbox, in the person's words. */
export function engineLine(
  engine: { engine: string; signed_in: boolean },
  flow: EngineSignInView | undefined,
): { tone: "done" | "wait" | "fail"; text: string; action: string } {
  if (flow?.state === "waiting")
    return { tone: "wait", text: "Waiting for the code to be entered…", action: "Show the code" };
  if (engine.signed_in || flow?.state === "done")
    return { tone: "done", text: "Signed in for the sandbox", action: "Sign in again…" };
  if (flow?.state === "failed" || flow?.state === "expired") {
    return {
      tone: "fail",
      text: flow.message ?? "The sign-in did not finish.",
      action: "Sign in…",
    };
  }
  return {
    tone: "fail",
    text: "Not signed in for the sandbox: its sessions here cannot start.",
    action: "Sign in…",
  };
}

/** How an engine signs in from the window. */
export function signInWays(engine: string): ("device" | "token" | "key")[] {
  if (engine === "claude") return ["token"];
  if (engine === "codex") return ["device"];
  if (engine === "opencode") return ["device", "key"];
  return [];
}

/** A pasted token or key, its line breaks taken out: claude wraps its long token over two lines. */
export const pasted = (text: string): string => text.replace(/\s+/g, "");
