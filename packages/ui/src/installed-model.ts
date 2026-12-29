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
  PluginPermissionView,
} from "@kodel-ai/node-client";

export type InstalledTone = "done" | "wait" | "off" | "run";

const PART_LABELS: Record<PluginPartName, string> = {
  tasks: "Tasks",
  tools: "Tools",
  steps: "Steps",
  code: "Code",
};

export const partLabel = (part: PluginPartName): string => PART_LABELS[part];

/** The one action of a plugin's row in Installed, and what it opens in its panel. */
export interface InstalledAction {
  kind: "update" | "trust" | "projects";
  label: string;
}

/** A plugin's state in Installed: a word with its tone, and the one action that moves it on. */
export function installedState(v: InstalledPluginView): {
  tone: InstalledTone;
  word: string;
  action?: InstalledAction;
} {
  if (v.state === "broken") return { tone: "wait", word: "Cannot be read" };
  if (v.state === "untrusted")
    return {
      tone: "wait",
      word: "Waits for trust",
      action: { kind: "trust", label: "Review and trust" },
    };
  if (v.state === "changed")
    return { tone: "wait", word: "Changed", action: { kind: "trust", label: "Review and trust" } };
  if (v.offer !== undefined && v.offer.problem === undefined && v.offer.shown !== undefined)
    return { tone: "run", word: "Update available", action: { kind: "update", label: "Update" } };
  if (usedIn(v).length === 0)
    return {
      tone: "off",
      word: "Not used",
      action: { kind: "projects", label: "Add to projects" },
    };
  return { tone: "done", word: "Working" };
}

/** The projects a plugin has a part on in, by name. */
export function usedIn(v: InstalledPluginView): string[] {
  return v.projects
    .filter((p) => Object.values(p.parts).some((x) => x?.on === true))
    .map((p) => p.name ?? p.id ?? p.project)
    .sort((a, b) => a.localeCompare(b));
}

export type InstalledGroupKey = "kodel" | "community" | "outside";

const GROUP_WORDS: Record<InstalledGroupKey, string> = {
  kodel: "By Kodel",
  community: "Community",
  outside: "Outside the catalog",
};

/** Where a plugin comes from, as Installed groups it; an older node says nothing, and only GitHub is then ours. */
export const groupOf = (v: InstalledPluginView): InstalledGroupKey =>
  v.group ?? (v.from.startsWith("builtin:") ? "kodel" : "outside");

export const groupLabel = (g: InstalledGroupKey): string => GROUP_WORDS[g];

/** The groups of Installed, in order, each with its plugins by title; an empty group is left out. */
export function installedGroups(
  list: readonly InstalledPluginView[],
): { key: InstalledGroupKey; label: string; plugins: InstalledPluginView[] }[] {
  return (["kodel", "community", "outside"] as const)
    .map((key) => ({
      key,
      label: GROUP_WORDS[key],
      plugins: list
        .filter((v) => groupOf(v) === key)
        .sort((a, b) => titleOf(a).localeCompare(titleOf(b))),
    }))
    .filter((g) => g.plugins.length > 0);
}

export const titleOf = (v: InstalledPluginView): string =>
  v.catalog?.title ?? v.title ?? (v.from === "builtin:github" ? "GitHub" : v.plugin);

/** The second line of a row: where it comes from, and where it is used. */
export function rowLine(v: InstalledPluginView): string {
  const from = v.from.startsWith("builtin:")
    ? "Comes with Kodel"
    : groupOf(v) === "outside"
      ? installedSource(v)
      : "From the Kodel catalog";
  const used = usedIn(v);
  return `${from} · ${used.length === 0 ? "not used in any project" : `used in ${used.join(", ")}`}`;
}

