/**
 * The JS-API of the plugin api (docs/plugins.md; the design: section 17 of the plugin API guide). `host` is what is one
 * for the whole process; `ctx` is what belongs to one call. These are the types the runtime implements and the ones a
 * plugin's author writes against: the runtime of the node imports them from here.
 */
import type {
  Condition,
  NewTask,
  QueryCount,
  QueryFields,
  QueryValue,
  SubtaskRef,
  Task,
  TaskFilter,
  TaskPatch,
  TaskProblem,
  TaskSchema,
  TaskSummary,
} from "@kodel-ai/pipeline-core";
import type { AGENT_STEP, TOOL_RESULT } from "./markers";
import type {
  AuthName,
  CheckName,
  CheckParams,
  ManifestShape,
  OptionsOf,
  StepName,
  StepSettings,
  ToolInput,
  ToolName,
} from "./schema-types";

export type {
  Condition,
  NewTask,
  QueryCount,
  QueryFields,
  QueryValue,
  SubtaskRef,
  Task,
  TaskFilter,
  TaskPatch,
  TaskProblem,
  TaskSchema,
  TaskSummary,
};

export type Options = Record<string, unknown>;

// ---------------------------------------------------------------------------------------------- ctx

/** The project of a call. */
export interface ProjectInfo {
  readonly id: string;
  readonly repos: readonly { readonly name: string; readonly remotes: readonly string[] }[];
}

/** A sign-in of the plugin as the person left it. */
export interface AuthStatus {
  signed_in: boolean;
  account?: string;
  expires_at?: string;
  scopes?: string[];
}

export interface AuthContext<A extends string = string> {
  status(name: A): Promise<AuthStatus>;
  /** A fresh token of an `oauth2` sign-in; `PLUGIN_PERMISSION_DENIED` for `github` (use `fetch(url, { auth })`). */
  token(name: A, opts?: { scopes?: string[] }): Promise<string>;
}

/** What every call has, and `host.tools.dynamic` gets alone. */
export interface ProjectContext<O = Options, A extends string = string> {
  /** The options, secrets included, checked against the manifest's schema; `scope: project` ones of this project. */
  readonly options: Readonly<O>;
  readonly project: ProjectInfo;
  /** Fires on the call's deadline, on a cancel and when the person takes the trust back. */
  readonly signal: AbortSignal;
  readonly auth: AuthContext<A>;
}

/** A working copy of the run. */
export interface RunRepo {
  readonly name: string;
  readonly branch: string;
  readonly base: string;
  readonly head?: string;
  /** The url of its `origin` remote, without a credential: which repository of a code host it is. */
  readonly remote?: string;
}

/** `opts` of `ctx.run.*`: the repository, when the run has several. */
export interface RunCallOptions {
  signal?: AbortSignal;
  repo?: string;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** A stream passed 1 MB and was cut. */
  truncated?: boolean;
}

/** The run of a call (`ctx.run`): only inside a run. Each action is checked against `permissions`. */
export interface RunContext {
  readonly id: string;
  readonly attempt: number;
  readonly round: number;
  /** The key of the run's task, when it has one. */
  readonly task?: string;
  /** The step of the call when it is of one of this plugin's kinds: its settings as the pipeline gives them. */
  readonly step?: {
    readonly slug: string;
    readonly kind: string;
    readonly settings: Readonly<Record<string, unknown>>;
  };
  readonly repos: readonly RunRepo[];
  /** A file of the working copy (`read`). */
  read(path: string, opts?: RunCallOptions): Promise<string>;
  /** The files that match a glob (`read`). */
  files(glob: string, opts?: RunCallOptions & { ignored?: boolean }): Promise<string[]>;
  /**
   * The changes of the run against its base (`read`). Files `read` does not reach are left out and named in a first
   * line `# kodel: hidden by permissions.read: …`.
   */
  diff(opts?: RunCallOptions): Promise<string>;
  /** A command, argv or one line split without a shell (`exec`). */
  exec(
    cmd: string | readonly string[],
    opts?: RunCallOptions & { stdin?: string },
  ): Promise<ExecResult>;
  /** Write a file (`write`). */
  write(path: string, text: string, opts?: RunCallOptions): Promise<void>;
  /** Apply a unified diff (`write` for every path it touches). */
  apply(patch: string, opts?: RunCallOptions): Promise<void>;
  /** Push the run's branch (`push`, only on a step with `push: true`). */
  push(opts?: RunCallOptions): Promise<{ pushed: string }>;
  /** `HEAD` and whether the copy is clean. */
  head(opts?: RunCallOptions): Promise<{ head: string; clean: boolean }>;
  /**
   * Fetch the base branch of the run's work as the remote has it now, with the node's sign-in, into the working copy's
   * objects (`push`): the agent merges `tip` itself. Nothing of the working copy changes. `conflicts` are the files a
   * merge of `tip` into `HEAD` would leave conflicted, when the node could tell.
   */
  fetchBase(opts?: RunCallOptions): Promise<FetchedBase>;
}

