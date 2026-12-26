/**
 * "Intervene" (TASK-S8RK, step 7, D-2): the last resort when a step's instruction forbids what the person asks. While
 * an intervention is open on an agent step at work, the agent is handed the intervention's instruction instead of the
 * step's; only the text changes, the engine's rules stay (the step is not handed in, nothing is decided). A person's
 * action only: no tool of an agent starts or ends one. Pure: the reason's rules, the texts and the journal's view.
 */
import { KodelError } from "./errors";
import type { JournalRecord, RunState, Visit } from "./run";
import { secretShapeOf } from "./secret-fields";

/** The longest reason (what the person asks) that is kept. */
export const MAX_INTERVENTION_REASON = 2_000;

/** An open intervention with no turn of the agent for this long is an item of the inbox. */
export const INTERVENTION_QUIET_MS = 60 * 60_000;

/** An intervention open on a visit. `reason` is what the person asks, already checked. */
export interface OpenIntervention {
  reason: string;
  /** When it was opened (milliseconds). */
  at: number;
}

/** What the person asks, as it is kept: trimmed, at most `MAX_INTERVENTION_REASON` characters, never a credential. */
export function interventionReason(text: string | undefined): string {
  const reason = (text ?? "").trim();
  if (reason === "") {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      "say what the agent is to do outside the step (--reason)",
    );
  }
  if (reason.length > MAX_INTERVENTION_REASON) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `the reason is ${reason.length} characters long; at most ${MAX_INTERVENTION_REASON}`,
    );
  }
  const shape = secretShapeOf(reason);
  if (shape !== undefined) {
    throw new KodelError(
      "SECRET_IN_RECORD",
      `the reason holds a ${shape}; nothing was written. Say it without the credential`,
    );
  }
  return reason;
}

/** The command a person ends an intervention with. */
export const interventionEndCommand = (runId: string): string =>
  `kodel run intervene ${runId} --end`;

/**
 * The instruction the agent is handed in place of the step's while the intervention is open. The person's words are
 * data in a block of their own; what the agent may not do (hand the step in, decide, push) is said plainly.
 */
export function interventionPrompt(
  runId: string,
  node: string,
  reason: string,
  how: { waitCommand?: string; worker?: boolean } = {},
): string {
  // How the agent hears of the end depends on who drives it: a fork worker reports back, an agent that watches its
  // run itself starts the wait command, and kodel wakes the others (a message to an sdk session, a resume of a print
  // worker, the next turn of a host-driven one).
  const after =
    how.worker === true
      ? "then report back to the agent that started you that the step is being intervened in, as it is; the step " +
        "goes on once the person ends the intervention."
      : how.waitCommand !== undefined
        ? `then start \`${how.waitCommand}\` in the background and end your turn; when it reports, call ` +
          "pipeline_next_step: it hands you the step again with its own instruction."
        : "kodel hands you the step again with its own instruction when the person ends the intervention.";
  return [
    `A person is intervening in step "${node}": for now its instruction does not apply. Do what they ask below, ` +
      "even where the step's instruction would not let you (change files, run commands). Keep to what they ask.",
    `What the person asks:\n<<<\n${reason}\n>>>`,
    "Do not call pipeline_complete_step: it is refused while the intervention is open. Decide nothing, and never " +
      "push. When you are done, say in a sentence or two what you changed, and " +
      after +
      ` The person ends the intervention with Resume step in the window, or \`${interventionEndCommand(runId)}\`; ` +
      "what you changed stays in the step's files.",
  ].join("\n\n");
}

/** What the server tells every agent about the button (the agent never starts an intervention itself). */
export const INTERVENE_HINT =
  'When the instruction of the step you work forbids what the person asks you to do, say: "This is outside the ' +
  'current step. Press "Intervene" (or `kodel run intervene <run>`), and I will do it." Never start an ' +
  "intervention yourself, and never do what the step forbids before the person has intervened.";

/** One intervention as the journal tells it, for the report and the window. */
export interface InterventionView {
  node: string;
  attempt: number;
  reason: string;
  /** Milliseconds since the epoch. */
  started: number;
  /** Absent while it is open. */
  ended?: number;
  /** The `seq` of `intervention_started`. */
  seq: number;
}

