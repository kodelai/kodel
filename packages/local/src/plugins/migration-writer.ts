/**
 * The migration of a node's plugins into their one records, written (TASK-Y5R7, task 6). Only the node at its start
 * and the person's commands of this kodel call it; every other reader migrates in memory (`record-view.ts`). The
 * migration is computed outside every lock; then, under the lock of the records, of the catalog and of each touched
 * project's settings (always in that order), the files it read are compared with what they were, and it is computed
 * again when one changed. What it writes:
 *
 * - the record of each plugin that has none; for a plugin that has one, only the projects whose old line appeared
 *   since (an older kodel wrote it), each part on only where the old trust is of the record's code, and the connector
 *   of its code the person approved since, while the record serves no tools (G-26);
 * - the catalog without the connectors the records took in, as version 2;
 * - the settings of the projects it took something out of, as version 4.
 *
 * Then the secrets of each record are merged into the record's place (`mergeRecordSecrets`). Nothing is kept to undo
 * it: an older kodel answers "upgrade kodel" for what it wrote.
 */
import { join } from "node:path";
import { CONNECTOR_CATALOG_RECORD_VERSION, KodelError, stableJson } from "@kodel-ai/pipeline-core";
import { PROJECT_SETTINGS_FILE, type ProjectSettings } from "@kodel-ai/pipeline-core/node";
import {
  clipMigratedFrom,
  clipReason,
  type MigratedPlugin,
  type PluginPartState,
  type PluginRecord,
  type PluginRecordProject,
  parseFrom,
  pluginRecordSchema,
} from "@kodel-ai/pipeline-core/plugins";
import { recordConnectorName } from "../connectors/records";
import { ConnectorStore } from "../connectors/store";
import {
  type ProjectHome,
  readProjectSettings,
  withSettingsLock,
  writeProjectSettings,
} from "../project-settings";
import { toRecordVersion } from "./admin";
import { InstalledPlugins } from "./installed-store";
import { inputStamp, migrateNodeInMemory, type SeenNode, seeNode } from "./node-migration";
import { recordConfigHash, recordSourceKey } from "./record-code";
import { mergeRecordSecrets } from "./record-secrets";
import { PluginStore } from "./store";

/** What one write of the migration did. */
export interface WrittenMigration {
  /** The plugins whose record was written (made, or given projects). */
  records: string[];
  /** The projects whose settings went to version 4. */
  settings: string[];
  /** Whether the catalog went to version 2. */
  catalog: boolean;
  /** The secret fields two places held with different values, each `<plugin>: <field>` (names only). */
  secrets: string[];
}

export interface WriteMigrationOptions {
  store?: PluginStore;
  now?: Date;
  /** Who runs it, for the audit: the node (`local`), the person at the terminal (`terminal`). */
  by?: string;
  /** Called each time a plan is made, before the locks are taken (a test changes a file there). */
  planned?: (attempt: number) => Promise<void>;
}

/** How many times the migration is computed again when its files change under it, before it gives up. */
const ATTEMPTS = 4;

