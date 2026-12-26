import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  canonicalPipeline,
  changeRights,
  decide,
  diffNodes,
  diffPipelines,
  handoffsOf,
  ownersOf,
  type PipelineSpec,
  parsePipeline,
  type RunEvent,
  type RunState,
  stageOf,
  stagesOf,
  validatePipeline,
} from "../src";

const doc = (...lines: string[]) => `${lines.join("\n")}\n`;

/** Plan (analysts), development with a lead's review gate (developers), QA (testers). */
const STAGED = doc(
  "name: feature",
  "owner: lead",
  "stages:",
  "  - { id: plan, name: Analysis, owner: analyst }",
  "  - { id: dev, owner: developer }",
  "  - { id: qa, owner: [qa, lead] }",
  "nodes:",
  "  - { slug: plan, stage: plan, kind: agent, prompt: plan it }",
  "  - { slug: plan-approval, stage: plan, kind: human, prompt: ok? }",
  "  - { slug: impl, stage: dev, kind: agent, prompt: write it }",
  "  - { slug: code-review, stage: dev, owner: lead, kind: human, prompt: reviewed? }",
  "  - { slug: build, stage: dev, kind: command, command: make }",
  "  - { slug: manual-test, stage: qa, kind: human, prompt: works? }",
  "edges:",
  "  - { from: plan, to: plan-approval }",
  "  - { from: plan-approval, to: impl, when: approved }",
  "  - { from: plan-approval, to: plan, when: rejected }",
  "  - { from: impl, to: code-review }",
  "  - { from: code-review, to: build, when: approved }",
  "  - { from: code-review, to: impl, when: rejected }",
  "  - { from: build, to: impl, when: failed }",
  "  - { from: build, to: manual-test }",
  "  - { from: manual-test, to: impl, when: rejected }",
);

const spec = (text: string): PipelineSpec => parsePipeline(text);
const messages = (text: string) => {
  const result = validatePipeline(text);
  return result.ok ? [] : result.issues.map((i) => i.message);
};

