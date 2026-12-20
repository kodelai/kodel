/**
 * What the screen of one plugin works out without drawing (plugin api 2, part 9; docs/plans/plugin_api_design.md,
 * section 13): its state in a word and the one action that fixes it, what it can do, what it may do, its settings
 * without the secret fields, its secrets and sign-ins as words. Pure, so a test reads it without a browser.
 *
 * Secrets: nothing here ever holds a secret's value. The node sends whether a secret is set, by whom and when; the
 * settings form leaves secret fields out, and `plainOptions` drops them from what is saved.
 */
import type {
  BuiltinConnectorBody,
  ConnectorProbeView,
  InstalledPluginView,
  NodeConnectorView,
  PluginAuthView,
  PluginDoctorEntryView,
  PluginOptionsSchema,
  PluginPermissionView,
  PluginSecretFieldView,
  PluginSignInView,
  PluginUpdateView,
  PluginView,
  ProjectConnectorView,
} from "@kodel-ai/node-client";
import { BUILTIN_GITHUB, optionLabel } from "./plugins-model";

/** The mark of a plugin installed from the plugin catalog (`docs/plugins.md`, "The mark of the catalog"). */
const CATALOG_MARK = "catalog:kodel";

/**
 * How the card finds newer code of a plugin: a plugin of the catalog follows the catalog's versions, which the node
 * looks for on its own and Installed updates to (it has no git path); one from git is fetched again on request;
 * a folder or a bundled plugin has neither.
 */
export function versionsWay(
  from: string,
  record: InstalledPluginView | null | undefined,
): "catalog" | "git" | "none" {
  if (record?.ref === CATALOG_MARK) return "catalog";
  return from.startsWith("git:") ? "git" : "none";
}

export type Tone = "ok" | "wait" | "bad" | "update";

/** The action of the header: the one thing the person does next. */
export type MainAction =
  | { kind: "trust"; label: string }
  | { kind: "token"; label: string; field: string }
  | { kind: "sign_in"; label: string; name: string }
  | { kind: "update"; label: string };

export interface PluginState {
  word: string;
  tone: Tone;
  /** One line under the header that says what is wrong and what to do; absent when it works. */
  note?: string;
  action?: MainAction;
}

/** The plugin's state as the person reads it (section 13, "Состояния плагина"), most urgent first. */
export function pluginState(
  p: PluginView,
  auth: PluginAuthView | undefined,
  doctor: PluginDoctorEntryView | undefined,
): PluginState {
  if (p.state === "broken")
    return {
      word: "Error",
      tone: "bad",
      note: p.problem?.message ?? "Kodel cannot read this plugin.",
    };
  if (p.state === "untrusted")
    return {
      word: "Waits for trust",
      tone: "wait",
      note: "Its code does not run until you read what it may do and trust it.",
      action: { kind: "trust", label: "Review and trust" },
    };
  if (p.state === "changed")
    return {
      word: "Waits for trust",
      tone: "wait",
      note: `Its ${changedWords(p.changed)} changed since you trusted it, so it is off until you look again.`,
      action: { kind: "trust", label: "Review and trust" },
    };
  const wait = auth?.waits[0];
  if (wait?.kind === "secret")
    return {
      word: "Needs a token",
      tone: "wait",
      note: `It does not start until you set ${wait.title}.`,
      action: { kind: "token", label: `Set ${wait.title}`, field: wait.name },
    };
  if (wait?.kind === "sign_in")
    return {
      word: "Needs sign-in",
      tone: "wait",
      note:
        wait.reason ??
        `It does not start until you sign in to ${wait.title}. Kodel keeps the token and renews it.`,
      ...(wait.reason === undefined
        ? { action: { kind: "sign_in", label: `Sign in to ${wait.title}`, name: wait.name } }
        : {}),
    };
  const missing = Object.entries(p.secrets ?? {}).filter(([, set]) => !set);
  if (missing.length > 0)
    return {
      word: "Needs a token",
      tone: "wait",
      note: `It reads ${missing.map(([n]) => n).join(", ")}, which the project's secrets do not hold.`,
    };
  if (p.update !== undefined && p.update.retagged !== true)
    return {
      word: "Update available",
      tone: "update",
      action: { kind: "update", label: `Update to ${p.update.version}` },
    };
  const problem = doctor?.ok === false ? doctor.problems[0] : undefined;
  if (problem !== undefined) return { word: "Error", tone: "bad", note: problem.message };
  return { word: "Working", tone: "ok" };
}

