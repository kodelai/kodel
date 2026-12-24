/**
 * The Kodel side of a plugin process (TASK-PC62): starts `kodel-plugin-host` on Node under
 * `--permission`, speaks JSON-RPC over its stdin and stdout, and keeps the deadline of every call by
 * killing the process group. A plugin cannot write on Kodel's own stdout (it has none of it), cannot
 * crash the caller (a dead process only fails its calls) and cannot outlive its deadline.
 *
 * A plugin (part 3 of the plugin api) runs on Node 25+ under `--permission` without `--allow-net` (no network,
 * no programs, no workers, no addons), always in the node's sandbox, with only `BASE_ENV`. Its network goes through
 * the node (`host.fetch`, `plugins/fetch.ts`). Every call carries an id the node issued and bound to the plugin, the
 * project and the run; a host method names it, and the node answers only for a call that is still going.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { cp, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { KodelError, type ProcessSandbox } from "@kodel-ai/pipeline-core";
import {
  type CallCtxWire,
  type CallEffects,
  checkPermission,
  type InitializeParams,
  type InitializeResult,
  MAX_HOST_CALLS,
  type PermissionRequest,
  PLUGIN_API,
  PLUGIN_FETCH_LIMITS,
  PLUGIN_PROTOCOL,
  PLUGIN_RUNTIME_LIMITS,
  type PluginManifest,
  type PluginPermissions,
  PROTOCOL_LIMITS,
  type ProcessRole,
  type ProjectWire,
  parsePluginLine,
  pluginErrorCode,
  type RpcError,
  type RpcPluginRequest,
  RUN_HOST_PREFIX,
  RUNTIME_HOST_METHODS,
  roleRights,
  runMethodAllowed,
  SIDECAR_LIMITS,
} from "@kodel-ai/pipeline-core/plugins";
import { killTree } from "../command";
import { resolveProgram } from "../sandbox/programs";
import { SIDECAR_HOLDERS, sweepSidecarAreas } from "../sandbox/sweep";
import type { PluginAuth } from "./auth";
import { GITHUB_API_ENV } from "./bundled";
import { type NodeFetchDeps, nodeFetch } from "./fetch";

/**
 * The oldest Node that runs a plugin: the first whose `--permission` closes the network (without `--allow-net`), so
 * the node's `fetch` is the plugin's only way out (decision 2 of the plugin api).
 */
export const MIN_NODE = [25, 0] as const;

/**
 * What a plugin may reach: its `permissions`, enforced where the node makes its requests. `extraHosts` are entries the
 * node itself adds (the API the bundled GitHub plugin is pointed at in tests, `KODEL_GITHUB_API`).
 */
export function permissionsOf(
  manifest: PluginManifest,
  extraHosts: readonly string[] = [],
): PluginPermissions {
  // The entries the node adds itself (the fake GitHub of kodel's own tests, for the bundled plugin only).
  if (extraHosts.length === 0) return manifest.permissions ?? {};
  const own = manifest.permissions ?? {};
  return { ...own, network: [...(own.network ?? []), ...extraHosts.map((host) => ({ host }))] };
}

/** A url as an entry of `network`: `http://127.0.0.1:8080`, `https://api.example.com`; undefined when not a url. */
export function hostEntryOf(url: string | undefined): string | undefined {
  if (url === undefined || url === "") return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.port === "" ? u.hostname : `${u.protocol}//${u.host}`;
  } catch {
    return undefined;
  }
}

/** The variables of the caller a plugin process gets: no other (its secrets are options, never the environment). */
export const BASE_ENV = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TZ",
  "SYSTEMROOT",
  "USERPROFILE",
];

export interface NodeInfo {
  path: string;
  version: string;
}

const nodeCache = new Map<string, NodeInfo>();

/**
 * The Node that runs plugins: `KODEL_NODE`, else `node` on `PATH`; refused when missing or older than `MIN_NODE` (the
 * refusal says which Node to install).
 */
export function findNode(
  env: NodeJS.ProcessEnv = process.env,
  min: readonly [number, number] = MIN_NODE,
): NodeInfo {
  const path = env.KODEL_NODE || "node";
  const cached = nodeCache.get(path);
  if (cached) {
    checkNodeVersion(cached, min);
    return cached;
  }
  let version: string;
  try {
    version = execFileSync(path, ["--version"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
      env,
    }).trim();
  } catch {
    throw new KodelError(
      "PLUGIN_FAILED",
      `no Node to run plugins: "${path}" cannot be started (set KODEL_NODE to a node of ${MIN_NODE.join(".")} or later)`,
      undefined,
      { plugin: null },
    );
  }
  const info = { path, version };
  nodeCache.set(path, info);
  checkNodeVersion(info, min);
  return info;
}

/**
 * The Node `kodel plugin test` runs a plugin on: its requests are answered by the test, never sent, so it does not need
 * the Node whose `--permission` closes the network.
 */
export const MIN_NODE_TEST = [22, 18] as const;

function checkNodeVersion(node: NodeInfo, min: readonly [number, number]): void {
  const m = /^v(\d+)\.(\d+)\./.exec(node.version);
  const major = Number(m?.[1] ?? 0);
  const minor = Number(m?.[2] ?? 0);
  if (major > min[0] || (major === min[0] && minor >= min[1])) return;
  throw new KodelError(
    "PLUGIN_FAILED",
    min[0] >= MIN_NODE[0]
      ? `plugins need Node ${min[0]} or later, whose --permission closes their network; "${node.path}" is ${node.version}: install Node ${min[0]}+ and put it on PATH or in KODEL_NODE`
      : `plugins need Node ${min.join(".")} or later; "${node.path}" is ${node.version}`,
    undefined,
    { plugin: null, node: node.version, need: min.join(".") },
  );
}

/** What a call of the node is bound to while it goes: a host method that names its id acts for exactly this. */
export interface CallBinding {
  id: string;
  plugin: string;
  project: string;
  /** The role of the process the call is made in. */
  role: ProcessRole;
  /**
   * The call may change nothing of a run (a view's call, `refresh`): every method that writes the working copy, runs
   * a command in it or pushes is refused, whatever the plugin's permissions say.
   */
  readOnly: boolean;
  /** The agent's session the call is made for (a sidecar's). */
  agentSession?: string;
  /** The codes of Kodel's errors the node answered this call's requests with: only these may come back from it. */
  given?: Set<string>;
  /**
   * What the call sets while it goes (`ctx.facts.set`, `ctx.step.status`, `ctx.run.status`): told to whoever made the
   * call, who knows its step and journals it. Absent: dropped (a call outside a step).
   */
  onNotice?: (notice: PluginNotice) => void;
  /** The run and the step the call is made on (a hook or a check of the run may name no step). */
  run?: CallRun;
  signal: AbortSignal;
  /**
   * What the call did outside, as the node sees it (`plugin_call` of the run's journal): the methods of its requests,
   * and whether it wrote or pushed (the `host.run.*` methods mark these). Present when the caller asked for it.
   */
  effects?: CallEffects;
}

/** What a call of a plugin sets while it goes, as its notification said it (checked by the one told). */
export type PluginNotice =
  | { kind: "facts"; key: unknown; value: unknown }
  | { kind: "status"; of: "step" | "run"; text: unknown };

