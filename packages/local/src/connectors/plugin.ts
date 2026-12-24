/**
 * A connector made of a plugin's `tools` surface (TASK-YX58, phase 8): the person's own tools, written as a plugin
 * folder (a manifest that declares each tool and its input, and the code that handles them), served to agents like
 * any connector.
 *
 * - Nothing runs to list its tools: they are the manifest's.
 * - The approval pins the folder's code and manifest with how it is reached: a changed file makes it not approved.
 *   At the approval the code is copied to `<base>/verified/<tree hash>/`, and that copy is what runs.
 * - It runs in a plugin process (`kodel-plugin-host`) under Node's `--permission`: it reads its verified copy and
 *   writes its own storage folder; its secrets are options, which the node keeps (`auth-service.ts`).
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatalogEntry,
  type ConnectorCallResult,
  type ConnectorCallRun,
  type ConnectorTool,
  checkRich,
  connectorConfigText,
  isEnvCode,
  KodelError,
  type ProcessSandbox,
  type RichText,
} from "@kodel-ai/pipeline-core";
import {
  type CallCtxWire,
  checkApi,
  type DynamicToolDecl,
  emptyEffects,
  grantedManifest,
  manifestSurfaces,
  optionDefaultsOf,
  PLUGIN_RUNTIME_LIMITS,
  PLUGIN_VERSION_REF,
  type PluginFrom,
  type PluginManifest,
  parseFrom,
  pluginSourceKey,
  processEntry,
  SIDECAR_LIMITS,
  validateOptions,
} from "@kodel-ai/pipeline-core/plugins";
import { runtimeAuthFor } from "../plugins/auth-service";
import { bundledPluginsDir } from "../plugins/bundled";
import { preparedVersion } from "../plugins/dev";
import { type DynamicKey, type DynamicToolsKeeper, dynamicTools } from "../plugins/dynamic-tools";
import {
  egressAllows,
  egressRulesOf,
  journalEgress,
  startEgressProxy,
  watchRulesOf,
} from "../plugins/egress-proxy";
import { defaultPluginHost } from "../plugins/host-script";
import { linkPolicyOf, noticeEvent } from "../plugins/notices";
import { fingerprintOf, PluginProcessPool } from "../plugins/pool";
import {
  type CallBinding,
  type CallRun,
  PluginCallError,
  type PluginNotice,
  PluginProcess,
  permissionsOf,
} from "../plugins/process";
import { runInfoOf } from "../plugins/run-access";
import type { PluginRunContext, PluginRunResolver } from "../plugins/run-context";
import { RunBindings, runHostMethods, runWireOf } from "../plugins/run-host";
import { type Screen, screenHub } from "../plugins/screen-hub";
import { Sidecar, type SidecarLike, type SidecarSession, sidecarOf } from "../plugins/sidecar";
import {
  SIDECAR_IMAGE_INSTALL,
  sidecarImageProblem,
  sidecarInstallDir,
  sidecarInstallProblem,
} from "../plugins/sidecar-install";
import {
  readSidecarLogins,
  readSidecarState,
  saveSidecarLogin,
  saveSidecarState,
} from "../plugins/sidecar-logins";
import { envOf, toolNamesOf } from "../plugins/step-runner";
import { PluginStore } from "../plugins/store";
import { copyTree, hashTree, type InspectedPlugin, inspectPlugin } from "../plugins/tree";
import {
  callViewTool,
  ReadOnlyViolations,
  type ViewCallAnswer,
  ViewsLimiter,
} from "../plugins/views-lane";
import {
  connectSidecarHostScreen,
  sidecarHostKey,
  WorkspaceSidecarClient,
} from "../plugins/workspace-host";
import { realPath } from "../real-path";
import { noneSandbox } from "../sandbox";
import type { McpConnection } from "./client";

type PluginTransport = Extract<CatalogEntry["transport"], { kind: "plugin" }>;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * The folder a plugin connector names, with `~/` expanded; `builtin:<name>` is a plugin kodel ships (its tools and
 * steps served as a connector's, like the GitHub plugin's).
 */
export const pluginFolderOf = (t: PluginTransport, home: string = homedir()): string =>
  t.from.startsWith("builtin:")
    ? join(bundledPluginsDir(), t.from.slice("builtin:".length).replace(/[^a-z0-9-]/g, ""))
    : t.from.startsWith("~/")
      ? join(home, t.from.slice(2))
      : t.from;

/**
 * Read the plugin of a connector as data: its manifest (which must declare `tools`), its tree. No code runs. A version
 * of a plugin developed on the node (`plugin:<id>@v<N>`) is read from its copy, checked against its acceptance.
 */
export async function inspectToolsPlugin(
  id: string,
  t: PluginTransport,
  base: string,
): Promise<InspectedPlugin> {
  const version = PLUGIN_VERSION_REF.exec(t.from);
  const inspected =
    version === null
      ? await inspectPlugin(pluginFolderOf(t), id)
      : await inspectPlugin(
          (await preparedVersion(base, version[1] as string, Number(version[2]))).dir,
          version[1] as string,
        );
  if (inspected.manifest.tools === undefined && inspected.manifest.dynamic_tools !== true) {
    throw new KodelError(
      "PLUGIN_INVALID",
      `plugin "${id}" declares no tools: a connector serves the tools surface of a plugin (tools or dynamic_tools)`,
      undefined,
      { plugin: id },
    );
  }
  return inspected;
}

/** What an approval of a plugin connector pins: how it is reached, its code and its manifest. */
export const pluginConfigHash = (entry: CatalogEntry, inspected: InspectedPlugin): string =>
  sha256(
    `${connectorConfigText(entry)}\n${inspected.tree.hash}\n${sha256(inspected.manifestText)}`,
  );

/** The tools a plugin declares, as a connector lists them. */
export const pluginTools = (manifest: PluginManifest): ConnectorTool[] =>
  (manifest.tools ?? []).map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.input as unknown as Record<string, unknown>,
    ...(t.read_only === undefined ? {} : { read_only: t.read_only }),
    ...(t.explicit === true ? { explicit: true } : {}),
  }));

/**
 * Keep the copy of the code the person approved: the one that runs. It is made of the bytes `inspected` hashed (a file
 * changed since is refused, `PLUGIN_UNTRUSTED`), so `verified/<hash>` always holds the tree of that hash.
 */
export async function keepVerifiedCopy(base: string, inspected: InspectedPlugin): Promise<string> {
  const dest = new PluginStore(base).verifiedDir(inspected.tree.hash);
  let have: string | undefined;
  try {
    have = (await hashTree(dest, inspected.manifest.id)).hash;
  } catch {
    have = undefined;
  }
  if (have !== inspected.tree.hash) await copyTree(inspected.root, inspected.tree, dest);
  return dest;
}

