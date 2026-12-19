/**
 * The migration of a node's plugins into their one records (TASK-Y5R7, task 6): a pure function over what the files
 * say today, so whoever calls it on the same snapshot gets the same records. It turns on only what was on (a trusted
 * task source turns on `tasks`, and `code` when its manifest names a code host; a grant of an approved plugin
 * connector turns on `tools`, and `steps` when the connector's id is the plugin's) and never moves a project to other
 * code without the person: a project whose plugin came from another source keeps its part off, with the reason.
 *
 * One record holds one source. The candidates are the trusted task sources and the approved connector of a plugin,
 * grouped by where the code comes from and its tree; the group with the most parts turned on wins, then the one
 * trusted last. An approved connector whose code lost stays in the catalog as it is: what its grants and the manager
 * are served does not change under them. A connector whose approval does not hold stays there too.
 */
import { stableJson } from "../canonical";
import type { PluginPartState, PluginRecord, PluginRecordProject } from "./installed";
import { PLUGIN_RECORD_VERSION } from "./installed";
import type { TrustVia } from "./trust";

/** One task source `plugin:<id>` of a project, as it was read and checked against the project's trust. */
export interface SeenTaskSource {
  /** The project's folder relative to the base: `projects/<id>`, `checkouts/<key>`. */
  project: string;
  plugin: string;
  /** The source's `from` as the settings give it. */
  from: string;
  /** The source's options as the settings give them. */
  options: Record<string, unknown>;
  /** The branch or tag a git source follows (`<id>.ref.json`). */
  ref?: string;
  check:
    | {
        ok: true;
        /** `formatFrom` of the parsed source. */
        from: string;
        /** `pluginSourceKey`: where the code comes from, without its version. */
        key: string;
        tree: string;
        manifest: string;
        version: string;
        /** The hosts the manifest serves as a code host; empty when none. */
        code_hosts: string[];
        /** What trusts the code here: the person's record, kodel (bundled) or the acceptance of a version. */
        trusted:
          | { by: "record"; at: string; via: TrustVia; off: string[] }
          | { by: "kodel" }
          | { by: "acceptance"; off: string[] }
          | { by: "none"; reason: string };
      }
    | {
        ok: false;
        reason: string;
        /** The hosts a manifest read alone names, when it can be read. */
        code_hosts: string[];
      };
}

/** One connector of transport `plugin` of the node's catalog, its plugin read and its approval checked. */
export interface SeenConnector {
  /** The connector's id in the catalog. */
  id: string;
  /** The id of its plugin's manifest; absent when the plugin cannot be read (it then stays in the catalog). */
  plugin?: string;
  /** The transport's `from`: a folder, `~/…`, `builtin:<name>` or `plugin:<id>@v<N>` (a version of Develop). */
  from: string;
  /** The transport's options: the node's options of the record. */
  options: Record<string, unknown>;
  title?: string;
  timeout_s?: number;
  log?: "full" | "args_off";
  /** The entry's masks (`tools.allow`). */
  allow?: string[];
  check:
    | {
        ok: true;
        /** `formatFrom` of the source the record names: the folder, or `builtin:<name>`. */
        from: string;
        /** `pluginSourceKey` of that source. */
        key: string;
        tree: string;
        manifest: string;
        version: string;
        /** Whether the manifest adds kinds of steps or checks. */
        kinds: boolean;
        /**
         * Whether the approval holds for the code on disk now: read again and hashed (never copied), or, for a plugin
         * kodel ships, by its transport alone (its code is kodel's, of every version).
         */
        approved:
          | { by: "person"; at: string; via: TrustVia }
          | { by: "kodel" }
          | { by: "none"; reason: string };
      }
    | { ok: false; reason: string };
}

/** A project's grant of a connector (`connectors.<id>` of its settings). */
export interface SeenGrant {
  project: string;
  connector: string;
  /** The grant's masks; absent: every tool. */
  allow?: string[];
}

/** What a migration found for one plugin. */
export interface MigratedPlugin {
  record: PluginRecord;
  /** The source of each project as the settings give it, to run it while its line still has `from`. */
  lines: Record<string, { from: string; options: Record<string, unknown> }>;
  /** The connector of the catalog the record took in, its entry then left out of the catalog. */
  connector?: string;
}

export interface MigrationInput {
  sources: SeenTaskSource[];
  /** When the migration runs: `migrated.at`. */
  now: string;
  /** The hash of the config a trust pins (`canonicalConfigV3`) for a source and its options. */
  configHash: (plugin: string, from: string, options: Record<string, unknown>) => string;
}

