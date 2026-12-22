/**
 * The person's actions on the plugins of a project (TASK-PC62, docs/plans/plugin_design.md,
 * "Installing from the window"): add a tracker plugin as a task source, update it to another commit,
 * remove it, set its secrets, trust it. The CLI (`kodel plugin …`) and the node's API (`/v1/plugins…`)
 * both call these; neither the agent's tools nor a worker's server do.
 *
 * Nothing here runs plugin code: adding fetches files and reads the manifest; trust records hashes.
 */
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import {
  defaultAutostart,
  KodelError,
  parseSourceAutostart,
  type SourceAutostart,
} from "@kodel-ai/pipeline-core";
import {
  LOCAL_SOURCE,
  PROJECT_SETTINGS_RECORD_VERSION,
  type ProjectSettings,
  type StoredSelection,
  type TaskSourcePolicy,
  type TaskSourceSettings,
} from "@kodel-ai/pipeline-core/node";
import {
  compareSemver,
  type EffectivePolicies,
  effectiveOptions,
  effectivePolicies,
  formatFrom,
  grownLines,
  manifestChanges,
  newestTag,
  type ObjectSchema,
  type PermissionLine,
  PLUGIN_RECORD_VERSION,
  type PluginFrom,
  type PluginManifest,
  type PluginPart,
  type PluginPartState,
  type PluginRecord,
  type PluginRecordProject,
  parseFrom,
  parseSemver,
  permissionLines,
  plainText,
  pluginKind,
  pluginSourceKey,
  type TrustHashes,
  type TrustRecord,
  type TrustSummary,
  type TrustVia,
} from "@kodel-ai/pipeline-core/plugins";
import {
  CATALOG_REF,
  catalogSourceMatches,
  isCatalogRef,
  newestCatalogVersion,
} from "@kodel-ai/pipeline-core/registry";
import { ProjectSecrets } from "../project-secrets";
import { projectHome, readProjectSettings, updateProjectSettings } from "../project-settings";
import { CatalogStore } from "../registry/catalog";
import { resolveBase } from "../storage-paths";
import { fetchGitSource, remoteCommit, remoteTags } from "./git-source";
import { forgetOldTrust, InstalledPlugins } from "./installed-store";
import { projectFolders, settingsOf } from "./node-migration";
import {
  type PolicyChange,
  readSourcePolicies,
  removeSourcePolicies,
  setSourcePolicies,
} from "./policies";
import { recordConfigHash } from "./record-code";
import { type PluginEntry, PluginStore } from "./store";
import { inspectPlugin } from "./tree";

/** Where a git source waits while its manifest is read for its id. */
const INCOMING = "incoming";

const exists = async (path: string): Promise<boolean> => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};

export interface PluginPlace {
  base: string;
  store: PluginStore;
  /** The project's secrets (TASK-PSBC): the plugins read their variables from there. */
  secrets: ProjectSecrets;
  /** The project's folder relative to the base: the key of its trust records. */
  project: string;
  root: string;
  home: Awaited<ReturnType<typeof projectHome>>;
}

/** Where the plugins of the project at `root` are kept on this node. */
export async function pluginPlace(
  root: string,
  env: Record<string, string | undefined> = process.env,
): Promise<PluginPlace> {
  const base = resolveBase(env);
  const home = await projectHome(root, env);
  const project = relative(base, home.folder).split(sep).join("/");
  return {
    base,
    store: new PluginStore(base),
    secrets: new ProjectSecrets(base, project),
    project,
    root: home.root,
    home,
  };
}

export type PluginState =
  | "trusted"
  /** Trusted once; the code, the manifest or the source entry changed since. */
  | "changed"
  | "untrusted"
  /** It cannot be read: no folder, a bad manifest, options that do not fit. */
  | "broken";

export interface PluginStatus {
  id: string;
  /** The source's name in tasks.sources. */
  source: string;
  from: string;
  state: PluginState;
  changed?: ("code" | "manifest" | "config")[];
  problem?: { code: string; message: string };
  summary?: TrustSummary;
  /** The plugin api of its manifest: 2 needs Node 26 LTS (`kodel plugin doctor` says so). */
  api?: number;
  /** It uses the node's GitHub sign-in (`credentials: github`, or a sign-in of `provider: github`). */
  github_sign_in?: boolean;
  record?: TrustRecord;
  /** For each variable the manifest declares: whether the node's secret store holds it. */
  secrets?: Record<string, boolean>;
  /** The manifest's schema of the options, for the form of the window; read even when the options do not fit it. */
  options_schema?: ObjectSchema;
  /** The options as the person's settings hold them. */
  options?: Record<string, unknown>;
  /** What the source does now: who creates and moves its tasks, which of them the node starts on its own. */
  policies?: EffectivePolicies;
  /** Whether its tracker keeps labels (an `autostart` condition by labels needs them); absent when unread. */
  labels?: boolean;
  /** Whether its tracker filters and orders (a selection, TASK-NXKZ); absent when unread. */
  query?: boolean;
  /**
   * Api 2 (part 4): what it may do, one line per permission, as the person granted it (`off` for one turned off).
   * Absent for a plugin of api 1, whose lines are read from `summary`.
   */
  permissions?: PermissionLine[];
  /** Api 2 (part 4): a newer version the node found, which the person may update to. */
  update?: PluginUpdate;
}

/** A newer version of a plugin and what it changes: updating to it is the person's trust in it (decision 16). */
export interface PluginUpdate {
  version: string;
  commit: string;
  /** What changes besides the permissions. */
  changes: string[];
  /** The permissions it adds; each is granted only when the person allows it. */
  grown: PermissionLine[];
  /** Its CHANGELOG.md, cut to `CHANGELOG_LIMIT` characters. */
  changelog?: string;
  /** The tag of the version in use names another commit now: a warning, not an update. */
  retagged?: boolean;
}

/** How much of a CHANGELOG.md the update shows. */
export const CHANGELOG_LIMIT = 8_000;

const entryOf = (source: TaskSourceSettings): PluginEntry => ({
  ...source,
  from: source.from ?? "",
});

/** Who changes a policy, as the record names them: `terminal`, `local` or `device <id>`. */
export type PolicyActor = "terminal" | "local" | `device ${string}`;

/**
 * The plugin sources of the project, each with the code and the options it runs with: a plugin with one record on the
 * node (TASK-Y5R7) runs its record's source with the options in force here, whatever an old line still names; a line
 * of another plugin runs what it names. A line that names no code and has no record is not a source.
 */