export interface PluginConnectInput {
  id: string;
  entry: CatalogEntry;
  base: string;
  /** The hash the person's approval pins (`ConnectorApproval.config`): the code that runs must be of it. */
  approved: string;
  env?: Record<string, string | undefined>;
  onLog?: (line: string) => void;
  /** The project the connection serves (one process per plugin and project); `manager` for the manager's. */
  project?: string;
  /** The node's sandbox: a plugin runs only in it. */
  sandbox?: () => ProcessSandbox;
  /** The processes of plugins, shared by the connections of a node; the module's own by default. */
  pool?: PluginProcessPool;
  /** The dynamic lists of those processes (part 8); the module's own by default. */
  dynamic?: DynamicToolsKeeper;
  /**
   * The run of a call made on a run's step (part 6 of the plugin api): its working copy is the plugin's `ctx.run` while the
   * call goes. Absent (a manager, a session with no run): no call has a run.
   */
  runs?: PluginRunResolver;
  /** The runs the calls of the pool's processes are made for; the module's own by default (one with the pool). */
  runBindings?: RunBindings;
  /**
   * Whether the person's approval still holds (part 4 of the plugin api): asked before every call and while the process
   * lives. Once it is a no, the process stops at once and no call starts it again.
   */
  stillApproved?: () => Promise<boolean>;
  /**
   * A connector served from a plugin's one record (TASK-Y5R7, task 6): its plugin's id when it is not the connector's
   * name, the permissions the person turned off, and where its secrets and sign-ins are kept (the record's source and
   * the project's key, as for every part of the plugin).
   */
  record?: { plugin: string; off: readonly string[]; source: string; project: string };
  /**
   * `views`: the connection serves the plugin's pages (`callView`), in a process of that role, bound read only (TASK-RDET
   * part 2). `tools` (an agent's calls) when absent.
   */
  role?: "tools" | "views";
  /** The views lane's marks of tools that broke their `read_only`; the node's own under `base` by default. */
  violations?: ReadOnlyViolations;
  /** The views lane's limits, shared by the node's connections; the module's own by default. */
  limiter?: ViewsLimiter;
  /**
   * The agent's session this connection serves, where its sidecar runs (`runs_in: "sidecar"`). Absent: the server
   * serves no session kodel started (a manager, the person's own agent), and a sidecar's tool is unavailable.
   */
  sidecar?: SidecarSession;
}

/** A connection that serves the pages of a plugin: its `read_only` tools, called as a view. */
export interface PluginViewsConnection extends McpConnection {
  /** The host of a workspace's sidecar: the sidecar it runs for the workspace's sessions. */
  workspaceSidecar(): Promise<Sidecar>;
  callView(
    tool: string,
    args: Record<string, unknown>,
    o?: {
      /** The frame that calls: 5 calls a second each. */
      frame?: string;
      signal?: AbortSignal;
      /** The run the view shows, as the node binds it (identity always; the working copy only where it may). */
      run?: { run: CallRun; ctx: CallCtxWire };
    },
  ): Promise<ViewCallAnswer>;
}

/** The limits of the views lane of this node's process. */
export const viewsLimiter = new ViewsLimiter();

/** The processes of plugins a node keeps (one per plugin and project). */
export const pluginPool = new PluginProcessPool();

/** The runs the calls of `pluginPool`'s processes are made for: a `host.run.*` method finds its call's run here. */
export const pluginRunBindings = new RunBindings();

/**
 * What a step sets for a plugin (its `plugins.<id>`), checked against the plugin's `step_options` with their defaults;
 * a value that does not fit refuses the call, naming the step's field.
 */
export function stepOptionsOf(
  id: string,
  manifest: PluginManifest,
  plugins: Record<string, Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const given = plugins?.[id];
  if (manifest.step_options === undefined) {
    if (given !== undefined && Object.keys(given).length > 0) {
      throw new KodelError(
        "CONFIG_INVALID",
        `the step sets plugins.${id}, but plugin "${id}" takes no options on a step`,
        undefined,
        { plugin: id },
      );
    }
    return {};
  }
  const checked = validateOptions(manifest.step_options, given ?? {});
  if (!checked.ok) {
    throw new KodelError(
      "CONFIG_INVALID",
      `the step's plugins.${id} does not fit the plugin: ${checked.issues.map((i) => i.replace(/^options\./, `plugins.${id}.`)).join("; ")}`,
      undefined,
      { plugin: id },
    );
  }
  return checked.options;
}

/** A tool's answer for a failure the plugin answered: its code and message, as the agent reads them. */
const callFailure = (error: PluginCallError | KodelError) => ({
  content: [{ type: "text", text: `${error.code}: ${error.message}` }],
  isError: true as const,
});

/** A connection to a plugin connector: its process, started with the verified copy, serving its tools only. */
export async function connectToolsPlugin(input: PluginConnectInput): Promise<McpConnection> {
  const t = input.entry.transport;
  if (t.kind !== "plugin") throw new Error("not a plugin connector");
  const unavailable = (why: string) =>
    new KodelError("CONNECTOR_UNAVAILABLE", `connector "${input.id}": ${why}`);
  // One reading of the folder is checked against the approval and is what is copied and run: code swapped after the
  // check never runs.
  let inspected: InspectedPlugin;
  try {
    inspected = await inspectToolsPlugin(input.record?.plugin ?? input.id, t, input.base);
  } catch (error) {
    throw unavailable(error instanceof Error ? error.message : String(error));
  }
  if (pluginConfigHash(input.entry, inspected) !== input.approved) {
    throw unavailable(
      `its plugin changed since the person approved it: kodel connector approve ${input.id}`,
    );
  }
  const checked = validateOptions(inspected.manifest.options, t.options);
  if (!checked.ok) {
    throw unavailable(`its options do not fit its plugin: ${checked.issues.join("; ")}`);
  }
  let root: string;
  try {
    root = await keepVerifiedCopy(input.base, inspected);
  } catch (error) {
    throw unavailable(error instanceof Error ? error.message : String(error));
  }
  const store = new PluginStore(input.base);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(store.storageDir(input.id), { recursive: true, mode: 0o700 });
  // What runs is what the person granted: a permission turned off is one the plugin never asked for.
  const manifest =
    input.record === undefined
      ? inspected.manifest
      : grantedManifest(inspected.manifest, input.record.off);
  checkApi(manifest);
  const timeouts = new Map(
    (manifest.tools ?? []).map((tool) => [
      tool.name,
      Math.min((tool.timeout_s ?? 60) * 1000, PLUGIN_RUNTIME_LIMITS.toolMaxMs),
    ]),
  );
  return connectProcess(input, manifest, root, checked.options, timeouts, inspected.tree.hash);
}

