/**
 * What a node's API answers: the shapes the web UI, the desktop app and the terminal UI read. This file is the
 * contract: the CLI's server and screens import these types from here, so a change of a shape is a change of the
 * contract. It knows nothing of the CLI and only names types of the engine (`@kodel-ai/pipeline-core`).
 */
import type {
  DependencyRef,
  Effort,
  ExecutorSource,
  ModelChoice,
  SdkCapabilities,
  SessionState,
  TaskState,
  WorkspaceSetup,
  WorkspaceSetupStage,
} from "@kodel-ai/pipeline-core";
import type {
  ArtifactKind,
  AutomationRef,
  AutomationRun,
  AutomationSpec,
  StartCost,
  StartOutcome,
} from "@kodel-ai/pipeline-core/automations";
import type { CatalogCan, CatalogPlugin } from "@kodel-ai/pipeline-core/registry";
import type { DecisionMark, WaitMark } from "@kodel-ai/pipeline-core/serve";
import type { CheckItem } from "@kodel-ai/run-feed";

/**
 * Where a run or a session works (RWSP): `GET /v1/projects/{id}/workspaces/{ws}`, `{ws}` being `run:<id>`,
 * `session:<wid>` or `main`. The engine's own shape: a backend that serves working copies answers with it.
 */
export type {
  ChangeCode,
  ChangesData,
  CommitDetail,
  CommitView,
  LogPage,
  TreeData,
  TreeEntry,
  WorkspaceCapabilities,
  WorkspaceChange,
  WorkspaceMachine,
  WorkspacePlace,
  WorkspaceRepo,
} from "@kodel-ai/pipeline-core";

// The workspaces of a project (TASK-WS): the folders the node made for runs and sessions, from its records.

/**
 * A person's shell in a workspace (TASK-7GGE, `docs/workspaces.md`, "Terminal"): a terminal session of the node in the
 * workspace's folder and sandbox. Reached as a WebSocket (`…/terminals/{id}/io`).
 */
export interface WorkspaceTerminalView {
  /** The session's id: the address of its socket. */
  id: string;
  /** `kt-<id>`, as `kodel agent ls` shows it. */
  name: string;
  state: "starting" | "running" | "exited" | "killed" | "lost";
  /** When it got the state it has (milliseconds). */
  since?: number;
  exit_code?: number;
}

/** What the WebSocket of a shell says as text: its end. The terminal's bytes come as binary messages. */
export interface WorkspaceTerminalEnd {
  t: "end";
  reason: string;
  exit_code?: number;
}

/** One workspace, as the project's settings list it. */
export interface WorkspaceItemView {
  /** The record's id: `ws:<id>` names it in the workspace routes. */
  id: string;
  status: "preparing" | "ready" | "failed" | "deleting";
  /** The folder, as the node names it. */
  path: string;
  /** Who it was made for: `run:<id>` or `session:<wid>`. */
  owner: string;
  task?: string;
  template?: string;
  /** The branch kodel made for it, short (`kodel/r_…`). */
  branch?: string;
  created_at: string;
  last_activity_at: string;
  /** The runs that have not ended and the sessions that are not over working there: `run:<id>`, `session:<wid>`. */
  in_use_by: string[];
  /** Why it failed (a `post_setup`), redacted. */
  error_message?: string;
  /** How its preparation went, stage by stage (TASK-8K3T), and the sandbox mode it was prepared in. */
  setup?: WorkspaceSetupStage[];
  setup_mode?: SandboxModeName;
}

// The runs: the list and the card of a run.

/** `unreadable`: nothing can be decided about it, so it does not wait for anyone. */
export type Status = "waiting" | "running" | "failed" | "done" | "canceled" | "unreadable";

/**
 * What a run needs from a person, in the order the engine itself puts them (the first blocks the rest). `answer`: a
 * step asks the person a question (TASK-F8Y4).
 */
export type Need = "hand_edit" | "pipeline_edit" | "paused" | "approve" | "answer";

/** `working`: the engine runs a command or a check. `agent`: the agent's turn. `quiet`: nothing heard for long. */
export type Activity = "working" | "agent" | "quiet";

export type StepState = "done" | "running" | "waiting" | "pending" | "failed";

export interface StepLine {
  name: string;
  state: StepState;
  note?: string;
}

/** The agent session the run was last worked in, as the journal records it (`load.ts`). */
export interface AgentSession {
  id: string;
  /** Where the engine got the id from: only `observed-env` is exact. */
  source: ExecutorSource;
  /** What the session is called in the agent's own log, when the journal has it. */
  name?: string;
  /** The copy of the agent's log found the session to call this run's tools. */
  proven: boolean;
}

/**
 * One decision that waits in a run: a gate or a paused step. A fork can hold several; the screen lets
 * the person pick one, and `a` / `r` / `c` act on the picked one by its node and attempt.
 */
export interface DecisionRef {
  kind: "gate" | "pause" | "question";
  node: string;
  /** The attempt of a gate or a question (the one the person looked at); a pause has none. */
  attempt?: number;
  prompt: string;
  /** The command that decides it, as the engine words it. */
  command: string;
  /** Of a question: its id (`OpenQuestion.id`), which the answer names. */
  question?: string;
  /** Of a pause: a check failed, and the person may override it. */
  overridable?: true;
}

/** One option of a question to the person. */
export interface QuestionOptionView {
  id: string;
  label: string;
  /** What follows from choosing it. */
  leadsTo?: string;
  /** Only a person may choose it (`accept` of the engine's question): a manager's answer cannot. */
  personOnly?: true;
}

/** One question of an ask, as the journal keeps its text. */
export interface QuestionItemView {
  /** `Q-1` … `Q-10`. */
  id: string;
  question: string;
  context?: string;
  options: QuestionOptionView[];
  /** The option the asker would choose; taken when the person leaves the question unanswered. */
  recommendation: string;
}

/**
 * A question a step of a run asks the person (TASK-F8Y4): the agent's (`pipeline_ask`), or the engine's when a check
 * judged in rounds failed its last round. Answered with `answers/check`, then `answers`.
 */
export interface OpenQuestion {
  /** The question's id, as the run's state keeps it: the answer names it. */
  id: string;
  node: string;
  attempt: number;
  from: "agent" | "engine";
  /** The check whose rounds ran out, for the engine's question. */
  check?: string;
  /** What the asker says to the person; the engine's question has none. */
  message?: string;
  questions: QuestionItemView[];
}

/**
 * The person's answer to a question: per question an option or their own words (`other`; the recommendation where
 * both are left out), and a reply.
 */
export interface QuestionAnswerInput {
  /** The step that asks; needed only when more than one does. */
  node?: string;
  /** The id of the question answered (`OpenQuestion.id`). */
  question: string;
  reply?: string;
  answers: { question: string; option?: string; other?: string }[];
}

/** What the node says of an answer before it is written: what it will send, or why not. */
export type AnswerCheck =
  | {
      ok: true;
      node: string;
      /** What each question gets: an option (the recommendation for one left out, `by: "default"`) or `other`. */
      answers: { question: string; option?: string; other?: string; by: "person" | "default" }[];
    }
  | { ok: false; message: string };

/** What an approval does with the comments recorded at a gate: on to the next step, or dropped. */
export type CommentsChoice = "carry" | "drop";

/**
 * What the checks said before anything is written: the questions to ask, or why not. `code`
 * `GATE_COMMENTS_UNDECIDED`: an approval of a gate with comments (`comments` of them) that did not
 * say what becomes of them; ask the person and check again with the choice. `GATE_OUTDATED` (with
 * `needsReason`): an approval past results that are outdated since the files changed (`outdated` names
 * them, TASK-S8RK); ask the person for a reason and check again with it.
 */
export type CheckResult =
  | {
      ok: true;
      questions: string[];
      /**
       * Of a gate: only what the person could not have seen in the window's own confirmation (files changed since
       * the run stopped here, a check that could not tell, a run made in another checkout). Empty: the window's
       * confirmation was the only one, and the decision is written without another question.
       */
      warnings?: string[];
    }
  | {
      ok: false;
      message: string;
      needsReason?: true;
      code?: "GATE_COMMENTS_UNDECIDED" | "GATE_OUTDATED";
      comments?: number;
      /** For `GATE_OUTDATED`: the outdated results, as a person names them. */
      outdated?: string[];
    };

/** What came of a write: the notice for the person. */
export interface DecisionOutcome {
  ok: boolean;
  message: string;
  /**
   * How many of the gate's comments went to the run's agent with a decision that was written: the node's own count,
   * which a note to a manager carries. The API leaves it out of its answer.
   */
  sent?: number;
}

export interface Session {
  id: string;
  title: string;
  /** The session the run was last worked in; absent when the journal names none. */
  agentSession?: AgentSession;
  pipeline: string;
  status: Status;
  need?: Need;
  activity?: Activity;
  /** The step the run is at, or why it ended. */
  step: string;
  /**
   * The start of what the time column counts: when the wait began (waiting), when the run started
   * (running) or when it ended (finished). Milliseconds, like every time the engine keeps.
   */
  since: number;
  /** How long nothing was heard from a run that is `quiet`. */
  quietMs?: number;
  workdir?: string;
  /** The key of the task the engine tied this run to; absent when the run is not tied to one. */
  taskKey?: string;
  /**
   * The title of that task as the run was given it (the first line of its task text): the words a run tied to a task
   * is shown with, where `title` is a slug of its branch. Absent when the run is not tied to a task.
   */
  taskTitle?: string;
  /** The root of the checkout that made the run, when it is another one: `kodel serve` here leaves it alone. */
  foreignRoot?: string;
  /** The card's lines about what is asked of the person. */
  headline?: string;
  prompt?: string;
  /** What waits behind this need, once it is decided (a pipeline edit that holds an approval). */
  after?: string;
  /** The command that decides it, as the engine words it. */
  command?: string;
  /**
   * Every gate and pause of a waiting run that a key here can decide, the one the engine names first
   * in front. Empty when what waits is not one of them (a change of the pipeline, a hand edit). Not
   * set at all on sample data: the older keys then stand.
   */
  decisions?: DecisionRef[];
  /** The questions a waiting run asks the person, with their texts: one per step that asks (TASK-F8Y4). */
  questions?: OpenQuestion[];
  /** What waits for a person in a run shown as running, which a key here cannot decide. */
  besides?: { kind: "gate" | "pause" | "question"; node: string; command: string }[];
  /** Why a failed run failed. */
  reason?: string;
  /**
   * The last wait a person had to decide, the decision after it and whether an agent moved since,
   * as the journal has them (`worker-resume.ts`): what the card of a run with a background agent reads.
   */
  lastWait?: WaitMark;
  decision?: DecisionMark;
  moved?: boolean;
  /** The latest background worker of the run that `kodel serve` saw gone (`worker_note`). */
  workerGone?: WorkerGone;
  /** Set on a `running` run whose latest background agent ended outside a wait: it waits for the person. */
  agentExited?: AgentExited;
  /**
   * Set on a `running` run whose agent is alive but ended its turn at the step open for it, and that nobody woke
   * (`worker: sdk`, idle at least `AGENT_STOPPED_MS`): it waits for the person to write to it.
   */
  agentStopped?: AgentStopped;
  /**
   * The run was asked to stop after its current step (`kodel run stop`): `marked` while a step still
   * runs to its end, `stopped` once it stands and waits for `kodel resume`.
   */
  stopAfterStep?: "marked" | "stopped";
  /** A change of the run's pipeline waits for the person, whatever else the run waits for (`pipeline-change`). */
  pipelineChange?: boolean;
  /**
   * A person intervenes in an agent step of the run (TASK-S8RK, `kodel run intervene`): the agent works on what they
   * asked instead of the step's instruction, until they end it ("Resume step").
   */
  intervention?: InterventionView;
  steps: StepLine[];
  log: string[];
}

/** An intervention that is open on an agent step. `since` is in milliseconds since the epoch. */
export interface InterventionView {
  node: string;
  attempt: number;
  reason: string;
  since: number;
}

/** `GET /v1/projects/{id}/runs/{run}/checks/{node}/{attempt}/{index}/output`: all one check printed, as kept. */
export interface CheckOutputView {
  text: string;
  /** The size of the stored tail, after redaction; `truncated` says the check printed more than the node kept. */
  bytes: number;
  truncated: boolean;
}

/**
 * `GET /v1/projects/{id}/runs/{run}/calls/{body}`: one call of an agent of the run, whole (`tool.completed.body` of its
 * session's feed): its input as JSON text (credential fields masked) and what it returned, both redacted. `truncated`:
 * a text was longer than the node keeps of one call (1 MiB).
 */
export interface CallBodyView {
  /** The engine's id of the call (`tool` of its events) and its name. */
  tool: string;
  name: string;
  input?: string;
  output?: string;
  truncated: boolean;
}

/** What the engine itself found out, as opposed to what the agent says. */
export interface CheckLine {
  node: string;
  label: string;
  passed: boolean;
  ms?: number;
}

export interface Finding {
  severity: string;
  location: string;
  description: string;
}

export type ChangeSummary =
  | {
      kind: "files";
      files: [string, number][];
      totalFiles: number;
      totalLines: number;
      /** What the list leaves out or goes on from: an earlier run's work of the task, merged or not. */
      note?: string;
    }
  | { kind: "none"; note?: string }
  | { kind: "unavailable"; reason: string }
  | { kind: "no_repo" };

/** One try at a step: what it ended with and everything that was found out about it. */
export interface Attempt {
  n: number;
  /** The label the step ended with, or nothing while it is still going. */
  outcome?: string;
  ok?: boolean;
  ms?: number;
  exit?: number;
  /** Why a command or a check failed, or why a person rejected. */
  reason?: string;
  /** What the agent said it did; it is the agent's word, not checked. */
  summary?: string;
  checks: CheckLine[];
  /** The checks of this try as the step's card shows them (`CheckItem`): the ones ahead and the ones not run too. */
  items?: CheckItem[];
  /** At a gate: what was decided, the words given with it, and who decided (`agent`, `person via web`, …). */
  decision?: { decision: string; reason?: string; by?: string };
  review?: { completeness: string; findings: Finding[] };
  /** The journal records of this try, formatted. */
  log: string[];
  /** When the try began, and when it ended (nothing while it goes on), in milliseconds. */
  from?: number;
  to?: number;
}

/** One thing the agent said or did, with a tool call joined to its result. */
export interface LogEntry {
  ts: number;
  kind: "text" | "you" | "call" | "subagent";
  text: string;
  tool?: string;
  result?: { ok: boolean; ms?: number; size?: number; text?: string };
  /** For a subagent: what it said and called in its own log, when that log can be read. */
  children?: LogEntry[];
}

/** One entry of a run into a step, in the order it happened: the call list of the run. */
export interface Visit {
  slug: string;
  kind: string;
  human: boolean;
  state: StepState;
  /** The step was entered again after something failed. */
  rework: boolean;
  attempt: Attempt;
}

