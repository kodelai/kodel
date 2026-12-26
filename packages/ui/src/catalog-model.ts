/**
 * The Browse tab of Plugins (TASK-Y5R7, task 3): what a card of the plugin catalog says and does, the filter of the
 * window, and the line that says how old the node's copy is. Pure, so a test reads it without a browser.
 */
import type {
  CatalogCardView,
  CatalogInstallBody,
  CatalogInstalledView,
  CatalogListView,
  CatalogStateView,
} from "@kodel-ai/node-client";
import { compareKodelVersions } from "@kodel-ai/pipeline-core/plugins";
import {
  type CatalogCan,
  type CatalogOption,
  type CatalogPermission,
  type CatalogPlugin,
  type CatalogVersion,
  isOfficialRepository,
  shownKey,
} from "@kodel-ai/pipeline-core/registry";

export type CatalogGroup = "all" | "kodel" | "community";

export const GROUP_LABELS: Record<CatalogGroup, string> = {
  all: "All",
  kodel: "By Kodel",
  community: "Community",
};

/** GitHub comes with Kodel: it is not in the catalog's index, the window shows it among By Kodel. */
export const BUILTIN_GITHUB_CARD: CatalogCardView & { builtin: true } = {
  id: "github",
  title: "GitHub",
  description:
    "Issues as tasks, pull requests for runs, and tools for agents, with the node's GitHub sign-in.",
  author: "Kodel",
  official: true,
  repository: "https://github.com/kodelai/kodel",
  license: "Apache-2.0",
  categories: ["tasks", "tools", "steps"],
  keywords: ["github", "issues", "pull requests", "git"],
  icon: "",
  latest: "",
  can: { tasks: true, code: true },
  published_at: "",
  builtin: true,
};

/** The browser comes with Kodel too: installed on the node from the window, then downloaded and turned on. */
export const BUILTIN_BROWSER_CARD: CatalogCardView & { builtin: true } = {
  id: "browser",
  title: "Browser",
  description:
    "A browser beside the agent: it opens the dev server's pages, clicks, types and takes screenshots; you watch it and take over.",
  author: "Kodel",
  official: true,
  repository: "https://github.com/kodelai/kodel",
  license: "Apache-2.0",
  categories: ["tools"],
  keywords: ["browser", "playwright", "chromium", "screenshots", "web"],
  icon: "",
  latest: "",
  can: { tools: ["navigate", "snapshot", "click", "type", "take_screenshot"] },
  published_at: "",
  builtin: true,
};

/** The plugin a built-in card installs. */
export const BUILTIN_BROWSER = "builtin:browser";

export type BrowseCard = CatalogCardView & { builtin?: true };

/** What a search finds: the title, the description, the keywords and the author, case aside. */
export function matches(card: BrowseCard, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  const text = [card.title, card.description, card.author ?? "", ...card.keywords]
    .join("\n")
    .toLowerCase();
  return q.split(/\s+/).every((word) => text.includes(word));
}

export interface BrowseList {
  /** Without a search and with All: two sections; else one list. */
  grouped: boolean;
  kodel: BrowseCard[];
  community: BrowseCard[];
  /** Every card shown, in order: By Kodel first. */
  all: BrowseCard[];
}

/** The cards the window shows for a search and a group, GitHub among By Kodel. */
export function browseList(
  cards: readonly CatalogCardView[],
  filter: { query: string; group: CatalogGroup },
): BrowseList {
  const withBuiltin: BrowseCard[] = [
    BUILTIN_GITHUB_CARD,
    BUILTIN_BROWSER_CARD,
    ...cards.filter((c) => c.id !== BUILTIN_GITHUB_CARD.id && c.id !== BUILTIN_BROWSER_CARD.id),
  ];
  const shown = withBuiltin.filter(
    (c) =>
      (filter.group === "all" || (filter.group === "kodel") === c.official) &&
      matches(c, filter.query),
  );
  // What comes with Kodel first (GitHub, then the browser), the rest by title.
  const rank = (c: BrowseCard) => (c.builtin ? withBuiltin.indexOf(c) : withBuiltin.length);
  const byTitle = (a: BrowseCard, b: BrowseCard) =>
    rank(a) - rank(b) || a.title.localeCompare(b.title);
  const kodel = shown.filter((c) => c.official).sort(byTitle);
  const community = shown.filter((c) => !c.official).sort(byTitle);
  return {
    grouped: filter.query.trim() === "" && filter.group === "all",
    kodel,
    community,
    all: [...kodel, ...community],
  };
}

/** The author is named only on a Community card: By Kodel is ours. */
export const authorOf = (card: BrowseCard): string | undefined =>
  card.official || card.author === undefined ? undefined : card.author;