async function pluginSources(place: PluginPlace): Promise<TaskSourceSettings[]> {
  const settings = await readProjectSettings(place.home);
  const out: TaskSourceSettings[] = [];
  for (const s of settings.tasks.sources) {
    if (!s.kind.startsWith("plugin:") || s.kind === LOCAL_SOURCE) continue;
    const record = await place.store.installedRecord(s.kind.slice("plugin:".length));
    if (record !== undefined) {
      out.push({
        ...s,
        from: record.source.from,
        options: effectiveOptions(record, place.project),
      } as TaskSourceSettings);
    } else if (s.from !== undefined) out.push(s);
  }
  return out;
}

/** Whether a plugin's decisions go to its one record: it has one, or the project's settings keep no code. */
async function recordMode(place: PluginPlace, id: string): Promise<boolean> {
  if ((await place.store.installedRecord(id)) !== undefined) return true;
  return (await readProjectSettings(place.home)).version >= PROJECT_SETTINGS_RECORD_VERSION;
}

async function sourceOf(place: PluginPlace, id: string): Promise<TaskSourceSettings> {
  const found = (await pluginSources(place)).find((s) => s.kind === pluginKind(id));
  if (!found) {
    throw new KodelError(
      "PLUGIN_NOT_FOUND",
      `no source of this project is the plugin "${id}"`,
      undefined,
      {
        plugin: id,
      },
    );
  }
  return found;
}

/** The status of every plugin source of the project: data only. */
export async function pluginStatuses(place: PluginPlace): Promise<PluginStatus[]> {
  const out: PluginStatus[] = [];
  const kept = await readSourcePolicies(place.base, place.project);
  for (const source of await pluginSources(place)) {
    const id = source.kind.slice("plugin:".length);
    const status: PluginStatus = {
      id,
      source: source.name,
      from: source.from ?? "",
      state: "broken",
      options: source.options,
      policies: effectivePolicies(kept.sources[source.kind], source, defaultAutostart(source.kind)),
    };
    try {
      // The manifest alone (data): the form and the secrets are shown even when the options do not fit yet.
      const from = parseFrom(source.from ?? "");
      const manifest = (await inspectPlugin(place.store.sourceDir(id, from), id)).manifest;
      status.api = manifest.api;
      if (
        manifest.credentials.includes("github") ||
        (manifest.auth ?? []).some((a) => a.provider === "github")
      ) {
        status.github_sign_in = true;
      }
      if (manifest.options) status.options_schema = manifest.options;
      status.labels = manifest.tasks?.capabilities.labels === true;
      status.query = manifest.tasks?.capabilities.query === true;
      status.secrets = await place.secrets.status(manifest.env);
    } catch {
      // said below, by the full inspection
    }
    const installed = await place.store.installedRecord(id).catch(() => undefined);
    const part = installed?.projects[place.project]?.parts.tasks;
    try {
      const c = await place.store.inspect(place.project, id, entryOf(source));
      status.summary = c.summary;
      if (c.record) status.record = c.record;
      status.state =
        (c.bundled && c.changed.length === 0) || c.accepted || (c.record && c.changed.length === 0)
          ? "trusted"
          : !c.record
            ? "untrusted"
            : "changed";
      if (c.record && c.changed.length > 0) status.changed = c.changed;
      if (installed !== undefined && part?.on !== true) {
        // The plugin's record holds, but its task source is not turned on here: the person's trust turns it on.
        if (status.state === "trusted") status.state = "untrusted";
        status.problem = {
          code: "PLUGIN_UNTRUSTED",
          message: `off in this project: ${part?.reason ?? "not turned on here"}`,
        };
      }
      status.secrets = await place.secrets.status(c.manifest.env);
      if (c.manifest.api === 2) {
        status.permissions = permissionLines(c.manifest, c.record?.off ?? []);
        if (status.state === "trusted" && c.record !== undefined) {
          const update = await updateOf(place, id, c.manifest).catch(() => undefined);
          if (update !== undefined) status.update = update;
        }
      }
    } catch (e) {
      if (!(e instanceof KodelError)) throw e;
      status.problem = { code: e.code, message: e.message };
    }
    out.push(status);
  }
  return out;
}

export interface AddPlugin {
  /** A git url, with `ref` (a branch, a tag or a commit); or an absolute folder on this node. */
  git?: { url: string; ref: string; subdir?: string };
  folder?: string;
  /** The key prefix of the tracker's tasks; without it, the source's own, else one made from the plugin id. */
  prefix?: string;
  name?: string;
  options?: Record<string, unknown>;
  /** Which open tasks the source brings and in what order; the source's own is kept when absent. */
  select?: StoredSelection;
  create?: TaskSourcePolicy;
  transition?: TaskSourcePolicy;
  autostart?: SourceAutostart;
  /** Who adds it, for the record of the policies. */
  by?: PolicyActor;
  now?: Date;
}

/**
 * Add a tracker plugin as a task source of the project, or replace the source of that plugin (an
 * update to another commit, new options). Fetches a git source, reads the manifest, writes the source
 * entry into the person's settings. Never trusts: the answer is what a person reads before trusting.
 */
