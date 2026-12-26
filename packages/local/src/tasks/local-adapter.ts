/**
 * The `local` task adapter: one YAML file per task in `<store root>/tasks/<KEY>.yaml`.
 *
 * Keys are `<PREFIX>-<4 random characters>` with no counter, so nothing is shared between branches
 * or processes; the `id` is the suffix and is unique whatever the prefix. A task is a file, so
 * two branches that add tasks do not touch one file. `parent` is stored on the child only: the
 * parent's file is not written when a subtask is added.
 *
 * Stored data (AGENTS.md): `v: 1` on every record; a file written in a format this engine does not
 * know is reported, not hidden and not rewritten.
 */
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  applyLinkPatch,
  blockedBy,
  buildGraph,
  type CallOptions,
  type Comment,
  type Condition,
  conditionHolds,
  cycles,
  dependencyRefs,
  findCycle,
  hasLinkPatch,
  KodelError,
  type LinkPatch,
  type NewTask,
  needsApproval,
  OPEN_STATES,
  type QueryCount,
  type QueryFields,
  type QueryValue,
  type SortKey,
  type StatusInfo,
  type SubtaskRef,
  spellCycle,
  TASK_CONTRACT,
  TASK_LIMITS,
  type Task,
  type TaskAdapter,
  type TaskAdapterCapabilities,
  type TaskAdapterContext,
  type TaskFilter,
  type TaskLinks,
  type TaskPatch,
  type TaskProblem,
  type TaskSchema,
  type TaskState,
  type TaskSummary,
} from "@kodel-ai/pipeline-core";
import { parse, stringify } from "yaml";
import { z } from "zod/v3";

/** The format of the task files this engine writes. */
export const LOCAL_TASK_FORMAT = 1;
export const TASKS_DIR = "tasks";
export const DEFAULT_PREFIX = "TASK";

// No 0 O 1 I L U: a key read aloud or from a screen is not mistaken.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const SUFFIX_LENGTH = 4;
const SUFFIX_CLASS = "[2-9A-HJKMNP-TV-Z]{4}";
const KEY = new RegExp(`^([A-Z][A-Z0-9]{1,9})-(${SUFFIX_CLASS})$`);
const SUFFIX_ONLY = new RegExp(`^${SUFFIX_CLASS}$`);
const FILE = new RegExp(`^([A-Z][A-Z0-9]{1,9}-${SUFFIX_CLASS})\\.yaml$`);
const ATTEMPTS = 10;

// The files of a repository are not trusted (a repository may be somebody else's): what is read from
// them is bounded, so a hostile folder cannot freeze the server or flood the agent.
/** A task file is a few hundred bytes; one bigger than this is not read. */
export const MAX_FILE_BYTES = 64 * 1024;
/** The most task files the adapter reads or creates. */
export const MAX_TASKS = 5_000;
/** The most `problems` an answer carries (the rest are counted), and the longest quoted value. */
const MAX_PROBLEMS = 50;
const QUOTE = 40;
/** How long an update waits for another writer of the same task, and when a lock is stale. */
const LOCK_WAIT_MS = 3_000;
const LOCK_STALE_MS = 15_000;

const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;
/** A value taken from a file, as a short quoted string for a message. */
const quoted = (value: unknown): string => JSON.stringify(clip(String(value), QUOTE));

const STATUS_NAMES = ["todo", "progress", "done", "declined"] as const;
type StatusName = (typeof STATUS_NAMES)[number];
const STATUSES: (StatusInfo & { name: StatusName })[] = [
  { name: "todo", state: "todo", description: "Not started." },
  { name: "progress", state: "progress", description: "Being worked on." },
  { name: "done", state: "done", description: "Finished." },
  {
    name: "declined",
    state: "done",
    description: "Will not be done; the reason goes in a comment.",
  },
];
const PRIORITY_NAMES = ["high", "normal", "low"] as const;
type PriorityName = (typeof PRIORITY_NAMES)[number];
const PRIORITIES = [
  { name: "high", description: "Do it before the others." },
  { name: "normal", description: "The default." },
  { name: "low", description: "When there is time." },
];
const DEFAULT_PRIORITY: PriorityName = "normal";

const CAPABILITIES: TaskAdapterCapabilities = {
  subtasks: true,
  runs: "full",
  comment: "append",
  fields: false,
  priority: true,
  types: false,
  provenance: true,
  links: true,
  moves: true,
  labels: true,
  query: true,
};

/** What a selection of the local tracker filters and sorts by: all of it on its own, from the files it reads. */
const QUERY_FIELDS: QueryFields = {
  groups: [{ id: "task", name: "Task" }],
  fields: [
    {
      id: "status",
      name: "Status",
      group: "task",
      kind: "option",
      multi: false,
      ops: ["is", "any_of", "none_of"],
      values: [
        { id: "todo", name: "todo", description: "Not started." },
        { id: "progress", name: "progress", description: "Being worked on." },
      ],
      native: { filter: true, sort: false },
    },
    {
      id: "priority",
      name: "Priority",
      group: "task",
      kind: "option",
      multi: false,
      ops: ["is", "any_of", "none_of"],
      values: PRIORITY_NAMES.map((name) => ({ id: name, name })),
      sort: [
        { dir: "desc", label: "Most urgent first" },
        { dir: "asc", label: "Least urgent first" },
      ],
      native: { filter: true, sort: true },
    },
    {
      id: "label",
      name: "Label",
      group: "task",
      kind: "label",
      multi: true,
      ops: ["is", "any_of", "none_of"],
      search_values: true,
      none_value: true,
      native: { filter: true, sort: false },
    },
    {
      id: "created",
      name: "Created",
      group: "task",
      kind: "date",
      multi: false,
      ops: [],
      sort: [
        { dir: "desc", label: "Newest first" },
        { dir: "asc", label: "Oldest first" },
      ],
      native: { filter: false, sort: true },
    },
    {
      id: "updated",
      name: "Updated",
      group: "task",
      kind: "date",
      multi: false,
      ops: [],
      sort: [
        { dir: "desc", label: "Recently updated first" },
        { dir: "asc", label: "Least recently updated first" },
      ],
      native: { filter: false, sort: true },
    },
  ],
};

const PREFIX = /^[A-Z][A-Z0-9]{1,9}$/;

/**
 * The local source of `tasks.sources`: its `prefix` (the keys it makes; `TASK` when absent) and its `options`,
 * which it has none of.
 */
