/**
 * The plugins installed on a node, one record each (TASK-Y5R7, task 6), as the window shows them: a plugin's state
 * in a word, and its parts in every project of the node, on, off with the reason, or not used there. Pure: what the
 * screens draw and the tests read.
 */
import type {
  InstalledPartView,
  InstalledPluginView,
  InstalledProjectView,
  PluginPartName,
} from "@kodel-ai/node-client";

export type InstalledTone = "done" | "wait" | "off";

const PART_LABELS: Record<PluginPartName, string> = {
  tasks: "Tasks",
  tools: "Tools",
  steps: "Steps",
  code: "Code",
};

export const partLabel = (part: PluginPartName): string => PART_LABELS[part];

/** A plugin's state in a few words, with its tone. */
export function installedBadge(v: InstalledPluginView): { tone: InstalledTone; text: string } {
  if (v.state === "broken") return { tone: "wait", text: "Cannot be read" };
  if (v.state === "untrusted") return { tone: "off", text: "Not trusted" };
  if (v.state === "changed") return { tone: "wait", text: "Changed · trust again" };
  const on = v.projects.filter((p) => Object.values(p.parts).some((x) => x?.on === true)).length;
  if (on === 0)
    return { tone: "off", text: v.state === "bundled" ? "Built in · unused" : "Unused" };
  return { tone: "done", text: `${on} project${on === 1 ? "" : "s"}` };
}

/** Whether a person may turn its parts on now: it is trusted, or kodel ships it as it is. */
export const mayTurnOn = (v: InstalledPluginView): boolean =>
  v.state === "trusted" || v.state === "bundled";

/** One part of a plugin in one project, as a checkbox shows it. */
export interface PartCell {
  part: PluginPartName;
  label: string;
  /** `on`, `off` (turned off, with its reason), `none` (the plugin was never there). */
  state: "on" | "off" | "none";
  reason?: string;
}

export interface ProjectRow {
  /** The project's folder: the key of the row. */
  key: string;
  /** Its id in the node's registry; absent for one the window cannot change (the terminal does). */
  id?: string;
  name: string;
  cells: PartCell[];
  /** What the row says on the right, in a word. */
  word: string;
  /** Its settings here pin hosts other than the node's: turning a part on asks first. */
  ownNetwork: boolean;
  config: string;
  options?: Record<string, unknown>;
}

const cellOf = (part: PluginPartName, x: InstalledPartView | undefined): PartCell => ({
  part,
  label: partLabel(part),
  state: x === undefined ? "none" : x.on ? "on" : "off",
  ...(x?.on === false && x.reason !== undefined ? { reason: x.reason } : {}),
});

function rowOf(v: InstalledPluginView, p: InstalledProjectView): ProjectRow {
  const cells = v.parts.map((part) => cellOf(part, p.parts[part]));
  const on = cells.filter((c) => c.state === "on").length;
  const off = cells.filter((c) => c.state === "off").length;
  return {
    key: p.project,
    ...(p.id === undefined ? {} : { id: p.id }),
    name: p.name ?? p.id ?? p.project,
    cells,
    word: on > 0 ? (off > 0 ? "Partly on" : "On") : off > 0 ? "Off" : "Not used",
    ownNetwork: p.own_network,
    config: p.config,
    ...(p.options === undefined ? {} : { options: p.options }),
  };
}

/**
 * The rows of the Projects section: the node's projects first, by name, then the projects outside its registry that
 * the record names (only the terminal changes those).
 */
export function projectRows(v: InstalledPluginView): ProjectRow[] {
  const rows = v.projects.map((p) => rowOf(v, p));
  const known = rows.filter((r) => r.id !== undefined).sort((a, b) => a.name.localeCompare(b.name));
  const others = rows.filter((r) => r.id === undefined && r.cells.some((c) => c.state !== "none"));
  return [...known, ...others];
}

/** One project of the plugin's Project settings menu: its name and what of the plugin is on there, in words. */
export interface ProjectMenuItem {
  id: string;
  name: string;
  on: string;
}

/**
 * The projects the plugin's Project settings menu lists: every project of the node's registry, with its parts on
 * there ("Tasks, Code") or "off". Without a record of the plugin (an older node), only the project at hand.
 */
export function projectMenu(
  v: InstalledPluginView | null | undefined,
  current: string,
): ProjectMenuItem[] {
  if (v === null || v === undefined) return [{ id: current, name: current, on: "" }];
  return projectRows(v).flatMap((r) => {
    if (r.id === undefined) return [];
    const on = r.cells.filter((c) => c.state === "on").map((c) => c.label);
    return [{ id: r.id, name: r.name, on: on.length === 0 ? "off" : on.join(", ") }];
  });
}

/** The row of one project of the node, as its settings' Plugins section shows it; undefined outside the record. */
export const projectRowOf = (v: InstalledPluginView, project: string): ProjectRow | undefined =>
  projectRows(v).find((r) => r.id === project);

/** What a person reads before turning a part on where its settings are the project's own. */
export function ownSettingsText(row: ProjectRow): string {
  const pairs = Object.entries(row.options ?? {}).map(
    ([k, x]) => `${k} = ${typeof x === "string" ? x : JSON.stringify(x)}`,
  );
  return pairs.length === 0 ? "Its settings here differ from the node's." : pairs.join(", ");
}

/** A plugin's source in a few words. */
export function installedSource(v: InstalledPluginView): string {
  if (v.from.startsWith("builtin:")) return "Built into Kodel";
  if (v.from.startsWith("git:")) {
    const url = v.from.slice("git:".length).split("#")[0] ?? "";
    return v.ref === undefined ? url : `${url} · ${v.ref}`;
  }
  return v.from;
}