/**
 * One row of the comments a person made at the gate: where (`path:8-10`, `path`, `attachment:plan.md@1:7-9`) and
 * what. A comment made on selected text carries the text in its description, `"<quote>" — <comment>`, so the agent
 * reads it in the same row.
 */
export interface Comment {
  location: string;
  description: string;
}

/** The `location` of a comment on the whole gate, about no place of a file: the window shows it as such. */
export const WHOLE_GATE_LOCATION = "(gate)";

export interface Metrics {
  /** Time the run was not waiting for a person, and time it was. */
  workMs: number;
  waitMs: number;
  stepsDone: number;
  stepsTotal: number;
  /** Entries into a step beyond the first. */
  retries: number;
  checksPassed: number;
  checksTotal: number;
  /** From the agent's own logs, when they can be read. */
  tokens?: { total: number; cost?: number; approx: boolean };
}

export interface AgentWords {
  text: string;
  ts: number;
  /** Where it came from: the agent's log, or the summary a step left in the journal. */
  from: "log" | "journal";
  /** For a summary: the step that left it. */
  step?: string;
}

/** One version of an attachment the run keeps (T-45), as the card shows it. */
export interface AttachmentVersionView {
  version: number;
  /** `text`, or the kind of image. */
  type: string;
  bytes: number;
  lines?: number;
  /** The step that wrote it. */
  node: string;
  attempt: number;
  at: number;
  /** False for an image: it was stored as given, not scanned for secrets. */
  scanned: boolean;
  /** `missing` and `changed` have nothing to show: the stored file is not what the run recorded. */
  state: "ok" | "missing" | "changed";
  /** For an image whose stored file verifies: where it is, for the person to open. */
  path?: string;
}

/** An attachment of the run: every version of one name, oldest first. */
export interface AttachmentView {
  name: string;
  versions: AttachmentVersionView[];
  /** A version was written since the run stopped at the gate. */
  fresh?: boolean;
}

/** A check of a commit on the code host, as the `ci` step of a run last read it. */
export interface CodeCheckView {
  name: string;
  status: "queued" | "in_progress" | "completed";
  /** `success`, `failure`, `neutral`, `cancelled`, `skipped`, `timed_out`, `action_required` or `stale`. */
  conclusion?: string;
  /** Required by the branch's protection or rulesets (every check, when the host would not say). */
  required: boolean;
  url?: string;
}

/** The pull request and the checks of a run, as its `pr` and `ci` steps last found them (the journal; no network). */
export interface GateCode {
  pr?: {
    number: number;
    url: string;
    /** The commit the pull request was at when the `pr` step looked. */
    head_sha: string;
    draft?: boolean;
    /** False: it does not merge into its base. Null: the host had not computed it yet. */
    mergeable?: boolean | null;
  };
  ci?: {
    /** The commit the checks are of. */
    head_sha: string;
    /** The `ci` step's label: `all_passed`, `required_passed`, `no_ci`, `required_failed` or `failed`. */
    outcome: string;
    checks: CodeCheckView[];
    /** How many times the step ran the failed jobs again. */
    reruns: number;
  };
  /** The commit the latest of those steps pushed: what the pull request is at, as far as the run knows. */
  pushed?: string;
}

/** Everything the card of a run waiting at a human step shows beyond the list row. */
export interface GateDetail {
  /** A run waiting at a human step, or one that is going on: the second has no question to answer. */
  kind: "gate" | "running";
  /** The step the run waits at, or is at. */
  node: string;
  /** The try the gate is on; comments are kept against it. */
  attempt: number;
  /** `gate 2 of 2` on the way this run takes, or `step 3 of 7` for a run that is going on. */
  position: string;
  prompt: string;
  instructions?: string;
  report?: AgentWords;
  visits: Visit[];
  /** The latest attempt of each step, as the engine judged it. */
  checks: CheckLine[];
  changes: ChangeSummary;
  /** Files that changed after the checks passed: the agent kept working. */
  changedAfterChecks: string[];
  /** What the run keeps besides the project files, by name; absent on a host that keeps none. */
  attachments?: AttachmentView[];
  comments: Comment[];
  metrics: Metrics;
  /** What the agent said and the tools it called, when its log can be read. */
  agentLog?: LogEntry[];
  /** The journal of the run, oldest first. */
  journal: string[];
  /**
   * The commit the run's worktree is at, for a gate: what an approval sends back (`head`), so a `merge` merges only
   * the commit the person saw. Absent without a repository or a commit.
   */
  head?: string;
  /** The pull request and checks of the run, when it has `pr` or `ci` steps that ran. */
  code?: GateCode;
  /**
   * For a gate: whether the results of the run's steps still stand on the files as they are now (TASK-S8RK). `unknown`:
   * the files could not be taken (git failed or took too long), or a step's checks left no tree. Absent without a
   * repository, or from a host that cannot tell.
   */
  freshness?: Freshness;
  /** For a gate: the results that no longer stand on the files as they are now, oldest first. */
  outdated?: OutdatedResult[];
  /**
   * For a gate that approves a commit (a `merge` stands on it, or the run opened a pull request): the files hold
   * changes that are not in that commit, an edit at the gate left uncommitted, say (TASK-S8RK, step 2).
   */
  uncommitted?: true;
  /** For a gate: an edit at it changed the files while another branch of the fork was at work (`edited_while_running`). */
  branchesWrote?: true;
  /** For a gate: the latest re-run there (TASK-S8RK, step 3), while it runs and after; absent when none ran. */
  rerun?: GateRerunView;
  /**
   * The checks a person overrode in this run (TASK-S8RK, step 4), oldest first: what a final approval goes past. Absent
   * when none was.
   */
  overrides?: GateOverride[];
  /** For a gate whose approval is the person's last word in the run: what it leads to. */
  ends?: GateEnds;
}

/** What a run's last decision leads to (G-04): the steps after it, and where the run's work is left. */
export interface GateEnds {
  /** The steps that follow the approval, in order; empty when it ends the run. */
  next: { slug: string; kind: string }[];
  /** The run's own branch; absent for a run that works in the project's folder. */
  branch?: string;
  /** How many files are not in the commit the run is at; absent when it cannot be told. */
  uncommitted?: number;
  /** The open pull request a plugin's step made; the engine's own is in `code`. */
  pull_request?: { number: number; url: string };
}

/** A check a person overrode (`check_overridden`), as a gate lists it. */
export interface GateOverride {
  node: string;
  attempt?: number;
  check_id: string;
  /** The check's kind (`command`, `agent`, ...). */
  kind?: string;
  reason: string;
  at: "pause" | "gate";
  /** When (milliseconds). */
  ts: number;
}

/** A re-run at a gate: what it runs, in order, and how each item came out. The gate is not decided while it runs. */
export interface GateRerunView {
  running: boolean;
  items: GateRerunItem[];
}

export interface GateRerunItem {
  node: string;
  /** The check's place among the step's checks; absent for the work of a command step. */
  index?: number;
  kind?: string;
  check_id?: string;
  status: "queued" | "running" | "passed" | "failed";
  durationMs?: number;
  /** Why it failed. */
  reason?: string;
  /** Another branch of the fork wrote while it ran. */
  othersWrote?: true;
}

/** What a re-run at a gate would run, before the person confirms it (`POST …/rerun/check`). */
export type RerunCheckView =
  | { ok: true; gate: string; items: { node: string; check_id?: string; index?: number }[] }
  | { ok: false; code: string; message: string };

/** What came of the confirmed re-run: it started (and runs on the node), or it was refused. */
export type RerunView = { ok: true; gate: string } | { ok: false; code: string; message: string };

export type Freshness = "fresh" | "outdated" | "unknown";

/** A result of a step that is outdated: a check of the step, or the work of a command step (no `index`). */
export interface OutdatedResult {
  node: string;
  attempt: number;
  index?: number;
  /** The check's kind (`command`, `diff`, ...). */
  kind?: string;
  /** The check's id in the pipeline, when it has one. */
  check_id?: string;
  /** What it stood on and changed since: the files, or a version of an attachment. */
  bound: "tree" | "attachment";
  /** It may run again at the gate (`Re-run`): a check of the files, or a command step. */
  rerunnable?: true;
  /** How long it took when it last ran, so the quick ones can be offered first. */
  durationMs?: number;
  /** It ran again at the gate and failed there: listed whatever the files, and an approval past it takes a reason. */
  failed?: true;
}

/** A worker of a run that `kodel serve` saw gone, as its `worker_note` says (TASK-G8KM, T-44). */
export interface WorkerGone {
  worker: string;
  id?: string;
  reason: string;
  /** When it was seen gone (milliseconds). */
  at: number;
  exit_code?: number;
}

/**
 * The latest background agent of a running run ended outside a wait (not at a gate or a pause), read from its
 * session record as `kodel status` and `kodel agent ls` read it: nothing drives the run until a person restarts the
 * agent or cancels the run.
 */
export interface AgentExited {
  /** The record's name (`kw-<run>`, or `kw-<run>-d<seq>`). */
  agent: string;
  /** The words of `kodel agent ls` for its state: `exited (1)`, `killed (SIGKILL)`, `lost (holder gone)`. */
  label: string;
  code?: number;
  /** The last error line of the agent's log, redacted and cut short; absent when the log has none. */
  line?: string;
  /** When it ended (milliseconds), when the record says. */
  at?: number;
}

/** The agent of a running run ended its turn without handing in its step: nobody wakes it. */
export interface AgentStopped {
  /** The record's name (`kw-<run>`, or `kw-<run>-d<seq>`). */
  agent: string;
  /** When its turn ended (milliseconds). */
  at: number;
}

// The tasks.

export interface TaskRow {
  key: string;
  title: string;
  state: TaskState;
  status: string;
  priority?: string;
  parent?: string;
  runCount: number;
  /** An agent made or changed the task and no person approved it since (`kodel task approve`). */
  waitsForApproval?: boolean;
  /** The dependencies that hold the task back from `kodel serve`; absent when none does. */
  blockedBy?: string[];
  /** When the task last changed in its source, else when it was made (milliseconds); absent when the source says neither. */
  changedAt?: number;
}

/** The links of a task as the card shows them and the start warning reads them. */
export interface TaskLinkData {
  dependsOn?: string[];
  dependencies?: DependencyRef[];
  blocks?: string[];
  conflictsWith?: string[];
}

export interface TaskComment {
  text: string;
  at: string;
  by?: string;
}

/** Everything the card of a task shows. */
export interface TaskCardData extends TaskLinkData {
  /** The start of an automation whose session created it, as this node's records say. */
  automation?: TaskAutomation;
  key: string;
  title: string;
  state: TaskState;
  status: string;
  priority?: string;
  parent?: string;
  waitsForApproval?: boolean;
  blockedBy?: string[];
  runs: string[];
  body?: string;
  comments: TaskComment[];
  subtasks: { key: string; title: string }[];
  /** When the task last changed in its source, as it says it: sent back with an approval of what was shown. */
  updatedAt?: string;
  /** The key this task was published to in another source; it is closed here and goes on there. */
  movedTo?: string;
  /**
   * The task sources a person may publish this task to (`kodel task publish`): its source keeps `moved_to`, the task
   * is open and not published yet, and the target's `create` is not `off`. Absent when there is none.
   */
  publishTo?: string[];
}

/** What publishing a task to another source answers. */
export interface PublishedTask {
  /** The key of the new task in the target source. */
  key: string;
  /** The runs attached to it. */
  runs: string[];
  /** What was not carried over (a parent, links, fields, a value the target does not have). */
  left: string[];
  /** Steps that failed after the new task was made (a run not attached, the old task not closed). */
  problems: string[];
}

export type TasksLoad =
  | {
      status: "ready";
      /** Every state, in the adapter's order. */
      rows: TaskRow[];
      /** The adapter has more than the page that was read. */
      more: boolean;
      /** Task files the adapter could not read, and rows it sent that were dropped. */
      problems: number;
      /** The unstarted tasks, in the adapter's order: the Backlog filters and cuts them when it draws. */
      todo: TaskRow[];
      /** There are more unstarted tasks than were read. */
      todoCut: boolean;
      /** The node answered from what it kept and is reading the trackers again: ask once more shortly. */
      refreshing?: boolean;
    }
  | { status: "error"; message: string };

export type CardSlot =
  | { status: "loading" }
  | {
      status: "ready";
      card: TaskCardData;
      /** The node answered from what it kept and is reading the tracker again: ask once more shortly. */
      refreshing?: boolean;
    }
  | { status: "failed"; message: string };

/** What the form of a new task sends: the fields `TaskService.create` takes from a person here. */
export interface NewTaskInput {
  title: string;
  body?: string;
  priority?: string;
  parent?: string;
}

// The agent of a run of `worker: sdk`.

/** The agent of a run as the page sees it: its latest session, driven over the engine's own protocol. */
export interface AgentView {
  /** The session record (`kw-<run>` or `kw-<run>-d<seq>`): the first half of the stream's cursor. */
  id: string;
  name: string;
  mode: "sdk";
  engine?: string;
  /** `running` while its holder lives; any other state shows the feed it kept. */
  state: SessionState | "unknown";
  capabilities: SdkCapabilities;
  /**
   * The build of kodel (`<version>+<commit>`) a live agent runs, when it is not the node's, older or newer (F35): it keeps running the
   * program it was started with until it is stopped and started again. Absent for one on the node's build, one that
   * no longer runs, and one whose record names no build.
   */
  outdated?: string;
  /**
   * The chat takes files with a message (the engine reads them and this node keeps them): said by the node from the
   * session's record, so a sleeping session has it too. Absent: it does not.
   */
  attachments?: boolean;
}

/** A file a person attached to a message, as the node keeps it until the message is sent. */
export interface ChatFileView {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: "image" | "file";
  created_at?: number;
}

// A session a person started by hand, with no run (the web UI's Worker mode).

/**
 * A hand-started session as the page sees it: the agent (`id` is its session record, the first half of the stream's
 * cursor) and what it is about. `wid` names it everywhere (`kx-<wid>`, the branch `kodel/<wid>` of its own worktree).
 */
export interface WorkerView extends AgentView {
  wid: string;
  /** The task it works on, by key. */
  task?: string;
  /** The first line of the first message, redacted. */
  title: string;
  /** The branch of its worktree at the start (`(detached)` for a detached head). */
  branch: string;
  /** It works in the worktree of an open run, not in one of its own. */
  shared: boolean;
  started_at: number;
  /** When the session last did anything: the time of its last output, else of its last state. */
  last_at: number;
  /**
   * The screens of plugins' sidecars beside it (`live_screen`, the browser), by plugin: the window opens each as a
   * WebSocket (`/workers/<wid>/screen/<plugin>`). Only on the view of one session.
   */
  screens?: { plugin: string; title: string }[];
  /** The start of an automation it works. */
  automation?: AutomationRef;
}

