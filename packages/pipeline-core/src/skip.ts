/**
 * Skipping a step at a pause (TASK-S8RK): which step a pause lets a person skip, whether that step may be skipped,
 * and what later in the pipeline stands on it. Pure: the engine applies a skip with these rules, and a host shows
 * the same answer before the person confirms.
 */
import { KodelError } from "./errors";
import type { NodeSpec, PipelineSpec } from "./pipeline";
import { boundToOf, labelsOf, type Registry, routeLabel } from "./registry";
import type { Pause, RunState } from "./run";
import { secretShapeOf } from "./secret-fields";

/** The longest reason of a skip; a longer one is refused, not cut. */
export const MAX_SKIP_REASON = 2_000;

/**
 * The step a pause lets a person skip, or undefined when it lets them skip none:
 * - `consecutive`, `restarts`, `check_broken`: the step that paused (`pause.node`);
 * - `total`: the step whose route was held back (`blocked.from`), not the step out of attempts (`pause.node`);
 * - `stop`: the next step (`blocked.to`), or the open step set aside at the mark. A held-back fork names no single
 *   next step, and a route into a join enters a join.
 */
export function skipTargetOf(pause: Pause): string | undefined {
  switch (pause.reason) {
    case "consecutive":
    case "restarts":
    case "check_broken":
      return pause.node;
    case "total":
      return pause.blocked === undefined || pause.blocked.join !== undefined
        ? undefined
        : pause.blocked.from;
    case "stop":
      if (pause.blocked === undefined) return pause.node;
      if (pause.blocked.heads !== undefined || pause.blocked.join !== undefined) return undefined;
      return pause.blocked.to;
  }
}

/** What a skip does, once it is allowed: the pause it lifts and the label the step is routed by. */
export interface SkipPlan {
  node: string;
  pause: Pause;
  /** The step's first success label: the one its edge without a condition is taken on. */
  label: string;
  /** Where that edge leads. */
  next: string;
  /** The attempt the skip closes; absent for a step a `stop` pause skips before it was entered. */
  attempt?: number;
}

const refuse = (message: string, valid?: string[]) =>
  new KodelError(
    "INVALID_ARGUMENTS",
    message,
    valid === undefined ? undefined : [{ field: "node", valid }],
  );

/** The steps the run's pauses let a person skip now, whether or not each may be skipped. */
export function skipTargets(state: RunState): string[] {
  const found: string[] = [];
  for (const pause of state.pauses) {
    const target = skipTargetOf(pause);
    if (target !== undefined && !found.includes(target)) found.push(target);
  }
  return found;
}

/**
 * Whether a person may skip `slug` now, and how: a step a pause names (`skipTargetOf`) whose kind allows it, that
 * is no join, and that has exactly one edge for its first success label (the edge written without a condition).
 * A gate, a pull request, CI and a merge refuse by their kind; a step whose label forks or leads nowhere refuses.
 */
export function planSkip(
  state: RunState,
  spec: PipelineSpec,
  registry: Registry,
  slug: string,
): { ok: true; plan: SkipPlan } | { ok: false; error: KodelError } {
  if (state.status !== "running" && state.status !== "paused") {
    return { ok: false, error: new KodelError("NODE_NOT_RUNNING", `the run is ${state.status}`) };
  }
  const targets = skipTargets(state);
  const pause = state.pauses.find((p) => skipTargetOf(p) === slug);
  if (pause === undefined) {
    return {
      ok: false,
      error: refuse(
        targets.length === 0
          ? `no pause of the run lets a step be skipped; a step is skipped only where the run is paused`
          : `"${slug}" is not a step the run is paused at (it can skip ${targets.map((t) => `"${t}"`).join(", ")})`,
        targets,
      ),
    };
  }
  const node = spec.nodes.find((n) => n.slug === slug);
  if (node === undefined) {
    return { ok: false, error: refuse(`node "${slug}" is no longer in the pipeline`) };
  }
  const handler = registry.node(node.kind);
  if (handler === undefined || !handler.skippable) {
    return {
      ok: false,
      error: refuse(
        `a step of kind ${node.kind} cannot be skipped ("${slug}"): what follows stands on its outcome; resume the run or cancel it`,
      ),
    };
  }
  if (node.join !== undefined) {
    return {
      ok: false,
      error: refuse(
        `"${slug}" is where the branches of a fork meet and cannot be skipped; resume the run or cancel it`,
      ),
    };
  }
  const blocked = pause.blocked;
  if (
    pause.reason === "total" &&
    blocked !== undefined &&
    blocked.fork !== undefined &&
    state.nodes[blocked.from]?.fork?.id !== blocked.fork.id
  ) {
    return {
      ok: false,
      error: refuse(`"${slug}" has opened its branches already; resume the run instead`),
    };
  }
  const run = state.nodes[slug];
  if (pause.reason === "total" && run?.status === "passed") {
    return {
      ok: false,
      error: refuse(
        `"${slug}" passed; skipping it would take the same way again. Resume the run to give "${pause.node}" more attempts`,
      ),
    };
  }
  const success = labelsOf(registry, node)?.success[0] ?? "passed";
  const routed = routeLabel(registry, node, success, (l) =>
    spec.edges.some((e) => e.from === slug && e.when === l),
  );
  const matching = spec.edges.filter((e) => e.from === slug && e.when === routed);
  const edges = spec.firstDuplicateEdgeWins ? matching.slice(0, 1) : matching;
  if (edges.length >= 2) {
    return {
      ok: false,
      error: refuse(`"${slug}" opens a fork on "${success}" and cannot be skipped`),
    };
  }
  if (edges.length === 0) {
    return {
      ok: false,
      error: refuse(`"${slug}" has no edge for "${success}" to go on by, so it cannot be skipped`),
    };
  }
  const next = (edges[0] as { to: string }).to;
  const open = state.active.find((v) => v.node === slug);
  const attempt =
    open !== undefined
      ? open.attempt
      : run !== undefined &&
          run.attempt > 0 &&
          (pause.reason !== "stop" || blocked === undefined || blocked.from === slug)
        ? run.attempt
        : undefined;
  return {
    ok: true,
    plan: {
      node: slug,
      pause,
      label: success,
      next,
      ...(attempt === undefined ? {} : { attempt }),
    },
  };
}

