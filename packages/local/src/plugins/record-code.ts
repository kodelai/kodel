/**
 * The code a plugin's one record trusts (TASK-Y5R7, task 6), read again from disk and checked against the record each
 * time it is used: the tree and the manifest the person trusted, the network options pinned with it, and, in a
 * project, the part turned on there and the options in force as the person last saw them. A plugin kodel ships needs
 * no trust (its code is kodel's); a version of Develop is trusted by its acceptance. Nothing runs here.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { KodelError, stableJson } from "@kodel-ai/pipeline-core";
import {
  canonicalConfigV3,
  effectiveOptions,
  type PluginFrom,
  type PluginManifest,
  type PluginPart,
  type PluginRecord,
  parseFrom,
  partOf,
  pluginSourceKey,
  validateOptions,
} from "@kodel-ai/pipeline-core/plugins";
import { nodeProjectOfFolder } from "../node-roots";
import { preparedVersion } from "./dev";
import { PluginStore } from "./store";
import { type InspectedPlugin, inspectPlugin } from "./tree";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * The hash of the config a record pins for a source and its options: for api 2 where its code comes from and the
 * options its network links to (`canonicalConfigV3`); for api 1, which has no `scope`, every option.
 */
export function recordConfigHash(
  from: PluginFrom,
  options: Record<string, unknown>,
  manifest: PluginManifest,
): string {
  return manifest.api === 2
    ? sha256(canonicalConfigV3(from, options, manifest))
    : sha256(stableJson({ from: pluginSourceKey(from), options }));
}

/** Where the code of a record's source is on this node. */
export function recordFolder(base: string, record: PluginRecord): string {
  return new PluginStore(base).sourceDir(record.plugin, parseFrom(record.source.from));
}

/** The code of a record as it holds now, for a project's part or for the node (a project of no part, the manager). */
export type RecordCode =
  | {
      ok: true;
      record: PluginRecord;
      from: PluginFrom;
      inspected: InspectedPlugin;
      /** The options in force, checked against the manifest, defaults filled. */
      options: Record<string, unknown>;
      /** The permissions turned off. */
      off: string[];
      /** What a process started under it holds: a change of any of it stops the process. */
      stamp: string;
    }
  | {
      ok: false;
      reason: string;
      record: PluginRecord;
      /** The code as it was read, when it could be: what it declares stays known (a run kept with its step reads). */
      inspected?: InspectedPlugin;
    };

/**
 * Check a record against the code on disk now. With `at`, the part of that project must be on and the options in
 * force there as they were when it was turned on.
 */
export async function recordCode(
  base: string,
  record: PluginRecord,
  at?: { project: string; part: PluginPart },
): Promise<RecordCode> {
  let read: InspectedPlugin | undefined;
  const no = (reason: string): RecordCode => ({
    ok: false,
    reason,
    record,
    ...(read === undefined ? {} : { inspected: read }),
  });
  let from: PluginFrom;
  try {
    from = parseFrom(record.source.from);
  } catch (error) {
    return no(error instanceof Error ? error.message : String(error));
  }
  let inspected: InspectedPlugin;
  try {
    inspected =
      from.kind === "version"
        ? await inspectPlugin(
            (await preparedVersion(base, from.id, from.version)).dir,
            record.plugin,
          )
        : await inspectPlugin(recordFolder(base, record), record.plugin);
  } catch (error) {
    return no(error instanceof Error ? error.message : String(error));
  }
  read = inspected;
  if (at !== undefined) {
    const state = partOf(record, at.project, at.part);
    if (state === undefined) return no("not turned on in this project (Plugins)");
    if (!state.on) return no(state.reason ?? "turned off in this project (Plugins)");
    // A part is turned on with the settings the person saw pinned: one without them is not run.
    if (record.projects[at.project]?.config === undefined) {
      return no("turned on without its settings shown: turn it on again (Plugins)");
    }
  }
  const manifest = inspected.manifest;
  const trust = record.trust;
  if (from.kind !== "builtin" && from.kind !== "version") {
    if (trust === undefined) return no("not trusted (Plugins)");
    const changed = [
      ...(trust.hashes.tree === inspected.tree.hash ? [] : ["code"]),
      ...(trust.hashes.manifest === sha256(inspected.manifestText) ? [] : ["manifest"]),
    ];
    if (changed.length > 0) {
      return no(`changed since it was trusted (${changed.join(", ")}): trust it again (Plugins)`);
    }
  }
  if (
    trust !== undefined &&
    trust.hashes.config !== recordConfigHash(from, record.options ?? {}, manifest)
  ) {
    return no("its settings changed since it was trusted: trust it again (Plugins)");
  }
  const project = at === undefined ? undefined : record.projects[at.project];
  const wanted = at === undefined ? (record.options ?? {}) : effectiveOptions(record, at.project);
  // A plugin kodel ships runs with kodel's trust only as it is: options of the person's (where its sign-in goes) are
  // trusted by the person, as before its record.
  if (from.kind === "builtin" && trust === undefined && Object.keys(wanted).length > 0) {
    return no("not trusted with these options (Plugins)");
  }
  if (
    project?.config !== undefined &&
    project.config !== recordConfigHash(from, wanted, manifest)
  ) {
    return no("its settings in this project changed since it was turned on (Plugins)");
  }
  const checked = validateOptions(manifest.options, wanted);
  if (!checked.ok) return no(`its options do not fit its plugin: ${checked.issues.join("; ")}`);
  return {
    ok: true,
    record,
    from,
    inspected,
    options: checked.options,
    off: [...(record.off ?? [])],
    stamp: recordStamp(record, at),
  };
}

/** What of a record a process started under it holds: its source, trust, cuts, options and its part here. */
export function recordStamp(
  record: PluginRecord,
  at?: { project: string; part: PluginPart },
): string {
  return stableJson({
    from: record.source.from,
    trust: record.trust ?? null,
    off: record.off ?? [],
    options: record.options ?? {},
    connector: record.connector ?? null,
    project:
      at === undefined
        ? null
        : {
            part: partOf(record, at.project, at.part) ?? null,
            options: record.projects[at.project]?.options ?? {},
            config: record.projects[at.project]?.config ?? null,
          },
  });
}

/**
 * The key of a project in the secrets of a plugin served from its record: its id in the node's registry, else its
 * folder relative to the base (`pluginProjectKey`). One function for every part, so a project's tools, steps and
 * task source read one place.
 */
export async function recordProjectKey(base: string, project: string): Promise<string> {
  return (await nodeProjectOfFolder(join(base, ...project.split("/"))))?.id ?? project;
}

/** The key of a record's source in the secrets of its plugin (`pluginSourceKey`). */
export const recordSourceKey = (record: PluginRecord): string =>
  pluginSourceKey(parseFrom(record.source.from));

/** Refused for a plugin whose record does not hold here: `PLUGIN_UNTRUSTED` with the reason. */
export function recordRefusal(plugin: string, reason: string): KodelError {
  return new KodelError("PLUGIN_UNTRUSTED", `plugin "${plugin}": ${reason}`, undefined, {
    plugin,
  });
}