/**
 * How one engine's settings stand to the commit: `differs` (the committed block is readable and this engine's block is
 * not the same), `untracked` (git does not track the config file) or `unreadable` (git, or the committed file, could not
 * be read; `reason` says why). A value of `env` is never in it.
 */
export interface EngineDiff {
  engine: string;
  state: "differs" | "untracked" | "unreadable";
  reason?: string;
  keys: { key: string; committed?: string; working: string }[];
}

/** An engine a session can be started with: its `worker` in the working copy is `sdk`. */
/** What the node knows of an engine's program, as `kodel agent doctor` checks it. */
export interface EngineFactsView {
  /** Its program is on the node's PATH. */
  installed: boolean;
  /** Only for showing. */
  version?: string;
  /** Signed in: for the sandbox of the agents when there is one, else the engine's own sign-in. */
  signed_in: "yes" | "no" | "unknown";
  /** The command that signs it in for what `signed_in` checked: `kodel agent login <engine>` or the engine's own. */
  login?: string;
}

/** A skill an agent of a role may call (`docs/skills.md`): the `/` menu of a session lists them. */
export interface SkillView {
  /** How a pipeline and the window name it: `project.migrations`, `kodel.design`. */
  ref: string;
  /** What the agent calls: `/<agent_name>`. */
  agent_name: string;
  source: "project" | "node" | "kodel" | "plugin";
  plugin?: string;
  description: string;
  roles: ("worker" | "manager")[];
  explicit?: boolean;
  /** The first 12 characters of the version's hash. */
  version: string;
  /** What it takes after its name, where kodel's own skill says. */
  args?: string;
  /** The label of a skill of kodel's own. */
  title?: string;
}

/** A project's or the node's skill as the window's form edits it (`docs/skills.md`, "Writing a skill"). */
export interface SkillEditView {
  ref: string;
  scope: "project" | "node";
  name: string;
  /** The version the form changes; a save refuses once another one is there. */
  version: string;
  description: string;
  roles: ("worker" | "manager")[];
  explicit: boolean;
  /** The text of `SKILL.md` after its frontmatter. */
  body: string;
  /** The other files of its folder, kept as they are. */
  files: { path: string; text: string }[];
}

/** What a person saves in the form: a new skill (no `version`) or a change of the version it opened. */
export interface SkillSaveBody {
  scope: "project" | "node";
  name: string;
  description: string;
  roles: ("worker" | "manager")[];
  explicit?: boolean;
  body: string;
  version?: string;
}

/** A skill an agent proposed (`docs/skills.md`, "Proposals"), waiting for the person. */
export interface SkillProposalView {
  id: string;
  scope: "project" | "node";
  project?: string;
  name: string;
  /** A change of a skill that exists; a new skill otherwise. */
  change: boolean;
  why: string;
  files: { path: string; text: string }[];
  /** For a change: the files of the skill as it is now, to show the difference; absent when it is gone. */
  current?: { path: string; text: string }[];
  /** Who proposed it: the node's manager or the agent of a run. */
  by: "manager" | "worker";
  proposed_at: string;
}

/** The skills of a role, with the ones another source shadows and the folders that break a rule. */
export interface SkillsAnswer {
  skills: SkillView[];
  shadowed: { ref: string; by: string }[];
  /** `pending`: a version committed in the repository that waits for the person, with its files to read. */
  problems: {
    ref: string;
    problems: string[];
    pending?: string;
    files?: { path: string; text: string }[];
  }[];
}

/**
 * An engine a session or a run can be driven with in a project (`GET /v1/projects/{id}/engines`): every `worker: sdk`
 * engine of the project, ready or not. A node older than these facts sends only `name`, `default` and `needs_confirm`.
 */
export interface WorkerEngine extends Partial<EngineFactsView> {
  name: string;
  /** The first one ready (claude when it is). */
  default?: true;
  /** Its settings are not the committed ones: starting it needs the person's confirmation. */
  needs_confirm?: true;
  /** It can be started now; else `why`, in kodel's words. */
  ready?: boolean;
  why?: string;
  /**
   * The models the window may offer, as the engine itself listed them to the node (the probe the managers use): absent
   * until it said them. Each `ModelChoice` also names the efforts it takes; the per-engine table of efforts is PSCR-C1's.
   */
  models?: ModelChoice[];
  /** When it said them (ms). */
  models_at?: number;
  /** The model and the effort the project's config names for it: what a session starts with when nothing names another. */
  model?: string;
  effort?: Effort;
}

export interface StartWorkerBody {
  /** The first message, as the person wrote it. */
  text: string;
  /** The task it works on; absent: none. */
  task?: string;
  engine?: string;
  /** `same`: the worktree of the task's open run, when it has one; `own`: a worktree of its own (the default). */
  branch?: "same" | "own";
  /** The `flow` of a confirmation that was asked for with this very body. */
  flow?: number;
  /** Makes a repeat of the request return the same session. */
  request_id?: string;
  /** The draft the first message's files were uploaded to (`draftAttach`), and their ids. */
  draft?: string;
  attachments?: string[];
}

/** The session, or the confirmation the person must give first (the settings that would be used, against the commit). */
export type StartWorkerAnswer =
  | { worker: WorkerView }
  | { step: "confirm"; flow: number; diffs: EngineDiff[] };

// Manager sessions of the node (TASK-W6WY): a conversation with an agent of the manager's role, not tied to a run.

/** A task the person put into a manager's context: the manager reads it with its own tools. */
export interface ManagerRef {
  project: string;
  task: string;
}

/**
 * A manager conversation as the node lists it: the view of its agent (the id of the first session of the
 * conversation, the state of the last), and what the history shows of it.
 */
export interface ManagerView extends AgentView {
  /** The model it runs with, or will continue with; none: the engine's own default. */
  model?: string;
  /** How hard it reasons, as the model. */
  effort?: Effort;
  /** From the first message the person sent. */
  title: string;
  started_at: number;
  /** When it last said or was told something. */
  last_at: number;
  /** The start of an automation it works. */
  automation?: AutomationRef;
}

/**
 * An engine kodel can run a manager on, as this node has it (`GET /v1/managers/engines`): every one kodel knows, ready
 * or not, with what the node knows of its program and the models it lists.
 */
export interface ManagerEngine {
  name: string;
  /** The first one ready: where a conversation starts when the window names no engine. */
  default?: true;
  /** A conversation can start on it now. */
  ready: boolean;
  /** Why it cannot, in kodel's words. */
  why?: string;
  /** Its program is on the node's PATH. */
  installed: boolean;
  /** Only for showing. */
  version?: string;
  signed_in: "yes" | "no" | "unknown";
  /** It has no model of its own (opencode): a conversation on it names one. */
  needs_model?: true;
  /** The models it lists, with the efforts each takes and the one it starts with; absent until it said them. */
  models?: ModelChoice[];
  /** When it said them (ms). */
  models_at?: number;
  /** Its subscription's windows (0 to 1 used), as a session of it said them last: shared by the whole account. */
  limits?: { name: string; used: number; resets_at?: number }[];
  /** When they were said (ms). */
  limits_at?: number;
}

/** What the person set for the manager conversations of the node (`GET /v1/node/manager`). */
export interface ManagerSettingsView {
  /** What every conversation is told after kodel's rules; `""`: none. */
  instructions: string;
  /** Seconds without a turn after which a conversation frees its process, as it is now. */
  idle_stop_s: number;
  /** The node's environment sets it (`KODEL_SESSION_IDLE_STOP_S`), whatever is saved here. */
  idle_stop_from_env?: true;
  /** Whether a conversation is woken when an agent it started needs the person. */
  wake: boolean;
  /** Why the `manager:` block of the registry is not used: nothing is saved until it is fixed. */
  problem?: string;
}

/** A change of the manager's settings: a key left out stays; `idle_stop_s: null` goes back to the default. */
export interface ManagerSettingsChange {
  instructions?: string;
  idle_stop_s?: number | null;
  wake?: boolean;
}

// Questions about a run (the fork of the agent's session).

/** Lines of the diff the question is about: where they are, what they say, and the person's note on them. */
export interface AskRef {
  place: string;
  code: string;
  note: string;
}

export interface AskTurn {
  question: string;
  refs?: AskRef[];
  at: number;
  state: "running" | "done" | "failed";
  /** What the fork has said so far; its final answer once it is done. */
  answer: string;
  /** One short line per tool the fork called, in order. */
  tools: string[];
  error?: string;
  cost?: number;
}

export interface AskThread {
  turns: AskTurn[];
}

// Diffs, cancels and decisions.

/** One row of a diff as the page draws it: the parsing and the colours are done here. */
export interface WebDiffRow {
  kind: "hunk" | "ctx" | "add" | "del" | "note";
  old?: number;
  new?: number;
  segs: { text: string; type?: string }[];
  /** Where a comment on this row lands; none for a row that is not a line of the file. */
  place?: string;
}

export type WebDiff =
  | { kind: "rows"; rows: WebDiffRow[]; truncated: boolean }
  | { kind: "missing" }
  | { kind: "error"; message: string };

/** What a cancel of a run did (`kodel run cancel`, the page's cancel). */
export interface CancelAnswer {
  ok: true;
  run_id: string;
  status: "canceled";
  /** The run was already canceled: nothing was written, only the stop was tried again. */
  noop: boolean;
  task: { key: string; still_open: true } | null;
  branch?: string;
  worktree?: string;
  /** For the person to run when they no longer want the run's worktree and branch. */
  remove_commands: string[];
  /** Agents of the run that could not be stopped, with why; `kodel agent stop` ends them. */
  agents_left: string[];
  notes: string[];
}

/**
 * A run whose state was changed outside kodel, as a person is shown it before they accept it (`kodel ack`): kodel
 * keeps only a fingerprint of the state it wrote, so what is shown is the state as it reads now.
 */
export interface HandEditLook {
  /** What kodel found, in its words. */
  message: string;
  /** The run's status as the state says now. */
  status: string;
  /** The steps the state says the run stands at, `slug#attempt`. */
  at: string[];
  /** The state as it reads now, as JSON; cut when it is long. */
  state: string;
}

export interface Me {
  device: { id: string; name: string };
  project: string;
  source: "demo" | "project";
  canDecide: boolean;
  canComment: boolean;
  canAsk: boolean;
  canCommentTask: boolean;
  canCreateTask: boolean;
  /** Publish a task to another task source (`kodel task publish`): off in the demo and where nothing is written. */
  canPublishTask?: boolean;
  /** Approve a task an agent made or changed (`kodel task approve`): off in the demo and where nothing is written. */
  canApproveTask?: boolean;
  canCancel: boolean;
  canStartTask: boolean;
  canStopAgent: boolean;
  /** Start the agent of a run again where the run stands, after it ended outside a wait. */
  canRestartAgent?: boolean;
  /** Stop a run after its current step (`kodel run stop`): off in the demo and where the server writes nothing. */
  canStopRun?: boolean;
  /** Intervene in an agent step and end it (`kodel run intervene`, TASK-S8RK): off in the demo and where nothing is written. */
  canIntervene?: boolean;
  /** Override a check at a pause or a gate (`kodel run override`, TASK-S8RK): off in the demo and where nothing is written. */
  canOverride?: boolean;
  /** Skip a step at a pause (`kodel run skip`, TASK-S8RK): off in the demo and where the server writes nothing. */
  canSkip?: boolean;
  /** Mark a step to be skipped on its next entry (`kodel run skip --mark`, TASK-S8RK step 6). */
  canMarkSkip?: boolean;
  /** Tie a run made without a task to one afterwards (`kodel run link`, TS5): off where nothing is written. */
  canLinkTask?: boolean;
  /** Accept the state of a run changed outside kodel, as `kodel ack` does: off where nothing is written. */
  canAck?: boolean;
  /** Messages to and interrupts of an agent of `worker: sdk`: off in the demo and where the server writes nothing. */
  canChat: boolean;
  /** Sessions started by hand with no run: off in the demo, on Windows and where the server writes nothing. */
  canWorkers?: boolean;
  /** The project's pipelines are read and changed here (`docs/pipelines.md`). */
  canPipelines?: boolean;
}

/** What the server says about a start or a stop that was asked for; the words are the engine's. */
export interface WarningView {
  why: "full" | "blocked" | "conflict";
  reason: string;
}
export type ActionAnswer<R> =
  | {
      step: "confirm";
      flow: number;
      pipelines?: string[];
      /** The engines the person may choose the agent among, the default first; absent when there is one. */
      engines?: string[];
      warnings?: WarningView[];
      note?: string;
    }
  | { step: "done"; result: R };
export type StartResultView =
  | { status: "started"; run_id: string; agent: string; pipeline: string; forced?: string[] }
  | {
      status: "refused";
      why: string;
      reason: string;
      /** `not_ready`: what the agent lacks, when it is one of the known reasons. */
      code?: string;
      /** The engine `code` is about. */
      engine?: string;
      hint?: string;
      retry?: true;
      /** `has_run`: the task's open run; `agent_failed`: the run that was made. */
      run_id?: string;
      /** `connectors`: what the pipeline needs and cannot have; the person fixes it in Node → Connectors (F33). */
      connectors?: { name: string; status: string }[];
    };
/**
 * What an override of a check would do (TASK-S8RK, `POST R/override/check`), shown before the person confirms: the check,
 * the step whose result it waives, and where (at a pause it lets the step go on, at a gate it only waives the result).
 */
export type RunOverrideCheckView =
  | {
      ok: true;
      /** The check, by its id (`<step>/<kind>#<n>`). */
      check: string;
      node: string;
      attempt: number;
      at: "pause" | "gate";
      /** At a pause: its reason. */
      pause?: string;
      /** At a gate: the gate. */
      gate?: string;
      /** The flow the override itself names (`POST R/override`). */
      flow: number;
    }
  | {
      ok: false;
      check: string;
      code: string;
      reason: string;
      /** The checks the run's pauses let a person override now. */
      targets: string[];
    };

/** What an override did (`POST R/override`). */
export type RunOverrideView =
  | { status: "overridden"; run_id: string; check: string; at: "pause" | "gate" }
  | { status: "refused"; code: string; reason: string };

/** What a stop of a run after its step did (`kodel run stop`, the page's button). */
/**
 * What a skip of a step at a pause would do (TASK-S8RK, `POST R/skip/check`), shown before the person confirms: the
 * pause it lifts, and what later in the pipeline stands on the step (its attachments and the steps that read them).
 */
export type RunSkipCheckView =
  | {
      ok: true;
      node: string;
      /** The reason of the pause the skip lifts. */
      pause: string;
      /** The attempt it closes; absent for a step not entered yet. */
      attempt?: number;
      /** The outcome the step is routed by. */
      label: string;
      /** The step the run goes on to. */
      next: string;
      attachments: string[];
      readers: { node: string; reads: string[] }[];
      /** The flow the skip itself names (`POST R/skip`). */
      flow: number;
    }
  | {
      ok: false;
      node: string;
      code: string;
      reason: string;
      /** The steps the run's pauses let a person skip now. */
      targets: string[];
    };

