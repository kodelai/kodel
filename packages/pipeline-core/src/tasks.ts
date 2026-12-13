/**
 * The task contract: what an adapter (the local files, a tracker such as Jira) implements, and what
 * the `TaskService` and the tools built on it rely on. Pure: no file system, clock, network or
 * randomness of its own; all of it comes in through the adapter and its context.
 *
 * Compatibility rules (see the plan): inside a major version everything new is optional. A new
 * capability reads as `caps.x === true` (off by default), a new method or a new field of a type is
 * optional. An unknown `state` counts as `todo`, an unknown capability value as "off".
 */
import { KodelError } from "./errors";
import { RUN_ID_PATTERN } from "./run-id";

/** The version of the adapter contract; an adapter declares the one it was written for. */
export const TASK_CONTRACT = 1;

// ── vocabulary ──────────────────────────────────────────────────────────────

export const TASK_STATES = ["todo", "progress", "done"] as const;
export type TaskState = (typeof TASK_STATES)[number];

/** What `task_list` shows when it is not told otherwise: everything that is not finished. */
export const OPEN_STATES: readonly TaskState[] = ["todo", "progress"];

export const isTaskState = (value: unknown): value is TaskState =>
  typeof value === "string" && (TASK_STATES as readonly string[]).includes(value);

/** A consumer that meets a state it does not know (a later contract) treats it as `todo`. */
export const readState = (value: unknown): TaskState => (isTaskState(value) ? value : "todo");

export const FIELD_KINDS = [
  "text",
  "number",
  "boolean",
  "date",
  "select",
  "multiselect",
  "user",
] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];
export type FieldValue = string | number | boolean | string[];

// ── limits (free text from the agent is bounded; it ends up in the history) ──

export const TASK_LIMITS = {
  title: 200,
  body: 4_000,
  comment: 500,
  /** A status, priority, type or field name. */
  name: 100,
  fields: 20,
  fieldName: 64,
  fieldString: 500,
  fieldList: 20,
  /** A key as a person typed it (it may be a URL) and as an adapter resolved it. */
  keyInput: 300,
  key: 64,
  cursor: 1_000,
  listDefault: 50,
  listMax: 200,
  subtasks: 100,
  /** Comments `task_get` returns. */
  comments: 20,
  /** What `task_schema` returns per list, and the length of a description. */
  schemaValues: 50,
  description: 300,
  summaryFields: 5,
  runs: 100,
  /** Keys in `depends_on` and in `conflicts_with`, each. */
  links: 20,
  /** Keys an answer lists in `blocks` and in the conflicts read from both sides. */
  linksShown: 100,
  /** Labels on one task, and the length of one (an adapter with `capabilities.labels`). */
  labels: 20,
  label: 50,
  /** A source's selection (`select`): conditions, values in one condition, the length of a value, sort keys. */
  conditions: 20,
  conditionValues: 50,
  conditionValue: 200,
  orderKeys: 5,
  /** A field id of a query (`assignee`, `field:<node id>`). */
  queryField: 100,
  /** What `queryFields` and `queryValues` return at most. */
  queryFields: 100,
  queryValues: 100,
} as const;

/** What `clear` may name: the optional scalar fields, and `fields.<name>`. */
export const CLEARABLE = [
  "body",
  "priority",
  "type",
  "parent",
  "depends_on",
  "conflicts_with",
] as const;
const CLEAR_FIELD = /^fields\.(.{1,64})$/;

// ── what an adapter describes ───────────────────────────────────────────────

export interface StatusInfo {
  name: string;
  state: TaskState;
  description?: string;
}
export interface PriorityInfo {
  name: string;
  description?: string;
}
export interface TypeInfo {
  name: string;
  description?: string;
}
export interface FieldInfo {
  id?: string;
  name: string;
  kind: FieldKind;
  required: boolean;
  /** The agent cannot write it (an assignee, a sprint). */
  readonly?: boolean;
  /** The source sets it itself, from its options (`TaskAdapter.forced`); nobody's tool writes it. */
  forced?: boolean;
  /** Its value goes into `TaskSummary`; at most `TASK_LIMITS.summaryFields` per adapter. */
  summary?: boolean;
  allowed?: string[];
  description?: string;
}
export interface TransitionInfo {
  to: string;
  via?: string;
  requires?: string[];
}
export interface TaskSchema {
  statuses: StatusInfo[];
  /** Most important first; absent when the tracker has none. */
  priorities?: PriorityInfo[];
  types?: TypeInfo[];
  /** The fields for creating a task of `type` (if one was asked for). */
  fields: FieldInfo[];
  /** Only when a key was given. */
  transitions?: TransitionInfo[];
  /**
   * What the tracker shows but kodel cannot set: a create or update that gives it is refused. `links`: the tracker
   * reads `depends_on` and the rest of the links (`capabilities.links`) but keeps them itself.
   */
  read_only?: ("priority" | "type" | "links")[];
  truncated?: boolean;
}

// ── tasks ───────────────────────────────────────────────────────────────────

export interface Comment {
  text: string;
  at: string;
  by?: string;
}

/** What a dependency is to the task that waits for it; `missing`: the key names no task that can be read. */
export type DependencyState = "open" | "done" | "declined" | "missing";

export interface DependencyRef {
  key: string;
  state: DependencyState;
  /** The dependency is closed but waits for a person's approval, so it releases nothing yet. */
  needs_approval?: true;
}