/** The reason of a skip as it is kept: trimmed, not empty, not too long, and with no credential in it. */
export function skipReason(text: string): string {
  const reason = text.trim();
  if (reason === "") throw refuse("say why the step is skipped (--reason)");
  if (reason.length > MAX_SKIP_REASON) {
    throw refuse(`the reason is ${reason.length} characters long; at most ${MAX_SKIP_REASON}`);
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

/** What later in the pipeline stands on a step that is skipped: shown to the person before the skip. */
export interface SkipDependents {
  /** The attachments the step keeps with the run (its checks bound to an attachment): no new version comes. */
  attachments: string[];
  /** Later steps that name one of those attachments, or refer to the step itself, in their fields or checks. */
  readers: { node: string; reads: string[] }[];
}

/** Every string inside a JSON-like value. */
function stringsOf(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) stringsOf(item, out);
  else if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) stringsOf(item, out);
  }
  return out;
}

/** The steps reached from `slug` along the edges, in the order they are met, `slug` itself left out. */
function downstreamOf(spec: PipelineSpec, slug: string): NodeSpec[] {
  const seen = new Set<string>([slug]);
  const queue = [slug];
  const found: NodeSpec[] = [];
  while (queue.length > 0) {
    const from = queue.shift() as string;
    for (const edge of spec.edges) {
      if (edge.from !== from || seen.has(edge.to)) continue;
      seen.add(edge.to);
      queue.push(edge.to);
      const node = spec.nodes.find((n) => n.slug === edge.to);
      if (node !== undefined) found.push(node);
    }
  }
  return found;
}

/**
 * What stands on `slug` further on: the attachments its checks make it keep, and the later steps that read one of
 * them (by name, in any of their fields or their checks' fields) or name the step in a field that refers to another
 * node (`refersTo`). Words only: what a step does with them is its own, and a check that needs what was not made
 * fails as it would.
 */
export function skipDependents(
  spec: PipelineSpec,
  registry: Registry,
  slug: string,
): SkipDependents {
  const node = spec.nodes.find((n) => n.slug === slug);
  if (node === undefined) return { attachments: [], readers: [] };
  const attachments = node.checks
    .filter(
      (c) => boundToOf(registry, c.kind) === "attachment" && typeof c.params.name === "string",
    )
    .map((c) => c.params.name as string);
  const readers: SkipDependents["readers"] = [];
  for (const later of downstreamOf(spec, slug)) {
    const texts = [
      ...stringsOf(later.params),
      ...later.checks.flatMap((c) =>
        boundToOf(registry, c.kind) === "attachment" ? [] : stringsOf(c.params),
      ),
    ];
    const reads = attachments.filter((name) => texts.some((t) => t.includes(name)));
    for (const ref of registry.node(later.kind)?.refersTo?.(later.params) ?? []) {
      if (ref.slug === slug && !reads.includes(slug)) reads.push(slug);
    }
    if (reads.length > 0) readers.push({ node: later.slug, reads });
  }
  return { attachments: [...new Set(attachments)], readers };
}