/** What a skip did (`POST R/skip`). */
export type RunSkipView =
  | { status: "skipped"; run_id: string; node: string }
  /** A step marked to be skipped on its next entry, or its mark lifted (step 6); `noop` when nothing changed. */
  | { status: "marked" | "cleared"; run_id: string; node: string; noop?: true }
  | { status: "refused"; code: string; reason: string };

/**
 * What a mark to skip a step in advance would do (TASK-S8RK, `POST R/skip/check` with `mark: true`), shown before the
 * person confirms: where the run goes instead, and what later in the pipeline stands on the step.
 */
export type RunSkipMarkCheckView =
  | {
      ok: true;
      node: string;
      /** The outcome the step is routed by. */
      label: string;
      /** The step the run goes on to instead. */
      next: string;
      attachments: string[];
      readers: { node: string; reads: string[] }[];
      /** The flow the mark itself names (`POST R/skip`). */
      flow: number;
    }
  | { ok: false; node: string; code: string; reason: string };

export type RunStopView =
  | { status: "marked" | "stopped" | "already"; run_id: string; at: string[] }
  | { status: "refused"; code: string; reason: string };
/** What an intervention asked for did (`kodel run intervene`, the page's Intervene and Resume step). */
export type RunInterveneView =
  | { status: "started" | "ended" | "already"; run_id: string; node: string; attempt: number }
  | { status: "refused"; code: string; reason: string };
/** What a link of a run or a session to a task did (TS5: `kodel run link`, the page's "Link to task"). */
export type RunLinkView =
  | { status: "linked" | "already"; key: string; warning?: string }
  | { status: "refused"; code: string; reason: string };
/** What a link asks for: an existing task by its key, or a task made first from the draft the person edited. */
export type TaskLinkInput =
  | { key: string }
  | { create: { title: string; body?: string; priority?: "high" | "normal" | "low" } };
/** A task drafted from the history of a run or a session, for the person to edit before it is made. */
export interface TaskDraftView {
  title: string;
  body: string;
}
export type RestartResultView =
  | { status: "restarted"; agent: string; run_id: string }
  | {
      status: "refused";
      why: string;
      reason: string;
      code?: string;
      engine?: string;
      retry?: true;
    };
export type StopResultView =
  | { status: "stopped"; agent: string; run_id: string; note: string }
  | { status: "refused"; why: string; reason: string; retry?: true };

// ── the node (TASK-JEGN) ────────────────────────────────────────────────────────

/** A repository of a project: its short name, where it is cloned from, its default branch, and whether it holds `.kodel/`. */
export interface RepositoryView {
  name: string;
  /** Absent for a checkout with no `origin` yet. */
  clone_url?: string;
  default_branch: string;
  primary: boolean;
  /** Not cloned when a workspace is made: added to one that needs it later. */
  lazy?: boolean;
  /** Who adds it to a workspace that lacks it: the person (`ask`) or the run's agent (`agent`). */
  add?: "ask" | "agent";
}

/** A port of a workspace the node forwards to a browser (TASK-WS, `docs/workspaces.md`, "Ports"). */
/**
 * Where a link to a forwarded port opens (TASK-TH8Q): its own host on the node's machine, the desktop's tunnel, a
 * sandboxed preview under the node's address, a port of its own of the node's address, or, on the node's machine for
 * a program outside a docker sandbox, the program's own port (`direct`).
 */
export type ForwardVia = "host" | "tunnel" | "path" | "ports";

export interface ForwardItemView {
  id: string;
  workspace: string;
  port: number;
  label?: string;
  /** `public`: shared with anyone who has its link. */
  visibility: "owner" | "members" | "public";
  status: "open" | "closed" | "dead";
  created_via: "agent" | "person";
  run?: string;
  created_at: number;
  /** Why it is dead. */
  reason?: string;
  /** The node's own link to it (`<address of the node>/fwd/<id>`) at the address the node serves its window at. */
  opener?: string;
}

/** A registered project as the node shows it (`/v1/projects`). */
export interface ProjectView {
  /** The short handle of the project on this node, the one in the URLs. */
  id: string;
  /** The project's global id; absent only where the node does not know it (a demo). */
  uuid?: string;
  /** Its repositories (one today), once the node has opened it. */
  repositories?: RepositoryView[];
  state: "active" | "idle" | "off" | "error" | "missing";
  reason?: string;
  /** Whether and why the node starts the project's ready tasks on its own (`docs/daemon.md`, "Autostart"). */
  autostart?: AutostartView;
  /** Since when the node starts the project's tasks on its own; absent while it does not. */
  serving_since?: number;
  counts?: { runs?: number; waiting?: number; agents?: number };
}

/**
 * Where a project stands when `POST /v1/projects` answers: the node looks at once and waits, about 15 seconds, for it.
 * `served`: it is open, its pages answer (a secret can be set). `error`: the node cannot open it; `project.state` and
 * `project.reason` say why, and it can still be removed. `opening`: the wait ran out first; it opens a moment later.
 */
export type ProjectAddStatus = "served" | "opening" | "error";

/** Where a project stands when `DELETE /v1/projects/{id}` answers: `gone`, or `removing` when the wait ran out first. */
export type ProjectRemoveStatus = "gone" | "removing";

/**
 * The answer of `DELETE /v1/projects/{id}`. `deleted`, only with `?files=1`: the folders the node deleted from its disk,
 * the worktrees of the project's runs and sessions outside its folder first, the folder last.
 */
export interface ProjectRemoved {
  status: ProjectRemoveStatus;
  deleted?: string[];
}

/** The answer of `POST /v1/projects`. */
export interface ProjectAdded {
  project: ProjectView;
  /** What the add set up in the folder: `git init`, and `.kodel/config.yaml`. */
  init: { git: boolean; kodel: boolean };
  status: ProjectAddStatus;
}

/** Who paused a queue (a paired device's name, `local`, or `terminal`) and when (milliseconds). */
export interface AutostartPause {
  by: string;
  at: number;
}

/** Whether and why the node starts a project's ready tasks on its own. */
export interface AutostartView {
  /** The node starts them now. */
  on: boolean;
  /** The node's setting (`autostart` in its `projects.yaml`, on by default). */
  setting: boolean;
  /** The pause of the node's queue, every project's. */
  node_paused?: AutostartPause;
  /** The pause of this project's queue. */
  paused?: AutostartPause;
  /** Why nothing starts now, in kodel's words; absent when the ready tasks start. */
  why?: string;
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
  /** The tasks the node would start, in their order, as its last cycle saw them. */
  queue?: string[];
  /** The limits that hold the queue back, when they do. */
  full?: { workers: number; max_workers: number; waiting: number; max_open: number };
  /** The Queue's members in its order, with who put each in and what holds it back (TASK-NBWQ). */
  members?: {
    key: string;
    by: "person" | "manager" | "autostart" | "dispatcher";
    pinned: boolean;
    why?: string;
  }[];
  /** Why Autostart does not take a task of the Backlog, by key; a task it may take has none. */
  why_not?: Record<string, string>;
  /** The kind of the hold of each held task of the Backlog, by key (`pr_closed`, `person`, ...); absent before F25. */
  holds?: Record<string, string>;
  /** The place of each open task in the Backlog's order. */
  places?: Record<string, number>;
  /** The agents at work and the runs that wait for the person, against their limits, as the last cycle counted. */
  counts?: { workers: number; max_workers: number; waiting: number; max_open: number };
  /** Whether Autostart refills the Queue, its window and "Hold new tasks". */
  autostart?: {
    enabled: boolean;
    size: number;
    min: number;
    hold_new: boolean;
    /** The source a new task goes to has its autostart off, or by labels a new task has none of. */
    new_off?: true;
  };
}

/** One engine the node can start on this machine (`GET /v1/engines`); `problem` is in kodel's own words. */
export interface EngineView {
  name: "claude" | "codex" | "opencode";
  found: boolean;
  version?: string;
  path?: string;
  problem?: string;
}

/** What adding a folder would do, and what the folder is (`POST /v1/projects/check`). */
export interface ProjectCheck {
  path: string;
  root?: string;
  git: boolean;
  kodel: boolean;
  pipelines: string[];
  /** The id the project is registered under, when its root is. */
  registered?: string;
  /** The top of the git repository the folder is in, when that is not the folder itself. */
  repo_root?: string;
  /** What `add` will do first; set when there is no `problem`. */
  init?: { git: boolean; kodel: boolean };
  problem?: string;
}

/** What a clone did (`POST /v1/projects/clone`). */
export interface CloneResult {
  /** The folder of the new checkout: add it with `POST /v1/projects`. */
  path: string;
  /** The address git cloned: an ssh address given with a token is cloned over https. Never holds a token. */
  url: string;
  /** The variable the checkout's git signs in with: keep the token as the project's secret of that name. */
  secret?: string;
}

/** A sandbox mode of a node (`docs/sandbox.md`). */
export type SandboxModeName = "none" | "disk" | "docker";

/** Whether one mode works on the node's machine now, and what to do when it does not. */
export interface SandboxBackendView {
  mode: SandboxModeName;
  ok: boolean;
  /** `seatbelt`, `bwrap`, `docker`. */
  backend?: string;
  /** Docker's server version. */
  version?: string;
  reason?: string;
  hint?: string;
}

/** The node's sandbox as the window shows it (`GET /v1/node/sandbox`, TASK-8K3T); it changes through the settings. */
export interface NodeSandboxView {
  mode: SandboxModeName;
  /** The modes the window may choose (`executor.sandbox.available`): set only on the node's machine. */
  available: SandboxModeName[];
  /** The mode `KODEL_SANDBOX` of the node's process sets over the settings, when it does. */
  overridden?: SandboxModeName;
  /** The default image: where no workspace setup names one. */
  docker_image?: string;
  /** The shared folders: read, read and write, and the ones a setup may open (volumes). */
  read_paths: string[];
  write_paths: string[];
  workspace_paths: string[];
  backends: SandboxBackendView[];
  /** Whether each engine is signed in for the sandbox. */
  engines: { engine: string; signed_in: boolean }[];
}

/**
 * A sign-in of an engine for the sandbox from the window (`/v1/node/engines/{engine}/login`, TASK-8K3T): a device code
 * to type at the engine's site while it waits, or where it ended.
 */
export interface EngineSignInView {
  engine: string;
  /** `none`: no flow and not signed in; `done`: signed in for the sandbox. */
  state: "none" | "starting" | "waiting" | "done" | "failed" | "expired" | "cancelled";
  url?: string;
  code?: string;
  /** When the code stops working (ms since the epoch). */
  expires_at?: number;
  message?: string;
}

/** A sign-in of the node to an image registry, without its password (`/v1/node/registries`). */
export interface RegistryView {
  host: string;
  username: string;
  set_by: string;
  set_at: number;
}

/** A workspace setup of a project (`/v1/projects/{id}/workspace-setups`): the file, and how it is used. */
export interface WorkspaceSetupView {
  /** The setup as its file has it (format 2). */
  setup: WorkspaceSetup;
  /** The live workspaces made with it. */
  workspaces: number;
  /** How long `before_clone` took, on average, in the last workspaces made with it. */
  before_clone_s?: number;
}

/**
 * The window's Try it of a setup (`/v1/projects/{id}/workspace-setups/try`, TASK-8K3T): a real workspace made with it,
 * its stages as they go, the end of its log, and at the end what answered inside its sandbox.
 */
export interface SetupTryView {
  id: string;
  state: "running" | "done" | "failed" | "stopped";
  started_at: number;
  message?: string;
  workspace?: { id: string; status: string; setup: WorkspaceSetupStage[] };
  check?: { git: boolean; engines: string[] };
  /** The end of its log, redacted. */
  log: string;
}

/** The output of a workspace's preparation, redacted (`GET /v1/projects/{id}/workspaces/{ws}/setup-log`). */
export interface WorkspaceSetupLogView {
  log: string;
}

/** The node's own settings (`GET` and `POST /v1/node/settings`, `docs/daemon.md`). */
export interface NodeSettingsView {
  /** Where a clone goes by default, as set (`~` is the home folder of the node's machine). */
  projects_folder: string;
  /** The same folder with `~` expanded on the node's machine. */
  projects_folder_path: string;
  /** Whether it is the default (`~/Projects`): nothing set in the registry. */
  projects_folder_default: boolean;
  github: GitHubView;
}

/** The node's sign-in to GitHub: never the token itself. */
export interface GitHubView {
  /** Whether the node knows the client id of a GitHub OAuth app; without one it cannot connect. */
  available: boolean;
  connected: boolean;
  /** The account the node is signed in as. */
  login?: string;
  connected_at?: number;
  /**
   * Why the sign-in no longer works, while it is still kept: `expired`, its token ran out and GitHub did not renew it;
   * `refused`, GitHub answered 401 to it. The person connects GitHub again.
   */
  problem?: "expired" | "refused";
  /** When the token runs out, when nothing will renew it. */
  expires_at?: number;
  /** A sign-in under way, or how the last one ended. */
  flow?: GitHubFlowView;
}

/** A GitHub device sign-in: the code the person types at `verification_uri`. */
export interface GitHubFlowView {
  state: "waiting" | "expired" | "denied" | "failed";
  user_code: string;
  verification_uri: string;
  expires_at: number;
  /** Why it failed, in kodel's words. */
  message?: string;
}

/** A repository the node's GitHub account can read (`GET /v1/node/github/repos`). */
export interface GitHubRepo {
  full_name: string;
  name: string;
  owner: string;
  private: boolean;
  description?: string;
  /** Its https address: what a clone takes. */
  clone_url: string;
  updated_at?: string;
}

/** Where the files of the task tracker are kept: under the node's state base, or in the project's `.kodel`. */
export type TaskStore = "home" | "project";

/** Where a project's pipelines are kept: under the node's state base (no commit), or in `.kodel/pipelines`. */
export type PipelineStore = "home" | "project";

/**
 * The person's settings of a project, kept by the node under its state base, never in the repository
 * (`GET` and `POST /v1/projects/{id}/settings`, `docs/tasks.md`).
 */
