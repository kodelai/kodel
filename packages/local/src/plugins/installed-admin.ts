/**
 * The person's decisions about a plugin's one record on the node (TASK-Y5R7, task 6): install it, trust it, turn its
 * parts on and off in a project, change its node options or cuts, update it to a version the node found, remove it.
 * What the window's `/v1/node/plugins/installed…` and `kodel plugin install|enable|disable` call. Every decision is
 * the person's: nothing here is reached from an agent's tool. Nothing runs plugin code; `recordCode` checks a record
 * against the disk each time it is used.
 */
import { createHash } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { type CatalogEntry, KodelError, redactText } from "@kodel-ai/pipeline-core";
import {
  carriedOff,
  checkOffKeys,
  compareKodelVersions,
  compareSemver,
  effectiveOptions,
  formatFrom,
  type ObjectSchema,
  type PermissionLine,
  PLUGIN_RECORD_VERSION,
  type PluginFrom,
  type PluginManifest,
  type PluginOffer,
  type PluginPart,
  type PluginRecord,
  type PluginRecordProject,
  parseFrom,
  permissionLines,
  pluginKind,
  secretFields,
  type TrustSummary,
  type TrustVia,
  trustSummary,
  validateOptions,
} from "@kodel-ai/pipeline-core/plugins";
import {
  CATALOG_REF,
  type CatalogIndex,
  type CatalogPlugin,
  type CatalogVersion,
  catalogSourceMatches,
  isCatalogRef,
  isOfficialRepository,
  newestCatalogVersion,
  shownKey,
} from "@kodel-ai/pipeline-core/registry";
import { ConnectorStore } from "../connectors/store";
import { readRegistry } from "../node/registry-file";
import { readProjectSettings } from "../project-settings";
import { addSourceLine, type PluginPlace, removeSourceLine, TURNED_OFF } from "./admin";
import { BUNDLED_CODE_HOST } from "./bundled";
import { fetchGitSource } from "./git-source";
import { forgetOldTrust, InstalledPlugins } from "./installed-store";
import { recordConfigHash } from "./record-code";
import { PluginStore } from "./store";
import { type InspectedPlugin, inspectPlugin } from "./tree";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Where a git source waits while its manifest is read for its id: a name no plugin's id can be. */
const INCOMING = ".incoming";

/** The parts a manifest has: only those can be turned on in a project. */
export function manifestParts(m: PluginManifest): PluginPart[] {
  const out: PluginPart[] = [];
  if (m.tasks !== undefined) out.push("tasks");
  if (m.tools !== undefined || m.dynamic_tools === true) out.push("tools");
  // A plugin's skills come with its steps' part: what it gives a project's runs (`docs/skills.md`).
  if ((m.steps?.length ?? 0) > 0 || (m.checks?.length ?? 0) > 0 || (m.skills?.length ?? 0) > 0)
    out.push("steps");
  if ((m.code?.hosts.length ?? 0) > 0) out.push("code");
  return out;
}

/** A project's part as the window shows it. */
export interface InstalledPartView {
  on: boolean;
  reason?: string;
  allow?: string[];
}

export interface InstalledProjectView {
  /** The project's folder relative to the base: the key of the record. */
  project: string;
  /** Its id in the node's registry, when it has one. */
  id?: string;
  /** Its name in the registry. */
  name?: string;
  parts: Partial<Record<PluginPart, InstalledPartView>>;
  /** The values that differ from the node's. */
  options?: Record<string, unknown>;
  /** The hash of the network options in force here now: what the person confirms when turning a part on. */
  config: string;
  /** Whether turning a part on here pins network options other than the node's: shown before it is confirmed. */
  own_network: boolean;
}

export type InstalledState = "trusted" | "untrusted" | "changed" | "bundled" | "broken";

export interface InstalledView {
  plugin: string;
  title?: string;
  version?: string;
  from: string;
  ref?: string;
  state: InstalledState;
  changed?: ("code" | "manifest" | "config")[];
  problem?: string;
  /** The parts its manifest has, in order. */
  parts: PluginPart[];
  /** What a person reads before trusting it, for the node's options. */
  summary?: TrustSummary;
  /** What the trust would pin now: sent back with it, so what is trusted is what was shown. */
  shown?: { tree: string; manifest: string; config: string };
  permissions?: PermissionLine[];
  off: string[];
  options: Record<string, unknown>;
  options_schema?: ObjectSchema;
  connector?: PluginRecord["connector"];
  trusted_at?: string;
  projects: InstalledProjectView[];
  /**
   * A newer version the node found: what trusting it would pin (`shown`, sent back with the update), what a person
   * reads before, and its permissions with the cuts carried over; a permission it adds is off until turned on.
   */
  offer?: {
    version: string;
    from: string;
    ref: string;
    shown?: { tree: string; manifest: string; config: string };
    summary?: TrustSummary;
    permissions?: PermissionLine[];
    off?: string[];
    problem?: string;
  };
  migrated?: boolean;
}

type Read = { inspected: InspectedPlugin; from: PluginFrom };

async function readCode(base: string, record: PluginRecord): Promise<Read> {
  const from = parseFrom(record.source.from);
  const store = new PluginStore(base);
  return {
    inspected: await inspectPlugin(store.sourceDir(record.plugin, from), record.plugin),
    from,
  };
}

const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);

/** Whether the options in force in a project link a network host to something other than the node's values. */
function ownNetwork(record: PluginRecord, project: string, read: Read): boolean {
  const node = recordConfigHash(read.from, record.options ?? {}, read.inspected.manifest);
  const here = recordConfigHash(
    read.from,
    effectiveOptions(record, project),
    read.inspected.manifest,
  );
  return node !== here;
}

/** The registry's projects of the node, by folder. */
async function registryProjects(base: string): Promise<Map<string, { id: string; name: string }>> {
  const out = new Map<string, { id: string; name: string }>();
  const registry = await readRegistry(base).catch(() => undefined);
  for (const p of registry?.projects ?? []) {
    out.set(`projects/${p.id}`, { id: p.id, name: basename(p.path) || p.id });
  }
  return out;
}

