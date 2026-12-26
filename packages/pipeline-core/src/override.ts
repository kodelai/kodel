/**
 * Overriding a check (TASK-S8RK, step 4): a person waives a whole check (D-8) with a reason. At a pause the visit of
 * the step whose check failed is opened again in its checks phase and the overridden check is passed over (D-18); at a
 * gate the override is only recorded, and an approval no longer counts that result as outdated. A check is named by
 * its `check_id` and its definition by `params_hash` (D-20): an override of another definition is void. Pure: the
 * engine applies an override with these rules, and a host shows the same answer before the person confirms.
 */
import { checkIdOf } from "./canonical";
import { KodelError } from "./errors";
import type { NodeSpec, PipelineSpec } from "./pipeline";
import type { NodeRun, Pause, RunState } from "./run";
import { secretShapeOf } from "./secret-fields";

/** The longest reason of an override; a longer one is refused, not cut. */
export const MAX_OVERRIDE_REASON = 2_000;

/**
 * A check a person took on themselves for the rest of a visit (`NodeRun.acceptedChecks`, D-19): accepted when its
 * rounds ran out, or overridden (`overridden`). `params_hash` is the definition it was taken for (D-20); a check whose
 * definition changed since is run again.
 */
export interface AcceptedCheck {
  check_id: string;
  params_hash?: string;
  overridden?: true;
}

/** The accepted checks as the state holds them; an entry of an older shape (a bare `check_id`) is read as one. */
export function acceptedChecksOf(run: NodeRun | undefined): AcceptedCheck[] {
  const out: AcceptedCheck[] = [];
  for (const item of (run?.acceptedChecks ?? []) as unknown[]) {
    if (typeof item === "string") out.push({ check_id: item });
    else if (typeof item === "object" && item !== null) {
      const { check_id, params_hash, overridden } = item as Record<string, unknown>;
      if (typeof check_id !== "string") continue;
      out.push({
        check_id,
        ...(typeof params_hash === "string" ? { params_hash } : {}),
        ...(overridden === true ? { overridden: true as const } : {}),
      });
    }
  }
  return out;
}

/** The place of a check among its step's checks, by its id. */
export function checkIndexOf(node: NodeSpec, checkId: string): number | undefined {
  for (let i = 0; i < node.checks.length; i++) if (checkIdOf(node, i) === checkId) return i;
  return undefined;
}

/** The step a check id belongs to (`<step>/<kind>#<n>`), when the pipeline has it. */
export function checkNodeOf(spec: PipelineSpec, checkId: string): NodeSpec | undefined {
  const slash = checkId.lastIndexOf("/");
  if (slash <= 0) return undefined;
  const node = spec.nodes.find((n) => n.slug === checkId.slice(0, slash));
  return node !== undefined && checkIndexOf(node, checkId) !== undefined ? node : undefined;
}

/** What a pause lets a person override: the failed check of one step. */
export interface OverrideTarget {
  node: string;
  check_id: string;
  /** The check's place among the step's checks. */
  index: number;
  attempt: number;
  /** `check_broken`: the visit is still open, held at the broken check. */
  suspended: boolean;
}

/**
 * The check a pause lets a person override, or undefined when it lets them override none (the table of step 4):
 * - `consecutive`: the failed check of the step that paused;
 * - `total`: the failed check of the step whose route was held back (`blocked.from`), not of the step out of attempts;
 * - `stop`: the failed check of the step that stopped, when it failed by a check;
 * - `restarts`: none, no check failed;
 * - `check_broken`: the check that could not judge.
 * A join, a route that enters a branch from outside it, and a failure that was not a check's give none.
 */
export function overrideTargetOf(
  pause: Pause,
  state: RunState,
  spec: PipelineSpec,
): OverrideTarget | undefined {
  // No check failed: a restart, or the environment of a plugin's step (TASK-RDET part 6).
  if (pause.reason === "restarts" || pause.reason === "environment") return undefined;
  if (pause.reason === "check_broken") {
    const visit = state.active.find((v) => v.node === pause.node && v.suspended === true);
    const node = spec.nodes.find((n) => n.slug === pause.node);
    if (visit === undefined || visit.phase !== "checks" || node === undefined) return undefined;
    const checkId = checkIdOf(node, visit.checkIndex);
    if (checkId === undefined) return undefined;
    return {
      node: pause.node,
      check_id: checkId,
      index: visit.checkIndex,
      attempt: visit.attempt,
      suspended: true,
    };
  }
  const blocked = pause.blocked;
  if (blocked === undefined || blocked.join !== undefined) return undefined;
  const from = blocked.from;
  if (pause.reason === "consecutive" && from !== pause.node) return undefined;
  const run = state.nodes[from];
  if (run === undefined || run.status !== "failed") return undefined;
  if (blocked.fork !== undefined && run.fork?.id !== blocked.fork.id) return undefined;
  if (state.active.some((v) => v.node === from)) return undefined;
  const failure = run.lastFailure;
  if (failure?.check_id === undefined || !failure.source.startsWith("check:")) return undefined;
  const node = spec.nodes.find((n) => n.slug === from);
  if (node === undefined || node.join !== undefined) return undefined;
  const index = checkIndexOf(node, failure.check_id);
  if (index === undefined) return undefined;
  return { node: from, check_id: failure.check_id, index, attempt: run.attempt, suspended: false };
}

