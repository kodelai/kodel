/**
 * The types a plugin's author writes against (TASK-PC62). Types only: a plugin imports nothing from
 * Kodel at run time and writes `satisfies KodelPlugin`. Published later as `@kodel-ai/plugin-api`.
 */
import type { CodeHost } from "../code";
import type {
  CallOptions,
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
} from "../tasks";

/** A tracker: the task adapter contract without what Kodel adds (kind, capabilities, contract). */
export interface PluginTracker {
  resolveKey(input: string, o: CallOptions): Promise<string | undefined>;
  schema(query: { key?: string; type?: string }, o: CallOptions): Promise<TaskSchema>;
  create(input: NewTask, o: CallOptions): Promise<Task>;
  get(
    key: string,
    o: CallOptions,
  ): Promise<{ task: Task; subtasks: SubtaskRef[]; subtasks_truncated?: boolean } | undefined>;
  list(
    filter: TaskFilter,
    o: CallOptions,
  ): Promise<{ tasks: TaskSummary[]; next?: string; truncated: boolean; problems: TaskProblem[] }>;
  update(
    key: string,
    patch: TaskPatch,
    o: CallOptions,
  ): Promise<{ task: Task; open_subtasks?: number } | undefined>;
  verify?(o: CallOptions): Promise<TaskProblem[]>;
  approve?(key: string, seen: string, o: CallOptions): Promise<Task | undefined>;
  /** With `capabilities.query`: what a source's selection may filter and sort by. */
  queryFields?(o: CallOptions): Promise<QueryFields>;
  queryValues?(
    query: { field: string; q: string; limit: number },
    o: CallOptions,
  ): Promise<QueryValue[]>;
  count?(query: { where: Condition[] }, o: CallOptions): Promise<QueryCount>;
}

/** A code host: the code host contract without what Kodel adds (the contract). */
export type PluginCodeHost = Omit<CodeHost, "contract">;

/** What a tracker throws to give Kodel a task code: `TASK_AUTH_FAILED`, `TASK_RATE_LIMITED`, `INVALID_TASK`, … */
export interface PluginErrorShape {
  code?: string;
  message: string;
  details?: Record<string, unknown>;
}

/** The limits of the node a plugin runs on (`host.limits`); they only ever grow. */
export interface PluginLimits {
  concurrentCalls: number;
  concurrentFetch: number;
  concurrentExec: number;
  memoryMb: number;
  storageBytes: number;
  logBytes: number;
  setupMs: number;
  idleMs: number;
  toolMs: number;
  toolMaxMs: number;
  fetchBytes: number;
}

/** The project of a call: its id and its repositories with their remotes. */
export interface PluginProject {
  readonly id: string;
  readonly repos: readonly { readonly name: string; readonly remotes: readonly string[] }[];
}

/** The node's sign-ins of the plugin (`auth` of the manifest, part 2). */
export interface AuthContext {
  status(
    name: string,
  ): Promise<{ signed_in: boolean; account?: string; expires_at?: string; scopes?: string[] }>;
  token(name: string, opts?: Record<string, unknown>): Promise<string>;
}

/** The working copy of the run of a call (part 6); every method asks the node, which checks `permissions`. */
export interface RunContext {
  readonly id: string;
  readonly attempt: number;
  readonly round?: number;
  readonly task?: string;
  readonly repos: readonly { name: string; branch: string; base: string; head: string }[];
  read(path: string, opts?: RunCallOptions): Promise<string>;
  files(glob: string, opts?: RunCallOptions): Promise<string[]>;
  diff(opts?: RunCallOptions): Promise<string>;
  exec(
    cmd: string | readonly string[],
    opts?: RunCallOptions,
  ): Promise<{ code: number; stdout: string; stderr: string }>;
  write(path: string, text: string, opts?: RunCallOptions): Promise<void>;
  apply(patch: string, opts?: RunCallOptions): Promise<void>;
  push(opts?: RunCallOptions): Promise<{ pushed: string }>;
  head(opts?: RunCallOptions): Promise<{ head: string; clean: boolean }>;
}

export interface RunCallOptions {
  signal?: AbortSignal;
  repo?: string;
}

/** What a function of dynamic tools gets: the project and its options. */
export interface ProjectContext {
  readonly options: Readonly<Record<string, unknown>>;
  readonly project: PluginProject;
  readonly signal: AbortSignal;
  readonly auth: AuthContext;
  /** The prefix of the keys of the task source this plugin serves (`ABC` of `ABC-12`), in a tracker's methods. */
  readonly prefix?: string;
}

/** The context of one call: the handler's last argument. */
export interface CallContext extends ProjectContext {
  readonly run?: RunContext;
}

export type PluginToolHandler = (
  input: Record<string, unknown>,
  ctx: CallContext,
) => Promise<unknown> | unknown;

/** MCP content a tool answers with instead of data (`host.tools.result`). */
export interface McpContent {
  type: string;
  [key: string]: unknown;
}

export interface ToolResult {
  content: McpContent[];
  isError?: boolean;
}

/** `host`: what is one for the whole process. */
export interface PluginHost {
  tools: {
    handle(name: string, handler: PluginToolHandler): void;
    result(r: { content: McpContent[]; isError?: boolean }): ToolResult;
  };
  tasks: { provide(tracker: PluginTracker): void };
  code: { provide(host: PluginCodeHost): void };
  permissions: {
    check(req: {
      network?: string;
      read?: unknown;
      write?: unknown;
      exec?: unknown;
      push?: unknown;
    }): Promise<{ allowed: boolean; rule?: string; reason?: string }>;
  };
  supports(feature: string): boolean;
  readonly limits: Readonly<PluginLimits>;
  log(...args: unknown[]): void;
  readonly storageDir: string;
}

export interface KodelPlugin {
  setup(host: PluginHost): void | Promise<void>;
}

/** The options of `new PluginError(code, message, options)`. */
export interface PluginErrorOptions {
  details?: Record<string, unknown>;
  retryable?: boolean;
}

/** `fetch`'s `init` in a plugin: `auth` names a sign-in whose header the node sets. */
export interface PluginRequestInit extends RequestInit {
  auth?: string;
}