export interface ProjectSettings {
  tasks: {
    store: TaskStore;
    /** The sources of the project's tasks, in order; the `local` one is always among them. */
    sources: TaskSourceSettings[];
    /** The source a new task goes to when it names none. */
    default_create: string;
  };
  /**
   * Where the project's pipelines are kept (`docs/pipelines.md`): under the node's state base, or in the project's
   * `.kodel/pipelines`; `chosen` false: the person has not chosen, and the node found the place.
   */
  pipelines: { store: PipelineStore; chosen: boolean };
  /** The limits of the project's agents at the host (`docs/serve.md`, "The limits"). */
  agents: {
    /** The cap of the project's agents at work at once; absent: one agent of a run, sessions by hand not counted. */
    max?: number;
    /** Open runs whose agent waits for the person; no new task starts while this many wait. */
    max_open: number;
    /** Steps of one fork held at once by the subagents of one session. */
    max_parallel: number;
  };
  /**
   * Whether the node keeps the project's checkout up to date with `origin`, and how often it looks
   * (`docs/workspaces.md`, "Keeping the checkout up to date").
   */
  sync?: { enabled: boolean; interval_s: number };
  /**
   * Which pipeline takes which task when the node starts tasks on its own (`serve.start` of the project's config,
   * `docs/serve.md`): the rules in order, the first that matches decides. `start` absent: the config writes no rule
   * (a project with one pipeline starts its tasks with it); `[]`: it starts nothing on its own. `problem`: the config
   * cannot be read.
   */
  serve?: {
    start?: ServeStartRule[];
    problem?: string;
    /** What a save names as the rules it read (`base`): rules changed since are not written over. */
    hash?: string;
    /** The rules are in the project's checkout, in this file (`~` for the home folder): the window does not write them. */
    in_checkout?: string;
  };
}

/** One rule of `serve.start`, as the person wrote it (`docs/serve.md`, "The `serve` block"). */
export interface ServeStartRule {
  pipeline: string;
  /** Kept as it is: a save from the window sends back what it read. */
  engine?: string;
  match?: {
    /** Names of sources of `tasks.sources`. */
    source?: string[];
    status?: string[];
    priority?: string[];
    parent?: string;
    /** `required` (the default): a task an agent made or changed waits for `kodel task approve`. */
    approval?: "required" | "any";
  };
}

/** One source of a project's tasks (`tasks.sources`, `docs/tasks.md`). */
export interface TaskSourceSettings {
  /** The adapter that keeps its tasks: `local`, or `plugin:<id>`. */
  kind: string;
  /** The name it is known by (`default_create`, a serve rule's `match.source`). */
  name: string;
  /** The part of its keys before the dash; the `local` source's default (`TASK`) when absent. */
  prefix?: string;
  /** The block of its adapter. */
  options: Record<string, unknown>;
  /** Who may create tasks in it: nobody through kodel, only the person, or the agent too. */
  create: TaskSourcePolicy;
  /** Who may move the status of its tasks (the agent's value lets the engine's `tasks.on_run` move it too). */
  transition: TaskSourcePolicy;
  /** For a plugin's source: where its code is, a folder or `git:<url>#<commit>`. */
  from?: string;
}

/** What a person reads before trusting a plugin (TASK-PC62); the window sends `hashes` back with its trust. */
export interface PluginSummaryView {
  plugin: string;
  version: string;
  from: string;
  surfaces: string[];
  /** The manifest's title and its one line about what it is for; absent from an older node. */
  title?: string;
  description?: string;
  /** The names of its tools and its kinds of steps; absent from an older node. */
  tools?: string[];
  steps?: { name: string; title?: string; description?: string }[];
  capabilities?: string[];
  /** The hosts of the remotes its code host serves (`github.com`). */
  code_hosts?: string[];
  talks_to: string[];
  receives: string[];
  options: Record<string, unknown>;
  source: Record<string, unknown>;
  hashes: { tree: string; manifest: string; config: string };
  files: number;
  bytes: number;
}

/** One plugin source of a project as the window shows it (`GET /v1/projects/{id}/plugins`). */
export interface PluginView {
  id: string;
  source: string;
  from: string;
  state: "trusted" | "changed" | "untrusted" | "broken";
  changed?: ("code" | "manifest" | "config")[];
  problem?: { code: string; message: string };
  summary?: PluginSummaryView;
  record?: { trusted_at: string; via: { kind: string; device?: string }; version: string };
  /** The schema of its options from the manifest (a subset of JSON Schema), for the form. */
  options_schema?: PluginOptionsSchema;
  /** The options the settings hold now. */
  options?: Record<string, unknown>;
  /** What the source does now (kept by the node, outside the trust); absent from an older node. */
  policies?: SourcePoliciesView;
  /** Whether its tracker keeps labels, which an `autostart` condition by labels needs; absent when unread. */
  labels?: boolean;
  /** Its tracker filters and orders: the card has Filters and Order (TASK-NXKZ). */
  query?: boolean;
  /** The version of the plugin api its manifest declares; absent from an older node. */
  api?: number;
  /**
   * What it may do, one line per permission, as the person granted it (part 4 of the plugin api: trust). Absent when
   * the plugin cannot be read: the window then reads the lines from `summary`.
   */
  permissions?: PluginPermissionView[];
  /** A newer version the person may update to (part 4 of the plugin api); absent when there is none. */
  update?: PluginUpdateView;
}

/** A part of a plugin a project turns on by itself (TASK-Y5R7). */
export type PluginPartName = "tasks" | "tools" | "steps" | "code";

/** A part of a plugin in a project: on, or off with the reason. Absent: the plugin was never there. */
export interface InstalledPartView {
  on: boolean;
  reason?: string;
  /** The tools this project gets (masks). */
  allow?: string[];
}

/** A plugin installed on the node in one project of the node (`GET /v1/node/plugins/installed/{plugin}`). */
export interface InstalledProjectView {
  /** The project's folder under the node's state (`projects/<id>`, `checkouts/<key>`). */
  project: string;
  /** Its id in the node's registry; absent for a project outside it, which only the terminal turns on. */
  id?: string;
  name?: string;
  parts: Partial<Record<PluginPartName, InstalledPartView>>;
  options?: Record<string, unknown>;
  /** The hash of the network settings in force here: sent back to turn a part on as it was shown. */
  config: string;
  /** Its settings here pin hosts other than the node's: shown before a part is turned on. */
  own_network: boolean;
}

/** What the install of a plugin's sidecar does on the node, as the person reads it before Download. */
export type SidecarPlanView =
  | {
      kind: "install";
      plugin: string;
      label: string;
      command: string[];
      hosts: string[];
      platform: string;
      files: number;
      code: string;
    }
  | { kind: "pull"; plugin: string; image: string };

export interface SidecarSetupView {
  plan: SidecarPlanView;
  installed: boolean;
  problem?: string;
}

/** A Download the window started: its state and last lines. */
export interface SidecarJobView {
  state: "running" | "done" | "failed" | "cancelled";
  started_at: string;
  ended_at?: string;
  by: string;
  lines: string[];
  message?: string;
}

/** A plugin installed on the node, its one record (`GET /v1/node/plugins/installed`, TASK-Y5R7). */
export interface InstalledPluginView {
  plugin: string;
  title?: string;
  version?: string;
  from: string;
  ref?: string;
  state: "trusted" | "untrusted" | "changed" | "bundled" | "broken";
  changed?: ("code" | "manifest" | "config")[];
  problem?: string;
  /** The parts its manifest has. */
  parts: PluginPartName[];
  summary?: PluginSummaryView;
  /** What a trust pins now: sent back with it. */
  shown?: { tree: string; manifest: string; config: string };
  permissions?: PluginPermissionView[];
  off: string[];
  options: Record<string, unknown>;
  options_schema?: PluginOptionsSchema;
  connector?: { name: string; title?: string; allow?: string[] };
  trusted_at?: string;
  projects: InstalledProjectView[];
  /**
   * A newer version the node found: what an update pins (`shown`, sent back with it), what the person reads before,
   * and its permissions; one it adds starts off (`off`).
   */
  offer?: {
    version: string;
    from: string;
    ref: string;
    shown?: { tree: string; manifest: string; config: string };
    summary?: PluginSummaryView;
    permissions?: PluginPermissionView[];
    off?: string[];
    problem?: string;
  };
  /** It was made from what an older kodel kept. */
  migrated?: boolean;
  /**
   * Where it comes from, as Installed groups it: `kodel` (built in, or ours in the catalog), `community` (the
   * catalog's, by others), `outside` (a git URL, a folder, a plugin developed on the node). Absent from an older node.
   */
  group?: "kodel" | "community" | "outside";
  /** What the catalog says of a plugin of the catalog: its icon (a file of the catalog), text and versions. */
  catalog?: {
    title: string;
    description: string;
    icon: string;
    official: boolean;
    versions: { version: string; published_at: string }[];
  };
}

/** One permission of a plugin as the person reads it (docs/plans/plugin_api_design.md, section 13). */
export interface PluginPermissionView {
  /** Stable while the manifest names the same permission: what a person's change sends back. */
  key: string;
  kind: "network" | "read" | "write" | "exec" | "push" | "secret" | "sign_in" | "tools" | "step";
  /** The line itself, in the person's words: "Talks to api.example.com". */
  text: string;
  /** `high`: drawn red (commands, push, `**` in the network, the node's GitHub sign-in, ...). */
  risk: "normal" | "high";
  /** The person turned it off: the plugin behaves as if it had not asked for it. */
  off?: boolean;
  /** What needs it, for a permission an update adds ("the tool scan"). */
  need?: string;
}

/**
 * A newer version of a plugin (part 4 of the plugin api): what changed and which permissions it adds. Updating is the
 * person's trust in it; each added permission is granted only when the person ticks it (decision 16).
 */
export interface PluginUpdateView {
  version: string;
  commit?: string;
  /** What changed besides the permissions, one line each: tools, steps, sign-ins. */
  changes: string[];
  /** The permissions it asks for that the version in use does not. */
  grown: PluginPermissionView[];
  /** Its CHANGELOG for this version, as plain text. */
  changelog?: string;
  /** The same tag now names another commit: a warning, not an update. */
  retagged?: boolean;
}

/** The person's update of a plugin to a version, with the added permissions they allow (part 4). */
export interface PluginUpdateInput {
  version: string;
  /** The commit the person was shown: the node refuses the update when the version names another one now. */
  commit?: string;
  allow: string[];
}

/** One secret field of a plugin (`"secret": true` in its options): whether it is set, never its value. */
export interface PluginSecretFieldView {
  field: string;
  title?: string;
  description?: string;
  scope: "node" | "project";
  required: boolean;
  set: boolean;
  /** `local`, `terminal` or `device <id>`. */
  set_by?: string;
  /** Milliseconds since the epoch. */
  set_at?: number;
}

/** A sign-in under way (OAuth `device`): the code the person enters at the service's page. */
export interface PluginSignInFlowView {
  state: "waiting" | "done" | "expired" | "denied" | "failed";
  /** The plugin that asks and the host the person signs in at: the button shows both. */
  plugin: string;
  host: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  /** Milliseconds since the epoch. */
  expires_at: number;
  message?: string;
}

/** One sign-in a plugin declares (`auth` of its manifest) and whether the person signed in. */
export interface PluginSignInView {
  name: string;
  provider: string;
  title?: string;
  required: boolean;
  /** Why this kodel cannot use it (a provider it does not know). */
  disabled?: string;
  signed_in: boolean;
  account?: string;
  /** Milliseconds since the epoch. */
  expires_at?: number;
  scopes?: string[];
  /** The flows this kodel runs; empty: signing in this way comes in a later version. */
  flows: string[];
  hosts: string[];
  client_id?: string;
  client_overridden: boolean;
  client_secret_set: boolean;
  client_stale?: boolean;
  flow?: PluginSignInFlowView;
}

/** What keeps a plugin from starting: a secret not set or a sign-in not made. */
export interface PluginAuthWaitView {
  kind: "secret" | "sign_in";
  name: string;
  title: string;
  reason?: string;
}

/** The secrets and sign-ins of a plugin (`GET /v1/projects/{id}/plugins/{plugin}/auth`). */
export interface PluginAuthView {
  plugin: string;
  secrets: PluginSecretFieldView[];
  sign_ins: PluginSignInView[];
  waits: PluginAuthWaitView[];
}

/**
 * Which tasks of a source the node starts on its own: none, every one, or those with the labels (any or all of
 * them) and, when given, the status.
 */
export type SourceAutostart =
  | "off"
  | "all"
  | { labels: string[]; match: "any" | "all"; status?: string };

/** The policies of a task source as they are now: kept by the node, or still read from the settings. */
export interface SourcePoliciesView {
  create: TaskSourcePolicy;
  transition: TaskSourcePolicy;
  autostart: SourceAutostart;
  /** `settings`: read from the project's settings, as before the node kept them; `node`: a person set them there. */
  from: "node" | "settings";
}

/** One task source of a project with its policies (`GET /v1/projects/{id}/plugins`, `sources`). */
export interface SourcePolicyView {
  name: string;
  kind: string;
  policies: SourcePoliciesView;
  /** Which of its open tasks it brings and in what order (TASK-NXKZ); absent: all of them. */
  select?: SourceSelectionView;
}

/** A condition of a source's selection: a field of the tracker, how it compares, and the values' ids. */
export interface SelectConditionView {
  field: string;
  op: "is" | "any_of" | "none_of";
  /** The tracker's ids; `@me` is the signed-in user, `@none` "no value". */
  values: string[];
  /** The names the field and the values had when it was saved, to show it while the tracker cannot be asked. */
  name?: string;
  labels?: Record<string, string>;
}

export interface SelectSortKeyView {
  field: string;
  dir: "asc" | "desc";
  name?: string;
}

/** The selection of a task source (`select` of its settings). */
export interface SourceSelectionView {
  where?: SelectConditionView[];
  order?: SelectSortKeyView[];
}

/** A field a selection may filter or sort by, as the tracker describes it (`POST …/source-query/fields`). */
export interface SourceQueryFieldView {
  id: string;
  name: string;
  group?: string;
  kind: "user" | "option" | "label" | "milestone" | "state" | "date" | "number" | "text";
  multi: boolean;
  /** Empty: the field only sorts. */
  ops: ("is" | "any_of" | "none_of")[];
  values?: { id: string; name: string; description?: string }[];
  /** Its values are found with `…/source-query/values`. */
  search_values?: boolean;
  none_value?: boolean;
  sort?: { dir: "asc" | "desc"; label: string }[];
  native: { filter: boolean; sort: boolean };
}

export interface SourceQueryFieldsView {
  groups: { id: string; name: string }[];
  fields: SourceQueryFieldView[];
  me?: { id: string; name: string };
  total_hint?: number;
}

/** How many open tasks meet the conditions, of how many; `exact: false` is "at least". */
export interface SourceCountView {
  matched: number;
  total: number;
  exact: boolean;
}

/** Which source a question of the form is about: one of the project's, or the bundled one it is adding. */
export type SourceQueryTargetInput =
  | { source: string }
  | { draft: { kind: string; from: string; options?: Record<string, unknown> } };

/** A person's change of a task source's policies (`POST /v1/projects/{id}/sources/{source}/policies`). */
export interface SourcePoliciesInput {
  create?: TaskSourcePolicy;
  transition?: TaskSourcePolicy;
  autostart?: SourceAutostart;
}