export async function addPluginSource(place: PluginPlace, input: AddPlugin): Promise<PluginStatus> {
  if ((input.git === undefined) === (input.folder === undefined)) {
    throw new KodelError("INVALID_ARGUMENTS", "give a git url and ref, or a folder on this node");
  }
  let from: PluginFrom;
  let id: string;
  if (input.git && isCatalogRef(input.git.ref)) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `${input.git.ref} is the mark of a plugin from the catalog, not a git ref: install it from Browse`,
    );
  }
  if (input.git) {
    // The id is the manifest's: fetch under a provisional name, read it, then move it to its own place.
    const commit = await fetchGitSource(place.store, INCOMING, input.git.url, input.git.ref);
    const sub = input.git.subdir ? { subdir: input.git.subdir } : {};
    const probe: PluginFrom = { kind: "git", url: input.git.url, commit, ...sub };
    id = (await inspectPlugin(place.store.sourceDir(INCOMING, probe))).manifest.id;
    const dest = place.store.gitDir(id, commit);
    if (!(await exists(dest))) {
      await mkdir(dirname(dest), { recursive: true });
      await rename(place.store.gitDir(INCOMING, commit), dest);
    } else {
      await rm(place.store.gitDir(INCOMING, commit), { recursive: true, force: true });
    }
    from = probe;
  } else {
    from = parseFrom(input.folder as string);
    id = (await inspectPlugin(place.store.sourceDir("", from))).manifest.id;
  }
  const kind = pluginKind(id);
  if (await recordMode(place, id)) {
    await addToRecord(place, input, { id, kind, from });
    const status = (await pluginStatuses(place)).find((s) => s.id === id);
    if (!status)
      throw new KodelError("PLUGIN_NOT_FOUND", `plugin "${id}" was added but cannot be read back`);
    return status;
  }
  // Read, checked and written under the settings' lock: a change made meanwhile is not written over.
  await updateProjectSettings(place.home, (settings) =>
    addedSource(place, input, { id, kind, from }, settings),
  );
  // The ref it follows for updates (part 4): what the person named, a branch or a tag.
  if (input.git) await place.store.writeRef(place.project, id, input.git.ref);
  const status = (await pluginStatuses(place)).find((s) => s.id === id);
  if (!status)
    throw new KodelError("PLUGIN_NOT_FOUND", `plugin "${id}" was added but cannot be read back`);
  return status;
}

/** The settings with the plugin's source added or replaced, its policies set at the node. */
async function addedSource(
  place: PluginPlace,
  input: AddPlugin,
  { id, kind, from }: { id: string; kind: string; from: PluginFrom },
  settings: ProjectSettings,
): Promise<ProjectSettings> {
  const others = settings.tasks.sources.filter((s) => s.kind !== kind);
  const previous = settings.tasks.sources.find((s) => s.kind === kind);
  const next: Record<string, unknown> = {
    kind,
    ...(input.name
      ? { name: input.name }
      : previous && previous.name !== id
        ? { name: previous.name }
        : {}),
    prefix:
      input.prefix ??
      previous?.prefix ??
      defaultPrefix(
        id,
        others.map((s) => s.prefix ?? (s.kind === "local" ? "TASK" : "")),
      ),
    options: input.options ?? previous?.options ?? {},
    from: formatFrom(from),
  };
  const select = input.select ?? previous?.select;
  if (select !== undefined) next.select = select;
  // Check the plugin before anything is written; options that do not fit yet are written all the same, so the
  // window can draw their form from the manifest, and the plugin cannot be trusted until they fit.
  try {
    await place.store.inspect(place.project, id, next as PluginEntry);
  } catch (e) {
    if (!(e instanceof KodelError && e.code === "CONFIG_INVALID" && e.details?.plugin === id))
      throw e;
  }
  // The policies are the node's, not the settings file's: the ones given, else the ones kept, else what the
  // settings held (an entry written before the policies moved), else nothing allowed.
  const by = input.by ?? "terminal";
  const now = input.now ?? new Date();
  await setSourcePolicies(
    place.base,
    place.project,
    kind,
    {
      create: previous?.create ?? "off",
      transition: previous?.transition ?? "off",
      autostart: defaultAutostart(kind),
    },
    by,
    now,
    { only_if_absent: true },
  );
  const given: PolicyChange = {
    ...(input.create === undefined ? {} : { create: input.create }),
    ...(input.transition === undefined ? {} : { transition: input.transition }),
    ...(input.autostart === undefined ? {} : { autostart: input.autostart }),
  };
  if (Object.keys(given).length > 0) {
    await setSourcePolicies(place.base, place.project, kind, given, by, now);
  }
  return {
    ...settings,
    tasks: { ...settings.tasks, sources: [...others, next as unknown as TaskSourceSettings] },
  };
}

/**
 * Add a plugin's task source to a project through its one record: the record gets the source (made when the node has
 * none; moved to another commit of the same source, untrusted then; refused for code from elsewhere, which would move
 * every project of the plugin), the project its `tasks` part on with its options; the line of the settings names the
 * plugin, never its code.
 */
async function addToRecord(
  place: PluginPlace,
  input: AddPlugin,
  { id, kind, from }: { id: string; kind: string; from: PluginFrom },
): Promise<void> {
  const installed = new InstalledPlugins(place.base);
  const text = formatFrom(from);
  const kept = await installed.read(id);
  // A plugin other projects still run from their own lines is moved into its record first (`kodel plugin migrate`,
  // the node's start): a record made here would leave their trusted source behind.
  if (kept === undefined) await refuseUnmoved(place.base, id);
  if (kept !== undefined && kept.source.from !== text) {
    if (pluginSourceKey(parseFrom(kept.source.from)) !== pluginSourceKey(from)) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `plugin "${id}" is installed on this node from ${kept.source.from}; turn it on here as it is, or remove it from the node first (Plugins)`,
        undefined,
        { plugin: id },
      );
    }
  }
  const manifest = (await inspectPlugin(place.store.sourceDir(id, from), id)).manifest;
  let parts: PluginPart[] = ["tasks"];
  const settings = await readProjectSettings(place.home);
  const previous = settings.tasks.sources.find((s) => s.kind === kind);
  const given = input.options ?? kept?.projects[place.project]?.options ?? previous?.options;
  const written = await installed.change(id, (r) => {
    const base: PluginRecord = r ?? {
      v: PLUGIN_RECORD_VERSION,
      plugin: id,
      source: { from: text },
      projects: {},
    };
    // Another commit of the source is other code: trusted again by the person before it runs.
    const moved = base.source.from !== text;
    const { trust: _t, ...untrusted } = base;
    const next: PluginRecord = moved
      ? { ...untrusted, source: { from: text } }
      : { ...base, source: { ...base.source } };
    const node = next.options ?? {};
    const own: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(given ?? {})) {
      if (JSON.stringify(node[k]) !== JSON.stringify(v)) own[k] = v;
    }
    const here: PluginRecordProject = next.projects[place.project] ?? { parts: {} };
    // Options of its own that send it to another host are the person's to see in the plugin's panel before it runs.
    const config = recordConfigHash(from, { ...node, ...own }, manifest);
    const elsewhere = config !== recordConfigHash(from, node, manifest);
    const state: PluginPartState = elsewhere
      ? {
          on: false,
          reason:
            "its settings here send it to another host than the node's: turn it on in its panel, where they are shown (Plugins)",
        }
      : { on: true };
    const hasCode = (manifest.code?.hosts.length ?? 0) > 0;
    parts = hasCode ? ["tasks", "code"] : ["tasks"];
    const { options: _o, config: _c, ...rest } = here;
    return {
      ...next,
      projects: {
        ...next.projects,
        [place.project]: {
          ...rest,
          parts: { ...here.parts, tasks: state, ...(hasCode ? { code: { ...state } } : {}) },
          ...(Object.keys(own).length === 0 ? {} : { options: own }),
          config,
        },
      },
    };
  });
  if (written !== undefined) await forgetOldTrust(place.base, written);
  const recorded = await recordedPlugins(place.base);
  await updateProjectSettings(place.home, async (current) => {
    const added = await addedSource(place, { ...input, options: {} }, { id, kind, from }, current);
    return toRecordVersion(added, recorded);
  });
  await installed.audit({
    at: (input.now ?? new Date()).toISOString(),
    plugin: id,
    action: "enable",
    by: input.by ?? "terminal",
    project: place.project,
    parts,
    from: text,
  });
}

