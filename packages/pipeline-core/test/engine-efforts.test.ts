/**
 * The efforts each engine takes (PSCR-C1): one table, read by the config, the launcher, the window and the
 * pipeline's `runs_with`, and the effort kept in the record of a run's agent.
 */
import { describe, expect, test } from "bun:test";
import { agentProblem, agentRecordSchema, ENGINE_EFFORTS, effortProblem, effortsOf } from "../src";

describe("pscr_c1 engine efforts", () => {
  test("pscr_c1_engine_efforts_table_per_engine", () => {
    expect(ENGINE_EFFORTS.claude).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(ENGINE_EFFORTS.codex).toEqual(["minimal", "low", "medium", "high", "xhigh"]);
    expect(ENGINE_EFFORTS.opencode).toEqual(["minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(effortsOf("claude")).toEqual(ENGINE_EFFORTS.claude ?? []);
    expect(effortsOf("gemini")).toEqual([]);
    expect(effortsOf("toString")).toEqual([]);
  });

  test("pscr_c1_effort_problem_names_engine_and_allowed_values", () => {
    expect(effortProblem("claude", "high")).toBeUndefined();
    expect(effortProblem("codex", "xhigh")).toBeUndefined();
    expect(effortProblem("claude", "minimal")).toBe(
      "claude does not take the effort minimal (it takes low, medium, high, xhigh, max)",
    );
    expect(effortProblem("codex", "max")).toBe(
      "codex does not take the effort max (it takes minimal, low, medium, high, xhigh)",
    );
    expect(effortProblem("claude", "turbo")).toBe(
      "turbo is not an effort (an effort is one of minimal, low, medium, high, xhigh, max)",
    );
    expect(effortProblem("gemini", "high")).toBe("gemini takes no effort kodel can set");
  });

  test("pscr_c1_agent_record_keeps_effort", () => {
    expect(agentProblem({ engine: "claude", effort: "high" })).toBeUndefined();
    expect(agentProblem({ engine: "claude", effort: "turbo" })).toBe("agent.effort is not valid");
    expect(agentRecordSchema.safeParse({ v: 1, engine: "codex", effort: "xhigh" }).success).toBe(
      true,
    );
    expect(agentRecordSchema.safeParse({ v: 1, engine: "codex", effort: "turbo" }).success).toBe(
      false,
    );
  });
});