/**
 * The connection of a plugin: its process is the pool's, one per plugin and project, started at the first call
 * in the node's sandbox and kept until it idles; a connection that closes leaves it to the next.
 */
async function connectProcess(
  input: PluginConnectInput,
  manifest: PluginManifest,
  root: string,
  options: Record<string, unknown>,
  timeouts: Map<string, number>,
  /** The hash of the plugin's code: its sidecar's install is of it. */
  code?: string,
): Promise<PluginViewsConnection> {
  // No project id starts with "@": a connection that names no project never shares a project's process.
  const project = input.project ?? "@manager";
  let sandbox: ProcessSandbox;
  try {
    if (input.sandbox === undefined) throw new Error("this node gives it no sandbox");
    sandbox = input.sandbox();
  } catch (error) {
    throw new KodelError(
      "CONNECTOR_UNAVAILABLE",
      `connector "${input.id}": a plugin runs only in the node's sandbox: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const store = new PluginStore(input.base);
  const permissions = permissionsOf(manifest);
  const pool = input.pool ?? pluginPool;
  const keeper = input.dynamic ?? dynamicTools;
  const dynamic = manifest.dynamic_tools === true;
  // The tools that run beside the agent are the sidecar's: the plugin's own process neither serves nor knows them.
  // A workspace's screen: this session's windows watch it through the workspace's host, whether or not a call of
  // this session started it.
  const relayScreen =
    manifest.sidecar?.scope === "workspace" &&
    sandbox.mode !== "docker" &&
    permissions.screen === true &&
    input.sidecar !== undefined &&
    input.sidecar.host === undefined;
  if (relayScreen && input.sidecar !== undefined) {
    const session = input.sidecar;
    const key = sidecarHostKey(project, session.workspace, input.id);
    screenHub.relay(input.id, (viewer, onMessage, onClose) =>
      connectSidecarHostScreen({
        base: input.base,
        key,
        viewer: `${session.session}/${viewer}`,
        onMessage,
        onClose,
      }),
    );
  }
  const inSidecar = new Set(
    (manifest.tools ?? []).filter((tool) => tool.runs_in === "sidecar").map((tool) => tool.name),
  );
  const fixed = (manifest.tools ?? [])
    .map((tool) => tool.name)
    .filter((name) => !inSidecar.has(name));
  // A tool's answer is kept in the run's journal only for a plugin whose view of the run shows pull requests.
  const showsPullRequests = [...(manifest.run_sections ?? []), ...(manifest.step_cards ?? [])].some(
    (v) => v.builtin === "pull_request" && v.disabled === undefined,
  );
  const bindings = input.runBindings ?? pluginRunBindings;
  const t = input.entry.transport as PluginTransport;
  const version = PLUGIN_VERSION_REF.exec(t.from);
  const from: PluginFrom =
    version === null ? { kind: "folder", path: pluginFolderOf(t) } : parseFrom(t.from);
  /**
   * Its secrets and sign-ins, kept by the node under its manifest's id (`kodel plugin options <id>`, the node's API):
   * read at each call, so a secret the person sets is used by the next one. It does not start while a required one
   * is missing.
   */
  const runtimeOf = () =>
    runtimeAuthFor({
      base: input.base,
      id: manifest.id,
      project: input.record?.project ?? project,
      source: input.record?.source ?? pluginSourceKey(from),
      manifest,
      options,
    });
  const role = input.role ?? "tools";
  const keyOf = (withSecrets: Record<string, unknown>) => ({
    plugin: input.id,
    project,
    ...(role === "views" ? { role: "views" as const } : {}),
    fingerprint: fingerprintOf({ root, options: withSecrets, permissions, mode: sandbox.mode }),
    ...(input.stillApproved === undefined ? {} : { valid: input.stillApproved }),
  });
  /** The key of the latest start: its options with the secrets of now (a secret the person sets starts it anew). */
  let key = keyOf(options);
  const listKey: DynamicKey = { plugin: input.id, project };
  const surfaces = dynamic ? ["tools", "dynamic_tools"] : ["tools"];
  // The list of the process a call runs on: asked first when that process did not give the one kept (it restarted).
  const listOn = (proc: PluginProcess) =>
    keeper.listedBy(listKey, proc)
      ? Promise.resolve(keeper.current(listKey) ?? { tools: [], refused: [], at: 0 })
      : keeper.ask(listKey, proc, fixed);
  /** The key and the start of a process with the secrets and sign-ins of now. */
  const startOf = async () => {
    const runtime = await runtimeOf();
    key = keyOf(runtime.options);
    return { key, make: make(runtime) };
  };
  const make = (runtime: Awaited<ReturnType<typeof runtimeOf>>) => (): PluginProcess =>
    new PluginProcess({
      plugin: input.id,
      hostScript: defaultPluginHost(input.env ?? process.env),
      root,
      entry: join(root, ...processEntry(manifest).split("/")),
      // The views lane has a folder of its own: a view's call never leaves a note a run's call reads.
      storageDir: join(
        store.storageDir(input.id),
        project.replace(/[^A-Za-z0-9._-]/g, "_"),
        ...(role === "views" ? ["views"] : []),
      ),
      options: runtime.options,
      auth: runtime.auth,
      permissions,
      optionDefaults: optionDefaultsOf(manifest.options),
      project: { id: project, repos: [] },
      // Every surface the manifest declares, so its setup may provide them all (a tracker and a code host too, the
      // bundled GitHub plugin's); this process serves its tools only.
      surfaces: [...new Set([...manifestSurfaces(manifest), ...surfaces])],
      serve: surfaces,
      tools: fixed,
      ...(dynamic
        ? {
            // Asked again only on the process that runs now with this very start: never one started for it.
            onToolsChanged: () =>
              keeper.changed(listKey, async () => {
                const proc = pool.running(key);
                if (proc !== undefined) await keeper.ask(listKey, proc, fixed, true);
              }),
          }
        : {}),
      sandbox,
      nodeEnv: { ...process.env, ...(input.env ?? {}) },
      // `ctx.run.*`: a method finds the run of the call the node made, never one the plugin names.
      hostMethods: runHostMethods((call) => bindings.resolve(call)),
      role,
      ...(input.onLog === undefined ? {} : { onLog: input.onLog }),
    });
  /**
   * The run of a call on a run's step, held while the call goes; none when the server serves no run or the step is not
   * open now. A run whose working copy cannot be read fails the call (`PLUGIN_NO_RUN`): the plugin is never told of a
   * run it cannot reach.
   */
  const bindRun = async (
    ref: ConnectorCallRun | undefined,
  ): Promise<
    | {
        run: CallRun;
        ctx: CallCtxWire;
        release: () => void;
        onToolCall?: PluginRunContext["onToolCall"];
        onNotice?: PluginRunContext["onNotice"];
        ref: ConnectorCallRun;
        /** The kind of the step the call is made on. */
        kind?: string;
      }
    | undefined
  > => {
    if (ref === undefined || input.runs === undefined) return undefined;
    let release: (() => void) | undefined;
    try {
      const context = await input.runs(ref);
      if (context === undefined) return undefined;
      const { onToolCall, onNotice, engine, ...rest } = context;
      const binding = { ...rest, plugin: input.id, permissions };
      release = bindings.hold(project, binding);
      const wire = runWireOf(await runInfoOf(binding));
      // A step of the plugin's own kind tells it its settings (the base of `github.pr`); another plugin's step does not.
      const step = binding.step;
      const ctx = {
        run:
          step?.slug !== undefined && step.kind?.startsWith(`${input.id}.`) === true
            ? { ...wire, step: { slug: step.slug, kind: step.kind, settings: step.settings ?? {} } }
            : wire,
        // `ctx.tool`: the names the run's agent sees the plugin's tools by, as a step's hooks and checks are told (e2e F28).
        tools: toolNamesOf(manifest, engine),
        // What the step sets for the plugin, checked here: a pipeline cannot hand it a value its schema does not hold.
        ...(step?.slug === undefined
          ? {}
          : { step_options: stepOptionsOf(input.id, manifest, step.plugins) }),
      };
      return {
        run: { id: ref.id, attempt: ref.attempt, step: ref.step },
        ctx,
        release,
        ref,
        ...(step?.kind === undefined ? {} : { kind: step.kind }),
        ...(onToolCall === undefined ? {} : { onToolCall }),
        ...(onNotice === undefined ? {} : { onNotice }),
      };
    } catch (error) {
      release?.();
      if (error instanceof KodelError && error.code === "CONFIG_INVALID") throw error;
      throw new KodelError(
        "PLUGIN_NO_RUN",
        `the working copy of run ${ref.id} could not be read: ${error instanceof Error ? error.message : String(error)}`,
        undefined,
        { plugin: input.id },
      );
    }
  };
  /**
   * The sidecar of this plugin for the agent's session: one per session, started at its first call in the session's
   * area of the node's sandbox. Unavailable, with the reason, where it cannot run.
   */
  let hostSidecar: Sidecar | undefined;
  const sidecarFor = async (runtime: typeof runtimeOf): Promise<SidecarLike> => {
    const decl = manifest.sidecar;
    // Its install is the plugin's (`kodel plugin sidecar install <plugin>`), whatever the connector is named.
    const pluginId = input.record?.plugin ?? input.id;
    const why =
      decl === undefined
        ? "it declares no sidecar"
        : input.sidecar === undefined
          ? "its tool runs beside an agent kodel started, and this server serves no such session"
          : permissions.sidecar !== true
            ? "the person turned its permission sidecar off"
            : decl.sandbox[sandbox.mode] === undefined
              ? `it says nothing of what its sidecar needs in the ${sandbox.mode} sandbox (sidecar.sandbox.${sandbox.mode})`
              : code === undefined
                ? "its code is not known here"
                : sandbox.mode === "docker"
                  ? await sidecarImageProblem(pluginId, decl.sandbox.docker?.image ?? "")
                  : await sidecarInstallProblem({ base: input.base, plugin: pluginId, code, decl });
    if (
      why !== undefined ||
      decl === undefined ||
      input.sidecar === undefined ||
      code === undefined
    ) {
      throw new KodelError("CONNECTOR_UNAVAILABLE", `connector "${input.id}": ${why}`, undefined, {
        plugin: input.id,
      });
    }
    const session = input.sidecar;
    // In docker the image brings what the install would; elsewhere the install is opened to it.
    const image = sandbox.mode === "docker" ? decl.sandbox.docker?.image : undefined;
    const installDir =
      decl.install === undefined || image !== undefined
        ? undefined
        : sidecarInstallDir(input.base, pluginId, code);
    const auth = await runtime();
    const tools = [...inSidecar];
    const family = [input.id, project, session.session].join("\u0000");
    const sidecarKey = fingerprintOf({
      root,
      options: auth.options,
      permissions,
      mode: sandbox.mode,
    });
    // A workspace's sidecar: a session reaches it through its host, which this session starts when none runs.
    // In docker a sidecar lives in the network of its agent's container, which is the session's: there it stays the
    // session's, as before.
    const shared = decl.scope === "workspace" && sandbox.mode !== "docker";
    if (shared && session.host === undefined) {
      const spawn = session.spawnHost;
      if (spawn === undefined) {
        throw new KodelError(
          "CONNECTOR_UNAVAILABLE",
          `connector "${input.id}": its sidecar is the workspace's, and this server cannot start its host`,
          undefined,
          { plugin: input.id },
        );
      }
      const key = sidecarHostKey(project, session.workspace, input.id);
      const attach = session.attach;
      const ask = session.ask;
      return sidecarOf(
        family,
        sidecarKey,
        () =>
          new WorkspaceSidecarClient({
            base: input.base,
            key,
            session: session.session,
            inRun: session.inRun,
            plugin: input.id,
            spawn: () => spawn(input.id, key, decl.lifetime),
            // The windows that waited for the host link to it now.
            onLinked: () => screenHub.relink(input.id),
            ...(attach === undefined ? {} : { attach: (run, file) => attach(run, file) }),
            ...(ask === undefined ? {} : { ask: (run, request) => ask(run, request) }),
          }),
      );
    }
    // Its screen, when the person left the permission on: one per plugin in the session, kept across its processes; a
    // workspace's host has its own, shared by the sessions.
    const screen =
      permissions.screen !== true
        ? undefined
        : shared
          ? session.host?.screen
          : screenHub.of(input.id);
    const make = () =>
      new Sidecar({
        plugin: input.id,
        session,
        ...(shared ? { shared: true } : {}),
        ...(screen === undefined ? {} : { screen }),
        // Kept sign-ins, but not in `none`, where nothing is fenced from the agent.
        ...(screen === undefined || sandbox.mode === "none"
          ? {}
          : {
              logins: {
                save: (domain: string, bytes: Uint8Array) =>
                  saveSidecarLogin({
                    base: input.base,
                    project,
                    plugin: pluginId,
                    domain,
                    bytes,
                    limit: SIDECAR_LIMITS.login_bytes,
                  }),
                all: () => readSidecarLogins({ base: input.base, project, plugin: pluginId }),
              },
            }),
        ...(input.onLog === undefined ? {} : { onLog: input.onLog }),
        // Each process has its egress proxy, its one way out (the browser is started with it), closed with it.
        proxy: async () => {
          const endpoint = sandbox.endpoint?.(session.workspace);
          // In docker the proxy listens where other containers reach it too: it takes only its process's credential.
          const credential =
            sandbox.mode === "docker"
              ? { user: "kodel", password: randomBytes(24).toString("base64url") }
              : undefined;
          const proxy = await startEgressProxy({
            rules: egressRulesOf(auth.options.allowed_hosts),
            // Watch mode for everything the browser opens; with no screen nobody can watch, and a watched host stays shut.
            watch: {
              hosts: watchRulesOf(auth.options.watch_hosts),
              watched: () => screen?.watched() ?? false,
            },
            ...(credential === undefined ? {} : { credential }),
            loopback: sandbox.mode !== "docker",
            listen: sandbox.mode === "docker" ? (endpoint?.listen ?? "127.0.0.1") : "127.0.0.1",
            onRefused: (r) => journalEgress(input.id, r),
          });
          const host = sandbox.mode === "docker" ? (endpoint?.connect ?? "127.0.0.1") : "127.0.0.1";
          const url =
            credential === undefined
              ? `http://${host}:${proxy.port}`
              : `http://${credential.user}:${credential.password}@${host}:${proxy.port}`;
          return { place: { http: url, https: url }, close: () => proxy.close() };
        },
        make: (proxy) =>
          new PluginProcess({
            ...(screen === undefined
              ? {}
              : {
                  onScreen: (method: string, params: Record<string, unknown>) =>
                    screen.fromSource(method, params),
                  // A window that watches is told the screen is gone; a new process gets its viewers.
                  onExit: () => screen.attach(undefined),
                }),
            plugin: input.id,
            hostScript: defaultPluginHost(input.env ?? process.env),
            root,
            entry: join(root, ...decl.entry.split("/")),
            // Its session's own (in `none`; a sandbox gives it the area's): never another session's.
            storageDir: join(
              store.storageDir(input.id),
              project.replace(/[^A-Za-z0-9._-]/g, "_"),
              "sidecar",
              session.session.replace(/[^A-Za-z0-9._-]/g, "_"),
            ),
            options: auth.options,
            auth: auth.auth,
            permissions,
            optionDefaults: optionDefaultsOf(manifest.options),
            project: { id: project, repos: [] },
            surfaces: ["tools"],
            serve: ["tools"],
            tools,
            sandbox,
            nodeEnv: { ...process.env, ...(input.env ?? {}) },
            role: "sidecar",
            hostMethods: {
              "host.attach": (params, call) => {
                // While a person drives the screen nothing of it is kept: a file then could hold what they typed.
                // In a workspace's browser: while they drive a page of the call's session.
                if (
                  shared
                    ? screen?.heldFrom(call.agentSession) === true
                    : screen?.driver === "person"
                ) {
                  throw new KodelError(
                    "SCREEN_HELD_BY_PERSON",
                    `plugin "${input.id}": nothing is kept while a person uses the screen`,
                  );
                }
                return sidecarAttach(input.id, session, params, call);
              },
              "host.screen.handoff": async (params, call) => {
                if (screen === undefined) throw new KodelError("PLUGIN_UNSUPPORTED", "no screen");
                return screenHandoff(input.id, session, screen, params, call);
              },
              // A workspace's sidecar keeps what it restores after a restart, as secret as a sign-in.
              ...(shared && session.host !== undefined
                ? {
                    "host.sidecar.state.save": async (params: Record<string, unknown>) => {
                      // In `none` nothing is fenced from the agent: its cookies are not written where it reads.
                      if (sandbox.mode === "none") return null;
                      const bytes =
                        typeof params.bytes === "string"
                          ? Buffer.from(params.bytes, "base64")
                          : undefined;
                      if (bytes === undefined)
                        throw new KodelError("INVALID_ARGUMENTS", "state.save takes bytes");
                      await saveSidecarState({
                        base: input.base,
                        project,
                        plugin: pluginId,
                        key: session.host?.key ?? "",
                        bytes,
                      });
                      return null;
                    },
                    "host.sidecar.state.load": async () => {
                      if (sandbox.mode === "none") return null;
                      const bytes = await readSidecarState({
                        base: input.base,
                        project,
                        plugin: pluginId,
                        key: session.host?.key ?? "",
                      });
                      return bytes === undefined
                        ? null
                        : { bytes: Buffer.from(bytes).toString("base64") };
                    },
                  }
                : {}),
              // Watch mode: a host the person marked sensitive is opened only while someone watches the screen.
              "host.screen.touch": async (params) => {
                const watched = watchRulesOf(auth.options.watch_hosts);
                if (watched !== "*" && watched.length === 0) return null;
                let host: string;
                try {
                  host = new URL(String(params.url ?? "")).hostname.toLowerCase();
                } catch {
                  return null;
                }
                if (!egressAllows(watched, host) || screen?.watched() === true) return null;
                throw new KodelError(
                  "SCREEN_NEEDS_WATCHER",
                  `${host} is opened only while the person watches this browser; ask them (handoff) or do without it`,
                  undefined,
                  { plugin: input.id },
                );
              },
            },
            sidecar: {
              session: session.session,
              stateBase: input.base,
              ...(installDir === undefined ? {} : { install: installDir }),
              ...(image === undefined ? {} : { image }),
              place: {
                agentSession: session.session,
                workspaceDir: session.workspace,
                outputDir: join(session.workspace, ".kodel-sidecar", input.id),
                // In its own image the install is the image's, by a fixed place (`SIDECAR_IMAGE_INSTALL`).
                installDir: image !== undefined ? SIDECAR_IMAGE_INSTALL : (installDir ?? ""),
                proxy,
                ...(shared ? { scope: "workspace" as const } : {}),
              },
            },
            ...(input.onLog === undefined ? {} : { onLog: input.onLog }),
          }),
      });
    // The host's own sidecar is the host's to stop, never the sessions' of its process.
    if (shared) {
      hostSidecar ??= make();
      return hostSidecar;
    }
    return sidecarOf(family, sidecarKey, make);
  };
  return {
    id: input.id,
    // The host of a workspace's sidecar runs it itself, for every session of the workspace.
    async workspaceSidecar() {
      const sidecar = await sidecarFor(runtimeOf);
      if (!(sidecar instanceof Sidecar)) {
        throw new KodelError(
          "CONNECTOR_UNAVAILABLE",
          `connector "${input.id}": its sidecar is not this process's`,
        );
      }
      return sidecar;
    },
    async listTools() {
      if (!dynamic) return pluginTools(manifest);
      // The static tools stay served when the list cannot be read: the list's fault is its own.
      const list = await startOf()
        .then((start) => pool.use(start.key, start.make, listOn))
        .catch(() => undefined);
      return [...pluginTools(manifest), ...dynamicConnectorTools(list?.tools ?? [])];
    },
    ...(dynamic
      ? { servesNow: (tool: string) => servesDynamic(keeper.current(listKey), tool) }
      : {}),
    async callTool(tool, args, o) {
      let bound: Awaited<ReturnType<typeof bindRun>>;
      // What the call does outside, as the node sees it: the run's journal marks an action by it (part 7).
      const effects = emptyEffects();
      const started = Date.now();
      let ok = false;
      let code: string | undefined;
      let answered: unknown;
      let display: (RichText & { icon?: string }) | undefined;
      try {
        bound = await bindRun(o.run);
        const b = bound;
        const policy = linkPolicyOf(manifest, options);
        const notices =
          b?.onNotice === undefined || b.ref.step === undefined
            ? {}
            : {
                onNotice: (n: PluginNotice) => {
                  const event = noticeEvent(n, {
                    node: b.ref.step as string,
                    attempt: b.ref.attempt,
                    plugin: input.id,
                    from: "tool",
                    call: tool,
                    policy,
                    ...(input.onLog === undefined ? {} : { log: input.onLog }),
                  });
                  if (event !== undefined) void b.onNotice?.(event).catch(() => undefined);
                },
              };
        const runOf = {
          ...notices,
          // A call with no run is told the names too, as the server serves them (no engine's prefix is known).
          ...(bound === undefined
            ? { ctx: { tools: toolNamesOf(manifest, undefined) } }
            : { run: bound.run, ctx: bound.ctx }),
          effects,
        };
        if (inSidecar.has(tool)) {
          // What the agent sends is checked against the tool's input before it reaches the sidecar: a key the manifest
          // does not name (a file name Playwright would write to) never gets there.
          const decl = (manifest.tools ?? []).find((t) => t.name === tool);
          const checked = decl === undefined ? undefined : validateOptions(decl.input, args);
          if (checked === undefined || !checked.ok) {
            throw new PluginCallError(
              "INVALID_ARGUMENTS",
              `the arguments do not fit ${tool}: ${checked?.ok === false ? checked.issues.join("; ") : "no such tool"}`,
            );
          }
          const sidecar = await sidecarFor(runtimeOf);
          const result = (await sidecar.call(tool, checked.options, {
            screen: decl?.screen !== false,
            timeoutMs: Math.min(o.timeoutMs, timeouts.get(tool) ?? o.timeoutMs),
            signal: o.signal ?? AbortSignal.timeout(o.timeoutMs),
            // The step the gateway names, even where this server reaches no run's working copy.
            ...(bound === undefined
              ? o.run === undefined
                ? {}
                : {
                    run: {
                      id: o.run.id,
                      attempt: o.run.attempt,
                      ...(o.run.step === undefined ? {} : { step: o.run.step }),
                    },
                  }
              : { run: bound.run, ctx: bound.ctx }),
            effects,
            ...(b?.onNotice === undefined || b.ref.step === undefined
              ? {}
              : {
                  onNotice: (n: PluginNotice) => {
                    const event = noticeEvent(n, {
                      node: b.ref.step as string,
                      attempt: b.ref.attempt,
                      plugin: input.id,
                      from: "sidecar",
                      call: tool,
                      policy,
                      ...(input.onLog === undefined ? {} : { log: input.onLog }),
                    });
                    if (event !== undefined) void b.onNotice?.(event).catch(() => undefined);
                  },
                }),
          })) as ConnectorCallResult;
          ok = result?.isError !== true;
          return {
            content: Array.isArray(result?.content) ? result.content : [],
            ...(result?.isError === true ? { isError: true } : {}),
          };
        }
        const start = await startOf();
        const result = (await pool.use(start.key, start.make, async (proc) => {
          if (!dynamic || timeouts.has(tool)) {
            return proc.call(
              "tools.call",
              { name: tool, args },
              {
                timeoutMs: Math.min(o.timeoutMs, timeouts.get(tool) ?? o.timeoutMs),
                signal: o.signal,
                ...runOf,
              },
            );
          }
          // A dynamic tool goes to the `call` of the last list this process gave: asked first on a new process.
          const decl = (await listOn(proc)).tools.find((t) => t.name === tool);
          if (decl === undefined) {
            throw new PluginCallError(
              "PLUGIN_INVALID",
              `plugin "${input.id}" no longer lists the tool ${tool}: its dynamic list changed`,
            );
          }
          const checked = validateOptions(decl.input, args);
          if (!checked.ok) {
            throw new PluginCallError(
              "INVALID_ARGUMENTS",
              `the arguments do not fit ${tool}: ${checked.issues.join("; ")}`,
            );
          }
          return proc.call(
            "tools.dynamic.call",
            { name: tool, args: checked.options },
            {
              timeoutMs: Math.min(
                o.timeoutMs,
                Math.min((decl.timeout_s ?? 60) * 1000, PLUGIN_RUNTIME_LIMITS.toolMaxMs),
              ),
              signal: o.signal,
              ...runOf,
            },
          );
        })) as ConnectorCallResult;
        ok = result?.isError !== true;
        if (ok && showsPullRequests) answered = pullRequestOf(dataOf(result));
        const shown = (result as { display?: unknown; icon?: unknown } | undefined)?.display;
        if (shown !== undefined) {
          const checked = checkRich(shown, linkPolicyOf(manifest, options));
          const icon = (result as { icon?: unknown }).icon;
          if (checked.rich !== undefined)
            display = { ...checked.rich, ...(typeof icon === "string" ? { icon } : {}) };
        }
        return {
          content: Array.isArray(result?.content) ? result.content : [],
          ...(result?.isError === true ? { isError: true } : {}),
        };
      } catch (error) {
        code =
          error instanceof PluginCallError || error instanceof KodelError
            ? error.code
            : "PLUGIN_FAILED";
        // The environment of the step (`ENV_*`): only the plugin that owns the step pauses the run; the agent ends its turn.
        if (error instanceof PluginCallError && isEnvCode(error.code)) {
          const owner = bound?.kind?.startsWith(`${input.id}.`) === true;
          const env = envOf(error, input.id);
          if (owner && env !== undefined && bound?.ref.step !== undefined) {
            await bound
              .onNotice?.({
                type: "plugin_env_pause",
                node: bound.ref.step,
                attempt: bound.ref.attempt,
                plugin: input.id,
                env,
              })
              .catch(() => undefined);
          }
          return {
            content: [
              {
                type: "text",
                text: `${error.code}: ${error.message}${
                  owner
                    ? "\nThe step now waits for the person to fix this. Tell them in one sentence what is needed, then end your turn: do not try again."
                    : "\nThis plugin cannot go on without the person. Tell them; do not call this tool again in this step."
                }`,
              },
            ],
            isError: true as const,
          };
        }
        if (error instanceof PluginCallError) return callFailure(error);
        // What failed the call is the agent's to read; a plugin that cannot start is a connector that is not there.
        if (error instanceof KodelError && !NOT_STARTED.has(error.code)) return callFailure(error);
        throw new KodelError(
          "CONNECTOR_UNAVAILABLE",
          `connector "${input.id}": ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        bound?.release();
        await bound
          ?.onToolCall?.({
            plugin: input.id,
            tool,
            ok,
            ...(code === undefined ? {} : { code }),
            durationMs: Date.now() - started,
            effects,
            readOnly: manifest.tools?.find((t) => t.name === tool)?.read_only === true,
            ...(answered === undefined ? {} : { result: answered }),
            ...(display === undefined ? {} : { display }),
          })
          // The call is the agent's answer either way; a journal that refused it is said in the plugin's log.
          .catch((error: unknown) =>
            input.onLog?.(
              `kodel: the call of ${tool} could not be journaled: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
      }
    },
    async callView(tool, args, o = {}) {
      if (role !== "views") {
        return {
          code: "PLUGIN_PERMISSION_DENIED",
          message: `plugin "${input.id}": this connection serves an agent's tools, not views`,
        };
      }
      return callViewTool({
        plugin: input.id,
        project,
        manifest,
        tool,
        args,
        violations: input.violations ?? new ReadOnlyViolations(input.base),
        limiter: input.limiter ?? viewsLimiter,
        ...(o.frame === undefined ? {} : { frame: o.frame }),
        ...(input.onLog === undefined ? {} : { onLog: input.onLog }),
        invoke: async (checked, timeoutMs, effects) => {
          const start = await startOf();
          return (await pool.use(start.key, start.make, (proc) =>
            proc.call(
              "tools.call",
              { name: tool, args: checked },
              {
                timeoutMs: Math.min(timeouts.get(tool) ?? timeoutMs, timeoutMs),
                ...(o.signal === undefined ? {} : { signal: o.signal }),
                ...(o.run === undefined
                  ? { ctx: { tools: toolNamesOf(manifest, undefined), caller: "view" as const } }
                  : { run: o.run.run, ctx: { ...o.run.ctx, caller: "view" as const } }),
                effects,
              },
            ),
          )) as ConnectorCallResult & { data?: unknown };
        },
      });
    },
    async close() {
      // The process is the pool's: it serves the next connection of this project, and stops when it idles.
    },
  } satisfies PluginViewsConnection;
}

