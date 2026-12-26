import { describe, expect, test } from "bun:test";
import {
  checkRoles,
  type Decider,
  decide,
  type EngineOptions,
  type GroupApproval,
  isDecider,
  KodelError,
  namesOwnership,
  type PipelineSpec,
  parsePipeline,
  type RunEvent,
  type RunState,
  requiredRoles,
  V3_CAPABILITIES,
} from "../src";

const doc = (...lines: string[]) => `${lines.join("\n")}\n`;

/** Plan (analysts), development with a lead's review gate (developers), QA. */
const STAGED = parsePipeline(
  doc(
    "name: feature",
    "owner: lead",
    "stages:",
    "  - { id: plan, owner: analyst }",
    "  - { id: dev, owner: developer }",
    "nodes:",
    "  - { slug: plan, stage: plan, kind: agent, prompt: plan it }",
    "  - { slug: plan-approval, stage: plan, kind: human, prompt: ok? }",
    "  - { slug: impl, stage: dev, kind: agent, prompt: write it }",
    "  - { slug: code-review, stage: dev, owner: lead, kind: human, prompt: reviewed? }",
    "edges:",
    "  - { from: plan, to: plan-approval }",
    "  - { from: plan-approval, to: impl, when: approved }",
    "  - { from: plan-approval, to: plan, when: rejected }",
    "  - { from: impl, to: code-review }",
    "  - { from: code-review, to: impl, when: rejected }",
  ),
);

const UNOWNED = parsePipeline(
  doc(
    "name: plain",
    "nodes:",
    "  - { slug: plan, kind: agent, prompt: plan it }",
    "  - { slug: plan-approval, kind: human, prompt: ok? }",
    "edges:",
    "  - { from: plan, to: plan-approval }",
    "  - { from: plan-approval, to: plan, when: rejected }",
  ),
);

/** A run of `spec` driven by events; every step must be accepted unless `expectRefusal` is used. */
function runOf(spec: PipelineSpec, options: EngineOptions = {}) {
  let state: RunState | undefined;
  const journal: Record<string, unknown>[] = [];
  const apply = (event: RunEvent) => {
    const result = decide(spec, state, event, 0, options);
    if (!result.ok) return result.error;
    state = result.state;
    journal.push(...(result.journal as Record<string, unknown>[]));
    return undefined;
  };
  const step = (event: RunEvent) => {
    const error = apply(event);
    if (error !== undefined) throw error;
  };
  step({ type: "start", runId: "r", task: "t", specHash: "h" });
  return {
    apply,
    step,
    journal,
    get state() {
      return state as RunState;
    },
  };
}

const at = (via: Decider["via"], roles?: Decider["roles"], extra: Partial<Decider> = {}) => ({
  via,
  by: "user-1",
  ...(roles === undefined ? {} : { roles }),
  ...extra,
});

const gate = (source?: Decider): RunEvent => ({
  type: "human_decided",
  node: "plan-approval",
  attempt: 1,
  decision: "approved",
  ...(source === undefined ? {} : { source }),
});