/** What `kodel plugin doctor` says of one plugin source (`GET /v1/projects/{id}/plugins/doctor`). */
export interface PluginDoctorEntryView {
  id: string;
  source: string;
  state: PluginView["state"];
  ok: boolean;
  /** Its tracker answered `verify` with nothing wrong; absent when it was not asked. */
  verified?: boolean;
  problems: {
    kind: "broken" | "untrusted" | "secrets" | "sign_in" | "verify" | "select";
    message: string;
    /** The person's command that fixes it, where there is one. */
    command?: string;
  }[];
}

export interface PluginDoctorView {
  ok: boolean;
  plugins: PluginDoctorEntryView[];
}

/** The options of a plugin as its manifest declares them: an object of strings, numbers, booleans, enums and lists. */
export interface PluginOptionsSchema {
  type: "object";
  description?: string;
  properties: Record<
    string,
    {
      type: "string" | "number" | "integer" | "boolean" | "array";
      /** the field's label. */
      title?: string;
      description?: string;
      /** the value is kept in the node's store of secrets and never sent back. */
      secret?: boolean;
      /** one value for the node, or one per project. */
      scope?: "node" | "project";
      enum?: (string | number)[];
      default?: unknown;
      format?: string;
      items?: { type: string; enum?: (string | number)[] };
    }
  >;
  required?: string[];
}

export interface PluginsView {
  plugins: PluginView[];
  /** Every task source with its policies, the local one included; absent from an older node. */
  sources?: SourcePolicyView[];
}

/** Add a tracker plugin as a task source: a git repository at a ref, or a folder on the node. */
export interface AddPluginInput {
  git?: { url: string; ref?: string; path?: string };
  folder?: string;
  /** The part of its keys before the dash; without it the node picks one (GH for GitHub). */
  prefix?: string;
  name?: string;
  options?: Record<string, unknown>;
  create?: TaskSourcePolicy;
  transition?: TaskSourcePolicy;
  /** The selection it starts with (TASK-NXKZ). */
  select?: SourceSelectionView;
}

/** A connector's transport as the catalog keeps it: secrets by name (`${secret:NAME}`), never a value (TASK-YX58). */
export type ConnectorTransportView =
  | { kind: "http"; url: string; headers?: Record<string, string> }
  | { kind: "stdio"; command: string[]; env?: Record<string, string>; cwd?: string }
  | { kind: "plugin"; from: string; options?: Record<string, unknown> };

/** An entry of the node's catalog of connectors, as written and as sent to put one. */
export interface ConnectorEntryView {
  title?: string;
  transport: ConnectorTransportView;
  timeout_s?: number;
  log?: "full" | "args_off";
  tools?: { allow: string[] };
}

/**
 * A plugin kodel ships, put in the catalog by its name (`POST /v1/node/connectors`), as `kodel connector add <id>
 * --plugin builtin:<name>`: its tools and steps, for the projects it is granted to (F38).
 */
export interface BuiltinConnectorBody {
  id: string;
  /** `builtin:<name>`. */
  plugin: string;
  title?: string;
}

/** What a token of an MCP client may do: everything (and what a new kodel adds), or these groups. */
export type McpTokenRights = "all" | string[];

/** A token of an MCP client, as the node lists it: never its secret. */
export interface McpTokenView {
  id: string;
  name: string;
  rights: McpTokenRights;
  projects: "all" | string[];
  createdAt: number;
  lastUsedAt?: number;
}

/** A group of what a token may do, with the tools it turns on as the node has them. */
export interface McpRightView {
  id: string;
  label: string;
  description: string;
  /** Every token has it. */
  always?: true;
  /** Rarely given: under "More". */
  more?: true;
  warning?: string;
  tools: string[];
}

/** The node's MCP access (`GET /v1/node/mcp-access`). */
export interface McpAccessView {
  enabled: boolean;
  /** The address a client connects to. */
  url?: string;
  rights: McpRightView[];
  tokens: McpTokenView[];
}

/** A connector of the node's catalog (`GET /v1/node/connectors`). */
export interface NodeConnectorView {
  id: string;
  entry: ConnectorEntryView;
  /** The secrets it reads, and whether the node holds each (a project may set its own). */
  secrets: { name: string; node: boolean }[];
  approval?: {
    at: string;
    /** `terminal`, `local`, or `device <id>`. */
    by: string;
    /** Whether it is of the entry as it stands. */
    fits: boolean;
    tools: number;
    served: string[];
  };
  /** The hash of how it is reached, sent back with an approval. */
  config: string;
  /** The grant to the node's manager sessions: masks, or `all`; absent when it has none. */
  manager?: string[] | "all";
  /** The tools of a plugin's one record (TASK-Y5R7): trusted and turned on in its panel, never approved here. */
  plugin?: string;
}

/** One tool of a connector as its server lists it. */
export interface ConnectorToolView {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
  read_only?: boolean;
  /** Why an engine could not be given it (a name too long); it is never served. */
  problem?: string;
}

/** What a probe found: the tools now, against the last approval (`POST /v1/node/connectors/{id}/probe`). */
export interface ConnectorProbeView {
  config: string;
  tools: ConnectorToolView[];
  tools_hash: string;
  diff?: { added: string[]; removed: string[]; changed: string[]; same: string[] };
  /** A plugin's: where it talks, and what else it may do. */
  plugin?: { talks_to: string[]; permissions?: PluginPermissionView[] };
}

/**
 * How the node's copy of the plugin catalog stands (TASK-Y5R7): `fresh`, `stale` (the last download failed; the copy is
 * from `copy_at`), `none` (no copy) or `needs_upgrade` (the catalog is in a format this kodel does not read).
 */
export type CatalogStateView = "fresh" | "stale" | "none" | "needs_upgrade";

/** A plugin of the catalog as its card shows it (`GET /v1/node/catalog`): the latest version's facts. */
export interface CatalogCardView {
  id: string;
  title: string;
  description: string;
  author?: string;
  /** Ours (By Kodel); the others are Community. */
  official: boolean;
  repository: string;
  homepage?: string;
  license: string;
  categories: string[];
  keywords: string[];
  /** The icon's name in the catalog (`a/<sha256>.png`): `GET /v1/node/catalog-assets/{sha256}` gives its bytes. */
  icon: string;
  latest: string;
  /** The oldest kodel the latest version works on. */
  requires_kodel?: string;
  can: CatalogCan;
  published_at: string;
  /** What the node has of it, when it has a record of this id. */
  installed?: CatalogInstalledView;
}

/**
 * What the node has of a plugin of the catalog: its one record. `catalog` when the record is this catalog entry's
 * (marked `catalog:kodel`, the same repository and folder); otherwise it came from elsewhere and Install replaces it.
 */
export interface CatalogInstalledView {
  from: string;
  catalog: boolean;
  version?: string;
  /** A newer version of the catalog the node found for it: Update, in Installed (TASK-Y5R7, task 5). */
  update?: string;
}

/** What Install sends (`POST /v1/node/catalog/{plugin}/install`): what the person saw and ticked. */
export interface CatalogInstallBody {
  version: string;
  /** `shownKey` of the permission lines shown. */
  shown: string;
  /** "I understand…" ticked (a Community plugin with permissions in red). */
  confirmed: boolean;
  /** The options of `scope: node`. */
  options: Record<string, unknown>;
  /** The projects ticked, each with its options of `scope: project`. */
  projects: { project: string; options?: Record<string, unknown> }[];
  /** Replace ticked: a plugin of the same id from another source gives way. */
  replace: boolean;
}

/** The node's copy of the catalog (`GET /v1/node/catalog`): the whole list; the window filters it. */
export interface CatalogListView {
  state: CatalogStateView;
  copy_at?: string;
  /** Why the last download failed. */
  error?: string;
  /** The version of the node's kodel, to compare with `requires_kodel`. */
  kodel: string;
  plugins: CatalogCardView[];
}

/** One plugin of the catalog with every version (`GET /v1/node/catalog/{plugin}`). */
export interface CatalogPluginView {
  state: CatalogStateView;
  copy_at?: string;
  kodel: string;
  plugin: CatalogPlugin;
  installed?: CatalogInstalledView;
}

/** A plugin developed on the node (`GET /v1/node/plugins/dev`): its last accepted version and what changed since. */
export interface DevPluginView {
  id: string;
  /** The last version the person accepted; absent before the first. */
  last?: number;
  /** Files changed since the last version (every file before the first); null when the folder cannot be accepted. */
  changed: number | null;
  /** Why the folder cannot be accepted as it is. */
  problem?: string;
}

/** What accepting the folder now would make (`GET /v1/node/plugins/dev/{plugin}`). */
export interface DevPluginCheckView {
  id: string;
  next: number;
  last?: number;
  /** What the person was shown: sent back with the acceptance, which is refused if the folder changed since. */
  tree: string;
  changes: { status: "A" | "M" | "D"; path: string }[];
  summary: {
    plugin: string;
    version: string;
    surfaces: string[];
    capabilities?: string[];
    code_hosts?: string[];
    talks_to: string[];
    receives: string[];
    files: number;
    bytes: number;
  };
  tools: string[];
  diff: string;
}

/** A version of a plugin the person accepted: what a project or a connector names as `plugin:<id>@v<N>`. */
export interface DevPluginVersionView {
  version: number;
  ref: string;
  commit: string;
  accepted_at: string;
  by: string;
  note?: string;
  manifest_version: string;
}

/** Feedback an agent drafted (`feedback_propose`, `docs/feedback.md`): it waits for the person to send or discard it. */
export interface FeedbackDraftView {
  id: string;
  type: "bug" | "feature" | "feedback";
  message: string;
  by: { role: "manager" | "worker"; run?: string };
  created_at: string;
}

/** A request the person sent to the kodel developers from this node, by the node's own id. */
export interface FeedbackRequestView {
  id: string;
  type: "bug" | "feature" | "feedback";
  title: string;
  /** `new`, `triaged`, `in_progress`, `done`, `wontfix`, or `gone` when the developers no longer keep it. */
  status: string;
  /** Replies of the developers the person has not seen. */
  unread: number;
  sent_at: string;
}

/** What `GET /v1/node/feedback` answers. */
export interface FeedbackListView {
  drafts: FeedbackDraftView[];
  requests: FeedbackRequestView[];
  /** The details of the system every request is sent with, as words. */
  sends: string[];
  /** `false`: kodel.ai could not be asked, so the statuses are those last heard. */
  reached: boolean;
}

export interface FeedbackMessageView {
  author: "user" | "developer";
  text: string;
  created_at: string;
  files: { id: string; name: string; type: string; size: number }[];
}

/** One request with its dialog, the oldest message first. */
export interface FeedbackDialogView extends FeedbackRequestView {
  messages: FeedbackMessageView[];
}

/** A plugin an agent proposed to develop (`GET /v1/node/plugins/proposals`): it waits for the person. */
export interface PluginProposalView {
  id: string;
  kind: "tools" | "tracker" | "code-host";
  idea: string;
  why: string;
  /** The project it would serve, when the agent named one. */
  project?: string;
  by: { role: "manager" | "worker"; session?: string; run?: string };
  proposed_at: string;
}

/** A conversation with the agent that develops a plugin (`kp-<n>`): a session of the node like a manager's. */
export interface PluginSessionView extends AgentView {
  title: string;
  started_at: number;
}

/** A secret of the node, for connectors of every project: never its value. */
export interface NodeSecretView {
  name: string;
  set_by: string;
  set_at: number;
  expires_at?: number;
}

/** A connector as one project sees it (`GET /v1/projects/{id}/connectors`). */
export interface ProjectConnectorView {
  id: string;
  title?: string;
  transport: string;
  source: string;
  facts: {
    id: string;
    state: "ready" | "needs_secret" | "needs_auth" | "untrusted" | "unavailable";
    tools: string[];
    /** The project's grant: masks, or `all`; absent when it has none. */
    grant?: string[] | "all";
    /** The tools only a step that names the plugin gets, never every agent. */
    explicit?: string[];
    detail?: string;
  };
}

/**
 * A secret of a project (TASK-PSBC): never its value. `used_by` names who reads it: `agents` when the project's
 * agents and the command steps of its runs get it.
 */
export interface ProjectSecretView {
  name: string;
  set: boolean;
  /** It stands for the node's GitHub sign-in, read each time it is used, in place of a value of its own. */
  link?: "github";
  /** `local` or `device <id>`. */
  set_by?: string;
  /** Milliseconds since the epoch. */
  set_at?: number;
  /** When it stops working, where the person said so; milliseconds since the epoch. */
  expires_at?: number;
  agents: boolean;
  used_by: string[];
}

/** A new value, or a change of what is known about a secret; a new secret needs its value. */
export interface ProjectSecretInput {
  name: string;
  value?: string;
  /** In place of `value`: a link to the node's GitHub sign-in, read each time it is used; the client never sees it. */
  from?: "github";
  /** `null` takes the expiry away. */
  expires_at?: number | null;
  agents?: boolean;
}

/** Who may create or move the tasks of a source (`docs/tasks.md`, "Who may create and move"). */
export type TaskSourcePolicy = "off" | "person" | "agent";

/** A change of the settings: only the keys given change; `sources` given replaces the whole list. */
export interface ProjectSettingsPatch {
  tasks?: {
    store?: TaskStore;
    sources?: {
      kind: string;
      name?: string;
      prefix?: string;
      options?: Record<string, unknown>;
      create?: TaskSourcePolicy;
      transition?: TaskSourcePolicy;
      from?: string;
    }[];
    default_create?: string;
  };
  /** Each from 1 to 64; `max: null` takes the project's cap away. */
  agents?: { max?: number | null; max_open?: number; max_parallel?: number };
  /**
   * `bring`: the pipelines of the place left are copied into the new one, when it has none (`docs/pipelines.md`).
   */
  pipelines?: { store: PipelineStore; bring?: boolean };
  /** The branch work starts from, for each repository named (`docs/workspaces.md`). */
  repositories?: { name: string; default_branch: string }[];
  /** `interval_s` from 10 to 86400. */
  sync?: { enabled?: boolean; interval_s?: number };
  /** The rules given replace the whole list, in their order; `[]`: start nothing; `null`: no rule written. */
  serve?: { start: ServeStartRule[] | null };
}

/** The settings as the node read them, and what the screen needs to show them. */
export interface ProjectSettingsView {
  settings: ProjectSettings;
  /** The project's folder on the node's disk, with the home folder written `~`. */
  folder: string;
  /** The folder the task files are in, with the home folder written `~`. */
  tasks_folder: string;
  /** The folder the pipelines are read from, and the pipeline files of each of the two places. */
  pipelines: { folder: string; in_project: string[]; on_machine: string[] };
  /** The kinds of source this node knows. */
  adapters: string[];
}