function changedWords(changed: PluginView["changed"]): string {
  const words = (changed ?? ["code"]).map((c) => (c === "config" ? "settings" : c));
  return words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words.join("");
}

/** The plugin's name as the person reads it: the bundled GitHub one by its product. */
export const pluginTitle = (p: PluginView): string => (p.from === BUILTIN_GITHUB ? "GitHub" : p.id);

/** Where its code comes from, in words: built in, a git repository at a commit, a folder of the node. */
export function pluginSource(p: PluginView): string {
  if (p.from === BUILTIN_GITHUB) return "Built into Kodel";
  const git = /^git:(.+)#([0-9a-f]{7})[0-9a-f]*$/.exec(p.from);
  if (git) {
    const url = /^(.*?[^:/])\/\/[^/]/.exec(git[1] as string)?.[1] ?? git[1];
    return `${url} at ${git[2]}`;
  }
  return p.from.startsWith("/") ? `Folder ${p.from}` : p.from;
}

/** What its tracker keeps of a task besides the title and the body, as the summary names it (`trust.ts`). */
const TASK_FIELDS: Record<string, string> = {
  subtasks: "subtasks",
  comments: "comments",
  fields: "custom fields",
  priority: "priority",
  types: "types",
  links: "links between tasks",
  labels: "labels",
};

/** One line of the Description's features: what the plugin brings, named, then said in a sentence. */
export interface Feature {
  name: string;
  text: string;
  /** Names the sentence lists in code type (the tools), after it. */
  names?: string[];
}

/** A list in words: "a, b and c". */
const andList = (xs: readonly string[]): string =>
  xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : (xs[0] ?? "");

/**
 * The features of the Description: one line per thing the plugin brings, in the order a person meets them (its tasks,
 * the pull requests of runs, the tools of agents, each kind of step, its sections of the window). Built from the
 * summary the node reads from the manifest; nothing the person cannot read there.
 */
export function features(id: string, s: PluginView["summary"]): Feature[] {
  if (s === undefined) return [];
  const out: Feature[] = [];
  if (s.surfaces.includes("tasks")) {
    const caps = s.capabilities ?? [];
    const kept = caps.flatMap((c) => (TASK_FIELDS[c] === undefined ? [] : [TASK_FIELDS[c]]));
    const linked = caps.some((c) => c.startsWith("runs"));
    out.push({
      name: "Tasks",
      text: `Its issues become tasks of your projects${kept.length > 0 ? `, with ${andList(kept)}` : ""}.${linked ? " A run is linked to its issue." : ""}`,
    });
  }
  if (s.surfaces.includes("code")) {
    const hosts = s.code_hosts ?? [];
    out.push({
      name: "Pull requests",
      text: `A run opens and updates the pull request of its branch${hosts.length > 0 ? ` on ${andList(hosts)}` : ""}.`,
    });
  }
  const tools = s.tools ?? [];
  if (tools.length > 0 || s.surfaces.includes("tools"))
    out.push({
      name: "Tools for agents",
      text:
        tools.length === 0
          ? "Agents call its tools during a step."
          : `Agents call ${tools.length === 1 ? "its tool" : `its ${tools.length} tools`} during a step:`,
      ...(tools.length === 0 ? {} : { names: tools }),
    });
  for (const step of s.steps ?? [])
    out.push({
      name: `Step ${id}.${step.name}`,
      text: step.description ?? step.title ?? "A kind of step for pipelines.",
    });
  if (s.surfaces.includes("events"))
    out.push({ name: "Events", text: "It hears what happens to runs and tasks." });
  if (s.surfaces.includes("ui"))
    out.push({ name: "Window", text: "It adds sections of its own to the window." });
  return out;
}

