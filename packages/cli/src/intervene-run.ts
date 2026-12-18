/**
 * "Intervene" (TASK-S8RK, step 7): the one path of `kodel run intervene`, the window's Intervene and Resume step and the
 * node's API. A person's action only: no tool of an agent comes here (Principle 6). The check before the person
 * confirms is the engine's own rule (`interventionTarget`), and the engine checks again when it writes.
 */

import type { RunInterveneView } from "@kodel-ai/node-client";
import {
  type DecidedVia,
  type Decision,
  interventionReason,
  interventionTarget,
  KodelError,
  type RunState,
} from "@kodel-ai/pipeline-core";

export interface IntervenableRun {
  state(): Promise<RunState>;
  intervene(options: { node?: string; reason: string; source?: DecidedVia }): Promise<Decision>;
  endIntervention(options: { node?: string; source?: DecidedVia }): Promise<Decision>;
  /** The root of another checkout that made the run, when it is not this one. */
  foreignRoot?(): Promise<string | undefined>;
}

/** What is asked: an intervention with what the agent is to do, or the end of the open one. */
export type InterveneAsk = { node?: string; reason: string } | { node?: string; end: true };

const refused = (code: string, reason: string): RunInterveneView => ({
  status: "refused",
  code,
  reason,
});

/**
 * Why nothing is done, as `before` stands, or the step it would be done to. Nothing is written: the command and the
 * page ask the person between this and the write.
 */
export async function interveneCheck(
  run: IntervenableRun,
  before: RunState,
  ask: InterveneAsk,
): Promise<RunInterveneView> {
  const owner = await run.foreignRoot?.().catch(() => undefined);
  if (owner !== undefined) {
    return refused(
      "WORKDIR_INVALID",
      `This run belongs to the checkout at ${owner}; it is intervened in from there.`,
    );
  }
  const end = "end" in ask;
  if (!end) {
    try {
      interventionReason(ask.reason);
    } catch (error) {
      if (error instanceof KodelError) return refused(error.code, error.message);
      throw error;
    }
  }
  const target = interventionTarget(before, ask.node, end);
  if (!target.ok) return refused(target.code, target.message);
  if (!end && target.open !== undefined) {
    return target.open.reason === ask.reason.trim()
      ? { status: "already", run_id: before.runId, node: target.node, attempt: target.attempt }
      : refused(
          "INVALID_ARGUMENTS",
          `An intervention is already open on "${target.node}"; end it first.`,
        );
  }
  return {
    status: end ? "ended" : "started",
    run_id: before.runId,
    node: target.node,
    attempt: target.attempt,
  };
}

/** Starts or ends the intervention; a refusal of the engine is answered as it is, with nothing written. */
export async function interveneRun(
  run: IntervenableRun,
  ask: InterveneAsk,
  options: { source?: DecidedVia } = {},
): Promise<RunInterveneView> {
  const before = await run.state();
  const seen = await interveneCheck(run, before, ask);
  if (seen.status === "refused" || seen.status === "already") return seen;
  const source = options.source === undefined ? {} : { source: options.source };
  const decision =
    "end" in ask
      ? await run.endIntervention({ node: seen.node, ...source })
      : await run.intervene({ node: seen.node, reason: ask.reason, ...source });
  if (!decision.ok) return refused(decision.error.code, decision.error.message);
  return seen;
}