describe("F2: who may act on a run", () => {
  test("f2_2_gate_decided_by_its_stage_owner_journals_the_role", () => {
    const run = runOf(STAGED);
    run.step({ type: "agent_completed", node: "plan", attempt: 1 });
    run.step(gate(at("server", ["analyst", "qa"])));
    const record = run.journal.find((r) => r.event === "gate_decided");
    expect(record?.role).toBe("analyst");
    expect(record?.as).toBe("owner");
    expect(record?.decider).toBe("user-1");
  });

  test("f2_2_gate_refused_without_its_owner_role", () => {
    const run = runOf(STAGED);
    run.step({ type: "agent_completed", node: "plan", attempt: 1 });
    const error = run.apply(gate(at("server", ["developer"])));
    expect(error).toBeInstanceOf(KodelError);
    expect(error?.code).toBe("ROLE_REQUIRED");
    expect(error?.details).toEqual({ required_roles: ["analyst"] });
    expect(run.state.active.map((v) => v.phase)).toEqual(["human"]);
  });

  test("f2_2_event_with_no_roles_is_refused_where_an_owner_is_named", () => {
    const run = runOf(STAGED);
    run.step({ type: "agent_completed", node: "plan", attempt: 1 });
    expect(run.apply(gate(at("server")))?.code).toBe("ROLE_REQUIRED");
    expect(run.apply(gate())?.code).toBe("ROLE_REQUIRED");
  });

  test("f2_2_node_host_holds_every_role", () => {
    const run = runOf(STAGED, { personRoles: "all" });
    run.step({ type: "agent_completed", node: "plan", attempt: 1 });
    run.step(gate(at("web")));
    const record = run.journal.find((r) => r.event === "gate_decided");
    expect(record?.role).toBeUndefined();
    expect(record?.as).toBeUndefined();
  });

  test("f2_2_pipeline_without_owners_asks_no_role", () => {
    const run = runOf(UNOWNED);
    run.step({ type: "agent_completed", node: "plan", attempt: 1 });
    run.step(gate(at("server")));
    expect(run.journal.find((r) => r.event === "gate_decided")?.role).toBeUndefined();
  });

  test("f2_2_node_owner_wins_over_stage_owner", () => {
    const run = runOf(STAGED);
    run.step({ type: "agent_completed", node: "plan", attempt: 1 });
    run.step(gate(at("server", ["analyst"])));
    run.step({ type: "agent_completed", node: "impl", attempt: 1 });
    const review = (roles: string[]): RunEvent => ({
      type: "human_decided",
      node: "code-review",
      attempt: 1,
      decision: "rejected",
      reason: "no",
      source: at("server", roles),
    });
    expect(run.apply(review(["developer"]))?.code).toBe("ROLE_REQUIRED");
    run.step(review(["lead"]));
  });

  test("f2_2_pipeline_owner_acts_for_a_stage_only_by_host_policy", () => {
    const run = runOf(STAGED);
    run.step({ type: "agent_completed", node: "plan", attempt: 1 });
    expect(run.apply(gate(at("server", ["lead"])))?.code).toBe("ROLE_REQUIRED");
    run.step(gate(at("server", ["lead"], { pipelineOwnerActs: true })));
    const record = run.journal.find((r) => r.event === "gate_decided");
    expect(record?.role).toBe("lead");
    expect(record?.as).toBe("pipeline_owner_override");
  });

  test("f2_2_agent_decides_with_the_roles_of_its_person", () => {
    const run = runOf(STAGED);
    run.step({ type: "agent_completed", node: "plan", attempt: 1 });
    const byAgent = (roles: string[]): RunEvent => ({
      type: "human_decided",
      node: "plan-approval",
      attempt: 1,
      decision: "approved",
      byAgent: { instruction: "approve it", roles },
    });
    expect(run.apply(byAgent(["developer"]))?.code).toBe("ROLE_REQUIRED");
    run.step(byAgent(["analyst"]));
    const record = run.journal.find((r) => r.event === "gate_decided");
    expect(record?.decided_by).toBe("agent");
    expect(record?.role).toBe("analyst");
  });

  test("f2_2_cancel_belongs_to_the_current_stage_or_the_pipeline_owner", () => {
    const cancel = (roles: string[]): RunEvent => ({
      type: "cancel",
      reason: "not needed",
      source: at("server", roles),
    });
    const run = runOf(STAGED);
    run.step({ type: "agent_completed", node: "plan", attempt: 1 });
    expect(run.apply(cancel(["developer"]))?.code).toBe("ROLE_REQUIRED");
    run.step(cancel(["analyst"]));
    expect(run.state.status).toBe("canceled");
    const again = runOf(STAGED);
    again.step(cancel(["lead"]));
    expect(again.journal.find((r) => r.event === "run_finished")?.role).toBe("lead");
  });

  test("f2_2_required_roles_of_person_events", () => {
    const run = runOf(STAGED);
    run.step({ type: "agent_completed", node: "plan", attempt: 1 });
    const state = run.state;
    expect(requiredRoles(STAGED, state, gate())).toEqual([
      { key: "node:plan-approval", roles: ["analyst"] },
    ]);
    expect(requiredRoles(STAGED, state, { type: "stop_after_step" })).toEqual([
      { key: "run", roles: ["lead", "analyst"] },
    ]);
    expect(requiredRoles(STAGED, state, { type: "acknowledge" })).toEqual([
      { key: "pipeline", roles: ["lead"] },
    ]);
    expect(
      requiredRoles(STAGED, state, {
        type: "rerun_requested",
        node: "plan-approval",
        items: [{ node: "plan" }, { node: "plan" }],
      }),
    ).toEqual([
      { key: "node:plan-approval", roles: ["analyst"] },
      { key: "node:plan", roles: ["analyst"] },
    ]);
    expect(requiredRoles(STAGED, state, { type: "tick" })).toBeUndefined();
  });

  test("f2_2_every_group_must_match", () => {
    const run = runOf(STAGED);
    run.step({ type: "agent_completed", node: "plan", attempt: 1 });
    const two = {
      ...run.state,
    };
    const spec = parsePipeline(
      doc(
        "name: two",
        "nodes:",
        "  - { slug: a, kind: agent, prompt: a, owner: developer }",
        "  - { slug: g, kind: human, prompt: ok?, owner: lead }",
        "edges:",
        "  - { from: a, to: g }",
        "  - { from: g, to: a, when: rejected }",
      ),
    );
    const event: RunEvent = {
      type: "rerun_requested",
      node: "g",
      items: [{ node: "a" }],
      source: at("server", ["lead"]),
    };
    const refused = checkRoles(spec, two, event);
    expect(refused.ok).toBe(false);
    const both = checkRoles(spec, two, {
      ...event,
      source: at("server", ["developer", "lead"]),
    });
    expect(both).toEqual({
      ok: true,
      grant: { role: "lead", roles: ["lead", "developer"], as: "owner" },
    });
  });

  test("f2_2_decider_roles_are_validated", () => {
    expect(isDecider({ via: "server", roles: ["qa"] })).toBe(true);
    expect(isDecider({ via: "server", roles: "all" })).toBe(true);
    expect(isDecider({ via: "server", roles: "qa" })).toBe(false);
    expect(isDecider({ via: "server", roles: [1] })).toBe(false);
    expect(isDecider({ via: "server", pipelineOwnerActs: "yes" })).toBe(false);
  });

  test("f2_2_skip_mark_keeps_no_roles_in_state", () => {
    const run = runOf(STAGED);
    run.step({
      type: "skip_mark",
      node: "impl",
      reason: "done by hand",
      source: at("server", ["developer"]),
    });
    expect(run.state.skipMarks?.[0]?.via).toEqual({ via: "server", by: "user-1" });
  });
  test("f2_2_every_person_event_names_its_roles", () => {
    const run = runOf(STAGED);
    run.step({ type: "agent_completed", node: "plan", attempt: 1 });
    const person: RunEvent[] = [
      gate(),
      { type: "question_answered", node: "plan", question: "q1", answers: [] },
      { type: "resume" },
      { type: "skip", node: "plan", reason: "r" },
      { type: "skip_mark", node: "impl", reason: "r" },
      { type: "skip_clear", node: "impl" },
      { type: "stop_after_step" },
      { type: "intervene", reason: "r" },
      { type: "intervention_end" },
      { type: "override_check", check: "plan.0", reason: "r" },
      { type: "rerun_requested", node: "plan-approval", items: [] },
      { type: "cancel" },
      { type: "acknowledge" },
      { type: "task_linked", task: "T-1", by: "person" },
    ];
    for (const event of person) {
      expect([event.type, requiredRoles(STAGED, run.state, event)]).not.toEqual([
        event.type,
        undefined,
      ]);
    }
  });

  test("f2_2_stages_are_a_feature_of_the_run_format", () => {
    expect(V3_CAPABILITIES.pipelineFeatures).toContain("stages");
    expect(namesOwnership(STAGED)).toBe(true);
    expect(namesOwnership(UNOWNED)).toBe(false);
  });
  test("f2_3_run_change_needs_every_group_it_touches", () => {
    const after = parsePipeline(
      doc(
        "name: feature",
        "owner: lead",
        "stages:",
        "  - { id: plan, owner: analyst }",
        "  - { id: dev, owner: developer }",
        "nodes:",
        "  - { slug: plan, stage: plan, kind: agent, prompt: plan it well }",
        "  - { slug: plan-approval, stage: plan, kind: human, prompt: ok? }",
        "  - { slug: impl, stage: dev, kind: agent, prompt: write it well }",
        "  - { slug: code-review, stage: dev, owner: lead, kind: human, prompt: reviewed? }",
        "edges:",
        "  - { from: plan, to: plan-approval }",
        "  - { from: plan-approval, to: impl, when: approved }",
        "  - { from: plan-approval, to: plan, when: rejected }",
        "  - { from: impl, to: code-review }",
        "  - { from: code-review, to: impl, when: rejected }",
      ),
    );
    const run = runOf(STAGED);
    const accept = (decider: Decider, approvals: GroupApproval[] = []): RunEvent => ({
      type: "pipeline_accepted",
      from: "h",
      to: "h2",
      source: "file",
      before: STAGED,
      decider,
      approvals,
    });
    const tryAccept = (event: RunEvent) => decide(after, run.state, event, 0, {});
    const refused = tryAccept(accept(at("server", ["analyst"])));
    expect(refused.ok ? undefined : refused.error.code).toBe("ROLE_REQUIRED");
    const developer: GroupApproval = {
      group: "stage:dev",
      role: "developer",
      via: "server",
      by: "user-2",
      at: 1,
      base_hash: "h",
      change_hash: "h2",
    };
    const stale = tryAccept(
      accept(at("server", ["analyst"]), [{ ...developer, change_hash: "h1" }]),
    );
    expect(stale.ok).toBe(false);
    const done = tryAccept(accept(at("server", ["analyst"]), [developer]));
    if (!done.ok) throw done.error;
    const record = done.journal.find((r) => r.event === "pipeline_accepted");
    expect(record?.role).toBe("analyst");
    expect(record?.decided_via).toBe("server");
    expect(record?.approvals).toEqual([
      { group: "stage:dev", role: "developer", via: "server", by: "user-2", at: 1 },
    ]);
  });

  test("f2_3_owner_change_of_the_pipeline_needs_the_hosts_right", () => {
    const after = parsePipeline(
      doc(
        "name: feature",
        "owner: manager",
        "stages:",
        "  - { id: plan, owner: analyst }",
        "  - { id: dev, owner: developer }",
        "nodes:",
        "  - { slug: plan, stage: plan, kind: agent, prompt: plan it }",
        "  - { slug: plan-approval, stage: plan, kind: human, prompt: ok? }",
        "  - { slug: impl, stage: dev, kind: agent, prompt: write it }",
        "  - { slug: code-review, stage: dev, owner: lead, kind: human, prompt: reviewed? }",
        "edges:",
        "  - { from: plan, to: plan-approval }",
        "  - { from: plan-approval, to: impl, when: approved }",
        "  - { from: plan-approval, to: plan, when: rejected }",
        "  - { from: impl, to: code-review }",
        "  - { from: code-review, to: impl, when: rejected }",
      ),
    );
    const run = runOf(STAGED);
    const event = (decider: Decider): RunEvent => ({
      type: "pipeline_accepted",
      from: "h",
      to: "h2",
      source: "file",
      before: STAGED,
      decider,
    });
    const lead = decide(after, run.state, event(at("server", ["lead"])), 0, {});
    expect(lead.ok ? undefined : lead.error.details).toEqual({ required_roles: [], admin: true });
    const admin = decide(after, run.state, event(at("server", ["lead"], { admin: true })), 0, {});
    expect(admin.ok).toBe(true);
    const node = decide(after, run.state, event(at("cli")), 0, { personRoles: "all" });
    expect(node.ok).toBe(true);
  });
});