/** The links of a task (an adapter with `capabilities.links`); every list is absent when empty. */
export interface TaskLinks {
  /** Tasks this one waits for. */
  depends_on?: string[];
  /** The tracker's fact about each key of `depends_on`. */
  dependencies?: DependencyRef[];
  /** The dependencies that hold the task back now; absent when it is not blocked. */
  blocked_by?: string[];
  /** Open tasks that depend on this one. */
  blocks?: string[];
  /** Tasks that must not run beside this one, whichever task the link was written on. */
  conflicts_with?: string[];
}

export interface Task extends TaskLinks {
  /** The tracker's immutable id, when it has one (the `local` adapter: the key suffix). */
  id?: string;
  /** The source the task is in (`tasks.sources`); the service sets it, an adapter need not. */
  source?: string;
  /** What a person types; opaque to the core. */
  key: string;
  title: string;
  body?: string;
  /** The tracker's own name of the status. */
  status: string;
  state: TaskState;
  priority?: string;
  type?: string;
  /** The latest note: the last entry of `comments`. */
  comment?: string;
  /** Newest last; `get` returns the last `TASK_LIMITS.comments`. */
  comments?: Comment[];
  comments_truncated?: boolean;
  parent?: string;
  /** The tracker's labels (an adapter with `capabilities.labels`); absent when it has none. */
  labels?: string[];
  /** `[]` when the adapter has no runs. */
  runs: string[];
  fields?: Record<string, FieldValue>;
  url?: string;
  /** ISO 8601, set by the adapter (a tracker has its own clock). */
  created_at: string;
  updated_at: string;
  /**
   * Provenance (an adapter with `capabilities.provenance`): the task was made by an agent through
   * the tools. A task without it counts as a person's.
   */
  created_by?: "agent";
  /** The run the task was made in, when one was named (by an agent or a person); not a run that started it. */
  created_in_run?: string;
  /** ISO 8601: the last time an agent changed the title, body, status, priority or parent. */
  agent_edited_at?: string;
  /** ISO 8601: the last time a person approved the task (`kodel task approve`). */
  approved_at?: string;
  /**
   * The key the task was published to in another source (`kodel task publish`, an adapter with
   * `capabilities.moves`): the task lives on there, and this one is closed.
   */
  moved_to?: string;
}

/**
 * An explicit list of fields, not "Task minus ...": a heavy field added to `Task` later must not
 * reach the lists without somebody deciding it should.
 */
export interface TaskSummary extends TaskLinks {
  id?: string;
  /** The source the task is in (`tasks.sources`); the service sets it, an adapter need not. */
  source?: string;
  key: string;
  title: string;
  status: string;
  state: TaskState;
  priority?: string;
  type?: string;
  comment?: string;
  parent?: string;
  /** The tracker's labels; what a source's `autostart` condition reads. */
  labels?: string[];
  url?: string;
  /** Direct children only. */
  subtasks?: { done: number; total: number };
  run_count?: number;
  /** Only the fields declared with `summary: true`. */
  fields?: Record<string, FieldValue>;
  /** `needsApproval` of the task; absent when it does not wait. */
  needs_approval?: boolean;
  created_in_run?: string;
  /** ISO 8601; the order of `kodel serve` compares it as text. */
  created_at?: string;
  /** ISO 8601: when the task last changed (the board orders the tasks done with no run by it). */
  updated_at?: string;
  /** The key the task was published to in another source. */
  moved_to?: string;
}

export interface SubtaskRef {
  id?: string;
  key: string;
  title: string;
}

/** Already validated and redacted by the service. */
export interface NewTask {
  title: string;
  body?: string;
  priority?: string;
  type?: string;
  comment?: string;
  run?: string;
  parent?: string;
  fields?: Record<string, FieldValue>;
  /** An adapter with `capabilities.labels`. */
  labels?: string[];
  depends_on?: string[];
  conflicts_with?: string[];
  /** Set by the caller of the service (the task tools), never taken from a tool's input. */
  created_by?: "agent";
  /**
   * Assign the task to the user signed in to the tracker: set by the service when the source's selection takes only
   * the tasks of that user (`@me`), so a task made through kodel is not left out of its own source. Never taken from
   * a tool's input.
   */
  assign_me?: true;
}

/** `undefined` leaves a field alone; `null` is never used: clearing is the explicit `clear`. */
export interface TaskPatch {
  status?: string;
  priority?: string;
  type?: string;
  title?: string;
  body?: string;
  /** Appends a note; a note cannot be removed. */
  comment?: string;
  add_run?: string;
  /** Moves the task under another parent. */
  parent?: string;
  fields?: Record<string, FieldValue>;
  /** The whole list of labels (an adapter with `capabilities.labels`); `[]` takes them all away. */
  labels?: string[];
  /** Each sets the whole list; `add_*` and `remove_*` change it by a few keys. */
  depends_on?: string[];
  conflicts_with?: string[];
  add_depends_on?: string[];
  remove_depends_on?: string[];
  add_conflicts_with?: string[];
  remove_conflicts_with?: string[];
  /** `body`, `priority`, `type`, `parent`, `depends_on`, `conflicts_with` or `fields.<name>`. */
  clear?: string[];
  /**
   * The key the task was published to in another source. Set only by the service's `publish`, never taken from a
   * tool's input; an adapter without `capabilities.moves` is never sent it.
   */
  moved_to?: string;
  /**
   * The change comes from an agent: a change of the title, body, status, priority or parent then
   * sets `agent_edited_at`. Set by the caller of the service, never taken from a tool's input.
   */
  by_agent?: boolean;
}

