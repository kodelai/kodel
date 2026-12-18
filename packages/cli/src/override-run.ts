/**
 * Overriding a check (TASK-S8RK, step 4): the one path of `kodel run override` and the node's API (`POST
 * R/override/check`, `POST R/override`). First what the override would do, then the override with the person's reason.
 * A person's action only: no tool of an agent comes here (Principle 6).
 */
import type { OverrideCheck } from "@kodel-ai/local";
import type { RunOverrideView } from "@kodel-ai/node-client";
import {
  type DecidedVia,
  type Decision,
  type OverridePin,
  overrideTargetOf,
  type PipelineSpec,
  type RunState,
} from "@kodel-ai/pipeline-core";

export interface OverridableRun {
  state(): Promise<RunState>;
  currentSpec(state?: RunState): Promise<PipelineSpec>;
  overrideCheck(check: string): Promise<OverrideCheck>;
  override(
    check: string,
    reason: string,
    source?: DecidedVia,
    expect?: OverridePin,
  ): Promise<Decision>;
  /** The root of another checkout that made the run, when it is not this one. */
  foreignRoot?(): Promise<string | undefined>;
}

/**
 * The check an override asks about: `check` itself, or the failed check of the step the pause at `pause` names (a
 * window knows the pause, not which check failed: `overrideTargetOf`).
 */
export type OverrideAsk = { check: string } | { pause: string };

/** What an override would do; a run of another checkout is refused as the check's own answer. */
export async function checkOverride(run: OverridableRun, ask: OverrideAsk): Promise<OverrideCheck> {
  let check: string;
  if ("check" in ask) check = ask.check;
  else {
    const state = await run.state();
    const pause = state.pauses.find((p) => p.node === ask.pause);
    const spec = pause === undefined ? undefined : await run.currentSpec(state);
    const target =
      pause === undefined || spec === undefined ? undefined : overrideTargetOf(pause, state, spec);
    if (target === undefined) {
      return {
        ok: false,
        check: "",
        targets: [],
        error: {
          code: "INVALID_ARGUMENTS",
          message:
            pause === undefined
              ? `the run is not paused at "${ask.pause}"`
              : "no check of this step failed; resume the run or skip the step",
        },
      };
    }
    check = target.check_id;
  }
  const owner = await run.foreignRoot?.().catch(() => undefined);
  const found = await run.overrideCheck(check);
  if (owner === undefined) return found;
  return {
    ok: false,
    check,
    targets: found.targets,
    error: {
      code: "WORKDIR_INVALID",
      message: `this run belongs to the checkout at ${owner}; its checks are overridden from there`,
    },
  };
}

/**
 * Overrides the check: the engine checks again under the run's lock, so a pause lifted meanwhile refuses, and so does
 * a run that moved on from what the person confirmed (`expect`, the `pin` of `checkOverride`: `OVERRIDE_STALE`).
 */
export async function overrideCheckOf(
  run: OverridableRun,
  check: string,
  reason: string,
  source?: DecidedVia,
  expect?: OverridePin,
): Promise<RunOverrideView> {
  const owner = await run.foreignRoot?.().catch(() => undefined);
  if (owner !== undefined) {
    return {
      status: "refused",
      code: "WORKDIR_INVALID",
      reason: `This run belongs to the checkout at ${owner}; its checks are overridden from there.`,
    };
  }
  const decision = await run.override(check, reason, source, expect);
  if (!decision.ok) {
    return { status: "refused", code: decision.error.code, reason: decision.error.message };
  }
  const last = [...decision.journal].reverse().find((r) => r.event === "check_overridden");
  return {
    status: "overridden",
    run_id: decision.state.runId,
    check,
    at: last?.at === "gate" ? "gate" : "pause",
  };
}

/** The line that says what the override does, for a confirmation. */
export function overrideLine(found: Extract<OverrideCheck, { ok: true }>): string {
  return found.at === "pause"
    ? `The step "${found.node}" goes on as if the check passed; the run goes by the outcome of its other checks.`
    : `An approval of "${found.gate}" no longer counts this result as outdated; the route does not change.`;
}
