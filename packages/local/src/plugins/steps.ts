/**
 * The plugins whose kinds of steps and checks a project's pipelines may use (part 7 of the plugin api), and the
 * calls of their hooks and checks. A plugin comes in the way its tools do: a connector of the node's catalog of
 * transport `plugin`, approved by the person and granted to the project. Its manifest is read once, as data, when the
 * project's host is made (the kinds of the registry); its code runs from the approved copy, and every start checks
 * again that the copy is what the person approved.
 *
 * A call made on a run's step holds the run's binding (part 6) while it goes, so `ctx.run` reaches that run's working
 * copy and nothing else, and passes the run in the call's `ctx`.
 */
import { lstat, readFile, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import {
  type CatalogEntry,
  connectorConfigText,
  KodelError,
  type ProcessSandbox,
  type SkillEntry,
  type SkillFile,
} from "@kodel-ai/pipeline-core";
import {
  type CallCtxWire,
  type CallEffects,
  checkApi,
  grantedManifest,
  isInsidePath,
  manifestSurfaces,
  optionDefaultsOf,
  PLACE_KINDS,
  PLUGIN_VERSION_REF,
  type PluginManifest,
  type PluginRecord,
  parseFrom,
  pluginSourceKey,
  processEntry,
  type RunWire,
  validateOptions,
} from "@kodel-ai/pipeline-core/plugins";
import { connectorPlace } from "../connectors/admin";
import {
  inspectToolsPlugin,
  keepVerifiedCopy,
  pluginConfigHash,
  pluginFolderOf,
} from "../connectors/plugin";
import { readProjectSettings } from "../project-settings";
import { realPath } from "../real-path";
import { commandSandbox } from "../sandbox";
import { type PluginSkills, readSkillDir, skillEntryOf } from "../skills";
import { runtimeAuthFor } from "./auth-service";
import { defaultPluginHost } from "./host-script";
import { InstalledPlugins } from "./installed-store";
import { hasKinds } from "./node-migration";
import { fingerprintOf, PluginProcessPool } from "./pool";
import { type PluginNotice, PluginProcess, permissionsOf } from "./process";
import { recordCode, recordProjectKey, recordSourceKey, recordStamp } from "./record-code";
import type { RunBinding } from "./run-access";
import { runInfoOf } from "./run-access";
import { RunBindings, runHostMethods, runWireOf } from "./run-host";
import { sidecarInstallProblem } from "./sidecar-install";
import { PluginStore } from "./store";
import { callViewTool, ReadOnlyViolations, type ViewCallAnswer, ViewsLimiter } from "./views-lane";

/** A page of a plugin (`html` of a place) is one file of at most this size. */
export const PAGE_MAX_BYTES = 512 * 1024;

/** The limits of the views lane of this process: one for every project it serves. */
const viewsLimiterOfNode = new ViewsLimiter();

/** A call of a plugin's process for a step or a check. */
export interface PluginStepCall {
  timeoutMs: number;
  signal: AbortSignal;
  /** The run the call is made on: held while the call goes, so `ctx.run` reaches it. */
  run?: RunBinding;
  /** The names the agent sees the plugin's tools by (`ctx.tool`). */
  tools?: Record<string, string>;
  /** Filled with what the call did outside. */
  effects?: CallEffects;
  /**
   * `views`: the call goes to the plugin's views process (a page's `callTool`, `refresh`), bound read only, apart from
   * the process of its checks and steps. `steps` when absent.
   */
  role?: "steps" | "views";
  /** What else the call's `ctx` carries (`caller`, the facts, the run as a view sees it). */
  ctx?: Partial<CallCtxWire>;
  /** Told what the call sets while it goes (`ctx.facts.set`, `ctx.step.status`). */
  onNotice?: (notice: PluginNotice) => void;
}

/** The plugins with kinds of steps and checks a project's host knows, and the calls of their code. */
export interface PluginSteps {
  /** The manifests of the plugins given to the project, as read when the host was made. */
  readonly manifests: readonly PluginManifest[];
  /**
   * The manifests whose kinds the host's registry knows: those given, and those of the node's catalog that are not
   * given now (not granted to the project, not approved, or changed since the approval). A run kept with a step of
   * such a plugin stays readable; the step waits for the person (`withheld` says why) and its calls refuse.
   */
  readonly kinds?: readonly PluginManifest[];
  /** The manifest of a plugin given to the project; undefined for one that is not (`withheld`). */
  manifest(plugin: string): PluginManifest | undefined;
  /** The skills of the plugins given to the project (`docs/skills.md`). */
  skillEntries?(): Promise<PluginSkills>;
  /** Why a plugin the node knows is not given to the project now; undefined for one that is, or that it does not know. */
  withheld?(plugin: string): string | undefined;
  /** What such a plugin needs from the person, for the window to lead there. */
  withheldNeed?(plugin: string): PluginNeed | undefined;
  /** Reads again the plugins that were not given: one given since (the person granted it again) is given from now on. */
  refresh?(): Promise<void>;
  /** One call (`checks.run`, `steps.prompt|checks|onFail`) of the plugin's process. */
  call(
    plugin: string,
    method: string,
    params: Record<string, unknown>,
    o: PluginStepCall,
  ): Promise<unknown>;
  /** The sandbox the run's working copy is worked in, for the binding of a call (`RunBinding.sandbox`). */
  runSandbox(cwd: string): ProcessSandbox;
  /** The node's sign-in of a name, for a push of the plugin. */
  credential?(name: string): Promise<string | undefined>;
  /** The options the person set for a plugin, secrets included: the caller keeps the secrets to itself. */
  optionsOf?(plugin: string): Readonly<Record<string, unknown>> | undefined;
  /** A page of a plugin's places (`html`), read from its verified copy; undefined when it names none. */
  page?(plugin: string, html: string): Promise<string | undefined>;
  /**
   * The plugin's `host.refresh` for a step whose page is open (TASK-RDET part 7): in the views process, read only;
   * its facts (only well-formed ones of this plugin) or `null`, and the pace it asks for.
   */
  refreshView?(
    plugin: string,
    o: { run: RunWire; facts: Record<string, unknown>; signal?: AbortSignal },
  ): Promise<{ facts: Record<string, unknown> | null; every_s?: number } | undefined>;
  /** A page's `callTool`: the views lane (TASK-RDET part 2). */
  callView?(
    plugin: string,
    tool: string,
    args: Record<string, unknown>,
    o: { frame?: string; signal?: AbortSignal; run?: RunWire },
  ): Promise<ViewCallAnswer>;
}

interface Approved {
  id: string;
  entry: CatalogEntry;
  manifest: PluginManifest;
  root: string;
  options: Record<string, unknown>;
  /** The configuration the person approved (`pluginConfigHash`): a change of the approval stops the plugin here. */
  approved: string;
  /** The source of its code, by which its secrets and sign-ins are kept. */
  source: string;
  /** The key of the project in its secrets: the folder for a connector, the record's key for a record's. */
  authProject?: string;
  /** Given by a plugin's one record (TASK-Y5R7): what of the record the steps were read under. */
  record?: { stamp: string };
}

/** The surfaces of a manifest with its kinds of checks and steps, which a process of this module serves. */
const kindSurfaces = (m: PluginManifest): string[] => [
  ...manifestSurfaces(m),
  ...((m.checks?.length ?? 0) > 0 ? ["checks"] : []),
  ...((m.steps?.length ?? 0) > 0 ? ["steps"] : []),
];

/** Whether two manifests declare the same kinds of steps and checks, as the registry was built with the first. */
const sameKinds = (a: PluginManifest, b: PluginManifest): boolean =>
  JSON.stringify([a.steps ?? [], a.checks ?? []]) ===
  JSON.stringify([b.steps ?? [], b.checks ?? []]);

/** What a plugin that is not given needs: its part turned on, its trust, or its connector's grant or approval. */
export type PluginNeed = "plugin_off" | "plugin_untrusted" | "not_granted" | "untrusted";

/** A plugin of the node's catalog with kinds that is not given to the project now, and why. */
interface Withheld {
  id: string;
  manifest: PluginManifest;
  reason: string;
  need: PluginNeed;
}

type Place = Awaited<ReturnType<typeof connectorPlace>>;

/**
 * One connector of the catalog, as the project has it now: given (approved as it is, granted to the project), withheld
 * (its kinds are known but it is not given: the reason), or nothing (not a plugin with kinds of steps or checks).
 */
async function resolvePlugin(
  place: Place,
  id: string,
  entry: CatalogEntry,
  grants: Record<string, unknown>,
  onProblem?: (message: string) => void,
): Promise<{ given: Approved } | { withheld: Withheld } | undefined> {
  if (entry.transport.kind !== "plugin") return undefined;
  try {
    const inspected = await inspectToolsPlugin(id, entry.transport, place.base);
    if (!givesToRuns(inspected.manifest)) return undefined;
    if (inspected.manifest.id !== id) {
      onProblem?.(
        `plugin connector "${id}" serves the plugin "${inspected.manifest.id}": its kinds of steps and checks are used only under the plugin's own id`,
      );
      return undefined;
    }
    const withheld = (reason: string, need: PluginNeed = "untrusted") => ({
      withheld: { id, manifest: inspected.manifest, reason, need },
    });
    if (grants[id] === undefined) {
      return withheld(
        `the connector "${id}" is not granted to this project (the person grants it: kodel connector grant ${id})`,
        "not_granted",
      );
    }
    const approval = await place.store.readApproval(id);
    if (approval === undefined) {
      return withheld(
        `the connector "${id}" is not approved (the person approves it: kodel connector approve ${id})`,
      );
    }
    if (pluginConfigHash(entry, inspected) !== approval.config) {
      return withheld(
        `the connector "${id}" changed since the person approved it (kodel connector approve ${id})`,
      );
    }
    checkApi(inspected.manifest);
    const options = validateOptions(inspected.manifest.options, entry.transport.options);
    if (!options.ok) return withheld(`the options of the connector "${id}" are not valid`);
    const root = await keepVerifiedCopy(place.base, inspected);
    const t = entry.transport;
    const from =
      PLUGIN_VERSION_REF.exec(t.from) === null
        ? { kind: "folder" as const, path: pluginFolderOf(t) }
        : parseFrom(t.from);
    return {
      given: {
        id,
        entry,
        manifest: inspected.manifest,
        root,
        options: options.options,
        approved: approval.config,
        source: pluginSourceKey(from),
      },
    };
  } catch (error) {
    onProblem?.(`plugin "${id}": ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/**
 * A plugin with one record, as the project has it now (TASK-Y5R7): given when its `steps` part is on here and its code
 * is what the record trusts, withheld (its kinds known) otherwise, nothing when it adds no kinds.
 */
async function resolveRecord(
  place: Place,
  record: PluginRecord,
  onProblem?: (message: string) => void,
): Promise<{ given: Approved } | { withheld: Withheld } | undefined> {
  const at = { project: place.project, part: "steps" as const };
  const code = await recordCode(place.base, record, at);
  const manifest = code.inspected?.manifest;
  if (manifest === undefined || !givesToRuns(manifest)) {
    if (!code.ok || manifest === undefined) {
      if (record.projects[place.project]?.parts.steps !== undefined) {
        onProblem?.(`plugin "${record.plugin}": ${code.ok ? "it cannot be read" : code.reason}`);
      }
    }
    return undefined;
  }
  const id = record.plugin;
  if (!code.ok) {
    const on = record.projects[place.project]?.parts.steps?.on === true;
    const need = on ? "plugin_untrusted" : "plugin_off";
    return { withheld: { id, manifest, reason: code.reason, need } };
  }
  try {
    const root = await keepVerifiedCopy(place.base, code.inspected);
    const t = {
      kind: "plugin" as const,
      from: record.source.from.startsWith("builtin:") ? record.source.from : root,
      options: code.options,
    };
    return {
      given: {
        id,
        entry: { transport: t },
        manifest: grantedManifest(manifest, code.off),
        root,
        options: code.options,
        approved: code.stamp,
        source: recordSourceKey(record),
        authProject: await recordProjectKey(place.base, place.project),
        record: { stamp: code.stamp },
      },
    };
  } catch (error) {
    onProblem?.(`plugin "${id}": ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/**
 * The plugins with a screen in the project at `root` (`docs/plugins.md`, "The screen"): a record whose tools the
 * project has on, whose code is what the record trusts, with the permission `screen` left on and a `live_screen` among
 * its sections of a run. The window opens their screens beside a run's agent; nothing here starts a process.
 */
export async function loadScreenPlugins(input: {
  root: string;
  env?: Record<string, string | undefined>;
}): Promise<PluginManifest[]> {
  let place: Place;
  try {
    place = await connectorPlace(input.root, input.env ?? process.env);
  } catch {
    return [];
  }
  const out: PluginManifest[] = [];
  for (const record of await recordsOf(place.base)) {
    if (record.projects[place.project]?.parts.tools === undefined) continue;
    const code = await recordCode(place.base, record, { project: place.project, part: "tools" });
    if (!code.ok) continue;
    const manifest = code.inspected?.manifest;
    if (manifest === undefined) continue;
    const granted = grantedManifest(manifest, code.off);
    if (granted.permissions?.screen !== true) continue;
    if (!(granted.run_sections ?? []).some((v) => v.builtin === "live_screen")) continue;
    out.push(granted);
  }
  return out;
}

/**
 * The plugins of `loadScreenPlugins`, each with why its sidecar cannot run here for lack of its install (`missing`),
 * so the window offers the install before a Start that would fail.
 */
export async function loadScreenPluginInstalls(input: {
  root: string;
  env?: Record<string, string | undefined>;
}): Promise<{ id: string; missing?: string }[]> {
  let place: Place;
  try {
    place = await connectorPlace(input.root, input.env ?? process.env);
  } catch {
    return [];
  }
  const out: { id: string; missing?: string }[] = [];
  for (const record of await recordsOf(place.base)) {
    if (record.projects[place.project]?.parts.tools === undefined) continue;
    const code = await recordCode(place.base, record, { project: place.project, part: "tools" });
    if (!code.ok) continue;
    const decl = code.inspected?.manifest.sidecar;
    // a sidecar turned off, or one of the docker sandbox (an image, not this install), says nothing here
    if (decl === undefined || code.off.includes("sidecar")) continue;
    let mode: string;
    try {
      mode = commandSandbox({ stateBase: place.base, env: input.env ?? process.env })().mode;
    } catch {
      continue;
    }
    if (mode === "docker") continue;
    const missing = await sidecarInstallProblem({
      base: place.base,
      plugin: record.plugin,
      code: code.inspected.tree.hash,
      decl,
    });
    out.push({ id: record.plugin, ...(missing === undefined ? {} : { missing }) });
  }
  return out;
}

/** The records of the node; none when they cannot be read (said where the plugins are listed). */
const recordsOf = async (base: string): Promise<PluginRecord[]> =>
  new InstalledPlugins(base).list().catch(() => []);

/**
 * The plugins of the project at `root` that add kinds of steps or checks: approved connectors of the catalog, of
 * transport `plugin`, granted to the project, whose id is the manifest's (a kind is named by the manifest's id). Those
 * of the catalog that are not given now are kept apart (`withheld`): their kinds are known, so a run kept with one of
 * their steps is read, never taken for a newer kodel's. One that cannot be read is left out and said through
 * `onProblem`; nothing here fails the host.
 */
export async function loadPluginSteps(input: {
  root: string;
  env?: Record<string, string | undefined>;
  onProblem?: (message: string) => void;
  pool?: PluginProcessPool;
}): Promise<PluginSteps | undefined> {
  const env = input.env ?? process.env;
  let place: Place;
  try {
    place = await connectorPlace(input.root, env);
  } catch {
    return undefined;
  }
  const grants = (await readProjectSettings(place.home).catch(() => undefined))?.connectors ?? {};
  const catalog = await place.store.readCatalog().catch(() => undefined);
  if (catalog === undefined) return undefined;
  const found: Approved[] = [];
  const withheld: Withheld[] = [];
  // A plugin with one record gives its kinds from it; the catalog's connector of its name is no longer its own.
  const records = await recordsOf(place.base);
  const taken = new Set(records.flatMap((r) => [r.plugin, r.connector?.name ?? r.plugin]));
  for (const record of records) {
    const r = await resolveRecord(place, record, input.onProblem);
    if (r === undefined) continue;
    if ("given" in r) found.push(r.given);
    else withheld.push(r.withheld);
  }
  for (const [id, entry] of Object.entries(catalog.connectors)) {
    if (taken.has(id)) continue;
    const r = await resolvePlugin(place, id, entry, grants, input.onProblem);
    if (r === undefined) continue;
    if ("given" in r) found.push(r.given);
    else withheld.push(r.withheld);
  }
  if (found.length === 0 && withheld.length === 0) return undefined;
  return new LocalPluginSteps({
    place,
    env,
    plugins: found,
    withheld,
    pool: input.pool ?? stepsPool,
  });
}

/** The processes that serve steps and checks, apart from those that serve tools (each pool keeps one per plugin). */
export const stepsPool = new PluginProcessPool();

/** Whether a plugin gives a run anything of its own: kinds of steps or checks, or skills (`docs/skills.md`). */
const givesToRuns = (m: PluginManifest): boolean => hasKinds(m) || (m.skills?.length ?? 0) > 0;

class LocalPluginSteps implements PluginSteps {
  manifests: readonly PluginManifest[];
  /** Fixed when the host is made: the registry is built from them once. */
  readonly kinds: readonly PluginManifest[];
  private readonly bindings = new RunBindings();
  private readonly sandboxOf: (area?: string) => ProcessSandbox;
  private readonly plugins: Approved[];
  private withheldNow: Withheld[];

  constructor(
    private readonly o: {
      place: Place;
      env: Record<string, string | undefined>;
      plugins: Approved[];
      withheld: Withheld[];
      pool: PluginProcessPool;
    },
  ) {
    this.plugins = [...o.plugins];
    this.withheldNow = [...o.withheld];
    this.manifests = this.plugins.map((p) => p.manifest);
    this.kinds = [...this.manifests, ...this.withheldNow.map((w) => w.manifest)];
    this.sandboxOf = commandSandbox({ stateBase: o.place.base, env: o.env });
  }

  manifest(plugin: string): PluginManifest | undefined {
    return this.plugins.find((p) => p.id === plugin)?.manifest;
  }

  /**
   * The skills of the plugins given to the project (`docs/skills.md`): each read from the plugin's folder as the person
   * trusted it, with its roles and whether it is given only where named. A folder that breaks a rule gives nothing.
   */
  async skillEntries(): Promise<PluginSkills> {
    const entries: SkillEntry[] = [];
    const files = new Map<string, SkillFile[]>();
    for (const plugin of this.plugins) {
      for (const decl of plugin.manifest.skills ?? []) {
        // The folder must be the plugin's own, not a link out of it.
        const at = join(plugin.root, ...decl.path.split("/"));
        const inside = await realPath(at)
          .then(async (real) => real.startsWith(`${await realPath(plugin.root)}${sep}`))
          .catch(() => false);
        if (!inside || (await lstat(at)).isSymbolicLink()) continue;
        const read = await readSkillDir(at);
        if (!("files" in read)) continue;
        const made = skillEntryOf("plugin", decl.name, read.files, {
          plugin: plugin.id,
          roles: decl.roles,
          ...(decl.explicit === true ? { explicit: true } : {}),
        });
        if ("problems" in made) continue;
        entries.push(made.entry);
        files.set(`${plugin.id}.${decl.name}`, read.files);
      }
    }
    return {
      entries,
      files: async (entry) => files.get(`${entry.plugin ?? ""}.${entry.name}`),
    };
  }

  withheld(plugin: string): string | undefined {
    return this.withheldNow.find((w) => w.id === plugin)?.reason;
  }

  withheldNeed(plugin: string): PluginNeed | undefined {
    return this.withheldNow.find((w) => w.id === plugin)?.need;
  }

  /** One plugin as the project has it now: from its record when it has one, else from the catalog. */
  private async resolveNow(
    id: string,
  ): Promise<{ given: Approved } | { withheld: Withheld } | undefined> {
    const { place } = this.o;
    const record = await new InstalledPlugins(place.base).read(id).catch(() => undefined);
    if (record !== undefined) return resolveRecord(place, record);
    const grants = (await readProjectSettings(place.home).catch(() => undefined))?.connectors ?? {};
    const entry = (await place.store.readCatalog().catch(() => undefined))?.connectors[id];
    return entry === undefined ? undefined : resolvePlugin(place, id, entry, grants);
  }

  async refresh(): Promise<void> {
    if (this.withheldNow.length === 0) return;
    const next: Withheld[] = [];
    for (const w of this.withheldNow) {
      const r = await this.resolveNow(w.id);
      // Given again, with the kinds the registry was built with: from now on its calls go to it.
      if (r !== undefined && "given" in r && sameKinds(r.given.manifest, w.manifest)) {
        this.plugins.push(r.given);
      } else {
        next.push(r !== undefined && "withheld" in r ? { ...w, reason: r.withheld.reason } : w);
      }
    }
    this.withheldNow = next;
    this.manifests = this.plugins.map((p) => p.manifest);
  }

  /** A plugin that is no longer given moves to the withheld ones, its kinds kept, with why it is not given now. */
  private async withhold(p: Approved): Promise<undefined> {
    const r = await this.resolveNow(p.id);
    const reason =
      r !== undefined && "withheld" in r
        ? r.withheld.reason
        : p.record !== undefined
          ? `plugin "${p.id}" changed since it was trusted (Plugins)`
          : `the connector "${p.id}" changed since the person approved it (kodel connector approve ${p.id})`;
    const need =
      r !== undefined && "withheld" in r
        ? r.withheld.need
        : p.record !== undefined
          ? ("plugin_untrusted" as const)
          : ("untrusted" as const);
    const at = this.plugins.indexOf(p);
    if (at >= 0) this.plugins.splice(at, 1);
    this.withheldNow = [
      ...this.withheldNow.filter((w) => w.id !== p.id),
      { id: p.id, manifest: p.manifest, reason, need },
    ];
    this.manifests = this.plugins.map((x) => x.manifest);
    return undefined;
  }

  /** Whether the connector is still approved as it was read and still granted to the project. */
  private async stillGiven(p: Approved): Promise<boolean> {
    if (p.record !== undefined) {
      // Its record as it was read: a trust taken away, a part turned off, a change of its options stops it.
      const now = await new InstalledPlugins(this.o.place.base).read(p.id);
      return (
        now !== undefined &&
        recordStamp(now, { project: this.o.place.project, part: "steps" }) === p.record.stamp
      );
    }
    if ((await this.o.place.store.readApproval(p.id))?.config !== p.approved) return false;
    // How it is reached, as it was read: one changed since is no longer what the person approved.
    const entry = (await this.o.place.store.readCatalog()).connectors?.[p.id];
    if (entry === undefined || connectorConfigText(entry) !== connectorConfigText(p.entry)) {
      return false;
    }
    const grants = (await readProjectSettings(this.o.place.home))?.connectors ?? {};
    return grants[p.id] !== undefined;
  }

  runSandbox(cwd: string): ProcessSandbox {
    return this.sandboxOf(cwd);
  }

  optionsOf(plugin: string): Readonly<Record<string, unknown>> | undefined {
    return this.plugins.find((x) => x.id === plugin)?.options;
  }

  async page(plugin: string, html: string): Promise<string | undefined> {
    const p = this.plugins.find((x) => x.id === plugin);
    if (p === undefined) return undefined;
    const named = PLACE_KINDS.some((k) => (p.manifest[k] ?? []).some((e) => e.html === html));
    if (!named || !isInsidePath(html)) return undefined;
    const file = join(p.root, ...html.split("/"));
    const info = await stat(file).catch(() => undefined);
    if (info === undefined || !info.isFile() || info.size > PAGE_MAX_BYTES) return undefined;
    return readFile(file, "utf8");
  }

  async refreshView(
    plugin: string,
    o: { run: RunWire; facts: Record<string, unknown>; signal?: AbortSignal },
  ): Promise<{ facts: Record<string, unknown> | null; every_s?: number } | undefined> {
    const manifest = this.manifest(plugin);
    if (manifest === undefined) return undefined;
    const raw = (await this.call(
      plugin,
      "refresh.run",
      {},
      {
        role: "views",
        timeoutMs: 15_000,
        signal: o.signal ?? new AbortController().signal,
        ctx: { caller: "refresh", run: { ...o.run, workspace: false }, facts: o.facts },
      },
    )) as { facts?: unknown; every_s?: unknown } | undefined;
    const every =
      typeof raw?.every_s === "number" && Number.isFinite(raw.every_s) ? raw.every_s : undefined;
    if (raw?.facts === null)
      return { facts: null, ...(every === undefined ? {} : { every_s: every }) };
    const given = raw?.facts;
    if (typeof given !== "object" || given === null || Array.isArray(given)) return undefined;
    const facts: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(given)) {
      if (!/^[a-z][a-z0-9_]{0,31}$/.test(k) || k === "set" || Object.keys(facts).length >= 16)
        continue;
      const text = JSON.stringify(v);
      if (text === undefined || text.length > 16 * 1024) continue;
      facts[k] = v;
    }
    return { facts, ...(every === undefined ? {} : { every_s: every }) };
  }

  async callView(
    plugin: string,
    tool: string,
    args: Record<string, unknown>,
    o: { frame?: string; signal?: AbortSignal; run?: RunWire },
  ): Promise<ViewCallAnswer> {
    const manifest = this.manifest(plugin);
    if (manifest === undefined) {
      return {
        code: "PLUGIN_UNTRUSTED",
        message: `plugin "${plugin}" is not given to this project`,
      };
    }
    return callViewTool({
      plugin,
      project: this.o.place.project,
      manifest,
      tool,
      args,
      violations: new ReadOnlyViolations(this.o.place.base),
      limiter: viewsLimiterOfNode,
      ...(o.frame === undefined ? {} : { frame: o.frame }),
      invoke: async (checked, timeoutMs, effects) =>
        (await this.call(
          plugin,
          "tools.call",
          { name: tool, args: checked },
          {
            role: "views",
            timeoutMs,
            signal: o.signal ?? new AbortController().signal,
            effects,
            // The run as a view sees it: who it is, never its working copy.
            ctx: {
              caller: "view",
              ...(o.run === undefined ? {} : { run: { ...o.run, workspace: false } }),
            },
          },
        )) as { content?: unknown[]; isError?: boolean; data?: unknown },
    });
  }

  async call(
    plugin: string,
    method: string,
    params: Record<string, unknown>,
    c: PluginStepCall,
  ): Promise<unknown> {
    if (this.withheld(plugin) !== undefined) await this.refresh();
    const found = this.plugins.find((x) => x.id === plugin);
    // Taken away since it was read (revoked, or changed since the approval): withheld from now on, with the reason.
    const p =
      found === undefined || (await this.stillGiven(found).catch(() => false))
        ? found
        : await this.withhold(found);
    if (p === undefined) {
      const why = this.withheld(plugin);
      throw new KodelError(
        "PLUGIN_UNTRUSTED",
        why === undefined
          ? `plugin "${plugin}" is not given to this project (an approved connector granted to it)`
          : `plugin "${plugin}" is not given to this project: ${why}`,
        undefined,
        { plugin },
      );
    }
    const store = new PluginStore(this.o.place.base);
    const sandbox = this.sandboxOf();
    const permissions = permissionsOf(p.manifest);
    // Its secrets and sign-ins of now (part 4), read at each call as a connector's are: a missing one refuses the call.
    const runtime = await runtimeAuthFor({
      base: this.o.place.base,
      id: plugin,
      project: p.authProject ?? this.o.place.project,
      source: p.source,
      manifest: p.manifest,
      options: p.options,
    });
    const views = c.role === "views";
    const key = {
      plugin,
      project: this.o.place.project,
      ...(views ? { role: "views" as const } : {}),
      fingerprint: fingerprintOf({
        root: p.root,
        options: runtime.options,
        permissions,
        mode: sandbox.mode,
      }),
      // The person's approval and the project's grant, asked before each call and while the process lives (part 4):
      // taking either away stops the plugin's steps and checks as it stops its tools.
      valid: () => this.stillGiven(p),
    };
    const make = () =>
      new PluginProcess({
        plugin,
        hostScript: defaultPluginHost(this.o.env),
        root: p.root,
        entry: join(p.root, ...processEntry(p.manifest).split("/")),
        storageDir: join(
          store.storageDir(plugin),
          this.o.place.project.replace(/[^A-Za-z0-9._-]/g, "_"),
          // The views lane has a folder of its own: a view's call never leaves a note a check reads.
          ...(views ? ["views"] : []),
        ),
        options: runtime.options,
        auth: runtime.auth,
        permissions,
        optionDefaults: optionDefaultsOf(p.manifest.options),
        project: { id: this.o.place.project, repos: [] },
        surfaces: views
          ? [...new Set([...kindSurfaces(p.manifest), "tools"])]
          : kindSurfaces(p.manifest),
        serve: views
          ? ["tools"]
          : kindSurfaces(p.manifest).filter((s) => s === "checks" || s === "steps"),
        // Its setup handles its tools too: they are named so that it may, and served by the connector's process.
        tools: (p.manifest.tools ?? []).map((x) => x.name),
        checks: (p.manifest.checks ?? []).map((x) => x.name),
        // Every step it declares may be defined; those this kodel turned off need not be (a base it does not know).
        steps: (p.manifest.steps ?? []).map((x) => x.name),
        stepsOff: (p.manifest.steps ?? [])
          .filter((x) => x.disabled !== undefined)
          .map((x) => x.name),
        sandbox,
        nodeEnv: { ...process.env, ...this.o.env },
        hostMethods: runHostMethods((call) => this.bindings.resolve(call)),
        role: views ? "views" : "steps",
      });
    const release =
      c.run === undefined ? undefined : this.bindings.hold(this.o.place.project, c.run);
    try {
      const ctx: CallCtxWire = {
        ...(c.run === undefined ? {} : { run: runWireOf(await runInfoOf(c.run)) }),
        ...(c.tools === undefined ? {} : { tools: c.tools }),
        ...c.ctx,
      };
      return await this.o.pool.use(key, make, (proc) =>
        proc.call(method, params, {
          timeoutMs: c.timeoutMs,
          signal: c.signal,
          ...(c.run === undefined ? {} : { run: { id: c.run.run.id, attempt: c.run.run.attempt } }),
          ctx,
          ...(c.effects === undefined ? {} : { effects: c.effects }),
          ...(c.onNotice === undefined ? {} : { onNotice: c.onNotice }),
        }),
      );
    } finally {
      release?.();
    }
  }
}
