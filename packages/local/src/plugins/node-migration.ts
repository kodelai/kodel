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
  PROJECT_FOLDER,
  parseFrom,
  parseManifest,
  pluginSourceKey,
  type SeenConnector,
  type SeenGrant,
  type SeenTaskSource,
} from "@kodel-ai/pipeline-core/plugins";
import { readRegistry } from "../node/registry-file";
import { readProjectSettings } from "../project-settings";
import { baseFolders } from "./base-folders";
import { recordConfigHash } from "./record-code";
import { type PluginEntry, PluginStore } from "./store";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const pluginIdOf = (kind: string): string | undefined =>
  kind !== LOCAL_SOURCE && kind.startsWith("plugin:") ? kind.slice("plugin:".length) : undefined;

/**
 * Every folder of a project under the base that keeps settings: `projects/<id>`, `checkouts/<key>`, once each by its
 * real path (a link to a project folder is not a second project; one out of the base is not followed).
 */
export async function projectFolders(base: string): Promise<string[]> {
  // A folder no record can name (a name past the rules) is left out: it holds no project kodel made.
  return baseFolders(base, [], ["projects", "checkouts"], (folder) => PROJECT_FOLDER.test(folder));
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
    const c = await store.inspect(folder, plugin, entry, { projectTrust: true });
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
  (m.steps?.length ?? 0) > 0 || (m.checks?.length ?? 0) > 0;

async function seeCatalog(base: string, seen: SeenNode, plugin?: string): Promise<void> {
  // Loaded when the catalog is read: the connectors' modules start the plugins' processes, which read the records.
  const { inspectToolsPlugin, pluginConfigHash, pluginFolderOf } = await import(
    "../connectors/plugin"
  );
  const { ConnectorStore } = await import("../connectors/store");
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
      // The bundled GitHub's manifest reads only as kodel's own; read as another's it named no host, and its code host
      // turned off in a project served it all the same.
      { bundled: parseFrom(from).kind === "builtin" },
    );
    return [...(manifest.code?.hosts ?? [])];
  } catch {
    return [];
  }
}

/** How long an in-memory migration is reused while the files it read stay the same. */
const MEMO_MS = 10_000;
const memo = new Map<
  string,
  { stamp: string; at: number; value: NodeMigration & { seen: SeenNode } }
>();

/** The node's migration over what its files say now, in memory: what the node and the person's commands write. */
export async function migrateNodeInMemory(
  base: string,
  o: { store?: PluginStore; plugin?: string; now?: Date; seen?: SeenNode } = {},
): Promise<NodeMigration & { seen: SeenNode }> {
  if (o.seen === undefined && o.now === undefined) {
    // A reader that migrates in memory reads the same files again and again: the trees are hashed again only when a
    // file the migration reads changed, or after a while (the code of a folder may change on its own).
    const key = `${base}\0${o.plugin ?? ""}`;
    const stamp = await inputStamp(base);
    const hit = memo.get(key);
    if (hit !== undefined && hit.stamp === stamp && Date.now() - hit.at < MEMO_MS) return hit.value;
    const value = await migrateNodeInMemory(base, { ...o, now: new Date() });
    memo.set(key, { stamp, at: Date.now(), value });
    if (memo.size > 64) memo.delete(memo.keys().next().value as string);
    return value;
  }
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

/**
 * A fingerprint of every file the migration reads, but the plugins' code: the projects' settings and trust files, the
 * catalog and the approvals, the registry and the records. Two equal fingerprints mean the migration would read the
 * same files.
 */
export async function inputStamp(base: string): Promise<string> {
  const hash = createHash("sha256");
  const add = async (file: string): Promise<void> => {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      return;
    }
    hash.update(`${file}\0${sha256(text)}\0`);
  };
  const filesIn = async (dir: string): Promise<string[]> => {
    try {
      return (await readdir(dir)).filter((n) => n.endsWith(".json") || n.endsWith(".yaml")).sort();
    } catch {
      return [];
    }
  };
  for (const folder of await projectFolders(base)) {
    const dir = join(base, ...folder.split("/"));
    await add(join(dir, PROJECT_SETTINGS_FILE));
    const trust = join(base, "trust", ...folder.split("/"));
    for (const name of await filesIn(trust)) await add(join(trust, name));
  }
  await add(join(base, "connectors", "catalog.yaml"));
  const approvals = join(base, "trust", "connectors");
  for (const name of await filesIn(approvals)) await add(join(approvals, name));
  await add(join(base, "projects.yaml"));
  // The person's acceptances of versions of Develop: a version taken back is not served from a memo.
  const accepted = join(base, "trust", "plugins");
  let ids: string[] = [];
  try {
    ids = (await readdir(accepted)).sort();
  } catch {
    ids = [];
  }
  for (const id of ids) {
    for (const name of await filesIn(join(accepted, id))) await add(join(accepted, id, name));
  }
  const records = join(base, "plugins", "installed");
  for (const name of await filesIn(records)) {
    if (!name.endsWith(".offer.json")) await add(join(records, name));
  }
  return hash.digest("hex");
}
