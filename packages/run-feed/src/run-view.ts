/**
 * A run of a pipeline as a person follows it: the steps of the rail, the step cards of the feed and the gate that
 * waits. It is a model of its own, not the shape of an API answer: an adapter (`run-detail.ts`) turns a run's detail
 * into it, so a node and Kodel Server can feed it from different answers.
 */
import type { PluginStepView } from "./run-detail";

export type RunStepStatus =
  | "pending"
  | "running"
  | "waiting"
  | "passed"
  | "approved"
  | "rejected"
  | "failed"
  | "skipped";

/** Who holds a step: the session being looked at, another session, the platform, a person, or a delegate engine. */
export type StepHolder =
  | { kind: "this_session" }
  | { kind: "other_session"; sessionId: string; runner: string }
  | { kind: "platform" }
  | { kind: "human"; roles: string[]; decidedBy?: string }
  | { kind: "delegate"; sessionId: string; engine: string };

export interface StepMetrics {
  durationMs?: number;
  tokens?: number;
  costUsd?: number;
  linesAdded?: number;
  linesRemoved?: number;
  checks?: { passed: number; failed: number; skipped?: number };
}

/** What a step left: a file of the task, or a structured result. */
export interface StepArtifact {
  name: string;
  kind: "file" | "result";
  /** A short note, such as `+3 −1`. */
  note?: string;
  fileId?: string;
}

/**
 * A check by command, read structurally from the node's output. A check is the platform's step, not the agent's
 * turn, so it is shown as a command and its output, never as instructions or a model's answer.
 */
export interface StepCheck {
  command: string;
  /** Absent while the check runs. */
  exitCode?: number;
  /** stdout and stderr as one stream (a tail). */
  output?: string;
  durationMs?: number;
  /** Where it ran (the runner's name). */
  where?: string;
}

/**
 * Where a check of a step stands. `next`: not reached yet; `not_run`: the attempt ended before it (a check before it
 * failed, the step timed out, the run stopped); `paused`: a plugin's environment kept it from judging and the run waits
 * for the person, who resumes it to run it again; `overridden`: a person accepted it as it is. `outdated` (its result
 * was taken on files that changed since) and `gate_rerun` checks are declared for the person's actions to come and
 * not set yet.
 */
export type CheckStatus =
  | "next"
  | "running"
  | "passed"
  | "failed"
  | "not_run"
  | "paused"
  | "overridden"
  | "outdated";

/** One row a reviewer reported: its id (`F<round>.<n>`), and the columns a person reads first. */
export interface CheckFinding {
  id?: string;
  severity?: string;
  location?: string;
  description: string;
}

/** One round of a check judged in rounds (a review): how it ended and how many findings it had. */
export interface CheckRound {
  round: number;
  passed: boolean;
  findings: number;
}

/**
 * One check of one attempt of a step, as a person reads it on its card: the checks the pipeline lists for the step
 * (the ones its kind adds first), and for a command step its own command as the first. A check run again in the same
 * attempt shows its last result.
 */
export interface CheckItem {
  /** The check's id in the run (`<step>/<kind>#<n>`); `<step>/command` for the command of a command step. */
  id: string;
  /** Its place among the step's checks; -1 for the command of a command step. */
  index: number;
  /** The check's kind (`diff`, `command`, `agent`, ...); `step` for the command of a command step. */
  kind: string;
  /** What it is, in a word or two. */
  label: string;
  /** What exactly it looks at: the command, the files, the reviewer. */
  what?: string;
  status: CheckStatus;
  startedAt?: string;
  durationMs?: number;
  /** Why it failed, or why it did not run, in the engine's words. */
  reason?: string;
  command?: string;
  exitCode?: number;
  /** The last part of what it printed. */
  outputTail?: string;
  /** The node keeps all it printed: the card offers the full log. */
  output?: { bytes: number; truncated: boolean };
  /** For a check judged in rounds: the round it is at, the most it gets, and how the rounds so far ended. */
  rounds?: { current: number; max: number; history: CheckRound[] };
  /** What a reviewer used. */
  usage?: { tokens?: number; costUsd?: number };
  /**
   * What a reviewer reported in the last round of this attempt (TASK-S8RK): every row, the ones that did not fail the
   * check included, so a person reads the remarks of a review that passed too.
   */
  findings?: CheckFinding[];
  /** The files it ran on (a tree), once the engine records it. */
  ranOn?: string;
  /** A check of the step's own attempt, or one a person ran again at a gate. */
  for?: "step" | "gate_rerun";
}

