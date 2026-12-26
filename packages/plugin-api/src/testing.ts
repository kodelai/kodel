/**
 * `@kodel-ai/plugin-api/testing`: a plugin in the test's own process, without Kodel (section 14, "Unit tests"). The
 * options, the run and the network are fakes; every action is checked against the manifest's permissions with the
 * node's own code, and so are the handlers against the manifest. `kodel plugin test` runs a plugin through the same
 * host, in a process of its own.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkOptionsSchema,
  checkPermission as checkParsed,
  matchPath,
  type ObjectSchema,
  type PermissionRequest,
  type PluginManifest,
  parseManifest,
  validateOptions,
} from "@kodel-ai/pipeline-core/plugins/author";
import { isPluginError, PluginError } from "./errors";
import type { PermissionDecision } from "./permissions";
import { isAgentStep, isToolResult, toolResult } from "./step";
import type {
  AgentStep,
  AttachInput,
  CallContext,
  Caller,
  CheckContext,
  CheckFailure,
  CheckSpec,
  CheckState,
  DynamicTool,
  ExecResult,
  FetchedBase,
  KodelPlugin,
  Limits,
  ProjectContext,
  RefreshContext,
  RefreshOptions,
  RefreshResult,
  RichInput,
  RunCallOptions,
  RunContext,
  RunRepo,
  RunWorkspace,
  StepContext,
  StepFacts,
  ToolResult,
  TrackerContext,
} from "./types";

export { checkPermission } from "./permissions";

/** The limits of section 17. */
export const LIMITS: Limits = Object.freeze({
  tool_timeout_s: 60,
  tool_timeout_max_s: 600,
  check_timeout_s: 120,
  check_timeout_max_s: 1800,
  step_hook_s: 30,
  setup_s: 30,
  fetch_bytes: 10 * 1024 * 1024,
  facts_bytes: 256 * 1024,
  prompt_chars: 16_000,
  exec_s: 600,
  exec_output_bytes: 1024 * 1024,
  read_bytes: 10 * 1024 * 1024,
  calls: 8,
  fetches: 8,
  execs: 2,
  memory_mb: 512,
  storage_mb: 1024,
  log_mb: 10,
  dynamic_tools: 128,
  tool_name: 48,
});

/** The tracker's methods, the contract's names. */
const TRACKER_METHODS = [
  "resolveKey",
  "schema",
  "create",
  "get",
  "list",
  "update",
  "verify",
  "approve",
  "queryFields",
  "queryValues",
  "count",
];
const TRACKER_REQUIRED = ["resolveKey", "schema", "create", "get", "list", "update"];

/** How the working copy of a run is reached: replaces the in-memory one (the runner of `kodel plugin test`). */
export interface RunOps {
  read(path: string, o: RunCallOptions): Promise<string>;
  files(glob: string, o: RunCallOptions): Promise<string[]>;
  diff(o: RunCallOptions): Promise<string>;
  exec(argv: string[], o: RunCallOptions & { stdin?: string }): Promise<ExecResult>;
  write(path: string, text: string, o: RunCallOptions): Promise<void>;
  apply(patch: string, paths: string[], o: RunCallOptions): Promise<void>;
  push(o: RunCallOptions): Promise<{ pushed: string }>;
  head(o: RunCallOptions): Promise<{ head: string; clean: boolean }>;
  fetchBase(o: RunCallOptions): Promise<FetchedBase>;
}

/** The run of a test (`fixtures/run.json` of `kodel plugin test --run`, plus what the test gives). */
export interface TestRun {
  id?: string;
  task?: string;
  attempt?: number;
  round?: number;
  repos?: RunRepo[];
  step?: { slug?: string; kind?: string; settings?: Record<string, unknown> };
  /** Files are read from this folder (never written: writes stay in `host.writes`). */
  workdir?: string;
  /** `false`: the run has no working copy (a finished run): `ctx.run.workspace` is absent. */
  workspace?: false;
  /** Files of the working copy, by path; written files land here too. */
  files?: Record<string, string>;
  /** What `ctx.run.diff()` answers. */
  diff?: string;
  /** Runs a command; without it `ctx.run.exec` is refused. */
  exec?(argv: string[], o: RunCallOptions & { stdin?: string }): ExecResult | Promise<ExecResult>;
  ops?: Partial<RunOps>;
}

export interface TestHostOptions {
  /** The manifest as JSON (`import manifest from "../kodel-plugin.json" with { type: "json" }`) or its text. */
  manifest: unknown;
  /** The options, secrets included; checked against the manifest's schema, defaults filled in. */
  options?: Record<string, unknown>;
  project?: { id?: string; repos?: { name: string; remotes: string[] }[] };
  /** The run of every call, unless a call gives its own. */
  run?: TestRun;
  /** The network: every request the plugin makes that its permissions allow. Without it, none is answered. */
  fetch?(request: Request): Response | Promise<Response>;
  /** The state of each sign-in of `auth`. */
  auth?: Record<string, { signed_in?: boolean; token?: string; account?: string }>;
  /** The prefix of the task source (`ABC` of `ABC-12`). */
  prefix?: string;
  storageDir?: string;
  /** The plugin ships inside kodel: its id may be one kodel keeps for itself (`github`). For kodel's own tests. */
  bundled?: boolean;
  /** A request this answers `true` for passes without the `network` check (loopback in `kodel plugin test`). */
  allowRequest?(url: URL): boolean;
  /** Each decision on a permission, as it is made. */
  onPermission?(decision: TracedDecision): void;
  /** Each line of the plugin's log. */
  onLog?(line: string): void;
}

export interface TracedDecision extends PermissionDecision {
  /** What was asked, as one line. */
  asked: string;
}

export interface CheckOutcome {
  /** Exactly `passed === true` of the answer. */
  passed: boolean;
  reason?: string;
  facts?: unknown;
  details?: unknown;
  /** "Too early": Kodel asks again in `retry_after_s` (5 to 600 s). */
  pending?: true;
  retry_after_s?: number;
  waiting?: unknown;
  summary?: unknown;
  /** Fields Kodel does not read: passed over. */
  ignored: string[];
  /** What makes the answer not count: it is not an object, `facts` too large, ... */
  problems: string[];
  /** The answer as the plugin gave it. */
  raw: unknown;
}