/** An update as the panel shows it: from and to, the permissions it adds (each asked for), and why it cannot be had. */
export interface UpdateModel {
  from?: string;
  to: string;
  /** The permissions it adds that the person may withhold: each has its own Allow. */
  added: PluginPermissionView[];
  /** What it adds that comes with it, with nothing to allow (its tools, its kinds of steps). */
  comes: PluginPermissionView[];
  problem?: string;
}

export function updateModel(v: InstalledPluginView): UpdateModel | undefined {
  const o = v.offer;
  if (o === undefined) return undefined;
  const before = new Set((v.permissions ?? []).map((l) => l.key));
  const fresh = (o.permissions ?? []).filter((l) => !before.has(l.key));
  // The node starts an added permission off exactly when the person can withhold it.
  return {
    ...(v.version === undefined ? {} : { from: v.version }),
    to: o.version,
    added: v.permissions === undefined ? [] : fresh.filter((l) => l.off === true),
    comes: v.permissions === undefined ? [] : fresh.filter((l) => l.off !== true),
    ...(o.problem === undefined ? {} : { problem: o.problem }),
  };
}

/** The words of the Update button: what the person allows with it is said on it. */
export function updateButton(u: UpdateModel, allowed: number): string {
  const n = u.added.length;
  if (n === 0) return `Update to ${u.to}`;
  const them = n === 1 ? "it" : "them";
  if (allowed === n) return `Update to ${u.to} and allow ${them}`;
  if (allowed === 0) return `Update to ${u.to} without ${them}`;
  return `Update to ${u.to}, allowing ${allowed} of ${n}`;
}

/** A plugin's badge in the node's settings (Plugins): its trust, and how many projects it is on in. */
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

/** The GitHub that comes with kodel. */
export const isBundledGithub = (v: Pick<InstalledPluginView, "from">): boolean =>
  v.from === "builtin:github";

/** What GitHub's one switch turns on and off together (G-26): the pull requests of a run need all three. */
export const PULL_REQUEST_PARTS: PluginPartName[] = ["tools", "steps", "code"];

/** One part of a plugin in one project, as a checkbox shows it; GitHub's pull requests are one box of three parts. */
export interface PartCell {
  part: PluginPartName;
  /** What the box turns on and off. */
  parts: PluginPartName[];
  label: string;
  /** `on`, `partly` (some of its parts), `off` (turned off, with its reason), `none` (the plugin was never there). */
  state: "on" | "partly" | "off" | "none";
  reason?: string;
  /** Turned on and off in another place (GitHub's issues, in Task sources): no box here. */
  elsewhere?: true;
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
  parts: [part],
  label: partLabel(part),
  state: x === undefined ? "none" : x.on ? "on" : "off",
  ...(x?.on === false && x.reason !== undefined ? { reason: x.reason } : {}),
});

/** Whether a box says why it is not on: not when the person turned it off themselves, the box shows that. */
export const saysWhy = (c: PartCell): boolean =>
  c.state === "partly" ||
  (c.state === "off" && c.reason !== undefined && c.reason !== "turned off by the person");

/** GitHub's pull requests in a project: on only when a step `github.pr` would really start. */
function pullRequestsCell(p: InstalledProjectView): PartCell {
  const { tools, steps, code } = p.parts;
  const base = { part: "tools" as const, parts: PULL_REQUEST_PARTS, label: "Pull requests" };
  // A record that says nothing of the code host leaves github.com to it (docs/plugins.md, "One plugin, one record").
  if (tools?.on === true && steps?.on === true && code?.on !== false)
    // A grant of some of its tools, from before the one switch: a step that needs another is refused.
    return (tools.allow?.length ?? 0) > 0
      ? { ...base, state: "partly", reason: "only some tools" }
      : { ...base, state: "on" };
  const reason = [tools, steps, code].find(
    (x) => x?.on === false && x.reason !== undefined,
  )?.reason;
  const why = reason === undefined ? {} : { reason };
  if (tools?.on === true || steps?.on === true) return { ...base, state: "partly", ...why };
  return { ...base, state: tools === undefined && steps === undefined ? "none" : "off", ...why };
}

