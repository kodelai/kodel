/**
 * The plugins of api 2 whose kinds of steps and checks a project's pipelines may use (plugin api 2, part 7), and the
 * calls of their hooks and checks. A plugin comes in the way its tools do: a connector of the node's catalog of
 * transport `plugin`, approved by the person and granted to the project. Its manifest is read once, as data, when the
 * project's host is made (the kinds of the registry); its code runs from the approved copy, and every start checks
 * again that the copy is what the person approved.
 *
 * A call made on a run's step holds the run's binding (part 6) while it goes, so `ctx.run` reaches that run's working
 * copy and nothing else, and passes the run in the call's `ctx`.
 */
import { join } from "node:path";
import { type CatalogEntry, KodelError, type ProcessSandbox } from "@kodel-ai/pipeline-core";
import {
  type CallCtxWire,
  type CallEffects,
  checkApi,
  manifestSurfaces,
  optionDefaultsOf,
  PLUGIN_VERSION_REF,
  type PluginManifest,
  parseFrom,
  pluginSourceKey,
  validateOptions,
} from "@kodel-ai/pipeline-core/plugins";
import { connectorPlace } from "../connectors/admin";
import {
  inspectToolsPlugin,
  keepVerifiedCopy,
  pluginConfigHash,
  pluginFolderOf,
} from "../connectors/plugin";
import type { ConnectorStore } from "../connectors/store";
import { readProjectSettings } from "../project-settings";
import { commandSandbox } from "../sandbox";
import { runtimeAuthFor } from "./auth-service";
import { defaultPluginHost } from "./host-script";
import { fingerprintOf, PluginProcessPool } from "./pool";
import { PluginProcess, permissionsOf } from "./process";
import type { RunBinding } from "./run-access";
import { runInfoOf } from "./run-access";
import { RUN_HOST_FEATURES, RunBindings, runHostMethods, runWireOf } from "./run-host";
import { PluginStore } from "./store";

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
}

/** The plugins with kinds of steps and checks a project's host knows, and the calls of their code. */
export interface PluginSteps {
  /** Their manifests, as read when the host was made: the kinds of the registry. */
  readonly manifests: readonly PluginManifest[];
  manifest(plugin: string): PluginManifest | undefined;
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
}

/** The surfaces of a manifest with its kinds of checks and steps, which a process of this module serves. */
const kindSurfaces = (m: PluginManifest): string[] => [
  ...manifestSurfaces(m),
  ...((m.checks?.length ?? 0) > 0 ? ["checks"] : []),
  ...((m.steps?.length ?? 0) > 0 ? ["steps"] : []),
];

/** Whether a manifest adds kinds of steps or checks. */
const hasKinds = (m: PluginManifest): boolean =>
  m.api === 2 && ((m.steps?.length ?? 0) > 0 || (m.checks?.length ?? 0) > 0);

/**
 * The plugins of the project at `root` that add kinds of steps or checks: approved connectors of the catalog, of
 * transport `plugin`, granted to the project, whose id is the manifest's (a kind is named by the manifest's id). One
 * that cannot be read is left out and said through `onProblem`; nothing here fails the host.
 */
