/**
 * The reports of an agent step (`reports:`, PSCR-B): what the step keeps with the run as attachments, each with
 * its own skeleton and language. Only a recommendation: the step's text says what to keep and how, and nothing
 * holds the step for it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  canonicalPipeline,
  decide,
  defaultRegistry,
  nextStep,
  parsePipeline,
  type RunEvent,
  validatePipeline,
  withAttachmentKinds,
} from "../src";

const yaml = (lines: string[]) => `${lines.join("\n")}\n`;

const REPORTS = yaml([
  "name: p",
  "nodes:",
  "  - slug: plan",
  "    kind: agent",
  "    prompt: Plan {{task}}.",
  "    reports:",
  "      - name: plan.md",
  "        language: Russian, code in English",
  "        format: |",
  "          # <title>",
  "          ## TL;DR",
  "          Three to five lines.",
  "          ```",
  "          a block of the skeleton",
  "          ```",
  "      - name: risks.md",
  "        format: |",
  "          | Risk | Impact | What we do |",
  "      - name: shot.png",
  "    checks:",
  "      - { kind: command, command: verify }",
  "edges: []",
]);

const start = (task: string): RunEvent => ({ type: "start", runId: "r1", task, specHash: "h" });

function stepText(source: string, task = "the task"): string {
  const registry = defaultRegistry();
  const spec = parsePipeline(source, { registry });
  const begun = decide(spec, undefined, start(task), 0, { registry });
  if (!begun.ok) throw begun.error;
  const step = nextStep(spec, begun.state, 0, registry);
  if (!("node" in step)) throw new Error("expected a step");
  return step.node.prompt;
}

function issues(source: string): { path: string; message: string }[] {
  const result = validatePipeline(source);
  return result.ok
    ? []
    : result.issues.map((i) => ({ path: i.path.join("."), message: String(i.message) }));
}

const withReports = (reports: string, extra = "") =>
  yaml([
    "name: p",
    "nodes:",
    `  - { slug: plan, kind: agent, prompt: plan${extra}, reports: ${reports} }`,
    "edges: []",
  ]);

describe("pscr_b reports of an agent step", () => {
  test("pscr_b_reports_parse_without_checks", () => {
    const spec = parsePipeline(REPORTS);
    const node = spec.nodes[0];
    expect(node?.params.reports).toEqual([
      {
        name: "plan.md",
        language: "Russian, code in English",
        format: "# <title>\n## TL;DR\nThree to five lines.\n```\na block of the skeleton\n```\n",
      },
      { name: "risks.md", format: "| Risk | Impact | What we do |\n" },
      { name: "shot.png" },
    ]);
    // a recommendation only: no check is added for a report
    expect(node?.checks).toEqual([
      { kind: "command", on_fail: "failed", params: { command: "verify" } },
    ]);
    // read the same on a host that keeps attachments
    expect(parsePipeline(REPORTS, { registry: withAttachmentKinds(defaultRegistry()) })).toEqual(
      spec,
    );
  });

  test("pscr_b_reports_validation_names_the_field", () => {
    const cases: [string, string, string][] = [
      ["[]", "nodes.0.reports", "at least one report"],
      ["[{ format: x }]", "nodes.0.reports.0.name", "is required"],
      ["[{ name: PLAN.md }]", "nodes.0.reports.0.name", "a name is 1 to 64 characters"],
      ["[{ name: plan.pdf }]", "nodes.0.reports.0.name", "must end with one of"],
      ["[{ name: shot.png, format: x }]", "nodes.0.reports.0.format", "only for a text"],
      ["[{ name: shot.png, language: Russian }]", "nodes.0.reports.0.language", "only for a text"],
      ["[{ name: plan.md }, { name: plan.md }]", "nodes.0.reports.1.name", "listed twice"],
      ["[{ name: plan.md, min_lines: 3 }]", "nodes.0.reports.0.min_lines", "is not allowed"],
      ['[{ name: plan.md, format: "" }]', "nodes.0.reports.0.format", ""],
      ['[{ name: plan.md, format: "  " }]', "nodes.0.reports.0.format", "must not be blank"],
      ['[{ name: plan.md, language: " " }]', "nodes.0.reports.0.language", "must not be blank"],
      ['[{ name: plan.md, format: "{{ x }}" }]', "nodes.0.reports.0.format", "unknown placeholder"],
    ];
    for (const [reports, path, message] of cases) {
      const found = issues(withReports(reports));
      expect(found.length, reports).toBeGreaterThan(0);
      expect(
        found.some((i) => i.path === path && i.message.includes(message)),
        `${reports}: ${JSON.stringify(found)}`,
      ).toBe(true);
    }
    // a literal {{ is written \{{, as everywhere in a pipeline
    expect(issues(withReports('[{ name: plan.md, format: "a \\\\{{ b" }]'))).toEqual([]);
  });

  test("pscr_b_reports_refused_on_an_engine_step", () => {
    const found = issues(withReports("[{ name: plan.md }]", ", engine: codex"));
    expect(found.map((i) => i.message).join("; ")).toContain(
      "reports are not for a step with engine: its process cannot keep an attachment with the run",
    );
  });

  test("pscr_b_reports_block_reaches_the_step_text", () => {
    const text = stepText(REPORTS, "fix ````the```` thing");
    // the prompt first, then the block, then the checks' instructions
    expect(text.startsWith("Plan fix ````the```` thing.\n\nReports:")).toBe(true);
    expect(text).toContain("pipeline_attachment_write");
    expect(text).toContain("claim_token");
    expect(text).toContain('1. "plan.md", in Russian, code in English.');
    expect(text).toContain("the lines under a heading say what goes there");
    expect(text).toContain('2. "risks.md".');
    expect(text).toContain('3. "shot.png".');
    expect(text).toContain(
      "If you have no pipeline_attachment_write tool, say so in your summary.",
    );
    // the skeleton is fenced longer than any run of backticks in it, the skeleton's own block included
    expect(text).toContain("````\n# <title>\n## TL;DR\nThree to five lines.\n```\na block");
    expect(text).toContain("```\n````");
    // placeholders are filled before the fence is sized: the task's backticks lengthen it
    const tasked = yaml([
      "name: p",
      "nodes:",
      "  - slug: plan",
      "    kind: agent",
      "    prompt: plan",
      "    reports:",
      '      - { name: plan.md, format: "# {{task}}\\n## TL;DR\\n" }',
      "edges: []",
    ]);
    expect(stepText(tasked, "fix ````the```` thing")).toContain(
      "`````\n# fix ````the```` thing\n## TL;DR\n`````",
    );
    // the block comes from the step's own work: every mode of the step reads it
    const begin = defaultRegistry()
      .node("agent")
      ?.begin(parsePipeline(REPORTS).nodes[0]?.params ?? {}, (t) => t);
    expect(begin?.needs === "agent" && begin.prompt).toContain("Reports:");
  });

  test("pscr_b_without_reports_nothing_changes", () => {
    const plain = yaml([
      "name: p",
      "nodes:",
      "  - slug: plan",
      "    kind: agent",
      "    prompt: Plan {{task}}.",
      "    checks:",
      "      - { kind: command, command: verify }",
      "edges: []",
    ]);
    const spec = parsePipeline(plain);
    expect(spec.nodes[0]?.params).toEqual({ prompt: "Plan {{task}}." });
    expect(canonicalPipeline(spec)).toBe(
      '{"entry":"plan","name":"p","nodes":[{"checks":[{"kind":"command","on_fail":"failed","params":{"command":"verify"}}],"routing":{"edges":[],"max_attempts":10,"max_consecutive_failures":3},"slug":"plan","work":{"kind":"agent","on_fail":"failed","params":{"prompt":"Plan {{task}}."},"timeout":null}}]}',
    );
    expect(stepText(plain)).not.toContain("Reports:");
    expect(stepText(plain)).toBe("Plan the task.");
  });

  test("pscr_b_dev_yaml_uses_reports", () => {
    const source = readFileSync(
      join(import.meta.dir, "../../../examples/pipelines/dev.yaml"),
      "utf8",
    );
    const registry = withAttachmentKinds(defaultRegistry());
    const spec = parsePipeline(source, { registry });
    const reports = (slug: string) => spec.nodes.find((n) => n.slug === slug)?.params.reports;
    expect(reports("plan")).toEqual([{ name: "plan.md", format: expect.any(String) }]);
    expect(reports("plan-fix")).toEqual([{ name: "plan.md" }]);
    expect(reports("plan-revise")).toEqual([{ name: "plan.md" }]);
    // the skeleton left the prompt and reaches the step's text from the report
    const plan = spec.nodes.find((n) => n.slug === "plan");
    expect(String(plan?.params.prompt)).not.toContain("## TL;DR");
    const begin = registry.node("agent")?.begin(plan?.params ?? {}, (t) => t);
    const text = begin?.needs === "agent" ? begin.prompt : "";
    expect(text).toContain('1. "plan.md". Follow this format');
    expect(text).toContain("```\n# <title>\n");
    expect(text).toContain(
      "## Findings in the code\nWhat you found and the plan rests on, with paths.\n```",
    );
  });
});