export interface NodeMigrationInput extends MigrationInput {
  /** Every connector of transport `plugin` in the catalog. */
  connectors: SeenConnector[];
  /** Every grant of a connector in the projects' settings. */
  grants: SeenGrant[];
  /** The ids of the catalog's other connectors (HTTP, stdio): names a record's tools may not take. */
  catalog: string[];
  /** The connectors the manager is granted (`manager.connectors` of the registry), read only. */
  manager?: string[];
}

/** What the node's migration gives, and what writing it takes out of the old files. */
export interface NodeMigration {
  plugins: Map<string, MigratedPlugin>;
  /** The connectors that leave the catalog for a record, sorted. */
  catalogRemoved: string[];
  /** By project: the grants that leave its settings for a record's `tools` part. */
  grantsRemoved: Record<string, string[]>;
  /** By project: the plugins whose task source line leaves `from` and `options` for the record. */
  sourcesMoved: Record<string, string[]>;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const sortedKeys = <T>(o: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(o).sort(([a], [b]) => cmp(a, b)));

const reasonOther = (from: string, version: string, winner: string): string =>
  `the plugin came from ${from} (${version}) here; turn it on to use ${winner}`;

/** Migrate the task sources of every project into one record per plugin (no connector of the catalog seen). */
export function migrateTaskSources(input: MigrationInput): Map<string, MigratedPlugin> {
  return migrateNode({ ...input, connectors: [], grants: [], catalog: [] }).plugins;
}

/** Migrate the task sources and the plugin connectors of a node into one record per plugin. */
export function migrateNode(input: NodeMigrationInput): NodeMigration {
  const ids = new Set<string>();
  for (const s of input.sources) ids.add(s.plugin);
  // A version of Develop (`plugin:<id>@v<N>`) stays in the catalog, and so does a plugin that cannot be read.
  const movable = input.connectors.filter(
    (c) => c.plugin !== undefined && c.check.ok && !c.from.startsWith("plugin:"),
  );
  for (const c of movable) ids.add(c.plugin as string);

  const plugins = new Map<string, MigratedPlugin>();
  for (const plugin of [...ids].sort()) {
    const seen = input.sources
      .filter((s) => s.plugin === plugin)
      .sort((a, b) => cmp(a.project, b.project));
    // The connector a record may take in: the one named as the plugin, else the first by name; the others stay.
    const mine = movable.filter((c) => c.plugin === plugin).sort((a, b) => cmp(a.id, b.id));
    const connector = mine.find((c) => c.id === plugin) ?? mine[0];
    const grants = connector === undefined ? [] : grantsOf(input, connector.id);
    plugins.set(plugin, migrateOne(plugin, seen, connector, grants, input));
  }

  nameTools(plugins, input);

  const catalogRemoved: string[] = [];
  const grantsRemoved: Record<string, string[]> = {};
  const sourcesMoved: Record<string, string[]> = {};
  for (const [plugin, m] of plugins) {
    if (m.connector !== undefined) {
      catalogRemoved.push(m.connector);
      for (const g of grantsOf(input, m.connector)) {
        grantsRemoved[g.project] = [...(grantsRemoved[g.project] ?? []), m.connector];
      }
    }
    for (const project of Object.keys(m.lines)) {
      sourcesMoved[project] = [...(sourcesMoved[project] ?? []), plugin];
    }
  }
  for (const list of [...Object.values(grantsRemoved), ...Object.values(sourcesMoved)]) list.sort();
  return {
    plugins,
    catalogRemoved: catalogRemoved.sort(),
    grantsRemoved: sortedKeys(grantsRemoved),
    sourcesMoved: sortedKeys(sourcesMoved),
  };
}

const grantsOf = (input: NodeMigrationInput, connector: string): SeenGrant[] =>
  input.grants.filter((g) => g.connector === connector).sort((a, b) => cmp(a.project, b.project));

interface Group {
  key: string;
  sources: SeenTaskSource[];
  connector: boolean;
  parts: number;
  /** When the person last trusted it; empty when kodel or an acceptance does. */
  at: string;
}

type ConnectorCheck = Extract<SeenConnector["check"], { ok: true }>;

function migrateOne(
  plugin: string,
  seen: SeenTaskSource[],
  connector: SeenConnector | undefined,
  grants: SeenGrant[],
  input: NodeMigrationInput,
): MigratedPlugin {
  const manager = new Set(input.manager ?? []);
  const groups = new Map<string, Group>();
  const groupOf = (key: string): Group => {
    const g = groups.get(key) ?? { key, sources: [], connector: false, parts: 0, at: "" };
    groups.set(key, g);
    return g;
  };
  // The candidates: the sources whose code is trusted here as it is on disk now, grouped by source and code.
  for (const s of seen) {
    if (!s.check.ok || s.check.trusted.by === "none") continue;
    const g = groupOf(`${s.check.key}\n${s.check.tree}`);
    g.sources.push(s);
    g.parts += 1 + (s.check.code_hosts.length > 0 ? 1 : 0);
    const at = s.check.trusted.by === "record" ? s.check.trusted.at : "";
    if (at > g.at) g.at = at;
  }
  const cc: ConnectorCheck | undefined = connector?.check.ok === true ? connector.check : undefined;
  const approved = cc !== undefined && cc.approved.by !== "none";
  if (connector !== undefined && cc !== undefined && approved) {
    const g = groupOf(`${cc.key}\n${cc.tree}`);
    g.connector = true;
    const steps = connector.id === plugin && cc.kinds ? 1 : 0;
    g.parts += grants.length * (1 + steps) + (manager.has(connector.id) ? 1 : 0);
    const at = cc.approved.by === "person" ? cc.approved.at : "";
    if (at > g.at) g.at = at;
  }
  const winner = [...groups.values()].sort(
    (a, b) => b.parts - a.parts || cmp(b.at, a.at) || cmp(a.key, b.key),
  )[0];
  const won = new Set(winner?.sources ?? []);
  const connectorWon = winner?.connector === true;
  const firstCheck = winner?.sources[0]?.check;
  const winnerCode =
    firstCheck?.ok === true ? firstCheck : connectorWon && cc !== undefined ? cc : undefined;
  // A connector whose approval does not hold runs nothing and carries nothing: it stays in the catalog as it is, where
  // the person approves it (the next migration takes it in then). One whose code lost stays too.
  const moved = connector !== undefined && approved && connectorWon ? connector : undefined;
  const from =
    winnerCode?.from ??
    (seen.length > 0
      ? mostCommon(seen.map((s) => (s.check.ok ? s.check.from : s.from)))
      : (cc?.from ?? ""));

  // The node's options: the connector's (its tools and the manager ran with them), else the values every project of
  // the winning source gives alike.
  const nodeOptions: Record<string, unknown> = {};
  if (moved !== undefined) Object.assign(nodeOptions, moved.options);
  else if (winner !== undefined) {
    const [head, ...rest] = winner.sources;
    for (const [k, v] of Object.entries(head?.options ?? {})) {
      if (rest.every((m) => k in m.options && stableJson(m.options[k]) === stableJson(v))) {
        nodeOptions[k] = v;
      }
    }
  }

  const projects: Record<string, PluginRecordProject> = {};
  const lines: MigratedPlugin["lines"] = {};
  for (const s of seen) {
    lines[s.project] = { from: s.from, options: s.options };
    const own: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(s.options)) {
      if (!(k in nodeOptions) || stableJson(nodeOptions[k]) !== stableJson(v)) own[k] = v;
    }
    const hosts = s.check.code_hosts;
    let state: PluginPartState;
    if (won.has(s)) state = { on: true };
    else if (!s.check.ok) state = { on: false, reason: s.check.reason };
    else if (s.check.trusted.by === "none") state = { on: false, reason: s.check.trusted.reason };
    else state = { on: false, reason: reasonOther(s.check.from, s.check.version, from) };
    projects[s.project] = {
      parts: { tasks: state, ...(hosts.length > 0 ? { code: { ...state } } : {}) },
      ...(Object.keys(own).length === 0 ? {} : { options: sortedKeys(own) }),
      ...(state.on && s.check.ok
        ? { config: input.configHash(plugin, s.check.from, { ...nodeOptions, ...own }) }
        : {}),
    };
  }