/** The Kodel the card's latest version needs, when this node's is older: "0.5". */
export function needsKodel(card: BrowseCard, kodel: string): string | undefined {
  if (card.requires_kodel === undefined) return undefined;
  const c = compareKodelVersions(card.requires_kodel, kodel);
  return c !== undefined && c > 0 ? card.requires_kodel : undefined;
}

/** The one action of a card. Install opens the plugin's panel, where the plaque of the install is. */
export type CardAction =
  | { kind: "install"; text: "Install"; disabled?: string }
  | { kind: "installed"; text: "Installed" }
  | { kind: "update"; text: "Update" }
  | { kind: "needs"; text: string }
  | { kind: "add"; text: "Add to project"; disabled?: string };

export function cardAction(
  card: BrowseCard,
  ctx: {
    kodel: string;
    state: CatalogStateView;
    copyAt?: string;
    now: number;
    /** What is installed of it: GitHub's task source in the open project, a record of the catalog's plugin. */
    installed?: { update?: boolean };
    /** The open project, for GitHub's Add to project. */
    project?: string;
  },
): CardAction {
  if (ctx.installed) {
    return ctx.installed.update
      ? { kind: "update", text: "Update" }
      : { kind: "installed", text: "Installed" };
  }
  // The browser is installed on the node (its window then downloads it and turns it on in a project).
  if (card.builtin && card.id === BUILTIN_BROWSER_CARD.id)
    return { kind: "install", text: "Install" };
  if (card.builtin) {
    return ctx.project === undefined
      ? { kind: "add", text: "Add to project", disabled: "Open a project first" }
      : { kind: "add", text: "Add to project" };
  }
  const needs = needsKodel(card, ctx.kodel);
  if (needs !== undefined) return { kind: "needs", text: `Needs Kodel ${needs}` };
  const offline = offlineReason(ctx.state, ctx.copyAt, ctx.now);
  return offline === undefined
    ? { kind: "install", text: "Install" }
    : { kind: "install", text: "Install", disabled: offline };
}

/** "3 days ago", "an hour ago": how old a copy is, in the person's words. */
export function ago(iso: string | undefined, now: number): string {
  const at = Date.parse(iso ?? "");
  if (!Number.isFinite(at)) return "some time ago";
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 2) return "just now";
  if (minutes < 60) return `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours === 1 ? "an hour ago" : `${hours} hours ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "a day ago" : `${days} days ago`;
}

/** Why Install cannot work now, or undefined when it can: the copy is old because the node is offline. */
export function offlineReason(
  state: CatalogStateView,
  copyAt: string | undefined,
  now: number,
): string | undefined {
  if (state === "stale") return `No connection: this is the catalog from ${ago(copyAt, now)}`;
  if (state === "needs_upgrade") return "The plugin catalog needs a newer Kodel";
  if (state === "none") return "Kodel cannot reach the plugin catalog";
  return undefined;
}

/** The banner over the list: the copy's age when offline, what to do without a copy. */
export function catalogBanner(
  list: Pick<CatalogListView, "state" | "copy_at">,
  now: number,
): { tone: "wait" | "bad"; text: string } | undefined {
  switch (list.state) {
    case "fresh":
      return undefined;
    case "stale":
      return {
        tone: "wait",
        text: `No connection: this is the catalog from ${ago(list.copy_at, now)}. You can read it; installing needs the network.`,
      };
    case "needs_upgrade":
      return {
        tone: "wait",
        text:
          list.copy_at === undefined
            ? "The plugin catalog needs a newer Kodel. Update Kodel to browse it."
            : `The plugin catalog needs a newer Kodel: this is the copy from ${ago(list.copy_at, now)}. Update Kodel to install from it.`,
      };
    case "none":
      return {
        tone: "bad",
        text: "Kodel cannot reach the plugin catalog. You can still add a plugin by its git URL.",
      };
  }
}

/** "What it can do", a line each, in the person's words. */
export function canLines(id: string, can: CatalogCan): string[] {
  const out: string[] = [];
  if (can.tasks) out.push("Task tracker: its issues are tasks of your projects");
  if (can.code) out.push("Code host: pull requests for runs");
  const tools = can.tools ?? [];
  if (tools.length > 0) {
    out.push(
      `${tools.length === 1 ? "A tool" : `${tools.length} tools`} for agents: ${tools.map((t) => `${id}__${t}`).join(", ")}`,
    );
  }
  for (const s of can.steps ?? []) out.push(`Pipeline step: ${id}.${s}`);
  for (const c of can.checks ?? []) out.push(`Check: ${id}.${c}`);
  return out;
}

/** The permission lines as the panel shows them: the risky ones first, in red. */
export function permissionRows(
  lines: readonly CatalogPermission[],
): { text: string; risky: boolean; need?: string }[] {
  if (lines.length === 0) return [];
  return [...lines]
    .sort((a, b) => (a.risk === b.risk ? 0 : a.risk === "high" ? -1 : 1))
    .map((l) => ({
      text: l.text,
      risky: l.risk === "high",
      ...(l.need === undefined ? {} : { need: l.need }),
    }));
}

