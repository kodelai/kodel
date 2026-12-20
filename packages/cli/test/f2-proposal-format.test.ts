import { describe, expect, test } from "bun:test";
import { diffNodes, parsePipeline } from "@kodel-ai/pipeline-core";
import { formatProposal } from "../src/format";

const doc = (...lines: string[]) => `${lines.join("\n")}\n`;
const staged = (prompt: string) =>
  doc(
    "name: feature",
    "owner: lead",
    "stages:",
    "  - { id: plan, owner: analyst }",
    "  - { id: dev, owner: [developer, lead] }",
    "nodes:",
    "  - { slug: plan, stage: plan, kind: agent, prompt: plan it }",
    `  - { slug: impl, stage: dev, kind: agent, prompt: ${prompt} }`,
    "edges:",
    "  - { from: plan, to: impl }",
  );

const view = (before: string | undefined, after: string) => {
  const spec = parsePipeline(after);
  const current = before === undefined ? undefined : parsePipeline(before);
  return {
    record: {
      v: 1 as const,
      id: "p-1",
      name: "feature",
      kind: before === undefined ? ("new" as const) : ("change" as const),
      yaml: after,
      summary: "better",
      proposed_at: 1,
    },
    spec,
    ...(current === undefined ? {} : { current, changes: diffNodes(current, spec) }),
    commands: [],
    hash: "h",
    path: "/p/feature.yaml",
  };
};

describe("F2: a proposal says who approves it", () => {
  test("f2_3_show_names_the_groups_of_a_change", () => {
    const text = formatProposal(view(staged("write it"), staged("write it well")), (t) => t);
    expect(text).toContain(
      'Approved by: stage "dev" (developer or lead). On this node you hold every role; accepting approves them all.',
    );
  });

  test("f2_3_show_names_the_admin_right_of_a_new_pipeline", () => {
    const text = formatProposal(view(undefined, staged("write it")), (t) => t);
    expect(text).toContain("the right to administer the project");
  });

  test("f2_3_show_says_nothing_of_roles_where_none_is_named", () => {
    const plain = doc("name: plain", "nodes:", "  - { slug: a, kind: agent, prompt: a }");
    expect(formatProposal(view(undefined, plain), (t) => t)).not.toContain("Approved by");
  });
});