// ── selection: conditions and order (an adapter with `capabilities.query`) ───

/**
 * How a condition compares: `is` (the task's value is the one given, or among its values when it has several),
 * `any_of` (at least one of them), `none_of` (none of them; a task with no value passes). Conditions are joined by
 * AND.
 */
export const QUERY_OPS = ["is", "any_of", "none_of"] as const;
export type QueryOp = (typeof QUERY_OPS)[number];

/** The value that stands for the signed-in user of the tracker: the adapter puts the user in at each call. */
export const QUERY_ME = "@me";
/** The value that stands for "the task has no value". */
export const QUERY_NONE = "@none";

/** One condition of a selection, as a tracker is given it: a field id and value ids of its `queryFields`. */
export interface Condition {
  field: string;
  op: QueryOp;
  values: string[];
}

export const SORT_DIRS = ["asc", "desc"] as const;
export type SortDir = (typeof SORT_DIRS)[number];

/** One key of an order; ties go to the next key, and the last tie to the task's key. */
export interface SortKey {
  field: string;
  dir: SortDir;
}

export const QUERY_FIELD_KINDS = [
  "user",
  "option",
  "label",
  "milestone",
  "state",
  "date",
  "number",
  "text",
] as const;
export type QueryFieldKind = (typeof QUERY_FIELD_KINDS)[number];

export interface QueryValue {
  id: string;
  name: string;
  description?: string;
}

/** A field a selection may filter or sort by, as the tracker describes it. */
export interface QueryField {
  /** Stable: `assignee`, `label`, `type`, `priority`, `field:<id>`. For `label`, `type` and `priority` a value's id is the text the task's summary carries. */
  id: string;
  name: string;
  /** The id of a group of `QueryFields.groups`. */
  group?: string;
  kind: QueryFieldKind;
  /** A task may have several values (labels, assignees). */
  multi: boolean;
  /** Empty: the field only sorts. */
  ops: QueryOp[];
  /** A short closed list of values (a priority, a type). */
  values?: QueryValue[];
  /** A long list (users, labels): its values are found with `queryValues`. */
  search_values?: boolean;
  /** `@none` ("no value") may be chosen. */
  none_value?: boolean;
  /** How it sorts, each direction with its words ("Urgent first"); absent: it does not sort. */
  sort?: { dir: SortDir; label: string }[];
  /** Whether the tracker filters and sorts by it itself; otherwise the adapter does, after paging. */
  native: { filter: boolean; sort: boolean };
}

export interface QueryFields {
  groups: { id: string; name: string }[];
  fields: QueryField[];
  /** The signed-in user (`@me`); absent when the tracker has none or nobody is signed in. */
  me?: { id: string; name: string };
  /** How many open tasks there are without any condition, when the tracker knows it cheaply. */
  total_hint?: number;
}

/** What `count` answers: how many open tasks meet the conditions, of how many open ones; `exact: false` is "at least". */
export interface QueryCount {
  matched: number;
  total: number;
  exact: boolean;
}

/** The selection of a source (`select` of its settings): which open tasks it brings and in what order. */
export interface SourceSelection {
  where?: Condition[];
  order?: SortKey[];
}

export interface TaskFilter {
  state: TaskState[];
  /** An exact status name from the schema. */
  status?: string;
  /** Only tasks that carry this label (an adapter with `capabilities.labels`). */
  label?: string;
  priority?: string;
  run?: string;
  parent?: string;
  top_level?: boolean;
  limit: number;
  /** Opaque: the `next` of the previous page. */
  cursor?: string;
  /**
   * Conditions an adapter with `capabilities.query` applies to the tasks in `todo` and `progress` only: tasks in
   * `done` of the same call come without them. Joined by AND with the fields above.
   */
  where?: Condition[];
  /** The order of the answer; ties go to the task's key. Without it the contract's order holds. */
  order?: SortKey[];
  /**
   * `false`: the service does not apply the source's selection (the engine's own reads: approvals, the graph of
   * links). Never taken from a tool's input; an adapter never sees it.
   */
  select?: false;
}

export interface TaskProblem {
  key?: string;
  message: string;
  /** The source whose read it is (set by the service): what cannot be read there holds back that source alone. */
  source?: string;
}

/**
 * Whether a task waits for a person's approval before anything starts it on its own: it was made
 * by an agent or an agent changed it, and no approval is later than the last of those. Equal times
 * wait, and a time that cannot be read waits too (fail closed).
 */
export function needsApproval(
  task: Pick<Task, "created_by" | "created_at" | "agent_edited_at" | "approved_at">,
): boolean {
  const byAgent = task.created_by === "agent";
  if (!byAgent && task.agent_edited_at === undefined) return false;
  const times: number[] = [];
  if (byAgent) times.push(Date.parse(task.created_at));
  if (task.agent_edited_at !== undefined) times.push(Date.parse(task.agent_edited_at));
  if (times.some(Number.isNaN)) return true;
  if (task.approved_at === undefined) return true;
  const approved = Date.parse(task.approved_at);
  if (Number.isNaN(approved)) return true;
  return !(approved > Math.max(...times));
}

// ── the adapter ─────────────────────────────────────────────────────────────

/**
 * Who may create tasks in a source (`create`) or move their status (`transition`): nobody through kodel, only the
 * person (their commands and screens), or the agent too (its tools; for `transition` also the engine's own moves of
 * `tasks.on_run`).
 */
export const TASK_SOURCE_POLICIES = ["off", "person", "agent"] as const;
export type TaskSourcePolicy = (typeof TASK_SOURCE_POLICIES)[number];