/** What the Permissions read: a plugin of a project or the node's record of it, which both carry these. */
type HasPermissions = Pick<PluginView, "permissions" | "summary">;

/** The kinds of permission that read or reach something; the others act. */
const READS: ReadonlySet<PluginPermissionView["kind"]> = new Set(["network", "read", "secret"]);

/**
 * The Permissions section: what it reads and talks to, then what it can do, each line in the person's words. A line
 * the person turned off at the terminal (`kodel plugin grant --off`) stays, marked off; the window changes none.
 */
export function permissionGroups(
  p: HasPermissions,
): { title: string; lines: PluginPermissionView[] }[] {
  const lines = permissionLines(p);
  return [
    { title: "Reads and talks to", lines: lines.filter((l) => READS.has(l.kind)) },
    { title: "Can do", lines: lines.filter((l) => !READS.has(l.kind)) },
  ].filter((g) => g.lines.length > 0);
}

/**
 * "What it may do": the node's lines as the person granted them (part 4), or, from a node without them, the lines
 * of the trust summary. A host `**` and the node's GitHub sign-in are red.
 */
export function permissionLines(p: HasPermissions): PluginPermissionView[] {
  if (p.permissions !== undefined) return p.permissions;
  const s = p.summary;
  if (s === undefined) return [];
  const lines: PluginPermissionView[] = [];
  for (const host of s.talks_to)
    lines.push({
      key: `network:${host}`,
      kind: "network",
      text: host === "**" ? "Talks to any public host" : `Talks to ${host}`,
      risk: host === "**" ? "high" : "normal",
    });
  for (const name of s.reads)
    lines.push({
      key: `secret:${name}`,
      kind: "secret",
      text: `Reads the secret ${name}`,
      risk: "normal",
    });
  for (const c of s.credentials ?? [])
    lines.push({
      key: `sign_in:${c}`,
      kind: "sign_in",
      text:
        c === "github"
          ? "Sends requests to GitHub as the node's sign-in"
          : `Uses the node's sign-in ${c}`,
      risk: c === "github" ? "high" : "normal",
    });
  if (s.receives.length > 0)
    lines.push({
      key: "receives",
      kind: "read",
      text: `Receives ${s.receives.join("; ")}`,
      risk: "normal",
    });
  return lines;
}

/** Whether the person can turn single permissions off: only a node that sends them (part 4) takes the change. */
export const permissionsEditable = (p: PluginView): boolean => p.permissions !== undefined;

/** The keys that are off once `key` is turned off (`on` false) or on again. */
export function offKeys(
  lines: readonly PluginPermissionView[],
  key: string,
  on: boolean,
): string[] {
  const off = new Set(lines.filter((l) => l.off === true).map((l) => l.key));
  if (on) off.delete(key);
  else off.add(key);
  return [...off].sort();
}

/** The label of the update button: it says whether the added permissions come with it (decision 16). */
export function updateLabel(u: PluginUpdateView, allowed: ReadonlySet<string>): string {
  const grown = u.grown.length;
  if (grown === 0) return `Update to ${u.version}`;
  const taken = u.grown.filter((g) => allowed.has(g.key)).length;
  if (taken === 0) return `Update to ${u.version} without ${grown === 1 ? "it" : "them"}`;
  if (taken === grown) return `Update to ${u.version} and allow ${grown === 1 ? "it" : "them"}`;
  return `Update to ${u.version} with ${taken} of ${grown}`;
}

/** The keys of the added permissions the person allowed: only those the update offers. */
export const allowedKeys = (u: PluginUpdateView, allowed: ReadonlySet<string>): string[] =>
  u.grown.filter((g) => allowed.has(g.key)).map((g) => g.key);

/** The settings of the form: the schema without its secret fields, which are set one by one, never in the form. */
export function plainSchema(
  schema: PluginOptionsSchema | undefined,
): PluginOptionsSchema | undefined {
  if (schema === undefined) return undefined;
  const properties = Object.fromEntries(
    Object.entries(schema.properties).filter(([, prop]) => prop.secret !== true),
  );
  if (Object.keys(properties).length === 0) return undefined;
  const required = schema.required?.filter((name) => name in properties);
  return {
    ...schema,
    properties,
    ...(required === undefined ? {} : { required }),
  };
}