/** The pages of a plugin: a connection of the role `views` (TASK-RDET part 2). */
export async function connectPluginViews(
  input: Omit<PluginConnectInput, "role">,
): Promise<PluginViewsConnection> {
  return (await connectToolsPlugin({ ...input, role: "views" })) as PluginViewsConnection;
}

/** The fields of a pull request a tool's answer may leave in the run's journal, for the plugin's view of the run. */
const PR_FIELDS = [
  "repo",
  "host",
  "number",
  "url",
  "title",
  "state",
  "draft",
  "base",
  "branch",
  "head_sha",
  "review",
] as const;

/** Only `{ pull_request }` of an answer, with only the fields its view reads; nothing else goes to history. */
export function pullRequestOf(data: unknown): unknown {
  const pr =
    typeof data === "object" && data !== null
      ? (data as { pull_request?: unknown }).pull_request
      : undefined;
  if (typeof pr !== "object" || pr === null || Array.isArray(pr)) return undefined;
  const kept: Record<string, unknown> = {};
  for (const field of PR_FIELDS) {
    const v = (pr as Record<string, unknown>)[field];
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") kept[field] = v;
  }
  return { pull_request: kept };
}

/** The data of a tool's answer: the JSON of its one text part, when it is JSON (what a plugin's handler returned). */
function dataOf(result: ConnectorCallResult | undefined): unknown {
  const parts = Array.isArray(result?.content) ? result.content : [];
  if (parts.length !== 1) return undefined;
  const part = parts[0] as { type?: unknown; text?: unknown };
  if (part.type !== "text" || typeof part.text !== "string") return undefined;
  try {
    return JSON.parse(part.text) as unknown;
  } catch {
    return undefined;
  }
}