/** The date of a version for people: "Dec 9, 2026". */
export function versionDate(iso: string): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** The letter shown where the icon is not loaded yet. */
export const iconLetter = (title: string): string => (title.trim()[0] ?? "?").toUpperCase();

/** What the node has of the plugin, as its card and panel say it: Installed only for the catalog's own record. */
export const installedFromCatalog = (installed: CatalogInstalledView | undefined): boolean =>
  installed?.catalog === true;

/** Where the plugin will appear once installed, by its parts: no choice is asked (decision 10 of the plan). */
export function appearsIn(can: CatalogCan): string[] {
  const out: string[] = [];
  if (can.tasks) out.push("Task sources");
  if ((can.tools?.length ?? 0) > 0) out.push("Connectors");
  if ((can.steps?.length ?? 0) > 0 || (can.checks?.length ?? 0) > 0) out.push("Pipelines");
  if (can.code) out.push("Pull requests");
  return out;
}

/**
 * A Community plugin with a permission in red: the plaque asks for "I understand…". By Kodel never does; the node
 * counts a plugin as ours only when its repository is under kodelai too, and so does the window.
 */
export const needsRiskTick = (plugin: CatalogPlugin, version: CatalogVersion): boolean =>
  !(plugin.official && isOfficialRepository(plugin.repository)) &&
  version.permissions.some((l) => l.risk === "high");

/** The options the plaque asks for: those of the node once, those of `scope: project` under each project ticked. */
export function plaqueOptions(version: CatalogVersion): {
  node: CatalogOption[];
  project: CatalogOption[];
} {
  const all = version.options ?? [];
  return {
    node: all.filter((o) => (o.scope ?? "node") === "node"),
    project: all.filter((o) => o.scope === "project"),
  };
}

/** What the person typed and ticked on the plaque. */
export interface PlaqueState {
  /** The projects ticked, by id. */
  projects: string[];
  /** The values of the node's options, as typed. */
  node: Record<string, string>;
  /** The values of `scope: project`, by project id. */
  project: Record<string, Record<string, string>>;
  replace: boolean;
  risk: boolean;
}

/** A field's label: its title, else its name in words. */
export const optionLabel = (o: CatalogOption): string =>
  o.title ?? o.name.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());

/**
 * Why Install cannot be pressed yet, in the person's words, or undefined when it can. The first thing missing is said:
 * a project, a required value, Replace, the risk tick.
 */
export function installBlocker(
  plugin: CatalogPlugin,
  version: CatalogVersion,
  ctx: { installed?: CatalogInstalledView; hasProjects: boolean },
  state: PlaqueState,
): string | undefined {
  if (ctx.hasProjects && state.projects.length === 0) return "Pick a project";
  const fields = plaqueOptions(version);
  for (const o of fields.node) {
    if (o.required && (state.node[o.name] ?? "").trim() === "") return `Fill in ${optionLabel(o)}`;
  }
  for (const p of state.projects) {
    for (const o of fields.project) {
      if (o.required && (state.project[p]?.[o.name] ?? "").trim() === "")
        return `Fill in ${optionLabel(o)} for ${p}`;
    }
  }
  if (ctx.installed !== undefined && !ctx.installed.catalog && !state.replace)
    return "Tick Replace first";
  if (needsRiskTick(plugin, version) && !state.risk) return "Tick the box above first";
  return undefined;
}

const filled = (values: Record<string, string> | undefined): Record<string, string> =>
  Object.fromEntries(
    Object.entries(values ?? {})
      .map(([k, v]) => [k, v.trim()] as const)
      .filter(([, v]) => v !== ""),
  );

/**
 * What Install sends: the version shown, the key of the permission lines shown (the node compares it with the code),
 * the values typed (empty ones left out) and the ticks.
 */
export function installBodyOf(
  plugin: CatalogPlugin,
  version: CatalogVersion,
  state: PlaqueState,
): CatalogInstallBody {
  const fields = plaqueOptions(version);
  const projectNames = new Set(fields.project.map((o) => o.name));
  const nodeNames = new Set(fields.node.map((o) => o.name));
  const only = (values: Record<string, string>, names: Set<string>) =>
    Object.fromEntries(Object.entries(values).filter(([k]) => names.has(k)));
  return {
    version: version.version,
    shown: shownKey(version.permissions),
    confirmed: needsRiskTick(plugin, version) && state.risk,
    options: only(filled(state.node), nodeNames),
    projects: state.projects.map((project) => {
      const options = only(filled(state.project[project]), projectNames);
      return Object.keys(options).length === 0 ? { project } : { project, options };
    }),
    replace: state.replace,
  };
}
