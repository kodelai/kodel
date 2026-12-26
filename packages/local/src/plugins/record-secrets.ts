/**
 * The secrets and sign-ins of a plugin with one record, in one place (TASK-Y5R7, task 6, requirement 9): the folder of
 * the record's source (`recordSourceKey`), each project under one key (`recordProjectKey`: its id in the node's
 * registry, else its folder). Before the record a plugin's task source kept them by the registry id and its tools by
 * the folder, and the bundled GitHub plugin's tools under kodel's folder (`folder:<kodel>`), not `builtin:github`.
 *
 * Only places of the same code are merged: the record's own folder, and for a plugin kodel ships the folder its
 * connector kept. A secret set for another source is never given to this one. A field two places hold with different
 * values keeps the one set last; its name (never its value) is returned for the audit. The old folders stay. Merging
 * again changes nothing, so a merge cut short is done again at the next start.
 */

import { join } from "node:path";
import { stableJson } from "@kodel-ai/pipeline-core";
import {
  type PluginRecord,
  type PluginSecretsRecord,
  type PluginSignInsRecord,
  PROJECT_FOLDER,
  pluginSourceKey,
  type StoredPluginSecret,
} from "@kodel-ai/pipeline-core/plugins";
import { PluginAuthStore } from "./auth-store";
import { bundledPluginsDir } from "./bundled";
import type { SeenNode } from "./node-migration";
import { recordProjectKey, recordSourceKey } from "./record-code";

/** The source keys whose secrets are the record's: its own, and for a plugin kodel ships its connector's folder. */
export function sameCodeKeys(record: PluginRecord): string[] {
  const own = recordSourceKey(record);
  const keys = [own];
  if (record.source.from.startsWith("builtin:")) {
    // Where a connector of `builtin:<name>` ran from, as `pluginFolderOf` names it: kodel's own folder of plugins.
    const name = record.source.from.slice("builtin:".length).replace(/[^a-z0-9-]/g, "");
    const folder = pluginSourceKey({ kind: "folder", path: join(bundledPluginsDir(), name) });
    if (folder !== own) keys.push(folder);
  }
  return keys;
}

/** Merge a record's secrets into its place; the names of the fields two places held with different values. */
export async function mergeRecordSecrets(
  base: string,
  record: PluginRecord,
  _o: { seen?: SeenNode } = {},
): Promise<string[]> {
  const own = recordSourceKey(record);
  const target = new PluginAuthStore(base, record.plugin, own);
  const others: { secrets: PluginSecretsRecord; signIns: PluginSignInsRecord }[] = [];
  for (const key of sameCodeKeys(record)) {
    if (key === own) continue;
    const store = new PluginAuthStore(base, record.plugin, key);
    const secrets = await store.readSecrets().catch(() => undefined);
    const signIns = await store.readSignIns().catch(() => undefined);
    if (secrets !== undefined && signIns !== undefined) others.push({ secrets, signIns });
  }
  const keys = new Map<string, string>();
  const keyOf = async (project: string): Promise<string> => {
    if (!PROJECT_FOLDER.test(project)) return project;
    const known = keys.get(project);
    if (known !== undefined) return known;
    const mapped = await recordProjectKey(base, project);
    keys.set(project, mapped);
    return mapped;
  };
  // A clash is said once: when the merge writes, not each time a merged place is read again.
  const clashes = new Set<string>();
  // The key of every project the record's own file and the others hold, computed before the lock is taken.
  const ownSecrets = await target.readSecrets().catch(() => undefined);
  for (const r of [
    ...(ownSecrets === undefined ? [] : [ownSecrets]),
    ...others.map((o) => o.secrets),
  ]) {
    for (const project of Object.keys(r.projects)) await keyOf(project);
  }
  await target.changeSecrets((r) => {
    const before = stableJson(r);
    const projects: PluginSecretsRecord["projects"] = {};
    const put = (
      into: Record<string, StoredPluginSecret>,
      fields: Record<string, StoredPluginSecret>,
    ) => {
      for (const [field, value] of Object.entries(fields)) {
        const had = into[field];
        if (had !== undefined && had.value !== value.value) clashes.add(field);
        if (had === undefined || had.set_at < value.set_at) into[field] = value;
      }
    };
    for (const [project, fields] of Object.entries(r.projects)) {
      const key = keys.get(project) ?? project;
      projects[key] ??= {};
      put(projects[key], fields);
    }
    for (const other of others) {
      put(r.node, other.secrets.node);
      for (const [project, fields] of Object.entries(other.secrets.projects)) {
        const key = keys.get(project) ?? project;
        projects[key] ??= {};
        put(projects[key], fields);
      }
    }
    r.projects = projects;
    const write = stableJson(r) !== before && hasValues(r);
    if (!write) clashes.clear();
    return { value: undefined, write };
  });
  const fieldClashes = [...clashes];
  clashes.clear();
  await target.changeSignIns((r) => {
    const before = stableJson(r);
    for (const other of others) {
      for (const [name, value] of Object.entries(other.signIns.sign_ins)) {
        const had = r.sign_ins[name];
        if (had !== undefined && had.access_token !== value.access_token) clashes.add(name);
        if (had === undefined || had.set_at < value.set_at) r.sign_ins[name] = value;
      }
      for (const [name, value] of Object.entries(other.signIns.clients)) {
        const had = r.clients[name];
        if (had !== undefined && stableJson(had) !== stableJson(value)) clashes.add(name);
        if (had === undefined || had.set_at < value.set_at) r.clients[name] = value;
      }
    }
    const some = Object.keys(r.sign_ins).length > 0 || Object.keys(r.clients).length > 0;
    const write = stableJson(r) !== before && some;
    if (!write) clashes.clear();
    return { value: undefined, write };
  });
  return [...new Set([...fieldClashes, ...clashes])].sort();
}

const hasValues = (r: PluginSecretsRecord): boolean =>
  Object.keys(r.node).length > 0 ||
  Object.values(r.projects).some((p) => Object.keys(p).length > 0);