/** Write the node's migration; the records that are there already keep their trust, cuts, source and options. */
export async function writeMigration(
  base: string,
  o: WriteMigrationOptions = {},
): Promise<WrittenMigration> {
  const store = o.store ?? new PluginStore(base);
  const installed = new InstalledPlugins(base);
  const connectors = new ConnectorStore(base);
  const now = o.now ?? new Date();
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const before = await inputStamp(base);
    const seen = await seeNode(base, { store });
    const scanned = await installed.scan();
    const kept = new Map(scanned.records.map((r) => [r.plugin, r]));
    // A record this kodel cannot read (a newer kodel's) is not written over, nor is anything of its plugin moved.
    const unreadable = new Set(scanned.unreadable.map((u) => u.plugin));
    const plan = await planOf(base, seen, kept, now, unreadable);
    await o.planned?.(attempt);
    let written = false;
    if (!plan.empty) {
      written = await installed.withLock(() =>
        connectors.withCatalogLock(async (catalog) => {
          const homes = plan.projects.map((folder) => homeOf(base, folder));
          return withSettingsLocks(homes, async () => {
            if ((await inputStamp(base)) !== before) return false;
            for (const record of plan.records) await installed.writeHeld(record.plugin, record);
            if (plan.catalogRemoved.length > 0) {
              const left = { ...catalog.connectors };
              for (const id of plan.catalogRemoved) delete left[id];
              await connectors.writeCatalogHeld({
                version: CONNECTOR_CATALOG_RECORD_VERSION,
                connectors: left,
              });
            }
            const recorded = new Set([
              ...kept.keys(),
              ...unreadable,
              ...plan.records.map((r) => r.plugin),
            ]);
            for (const [n, home] of homes.entries()) {
              const folder = plan.projects[n] as string;
              const settings = await readProjectSettings(home);
              await writeProjectSettings(
                home,
                movedSettings(settings, plan.grantsRemoved[folder] ?? [], recorded),
              );
            }
            return true;
          });
        }),
      );
      if (!written) continue;
      for (const record of plan.records) {
        await installed.audit({
          at: now.toISOString(),
          plugin: record.plugin,
          action: "migrate",
          by: o.by ?? "local",
          from: record.source.from,
          ...(record.trust === undefined ? {} : { version: record.trust.version }),
          note: `from ${(record.migrated?.from ?? []).join(", ")}`.slice(0, 600),
        });
      }
    }
    const secrets: string[] = [];
    for (const record of await installed.list()) {
      // Once per record: a secret or a sign-in the person removed since is never brought back from the old places.
      if (record.migrated === undefined || record.migrated.secrets_merged !== undefined) continue;
      let clashes: string[];
      try {
        clashes = await mergeRecordSecrets(base, record, { seen });
      } catch {
        continue; // merged again at the next start: the merge is repeatable until it is marked done
      }
      await installed.change(record.plugin, (r) =>
        r?.migrated === undefined
          ? r
          : { ...r, migrated: { ...r.migrated, secrets_merged: now.toISOString() } },
      );
      for (const field of clashes) {
        secrets.push(`${record.plugin}: ${field}`);
        await installed.audit({
          at: now.toISOString(),
          plugin: record.plugin,
          action: "migrate",
          by: o.by ?? "local",
          note: `secret ${field}: two places held it; the value set last is kept`,
        });
      }
    }
    return {
      records: plan.records.map((r) => r.plugin),
      settings: written ? plan.projects : [],
      catalog: written && plan.catalogRemoved.length > 0,
      secrets,
    };
  }
  throw new KodelError(
    "STATE_LOCKED",
    "the plugins' files kept changing while they were moved into their records; try again in a moment",
  );
}

/** What to write, from what the files say and the records there are. */
interface Plan {
  empty: boolean;
  records: PluginRecord[];
  catalogRemoved: string[];
  grantsRemoved: Record<string, string[]>;
  /** The projects whose settings change, sorted. */
  projects: string[];
}

async function planOf(
  base: string,
  seen: SeenNode,
  kept: Map<string, PluginRecord>,
  now: Date,
  unreadable: ReadonlySet<string> = new Set(),
): Promise<Plan> {
  let migration = await migrateNodeInMemory(base, { seen, now });
  const taken = new Set([...kept.values()].map(recordConnectorName));
  // A connector whose name another record holds stays in the catalog: its plugin is migrated as if it were not there,
  // so task sources of other code are not turned off for a connector that does not move.
  const clashing = [...migration.plugins.values()]
    .filter((m) => !kept.has(m.record.plugin) && m.connector !== undefined)
    .filter((m) => taken.has(recordConnectorName(m.record)))
    .map((m) => m.connector as string);
  if (clashing.length > 0) {
    migration = await migrateNodeInMemory(base, {
      seen: { ...seen, connectors: seen.connectors.filter((c) => !clashing.includes(c.id)) },
      now,
    });
  }
  const records: PluginRecord[] = [];
  const catalogRemoved = new Set<string>();
  const grantsRemoved: Record<string, string[]> = {};
  const projects = new Set<string>();
  const dropGrants = (connector: string) => {
    catalogRemoved.add(connector);
    for (const g of seen.grants) {
      if (g.connector !== connector) continue;
      grantsRemoved[g.project] = [...new Set([...(grantsRemoved[g.project] ?? []), connector])];
      projects.add(g.project);
    }
  };
  // The plugin connectors of the catalog, by id: the plugin each serves.
  const inCatalog = new Map(seen.connectors.map((c) => [c.id, c.plugin]));
  for (const [plugin, m] of migration.plugins) {
    if (unreadable.has(plugin)) continue;
    const record = kept.get(plugin);
    if (record === undefined) {
      const made = clipped(named(m, taken));
      // One record that cannot be written (a value past the codec's limits) does not stop the others.
      if (!pluginRecordSchema.safeParse(made.record).success) continue;
      records.push(made.record);
      taken.add(recordConnectorName(made.record));
      for (const project of Object.keys(m.lines)) projects.add(project);
      if (made.connector !== undefined) dropGrants(made.connector);
      continue;
    }
    for (const project of Object.keys(m.lines)) projects.add(project);
    const joined = joinedProjects(record, m, seen);
    const withTools = takenConnector(joined ?? record, m, kept, new Set(inCatalog.keys()));
    if (withTools !== undefined && pluginRecordSchema.safeParse(withTools).success) {
      records.push(withTools);
      dropGrants(m.connector as string);
    } else if (joined !== undefined && pluginRecordSchema.safeParse(joined).success) {
      records.push(joined);
    }
  }
  // A record written before its connector left the catalog (a write cut short): the connector leaves it now.
  for (const record of kept.values()) {
    for (const f of record.migrated?.from ?? []) {
      if (!f.startsWith("connector:")) continue;
      const id = f.slice("connector:".length);
      if (inCatalog.get(id) === record.plugin) dropGrants(id);
    }
  }
  const sorted = [...projects].sort();
  return {
    empty: records.length === 0 && catalogRemoved.size === 0 && sorted.length === 0,
    records,
    catalogRemoved: [...catalogRemoved].sort(),
    grantsRemoved,
    projects: sorted,
  };
}