export interface TaskAdapterCapabilities {
  subtasks: boolean;
  /** `attach`: `add_run` works, filtering by run does not. */
  runs: "none" | "attach" | "full";
  /** Other values may come later; a value the core does not know reads as "none". */
  comment: "none" | "append";
  fields: boolean;
  /** The tracker has priorities (`task_schema` lists them); without them the parameters are not offered. */
  priority: boolean;
  /** The tracker has task types. */
  types: boolean;
  /**
   * The tracker keeps who made or changed a task (`created_by`, `agent_edited_at`, `approved_at`)
   * and can `approve`. Off unless `true`.
   */
  provenance?: boolean;
  /**
   * The tracker keeps `depends_on` and `conflicts_with` and fills `dependencies`, `blocks` and the
   * conflicts of both sides when it reads a task. Off unless `true`.
   */
  links?: boolean;
  /** The tracker keeps `moved_to`: where a task was published to in another source. Off unless `true`. */
  moves?: boolean;
  /**
   * The tracker keeps labels on its tasks, sets them (`labels`) and filters by one (`TaskFilter.label`); a source's
   * `autostart` condition by labels needs it. Off unless `true`.
   */
  labels?: boolean;
  /**
   * The tracker filters and orders by conditions (`TaskFilter.where`, `order`) and describes its fields
   * (`queryFields`, `queryValues`, `count`). Off unless `true`.
   */
  query?: boolean;
  /**
   * The tracker holds more than one space or project, each with its own key prefix (TASK-DRME): the person picks
   * which in the source's settings (`prefixes`), from `keyPrefixOptions`. Off unless `true`.
   */
  prefixes?: boolean;
}

export interface CallOptions {
  signal: AbortSignal;
}

export interface TaskAdapter {
  /** The task contract this adapter was written for. */
  readonly contract: 1;
  readonly kind: string;
  readonly capabilities: TaskAdapterCapabilities;
  /**
   * What the source sets on every task itself, from its options (a space, a component): `type`, `priority` or
   * `fields.<name>`. The adapter applies them; the service refuses an agent that writes or clears one.
   */
  readonly forced?: readonly string[];
  /** Turn what a person typed (a key, an id, a URL) into a key; `undefined` if it cannot be one. */
  resolveKey(input: string, o: CallOptions): Promise<string | undefined>;
  schema(query: { key?: string; type?: string }, o: CallOptions): Promise<TaskSchema>;
  create(input: NewTask, o: CallOptions): Promise<Task>;
  /** `undefined` for an unknown key. The key may be an id too. */
  get(
    key: string,
    o: CallOptions,
  ): Promise<{ task: Task; subtasks: SubtaskRef[]; subtasks_truncated?: boolean } | undefined>;
  list(
    filter: TaskFilter,
    o: CallOptions,
  ): Promise<{ tasks: TaskSummary[]; next?: string; truncated: boolean; problems: TaskProblem[] }>;
  /** `undefined` for an unknown key. */
  update(
    key: string,
    patch: TaskPatch,
    o: CallOptions,
  ): Promise<{ task: Task; open_subtasks?: number } | undefined>;
  /** For `kodel task doctor`: what is wrong with the setup, empty when nothing. */
  verify?(o: CallOptions): Promise<TaskProblem[]>;
  /**
   * A person approves a task an agent made or changed. `seen` is the `updated_at` the person was
   * shown: a task that changed since is refused, not approved. `undefined` for an unknown key.
   */
  approve?(key: string, seen: string, o: CallOptions): Promise<Task | undefined>;
  /** What a selection may filter and sort by (`capabilities.query`). */
  queryFields?(o: CallOptions): Promise<QueryFields>;
  /** With `capabilities.prefixes`: the spaces or projects the source could hold, each by its key prefix (`id`). */
  keyPrefixOptions?(o: CallOptions): Promise<QueryValue[]>;
  /** The values of a field with `search_values` whose name contains `q` (all of them when `q` is empty). */
  queryValues?(
    query: { field: string; q: string; limit: number },
    o: CallOptions,
  ): Promise<QueryValue[]>;
  /** How many open tasks meet `where`, of how many open ones. */
  count?(query: { where: Condition[] }, o: CallOptions): Promise<QueryCount>;
}

/**
 * The core context holds no I/O. The host closes over what its adapter needs besides these (the
 * store root, the environment, `fetch`) when it registers the factory.
 */
export interface TaskAdapterContext {
  /** `options` of the source in `tasks.sources`, unchecked: the adapter validates it. */
  options: unknown;
  /** `prefix` of the source in `tasks.sources`, when the person gave one. */
  prefix?: string;
  /** Milliseconds since the epoch. */
  clock: () => number;
  random: () => number;
}
export type TaskAdapterFactory = (ctx: TaskAdapterContext) => TaskAdapter | Promise<TaskAdapter>;

export class TaskAdapterRegistry {
  private readonly factories = new Map<string, TaskAdapterFactory>();

  register(kind: string, factory: TaskAdapterFactory): void {
    if (this.factories.has(kind)) {
      throw new KodelError("CONFIG_INVALID", `the task adapter "${kind}" is registered twice`);
    }
    this.factories.set(kind, factory);
  }

  kinds(): string[] {
    return [...this.factories.keys()].sort();
  }