/** A record as the window shows it: its state against the disk now, its parts in every project of the node. */
export async function installedView(
  base: string,
  record: PluginRecord,
  /** Projects to show besides the registry's and the record's: the one a command is run in. */
  also: readonly string[] = [],
): Promise<InstalledView> {
  const installed = new InstalledPlugins(base);
  const offer = await installed.readOffer(record.plugin).catch(() => undefined);
  const registry = await registryProjects(base);
  const folders = [
    ...new Set([...registry.keys(), ...Object.keys(record.projects), ...also]),
  ].sort();
  const view: InstalledView = {
    plugin: record.plugin,
    from: record.source.from,
    ...(record.source.ref === undefined ? {} : { ref: record.source.ref }),
    state: "broken",
    parts: [],
    off: [...(record.off ?? [])],
    options: { ...(record.options ?? {}) },
    ...(record.connector === undefined ? {} : { connector: record.connector }),
    ...(record.trust === undefined ? {} : { trusted_at: record.trust.trusted_at }),
    projects: [],
    ...(offer === undefined ? {} : { offer: await offerView(base, record, offer) }),
    ...(record.migrated === undefined ? {} : { migrated: true }),
  };
  let read: Read;
  try {
    read = await readCode(base, record);
  } catch (error) {
    view.problem = error instanceof Error ? error.message : String(error);
    view.projects = folders.map((project) => projectView(record, project, registry, undefined));
    return view;
  }
  const m = read.inspected.manifest;
  const hashes = {
    tree: read.inspected.tree.hash,
    manifest: sha256(read.inspected.manifestText),
    config: recordConfigHash(read.from, record.options ?? {}, m),
  };
  const bundled = read.from.kind === "builtin";
  const trust = record.trust;
  const changed: ("code" | "manifest" | "config")[] =
    trust === undefined
      ? []
      : [
          ...(bundled || trust.hashes.tree === hashes.tree ? [] : (["code"] as const)),
          ...(bundled || trust.hashes.manifest === hashes.manifest ? [] : (["manifest"] as const)),
          ...(trust.hashes.config === hashes.config ? [] : (["config"] as const)),
        ];
  view.state =
    trust === undefined
      ? bundled && Object.keys(record.options ?? {}).length === 0
        ? "bundled"
        : "untrusted"
      : changed.length > 0
        ? "changed"
        : "trusted";
  if (changed.length > 0) view.changed = changed;
  view.title = m.title ?? m.id;
  view.version = m.version;
  view.parts = manifestParts(m);
  view.shown = hashes;
  if (m.options !== undefined) view.options_schema = m.options;
  view.permissions = permissionLines(m, record.off ?? []);
  const checked = validateOptions(m.options, record.options ?? {});
  view.summary = trustSummary({
    manifest: m,
    from: bundled ? `bundled with kodel ${m.version}` : formatFrom(read.from),
    options: checked.ok ? checked.options : (record.options ?? {}),
    source: {},
    hashes,
    files: read.inspected.tree.files.length,
    bytes: read.inspected.tree.bytes,
  });
  view.projects = folders.map((project) => projectView(record, project, registry, read));
  return view;
}

/** The cuts an update keeps: those of the record still asked for, and every permission the new version adds. */
function updateCuts(old: PluginManifest | undefined, next: PluginManifest, off: readonly string[]) {
  const kept = carriedOff(next, off);
  const before = new Set(old === undefined ? [] : permissionLines(old).map((l) => l.key));
  const added = permissionLines(next)
    .filter((l) => !before.has(l.key))
    .map((l) => l.key);
  const grantable = new Set(
    permissionLines(next, [])
      .filter((l) => {
        try {
          checkOffKeys(next, [l.key]);
          return true;
        } catch {
          return false;
        }
      })
      .map((l) => l.key),
  );
  return [...new Set([...kept, ...added.filter((k) => grantable.has(k))])].sort();
}

/** An offer as the window shows it: read from the disk, never run. */
async function offerView(
  base: string,
  record: PluginRecord,
  offer: PluginOffer,
): Promise<NonNullable<InstalledView["offer"]>> {
  const head = { version: offer.version, from: offer.from, ref: offer.ref };
  try {
    const moved = await readCode(base, { ...record, source: { from: offer.from, ref: offer.ref } });
    const now = await readCode(base, record).catch(() => undefined);
    const m = moved.inspected.manifest;
    const hashes = {
      tree: moved.inspected.tree.hash,
      manifest: sha256(moved.inspected.manifestText),
      config: recordConfigHash(moved.from, record.options ?? {}, m),
    };
    const off = updateCuts(now?.inspected.manifest, m, record.off ?? []);
    const checked = validateOptions(m.options, record.options ?? {});
    return {
      ...head,
      shown: hashes,
      summary: trustSummary({
        manifest: m,
        from: formatFrom(moved.from),
        options: checked.ok ? checked.options : (record.options ?? {}),
        source: {},
        hashes,
        files: moved.inspected.tree.files.length,
        bytes: moved.inspected.tree.bytes,
      }),
      permissions: permissionLines(m, off),
      off,
    };
  } catch (error) {
    return { ...head, problem: error instanceof Error ? error.message : String(error) };
  }
}

function projectView(
  record: PluginRecord,
  project: string,
  registry: Map<string, { id: string; name: string }>,
  read: Read | undefined,
): InstalledProjectView {
  const kept = record.projects[project];
  const known = registry.get(project);
  const config =
    read === undefined
      ? ""
      : recordConfigHash(read.from, effectiveOptions(record, project), read.inspected.manifest);
  return {
    project,
    ...(known === undefined ? {} : { id: known.id, name: known.name }),
    parts: { ...(kept?.parts ?? {}) },
    ...(kept?.options === undefined ? {} : { options: kept.options }),
    config,
    own_network: read === undefined ? false : ownNetwork(record, project, read),
  };
}

export async function listInstalled(base: string): Promise<InstalledView[]> {
  const out: InstalledView[] = [];
  for (const record of await new InstalledPlugins(base).list()) {
    out.push(await installedView(base, record));
  }
  return out;
}

export async function oneInstalled(
  base: string,
  id: string,
  also: readonly string[] = [],
): Promise<InstalledView> {
  return installedView(base, await mustRead(base, id), also);
}

async function mustRead(base: string, id: string): Promise<PluginRecord> {
  const record = await new InstalledPlugins(base).read(id);
  if (record === undefined) {
    throw new KodelError(
      "PLUGIN_NOT_FOUND",
      `plugin "${id}" is not installed on this node (Plugins)`,
    );
  }
  return record;
}

const exists = async (path: string): Promise<boolean> => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};

export interface InstallInput {
  git?: { url: string; ref: string; subdir?: string };
  /** A folder on this node, `~/…`, or a plugin kodel ships, `builtin:<name>`. */
  folder?: string;
  by: string;
  now?: Date;
}

/**
 * Install a plugin on the node: fetch a git source, read its manifest, write its record without trust and without
 * any project. Refused for a plugin the node has already: its update or another source is the person's other decision.
 */
