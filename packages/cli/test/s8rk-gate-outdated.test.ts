/** TASK-S8RK, step 1: a gate's confirmation and its card say what of the run's results is outdated. */
import { describe, expect, test } from "bun:test";
import type { RunFreshness } from "@kodel-ai/local";
import type { Decision, RunState } from "@kodel-ai/pipeline-core";
import { gateOutdatedText } from "../src/decide-text";
import { type DecisionRun, prepareGateDecision } from "../src/gate-decision";
import { freshnessOf } from "../src/tui/gate";

const OUTDATED: RunFreshness = {
  state: "outdated",
  tree: "1".repeat(40),
  outdated: [
    { node: "impl", attempt: 2, index: 0, kind: "command", check_id: "tests", bound: "tree" },
    { node: "impl", attempt: 2, index: 1, kind: "diff", bound: "tree" },
    { node: "verify", attempt: 1, bound: "tree" },
    { node: "plan", attempt: 1, index: 0, kind: "attachment", bound: "attachment" },
  ],
  unknown: [],
};

/** A run waiting at the gate `g`, whose results are as `found` says. */
const run = (found: RunFreshness | undefined): DecisionRun => ({
  runId: "r_test",
  state: async () =>
    ({
      status: "running",
      active: [{ node: "g", phase: "human", attempt: 1 }],
      pauses: [],
    }) as unknown as RunState,
  pendingChange: async () => undefined,
  changesSinceGate: async () => ({ kind: "changes", files: {} }),
  gateResults: async () => undefined,
  ...(found === undefined ? {} : { freshness: async () => found }),
  decideHuman: async () => ({ ok: true }) as unknown as Decision,
  resume: async () => ({ ok: true }) as unknown as Decision,
});

describe("s8rk the gate says what is outdated", () => {
  test("s8rk_gate_confirmation_names_outdated_results", async () => {
    const prepared = await prepareGateDecision(run(OUTDATED), {
      decision: "approve",
      outdatedReason: "tested by hand",
    });
    expect(prepared.outdated).toEqual(OUTDATED);
    expect(prepared.questions[0]).toContain(
      "Outdated since they ran (the files or an attachment changed): impl: tests, impl: diff #2, verify (command), plan: attachment #1.",
    );
  });

  test("s8rk_gate_confirmation_says_nothing_when_fresh_or_without_git", async () => {
    for (const found of [
      { state: "fresh", outdated: [], unknown: [] } as RunFreshness,
      { state: "no_repo" } as RunFreshness,
      undefined,
    ]) {
      const prepared = await prepareGateDecision(run(found), { decision: "approve" });
      expect(prepared.questions[0]).not.toContain("Outdated");
      expect(prepared.questions[0]).not.toContain("could not be told");
    }
  });

  test("s8rk_gate_confirmation_says_when_it_cannot_tell", () => {
    expect(
      gateOutdatedText({ state: "unknown", reason: "git failed", outdated: [], unknown: [] }),
    ).toBe(
      "Whether the checks still hold for the files as they are now could not be told (git failed).",
    );
    const many: RunFreshness = {
      state: "outdated",
      outdated: Array.from({ length: 7 }, (_, i) => ({
        node: `n${i}`,
        attempt: 1,
        bound: "tree" as const,
      })),
      unknown: [],
    };
    expect(gateOutdatedText(many)).toEndWith("n4 (command) and 2 more.");
  });

  test("s8rk_gate_card_carries_freshness", () => {
    expect(freshnessOf(OUTDATED)).toEqual({
      freshness: "outdated",
      outdated: [
        { node: "impl", attempt: 2, index: 0, kind: "command", check_id: "tests", bound: "tree" },
        { node: "impl", attempt: 2, index: 1, kind: "diff", bound: "tree" },
        { node: "verify", attempt: 1, bound: "tree" },
        { node: "plan", attempt: 1, index: 0, kind: "attachment", bound: "attachment" },
      ],
    });
    expect(freshnessOf({ state: "no_repo" })).toEqual({});
    expect(freshnessOf(undefined)).toEqual({});
  });
});