  async create(kind: string, ctx: TaskAdapterContext): Promise<TaskAdapter> {
    const factory = this.factories.get(kind);
    if (!factory) {
      throw new KodelError(
        "CONFIG_INVALID",
        `unknown task adapter "${kind}" (tasks.sources[].kind); known: ${this.kinds().join(", ") || "none"}`,
      );
    }
    const adapter = await factory(ctx);
    // An adapter written for another contract is refused with a message that names both, never
    // run in the hope that it fits.
    const declared: unknown = adapter.contract;
    if (declared !== TASK_CONTRACT) {
      throw new KodelError(
        "CONFIG_INVALID",
        `the task adapter "${kind}" was written for task contract ${String(declared)}; this kodel supports ${TASK_CONTRACT}`,
      );
    }
    if (adapter.kind !== kind) {
      throw new KodelError(
        "CONFIG_INVALID",
        `the task adapter registered as "${kind}" says it is "${adapter.kind}"`,
      );
    }
    return adapter;
  }
}

// ── checks of what the agent (or the CLI) sends ─────────────────────────────

const invalid = (message: string) => new KodelError("INVALID_TASK", message);
// biome-ignore lint/suspicious/noControlCharactersInRegex: this is what the check is for
const CONTROL = /[\u0000-\u001f\u007f]/;

function text(what: string, value: unknown, max: number, oneLine: boolean): string {
  if (typeof value !== "string") throw invalid(`${what} must be text`);
  if (value.trim() === "") throw invalid(`${what} must not be empty`);
  if (value.length > max) throw invalid(`${what} is longer than ${max} characters`);
  if (oneLine && /[\r\n]/.test(value)) throw invalid(`${what} must be one line`);
  return value;
}

/** A name from the schema (a status, a priority, a type), or a field name. */
export function checkName(what: string, value: unknown, max: number = TASK_LIMITS.name): string {
  const name = text(what, value, max, true);
  if (CONTROL.test(name)) throw invalid(`${what} has control characters`);
  return name;
}

/** A key, an id or a URL as a person typed it. */
export function checkKeyInput(what: string, value: unknown): string {
  const input = checkName(what, value, TASK_LIMITS.keyInput);
  return input.trim();
}

/** What an adapter answered: a key the core can hand on. */
export function checkResolvedKey(value: string): string {
  if (value === "" || value.length > TASK_LIMITS.key || CONTROL.test(value)) {
    throw new KodelError(
      "TASK_ADAPTER_FAILED",
      `the adapter returned a key that is not valid (1-${TASK_LIMITS.key} printable characters)`,
    );
  }
  return value;
}

export function checkRunId(what: string, value: unknown): string {
  if (typeof value !== "string" || !RUN_ID_PATTERN.test(value)) {
    throw invalid(`${what} is not a run id`);
  }
  return value;
}

export function checkFields(value: unknown): Record<string, FieldValue> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid("fields must be an object of name → value");
  }
  const entries = Object.entries(value);
  if (entries.length > TASK_LIMITS.fields) {
    throw invalid(`fields has more than ${TASK_LIMITS.fields} entries`);
  }
  // A plain object made with no prototype and no name that could reach one.
  const out: Record<string, FieldValue> = Object.create(null) as Record<string, FieldValue>;
  for (const [name, raw] of entries) {
    checkName("a field name", name, TASK_LIMITS.fieldName);
    if (name === "__proto__" || name === "constructor" || name === "prototype") {
      throw invalid(`"${name}" is not a field name`);
    }
    out[name] = fieldValue(name, raw);
  }
  return { ...out };
}

function fieldValue(name: string, raw: unknown): FieldValue {
  if (typeof raw === "string") {
    if (raw.length > TASK_LIMITS.fieldString) {
      throw invalid(
        `the value of field "${name}" is longer than ${TASK_LIMITS.fieldString} characters`,
      );
    }
    return raw;
  }
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "boolean") return raw;
  if (Array.isArray(raw)) {
    if (raw.length > TASK_LIMITS.fieldList) {
      throw invalid(`the value of field "${name}" has more than ${TASK_LIMITS.fieldList} items`);
    }
    return raw.map((item) => {
      if (typeof item !== "string" || item.length > TASK_LIMITS.fieldString) {
        throw invalid(
          `the items of field "${name}" must be text of at most ${TASK_LIMITS.fieldString} characters`,
        );
      }
      return item;
    });
  }
  throw invalid(
    `the value of field "${name}" must be text, a number, true/false or a list of text`,
  );
}

/** Labels as a caller gave them: bounded, each one line of a name, none twice. `[]` is allowed (no labels). */
export function checkLabels(what: string, value: unknown): string[] {
  if (!Array.isArray(value) || value.length > TASK_LIMITS.labels) {
    throw invalid(`${what} must be a list of at most ${TASK_LIMITS.labels} labels`);
  }
  const labels = value.map((label) =>
    checkName(`a label of ${what}`, label, TASK_LIMITS.label).trim(),
  );
  const seen = new Set<string>();
  for (const label of labels) {
    if (seen.has(label)) throw invalid(`"${label}" is listed twice in ${what}`);
    seen.add(label);
  }
  return labels;
}

export const LINK_LISTS = ["depends_on", "conflicts_with"] as const;
export type LinkList = (typeof LINK_LISTS)[number];
export const LINK_PATCH_KEYS = [
  "depends_on",
  "conflicts_with",
  "add_depends_on",
  "remove_depends_on",
  "add_conflicts_with",
  "remove_conflicts_with",
] as const;