export async function installPlugin(base: string, input: InstallInput): Promise<InstalledView> {
  if ((input.git === undefined) === (input.folder === undefined)) {
    throw new KodelError("INVALID_ARGUMENTS", "give a git url and ref, or a folder on this node");
  }
  const store = new PluginStore(base);
  let from: PluginFrom;
  let id: string;
  if (input.git !== undefined) {
    // What the record will name is checked before anything is fetched: a folder that stays inside the repository, no
    // credential in the url (`parseFrom`), and no query, where a token would hide.
    const sub = input.git.subdir ? { subdir: input.git.subdir } : {};
    parseFrom(formatFrom({ kind: "git", url: input.git.url, commit: "0".repeat(40), ...sub }));
    if (isCatalogRef(input.git.ref)) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `${input.git.ref} is the mark of a plugin from the catalog, not a git ref: install it from Browse`,
      );
    }
    if (/[?#]/.test(input.git.url)) {
      throw new KodelError(
        "CONFIG_INVALID",
        "a git url must not carry a query or a fragment: a token is never part of it",
      );
    }
    const commit = await fetchGitSource(store, INCOMING, input.git.url, input.git.ref);
    const probe: PluginFrom = { kind: "git", url: input.git.url, commit, ...sub };
    id = (await inspectPlugin(store.sourceDir(INCOMING, probe))).manifest.id;
    const dest = store.gitDir(id, commit);
    if (!(await exists(dest))) {
      await mkdir(dirname(dest), { recursive: true });
      await rename(store.gitDir(INCOMING, commit), dest);
    } else {
      await rm(store.gitDir(INCOMING, commit), { recursive: true, force: true });
    }
    from = probe;
  } else {
    from = parseFrom(input.folder as string);
    if (from.kind === "version") {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        "a version of Develop is used from Develop, not installed",
      );
    }
    id = (await inspectPlugin(store.sourceDir("", from))).manifest.id;
  }
  const installed = new InstalledPlugins(base);
  await installed.change(id, (r) => {
    if (r !== undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `plugin "${id}" is installed on this node already, from ${r.source.from}`,
        undefined,
        { plugin: id },
      );
    }
    return {
      v: PLUGIN_RECORD_VERSION,
      plugin: id,
      source: {
        from: formatFrom(from),
        ...(input.git === undefined ? {} : { ref: input.git.ref }),
      },
      projects: {},
    };
  });
  await installed.audit({
    at: (input.now ?? new Date()).toISOString(),
    plugin: id,
    action: "install",
    by: input.by,
    from: redactText(formatFrom(from)),
  });
  return oneInstalled(base, id);
}

/** The hashes a trust pins, as `installedView` shows them. */
export interface ShownHashes {
  tree: string;
  manifest: string;
  config: string;
}

const changedSince = (id: string) =>
  new KodelError(
    "PLUGIN_UNTRUSTED",
    `plugin "${id}" changed since it was shown; look at it again before trusting it`,
    undefined,
    { plugin: id },
  );

/**
 * Trust the record's code on the node, as shown: its tree, manifest and the node's network options. With `off`, the
 * permissions the person turns off. The projects' parts keep their state: turning one on is its own decision.
 */
export async function trustInstalled(
  base: string,
  id: string,
  input: { shown: ShownHashes; off?: string[]; via: TrustVia; by: string; now?: Date },
): Promise<InstalledView> {
  const now = input.now ?? new Date();
  const record = await mustRead(base, id);
  const read = await readCode(base, record);
  const m = read.inspected.manifest;
  const hashes: ShownHashes = {
    tree: read.inspected.tree.hash,
    manifest: sha256(read.inspected.manifestText),
    config: recordConfigHash(read.from, record.options ?? {}, m),
  };
  if (differs(hashes, input.shown)) throw changedSince(id);
  const checked = validateOptions(m.options, record.options ?? {});
  if (!checked.ok) {
    throw new KodelError(
      "CONFIG_INVALID",
      `the options of plugin "${id}" do not fit it: ${checked.issues.join("; ")}`,
      checked.issues,
      { plugin: id },
    );
  }
  const cut = checkOffKeys(m, input.off ?? record.off ?? []);
  if (read.from.kind !== "builtin") {
    await new PluginStore(base).keepVerified(read.inspected);
  }
  const written = await new InstalledPlugins(base).change(id, (r) => {
    if (r === undefined) return undefined;
    if (r.source.from !== record.source.from) throw changedSince(id);
    const { off: _old, ...rest } = r;
    return {
      ...rest,
      trust: { trusted_at: now.toISOString(), via: input.via, version: m.version, hashes },
      ...(cut.length === 0 ? {} : { off: [...cut] }),
    };
  });
  if (written === undefined) throw await notInstalled(id);
  await forgetOldTrust(base, written);
  await new InstalledPlugins(base).audit({
    at: now.toISOString(),
    plugin: id,
    action: "trust",
    by: input.by,
    version: m.version,
    from: written.source.from,
    tree: hashes.tree,
    ...(cut.length === 0 ? {} : { off: [...cut] }),
  });
  return oneInstalled(base, id);
}

const notInstalled = async (id: string) =>
  new KodelError("PLUGIN_NOT_FOUND", `plugin "${id}" is not installed on this node (Plugins)`);

/** Take the node's trust away: nothing of the plugin runs anywhere until the person trusts it again. */
export async function untrustInstalled(
  base: string,
  id: string,
  input: { by: string; now?: Date },
): Promise<InstalledView> {
  const written = await new InstalledPlugins(base).change(id, (r) => {
    if (r === undefined) return undefined;
    const { trust: _t, ...rest } = r;
    return rest;
  });
  if (written === undefined) throw await notInstalled(id);
  await forgetOldTrust(base, written);
  await new InstalledPlugins(base).audit({
    at: (input.now ?? new Date()).toISOString(),
    plugin: id,
    action: "untrust",
    by: input.by,
  });
  return oneInstalled(base, id);
}

/** Turn permissions of a trusted plugin off (or back on, by leaving them out of `off`). */
export async function setInstalledOff(
  base: string,
  id: string,
  input: { off: string[]; by: string; now?: Date },
): Promise<InstalledView> {
  const record = await mustRead(base, id);
  if (record.trust === undefined) {
    throw new KodelError("PLUGIN_UNTRUSTED", `plugin "${id}" is not trusted: trust it first`);
  }
  const m = (await readCode(base, record)).inspected.manifest;
  const cut = checkOffKeys(m, input.off);
  const written = await new InstalledPlugins(base).change(id, (r) => {
    if (r === undefined) return undefined;
    const { off: _old, ...rest } = r;
    return { ...rest, ...(cut.length === 0 ? {} : { off: [...cut] }) };
  });
  if (written === undefined) throw await notInstalled(id);
  await forgetOldTrust(base, written);
  await new InstalledPlugins(base).audit({
    at: (input.now ?? new Date()).toISOString(),
    plugin: id,
    action: "grant",
    by: input.by,
    off: [...cut],
  });
  return oneInstalled(base, id);
}

/**
 * Change the node's options. A change of the options a network host links to changes what the trust pinned: the
 * plugin is then "changed" until the person trusts it again with the new values shown.
 */
export async function setInstalledOptions(
  base: string,
  id: string,
  input: { options: Record<string, unknown>; by: string; now?: Date },
): Promise<InstalledView> {
  const record = await mustRead(base, id);
  const m = (await readCode(base, record)).inspected.manifest;
  const checked = validateOptions(m.options, input.options);
  if (!checked.ok) {
    throw new KodelError(
      "CONFIG_INVALID",
      `the options of plugin "${id}" do not fit it: ${checked.issues.join("; ")}`,
      checked.issues,
      { plugin: id },
    );
  }
  await new InstalledPlugins(base).change(id, (r) => {
    if (r === undefined) return undefined;
    const { options: _o, ...rest } = r;
    return {
      ...rest,
      ...(Object.keys(input.options).length === 0 ? {} : { options: input.options }),
    };
  });
  return oneInstalled(base, id);
}