/** The plugins that have a record on this node (readable or not: a newer kodel's is not written over). */
export async function recordedPlugins(base: string): Promise<Set<string>> {
  const scanned = await new InstalledPlugins(base).scan();
  return new Set([
    ...scanned.records.map((r) => r.plugin),
    ...scanned.unreadable.map((u) => u.plugin),
  ]);
}

/** Refused while a project of the node still names the plugin's code in its own line: it is not moved yet. */
async function refuseUnmoved(base: string, id: string): Promise<void> {
  for (const folder of await projectFolders(base)) {
    const settings = await settingsOf(base, folder);
    const line = settings?.tasks.sources.find((s) => s.kind === pluginKind(id));
    if (line?.from !== undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `plugin "${id}" is not moved into its record yet (${folder} runs it from its own settings): run kodel plugin migrate first`,
        undefined,
        { plugin: id, command: "kodel plugin migrate" },
      );
    }
  }
}

/**
 * The settings with every plugin line naming its plugin only: the version whose code and options are the records'.
 * With `recorded`, refused for a line that still names code of a plugin with no record: its source would be lost.
 */
export function toRecordVersion(
  settings: ProjectSettings,
  recorded?: ReadonlySet<string>,
): ProjectSettings {
  if (recorded !== undefined) {
    for (const s of settings.tasks.sources) {
      const id = s.kind.startsWith("plugin:") ? s.kind.slice("plugin:".length) : undefined;
      if (id !== undefined && s.from !== undefined && !recorded.has(id)) {
        throw new KodelError(
          "INVALID_ARGUMENTS",
          `plugin "${id}" of this project is not moved into its record yet: run kodel plugin migrate first`,
          undefined,
          { plugin: id, command: "kodel plugin migrate" },
        );
      }
    }
  }
  return {
    ...settings,
    version: Math.max(settings.version, PROJECT_SETTINGS_RECORD_VERSION),
    tasks: {
      ...settings.tasks,
      sources: settings.tasks.sources.map((s) => {
        if (!s.kind.startsWith("plugin:") || s.kind === LOCAL_SOURCE) return s;
        const { from: _f, options: _o, ...rest } = s;
        return { ...rest, options: {} } as TaskSourceSettings;
      }),
    },
  };
}

/** Why a part is off that the person turned off: never replaced by the bundled plugin (a code host). */
export const TURNED_OFF = "turned off by the person";

/**
 * The prefix of a plugin's keys when the person gave none: GH for the bundled GitHub plugin, else the letters and
 * digits of its id in capitals, cut to six, with a number added when another source of the project has it.
 */
export function defaultPrefix(id: string, taken: readonly string[]): string {
  const letters = id.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const stem =
    id === "github"
      ? "GH"
      : /^[A-Z]/.test(letters)
        ? letters.slice(0, 6)
        : `P${letters.slice(0, 5)}`;
  const used = new Set(taken);
  if (!used.has(stem)) return stem;
  for (let n = 2; ; n++) if (!used.has(`${stem}${n}`)) return `${stem}${n}`;
}

/** Set the options of a plugin source; refused when they do not fit the manifest's schema. */
export async function setPluginOptions(
  place: PluginPlace,
  id: string,
  options: Record<string, unknown>,
): Promise<PluginStatus> {
  const kind = pluginKind(id);
  const kept = await place.store.installedRecord(id);
  if (kept !== undefined) {
    // The plugin's one record keeps the options: the node's, and the project's values that differ from them.
    const source = await sourceOf(place, id);
    const node = kept.options ?? {};
    await place.store.inspect(
      place.project,
      id,
      entryOf({ ...source, options: { ...node, ...options } }),
    );
    const own: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(options)) {
      if (JSON.stringify(node[k]) !== JSON.stringify(v)) own[k] = v;
    }
    await new InstalledPlugins(place.base).change(id, (r) => {
      if (r === undefined) return undefined;
      const here = r.projects[place.project] ?? { parts: {} };
      const { options: _old, ...rest } = here;
      return {
        ...r,
        projects: {
          ...r.projects,
          [place.project]: { ...rest, ...(Object.keys(own).length === 0 ? {} : { options: own }) },
        },
      };
    });
    return statusOf(place, id);
  }
  await updateProjectSettings(place.home, async (settings) => {
    const source = settings.tasks.sources.find((s) => s.kind === kind);
    if (!source)
      throw new KodelError("PLUGIN_NOT_FOUND", `no source of this project is the plugin "${id}"`);
    const next = { ...source, options };
    await place.store.inspect(place.project, id, entryOf(next));
    return {
      ...settings,
      tasks: {
        ...settings.tasks,
        sources: settings.tasks.sources.map((s) => (s.kind === kind ? next : s)),
      },
    };
  });
  const status = (await pluginStatuses(place)).find((s) => s.id === id);
  if (!status) throw new KodelError("PLUGIN_NOT_FOUND", `plugin "${id}" cannot be read back`);
  return status;
}

/** Remove the plugin's source and its trust record; the project's secrets stay, they may serve others. */
/**
 * The line of a plugin's task source in a project whose code is its one record's (TASK-Y5R7): added when the project
 * has none, with a prefix of its own and its policies off; the settings move to the record version either way.
 */