/** A list of task keys as a caller gave it: bounded, each a key input, none twice. */
export function checkLinkKeys(what: string, value: unknown, allowEmpty = false): string[] {
  if (!Array.isArray(value) || value.length > TASK_LIMITS.links) {
    throw invalid(`${what} must be a list of at most ${TASK_LIMITS.links} task keys`);
  }
  if (value.length === 0 && !allowEmpty) {
    throw invalid(`${what} must name at least one task`);
  }
  const keys = value.map((key) => checkKeyInput(`a key of ${what}`, key));
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) throw invalid(`"${key}" is listed twice in ${what}`);
    seen.add(key);
  }
  return keys;
}

function validateLinkPatch(patch: TaskPatch): void {
  for (const list of LINK_LISTS) {
    const set = patch[list];
    const add = patch[`add_${list}`];
    const remove = patch[`remove_${list}`];
    // An empty list is not a way to clear: `clear` is, so that nothing is emptied by accident.
    if (set !== undefined) checkLinkKeys(list, set);
    if (add !== undefined) checkLinkKeys(`add_${list}`, add);
    if (remove !== undefined) checkLinkKeys(`remove_${list}`, remove);
    if (set !== undefined && (add !== undefined || remove !== undefined)) {
      throw invalid(
        `${list} sets the whole list; do not give add_${list} or remove_${list} with it`,
      );
    }
    if (add !== undefined && remove !== undefined) {
      const removed = new Set(remove.map((key) => key.trim()));
      const both = add.find((key) => removed.has(key.trim()));
      if (both !== undefined)
        throw invalid(`"${both.trim()}" is both added to and removed from ${list}`);
    }
  }
}

export function validateNewTask(input: NewTask): void {
  text("title", input.title, TASK_LIMITS.title, true);
  if (input.body !== undefined) {
    if (typeof input.body !== "string" || input.body.length > TASK_LIMITS.body) {
      throw invalid(`body must be text of at most ${TASK_LIMITS.body} characters`);
    }
  }
  if (input.comment !== undefined) text("comment", input.comment, TASK_LIMITS.comment, false);
  if (input.priority !== undefined) checkName("priority", input.priority);
  if (input.type !== undefined) checkName("type", input.type);
  if (input.run !== undefined) checkRunId("run", input.run);
  if (input.parent !== undefined) checkKeyInput("parent", input.parent);
  if (input.fields !== undefined) checkFields(input.fields);
  if (input.labels !== undefined) checkLabels("labels", input.labels);
  if (input.depends_on !== undefined) checkLinkKeys("depends_on", input.depends_on);
  if (input.conflicts_with !== undefined) checkLinkKeys("conflicts_with", input.conflicts_with);
  if (input.created_by !== undefined && input.created_by !== "agent") {
    throw invalid('created_by can only be "agent"');
  }
  if (input.assign_me !== undefined && input.assign_me !== true) {
    throw invalid("assign_me can only be true");
  }
}

export function validatePatch(patch: TaskPatch): void {
  const keys = Object.keys(patch).filter(
    (k) => k !== "by_agent" && (patch as Record<string, unknown>)[k] !== undefined,
  );
  if (patch.by_agent !== undefined && typeof patch.by_agent !== "boolean") {
    throw invalid("by_agent must be true or false");
  }
  if (keys.length === 0) {
    throw invalid("nothing to change: give at least one field besides the key");
  }
  if (patch.status !== undefined) checkName("status", patch.status);
  if (patch.priority !== undefined) checkName("priority", patch.priority);
  if (patch.type !== undefined) checkName("type", patch.type);
  if (patch.title !== undefined) text("title", patch.title, TASK_LIMITS.title, true);
  if (patch.body !== undefined) {
    if (typeof patch.body !== "string" || patch.body.length > TASK_LIMITS.body) {
      throw invalid(`body must be text of at most ${TASK_LIMITS.body} characters`);
    }
  }
  if (patch.comment !== undefined) text("comment", patch.comment, TASK_LIMITS.comment, false);
  if (patch.add_run !== undefined) checkRunId("add_run", patch.add_run);
  if (patch.parent !== undefined) checkKeyInput("parent", patch.parent);
  if (patch.moved_to !== undefined) checkKeyInput("moved_to", patch.moved_to);
  if (patch.fields !== undefined) checkFields(patch.fields);
  if (patch.labels !== undefined) checkLabels("labels", patch.labels);
  validateLinkPatch(patch);
  if (patch.clear !== undefined) {
    if (!Array.isArray(patch.clear) || patch.clear.length === 0 || patch.clear.length > 20) {
      throw invalid("clear must be a list of 1-20 names");
    }
    const seen = new Set<string>();
    for (const name of patch.clear) {
      const known =
        typeof name === "string" &&
        ((CLEARABLE as readonly string[]).includes(name) || CLEAR_FIELD.test(name));
      if (!known) {
        throw invalid(
          `cannot clear "${String(name)}"; clear takes ${CLEARABLE.join(", ")} or fields.<name>`,
        );
      }
      if (seen.has(name)) throw invalid(`"${name}" is listed twice in clear`);
      seen.add(name);
      const set =
        name === "body"
          ? patch.body
          : name === "priority"
            ? patch.priority
            : name === "type"
              ? patch.type
              : name === "parent"
                ? patch.parent
                : undefined;
      if (set !== undefined) throw invalid(`"${name}" is both set and cleared`);
      if (name === "depends_on" || name === "conflicts_with") {
        const touched =
          patch[name] !== undefined ||
          patch[`add_${name}`] !== undefined ||
          patch[`remove_${name}`] !== undefined;
        if (touched) throw invalid(`"${name}" is both changed and cleared`);
      }
      if (
        name.startsWith("fields.") &&
        patch.fields &&
        name.slice("fields.".length) in patch.fields
      ) {
        throw invalid(`"${name}" is both set and cleared`);
      }
    }
  }
}