/** The notifications of a call, by their method. */
const NOTICES: Record<string, (p: Record<string, unknown>) => PluginNotice> = {
  "host.facts.set": (p) => ({ kind: "facts", key: p.key, value: p.value }),
  "host.step.status": (p) => ({ kind: "status", of: "step", text: p.text }),
  "host.run.status": (p) => ({ kind: "status", of: "run", text: p.text }),
};

/** The run a call of the node is made in: its id, the attempt and the step. */
export interface CallRun {
  id: string;
  attempt: number;
  step?: string;
}

/** A host method a later part serves (`host.run.read`, `host.tools.changed`, …): params as the plugin sent them. */
export type HostMethodHandler = (
  params: Record<string, unknown>,
  call: CallBinding,
) => Promise<unknown>;

/** An error a plugin answered a call with: its own code or a Kodel code it passed on. */
export class PluginCallError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
    readonly retryable?: boolean,
  ) {
    super(message);
    this.name = "PluginCallError";
  }
}

export interface PluginProcessOptions {
  plugin: string;
  /** What the plugin may reach (its `permissions`, as the person cut them down). Nothing is allowed when absent. */
  permissions?: PluginPermissions;
  /** The project the process serves (one process per plugin and project). */
  project?: ProjectWire;
  /** The version of this kodel, given to the plugin in `initialize`. */
  kodel?: string;
  /**
   * The role of the process (`host.role`): which calls it serves and what they may do (`roleRights`). Every call it
   * makes is bound to it; `views` binds them read only. `tools` when absent.
   */
  role?: ProcessRole;
  /** The node's sign-ins (part 2); without them a sign-in is refused (`PLUGIN_UNSUPPORTED`). */
  auth?: PluginAuth;
  /**
   * A sidecar (role `sidecar`): the process beside an agent's session. Its area is its own for that session (never the
   * agent's working copy), it runs without Node's `--permission` (it starts programs, a browser; the sandbox is its
   * fence), with the limits of a sidecar, and `host.place` tells it where things are: `tmpDir` is made here, private to
   * it and removed when it ends.
   */
  sidecar?: {
    /** The agent's session it serves: one area and one process per session. */
    session: string;
    /**
     * The node's state base: a sandboxed sidecar's area is kept there (`sidecars/`), closed to every agent's sandbox,
     * so its profile and what a person types in it are never an agent's to read.
     */
    stateBase: string;
    /** Its install (`place.installDir`), opened to it read only; absent: it has none. */
    install?: string;
    /** In the `docker` sandbox: its image, pinned by its digest (`sidecar.sandbox.docker.image`). */
    image?: string;
    place: {
      agentSession: string;
      workspaceDir: string;
      outputDir: string;
      installDir: string;
      proxy: { http: string; https: string } | null;
      scope?: "workspace";
    };
  };
  /** Host methods of later parts, by name (`host.run.read`, `host.tools.changed`). */
  hostMethods?: Readonly<Record<string, HostMethodHandler>>;
  /**
   * What a sidecar's screen reports (`host.screen.frame`, `pages`, `dialog`, `busy`): notifications of the process, not
   * of a call. Only a sidecar with the permission `screen` has a screen (`host.screen`).
   */
  onScreen?: (method: string, params: Record<string, unknown>) => void;
  /** For tests of the network: a resolver, the node's ports and addresses, a proxy's environment, a test CA. */
  network?: Partial<Pick<NodeFetchDeps, "lookup" | "nodePorts" | "localAddresses" | "env" | "ca">>;
  /**
   * The node's sandbox (a plugin always runs in one): the process works in an area of its own under the temporary folder
   * (a copy of its code and of the host script, its `storageDir`), since the sandbox opens no folder of the state base.
   * `mode: "none"` (the person turned the sandbox off) runs it as it is.
   */
  sandbox?: ProcessSandbox;
  /** The environment `findNode` reads (`KODEL_NODE`, `PATH`). */
  nodeEnv?: NodeJS.ProcessEnv;
  /** The host script (`kodel-plugin-host.js`, or `plugin-host.ts` in development). */
  hostScript: string;
  /** The verified copy of the plugin: the only code the process may read. */
  root: string;
  /** The entry module, absolute, inside `root`. */
  entry: string;
  /** The plugin's own writable folder. */
  storageDir: string;
  /** The defaults of the manifest's options (`optionDefaultsOf`): no internal address through a default. */
  optionDefaults?: Readonly<Record<string, unknown>>;
  /** False when the options come from an agent (a try): no option leads to an internal address. */
  internalByOption?: boolean;
  /** Variables the node itself gives the process: only the fake GitHub API of kodel's own tests (`GITHUB_API_ENV`). */
  env?: Record<string, string>;
  options: Record<string, unknown>;
  /** The surfaces the manifest declares. */
  surfaces: string[];
  /** The surfaces this process serves, of those; all of them when absent. */
  serve?: string[];
  /** The tools the manifest declares (`tools` surface): the process serves these and no other (TASK-YX58). */
  tools?: string[];
  /** The checks and the steps the manifest declares, which the plugin must handle and define. */
  checks?: string[];
  steps?: string[];
  /** Of `steps`, those this kodel turned off: the plugin may define them, nothing calls them. */
  stepsOff?: string[];
  /** The prefix of the task source the plugin serves (`ABC` of `ABC-12`), which its keys must carry. */
  prefix?: string;
  node?: NodeInfo;
  /** Each line the plugin writes on stderr, already capped; the caller redacts and keeps it. */
  onLog?: (line: string) => void;
  /** Called once when the process ends, for whatever reason. */
  onExit?: (reason: string) => void;
  /**
   * The plugin asked the node to read its dynamic list again (`host.tools.changed()`, part 8). The node decides when:
   * the caller keeps the pace (at most once in `DYNAMIC_TOOLS_LIMITS.changedMs`). Absent: refused as unsupported.
   */
  onToolsChanged?: () => void;
  startTimeoutMs?: number;
  /** For tests: no `--permission` (Bun cannot run the host under it). */
  noPermission?: boolean;
  /**
   * What to start in place of the process (the node's sandbox around an untried plugin, TASK-M4CA); the process as it
   * is when absent. `--permission` stays inside it as a second fence.
   */
  wrap?: (spawn: {
    argv: string[];
    cwd: string;
    env: Record<string, string>;
    /** The Node it runs, for the sandbox to show (`SandboxSpawn.programs`). */
    programs: readonly string[];
  }) => {
    argv: string[];
    cwd: string;
    env: Record<string, string>;
  };
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

/** A body of `fetch` in parts, as the plugin sends it or reads it (a protocol line carries 4 MB at most). */
interface Blob {
  call: string;
  parts: Buffer[];
  size: number;
  at: number;
}

/**
 * The most bytes of bodies a process may keep with the node at once (its requests' and its responses' together), and
 * how long one is kept: a body is memory of the node, which a plugin must not be able to fill.
 */
const BLOBS_MAX_BYTES =
  PLUGIN_FETCH_LIMITS.responseBytes * (PLUGIN_RUNTIME_LIMITS.concurrentFetch + 2);
const BLOB_TTL_MS = PLUGIN_RUNTIME_LIMITS.toolMaxMs;

/** How long a plugin may take to answer a call it was told to cancel before its process is ended. */
const CANCEL_GRACE_MS = 10_000;

const failed = (plugin: string, message: string, extra: Record<string, unknown> = {}) =>
  new KodelError("PLUGIN_FAILED", `plugin "${plugin}": ${message}`, undefined, {
    plugin,
    ...extra,
  });

/** A started plugin process. `start` resolves once `initialize` answered. */
export class PluginProcess {
  private child: ChildProcess | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private ended: string | undefined;
  private hostCalls = 0;
  private endedNow: () => void = () => {};
  /** Settled when the process has ended, whichever way. */
  readonly exited: Promise<void> = new Promise((done) => {
    this.endedNow = done;
  });
  /** The calls of the node now going, by the id it issued; a host method acts only for one of these. */
  private readonly bindings = new Map<string, CallBinding & { abort: AbortController }>();
  /** The plugin's own requests to the node in flight that can be cancelled (`host.cancel`), by their id. */
  private readonly hostAborts = new Map<string, AbortController>();
  private readonly blobs = new Map<string, Blob>();
  private fetches = 0;
  /** Calls waiting for one of the `concurrentCalls` places. */
  private readonly queue: (() => void)[] = [];
  private running = 0;
  /** Calls the node gave up on (their deadline) that the plugin has not answered yet. */
  private readonly abandoned = new Map<number, NodeJS.Timeout>();
  /** The area of a sandboxed process, released when it ends. */
  private area: string | undefined;
  private releaseArea: ((sandbox: ProcessSandbox) => Promise<void>) | undefined;
  /** A sidecar's private folder (`place.tmpDir`), removed when it ends. */
  private tmpDir: string | undefined;
  provides: InitializeResult["provides"] = {};