export async function addSourceLine(
  place: PluginPlace,
  id: string,
  from: PluginFrom,
  input: { by: string; now: Date },
): Promise<void> {
  const kind = pluginKind(id);
  await updateProjectSettings(place.home, async (current) => {
    if (current.tasks.sources.some((s) => s.kind === kind)) return toRecordVersion(current);
    const added = await addedSource(
      place,
      { options: {}, by: input.by as PolicyActor, now: input.now },
      { id, kind, from },
      current,
    );
    return toRecordVersion(added);
  });
}

/** Take a plugin's task source out of a project's settings, with its policies; nothing when it has none. */
export async function removeSourceLine(
  place: PluginPlace,
  id: string,
  _by: string,
  _now: Date,
): Promise<void> {
  const kind = pluginKind(id);
  let had = false;
  await updateProjectSettings(place.home, (settings) => {
    const removed = settings.tasks.sources.find((s) => s.kind === kind);
    if (removed === undefined) return settings;
    had = true;
    const sources = settings.tasks.sources.filter((s) => s.kind !== kind);
    const defaultCreate =
      settings.tasks.default_create === removed.name ? "local" : settings.tasks.default_create;
    return { ...settings, tasks: { ...settings.tasks, sources, default_create: defaultCreate } };
  });
  if (had) await removeSourcePolicies(place.base, place.project, kind);
}

export async function removePluginSource(
  place: PluginPlace,
  id: string,
  by: PolicyActor = "terminal",
  now: Date = new Date(),
): Promise<void> {
  const kind = pluginKind(id);
  const viaRecord = (await place.store.installedRecord(id)) !== undefined;
  await updateProjectSettings(place.home, (settings) => {
    if (!settings.tasks.sources.some((s) => s.kind === kind)) {
      throw new KodelError("PLUGIN_NOT_FOUND", `no source of this project is the plugin "${id}"`);
    }
    const sources = settings.tasks.sources.filter((s) => s.kind !== kind);
    const removed = settings.tasks.sources.find((s) => s.kind === kind);
    const defaultCreate =
      removed && settings.tasks.default_create === removed.name
        ? "local"
        : settings.tasks.default_create;
    return { ...settings, tasks: { ...settings.tasks, sources, default_create: defaultCreate } };
  });
  if (viaRecord) {
    // The plugin stays installed on the node; its task source is off in this project. Its tools, steps and code
    // host are parts of their own: they stay as they are, each turned off by the person on its own.
    const installed = new InstalledPlugins(place.base);
    const written = await installed.change(id, (r) => {
      if (r === undefined) return undefined;
      const here = r.projects[place.project];
      if (here?.parts.tasks === undefined) return r;
      return {
        ...r,
        projects: {
          ...r.projects,
          [place.project]: {
            ...here,
            parts: { ...here.parts, tasks: { on: false, reason: TURNED_OFF } },
          },
        },
      };
    });
    await removeSourcePolicies(place.base, place.project, kind);
    if (written !== undefined) await forgetOldTrust(place.base, written);
    await installed.audit({
      at: now.toISOString(),
      plugin: id,
      action: "disable",
      by,
      project: place.project,
      parts: ["tasks"],
    });
    return;
  }
  const had = await place.store.removeTrust(place.project, id);
  await removeSourcePolicies(place.base, place.project, kind);
  if (had)
    await place.store.audit(place.project, {
      at: now.toISOString(),
      plugin: id,
      action: "remove",
      by,
    });
}

/** Trust the plugin as it is now (or exactly as it was shown: `shown`). */
export async function trustPluginSource(
  place: PluginPlace,
  id: string,
  via: TrustVia,
  now: Date,
  shown?: TrustHashes,
  /** Api 2: the permissions the person turns off as they trust it; those off before, when absent. */
  off?: readonly string[],
): Promise<TrustRecord> {
  const source = await sourceOf(place, id);
  const record = await place.store.trust(place.project, id, entryOf(source), via, now, shown, off);
  await place.store.removeOffer(place.project, id);
  await place.store.audit(place.project, {
    at: now.toISOString(),
    plugin: id,
    action: "trust",
    by: actorOf(via),
    version: record.version,
    from: record.from,
    tree: record.hashes.tree,
    ...(record.off === undefined ? {} : { off: record.off }),
  });
  // From here the trust no longer pins the settings' policies: the node keeps them, from the values they had.
  await setSourcePolicies(
    place.base,
    place.project,
    source.kind,
    {
      create: source.create,
      transition: source.transition,
      autostart: defaultAutostart(source.kind),
    },
    via.kind === "device" ? `device ${via.device}` : via.kind,
    now,
    { only_if_absent: true },
  );
  return record;
}

/** One task source of a project with its policies as they are now: the settings view and `kodel plugin policy`. */
export interface SourcePolicyView {
  name: string;
  kind: string;
  policies: EffectivePolicies;
  /** Which of its open tasks it brings and in what order (TASK-NXKZ); absent: all of them. */
  select?: StoredSelection;
}

/** The policies of every task source of the project, the local one included. */
export async function sourcePolicyViews(place: PluginPlace): Promise<SourcePolicyView[]> {
  const settings = await readProjectSettings(place.home);
  const kept = await readSourcePolicies(place.base, place.project);
  return settings.tasks.sources.map((source) => ({
    name: source.name,
    kind: source.kind,
    policies: effectivePolicies(kept.sources[source.kind], source, defaultAutostart(source.kind)),
    ...(source.select === undefined ? {} : { select: source.select }),
  }));
}

/**
 * A person's change of the selection of the task source named `name` (TASK-NXKZ): the key `select` of its entry, and
 * nothing else of the file; `undefined` takes it away. The settings check its shape and limits as they are written;
 * the caller checks it against the tracker's fields first.
 */
export async function setSourceSelection(
  place: PluginPlace,
  name: string,
  selection: StoredSelection | undefined,
): Promise<SourcePolicyView> {
  await updateProjectSettings(place.home, (settings) => {
    const source = settings.tasks.sources.find((s) => s.name === name);
    if (source === undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `no task source of this project is named "${name}"`,
      );
    }
    const empty =
      selection === undefined ||
      ((selection.where?.length ?? 0) === 0 && (selection.order?.length ?? 0) === 0);
    return {
      ...settings,
      tasks: {
        ...settings.tasks,
        sources: settings.tasks.sources.map((s) => {
          if (s.name !== name) return s;
          const { select: _old, ...rest } = s;
          return empty ? rest : { ...rest, select: selection };
        }),
      },
    };
  });
  const view = (await sourcePolicyViews(place)).find((s) => s.name === name);
  if (view === undefined) {
    throw new KodelError("INVALID_ARGUMENTS", `no task source of this project is named "${name}"`);
  }
  return view;
}