/** The folder of a registered project of the node. */
export const registryFolder = (id: string): string => `projects/${id}`;

export interface EnableInput {
  parts: PluginPart[];
  /** The project's own values (those that differ from the node's); kept as they are when absent. */
  options?: Record<string, unknown>;
  /** The masks of the project's grant of the tools. */
  allow?: string[];
  /** The hash of the network options in force in the project, as the person saw them (`InstalledProjectView.config`). */
  shown_config: string;
  by: string;
  now?: Date;
}

/**
 * Turn parts of a plugin on in a project, as the person saw them. Refused for a plugin not trusted (but one kodel
 * ships without options), for a part its manifest does not have, for options in force other than those shown, and
 * for tools whose connector name a connector of the catalog holds.
 */
export async function enableInstalled(
  base: string,
  id: string,
  place: PluginPlace,
  input: EnableInput,
): Promise<InstalledView> {
  const record = await mustRead(base, id);
  const read = await readCode(base, record);
  const m = read.inspected.manifest;
  const has = manifestParts(m);
  for (const part of input.parts) {
    if (!has.includes(part)) {
      throw new KodelError("INVALID_ARGUMENTS", `plugin "${id}" has no ${part}`, undefined, {
        plugin: id,
      });
    }
  }
  if (input.parts.length === 0)
    throw new KodelError("INVALID_ARGUMENTS", "name the parts to turn on");
  const bundledPlain =
    read.from.kind === "builtin" && Object.keys(record.options ?? {}).length === 0;
  if (record.trust === undefined && !bundledPlain) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      `plugin "${id}" is not trusted: trust it first (Plugins)`,
    );
  }
  const project = place.project;
  const kept = record.projects[project];
  const own = input.options ?? kept?.options ?? {};
  const wanted = { ...(record.options ?? {}), ...own };
  const checked = validateOptions(m.options, wanted);
  if (!checked.ok) {
    throw new KodelError(
      "CONFIG_INVALID",
      `the options of plugin "${id}" do not fit it here: ${checked.issues.join("; ")}`,
      checked.issues,
      { plugin: id },
    );
  }
  const config = recordConfigHash(read.from, wanted, m);
  if (config !== input.shown_config) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      `the settings of plugin "${id}" in this project changed since they were shown; look at them again`,
      undefined,
      { plugin: id },
    );
  }
  const toolsName = input.parts.includes("tools")
    ? await nameForTools(base, record, input.by)
    : undefined;
  if (
    toolsName !== undefined &&
    toolsName !== id &&
    read.from.kind === "builtin" &&
    input.parts.includes("steps")
  ) {
    // Its steps ask for its tools under its own name: under another one they would find none.
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `another connector is named "${id}": remove or rename it (Connectors)`,
      undefined,
      { plugin: id },
    );
  }
  if (input.parts.includes("tasks")) {
    await addSourceLine(place, id, read.from, { by: input.by, now: input.now ?? new Date() });
  }
  const ownOptions: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(own)) {
    if (differs((record.options ?? {})[k], v)) ownOptions[k] = v;
  }
  const written = await new InstalledPlugins(base).change(id, (r) => {
    if (r === undefined) return undefined;
    const here: PluginRecordProject = r.projects[project] ?? { parts: {} };
    const parts = { ...here.parts };
    for (const part of input.parts) {
      if (part === "tools") {
        const allow = input.allow ?? here.parts.tools?.allow;
        parts.tools = { on: true, ...(allow === undefined || allow.length === 0 ? {} : { allow }) };
      } else parts[part] = { on: true };
    }
    const { options: _o, config: _c, ...rest } = here;
    return {
      ...r,
      ...(toolsName === undefined || r.connector?.name === toolsName
        ? {}
        : { connector: { ...(r.connector ?? {}), name: toolsName } }),
      projects: {
        ...r.projects,
        [project]: {
          ...rest,
          parts,
          ...(Object.keys(ownOptions).length === 0 ? {} : { options: ownOptions }),
          config,
        },
      },
    };
  });
  if (written === undefined) throw await notInstalled(id);
  await forgetOldTrust(base, written);
  await new InstalledPlugins(base).audit({
    at: (input.now ?? new Date()).toISOString(),
    plugin: id,
    action: "enable",
    by: input.by,
    project,
    parts: [...input.parts],
  });
  return oneInstalled(base, id);
}

/**
 * The name the record's tools are served under, once turned on. A connector of the catalog that is this same plugin of
 * kodel's held the name (`github`, the record then `github-plugin`): never approved it serves nothing, so it goes and
 * the plugin takes its own name (G-26); approved, it goes into the record with its grants, and one that cannot (its
 * options are its own) is the person's and stays. Any other connector's name is refused.
 */
async function nameForTools(base: string, found: PluginRecord, by: string): Promise<string> {
  const store = new ConnectorStore(base);
  let record = found;
  if (
    isSamePlugin((await store.readCatalog()).connectors[found.plugin], found) &&
    (await store.readApproval(found.plugin)) !== undefined
  ) {
    const { writeMigration } = await import("./migration-writer");
    await writeMigration(base, { by });
    record = await mustRead(base, found.plugin);
  }
  const serving = Object.values(record.projects).some((p) => p.parts.tools?.on === true);
  const stood = record.connector?.name ?? record.plugin;
  let name = stood;
  if (!serving && (stood === record.plugin || stood === `${record.plugin}-plugin`)) {
    const held = (await store.readCatalog()).connectors[record.plugin];
    const own =
      isSamePlugin(held, record) && (await store.readApproval(record.plugin)) === undefined;
    if (own) await store.remove(record.plugin);
    if (own || held === undefined) {
      const others = await new InstalledPlugins(base).list();
      const free = !others.some(
        (o) => o.plugin !== record.plugin && o.connector?.name === record.plugin,
      );
      if (free) name = record.plugin;
    }
  }
  await checkConnectorName(base, {
    ...record,
    connector: { ...(record.connector ?? {}), name },
  });
  return name;
}

/** Whether a connector of the catalog is the record's own plugin, one that comes with kodel. */
const isSamePlugin = (held: CatalogEntry | undefined, record: PluginRecord): boolean =>
  held?.transport.kind === "plugin" &&
  record.source.from.startsWith("builtin:") &&
  held.transport.from === record.source.from;

/** Refused when the name the record's tools are served under is a connector of the catalog's or another record's. */
async function checkConnectorName(base: string, record: PluginRecord): Promise<void> {
  const name = record.connector?.name ?? record.plugin;
  const catalog = await new ConnectorStore(base).readCatalog().catch(() => ({ connectors: {} }));
  const taken = () =>
    new KodelError(
      "INVALID_ARGUMENTS",
      `The name ${name} is taken by a connector: remove it, or give the plugin's tools another name`,
      undefined,
      { plugin: record.plugin },
    );
  if ((catalog.connectors as Record<string, unknown>)[name] !== undefined) throw taken();
  for (const other of await new InstalledPlugins(base).list()) {
    if (other.plugin !== record.plugin && (other.connector?.name ?? undefined) === name)
      throw taken();
  }
  // A grant the manager has under this name from before (of a connector since removed) would give it these tools the
  // moment they are served: unless the record took that connector in, or already serves tools, the person revokes it
  // first.
  const took = record.migrated?.from.includes(`connector:${name}`) ?? false;
  const serving = Object.values(record.projects).some((p) => p.parts.tools?.on === true);
  const manager = (await readRegistry(base).catch(() => undefined))?.manager?.connectors ?? {};
  if (!took && !serving && Object.hasOwn(manager, name)) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `The manager has a grant named ${name} from before: revoke it in Connectors, then turn the tools on`,
      undefined,
      { plugin: record.plugin },
    );
  }
}

