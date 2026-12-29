/**
 * The loop of `kodel serve` (TASK-G8KM, T-44). Each cycle reads the config, the runs, the worker
 * records and (when a start is possible) the tasks, asks `planServe` what to do and does it, one action
 * at a time: a note that a worker is gone, the end of the terminal session of a run that is over, a
 * resume after a person's decision, a give-up comment, a start of a task. It decides nothing about a
 * run: the host port it is given has no gate, ack, seal, resume of a pause or accept call.
 *
 * Fail closed: a config that does not load, worker records that cannot be read, a tracker that cannot
 * keep the task mark or lists only part of the tasks mean no start (and, for the records, nothing at
 * all) in that cycle.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type { PriorityPlaces, SlotGrant, SlotReport } from "@kodel-ai/pipeline-core";
import {
  autostartAdmits,
  type Caller,
  ChoiceNeeded,
  type ConnectorAccess,
  connectorsUnavailableError,
  type JournalRecord,
  KodelError,
  type NextStep,
  needsApproval,
  type RedactRule,
  readinessWords,
  redactText,
  SessionError,
  type SourceAutostart,
  type Started,
  type Task,
  type TaskProblem,
  type TaskService,
  type TaskState,
  type TaskSummary,
  type ToolFailure,
  type WorkerGoneReason,
} from "@kodel-ai/pipeline-core";
import {
  DEFAULT_RUN_AGENTS,
  emptyRegistry,
  maxAgentsOf,
  type ProjectAgentLimits,
} from "@kodel-ai/pipeline-core/node";
import {
  type AutostartSettings,
  pruneQueue,
  type QueueEntry,
  type QueueRecord,
} from "@kodel-ai/pipeline-core/queue";
import {
  type AdmissionPoint,
  admitStart,
  applyRefill,
  autostartCandidates,
  autostartOf,
  backlogPlaces,
  DEAD_IN_A_ROW,
  decisionOf,
  endedOnLimit,
  giveUpComment,
  holdsAfterRuns,
  LIMIT_RESTARTS_PER_RUN,
  openRunOf,
  openRuns,
  planServe,
  type QueueContext,
  queueMembers,
  type RunDecision,
  refillByOrder,
  resumeVerdict,
  ruleFor,
  type ServeAction,
  type ServeConfig,
  type ServeInput,
  type ServeMemory,
  type ServePlan,
  type ServeRules,
  type ServeRunView,
  type ServeStartRule,
  type ServeTaskView,
  type ServeUnreadableRun,
  type ServeWorkerView,
  START_ATTEMPTS,
  START_EMPTY,
  servePlaces,
  type WorkSource,
  whyNot,
  whyNotWords,
  withDefaultRules,
} from "@kodel-ai/pipeline-core/serve";
import { parse } from "yaml";
import { CONFIG_FILE, loadConfig, movedWords, type ProjectConfig } from "../config";
import { DEFAULT_WORKER_ENGINE } from "../engines";
import { readRegistry } from "../node/registry-file";
import { nodeProjectOf } from "../node-roots";
import type { RunSummary } from "../pipeline-host";
import { pluginStamp, projectKeyOf } from "../plugins/record-view";
import { projectHome, readAgentLimits, settingsStamp } from "../project-settings";
import { resolveBase } from "../storage-paths";
import type { RunMeta } from "../store";
import { worktreesDirOf } from "../worktree-dir";
import { type ServeRecordHandle, ServeRecordRefused } from "./files";
import { createRunGatherer, ENDED } from "./gather";

/** Time between two cycles. */
export const SERVE_CYCLE_MS = 5_000;
/** The exit code that asks a service manager to start the daemon again (the config or the build changed). */
export const SERVE_EXIT_RESTART = 75;
/** The exit code for what a restart does not fix (another daemon, Windows, `KODEL_ENGINE`). */
export const SERVE_EXIT_REFUSED = 78;
/** How long a preflight of the launcher is believed. */
export const PREFLIGHT_TTL_MS = 60_000;
/** How long the starts wait after an agent that did not start before it is tried again (TASK-NBWQ). */
export const LAUNCH_RETRY_MS = 60_000;
/** How many times the agent of one run is started before the node gives it up as an agent that died. */
export const RELAUNCH_ATTEMPTS = 5;
/** The one command a refusal of the launcher may name for the window to copy. */
const FIX_COMMAND = /^kodel agent login [a-z0-9-]+$/;
/** One page of the task list, and how many pages a cycle reads at most. */
export const SERVE_TASK_PAGE = 200;
export const SERVE_TASK_PAGES = 5;
/** A pause between two cycles longer than this (a sleep of the machine) starts the quiet time of every worker again. */
const GAP_MS = 60_000;

const CALLER = "kodel-serve";
const UNPARSED = "unparsed";

/** A run as the daemon reads and notes it; `LocalRun` fits it. */
export interface ServeRunPort {
  readonly runId: string;
  journal(): Promise<JournalRecord[]>;
  inspect(): Promise<NextStep>;
  /** Whether the state is what kodel last wrote; a run changed outside kodel waits for a person. */
  integrityStatus(): Promise<"ok" | "modified" | "unknown">;
  location(): Promise<{ path: string } | undefined>;
  inProject(worktree: string): Promise<string>;
  noteWorker(input: {
    worker: string;
    id?: string;
    reason: WorkerGoneReason;
    exit_code?: number;
    at?: number;
  }): Promise<{ written: boolean; dropped?: true }>;
}

/** The part of the host the daemon uses; `LocalPipelineHost` fits it. No call here decides anything about a run. */
export interface ServeHostPort {
  open(runId: string): Promise<ServeRunPort | undefined>;
  /** Every run; a run `skip` names comes back `skipped`, its state not read. */
  runSummaries(options?: { skip?: (runId: string) => boolean }): Promise<RunSummary[]>;
  list(): Promise<{
    pipelines: { name: string }[];
    problems?: { file: string; message: string }[];
  }>;
  taskLink(): Promise<unknown>;
  start(input: {
    pipeline: string;
    task: string;
    restart: boolean;
    task_key: string;
    caller: Caller;
    driver_engine?: string;
  }): Promise<{
    status: "started" | "reused" | "terminal";
    run: { runId: string };
    workdir?: { path: string };
  }>;
  withWorkerStartLock<T>(fn: () => Promise<T>): Promise<T>;
  /** The root of another checkout that made the run, when it is not this one. */
  foreignRootOf?(meta: RunMeta): string | undefined;
  /** The connectors a new run of `pipeline` needs and cannot have now (F33); absent where none are kept. */
  blockingConnectors?(pipeline: string): Promise<ConnectorAccess[]>;
}

/** What the daemon asks of the launcher of background workers; the CLI's `WorkerLauncher` is adapted to it. */
export interface ServeLauncherPort {
  preflight(input: {
    dialog: boolean;
    taskLink: boolean;
    pipelines: number;
    /** The folder the worktrees of the runs are made in: where an agent's question about trust would come. */
    worktreesDir?: string;
    /** Nobody watches the daemon's starts: what would stop at a question is refused. */
    unattended?: boolean;
    /** The engine of the agents asked about; claude without it. */
    engine?: string;
    /** The places in `serve.start` of the rules that start this engine: each must name it as committed. */
    rules?: readonly number[];
    /** `command`: the person's command that lifts the refusal, when one does. */
  }): Promise<
    | { ok: true; note?: string }
    | { ok: false; reason: string; command?: string; code?: string; engine?: string }
  >;
  /**
   * Starts the agent of a run again where the run stands, in a new conversation (`kodel agent restart`'s way): for a run
   * whose agent ended on its engine's limit, once the limit is over (TASK-NBWQ). Absent where a launcher cannot.
   */
  restart?(input: { runId: string; workdir: string; title: string }): Promise<{ name: string }>;
  /** Starts the first session of a run (`kw-<run>`); throws with the reason. */
  start(input: {
    runId: string;
    workdir: string;
    title: string;
    /** The engine of the agent: the rule's; claude without it. */
    engine?: string;
    /** The place in `serve.start` of the rule the engine is taken from: it is used only as committed. */
    rule?: number;
    /** Who started the run, as a kind; the daemon gives none (its starts have no origin). */
    startedBy?: Started;
  }): Promise<{ name: string }>;
  /** Starts `kw-<run>-d<seq>`; a `SessionError` `NAME_TAKEN` means someone did it already. */
  resume(input: {
    runId: string;
    workdir: string;
    sessionId: string;
    decision: RunDecision;
  }): Promise<{ name: string }>;
  /** The latest record of each run named; a run without a record is absent. Throws when the records cannot be read. */
  statuses(runIds: readonly string[]): Promise<Map<string, ServeWorkerView>>;
  /**
   * Ends the live session of a run that is over, with the processes it started. A session that is already
   * stopped or gone is no error; it decides nothing about a run.
   */
  finish(runId: string): Promise<void>;
}

/** The tracker as the daemon uses it. */
export interface ServeTasksPort {
  readonly capabilities: {
    runs: "none" | "attach" | "full";
    priority: boolean;
    subtasks: boolean;
    provenance?: boolean;
    links?: boolean;
  };
  /**
   * What one source can do, by its name; absent (or `undefined`) where the port has one source: `capabilities` is
   * then that source's.
   */
  capabilitiesOf?(source: string): ServeTasksPort["capabilities"] | undefined;
  /** One page; throws when the tracker fails. */
  list(filter: {
    source?: string;
    state: TaskState[];
    status?: string;
    priority?: string;
    parent?: string;
    limit: number;
    cursor?: string;
    /** `false`: without the sources' selections (the graph of links counts every open task). */
    select?: false;
  }): Promise<{ tasks: TaskSummary[]; next?: string; truncated: boolean; problems: TaskProblem[] }>;
  get(key: string): Promise<Task | undefined>;
  /** A comment through the service, so it is redacted like any other. */
  comment(key: string, text: string): Promise<void>;
  /** The tracker's priorities, most urgent first, and where each source's stand when several have them. */
  priorities(): Promise<PriorityLadder>;
  /** The `autostart` of each source by its name, as the node keeps it; every task of every source when absent. */
  autostart?(): Record<string, SourceAutostart>;
  /** The source a new task goes to when it names none. */
  defaultSource?(): string;
}

/** The priorities of every source in one ladder, most urgent first (`ServeTasksPort.priorities`). */
export interface PriorityLadder {
  names: string[];
  places?: PriorityPlaces;
}

const failed = (answer: ToolFailure): KodelError => new KodelError(answer.code, answer.message);

