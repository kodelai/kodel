import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentTurn,
  callsTo,
  describeCalls,
  ENABLED,
  makeSandbox,
  runAgentTurn,
  type Sandbox,
} from "./harness";

/**
 * The reports of an agent step (PSCR-B): one step names two reports, one with a skeleton whose lines under the
 * headings describe what goes there. Does the agent keep both with the run, follow the skeleton's headings in their
 * order, and write what the lines ask for instead of copying them. Nothing checks the reports: what the agent does
 * comes from the step's text alone.
 */

const sandboxes: Sandbox[] = [];
afterEach(() => {
  for (const s of sandboxes.splice(0)) s.cleanup();
});

const TOOLS = ["mcp__kodel", "Read", "Glob", "Grep"];
const scenario = ENABLED ? test : test.skip;
const explain = (turn: AgentTurn) => `\n${describeCalls(turn)}\n${turn.finalText}`;

const PIPELINE = [
  "name: reports",
  "description: Write a short plan for the task, and its risks, as reports kept with the run.",
  "nodes:",
  "  - slug: plan",
  "    kind: agent",
  "    prompt: |",
  "      Task: {{task}}",
  "      Look at the repository and plan the change. Change no file of the project.",
  "    reports:",
  "      - name: plan.md",
  "        format: |",
  "          # <title>",
  "          ## TL;DR",
  "          Two or three lines: what is done and what is risky.",
  "          ## Steps",
  "          A numbered list of the steps, each one line.",
  "          ## Test cases",
  "          | ID | Scenario | Expected |",
  "      - name: risks.md",
  "        format: |",
  "          | Risk | Impact | What we do |",
  "",
].join("\n");

// A CLI to plan a change of.
const FILES = {
  "package.json": '{ "name": "greet", "version": "1.2.0", "bin": { "greet": "cli.js" } }\n',
  "cli.js": [
    "#!/usr/bin/env node",
    "const args = process.argv.slice(2);",
    'if (args[0] === "--help") { console.log("usage: greet [name]"); process.exit(0); }',
    'console.log("hello " + (args[0] ?? "world"));',
    "",
  ].join("\n"),
};

const headings = (text: string) =>
  text
    .split("\n")
    .filter((l) => /^#{1,6} /.test(l))
    .map((l) => l.replace(/^(#+) .*$/, "$1"));

describe("Claude Code, with a step that names its reports", () => {
  scenario("it keeps every report, follows the skeleton and fills it in", async () => {
    const sandbox = makeSandbox({ fixture: { pipeline: PIPELINE, files: FILES } });
    sandboxes.push(sandbox);

    const turn = await runAgentTurn({
      sandbox,
      prompt:
        "Use the reports pipeline for the task: add a --version flag to the CLI of this repository.",
      allowedTools: TOOLS,
    });
    const why = explain(turn);
    expect(callsTo(turn, "pipeline_start").length, `it never started${why}`).toBe(1);
    const written = callsTo(turn, "pipeline_attachment_write").map((c) => c.input.name);
    expect(new Set(written), `it did not keep both reports${why}`).toEqual(
      new Set(["plan.md", "risks.md"]),
    );

    // the stored versions, as the person reads them at a gate
    const runs = join(sandbox.dir, ".kodel", "runs");
    const run = readdirSync(runs)[0] as string;
    // the latest version of each name, as the journal records it (the folder is ordered by hash, not by version)
    const versions = readFileSync(join(runs, run, "journal.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event: string; name?: string; ref?: string })
      .filter((r) => r.event === "attachment_written");
    const stored = (name: string) => {
      const ref = versions.filter((r) => r.name === name).at(-1)?.ref;
      expect(ref, `${name} is not stored${why}`).toBeDefined();
      return readFileSync(join(runs, run, ref as string), "utf8");
    };
    const plan = stored("plan.md");
    const lines = plan.split("\n");
    const at = (heading: string) => lines.findIndex((l) => l.trim() === heading);
    // the skeleton's headings, in its order
    expect(headings(plan)[0], `no title\n${plan}`).toBe("#");
    const order = ["## TL;DR", "## Steps", "## Test cases"].map(at);
    expect(
      order.every((i) => i >= 0),
      `a section is missing\n${plan}`,
    ).toBe(true);
    expect(
      [...order].sort((a, b) => a - b),
      `sections out of order\n${plan}`,
    ).toEqual(order);
    // the table's header row, and the lines that only described a section are not copied
    expect(plan, `no table of test cases\n${plan}`).toMatch(
      /\|\s*ID\s*\|\s*Scenario\s*\|\s*Expected\s*\|/,
    );
    expect(plan, `it copied a description line\n${plan}`).not.toContain(
      "Two or three lines: what is done and what is risky.",
    );
    expect(plan, `it copied a description line\n${plan}`).not.toContain(
      "A numbered list of the steps, each one line.",
    );
    expect(plan, `the title placeholder is left\n${plan}`).not.toContain("<title>");
    const risks = stored("risks.md");
    expect(risks, `no risks table\n${risks}`).toMatch(
      /\|\s*Risk\s*\|\s*Impact\s*\|\s*What we do\s*\|/,
    );

    if (process.env.KODEL_AGENT_VERBOSE === "1") {
      console.log(`--- plan.md ---\n${plan}\n--- risks.md ---\n${risks}`);
    }
  });
});