/** A migrated record with its reasons and its places cut to what the codec keeps. */
function clipped(m: MigratedPlugin): MigratedPlugin {
  const record: PluginRecord = structuredClone(m.record);
  for (const project of Object.values(record.projects)) {
    for (const part of Object.values(project.parts)) {
      if (part?.reason !== undefined) part.reason = clipReason(part.reason);
    }
  }
  if (record.migrated !== undefined) {
    record.migrated = { ...record.migrated, from: clipMigratedFrom(record.migrated.from) };
  }
  return { ...m, record };
}

/**
 * The record a migration made, its tools' name unique among the records already there. A record whose name another
 * record holds takes none of the catalog: its connector stays in the catalog as it is, and no project gets its tools.
 */
function named(m: MigratedPlugin, taken: Set<string>): MigratedPlugin {
  const name = recordConnectorName(m.record);
  if (!taken.has(name)) return m;
  const record: PluginRecord = structuredClone(m.record);
  let next = `${record.plugin}-plugin`;
  for (let n = 2; taken.has(next) || next.length > 31; n++) {
    next = `${record.plugin.slice(0, 22)}-plugin${n}`;
  }
  record.connector = { name: next };
  for (const project of Object.values(record.projects)) {
    delete project.parts.tools;
    delete project.parts.steps;
  }
  if (record.migrated !== undefined) {
    record.migrated = {
      ...record.migrated,
      from: record.migrated.from.filter((f) => !f.startsWith("connector:")),
    };
  }
  return { record, lines: m.lines };
}

/**
 * A record that is there already, given the projects whose line of the plugin appeared since: each part on only where
 * the project's old trust is of the record's source and code (else off, with why); the record's trust, cuts, source
 * and options as they are. Undefined when no project joins.
 */
function joinedProjects(
  record: PluginRecord,
  m: MigratedPlugin,
  seen: SeenNode,
): PluginRecord | undefined {
  const projects: Record<string, PluginRecordProject> = {};
  for (const project of Object.keys(m.lines)) {
    if (record.projects[project] !== undefined) continue; // the record holds what this project runs
    const s = seen.sources.find((x) => x.project === project && x.plugin === record.plugin);
    if (s === undefined) continue;
    const manifest = seen.manifests.get(record.source.from);
    let state: PluginPartState;
    if (!s.check.ok) state = { on: false, reason: clipReason(s.check.reason) };
    else if (s.check.trusted.by === "none") {
      state = { on: false, reason: clipReason(s.check.trusted.reason) };
    } else if (!sameCode(record, s.check)) {
      state = {
        on: false,
        reason: clipReason(
          `the plugin came from ${s.check.from} (${s.check.version}) here; turn it on to use ${record.source.from}`,
        ),
      };
    } else if (!cutsKept(record, s.check.trusted)) {
      // The project's trust turned permissions off that the record does not: it is not run with them on.
      state = {
        on: false,
        reason:
          "permissions were turned off here that the node's trust allows; turn it on to allow them (Plugins)",
      };
    } else if (manifest === undefined) {
      state = { on: false, reason: "its manifest could not be read; turn it on again (Plugins)" };
    } else state = { on: true };
    const node = record.options ?? {};
    const own: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(s.options)) {
      if (stableJson(node[k] ?? null) !== stableJson(v)) own[k] = v;
    }
    projects[project] = {
      parts: {
        tasks: state,
        ...(s.check.code_hosts.length > 0 ? { code: { ...state } } : {}),
      },
      ...(Object.keys(own).length === 0 ? {} : { options: own }),
      ...(state.on && manifest !== undefined
        ? {
            config: recordConfigHash(parseFrom(record.source.from), { ...node, ...own }, manifest),
          }
        : {}),
    };
  }
  if (Object.keys(projects).length === 0) return undefined;
  const all = { ...record.projects, ...projects };
  return {
    ...record,
    projects: Object.fromEntries(Object.entries(all).sort(([a], [b]) => (a < b ? -1 : 1))),
  };
}