/** One thing that waits for a person, with the project it is in (`/v1/inbox`). */
export interface InboxView {
  project: string;
  kind: string;
  run_id?: string;
  task?: string;
  key?: string;
  title?: string;
  node_slug?: string;
  /** The attempt of a gate that waits. */
  attempt?: number;
  command?: string;
  /** Why an agent is not moving (`worker_not_moving`): `agent_stopped` (its turn ended at its step) waits for the person. */
  why?: string;
  /** The build of kodel a live agent runs (`worker_outdated`), when it is not the node's. */
  build?: string;
  /** F2: where the pipeline names who owns the step, its stage and the roles that decide it. */
  stage?: string;
  roles?: string[];
  /** Of a pipeline proposed outside a run (`proposal`): its id, new with each proposal (F2). */
  proposal_id?: string;
}

/**
 * How one thing a node needs stands (`GET /v1/node/readiness`): `ok` holds, `problem` stops the node from working on
 * its own, `unknown` cannot be told from here (or only some agents care), `off` is not set up and is not needed.
 */
export type ReadinessState = "ok" | "problem" | "unknown" | "off";

/** One line of the check, in kodel's own words: never what a program printed. */
export interface ReadinessItem {
  /** Stable within one answer: `platform`, `git`, `engine:claude`, `signed_in:claude`, `repo:<project>`, ... */
  id: string;
  label: string;
  state: ReadinessState;
  /** What was found: a version, a folder, an address with no credential, the reason. */
  value?: string;
  /** What to do on the node's machine; given for `problem` and `unknown`. */
  fix?: string;
}

/** The node's machine, its engines, or one registered project. */
export interface ReadinessGroup {
  title: string;
  /** The project the group is about; absent for the machine and the engines. */
  project?: string;
  items: ReadinessItem[];
}

/** The machine's part of the readiness: its groups, and the projects whose groups are asked for one by one. */
export interface MachineReadinessView {
  checked_at: number;
  groups: ReadinessGroup[];
  projects: string[];
}

/** The node itself (`GET /v1/node`): which kodel serves, since when, and how it was started. */
export interface NodeView {
  pid: number;
  /** When the node started, in milliseconds since the epoch. */
  started: number;
  /** The kodel that serves: `<version>+<commit>` (`0.1.0-beta.2+3f4e38d`), `dev` for the commit of a source run. */
  build: string;
  url: string;
  mcp: boolean;
  ask: boolean;
  demo?: boolean;
  /**
   * The channel the node updates itself from, when its person started it with `--self-update` (`docs/daemon.md`,
   * "Updating the node"); absent, the node does not update itself and a window offers nothing.
   */
  self_update?: { channel: "alpha" | "beta" | "stable" };
  /**
   * The voice of manager conversations (`docs/voice.md`), when a default provider is set up and on: a page then offers
   * a microphone in a conversation and opens `GET /v1/managers/{manager}/voice` as a WebSocket. Absent, voice is not set
   * up on this node.
   */
  voice?: { provider: string; model: string; recording?: true };
  /**
   * Dictation into the message field (`docs/voice.md`, "Dictation"), when an engine is chosen and can run: a window
   * then offers a microphone in the field. Absent, dictation is not set up on this node.
   */
  dictation?: { engine: string; max_seconds: number };
}

/** What `GET /v1/node/dictation` says: the settings of dictation, the program of the person's own read only. */
export interface DictationSettingsView {
  engine: string | null;
  language?: string;
  model?: string;
  max_seconds: number;
  local?: { preset: string; model_path?: string };
  custom?: { program: string; args: string[] };
  ready: boolean;
  problem?: string;
  /** Every engine kodel has, and whether it could run with these settings (a provider's card says so). */
  engines: { id: string; title: string; ready: boolean; problem?: string }[];
  presets: { id: string; title: string; program: string; needs_model: boolean }[];
}

/** A change of the settings (`POST /v1/node/dictation`); `null` clears a field. No program of its own can be named. */
export interface DictationPatch {
  engine?: string | null;
  language?: string | null;
  model?: string | null;
  max_seconds?: number;
  local?: { preset: string; model_path?: string } | null;
}

/** Where a voice provider of the node stands (`GET /v1/node/voice`). */
export type VoiceProviderState =
  /** Its key was checked and works. */
  | "working"
  /** Turned off by the person. */
  | "off"
  | "needs_key"
  /** The provider refused the key, or it has no access to the model. */
  | "key_refused"
  /** The node could not reach the provider to check. */
  | "unreachable";

/** One voice provider the node has: its settings, never its key. */
export interface VoiceProviderView {
  id: string;
  title: string;
  enabled: boolean;
  model: string;
  voice: string;
  /** The language the voice always speaks (ISO-639-1); absent, it follows the person. */
  language?: string;
  /** Dollars a talk may cost before it pauses; absent, no limit. */
  limit?: number;
  mic: "near" | "far";
  patience: "eager" | "normal" | "patient";
  record: boolean;
  /** Whether a key is kept, and its last four characters. */
  key: { set: boolean; hint?: string };
  state: VoiceProviderState;
  /** What the last check said when it did not work. */
  problem?: string;
}

/** A provider kodel knows, whether or not the node has it. */
export interface VoiceCatalogEntry {
  id: string;
  title: string;
  /** False for one that is still to come. */
  available: boolean;
  models: { id: string; note?: string }[];
  voices: string[];
  /** The languages the voice may always speak (ISO 639-1); the window names them in the person's language. */
  languages: string[];
  default_model: string;
  default_voice: string;
  /** Where to get a key. */
  key_url?: string;
}

export interface VoiceSettingsView {
  /** The provider talks go through. */
  default?: string;
  providers: VoiceProviderView[];
  catalog: VoiceCatalogEntry[];
  /** Where the recordings for debugging are kept, on the node's machine. */
  recordings: string;
}

/** A change of one provider's settings (`POST /v1/node/voice/{provider}`); `null` clears a field. */
export interface VoiceProviderPatch {
  enabled?: boolean;
  model?: string;
  voice?: string;
  language?: string | null;
  limit?: number | null;
  mic?: "near" | "far";
  patience?: "eager" | "normal" | "patient";
  record?: boolean;
  /** A new key: checked, then kept by the node and never sent back. */
  key?: string;
}

/** One line of what was said with the voice of a manager conversation (`GET /v1/managers/{manager}/voice/talks`). */
export interface VoiceTalkLine {
  /** The talk the line belongs to. */
  talk: string;
  at: number;
  kind: "start" | "person" | "voice" | "tool" | "end";
  text?: string;
  /** A tool's name. */
  name?: string;
  ok?: boolean;
  ms?: number;
  /** What the talk cost, on its end. */
  dollars?: number;
  provider?: string;
  model?: string;
}

/** The node's kodel against its channel on npm (`GET /v1/node/update`). */
export interface NodeSelfUpdateView {
  channel: "alpha" | "beta" | "stable";
  /** The release the node runs. */
  current: string;
  /** The release the channel names now. */
  latest?: string;
  /** `latest` is not what the node runs or has put in place, and the node can update itself. */
  available: boolean;
  /** `latest` is older than what runs: a channel the node was moved to. */
  older?: boolean;
  /** A release already put in place: the node restarts with it once the calls in hand are done. */
  installed?: string;
  installing?: boolean;
  /** Why the node cannot update itself here (it runs from source, cannot write its files). */
  unavailable?: string;
  checked_at: number;
}

/** Whether a node can work on its own: on a server, with nobody at its terminal (`docs/daemon.md`, "On a server"). */
export interface NodeReadiness {
  /** No item is a `problem`. */
  ready: boolean;
  checked_at: number;
  groups: ReadinessGroup[];
}

// ── pipelines (`docs/pipelines.md`, "The window") ───────────────────────────

/** What a step is: the coding agent's work, a command the engine runs, or a person's decision. */
export type PipelineNodeKind = "agent" | "command" | "human" | (string & {});

/** One check of a step as the engine reads it. */
export interface PipelineCheckSpec {
  kind: string;
  /** The label the step ends with when this check fails. */
  on_fail: string;
  params: Record<string, unknown>;
}

/**
 * One report of an agent step (`params.reports`): an attachment the step is asked to keep with the run. A
 * recommendation in the step's text, not a check.
 */
export interface PipelineReportSpec {
  /** The attachment's name, such as `plan.md` or `shot.png`. */
  name: string;
  /** The skeleton the report follows, the person's text; only for a text report. */
  format?: string;
  /** The language to write it in, free text; only for a text report. */
  language?: string;
}

/** One step as the engine reads it, with the labels it can end with. */
export interface PipelineNodeSpec {
  slug: string;
  name?: string;
  /** One line on what the step does, as the pipeline says it; absent when it says none. */
  description?: string;
  kind: PipelineNodeKind;
  /**
   * Kind-specific: `prompt`, `command`, `instructions`, `model`, `engine`, `fresh_context`, `outcomes`, `results`,
   * `reports` (`PipelineReportSpec[]`).
   */
  params: Record<string, unknown>;
  checks: PipelineCheckSpec[];
  timeout?: number;
  expected_duration?: number;
  max_attempts: number;
  max_consecutive_failures: number;
  on_fail: string;
  join?: "all";
  /** The labels it ends with on success and on a failure. */
  emits: { success: string[]; failure: string[] };
  /** F2: its stage, when the pipeline declares stages, and its own owner, when it names one. */
  stage?: string;
  owner?: string[];
  /** The step may push the run's branch (`push: true`). */
  push?: true;
  /** The step's kind pushes through its plugin, and the step does not allow it yet: it cannot do its work (G-29). */
  push_missing?: true;
}

/** A kind of step the form can add (G-28), with the settings it takes. */
export interface PipelineStepKindView {
  kind: PipelineNodeKind;
  title: string;
  description?: string;
  /** What the form asks; absent when the kind takes none of its own. */
  settings?: PluginOptionsSchema;
  /** Where the settings are in the step: under this key, or in the step itself when absent. */
  settings_at?: "settings";
  /** The plugin it comes from, by id and by title. */
  plugin?: { id: string; title: string };
  /** The kind pushes: a step of it needs `push: true`. */
  push?: true;
  /** Why it cannot be used in the project now (its plugin is off or not trusted). */
  off?: string;
}

export interface PipelineEdgeSpec {
  from: string;
  to: string;
  when: string;
}

export interface PipelineSpecView {
  name: string;
  description?: string;
  version: string;
  /** The step a run starts at: the first in the file. */
  entry: string;
  nodes: PipelineNodeSpec[];
  edges: PipelineEdgeSpec[];
  /**
   * F2, where the pipeline names them: its owner, its stages (each with the owner it is given, its own or the
   * pipeline's), and the edges between stages (the hand-offs and the ways back) the diagram draws apart.
   */
  owner?: string[];
  stages?: { id: string; name?: string; owner: string[] }[];
  handoffs?: PipelineEdgeSpec[];
}

/** How one step fared over the runs of the pipeline's present definition. */
export interface PipelineNodeStats {
  node: string;
  runs: number;
  attempts: number;
  /** Attempts that ended in a failure: a check, the command, a person's rejection. */
  failed: number;
  /** Seconds of an attempt; at a gate, of the wait for the person. */
  median_s: number;
  /** The most frequent reason of a failure, in the engine's words. */
  top_failure?: string;
  /** Checks of the step a person overrode, over every run (TASK-S8RK). */
  overridden?: number;
  /** Times a person skipped the step, over every run: neither a failure nor a pass. */
  skipped?: number;
  /** At a gate: the agent's turns on the person's messages, and how many changed the files. */
  gate_turns?: { turns: number; edits: number };
}

export interface PipelineStatsView {
  /** Runs read, and how they ended. */
  runs: number;
  completed: number;
  /** Per finished run, in seconds. */
  median_s: number;
  nodes: PipelineNodeStats[];
}

export interface PipelineSummaryView {
  name: string;
  description?: string;
  file: string;
  steps: number;
  gates: number;
  forks: number;
  /** The kinds of the steps in the order of the file, for the strip on the card; a fork's heads are a pair. */
  strip: (PipelineNodeKind | [PipelineNodeKind, PipelineNodeKind])[];
  /** Runs of it that are not over. */
  going: number;
  /** Runs of it in all. */
  runs: number;
  /** A proposal of the agent waits for this pipeline. */
  proposal: boolean;
}

/** A pipeline proposed by an agent outside a run, waiting for the person. */
export interface PipelineProposalSummary {
  /** New each time a proposal is made (F2): what the inbox names it by. */
  id: string;
  name: string;
  kind: "new" | "change";
  summary: string;
  /** When it was proposed (ms). */
  at?: number;
  /** The hash an accept sends back (`POST …/proposals/{name}/accept`): a new one is a new text. */
  hash?: string;
}

/**
 * `event: pipeline_proposals` on `/v1/events`: the pipelines an agent proposed in a project (the manager too,
 * `pipeline_propose_change`), sent when the list changes: a new one, another text under the same name (another
 * `hash`), one accepted or dropped. The last list of each project is sent when a page connects.
 */
export interface PipelineProposalsEvent {
  project: string;
  proposals: { id: string; name: string; kind: "new" | "change"; hash: string; at: number }[];
}

export interface PipelinePlaceView {
  store: PipelineStore;
  chosen: boolean;
  /** The folder, with the home folder written `~`. */
  folder: string;
}

export interface PipelineListView {
  place: PipelinePlaceView;
  pipelines: PipelineSummaryView[];
  /** Files that do not read as pipelines. */
  problems: { file: string; message: string }[];
  proposals: PipelineProposalSummary[];
  /** The kinds of steps the form can add; absent from an older node. */
  step_kinds?: PipelineStepKindView[];
}

/** A version the node keeps of a pipeline; `before`: the text a save replaced, from before kodel kept it. */
export interface PipelineVersionView {
  n: number;
  at: number;
  by: "person" | "agent" | "before";
  summary?: string;
}

export interface PipelineView {
  name: string;
  file: string;
  /** The hash of the text, sent back with a save so a change made since is not written over. */
  hash: string;
  yaml: string;
  spec: PipelineSpecView;
  place: PipelinePlaceView;
  versions: PipelineVersionView[];
  going: number;
  stats: PipelineStatsView;
  proposal: boolean;
  /** The text had something that looks like a secret and is shown redacted: it is not edited here. */
  redacted?: boolean;
}

/** One problem the engine's validator found, at a line of the text when it can tell. */
export interface PipelineIssue {
  message: string;
  path: (string | number)[];
  line?: number;
  col?: number;
}

/** What differs per step between two versions of a pipeline. */
export interface PipelineNodeChange {
  slug: string;
  changes: ("added" | "removed" | "work" | "checks" | "routing" | "owner")[];
}

/**
 * A change the form makes to the text: a value set or removed at a path (`["nodes", 2, "prompt"]`), a step added
 * after another, a step removed or duplicated. The node applies it to the text, its comments kept, and checks the result.
 */