export function parseLocalOptions(options: unknown, prefix?: string): { prefix: string } {
  const where = "tasks.sources (the local source)";
  if (
    options !== undefined &&
    options !== null &&
    (typeof options !== "object" || Array.isArray(options) || Object.keys(options).length > 0)
  ) {
    const keys =
      typeof options === "object" && options !== null ? `: ${Object.keys(options).join(", ")}` : "";
    throw new KodelError("CONFIG_INVALID", `${where}: the local source takes no options${keys}`);
  }
  if (prefix !== undefined && !PREFIX.test(prefix)) {
    throw new KodelError(
      "CONFIG_INVALID",
      `${where}: prefix must be 2-10 capital letters or digits, starting with a letter`,
    );
  }
  return { prefix: prefix ?? DEFAULT_PREFIX };
}

// A link list that is not a short list of short strings makes the file a problem, like any other
// malformed field. A well-formed key that names no task does not: it blocks its own task only.
const linkList = z.array(z.string().min(1).max(TASK_LIMITS.key)).max(TASK_LIMITS.links).optional();

const recordSchema = z
  .object({
    v: z.number().int().min(1),
    id: z.string().min(1),
    key: z.string().min(1),
    title: z.string().min(1),
    body: z.string().optional(),
    priority: z.enum(PRIORITY_NAMES),
    status: z.enum(STATUS_NAMES),
    comments: z
      .array(z.object({ at: z.string(), text: z.string(), by: z.string().optional() }))
      .optional(),
    parent: z.string().optional(),
    depends_on: linkList,
    conflicts_with: linkList,
    // An optional key of format 1: an older kodel keeps it when it rewrites the task (passthrough).
    labels: z.array(z.string().min(1).max(TASK_LIMITS.label)).max(TASK_LIMITS.labels).optional(),
    runs: z.array(z.string()).optional(),
    created_at: z.string(),
    updated_at: z.string(),
    created_by: z.literal("agent").optional(),
    created_in_run: z.string().optional(),
    agent_edited_at: z.string().optional(),
    approved_at: z.string().optional(),
    moved_to: z.string().min(1).max(TASK_LIMITS.key).optional(),
  })
  // Keys a later minor of the format adds are kept when a task is rewritten.
  .passthrough();
type Rec = z.infer<typeof recordSchema>;

const FIELD_ORDER = [
  "v",
  "id",
  "key",
  "title",
  "body",
  "priority",
  "status",
  "comments",
  "parent",
  "depends_on",
  "conflicts_with",
  "labels",
  "runs",
  "created_at",
  "updated_at",
  "created_by",
  "created_in_run",
  "agent_edited_at",
  "approved_at",
  "moved_to",
];

/** The file as a person reads it: the usual fields in a fixed order, anything extra after them. */
function serialize(record: Rec): string {
  const ordered: Record<string, unknown> = {};
  for (const name of FIELD_ORDER) if (record[name] !== undefined) ordered[name] = record[name];
  for (const [name, value] of Object.entries(record)) {
    if (!(name in ordered) && value !== undefined) ordered[name] = value;
  }
  return stringify(ordered);
}

const stateOf = (status: StatusName): TaskState =>
  STATUSES.find((s) => s.name === status)?.state ?? "todo";

const invalid = (message: string) => new KodelError("INVALID_TASK", message);
const priorityRank = (p: PriorityName) => PRIORITY_NAMES.indexOf(p);

/** The values of a record for a field of a condition. */
function recordValues(record: Rec, field: string): string[] {
  switch (field) {
    case "status":
      return [record.status];
    case "priority":
      return [record.priority];
    case "label":
      return record.labels ?? [];
    default:
      throw invalid(
        `the local tracker cannot filter by "${field}"; it filters by status, priority and label`,
      );
  }
}

/** The value of a record for a sort key: a higher priority sorts as more. */
function sortValue(record: Rec, field: string): string | number {
  switch (field) {
    case "priority":
      return PRIORITY_NAMES.length - 1 - priorityRank(record.priority);
    case "created":
      return record.created_at;
    case "updated":
      return record.updated_at;
    default:
      throw invalid(
        `the local tracker cannot sort by "${field}"; it sorts by priority, created and updated`,
      );
  }
}

type SortTuple = (string | number)[];

/** Two rows by an order: each key in turn, then the key of the task (the order is total). */
function compareTuples(
  order: readonly SortKey[],
  a: SortTuple,
  ak: string,
  b: SortTuple,
  bk: string,
): number {
  for (const [n, key] of order.entries()) {
    const x = a[n] as string | number;
    const y = b[n] as string | number;
    if (x === y) continue;
    return (x < y ? -1 : 1) * (key.dir === "asc" ? 1 : -1);
  }
  return ak < bk ? -1 : ak > bk ? 1 : 0;
}

interface Loaded {
  records: Map<string, Rec>;
  problems: TaskProblem[];
  /** The parent a task is shown under: none for an orphan or a member of a cycle. */
  parentOf: Map<string, string | undefined>;
  children: Map<string, Rec[]>;
  /** The conflicts of a task read from both sides: its own list and every file that names it. */
  conflicts: Map<string, Set<string>>;
  /** The open tasks that depend on a task. */
  dependents: Map<string, string[]>;
  /** How many problems the cap of `problems` left out (its last line already says so). */
  problemsOmitted: number;
}

const unique = (keys: readonly string[] | undefined): string[] => [...new Set(keys ?? [])];

export interface LocalTaskAdapterOptions {
  /** `<store root>/tasks` is where the files are. */
  storeRoot: string;
  prefix?: string;
  clock: () => number;
  random: () => number;
  /** The most tasks it reads or creates; `MAX_TASKS` unless a test says less. */
  maxTasks?: number;
  /** Reads a task file's text; `readFile` unless a test counts the reads. */
  readText?: (path: string) => Promise<string>;
}

/** How many task files are looked at at once when the folder is read. */
const READ_CONCURRENCY = 32;

type FileRead = { record: Rec } | { problem: string };

export class LocalTaskAdapter implements TaskAdapter {
  readonly contract = TASK_CONTRACT;
  readonly kind = "local";
  readonly capabilities = CAPABILITIES;
  private readonly dir: string;
  private readonly prefix: string;
  private readonly maxTasks: number;
  /**
   * What each file held when it was last read, by its name, with the stamp of the file then (inode, size, change and
   * modification times). A list reads the whole folder; a file whose stamp is unchanged is not read and parsed again.
   * A write replaces the file (a new inode) and changes its stamp, so nothing stale is ever served.
   */
  private readonly reads = new Map<string, { stamp: string; read: FileRead }>();

  constructor(private readonly options: LocalTaskAdapterOptions) {
    this.dir = join(options.storeRoot, TASKS_DIR);
    this.prefix = options.prefix ?? DEFAULT_PREFIX;
    this.maxTasks = options.maxTasks ?? MAX_TASKS;
  }

  // ── keys ──────────────────────────────────────────────────────────────────

