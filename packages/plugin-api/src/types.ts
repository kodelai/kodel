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
import type { TOOL_ICONS } from "./icons";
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

/**
 * Who a run is (`ctx.run` without its working copy): read from the run's journal, so a finished run has it too, and so
 * do the views and `refresh`. Branch, base and head are fields here; the working copy's own `head()` is in `workspace`.
 */
export interface RunIdentity {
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
}

/**
 * The run of a call (`ctx.run`): only inside a run. `workspace` is its working copy, absent when there is none to act on
 * (a finished run, a view on a step that does not list this plugin's tools or checks).
 */
export interface RunContext extends RunIdentity {
  /** The working copy: each action is checked against `permissions`; absent when the call may not act on it. */
  readonly workspace?: RunWorkspace;
  /**
   * The run's status line (the board, a run's header): the newest status the owner of an open step set wins. Narrow rich
   * text (`html` template); a plain string is text. Journaled only while a step of this plugin's is open.
   */
  status(text: RichInput): void;
}

/** The working copy of a run (`ctx.run.workspace`). Each action is checked against `permissions`. */
export interface RunWorkspace {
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

/**
 * Who made a call: the agent (a tool), the engine (a check, a hook of a step), a view of the window (`callTool` from a
 * frame) or the node's `refresh`.
 */
export type Caller = "agent" | "engine" | "view" | "refresh";

/**
 * The processes a plugin runs in, one per role (the host decides): `steps` (checks and hooks, in the run's host),
 * `tools` (an agent's tools, in its `kodel mcp`), `views` (calls of frames and `refresh`, in the node, read only),
 * `sidecar` (beside the agent), and the tracker and the code host (`tasks`, `code`).
 */
export type ProcessRole = "steps" | "tools" | "views" | "sidecar" | "tasks" | "code";

/**
 * The facts of the step a call is made on, kept by `(plugin, key)`: data for the step's status and the plugin's views.
 * A key is `[a-z][a-z0-9_]{0,31}` (not `set`), at most 16 keys of 16 KB JSON each; `set(key, null)` removes one.
 * Outside a step of a run `set` does nothing (a warning in the plugin's log).
 */
export interface StepFacts {
  set(key: string, value: unknown): void;
  /** The facts of this plugin on the step, as the call began (`ctx.facts.pr`). */
  readonly [key: string]: unknown;
}

/** The step a call is made on. Outside a step of a run `status` does nothing (a warning in the plugin's log). */
export interface StepHandle {
  /**
   * The step's status line: its header and its row on the run's rail and the board. Only the plugin that owns the step
   * sets the header; another plugin's status shows in its own section. At most one write in 5 s is kept.
   */
  status(text: RichInput): void;
}

/** A file a call keeps with the run (in a run: the step's attachments; in a session without a run: its files). */
export interface AttachInput {
  name: string;
  mime: string;
  bytes: Uint8Array;
}

/** What a handler of a tool, a check, a hook of a step or a method of a tracker gets. */
export interface CallContext<O = Options, A extends string = string> extends ProjectContext<O, A> {
  /** The run; absent outside a run. */
  readonly run?: RunContext;
  /** Who made this call. */
  readonly caller: Caller;
  readonly facts: StepFacts;
  readonly step: StepHandle;
  /**
   * Keep a file with the run: an image as it is, text through redaction, anything else kept as given, marked and shown
   * to the person only (never handed to an agent).
   */
  attach(file: AttachInput): Promise<{ id: string }>;
  /** The name an agent of this call sees one of the plugin's own tools by (`findings` -> `analyzer__findings`). */
  tool(name: string): string;
}

/**
 * What the engine keeps of a check between its asks (a check that answered `pending`): from the run's journal, so a
 * restart of the run's host goes on from where it was. It starts again on a new attempt, a new round and changed params.
 */
export interface CheckState {
  /** When the check first answered `pending` in this round (ISO 8601). */
  readonly started_at: string;
  /** Seconds since `started_at`. */
  readonly waited_s: number;
  /** How many times the check was asked in this round, this ask included (1 on the first). */
  readonly poll: number;
  /** This plugin's facts as the previous ask left them. */
  readonly previous_facts?: Readonly<Record<string, unknown>>;
}

/** What a check's handler gets. */
export interface CheckContext<O = Options, A extends string = string> extends CallContext<O, A> {
  readonly check: CheckState;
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

/**
 * Narrow rich text: the tree the `html` template builds (`{ v: 1, nodes }`). Kodel checks it, keeps it in the run's
 * journal and draws it itself; terminals and agents get its plain text. A tree of a `v` Kodel does not know reads as
 * its text.
 */
export interface Rich {
  readonly v: 1;
  readonly nodes: readonly RichNode[];
}

/** The tones of a badge (`k-badge--<tone>`). */
export type BadgeTone = "ok" | "bad" | "wait" | "run" | "off";

/** One node of narrow rich text: text, or one of the few marks the window draws. */
export type RichNode =
  | string
  | {
      readonly k: "b" | "i" | "code" | "muted" | "mono";
      readonly c: readonly RichNode[];
      readonly title?: string;
    }
  | {
      readonly k: "badge";
      readonly tone: BadgeTone;
      readonly c: readonly RichNode[];
      readonly title?: string;
    }
  | {
      readonly k: "link";
      readonly href: string;
      readonly c: readonly RichNode[];
      readonly title?: string;
    };

/** Rich text, or a plain string (text, never markup). */
export type RichInput = Rich | string;

/** The icons a tool's row may carry (`host.tools.result({ icon })`); another name shows no icon. */
export type ToolIcon = (typeof TOOL_ICONS)[number];

/** An answer of a tool given as MCP content (`host.tools.result`): without the wrapper an object is just data. */
export interface ToolResult {
  readonly [TOOL_RESULT]: true;
  content: McpContent[];
  isError?: boolean;
  /** What a view's `callTool` gets (JSON); absent: the text of `content` read as JSON, or as it is. */
  data?: unknown;
  /** The tool's row in the step's feed (narrow rich text). */
  display?: RichInput;
  icon?: ToolIcon;
}

/** What `host.tools.result` takes. */
export interface ToolResultInput {
  content: McpContent[];
  isError?: boolean;
  data?: unknown;
  display?: RichInput;
  icon?: ToolIcon;
}

/**
 * A check's verdict. Only `passed === true` closes a step; fields this Kodel does not know are passed over (and
 * written to the run's journal).
 */
export interface CheckVerdict {
  passed: boolean;
  /** One line for the agent: why it failed and what to do. */
  reason?: string;
  /** The verdict for the person, in the step's feed (narrow rich text). */
  summary?: RichInput;
  /** This plugin's facts of the step, by key (as `ctx.facts.set` would set them). */
  facts?: Record<string, unknown>;
  /** For the person only (at a gate, in the report). */
  details?: unknown;
}

/**
 * "Too early": the check waits for something outside (CI) and the engine asks again in `retry_after_s` (5 to 600 s,
 * 5 when absent or not a number) until the check's `wait_s`. The agent's round is not spent. `passed` with it is an
 * invalid answer.
 */
export interface CheckPending {
  pending: true;
  retry_after_s?: number;
  /** What it waits for, for the person (narrow rich text). */
  waiting?: RichInput;
  facts?: Record<string, unknown>;
}

export type CheckResult = CheckVerdict | CheckPending;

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
  /** Whether a link may lead there (`permissions.links`): an https address. */
  links?: string;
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
  ctx: CheckContext<O, A>,
) => CheckResult | Promise<CheckResult>;

/** What `host.refresh` asks for: how often, and the facts of this plugin a step must have to be refreshed. */
export interface RefreshOptions {
  /** At least 30. */
  every_s: number;
  /** The keys of this plugin's facts; a step that has none of them is not refreshed. */
  facts: readonly string[];
}

/** What a `refresh` gets: one step of a run whose screen is open, read only. */
export interface RefreshContext<O = Options, A extends string = string>
  extends ProjectContext<O, A> {
  readonly caller: "refresh";
  /** The run: who it is (a finished run too), never its working copy. */
  readonly run: RunIdentity;
  /** This plugin's facts of the step, as the journal and the live layer have them. */
  readonly facts: Readonly<Record<string, unknown>>;
}

/**
 * The answer of a `refresh`: facts of this plugin for the live layer (kept in the node's memory, shown as live, never
 * written to the run's journal), or `null`: do not ask again until the run's screen is opened again.
 */
export type RefreshResult = Record<string, unknown> | null;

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
    /** An answer of MCP content rather than data, with the tool's row in the feed and what a view gets. */
    result(r: ToolResultInput): ToolResult;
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
  /**
   * Keep the live layer of the run's screen fresh: `fn` runs every `every_s` for each step of an open run screen that has
   * one of `facts`. Only the `views` process runs it; registering it in another role does nothing.
   */
  refresh(
    opts: RefreshOptions,
    fn: (ctx: RefreshContext<OptionsOf<M>, AuthName<M>>) => RefreshResult | Promise<RefreshResult>,
  ): void;
  /** The role of this process: the same `setup` runs in each. */
  readonly role: ProcessRole;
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

// ---------------------------------------------------------------------------------------------- sidecar

/** Bytes handed to the host beside the protocol (`host.blob`): frames and attachments go by reference. */
export interface BlobRef {
  readonly blob: string;
}

/** Who drives the screen now. */
export type LeaseHolder = "agent" | "person";

/** The person's input on the screen. Wire names, as the protocol has them. */
export type ScreenInput =
  | { kind: "click"; x: number; y: number; button: "left" | "middle" | "right"; count: number }
  | { kind: "wheel"; x: number; y: number; dy: number }
  | { kind: "key"; key: string; mods: readonly ("alt" | "ctrl" | "meta" | "shift")[] }
  | { kind: "text"; text: string }
  | { kind: "navigate"; url: string }
  | { kind: "page"; id: string };

/** The screen of a sidecar (only with the permission `screen`): frames out, the person's input in. */
export interface ScreenHost {
  /** A frame; answers its `seq`. A frame larger than `limits.frame_bytes` throws. */
  frame(f: { jpeg: BlobRef; w: number; h: number }): number;
  /** The pages; in a workspace's sidecar each names the session that works it (`owner`), or none (a free page). */
  pages(
    list: readonly { id: string; title: string; url?: string; owner?: string }[],
    active: string,
  ): void;
  dialog(
    d:
      | {
          id: string;
          kind: "alert" | "confirm" | "prompt" | "other";
          message: string;
          default?: string;
        }
      | { id: string; closed: true },
  ): void;
  /** "The agent now: …" on the screen, while it is open; `null` clears it. */
  busy(text: RichInput | null): void;
  /** Someone watches (`null`: nobody does): what to send. Never tell the agent about watchers. */
  on(
    event: "cast",
    fn: (c: { quality: number; max_width: number; max_fps?: number } | null) => void,
  ): void;
  /** The window showed the frame: acknowledge it to the source. */
  on(event: "frame.ack", fn: (seq: number) => void): void;
  on(event: "input", fn: (e: ScreenInput) => void): void;
  on(event: "dialog.answer", fn: (a: { id: string; accept: boolean; text?: string }) => void): void;
  /** `person`: stop everything that records the screen. `page`: the page the person takes (a workspace's sidecar). */
  on(event: "lease", fn: (holder: LeaseHolder, page?: string) => void): void;
  /** The person gave the screen (or `page`) back to `session` (their note goes to the agent, not here). */
  on(event: "handback", fn: (r: { page?: string; session?: string }) => void): void;
  /** The person asked to keep the sign-in of the active page: answer its saved state. */
  on(event: "login.save", fn: (r: { domain: string }) => Promise<Uint8Array>): void;
}

/** Where a sidecar works. In docker, the paths inside its container. */
export interface SidecarPlace {
  readonly agentSession: string;
  /** The agent's working copy. */
  readonly workspaceDir: string;
  /** Private to the sidecar, removed with the session. */
  readonly tmpDir: string;
  /** Inside the working copy, seen by the agent; kept out of git (`.git/info/exclude`). */
  readonly outputDir: string;
  /** What `sidecar.install` put there; read only. */
  readonly installDir: string;
  /** The egress proxy of the agent's holder: the sidecar's only way out. */
  readonly proxy: { readonly http: string; readonly https: string } | null;
  /** The plugin's files; read only. */
  readonly pluginDir: string;
}

/** The step a sidecar works on, in `onStepStart` and `onStepEnd`. */
export interface SidecarStepContext {
  readonly run: RunIdentity;
  /** The agent's session the step is worked in (a workspace's sidecar serves several). */
  readonly session: string;
  /**
   * The step and its attempt, and what the pipeline sets for the plugin on it (`plugins.<id>`, with the defaults of the
   * manifest's `step_options`).
   */
  readonly step: {
    readonly slug: string;
    readonly attempt: number;
    readonly options: Readonly<Record<string, unknown>>;
  };
  /** The sign-ins the person kept for the project, by domain; only in `onStepStart`. */
  readonly logins: {
    readonly domains: readonly string[];
    get(domain: string): Promise<Uint8Array | null>;
  };
  attach(file: AttachInput): Promise<{ id: string }>;
  readonly facts: { set(key: string, value: unknown): void };
}

/** What a tool's handler gets in a sidecar. */
export interface SidecarCallContext<O = Options, A extends string = string> {
  readonly options: Readonly<O>;
  readonly auth: AuthContext<A>;
  /** Fires on the deadline, a cancel, and when the person takes the screen (a tool with `screen: true`). */
  readonly signal: AbortSignal;
  readonly caller: "agent";
  readonly run?: RunIdentity;
  /** The agent's session that calls (`kx-…`, `kw-…`): a workspace's sidecar gives each one pages of its own. */
  readonly session: string;
  /** What the call's step sets for the plugin (`plugins.<id>` of the pipeline, with the schema's defaults). */
  readonly stepOptions: Readonly<Record<string, unknown>>;
  readonly facts: { set(key: string, value: unknown): void };
  readonly step: StepHandle;
  attach(file: AttachInput): Promise<{ id: string }>;
  log(...args: unknown[]): void;
  readonly screen: {
    /** Ask the person to do something on the screen: answers at once; the step waits for them. */
    handoff(r: { reason: string }): ToolResult;
    /** Before going to `url`: throws `SCREEN_NEEDS_WATCHER` for a watched host nobody looks at. */
    touch(r: { url: string }): void;
  };
}

/** The limits of a sidecar. */
export interface SidecarLimits extends Limits {
  frame_bytes: number;
  frames_in_flight: number;
  /** The cold start, apart from a call's deadline. */
  start_s: number;
  /** How long `onStop` and `onStepEnd` may take before the process group is killed. */
  stop_s: number;
  login_bytes: number;
}

/** The host of a sidecar: the module `sidecar.entry`, one process for an agent's session. */
export interface SidecarHost<M = ManifestShape> {
  tools: {
    handle<N extends ToolName<M>>(
      name: N,
      fn: (input: ToolInput<M, N>, ctx: SidecarCallContext<OptionsOf<M>, AuthName<M>>) => unknown,
    ): void;
    result(r: ToolResultInput): ToolResult;
  };
  readonly place: SidecarPlace;
  /** Only with the permission `screen`. */
  readonly screen?: ScreenHost;
  /** A step of a run begins in the session: start from a clean state. */
  onStepStart(fn: (step: SidecarStepContext) => Promise<void>): void;
  /** The step ends (completed, cancelled, paused), before its checks run: `attach` works here. */
  onStepEnd(fn: (step: SidecarStepContext) => Promise<void>): void;
  /** A session of a workspace's sidecar left (its server stopped); the sidecar goes on for the others. */
  onSessionEnd(fn: (session: string) => Promise<void>): void;
  /** The sidecar stops; `limits.stop_s`, then the process group is killed. */
  onStop(fn: () => Promise<void>): void;
  /** `session`: one per agent session, gone with it; `workspace`: one for the workspace, shared by its sessions. */
  readonly scope: "session" | "workspace";
  /**
   * A workspace's sidecar: what it restores after a restart (its pages, its sign-in), kept by kodel with the person's
   * secrets. Called inside a hook or a tool's call.
   */
  readonly state?: {
    load(): Promise<Uint8Array | null>;
    save(bytes: Uint8Array): Promise<void>;
  };
  blob(bytes: Uint8Array): BlobRef;
  log(...args: unknown[]): void;
  readonly limits: SidecarLimits;
}

/** A sidecar module: what `sidecar.entry` exports by default. */
export interface KodelSidecar<M = ManifestShape> {
  setup(host: SidecarHost<M>): void | Promise<void>;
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
