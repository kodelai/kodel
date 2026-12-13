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
  /** With `capabilities.prefixes`: the spaces or projects the source could hold, by key prefix (TASK-DRME). */
  keyPrefixOptions?(o: CallOptions): Promise<QueryValue[]>;
}

/** A code host: the code host contract without what Kodel adds (the contract). */
export type PluginCodeHost = Omit<CodeHost, "contract">;

export interface PluginHost {
  /** The options the person set, already checked against the manifest's schema. */
  readonly options: Readonly<Record<string, unknown>>;
  /** The prefix of the task source this plugin serves (`ABC` of `ABC-12`): the keys it makes carry it. */
  readonly prefix?: string;
  /**
   * Every prefix of the source (TASK-DRME): `prefix` and the others the person chose, a tracker's spaces or projects.
   * The source holds the tasks of these and no other: their keys carry one of them, and a key with another source's
   * prefix is left out by Kodel.
   */
  readonly prefixes: readonly string[];
  /** A variable the manifest declares in `env`; undefined for any other name. */
  env(name: string): string | undefined;
  fetch: typeof fetch;
  /**
   * The node's sign-ins the manifest declares in `credentials`. `get` asks the node at each call and answers its
   * current token, or undefined when the node is not signed in; ask again for every request rather than keeping it,
   * so a person who signs in again is seen at once. A name the manifest does not declare is refused. A sign-in of the
   * plugin's own is the person's: they sign in from the source's card, and the node keeps and renews its tokens.
   */
  credentials: {
    /** `github`, or a sign-in of the plugin's own that its manifest describes in `oauth` (TASK-DRME). */
    get(name: string): Promise<string | undefined>;
  };
  /** To the plugin's log (redacted by Kodel). Never print to stdout: it is the protocol. */
  log(...args: unknown[]): void;
  /** The plugin's own writable folder on this machine. */
  readonly storageDir: string;
  tasks: { provide(tracker: PluginTracker): void };
  /** The code host surface (`code` in the manifest). */
  code: { provide(host: PluginCodeHost): void };
  /**
   * The tools surface (`tools` in the manifest, TASK-YX58): one handler for each declared tool, and only those. A
   * handler gets the agent's arguments (checked against the declared input) and returns JSON, or MCP's
   * `{ content: [...] }`; a thrown error is the tool's error, its `message` shown to the agent.
   */
  tools: { handle(name: string, handler: PluginToolHandler): void };
  /** The project the plugin works for: the git remotes of its checkout (`origin` first when there is one). */
  readonly project: { readonly repos: readonly { remote: string; url: string }[] };
}

export type PluginToolHandler = (
  args: Record<string, unknown>,
  o: { signal: AbortSignal },
) => Promise<unknown> | unknown;

export interface KodelPlugin {
  setup(host: PluginHost): void | Promise<void>;
}

/** What a tracker throws to give Kodel a task code: `TASK_AUTH_FAILED`, `TASK_RATE_LIMITED`, `INVALID_TASK`, … */
export interface PluginErrorShape {
  code?: string;
  message: string;
  details?: Record<string, unknown>;
}
