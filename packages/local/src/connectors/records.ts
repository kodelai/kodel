/**
 * The tools of plugins with one record (TASK-Y5R7, task 6) as connectors: the name each record's tools go by, unique
 * among the records and the catalog, and which records serve tools at all.
 */
import { KodelError } from "@kodel-ai/pipeline-core";
import type { PluginRecord } from "@kodel-ai/pipeline-core/plugins";
import { InstalledPlugins } from "../plugins/installed-store";

/** The name a record's tools go by: its connector's, else its plugin's. */
export const recordConnectorName = (record: PluginRecord): string =>
  record.connector?.name ?? record.plugin;

/**
 * Whether a record serves tools: it took a connector of the catalog in (the manager may be granted it by name), or a
 * project has its `tools` part. A name a record only keeps (its plugin's id was taken) serves nothing yet.
 */
export const servesTools = (record: PluginRecord): boolean =>
  (record.migrated?.from.some((f) => f.startsWith("connector:")) ?? false) ||
  Object.values(record.projects).some((p) => p.parts.tools !== undefined);

/** The plugin records that serve tools, by the name their tools go by. */
export async function recordConnectors(base: string): Promise<Map<string, PluginRecord>> {
  const records = await new InstalledPlugins(base).list().catch(() => []);
  return new Map(records.filter(servesTools).map((r) => [recordConnectorName(r), r]));
}

/** The record whose tools go by `name`, whether it serves tools now or only keeps the name. */
export async function recordNamed(base: string, name: string): Promise<PluginRecord | undefined> {
  const records = await new InstalledPlugins(base).list().catch(() => []);
  return records.find((r) => recordConnectorName(r) === name);
}

/** Refused for a change of the catalog under a name a plugin's record holds: the plugin's panel changes it. */
export function recordNameRefusal(name: string, record: PluginRecord, what: string): KodelError {
  return new KodelError(
    "INVALID_ARGUMENTS",
    `connector "${name}" is the tools of plugin "${record.plugin}": ${what} (Plugins)`,
    undefined,
    { connector: name, plugin: record.plugin },
  );
}