  constructor(private readonly o: PluginProcessOptions) {}

  get alive(): boolean {
    return this.child !== undefined && this.ended === undefined;
  }

  /** Calls of the node to this process now going or waiting (the pool drains a process to none). */
  get busy(): number {
    return this.pending.size + this.queue.length;
  }

  async start(): Promise<void> {
    const o = this.o;
    // A sidecar in its own image (docker) runs that image's Node: the node's own is not asked for.
    const inImage = o.sidecar?.image !== undefined && o.sandbox?.mode === "docker";
    const node: NodeInfo = inImage
      ? { path: "node", version: "image" }
      : (o.node ?? findNode(o.nodeEnv ?? process.env));
    if (o.node !== undefined) checkNodeVersion(o.node, MIN_NODE);
    if (o.sandbox === undefined && !o.noPermission) {
      throw new KodelError(
        "PLUGIN_FAILED",
        `plugin "${o.plugin}" runs only in the node's sandbox, and none was given`,
        undefined,
        { plugin: o.plugin },
      );
    }
    const env: Record<string, string> = {};
    for (const name of BASE_ENV) {
      const v = process.env[name];
      if (v !== undefined) env[name] = v;
    }
    // A plugin gets no variable of its own: its secrets are options (part 2), never the environment. The one exception
    // is the fake GitHub of kodel's own tests, which only the bundled plugin is given (`code-host.ts`).
    const github = o.env?.[GITHUB_API_ENV];
    if (github !== undefined) env[GITHUB_API_ENV] = github;
    // The permission model compares real paths (a temporary folder on macOS is behind a symlink).
    const real = (path: string): string => {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    };
    // The Node a sandbox is asked to show (`programs`): a Node in ~/.local or of nvm is hidden on Linux. The argv keeps
    // `node.path`: the docker sandbox finds `node` in its image, and `disk` starts a hidden one where it shows it.
    const program = resolveProgram(node.path, (o.nodeEnv ?? process.env).PATH) ?? node.path;
    let root = real(o.root);
    let hostScript = real(o.hostScript);
    let storage = real(o.storageDir);
    let entry = real(o.entry);
    const sandbox = o.sandbox !== undefined && o.sandbox.mode !== "none" ? o.sandbox : undefined;
    if (sandbox !== undefined) {
      const area = await pluginArea({
        plugin: o.plugin,
        // A sidecar's area is its session's: two sessions of one project never share a browser's profile.
        project:
          o.sidecar === undefined
            ? (o.project?.id ?? "")
            : `${o.project?.id ?? ""}#sidecar:${o.sidecar.session}`,
        ...(o.sidecar === undefined ? {} : { base: await sidecarAreasOf(o.sidecar.stateBase) }),
        root,
        hostScript,
      });
      this.area = area.area;
      this.releaseArea = area.release;
      root = area.root;
      entry = join(area.root, relative(real(o.root), entry));
      hostScript = area.hostScript;
      storage = area.storageDir;
    } else {
      await trimStorage(storage);
    }
    let tmpDir: string | undefined;
    if (o.sidecar !== undefined) {
      tmpDir = join(storage, `sidecar-${randomUUID()}`);
      await mkdir(tmpDir, { recursive: true, mode: 0o700 });
      this.tmpDir = tmpDir;
    }
    // A sidecar starts programs (a browser), which `--permission` would refuse: the sandbox around it is its fence.
    const args =
      o.noPermission || o.sidecar !== undefined
        ? []
        : [
            "--permission",
            `--allow-fs-read=${root}`,
            `--allow-fs-read=${hostScript}`,
            `--allow-fs-read=${storage}`,
            `--allow-fs-write=${storage}`,
          ];
    args.push(`--max-old-space-size=${PLUGIN_RUNTIME_LIMITS.memoryMb}`);
    args.push("--disable-warning=ExperimentalWarning", hostScript, entry, storage);
    const plain = {
      argv: [inImage ? "node" : node.path, ...args],
      cwd: root,
      env,
      programs: inImage ? [] : [program],
    };
    const boxed = (sandbox !== undefined && this.area !== undefined) || o.wrap !== undefined;
    let initialized = false;
    let started: { argv: string[]; cwd: string; env: Record<string, string> };
    try {
      started =
        sandbox !== undefined && this.area !== undefined
          ? sandbox.wrap({
              ...plain,
              area: this.area,
              ...(o.sidecar?.install === undefined ? {} : { installs: [real(o.sidecar.install)] }),
              ...(o.sidecar?.image === undefined || sandbox.mode !== "docker"
                ? {}
                : {
                    sidecar: {
                      image: o.sidecar.image,
                      agentArea: o.sidecar.place.workspaceDir,
                      workspace: o.sidecar.place.workspaceDir,
                    },
                  }),
            })
          : o.wrap === undefined
            ? plain
            : o.wrap(plain);
    } catch (error) {
      if (sandbox !== undefined) await this.releaseArea?.(sandbox);
      this.releaseArea = undefined;
      throw error;
    }
    const child = spawn(started.argv[0] as string, started.argv.slice(1), {
      cwd: started.cwd,
      env: started.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.child = child;
    // An idle plugin does not keep a one-shot command alive; a call in flight does (`hold`).
    this.release();
    child.on("error", (e) => this.end(`it cannot be started: ${e.message}`));
    child.on("exit", (code, signal) =>
      this.end(
        signal
          ? `it was ended by ${signal}`
          : boxed && !initialized && (code === 126 || code === 127)
            ? `it exited with code ${code} before it answered: the node's sandbox may not have been able to run "${program}" (it, or a file it loads, is not visible there; the node binary itself is shown, but not what a shim or a launcher script such as asdf's, Volta's or mise's starts: set KODEL_NODE to the node binary itself)`
            : `it exited with code ${code}`,
      ),
    );
    child.stdin?.on("error", () => {});
    // Lines are cut by the node itself: a plugin that writes without a newline must not fill the node's memory.
    splitLines(child.stdout as NodeJS.ReadableStream, PROTOCOL_LIMITS.lineBytes, (line) => {
      if (line === undefined)
        this.kill("it wrote a line on stdout longer than the protocol allows");
      else this.onLine(line);
    });
    splitLines(child.stderr as NodeJS.ReadableStream, 4_000, (line, cut) => {
      if (line !== undefined) o.onLog?.(line);
      else if (cut !== undefined) o.onLog?.(cut);
    });
    let result: InitializeResult | undefined;
    const params: InitializeParams & { inline_bytes: number } = {
      protocol: PLUGIN_PROTOCOL,
      api: PLUGIN_API,
      kodel: o.kodel ?? "0.0.0",
      role: o.role ?? "tools",
      limits:
        o.sidecar === undefined
          ? PLUGIN_RUNTIME_LIMITS
          : { ...PLUGIN_RUNTIME_LIMITS, ...SIDECAR_LIMITS },
      options: o.options,
      surfaces: o.surfaces,
      ...(o.serve === undefined ? {} : { serve: o.serve }),
      ...(o.tools === undefined ? {} : { tools: o.tools }),
      ...(o.checks === undefined ? {} : { checks: o.checks }),
      ...(o.steps === undefined ? {} : { steps: o.steps }),
      ...(o.stepsOff === undefined ? {} : { steps_off: o.stepsOff }),
      project: o.project ?? { id: "", repos: [] },
      inline_bytes: PLUGIN_FETCH_LIMITS.inlineBytes,
      ...(o.prefix === undefined ? {} : { prefix: o.prefix }),
      ...(o.sidecar === undefined
        ? {}
        : { place: { ...o.sidecar.place, tmpDir: tmpDir as string, pluginDir: root } }),
      ...(this.screenOn() ? { screen: true } : {}),
    };
    try {
      result = (await this.request(
        "initialize",
        params,
        o.startTimeoutMs ??
          (o.sidecar === undefined
            ? PLUGIN_RUNTIME_LIMITS.setupMs
            : SIDECAR_LIMITS.start_s * 1000) + PROTOCOL_LIMITS.startMs,
      )) as InitializeResult | undefined;
      initialized = true;
    } catch (error) {
      // A plugin that refused to start is ended here: its caller keeps no handle on it, and a process left
      // running would be started again by the next call, one more each time.
      this.kill(`it did not start: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
    const protocol = (result as { protocol?: unknown } | undefined)?.protocol;
    if (protocol !== PLUGIN_PROTOCOL) {
      this.kill("it answered initialize with a protocol this kodel does not speak");
      throw new KodelError(
        "PLUGIN_API_UNSUPPORTED",
        `plugin "${o.plugin}" answered with protocol ${String(protocol)}; this kodel speaks ${PLUGIN_PROTOCOL}`,
        undefined,
        { plugin: o.plugin, protocol, supported: [PLUGIN_PROTOCOL] },
      );
    }
    this.provides = result?.provides ?? {};
  }

  /**
   * One call of a plugin (`tools.call`, `tasks.<m>`, `code.<m>`): the node issues its id and binds it to the
   * plugin, the project and the run, sends it with the call's `ctx`, and forgets it when the call ends. At most
   * `concurrentCalls` go at once; the rest wait their turn. Past `timeoutMs` the call fails with `PLUGIN_TIMEOUT` and
   * its `ctx.signal` fires; a plugin that does not let go of it soon after loses its process. A failure the plugin
   * answers is a `PluginCallError` with its code; the process going away is `PLUGIN_FAILED`.
   */
  async call(
    method: string,
    params: Record<string, unknown>,
    o: {
      timeoutMs: number;
      signal?: AbortSignal;
      run?: CallRun;
      ctx?: CallCtxWire;
      /** Filled with what the call does outside while it lives (`CallBinding.effects`). */
      effects?: CallEffects;
      /** Told what the call sets while it goes (`CallBinding.onNotice`). */
      onNotice?: (notice: PluginNotice) => void;
      /** The agent's session the call is made for (a workspace's sidecar serves several). */
      agentSession?: string;
    },
  ): Promise<unknown> {
    await this.turn(o.signal);
    const id = `c_${randomUUID()}`;
    const abort = new AbortController();
    const role = this.o.role ?? "tools";
    const binding = {
      id,
      plugin: this.o.plugin,
      project: this.o.project?.id ?? "",
      role,
      readOnly: roleRights(role).readOnly,
      ...(o.run === undefined ? {} : { run: o.run }),
      ...(o.effects === undefined ? {} : { effects: o.effects }),
      ...(o.onNotice === undefined ? {} : { onNotice: o.onNotice }),
      ...(o.agentSession === undefined ? {} : { agentSession: o.agentSession }),
      given: new Set<string>(),
      signal: abort.signal,
      abort,
    };
    this.bindings.set(id, binding);
    const onAbort = () => abort.abort();
    o.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await this.request(
        method,
        { call: id, ...params, ctx: o.ctx ?? {} },
        o.timeoutMs,
        o.signal,
        {
          softDeadline: true,
        },
      );
    } catch (e) {
      // A code of the node (`PLUGIN_*`) comes back from a plugin only when the node gave it that error in this call:
      // a plugin never claims to be untrusted, signed out or the node's own limit.
      if (
        e instanceof PluginCallError &&
        e.code.startsWith("PLUGIN_") &&
        e.code !== "PLUGIN_FAILED" &&
        binding.given?.has(e.code) !== true
      ) {
        throw new PluginCallError("PLUGIN_FAILED", e.message, e.details, e.retryable);
      }
      throw e;
    } finally {
      o.signal?.removeEventListener("abort", onAbort);
      abort.abort();
      this.bindings.delete(id);
      for (const [key, blob] of this.blobs) if (blob.call === id) this.blobs.delete(key);
      this.running -= 1;
      this.next();
    }
  }

  /** Start a waiting call if the plugin has room for it. */
  private next(): void {
    if (this.working() < PLUGIN_RUNTIME_LIMITS.concurrentCalls) this.queue.shift()?.();
  }

  /** Calls the plugin still works on: those running, and those given up on that are in their grace. */
  private working(): number {
    return this.running + this.abandoned.size;
  }

  private turn(signal?: AbortSignal): Promise<void> {
    if (!signal?.aborted && this.working() < PLUGIN_RUNTIME_LIMITS.concurrentCalls) {
      this.running += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const go = () => {
        signal?.removeEventListener("abort", gone);
        this.running += 1;
        resolve();
      };
      const gone = () => {
        const i = this.queue.indexOf(go);
        if (i >= 0) this.queue.splice(i, 1);
        reject(
          new KodelError(
            "PLUGIN_CANCELLED",
            `plugin "${this.o.plugin}": the call was cancelled`,
            undefined,
            {
              plugin: this.o.plugin,
            },
          ),
        );
      };
      if (signal?.aborted) return gone();
      signal?.addEventListener("abort", gone, { once: true });
      this.queue.push(go);
    });
  }

  /**
   * One message of the protocol. Past `timeoutMs` the process is killed and every call in flight fails: a plugin that
   * does not answer in time cannot be trusted to answer the next one either.
   */
  private request(
    method: string,
    params: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
    how: { softDeadline?: boolean } = {},
  ): Promise<unknown> {
    if (this.ended !== undefined) return Promise.reject(failed(this.o.plugin, this.ended));
    const child = this.child;
    if (!child?.stdin) return Promise.reject(failed(this.o.plugin, "it is not started"));
    const plugin = this.o.plugin;
    // A call cancelled before it went out never reaches the plugin.
    if (signal?.aborted) {
      return Promise.reject(
        how.softDeadline
          ? new KodelError(
              "PLUGIN_CANCELLED",
              `plugin "${plugin}": ${method} was cancelled`,
              undefined,
              {
                plugin,
              },
            )
          : failed(plugin, `${method} was cancelled`),
      );
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      // A call with a soft deadline past it is cancelled, not the whole process: the plugin gets a grace to let go.
      const timer = setTimeout(() => {
        if (!how.softDeadline) {
          this.kill(`${method} did not answer within ${Math.round(timeoutMs / 1000)} s`);
          return;
        }
        giveUp(
          new KodelError(
            "PLUGIN_TIMEOUT",
            `plugin "${plugin}": ${method} did not answer within ${Math.round(timeoutMs / 1000)} s`,
            undefined,
            { plugin },
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      const giveUp = (error: Error) => {
        this.notify("$/cancel", { id });
        const p = this.pending.get(id);
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(id);
        if (how.softDeadline) {
          const grace = setTimeout(() => {
            this.kill(`it kept working on ${method} after it was cancelled`);
          }, CANCEL_GRACE_MS);
          grace.unref?.();
          this.abandoned.set(id, grace);
        }
        p.reject(error);
      };
      const cancel = () =>
        giveUp(
          how.softDeadline
            ? new KodelError(
                "PLUGIN_CANCELLED",
                `plugin "${plugin}": ${method} was cancelled`,
                undefined,
                {
                  plugin,
                },
              )
            : failed(plugin, `${method} was cancelled`),
        );
      // A long-lived signal (a session's) outlives many calls: each call takes its listener away when it settles.
      const settled = () => signal?.removeEventListener("abort", cancel);
      this.pending.set(id, {
        resolve: (v) => {
          settled();
          resolve(v);
          this.release();
        },
        reject: (e) => {
          settled();
          reject(e);
          this.release();
        },
        timer,
        method,
      });
      this.hold();
      // The request goes out before any cancel of it can: a cancel the plugin gets first names an id it does not know.
      child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  private handles(): { ref?: () => void; unref?: () => void }[] {
    const c = this.child;
    if (!c) return [];
    return [c, c.stdin, c.stdout, c.stderr] as unknown as {
      ref?: () => void;
      unref?: () => void;
    }[];
  }

  private hold(): void {
    for (const h of this.handles()) h?.ref?.();
  }

  private release(): void {
    if (this.pending.size > 0) return;
    for (const h of this.handles()) h?.unref?.();
  }

  /** Whether the process serves a screen: a sidecar whose permission `screen` the person left on. */
  screenOn(): boolean {
    return this.o.role === "sidecar" && this.o.permissions?.screen === true;
  }

  /** A notification to the screen of a sidecar (`screen.cast`, `screen.input`, …); nothing for one with none. */
  screenNotify(method: string, params: unknown): void {
    if (!this.screenOn() || !method.startsWith("screen.")) return;
    this.notify(method, params);
  }

  private notify(method: string, params: unknown): void {
    if (this.ended !== undefined) return;
    this.child?.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  private onLine(line: string): void {
    const msg = parsePluginLine(line);
    if (msg === undefined) {
      this.kill("it wrote something on stdout that is not a protocol message");
      return;
    }
    if (!("id" in msg)) {
      // The plugin gave up on one of its requests (its fetch was aborted).
      if (msg.method === "host.cancel") {
        const target = (msg.params as { id?: unknown } | undefined)?.id;
        if (typeof target === "string") this.hostAborts.get(target)?.abort();
      }
      // `host.tools.changed()` may come at any time, outside a call too (a timer of the plugin): a notification.
      if (msg.method === "host.tools.changed") this.o.onToolsChanged?.();
      if (msg.method.startsWith("host.screen.") && this.screenOn()) {
        try {
          this.o.onScreen?.(msg.method, (msg.params ?? {}) as Record<string, unknown>);
        } catch {
          // The screen's own fault; the process goes on.
        }
        return;
      }
      // What a call sets: only for a call the node made and that still goes.
      const notice = NOTICES[msg.method];
      if (notice !== undefined) {
        const params = (msg.params ?? {}) as Record<string, unknown>;
        const binding =
          typeof params.call === "string" ? this.bindings.get(params.call) : undefined;
        if (binding?.onNotice !== undefined && !binding.readOnly) {
          try {
            binding.onNotice(notice(params));
          } catch {
            // The one told checks what it is told; a throw there is not the process's.
          }
        }
      }
      return;
    }
    if ("method" in msg) {
      void this.answerHost(msg);
      return;
    }
    const late = this.abandoned.get(msg.id);
    if (late !== undefined) {
      clearTimeout(late);
      this.abandoned.delete(msg.id);
      this.next();
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(msg.id);
    if ("error" in msg) p.reject(this.toCallError(p.method, msg.error));
    else p.resolve(msg.result);
  }

  private toCallError(method: string, e: RpcError): Error {
    if (method === "initialize") return this.startError(e);
    const data = e.data;
    return new PluginCallError(
      pluginErrorCode(data?.code),
      e.message,
      data?.details,
      typeof data?.retryable === "boolean" ? data.retryable : undefined,
    );
  }

  /** A call of the plugin to Kodel. A failure is an answer to the plugin, never a failure of Kodel's call. */
  private async answerHost(req: RpcPluginRequest): Promise<void> {
    const reply = (body: { result: unknown } | { error: RpcError }) => {
      if (this.ended !== undefined) return;
      this.child?.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, ...body })}\n`);
    };
    if (this.hostCalls >= MAX_HOST_CALLS) {
      this.kill(`it asked kodel more than ${MAX_HOST_CALLS} things at once`);
      return;
    }
    this.hostCalls += 1;
    try {
      reply({ result: await this.hostMethod(req) });
    } catch (e) {
      const wire = errorWire(e);
      const call = (req.params as { call?: unknown } | undefined)?.call;
      const binding = typeof call === "string" ? this.bindings.get(call) : undefined;
      if (binding !== undefined && typeof wire.data?.code === "string") {
        binding.given ??= new Set();
        binding.given.add(wire.data.code);
      }
      reply({ error: wire });
    } finally {
      this.hostCalls -= 1;
    }
  }

  /** The call a host method acts for: one the node issued and that is still going. */
  private bindingOf(params: Record<string, unknown>): CallBinding {
    const id = params.call;
    const binding = typeof id === "string" ? this.bindings.get(id) : undefined;
    if (binding === undefined) {
      throw new KodelError(
        "PLUGIN_CANCELLED",
        `plugin "${this.o.plugin}": the call ${typeof id === "string" ? id : "(none)"} is not going: kodel acts only inside a call it made`,
        undefined,
        { plugin: this.o.plugin },
      );
    }
    return binding;
  }

  /** A host method: what the plugin asks of the node, for the call it names. */
  private async hostMethod(req: RpcPluginRequest): Promise<unknown> {
    const params = (req.params ?? {}) as Record<string, unknown>;
    const plugin = this.o.plugin;
    const extra =
      this.o.hostMethods !== undefined && Object.hasOwn(this.o.hostMethods, req.method)
        ? this.o.hostMethods[req.method]
        : undefined;
    const known =
      (RUNTIME_HOST_METHODS as readonly string[]).includes(req.method) ||
      req.method.startsWith(RUN_HOST_PREFIX) ||
      extra !== undefined;
    if (!known) throw new RpcMethodNotFound(req.method);
    if (req.method === "host.permissions.check") {
      const check = checkPermission(this.o.permissions, params.request as PermissionRequest, {
        options: this.o.options,
      });
      const rule = check.decisions.find((d) => d.allowed)?.rule;
      return {
        allowed: check.allowed,
        reason: check.reason,
        ...(check.allowed && rule !== undefined ? { rule } : {}),
      };
    }
    if (req.method === "host.tools.changed" && extra === undefined) {
      if (this.o.onToolsChanged === undefined) throw unsupported(plugin, "dynamic tools");
      this.o.onToolsChanged();
      return null;
    }
    const call = this.bindingOf(params);
    if (req.method.startsWith(RUN_HOST_PREFIX) && !runMethodAllowed(call.role, req.method)) {
      throw new KodelError(
        "PLUGIN_PERMISSION_DENIED",
        `plugin "${plugin}": ${req.method.slice("host.".length)} is not allowed in a call of the ${call.role} process${call.readOnly ? ", which is read only" : ""}`,
        undefined,
        { plugin, role: call.role },
      );
    }
    // A file kept by reference (`ctx.attach` of a large one): its parts, put with this call, become its bytes.
    if (req.method === "host.attach") this.attachedBlob(params, call);
    if (extra !== undefined) return extra(params, call);
    switch (req.method) {
      case "host.fetch":
        return this.hostFetch(req.id, params, call);
      case "host.blob.put":
        return this.blobPut(params, call);
      case "host.blob.get":
        return this.blobGet(params, call);
      case "host.auth.status": {
        if (this.o.auth === undefined) throw unsupported(plugin, "sign-ins (ctx.auth)");
        return this.o.auth.status(plugin, call.project, String(params.name));
      }
      case "host.auth.token": {
        if (this.o.auth === undefined) throw unsupported(plugin, "sign-ins (ctx.auth)");
        const opts = params.opts;
        return {
          token: await this.o.auth.token(
            plugin,
            call.project,
            String(params.name),
            opts !== null && typeof opts === "object"
              ? (opts as Record<string, unknown>)
              : undefined,
          ),
        };
      }
      default:
        throw unsupported(
          plugin,
          req.method.startsWith(RUN_HOST_PREFIX)
            ? `the working copy of a run (ctx.run.${req.method.slice(RUN_HOST_PREFIX.length)})`
            : req.method,
        );
    }
  }

  /** Drop bodies kept past their time, and refuse one that would take the bodies of the process past the limit. */
  private roomForBlob(bytes: number): void {
    const now = Date.now();
    let total = bytes;
    for (const [key, blob] of this.blobs) {
      if (now - blob.at > BLOB_TTL_MS) this.blobs.delete(key);
      else total += blob.size;
    }
    if (total > BLOBS_MAX_BYTES) {
      throw new KodelError(
        "PLUGIN_RATE_LIMITED",
        `plugin "${this.o.plugin}": it keeps more than ${BLOBS_MAX_BYTES / 1024 / 1024} MB of bodies with kodel`,
        undefined,
        { plugin: this.o.plugin, limit: BLOBS_MAX_BYTES },
      );
    }
  }

  private blobPut(params: Record<string, unknown>, call: CallBinding): { blob: string } {
    const data = Buffer.from(typeof params.data === "string" ? params.data : "", "base64");
    let id = typeof params.blob === "string" ? params.blob : undefined;
    let blob = id === undefined ? undefined : this.blobs.get(id);
    if (id !== undefined && (blob === undefined || blob.call !== call.id)) {
      throw new KodelError(
        "PLUGIN_FAILED",
        `plugin "${this.o.plugin}": no such body ${id}`,
        undefined,
        {
          plugin: this.o.plugin,
        },
      );
    }
    this.roomForBlob(data.length);
    if (blob === undefined) {
      id = `b_${randomUUID()}`;
      blob = { call: call.id, parts: [], size: 0, at: Date.now() };
      this.blobs.set(id, blob);
    }
    blob.size += data.length;
    if (blob.size > PLUGIN_FETCH_LIMITS.requestBytes) {
      this.blobs.delete(id as string);
      throw new KodelError(
        "PLUGIN_RESPONSE_TOO_LARGE",
        `plugin "${this.o.plugin}": the body of a request is larger than ${PLUGIN_FETCH_LIMITS.requestBytes / 1024 / 1024} MB`,
        undefined,
        { plugin: this.o.plugin },
      );
    }
    blob.parts.push(data);
    return { blob: id as string };
  }

  /** `host.attach` with `{ $blob }`: the body this call put, taken (it is used once) as the file's bytes. */
  private attachedBlob(params: Record<string, unknown>, call: CallBinding): void {
    const file = params.file as { bytes?: unknown } | undefined;
    const ref = (file?.bytes as { $blob?: unknown } | undefined)?.$blob;
    if (file === undefined || typeof ref !== "string") return;
    const blob = this.blobs.get(ref);
    if (blob === undefined || blob.call !== call.id) {
      throw new KodelError(
        "PLUGIN_FAILED",
        `plugin "${this.o.plugin}": no such body ${ref}`,
        undefined,
        {
          plugin: this.o.plugin,
        },
      );
    }
    this.blobs.delete(ref);
    file.bytes = blob.parts.length === 1 ? (blob.parts[0] as Buffer) : Buffer.concat(blob.parts);
  }

  private blobGet(
    params: Record<string, unknown>,
    call: CallBinding,
  ): { data: string; next?: number } {
    const id = String(params.blob ?? "");
    const blob = this.blobs.get(id);
    if (blob === undefined || blob.call !== call.id) {
      throw new KodelError(
        "PLUGIN_FAILED",
        `plugin "${this.o.plugin}": no such body ${id}`,
        undefined,
        {
          plugin: this.o.plugin,
        },
      );
    }
    const all = blob.parts.length === 1 ? (blob.parts[0] as Buffer) : Buffer.concat(blob.parts);
    blob.parts = [all];
    const offset = Math.max(0, Number(params.offset ?? 0) || 0);
    const end = Math.min(all.length, offset + PLUGIN_FETCH_LIMITS.inlineBytes);
    const data = all.subarray(offset, end).toString("base64");
    if (end >= all.length) {
      this.blobs.delete(id);
      return { data };
    }
    return { data, next: end };
  }

  private async hostFetch(
    hostId: string,
    params: Record<string, unknown>,
    call: CallBinding,
  ): Promise<Record<string, unknown>> {
    const plugin = this.o.plugin;
    if (this.fetches >= PLUGIN_RUNTIME_LIMITS.concurrentFetch) {
      throw new KodelError(
        "PLUGIN_RATE_LIMITED",
        `plugin "${plugin}": more than ${PLUGIN_RUNTIME_LIMITS.concurrentFetch} requests at once`,
        undefined,
        { plugin, retry_after_s: 1 },
      );
    }
    let body: Buffer | undefined;
    if (typeof params.body_blob === "string") {
      const blob = this.blobs.get(params.body_blob);
      if (blob === undefined || blob.call !== call.id) {
        throw new KodelError(
          "PLUGIN_FAILED",
          `plugin "${plugin}": no such body ${params.body_blob}`,
          undefined,
          {
            plugin,
          },
        );
      }
      this.blobs.delete(params.body_blob);
      body = Buffer.concat(blob.parts);
    } else if (typeof params.body === "string") body = Buffer.from(params.body, "base64");
    const headers = (Array.isArray(params.headers) ? params.headers : []).filter(
      (h): h is [string, string] =>
        Array.isArray(h) && typeof h[0] === "string" && typeof h[1] === "string",
    );
    const redirect =
      params.redirect === "manual" || params.redirect === "error" ? params.redirect : "follow";
    const abort = new AbortController();
    // Marked before the request goes: a request that fails may still have reached its host.
    const method = (typeof params.method === "string" ? params.method : "GET").toUpperCase();
    if (call.effects !== undefined && !call.effects.methods.includes(method)) {
      call.effects.methods.push(method);
    }
    this.hostAborts.set(hostId, abort);
    this.fetches += 1;
    try {
      const n = this.o.network ?? {};
      const res = await nodeFetch(
        {
          url: String(params.url ?? ""),
          method: typeof params.method === "string" ? params.method : "GET",
          headers,
          ...(body === undefined ? {} : { body }),
          ...(typeof params.auth === "string" ? { auth: params.auth } : {}),
          redirect,
        },
        {
          plugin,
          project: call.project,
          permissions: this.o.permissions,
          options: this.o.options,
          ...(this.o.optionDefaults === undefined ? {} : { optionDefaults: this.o.optionDefaults }),
          ...(this.o.internalByOption === undefined
            ? {}
            : { internalByOption: this.o.internalByOption }),
          signal: AbortSignal.any([call.signal, abort.signal]),
          ...(this.o.auth === undefined ? {} : { auth: this.o.auth }),
          ...n,
        },
      );
      const out: Record<string, unknown> = {
        status: res.status,
        status_text: res.statusText,
        headers: res.headers,
        url: res.url,
        redirected: res.redirected,
        size: res.body.length,
      };
      if (res.body.length <= PLUGIN_FETCH_LIMITS.inlineBytes)
        out.body = res.body.toString("base64");
      else {
        // The call that asked may be gone by now: nobody would read the body.
        if (!this.bindings.has(call.id)) {
          throw new KodelError(
            "PLUGIN_CANCELLED",
            `plugin "${plugin}": the call ended`,
            undefined,
            {
              plugin,
            },
          );
        }
        this.roomForBlob(res.body.length);
        const id = `b_${randomUUID()}`;
        this.blobs.set(id, {
          call: call.id,
          parts: [res.body],
          size: res.body.length,
          at: Date.now(),
        });
        out.body_blob = id;
      }
      return out;
    } finally {
      this.fetches -= 1;
      this.hostAborts.delete(hostId);
    }
  }

  /** A refusal of `initialize`: the plugin did not start. */
  private startError(e: RpcError): KodelError {
    const plugin = this.o.plugin;
    return new KodelError(
      e.data?.code === "PLUGIN_INVALID" ? "PLUGIN_INVALID" : "PLUGIN_FAILED",
      `plugin "${plugin}" did not start: ${e.message}`,
      undefined,
      { plugin, issues: [e.message] },
    );
  }

  /** End the process and fail every call in flight. */
  kill(reason: string): void {
    const child = this.child;
    if (child && this.ended === undefined) {
      if (process.platform === "win32" || !child.pid) child.kill("SIGKILL");
      else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          killTree(child);
        }
      }
    }
    this.end(reason);
  }