/**
 * A record that serves no tools, given the approved connector of its own code: a connector approved after the record
 * was made stayed in the catalog, so the window said On and a run said "not turned on" (G-26). Its grants turn on the
 * tools (and the steps) of their projects; a part the person turned off stays off. Undefined when nothing is taken.
 */
function takenConnector(
  record: PluginRecord,
  m: MigratedPlugin,
  kept: ReadonlyMap<string, PluginRecord>,
  catalog: ReadonlySet<string>,
): PluginRecord | undefined {
  const id = m.connector;
  if (id === undefined || !catalog.has(id)) return undefined;
  if (Object.values(record.projects).some((p) => p.parts.tools !== undefined)) return undefined;
  if (record.source.from !== m.record.source.from) return undefined;
  if (
    !record.source.from.startsWith("builtin:") &&
    (record.trust?.hashes.tree !== m.record.trust?.hashes.tree ||
      record.trust?.hashes.manifest !== m.record.trust?.hashes.manifest)
  ) {
    return undefined;
  }
  // The tools run with the options the connector was approved with: other ones are the person's to choose.
  if (stableJson(record.options ?? {}) !== stableJson(m.record.options ?? {})) return undefined;
  for (const other of kept.values()) {
    if (other.plugin !== record.plugin && recordConnectorName(other) === id) return undefined;
  }
  const projects: Record<string, PluginRecordProject> = { ...record.projects };
  for (const [project, given] of Object.entries(m.record.projects)) {
    const { tools, steps } = given.parts;
    if (tools === undefined) continue;
    const here = projects[project] ?? { parts: {} };
    projects[project] = {
      ...here,
      parts: {
        ...here.parts,
        tools,
        ...(steps === undefined || here.parts.steps !== undefined ? {} : { steps }),
      },
      ...(here.config === undefined && given.config !== undefined ? { config: given.config } : {}),
    };
  }
  return {
    ...record,
    connector: { ...(m.record.connector ?? {}), name: id },
    projects: Object.fromEntries(Object.entries(projects).sort(([a], [b]) => (a < b ? -1 : 1))),
    migrated: {
      ...(record.migrated ?? { at: m.record.migrated?.at ?? new Date(0).toISOString() }),
      from: clipMigratedFrom([...new Set([...(record.migrated?.from ?? []), `connector:${id}`])]),
    },
  };
}

/** Whether every permission a project's trust turned off is off in the record too. */
function cutsKept(record: PluginRecord, trusted: { by: string; off?: string[] }): boolean {
  const off = new Set(record.off ?? []);
  return (trusted.off ?? []).every((k) => off.has(k));
}

/** Whether a project's source is the code the record trusts: the same source, the same tree and manifest. */
function sameCode(
  record: PluginRecord,
  check: { key: string; tree: string; manifest: string },
): boolean {
  if (check.key !== recordSourceKey(record)) return false;
  if (record.source.from.startsWith("builtin:")) return true;
  const trust = record.trust;
  return (
    trust !== undefined &&
    trust.hashes.tree === check.tree &&
    trust.hashes.manifest === check.manifest
  );
}

/**
 * A project's settings with its plugins' code and options left to their records, and the grants they took. A line of
 * a plugin with no record (one that could not be written) keeps its code, and the file its version, until it has one.
 */
function movedSettings(
  settings: ProjectSettings,
  grants: readonly string[],
  recorded: ReadonlySet<string>,
): ProjectSettings {
  const connectors = { ...(settings.connectors ?? {}) };
  for (const id of grants) delete connectors[id];
  try {
    return { ...toRecordVersion(settings, recorded), connectors };
  } catch {
    return { ...settings, connectors };
  }
}

const homeOf = (base: string, folder: string): ProjectHome => {
  const dir = join(base, ...folder.split("/"));
  return { root: dir, folder: dir, file: join(dir, PROJECT_SETTINGS_FILE) };
};

/** `work` under the settings' locks of these projects, taken one after another in the order given. */
async function withSettingsLocks<T>(homes: ProjectHome[], work: () => Promise<T>): Promise<T> {
  const [head, ...rest] = homes;
  if (head === undefined) return work();
  return withSettingsLock(head, () => withSettingsLocks(rest, work));
}

export { inputStamp };