/** The tools of a dynamic list as a connector lists them (never `explicit`: section 9). */
export const dynamicConnectorTools = (tools: readonly DynamicToolDecl[]): ConnectorTool[] =>
  tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.input as unknown as Record<string, unknown>,
    ...(t.read_only === undefined ? {} : { read_only: t.read_only }),
    dynamic: true,
  }));

const servesDynamic = (list: { tools: readonly DynamicToolDecl[] } | undefined, tool: string) =>
  list?.tools.some((t) => t.name === tool) === true;

/** The codes of a plugin process that did not start or died: the connector is unavailable, not the call wrong. */
const NOT_STARTED = new Set<string>(["PLUGIN_FAILED", "PLUGIN_INVALID", "PLUGIN_API_UNSUPPORTED"]);

export interface TryToolInput {
  /** The plugin's folder as it is: nothing is approved. It is read once, and that reading is copied and run. */
  folder: string;
  tool: string;
  args: Record<string, unknown>;
  options?: Record<string, unknown>;
  /** The variables the host script and Node are found by (`KODEL_PLUGIN_HOST`, `KODEL_NODE`). */
  hostEnv?: Record<string, string | undefined>;
  /** Its scratch folder (`host.storageDir`); one in the try's own folder when absent (always, in a sandbox). */
  storageDir?: string;
  /**
   * The sandbox the try runs in, its area the try's own folder (the copy of the plugin, its host script, its scratch
   * folder): an agent's plugin never runs with the node's rights (`plugin_try_tool`). Absent: Node's `--permission`
   * alone, for the person's own `kodel plugin test`.
   */
  sandbox?: ProcessSandbox;
  signal?: AbortSignal;
}