  private file(key: string): string {
    // Only a key that matched the pattern gets here: no separator can be in it.
    return join(this.dir, `${key}.yaml`);
  }

  /**
   * The folder must be a real folder: one that is a link (a repository can commit one) would send
   * every read and write somewhere else. `undefined` when it is not there yet.
   */
  private async checkDir(): Promise<boolean> {
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new KodelError(
        "TASK_ADAPTER_FAILED",
        `the tasks folder cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"})`,
      );
    }
    if (!info.isDirectory()) {
      throw new KodelError(
        "TASK_ADAPTER_FAILED",
        `the tasks folder (${TASKS_DIR}) is not a plain folder (a link, say); Kodel does not follow it`,
      );
    }
    return true;
  }

  private async ensureDir(): Promise<void> {
    if (!(await this.checkDir())) await mkdir(this.dir, { recursive: true });
  }

  private async names(): Promise<string[]> {
    if (!(await this.checkDir())) return [];
    return (await readdir(this.dir)).filter((n) => FILE.test(n)).sort();
  }

  // The files are local and quick: the call options (a timeout signal) are accepted and unused.
  async resolveKey(input: string, _o?: CallOptions): Promise<string | undefined> {
    const typed = input.trim().toUpperCase();
    if (KEY.test(typed)) return typed;
    if (SUFFIX_ONLY.test(typed)) {
      // A bare suffix is the id; it is unique whatever the prefix, so there is at most one.
      const found = (await this.names()).find((n) => n.endsWith(`-${typed}.yaml`));
      return found?.replace(/\.yaml$/, "");
    }
    return undefined;
  }

  private newSuffix(taken: Set<string>): string {
    for (let i = 0; i < 100; i += 1) {
      let suffix = "";
      for (let c = 0; c < SUFFIX_LENGTH; c += 1) {
        const at = Math.min(
          ALPHABET.length - 1,
          Math.floor(this.options.random() * ALPHABET.length),
        );
        suffix += ALPHABET[at];
      }
      if (!taken.has(suffix)) return suffix;
    }
    throw new KodelError(
      "TASK_KEY_UNAVAILABLE",
      "could not find a free key; is the tasks folder nearly full?",
    );
  }

  private now(): string {
    return new Date(this.options.clock()).toISOString();
  }

  // ── reading ───────────────────────────────────────────────────────────────

  private async readFileRecord(key: string): Promise<FileRead | undefined> {
    // What is said about a file here never quotes its content: a problem is reported to the agent
    // and the terminal, and a hostile file must not be able to put its own words there.
    const path = this.file(key);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(path);
    } catch (error) {
      this.reads.delete(key);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      return { problem: `cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"})` };
    }
    // `lstat`, not `stat`: a link (a repository can commit one) is not followed to a file outside it.
    if (!info.isFile()) return { problem: "is not a plain file (a link, say); it is ignored" };
    if (info.size > MAX_FILE_BYTES) {
      return { problem: `is larger than ${MAX_FILE_BYTES / 1024} KB; it is ignored` };
    }
    const stamp = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    const kept = this.reads.get(key);
    if (kept !== undefined && kept.stamp === stamp) {
      // A copy: a caller may change the record it is given before it writes it.
      return "record" in kept.read ? { record: structuredClone(kept.read.record) } : kept.read;
    }
    let text: string;
    try {
      text = await (this.options.readText ?? ((p: string) => readFile(p, "utf8")))(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      return { problem: `cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"})` };
    }
    const read = this.parseRecord(key, text);
    this.reads.set(key, { stamp, read });
    return "record" in read ? { record: structuredClone(read.record) } : read;
  }

  private parseRecord(key: string, text: string): FileRead {
    let raw: unknown;
    try {
      raw = parse(text);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      return { problem: `is not valid YAML (${typeof code === "string" ? code : "syntax error"})` };
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { problem: "is not a task record" };
    }
    const v = (raw as { v?: unknown }).v;
    if (typeof v === "number" && v > LOCAL_TASK_FORMAT) {
      return { problem: `was written in task format ${clip(String(v), 12)}; upgrade kodel` };
    }
    const parsed = recordSchema.safeParse(raw);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      return { problem: `is not a valid task (${first?.path.join(".") || "record"})` };
    }
    const record = parsed.data;
    const suffix = key.slice(key.lastIndexOf("-") + 1);
    if (record.key !== key) return { problem: "holds another key than its name says" };
    if (record.id !== suffix) return { problem: "holds another id than its name says" };
    return { record };
  }

  /** Every task file of the folder, with what is wrong with the files that cannot be used. */
  private async load(): Promise<Loaded> {
    const records = new Map<string, Rec>();
    const problems: TaskProblem[] = [];
    const names = await this.names();
    if (names.length > this.maxTasks) {
      problems.push({
        message: `there are more than ${this.maxTasks} task files; only the first ${this.maxTasks} are read`,
      });
    }
    const taken = names.slice(0, this.maxTasks);
    const keys = taken.map((name) => name.replace(/\.yaml$/, ""));
    // The files are read a few at a time, and kept in the order of their names.
    const reads: (FileRead | undefined)[] = [];
    for (let at = 0; at < keys.length; at += READ_CONCURRENCY) {
      reads.push(
        ...(await Promise.all(
          keys.slice(at, at + READ_CONCURRENCY).map((key) => this.readFileRecord(key)),
        )),
      );
    }
    const present = new Set(keys);
    for (const key of this.reads.keys()) if (!present.has(key)) this.reads.delete(key);
    keys.forEach((key, at) => {
      const read = reads[at];
      if (!read) return;
      if ("problem" in read) problems.push({ key, message: `${taken[at]} ${read.problem}` });
      else records.set(key, read.record);
    });

    // Every chain of parents is walked once, so a long chain costs what it is long: a hostile
    // folder of thousands of files that name each other must not be able to freeze the server.
    const parentOf = new Map<string, string | undefined>();
    const cyclic = new Set<string>();
    const walked = new Set<string>();
    for (const start of records.keys()) {
      if (walked.has(start)) continue;
      const path: string[] = [];
      const onPath = new Set<string>();
      let at: string | undefined = start;
      while (at !== undefined && records.has(at) && !walked.has(at)) {
        if (onPath.has(at)) {
          for (const member of path.slice(path.indexOf(at))) cyclic.add(member);
          break;
        }
        onPath.add(at);
        path.push(at);
        at = records.get(at)?.parent;
      }
      for (const key of path) walked.add(key);
    }
    for (const [key, record] of records) {
      let parent = record.parent;
      if (parent !== undefined && !records.has(parent)) {
        problems.push({
          key,
          message: `${key} names the parent ${quoted(parent)}, which is not here (is its branch merged?); it is shown as a top-level task`,
        });
        parent = undefined;
      } else if (cyclic.has(key)) {
        problems.push({
          key,
          message: `${key} is part of a cycle of parents (two branches may have been merged); it is shown as a top-level task`,
        });
        parent = undefined;
      }
      parentOf.set(key, parent);
    }
    const children = new Map<string, Rec[]>();
    for (const [key, record] of records) {
      const parent = parentOf.get(key);
      if (parent === undefined) continue;
      const kids = children.get(parent);
      if (kids) kids.push(record);
      else children.set(parent, [record]);
    }
    let problemsOmitted = 0;
    if (problems.length > MAX_PROBLEMS) {
      problemsOmitted = problems.length - MAX_PROBLEMS;
      problems.length = MAX_PROBLEMS;
      problems.push({ message: `and ${problemsOmitted} more problems` });
    }
    const conflicts = new Map<string, Set<string>>();
    const dependents = new Map<string, string[]>();
    const conflict = (a: string, b: string) => {
      const known = conflicts.get(a);
      if (known) known.add(b);
      else conflicts.set(a, new Set([b]));
    };
    for (const [key, record] of records) {
      for (const other of record.conflicts_with ?? []) {
        if (other === key) continue;
        conflict(key, other);
        if (records.has(other)) conflict(other, key);
      }
      if (stateOf(record.status) === "done") continue;
      for (const dependency of unique(record.depends_on)) {
        const known = dependents.get(dependency);
        if (known) known.push(key);
        else dependents.set(dependency, [key]);
      }
    }
    return { records, problems, parentOf, children, conflicts, dependents, problemsOmitted };
  }

  /** The links of a task as they are shown: its own lists and what the other files say about it. */
  private linksOf(record: Rec, loaded: Loaded): TaskLinks {
    const out: TaskLinks = {};
    const dependsOn = unique(record.depends_on);
    if (dependsOn.length > 0) {
      out.depends_on = dependsOn;
      out.dependencies = dependencyRefs(dependsOn, (key) => {
        const dependency = loaded.records.get(key);
        if (dependency === undefined) return undefined;
        return {
          closed: stateOf(dependency.status) === "done",
          declined: dependency.status === "declined",
          needs_approval: needsApproval(dependency),
        };
      });
      // A finished task is held back by nothing, whatever its dependencies say.
      const by = stateOf(record.status) === "done" ? [] : blockedBy(out);
      if (by.length > 0) out.blocked_by = by;
    }
    // A finished task holds nobody back.
    const blocks =
      stateOf(record.status) === "done"
        ? []
        : [...(loaded.dependents.get(record.key) ?? [])].sort();
    if (blocks.length > 0) out.blocks = blocks.slice(0, TASK_LIMITS.linksShown);
    const conflicts = [
      ...new Set([...unique(record.conflicts_with), ...(loaded.conflicts.get(record.key) ?? [])]),
    ]
      .filter((key) => key !== record.key)
      .sort();
    if (conflicts.length > 0) out.conflicts_with = conflicts.slice(0, TASK_LIMITS.linksShown);
    return out;
  }

  /**
   * What is wrong with the links, for `kodel task doctor` only: a link that names no task and a
   * cycle hold back their own tasks, they do not make the list incomplete.
   */
  private linkProblems(loaded: Loaded): TaskProblem[] {
    const problems: TaskProblem[] = [];
    for (const [key, record] of loaded.records) {
      for (const dependency of unique(record.depends_on)) {
        if (loaded.records.has(dependency)) continue;
        problems.push({
          key,
          message: `${key} depends on ${quoted(dependency)}, which is not here (is its branch merged?); kodel daemon does not start ${key} until the link is removed`,
        });
      }
      for (const other of unique(record.conflicts_with)) {
        if (loaded.records.has(other)) continue;
        problems.push({
          key,
          message: `${key} names a conflict with ${quoted(other)}, which is not here (is its branch merged?)`,
        });
      }
    }
    const graph = buildGraph([...loaded.records.values()]);
    for (const group of cycles(graph)) {
      const first = group[0] as string;
      const members = new Set(group);
      const inGroup = (key: string) =>
        members.has(key) ? (graph.dependsOn.get(key) ?? []).filter((k) => members.has(k)) : [];
      const cycle = findCycle(first, inGroup(first), inGroup) ?? [first, first];
      problems.push({
        key: first,
        message: `a cycle of depends_on: ${spellCycle(cycle)} (two branches may have been merged); kodel daemon starts none of them until one link is removed`,
      });
    }
    return problems;
  }

  private order = (a: Rec, b: Rec): number =>
    priorityRank(a.priority) - priorityRank(b.priority) ||
    (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0) ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

  private toTask(record: Rec, parent: string | undefined, links: TaskLinks = {}): Task {
    // Writes are bounded by the core's limits; what is read is bounded again, because a file a
    // person did not write through the tools may say anything.
    const comments: Comment[] = (record.comments ?? []).map((c) => {
      const text = clip(c.text, TASK_LIMITS.comment);
      return c.by === undefined
        ? { text, at: clip(c.at, 40) }
        : { text, at: clip(c.at, 40), by: clip(c.by, 80) };
    });
    const last = comments[comments.length - 1];
    const task: Task = {
      id: record.id,
      key: record.key,
      title: clip(record.title, TASK_LIMITS.title),
      status: record.status,
      state: stateOf(record.status),
      priority: record.priority,
      runs: (record.runs ?? []).slice(0, TASK_LIMITS.runs).map((r) => clip(r, 40)),
      created_at: clip(record.created_at, 40),
      updated_at: clip(record.updated_at, 40),
    };
    if (record.body !== undefined) task.body = clip(record.body, TASK_LIMITS.body);
    if (last) {
      task.comment = last.text;
      task.comments = comments;
    }
    if (parent !== undefined) task.parent = parent;
    if (record.labels?.length) task.labels = [...record.labels];
    if (record.created_by !== undefined) task.created_by = record.created_by;
    if (record.created_in_run !== undefined) task.created_in_run = clip(record.created_in_run, 40);
    if (record.agent_edited_at !== undefined)
      task.agent_edited_at = clip(record.agent_edited_at, 40);
    if (record.approved_at !== undefined) task.approved_at = clip(record.approved_at, 40);
    if (record.moved_to !== undefined) task.moved_to = record.moved_to;
    return Object.assign(task, links);
  }

  private summary(record: Rec, loaded: Loaded): TaskSummary {
    const comments = record.comments ?? [];
    const s: TaskSummary = {
      id: record.id,
      key: record.key,
      title: clip(record.title, TASK_LIMITS.title),
      status: record.status,
      state: stateOf(record.status),
      priority: record.priority,
      run_count: (record.runs ?? []).length,
      created_at: clip(record.created_at, 40),
      updated_at: clip(record.updated_at, 40),
      ...this.linksOf(record, loaded),
    };
    const last = comments[comments.length - 1];
    if (last) s.comment = clip(last.text, TASK_LIMITS.comment);
    const parent = loaded.parentOf.get(record.key);
    if (parent !== undefined) s.parent = parent;
    if (record.labels?.length) s.labels = [...record.labels];
    if (needsApproval(record)) s.needs_approval = true;
    if (record.created_in_run !== undefined) s.created_in_run = clip(record.created_in_run, 40);
    if (record.moved_to !== undefined) s.moved_to = record.moved_to;
    const kids = loaded.children.get(record.key) ?? [];
    if (kids.length > 0) {
      s.subtasks = {
        total: kids.length,
        done: kids.filter((k) => stateOf(k.status) === "done").length,
      };
    }
    return s;
  }

  // ── the contract ──────────────────────────────────────────────────────────

  async schema(query: { key?: string; type?: string }, _o?: CallOptions): Promise<TaskSchema> {
    const schema: TaskSchema = { statuses: STATUSES, priorities: PRIORITIES, fields: [] };
    if (query.key !== undefined) {
      const key = await this.resolveKey(query.key);
      const read = key === undefined ? undefined : await this.readFileRecord(key);
      if (!read || "problem" in read) {
        throw new KodelError("TASK_NOT_FOUND", `there is no task "${query.key}"`);
      }
      schema.transitions = STATUSES.filter((s) => s.name !== read.record.status).map((s) => ({
        to: s.name,
      }));
    }
    return schema;
  }

  private checkPriority(name: string): PriorityName {
    if (!(PRIORITY_NAMES as readonly string[]).includes(name)) {
      throw invalid(
        `there is no priority "${name}"; the priorities are: ${PRIORITY_NAMES.join(", ")}`,
      );
    }
    return name as PriorityName;
  }

  private checkStatus(name: string): StatusName {
    if (!(STATUS_NAMES as readonly string[]).includes(name)) {
      throw invalid(`there is no status "${name}"; the statuses are: ${STATUS_NAMES.join(", ")}`);
    }
    return name as StatusName;
  }

  private unsupported(what: string): KodelError {
    return new KodelError("TASK_UNSUPPORTED", `the local task adapter has no ${what}`);
  }

  async create(input: NewTask, _o?: CallOptions): Promise<Task> {
    if (input.type !== undefined) throw this.unsupported("task types");
    if (input.fields !== undefined) throw this.unsupported("fields");
    const priority =
      input.priority === undefined ? DEFAULT_PRIORITY : this.checkPriority(input.priority);
    let parentKey: string | undefined;
    if (input.parent !== undefined) {
      parentKey = await this.resolveKey(input.parent);
      const read = parentKey === undefined ? undefined : await this.readFileRecord(parentKey);
      if (!read || "problem" in read) {
        throw new KodelError("TASK_NOT_FOUND", `there is no parent task "${input.parent}"`);
      }
    }
    let linked: Loaded | undefined;
    const links = { depends_on: [] as string[], conflicts_with: [] as string[] };
    if (input.depends_on !== undefined || input.conflicts_with !== undefined) {
      linked = await this.load();
      for (const list of ["depends_on", "conflicts_with"] as const) {
        for (const typed of unique(input[list])) {
          const key = (await this.resolveKey(typed)) ?? typed;
          if (!linked.records.has(key)) {
            throw new KodelError("TASK_NOT_FOUND", `there is no task "${typed}" (${list})`);
          }
          if (!links[list].includes(key)) links[list].push(key);
        }
        if (links[list].length > TASK_LIMITS.links) {
          throw invalid(`${list} takes at most ${TASK_LIMITS.links} tasks`);
        }
      }
    }
    const at = this.now();
    await this.ensureDir();
    const existing = await this.names();
    // A steered or runaway agent must not be able to fill the repository with tasks.
    if (existing.length >= this.maxTasks) {
      throw invalid(
        `the backlog already has ${this.maxTasks} tasks, the most the local adapter keeps; finish or decline some first`,
      );
    }
    const taken = new Set(existing.map((n) => n.slice(-"XXXX.yaml".length, -".yaml".length)));
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const suffix = this.newSuffix(taken);
      const key = `${this.prefix}-${suffix}`;
      const record: Rec = {
        v: LOCAL_TASK_FORMAT,
        id: suffix,
        key,
        title: input.title,
        priority,
        status: "todo",
        created_at: at,
        updated_at: at,
      };
      if (input.body !== undefined) record.body = input.body;
      if (input.labels !== undefined && input.labels.length > 0) record.labels = [...input.labels];
      if (input.comment !== undefined) record.comments = [{ at, text: input.comment }];
      if (parentKey !== undefined) record.parent = parentKey;
      if (links.depends_on.length > 0) record.depends_on = links.depends_on;
      if (links.conflicts_with.length > 0) record.conflicts_with = links.conflicts_with;
      if (input.run !== undefined) {
        record.runs = [input.run];
        // Whoever made it: the run it was found in is not a run that started it.
        record.created_in_run = input.run;
      }
      if (input.created_by === "agent") record.created_by = "agent";
      try {
        // `wx`: a key somebody took meanwhile is never overwritten.
        await writeFile(this.file(key), serialize(record), { flag: "wx" });
        return this.toTask(
          record,
          record.parent,
          linked === undefined ? {} : this.linksOf(record, linked),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        taken.add(suffix);
      }
    }
    throw new KodelError("TASK_KEY_UNAVAILABLE", `no free key after ${ATTEMPTS} attempts`);
  }

  async get(
    input: string,
    _o?: CallOptions,
  ): Promise<{ task: Task; subtasks: SubtaskRef[]; subtasks_truncated?: boolean } | undefined> {
    const key = await this.resolveKey(input);
    if (key === undefined) return undefined;
    const read = await this.readFileRecord(key);
    if (!read) return undefined;
    if ("problem" in read) {
      throw new KodelError("TASK_ADAPTER_FAILED", `${key}.yaml ${read.problem}`);
    }
    const loaded = await this.load();
    const kids = [...(loaded.children.get(key) ?? [])].sort(this.order);
    return {
      task: this.toTask(read.record, loaded.parentOf.get(key), this.linksOf(read.record, loaded)),
      subtasks: kids
        .slice(0, TASK_LIMITS.subtasks)
        .map((k) => ({ id: k.id, key: k.key, title: k.title })),
      ...(kids.length > TASK_LIMITS.subtasks ? { subtasks_truncated: true } : {}),
    };
  }

  private encodeCursor(record: Rec): string {
    return Buffer.from(
      JSON.stringify([priorityRank(record.priority), record.created_at, record.key]),
    ).toString("base64url");
  }

  private decodeCursor(cursor: string): [number, string, string] {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      if (
        Array.isArray(parsed) &&
        parsed.length === 3 &&
        typeof parsed[0] === "number" &&
        typeof parsed[1] === "string" &&
        typeof parsed[2] === "string"
      ) {
        return [parsed[0], parsed[1], parsed[2]];
      }
    } catch {
      // fall through
    }
    throw invalid("that cursor is not one this adapter gave out");
  }

  async list(
    filter: TaskFilter,
    _o?: CallOptions,
  ): Promise<{ tasks: TaskSummary[]; next?: string; truncated: boolean; problems: TaskProblem[] }> {
    const loaded = await this.load();
    let rows = [...loaded.records.values()].filter((r) => filter.state.includes(stateOf(r.status)));
    if (filter.status !== undefined) rows = rows.filter((r) => r.status === filter.status);
    if (filter.label !== undefined) {
      const wanted = filter.label.trim().toLowerCase();
      rows = rows.filter((r) => (r.labels ?? []).some((l) => l.toLowerCase() === wanted));
    }
    if (filter.priority !== undefined) rows = rows.filter((r) => r.priority === filter.priority);
    if (filter.run !== undefined)
      rows = rows.filter((r) => (r.runs ?? []).includes(filter.run as string));
    if (filter.parent !== undefined) {
      rows = rows.filter((r) => loaded.parentOf.get(r.key) === filter.parent);
    }
    if (filter.top_level === true)
      rows = rows.filter((r) => loaded.parentOf.get(r.key) === undefined);
    const where = filter.where ?? [];
    if (where.length > 0) {
      // The conditions hold for the open tasks only: the done ones of the same call come without them.
      rows = rows.filter((r) => !OPEN_STATES.includes(stateOf(r.status)) || this.meets(r, where));
    }
    if (filter.order !== undefined && filter.order.length > 0) {
      return this.ordered(rows, filter, filter.order, loaded);
    }
    rows.sort(this.order);
    if (filter.cursor !== undefined) {
      const [rank, created, key] = this.decodeCursor(filter.cursor);
      // Everything strictly after the last item of the previous page: an insert in between
      // neither repeats nor skips a task.
      rows = rows.filter(
        (r) =>
          priorityRank(r.priority) > rank ||
          (priorityRank(r.priority) === rank &&
            (r.created_at > created || (r.created_at === created && r.key > key))),
      );
    }
    const page = rows.slice(0, filter.limit);
    const last = page[page.length - 1];
    const out: {
      tasks: TaskSummary[];
      next?: string;
      truncated: boolean;
      problems: TaskProblem[];
    } = {
      tasks: page.map((r) => this.summary(r, loaded)),
      truncated: false,
      problems: loaded.problems,
    };
    if (rows.length > page.length && last) out.next = this.encodeCursor(last);
    return out;
  }

  private meets(record: Rec, where: readonly Condition[]): boolean {
    return where.every((condition) =>
      conditionHolds(condition, recordValues(record, condition.field)),
    );
  }

  /**
   * A page in a given order. Its cursor is the sort values of the last row and its key, so an insert in between
   * neither repeats nor skips a task; a task whose `updated` changes between two pages may move past the cursor.
   */
  private ordered(
    rows: Rec[],
    filter: TaskFilter,
    order: readonly SortKey[],
    loaded: Loaded,
  ): { tasks: TaskSummary[]; next?: string; truncated: boolean; problems: TaskProblem[] } {
    const tuple = (r: Rec): SortTuple => order.map((key) => sortValue(r, key.field));
    let keyed = rows.map((r) => ({ r, t: tuple(r) }));
    keyed.sort((a, b) => compareTuples(order, a.t, a.r.key, b.t, b.r.key));
    if (filter.cursor !== undefined) {
      const [t, key] = this.decodeOrderCursor(filter.cursor, order.length);
      keyed = keyed.filter((row) => compareTuples(order, row.t, row.r.key, t, key) > 0);
    }
    const page = keyed.slice(0, filter.limit);
    const last = page[page.length - 1];
    const out: {
      tasks: TaskSummary[];
      next?: string;
      truncated: boolean;
      problems: TaskProblem[];
    } = {
      tasks: page.map((row) => this.summary(row.r, loaded)),
      truncated: false,
      problems: loaded.problems,
    };
    if (keyed.length > page.length && last) {
      out.next = Buffer.from(JSON.stringify(["o", last.t, last.r.key])).toString("base64url");
    }
    return out;
  }

  private decodeOrderCursor(cursor: string, keys: number): [SortTuple, string] {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      if (
        Array.isArray(parsed) &&
        parsed.length === 3 &&
        parsed[0] === "o" &&
        Array.isArray(parsed[1]) &&
        parsed[1].length === keys &&
        parsed[1].every((v: unknown) => typeof v === "string" || typeof v === "number") &&
        typeof parsed[2] === "string"
      ) {
        return [parsed[1] as SortTuple, parsed[2]];
      }
    } catch {
      // fall through
    }
    throw invalid("that cursor is not one this adapter gave out for this order");
  }

  async queryFields(_o?: CallOptions): Promise<QueryFields> {
    const loaded = await this.load();
    const total = [...loaded.records.values()].filter((r) =>
      OPEN_STATES.includes(stateOf(r.status)),
    ).length;
    return { ...QUERY_FIELDS, total_hint: total };
  }

  async queryValues(
    query: { field: string; q: string; limit: number },
    _o?: CallOptions,
  ): Promise<QueryValue[]> {
    if (query.field !== "label") {
      const field = QUERY_FIELDS.fields.find((f) => f.id === query.field);
      if (field === undefined) throw invalid(`the local tracker has no field "${query.field}"`);
      const typed = query.q.trim().toLowerCase();
      return (field.values ?? [])
        .filter((v) => v.name.toLowerCase().includes(typed))
        .slice(0, query.limit);
    }
    const loaded = await this.load();
    const wanted = query.q.trim().toLowerCase();
    const labels = new Set<string>();
    for (const record of loaded.records.values()) {
      for (const label of record.labels ?? []) {
        if (label.toLowerCase().includes(wanted)) labels.add(label);
      }
    }
    return [...labels]
      .sort((a, b) => a.localeCompare(b))
      .slice(0, query.limit)
      .map((label) => ({ id: label, name: label }));
  }

  async count(query: { where: Condition[] }, _o?: CallOptions): Promise<QueryCount> {
    const loaded = await this.load();
    const open = [...loaded.records.values()].filter((r) =>
      OPEN_STATES.includes(stateOf(r.status)),
    );
    return {
      matched: open.filter((r) => this.meets(r, query.where)).length,
      total: open.length,
      exact: true,
    };
  }

  /**
   * One writer of a task at a time: an update reads the file, changes it and writes it back, so two
   * at once (the agent's server and `kodel task set`, say) would lose one of the changes, and a
   * comment is never to be lost. The lock is a file made with `wx` next to the task; a lock a crashed
   * process left is taken over once it is old.
   */
  private async withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const lock = `${this.file(key)}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        await writeFile(lock, String(process.pid), { flag: "wx" });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const held = await lstat(lock).catch(() => undefined);
        // A lock that is gone by now was released between the two calls: take it again, and never unlink it, for
        // it may be another writer's by the time the unlink runs (two writers would then hold it at once).
        if (!held) continue;
        if (Date.now() - held.mtimeMs > LOCK_STALE_MS) {
          await unlink(lock).catch(() => undefined);
          continue;
        }
        if (Date.now() > deadline) {
          throw new KodelError(
            "TASK_ADAPTER_FAILED",
            `${key} is being changed by another process; try again in a moment`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    try {
      return await work();
    } finally {
      await unlink(lock).catch(() => undefined);
    }
  }

  async update(
    input: string,
    patch: TaskPatch,
    _o?: CallOptions,
  ): Promise<{ task: Task; open_subtasks?: number } | undefined> {
    const key = await this.resolveKey(input);
    if (key === undefined) return undefined;
    // No lock (and no file) for a task that is not there.
    if (
      !(await lstat(this.file(key)).then(
        () => true,
        () => false,
      ))
    )
      return undefined;
    const done = await this.withLock(key, () => this.applyUpdate(key, patch));
    if (done === undefined) return undefined;
    const { strip, record, ...out } = done;
    if (strip.length === 0) return out;
    // A conflict holds while either file names it, so a write that fails here leaves it in force
    // and a repeat of the call finishes the removal. One lock at a time, never two.
    for (const other of strip) await this.withLock(other, () => this.dropConflict(other, key));
    return {
      ...out,
      task: this.toTask(record, record.parent, this.linksOf(record, await this.load())),
    };
  }

  /** Takes the conflict with `key` out of the file of `other`, the other side of a removal. */
  private async dropConflict(other: string, key: string): Promise<void> {
    const read = await this.readFileRecord(other);
    if (!read) return;
    if ("problem" in read) {
      throw new KodelError("TASK_ADAPTER_FAILED", `${other}.yaml ${read.problem}`);
    }
    const kept = (read.record.conflicts_with ?? []).filter((k) => k !== key);
    if (kept.length === (read.record.conflicts_with ?? []).length) return;
    const record: Rec = { ...read.record, updated_at: this.now() };
    if (kept.length > 0) record.conflicts_with = kept;
    else delete record.conflicts_with;
    await this.writeRecord(other, record);
  }

  /**
   * The link lists of the task after the patch, checked: an added key must be a task, never the task
   * itself, and `depends_on` must not close a cycle. `strip` names the other files that hold a
   * conflict the patch removes.
   */
  private async patchLinks(
    key: string,
    record: Rec,
    patch: LinkPatch,
    loaded: Loaded,
  ): Promise<string[]> {
    const normal = async (keys: string[] | undefined) =>
      keys === undefined
        ? undefined
        : Promise.all(keys.map(async (k) => (await this.resolveKey(k)) ?? k));
    const resolved: LinkPatch = { ...(patch.clear === undefined ? {} : { clear: patch.clear }) };
    for (const name of [
      "depends_on",
      "conflicts_with",
      "add_depends_on",
      "remove_depends_on",
      "add_conflicts_with",
      "remove_conflicts_with",
    ] as const) {
      const keys = await normal(patch[name]);
      if (keys !== undefined) resolved[name] = keys;
    }
    const ownDependsOn = unique(record.depends_on);
    const ownConflicts = unique(record.conflicts_with).filter((k) => k !== key);
    // What a person sees is the conflicts of both sides, so that is what set, add and remove act on.
    const shown = [...new Set([...ownConflicts, ...[...(loaded.conflicts.get(key) ?? [])].sort()])];
    const next = applyLinkPatch({ depends_on: ownDependsOn, conflicts_with: shown }, resolved);
    const addedDependencies = next.depends_on.filter((k) => !ownDependsOn.includes(k));
    const addedConflicts = next.conflicts_with.filter((k) => !shown.includes(k));
    for (const added of [...addedDependencies, ...addedConflicts]) {
      if (added === key) throw invalid(`${key} cannot be linked to itself`);
      if (!loaded.records.has(added)) {
        throw new KodelError("TASK_NOT_FOUND", `there is no task "${added}"`);
      }
    }
    const kept = next.conflicts_with.filter(
      (k) => ownConflicts.includes(k) || addedConflicts.includes(k),
    );
    for (const [name, list] of [
      ["depends_on", next.depends_on],
      ["conflicts_with", kept],
    ] as const) {
      if (list.length > TASK_LIMITS.links) {
        throw invalid(`${name} takes at most ${TASK_LIMITS.links} tasks`);
      }
    }
    if (addedDependencies.length > 0) {
      const cycle = findCycle(key, next.depends_on, (k) => loaded.records.get(k)?.depends_on);
      if (cycle !== undefined) {
        throw invalid(`that would make a cycle of depends_on: ${spellCycle(cycle)}`);
      }
    }
    if (next.depends_on.length > 0) record.depends_on = next.depends_on;
    else delete record.depends_on;
    if (kept.length > 0) record.conflicts_with = kept;
    else delete record.conflicts_with;
    return shown.filter(
      (k) =>
        !next.conflicts_with.includes(k) &&
        loaded.records.get(k)?.conflicts_with?.includes(key) === true,
    );
  }

  private async applyUpdate(
    key: string,
    patch: TaskPatch,
  ): Promise<{ task: Task; open_subtasks?: number; strip: string[]; record: Rec } | undefined> {
    const read = await this.readFileRecord(key);
    if (!read) return undefined;
    if ("problem" in read) {
      throw new KodelError("TASK_ADAPTER_FAILED", `${key}.yaml ${read.problem}`);
    }
    if (patch.type !== undefined) throw this.unsupported("task types");
    if (patch.fields !== undefined) throw this.unsupported("fields");
    const record: Rec = { ...read.record };
    const before = { ...read.record };
    const wasDone = stateOf(record.status) === "done";

    if (patch.status !== undefined) record.status = this.checkStatus(patch.status);
    if (patch.priority !== undefined) record.priority = this.checkPriority(patch.priority);
    if (patch.title !== undefined) record.title = patch.title;
    if (patch.body !== undefined) record.body = patch.body;
    if (patch.labels !== undefined) {
      if (patch.labels.length > 0) record.labels = [...patch.labels];
      else delete record.labels;
    }
    if (patch.moved_to !== undefined) record.moved_to = patch.moved_to;
    const at = this.now();
    if (patch.comment !== undefined)
      record.comments = [...(record.comments ?? []), { at, text: patch.comment }];
    if (patch.add_run !== undefined && !(record.runs ?? []).includes(patch.add_run)) {
      if ((record.runs ?? []).length >= TASK_LIMITS.runs) {
        throw invalid(`a task keeps at most ${TASK_LIMITS.runs} runs`);
      }
      record.runs = [...(record.runs ?? []), patch.add_run];
    }
    let loaded: Loaded | undefined;
    if (patch.parent !== undefined) {
      const parent = await this.resolveKey(patch.parent);
      loaded = await this.load();
      if (parent === undefined || !loaded.records.has(parent)) {
        throw new KodelError("TASK_NOT_FOUND", `there is no parent task "${patch.parent}"`);
      }
      // Walk up from the new parent: reaching this task means the move would close a cycle.
      for (let at2: string | undefined = parent, hops = 0; at2 !== undefined; hops += 1) {
        if (at2 === key) throw invalid(`${parent} is ${key} or below it: that would make a cycle`);
        if (hops > loaded.records.size) break;
        at2 = loaded.records.get(at2)?.parent;
      }
      record.parent = parent;
    }
    for (const name of patch.clear ?? []) {
      if (name === "body") delete record.body;
      else if (name === "priority") record.priority = DEFAULT_PRIORITY;
      else if (name === "parent") delete record.parent;
      else if (name === "type") throw this.unsupported("task types");
      // The two link lists are cleared with the rest of the links, below.
      else if (name !== "depends_on" && name !== "conflicts_with") throw this.unsupported("fields");
    }
    let strip: string[] = [];
    if (hasLinkPatch(patch)) {
      loaded ??= await this.load();
      strip = await this.patchLinks(key, record, patch, loaded);
    }
    record.updated_at = at;
    if (
      patch.by_agent === true &&
      (record.title !== before.title ||
        record.body !== before.body ||
        record.status !== before.status ||
        record.priority !== before.priority ||
        record.parent !== before.parent ||
        (record.labels ?? []).join("\n") !== (before.labels ?? []).join("\n"))
    ) {
      // Never before an approval: an edit in the same instant as an approval must still wait.
      const approved = record.approved_at;
      record.agent_edited_at =
        approved !== undefined && Date.parse(approved) > Date.parse(at) ? approved : at;
    }
    // A change of the links is not an edit that waits for approval (T-45): the mark above is about
    // what the task says and whether it is closed, and a link only holds a start back.
    await this.writeRecord(key, record);

    loaded = await this.load();
    const out: { task: Task; open_subtasks?: number; strip: string[]; record: Rec } = {
      task: this.toTask(record, record.parent, this.linksOf(record, loaded)),
      strip,
      record,
    };
    if (!wasDone && stateOf(record.status) === "done") {
      const open = (loaded.children.get(key) ?? []).filter(
        (k) => stateOf(k.status) !== "done",
      ).length;
      if (open > 0) out.open_subtasks = open;
    }
    return out;
  }

  /**
   * Through a temp file: a reader never sees half of a task. The name does not match FILE, so a
   * listing ignores it.
   */
  private async writeRecord(key: string, record: Rec): Promise<void> {
    const text = serialize(record);
    // A task that outgrew what is read back would silently turn into a problem: refuse the change.
    if (Buffer.byteLength(text) > MAX_FILE_BYTES) {
      throw invalid(
        `${key} has reached the size limit of ${MAX_FILE_BYTES / 1024} KB (too many comments?); nothing more can be added to it`,
      );
    }
    const temp = `${this.file(key)}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, text, { flag: "wx" });
      await rename(temp, this.file(key));
      this.reads.delete(key);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }

  async approve(input: string, seen: string, _o?: CallOptions): Promise<Task | undefined> {
    const key = await this.resolveKey(input);
    if (key === undefined) return undefined;
    if (
      !(await lstat(this.file(key)).then(
        () => true,
        () => false,
      ))
    )
      return undefined;
    return this.withLock(key, async () => {
      const read = await this.readFileRecord(key);
      if (!read) return undefined;
      if ("problem" in read) {
        throw new KodelError("TASK_ADAPTER_FAILED", `${key}.yaml ${read.problem}`);
      }
      if (read.record.updated_at !== seen) {
        throw new KodelError(
          "TASK_TRANSITION_REFUSED",
          `${key} changed while you were reading; look again`,
        );
      }
      const record: Rec = { ...read.record };
      // Strictly later than the last agent edit, also when the clock has not moved since.
      const last = Math.max(
        Date.parse(record.created_at) || 0,
        Date.parse(record.agent_edited_at ?? "") || 0,
      );
      const at = new Date(Math.max(this.options.clock(), last + 1)).toISOString();
      record.approved_at = at;
      record.updated_at = at;
      await this.writeRecord(key, record);
      const loaded = await this.load();
      return this.toTask(record, loaded.parentOf.get(key), this.linksOf(record, loaded));
    });
  }

  async verify(_o?: CallOptions): Promise<TaskProblem[]> {
    try {
      await this.ensureDir();
    } catch (error) {
      const why =
        error instanceof KodelError
          ? error.message
          : `the tasks folder cannot be created (${(error as NodeJS.ErrnoException).code ?? "error"})`;
      return [{ message: why }];
    }
    const loaded = await this.load();
    // load() already cut its own list and ended it with a summary line: count past that line, not with it.
    const own = loaded.problemsOmitted > 0 ? loaded.problems.slice(0, -1) : loaded.problems;
    const problems = [...own, ...this.linkProblems(loaded)];
    let more = loaded.problemsOmitted;
    if (problems.length > MAX_PROBLEMS) {
      more += problems.length - MAX_PROBLEMS;
      problems.length = MAX_PROBLEMS;
    }
    if (more > 0) problems.push({ message: `and ${more} more problems` });
    return problems;
  }
}

/** The factory the host registers for the `local` kind; it closes over the store root. */
export function localTaskAdapter(storeRoot: string) {
  return (ctx: TaskAdapterContext): TaskAdapter => {
    const { prefix } = parseLocalOptions(ctx.options, ctx.prefix);
    return new LocalTaskAdapter({ storeRoot, prefix, clock: ctx.clock, random: ctx.random });
  };
}
