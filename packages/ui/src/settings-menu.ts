/**
 * The menu of the settings (`docs/ui.md`): a project's sections and the node's, each at an address of its own, so a
 * screen shows one thing and a banner can lead straight to it. Pure, so a test reads it without a browser.
 */

export interface MenuItem<T extends string> {
  id: T;
  label: string;
}

export type ProjectSection =
  | "tasks"
  | "sources"
  | "plugins"
  | "pipelines"
  | "agents"
  | "runs"
  | "rights"
  | "history"
  | "analyzer"
  | "queue"
  | "repositories"
  | "workspaces"
  | "secrets"
  | "connectors"
  | "skills"
  | "remove";

export const PROJECT_SECTIONS: MenuItem<ProjectSection>[] = [
  { id: "tasks", label: "Tasks" },
  { id: "sources", label: "Task sources" },
  { id: "plugins", label: "Plugins" },
  { id: "pipelines", label: "Pipelines" },
  { id: "agents", label: "Agents" },
  { id: "runs", label: "Runs" },
  { id: "rights", label: "Agent rights" },
  { id: "history", label: "History" },
  { id: "queue", label: "Queue and dispatcher" },
  { id: "repositories", label: "Repositories" },
  { id: "workspaces", label: "Workspaces" },
  { id: "secrets", label: "Secrets" },
  { id: "connectors", label: "Connectors" },
  { id: "skills", label: "Skills" },
  { id: "remove", label: "Remove project" },
];

export type NodeSection =
  | "readiness"
  | "proposals"
  | "sandbox"
  | "agents"
  | "github"
  | "plugins"
  | "folder"
  | "ports"
  | "devices"
  | "mcp"
  | "connectors"
  | "manager"
  | "voice"
  | "usage"
  | "kodel"
  | "app";

export const NODE_SECTIONS: MenuItem<NodeSection>[] = [
  { id: "readiness", label: "Readiness" },
  { id: "proposals", label: "Proposals" },
  { id: "sandbox", label: "Sandbox" },
  { id: "agents", label: "Agents" },
  { id: "github", label: "GitHub" },
  { id: "plugins", label: "Plugins" },
  { id: "folder", label: "Projects folder" },
  { id: "ports", label: "Ports" },
  { id: "devices", label: "Devices" },
  { id: "mcp", label: "MCP access" },
  { id: "connectors", label: "Connectors" },
  { id: "manager", label: "Manager" },
  { id: "voice", label: "Voice" },
  { id: "usage", label: "Usage data" },
  { id: "kodel", label: "Kodel" },
  { id: "app", label: "App" },
];

/**
 * The sections drawn whole from the catalog of the settings (TASK-9W9E, `settings-form.tsx`), with the one line that
 * says what each is for.
 */
export const CATALOG_SECTIONS: Readonly<Record<string, string>> = {
  runs: "Where the runs of this project work and how they go.",
  rights: "What an agent may decide for you when you tell it to, and what it is offered.",
  history: "What the history of each run keeps.",
  sandbox: "What the agents of this node may touch on this machine.",
  agents: "How many agents this node runs and where their workspaces are.",
  ports: "How a port an agent forwards opens in a browser on another device.",
};

/** The sections of the project's settings that are one form, saved together. */
export const FORM_SECTIONS: ReadonlySet<ProjectSection> = new Set(["tasks", "pipelines"]);

/** The section an address names, else the first one. */
export function projectSection(section: string | undefined): ProjectSection {
  return PROJECT_SECTIONS.find((s) => s.id === section)?.id ?? "tasks";
}

/**
 * The node's sections the menu lists: `app` only where the platform adds settings of its own, `kodel` (the node's
 * update of its own kodel) only on a node started with `--self-update`.
 */
export function nodeSections(hasApp: boolean, selfUpdate = false): MenuItem<NodeSection>[] {
  return NODE_SECTIONS.filter(
    (s) => (s.id !== "app" || hasApp) && (s.id !== "kodel" || selfUpdate),
  );
}

/**
 * The node's section an address names, else readiness. `kodel` opens on any node: the section itself says when the
 * node does not update itself, and the menu does not list it there.
 */
export function nodeSection(section: string | undefined, hasApp: boolean): NodeSection {
  return nodeSections(hasApp, true).find((s) => s.id === section)?.id ?? "readiness";
}