/**
 * Turn parts of a plugin off in a project (all it has there when `parts` is absent): each stays, off, with the reason
 * that the person turned it off, so a code host turned off is never replaced by the bundled one. The parts not named
 * are as they were. The task source's line leaves the settings with its part.
 */
export async function disableInstalled(
  base: string,
  id: string,
  place: PluginPlace,
  input: { parts?: PluginPart[]; by: string; now?: Date },
): Promise<InstalledView> {
  await mustRead(base, id);
  const project = place.project;
  const gone: PluginPart[] = input.parts ?? ["tasks", "tools", "steps", "code"];
  const written = await new InstalledPlugins(base).change(id, (r) => {
    if (r === undefined) return undefined;
    const here = r.projects[project];
    if (here === undefined) return r;
    const parts = { ...here.parts };
    for (const part of gone) {
      const was = parts[part];
      // The bundled code host serves without a part, so turning its code off has to be written all the same.
      const unasked = part === "code" && r.source.from === BUNDLED_CODE_HOST;
      if (was === undefined && !unasked) continue;
      parts[part] = {
        on: false,
        reason: TURNED_OFF,
        ...(part === "tools" && parts.tools?.allow !== undefined
          ? { allow: parts.tools.allow }
          : {}),
      };
    }
    return { ...r, projects: { ...r.projects, [project]: { ...here, parts } } };
  });
  if (written === undefined) throw await notInstalled(id);
  if (gone.includes("tasks")) await removeSourceLine(place, id, input.by, input.now ?? new Date());
  await forgetOldTrust(base, written);
  await new InstalledPlugins(base).audit({
    at: (input.now ?? new Date()).toISOString(),
    plugin: id,
    action: "disable",
    by: input.by,
    project,
    parts: [...gone],
  });
  return oneInstalled(base, id);
}

/**
 * Remove a plugin from the node: its record goes, so nothing of it runs anywhere. A project's settings keep the line
 * of its task source, which then says the plugin is not installed.
 */
export async function removeInstalled(
  base: string,
  id: string,
  input: { by: string; now?: Date },
): Promise<void> {
  const record = await mustRead(base, id);
  await new InstalledPlugins(base).change(id, () => undefined);
  await new InstalledPlugins(base).removeOffer(id);
  await forgetOldTrust(base, record);
  await new InstalledPlugins(base).audit({
    at: (input.now ?? new Date()).toISOString(),
    plugin: id,
    action: "remove",
    by: input.by,
  });
}

/** The node's copy of the plugin catalog and this node's kodel: what a plugin of the catalog is checked against. */
export interface CatalogCheck {
  index: CatalogIndex;
  /** This node's kodel, for `requires_kodel`. */
  kodel: string;
}

/** The catalog entry of a record of the catalog, or a refusal: one whose source is not the entry's has no update. */
function catalogEntryOf(record: PluginRecord, index: CatalogIndex): CatalogPlugin {
  const entry = index.plugins.find((p) => p.id === record.plugin);
  if (entry === undefined || !isCatalogRecord(record, entry)) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `plugin "${record.plugin}" is not the one the plugin catalog lists: it has no update from the catalog`,
      undefined,
      { plugin: record.plugin },
    );
  }
  return entry;
}

const notTheCatalogs = (id: string, version: string) =>
  new KodelError(
    "PLUGIN_UNTRUSTED",
    `The code of ${id} ${version} is not what the catalog lists`,
    undefined,
    { plugin: id },
  );
const asksForMore = (id: string, lines: PermissionLine[]) =>
  new KodelError(
    "PLUGIN_UNTRUSTED",
    "The plugin asks for more than the catalog showed",
    undefined,
    { plugin: id, permissions: lines },
  );

/**
 * Look for a newer version of a plugin of the catalog (TASK-Y5R7, task 5): the newest version of the node's copy this
 * kodel runs, above the one in use, never below it. Its code is fetched at the catalog's commit and kept as an offer
 * only when its tree and its permissions are the ones the catalog lists; nothing of it runs, and nothing is updated:
 * an update is always the person's. Refused for a plugin that is not trusted as it is. The version offered, or
 * undefined when the one in use is the newest.
 */
export async function checkInstalledUpdate(
  base: string,
  id: string,
  input: CatalogCheck & { now?: Date; fetch?: typeof fetchGitSource },
): Promise<string | undefined> {
  const record = await mustRead(base, id);
  const entry = catalogEntryOf(record, input.index);
  const view = await installedView(base, record);
  if (view.state !== "trusted" || view.version === undefined) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      `plugin "${id}" is not trusted as it is: trust it first, then look for updates`,
      undefined,
      { plugin: id },
    );
  }
  const from = parseFrom(record.source.from);
  // A record of the catalog is a git source (`isCatalogRecord`): this only narrows the type.
  if (from.kind !== "git") throw notTheCatalogs(id, view.version);
  const current = view.version;
  const installed = new InstalledPlugins(base);
  const target = newestCatalogVersion(entry, { kodel: input.kodel, current });
  if (
    target === undefined ||
    target.commit === from.commit ||
    (compareSemver(target.version, current) ?? 0) <= 0
  ) {
    await installed.removeOffer(id);
    return undefined;
  }
  // Found before, at the same commit: its code is on disk already, checked when it was kept.
  const kept = await installed.readOffer(id).catch(() => undefined);
  if (
    kept !== undefined &&
    kept.ref === CATALOG_REF &&
    kept.commit === target.commit &&
    kept.version === target.version
  ) {
    return kept.version;
  }
  const store = new PluginStore(base);
  const commit = await (input.fetch ?? fetchGitSource)(store, id, from.url, target.commit);
  const next: PluginFrom = { ...from, commit };
  // Code that is not the catalog's is never kept: it would be fetched again on every pass anyway.
  const refuse = async (error: KodelError): Promise<never> => {
    if (commit !== from.commit)
      await rm(store.gitDir(id, commit), { recursive: true, force: true });
    throw error;
  };
  const inspected = await inspectPlugin(store.sourceDir(id, next), id).catch((e: unknown) =>
    refuse(
      e instanceof KodelError
        ? e
        : new KodelError("PLUGIN_INVALID", String(e), undefined, { plugin: id }),
    ),
  );
  if (commit !== target.commit || inspected.tree.hash !== target.tree) {
    return refuse(notTheCatalogs(id, target.version));
  }
  const m = inspected.manifest;
  if (m.id !== id) return refuse(notTheCatalogs(id, target.version));
  const lines = permissionLines(m);
  if (shownKey(lines) !== shownKey(target.permissions)) return refuse(asksForMore(id, lines));
  // Written under the records' lock, against the record as it is now: an update or a removal while the code was
  // fetched wins, and no offer is left for a plugin that moved on or is gone.
  const written = await installed.withLock(async () => {
    const latest = await installed.read(id);
    if (latest === undefined || latest.source.from !== record.source.from) return false;
    await installed.writeOffer({
      v: 1,
      plugin: id,
      from: formatFrom(next),
      version: m.version,
      commit,
      ref: CATALOG_REF,
      found_at: (input.now ?? new Date()).toISOString(),
    });
    return true;
  });
  return written ? m.version : undefined;
}