export function validateFilter(filter: TaskFilter): void {
  if (!Number.isInteger(filter.limit) || filter.limit < 1 || filter.limit > TASK_LIMITS.listMax) {
    throw invalid(`limit must be a whole number from 1 to ${TASK_LIMITS.listMax}`);
  }
  if (!filter.state.every(isTaskState) || filter.state.length === 0) {
    throw invalid(`state must be a list of ${TASK_STATES.join(", ")}`);
  }
  if (filter.status !== undefined) checkName("status", filter.status);
  if (filter.label !== undefined) checkName("label", filter.label, TASK_LIMITS.label);
  if (filter.priority !== undefined) checkName("priority", filter.priority);
  if (filter.run !== undefined) checkRunId("run", filter.run);
  if (filter.parent !== undefined) checkKeyInput("parent", filter.parent);
  if (filter.cursor !== undefined) {
    if (
      typeof filter.cursor !== "string" ||
      filter.cursor === "" ||
      filter.cursor.length > TASK_LIMITS.cursor
    ) {
      throw invalid("cursor must be the `next` of a previous answer");
    }
  }
  if (filter.where !== undefined) checkConditions("where", filter.where);
  if (filter.order !== undefined) checkOrder("order", filter.order);
  if (filter.select !== undefined && filter.select !== false) {
    throw invalid("select can only be false");
  }
}

function queryText(what: string, value: unknown, max: number): string {
  const typed = checkName(what, value, max);
  if (typed !== typed.trim()) throw invalid(`${what} has spaces at its ends`);
  return typed;
}

/** Conditions as a caller or the settings gave them: bounded, known operators, values that are names. */
export function checkConditions(what: string, value: unknown): Condition[] {
  if (!Array.isArray(value) || value.length > TASK_LIMITS.conditions) {
    throw invalid(`${what} must be a list of at most ${TASK_LIMITS.conditions} conditions`);
  }
  return value.map((raw, n) => {
    const at = `${what}[${n}]`;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw invalid(`${at} must be { field, op, values }`);
    }
    const { field, op, values } = raw as Record<string, unknown>;
    queryText(`${at}.field`, field, TASK_LIMITS.queryField);
    if (typeof op !== "string" || !(QUERY_OPS as readonly string[]).includes(op)) {
      throw invalid(`${at}.op must be one of ${QUERY_OPS.join(", ")}`);
    }
    if (!Array.isArray(values) || values.length === 0) {
      throw invalid(`${at}.values must name at least one value`);
    }
    if (values.length > TASK_LIMITS.conditionValues) {
      throw invalid(`${at}.values has more than ${TASK_LIMITS.conditionValues} values`);
    }
    const seen = new Set<string>();
    for (const item of values) {
      const typed = queryText(`a value of ${at}`, item, TASK_LIMITS.conditionValue);
      if (seen.has(typed)) throw invalid(`"${typed}" is listed twice in ${at}.values`);
      seen.add(typed);
    }
    return { field: field as string, op: op as QueryOp, values: [...(values as string[])] };
  });
}

/** An order as a caller or the settings gave it: at most `orderKeys` keys, none twice. */
export function checkOrder(what: string, value: unknown): SortKey[] {
  if (!Array.isArray(value) || value.length > TASK_LIMITS.orderKeys) {
    throw invalid(`${what} must be a list of at most ${TASK_LIMITS.orderKeys} sort keys`);
  }
  const seen = new Set<string>();
  return value.map((raw, n) => {
    const at = `${what}[${n}]`;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw invalid(`${at} must be { field, dir }`);
    }
    const { field, dir } = raw as Record<string, unknown>;
    queryText(`${at}.field`, field, TASK_LIMITS.queryField);
    if (typeof dir !== "string" || !(SORT_DIRS as readonly string[]).includes(dir)) {
      throw invalid(`${at}.dir must be asc or desc`);
    }
    if (seen.has(field as string))
      throw invalid(`"${String(field)}" is sorted by twice in ${what}`);
    seen.add(field as string);
    return { field: field as string, dir: dir as SortDir };
  });
}

/**
 * What makes a selection unusable with a tracker's fields, in words: a field it does not have or that does not take
 * the operator, `@me` with nobody signed in, a sort key it cannot sort by. Empty when it fits.
 */
export function selectionProblems(selection: SourceSelection, fields: QueryFields): string[] {
  const known = new Map(fields.fields.map((f) => [f.id, f]));
  const out: string[] = [];
  for (const condition of selection.where ?? []) {
    const field = known.get(condition.field);
    if (field === undefined) {
      out.push(`the selection filters on "${condition.field}", a field the tracker does not have`);
    } else if (!field.ops.includes(condition.op)) {
      out.push(`"${field.name}" does not take ${condition.op}`);
    } else if (condition.values.includes(QUERY_ME) && fields.me === undefined) {
      out.push(
        `"${field.name}" is filtered by the signed-in user, and nobody is signed in to the tracker`,
      );
    }
  }
  for (const key of selection.order ?? []) {
    if ((known.get(key.field)?.sort?.length ?? 0) === 0) {
      out.push(`the tracker cannot sort by "${key.field}"`);
    }
  }
  return out;
}