/**
 * A person's change of the policies of the task source named `name` (the local one included): kept by the node, so
 * it never turns a plugin off. An `autostart` condition by labels needs a tracker that keeps labels.
 */
export async function setTaskSourcePolicies(
  place: PluginPlace,
  name: string,
  change: { create?: unknown; transition?: unknown; autostart?: unknown },
  by: PolicyActor,
  now: Date,
): Promise<SourcePolicyView> {
  const settings = await readProjectSettings(place.home);
  const source = settings.tasks.sources.find((s) => s.name === name);
  if (source === undefined) {
    throw new KodelError("INVALID_ARGUMENTS", `no task source of this project is named "${name}"`);
  }
  const policy = (what: string, v: unknown): TaskSourcePolicy | undefined => {
    if (v === undefined) return undefined;
    if (v === "off" || v === "person" || v === "agent") return v;
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `${what} is off, person or agent, not "${String(v)}"`,
    );
  };
  const autostart =
    change.autostart === undefined ? undefined : parseSourceAutostart(change.autostart);
  if (typeof autostart === "object" && !(await keepsLabels(place, source))) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `the tracker of the source "${name}" keeps no labels, so its autostart cannot depend on them; choose off or all`,
    );
  }
  const create = policy("create", change.create);
  const transition = policy("transition", change.transition);
  await setSourcePolicies(
    place.base,
    place.project,
    source.kind,
    {
      ...(create === undefined ? {} : { create }),
      ...(transition === undefined ? {} : { transition }),
      ...(autostart === undefined ? {} : { autostart }),
    },
    by,
    now,
  );
  const view = (await sourcePolicyViews(place)).find((v) => v.name === name);
  if (view === undefined) throw new KodelError("INVALID_ARGUMENTS", `the source "${name}" is gone`);
  return view;
}

async function keepsLabels(place: PluginPlace, source: TaskSourceSettings): Promise<boolean> {
  if (source.kind === LOCAL_SOURCE) return true;
  if (!source.kind.startsWith("plugin:")) return false;
  const id = source.kind.slice("plugin:".length);
  const code =
    source.from ?? (await place.store.installedRecord(id).catch(() => undefined))?.source.from;
  if (code === undefined) return false;
  try {
    const from = parseFrom(code);
    const manifest = (await inspectPlugin(place.store.sourceDir(id, from), id)).manifest;
    return manifest.tasks?.capabilities.labels === true;
  } catch {
    return false;
  }
}

export async function untrustPluginSource(
  place: PluginPlace,
  id: string,
  by: PolicyActor = "terminal",
  now: Date = new Date(),
): Promise<boolean> {
  const had = await place.store.removeTrust(place.project, id);
  if (had)
    await place.store.audit(place.project, {
      at: now.toISOString(),
      plugin: id,
      action: "untrust",
      by,
    });
  return had;
}

/** Who decided, as the audit names them. */
export const actorOf = (via: TrustVia): PolicyActor =>
  via.kind === "device" ? `device ${via.device}` : via.kind;

/**
 * A person's choice of which permissions of a trusted plugin of api 2 are off (`off` names every key that is off now;
 * the others are granted). Takes effect at once: the processes started under the old trust stop (`stillTrusted`).
 */
export async function setPluginPermissions(
  place: PluginPlace,
  id: string,
  off: readonly string[],
  via: TrustVia,
  now: Date,
): Promise<PluginStatus> {
  const source = await sourceOf(place, id);
  const record = await place.store.setOff(place.project, id, entryOf(source), off, via, now);
  await place.store.audit(place.project, {
    at: now.toISOString(),
    plugin: id,
    action: "grant",
    by: actorOf(via),
    version: record.version,
    tree: record.hashes.tree,
    off: record.off ?? [],
  });
  return statusOf(place, id);
}

async function statusOf(place: PluginPlace, id: string): Promise<PluginStatus> {
  const status = (await pluginStatuses(place)).find((s) => s.id === id);
  if (!status) throw new KodelError("PLUGIN_NOT_FOUND", `plugin "${id}" cannot be read back`);
  return status;
}

/** The update the node found for a trusted plugin, as the person reads it; none when it found none. */
async function updateOf(
  place: PluginPlace,
  id: string,
  current: PluginManifest,
): Promise<PluginUpdate | undefined> {
  const offer = await place.store.readOffer(place.project, id);
  if (offer === undefined) return undefined;
  if (offer.retagged) {
    return { version: offer.version, commit: offer.commit, changes: [], grown: [], retagged: true };
  }
  const dir = place.store.sourceDir(id, parseFrom(offer.from));
  const next = (await inspectPlugin(dir, id)).manifest;
  const update: PluginUpdate = {
    version: next.version,
    commit: offer.commit,
    changes: next.api === 2 ? manifestChanges(current, next) : [],
    grown: next.api === 2 ? grownLines(current, next) : [],
  };
  if (current.version === next.version) {
    update.changes.unshift("The code changed without a new version");
  }
  try {
    const text = await readFile(join(dir, "CHANGELOG.md"), "utf8");
    // The plugin's own text: no escape of a terminal, no bidi sign, before anyone shows it.
    const plain = plainText(text);
    update.changelog =
      plain.length > CHANGELOG_LIMIT ? `${plain.slice(0, CHANGELOG_LIMIT)}\n…` : plain;
  } catch {
    // no changelog
  }
  return update;
}

/**
 * Look for a newer version of a trusted git plugin of api 2 (`kodel plugin update`, Update in the window): a plugin
 * that follows tags (a semver tag names the commit in use) is offered the newest tag above its version; one that
 * follows a branch, the branch's newest commit (`ref`, else the remote's default branch). The new code is fetched and
 * kept as an offer; nothing of it runs until the person updates to it. A tag of the version in use that names another
 * commit now is a warning, never an update.
 */
