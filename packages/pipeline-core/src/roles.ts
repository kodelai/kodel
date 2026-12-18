/**
 * Who may act on a run (F2, `docs/pipelines.md`, "Stages and owners"): the roles a person's event needs, and the
 * check of the roles the host says the person holds. The engine never knows people: the host puts the roles of
 * whoever acted on the event (`Decider.roles`, `AgentDecision.roles`), or says that its people hold every role
 * (`EngineOptions.personRoles`, a node of one person), and the check runs in `decide`, under the run's lock, so
 * every path (a command, the node's API, a dialog, an agent the project lets decide) goes through it. Pure.
 */
import { pendingGroups } from "./approvals";
import { KodelError } from "./errors";
import { planOverride } from "./override";
import type { PipelineSpec } from "./pipeline";
import type { Registry } from "./registry";
import type { RunEvent, RunState } from "./run";
import { changeRights, ownersOf, type RoleGroup, stageOf, stageOwners } from "./stages";

/** The roles of whoever acted: `all` (a node, where every role is the one person) or the ones the host found. */
export type ActorRoles = "all" | readonly string[];

/** What the check let through, as the journal keeps it beside the decision. */
export interface RoleGrant {
  /** The role the person acted in: the one that matched the first group. */
  role: string;
  /** Every matched role, one per group, when the event needed more than one group. */
  roles?: string[];
  /** `pipeline_owner_override`: no role of a group matched, and the host lets the pipeline's owner act for it. */
  as: "owner" | "pipeline_owner_override";
}

const node = (spec: PipelineSpec, slug: string): RoleGroup => ({
  key: `node:${slug}`,
  roles: ownersOf(spec, slug),
});

const pipelineGroup = (spec: PipelineSpec): RoleGroup => ({
  key: "pipeline",
  roles: spec.owner ?? [],
});

/**
 * The group of the run as a whole (a stop, a cancel): the owners of the stages the run is in now, or the owner of
 * the pipeline. Any one of them may act.
 */
function runGroup(spec: PipelineSpec, state: RunState): RoleGroup {
  const roles = new Set<string>(spec.owner ?? []);
  const nodes = new Set<string>([
    ...state.active.map((v) => v.node),
    ...state.pauses.map((p) => p.node),
  ]);
  for (const slug of nodes) {
    for (const role of stageOwners(spec, stageOf(spec, slug))) roles.add(role);
  }
  return { key: "run", roles: [...roles] };
}

/** The group of one step, or of the run when the event does not say which step and the run has several. */
function stepOrRun(spec: PipelineSpec, state: RunState, slug: string | undefined): RoleGroup {
  if (slug !== undefined) return node(spec, slug);
  const open = [
    ...new Set([...state.pauses.map((p) => p.node), ...state.active.map((v) => v.node)]),
  ];
  return open.length === 1 && open[0] !== undefined ? node(spec, open[0]) : runGroup(spec, state);
}

/**
 * The role groups a person's event needs, every group required and any role of a group enough; `undefined` for an
 * event that is not a person's (the engine's own, a worker's). A group with no roles has no owner named: it asks
 * nothing. The change of a run's pipeline (`pipeline_accepted`, decided on the new version) needs the groups of
 * `changeRights` that no approval it carries covers yet.
 */
export function requiredRoles(
  spec: PipelineSpec,
  state: RunState,
  event: RunEvent,
  registry?: Registry,
): RoleGroup[] | undefined {
  switch (event.type) {
    case "pipeline_accepted":
      return pendingOf(spec, event, registry).groups;
    case "human_decided":
    case "question_answered":
    case "skip":
    case "skip_mark":
    case "skip_clear":
      return [node(spec, event.node)];
    case "resume":
    case "intervene":
    case "intervention_end":
      return [stepOrRun(spec, state, event.node)];
    case "stop_after_step":
    case "cancel":
      return [runGroup(spec, state)];
    case "acknowledge":
      return [pipelineGroup(spec)];
    case "task_linked":
      return event.by === "person" ? [pipelineGroup(spec)] : undefined;
    case "rerun_requested": {
      const slugs = [event.node, ...event.items.map((item) => item.node)];
      return [...new Set(slugs)].map((slug) => node(spec, slug));
    }
    case "override_check": {
      const planned = planOverride(state, spec, event.check);
      // A check the run cannot override is refused by the engine itself, with its own reason.
      if (!planned.ok) return [];
      const plan = planned.plan;
      if (plan.at === "gate" && plan.gate !== plan.node) {
        return [node(spec, plan.gate), node(spec, plan.node)];
      }
      return [node(spec, plan.node)];
    }
    default:
      return undefined;
  }
}

