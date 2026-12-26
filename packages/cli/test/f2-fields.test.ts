import { describe, expect, test } from "bun:test";
import {
  decide,
  defaultRegistry,
  nextStep,
  parsePipeline,
  type RunState,
} from "@kodel-ai/pipeline-core";
import { detailToRunView, type RunDetail } from "@kodel-ai/run-feed";
import { specView } from "../src/web/pipelines";

const doc = (...lines: string[]) => `${lines.join("\n")}\n`;

const STAGED = parsePipeline(
  doc(
    "name: feature",
    "owner: lead",
    "stages:",
    "  - { id: plan, name: Plan, owner: analyst }",
    "  - { id: dev, owner: developer }",
    "nodes:",
    "  - { slug: plan, stage: plan, kind: agent, prompt: plan it }",
    "  - { slug: plan-approval, stage: plan, kind: human, prompt: ok? }",
    "  - { slug: impl, stage: dev, kind: agent, prompt: write it }",
    "  - { slug: review, stage: dev, owner: [lead, qa], kind: human, prompt: reviewed? }",
    "edges:",
    "  - { from: plan, to: plan-approval }",
    "  - { from: plan-approval, to: impl, when: approved }",
    "  - { from: plan-approval, to: plan, when: rejected }",
    "  - { from: impl, to: review }",
    "  - { from: review, to: impl, when: rejected }",
  ),
);

function atGate(): RunState {
  let state: RunState | undefined;
  for (const event of [
    { type: "start" as const, runId: "r", task: "t", specHash: "h" },
    { type: "agent_completed" as const, node: "plan", attempt: 1 },
  ]) {
    const result = decide(STAGED, state, event, 0, {});
    if (!result.ok) throw result.error;
    state = result.state;
  }
  return state as RunState;
}

describe("F2: who decides, where a person and an agent read it", () => {
  test("f2_4_waiting_answer_names_the_stage_and_the_roles", () => {
    const step = nextStep(STAGED, atGate(), 0);
    if (!("waiting" in step)) throw new Error("not waiting");
    expect(step.waiting.stage).toBe("plan");
    expect(step.waiting.roles).toEqual(["analyst"]);
    expect(step.waiting.tell_the_person).toContain(
      'It is decided by the role "analyst" (stage "plan"); say so.',
    );
  });

  test("f2_4_waiting_answer_of_a_plain_pipeline_is_unchanged", () => {
    const plain = parsePipeline(
      doc(
        "name: plain",
        "nodes:",
        "  - { slug: a, kind: agent, prompt: a }",
        "  - { slug: g, kind: human, prompt: ok? }",
        "edges:",
        "  - { from: a, to: g }",
        "  - { from: g, to: a, when: rejected }",
      ),
    );
    let state: RunState | undefined;
    for (const event of [
      { type: "start" as const, runId: "r", task: "t", specHash: "h" },
      { type: "agent_completed" as const, node: "a", attempt: 1 },
    ]) {
      const result = decide(plain, state, event, 0, {});
      if (!result.ok) throw result.error;
      state = result.state;
    }
    const step = nextStep(plain, state as RunState, 0);
    if (!("waiting" in step)) throw new Error("not waiting");
    expect(step.waiting.stage).toBeUndefined();
    expect(step.waiting.roles).toBeUndefined();
  });

  test("f2_4_pipeline_view_carries_stages_owners_and_handoffs", () => {
    const view = specView(STAGED, { registry: defaultRegistry() });
    expect(view.owner).toEqual(["lead"]);
    expect(view.stages).toEqual([
      { id: "plan", name: "Plan", owner: ["analyst"] },
      { id: "dev", owner: ["developer"] },
    ]);
    expect(view.handoffs).toEqual([{ from: "plan-approval", to: "impl", when: "approved" }]);
    expect(view.nodes.find((n) => n.slug === "review")).toMatchObject({
      stage: "dev",
      owner: ["lead", "qa"],
    });
  });

  test("f2_4_run_view_steps_name_their_stage", () => {
    const detail: RunDetail = {
      id: "r",
      task_id: "t",
      status: "running",
      pipeline_slug: "feature",
      spec_snapshot: {
        nodes: [
          { slug: "plan", type: "agent", stage: "plan" },
          { slug: "impl", type: "agent", stage: "dev" },
        ],
        edges: [{ from: "plan", to: "impl" }],
        stages: [{ id: "plan", owner: ["analyst"] }, { id: "dev" }],
      },
      started_at: "2026-12-18T10:00:00Z",
      ended_at: null,
      nodes: [
        {
          node_slug: "plan",
          type: "agent",
          status: "running",
          outcome: null,
          attempt: 1,
          started_at: "2026-12-18T10:00:00Z",
        },
      ],
    };
    const view = detailToRunView(detail, { sessionId: null });
    expect(view.steps.map((s) => [s.slug, s.stage])).toEqual([
      ["plan", "plan"],
      ["impl", "dev"],
    ]);
    expect(view.stages).toEqual([
      { id: "plan", owner: ["analyst"] },
      { id: "dev", owner: [] },
    ]);
  });
});