/** One attempt of one step. */
export interface RunStep {
  /** What plugins showed of the attempt: the owner's header, its rows and verdicts, what it waits for. */
  plugin?: PluginStepView;
  slug: string;
  /** The author's name of the step, else the slug. */
  name: string;
  status: RunStepStatus;
  attempt: number;
  /** How many attempts the step has in the run (at least 1). */
  attempts?: number;
  holder: StepHolder | null;
  /** The child session of a delegate engine that does the step's work while the orchestrator holds it. */
  delegate?: { sessionId: string; engine: string; status: string };
  note?: string;
  startedAt?: string;
  /** When the step closed or its gate was decided: its place in the feed. */
  endedAt?: string;
  /** The gate author's text: what is being decided. */
  prompt?: string;
  /** The output of a platform check, when the source gave it. */
  output?: string;
  /** The step's result in the words of whoever did it: for an agent, its note to the person (Markdown). */
  summary?: string;
  /**
   * A gate sent back: the comments on files the person sent it back with, each its place (`path:from-to`, or `path`)
   * and its text. The overall comment is the `summary`.
   */
  comments?: Array<{ location: string; description: string }>;
  /**
   * The steps with an edge into this one in the pipeline (its incoming edges), by slug; absent when the source does
   * not know the graph. A gate shows the notes of the steps that lead into it by these, not by the order of the feed.
   */
  inputs?: string[];
  metrics?: StepMetrics;
  artifacts?: StepArtifact[];
  /** What the step ran with: model, context, autonomy, runner. */
  params?: Array<{ key: string; value: string }>;
  error?: { code?: string; message?: string; limitMs?: number; exit?: number };
  check?: StepCheck;
  /** The checks of this attempt, in their order; for a command step, its command first. */
  checks?: CheckItem[];
  /** F2: the stage of the step, where the pipeline declares stages. */
  stage?: string;
  /** A `control` node that changed the task's status (names, not ids). */
  statusChange?: { from?: string; to?: string; noop?: boolean };
  /** The instruction of the step for the agent. */
  taskPrompt?: string;
  /**
   * A person marked the step to be skipped when the run comes to it (TASK-S8RK): it will not start, and the run goes
   * on by its edge. Only on a step that has not started, and only from a source that keeps such marks.
   */
  skipMark?: { reason: string };
  /**
   * The last attempt of a step that already ran and that the run's plain route comes to again from where it stands
   * now (after a rework edge): a person may mark it to be skipped on that entry (TASK-S8RK).
   */
  ahead?: boolean;
  /**
   * The step cannot be skipped however the run goes: a gate, a join, or no plain edge to go on by. The rail does not
   * offer it; the node refuses it anyway.
   */
  noSkip?: boolean;
  /** The step failed with no route for that, so the run did not fail: it stands here and waits for a person. */
  stopped?: boolean;
  /**
   * The agent's session is alive but ended its turn at this open step, at this time, without handing it in. Nothing
   * wakes it, so the step waits for a person to write to the agent. Set by the source after a short grace.
   */
  agentStopped?: string;
  /** What the worker said of an escalated step (`STEP_RESULT`), and why, in one line. */
  stepResult?: "done" | "partial" | "blocked";
  stepResultReason?: string;
  /** A person may accept this step as it is (the node allows a partial result and the worker said partial). */
  acceptPartial?: boolean;
  /**
   * This attempt was closed by a retry: a later one runs. It is `failed`, not waiting: only the last attempt of a
   * step may wait for a person.
   */
  retried?: boolean;
}

export type RunStatus = "running" | "completed" | "failed" | "canceled";