/** What is still to approve of a change of a run's pipeline, after the approvals the event carries. */
function pendingOf(
  spec: PipelineSpec,
  event: Extract<RunEvent, { type: "pipeline_accepted" }>,
  registry?: Registry,
) {
  return pendingGroups(changeRights(event.before, spec, registry), event.approvals ?? [], {
    base_hash: event.from,
    change_hash: event.to,
  });
}

interface ActorMarks {
  roles?: ActorRoles;
  pipelineOwnerActs?: boolean;
  admin?: boolean;
}

/** The marks of whoever acted, as the host put them on the event. */
function marksOf(event: RunEvent): ActorMarks | undefined {
  const e = event as { source?: unknown; byAgent?: ActorMarks; decider?: ActorMarks };
  if (e.byAgent !== undefined) return e.byAgent;
  if (event.type === "pipeline_accepted") return e.decider;
  return typeof e.source === "object" && e.source !== null ? (e.source as ActorMarks) : undefined;
}

const list = (roles: readonly string[]) => roles.map((r) => `"${r}"`).join(", ");

/** What a group is, for a refusal: `step "review"`, `the pipeline`, `the run`. */
function owned(key: string): string {
  if (key.startsWith("node:")) return `step "${key.slice(5)}"`;
  if (key.startsWith("stage:")) return `stage "${key.slice(6)}"`;
  return key === "run" ? "the run" : "the pipeline";
}

/**
 * Check the roles of a person's event: `undefined` when nothing is asked (not a person's event, no owner named, or
 * the person holds every role), a grant to journal, or `ROLE_REQUIRED` (fail closed: an event that needs a role and
 * carries none is refused). `fallback` is what the host says its people hold when the event names nothing.
 */
export function checkRoles(
  spec: PipelineSpec,
  state: RunState,
  event: RunEvent,
  fallback?: "all",
  registry?: Registry,
): { ok: true; grant?: RoleGrant } | { ok: false; error: KodelError } {
  const actor = marksOf(event)?.roles ?? fallback;
  // A change that names another owner of the whole pipeline needs the host's right besides its groups.
  if (
    event.type === "pipeline_accepted" &&
    pendingOf(spec, event, registry).admin &&
    actor !== "all" &&
    marksOf(event)?.admin !== true
  ) {
    return {
      ok: false,
      error: new KodelError(
        "ROLE_REQUIRED",
        "this change names another owner of the pipeline; it needs the right to administer the project",
        undefined,
        { required_roles: [], admin: true },
      ),
    };
  }
  const groups = (requiredRoles(spec, state, event, registry) ?? []).filter(
    (g) => g.roles.length > 0,
  );
  if (groups.length === 0) return { ok: true };
  if (actor === "all") return { ok: true };
  if (actor === undefined) {
    const first = groups[0] as RoleGroup;
    return {
      ok: false,
      error: new KodelError(
        "ROLE_REQUIRED",
        `${owned(first.key)} is owned by ${list(first.roles)}, and the host named no role of whoever acted`,
        undefined,
        { required_roles: first.roles },
      ),
    };
  }
  const held = new Set(actor);
  const admin =
    marksOf(event)?.pipelineOwnerActs === true
      ? (spec.owner ?? []).find((r) => held.has(r))
      : undefined;
  const matched: string[] = [];
  let asOwner = true;
  for (const group of groups) {
    const hit = group.roles.find((r) => held.has(r));
    if (hit !== undefined) {
      matched.push(hit);
      continue;
    }
    if (admin !== undefined) {
      matched.push(admin);
      asOwner = false;
      continue;
    }
    return {
      ok: false,
      error: new KodelError(
        "ROLE_REQUIRED",
        `${owned(group.key)} is owned by ${list(group.roles)}; you hold none of them`,
        undefined,
        { required_roles: group.roles },
      ),
    };
  }
  return {
    ok: true,
    grant: {
      role: matched[0] as string,
      ...(matched.length > 1 ? { roles: matched } : {}),
      as: asOwner ? "owner" : "pipeline_owner_override",
    },
  };
}