/** What a pass over the plugins of the catalog found for one of them. */
export interface InstalledCheckResult {
  plugin: string;
  /** The version offered now. */
  offered?: string;
  /** Why this plugin was not checked: it never stops the pass. */
  error?: string;
}

/**
 * The background pass after the node's copy of the catalog was refreshed (TASK-Y5R7, task 5): every record marked
 * `catalog:kodel` whose source is the catalog's is looked at in turn. A refusal of one plugin (not trusted, its code
 * not the catalog's, no network) is kept in its result and the pass goes on.
 */
export async function checkInstalledUpdates(
  base: string,
  input: CatalogCheck & { now?: Date; fetch?: typeof fetchGitSource },
): Promise<InstalledCheckResult[]> {
  const out: InstalledCheckResult[] = [];
  const records = await new InstalledPlugins(base).list().catch(() => []);
  for (const record of records) {
    const entry = input.index.plugins.find((p) => p.id === record.plugin);
    if (entry === undefined || !isCatalogRecord(record, entry)) continue;
    try {
      const offered = await checkInstalledUpdate(base, record.plugin, input);
      out.push({ plugin: record.plugin, ...(offered === undefined ? {} : { offered }) });
    } catch (error) {
      out.push({
        plugin: record.plugin,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return out;
}

/**
 * An update of a plugin of the catalog is checked again as an install is: the version the offer names is in the
 * node's copy now, at that commit, for this kodel; its tree and its permission lines are the catalog's; and it is
 * newer than the version in use. The catalog version, or a refusal.
 */
function checkCatalogOffer(
  record: PluginRecord,
  offer: PluginOffer,
  catalog: CatalogCheck | undefined,
  read: Read,
  current: string | undefined,
): CatalogVersion {
  const id = record.plugin;
  if (catalog === undefined) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      "No copy of the plugin catalog on this node",
      undefined,
      { plugin: id },
    );
  }
  const entry = catalogEntryOf(record, catalog.index);
  // The source it moves to is the entry's too: an offer naming another repository is no update of the catalog.
  const to = (() => {
    try {
      return parseFrom(offer.from);
    } catch {
      return undefined;
    }
  })();
  if (to?.kind !== "git" || !catalogSourceMatches(to, entry))
    throw notTheCatalogs(id, offer.version);
  const v = entry.versions.find((x) => x.version === offer.version && x.commit === offer.commit);
  if (v === undefined) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `version ${offer.version} of plugin "${id}" is not in the plugin catalog any more`,
      undefined,
      { plugin: id },
    );
  }
  if (v.requires_kodel !== undefined) {
    const c = compareKodelVersions(v.requires_kodel, catalog.kodel);
    if (c === undefined || c > 0) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `version ${v.version} of plugin "${id}" needs Kodel ${v.requires_kodel}; this node runs ${catalog.kodel}`,
        undefined,
        { plugin: id },
      );
    }
  }
  if (read.inspected.tree.hash !== v.tree) throw notTheCatalogs(id, v.version);
  const m = read.inspected.manifest;
  if (m.version !== v.version) throw notTheCatalogs(id, v.version);
  const lines = permissionLines(m);
  if (shownKey(lines) !== shownKey(v.permissions)) throw asksForMore(id, lines);
  if (current === undefined || (compareSemver(v.version, current) ?? 0) <= 0) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `version ${v.version} of plugin "${id}" is not newer than ${current ?? "the one in use"}: Kodel never updates back`,
      undefined,
      { plugin: id },
    );
  }
  return v;
}

/**
 * Update to the version the node found (its offer), trusting it as shown: the source moves to the offer's commit
 * with the trust of what the person saw, in one write. Without an offer there is nothing to update to. A permission
 * the new version adds stays off unless the person allowed it (`allow`); a plugin of the catalog is checked against
 * the node's copy of the catalog first, as an install is.
 */
export async function updateInstalled(
  base: string,
  id: string,
  input: {
    shown: ShownHashes;
    /** The keys of the permissions the update adds that the person allowed. */
    allow?: readonly string[];
    catalog?: CatalogCheck;
    via: TrustVia;
    by: string;
    now?: Date;
  },
): Promise<InstalledView> {
  const now = input.now ?? new Date();
  const installed = new InstalledPlugins(base);
  const offer: PluginOffer | undefined = await installed.readOffer(id);
  if (offer === undefined) {
    throw new KodelError("INVALID_ARGUMENTS", `no newer version of plugin "${id}" was found`);
  }
  const record = await mustRead(base, id);
  const moved: PluginRecord = {
    ...record,
    source: { from: offer.from, ref: offer.ref },
  };
  const read = await readCode(base, moved);
  const m = read.inspected.manifest;
  const hashes: ShownHashes = {
    tree: read.inspected.tree.hash,
    manifest: sha256(read.inspected.manifestText),
    config: recordConfigHash(read.from, record.options ?? {}, m),
  };
  if (differs(hashes, input.shown)) throw changedSince(id);
  const before = await readCode(base, record).catch(() => undefined);
  if (isCatalogRef(record.source.ref) || isCatalogRef(offer.ref)) {
    checkCatalogOffer(record, offer, input.catalog, read, before?.inspected.manifest.version);
  }
  // A permission the new version adds is off until the person turns it on; a cut it no longer asks for is dropped.
  const cut = updateCuts(before?.inspected.manifest, m, record.off ?? []);
  const allow = new Set(input.allow ?? []);
  if (allow.size > 0) {
    // What the update adds is known only against the code in use: without it, nothing is allowed by name.
    if (before === undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `the code of plugin "${id}" in use cannot be read: update it without allowing anything, then turn permissions on`,
        undefined,
        { plugin: id },
      );
    }
    const old = new Set(
      before === undefined ? [] : permissionLines(before.inspected.manifest).map((l) => l.key),
    );
    const added = new Set(
      permissionLines(m)
        .map((l) => l.key)
        // A permission the person cut stays theirs to turn on again, never by an update's Allow.
        .filter((k) => !old.has(k) && !(record.off ?? []).includes(k)),
    );
    const stray = [...allow].filter((k) => !added.has(k));
    if (stray.length > 0) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `the update of plugin "${id}" adds no permission ${stray.join(", ")}`,
        undefined,
        { plugin: id },
      );
    }
  }
  const off = cut.filter((k) => !allow.has(k));
  await new PluginStore(base).keepVerified(read.inspected);
  const written = await installed.change(id, (r) => {
    if (r === undefined) return undefined;
    if (r.source.from !== record.source.from) throw changedSince(id);
    const { off: _old, ...rest } = r;
    return {
      ...rest,
      source: { from: offer.from, ref: offer.ref },
      trust: { trusted_at: now.toISOString(), via: input.via, version: m.version, hashes },
      ...(off.length === 0 ? {} : { off: [...off] }),
    };
  });
  if (written === undefined) throw await notInstalled(id);
  // Only the offer that was put in place goes: a newer one the background found meanwhile stays.
  await installed.withLock(async () => {
    const still = await installed.readOffer(id).catch(() => undefined);
    if (still === undefined || still.commit === offer.commit) await installed.removeOffer(id);
  });
  await forgetOldTrust(base, written);
  await installed.audit({
    at: now.toISOString(),
    plugin: id,
    action: "update",
    by: input.by,
    version: m.version,
    from: offer.from,
    tree: hashes.tree,
  });
  return oneInstalled(base, id);
}

