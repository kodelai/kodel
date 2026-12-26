/**
 * TASK-S8RK, found in the e2e run of 2026-12-18: the text of `kodel report` lists the checks a person overrode, the
 * steps a person skipped and the agent's turns at a gate, which the report kept but did not print; the stats of the
 * pipeline count the turns at a gate per step.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  type JournalRecord,
  type RunState,
  summarizePipeline,
  summarizeRun,
} from "@kodel-ai/pipeline-core";
import { formatReport } from "../src/format";

const RUN = "r_0mxswprv4_e2e";
const T0 = Date.UTC(2026, 11, 18, 12, 0, 0);

function journalOf(rows: [number, string, Record<string, unknown>][]): JournalRecord[] {
  return rows.map(([atMs, event, fields], i) => ({
    v: 3,
    id: randomUUID(),
    epoch: 1,
    seq: i + 1,
    ts: T0 + atMs,
    event,
    ...fields,
  }));
}

const JOURNAL = journalOf([
  [0, "run_started", { run: RUN, task: "Add slugify" }],
  [1_000, "node_entered", { node: "implement", attempt: 1 }],
  [2_000, "agent_completed", { node: "implement", attempt: 1 }],
  [
    3_000,
    "check_overridden",
    {
      node: "implement",
      attempt: 1,
      index: 1,
      kind: "command",
      check_id: "implement/command#2",
      reason: "wrong test command",
      at: "pause",
      pause: "consecutive",
    },
  ],
  [4_000, "node_finished", { node: "implement", attempt: 1, outcome: "passed", status: "passed" }],
  [
    5_000,
    "node_skipped",
    {
      node: "notes",
      reason: "not on this pass",
      when: "marked",
      from: "implement",
      label: "passed",
    },
  ],
  [6_000, "node_entered", { node: "review", attempt: 1 }],
  [7_000, "gate_waiting", { node: "review", attempt: 1 }],
  [
    20_000,
    "gate_turn",
    {
      node: "review",
      attempt: 1,
      tree_before: "a".repeat(40),
      tree_after: "b".repeat(40),
      usage: { input_tokens: 6, output_tokens: 342, usd: 0.02 },
    },
  ],
  [
    30_000,
    "gate_turn",
    { node: "review", attempt: 1, tree_before: "b".repeat(40), tree_after: "b".repeat(40) },
  ],
  [40_000, "gate_decided", { node: "review", decision: "approved" }],
  [40_000, "node_finished", { node: "review", attempt: 1, outcome: "approved", status: "passed" }],
  [41_000, "run_completed", {}],
]);

const STATE = {
  v: 3,
  runId: RUN,
  epoch: 1,
  task: "Add slugify",
  specHash: "h",
  status: "completed",
  startedAt: T0,
  finishedAt: T0 + 41_000,
  nodes: {},
  active: [],
  trail: [],
  pauses: [],
  nextVisitId: 3,
  seq: JOURNAL.length,
} as unknown as RunState;

describe("s8rk e2e fixes of the report", () => {
  test("s8rk_e2e_report_lists_gate_turns", () => {
    const report = summarizeRun(STATE, JOURNAL);
    expect(report.gate_turns).toEqual([
      expect.objectContaining({
        node: "review",
        attempt: 1,
        edited: true,
        usage: { input: 6, output: 342, usd: 0.02 },
      }),
      expect.objectContaining({ node: "review", attempt: 1, edited: false }),
    ]);
    const stats = summarizePipeline([{ runId: RUN, at: 1, report }], { scope: "all" });
    expect(stats.nodes.find((n) => n.node === "review")?.gateTurns).toEqual({ turns: 2, edits: 1 });
    expect(stats.nodes.find((n) => n.node === "implement")?.gateTurns).toBeUndefined();
  });

  test("s8rk_e2e_report_text_shows_overrides_skips_and_gate_turns", () => {
    const text = formatReport(summarizeRun(STATE, JOURNAL), (s) => s);
    expect(text).toContain("checks a person overrode:");
    expect(text).toContain(
      'implement#1  implement/command#2  at a consecutive pause  "wrong test command"',
    );
    expect(text).toContain("steps a person skipped (neither a failure nor a pass):");
    expect(text).toContain('notes  marked in advance  "not on this pass"');
    expect(text).toContain("turns of the agent at a gate: 2, 1 changed files");
    expect(text).toContain("review#1  changed files, 348 tokens");
  });
});