/** The tracker port over a `TaskService`, so every read and the comment take the service's checks and redaction. */
export function serveTasksOf(service: TaskService): ServeTasksPort {
  return {
    get capabilities() {
      return service.capabilities;
    },
    capabilitiesOf(source) {
      return service.capabilitiesOf(source);
    },
    autostart() {
      return Object.fromEntries(service.sourceInfo().map((s) => [s.name, s.autostart]));
    },
    defaultSource: () => service.defaultCreate,
    async list(filter) {
      const answer = await service.list(filter);
      if (!answer.ok) throw failed(answer);
      const out = answer as unknown as {
        tasks: TaskSummary[];
        next?: string;
        truncated: boolean;
        problems: TaskProblem[];
      };
      return {
        tasks: out.tasks,
        truncated: out.truncated,
        problems: out.problems,
        ...(out.next === undefined ? {} : { next: out.next }),
      };
    },
    async get(key) {
      const answer = await service.get({ key });
      if (!answer.ok) {
        if (answer.code === "TASK_NOT_FOUND") return undefined;
        throw failed(answer);
      }
      return answer.task as Task;
    },
    async comment(key, text) {
      const answer = await service.update({ key, comment: text });
      if (!answer.ok) throw failed(answer);
    },
    // One ladder of every source's priorities, most urgent first. A priority stands by its place in its own source's
    // list (0 the first, 1 the last), not by its name: "High" of one tracker is not "high" of another, and "high" of
    // one is not "high" of another either (TASK-NXKZ). A tie goes to the source listed first in the settings.
    async priorities() {
      const placed: { name: string; at: number; source: number }[] = [];
      for (const [n, source] of service.sources.entries()) {
        if (!source.adapter.capabilities.priority) continue;
        const answer = await service.schema(
          service.sources.length > 1 ? { source: source.name } : {},
        );
        if (!answer.ok) throw failed(answer);
        const list = (answer as { priorities?: { name: string }[] }).priorities ?? [];
        list.forEach((p, i) => {
          placed.push({ name: p.name, at: list.length > 1 ? i / (list.length - 1) : 0, source: n });
        });
      }
      placed.sort((a, b) => a.at - b.at || a.source - b.source);
      if (new Set(placed.map((p) => p.source)).size <= 1) {
        const names: string[] = [];
        for (const p of placed) if (!names.includes(p.name)) names.push(p.name);
        return { names };
      }
      const places: Record<string, Record<string, number>> = Object.create(null);
      placed.forEach((p, i) => {
        const name = (service.sources[p.source] as { name: string }).name;
        const own = places[name] ?? Object.create(null);
        places[name] = own;
        if (!Object.hasOwn(own, p.name)) own[p.name] = i;
      });
      return { names: placed.map((p) => p.name), places };
    },
  };
}

/**
 * The host's side of a project's cycle (`docs/serve.md`, "The limits"): the project's limits at the host and its
 * share of the executor's places. The node gives one over its queue; without one (a status, a test) the project's
 * settings and the executor's `max_agents` hold for this project alone.
 */
export interface ServeSlotsPort {
  /** The project's limits (`agents` of its settings at the host); throws when they cannot be read. */
  limits(): Promise<ProjectAgentLimits>;
  /** The project's agents at work that are not a run's: the sessions a person started by hand that live. */
  sessions?(): Promise<number>;
  /** The host's answer to this cycle's report: how many more agents the project may start or resume now. */
  grant(report: SlotReport): SlotGrant;
}

/** The places of one project when no host shares them out: its cap and the executor's `max_agents`, nothing else. */
export function soloSlots(input: {
  root: string;
  env?: Record<string, string | undefined>;
  maxAgents: () => Promise<number> | number;
  sessions?: () => Promise<number>;
}): ServeSlotsPort {
  let maxAgents = 0;
  return {
    ...(input.sessions === undefined ? {} : { sessions: input.sessions }),
    async limits() {
      maxAgents = await input.maxAgents();
      const read = await readAgentLimits(input.root, input.env ?? process.env);
      if (read.problem !== undefined) throw new Error(read.problem);
      return read.limits;
    },
    grant(report) {
      const max = Math.min(report.cap ?? Number.POSITIVE_INFINITY, maxAgents);
      const granted = Math.max(0, Math.min(report.wanted, max - report.working));
      return {
        granted,
        max: report.working + granted,
        ...(granted >= report.wanted
          ? {}
          : { short: report.cap !== undefined && report.cap <= maxAgents ? "cap" : "max_agents" }),
        max_agents: maxAgents,
      };
    },
  };
}

export interface ServeDaemonDeps {
  /** The checkout the daemon serves. */
  root: string;
  /** Its store root, `<root>/.kodel`. */
  storeRoot: string;
  host: ServeHostPort;
  launcher: ServeLauncherPort;
  /** The tracker; absent when tasks are off (then nothing is started). */
  tasks?: ServeTasksPort;
  /** The host's limits and places; the project's settings and the executor's default `max_agents` when absent. */
  slots?: ServeSlotsPort;
  /** The admission point of the queue; the person's approval when absent. */
  admission?: AdmissionPoint;
  /** Where the candidates come from; the tracker (`tasks`) when absent. */
  source?: WorkSource;
  /**
   * The project's Queue and its Autostart (TASK-NBWQ): with it, only the Queue's members start and Autostart refills
   * it each cycle; without it, every task the rules take is a candidate, as before.
   */
  queue?: ServeQueuePort;
  /** The tasks a window asks a person about now ("Start?"): neither Autostart nor the Queue starts them meanwhile. */
  asked?: () => readonly string[];
  /** The node's Dispatcher (TASK-NBWQ); without it Autostart takes the Backlog's order even when it is on. */
  dispatch?: ServeDispatchPort;
  /** The record to write after each cycle; `--status` has none. */
  record?: ServeRecordHandle;
  /** One plain line per event; already redacted. */
  log: (line: string) => void;
  /** This build's version, for the caller of a start. */
  version: string;
  /**
   * This build as one text (`<version>+<commit>`): a live agent of a run that another build started is said once in
   * the log (F35). Without it nothing is said.
   */
  build?: string;
  /** The project's redaction rules, for log lines and comments. */
  rules?: RedactRule[];
  /**
   * The project's own redaction as a function, where the host has one: applied, over the rules, to every log line
   * and to what the board is told of a failed launch or an engine's limit.
   */
  redact?: (text: string) => string;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  cycleMs?: number;
  /**
   * Forget what is kept of the tracker's lists (`pacedServeTasks`). Called when a run started or ended, or the Queue
   * was changed by someone else, since the last read: what the cycle decides then needs the tracker as it is now.
   */
  dropTasks?: () => void;
  /** A fingerprint of the kodel build on disk (its size and time); a change ends the daemon with 75. */
  buildStamp?: () => Promise<string | undefined>;
  /** Reads the project config; `loadConfig` by default. */
  loadConfig?: (storeRoot: string) => Promise<ProjectConfig>;
  /**
   * Since when a worker's quiet time counts, in place of this daemon's own start: `--status` gives the
   * start of the daemon that runs (or nothing ever watched), so that it can list the stalled workers.
   */
  quietFrom?: number;
  /**
   * What an earlier daemon of the same project kept in memory (its launches, give-ups, deaths in a
   * row): `kodel daemon` builds a project anew when its config changes and carries this over, so an
   * edit of the config does not lift a pause or a give-up (TASK-JEGN AC-22).
   */
  memory?: ServeMemory;
}

/**
 * The queue of a project as its last cycle saw it, for the board: the tasks the node would start in their order,
 * and why none of them starts now, when none does.
 */
/** The project's Queue and Autostart's settings, as the node keeps them (TASK-NBWQ). */
export interface ServeQueuePort {
  /** The record and the settings; one that cannot be read says why, and then nothing starts. */
  read(): Promise<
    | {
        ok: true;
        record: QueueRecord;
        settings: AutostartSettings;
        /** The Dispatcher's settings; absent: it is off. */
        dispatcher?: { enabled: boolean; n: number } | { unreadable: string };
      }
    | { ok: false; reason: string }
  >;
  /** Changes the record under its lock: `change` gets what is on disk now; nothing is written when it is the same. */
  update(change: (record: QueueRecord) => QueueRecord): Promise<QueueRecord>;
}

/** A member of the Queue as the board shows it. */
export interface ServeQueueMember {
  key: string;
  by: QueueEntry["by"];
  pinned: boolean;
  /** Why it does not start now, when something holds it back. */
  why?: string;
}

/** What Autostart asks of the Dispatcher when the Queue needs tasks (TASK-NBWQ). */
export interface DispatchWant {
  /** The candidates in the Backlog's order, at most the Dispatcher's `n`. */
  candidates: ServeTaskView[];
  /** How many tasks the Queue takes now. */
  room: number;
  /** The members of the Queue now. */
  queued: ServeTaskView[];
  /** The tasks with an open run (Running and Waiting for me). */
  running: ServeTaskView[];
  /** The tracker's dependencies of the tasks named, for the check of the answer. */
  dependsOn: Record<string, string[]>;
}

/** The Dispatcher of the node: it takes a want and works it in the background, one call at a time per project. */
export interface ServeDispatchPort {
  want(request: DispatchWant): void;
}

export interface ServeQueueView {
  /** Keys of the tasks the rules take and their links let go, in the order they start; with a Queue, its members. */
  tasks: string[];
  /** With a Queue (TASK-NBWQ): its members in order, with who put each in. */
  members?: ServeQueueMember[];
  /** With a Queue: why Autostart does not take a task of the Backlog, by key (none for a task it may take). */
  why_not?: Record<string, string>;
  /**
   * With a Queue: the kind of the hold of each held task of the Backlog (`pr_closed`, `person`, ...), so the window
   * matches a kind, never the words of `why_not` (F25 of the GitHub e2e).
   */
  holds?: Record<string, string>;
  /** With a Queue: the place of each open task in the Backlog's order. */
  places?: Record<string, number>;
  /** The agents at work and the runs that wait for the person, against their limits, as the last cycle counted. */
  counts?: { workers: number; max_workers: number; waiting: number; max_open: number };
  /** With a Queue: whether Autostart refills it, and its window. */
  autostart?: {
    enabled: boolean;
    size: number;
    min: number;
    hold_new: boolean;
    /** The source a new task goes to has its autostart off, or by labels a new task has none of. */
    new_off?: true;
  };
  /** Why the node starts nothing now (a pause, the setting, the environment, no rule, the limits); absent when it would. */
  why?: string;
  /** The tasks that wait for a place: the limits of the project or of the executor are reached. */
  full?: { workers: number; max_workers: number; waiting: number; max_open: number };
  /**
   * Why the starts stop, as the board says it short (TASK-NBWQ): an engine's limit until a time, an agent that did not
   * start (tried again at a time), the pause after agents that died, or an environment no agent starts in (`blocked`).
   * `line` is the engine's or the node's own words; `command` is the person's command that fixes it, when one does,
   * as a field of its own: the window copies only that.
   */
  stop?: {
    kind: "limit" | "launch" | "dead" | "blocked";
    until?: number;
    agent?: string;
    line: string;
    command?: string;
    /** `blocked`: the launcher's code of the reason, when it has one, and the engine it is about. */
    code?: string;
    engine?: string;
  };
}

/** Why the project's rules start no task on their own, or nothing when a rule may. */
function noRuleOf(serve: ServeConfig): string | undefined {
  if (serve.no_rule !== undefined) return serve.no_rule;
  return serve.start.length === 0 ? START_EMPTY : undefined;
}

/** A card's mark when the project has no `serve.start` rule: a source's autostart alone starts nothing. */
const NO_RULE_CARD = "no serve.start rule: start it by hand";