/** The checks the run's pauses let a person override now. */
export function overrideTargets(state: RunState, spec: PipelineSpec): string[] {
  const found: string[] = [];
  for (const pause of state.pauses) {
    const target = overrideTargetOf(pause, state, spec);
    if (target !== undefined && !found.includes(target.check_id)) found.push(target.check_id);
  }
  return found;
}

/** What an override does, once it is allowed. */
export type OverridePlan =
  | ({ at: "pause"; pause: Pause } & OverrideTarget)
  | {
      at: "gate";
      /** The gate that waits. */
      gate: string;
      node: string;
      check_id: string;
      index: number;
      /** The attempt of the step the result is of. */
      attempt: number;
      /** The attempt of the gate's visit. */
      gate_attempt: number;
    };

/**
 * What the person saw when they asked to override (TASK-S8RK): where the run waited and the attempt whose result it
 * was. An override is applied only while the run still waits there for that attempt; otherwise it is refused
 * (`OVERRIDE_STALE`), so a confirmation never waives a failure the person was not shown.
 */
export interface OverridePin {
  at: "pause" | "gate";
  /** The attempt of the step whose result is overridden. */
  attempt: number;
  /** At a pause: its reason. */
  pause?: string;
  /** At a gate: the gate and the attempt of its visit. */
  gate?: string;
  gate_attempt?: number;
}

/** The pin of a plan: what a host shows the person, and gives back with the override. */
export function overridePinOf(plan: OverridePlan): OverridePin {
  return plan.at === "pause"
    ? { at: "pause", attempt: plan.attempt, pause: plan.pause.reason }
    : { at: "gate", attempt: plan.attempt, gate: plan.gate, gate_attempt: plan.gate_attempt };
}

/** Why `plan` is not the override the person saw (`pin`), or undefined when it is. */
export function staleOverride(plan: OverridePlan, pin: OverridePin): KodelError | undefined {
  const now = overridePinOf(plan);
  const same =
    now.at === pin.at &&
    now.attempt === pin.attempt &&
    now.pause === pin.pause &&
    now.gate === pin.gate &&
    (pin.gate_attempt === undefined || now.gate_attempt === pin.gate_attempt);
  if (same) return undefined;
  const where = (p: OverridePin) =>
    p.at === "pause"
      ? `a ${p.pause ?? ""} pause after attempt ${p.attempt}`
      : `the gate "${p.gate ?? ""}" with the result of attempt ${p.attempt}`;
  return new KodelError(
    "OVERRIDE_STALE",
    `the run moved on since you looked: you saw ${where(pin)}, it now waits at ${where(now)}; look again`,
  );
}

const refuse = (message: string, valid?: string[]) =>
  new KodelError(
    "INVALID_ARGUMENTS",
    message,
    valid === undefined ? undefined : [{ field: "check", valid }],
  );

/**
 * Whether a person may override `checkId` now, and how: the failed check a pause names (`overrideTargetOf`), or, while
 * a gate waits, a check of a step that ran (the host says whether its result is one an approval would go past).
 */
export function planOverride(
  state: RunState,
  spec: PipelineSpec,
  checkId: string,
): { ok: true; plan: OverridePlan } | { ok: false; error: KodelError } {
  if (state.status !== "running" && state.status !== "paused") {
    return { ok: false, error: new KodelError("NODE_NOT_RUNNING", `the run is ${state.status}`) };
  }
  const targets = overrideTargets(state, spec);
  for (const pause of state.pauses) {
    const target = overrideTargetOf(pause, state, spec);
    if (target?.check_id === checkId) return { ok: true, plan: { at: "pause", pause, ...target } };
  }
  const gate = state.active.find((v) => v.phase === "human");
  if (gate === undefined) {
    if (state.pauses.length === 0) {
      return {
        ok: false,
        error: refuse(
          "the run waits at no pause or gate; a check is overridden only where the run waits for you",
        ),
      };
    }
    return {
      ok: false,
      error: refuse(
        targets.length === 0
          ? state.pauses.some((p) => p.reason === "restarts")
            ? "no check failed: the run paused because its work kept restarting; resume it or skip the step"
            : "no check of the step the run is paused at failed; resume the run or skip the step"
          : `"${checkId}" is not the check the run is paused at (it can override ${targets.map((t) => `"${t}"`).join(", ")})`,
        targets,
      ),
    };
  }
  const node = checkNodeOf(spec, checkId);
  const index = node === undefined ? undefined : checkIndexOf(node, checkId);
  if (node === undefined || index === undefined) {
    return { ok: false, error: refuse(`the pipeline has no check "${checkId}"`) };
  }
  const run = state.nodes[node.slug];
  if (run === undefined || run.attempt === 0) {
    return {
      ok: false,
      error: refuse(`"${node.slug}" has not run; there is no result to override`),
    };
  }
  return {
    ok: true,
    plan: {
      at: "gate",
      gate: gate.node,
      node: node.slug,
      check_id: checkId,
      index,
      attempt: run.attempt,
      gate_attempt: gate.attempt,
    },
  };
}

/** The reason of an override as it is kept: trimmed, not empty, not too long, and with no credential in it. */
export function overrideReason(text: string): string {
  const reason = text.trim();
  if (reason === "") throw refuse("say why the check is overridden (--reason)");
  if (reason.length > MAX_OVERRIDE_REASON) {
    throw refuse(`the reason is ${reason.length} characters long; at most ${MAX_OVERRIDE_REASON}`);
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