export type PipelineEdit =
  | { op: "set"; path: (string | number)[]; value?: unknown }
  | { op: "add_step"; after: string; slug: string; kind: string }
  | { op: "remove_step"; slug: string }
  /** A copy of a step right after it, under `as` or the first free `<slug>-copy`. */
  | { op: "duplicate_step"; slug: string; as?: string };

/** The engine's reading of a text the person edits: what is wrong, or the steps it makes. */
export interface PipelineCheckView {
  /** The text after the edits, when edits were sent. */
  yaml?: string;
  ok: boolean;
  issues: PipelineIssue[];
  spec?: PipelineSpecView;
  /** Against the pipeline of the same name as it is now; absent for a new one. */
  changes?: PipelineNodeChange[];
}

export type PipelineSaveAnswer =
  | { ok: true; name: string; file: string; kind: "new" | "change"; hash: string }
  | { ok: false; code: "invalid" | "conflict" | "exists" | "refused"; message: string };

/**
 * The roles that must approve a change of a pipeline (F2, `changeRights`): every group, any role of a group; `admin`:
 * the right to administer the project besides. On a node the person holds every role, and one Accept approves all.
 */
export interface PipelineApprovalView {
  groups: { key: string; roles: string[] }[];
  admin: boolean;
}

export interface PipelineProposalView {
  id: string;
  name: string;
  kind: "new" | "change";
  summary: string;
  at: number;
  /** Who must approve it; absent when the stored text is not a pipeline this node reads. */
  approval?: PipelineApprovalView;
  yaml: string;
  /** The text it changes, for a change. */
  base_yaml?: string;
  /** Sent back with an accept: what is written is what was shown. */
  hash: string;
  spec?: PipelineSpecView;
  changes?: PipelineNodeChange[];
  /** The commands the pipeline would run, the new ones marked. */
  commands: { where: string; command: string; is_new: boolean }[];
  /** Why it cannot be accepted. */
  refused?: string;
  redacted?: boolean;
}

/**
 * A change of the pipeline of a run that waits for the person (`GET /v1/projects/{id}/runs/{run}/pipeline-change`):
 * the agent's proposal, or an edit of the run's own pipeline file. `hash`, `standing` and `file_hash` are sent back
 * with a decision: only what was shown is accepted or dropped.
 */
export interface PipelineChangeView {
  source: "proposal" | "file";
  /** The pipeline file the change was found in, for an edit made in the file. */
  watched?: string;
  /** The agent's words about its proposal. */
  summary?: string;
  /** The name of the pipeline. */
  pipeline: string;
  /** What differs per step. */
  changes: PipelineNodeChange[];
  /** How many steps the new version has. */
  total: number;
  /** What runs again once the change is accepted, in words. */
  redo: string[];
  /** Why it cannot be accepted. */
  refused?: string;
  hash: string;
  /** Where the run stood when this was worked out: sent back with an accept. */
  standing: string;
  /** The text of the new version, and of the one the run stands on. */
  yaml: string;
  base_yaml: string;
  /** A proposal waits and the run's pipeline file was also edited by hand: accepting writes the proposal over it. */
  file_edited: boolean;
  /** The text holds what the node redacts for this device: it is shown redacted and cannot be accepted here. */
  redacted?: boolean;
  /** The hash of the run's pipeline file as it is: sent back with an accept, which refuses a file changed since. */
  file_hash?: string;
}

// ── settings (TASK-9W9E) ──────────────────────────────────────────────────────

export type {
  ProposalGroupView,
  ProposalRowView,
  ProposalView,
  SettingControl,
  SettingValueView,
} from "@kodel-ai/pipeline-core/settings";

/** A value of a setting as the API carries it: `null` is "not set". */
export type SettingValue = boolean | number | string | null | string[];

export interface SettingsAnswer {
  settings: import("@kodel-ai/pipeline-core/settings").SettingValueView[];
  /** A change a process left half written: the settings it may have changed. */
  interrupted?: { at: number; scope: string; project?: string; settings: string[] };
}

export interface SettingsChangeBody {
  scope: "node" | "project";
  project?: string;
  /** At a change of where the pipelines are kept: copy them from the place left into the new one. */
  follow?: { bring_pipelines?: boolean };
  values?: { setting: string; from: SettingValue; to: SettingValue }[];
  credentials?: { setting: string; action: "set" | "remove"; value?: string }[];
}

export interface SettingsAcceptBody {
  overrides?: Record<string, SettingValue>;
  dropped?: string[];
  credentials?: Record<string, string>;
  seen?: Record<string, SettingValue>;
  via?: string;
}

export interface SettingsApplied {
  setting: string;
  from?: unknown;
  to?: unknown;
  stored?: "set" | "removed";
  edited?: true;
  proposed?: unknown;
}
// The analyzer of a project (TASK-JVAR, `docs/analyzer.md`).

/** The analyzer's settings, as the node keeps them. */
export interface AnalyzerSettingsView {
  v: number;
  enabled: boolean;
  engine: "claude" | "codex" | "opencode";
  model?: string;
  effort?: Effort;
  /** How many tasks at the top of the Backlog it keeps analyzed. */
  ahead: number;
  /** The person's prompt; absent: kodel's default. */
  prompt?: string;
  changed_at?: string;
  changed_by?: string;
}

/** A person's change of the analyzer's settings; `null` clears `model`, `effort` or `prompt`. */
export interface AnalyzerSettingsPatch {
  enabled?: boolean;
  engine?: AnalyzerSettingsView["engine"];
  model?: string | null;
  effort?: Effort | null;
  ahead?: number;
  prompt?: string | null;
}

/** One task of the Backlog as the analyzer sees it. */
export interface AnalysisMark {
  key: string;
  /** `changed`: its tracker says it changed since it was read, not yet compared; `stale`: its text is about an older task. */
  status: "none" | "done" | "stale" | "failed" | "changed";
  /** Inside the top `ahead`. */
  window: boolean;
  analyzed_at?: string;
  other_prompt?: boolean;
  /** The first lines of the text. */
  peek?: string;
  last_failure?: { at: string; problem: string };
}

export interface AnalysisView {
  settings: AnalyzerSettingsView;
  default_prompt: string;
  signed_in?: boolean;
  sandbox: "none" | "disk" | "docker";
  backlog: number;
  ready: number;
  not_analyzed: number;
  marks: AnalysisMark[];
  running?: string;
  queued: string[];
  /** The tasks it will read by itself next; absent from an older node. */
  due?: string[];
  stopped?: { kind: "broken" | "cap" | "held"; why: string; at: string };
  calls_24h: number;
  cap: number;
  usd_per_call?: number;
  tasks_unreadable?: boolean;
  /** The settings on disk cannot be read: these are the defaults, and a save writes over them. */
  settings_problem?: string;
}

/** What the analyzer keeps of one task. */
export interface AnalysisRecordView {
  status: "done" | "pending" | "failed";
  text?: string;
  analyzed_at?: string;
  commit?: string;
  trigger?: "auto" | "manual";
  engine?: AnalyzerSettingsView["engine"];
  model?: string;
  effort?: Effort;
  usage?: { input?: number; output?: number; total?: number; usd?: number; estimated?: boolean };
  last_failure?: { at: string; problem: string; kind: "engine" | "task" };
}

export interface AnalysisTaskView {
  record?: AnalysisRecordView;
  fresh: boolean;
  other_prompt: boolean;
  /** Being read now. */
  running: boolean;
  /** Waits its turn: asked for, or due by itself. */
  waiting: boolean;
}

/** A task in a project's Queue as it is kept (TASK-NBWQ). */
export interface QueueEntryView {
  key: string;
  by: "person" | "manager" | "autostart" | "dispatcher";
  who?: string;
  at: number;
  place: number;
}

/** A held task and why: by a person, by a manager, or after a run that left it open. */
export interface QueueHoldView {
  key: string;
  why: "person" | "manager" | "run_failed" | "run_cancelled" | "run_ended_open" | "pr_closed";
  run?: string;
  who?: string;
  at: number;
}

/** A project's Queue as `GET /v1/projects/{id}/queue` gives it (TASK-NBWQ). */
export interface QueueView {
  record: {
    v: number;
    entries: QueueEntryView[];
    pins: string[];
    hold: QueueHoldView[];
    released: string[];
    hold_new: boolean;
  };
  /** Autostart's settings; `readable: false` when they cannot be read (then it is off). */
  autostart: { enabled: boolean; size: number; min: number; readable: boolean };
  /** The Dispatcher's settings; `readable: false` when they cannot be read. */
  dispatcher: {
    enabled: boolean;
    n: number;
    reconsider: boolean;
    analyze: boolean;
    engine: "claude" | "codex" | "opencode";
    model?: string;
    effort?: string;
    prompt?: string;
    budget_usd: number;
    changed_by?: string;
    readable: boolean;
  };
  /** The Dispatcher's state: its last error, failures in a row, whether it waits for a person's Retry. */
  state: { last_error?: string; failures: number; stopped: boolean; next_try?: number };
  /** Its calls of the last 24 hours and their cost. */
  calls: { day: number; cost_usd: number };
  default_prompt: string;
  /** The members in order, as the node's last cycle saw them. */
  members: NonNullable<AutostartView["members"]>;
  /** Why Autostart does not take a task of the Backlog, by key. */
  why_not: Record<string, string>;
  /** The place of each open task in the Backlog's order. */
  places: Record<string, number>;
  /** The hash of the record: `expect` of a change. */
  version: string;
}

/** What a person changes of a project's Queue. */
export type QueueChangeInput =
  | {
      op: "add" | "remove" | "pin" | "unpin" | "pin_next" | "hold" | "release" | "dismiss_after";
      keys: string[];
      expect?: string;
    }
  | { autostart: { enabled?: boolean; size?: number; min?: number } }
  | { hold_new: boolean }
  | { retry: true }
  /** Start past the engine's limit that holds the starts now: only a person's. */
  | { pass_limit: true }
  | {
      dispatcher: {
        enabled?: boolean;
        n?: number;
        reconsider?: boolean;
        analyze?: boolean;
        engine?: "claude" | "codex" | "opencode";
        model?: string | null;
        effort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null;
        prompt?: string | null;
        budget_usd?: number;
      };
    };

// ── views of plugins in a run's card (plugin api part 10, the `pull_request` block) ─────────────────────────────

export type {
  CiSummary,
  PlaceCallBody,
  PlacePage,
  PullRequestBlockData,
  PullRequestCard,
  PullRequestCardState,
  RunPlaceView,
  RunPluginView,
  ViewCallAnswer,
  ViewData,
} from "@kodel-ai/pipeline-core/plugins";

// Automations (`docs/automations.md`): work the node starts by a schedule or by a person's Run now. The definition and
// the outcomes are the engine's own shapes.

export type {
  ArtifactKind,
  AutomationLimits,
  AutomationRun,
  AutomationSpec,
  AutomationTrigger,
  StartCost,
  StartOutcome,
} from "@kodel-ai/pipeline-core/automations";

/** A file kept with a start; `versions` has more than one only for a text. */
export interface ArtifactView {
  id: string;
  name: string;
  kind: ArtifactKind;
  mime: string;
  bytes: number;
  at: number;
  version: number;
  versions: { version: number; bytes: number; at: number }[];
}

/** One thing kodel saw the session create, as it stands now when the node can tell. */
export interface AutomationCreatedView {
  kind: "task" | "run" | "pipeline" | "skill" | "plugin" | "settings";
  id: string;
  project?: string;
  title?: string;
  /** Its state now: a task's status, a run's state, `waits` or `decided` for a proposal. */
  state?: string;
}

/** Where the session of a start is: a worker's `wid` in its project, or a manager's conversation. */
export type AutomationSessionRef =
  | { as: "worker"; project: string; wid: string }
  | { as: "manager"; id: string };

/** One start of an automation, as its history lists it. */
export interface AutomationStartView {
  id: string;
  automation: string;
  /** `by.trigger` is the id of the trigger that fired; it may be gone since. */
  by: { kind: "trigger"; trigger: string; planned: number; late?: true } | { kind: "person" };
  asked_at: number;
  state: "queued" | "starting" | "running" | "closed";
  waits_for?: "last" | "place";
  joined?: number;
  started_at?: number;
  closed_at?: number;
  outcome?: StartOutcome;
  /** The agent's line: its words, not checked by kodel. */
  summary?: string;
  /** kodel's words: why it failed, was skipped or stopped. */
  reason?: string;
  question?: true;
  cannot_start?: true;
  cost?: StartCost;
  /** How long the agent's turns took. */
  work_ms?: number;
  counts: { artifacts: number; proposals: number; tasks: number; runs: number };
  /** A result nobody opened yet. */
  fresh?: true;
  session?: AutomationSessionRef;
}

export interface AutomationStartDetail extends AutomationStartView {
  name: string;
  run: AutomationRun;
  /** The first message, exactly. */
  message: string;
  skill_hash?: string;
  time_minutes: number;
  budget?: number;
  /** What it ran on. */
  engine?: string;
  model?: string;
  branch?: string;
  changes?: { files: number; added: number; removed: number };
  artifacts: ArtifactView[];
  created: AutomationCreatedView[];
  links: { title: string; url: string }[];
  /** The name of the artifact to read first. */
  main?: string;
  /** The conversation can still be read, and whether it can go on. */
  session_state?: "live" | "over" | "gone";
}

export interface AutomationView extends AutomationSpec {
  id: string;
  /** What a change is made from: another one now is a conflict. */
  rev: number;
  enabled: boolean;
  /** kodel turned it off after failures in a row. */
  paused?: { at: number; failures: number; start: string };
  /** Why it cannot start now, in kodel's words. */
  problem?: string;
  /** Each trigger in words, in the order of `on`. */
  when: string[];
  time_zone: string;
  /** The next planned start; absent when it is off or has none. */
  next_at?: number;
  /** Today's budget is spent: nothing starts until `next_at`. */
  budget_reached?: true;
  created_at: number;
  changed_at: number;
  changed_by: string;
  /** This month, in its time zone. */
  month: { usd: number; unpriced?: true; work_ms: number; starts: number };
  /** The newest starts, newest first. */
  recent: AutomationStartView[];
  /** Results nobody opened yet. */
  fresh: number;
  /** The start that runs or waits now. */
  going?: string;
  /** The agents of this node run in no sandbox: what turning it on means. */
  no_sandbox?: true;
}

export interface AutomationsView {
  automations: AutomationView[];
  /** Definitions this node cannot read. */
  problems: { id: string; why: string }[];
  /** The node's own time zone. */
  time_zone: string;
  /** The agents of this node run in no sandbox: said before one is turned on. */
  no_sandbox?: true;
}

/** The automation that created a task, beside the task's card. */
export interface TaskAutomation {
  automation: string;
  name: string;
  start: string;
}

/** `GET /v1/automations/{automation}`: with its history, newest first; `more` when older starts are left. */
export interface AutomationDetail {
  automation: AutomationView;
  starts: AutomationStartView[];
  more?: true;
}
