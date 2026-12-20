import { describe, expect, test } from "bun:test";
import { defaultRegistry, editPipelineText, parsePipeline } from "@kodel-ai/pipeline-core";
import { layoutPipeline, stageBands } from "../../ui/src/pipelines-model";
import { specView } from "../src/web/pipelines";

const STAGED = [
  "name: feature",
  "owner: lead",
  "stages:",
  "  - { id: plan, name: Plan, owner: analyst }",
  "  - { id: dev, owner: developer }",
  "nodes:",
  "  - slug: plan",
  "    stage: plan",
  "    kind: agent",
  "    prompt: plan it",
  "  - slug: plan-approval",
  "    stage: plan",
  "    kind: human",
  "    prompt: ok?",
  "  - slug: impl",
  "    stage: dev",
  "    kind: agent",
  "    prompt: write it",
  "edges:",
  "  - { from: plan, to: plan-approval }",
  "  - { from: plan-approval, to: impl, when: approved }",
  "  - { from: plan-approval, to: plan, when: rejected }",
  "",
].join("\n");

const view = (text: string) => specView(parsePipeline(text), { registry: defaultRegistry() });

describe("F2: stages in the window", () => {
  test("f2_5_diagram_has_a_band_for_each_stage", () => {
    const spec = view(STAGED);
    expect(stageBands(spec, layoutPipeline(spec))).toEqual([
      { stage: "plan", label: "Plan", owner: ["analyst"], from: 0, to: 1 },
      { stage: "dev", label: "dev", owner: ["developer"], from: 2, to: 2 },
    ]);
  });

  test("f2_5_diagram_of_a_plain_pipeline_has_no_bands", () => {
    const plain = view(
      ["name: plain", "nodes:", "  - { slug: a, kind: agent, prompt: a }", ""].join("\n"),
    );
    expect(stageBands(plain, layoutPipeline(plain))).toEqual([]);
  });

  test("f2_5_a_step_added_in_the_window_is_in_the_stage_of_the_step_before", () => {
    const text = editPipelineText(STAGED, [
      { op: "add_step", after: "plan-approval", slug: "spec", kind: "agent" },
    ]);
    const spec = parsePipeline(text);
    expect(spec.nodes.find((n) => n.slug === "spec")?.stage).toBe("plan");
  });

  test("f2_5_the_stage_and_owner_of_a_step_are_set_in_the_form", () => {
    const moved = editPipelineText(STAGED, [
      { op: "set", path: ["nodes", 1, "stage"], value: "dev" },
      { op: "set", path: ["nodes", 2, "owner"], value: ["lead", "qa"] },
    ]);
    const spec = parsePipeline(moved);
    expect(spec.nodes.find((n) => n.slug === "plan-approval")?.stage).toBe("dev");
    expect(spec.nodes.find((n) => n.slug === "impl")?.owner).toEqual(["lead", "qa"]);
  });
});
