/**
 * The plugins of a project as their one records say (TASK-Y5R7, task 6): which parts are on, off with a reason, or
 * absent, and the entry that runs for each. A plugin with a record on disk is read from it; one without is migrated in
 * memory from what the files say today (`migrateTaskSources`), over every project of the node, so whoever reads gets
 * the same answer. Nothing here writes: the node and the person's commands write the migration (a later part).
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { stableJson } from "@kodel-ai/pipeline-core";
import {
  LOCAL_SOURCE,
  PROJECT_SETTINGS_FILE,
  type ProjectSettings,
  type TaskSourceSettings,
} from "@kodel-ai/pipeline-core/node";
import {
  canonicalConfigV3,
  effectiveOptions,
  formatFrom,
  MANIFEST_FILE,
  migrateTaskSources,
  PLUGIN_PARTS,
  type PluginManifest,
  type PluginPart,
  type PluginPartState,
  type PluginRecord,
  parseFrom,
  parseManifest,
  pluginSourceKey,
  type SeenTaskSource,
} from "@kodel-ai/pipeline-core/plugins";
import { type ProjectHome, readProjectSettings } from "../project-settings";
import { InstalledPlugins } from "./installed-store";
import { type PluginEntry, PluginStore } from "./store";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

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

/** Every folder of a project under the base that keeps settings: `projects/<id>`, `checkouts/<key>`. */
async function projectFolders(base: string): Promise<string[]> {
  const out: string[] = [];
  for (const kind of ["projects", "checkouts"]) {
    let names: string[];
    try {
      names = await readdir(join(base, kind));
    } catch {
      continue;
    }
    for (const name of names.sort()) out.push(`${kind}/${name}`);
  }
  return out;
}

async function settingsOf(base: string, folder: string): Promise<ProjectSettings | undefined> {
  const dir = join(base, ...folder.split("/"));
  try {
    await readFile(join(dir, PROJECT_SETTINGS_FILE));
  } catch {
    return undefined;
  }
  try {
    return await readProjectSettings({
      root: dir,
      folder: dir,
      file: join(dir, PROJECT_SETTINGS_FILE),
    });
  } catch {
    // A project whose settings cannot be read says so where it is opened; it gives no source here.
    return undefined;
  }
}

interface Seen {
  sources: SeenTaskSource[];
  manifests: Map<string, PluginManifest>;
  problems: Map<string, unknown>;
}

/** Read every task source of `plugin` on the node, each checked against its project's trust as it is now. */
async function seeTaskSources(base: string, store: PluginStore, plugin: string): Promise<Seen> {
  const seen: Seen = { sources: [], manifests: new Map(), problems: new Map() };
  for (const folder of await projectFolders(base)) {
    const settings = await settingsOf(base, folder);
    for (const line of settings?.tasks.sources ?? []) {
      if (pluginIdOf(line.kind) !== plugin || line.from === undefined) continue;
      const entry = line as unknown as PluginEntry;
      const ref = await store.readRef(folder, plugin);
      const base0 = {
        project: folder,
        plugin,
        from: line.from,
        options: line.options,
        ...(ref === undefined ? {} : { ref }),
      };
      try {
        const c = await store.inspect(folder, plugin, entry);
        const from = formatFrom(c.from);
        seen.manifests.set(from, c.manifest);
        let trusted: Extract<SeenTaskSource["check"], { ok: true }>["trusted"];
        if (c.accepted !== undefined) {
          const kept = await store.readTrust(folder, plugin).catch(() => undefined);
          trusted = { by: "acceptance", off: kept?.off ?? [] };
        } else if (c.record === undefined && !(c.bundled && c.changed.length === 0)) {
          trusted = { by: "none", reason: "not trusted" };
        } else if (c.changed.length > 0) {
          trusted = {
            by: "none",
            reason: `changed since it was trusted (${c.changed.join(", ")})`,
          };
        } else if (c.record !== undefined) {
          trusted = {
            by: "record",
            at: c.record.trusted_at,
            via: c.record.via,
            off: c.record.off ?? [],
          };
        } else if (c.bundled) {
          trusted = { by: "kodel" };
        } else {
          trusted = { by: "none", reason: "not trusted" };
        }
        seen.sources.push({
          ...base0,
          check: {
            ok: true,
            from,
            key: pluginSourceKey(c.from),
            tree: c.hashes.tree,
            manifest: c.hashes.manifest,
            version: c.manifest.version,
            code_hosts: [...(c.manifest.code?.hosts ?? [])],
            trusted,
          },
        });
      } catch (error) {
        seen.problems.set(folder, error);
        seen.sources.push({
          ...base0,
          check: {
            ok: false,
            reason: error instanceof Error ? error.message : String(error),
            code_hosts: await hostsNamed(store, plugin, line.from),
          },
        });
      }
    }
  }
  return seen;
}

/** The code hosts the manifest of a source names, read alone (no trust): what a source that cannot run still claims. */
async function hostsNamed(store: PluginStore, plugin: string, from: string): Promise<string[]> {
  try {
    const manifest = parseManifest(
      await readFile(join(store.sourceDir(plugin, parseFrom(from)), MANIFEST_FILE), "utf8"),
    );
    return [...(manifest.code?.hosts ?? [])];
  } catch {
    return [];
  }
}

export interface PluginPartsOptions {
  store?: PluginStore;
  /** When an in-memory migration runs; now by default. */
  now?: Date;
}

/**
 * The parts of the plugins of a project, in the order of its task sources and then of `PLUGIN_PARTS`. A part the
 * record does not have is absent here too.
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
  const out: PluginPartView[] = [];
  for (const [plugin, line] of lines) {
    const kept = await installed.read(plugin);
    let record: PluginRecord | undefined = kept;
    let seen: Seen | undefined;
    if (record === undefined) {
      if (line.from === undefined) continue;
      seen = await seeTaskSources(base, store, plugin);
      const manifests = seen.manifests;
      record = migrateTaskSources({
        sources: seen.sources,
        now: (o.now ?? new Date()).toISOString(),
        configHash: (_id, from, options) => {
          const manifest = manifests.get(from);
          return manifest === undefined
            ? sha256(stableJson({ from, options }))
            : sha256(canonicalConfigV3(parseFrom(from), options, manifest));
        },
      }).get(plugin)?.record;
    }
    const parts = record?.projects[project]?.parts;
    if (record === undefined || parts === undefined) continue;
    const mine = seen?.sources.find((s) => s.project === project);
    const entry: PluginEntry =
      line.from !== undefined
        ? (line as unknown as PluginEntry)
        : ({
            ...line,
            from: record.source.from,
            options: effectiveOptions(record, project),
          } as unknown as PluginEntry);
    const codeHosts = mine?.check.code_hosts ?? (await hostsNamed(store, plugin, entry.from));
    for (const part of PLUGIN_PARTS) {
      const state = parts[part];
      if (state === undefined) continue;
      out.push({
        plugin,
        part,
        state,
        record,
        entry,
        fromLine: line.from !== undefined,
        codeHosts,
        ...(seen?.problems.has(project) ? { problem: seen.problems.get(project) } : {}),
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
  try {
    records = await new InstalledPlugins(base).list();
  } catch {
    return "unreadable";
  }
  const mine = records.filter((r) => r.projects[project] !== undefined);
  if (mine.length === 0) return "none";
  const hash = createHash("sha256");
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