/** Whether the settings of a project still have a line of the plugin's task source. */
export async function hasSourceLine(place: PluginPlace, id: string): Promise<boolean> {
  const settings = await readProjectSettings(place.home);
  return settings.tasks.sources.some((s) => s.kind === pluginKind(id));
}

/**
 * A grant of a record's connector name in a project (`kodel connector grant`, Grant in Connectors): its `tools` part
 * on, with the grant's masks, and its `steps` with it when the tools go by the plugin's own name. Refused where the
 * project's settings would pin network options other than the node's: those are confirmed in the plugin's panel.
 */
export async function grantRecordTools(
  base: string,
  id: string,
  place: PluginPlace,
  tools: string[] | undefined,
  by: string,
): Promise<InstalledView> {
  const record = await mustRead(base, id);
  const read = await readCode(base, record);
  if (ownNetwork(record, place.project, read)) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `plugin "${id}" has settings of its own in this project: turn its tools on in its panel, where they are shown (Plugins)`,
      undefined,
      { plugin: id },
    );
  }
  const has = manifestParts(read.inspected.manifest);
  const name = record.connector?.name ?? record.plugin;
  const parts: PluginPart[] = ["tools"];
  if (has.includes("steps") && name === record.plugin) parts.push("steps");
  return enableInstalled(base, id, place, {
    parts,
    ...(tools === undefined || tools.length === 0 ? {} : { allow: tools }),
    shown_config: recordConfigHash(
      read.from,
      effectiveOptions(record, place.project),
      read.inspected.manifest,
    ),
    by,
  });
}

/** The record of a plugin, or undefined when the node has none or cannot read it. */
export async function installedRecordOf(
  base: string,
  id: string,
): Promise<PluginRecord | undefined> {
  return new InstalledPlugins(base).read(id).catch(() => undefined);
}

/** Whether a record is a plugin of this catalog entry: marked so, and its git source is the entry's (decision 3). */
export function isCatalogRecord(
  record: PluginRecord,
  plugin: Pick<CatalogPlugin, "repository" | "path">,
): boolean {
  if (record.source.ref !== CATALOG_REF) return false;
  try {
    const from = parseFrom(record.source.from);
    return from.kind === "git" && catalogSourceMatches(from, plugin);
  } catch {
    return false;
  }
}

/** One project the person ticked at Install: where its settings live, and the values of `scope: project`. */
export interface CatalogInstallProject {
  place: PluginPlace;
  options?: Record<string, unknown>;
}

export interface CatalogInstallInput {
  /** The plugin as the node's copy of the catalog lists it. */
  plugin: CatalogPlugin;
  version: string;
  /** This node's kodel, for `requires_kodel`. */
  kodel: string;
  /** `shownKey` of the permission lines the person saw. */
  shown: string;
  /** The person ticked "I understand…" (a Community plugin with permissions in red). */
  confirmed: boolean;
  /** The node's options (`scope: node`), no secret among them. */
  options: Record<string, unknown>;
  projects: CatalogInstallProject[];
  /** The person ticked Replace: a plugin of this id from another source gives way. */
  replace: boolean;
  via: TrustVia;
  by: string;
  now?: Date;
  /** How the code is fetched (tests count the fetches). */
  fetch?: typeof fetchGitSource;
  /**
   * The place of a project by its folder in the record: where the line of the replaced source's task source is taken
   * out. A project it cannot find keeps the line, which then says the plugin is off there.
   */
  placeOf?: (folder: string) => Promise<PluginPlace | undefined>;
}

/** Why a part of a project the replaced source had is off now. */
const REPLACED = "the plugin now comes from the plugin catalog; turn it on to use it";

const optionsIssue = (id: string, issues: string[]) =>
  new KodelError(
    "CONFIG_INVALID",
    `the options of plugin "${id}" do not fit it: ${issues.join("; ")}`,
    issues,
    { plugin: id },
  );

/**
 * Install a plugin from the catalog (TASK-Y5R7, task 4): one decision of the person that installs it, trusts it and
 * turns it on in the projects ticked, as one record marked `catalog:kodel`. The code is fetched once, at the catalog's
 * commit, and checked before anything is written: its tree is the catalog's, its permissions are those the person saw,
 * a Community plugin with permissions in red was confirmed, the options fit its schema. Nothing of the plugin runs.
 */
