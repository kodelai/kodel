/**
 * Skipping a step at a pause (TASK-S8RK, step 5): the one path of `kodel run skip` and the node's API (`POST
 * R/skip/check`, `POST R/skip`). First what the skip would do and what later stands on the step, then the skip with
 * the person's reason. A person's action only: no tool of an agent comes here (Principle 6).
 */
import type { SkipCheck, SkipMarkCheck } from "@kodel-ai/local";
import type { RunSkipView } from "@kodel-ai/node-client";
import {
  type DecidedVia,
  type Decision,
  type RunState,
  skipTargetOf,
} from "@kodel-ai/pipeline-core";

export interface SkippableRun {
  state(): Promise<RunState>;
  skipCheck(node: string): Promise<SkipCheck>;
  skip(node: string, reason: string, source?: DecidedVia): Promise<Decision & { warning?: string }>;
  skipMarkCheck(node: string): Promise<SkipMarkCheck>;
  markSkip(node: string, reason: string, source?: DecidedVia): Promise<Decision>;
  clearSkipMark(node: string, source?: DecidedVia): Promise<Decision>;
  /** The root of another checkout that made the run, when it is not this one. */
  foreignRoot?(): Promise<string | undefined>;
}

/**
 * The step a skip asks about: `node` itself, or the step the pause at `pause` lets the person skip (a window knows the
 * pause, not which step it names: `skipTargetOf`).
 */
export type SkipAsk = { node: string } | { pause: string };

/** What a skip would do; a run of another checkout is refused as the check's own answer. */
export async function checkSkip(run: SkippableRun, ask: SkipAsk): Promise<SkipCheck> {
  let node: string;
  if ("node" in ask) node = ask.node;
  else {
    const pause = (await run.state()).pauses.find((p) => p.node === ask.pause);
    node = (pause === undefined ? undefined : skipTargetOf(pause)) ?? ask.pause;
  }
  const owner = await run.foreignRoot?.().catch(() => undefined);
  const check = await run.skipCheck(node);
  if (owner === undefined) return check;
  return {
    ok: false,
    node,
    targets: check.targets,
    dependents: check.dependents,
    error: {
      code: "WORKDIR_INVALID",
      message: `this run belongs to the checkout at ${owner}; its steps are skipped from there`,
    },
  };
}

/** Skips the step: the engine checks again under the run's lock, so a pause lifted meanwhile refuses. */
export async function skipStep(
  run: SkippableRun,
  node: string,
  reason: string,
  source?: DecidedVia,
): Promise<RunSkipView & { warning?: string }> {
  const owner = await run.foreignRoot?.().catch(() => undefined);
  if (owner !== undefined) {
    return {
      status: "refused",
      code: "WORKDIR_INVALID",
      reason: `This run belongs to the checkout at ${owner}; its steps are skipped from there.`,
    };
  }
  const decision = await run.skip(node, reason, source);
  if (!decision.ok) {
    return { status: "refused", code: decision.error.code, reason: decision.error.message };
  }
  return {
    status: "skipped",
    run_id: decision.state.runId,
    node,
    ...(decision.warning === undefined ? {} : { warning: decision.warning }),
  };
}

/** What a mark to skip a step in advance would do (step 6); a run of another checkout is refused as the check's own answer. */
export async function checkSkipMark(run: SkippableRun, node: string): Promise<SkipMarkCheck> {
  const owner = await run.foreignRoot?.().catch(() => undefined);
  const check = await run.skipMarkCheck(node);
  if (owner === undefined) return check;
  return {
    ok: false,
    node,
    marked: check.marked,
    dependents: check.dependents,
    error: {
      code: "WORKDIR_INVALID",
      message: `this run belongs to the checkout at ${owner}; its steps are marked from there`,
    },
  };
}

/**
 * Marks a step to be skipped on its next entry, or lifts the mark (`clear`): the engine checks again under the run's
 * lock. A mark that is there already, or a clear of a step not marked, answers `noop`.
 */
export async function markSkipStep(
  run: SkippableRun,
  node: string,
  change: { mark: string } | { clear: true },
  source?: DecidedVia,
): Promise<RunSkipView> {
  const owner = await run.foreignRoot?.().catch(() => undefined);
  if (owner !== undefined) {
    return {
      status: "refused",
      code: "WORKDIR_INVALID",
      reason: `This run belongs to the checkout at ${owner}; its steps are marked from there.`,
    };
  }
  const decision =
    "mark" in change
      ? await run.markSkip(node, change.mark, source)
      : await run.clearSkipMark(node, source);
  if (!decision.ok) {
    return { status: "refused", code: decision.error.code, reason: decision.error.message };
  }
  return {
    status: "mark" in change ? "marked" : "cleared",
    run_id: decision.state.runId,
    node,
    ...(decision.noop === true ? { noop: true as const } : {}),
  };
}

/** The lines that say what stands on the step, for a confirmation: empty when nothing does. */
export function dependentLines(
  check: Pick<SkipCheck, "dependents"> & { node?: string; pause?: string },
): string[] {
  const { attachments, readers } = check.dependents;
  const lines: string[] = [];
  if (attachments.length > 0) {
    lines.push(`It keeps ${attachments.join(", ")} with the run; no new version will come.`);
  }
  for (const reader of readers) {
    lines.push(`"${reader.node}" reads ${reader.reads.join(", ")}.`);
  }
  // A `stop` pause keeps the run's mark: it stops again after the skipped step.
  if (check.pause === "stop" && check.node !== undefined)
    lines.push(`The run stops again after "${check.node}".`);
  return lines;
}
