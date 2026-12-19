/**
 * What the files of a node say of its plugins today, read for their migration into one record each (TASK-Y5R7,
 * task 6): every task source `plugin:<id>` of every project under the base, checked against its project's trust; every
 * connector of transport `plugin` of the catalog, its approval checked against the code on disk now (never copied);
 * the projects' grants and the manager's. `migrateNodeInMemory` runs the pure migration over it. Nothing is written.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { stableJson } from "@kodel-ai/pipeline-core";
import {
  LOCAL_SOURCE,
  PROJECT_SETTINGS_FILE,
  type ProjectSettings,
} from "@kodel-ai/pipeline-core/node";
import {
  formatFrom,
  MANIFEST_FILE,
  migrateNode,
  type NodeMigration,
  type PluginManifest,
  parseFrom,
  parseManifest,
  pluginSourceKey,
  type SeenConnector,
  type SeenGrant,
  type SeenTaskSource,
} from "@kodel-ai/pipeline-core/plugins";
import { inspectToolsPlugin, pluginConfigHash, pluginFolderOf } from "../connectors/plugin";
import { ConnectorStore } from "../connectors/store";
import { readRegistry } from "../node/registry-file";
import { readProjectSettings } from "../project-settings";
import { recordConfigHash } from "./record-code";
import { type PluginEntry, PluginStore } from "./store";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const pluginIdOf = (kind: string): string | undefined =>
  kind !== LOCAL_SOURCE && kind.startsWith("plugin:") ? kind.slice("plugin:".length) : undefined;

/** Every folder of a project under the base that keeps settings: `projects/<id>`, `checkouts/<key>`. */
export async function projectFolders(base: string): Promise<string[]> {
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

/** A project's settings; undefined when it has none or they cannot be read (said where the project is opened). */
export async function settingsOf(
  base: string,
  folder: string,
): Promise<ProjectSettings | undefined> {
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
    return undefined;
  }
}

/** What the files of a node say of its plugins. */
export interface SeenNode {
  sources: SeenTaskSource[];
  connectors: SeenConnector[];
  grants: SeenGrant[];
  catalog: string[];
  manager: string[];
  /** The manifest of each source read, by `formatFrom`: the config a record pins is hashed with it. */
  manifests: Map<string, PluginManifest>;
  /** Why the source of a plugin could not be read in a project, by `<project>\n<plugin>`. */
  problems: Map<string, unknown>;
}

/**
 * Read what the node's files say. `plugin` limits the task sources and the connectors to one plugin's; the catalog is
 * read whole all the same (a connector's plugin is known only once it is read).
 */
export async function seeNode(
  base: string,
  o: { store?: PluginStore; plugin?: string } = {},
): Promise<SeenNode> {
  const store = o.store ?? new PluginStore(base);
  const seen: SeenNode = {
    sources: [],
    connectors: [],
    grants: [],
    catalog: [],
    manager: [],
    manifests: new Map(),
    problems: new Map(),
  };
  for (const folder of await projectFolders(base)) {
    const settings = await settingsOf(base, folder);
    for (const [connector, grant] of Object.entries(settings?.connectors ?? {})) {
      seen.grants.push({
        project: folder,
        connector,
        ...(grant.tools === undefined ? {} : { allow: [...grant.tools] }),
      });
    }
    for (const line of settings?.tasks.sources ?? []) {
      const plugin = pluginIdOf(line.kind);
      if (plugin === undefined || line.from === undefined) continue;
      if (o.plugin !== undefined && plugin !== o.plugin) continue;
      seen.sources.push(
        await seeSource(store, seen, folder, plugin, line as unknown as PluginEntry),
      );
    }
  }
  await seeCatalog(base, seen, o.plugin);
  seen.manager = Object.keys(
    (await readRegistry(base).catch(() => undefined))?.manager?.connectors ?? {},
  ).sort();
  return seen;
}