  if (moved !== undefined && cc !== undefined) {
    const steps = moved.id === plugin && cc.kinds;
    for (const g of grants) {
      let state: PluginPartState;
      if (cc.approved.by === "none") state = { on: false, reason: cc.approved.reason };
      else {
        const differ = differingKeys(lines[g.project]?.options, moved.options);
        state =
          differ.length === 0
            ? { on: true }
            : {
                on: false,
                reason: `the connector's settings differ from the task source's here: ${differ.join(", ")}`,
              };
      }
      const project = projects[g.project] ?? { parts: {} };
      project.parts = {
        ...project.parts,
        tools: { ...state, ...(g.allow === undefined ? {} : { allow: [...g.allow] }) },
        ...(steps ? { steps: { ...state } } : {}),
      };
      if (state.on && project.config === undefined) {
        project.config = input.configHash(plugin, cc.from, nodeOptions);
      }
      projects[g.project] = project;
    }
  }

  // The trust of the winning source: the latest of the person's decisions in it (a trust, an approval), the cuts of
  // every trust of its projects (an approval has none).
  const decisions: { at: string; via: TrustVia }[] = [];
  for (const m of winner?.sources ?? []) {
    if (m.check.ok && m.check.trusted.by === "record") {
      decisions.push({ at: m.check.trusted.at, via: m.check.trusted.via });
    }
  }
  if (connectorWon && cc?.approved.by === "person") {
    decisions.push({ at: cc.approved.at, via: cc.approved.via });
  }
  const latest = decisions.sort((a, b) => cmp(b.at, a.at))[0];
  const off = new Set<string>();
  for (const m of winner?.sources ?? []) {
    if (!m.check.ok) continue;
    const t = m.check.trusted;
    if (t.by === "record" || t.by === "acceptance") for (const k of t.off) off.add(k);
  }
  const refs = (winner?.sources ?? []).flatMap((m) => (m.ref === undefined ? [] : [m.ref]));
  const ref = refs.length === 0 ? undefined : mostCommon(refs);