export interface RunView {
  runId: string;
  pipelineName: string;
  /** The run's task: its id (unique), key and project, for links. */
  taskRef?: string;
  taskKey?: string;
  projectKey?: string;
  status: RunStatus;
  startedAt?: string;
  /** When the run completed, failed or was canceled. */
  endedAt?: string;
  /**
   * The chronology of executions: one element per attempt, in the order they started; steps not started yet come
   * last, in the order of the spec. So a step that ran twice, with a gate sending it back between, shows twice.
   */
  steps: RunStep[];
  /** F2: the stages of the pipeline, in their order, where it declares them; a step names its own (`stage`). */
  stages?: { id: string; name?: string; owner: string[] }[];
}

/** A gate that waits for a person's decision. */
export interface PendingGate {
  runId: string;
  slug: string;
  name: string;
  roles: string[];
  prompt: string;
  /** Whether the viewer may decide. Only the source knows the roles, so a refusal comes as an answer. */
  canDecide: boolean;
}

/** The status key of a step: an attempt closed by a retry reads `failedRetried`, not just `failed`. */
export function statusKeyOf(step: { status: RunStepStatus; retried?: boolean }): string {
  return step.status === "failed" && step.retried ? "failedRetried" : step.status;
}

const ACTIVE: readonly RunStepStatus[] = ["running", "waiting"];

/** The step that runs or waits; with none, the last closed one (the run ended, or is between steps). */
export function currentStep(run: RunView): RunStep | null {
  const active = run.steps.filter((s) => ACTIVE.includes(s.status));
  // Several active steps are parallel branches: the one of this session goes first.
  const mine = active.find((s) => s.holder?.kind === "this_session");
  if (mine) return mine;
  if (active[0]) return active[0];
  const closed = run.steps.filter((s) => s.status !== "pending");
  return closed.at(-1) ?? run.steps[0] ?? null;
}

/** The key of one execution, `<slug>:<attempt>`: also the value a screen keeps in its address. */
export function execKey(step: Pick<RunStep, "slug" | "attempt">): string {
  return `${step.slug}:${step.attempt}`;
}

/** An execution by its key; a bare `<slug>` means the last attempt of the step. */
export function findExec(run: RunView, param: string | null | undefined): RunStep | null {
  if (!param) return null;
  const i = param.lastIndexOf(":");
  const attempt = i > 0 ? Number(param.slice(i + 1)) : Number.NaN;
  if (Number.isInteger(attempt) && attempt > 0) {
    const slug = param.slice(0, i);
    return run.steps.find((s) => s.slug === slug && s.attempt === attempt) ?? null;
  }
  const same = run.steps.filter((s) => s.slug === param);
  return same.reduce<RunStep | null>((a, s) => (!a || s.attempt > a.attempt ? s : a), null);
}

/** Whether to label the attempt: the step has more than one (then the first is labelled too). */
export function showAttempt(step: Pick<RunStep, "attempt" | "attempts">): boolean {
  return step.attempt > 1 || (step.attempts ?? 1) > 1;
}

/** The name to show: the author's, else the slug. */
export function stepLabel(step: Pick<RunStep, "name" | "slug">): string {
  return step.name || step.slug;
}

export type StepTone = "pass" | "fail" | "wait" | "human" | "idle";

/** A semantic tone for a status; a client maps it to its own colours. */
export function stepTone(status: RunStepStatus): StepTone {
  switch (status) {
    case "passed":
    case "approved":
      return "pass";
    case "failed":
    case "rejected":
      return "fail";
    case "running":
      return "wait";
    case "waiting":
      return "human";
    default:
      return "idle";
  }
}

/** The gate of a run that waits for a person, if one does. */
export function pendingGate(run: RunView): PendingGate | null {
  const s = run.steps.find((x) => x.status === "waiting" && x.holder?.kind === "human");
  if (s?.holder?.kind !== "human") return null;
  return {
    runId: run.runId,
    slug: s.slug,
    name: s.name,
    roles: s.holder.roles,
    prompt: s.prompt ?? "",
    canDecide: true,
  };
}

/** The run still goes, so its view is read again from the stream or by polling. */
export function isRunLive(status: string | undefined): boolean {
  return status === "running" || status === "paused";
}