export interface StepOutcome {
  /** No problem: Kodel would start the attempt. */
  ok: boolean;
  problems: string[];
  /** What the agent is told (`prompt`), or absent: the pipeline author's prompt. */
  prompt?: string;
  /** The checks of the attempt, params with their defaults; absent: the pipeline author's. */
  checks?: CheckSpec[];
  /** What the agent is told after a failed check, or absent: the checks' reasons. */
  onFail?: string;
}

export interface DynamicListed {
  name: string;
  /** The name as the plugin gave it, when Kodel changed it. */
  given?: string;
  description: string;
  input: unknown;
  read_only?: boolean;
}

export interface TestHost {
  readonly manifest: PluginManifest;
  /** The checked options, defaults filled in. */
  readonly options: Readonly<Record<string, unknown>>;
  /** A tool's call, by an agent unless `caller` says otherwise (`view`: a call of the plugin's page). */
  callTool(
    name: string,
    args?: Record<string, unknown>,
    o?: { run?: TestRun; caller?: Caller },
  ): Promise<unknown>;
  callCheck(
    name: string,
    params?: Record<string, unknown>,
    /** `check`: what the engine kept between its asks (`ctx.check`), for a check asked again; the first ask by default. */
    o?: { run?: TestRun; check?: Partial<CheckState> },
  ): Promise<CheckOutcome>;
  callStep(
    name: string,
    o?: {
      settings?: Record<string, unknown>;
      run?: TestRun;
      failures?: CheckFailure[];
      /** The checks the pipeline's author gave the step: with none, the hooks must give some. */
      pipelineChecks?: CheckSpec[];
    },
  ): Promise<StepOutcome>;
  /** The list `host.tools.dynamic` gives now, as Kodel takes it: names normalised, the refused ones apart. */
  dynamicTools(): Promise<{ tools: DynamicListed[]; refused: { name: string; reason: string }[] }>;
  callDynamicTool(name: string, args?: Record<string, unknown>): Promise<unknown>;
  /** One method of the tracker, with the call's `ctx`. */
  callTasks(method: string, ...args: unknown[]): Promise<unknown>;
  /** Whether the plugin provided a tracker. */
  readonly hasTracker: boolean;
  /** One method of the code host (`code`, Kodel's own plugins), with the call's `ctx`. */
  callCode(method: string, ...args: unknown[]): Promise<unknown>;
  /** Every request the plugin made, after the permission check, with the headers Kodel set. */
  readonly requests: Request[];
  readonly log: string[];
  readonly permissions: TracedDecision[];
  /** Files the plugin wrote in the run (`ctx.run.write`) and patches it applied. */
  readonly writes: Record<string, string>;
  readonly patches: string[];
  readonly pushes: string[];
  /** How many times the plugin called `host.tools.changed()`. */
  readonly changed: number;
  /** This plugin's facts of the step, as its calls set them (`ctx.facts.set`, a check's `facts`). */
  readonly facts: Readonly<Record<string, unknown>>;
  /** Every status the plugin set, in order. */
  readonly statuses: readonly { of: "step" | "run"; text: RichInput }[];
  /** Every file the plugin kept with the run (`ctx.attach`). */
  readonly attachments: readonly AttachInput[];
  /** Run the plugin's `host.refresh` for the step's facts now, as the node does while a run's screen is open. */
  refresh(o?: { run?: TestRun }): Promise<(RefreshResult | undefined)[]>;
  close(): void;
}

// ----------------------------------------------------------------------------------- global fetch

interface FetchRoute {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}
interface FetchState {
  original: typeof fetch;
  open: FetchRoute[];
  als: AsyncLocalStorage<FetchRoute>;
}
const FETCH_STATE = Symbol.for("kodel.plugin.testFetch");
const g = globalThis as unknown as Record<symbol, FetchState | undefined> & { fetch: typeof fetch };

/** A plugin calls the global `fetch`: each call goes to the host whose call it is in (or the latest one). */
function openFetch(route: FetchRoute): FetchState {
  let state = g[FETCH_STATE];
  if (state === undefined) {
    const s: FetchState = { original: g.fetch, open: [], als: new AsyncLocalStorage() };
    state = s;
    g[FETCH_STATE] = s;
    g.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const r = s.als.getStore() ?? s.open.at(-1);
      return r ? r.fetch(input, init) : s.original(input, init);
    }) as typeof fetch;
  }
  state.open.push(route);
  return state;
}

function closeFetch(route: FetchRoute): void {
  const state = g[FETCH_STATE];
  if (state === undefined) return;
  state.open = state.open.filter((r) => r !== route);
  if (state.open.length === 0) {
    g.fetch = state.original;
    g[FETCH_STATE] = undefined;
  }
}

// ----------------------------------------------------------------------------------- helpers

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const invalid = (message: string, issues?: string[]) =>
  new PluginError(
    "PLUGIN_INVALID",
    issues ? `${message}: ${issues.join("; ")}` : message,
    issues ? { details: { issues } } : {},
  );

async function within<T>(ms: number, what: string, work: () => Promise<T> | T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new PluginError("PLUGIN_TIMEOUT", `${what} did not answer in ${ms / 1000} s`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** A dynamic tool's name as Kodel gives it: `getUserById` -> `get_user_by_id`, `users.list` -> `users_list`. */
export function normalizeToolName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_0-9]+|_+$/g, "");
}

const GITHUB_HOSTS =
  /^(github\.com|api\.github\.com|uploads\.github\.com|[a-z0-9-]+\.githubusercontent\.com)$/;

/** The paths a unified diff touches. */
export function patchPaths(patch: string): string[] {
  const out = new Set<string>();
  for (const line of patch.split("\n")) {
    const m = /^(?:\+\+\+|---) (?:[ab]\/)?(.+)$/.exec(line.trimEnd());
    if (m?.[1] && m[1] !== "/dev/null") out.add(m[1]);
  }
  return [...out];
}