  const record: PluginRecord = {
    v: PLUGIN_RECORD_VERSION,
    plugin,
    source: { from, ...(ref === undefined ? {} : { ref }) },
    ...(latest !== undefined && winnerCode !== undefined
      ? {
          trust: {
            trusted_at: latest.at,
            via: latest.via,
            version: winnerCode.version,
            hashes: {
              tree: winnerCode.tree,
              manifest: winnerCode.manifest,
              config: input.configHash(plugin, winnerCode.from, nodeOptions),
            },
          },
        }
      : {}),
    ...(off.size === 0 ? {} : { off: [...off].sort() }),
    ...(Object.keys(nodeOptions).length === 0 ? {} : { options: sortedKeys(nodeOptions) }),
    ...(moved === undefined
      ? {}
      : {
          connector: {
            name: moved.id,
            ...(moved.title === undefined ? {} : { title: moved.title }),
            ...(moved.timeout_s === undefined ? {} : { timeout_s: moved.timeout_s }),
            ...(moved.log === undefined ? {} : { log: moved.log }),
            ...(moved.allow === undefined ? {} : { allow: [...moved.allow] }),
          },
        }),
    projects: sortedKeys(projects),
    migrated: {
      at: input.now,
      from: [
        ...seen.map((s) => `tasks:${s.project}`),
        ...(moved === undefined ? [] : [`connector:${moved.id}`]),
      ],
    },
  };
  return { record, lines, ...(moved === undefined ? {} : { connector: moved.id }) };
}

/**
 * The names the records' tools go by are unique among the records and the catalog. A record that took no connector
 * is named as its plugin; when that name is taken (a connector of the catalog, or one another record took in, serves
 * under it) the record gets `<id>-plugin`, and none of its parts is a tool yet.
 */
function nameTools(plugins: Map<string, MigratedPlugin>, input: NodeMigrationInput): void {
  const taken = new Set<string>([...input.catalog, ...input.connectors.map((c) => c.id)]);
  for (const [plugin, m] of plugins) {
    if (m.record.connector !== undefined || !taken.has(plugin)) continue;
    let name = `${plugin}-plugin`;
    for (let n = 2; taken.has(name) || name.length > 31; n++) {
      name = `${plugin.slice(0, 22)}-plugin${n}`;
    }
    taken.add(name);
    m.record.connector = { name };
  }
}

/** The options whose values differ between a project's task source and the connector, sorted; none without a source. */
function differingKeys(
  task: Record<string, unknown> | undefined,
  connector: Record<string, unknown>,
): string[] {
  if (task === undefined) return [];
  const keys = new Set([...Object.keys(task), ...Object.keys(connector)]);
  return [...keys]
    .filter((k) => stableJson(task[k] ?? null) !== stableJson(connector[k] ?? null))
    .sort();
}

/** The value given most often; among equals, the first in order. */
function mostCommon(values: string[]): string {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))[0]?.[0] ?? "";
}