export async function loadPluginSteps(input: {
  root: string;
  env?: Record<string, string | undefined>;
  onProblem?: (message: string) => void;
  pool?: PluginProcessPool;
}): Promise<PluginSteps | undefined> {
  const env = input.env ?? process.env;
  let place: Awaited<ReturnType<typeof connectorPlace>>;
  try {
    place = await connectorPlace(input.root, env);
  } catch {
    return undefined;
  }
  const grants = (await readProjectSettings(place.home).catch(() => undefined))?.connectors ?? {};
  const catalog = await place.store.readCatalog().catch(() => undefined);
  if (catalog === undefined) return undefined;
  const found: Approved[] = [];
  for (const [id, entry] of Object.entries(catalog.connectors)) {
    if (entry.transport.kind !== "plugin" || grants[id] === undefined) continue;
    try {
      const approval = await place.store.readApproval(id);
      if (approval === undefined) continue;
      const inspected = await inspectToolsPlugin(id, entry.transport, place.base);
      if (!hasKinds(inspected.manifest)) continue;
      if (inspected.manifest.id !== id) {
        input.onProblem?.(
          `plugin connector "${id}" serves the plugin "${inspected.manifest.id}": its kinds of steps and checks are used only under the plugin's own id`,
        );
        continue;
      }
      if (pluginConfigHash(entry, inspected) !== approval.config) continue;
      checkApi(inspected.manifest);
      const options = validateOptions(inspected.manifest.options, entry.transport.options);
      if (!options.ok) continue;
      const root = await keepVerifiedCopy(place.base, inspected);
      const t = entry.transport;
      const from =
        PLUGIN_VERSION_REF.exec(t.from) === null
          ? { kind: "folder" as const, path: pluginFolderOf(t) }
          : parseFrom(t.from);
      found.push({
        id,
        entry,
        manifest: inspected.manifest,
        root,
        options: options.options,
        approved: approval.config,
        source: pluginSourceKey(from),
      });
    } catch (error) {
      input.onProblem?.(
        `plugin "${id}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (found.length === 0) return undefined;
  return new LocalPluginSteps({
    base: place.base,
    home: place.home,
    store: place.store,
    project: place.project,
    env,
    plugins: found,
    pool: input.pool ?? stepsPool,
  });
}

/** The processes that serve steps and checks, apart from those that serve tools (each pool keeps one per plugin). */
export const stepsPool = new PluginProcessPool();

class LocalPluginSteps implements PluginSteps {
  readonly manifests: readonly PluginManifest[];
  private readonly bindings = new RunBindings();
  private readonly sandboxOf: (area?: string) => ProcessSandbox;

  constructor(
    private readonly o: {
      base: string;
      /** The project's folder under the state base, whose settings grant it the connectors. */
      home: Awaited<ReturnType<typeof connectorPlace>>["home"];
      store: ConnectorStore;
      project: string;
      env: Record<string, string | undefined>;
      plugins: Approved[];
      pool: PluginProcessPool;
    },
  ) {
    this.manifests = o.plugins.map((p) => p.manifest);
    this.sandboxOf = commandSandbox({ stateBase: o.base, env: o.env });
  }

  manifest(plugin: string): PluginManifest | undefined {
    return this.o.plugins.find((p) => p.id === plugin)?.manifest;
  }

  /** Whether the connector is still approved as it was read and still granted to the project. */
  private async stillGiven(p: Approved): Promise<boolean> {
    if ((await this.o.store.readApproval(p.id))?.config !== p.approved) return false;
    const grants = (await readProjectSettings(this.o.home))?.connectors ?? {};
    return grants[p.id] !== undefined;
  }

  runSandbox(cwd: string): ProcessSandbox {
    return this.sandboxOf(cwd);
  }

  async call(
    plugin: string,
    method: string,
    params: Record<string, unknown>,
    c: PluginStepCall,
  ): Promise<unknown> {
    const p = this.o.plugins.find((x) => x.id === plugin);
    if (p === undefined) {
      throw new KodelError(
        "PLUGIN_UNTRUSTED",
        `plugin "${plugin}" is not given to this project (an approved connector granted to it)`,
        undefined,
        { plugin },
      );
    }
    const store = new PluginStore(this.o.base);
    const sandbox = this.sandboxOf();
    const permissions = permissionsOf(p.manifest);
    // Its secrets and sign-ins of now (part 4), read at each call as a connector's are: a missing one refuses the call.
    const runtime = await runtimeAuthFor({
      base: this.o.base,
      id: plugin,
      project: this.o.project,
      source: p.source,
      manifest: p.manifest,
      options: p.options,
    });
    const key = {
      plugin,
      project: this.o.project,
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
        api: 2,
        hostScript: defaultPluginHost(this.o.env),
        root: p.root,
        entry: join(p.root, ...p.manifest.entry.split("/")),
        storageDir: join(store.storageDir(plugin), this.o.project.replace(/[^A-Za-z0-9._-]/g, "_")),
        env: {},
        options: runtime.options,
        auth: runtime.auth,
        permissions,
        optionDefaults: optionDefaultsOf(p.manifest.options),
        project: { id: this.o.project, repos: [] },
        surfaces: kindSurfaces(p.manifest),
        serve: kindSurfaces(p.manifest).filter((s) => s === "checks" || s === "steps"),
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
        features: [...RUN_HOST_FEATURES, "auth"],
      });
    const release = c.run === undefined ? undefined : this.bindings.hold(this.o.project, c.run);
    try {
      const ctx: CallCtxWire = {
        ...(c.run === undefined ? {} : { run: runWireOf(await runInfoOf(c.run)) }),
        ...(c.tools === undefined ? {} : { tools: c.tools }),
      };
      return await this.o.pool.use(key, make, (proc) =>
        proc.call(method, params, {
          timeoutMs: c.timeoutMs,
          signal: c.signal,
          ...(c.run === undefined ? {} : { run: { id: c.run.run.id, attempt: c.run.run.attempt } }),
          ctx,
          ...(c.effects === undefined ? {} : { effects: c.effects }),
        }),
      );
    } finally {
      release?.();
    }
  }
}