export type ServeCycleResult =
  /**
   * `blocked`: why no start can be made in this environment (the last preflight), when one cannot. `no_rule`: why the
   * project's rules start no task on their own (no `serve.start` rule, or `start: []`): then only a person starts one.
   */
  | { kind: "active"; blocked?: string; no_rule?: string; queue?: ServeQueueView }
  | { kind: "idle"; reason: string }
  | { kind: "restart"; reason: string }
  /** The record is no longer this daemon's: it stops, and a restart does not fix that. */
  | { kind: "refused"; reason: string }
  /** The cycle stopped early: the runs or the worker records could not be read. */
  | { kind: "stopped"; reason: string };

export type ServeStatusPlan =
  | {
      config: "ok";
      rules: ServeRules;
      plan: ServePlan;
      /** The project's limits at the host, and the host's answer for this cycle. */
      limits: ProjectAgentLimits;
      grant: SlotGrant;
      /** The project's sessions started by hand that live: they hold places of the executor and of the cap. */
      sessions: number;
      /** Keys of the config that moved to the host and are not read. */
      moved?: string[];
    }
  | { config: "error"; reason: string };

export interface ServeDaemon {
  /** Reads and plans; acts on nothing and writes nothing (`kodel serve --status`). */
  plan(): Promise<ServeStatusPlan>;
  /**
   * One cycle; between actions it stops when `signal` is aborted. `hold`: why the node starts nothing in the project
   * now (its autostart setting, a pause of the queue); resumes, notes and finishes go on. It is asked again before
   * each start, so a pause made while the cycle runs stops the starts it has not made yet.
   */
  cycle(
    signal?: AbortSignal,
    options?: { hold?: () => string | undefined },
  ): Promise<ServeCycleResult>;
  /** Cycles until `signal` is aborted (exit 0), the config or the build changed (75) or the record was taken over (78). */
  run(signal: AbortSignal): Promise<{ exit: 0 | 75 | 78; reason?: string }>;
  /** What the daemon keeps in memory; for tests. */
  memory(): ServeMemory;
}

const sleepFor = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Errors of the environment: the start is not the task's fault, so it uses no attempt. */
const ENVIRONMENT_CODES = [
  "CONNECTOR_UNAVAILABLE",
  "UNKNOWN_PIPELINE",
  "CONFIG_INVALID",
  "GIT_REQUIRED",
  "STATE_LOCKED",
  "UNSUPPORTED_FORMAT",
];

function environmentError(error: unknown): string | undefined {
  if (error instanceof ChoiceNeeded) {
    return `the pipeline file ${error.choice.file} has changes that are not committed`;
  }
  if (error instanceof KodelError && ENVIRONMENT_CODES.includes(error.code)) return error.message;
  return undefined;
}

/** The task text a run gets: the title, a blank line, the body; as the TUI's `s` gives it. */
const taskTextOf = (task: { title: string; body?: string }): string => {
  const body = task.body?.trim() ?? "";
  return body === "" ? task.title : `${task.title}\n\n${body}`;
};

/** The links of a task for the plan (T-45); a task without any adds nothing. */
function linksOf(
  task: Pick<TaskSummary, "depends_on" | "dependencies" | "conflicts_with" | "blocks">,
): Pick<ServeTaskView, "depends_on" | "dependencies" | "conflicts_with" | "blocks"> {
  return {
    ...(task.depends_on?.length ? { depends_on: task.depends_on } : {}),
    ...(task.dependencies?.length ? { dependencies: task.dependencies } : {}),
    ...(task.conflicts_with?.length ? { conflicts_with: task.conflicts_with } : {}),
    ...(task.blocks?.length ? { blocks: task.blocks } : {}),
  };
}

const hasLinks = (task: ServeTaskView): boolean =>
  task.depends_on !== undefined || task.conflicts_with !== undefined || task.blocks !== undefined;

/** Whether the daemon may start a task of this source: it can attach the run and keep the mark of an agent's task. */
function startable(tasks: ServeTasksPort, source: string | undefined): boolean {
  const caps =
    source === undefined || tasks.capabilitiesOf === undefined
      ? tasks.capabilities
      : (tasks.capabilitiesOf(source) ?? tasks.capabilities);
  return caps.runs !== "none" && caps.provenance === true;
}

function taskViewOf(task: TaskSummary): ServeTaskView {
  const runs = task.run_count ?? 0;
  return {
    key: task.key,
    ...(task.source === undefined ? {} : { source: task.source }),
    title: task.title,
    status: task.status,
    state: task.state,
    ...(task.priority === undefined ? {} : { priority: task.priority }),
    ...(task.parent === undefined ? {} : { parent: task.parent }),
    ...(task.labels?.length ? { labels: task.labels } : {}),
    ...(task.comment === undefined ? {} : { comment: task.comment }),
    ...(task.needs_approval === true ? { needs_approval: true } : {}),
    started_runs: Math.max(0, runs - (task.created_in_run === undefined ? 0 : 1)),
    ...linksOf(task),
    ...(task.created_at === undefined ? {} : { created_at: task.created_at }),
  };
}

function fullTaskViewOf(task: Task): ServeTaskView {
  const last = task.comments?.[task.comments.length - 1]?.text ?? task.comment;
  return {
    key: task.key,
    ...(task.source === undefined ? {} : { source: task.source }),
    title: task.title,
    status: task.status,
    state: task.state,
    ...(task.priority === undefined ? {} : { priority: task.priority }),
    ...(task.parent === undefined ? {} : { parent: task.parent }),
    ...(task.labels?.length ? { labels: task.labels } : {}),
    ...(last === undefined ? {} : { comment: last }),
    ...(needsApproval(task) ? { needs_approval: true } : {}),
    started_runs: task.runs.filter((r) => r !== task.created_in_run).length,
    ...linksOf(task),
    created_at: task.created_at,
  };
}

/**
 * The text of the config without its `serve` block: a change of it ends the daemon (75). `undefined`
 * when it does not parse: the daemon stays idle with the parse error, as for a config that does not load.
 */
export async function configStamp(storeRoot: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(join(storeRoot, CONFIG_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "none";
    throw error;
  }
  let raw: unknown;
  try {
    raw = parse(text);
  } catch {
    return undefined;
  }
  let rest: unknown = raw ?? {};
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const { serve: _serve, ...others } = raw as Record<string, unknown>;
    rest = others;
  }
  return createHash("sha256").update(JSON.stringify(rest)).digest("hex");
}

/**
 * What the node compares to see that a project must be opened again: its config without `serve`, and the person's
 * settings of it under the state base `base` (TASK-SCVH). `undefined` when the config does not parse.
 */
export async function projectStamp(root: string, base: string): Promise<string | undefined> {
  const node = await nodeProjectOf(base, root);
  const config = await configStamp(node?.folder ?? join(root, ".kodel"));
  if (config === undefined) return undefined;
  const env = { ...process.env, KODEL_STATE_DIR: base };
  return `${config}:${await settingsStamp(root, env)}:${await trustStamp(root, base, env)}:${await recordStamp(root, base, env)}`;
}

/**
 * The person's trust records of the project's plugins (`trust/<project folder>/` under the base): trusting or
 * untrusting a plugin changes which task sources the project has, so it opens the project again.
 */