/** What `ctx.run.fetchBase` answers. */
export interface FetchedBase {
  /** The base branch, as the remote names it. */
  branch: string;
  /** Its tip on the remote, now in the working copy's objects. */
  tip: string;
  /** `HEAD` already holds `tip`: there is nothing to merge. */
  merged: boolean;
  /** Commits of the base branch `HEAD` does not hold. */
  behind: number;
  conflicts?: string[];
}

/** What a handler of a tool, a check, a hook of a step or a method of a tracker gets. */
export interface CallContext<O = Options, A extends string = string> extends ProjectContext<O, A> {
  /** The run; absent outside a run. */
  readonly run?: RunContext;
  /** The name an agent of this call sees one of the plugin's own tools by (`findings` -> `analyzer__findings`). */
  tool(name: string): string;
}

/** A failed check, as `onFail` gets it. */
export interface CheckFailure {
  kind: string;
  reason: string;
  facts?: unknown;
}

/** What the hooks of a step get. */
export interface StepContext<S = Options, O = Options, A extends string = string>
  extends CallContext<O, A> {
  readonly settings: Readonly<S>;
}

export interface StepFailContext<S = Options, O = Options, A extends string = string>
  extends StepContext<S, O, A> {
  readonly failures: readonly CheckFailure[];
}

/** What a tracker's methods get: `prefix` is the part of the keys before the dash, with it (`ENG-`). */
export interface TrackerContext<O = Options, A extends string = string> extends CallContext<O, A> {
  readonly prefix: string;
}

// ---------------------------------------------------------------------------------------------- results

/** MCP content: what `host.tools.result` wraps. */
export type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource"; resource: Record<string, unknown> }
  | { type: "resource_link"; uri: string; name?: string; mimeType?: string };

/** An answer of a tool given as MCP content (`host.tools.result`): without the wrapper an object is just data. */
export interface ToolResult {
  readonly [TOOL_RESULT]: true;
  content: McpContent[];
  isError?: boolean;
}

/**
 * The answer of a check. Only `passed === true` closes a step; fields this Kodel does not know are passed over (and
 * written to the run's journal).
 */
export interface CheckResult {
  passed: boolean;
  /** One line for the agent and the person. */
  reason?: string;
  /** Data for the agent, the person and the UI; at most 256 KB. */
  facts?: unknown;
  /** For the person only (at a gate, in the report). */
  details?: unknown;
  /** Ask again in N seconds: the check waits for something outside (CI); the agent's round is not spent. */
  retry_after_s?: number;
}

/** A check in a step's list: `params` are the check's own, the rest are Kodel's keys. */
export interface CheckSpec {
  kind: string;
  params?: Record<string, unknown>;
  max_rounds?: number;
  timeout_s?: number;
}

/** A tool of the list `host.tools.dynamic` gives. */
export interface DynamicTool<O = Options, A extends string = string> {
  name: string;
  description: string;
  input: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  read_only?: boolean;
  timeout_s?: number;
  call(args: Record<string, unknown>, ctx: CallContext<O, A>): unknown;
}

// ---------------------------------------------------------------------------------------------- steps

type Text = string | { text: string };

/** The hooks of a step built on `agent`: each is optional, Kodel's default stands in for a missing one. */
export interface AgentStepHooks<S = Options, O = Options, A extends string = string> {
  /** At the start of every attempt: what the agent is told. Default: the pipeline author's `prompt`. */
  prompt?(ctx: StepContext<S, O, A>): Text | Promise<Text>;
  /** At the start of every attempt: the checks that close the step. Default: the pipeline author's checks. */
  checks?(
    ctx: StepContext<S, O, A>,
  ): CheckSpec[] | { checks: CheckSpec[] } | Promise<CheckSpec[] | { checks: CheckSpec[] }>;
  /** When a check failed and the agent gets another round. Default: the checks' reasons as they are. */
  onFail?(ctx: StepFailContext<S, O, A>): Text | Promise<Text>;
}

/** What `agentStep` makes: a marker with the hooks; the defaults live in the host. */
export interface AgentStep<S = Options, O = Options, A extends string = string>
  extends AgentStepHooks<S, O, A> {
  readonly base: "agent";
  readonly [AGENT_STEP]: true;
}

// ---------------------------------------------------------------------------------------------- tasks

/** A tracker (`tasks` in the manifest): the task adapter contract, each method with the call's `ctx`. */
export interface TaskTracker<O = Options, A extends string = string> {
  resolveKey(input: string, ctx: TrackerContext<O, A>): Promise<string | null | undefined>;
  schema(query: { key?: string; type?: string }, ctx: TrackerContext<O, A>): Promise<TaskSchema>;
  create(input: NewTask, ctx: TrackerContext<O, A>): Promise<Task>;
  get(
    key: string,
    ctx: TrackerContext<O, A>,
  ): Promise<
    Task | { task: Task; subtasks: SubtaskRef[]; subtasks_truncated?: boolean } | undefined
  >;
  list(
    filter: TaskFilter,
    ctx: TrackerContext<O, A>,
  ): Promise<{ tasks: TaskSummary[]; next?: string; truncated: boolean; problems?: TaskProblem[] }>;
  update(
    key: string,
    patch: TaskPatch,
    ctx: TrackerContext<O, A>,
  ): Promise<Task | { task: Task; open_subtasks?: number } | undefined>;
  verify?(ctx: TrackerContext<O, A>): Promise<TaskProblem[]>;
  approve?(key: string, seen: string, ctx: TrackerContext<O, A>): Promise<Task | undefined>;
  queryFields?(ctx: TrackerContext<O, A>): Promise<QueryFields>;
  queryValues?(
    query: { field: string; q: string; limit: number },
    ctx: TrackerContext<O, A>,
  ): Promise<QueryValue[]>;
  count?(query: { where: Condition[] }, ctx: TrackerContext<O, A>): Promise<QueryCount>;
}