  /** Close stdin and give the plugin a moment to end on its own. */
  async stop(graceMs = 1_000): Promise<void> {
    const child = this.child;
    if (!child || this.ended !== undefined) return;
    // Held while it ends, so a command that waits for it is not left with nothing to wait on.
    this.hold();
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        this.kill("it did not end after its input closed");
        resolve();
      }, graceMs);
      child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
      child.stdin?.end();
    });
  }

  private end(reason: string): void {
    if (this.ended !== undefined) return;
    this.ended = reason;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(failed(this.o.plugin, reason));
      this.pending.delete(id);
    }
    for (const timer of this.abandoned.values()) clearTimeout(timer);
    this.abandoned.clear();
    for (const b of this.bindings.values()) b.abort.abort();
    for (const a of this.hostAborts.values()) a.abort();
    this.blobs.clear();
    for (const go of this.queue.splice(0)) go();
    if (this.tmpDir !== undefined)
      void rm(this.tmpDir, { recursive: true, force: true }).catch(() => undefined);
    if (this.releaseArea !== undefined && this.o.sandbox !== undefined) {
      void this.releaseArea(this.o.sandbox).catch(() => undefined);
    }
    this.o.onExit?.(reason);
    this.endedNow();
  }
}

class RpcMethodNotFound extends Error {
  constructor(readonly method: string) {
    super(`${method} is not a method of kodel`);
  }
}