export async function checkPluginUpdate(
  place: PluginPlace,
  id: string,
  ref?: string,
  now: Date = new Date(),
  /** This node's kodel: a version of the catalog that needs a newer one is not offered. */
  kodel?: string,
): Promise<PluginStatus> {
  const source = await sourceOf(place, id);
  const from = parseFrom(source.from ?? "");
  if (from.kind !== "git") {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `plugin "${id}" does not come from git; a change of its folder is trusted again as it is`,
    );
  }
  const c = await place.store.inspect(place.project, id, entryOf(source), { api: "any" });
  if (c.record === undefined || c.changed.length > 0) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      `plugin "${id}" is not trusted as it is: trust it first, then look for updates`,
      undefined,
      { plugin: id },
    );
  }
  // A plugin of the catalog follows the catalog's versions, never a git ref (decision 3 of the catalog's plan).
  const kept = await place.store.readRef(place.project, id);
  if (isCatalogRef(kept)) {
    if (ref !== undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `plugin "${id}" comes from the plugin catalog: it follows the catalog's versions, not a git ref`,
        undefined,
        { plugin: id },
      );
    }
    return checkCatalogUpdate(place, id, from, c.manifest.version, now, kodel);
  }
  if (ref !== undefined && isCatalogRef(ref)) {
    throw new KodelError("INVALID_ARGUMENTS", `${ref} is not a git ref`, undefined, { plugin: id });
  }
  // The ref it follows: the one named now, else the one it was added or updated with, else the default branch.
  const tracked = ref ?? kept ?? "HEAD";
  let target: string | undefined = tracked;
  let retagged: string | undefined;
  if (parseSemver(tracked) !== undefined) {
    // A tag: its newer semver tags. The same tag naming another commit now is a warning.
    const tags = await remoteTags(from.url);
    target = newestTag(
      tracked.replace(/^v/, ""),
      tags.map((t) => t.name),
    );
    if (target === undefined) {
      const own = tags.find((t) => t.name === tracked);
      if (own !== undefined && own.commit !== from.commit) retagged = own.commit;
    }
  }
  const current = c.manifest.version;
  if (retagged !== undefined) {
    await place.store.writeOffer(place.project, {
      v: 1,
      plugin: id,
      from: formatFrom({ ...from, commit: retagged }),
      version: current,
      commit: retagged,
      ref: tracked,
      found_at: now.toISOString(),
      retagged: true,
    });
    return statusOf(place, id);
  }
  if (target === undefined) {
    await place.store.removeOffer(place.project, id);
    return statusOf(place, id);
  }
  const head = await remoteCommit(from.url, target).catch(() => undefined);
  if (head === from.commit) {
    await place.store.removeOffer(place.project, id);
    return statusOf(place, id);
  }
  const commit = await fetchGitSource(place.store, id, from.url, target);
  if (commit === from.commit) {
    await place.store.removeOffer(place.project, id);
    return statusOf(place, id);
  }
  const next: PluginFrom = { ...from, commit };
  const manifest = (await inspectPlugin(place.store.sourceDir(id, next), id)).manifest;
  if (manifest.id !== id) {
    throw new KodelError(
      "PLUGIN_INVALID",
      `the new version of "${id}" is another plugin ("${manifest.id}")`,
      undefined,
      { plugin: id },
    );
  }
  await place.store.writeOffer(place.project, {
    v: 1,
    plugin: id,
    from: formatFrom(next),
    version: manifest.version,
    commit,
    ref: target,
    found_at: now.toISOString(),
  });
  return statusOf(place, id);
}

/**
 * Refused for a plugin of the catalog: its code is moved only to a version the catalog lists (`checkPluginUpdate`),
 * never fetched again at a branch or `HEAD`. Untrusted, it keeps its code at the catalog's commit; trusting it again is
 * the person's step in Plugins.
 */
export async function refuseCatalogRefetch(place: PluginPlace, id: string): Promise<void> {
  if (isCatalogRef(await place.store.readRef(place.project, id).catch(() => undefined))) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `plugin "${id}" comes from the plugin catalog: trust it again in Plugins; its updates come from the catalog`,
      undefined,
      { plugin: id },
    );
  }
}

/**
 * The update of a plugin from the catalog: the newest version of the node's copy this kodel runs, fetched at the
 * catalog's commit and kept as an offer only when its tree is the one the catalog lists. A source that is not the
 * catalog entry's is not a plugin of the catalog: nothing is offered.
 */
async function checkCatalogUpdate(
  place: PluginPlace,
  id: string,
  from: Extract<PluginFrom, { kind: "git" }>,
  current: string,
  now: Date,
  kodel: string | undefined,
): Promise<PluginStatus> {
  const copy = await new CatalogStore({ base: place.store.base }).read();
  if (copy.index === undefined) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      "No copy of the plugin catalog on this node",
      undefined,
      {
        plugin: id,
      },
    );
  }
  const entry = copy.index.plugins.find((p) => p.id === id);
  if (entry === undefined || !catalogSourceMatches(from, entry)) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `plugin "${id}" is not the one the plugin catalog lists: it has no update from the catalog`,
      undefined,
      { plugin: id },
    );
  }
  const target = newestCatalogVersion(entry, {
    ...(kodel === undefined ? {} : { kodel }),
    current,
  });
  // Never back: a version the catalog no longer lists above the one in use is no update.
  if (
    target === undefined ||
    target.commit === from.commit ||
    (compareSemver(target.version, current) ?? 0) <= 0
  ) {
    await place.store.removeOffer(place.project, id);
    return statusOf(place, id);
  }
  const commit = await fetchGitSource(place.store, id, from.url, target.commit);
  const next: PluginFrom = { ...from, commit };
  const inspected = await inspectPlugin(place.store.sourceDir(id, next), id);
  if (commit !== target.commit || inspected.tree.hash !== target.tree) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      `The code of ${id} ${target.version} is not what the catalog lists`,
      undefined,
      { plugin: id },
    );
  }
  await place.store.writeOffer(place.project, {
    v: 1,
    plugin: id,
    from: formatFrom(next),
    version: inspected.manifest.version,
    commit,
    ref: CATALOG_REF,
    found_at: now.toISOString(),
  });
  return statusOf(place, id);
}

/** The person's update to the version the node offers, with the added permissions they allow. */
export interface PluginUpdateChoice {
  /** The version and commit the person was shown: the update is refused when the offer is another one now. */
  version: string;
  commit?: string;
  /** The keys of the added permissions the person ticked; every other added one stays off. */
  allow: readonly string[];
}

/**
 * Update a trusted plugin to the version the node offers: the person's trust in it (decision 16). The source moves to
 * the new commit and is trusted at once, with the person's cuts carried over and each added permission they did not
 * tick left off. Refused when the offer is not what the person was shown, or names an added permission it lacks.
 */