export async function installFromCatalog(
  base: string,
  input: CatalogInstallInput,
): Promise<InstalledView> {
  const now = input.now ?? new Date();
  const entry = input.plugin;
  const id = entry.id;
  const v = entry.versions.find((x) => x.version === input.version);
  if (v === undefined) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `version ${input.version} of plugin "${id}" is not in the plugin catalog`,
      undefined,
      { plugin: id },
    );
  }
  if (v.requires_kodel !== undefined) {
    const c = compareKodelVersions(v.requires_kodel, input.kodel);
    if (c === undefined || c > 0) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `version ${v.version} of plugin "${id}" needs Kodel ${v.requires_kodel}; this node runs ${input.kodel}`,
        undefined,
        { plugin: id },
      );
    }
  }
  // What the window showed is the catalog's lines: a copy that changed since is looked at again, before any fetch.
  if (shownKey(v.permissions) !== input.shown) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      `The plugin catalog changed since plugin "${id}" was shown; look at it again`,
      undefined,
      { plugin: id },
    );
  }
  const installed = new InstalledPlugins(base);
  const before = await installed.read(id);
  if (before !== undefined) {
    if (isCatalogRecord(before, entry)) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `plugin "${id}" is installed from the plugin catalog already: turn it on in a project, or update it, in Installed`,
        undefined,
        { plugin: id },
      );
    }
    if (!input.replace) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `plugin "${id}" is installed on this node from ${redactText(before.source.from)}: tick Replace to install the catalog's in its place`,
        undefined,
        { plugin: id, from: redactText(before.source.from) },
      );
    }
  }
  const folders = input.projects.map((p) => p.place.project);
  if (new Set(folders).size !== folders.length) {
    throw new KodelError("INVALID_ARGUMENTS", "a project is named twice");
  }

  // The code, once for every project, at the catalog's commit.
  const store = new PluginStore(base);
  const from: PluginFrom = {
    kind: "git",
    url: entry.repository,
    commit: v.commit,
    ...(entry.path === undefined || entry.path === "" ? {} : { subdir: entry.path }),
  };
  const commit = await (input.fetch ?? fetchGitSource)(store, id, entry.repository, v.commit);
  if (commit !== v.commit) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      "The plugin's code is not what the catalog lists",
      undefined,
      { plugin: id },
    );
  }
  const inspected = await inspectPlugin(store.sourceDir(id, from), id);
  if (inspected.tree.hash !== v.tree) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      "The plugin's code is not what the catalog lists",
      undefined,
      { plugin: id, tree: inspected.tree.hash },
    );
  }
  const m = inspected.manifest;
  const lines = permissionLines(m);
  if (shownKey(lines) !== input.shown) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      "The plugin asks for more than the catalog showed",
      undefined,
      { plugin: id, permissions: lines },
    );
  }
  const official = entry.official && isOfficialRepository(entry.repository);
  if (!official && lines.some((l) => l.risk === "high") && !input.confirmed) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `plugin "${id}" can do what is in red: confirm it to install`,
      undefined,
      { plugin: id },
    );
  }

  // The options, before any write: by their scope, no secret among them, and fitting the schema in every project.
  const schema = m.options;
  const props = schema?.properties ?? {};
  const secrets = new Set(secretFields(schema));
  const scopeOf = (name: string) => props[name]?.scope ?? "node";
  // A field of the plaque is text: a number or a yes/no the manifest asks for is read from it, never guessed.
  const typed = (values: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(values).map(([k, v]) => {
        const type = Object.hasOwn(props, k) ? props[k]?.type : undefined;
        if (typeof v !== "string") return [k, v];
        if ((type === "number" || type === "integer") && /^-?\d+(\.\d+)?$/.test(v.trim()))
          return [k, Number(v.trim())];
        if (type === "boolean" && (v === "true" || v === "false")) return [k, v === "true"];
        return [k, v];
      }),
    );
  const nodeValues = typed(input.options);
  const projectValues = input.projects.map((p) => ({
    place: p.place,
    options: typed(p.options ?? {}),
  }));
  const wrong: string[] = [];
  for (const [where, values, scope] of [
    ["the node", nodeValues, "node"],
    ...projectValues.map((p) => [p.place.project, p.options, "project"] as const),
  ] as const) {
    for (const key of Object.keys(values)) {
      if (secrets.has(key)) wrong.push(`options.${key} is a secret: it is set after installing`);
      else if (Object.hasOwn(props, key) && scopeOf(key) !== scope)
        wrong.push(
          `options.${key} is set ${scopeOf(key) === "node" ? "once for the node" : "per project"}, not for ${where}`,
        );
    }
  }
  if (wrong.length > 0) throw optionsIssue(id, wrong);
  const nodeOnly = validateOptions(
    schema === undefined
      ? undefined
      : { ...schema, required: (schema.required ?? []).filter((n) => scopeOf(n) !== "project") },
    nodeValues,
  );
  if (!nodeOnly.ok) throw optionsIssue(id, nodeOnly.issues);
  for (const p of projectValues) {
    const checked = validateOptions(schema, { ...nodeValues, ...p.options });
    if (!checked.ok) throw optionsIssue(id, checked.issues);
  }

  const parts = manifestParts(m);
  const nodeOptions = { ...nodeValues };
  const hashes: ShownHashes = {
    tree: inspected.tree.hash,
    manifest: sha256(inspected.manifestText),
    config: recordConfigHash(from, nodeOptions, m),
  };
  const draft: PluginRecord = {
    v: PLUGIN_RECORD_VERSION,
    plugin: id,
    source: { from: formatFrom(from), ref: CATALOG_REF },
    ...(input.projects.length > 0 && parts.includes("tools")
      ? { connector: before?.connector ?? { name: id } }
      : {}),
    projects: {},
  };
  if (input.projects.length > 0 && parts.includes("tools")) await checkConnectorName(base, draft);

  // The writes: the verified copy, the record in one change, then the task sources' lines.
  await store.keepVerified(inspected);
  const ticked = new Set(projectValues.map((p) => p.place.project));
  let replaced: string[] = [];
  const written = await installed.change(id, (r) => {
    if (
      (r === undefined) !== (before === undefined) ||
      (r !== undefined && r.source.from !== before?.source.from)
    ) {
      throw changedSince(id);
    }
    // The record as it is now, not as it was before the fetch: a project the replaced source had keeps nothing on.
    const projects: Record<string, PluginRecordProject> = {};
    for (const [folder, kept] of Object.entries(r?.projects ?? {})) {
      const off: PluginRecordProject["parts"] = {};
      for (const [part, was] of Object.entries(kept.parts)) {
        if (was !== undefined) off[part as PluginPart] = { on: false, reason: REPLACED };
      }
      projects[folder] = { parts: off };
    }
    replaced = Object.keys(projects).filter((f) => !ticked.has(f));
    for (const p of projectValues) {
      const own: Record<string, unknown> = {};
      for (const [k, value] of Object.entries(p.options)) {
        if (differs(nodeOptions[k], value)) own[k] = value;
      }
      const on: PluginRecordProject["parts"] = {};
      for (const part of parts) on[part] = { on: true };
      projects[p.place.project] = {
        parts: on,
        ...(Object.keys(own).length === 0 ? {} : { options: own }),
        config: recordConfigHash(from, { ...nodeOptions, ...own }, m),
      };
    }
    return {
      ...draft,
      ...(draft.connector === undefined ? {} : { connector: r?.connector ?? draft.connector }),
      trust: { trusted_at: now.toISOString(), via: input.via, version: m.version, hashes },
      ...(Object.keys(nodeOptions).length === 0 ? {} : { options: nodeOptions }),
      projects,
    };
  });
  if (written === undefined) throw await notInstalled(id);
  if (parts.includes("tasks")) {
    for (const p of projectValues) await addSourceLine(p.place, id, from, { by: input.by, now });
  }
  // A project the replaced source was on keeps no line of a task source that now does nothing there.
  for (const folder of replaced) {
    const place = await input.placeOf?.(folder).catch(() => undefined);
    if (place !== undefined) await removeSourceLine(place, id, input.by, now);
  }
  if (before !== undefined) await installed.removeOffer(id);
  await forgetOldTrust(base, written);
  const at = now.toISOString();
  await installed.audit({
    at,
    plugin: id,
    action: "install",
    by: input.by,
    from: written.source.from,
  });
  await installed.audit({
    at,
    plugin: id,
    action: "trust",
    by: input.by,
    version: m.version,
    from: written.source.from,
    tree: hashes.tree,
  });
  for (const p of input.projects) {
    await installed.audit({
      at,
      plugin: id,
      action: "enable",
      by: input.by,
      project: p.place.project,
      parts: [...parts],
    });
  }
  return oneInstalled(base, id);
}