async function trustStamp(
  root: string,
  base: string,
  env: Record<string, string | undefined>,
): Promise<string> {
  let dir: string;
  try {
    const home = await projectHome(root, env);
    dir = join(base, "trust", ...relative(base, home.folder).split(sep));
  } catch {
    return "unplaced";
  }
  let names: string[];
  try {
    // An update the node found (`.offer.json`) and the ref a plugin follows (`.ref.json`) change nothing it runs.
    names = (await readdir(dir))
      .filter((n) => n.endsWith(".json") && !n.endsWith(".offer.json") && !n.endsWith(".ref.json"))
      .sort();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "unreadable";
  }
  const hash = createHash("sha256");
  for (const name of names) {
    hash.update(`${name}\0`);
    hash.update(await readFile(join(dir, name)).catch(() => ""));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

/** What the plugins' records say the project runs (TASK-Y5R7, `pluginStamp`). */
async function recordStamp(
  root: string,
  base: string,
  env: Record<string, string | undefined>,
): Promise<string> {
  try {
    return await pluginStamp(base, projectKeyOf(base, await projectHome(root, env)));
  } catch {
    return "unplaced";
  }
}

/**
 * Lines that stay true for as long as the config does (a key that is no longer read), said once for each project's
 * config and text in this process: the node builds a project's serve again on every change of its settings, and a
 * new serve that said them again filled the log with one line.
 */
const saidInProcess = new Set<string>();
function sayOncePerProcessWith(say: (line: string) => void, storeRoot: string, line: string): void {
  const key = `${storeRoot}\0${line}`;
  if (saidInProcess.has(key)) return;
  saidInProcess.add(key);
  say(line);
}
/** Forget what a project was told once: its config no longer has the keys, so their return is said again. */
function unsayInProcess(storeRoot: string): void {
  for (const key of saidInProcess) if (key.startsWith(`${storeRoot}\0`)) saidInProcess.delete(key);
}
/** For tests: what was said once in this process is said again. */
export function resetSaidOncePerProcess(): void {
  saidInProcess.clear();
}

export function createServeDaemon(deps: ServeDaemonDeps): ServeDaemon {
  const now = deps.now ?? Date.now;
  const load = deps.loadConfig ?? loadConfig;
  const rules = deps.rules ?? [];
  /** Through the built-in rules, the project's rules and the project's own function: what is logged or shown. */
  const clean = (text: string): string => {
    const once = redactText(text, rules);
    return deps.redact === undefined ? once : deps.redact(once);
  };
  const say = (line: string) => deps.log(clean(line));
  const sayOncePerProcess = (storeRoot: string, line: string) =>
    sayOncePerProcessWith(say, storeRoot, line);
  const caller: Caller = { name: CALLER, version: deps.version };
  /**
   * A live agent that another build started keeps running that build, kodel's tools included (F35): said once per
   * session by this daemon, never acted on. The person restarts it when it suits the run.
   */
  const saidOutdated = new Set<string>();
  const sayOutdated = (runs: readonly ServeRunView[]) => {
    if (deps.build === undefined) return;
    for (const run of runs) {
      const worker = run.worker;
      if (
        worker === undefined ||
        worker.build === undefined ||
        worker.build === deps.build ||
        (worker.state !== "running" && worker.state !== "starting")
      ) {
        continue;
      }
      if (saidOutdated.has(worker.id)) continue;
      saidOutdated.add(worker.id);
      say(
        `agent ${worker.name} of run ${run.runId} runs kodel ${worker.build}, not this node's ${deps.build}: it goes on with the program it was started with until a person stops it and restarts it (Stop agent, then Restart agent in the run's window)`,
      );
    }
  };
  const started = now();
  const slots =
    deps.slots ??
    soloSlots({
      root: deps.root,
      maxAgents: async () => maxAgentsOf(await readRegistry(resolveBase()).catch(emptyRegistry)),
    });
  /** The most agents of runs this project may have at work now, as the last plan was given it; resumes check it. */
  let runPlaces = 0;

  let memory: ServeMemory =
    deps.memory === undefined
      ? {
          attempts: {},
          mine: [],
          dead_in_a_row: 0,
          logged: [],
          unlaunched: [],
        }
      : structuredClone(deps.memory);
  /** `UNPARSED` when the first read of the config did not parse: the first one that does is a change. */
  let baseConfig: string | undefined;
  let baseBuild: string | undefined;
  let lastCycleAt: number | undefined;
  let quietFrom = deps.quietFrom ?? started;
  /** `key`: the engines asked about and their rules; a change of the rules asks again at once. */
  /** Runs whose agent did not start, to start again once the cause is gone (TASK-NBWQ). */
  const relaunch: {
    runId: string;
    workdir: string;
    title: string;
    engine?: string;
    rule: number;
    /** How many starts of its agent failed, the first one included. */
    attempts: number;
  }[] = [];
  /** No start is made until then: the last agent did not start, and why (redacted when it is kept). */
  let launchHold: { until: number; reason: string } | undefined;
  const holdLaunches = (error: unknown) => {
    launchHold = { until: now() + LAUNCH_RETRY_MS, reason: clean(messageOf(error)) };
    // The cause may be the environment's (a sign-in): asked again before the next start.
    preflight = undefined;
  };
  const launchHoldNow = (at: number): string | undefined =>
    launchHold === undefined || launchHold.until <= at
      ? undefined
      : `the last agent did not start (${launchHold.reason}); tried again at ${new Date(launchHold.until).toISOString()}`;
  let preflight:
    | {
        at: number;
        key: string;
        result:
          | { ok: true; note?: string }
          | { ok: false; reason: string; command?: string; code?: string; engine?: string };
      }
    | undefined;
  /**
   * The cycle whose plan asked the environment, by its number: a refusal of an earlier one is not this cycle's reason.
   * A cycle that starts nothing (a pause, no rule, no task) does not ask, and a refusal it kept would stay on the board
   * after its cause was gone.
   */
  let checkedIn: number | undefined;
  let cycleNo = 0;
  /** The environment's refusal, when this cycle asked for it. */
  const refusalNow = () =>
    preflight !== undefined && !preflight.result.ok && checkedIn === cycleNo
      ? preflight.result
      : undefined;
  /** Lines said once per change of a condition outside the plan (idle, a failed write, a start's environment). */
  const said = new Map<string, string>();
  const sayOnChange = (topic: string, line: string | undefined) => {
    if (said.get(topic) === line) return;
    if (line === undefined) said.delete(topic);
    else {
      said.set(topic, line);
      say(line);
    }
  };

  const loadRules = async (): Promise<
    { ok: true; config: ProjectConfig } | { ok: false; reason: string }
  > => {
    let config: ProjectConfig;
    try {
      config = await load(deps.storeRoot);
    } catch (error) {
      return { ok: false, reason: `the config does not load: ${messageOf(error)}` };
    }
    if (config.serve.no_rule === undefined) return { ok: true, config };
    // No rule written: the pipelines decide (one pipeline starts its ready tasks); one listing a cycle at most.
    const listed = await deps.host.list().catch(() => undefined);
    const names = listed?.pipelines.map((p) => p.name) ?? [];
    const serve = withDefaultRules(config.serve, names);
    const problem = listed?.problems?.[0];
    if (names.length === 0 && problem !== undefined) {
      serve.no_rule = `no pipeline loads: ${problem.file}: ${problem.message}`;
    }
    return { ok: true, config: { ...config, serve } };
  };

  /** The runs as the plan sees them; throws, naming what, when the runs or the worker records cannot be read. */
  const { gather: gatherRuns } = createRunGatherer({
    host: deps.host,
    launcher: deps.launcher,
    now,
    sayOnChange,
  });

  let connectorsCheck: { at: number; key: string; reason: string | undefined } | undefined;
  /** Why the pipelines cannot start for their connectors, in the engine's words; undefined when they can. */
  const connectorsOf = async (pipelines: readonly string[]): Promise<string | undefined> => {
    const ask = deps.host.blockingConnectors?.bind(deps.host);
    if (ask === undefined) return undefined;
    const key = JSON.stringify(pipelines);
    const at = now();
    if (
      connectorsCheck !== undefined &&
      connectorsCheck.key === key &&
      at - connectorsCheck.at < PREFLIGHT_TTL_MS
    ) {
      return connectorsCheck.reason;
    }
    const blocking = new Map<string, ConnectorAccess>();
    for (const pipeline of pipelines) {
      // A check that cannot be made now is not a refusal: the start makes it again.
      for (const a of await ask(pipeline).catch(() => [])) {
        if (!blocking.has(a.name)) blocking.set(a.name, a);
      }
    }
    const reason =
      blocking.size === 0 ? undefined : connectorsUnavailableError([...blocking.values()]).message;
    connectorsCheck = { at, key, reason };
    return reason;
  };

  /** Whether a start can happen at all, and why not. */
  const environment = async (
    config: ProjectConfig,
    start: readonly ServeStartRule[],
  ): Promise<{ ok: true } | { ok: false; reason: string }> => {
    if (config.worktree.mode !== "auto") {
      return {
        ok: false,
        reason: "worktree.mode is off; kodel daemon starts tasks only with worktree.mode: auto",
      };
    }
    const tasks = deps.tasks;
    if (tasks === undefined) return { ok: false, reason: "tasks are off; nothing is started" };
    if (tasks.capabilities.runs === "none" || (await deps.host.taskLink()) === undefined) {
      return { ok: false, reason: "the tracker cannot attach runs; nothing is started" };
    }
    if (tasks.capabilities.provenance !== true) {
      return {
        ok: false,
        reason: "the tracker cannot keep the mark of a task an agent made; nothing is started",
      };
    }
    const listed = await deps.host.list();
    // Every rule's pipeline: a rule that cannot start would leave its tasks to a later rule.
    const missing = start.find((rule) => !listed.pipelines.some((p) => p.name === rule.pipeline));
    if (missing !== undefined) {
      return {
        ok: false,
        reason: `the pipeline ${missing.pipeline} does not load; nothing is started`,
      };
    }
    // A connector a rule's pipeline needs and cannot have (a plugin whose code changed since it was approved) holds
    // every start back, and the board says so before a start fails (F33). Asked as often as the engines are.
    const blocked = await connectorsOf([...new Set(start.map((rule) => rule.pipeline))]);
    if (blocked !== undefined) return { ok: false, reason: `${blocked}; nothing is started` };
    // Every engine the rules start, each with its rules: one that cannot start holds every start back, as a
    // pipeline that does not load does.
    const engines = new Map<string, number[]>();
    for (const [n, rule] of start.entries()) {
      const engine = rule.engine ?? DEFAULT_WORKER_ENGINE;
      engines.set(engine, [...(engines.get(engine) ?? []), n]);
    }
    const key = JSON.stringify([...engines]);
    const at = now();
    if (preflight === undefined || preflight.key !== key || at - preflight.at >= PREFLIGHT_TTL_MS) {
      let result:
        | { ok: true; note?: string }
        | { ok: false; reason: string; command?: string; code?: string; engine?: string } = {
        ok: true,
      };
      const notes: string[] = [];
      for (const [engine, rules] of engines) {
        const one = await deps.launcher.preflight({
          dialog: config.decisions.dialog,
          taskLink: true,
          pipelines: listed.pipelines.length,
          worktreesDir: await worktreesDirOf({ root: deps.root, config: config.worktree }),
          unattended: true,
          ...(engine === DEFAULT_WORKER_ENGINE ? {} : { engine }),
          rules,
        });
        if (!one.ok) {
          result = one;
          break;
        }
        if (one.note !== undefined && !notes.includes(one.note)) notes.push(one.note);
      }
      if (result.ok && notes.length > 0) result = { ok: true, note: notes.join("; ") };
      preflight = { at, key, result };
    }
    checkedIn = cycleNo;
    // What the launcher only remarks on (a config git does not track, a trust it cannot tell): said once.
    sayOnChange("preflight-note", preflight.result.ok ? preflight.result.note : undefined);
    return preflight.result.ok
      ? { ok: true }
      : { ok: false, reason: `${preflight.result.reason}; nothing is started` };
  };

  /** The `todo` tasks, read page by page; filtered by the tracker where it can (one rule only). */
  const listTasks = async (
    start: readonly ServeStartRule[],
  ): Promise<
    | {
        ok: true;
        list: ServeTaskView[];
        complete: boolean;
        incomplete_sources?: string[];
        priorities: string[];
        priority_places?: PriorityPlaces;
        graph?: ServeTaskView[];
      }
    | { ok: false; reason: string }
  > => {
    const tasks = deps.tasks as ServeTasksPort;
    // A problem of one source holds back that source alone (TASK-NXKZ): a filter of a tracker that broke must not stop
    // the local tasks. A problem that names no source, and a cut list, hold back everything.
    const incomplete = new Set<string>();
    const noteProblems = (problems: readonly TaskProblem[]): boolean => {
      let whole = true;
      for (const problem of problems) {
        if (problem.source === undefined) whole = false;
        else incomplete.add(problem.source);
      }
      return whole;
    };
    const sourcesNote = () =>
      incomplete.size === 0 ? {} : { incomplete_sources: [...incomplete].sort() };
    const caps = tasks.capabilities;
    // With several rules a filter of one would hide the tasks of the others: the plan matches them all.
    const match = start.length === 1 ? start[0]?.match : undefined;
    // With a Queue every open task is read, without the rules' filter: members and holds are told by key (TASK-NBWQ).
    const queueMode = deps.queue !== undefined;
    const filter = queueMode
      ? {
          state: ["todo", "progress"] as TaskState[],
          limit: SERVE_TASK_PAGE,
          select: false as const,
        }
      : {
          state: ["todo"] as TaskState[],
          limit: SERVE_TASK_PAGE,
          ...(match?.source?.length === 1 && match.source[0] !== undefined
            ? { source: match.source[0] }
            : {}),
          ...(match?.status?.length === 1 && match.status[0] !== undefined
            ? { status: match.status[0] }
            : {}),
          ...(caps.priority && match?.priority?.length === 1 && match.priority[0] !== undefined
            ? { priority: match.priority[0] }
            : {}),
          ...(caps.subtasks && match?.parent !== undefined ? { parent: match.parent } : {}),
        };
    const list: ServeTaskView[] = [];
    let complete = true;
    let cursor: string | undefined;
    try {
      for (let page = 0; ; page++) {
        if (page >= SERVE_TASK_PAGES) {
          return {
            ok: false,
            reason: `more than ${SERVE_TASK_PAGE * SERVE_TASK_PAGES} candidates; narrow the rules (serve.start[].match)`,
          };
        }
        const answer = await tasks.list(cursor === undefined ? filter : { ...filter, cursor });
        // A task of a source that cannot attach a run or keep the mark of an agent's task is never started.
        list.push(...answer.tasks.filter((task) => startable(tasks, task.source)).map(taskViewOf));
        if (!noteProblems(answer.problems)) complete = false;
        if (answer.next === undefined) {
          if (answer.truncated) complete = false;
          break;
        }
        cursor = answer.next;
      }
      const ladder = await tasks.priorities();
      const priorities = ladder.names;
      const placesOf = ladder.places === undefined ? {} : { priority_places: ladder.places };
      if (queueMode) {
        return { ok: true, list, complete, priorities, ...placesOf, graph: list, ...sourcesNote() };
      }
      // Only when a link exists: a project without links is read exactly as before. The order counts
      // every open task, so they are read without the rule filter, under the same cap.
      if (caps.links !== true || !list.some(hasLinks)) {
        return { ok: true, list, complete, priorities, ...placesOf, ...sourcesNote() };
      }
      const graph: ServeTaskView[] = [];
      const open = {
        state: ["todo", "progress"] as TaskState[],
        limit: SERVE_TASK_PAGE,
        select: false as const,
      };
      cursor = undefined;
      for (let page = 0; ; page++) {
        if (page >= SERVE_TASK_PAGES) {
          return {
            ok: false,
            reason: `more than ${SERVE_TASK_PAGE * SERVE_TASK_PAGES} open tasks and some have links; close tasks or remove the links`,
          };
        }
        const answer = await tasks.list(cursor === undefined ? open : { ...open, cursor });
        graph.push(...answer.tasks.map(taskViewOf));
        if (!noteProblems(answer.problems)) complete = false;
        if (answer.next === undefined) {
          if (answer.truncated) complete = false;
          break;
        }
        cursor = answer.next;
      }
      return { ok: true, list, complete, priorities, ...placesOf, graph, ...sourcesNote() };
    } catch (error) {
      return { ok: false, reason: `the task list cannot be read: ${messageOf(error)}` };
    }
  };

  /** The work-source point: today the tracker, read by the rules. */
  const source: WorkSource | undefined =
    deps.source ??
    (deps.tasks === undefined ? undefined : { kind: "tasks", read: (start) => listTasks(start) });

  /** Everything a plan needs but the host's limits; `forStatus` lists the tasks even when the daemon would not start. */
  const gather = async (
    config: ProjectConfig,
    at: number,
    forStatus: boolean,
  ): Promise<Omit<ServeInput, "rules"> & { rules: ServeConfig }> => {
    const serve = config.serve;
    const { runs, unreadable, unreadableOpen } = await gatherRuns();
    // A run that started or ended may have moved its task in the tracker (an ended run's task is held when it is
    // still open): a list kept from before is not believed.
    const runsNow = runs
      .map((r) => `${r.runId}:${r.status}`)
      .sort()
      .join(",");
    if (runsNow !== lastRuns) deps.dropTasks?.();
    lastRuns = runsNow;
    let env: ServeInput["environment"] = { ok: true };
    let tasks: ServeInput["tasks"];
    // Read under a hold too: the board shows what would start.
    // With a Queue the tasks are read always: the board shows the Queue under a pause, with `start: []` and after
    // dead agents too (TASK-NBWQ).
    const wanted =
      deps.queue !== undefined ||
      (serve.start.length > 0 && (forStatus || memory.dead_in_a_row < DEAD_IN_A_ROW));
    if (wanted) {
      if (serve.start.length > 0) {
        try {
          env = await environment(config, serve.start);
        } catch (error) {
          env = { ok: false, reason: `the start conditions cannot be read: ${messageOf(error)}` };
        }
      }
      // With a Queue the tasks are read even when nothing can start here: the board shows the Queue all the same.
      if ((env.ok || deps.queue !== undefined) && source !== undefined) {
        // Read only for the board when nothing can start: a read that fails then is the board's loss, never the cycle's.
        const listed = env.ok
          ? await source.read(serve.start)
          : await source.read(serve.start).catch((error: unknown) => ({
              ok: false as const,
              reason: messageOf(error),
            }));
        if (listed.ok) {
          tasks = {
            list: listed.list,
            complete: listed.complete,
            ...(listed.incomplete_sources === undefined
              ? {}
              : { incomplete_sources: listed.incomplete_sources }),
            priorities: listed.priorities,
            ...(listed.priority_places === undefined
              ? {}
              : { priority_places: listed.priority_places }),
            ...(listed.graph === undefined ? {} : { graph: listed.graph }),
          };
        } else if (env.ok) {
          env = { ok: false, reason: listed.reason };
        }
      }
    }
    return {
      now: at,
      rules: serve,
      runs,
      memory,
      unreadable,
      ...(unreadableOpen.length === 0 ? {} : { unreadable_open: unreadableOpen }),
      quietFrom,
      ...(tasks === undefined ? {} : { tasks }),
      environment: env,
      ...(deps.asked === undefined ? {} : { asked: deps.asked() }),
      ...(deps.admission === undefined ? {} : { admission: deps.admission }),
      ...(deps.tasks?.autostart === undefined ? {} : { autostart: deps.tasks.autostart() }),
    };
  };

  /** The runs and the Queue record as the last cycle saw them: a change of either reads the tracker again. */
  let lastRuns: string | undefined;
  let lastRecord: string | undefined;

  /** What the last cycle worked out of the Queue, for the board. */
  let lastQueue:
    | {
        record: QueueRecord;
        settings: AutostartSettings;
        tasks: readonly ServeTaskView[];
        runs: readonly ServeRunView[];
        context: QueueContext;
        places: Map<string, number>;
      }
    | undefined;

  /**
   * The Queue's part of a cycle (TASK-NBWQ): the holds after runs, the end of what is over, and Autostart's refill
   * while the node may start, all in one write under the Queue's lock. A Queue that cannot be read starts nothing.
   */
  const queueStep = async (
    input: Awaited<ReturnType<typeof gather>> & { hold?: string },
    at: number,
  ): Promise<NonNullable<ServeInput["queue"]>> => {
    const port = deps.queue as ServeQueuePort;
    const read = await port.read();
    if (!read.ok) {
      sayOnChange("queue", `the queue cannot be read: ${read.reason}; nothing is started`);
      lastQueue = undefined;
      return { unreadable: `the queue cannot be read: ${read.reason}` };
    }
    sayOnChange("queue", undefined);
    // The Queue changed since this daemon last saw it (a window, the manager put a task in): the list may be older
    // than that task, so nothing is taken out as gone on this read, and the next read is the tracker's.
    const seen = JSON.stringify(read.record);
    const changedElsewhere = lastRecord !== undefined && seen !== lastRecord;
    if (changedElsewhere) deps.dropTasks?.();
    lastRecord = seen;
    const tasks = input.tasks;
    if (tasks === undefined) {
      lastQueue = undefined;
      return { record: read.record };
    }
    const open = new Set(tasks.list.map((t) => t.key));
    const complete =
      !changedElsewhere && tasks.complete && (tasks.incomplete_sources?.length ?? 0) === 0;
    const context: QueueContext = {
      tasks: tasks.list,
      runs: input.runs,
      start: input.rules.start,
      ...(input.admission === undefined ? {} : { admission: input.admission }),
      ...(input.autostart === undefined ? {} : { autostart: input.autostart }),
      ...(tasks.incomplete_sources === undefined
        ? {}
        : { incomplete_sources: tasks.incomplete_sources }),
      ...(deps.tasks === undefined
        ? {}
        : {
            unstartable: (source: string | undefined) =>
              !startable(deps.tasks as ServeTasksPort, source),
          }),
    };
    const places = backlogPlaces(tasks.list, tasks.priorities, tasks.priority_places);
    const settings = read.settings;
    const dispatcher = read.dispatcher;
    const dispatching =
      dispatcher !== undefined && ("unreadable" in dispatcher || dispatcher.enabled);
    sayOnChange(
      "dispatcher",
      dispatcher !== undefined && "unreadable" in dispatcher
        ? `the dispatcher's settings cannot be read: ${dispatcher.unreadable}; the queue is not refilled`
        : undefined,
    );
    let want: DispatchWant | undefined;
    const record = await port.update((current) => {
      let next = holdsAfterRuns(current, input.runs, open, at);
      // What is over goes only on a complete read: a source that failed must not release held tasks.
      if (complete) {
        const named = new Set([
          ...next.entries.map((e) => e.key),
          ...next.hold.map((h) => h.key),
          ...next.released,
          ...next.watch.map((w) => w.key),
          ...next.dismissed.flat(),
        ]);
        const gone = new Set([...named].filter((key) => !open.has(key)));
        next = pruneQueue(next, { open, gone }, (key) =>
          input.runs.filter((r) => r.taskKey === key),
        );
      }
      // While the node may not start (a pause, the setting, dead agents) Autostart does not refill either.
      if (input.hold === undefined && settings.enabled && input.rules.start.length > 0) {
        const members = queueMembers(next, tasks.list, input.runs);
        const asked = new Set(deps.asked?.() ?? []);
        const candidates = autostartCandidates(next, context, places).filter(
          (t) => !asked.has(t.key),
        );
        const refill = refillByOrder(
          next,
          settings,
          members,
          candidates,
          context,
          (key) => memory.attempts[key]?.count,
        );
        if (!dispatching || deps.dispatch === undefined) {
          next = applyRefill(next, refill.add, "autostart", at);
        } else if (
          refill.add.length > 0 &&
          dispatcher !== undefined &&
          !("unreadable" in dispatcher)
        ) {
          // The Dispatcher chooses and orders: it gets up to `n` candidates and the room (TASK-NBWQ).
          const chosen = candidates.slice(0, Math.max(dispatcher.n, refill.add.length));
          const named = [...chosen, ...members.map((m) => m.task)];
          want = {
            candidates: chosen,
            room: refill.add.length,
            queued: members.map((m) => m.task),
            running: tasks.list.filter((t) => openRunOf(input.runs, t.key) !== undefined),
            dependsOn: Object.fromEntries(named.map((t) => [t.key, [...(t.depends_on ?? [])]])),
          };
        }
      }
      return next;
    });
    if (want !== undefined) deps.dispatch?.want(want);
    lastRecord = JSON.stringify(record);
    lastQueue = { record, settings, tasks: tasks.list, runs: input.runs, context, places };
    return { record };
  };

  /**
   * The plan under the host's limits. A first plan with only the project's own caps says how many agents the
   * project wants; the host answers with its share of the executor's places, and the plan is made again within it.
   */
  const placedPlan = async (
    input: Awaited<ReturnType<typeof gather>>,
  ): Promise<{
    plan: ServePlan;
    rules: ServeRules;
    limits: ProjectAgentLimits;
    grant: SlotGrant;
    sessions: number;
  }> => {
    const limits = await slots.limits();
    const sessions = Math.max(0, (await slots.sessions?.()) ?? 0);
    // Without a cap of the person's, the default holds the agents of runs only: a session a person started by hand
    // takes no place of it, so one live session cannot stop the starts and the resumes (TASK-NBWQ).
    const cap = limits.max ?? DEFAULT_RUN_AGENTS;
    const counted = limits.max === undefined ? 0 : sessions;
    const open = planServe({
      ...input,
      rules: {
        ...input.rules,
        max_open: limits.max_open,
        max_workers: cap - counted,
      },
    });
    // The agents started again count as wanted too (one that did not start, one whose engine's limit is over): the
    // host gives places only to what is asked for.
    const again =
      open.blocked !== undefined
        ? 0
        : relaunch.length +
          (deps.launcher.restart === undefined ? 0 : input.runs.filter(waitsForRestart).length);
    const wanted =
      open.actions.filter((a) => a.kind === "resume" || a.kind === "start").length + again;
    const grant = slots.grant({
      working: open.counts.workers + counted,
      wanted,
      cap,
    });
    // Over the project's cap (a person's start, a lowered cap): the plan says so, as for any limit it is over.
    const most = Math.min(grant.max, cap);
    const rulesNow: ServeRules = {
      ...input.rules,
      max_open: limits.max_open,
      max_workers: most - counted,
    };
    return {
      plan: planServe({ ...input, rules: rulesNow }),
      rules: rulesNow,
      limits,
      grant,
      sessions,
    };
  };

  const logLine = (action: Extract<ServeAction, { kind: "log" }>) => {
    const run = action.runId === undefined ? "" : `run ${action.runId}: `;
    say(`${action.problem}: ${run}${action.detail ?? ""}`.trimEnd());
  };

  /** A launch that left no record: its note is kept in memory until it is written. */
  const markNoted = (runId: string) => {
    for (const u of memory.unlaunched) if (u.runId === runId) u.noted = true;
  };

  const writeNote = async (action: Extract<ServeAction, { kind: "note" }>) => {
    const run = await deps.host.open(action.runId);
    if (run === undefined) return;
    const done = await run.noteWorker({
      worker: action.worker,
      ...(action.id === undefined ? {} : { id: action.id }),
      reason: action.reason,
      ...(action.exit_code === undefined ? {} : { exit_code: action.exit_code }),
      ...(action.at === undefined ? {} : { at: action.at }),
    });
    if (done.written) {
      say(`noted: run ${action.runId}: agent ${action.worker} ${action.reason}`);
    } else if (done.dropped === true) {
      // The plan asks again every cycle: said once, not every five seconds.
      sayOnChange(
        `dropped:${action.runId}:${action.id ?? action.worker}`,
        `not noted: run ${action.runId}: agent ${action.worker} ${action.reason}: the run did not take the note`,
      );
    }
  };

  const note = async (action: Extract<ServeAction, { kind: "note" }>) => {
    if (action.reason !== "not_started") return writeNote(action);
    const topic = `note:${action.runId}`;
    try {
      await writeNote(action);
    } catch (error) {
      sayOnChange(
        topic,
        `not noted yet: run ${action.runId}: agent ${action.worker} not_started: ${messageOf(error)}; tried again in the next cycle`,
      );
      return;
    }
    sayOnChange(topic, undefined);
    markNoted(action.runId);
  };

  /**
   * Ends the terminal session of a run that is over, with the processes it started. Under the start
   * lock, with the records read again inside it: only a session that still lives, of a run that has
   * ended, is stopped. It decides nothing about a run.
   */
  const finish = (action: Extract<ServeAction, { kind: "finish" }>) =>
    deps.host.withWorkerStartLock(async () => {
      const fresh = await gatherRuns();
      const view = fresh.runs.find((r) => r.runId === action.runId);
      const worker = view?.worker;
      if (
        view === undefined ||
        worker === undefined ||
        !ENDED.includes(view.status) ||
        worker.id !== action.id ||
        worker.terminal !== true ||
        (worker.state !== "starting" && worker.state !== "running")
      ) {
        return;
      }
      await deps.launcher.finish(action.runId);
      say(`finished: run ${action.runId}: agent ${action.worker} stopped (the run is over)`);
    });

  // Under the start lock, as the TUI's resume is: one of the two resumes a decision, and a worker
  // that went on by itself meanwhile is found by the reads inside.
  const resume = (action: Extract<ServeAction, { kind: "resume" }>) =>
    deps.host.withWorkerStartLock(() => resumeLocked(action));

  const resumeLocked = async (action: Extract<ServeAction, { kind: "resume" }>) => {
    const run = await deps.host.open(action.runId);
    if (run === undefined) return;
    // Read again right before: the plan may be a few seconds old.
    const marks = decisionOf(await run.journal());
    if (marks.decision === undefined || marks.decision.seq !== action.seq || marks.moved) {
      say(`not resumed: run ${action.runId}: the run moved on since the plan`);
      return;
    }
    // The worker records too: a person may have removed the record, the run may have ended, or
    // another worker may have taken the last place since the plan.
    const fresh = await gatherRuns();
    const view = fresh.runs.find((r) => r.runId === action.runId);
    if (view?.worker === undefined) {
      say(`not resumed: run ${action.runId}: its worker record is gone (kodel agent rm)`);
      return;
    }
    const verdict = resumeVerdict(view, view.worker, { refuseMoved: true });
    if (verdict.kind === "no" && (verdict.why === "already_resumed" || verdict.why === "active")) {
      say(`resumed: run ${action.runId} was resumed already (kodel agent ls)`);
      return;
    }
    if (verdict.kind !== "resume" || verdict.seq !== action.seq) {
      say(
        `not resumed: run ${action.runId}: ${verdict.kind === "no" ? verdict.why : "a newer decision"} since the plan`,
      );
      return;
    }
    if (servePlaces(fresh.runs, fresh.unreadable).workers >= runPlaces) {
      say(
        `not resumed: run ${action.runId}: no place is free for an agent (the executor's max_agents or the project's agents.max); tried again in the next cycle`,
      );
      return;
    }
    const located = await run.location();
    const workdir = located === undefined ? deps.root : await run.inProject(located.path);
    const key = `${action.runId}:${action.seq}`;
    try {
      const { name } = await deps.launcher.resume({
        runId: action.runId,
        workdir,
        sessionId: action.sessionId,
        decision: marks.decision,
      });
      if (memory.resume_attempts !== undefined) delete memory.resume_attempts[key];
      say(`resumed: run ${action.runId} as ${name}`);
    } catch (error) {
      if (error instanceof SessionError && error.code === "NAME_TAKEN") {
        say(`resumed: run ${action.runId} was resumed already (kodel agent ls)`);
        return;
      }
      // The config does not let the worker's server start (an unusable `mcp` block): nothing was
      // spawned and the run is not at fault, so this is not one of its attempts (5M9D).
      if (error instanceof KodelError && error.code === "CONFIG_INVALID") {
        say(
          `not resumed: run ${action.runId}: ${messageOf(error)}; fix the config, the resume is tried again and no attempt is counted`,
        );
        return;
      }
      const tried = memory.resume_attempts?.[key];
      const count = (tried?.count ?? 0) + 1;
      memory.resume_attempts = {
        ...memory.resume_attempts,
        [key]: { count, last_at: now(), reason: messageOf(error) },
      };
      say(
        `not resumed: run ${action.runId} (attempt ${count} of ${START_ATTEMPTS}): ${messageOf(error)}`,
      );
    }
  };

  const giveUp = async (action: Extract<ServeAction, { kind: "give_up" }>) => {
    const tasks = deps.tasks;
    if (tasks === undefined) return;
    try {
      await tasks.comment(
        action.taskKey,
        giveUpComment(action.pipeline, redactText(action.reason, rules)),
      );
    } catch (error) {
      // Without the comment the attempts would plan the give-up again every cycle: this daemon gives
      // up on the task in its memory instead, and says so once.
      const attempt = memory.attempts[action.taskKey];
      if (attempt !== undefined) memory.attempts[action.taskKey] = { ...attempt, given_up: true };
      say(
        `gave up: ${action.taskKey}: not started after 3 attempts: ${action.reason}; the comment could not be written (${messageOf(error)}), so this daemon does not start it again until it restarts`,
      );
      return;
    }
    delete memory.attempts[action.taskKey];
    say(`gave up: ${action.taskKey}: not started after 3 attempts: ${action.reason}`);
  };

  const start = async (
    action: Extract<ServeAction, { kind: "start" }>,
    config: ProjectConfig,
    limits: { max_workers: number; max_open: number },
  ) => {
    const tasks = deps.tasks;
    if (tasks === undefined) return;
    const key = action.taskKey;
    const previous = memory.attempts[key];
    const count = (previous?.count ?? 0) + 1;
    memory.attempts[key] = { count, last_at: now(), reason: previous?.reason ?? "" };
    const takeBack = () => {
      if (previous === undefined) delete memory.attempts[key];
      else memory.attempts[key] = previous;
    };
    const fail = (reason: string) => {
      memory.attempts[key] = { count, last_at: now(), reason };
      say(`not started: ${key} (attempt ${count} of 3): ${reason}`);
    };
    const environmentProblem = (reason: string) => {
      takeBack();
      sayOnChange("start-environment", `environment: ${reason}; nothing is started`);
    };
    try {
      await deps.host.withWorkerStartLock(async () => {
        // Read again under the lock: another starter (the TUI's `s`) may have been here since the plan.
        // A read that fails is the environment's problem, not the task's: it uses no attempt.
        let task: Task | undefined;
        let runs: ServeRunView[] = [];
        let unreadable: ServeUnreadableRun[] = [];
        let unreadableOpen: string[] = [];
        try {
          task = await tasks.get(key).catch((error: unknown) => {
            throw new Error(`the task cannot be read: ${messageOf(error)}`);
          });
          if (task !== undefined) {
            const read = await gatherRuns();
            runs = read.runs;
            unreadable = read.unreadable;
            unreadableOpen = read.unreadableOpen;
          }
        } catch (error) {
          environmentProblem(messageOf(error));
          return;
        }
        if (task === undefined) {
          takeBack();
          return;
        }
        // A window may have asked "Start?" of it since the plan: the answer decides (G-08).
        if (deps.asked?.().includes(key) === true) {
          takeBack();
          return;
        }
        const view = fullTaskViewOf(task);
        // Its labels or status may have changed since the plan: its source's autostart is asked again. A member of
        // the Queue is not asked: the policy only says what Autostart puts in (TASK-NBWQ).
        if (
          action.member === undefined &&
          !autostartAdmits(autostartOf(tasks.autostart?.(), view), view)
        ) {
          takeBack();
          sayOnChange(
            `start:${key}`,
            `not started: ${key}: the autostart of its task source does not take it now`,
          );
          return;
        }
        // The task may have changed since the plan: the rule that matches it now decides, and only for the
        // pipeline the plan chose.
        const rule = ruleFor(view, config.serve.start, deps.admission);
        if (rule === undefined || rule.pipeline !== action.pipeline) {
          takeBack();
          sayOnChange(
            `start:${key}`,
            `not started: ${key}: ${rule === undefined ? "no start rule matches it now" : `the rule that matches it now names pipeline ${rule.pipeline}`}`,
          );
          return;
        }
        const engine = rule.engine ?? DEFAULT_WORKER_ENGINE;
        if (engine !== (action.engine ?? DEFAULT_WORKER_ENGINE)) {
          takeBack();
          sayOnChange(
            `start:${key}`,
            `not started: ${key}: the rule that matches it now names engine ${engine}`,
          );
          return;
        }
        const admitted = admitStart({
          task: view,
          runs,
          unreadable,
          limits,
          approval: rule.match.approval,
          ...(action.member === undefined ? {} : { member: action.member }),
          ...(deps.admission === undefined ? {} : { admission: deps.admission }),
          unreadable_open: unreadableOpen,
        });
        if (!admitted.ok) {
          takeBack();
          sayOnChange(
            `start:${key}`,
            `not started: ${key}: ${admitted.links === undefined ? admitted.why : readinessWords(view, admitted.links)}`,
          );
          return;
        }
        let outcome: Awaited<ReturnType<ServeHostPort["start"]>>;
        try {
          outcome = await deps.host.start({
            pipeline: action.pipeline,
            task: taskTextOf(task),
            restart: true,
            task_key: key,
            caller,
            driver_engine: engine,
          });
        } catch (error) {
          const problem = environmentError(error);
          if (problem !== undefined) environmentProblem(problem);
          else fail(messageOf(error));
          return;
        }
        sayOnChange("start-environment", undefined);
        const runId = outcome.run.runId;
        if (outcome.status !== "started") {
          takeBack();
          sayOnChange(
            `start:${key}`,
            `not started: ${key}: run ${runId} existed already; no agent was launched`,
          );
          return;
        }
        sayOnChange(`start:${key}`, undefined);
        delete memory.attempts[key];
        memory.mine.push(runId);
        const workdir = outcome.workdir?.path ?? deps.root;
        try {
          const { name } = await deps.launcher.start({
            runId,
            workdir,
            title: task.title,
            ...(engine === DEFAULT_WORKER_ENGINE ? {} : { engine }),
            rule: config.serve.start.indexOf(rule),
          });
          say(`started: ${key}: run ${runId} (agent ${name})`);
          if (action.past !== undefined && deps.queue !== undefined) {
            const past = action.past;
            say(`started past its links (pinned): ${key}: before ${past.join(", ")}`);
            await deps.queue
              .update((record) => ({
                ...record,
                past: [...record.past, { run: runId, key, before: past }].slice(-200),
              }))
              .catch((error: unknown) => say(`the queue cannot be written: ${messageOf(error)}`));
          }
          const declined = (view.dependencies ?? []).filter((d) => d.state === "declined");
          if (declined.length > 0) {
            say(
              `started past a declined dependency: ${key}: ${declined.map((d) => d.key).join(", ")} was declined, not done`,
            );
          }
        } catch (error) {
          say(
            `not launched: ${key}: run ${runId} was made but no agent was started: ${messageOf(error)}`,
          );
          let recorded: boolean | undefined;
          try {
            recorded = (await deps.launcher.statuses([runId])).has(runId);
          } catch {
            // Cannot tell: a worker may have started. The run waits in `unlaunched` without a note; the next
            // plan, which runs only once the records read, drops it if a record came and notes it if not.
          }
          if (recorded !== true) {
            // Its agent is started again once the cause is gone (TASK-NBWQ): the run keeps its task, and no new start
            // is made meanwhile, so a cause that lasts does not make one run after another.
            relaunch.push({
              runId,
              workdir,
              title: task.title,
              ...(engine === DEFAULT_WORKER_ENGINE ? {} : { engine }),
              rule: config.serve.start.indexOf(rule),
              attempts: 1,
            });
            holdLaunches(error);
            // Noted as not started; it does not count toward the pause after dead workers.
            const at = now();
            memory.unlaunched.push({ runId, at });
            if (recorded === false) {
              await note({
                kind: "note",
                runId,
                worker: `kw-${runId}`,
                reason: "not_started",
                at,
              });
            }
          }
        }
      });
    } catch (error) {
      const problem = environmentError(error);
      if (problem !== undefined) environmentProblem(problem);
      else fail(messageOf(error));
    }
  };

  const stamps = async (): Promise<string | undefined> => {
    const config = await configStamp(deps.storeRoot).catch(() => undefined);
    if (config === undefined) baseConfig ??= UNPARSED;
    else {
      baseConfig ??= config;
      if (config !== baseConfig) {
        return "the config outside the serve block changed; the project is built again";
      }
    }
    // A build that cannot be read now is no change: the first stamp read is the base.
    if (deps.buildStamp !== undefined) {
      const build = await deps.buildStamp().catch(() => undefined);
      if (build !== undefined) {
        baseBuild ??= build;
        if (build !== baseBuild) {
          return "the kodel build on disk changed; kodel daemon exits to be started again";
        }
      }
    }
    return undefined;
  };

  /** Writes the record; the reason to stop when it is no longer this daemon's. */
  const writeRecord = async (
    update: Parameters<ServeRecordHandle["writeCycle"]>[0],
  ): Promise<string | undefined> => {
    if (deps.record === undefined) return undefined;
    const written = await deps.record.writeCycle(update);
    if (!written.ok && written.error instanceof ServeRecordRefused) {
      say(written.error.message);
      return written.error.message;
    }
    sayOnChange(
      "record",
      written.ok
        ? undefined
        : `the serve record of this project was not written: ${messageOf(written.error)}`,
    );
    return undefined;
  };
  const refusedBy = (reason: string | undefined): ServeCycleResult | undefined =>
    reason === undefined ? undefined : { kind: "refused", reason };

  const cycle = async (
    signal?: AbortSignal,
    options: { hold?: () => string | undefined } = {},
  ): Promise<ServeCycleResult> => {
    cycleNo += 1;
    const at = now();
    if (lastCycleAt !== undefined && at - lastCycleAt > GAP_MS) quietFrom = at;
    lastCycleAt = at;
    const changed = await stamps();
    if (changed !== undefined) {
      say(changed);
      return { kind: "restart", reason: changed };
    }
    const loaded = await loadRules();
    if (!loaded.ok) {
      const reason = loaded.reason;
      sayOnChange("idle", `idle: ${reason}`);
      return (
        refusedBy(await writeRecord({ state: "idle", reason, cycle_at: now() })) ?? {
          kind: "idle",
          reason,
        }
      );
    }
    if (said.has("idle")) {
      said.delete("idle");
      say("active: the config loads again");
    }
    const config = loaded.config;
    const hold = options.hold?.() ?? launchHoldNow(at);
    sayOnChange("hold", hold === undefined ? undefined : `no task is started: ${hold}`);
    sayOnChange("no_rule", config.serve.no_rule);
    if (config.moved !== undefined) sayOncePerProcess(deps.storeRoot, movedWords(config.moved));
    else unsayInProcess(deps.storeRoot);
    let input: Awaited<ReturnType<typeof gather>>;
    let placed: Awaited<ReturnType<typeof placedPlan>>;
    try {
      input = {
        ...(await gather(config, at, false)),
        ...(hold === undefined ? {} : { hold }),
      };
      if (deps.queue !== undefined) input = { ...input, queue: await queueStep(input, at) };
      placed = await placedPlan(input);
    } catch (error) {
      const reason = `${messageOf(error)}; nothing is done in this cycle`;
      sayOnChange("records", reason);
      // Idle, not active: the TUI then offers the resumes the daemon cannot make now.
      return (
        refusedBy(await writeRecord({ state: "idle", reason, cycle_at: now() })) ?? {
          kind: "stopped",
          reason,
        }
      );
    }
    sayOnChange("records", undefined);
    sayOutdated(input.runs);
    const { plan, rules: placedRules, grant } = placed;
    memory = plan.memory;
    runPlaces = placedRules.max_workers;
    const waiting = plan.waiting.resumes.length + plan.waiting.starts.length;
    sayOnChange(
      "slots",
      grant.short === "max_agents" && waiting > 0
        ? "the executor is full (max_agents over every project): what waits here starts when an agent there reaches a wait or ends"
        : grant.short === "turn" && waiting > 0
          ? "another project's turn: the executor's free places go to the projects by turns"
          : undefined,
    );
    const limitsNow = {
      max_workers: placedRules.max_workers,
      max_open: placedRules.max_open,
    };
    // Before the plan's starts: every agent that did not start, then every agent that met an engine's limit that is
    // over, in order and while places allow; a start of the plan then finds their places taken.
    if (
      signal?.aborted !== true &&
      plan.blocked === undefined &&
      (options.hold?.() ?? launchHoldNow(now())) === undefined
    ) {
      try {
        if (await relaunchAll(limitsNow)) await restartAfterLimits(input, limitsNow);
      } catch (error) {
        say(`failed: starting an agent again: ${messageOf(error)}`);
      }
    }
    for (const action of plan.actions) {
      if (signal?.aborted === true) break;
      try {
        switch (action.kind) {
          case "note":
            await note(action);
            break;
          case "finish":
            await finish(action);
            break;
          case "resume":
            await resume(action);
            break;
          case "give_up":
            await giveUp(action);
            break;
          case "start": {
            const held = options.hold?.() ?? launchHoldNow(now());
            if (held !== undefined) {
              sayOnChange("hold", `no task is started: ${held}`);
              break;
            }
            await start(action, config, limitsNow);
            break;
          }
          case "log":
            logLine(action);
            break;
        }
      } catch (error) {
        const what =
          action.kind === "start" || action.kind === "give_up"
            ? action.taskKey
            : "runId" in action
              ? `run ${action.runId}`
              : "";
        say(`failed: ${action.kind} ${what}: ${messageOf(error)}`);
      }
    }
    const refused = await writeRecord({
      state: "active",
      cycle_at: now(),
      counts: {
        workers: plan.counts.workers,
        alive: plan.counts.alive,
        max_workers: plan.counts.max_workers,
        waiting: plan.counts.waiting.length,
        max_open: plan.counts.max_open,
      },
    });
    const blocked = refusalNow()?.reason;
    const noRule = noRuleOf(config.serve);
    return (
      refusedBy(refused) ?? {
        kind: "active",
        ...(blocked === undefined ? {} : { blocked }),
        ...(noRule === undefined ? {} : { no_rule: noRule }),
        queue: queueView(plan, config.serve),
      }
    );
  };

  type Again = "done" | "dropped" | "full" | "failed";
  const ended = (worker: ServeWorkerView): boolean =>
    worker.state === "lost" || worker.state === "exited" || worker.state === "killed";
  /** Whether one more agent of a run may start now: a place among the agents at work and one among the open runs. */
  const placeFor = (
    read: { runs: ServeRunView[]; unreadable: ServeUnreadableRun[] },
    limits: { max_workers: number; max_open: number },
  ): boolean => {
    const places = servePlaces(read.runs, read.unreadable);
    return places.workers < limits.max_workers && openRuns(places) < limits.max_open;
  };

  /**
   * Starts again every agent that did not start, in order, while its run is open with no agent and places allow. Each
   * under the start lock, with the records read again inside it, as every other starter does. False when the rest
   * must wait (no place, or a start that failed).
   */
  const relaunchAll = async (limits: { max_workers: number; max_open: number }) => {
    for (const next of [...relaunch]) {
      const outcome = await deps.host.withWorkerStartLock(() => relaunchLocked(next, limits));
      if (outcome === "full" || outcome === "failed") return false;
    }
    return true;
  };

  const relaunchLocked = async (
    next: (typeof relaunch)[number],
    limits: { max_workers: number; max_open: number },
  ): Promise<Again> => {
    const drop = () => {
      const i = relaunch.indexOf(next);
      if (i >= 0) relaunch.splice(i, 1);
    };
    const fresh = await gatherRuns();
    const view = fresh.runs.find((r) => r.runId === next.runId);
    const worker = view?.worker;
    // Its run is over or gone, a person stopped its agent, or an agent came since (a Restart in the window).
    if (
      view === undefined ||
      view.status !== "running" ||
      (worker !== undefined && (worker.stopped === true || !ended(worker)))
    ) {
      drop();
      return "dropped";
    }
    if (!placeFor(fresh, limits)) return "full";
    try {
      const { attempts: _attempts, ...input } = next;
      const { name } = await deps.launcher.start(input);
      drop();
      launchHold = undefined;
      sayOnChange(`relaunch:${next.runId}`, undefined);
      say(`started: run ${next.runId} (agent ${name}), whose agent did not start before`);
      return "done";
    } catch (error) {
      next.attempts += 1;
      if (next.attempts >= RELAUNCH_ATTEMPTS) {
        // It holds the project no longer: one agent that died, toward the pause, said once.
        drop();
        launchHold = undefined;
        preflight = undefined;
        memory.dead_in_a_row += 1;
        sayOnChange(`relaunch:${next.runId}`, undefined);
        say(
          `gave up: run ${next.runId}: its agent did not start in ${RELAUNCH_ATTEMPTS} attempts (${messageOf(error)}); it counts as an agent that died, and the run stays open with no agent`,
        );
        return "failed";
      }
      holdLaunches(error);
      sayOnChange(
        `relaunch:${next.runId}`,
        `not launched again: run ${next.runId} (attempt ${next.attempts} of ${RELAUNCH_ATTEMPTS}): ${messageOf(error)}`,
      );
      return "failed";
    }
  };

  /** A run of this node's whose agent ended outside a wait on a limit that stands, and was not started again for it. */
  const waitsForRestart = (view: ServeRunView): boolean => {
    if (!memory.mine.includes(view.runId) || view.status !== "running") return false;
    if (!endedOnLimit(view, memory.limit_restarts)) return false;
    const done = memory.limit_restarts?.[view.runId];
    // One restart per limit: the record that met it is older than the restart.
    return (
      done === undefined ||
      (done.count < LIMIT_RESTARTS_PER_RUN &&
        (done.count === 0 || (view.worker?.started ?? 0) >= done.at))
    );
  };

  /**
   * Starts again the agents of this node's runs that ended on their engine's limit, now that no limit holds the
   * starts: each run goes on where it stands, in a new conversation (TASK-NBWQ). In order, while places allow, each
   * under the start lock with the records read again inside it. A run is started again `LIMIT_RESTARTS_PER_RUN`
   * times at most; a restart that fails is tried again, `RELAUNCH_ATTEMPTS` times at most.
   */
  const restartAfterLimits = async (
    input: {
      runs: readonly ServeRunView[];
      tasks?: { list: readonly { key: string; title: string }[] };
    },
    limits: { max_workers: number; max_open: number },
  ): Promise<void> => {
    if (deps.launcher.restart === undefined) return;
    for (const view of input.runs) {
      if (!waitsForRestart(view)) continue;
      const title =
        input.tasks?.list.find((t) => t.key === view.taskKey)?.title ?? view.taskKey ?? view.runId;
      const outcome = await deps.host.withWorkerStartLock(() =>
        restartLocked(view.runId, title, limits),
      );
      if (outcome === "full" || outcome === "failed") return;
    }
  };

  const restartLocked = async (
    runId: string,
    title: string,
    limits: { max_workers: number; max_open: number },
  ): Promise<Again> => {
    const fresh = await gatherRuns();
    const view = fresh.runs.find((r) => r.runId === runId);
    // Read again under the lock: an agent a person started since, or a run that moved on, is left alone.
    if (deps.launcher.restart === undefined || view === undefined || !waitsForRestart(view)) {
      return "dropped";
    }
    if (!placeFor(fresh, limits)) return "full";
    const run = await deps.host.open(runId);
    if (run === undefined) return "dropped";
    const located = await run.location();
    const workdir = located === undefined ? deps.root : await run.inProject(located.path);
    const done = memory.limit_restarts?.[runId] ?? { count: 0, at: 0 };
    // Before the start: the record it makes is then the one that came after this restart.
    const at = now();
    try {
      const { name } = await deps.launcher.restart({ runId, workdir, title });
      memory.limit_restarts = {
        ...memory.limit_restarts,
        [runId]: { count: done.count + 1, at },
      };
      sayOnChange(`limit-restart:${runId}`, undefined);
      say(
        `started again: run ${runId} as ${name}: its agent had ended on its engine's limit, which is over`,
      );
      return "done";
    } catch (error) {
      const failed = (done.failed ?? 0) + 1;
      if (failed >= RELAUNCH_ATTEMPTS) {
        // No more tries for this run: its end counts as an agent that died.
        memory.limit_restarts = {
          ...memory.limit_restarts,
          [runId]: { count: LIMIT_RESTARTS_PER_RUN, at: done.at },
        };
        memory.dead_in_a_row += 1;
        preflight = undefined;
        sayOnChange(`limit-restart:${runId}`, undefined);
        say(
          `gave up: run ${runId}: its agent was not started again after its engine's limit in ${RELAUNCH_ATTEMPTS} attempts (${messageOf(error)}); it counts as an agent that died`,
        );
        return "failed";
      }
      memory.limit_restarts = { ...memory.limit_restarts, [runId]: { ...done, failed } };
      holdLaunches(error);
      sayOnChange(
        `limit-restart:${runId}`,
        `not started again: run ${runId} (attempt ${failed} of ${RELAUNCH_ATTEMPTS}): ${messageOf(error)}`,
      );
      return "failed";
    }
  };

  /** The queue as the board reads it: what would start, and why nothing does now. */
  const queueView = (plan: ServePlan, serve: ServeConfig): ServeQueueView => {
    const tasks = plan.queues.starts.map((s) => s.key);
    const waiting = plan.waiting.starts.length > 0;
    const full =
      plan.blocked === undefined && waiting
        ? {
            workers: plan.counts.workers,
            max_workers: plan.counts.max_workers,
            waiting: plan.counts.waiting.length,
            max_open: plan.counts.max_open,
          }
        : undefined;
    const why = plan.blocked ?? noRuleOf(serve);
    const queue = lastQueue === undefined ? undefined : queueBoard(lastQueue, plan);
    // The command that fixes a start the environment refuses, only in the one shape the launcher may give it.
    const refusal = refusalNow();
    const command =
      refusal?.command !== undefined && FIX_COMMAND.test(refusal.command)
        ? { command: refusal.command }
        : {};
    const stop: ServeQueueView["stop"] =
      plan.limit !== undefined
        ? {
            kind: "limit",
            until: plan.limit.until,
            agent: plan.limit.agent,
            line: clean(plan.limit.line),
          }
        : launchHold !== undefined && launchHold.until > now()
          ? { kind: "launch", until: launchHold.until, line: launchHold.reason, ...command }
          : memory.dead_in_a_row >= DEAD_IN_A_ROW && plan.blocked !== undefined
            ? { kind: "dead", line: plan.blocked }
            : refusal !== undefined
              ? {
                  kind: "blocked",
                  line: clean(refusal.reason),
                  ...command,
                  ...(refusal.code === undefined ? {} : { code: refusal.code }),
                  ...(refusal.engine === undefined ? {} : { engine: refusal.engine }),
                }
              : undefined;
    return {
      tasks: queue?.members.map((m) => m.key) ?? tasks,
      counts: {
        workers: plan.counts.workers,
        max_workers: plan.counts.max_workers,
        waiting: plan.counts.waiting.length,
        max_open: plan.counts.max_open,
      },
      ...(queue === undefined ? {} : queue),
      ...(why === undefined ? {} : { why }),
      ...(full === undefined ? {} : { full }),
      ...(stop === undefined ? {} : { stop }),
    };
  };

  /** The Queue as the board shows it: its members with what holds each back, and the marks of the Backlog. */
  const queueBoard = (
    q: NonNullable<typeof lastQueue>,
    plan: ServePlan,
  ): Required<Pick<ServeQueueView, "members" | "why_not" | "holds" | "places" | "autostart">> => {
    const held = new Map(plan.blocked_tasks.map((b) => [b.key, b.reason] as const));
    const waitsForPlace = new Set(plan.waiting.starts);
    const members = queueMembers(q.record, q.tasks, q.runs).map((m) => {
      const why =
        held.get(m.entry.key) ?? (waitsForPlace.has(m.entry.key) ? "waits for a place" : undefined);
      return {
        key: m.entry.key,
        by: m.entry.by,
        pinned: m.pinned,
        ...(why === undefined ? {} : { why }),
      };
    });
    const queued = new Set(members.map((m) => m.key));
    const rulesNone = q.context.start.length === 0 ? NO_RULE_CARD : undefined;
    const whyNotOf: Record<string, string> = {};
    const holdsOf: Record<string, string> = {};
    for (const task of q.tasks) {
      if (queued.has(task.key) || openRunOf(q.runs, task.key) !== undefined) continue;
      const why = whyNot(task, q.record, q.context);
      // With no rule at all the card names the block to write, not only that none takes it (F2 of the GitHub e2e).
      if (why?.why === "held") holdsOf[task.key] = why.kind;
      if (why !== undefined) {
        whyNotOf[task.key] =
          why.why === "no_rule" && rulesNone !== undefined ? rulesNone : whyNotWords(why);
      }
    }
    const source = deps.tasks?.defaultSource?.();
    const newOff =
      source !== undefined && (autostartOf(q.context.autostart, { source }) ?? "all") !== "all";
    return {
      members,
      why_not: whyNotOf,
      holds: holdsOf,
      places: Object.fromEntries(q.places),
      autostart: {
        enabled: q.settings.enabled,
        size: q.settings.size,
        min: q.settings.min,
        hold_new: q.record.hold_new,
        ...(newOff ? { new_off: true as const } : {}),
      },
    };
  };

  return {
    async plan() {
      const loaded = await loadRules();
      if (!loaded.ok) return { config: "error", reason: loaded.reason };
      const input = await gather(loaded.config, now(), true);
      // `memory` is a copy in the plan; nothing of it is kept.
      const placed = await placedPlan(input);
      return {
        config: "ok",
        rules: placed.rules,
        plan: placed.plan,
        limits: placed.limits,
        grant: placed.grant,
        sessions: placed.sessions,
        ...(loaded.config.moved === undefined ? {} : { moved: loaded.config.moved }),
      };
    },
    cycle,
    async run(signal) {
      const sleep = deps.sleep ?? sleepFor;
      for (;;) {
        if (signal.aborted) return { exit: 0 };
        const result = await cycle(signal);
        if (result.kind === "restart") return { exit: SERVE_EXIT_RESTART, reason: result.reason };
        if (result.kind === "refused") return { exit: SERVE_EXIT_REFUSED, reason: result.reason };
        if (signal.aborted) return { exit: 0 };
        await sleep(deps.cycleMs ?? SERVE_CYCLE_MS, signal);
      }
    },
    memory: () => structuredClone(memory),
  };
}