export interface TryToolResult {
  ok: boolean;
  result?: ConnectorCallResult;
  /** Why it did not answer: its arguments do not fit, it did not start, it failed. */
  problem?: string;
  /** What it wrote to its log while it ran. */
  log: string[];
  ms: number;
}

/**
 * One call of a tool of a plugin folder, untrusted (TASK-YX58, `kodel plugin test --tool`, `plugin_try_tool` of the
 * session that develops a plugin). The folder is read once; a private copy of exactly those bytes runs (a link made in
 * the folder afterwards is never followed), in the given sandbox and under Node's `--permission`, reading that copy and
 * writing a scratch folder, with no secret. The arguments are checked against the tool's declared
 * input first. Nothing is recorded or approved, and the try's folder is removed after it.
 */
export async function tryPluginTool(input: TryToolInput): Promise<TryToolResult> {
  const started = Date.now();
  const log: string[] = [];
  const done = (r: Omit<TryToolResult, "log" | "ms">): TryToolResult => ({
    ...r,
    log,
    ms: Date.now() - started,
  });
  const inspected = await inspectPlugin(input.folder);
  const manifest = inspected.manifest;
  const decl = manifest.tools?.find((t) => t.name === input.tool);
  if (decl === undefined) {
    return done({
      ok: false,
      problem: `plugin "${manifest.id}" declares no tool "${input.tool}" (${(manifest.tools ?? []).map((t) => t.name).join(", ") || "no tools"})`,
    });
  }
  const args = validateOptions(decl.input, input.args);
  if (!args.ok)
    return done({
      ok: false,
      problem: `the arguments do not fit its input: ${args.issues.join("; ")}`,
    });
  const options = validateOptions(manifest.options, input.options ?? {});
  if (!options.ok)
    return done({ ok: false, problem: `the options do not fit: ${options.issues.join("; ")}` });
  const area = await realPath(await mkdtemp(join(tmpdir(), `kodel-try-${manifest.id}-`)));
  const sandbox = input.sandbox;
  try {
    const root = join(area, "plugin");
    await copyTree(inspected.root, inspected.tree, root);
    const storageDir =
      sandbox === undefined && input.storageDir !== undefined
        ? input.storageDir
        : join(area, "storage");
    await mkdir(storageDir, { recursive: true, mode: 0o700 });
    // In a sandbox the process runs in an area of its own, with copies of this code and of the host (`pluginArea`).
    const hostScript = defaultPluginHost(input.hostEnv ?? process.env);
    checkApi(manifest);
    const proc = new PluginProcess({
      role: "tools",
      plugin: manifest.id,
      project: { id: "try", repos: [] },
      // The person's own try runs where the person runs it; an agent's always in the node's sandbox.
      sandbox: sandbox ?? noneSandbox,
      nodeEnv: { ...process.env, ...(input.hostEnv ?? {}) },
      permissions: permissionsOf(manifest),
      optionDefaults: optionDefaultsOf(manifest.options),
      // An agent's try names its own options: none of them opens an internal address.
      internalByOption: sandbox === undefined,
      hostScript,
      root,
      entry: join(root, ...processEntry(manifest).split("/")),
      storageDir,
      options: options.options,
      surfaces: ["tools"],
      serve: ["tools"],
      tools: (manifest.tools ?? []).map((t) => t.name),
      onLog: (line) => log.push(line),
    });
    try {
      await proc.start();
    } catch (error) {
      return done({
        ok: false,
        problem: `it did not start: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
    try {
      const timeoutMs = (decl.timeout_s ?? 60) * 1000;
      const result = (await proc.call(
        "tools.call",
        { name: input.tool, args: args.options },
        { timeoutMs, ...(input.signal === undefined ? {} : { signal: input.signal }) },
      )) as ConnectorCallResult;
      return done({
        ok: true,
        result: {
          content: Array.isArray(result?.content) ? result.content : [],
          ...(result?.isError === true ? { isError: true } : {}),
        },
      });
    } catch (error) {
      return done({
        ok: false,
        problem:
          error instanceof PluginCallError
            ? `${error.code}: ${error.message}`
            : error instanceof Error
              ? error.message
              : String(error),
      });
    } finally {
      await proc.stop();
    }
  } finally {
    await rm(area, { recursive: true, force: true });
  }
}

/**
 * `ctx.attach` of a sidecar: a file with the step its call is made on (the run's attachments, by the name's type: text
 * through redaction, an image as it is, a zip for the person only). Refused where the server keeps none.
 */
async function sidecarAttach(
  plugin: string,
  session: SidecarSession,
  params: Record<string, unknown>,
  call: CallBinding,
): Promise<{ id: string }> {
  const file = (params.file ?? {}) as { name?: unknown; mime?: unknown; bytes?: unknown };
  if (session.attach === undefined) {
    throw new KodelError(
      "PLUGIN_UNSUPPORTED",
      `plugin "${plugin}": ctx.attach keeps a file with a step of a run or shows it in a session's chat; this server has neither`,
      undefined,
      { plugin },
    );
  }
  // A server of a run keeps a file with the call's step: a call that names none keeps nothing.
  if (session.inRun && call.run?.step === undefined) {
    throw new KodelError(
      "PLUGIN_UNSUPPORTED",
      `plugin "${plugin}": ctx.attach is made on a step of a run, and this call names none`,
      undefined,
      { plugin },
    );
  }
  const bytes = bytesOf(file.bytes);
  if (typeof file.name !== "string" || typeof file.mime !== "string" || bytes === undefined) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `plugin "${plugin}": ctx.attach takes { name, mime, bytes }`,
      undefined,
      { plugin },
    );
  }
  return session.attach(
    call.run,
    { name: file.name, mime: file.mime, bytes, plugin },
    call.agentSession,
  );
}