function walk(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walk(dir, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

// ----------------------------------------------------------------------------------- the host

/**
 * Start a plugin in this process with fake options, run and network. `setup` runs here; the handlers are checked
 * against the manifest as the node checks them at a start (`PLUGIN_INVALID` with every problem).
 */
export async function createTestHost(
  plugin: KodelPlugin<never> | KodelPlugin,
  o: TestHostOptions,
): Promise<TestHost> {
  const manifest = parseManifest(
    typeof o.manifest === "string" ? o.manifest : JSON.stringify(o.manifest),
    { bundled: o.bundled === true },
  );
  const checked = validateOptions(manifest.options, o.options ?? {});
  if (!checked.ok) throw invalid("the options do not fit the manifest", checked.issues);
  // A node keeps a required secret and waits for the person; a test host has no one to wait for, so it is given here.
  const missing = (manifest.options?.required ?? []).filter(
    (name) => checked.options[name] === undefined,
  );
  if (missing.length > 0) {
    throw invalid(
      "the options do not fit the manifest",
      missing.map((name) => `options.${name} is required`),
    );
  }
  const options = Object.freeze({ ...checked.options });
  const id = manifest.id;
  const project = Object.freeze({
    id: o.project?.id ?? "test",
    repos: Object.freeze((o.project?.repos ?? []).map((r) => Object.freeze({ ...r }))),
  });
  const ownStorage = o.storageDir === undefined;
  const storageDir = o.storageDir ?? mkdtempSync(join(tmpdir(), `kodel-test-${id}-`));

  const requests: Request[] = [];
  const log: string[] = [];
  const traced: TracedDecision[] = [];
  const writes: Record<string, string> = {};
  const patches: string[] = [];
  const pushes: string[] = [];
  let changed = 0;
  const stepFacts: Record<string, unknown> = {};
  const statuses: { of: "step" | "run"; text: RichInput }[] = [];
  const attachments: AttachInput[] = [];
  const refreshes: { opts: RefreshOptions; fn: (ctx: RefreshContext) => unknown }[] = [];

  const toolHandlers = new Map<string, (input: unknown, ctx: CallContext) => unknown>();
  const checkHandlers = new Map<string, (params: unknown, ctx: CallContext) => unknown>();
  const steps = new Map<string, AgentStep>();
  let dynamicFn: ((ctx: ProjectContext) => unknown) | undefined;
  let tracker: Record<string, unknown> | undefined;
  let codeHost: Record<string, unknown> | undefined;
  let dynamicCalls = new Map<string, DynamicTool>();
  let setupDone = false;

  const decide = (request: PermissionRequest, asked: string): TracedDecision => {
    const c = checkParsed(manifest.permissions, request, { options });
    const d = c.decisions[0] ?? { kind: "network" as const, allowed: false, reason: c.reason };
    const t: TracedDecision = { ...d, asked };
    traced.push(t);
    o.onPermission?.(t);
    return t;
  };
  const must = (request: PermissionRequest, asked: string, code = "PLUGIN_PERMISSION_DENIED") => {
    const d = decide(request, asked);
    if (!d.allowed) throw new PluginError(code, d.reason);
  };

  const authDecl = (name: string) => {
    const decl = manifest.auth?.find((a) => a.name === name);
    if (decl === undefined)
      throw invalid(
        `"${name}" is not a sign-in of the manifest (auth: ${(manifest.auth ?? []).map((a) => a.name).join(", ") || "none"})`,
      );
    return decl;
  };
  const auth = Object.freeze({
    async status(name: string) {
      authDecl(name);
      const s = o.auth?.[name];
      const signedIn = s?.signed_in ?? s?.token !== undefined;
      return { signed_in: signedIn, ...(s?.account === undefined ? {} : { account: s.account }) };
    },
    async token(name: string) {
      const decl = authDecl(name);
      if (decl.provider !== "oauth2") {
        throw new PluginError(
          "PLUGIN_PERMISSION_DENIED",
          `the token of "${name}" (${decl.provider}) is never handed to a plugin: fetch(url, { auth: "${name}" }) sets its header`,
        );
      }
      const token = o.auth?.[name]?.token;
      if (token === undefined)
        throw new PluginError("PLUGIN_SIGNED_OUT", `the person has not signed in to "${name}"`);
      return token;
    },
  });

  const route: FetchRoute = {
    async fetch(input, init) {
      const { auth: authName, ...rest } = (init ?? {}) as RequestInit & { auth?: string };
      const request = new Request(input as RequestInfo, rest);
      const url = new URL(request.url);
      if (o.allowRequest?.(url)) {
        const t: TracedDecision = {
          kind: "network",
          allowed: true,
          reason: `network ${url.host}: allowed by the test`,
          asked: `network ${request.method} ${url.href}`,
        };
        traced.push(t);
        o.onPermission?.(t);
      } else {
        must(
          { network: url.href },
          `network ${request.method} ${url.href}`,
          "PLUGIN_NETWORK_DENIED",
        );
      }
      if (authName !== undefined) {
        const decl = authDecl(authName);
        if (decl.provider === "github" && !GITHUB_HOSTS.test(url.hostname)) {
          throw new PluginError(
            "PLUGIN_PERMISSION_DENIED",
            `the GitHub sign-in goes to GitHub's hosts only, not ${url.hostname}`,
          );
        }
        const token = o.auth?.[authName]?.token;
        if (token === undefined)
          throw new PluginError(
            "PLUGIN_SIGNED_OUT",
            `the person has not signed in to "${authName}"`,
          );
        request.headers.set("authorization", `Bearer ${token}`);
      }
      requests.push(request.clone());
      if (o.fetch === undefined) {
        throw new PluginError(
          "PLUGIN_NETWORK_DENIED",
          `no network in this test: give createTestHost a fetch (asked ${request.method} ${url.href})`,
        );
      }
      // Redirects are followed as the node follows them: each hop checked against the permissions, and the sign-in's
      // header kept to the origin first asked.
      let res = await o.fetch(request);
      const origin = url.origin;
      for (let hop = 0; hop < 20 && request.redirect !== "manual"; hop++) {
        const location = res.headers.get("location");
        if (![301, 302, 303, 307, 308].includes(res.status) || location === null) break;
        const next = new URL(location, request.url);
        must(
          { network: next.href },
          `network ${request.method} ${next.href}`,
          "PLUGIN_NETWORK_DENIED",
        );
        const headers = new Headers(request.headers);
        if (next.origin !== origin) headers.delete("authorization");
        const again = new Request(next.href, { method: "GET", headers });
        requests.push(again.clone());
        res = await o.fetch(again);
      }
      return res;
    },
  };
  const fetchState = openFetch(route);
  const inCall = <T>(work: () => T): T => fetchState.als.run(route, work);

  const runOf = (given: TestRun | undefined): RunContext | undefined => {
    const run = given ?? o.run;
    if (run === undefined) return undefined;
    const repos = Object.freeze(
      (run.repos ?? [{ name: "app", branch: "kodel/test", base: "main" }]).map((r) =>
        Object.freeze({ ...r }),
      ),
    );
    const files = run.files ?? {};
    const repoOf = (opts?: RunCallOptions) => {
      if (opts?.repo !== undefined && !repos.some((r) => r.name === opts.repo))
        throw new PluginError(
          "PLUGIN_PERMISSION_DENIED",
          `the run has no repository "${opts.repo}"`,
        );
      return opts?.repo ?? repos[0]?.name;
    };
    const ops: RunOps = {
      async read(path) {
        if (Object.hasOwn(files, path)) return files[path] as string;
        if (Object.hasOwn(writes, path)) return writes[path] as string;
        if (run.workdir !== undefined) {
          try {
            return readFileSync(join(run.workdir, path), "utf8");
          } catch {}
        }
        throw new PluginError("PLUGIN_FAILED", `${path}: no such file in the run`);
      },
      async files() {
        const all = new Set([...Object.keys(files), ...Object.keys(writes)]);
        if (run.workdir !== undefined && statSync(run.workdir).isDirectory())
          for (const f of walk(run.workdir)) all.add(f);
        return [...all].sort();
      },
      async diff() {
        return run.diff ?? "";
      },
      async exec(argv, opts) {
        if (run.exec === undefined) {
          throw new PluginError(
            "PLUGIN_UNSUPPORTED",
            "this test runs no command: give the run an exec (createTestHost) or --allow-exec (kodel plugin test)",
          );
        }
        return await run.exec(argv, opts);
      },
      async write(path, text) {
        writes[path] = text;
      },
      async apply(patch) {
        patches.push(patch);
      },
      async push(opts) {
        const repo = repos.find((r) => r.name === (opts.repo ?? repos[0]?.name));
        const branch = repo?.branch ?? "kodel/test";
        pushes.push(branch);
        return { pushed: branch };
      },
      async head(opts) {
        const repo = repos.find((r) => r.name === (opts.repo ?? repos[0]?.name));
        return {
          head: repo?.head ?? "0000000000000000000000000000000000000000",
          clean: Object.keys(writes).length === 0 && patches.length === 0,
        };
      },
      async fetchBase(opts) {
        const repo = repos.find((r) => r.name === (opts.repo ?? repos[0]?.name));
        const tip = repo?.base ?? "0000000000000000000000000000000000000000";
        return { branch: "main", tip, merged: true, behind: 0 };
      },
      ...run.ops,
    };
    const withRepo = (path: string, opts?: RunCallOptions) => {
      const repo = repoOf(opts);
      return repos.length > 1 && repo !== undefined ? { path, repo } : path;
    };
    const workspace: RunWorkspace = Object.freeze({
      async read(path: string, opts?: RunCallOptions) {
        must({ read: withRepo(path, opts) }, `read ${path}`);
        return await ops.read(path, opts ?? {});
      },
      async files(glob: string, opts?: RunCallOptions) {
        repoOf(opts);
        const listed = await ops.files(glob, opts ?? {});
        const readable = listed.filter(
          (p) =>
            matchPath(glob, p) &&
            checkParsed(manifest.permissions, { read: withRepo(p, opts) }).allowed,
        );
        const t: TracedDecision = {
          kind: "read",
          allowed: manifest.permissions?.read !== undefined,
          reason: `files ${JSON.stringify(glob)}: ${readable.length} readable of ${listed.filter((p) => matchPath(glob, p)).length} that match`,
          asked: `files ${glob}`,
        };
        traced.push(t);
        o.onPermission?.(t);
        if (!t.allowed)
          throw new PluginError(
            "PLUGIN_PERMISSION_DENIED",
            "files: the plugin has no permissions.read",
          );
        return readable;
      },
      async diff(opts?: RunCallOptions) {
        repoOf(opts);
        const allowed = (manifest.permissions?.read ?? []).length > 0;
        const t: TracedDecision = {
          kind: "read",
          allowed,
          reason: allowed
            ? "diff: by permissions.read"
            : "diff: the plugin has no permissions.read",
          asked: "diff",
        };
        traced.push(t);
        o.onPermission?.(t);
        if (!allowed) throw new PluginError("PLUGIN_PERMISSION_DENIED", t.reason);
        return await ops.diff(opts ?? {});
      },
      async exec(cmd: string | readonly string[], opts?: RunCallOptions & { stdin?: string }) {
        const repo = repoOf(opts);
        const asked = typeof cmd === "string" ? cmd : cmd.join(" ");
        const c = checkParsed(manifest.permissions, {
          exec: repos.length > 1 && repo !== undefined ? { command: cmd, repo } : cmd,
        });
        const d = c.decisions[0] ?? { kind: "exec" as const, allowed: false, reason: c.reason };
        const t = { ...d, asked: `exec ${asked}` };
        traced.push(t);
        o.onPermission?.(t);
        if (!t.allowed) throw new PluginError("PLUGIN_PERMISSION_DENIED", t.reason);
        const argv = typeof cmd === "string" ? asked.trim().split(/\s+/) : [...cmd];
        return await ops.exec(argv, opts ?? {});
      },
      async write(path: string, text: string, opts?: RunCallOptions) {
        must({ write: withRepo(path, opts) }, `write ${path}`);
        await ops.write(path, text, opts ?? {});
      },
      async apply(patch: string, opts?: RunCallOptions) {
        const paths = patchPaths(patch);
        if (paths.length === 0)
          throw new PluginError("PLUGIN_FAILED", "apply: the patch names no file");
        for (const p of paths) must({ write: withRepo(p, opts) }, `apply ${p}`);
        await ops.apply(patch, paths, opts ?? {});
      },
      async push(opts?: RunCallOptions) {
        repoOf(opts);
        must({ push: true }, "push");
        return await ops.push(opts ?? {});
      },
      async head(opts?: RunCallOptions) {
        repoOf(opts);
        return await ops.head(opts ?? {});
      },
      async fetchBase(opts?: RunCallOptions) {
        repoOf(opts);
        must({ push: true }, "fetchBase");
        return await ops.fetchBase(opts ?? {});
      },
    });
    return Object.freeze({
      id: run.id ?? "r_test",
      attempt: run.attempt ?? 1,
      round: run.round ?? 1,
      ...(run.task === undefined ? {} : { task: run.task }),
      // As the node gives it: only a step of one of this plugin's own kinds.
      ...(run.step?.slug !== undefined && run.step.kind?.startsWith(`${id}.`) === true
        ? {
            step: Object.freeze({
              slug: run.step.slug,
              kind: run.step.kind,
              settings: Object.freeze({ ...(run.step.settings ?? {}) }),
            }),
          }
        : {}),
      repos,
      ...(run.workspace === false ? {} : { workspace }),
      status(text: RichInput) {
        statuses.push({ of: "run", text });
      },
    });
  };

  /** `ctx.facts` of a call: this plugin's facts as the call began, and `set`. */
  const factsOf = (): StepFacts => {
    const view: Record<string, unknown> = { ...stepFacts };
    Object.defineProperty(view, "set", {
      enumerable: false,
      value(key: string, value: unknown) {
        if (typeof key !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(key) || key === "set")
          throw invalid(`facts.set: ${JSON.stringify(key)} is not a key of a fact`);
        if (value === null) delete stepFacts[key];
        else {
          const text = JSON.stringify(value);
          if (text === undefined || text.length > 16 * 1024)
            throw invalid(`facts.set("${key}"): the value is not JSON of at most 16 KB`);
          stepFacts[key] = JSON.parse(text);
        }
      },
    });
    return Object.freeze(view) as StepFacts;
  };

  const projectCtx = (signal: AbortSignal): ProjectContext =>
    Object.freeze({ options, project, signal, auth });
  const callCtx = (signal: AbortSignal, run?: TestRun, caller: Caller = "agent"): CallContext => {
    const r = runOf(run);
    return Object.freeze({
      ...projectCtx(signal),
      ...(r === undefined ? {} : { run: r }),
      caller,
      facts: factsOf(),
      step: Object.freeze({
        status(text: RichInput) {
          statuses.push({ of: "step", text });
        },
      }),
      async attach(file: AttachInput) {
        attachments.push(file);
        return { id: `a_${attachments.length}` };
      },
      tool: (name: string) => `${id}__${name}`,
    });
  };

  const host = {
    tools: {
      handle(name: string, fn: (input: unknown, ctx: CallContext) => unknown) {
        if (setupDone) throw invalid("handlers are registered in setup");
        if (!(manifest.tools ?? []).some((t) => t.name === name))
          throw invalid(
            `tools.handle("${name}"): the manifest declares no tool "${name}" (${(manifest.tools ?? []).map((t) => t.name).join(", ") || "no tools"})`,
          );
        if (toolHandlers.has(name)) throw invalid(`tools.handle("${name}") is called twice`);
        if (typeof fn !== "function") throw invalid(`tools.handle("${name}") needs a function`);
        toolHandlers.set(name, fn);
      },
      dynamic(fn: (ctx: ProjectContext) => unknown) {
        if (manifest.dynamic_tools !== true)
          throw invalid("tools.dynamic: the manifest does not declare dynamic_tools");
        if (dynamicFn !== undefined) throw invalid("tools.dynamic is called twice");
        dynamicFn = fn;
      },
      changed() {
        changed++;
      },
      result: toolResult,
    },
    checks: {
      handle(name: string, fn: (params: unknown, ctx: CallContext) => unknown) {
        if (!(manifest.checks ?? []).some((c) => c.name === name))
          throw invalid(`checks.handle("${name}"): the manifest declares no check "${name}"`);
        if (checkHandlers.has(name)) throw invalid(`checks.handle("${name}") is called twice`);
        checkHandlers.set(name, fn);
      },
    },
    steps: {
      define(name: string, step: unknown) {
        if (!(manifest.steps ?? []).some((s) => s.name === name))
          throw invalid(`steps.define("${name}"): the manifest declares no step "${name}"`);
        if (!isAgentStep(step)) throw invalid(`steps.define("${name}") takes agentStep({ ... })`);
        if (steps.has(name)) throw invalid(`steps.define("${name}") is called twice`);
        steps.set(name, step);
      },
    },
    tasks: {
      provide(t: unknown) {
        if (manifest.tasks === undefined)
          throw invalid("tasks.provide: the manifest does not declare tasks");
        if (tracker !== undefined) throw invalid("tasks.provide is called twice");
        if (!isRecord(t) && typeof t !== "object") throw invalid("tasks.provide takes an object");
        tracker = t as Record<string, unknown>;
      },
    },
    code: {
      provide(c: unknown) {
        if (manifest.code === undefined)
          throw invalid("code.provide: the manifest does not declare code");
        if (codeHost !== undefined) throw invalid("code.provide is called twice");
        if (!isRecord(c) && typeof c !== "object") throw invalid("code.provide takes an object");
        codeHost = c as Record<string, unknown>;
      },
    },
    permissions: {
      async check(req: PermissionRequest) {
        const c = checkParsed(manifest.permissions, req, { options });
        for (const d of c.decisions) {
          const t = { ...d, asked: `check ${d.kind}` };
          traced.push(t);
          o.onPermission?.(t);
        }
        return {
          allowed: c.allowed,
          reason: c.reason,
          ...(c.decisions[0]?.rule ? { rule: c.decisions[0].rule } : {}),
        };
      },
    },
    refresh(opts: RefreshOptions, fn: unknown) {
      if (setupDone) throw invalid("host.refresh is called in setup");
      if (typeof fn !== "function") throw invalid("host.refresh takes a function");
      if (!Number.isFinite(opts?.every_s) || opts.every_s < 30)
        throw invalid("host.refresh: every_s is at least 30");
      if (!Array.isArray(opts.facts) || opts.facts.length === 0)
        throw invalid("host.refresh: facts names the facts a step must have to be refreshed");
      refreshes.push({ opts, fn: fn as (ctx: RefreshContext) => unknown });
    },
    role: "tools" as const,
    limits: LIMITS,
    log(...args: unknown[]) {
      const line = args
        .map((a) =>
          typeof a === "string"
            ? a
            : (() => {
                try {
                  return JSON.stringify(a);
                } catch {
                  return String(a);
                }
              })(),
        )
        .join(" ");
      log.push(line);
      o.onLog?.(line);
    },
    storageDir,
  };

  const close = () => {
    closeFetch(route);
    if (ownStorage) rmSync(storageDir, { recursive: true, force: true });
  };

  try {
    if (typeof (plugin as { setup?: unknown })?.setup !== "function")
      throw invalid("the entry module has no default export with setup(host)");
    await within(LIMITS.setup_s * 1000, "setup", () =>
      inCall(() => (plugin as KodelPlugin).setup(host as never)),
    );
  } catch (e) {
    close();
    throw PluginError.from(e);
  }
  setupDone = true;

  // The code and the manifest are compared at each start.
  const issues: string[] = [];
  for (const t of manifest.tools ?? [])
    if (!toolHandlers.has(t.name))
      issues.push(`tool "${t.name}" has no handler (host.tools.handle)`);
  for (const c of manifest.checks ?? [])
    if (!checkHandlers.has(c.name))
      issues.push(`check "${c.name}" has no handler (host.checks.handle)`);
  for (const s of manifest.steps ?? [])
    if (s.disabled === undefined && !steps.has(s.name))
      issues.push(`step "${s.name}" is not defined (host.steps.define)`);
  if (manifest.dynamic_tools === true && dynamicFn === undefined)
    issues.push("dynamic_tools is declared but setup does not call host.tools.dynamic");
  if (manifest.code !== undefined && codeHost === undefined)
    issues.push("code is declared but setup does not call host.code.provide");
  if (manifest.tasks !== undefined) {
    if (tracker === undefined)
      issues.push("tasks is declared but setup does not call host.tasks.provide");
    else {
      const t = tracker;
      const names = new Set<string>();
      for (let p: object | null = t; p && p !== Object.prototype; p = Object.getPrototypeOf(p))
        for (const k of Object.getOwnPropertyNames(p))
          if (k !== "constructor" && typeof (t as Record<string, unknown>)[k] === "function")
            names.add(k);
      for (const m of TRACKER_REQUIRED)
        if (!names.has(m)) issues.push(`the tracker has no method ${m}`);
      for (const n of names)
        if (!TRACKER_METHODS.includes(n))
          issues.push(
            `the tracker's method ${n} is not a method of the contract (${TRACKER_METHODS.join(", ")})`,
          );
    }
  }
  if (issues.length > 0) {
    close();
    throw invalid("the code does not match the manifest", issues);
  }

  const call = async <T>(
    ms: number,
    what: string,
    work: (signal: AbortSignal) => T | Promise<T>,
  ) => {
    const abort = new AbortController();
    try {
      return await within(ms, what, () => inCall(() => work(abort.signal)));
    } catch (e) {
      abort.abort(e);
      throw isPluginError(e) ? PluginError.from(e) : PluginError.from(e);
    }
  };

  const checkKinds = new Map((manifest.checks ?? []).map((c) => [`${id}.${c.name}`, c]));

  return {
    manifest,
    options,
    async callTool(name, args = {}, co = {}) {
      const decl = manifest.tools?.find((t) => t.name === name);
      const fn = toolHandlers.get(name);
      if (decl === undefined || fn === undefined)
        throw invalid(
          `the plugin has no tool "${name}" (${(manifest.tools ?? []).map((t) => t.name).join(", ") || "no tools"})`,
        );
      const a = validateOptions(decl.input, args);
      if (!a.ok)
        throw new PluginError(
          "INVALID_ARGUMENTS",
          `the arguments do not fit the input of ${name}: ${a.issues.join("; ").replaceAll("options.", "")}`,
        );
      return await call(
        (decl.timeout_s ?? LIMITS.tool_timeout_s) * 1000,
        `tool ${name}`,
        (signal) => fn(Object.freeze(a.options), callCtx(signal, co.run, co.caller)),
      );
    },
    async callCheck(name, params = {}, co = {}) {
      const decl = manifest.checks?.find((c) => c.name === name);
      const fn = checkHandlers.get(name);
      if (decl === undefined || fn === undefined)
        throw invalid(`the plugin has no check "${name}"`);
      const p = validateOptions(decl.params, params);
      if (!p.ok)
        throw new PluginError(
          "INVALID_ARGUMENTS",
          `the params do not fit check ${name}: ${p.issues.join("; ").replaceAll("options.", "")}`,
        );
      const raw = await call(
        (decl.timeout_s ?? LIMITS.check_timeout_s) * 1000,
        `check ${name}`,
        (signal) => {
          const ctx: CheckContext = Object.freeze({
            ...callCtx(signal, co.run, "engine"),
            check: Object.freeze({
              started_at: new Date().toISOString(),
              waited_s: 0,
              poll: 1,
              previous_facts: Object.freeze({ ...stepFacts }),
              ...co.check,
            }),
          });
          return fn(Object.freeze(p.options), ctx);
        },
      );
      const outcome = readCheckResult(raw);
      if (isRecord(outcome.facts)) Object.assign(stepFacts, outcome.facts);
      return outcome;
    },
    async callStep(name, so = {}) {
      const decl = manifest.steps?.find((s) => s.name === name);
      const step = steps.get(name);
      if (decl === undefined || step === undefined)
        throw invalid(`the plugin has no step "${name}"`);
      const given = so.settings ?? so.run?.step?.settings ?? o.run?.step?.settings ?? {};
      const s = validateOptions(decl.settings, given);
      if (!s.ok)
        throw new PluginError(
          "INVALID_ARGUMENTS",
          `the settings do not fit step ${name}: ${s.issues.join("; ").replaceAll("options.", "")}`,
        );
      const problems: string[] = [];
      const out: StepOutcome = { ok: true, problems };
      const ms = LIMITS.step_hook_s * 1000;
      const stepCtx = (signal: AbortSignal): StepContext =>
        Object.freeze({
          ...callCtx(signal, so.run, "engine"),
          settings: Object.freeze(s.options),
        });
      const text = (hook: string, v: unknown): string | undefined => {
        const t =
          typeof v === "string"
            ? v
            : isRecord(v) && typeof v.text === "string"
              ? v.text
              : undefined;
        if (t === undefined) problems.push(`${hook} answered neither a string nor { text }`);
        else if (t.trim() === "") problems.push(`${hook} answered a blank text`);
        else if (t.length > LIMITS.prompt_chars)
          problems.push(`${hook} is ${t.length} characters long; at most ${LIMITS.prompt_chars}`);
        return t;
      };
      if (step.prompt) {
        const v = await call(ms, `${name}.prompt`, (signal) =>
          step.prompt?.(stepCtx(signal) as never),
        );
        const t = text("prompt", v);
        if (t !== undefined) out.prompt = t;
      }
      if (step.checks) {
        const v = await call(ms, `${name}.checks`, (signal) =>
          step.checks?.(stepCtx(signal) as never),
        );
        const list = Array.isArray(v)
          ? v
          : isRecord(v) && Array.isArray(v.checks)
            ? v.checks
            : undefined;
        if (list === undefined) problems.push("checks answered neither a list nor { checks }");
        else out.checks = list.map((c, i) => readCheckSpec(c, i, checkKinds, manifest, problems));
      }
      const all = [...(out.checks ?? []), ...(so.pipelineChecks ?? [])];
      if (all.length === 0)
        problems.push(
          "the step has no checks: neither its checks hook nor the pipeline's author gives one",
        );
      if (step.onFail) {
        const failures = so.failures ?? [
          {
            kind: out.checks?.[0]?.kind ?? `${id}.check`,
            reason: "the check did not pass (a failure made up by the test)",
          },
        ];
        const v = await call(ms, `${name}.onFail`, (signal) =>
          step.onFail?.(
            Object.freeze({ ...stepCtx(signal), failures: Object.freeze(failures) }) as never,
          ),
        );
        const t = text("onFail", v);
        if (t !== undefined) out.onFail = t;
      }
      out.ok = problems.length === 0;
      return out;
    },
    async dynamicTools() {
      if (dynamicFn === undefined) return { tools: [], refused: [] };
      const fn = dynamicFn;
      const list = await call(LIMITS.tool_timeout_s * 1000, "tools.dynamic", (signal) =>
        fn(projectCtx(signal)),
      );
      if (!Array.isArray(list)) throw invalid("host.tools.dynamic answered no list");
      const tools: DynamicListed[] = [];
      const refused: { name: string; reason: string }[] = [];
      const calls = new Map<string, DynamicTool>();
      const seen = new Map<string, number>();
      const fixed = new Set((manifest.tools ?? []).map((t) => t.name));
      const normal = list.map((t) =>
        isRecord(t) && typeof t.name === "string" ? normalizeToolName(t.name) : "",
      );
      for (const n of normal) seen.set(n, (seen.get(n) ?? 0) + 1);
      for (const [i, t] of list.entries()) {
        const given = isRecord(t) && typeof t.name === "string" ? t.name : `#${i}`;
        const name = normal[i] as string;
        const full = `${id}__${name}`;
        const reason = !isRecord(t)
          ? "is not an object"
          : i >= LIMITS.dynamic_tools
            ? `past ${LIMITS.dynamic_tools} tools`
            : name === ""
              ? "has no name made of letters, digits and _"
              : full.length > LIMITS.tool_name
                ? `${full} is ${full.length - LIMITS.tool_name} characters over ${LIMITS.tool_name}`
                : (seen.get(name) ?? 0) > 1 || fixed.has(name)
                  ? `${name} is given twice`
                  : typeof t.description !== "string" || t.description.length === 0
                    ? "has no description"
                    : typeof t.call !== "function"
                      ? "has no call"
                      : checkOptionsSchema(t.input, {
                          role: "schema",
                          at: `${name}.input`,
                        }).join("; ") || undefined;
        if (reason !== undefined || !isRecord(t)) {
          refused.push({ name: given, reason: reason ?? "is not an object" });
          continue;
        }
        calls.set(name, t as unknown as DynamicTool);
        tools.push({
          name,
          ...(name === given ? {} : { given }),
          description: t.description as string,
          input: t.input,
          ...(typeof t.read_only === "boolean" ? { read_only: t.read_only } : {}),
        });
      }
      dynamicCalls = calls;
      return { tools, refused };
    },
    async callDynamicTool(name, args = {}) {
      const t = dynamicCalls.get(name);
      if (t === undefined)
        throw invalid(`the last dynamic list has no tool "${name}": call dynamicTools() first`);
      const a = validateOptions(t.input as unknown as ObjectSchema, args);
      if (!a.ok)
        throw new PluginError(
          "INVALID_ARGUMENTS",
          `the arguments do not fit ${name}: ${a.issues.join("; ")}`,
        );
      return await call((t.timeout_s ?? LIMITS.tool_timeout_s) * 1000, `tool ${name}`, (signal) =>
        t.call(Object.freeze(a.options), callCtx(signal)),
      );
    },
    get hasTracker() {
      return tracker !== undefined;
    },
    async callTasks(method, ...args) {
      const t = tracker as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>;
      const fn = t?.[method];
      if (typeof fn !== "function") throw invalid(`the tracker has no method ${method}`);
      return await call(LIMITS.tool_timeout_s * 1000, `tasks.${method}`, (signal) => {
        const ctx: TrackerContext = Object.freeze({
          ...callCtx(signal),
          prefix: o.prefix ?? "TEST",
        });
        return fn.call(t, ...args, ctx);
      });
    },
    async callCode(method, ...args) {
      const c = codeHost as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>;
      const fn = c?.[method];
      if (typeof fn !== "function") throw invalid(`the code host has no method ${method}`);
      return await call(LIMITS.tool_timeout_s * 1000, `code.${method}`, (signal) =>
        fn.call(c, ...args, callCtx(signal)),
      );
    },
    requests,
    log,
    permissions: traced,
    writes,
    patches,
    facts: stepFacts,
    statuses,
    attachments,
    async refresh(ro = {}) {
      const r = runOf(ro.run);
      const out: (RefreshResult | undefined)[] = [];
      for (const { opts, fn } of refreshes) {
        if (!opts.facts.some((k) => Object.hasOwn(stepFacts, k))) {
          out.push(undefined);
          continue;
        }
        const result = await call(15_000, "refresh", (signal) => {
          const ctx: RefreshContext = Object.freeze({
            ...projectCtx(signal),
            caller: "refresh" as const,
            run: Object.freeze({
              id: r?.id ?? "r_test",
              attempt: r?.attempt ?? 1,
              round: r?.round ?? 1,
              repos: r?.repos ?? [],
            }),
            facts: Object.freeze({ ...stepFacts }),
          });
          return fn(ctx);
        });
        out.push(result === null ? null : isRecord(result) ? result : undefined);
      }
      return out;
    },
    pushes,
    get changed() {
      return changed;
    },
    close,
  } satisfies TestHost;
}

/** A check's answer as Kodel reads it: only `passed === true` passes. */
export function readCheckResult(raw: unknown): CheckOutcome {
  const problems: string[] = [];
  if (!isRecord(raw)) {
    return { passed: false, ignored: [], problems: ["the check answered no object"], raw };
  }
  const pending = raw.pending === true;
  const out: CheckOutcome = { passed: raw.passed === true && !pending, ignored: [], problems, raw };
  if (pending) {
    out.pending = true;
    if (raw.passed !== undefined)
      problems.push("a pending answer has no passed: it is no verdict yet");
    const r = raw.retry_after_s;
    out.retry_after_s =
      typeof r === "number" && Number.isFinite(r) && r > 0 ? Math.min(Math.max(r, 5), 600) : 5;
    if (raw.waiting !== undefined) out.waiting = raw.waiting;
  } else if (raw.passed !== true && raw.passed !== false) {
    problems.push(`passed is ${JSON.stringify(raw.passed)}: only true passes, or pending: true`);
  }
  if (raw.reason !== undefined) {
    if (typeof raw.reason === "string") out.reason = raw.reason;
    else problems.push("reason is not text");
  }
  if (raw.facts !== undefined) {
    const size = new TextEncoder().encode(JSON.stringify(raw.facts) ?? "").length;
    if (size > LIMITS.facts_bytes) {
      problems.push(`facts are ${size} bytes; at most ${LIMITS.facts_bytes}`);
      out.passed = false;
    } else out.facts = raw.facts;
  }
  if (raw.details !== undefined) out.details = raw.details;
  if (raw.summary !== undefined && !pending) out.summary = raw.summary;
  const known = pending
    ? ["pending", "retry_after_s", "waiting", "facts", "reason", "details"]
    : ["passed", "reason", "facts", "details", "summary"];
  for (const k of Object.keys(raw)) if (!known.includes(k)) out.ignored.push(k);
  return out;
}

function readCheckSpec(
  c: unknown,
  i: number,
  own: Map<string, { name: string; params?: ObjectSchema }>,
  manifest: PluginManifest,
  problems: string[],
): CheckSpec {
  const at = `checks[${i}]`;
  if (!isRecord(c) || typeof c.kind !== "string") {
    problems.push(`${at} is not { kind, params }`);
    return { kind: "" };
  }
  for (const k of Object.keys(c))
    if (!["kind", "params", "max_rounds", "timeout_s"].includes(k))
      problems.push(`${at}.${k} is not a key of a check (its own keys go in params)`);
  const spec: CheckSpec = { kind: c.kind };
  if (c.max_rounds !== undefined) {
    if (typeof c.max_rounds === "number" && Number.isInteger(c.max_rounds) && c.max_rounds > 0)
      spec.max_rounds = c.max_rounds;
    else problems.push(`${at}.max_rounds is not a positive whole number`);
  }
  if (c.timeout_s !== undefined) {
    if (
      typeof c.timeout_s === "number" &&
      c.timeout_s > 0 &&
      c.timeout_s <= LIMITS.check_timeout_max_s
    )
      spec.timeout_s = c.timeout_s;
    else
      problems.push(
        `${at}.timeout_s is not a number of seconds up to ${LIMITS.check_timeout_max_s}`,
      );
  }
  if (c.params !== undefined && !isRecord(c.params)) problems.push(`${at}.params is not an object`);
  const params = isRecord(c.params) ? c.params : {};
  const decl = own.get(c.kind);
  if (decl !== undefined) {
    const p = validateOptions(decl.params, params);
    if (!p.ok)
      problems.push(`${at} (${c.kind}): ${p.issues.join("; ").replaceAll("options.", "params.")}`);
    else spec.params = p.options;
    return spec;
  }
  if (c.kind.includes(".")) {
    problems.push(
      `${at}: ${c.kind} is not a check of this plugin (${[...own.keys()].join(", ") || "it has none"})`,
    );
    return spec;
  }
  // A check of Kodel's own (`command`, `pr_current`, `ci_green`, ...): the node knows them. A `command` a plugin
  // returns is the plugin's command, checked against its `exec`.
  spec.params = params;
  if (c.kind === "command") {
    const cmd = params.command ?? params.run;
    if (typeof cmd === "string" || Array.isArray(cmd)) {
      const r = checkParsed(manifest.permissions, { exec: cmd as string | string[] });
      if (!r.allowed) problems.push(`${at} (command): ${r.reason}`);
    } else problems.push(`${at} (command) names no command`);
  }
  return spec;
}

/** A tool's answer as MCP content, as the agent gets it. */
export function asToolContent(v: unknown): { content: unknown[]; isError?: boolean } {
  if (isToolResult(v)) {
    const r = v as ToolResult;
    return { content: r.content, ...(r.isError === undefined ? {} : { isError: r.isError }) };
  }
  return {
    content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v ?? null) }],
  };
}