describe("F2.1 the format of stages and owners", () => {
  test("f2_1_pipeline_without_stages_is_one_main_stage", () => {
    const plain = spec(
      doc(
        "name: p",
        "owner: lead",
        "nodes:",
        "  - { slug: a, kind: agent, prompt: x }",
        "  - { slug: g, kind: human, prompt: ok? }",
        "edges:",
        "  - { from: a, to: g }",
        "  - { from: g, to: a, when: rejected }",
      ),
    );
    expect(stagesOf(plain)).toEqual([{ id: "main", owner: ["lead"] }]);
    expect(stageOf(plain, "a")).toBe("main");
    expect(ownersOf(plain, "g")).toEqual(["lead"]);
    expect(handoffsOf(plain)).toEqual([]);
  });

  test("f2_1_no_owner_anywhere_names_nobody", () => {
    const plain = spec(doc("name: p", "nodes:", "  - { slug: a, kind: agent, prompt: x }"));
    expect(plain.owner).toBeUndefined();
    expect(ownersOf(plain, "a")).toEqual([]);
  });

  test("f2_1_stages_and_owners_are_read", () => {
    const s = spec(STAGED);
    expect(s.owner).toEqual(["lead"]);
    expect(stagesOf(s)).toEqual([
      { id: "plan", name: "Analysis", owner: ["analyst"] },
      { id: "dev", owner: ["developer"] },
      { id: "qa", owner: ["qa", "lead"] },
    ]);
    expect(ownersOf(s, "impl")).toEqual(["developer"]);
    expect(ownersOf(s, "manual-test")).toEqual(["qa", "lead"]);
  });

  test("f2_1_node_owner_overrides_stage_owner", () => {
    const s = spec(STAGED);
    expect(stageOf(s, "code-review")).toBe("dev");
    expect(ownersOf(s, "code-review")).toEqual(["lead"]);
  });

  test("f2_1_stage_without_owner_takes_the_pipeline_owner", () => {
    const s = spec(STAGED.replace("  - { id: dev, owner: developer }", "  - { id: dev }"));
    expect(ownersOf(s, "impl")).toEqual(["lead"]);
  });

  test("f2_1_handoffs_are_the_edges_between_stages", () => {
    expect(handoffsOf(spec(STAGED)).map((e) => `${e.from}>${e.to}`)).toEqual([
      "plan-approval>impl",
      "build>manual-test",
      "manual-test>impl",
    ]);
  });

  test("f2_1_stage_required_on_every_node_when_stages_declared", () => {
    expect(messages(STAGED.replace("{ slug: build, stage: dev,", "{ slug: build,"))).toContain(
      'node "build" has no stage; with stages declared every node names its stage',
    );
  });

  test("f2_1_stage_refused_without_stages", () => {
    const text = doc("name: p", "nodes:", "  - { slug: a, stage: dev, kind: agent, prompt: x }");
    expect(messages(text)[0]).toContain("declares no stages");
  });

  test("f2_1_unknown_stage_refused_at_its_line", () => {
    const result = validatePipeline(
      STAGED.replace("{ slug: build, stage: dev,", "{ slug: build, stage: ops,"),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const issue = result.issues.find((i) => i.message.includes('unknown stage "ops"'));
    expect(issue?.line).toBe(12);
  });

  test("f2_1_empty_stage_refused", () => {
    const text = STAGED.replace(
      "  - { id: qa, owner: [qa, lead] }",
      "  - { id: qa, owner: [qa, lead] }\n  - { id: docs }",
    );
    expect(messages(text)).toContain('stage "docs" has no node');
  });

  test("f2_1_duplicate_and_reserved_stage_ids_refused", () => {
    expect(messages(STAGED.replace("{ id: qa,", "{ id: dev,"))).toContain(
      'duplicate stage id "dev"',
    );
    expect(messages(STAGED.replace("{ id: qa,", "{ id: main,")).join("\n")).toContain(
      'stage id "main" is the one stage',
    );
  });

  test("f2_1_stage_ids_separate_from_node_slugs", () => {
    // The stage `plan` and the node `plan` live side by side.
    expect(validatePipeline(STAGED).ok).toBe(true);
  });

  test("f2_1_role_names_are_slugs", () => {
    expect(messages(STAGED.replace("owner: analyst", "owner: Analyst")).join("\n")).toContain(
      "a role is lowercase letters",
    );
    expect(messages(STAGED.replace("owner: analyst", "owner: []")).length).toBeGreaterThan(0);
  });

  test("f2_1_fork_branches_in_different_stages_valid", () => {
    const text = doc(
      "name: p",
      "stages:",
      "  - { id: dev, owner: developer }",
      "  - { id: qa, owner: qa }",
      "  - { id: docs, owner: writer }",
      "nodes:",
      "  - { slug: impl, stage: dev, kind: agent, prompt: x }",
      "  - { slug: e2e, stage: qa, kind: agent, prompt: test it }",
      "  - { slug: docs, stage: docs, kind: agent, prompt: write docs }",
      "  - { slug: done, stage: dev, kind: agent, prompt: wrap up, join: all }",
      "edges:",
      "  - { from: impl, to: e2e }",
      "  - { from: impl, to: docs }",
      "  - { from: e2e, to: done }",
      "  - { from: docs, to: done }",
    );
    expect(messages(text)).toEqual([]);
  });

  test("f2_1_feature_example_with_stages_validates", () => {
    const text = readFileSync(
      new URL("../../../examples/pipelines/feature.yaml", import.meta.url),
      "utf8",
    );
    const s = spec(text);
    expect(s.stages?.map((st) => st.id)).toEqual(["plan", "dev", "qa", "docs"]);
  });
});

describe("F2.5 a change of the pipeline names the roles that approve it", () => {
  const before = spec(STAGED);
  const keys = (after: string) => changeRights(before, spec(after)).groups.map((g) => g.key);

  test("f2_5_node_change_touches_its_stage", () => {
    const r = changeRights(
      before,
      spec(STAGED.replace("prompt: write it", "prompt: write it well")),
    );
    expect(r).toMatchObject({ stages: ["dev"], structure: false, admin: false });
    expect(r.groups).toEqual([{ key: "stage:dev", roles: ["developer"] }]);
  });

  test("f2_5_node_owner_required_to_change_or_remove_its_node", () => {
    expect(keys(STAGED.replace("prompt: reviewed?", "prompt: reviewed well?"))).toEqual([
      "node:code-review",
    ]);
    const removed = STAGED.replace(
      "  - { slug: code-review, stage: dev, owner: lead, kind: human, prompt: reviewed? }\n",
      "",
    )
      .replace("  - { from: impl, to: code-review }\n", "  - { from: impl, to: build }\n")
      .replace("  - { from: code-review, to: build, when: approved }\n", "")
      .replace("  - { from: code-review, to: impl, when: rejected }\n", "");
    expect(keys(removed)).toContain("node:code-review");
    expect(keys(removed)).toContain("stage:dev");
  });

  test("f2_5_edge_into_owned_node_needs_its_owner", () => {
    const after = STAGED.replace(
      "  - { from: build, to: impl, when: failed }",
      "  - { from: build, to: code-review, when: failed }",
    );
    expect(keys(after)).toEqual(["stage:dev", "node:code-review"]);
  });

  test("f2_5_bypass_of_owned_gate_needs_its_owner", () => {
    // Developers give their own step an outcome that goes on to the build: both ends are theirs, and no edge of the
    // lead's gate changes, but the gate no longer stands in front of the build.
    const after = STAGED.replace(
      "prompt: write it }",
      "prompt: write it, outcomes: [trivial] }",
    ).replace(
      "  - { from: impl, to: code-review }",
      "  - { from: impl, to: code-review }\n  - { from: impl, to: build, when: trivial }",
    );
    expect(keys(after)).toEqual(["stage:dev", "node:code-review"]);
    expect(keys(after)).toContain("node:code-review");
  });

  test("f2_5_cross_stage_edge_is_structure", () => {
    const r = changeRights(
      before,
      spec(
        STAGED.replace(
          "  - { from: manual-test, to: impl, when: rejected }",
          "  - { from: manual-test, to: build, when: rejected }",
        ),
      ),
    );
    expect(r.structure).toBe(true);
    expect(r.groups.map((g) => g.key)).toEqual(["pipeline", "stage:dev", "stage:qa"]);
  });

  test("f2_5_moving_node_between_stages_is_structure", () => {
    const r = changeRights(
      before,
      spec(STAGED.replace("{ slug: build, stage: dev,", "{ slug: build, stage: qa,")),
    );
    expect(r.structure).toBe(true);
    expect(r.groups.map((g) => g.key)).toEqual(["pipeline", "stage:dev", "stage:qa"]);
  });

  test("f2_5_owner_change_needs_losing_owner", () => {
    const r = changeRights(before, spec(STAGED.replace("owner: [qa, lead]", "owner: lead")));
    expect(r.groups).toEqual([
      { key: "pipeline", roles: ["lead"] },
      { key: "stage:qa", roles: ["qa", "lead"] },
    ]);
  });

  test("f2_5_setting_node_owner_is_structure", () => {
    const r = changeRights(
      before,
      spec(
        STAGED.replace("{ slug: build, stage: dev,", "{ slug: build, stage: dev, owner: devops,"),
      ),
    );
    expect(r.structure).toBe(true);
    expect(r.groups.map((g) => g.key)).toEqual(["pipeline", "stage:dev"]);
  });

  test("f2_5_pipeline_owner_change_needs_admin", () => {
    const r = changeRights(
      before,
      spec(STAGED.replace("owner: lead\nstages", "owner: analyst\nstages")),
    );
    expect(r.admin).toBe(true);
    expect(r.groups[0]).toEqual({ key: "pipeline", roles: ["lead"] });
  });

  test("f2_5_new_pipeline_needs_admin", () => {
    expect(changeRights(undefined, before)).toMatchObject({ admin: true, structure: true });
  });

  test("f2_5_rename_of_a_slug_touches_its_stage", () => {
    const r = changeRights(
      before,
      spec(
        STAGED.replaceAll("slug: build", "slug: compile")
          .replaceAll("to: build", "to: compile")
          .replaceAll("from: build", "from: compile"),
      ),
    );
    expect(r.groups.map((g) => g.key)).toContain("stage:dev");
    expect(r.structure).toBe(true); // its hand-off to QA is an edge between stages
  });

  test("f2_5_nothing_changed_needs_nobody", () => {
    expect(changeRights(before, spec(STAGED))).toEqual({
      stages: [],
      structure: false,
      admin: false,
      groups: [],
    });
  });

  test("f2_5_owner_change_is_a_change_of_the_pipeline", () => {
    const after = spec(STAGED.replace("owner: analyst", "owner: lead"));
    expect(canonicalPipeline(after)).not.toBe(canonicalPipeline(before));
    expect(
      diffNodes(
        before,
        spec(
          STAGED.replace("{ slug: build, stage: dev,", "{ slug: build, stage: dev, owner: devops,"),
        ),
      ),
    ).toEqual([{ slug: "build", changes: ["owner"] }]);
  });

  test("f2_5_finished_step_may_change_owner_in_a_run", () => {
    let state: RunState | undefined;
    const step = (event: RunEvent) => {
      const result = decide(before, state, event, 0, {
        fingerprint: (t) => `h(${t.length})`,
        personRoles: "all",
      });
      if (!result.ok) throw result.error;
      state = result.state;
    };
    step({ type: "start", runId: "r", task: "t", specHash: "h" });
    step({ type: "agent_completed", node: "plan", attempt: 1 });
    step({ type: "human_decided", node: "plan-approval", attempt: 1, decision: "approved" });
    const after = spec(
      STAGED.replace(
        "{ slug: plan-approval, stage: plan,",
        "{ slug: plan-approval, stage: plan, owner: lead,",
      ),
    );
    const diff = diffPipelines(before, after, state as RunState);
    expect(diff.refused).toBeUndefined();
    expect(diff.effects).toEqual([]);
  });
});
