/**
 * The plugins of a project as their one records say (TASK-Y5R7, task 6): which parts are on, off with a reason, or
 * absent, and the entry that runs for each. A plugin with a record on disk is read from it; one without is migrated in
 * memory from what the files say today (`migrateNodeInMemory`), over every project and the catalog of the node, so
 * whoever reads gets the same answer. Nothing here writes: the node and the person's commands write the migration.
 */
import { createHash } from "node:crypto";
import { relative, sep } from "node:path";
import { stableJson } from "@kodel-ai/pipeline-core";
import { LOCAL_SOURCE, type TaskSourceSettings } from "@kodel-ai/pipeline-core/node";
import {
  effectiveOptions,
  PLUGIN_PARTS,
  type PluginPart,
  type PluginPartState,
  type PluginRecord,
} from "@kodel-ai/pipeline-core/plugins";
import { type ProjectHome, readProjectSettings } from "../project-settings";
import { InstalledPlugins } from "./installed-store";
import { hostsNamed, migrateNodeInMemory, type SeenNode } from "./node-migration";
import { type PluginEntry, PluginStore } from "./store";

/** One part of a plugin in a project. */
export interface PluginPartView {
  plugin: string;
  part: PluginPart;
  state: PluginPartState;
  record: PluginRecord;
  /**
   * What runs: the project's own source while its line still names `from` (the same source and options the record
   * gives a part that is on), else the record's source with the options in force in the project.
   */
  entry: PluginEntry;
  /** The entry is the project's own source line (it still names `from`): what ran before the record. */
  fromLine: boolean;
  /** The hosts the plugin serves as a code host, as its manifest says. */
  codeHosts: string[];
  /** Why the plugin's source could not be read in this project, when it could not. */
  problem?: unknown;
}

/** The project's folder relative to the base, the key of its trust and of its part in a record. */
export const projectKeyOf = (base: string, home: ProjectHome): string =>
  relative(base, home.folder).split(sep).join("/");

const pluginIdOf = (kind: string): string | undefined =>
  kind.startsWith("plugin:") ? kind.slice("plugin:".length) : undefined;

export interface PluginPartsOptions {
  store?: PluginStore;
  /** When an in-memory migration runs; now by default. */
  now?: Date;
}

/**
 * The parts of the plugins of a project: those of its task sources, in their order, then those of the records on disk
 * that give the project a part without a task source (its code host alone), by id; each in the order of
 * `PLUGIN_PARTS`. A part the record does not have is absent here too.
 */
export async function pluginPartsOf(
  base: string,
  home: ProjectHome,
  o: PluginPartsOptions = {},
): Promise<PluginPartView[]> {
  const store = o.store ?? new PluginStore(base);
  const project = projectKeyOf(base, home);
  const settings = await readProjectSettings(home);
  const lines = new Map<string, TaskSourceSettings>();
  for (const line of settings.tasks.sources) {
    const id = line.kind === LOCAL_SOURCE ? undefined : pluginIdOf(line.kind);
    if (id !== undefined && !lines.has(id)) lines.set(id, line);
  }
  const installed = new InstalledPlugins(base);
  // A record that gives this project a part with no line of its own (Code turned on alone, or Tasks turned off).
  for (const record of await installed.list()) {
    if (lines.has(record.plugin) || record.projects[project] === undefined) continue;
    lines.set(record.plugin, {
      kind: `plugin:${record.plugin}`,
      name: record.plugin,
      options: {},
    } as unknown as TaskSourceSettings);
  }
  const out: PluginPartView[] = [];
  for (const [plugin, line] of lines) {
    const kept = await installed.read(plugin);
    let record: PluginRecord | undefined = kept;
    let seen: SeenNode | undefined;
    if (record === undefined) {
      if (line.from === undefined) continue;
      const migration = await migrateNodeInMemory(base, {
        store,
        plugin,
        ...(o.now === undefined ? {} : { now: o.now }),
      });
      seen = migration.seen;
      record = migration.plugins.get(plugin)?.record;
    }
    const parts = record?.projects[project]?.parts;
    if (record === undefined || parts === undefined) continue;
    const mine = seen?.sources.find((s) => s.project === project);
    // Until the record is written, a line that names its code runs it as before; a record on disk rules.
    const fromLine = kept === undefined && line.from !== undefined;
    const entry: PluginEntry = fromLine
      ? (line as unknown as PluginEntry)
      : ({
          ...line,
          from: record.source.from,
          options: effectiveOptions(record, project),
        } as unknown as PluginEntry);
    const codeHosts = mine?.check.code_hosts ?? (await hostsNamed(store, plugin, entry.from));
    const problem = seen?.problems.get(`${project}\n${plugin}`);
    for (const part of PLUGIN_PARTS) {
      const state = parts[part];
      // A project's tools and steps are read by the connectors and the steps of the node, not as a task source.
      if (state === undefined || part === "tools" || part === "steps") continue;
      out.push({
        plugin,
        part,
        state,
        record,
        entry,
        fromLine,
        codeHosts,
        ...(problem === undefined ? {} : { problem }),
      });
    }
  }
  return out;
}

/**
 * What the records on disk say a project runs (TASK-Y5R7, task 6): a hash of the fields of each record that decide it
 * (its source, trust, cuts, options, connector and the project's parts), so a change of them opens the project again;
 * the ref a source follows, the migration's note, an offer and the audit change nothing it runs.
 */
export async function pluginStamp(base: string, project: string): Promise<string> {
  let records: PluginRecord[];
  let unreadable: string[];
  try {
    const scanned = await new InstalledPlugins(base).scan();
    records = scanned.records;
    unreadable = scanned.unreadable.map((u) => u.plugin);
  } catch {
    return "unreadable";
  }
  const mine = records.filter((r) => r.projects[project] !== undefined);
  if (mine.length === 0 && unreadable.length === 0) return "none";
  const hash = createHash("sha256");
  // A record that became unreadable (a newer kodel wrote it) opens the project again: its plugin no longer runs.
  for (const id of unreadable) hash.update(`unreadable:${id}\0`);
  for (const r of mine) {
    hash.update(
      stableJson({
        plugin: r.plugin,
        from: r.source.from,
        trust: r.trust ?? null,
        off: r.off ?? [],
        options: r.options ?? {},
        connector: r.connector ?? null,
        project: r.projects[project],
      }),
    );
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}
