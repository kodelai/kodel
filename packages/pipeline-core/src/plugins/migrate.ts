/**
 * The migration of a node's plugins into their one records (TASK-Y5R7, task 6): a pure function over what the files
 * say today, so whoever calls it on the same snapshot gets the same records. It turns on only what was on (a trusted
 * task source turns on `tasks`, and `code` when its manifest names a code host) and never moves a project to other
 * code without the person: a project whose plugin came from another source keeps its part off, with the reason.
 *
 * This part reads the task sources of the projects. The connectors of the node's catalog come in as well later
 * (`tools`, `steps`), through the same choice of a source.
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

/** What a migration found for one plugin. */
export interface MigratedPlugin {
  record: PluginRecord;
  /** The source of each project as the settings give it, to run it while its line still has `from`. */
  lines: Record<string, { from: string; options: Record<string, unknown> }>;
}

export interface MigrationInput {
  sources: SeenTaskSource[];
  /** When the migration runs: `migrated.at`. */
  now: string;
  /** The hash of the config a trust pins (`canonicalConfigV3`) for a source and its options. */
  configHash: (plugin: string, from: string, options: Record<string, unknown>) => string;
}

const sortedKeys = <T>(o: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

const reasonOther = (from: string, version: string, winner: string): string =>
  `the plugin came from ${from} (${version}) here; turn it on to use ${winner}`;

/** Migrate the task sources of every project into one record per plugin. */
export function migrateTaskSources(input: MigrationInput): Map<string, MigratedPlugin> {
  const byPlugin = new Map<string, SeenTaskSource[]>();
  for (const s of input.sources) {
    const list = byPlugin.get(s.plugin) ?? [];
    list.push(s);
    byPlugin.set(s.plugin, list);
  }
  const out = new Map<string, MigratedPlugin>();
  for (const plugin of [...byPlugin.keys()].sort()) {
    const seen = (byPlugin.get(plugin) ?? []).sort((a, b) =>
      a.project < b.project ? -1 : a.project > b.project ? 1 : 0,
    );
    out.set(plugin, migrateOne(plugin, seen, input));
  }
  return out;
}

interface Group {
  key: string;
  members: SeenTaskSource[];
  parts: number;
  latest: string;
}

function migrateOne(plugin: string, seen: SeenTaskSource[], input: MigrationInput): MigratedPlugin {
  // The candidates: the sources whose code is trusted here as it is on disk now, grouped by source and code.
  const groups = new Map<string, Group>();
  for (const s of seen) {
    if (!s.check.ok || s.check.trusted.by === "none") continue;
    const key = `${s.check.key}\n${s.check.tree}`;
    const g = groups.get(key) ?? { key, members: [], parts: 0, latest: "" };
    g.members.push(s);
    g.parts += 1 + (s.check.code_hosts.length > 0 ? 1 : 0);
    const at = s.check.trusted.by === "record" ? s.check.trusted.at : "";
    if (at > g.latest) g.latest = at;
    groups.set(key, g);
  }
  const winner = [...groups.values()].sort(
    (a, b) =>
      b.parts - a.parts ||
      (a.latest < b.latest ? 1 : a.latest > b.latest ? -1 : 0) ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  )[0];
  const won = new Set(winner?.members ?? []);
  const first = winner?.members[0];
  const winnerCheck = first?.check.ok ? first.check : undefined;
  const from =
    winnerCheck?.from ?? mostCommon(seen.map((s) => (s.check.ok ? s.check.from : s.from)));

  // The node's options: the values every project of the winning source gives alike.
  const nodeOptions: Record<string, unknown> = {};
  if (winner !== undefined) {
    const [head, ...rest] = winner.members;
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
    const project: PluginRecordProject = {
      parts: { tasks: state, ...(hosts.length > 0 ? { code: { ...state } } : {}) },
      ...(Object.keys(own).length === 0 ? {} : { options: sortedKeys(own) }),
      ...(state.on && s.check.ok
        ? { config: input.configHash(plugin, s.check.from, { ...nodeOptions, ...own }) }
        : {}),
    };
    projects[s.project] = project;
  }

  // The trust of the winning source: the latest of the person's records in it, the cuts of all of them.
  const records = (winner?.members ?? []).flatMap((m) =>
    m.check.ok && m.check.trusted.by === "record" ? [{ m, t: m.check.trusted }] : [],
  );
  const latest = records.sort((a, b) => (a.t.at < b.t.at ? 1 : a.t.at > b.t.at ? -1 : 0))[0];
  const off = new Set<string>();
  for (const m of winner?.members ?? []) {
    if (!m.check.ok) continue;
    const t = m.check.trusted;
    if (t.by === "record" || t.by === "acceptance") for (const k of t.off) off.add(k);
  }
  const refs = (winner?.members ?? []).flatMap((m) => (m.ref === undefined ? [] : [m.ref]));
  const ref = refs.length === 0 ? undefined : mostCommon(refs);

  const record: PluginRecord = {
    v: PLUGIN_RECORD_VERSION,
    plugin,
    source: { from, ...(ref === undefined ? {} : { ref }) },
    ...(latest !== undefined && winnerCheck !== undefined
      ? {
          trust: {
            trusted_at: latest.t.at,
            via: latest.t.via,
            version: winnerCheck.version,
            hashes: {
              tree: winnerCheck.tree,
              manifest: winnerCheck.manifest,
              config: input.configHash(plugin, winnerCheck.from, nodeOptions),
            },
          },
        }
      : {}),
    ...(off.size === 0 ? {} : { off: [...off].sort() }),
    ...(Object.keys(nodeOptions).length === 0 ? {} : { options: sortedKeys(nodeOptions) }),
    projects: sortedKeys(projects),
    migrated: { at: input.now, from: seen.map((s) => `tasks:${s.project}`) },
  };
  return { record, lines };
}

/** The value given most often; among equals, the first in order. */
function mostCommon(values: string[]): string {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return (
    [...counts.entries()].sort(
      (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
    )[0]?.[0] ?? ""
  );
}