async function seeSource(
  store: PluginStore,
  seen: SeenNode,
  folder: string,
  plugin: string,
  entry: PluginEntry,
): Promise<SeenTaskSource> {
  const ref = await store.readRef(folder, plugin);
  const head = {
    project: folder,
    plugin,
    from: entry.from,
    options: entry.options ?? {},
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
      trusted = { by: "none", reason: `changed since it was trusted (${c.changed.join(", ")})` };
    } else if (c.record !== undefined) {
      trusted = {
        by: "record",
        at: c.record.trusted_at,
        via: c.record.via,
        off: c.record.off ?? [],
      };
    } else {
      trusted = { by: "kodel" };
    }
    return {
      ...head,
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
    };
  } catch (error) {
    seen.problems.set(`${folder}\n${plugin}`, error);
    return {
      ...head,
      check: {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
        code_hosts: await hostsNamed(store, plugin, entry.from),
      },
    };
  }
}

/** Whether a manifest adds kinds of steps or checks. */
export const hasKinds = (m: PluginManifest): boolean =>
  m.api === 2 && ((m.steps?.length ?? 0) > 0 || (m.checks?.length ?? 0) > 0);

async function seeCatalog(base: string, seen: SeenNode, plugin?: string): Promise<void> {
  const store = new ConnectorStore(base);
  const catalog = await store.readCatalog().catch(() => undefined);
  for (const [id, entry] of Object.entries(catalog?.connectors ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const t = entry.transport;
    if (t.kind !== "plugin") {
      seen.catalog.push(id);
      continue;
    }
    const head = {
      id,
      from: t.from,
      options: t.options ?? {},
      ...(entry.title === undefined ? {} : { title: entry.title }),
      ...(entry.timeout_s === undefined ? {} : { timeout_s: entry.timeout_s }),
      ...(entry.log === undefined ? {} : { log: entry.log }),
      ...(entry.tools === undefined ? {} : { allow: [...entry.tools.allow] }),
    };
    let check: SeenConnector["check"];
    let manifestId: string | undefined;
    try {
      const inspected = await inspectToolsPlugin(id, t, base);
      manifestId = inspected.manifest.id;
      const source = t.from.startsWith("builtin:")
        ? parseFrom(t.from)
        : t.from.startsWith("plugin:")
          ? parseFrom(t.from)
          : ({ kind: "folder", path: pluginFolderOf(t) } as const);
      const from = formatFrom(source);
      seen.manifests.set(from, inspected.manifest);
      const approval = await store.readApproval(id).catch(() => undefined);
      let approved: Extract<SeenConnector["check"], { ok: true }>["approved"];
      if (approval === undefined) approved = { by: "none", reason: "not trusted" };
      else if (approval.config === pluginConfigHash(entry, inspected)) {
        approved = { by: "person", at: approval.approved_at, via: approval.via };
      } else {
        approved = { by: "none", reason: "changed since it was approved" };
      }
      check = {
        ok: true,
        from,
        key: pluginSourceKey(source),
        tree: inspected.tree.hash,
        manifest: sha256(inspected.manifestText),
        version: inspected.manifest.version,
        kinds: hasKinds(inspected.manifest),
        approved,
      };
    } catch (error) {
      check = { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    if (plugin !== undefined && manifestId !== plugin) continue;
    seen.connectors.push({
      ...head,
      ...(manifestId === undefined ? {} : { plugin: manifestId }),
      check,
    });
  }
}

/** The code hosts the manifest of a source names, read alone (no trust): what a source that cannot run still claims. */
export async function hostsNamed(
  store: PluginStore,
  plugin: string,
  from: string,
): Promise<string[]> {
  try {
    const manifest = parseManifest(
      await readFile(join(store.sourceDir(plugin, parseFrom(from)), MANIFEST_FILE), "utf8"),
    );
    return [...(manifest.code?.hosts ?? [])];
  } catch {
    return [];
  }
}

/** The node's migration over what its files say now, in memory: what the node and the person's commands write. */
export async function migrateNodeInMemory(
  base: string,
  o: { store?: PluginStore; plugin?: string; now?: Date; seen?: SeenNode } = {},
): Promise<NodeMigration & { seen: SeenNode }> {
  const seen = o.seen ?? (await seeNode(base, o));
  const migration = migrateNode({
    sources: seen.sources,
    connectors: seen.connectors,
    grants: seen.grants,
    catalog: seen.catalog,
    manager: seen.manager,
    now: (o.now ?? new Date()).toISOString(),
    configHash: (_id, from, options) => {
      const manifest = seen.manifests.get(from);
      return manifest === undefined
        ? sha256(stableJson({ from, options }))
        : recordConfigHash(parseFrom(from), options, manifest);
    },
  });
  return { ...migration, seen };
}