function rowOf(v: InstalledPluginView, p: InstalledProjectView): ProjectRow {
  const github = isBundledGithub(v);
  const cells: PartCell[] = github
    ? [{ ...cellOf("tasks", p.parts.tasks), elsewhere: true }, pullRequestsCell(p)]
    : v.parts.map((part) => cellOf(part, p.parts[part]));
  const boxes = cells.filter((c) => c.elsewhere !== true);
  const on = boxes.filter((c) => c.state === "on").length;
  const partly = boxes.some((c) => c.state === "partly");
  const off = boxes.filter((c) => c.state === "off").length;
  return {
    key: p.project,
    ...(p.id === undefined ? {} : { id: p.id }),
    name: p.name ?? p.id ?? p.project,
    cells,
    word: partly
      ? "Partly on"
      : on > 0
        ? off > 0
          ? "Partly on"
          : "On"
        : off > 0 || github
          ? "Off"
          : "Not used",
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

/** The calls GitHub's switch makes. */
export interface GithubSwitchClient {
  installedPlugin(id: string): Promise<InstalledPluginView>;
  installPlugin(body: { folder: string }): Promise<InstalledPluginView>;
  enableInstalled(
    id: string,
    project: string,
    body: { parts: PluginPartName[]; shown_config: string; allow?: string[] },
  ): Promise<InstalledPluginView>;
  disableInstalled(
    id: string,
    project: string,
    parts?: PluginPartName[],
  ): Promise<InstalledPluginView>;
}

/**
 * GitHub's one switch (G-26): the pull requests of a project's runs, on or off as a whole. A node with no record of
 * the bundled plugin gets it first; it comes with kodel, so there is nothing to approve. `confirm` is asked where the
 * project's settings of it pin a host of their own; an answer of no changes nothing.
 */
export async function switchGithub(
  api: GithubSwitchClient,
  project: string,
  on: boolean,
  confirm: (row: ProjectRow) => boolean = () => true,
): Promise<InstalledPluginView | undefined> {
  if (!on) return api.disableInstalled("github", project, PULL_REQUEST_PARTS);
  const v = await api.installedPlugin("github").catch(() =>
    api.installPlugin({ folder: "builtin:github" }).catch((e) =>
      // The node may make the record itself, from an older kodel's settings, before it installs.
      api.installedPlugin("github").catch(() => {
        throw e;
      }),
    ),
  );
  const row = projectRowOf(v, project);
  if (row === undefined) throw new Error(`The node has no project ${project}`);
  if (row.ownNetwork && !confirm(row)) return undefined;
  return api.enableInstalled("github", project, {
    parts: PULL_REQUEST_PARTS,
    shown_config: row.config,
    allow: [],
  });
}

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

/** Compares two versions by their numbers (`1.10.0` after `1.9.2`); a pre-release before its release. */
function compareVersions(a: string, b: string): number {
  const parts = (v: string) => {
    const [core = "", pre] = v.replace(/^v/, "").split("+")[0]?.split("-", 2) ?? [];
    return { nums: core.split(".").map((x) => Number.parseInt(x, 10) || 0), pre };
  };
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  return x.pre.localeCompare(y.pre);
}

/** The versions of a plugin of the catalog, the newest first. */
export function versionsNewestFirst<T extends { version: string }>(versions: readonly T[]): T[] {
  return [...versions].sort((a, b) => compareVersions(b.version, a.version));
}

/** Where its code comes from, in the panel's details: a plugin of the catalog by its repository alone. */
export function sourceText(v: InstalledPluginView): string {
  if (v.from.startsWith("builtin:")) return "Comes with Kodel";
  if (groupOf(v) !== "outside" && v.from.startsWith("git:")) {
    return v.from.slice("git:".length).split("#")[0] ?? v.from;
  }
  return installedSource(v);
}