/** What the form saves: the options without any secret field, so a secret never travels with the settings. */
export function plainOptions(
  options: Record<string, unknown>,
  schema: PluginOptionsSchema | undefined,
): Record<string, unknown> {
  const secret = new Set(
    Object.entries(schema?.properties ?? {})
      .filter(([, prop]) => prop.secret === true)
      .map(([name]) => name),
  );
  return Object.fromEntries(Object.entries(options).filter(([name]) => !secret.has(name)));
}

/** A field's label: the manifest's `title`, else its key in words. */
export const fieldLabel = (name: string, prop: { title?: string } | undefined): string =>
  prop?.title ?? optionLabel(name);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A day as "Dec 10", with the year when it is not this one. */
export function dayWords(ms: number, now: number): string {
  const d = new Date(ms);
  const day = `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  return d.getFullYear() === new Date(now).getFullYear() ? day : `${day}, ${d.getFullYear()}`;
}

/** Who set something, in words: this machine, a terminal, a paired device. */
export function whoWords(by: string | undefined): string | undefined {
  if (by === undefined) return undefined;
  if (by === "local") return "on this machine";
  if (by === "terminal") return "in a terminal";
  if (by.startsWith("device ")) return "from a paired device";
  return undefined;
}

/** A secret's state: "Set on Dec 10 from a paired device", or "Not set". Never its value. */
export function secretWords(s: PluginSecretFieldView, now: number): string {
  if (!s.set) return s.required ? "Not set: the plugin waits for it" : "Not set";
  const when = s.set_at === undefined ? "" : ` on ${dayWords(s.set_at, now)}`;
  const who = whoWords(s.set_by);
  return `Set${when}${who === undefined ? "" : ` ${who}`}`;
}

/** Where a secret's value is kept: for the whole node, or for this project only. */
export const scopeWords = (scope: "node" | "project", project: string): string =>
  scope === "project" ? `For ${project} only` : "For every project of this node";

/** A sign-in's state in words. */
export function signInWords(s: PluginSignInView, now: number): string {
  if (s.disabled !== undefined) return s.disabled;
  // The node's own GitHub sign-in: set in the node's GitHub settings, never here.
  if (s.provider === "github" && !s.signed_in) return "The node is not signed in to GitHub";
  if (s.flows.length === 0 && !s.signed_in)
    return "Signing in this way comes in a later version of Kodel.";
  if (!s.signed_in) return s.required ? "Not signed in: the plugin waits for it" : "Not signed in";
  const who = s.account === undefined ? "Signed in" : `Signed in as ${s.account}`;
  return s.expires_at === undefined || s.expires_at > now
    ? who
    : `${who}; the token expired and Kodel renews it at the next call`;
}

/** The button that starts a sign-in names the plugin and the host it goes to, so the person sees who asks. */
export const signInButton = (s: PluginSignInView, plugin: string): string =>
  `Sign in to ${s.title ?? s.name}${s.hosts[0] === undefined ? "" : ` at ${s.hosts[0]}`} for ${plugin}`;

/** Whether a sign-in can be started from this kodel. */
export const canSignIn = (s: PluginSignInView): boolean =>
  s.disabled === undefined && s.flows.length > 0 && s.provider !== "github";

/** What a finished sign-in under way says; `undefined` while it waits. */
export function flowEnd(s: PluginSignInView): string | undefined {
  const f = s.flow;
  if (f === undefined || f.state === "waiting") return undefined;
  if (f.state === "done") return undefined;
  if (f.state === "expired") return "The code expired before you entered it. Start again.";
  if (f.state === "denied") return "The service refused the sign-in.";
  return f.message ?? "The sign-in failed.";
}

/**
 * The page the person opens to enter the code: only an https address on one of the sign-in's hosts (the node checks
 * this too); anything else, and any address of a sign-in that names no host, is not offered as a link.
 */
export function verificationLink(s: PluginSignInView): string | undefined {
  const f = s.flow;
  if (f === undefined) return undefined;
  for (const raw of [f.verification_uri_complete, f.verification_uri]) {
    if (raw === undefined) continue;
    try {
      const url = new URL(raw);
      if (url.protocol === "https:" && s.hosts.includes(url.hostname)) return url.href;
    } catch {
      // Not an address.
    }
  }
  return undefined;
}

/** Where it is used: the project and its task source, in words. */
export const usedWords = (project: string, source: string): string =>
  `Task source ${source} of ${project}`;

// ── where it works (F38) ─────────────────────────────────────────────────────────

/**
 * The bundled GitHub works in two places on today's storage: a task source of the project (its issues) and a
 * connector of the node granted to the project (the PR tools and the `github.pr` step). The panel shows both and
 * turns each on from the window.
 */
export const GITHUB_CONNECTOR = "github";

/** Whether a connector of the catalog is the GitHub that comes with kodel. */
export const isBuiltinGithub = (c: { entry: NodeConnectorView["entry"] }): boolean =>
  c.entry.transport.kind === "plugin" && c.entry.transport.from === BUILTIN_GITHUB;

/** The catalog's bundled GitHub: the one named `github` first, else any. */
export const githubConnectorOf = (
  list: readonly NodeConnectorView[],
): NodeConnectorView | undefined =>
  list.find((c) => c.id === GITHUB_CONNECTOR && isBuiltinGithub(c)) ?? list.find(isBuiltinGithub);

/**
 * Whether another connector of the person holds the name `github`. The bundled GitHub is added only under that name:
 * a step of the kind `github.pr` is served by the connector named `github`, so under another name it would serve none.
 */
export const githubNameTaken = (list: readonly NodeConnectorView[]): boolean =>
  githubConnectorOf(list) === undefined && list.some((c) => c.id === GITHUB_CONNECTOR);

/** What the window sends to add it: what `kodel connector add github --plugin builtin:github` writes. */
export const githubConnectorBody = (): BuiltinConnectorBody => ({
  id: GITHUB_CONNECTOR,
  plugin: BUILTIN_GITHUB,
  title: "GitHub",
});

/** The plugin a panel opened by this id shows: the plugin of that id, else, for `github`, the bundled GitHub. */
export const panelPluginOf = <T extends { id: string; from?: string }>(
  plugins: readonly T[],
  id: string,
): T | undefined =>
  plugins.find((x) => x.id === id) ??
  (id === GITHUB_CONNECTOR ? plugins.find((x) => x.from === BUILTIN_GITHUB) : undefined);

/** What the Task sources read to open the form that adds a source of this kind (`PENDING_SOURCE_KEY`). */
export const pendingSource = (project: string, kind: "github") => ({ project, kind });

/**
 * A change made in the Connectors screens (a grant, a revoke, an approval): GitHub's "Where it works" reads them
 * again.
 */
export const CONNECTORS_CHANGED_EVENT = "kodel:connectors-changed";

/** Where the GitHub connector stands for one project. */
export type ToolsState =
  | { kind: "none" }
  | { kind: "taken" }
  | { kind: "unapproved"; id: string; changed: boolean }
  | { kind: "not_granted"; id: string }
  | { kind: "granted"; id: string };

export function toolsState(
  node: readonly NodeConnectorView[],
  project: readonly ProjectConnectorView[],
): ToolsState {
  const c = githubConnectorOf(node);
  if (c === undefined) return githubNameTaken(node) ? { kind: "taken" } : { kind: "none" };
  if (c.approval?.fits !== true)
    return { kind: "unapproved", id: c.id, changed: c.approval !== undefined };
  const granted = project.find((p) => p.id === c.id)?.facts.grant !== undefined;
  return granted ? { kind: "granted", id: c.id } : { kind: "not_granted", id: c.id };
}

export type WhereAction =
  | { kind: "sources"; label: string }
  | { kind: "add_source"; label: string }
  | { kind: "connectors"; label: string }
  | { kind: "tools_on"; label: string }
  | { kind: "tools_off"; label: string };

export interface WhereRow {
  key: "tasks" | "tools";
  title: string;
  /** What it brings, in a few words. */
  what: string;
  /** Its state in a word or two. */
  state: string;
  tone: Tone;
  actions: WhereAction[];
}

/** The rows of "Where it works": the project's task source, then the tools and steps. */
export function whereItWorks(source: string | undefined, tools: ToolsState): WhereRow[] {
  const tasks: WhereRow =
    source === undefined
      ? {
          key: "tasks",
          title: "Tasks",
          what: "Issues as tasks",
          state: "Off",
          tone: "wait",
          actions: [{ kind: "add_source", label: "Turn on" }],
        }
      : {
          key: "tasks",
          title: "Tasks",
          what: `Issues as tasks, source ${source}`,
          state: "On",
          tone: "ok",
          actions: [{ kind: "sources", label: "Task sources →" }],
        };
  return [tasks, toolsRow(tools)];
}

/** The row of the tools and steps: the connector's state for the project and what the person can do from it. */
function toolsRow(tools: ToolsState): WhereRow {
  const row = (state: string, tone: Tone, actions: WhereAction[]): WhereRow => ({
    key: "tools",
    title: "Tools and steps",
    what: "Pull requests: the github.pr step and its tools",
    state,
    tone,
    actions,
  });
  switch (tools.kind) {
    case "none":
      return row("Off", "wait", [{ kind: "tools_on", label: "Turn on" }]);
    case "taken":
      return row("Name github is taken", "wait", [{ kind: "connectors", label: "Connectors →" }]);
    case "unapproved":
      return row(tools.changed ? "Changed, not approved" : "Not approved", "wait", [
        { kind: "tools_on", label: "Approve" },
      ]);
    case "not_granted":
      return row("Off in this project", "wait", [{ kind: "tools_on", label: "Turn on" }]);
    case "granted":
      return row("On", "ok", [
        { kind: "connectors", label: "Connectors →" },
        { kind: "tools_off", label: "Turn off" },
      ]);
  }
}

/** The calls of the node that turning the tools on and off makes. */
export interface ToolsClient {
  addBuiltinConnector(body: BuiltinConnectorBody): Promise<NodeConnectorView>;
  probeConnector(id: string, project?: string): Promise<ConnectorProbeView>;
  approveConnector(
    id: string,
    shown: { config: string; tools_hash: string },
    project?: string,
  ): Promise<NodeConnectorView>;
  grantConnector(project: string, connector: string, tools?: string[]): Promise<unknown>;
  revokeConnector(project: string, connector: string): Promise<unknown>;
}

/**
 * The first half of "Turn on": the connector in the catalog (added when missing) and, when it waits for an approval,
 * what approving it lets its code do, for the person to read before the second half.
 */
export async function prepareTools(
  api: ToolsClient,
  project: string,
  state: ToolsState,
): Promise<{ id: string; probe?: ConnectorProbeView }> {
  let id: string;
  if (state.kind === "taken")
    throw new Error("Another connector is named github: remove or rename it in Node → Connectors");
  if (state.kind === "none") id = (await api.addBuiltinConnector(githubConnectorBody())).id;
  else id = state.id;
  if (state.kind === "none" || state.kind === "unapproved")
    return { id, probe: await api.probeConnector(id, project) };
  return { id };
}

/** The second half, on the person's confirmation: approve exactly what was shown, then grant it to the project. */
export async function finishTools(
  api: ToolsClient,
  project: string,
  id: string,
  probe: ConnectorProbeView | undefined,
): Promise<void> {
  if (probe !== undefined)
    await api.approveConnector(id, { config: probe.config, tools_hash: probe.tools_hash }, project);
  await api.grantConnector(project, id);
}

/** "Turn off" takes only the project's grant: the connector and its approval stay for other projects. */
export const turnOffTools = (api: ToolsClient, project: string, id: string): Promise<unknown> =>
  api.revokeConnector(project, id);