/** The interventions of a run, in order, from its journal. */
export function interventionsOf(journal: readonly JournalRecord[]): InterventionView[] {
  const out: InterventionView[] = [];
  const open = new Map<string, InterventionView>();
  for (const record of journal) {
    if (record.event !== "intervention_started" && record.event !== "intervention_ended") continue;
    const { node, attempt } = record;
    if (typeof node !== "string" || typeof attempt !== "number") continue;
    const key = `${node}#${attempt}`;
    if (record.event === "intervention_started") {
      const view: InterventionView = {
        node,
        attempt,
        reason: typeof record.reason === "string" ? record.reason : "",
        started: record.ts,
        seq: record.seq,
      };
      out.push(view);
      open.set(key, view);
    } else {
      const view = open.get(key);
      if (view !== undefined) {
        view.ended = record.ts;
        open.delete(key);
      }
    }
  }
  return out;
}

/**
 * When the agent of an open intervention last showed a sign of work on its step (a record of its use or of its tool
 * calls), or when the intervention opened: the inbox names one that has been quiet for `INTERVENTION_QUIET_MS`.
 */
export function interventionQuietSince(
  journal: readonly JournalRecord[],
  open: InterventionView,
): number {
  let last = open.started;
  for (const record of journal) {
    if (record.seq <= open.seq) continue;
    if (record.event !== "usage_recorded" && record.event !== "tool_calls_recorded") continue;
    if (record.node === open.node && record.attempt === open.attempt)
      last = Math.max(last, record.ts);
  }
  return last;
}

/** The step an intervention is about, or why there is none: the engine's rule, also for a check before a person confirms. */
export type InterventionTarget =
  | { ok: true; node: string; attempt: number; open?: OpenIntervention }
  | { ok: false; code: "NODE_NOT_RUNNING" | "AMBIGUOUS_STEP"; message: string; valid?: string[] };

/**
 * Which active visit an intervention (`end`: an open one) is about: the one `node` names, or the only candidate. To
 * start one the visit must be an agent's step at work: not its checks, not a gate (the agent edits on request there
 * already), not a question, not a step that stands paused.
 */
export function interventionTarget(
  state: RunState,
  node: string | undefined,
  end: boolean,
): InterventionTarget {
  if (state.status !== "running" && state.status !== "paused") {
    return { ok: false, code: "NODE_NOT_RUNNING", message: `the run is ${state.status}` };
  }
  const candidates = end ? state.active.filter((v) => v.intervention !== undefined) : state.active;
  let visit: Visit | undefined;
  if (node !== undefined) {
    visit = candidates.find((v) => v.node === node);
    if (visit === undefined) {
      return {
        ok: false,
        code: "NODE_NOT_RUNNING",
        message: end
          ? `no intervention is open on "${node}"`
          : `"${node}" is not an active step of the run`,
      };
    }
  } else {
    const [only, ...more] = candidates;
    if (only === undefined) {
      return {
        ok: false,
        code: "NODE_NOT_RUNNING",
        message: end ? "no intervention is open in this run" : "no step of the run is active",
      };
    }
    if (more.length > 0) {
      const valid = candidates.map((v) => v.node);
      return {
        ok: false,
        code: "AMBIGUOUS_STEP",
        message: `several steps are active (${valid.map((n) => `"${n}"`).join(", ")}); say which one (--node)`,
        valid,
      };
    }
    visit = only;
  }
  if (!end) {
    if (visit.phase !== "agent") {
      const why =
        visit.phase === "human"
          ? "it waits at a gate, where the agent already makes the edit you ask for: ask it there"
          : visit.phase === "question"
            ? "it waits for the answer to its question"
            : visit.phase === "checks"
              ? "its checks are running; intervene in the step once it is back with the agent"
              : "it is the engine's work, not an agent's";
      return {
        ok: false,
        code: "NODE_NOT_RUNNING",
        message: `step "${visit.node}" cannot be intervened in: ${why}`,
      };
    }
    if (visit.stopped === true || state.pauses.some((p) => p.node === visit.node)) {
      return {
        ok: false,
        code: "NODE_NOT_RUNNING",
        message: `step "${visit.node}" stands paused; resume the run first, or act on the pause`,
      };
    }
  }
  return {
    ok: true,
    node: visit.node,
    attempt: visit.attempt,
    ...(visit.intervention === undefined ? {} : { open: visit.intervention }),
  };
}