// ---------------------------------------------------------------------------------------------- host

/** What a plugin may ask before it acts; the keys are the names of the permissions. */
export interface PermissionQuery {
  network?: string;
  read?: string | { path: string; repo?: string };
  write?: string | { path: string; repo?: string };
  exec?: string | readonly string[] | { command: string | readonly string[]; repo?: string };
  push?: true | { workflows?: boolean };
}

export interface PermissionAnswer {
  allowed: boolean;
  /** The rule that allows it. */
  rule?: string;
  /** Why it is not allowed, or by which rule it is. */
  reason?: string;
}

/** The limits of this node (section 17, "Limits"); they only grow. */
export interface Limits {
  tool_timeout_s: number;
  tool_timeout_max_s: number;
  check_timeout_s: number;
  check_timeout_max_s: number;
  step_hook_s: number;
  setup_s: number;
  fetch_bytes: number;
  facts_bytes: number;
  prompt_chars: number;
  exec_s: number;
  exec_output_bytes: number;
  read_bytes: number;
  calls: number;
  fetches: number;
  execs: number;
  memory_mb: number;
  storage_mb: number;
  log_mb: number;
  dynamic_tools: number;
  tool_name: number;
}

export type ToolHandler<I, O = Options, A extends string = string> = (
  input: I,
  ctx: CallContext<O, A>,
) => unknown;

export type CheckHandler<P, O = Options, A extends string = string> = (
  params: P,
  ctx: CallContext<O, A>,
) => CheckResult | Promise<CheckResult>;

/** The host: what is one for the whole process. `M` is the manifest (`kodel plugin types`). */
export interface PluginHost<M = ManifestShape> {
  tools: {
    /** The handler of a tool of the manifest; one for each, and only those. */
    handle<N extends ToolName<M>>(
      name: N,
      fn: ToolHandler<ToolInput<M, N>, OptionsOf<M>, AuthName<M>>,
    ): void;
    /** The tools that may change (`dynamic_tools`): asked after the start, a change of options and `changed()`. */
    dynamic(
      fn: (
        ctx: ProjectContext<OptionsOf<M>, AuthName<M>>,
      ) =>
        | DynamicTool<OptionsOf<M>, AuthName<M>>[]
        | Promise<DynamicTool<OptionsOf<M>, AuthName<M>>[]>,
    ): void;
    /** Ask Kodel to read the dynamic list again (at most once in 5 seconds). */
    changed(): void;
    /** An answer of MCP content rather than data. */
    result(r: { content: McpContent[]; isError?: boolean }): ToolResult;
  };
  checks: {
    handle<N extends CheckName<M>>(
      name: N,
      fn: CheckHandler<CheckParams<M, N>, OptionsOf<M>, AuthName<M>>,
    ): void;
  };
  steps: {
    define<N extends StepName<M>>(
      name: N,
      step: AgentStep<StepSettings<M, N>, OptionsOf<M>, AuthName<M>>,
    ): void;
  };
  tasks: { provide(tracker: TaskTracker<OptionsOf<M>, AuthName<M>>): void };
  /**
   * The code host contract (`code` in the manifest; `CodeHost` of `@kodel-ai/pipeline-core`, each method with the
   * call's `ctx` last). Kodel's own plugins use it; it is not in the author's guide yet.
   */
  code: { provide(host: Record<string, unknown>): void };
  permissions: { check(req: PermissionQuery): Promise<PermissionAnswer> };
  /** Whether this Kodel has something newer: `host.supports("run.exec")`. */
  supports(feature: string): boolean;
  readonly limits: Limits;
  /** To the plugin's log, with the secrets taken out. Never write to `process.stdout`: it is the protocol. */
  log(...args: unknown[]): void;
  /** The cache folder of this plugin in this project; the one place the process writes itself. */
  readonly storageDir: string;
}

/** A plugin: what its entry module exports by default. */
export interface KodelPlugin<M = ManifestShape> {
  setup(host: PluginHost<M>): void | Promise<void>;
}

/** `fetch`'s init in a plugin: `auth` names a sign-in of the manifest, whose header Kodel sets. */
export interface PluginFetchInit extends RequestInit {
  auth?: string;
}

declare global {
  // A plugin's global `fetch` takes `init.auth` (section 6): the name of one of its sign-ins.
  interface RequestInit {
    auth?: string;
  }
}