/** The bytes a plugin sent: a `Uint8Array` goes over the wire as base64 (`{ $bytes: "…" }`). */
function bytesOf(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { $bytes?: unknown }).$bytes === "string"
  ) {
    return Buffer.from((value as { $bytes: string }).$bytes, "base64");
  }
  return undefined;
}

/**
 * `ctx.screen.handoff({ reason })`: the agent asks the person to do something on the screen. The step waits for them
 * as on a question (the session's `ask`), the window shows the request beside the screen, and the tool answers at once:
 * the agent ends its turn and is woken when the person answers (they give the screen back).
 */
async function screenHandoff(
  plugin: string,
  session: SidecarSession,
  screen: Screen,
  params: Record<string, unknown>,
  call: CallBinding,
): Promise<unknown> {
  const reason = String(params.reason ?? "")
    .trim()
    .slice(0, 1_000);
  if (reason === "") {
    throw new KodelError("INVALID_ARGUMENTS", "screen.handoff takes a reason for the person");
  }
  if (session.ask !== undefined && call.run?.step !== undefined) {
    // The window shows the request once the step waits for the person, not before.
    await session.ask(call.run, { plugin, reason }, call.agentSession);
    screen.requested(reason, call.agentSession);
    return {
      content: [
        {
          type: "text",
          text: `The person is asked to: ${reason}. The step waits for them. End your turn now; you are woken with their note when they give the screen back.`,
        },
      ],
    };
  }
  screen.requested(reason, call.agentSession);
  return {
    content: [
      {
        type: "text",
        text: `The person is asked to: ${reason}. End your turn now; you are told when they give the screen back.`,
      },
    ],
  };
}
