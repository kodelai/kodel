/**
 * A person's question to the agent of a run that waits at a gate: the composer of the run's feed while the gate waits.
 * The agent answers in its own session, so the answer is in the run's feed under the gate, and the gate keeps waiting:
 * nothing about the run is decided or written to its journal. The question goes to the agent's live session as a
 * person's message (a person's turn never ends a session); when that session ended at the gate (a run the host drives,
 * decision V13), its conversation is continued with the question as the first turn, and it stays at the gate after.
 * The agent gets the question wrapped in what it may do: answer, make the edit or run the command the person asks for
 * (TASK-S8RK, D-10), hand nothing in, decide nothing, end its turn. What the edit outdated is kodel's to show: the host
 * records the turn (`gate_turn`) and the gate lists the checks that ran on the old files.
 */
import { WHOLE_GATE_LOCATION } from "@kodel-ai/node-client";
import { KodelError, type NextStep, SessionError } from "@kodel-ai/pipeline-core";
import type { GateTurnWatch } from "./gate-turn";
import type { AskInput, WorkerStatus } from "./worker-launcher";

/**
 * What the agent gets: the person's question at the gate, and what it may and may not do with it. It does what the
 * person plainly asks (edit a file, run a command), commits the edit when the run has made commits already, never
 * pushes, and never completes or decides a step. A gate that records comments (`comments`, the attempt it waits on)
 * lets the agent write the person's answers there: they are what a Send back in the window carries to the step as its
 * reason, so the person decides with a button, not a command.
 */
export function gateQuestionText(
  runId: string,
  gate: string,
  question: string,
  comments?: { attempt: number },
): string {
  const forbidden = comments
    ? "pipeline_complete_step or any other tool that completes or decides a step"
    : "pipeline_complete_step, pipeline_report_result or any other tool that completes, reports or decides a step";
  return [
    `Kodel run ${runId}: this is the person's message at the gate "${gate}", which still waits for their decision.`,
    "If they ask a question, answer it here, in words.",
    `If they ask you to change a file or to run a command, do it now when the request is clear (ask when it is not), and only what they asked. If this run has already made commits on its branch, commit your change too; never push. ${EDIT_LIMITS}`,
    `Do not call ${forbidden}, and do not call pipeline_next_step to go on.`,
    ...(comments ? [recordAnswers(runId, gate, comments.attempt)] : []),
    "At the end say in a few lines what you changed, if anything: kodel shows the person which checks ran on the old files.",
    "Then end your turn: the gate keeps waiting for the person.",
    "",
    "The person's question:",
    question,
  ].join("\n");
}

/** What an edit at a gate stays within: the person's request, and nothing that decides for them. */
export const EDIT_LIMITS =
  "Do not change anything they did not ask for, and do not re-run the pipeline's checks yourself: the person decides what to re-run.";

const recordAnswers = (runId: string, gate: string, attempt: number) =>
  "If the person answers the open questions, or names something the step itself should redo, record each answer as a comment of this " +
  `gate with pipeline_report_result (run_id ${runId}, node_slug ${gate}, attempt ${attempt}): one row per answer, ` +
  "in their words and never your own findings, with `id` the question's number when it has one (Q-1), so a later " +
  "answer to it replaces the row, `location` the lines of the question in the plan (attachment:plan.md@<version>:" +
  `<lines>) or \`${WHOLE_GATE_LOCATION}\` when it is about no place, and \`description\` what they said. Then tell ` +
  "them what you recorded, and that Send back on the gate in the window returns the step with these comments as " +
  "its reason, and Approve goes on. Never give them a kodel command to decide, and never decide for them.";

/** The part of a run a question reads; `LocalRun` fits it. */
export interface QuestionRun {
  inspect(): Promise<NextStep>;
  location(): Promise<{ path: string } | undefined>;
  inProject(worktree: string): Promise<string>;
}

export interface GateQuestionDeps {
  open(runId: string): Promise<QuestionRun | undefined>;
  /** The records of the run's agents, read now (`WorkerLauncher.statuses`). */
  statuses(runIds: readonly string[]): Promise<Map<string, WorkerStatus>>;
  /** A person's message into a live sdk session, with what the feed shows of it. */
  send(sessionId: string, text: string, shown: string): Promise<void>;
  /** Continues a session that ended (`WorkerLauncher.ask`); absent: a question needs a live agent. */
  ask?(input: AskInput): Promise<{ name: string }>;
  /** The start lock: a question that starts a session never runs beside a start, a resume or a stop. */
  withWorkerStartLock?<T>(fn: () => Promise<T>): Promise<T>;
  /** Where a run without a worktree works. */
  root: string;
  /**
   * Watches the turn the message begins and records it (`gate_turn`, TASK-S8RK): opened before the message goes,
   * with the live session's id when there is one. Absent: the turn is not recorded.
   */
  turn?(input: {
    runId: string;
    node: string;
    attempt: number;
    sessionId?: string;
  }): Promise<GateTurnWatch | undefined>;
}