const unsupported = (plugin: string, what: string) =>
  new KodelError(
    "PLUGIN_UNSUPPORTED",
    `plugin "${plugin}": this kodel does not offer ${what} yet`,
    undefined,
    {
      plugin,
    },
  );

/** A failure of the node, as a plugin reads it: `{ code, message, details?, retryable? }`. */
function errorWire(e: unknown): RpcError {
  if (e instanceof RpcMethodNotFound) return { code: -32601, message: e.message };
  if (e instanceof KodelError) {
    const details = { ...(e.details ?? {}) } as Record<string, unknown>;
    delete details.plugin;
    return {
      code: -32000,
      message: e.message,
      data: {
        code: e.code,
        ...(Object.keys(details).length > 0 ? { details } : {}),
        ...(e.code === "PLUGIN_RATE_LIMITED" || e.code === "PLUGIN_TIMEOUT"
          ? { retryable: true }
          : {}),
      },
    };
  }
  return {
    code: -32000,
    message: e instanceof Error ? e.message : String(e),
    data: { code: "PLUGIN_FAILED" },
  };
}

/** Bytes a folder holds, all levels; stops counting past `limit`. */
async function folderSize(dir: string, limit: number): Promise<number> {
  let total = 0;
  const walk = async (d: string): Promise<void> => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (total > limit) return;
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) total += (await stat(p).catch(() => ({ size: 0 }))).size;
    }
  };
  await walk(dir);
  return total;
}