export async function applyPluginUpdate(
  place: PluginPlace,
  id: string,
  choice: PluginUpdateChoice,
  via: TrustVia,
  now: Date,
): Promise<PluginStatus> {
  const offer = await place.store.readOffer(place.project, id);
  if (offer === undefined || offer.retagged) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `there is no update of plugin "${id}" to take: look for one first (kodel plugin update ${id})`,
      undefined,
      { plugin: id },
    );
  }
  if (
    offer.version !== choice.version ||
    (choice.commit !== undefined && choice.commit !== offer.commit)
  ) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      `the update of plugin "${id}" is not the one shown (now ${offer.version} at ${offer.commit.slice(0, 7)}); look at it again`,
      undefined,
      { plugin: id },
    );
  }
  const source = await sourceOf(place, id);
  const kind = pluginKind(id);
  // With one record the trust of the new version moves its source too: no line of the settings names code.
  const viaRecord = (await place.store.installedRecord(id)) !== undefined;
  const moveTo = async (from: string) => {
    if (viaRecord) return;
    await updateProjectSettings(place.home, (settings) => ({
      ...settings,
      tasks: {
        ...settings.tasks,
        sources: settings.tasks.sources.map((s) =>
          s.kind === kind ? ({ ...s, from } as TaskSourceSettings) : s,
        ),
      },
    }));
  };
  // An update the person made whose source did not move yet (the node stopped in between): the record is their
  // decision already; only the source follows it.
  const kept = viaRecord ? undefined : await place.store.readTrust(place.project, id);
  if (kept !== undefined && kept.from === offer.from && source.from !== offer.from) {
    await moveTo(offer.from);
    await place.store.writeRef(place.project, id, offer.ref);
    await place.store.removeOffer(place.project, id);
    return statusOf(place, id);
  }
  const c = await place.store.inspect(place.project, id, entryOf(source), { api: "any" });
  if (c.record === undefined || c.changed.length > 0) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      `plugin "${id}" is not trusted as it is: trust it first`,
      undefined,
      { plugin: id },
    );
  }
  const nextFrom = parseFrom(offer.from);
  const next = (await inspectPlugin(place.store.sourceDir(id, nextFrom), id)).manifest;
  if (next.version !== offer.version) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      `the code of the update of "${id}" changed; look again`,
    );
  }
  if (c.manifest.api !== 2 || next.api !== 2) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `plugin "${id}" is of plugin api 1: move it to the new commit and trust it again`,
      undefined,
      { plugin: id },
    );
  }
  const grown = grownLines(c.manifest, next).map((l) => l.key);
  const stray = choice.allow.filter((k) => !grown.includes(k));
  if (stray.length > 0) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `the update of "${id}" adds no permission ${stray.map((k) => `"${k}"`).join(", ")}`,
      undefined,
      { plugin: id },
    );
  }
  const withheld = grown.filter((k) => !choice.allow.includes(k));
  const grantable = new Set(
    permissionLines(next)
      .filter((l) => l.kind !== "tools" && l.kind !== "step")
      .map((l) => l.key),
  );
  const off = [
    ...(c.record.off ?? []).filter((k) => grantable.has(k)),
    ...withheld.filter((k) => grantable.has(k)),
  ];
  if (withheld.includes("tools:dynamic")) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `the new version of "${id}" gives tools that are not fixed: it cannot run without that; allow it or stay on ${c.manifest.version}`,
      undefined,
      { plugin: id },
    );
  }
  const moved = { ...source, from: formatFrom(nextFrom) };
  // The record of the new version is written first, then the source moves: a reader in between sees the old source
  // no longer trusted (it fails closed), never new code running untrusted; a node stopped in between finishes the
  // update when the person takes it again (above).
  const record = await place.store.trust(
    place.project,
    id,
    entryOf(moved),
    via,
    now,
    undefined,
    off,
    { exact: true },
  );
  await moveTo(moved.from);
  await place.store.writeRef(place.project, id, offer.ref);
  await place.store.removeOffer(place.project, id);
  await place.store.audit(place.project, {
    at: now.toISOString(),
    plugin: id,
    action: "update",
    by: actorOf(via),
    version: record.version,
    from: record.from,
    tree: record.hashes.tree,
    ...(record.off === undefined ? {} : { off: record.off }),
    allowed: [...choice.allow].sort(),
    withheld,
  });
  return statusOf(place, id);
}

/**
 * The variables of the trusted plugins of these projects and where each is passed on: what the node withholds from
 * every agent it starts (`setWithheldVariables`). A name the project gives its agents (a secret marked `agents`,
 * TASK-PSBC) is passed under the project's root.
 */
export async function withheldRulesOf(
  places: PluginPlace[],
): Promise<{ name: string; passUnder: string[] }[]> {
  const rules: { name: string; passUnder: string[] }[] = [];
  for (const place of places) {
    let statuses: PluginStatus[];
    try {
      statuses = await pluginStatuses(place);
    } catch {
      continue;
    }
    const passed = await place.secrets.forAgents().catch(() => ({}) as Record<string, string>);
    for (const s of statuses) {
      for (const name of s.summary?.reads ?? []) {
        rules.push({ name, passUnder: name in passed ? [place.root] : [] });
      }
    }
  }
  return rules;
}

/**
 * What the agents of these projects get (TASK-PSBC): each project's secrets marked `agents`, under its root only
 * (`setSuppliedVariables`).
 */
export async function suppliedValuesOf(
  places: PluginPlace[],
): Promise<{ name: string; root: string; value: string }[]> {
  const out: { name: string; root: string; value: string }[] = [];
  for (const place of places) {
    const passed = await place.secrets.forAgents().catch(() => ({}) as Record<string, string>);
    for (const [name, value] of Object.entries(passed)) out.push({ name, root: place.root, value });
  }
  return out;
}

/** Every secret value these projects keep: what the node redacts, as literals, from all it writes. */
export async function secretValuesOf(places: PluginPlace[]): Promise<string[]> {
  const out: string[] = [];
  for (const place of places) out.push(...(await place.secrets.values().catch(() => [])));
  return out;
}

/** The source of a `from`, or undefined when it cannot be read. */
export function parseFromSafe(value: string): PluginFrom | undefined {
  try {
    return parseFrom(value);
  } catch {
    return undefined;
  }
}