export type GateQuestionResult =
  | { ok: true; how: "sent" | "resumed" }
  | { ok: false; why: "not_at_gate" | "no_agent" | "busy" | "not_started"; reason: string };

export async function askAtGate(
  deps: GateQuestionDeps,
  input: { runId: string; question: string; via: "web" | "local" },
): Promise<GateQuestionResult> {
  const { runId } = input;
  const question = input.question.trim();
  const run = await deps.open(runId);
  if (run === undefined)
    return { ok: false, why: "not_at_gate", reason: `there is no run ${runId}` };
  const next = await run.inspect();
  if (!("waiting" in next) || next.waiting.reason !== "gate") {
    return { ok: false, why: "not_at_gate", reason: `run ${runId} does not wait at a gate` };
  }
  const { attempt, result_spec } = next.waiting;
  const text = gateQuestionText(
    runId,
    next.waiting.node_slug,
    question,
    attempt !== undefined && result_spec !== undefined ? { attempt } : undefined,
  );
  const latest = (await deps.statuses([runId])).get(runId);
  if (latest === undefined || latest.mode !== "sdk") {
    return {
      ok: false,
      why: "no_agent",
      reason: `run ${runId} has no agent driven over its engine's protocol to ask`,
    };
  }
  const watchTurn = async (sessionId?: string) =>
    attempt === undefined || deps.turn === undefined
      ? undefined
      : await deps
          .turn({
            runId,
            node: next.waiting.node_slug,
            attempt,
            ...(sessionId === undefined ? {} : { sessionId }),
          })
          .catch(() => undefined);
  if (latest.state === "running") {
    const watch = await watchTurn(latest.id);
    try {
      await deps.send(latest.id, text, question);
      watch?.go();
      return { ok: true, how: "sent" };
    } catch (error) {
      watch?.cancel();
      if (!(error instanceof SessionError && error.code === "NOT_RUNNING")) throw error;
      // It ended since the records were read: continued below, as one that ended.
    }
  } else if (latest.state === "starting") {
    return { ok: false, why: "busy", reason: `${latest.name} is starting; ask again in a moment` };
  }
  // One a person stopped stays stopped: a question does not bring it back.
  if (latest.stopped === true) {
    return { ok: false, why: "no_agent", reason: `${latest.name} was stopped by a person` };
  }
  const ask = deps.ask;
  const lock = deps.withWorkerStartLock;
  if (ask === undefined || lock === undefined) {
    return { ok: false, why: "no_agent", reason: `${latest.name} is ${latest.label}` };
  }
  const located = await run.location();
  const workdir = located === undefined ? deps.root : await run.inProject(located.path);
  const node = next.waiting.node_slug;
  try {
    // Looked at again under the lock: a gate decided, or a session a person stopped, while the lock was awaited
    // is not continued for a question that no longer has a gate or an agent to ask.
    return await lock(async (): Promise<GateQuestionResult> => {
      const again = await run.inspect();
      if (
        !("waiting" in again) ||
        again.waiting.reason !== "gate" ||
        again.waiting.node_slug !== node ||
        again.waiting.attempt !== attempt
      ) {
        return { ok: false, why: "not_at_gate", reason: `run ${runId} does not wait at a gate` };
      }
      const fresh = (await deps.statuses([runId])).get(runId);
      if (fresh === undefined || fresh.mode !== "sdk") {
        return {
          ok: false,
          why: "no_agent",
          reason: `run ${runId} has no agent driven over its engine's protocol to ask`,
        };
      }
      if (fresh.stopped === true) {
        return { ok: false, why: "no_agent", reason: `${fresh.name} was stopped by a person` };
      }
      const watch = await watchTurn();
      try {
        await ask({ runId, workdir, text, shown: question, via: input.via });
      } catch (error) {
        watch?.cancel();
        throw error;
      }
      watch?.go();
      return { ok: true, how: "resumed" };
    });
  } catch (error) {
    if (error instanceof KodelError && error.code === "STATE_LOCKED") {
      return { ok: false, why: "busy", reason: "another start or stop is in progress; ask again" };
    }
    if (error instanceof SessionError && error.code === "NAME_TAKEN") {
      return { ok: false, why: "busy", reason: `${latest.name} was started meanwhile; ask again` };
    }
    return {
      ok: false,
      why: "not_started",
      reason: `${latest.name} was not continued: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