/** The text two selections are compared by: conditions and values in a fixed order. */
export function canonicalSelection(selection: SourceSelection): string {
  const where = [...(selection.where ?? [])]
    .map((c) => ({ field: c.field, op: c.op, values: [...c.values].sort() }))
    .sort((a, b) =>
      `${a.field}\u0000${a.op}\u0000${a.values.join("\u0001")}`.localeCompare(
        `${b.field}\u0000${b.op}\u0000${b.values.join("\u0001")}`,
      ),
    );
  const order = (selection.order ?? []).map((k) => ({ field: k.field, dir: k.dir }));
  return JSON.stringify({ where, order });
}

/**
 * Whether the values a task has for a field meet a condition. `values` is empty when the task has none; `me` is
 * what `@me` stands for (no condition with `@me` holds when it is absent).
 */
export function conditionHolds(
  condition: Condition,
  values: readonly string[],
  me?: string,
): boolean {
  const wanted = condition.values.map((value) => (value === QUERY_ME ? me : value));
  const hit = (value: string | undefined) =>
    value === QUERY_NONE ? values.length === 0 : value !== undefined && values.includes(value);
  switch (condition.op) {
    case "is":
    case "any_of":
      return wanted.some(hit);
    case "none_of":
      return !wanted.some(hit);
  }
}

/** The fields a summary carries itself, whose value ids are the text in it: what the core can check on its own. */
export const SUMMARY_QUERY_FIELDS = ["label", "type", "priority", "status"] as const;

/** The values of a summary field as a condition reads them; `undefined` for a field the summary does not carry. */
export function summaryValues(task: TaskSummary, field: string): string[] | undefined {
  switch (field) {
    case "label":
      return task.labels ?? [];
    case "type":
      return task.type === undefined ? [] : [task.type];
    case "priority":
      return task.priority === undefined ? [] : [task.priority];
    case "status":
      return [task.status];
    default:
      return undefined;
  }
}

/**
 * Compare two tasks by an order: each key in turn (`value` gives a key's value: a number or text, `undefined` sorts
 * last whatever the direction), then the key of the task, so that the order is total and pages do not overlap.
 */
export function compareByOrder<T extends { key: string }>(
  order: readonly SortKey[],
  value: (task: T, field: string) => string | number | undefined,
): (a: T, b: T) => number {
  return (a, b) => {
    for (const key of order) {
      const x = value(a, key.field);
      const y = value(b, key.field);
      if (x === y) continue;
      if (x === undefined) return 1;
      if (y === undefined) return -1;
      const less = typeof x === "number" && typeof y === "number" ? x < y : String(x) < String(y);
      const sign = key.dir === "asc" ? 1 : -1;
      return (less ? -1 : 1) * sign;
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  };
}

// ── provenance kept by kodel ────────────────────────────────────────────────

/**
 * What kodel knows of a task's provenance in a source that does not keep it (no `capabilities.provenance`): the
 * marks the tracker would have, written by the host beside the person's settings, so an agent's task waits for an
 * approval there as it does in the local tracker.
 */
export interface TaskProvenanceRecord {
  created_by?: "agent";
  /** ISO 8601, by the host's clock: when the agent made it. */
  created_at?: string;
  created_in_run?: string;
  /** ISO 8601: the last time an agent changed the title, body, status, priority or parent. */
  agent_edited_at?: string;
  /** ISO 8601: the last approval of a person. */
  approved_at?: string;
}

/** Where the host keeps those records, one per task of a source; the clock is the host's. */
export interface TaskProvenanceStore {
  read(source: string, key: string): Promise<TaskProvenanceRecord | undefined>;
  /** An agent made the task (in `run`, when one was named). */
  created(source: string, key: string, run: string | undefined): Promise<void>;
  /** An agent changed the title, body, status, priority or parent. */
  edited(source: string, key: string): Promise<void>;
  /**
   * A person approved the task: the approval is later than every mark of the record and than `notBefore` (ms, the
   * tracker's own creation time), also when the clock has not moved since.
   */
  approve(source: string, key: string, notBefore: number): Promise<TaskProvenanceRecord>;
}

// ── tasks published to another source ───────────────────────────────────────

/** A task published from one source to another (`kodel task publish`): the old key and where it went. */
export interface TaskMove {
  from: { source: string; key: string };
  to: { source: string; key: string };
  /** ISO 8601, by the host's clock. */
  at: string;
  by: "person" | "agent";
}

/**
 * Where the host keeps the moves, beside the person's settings and never in the repository: what a run's task key
 * reads as in the history (`kodel report`, `history_*`, `manager_*`) follows them, so an agent must not write one.
 */
export interface TaskMoveStore {
  /** Note a move; the clock is the host's. */
  moved(move: Omit<TaskMove, "at">): Promise<void>;
  /** The move of a key, if it was published. */
  read(key: string): Promise<TaskMove | undefined>;
}

/** How many moves `followMoves` walks before it stops: a task published on and on is still found, a loop is not. */
export const MAX_MOVE_HOPS = 8;

/** The key a task lives at now: `key` followed through its moves. Stops at a loop, and at `MAX_MOVE_HOPS`. */
export async function followMoves(
  key: string,
  read: (key: string) => Promise<TaskMove | undefined>,
): Promise<string> {
  let at = key;
  const seen = new Set([key]);
  for (let hop = 0; hop < MAX_MOVE_HOPS; hop += 1) {
    const move = await read(at);
    if (move === undefined || seen.has(move.to.key)) return at;
    at = move.to.key;
    seen.add(at);
  }
  return at;
}