/** `storageDir` is a cache: past its limit it is emptied before the process starts. */
async function trimStorage(dir: string): Promise<void> {
  if (
    (await folderSize(dir, PLUGIN_RUNTIME_LIMITS.storageBytes)) > PLUGIN_RUNTIME_LIMITS.storageBytes
  ) {
    await rm(dir, { recursive: true, force: true });
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

/**
 * The area of a plugin process in the node's sandbox: `<tmp>/kodel-plugins/<plugin>-<hash of the project>`, outside the
 * state base and the home folder, which the sandbox closes. Every process of the plugin and project shares it (a new
 * one starts while the old one drains its calls; each surface may start its own): it keeps their `storageDir`, the
 * cache it is, and a folder of each process's own, `p-<random>`, with a fresh copy of the plugin's code and of the host
 * script, so nothing a process wrote there runs next time and no start pulls the code from under another process.
 * `release` takes the process's own folder away, and the area's sandbox state only when no process of this node holds
 * the area any longer.
 */
/** Where the areas of sidecars are made: `<state base>/sidecars` (`SIDECAR_AREAS` of the disk sandbox). */
async function sidecarAreasOf(stateBase: string): Promise<string> {
  const dir = join(stateBase, "sidecars");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // What a server killed before it stopped its sidecars left goes now, not only at the node's next sweep.
  try {
    sweepSidecarAreas(stateBase);
  } catch {
    // the node's sweep takes it later
  }
  return dir;
}

export async function pluginArea(input: {
  plugin: string;
  project: string;
  root: string;
  hostScript: string;
  base?: string;
}): Promise<{
  area: string;
  root: string;
  hostScript: string;
  storageDir: string;
  release: (sandbox: ProcessSandbox) => Promise<void>;
}> {
  const key = createHash("sha256").update(input.project).digest("hex").slice(0, 12);
  const parent = join(realpathSync(input.base ?? tmpdir()), "kodel-plugins");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await ownFolder(parent, true);
  const area = join(parent, `${input.plugin}-${key}`);
  await mkdir(area, { recursive: true, mode: 0o700 });
  // Inside a folder closed to others, being this user's own is enough.
  await ownFolder(area, false);
  const own = join(area, `p-${randomUUID()}`);
  const root = join(own, "code");
  const host = join(own, "host");
  const storageDir = join(area, "storage");
  await mkdir(own, { mode: 0o700 });
  // A sidecar's area says which process holds it: one a killed server left is swept (`sweepSidecarAreas`).
  if (input.base !== undefined) {
    await mkdir(join(area, SIDECAR_HOLDERS), { recursive: true, mode: 0o700 });
    await writeFile(join(area, SIDECAR_HOLDERS, String(process.pid)), "");
  }
  areaHolders.set(area, (areaHolders.get(area) ?? 0) + 1);
  let released = false;
  const release = async (sandbox: ProcessSandbox) => {
    if (released) return;
    released = true;
    await rm(own, { recursive: true, force: true }).catch(() => undefined);
    const left = (areaHolders.get(area) ?? 1) - 1;
    if (left > 0) {
      areaHolders.set(area, left);
      return;
    }
    areaHolders.delete(area);
    await sandbox.release(area).catch(() => undefined);
    // A sidecar's area is its session's: nothing of it is kept once the session's last process ends.
    if (input.base !== undefined)
      await rm(area, { recursive: true, force: true }).catch(() => undefined);
  };
  try {
    await cp(input.root, root, { recursive: true, dereference: false, verbatimSymlinks: true });
    await mkdir(host, { recursive: true, mode: 0o700 });
    // Named as the module it is: no package.json beside it says so.
    const hostScript = join(
      host,
      basename(input.hostScript).replace(/\.js$/, ".mjs").replace(/\.ts$/, ".mts"),
    );
    await writeFile(hostScript, await readFile(input.hostScript));
    // Another process of the plugin may be running on the storage: it is trimmed only when none is.
    if ((areaHolders.get(area) ?? 0) <= 1) await trimStorage(storageDir);
    else await mkdir(storageDir, { recursive: true, mode: 0o700 });
    return { area, root, hostScript, storageDir, release };
  } catch (error) {
    await rm(own, { recursive: true, force: true }).catch(() => undefined);
    const left = (areaHolders.get(area) ?? 1) - 1;
    if (left > 0) areaHolders.set(area, left);
    else areaHolders.delete(area);
    throw error;
  }
}

/** How many processes of this node work in each plugin area. */
const areaHolders = new Map<string, number>();

/**
 * A folder under the shared temporary folder is used only when it is this user's own and closed to everyone else: on
 * a machine of several users another one could have made it first, to swap the code a plugin runs.
 */
async function ownFolder(path: string, closed: boolean): Promise<void> {
  const st = await lstat(path);
  const uid = process.getuid?.();
  if (
    !st.isDirectory() ||
    (uid !== undefined && st.uid !== uid) ||
    (closed && (st.mode & 0o077) !== 0)
  ) {
    throw new KodelError(
      "PLUGIN_FAILED",
      `${path} is not a folder of this user's own, closed to others: kodel runs no plugin from it`,
    );
  }
}

/**
 * Calls `onLine` for each line of a stream, read in bytes so no line grows past `max`. A longer line is cut: `onLine`
 * gets `undefined` and its first `max` bytes as `cut`, and the rest of it up to its newline is dropped.
 */
function splitLines(
  stream: NodeJS.ReadableStream,
  max: number,
  onLine: (line: string | undefined, cut?: string) => void,
): void {
  let parts: Buffer[] = [];
  let size = 0;
  let dropping = false;
  stream.on("data", (chunk: Buffer) => {
    let from = 0;
    for (;;) {
      const eol = chunk.indexOf(10, from);
      const piece = chunk.subarray(from, eol < 0 ? chunk.length : eol);
      if (!dropping) {
        if (size + piece.length > max) {
          const head = Buffer.concat([...parts, piece]).subarray(0, max);
          parts = [];
          size = 0;
          dropping = true;
          onLine(undefined, head.toString("utf8"));
        } else {
          parts.push(piece);
          size += piece.length;
        }
      }
      if (eol < 0) return;
      if (!dropping) {
        let line = Buffer.concat(parts).toString("utf8");
        if (line.endsWith("\r")) line = line.slice(0, -1);
        onLine(line);
      }
      parts = [];
      size = 0;
      dropping = false;
      from = eol + 1;
    }
  });
  stream.on("end", () => {
    if (!dropping && size > 0) onLine(Buffer.concat(parts).toString("utf8"));
  });
}
