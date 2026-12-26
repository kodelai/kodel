import { describe, expect, test } from "bun:test";
import { tail, toolLabel, toolSummary, withoutDecisionHints } from "@kodel-ai/ui/task-feed-model";

const QUICK_MS = 2_000;

describe("the window reads what an agent wrote in one pass", () => {
  test("hostile_a_line_of_many_flags_does_not_hang_the_window", () => {
    const began = performance.now();
    for (const flag of ["-a ", "--a ", "-- ", "-a b ", "--a=b "]) {
      const line = `kodel ${flag.repeat(5_000)}x`;
      expect(withoutDecisionHints(line)).toBe(line);
    }
    withoutDecisionHints(`${"`".repeat(100_000)}x${"`".repeat(100_000)}x`);
    tail(`${" ".repeat(200_000)}x`);
    toolLabel(`mcp__a__${"a__a".repeat(50_000)}\n x`);
    toolSummary(`mcp__a__${"a__a".repeat(50_000)}`, "{}");
    expect(performance.now() - began).toBeLessThan(QUICK_MS);
  });

  test("hostile_the_hints_are_still_found", () => {
    for (const line of [
      "kodel gate approve r_1",
      "`kodel gate reject r_1`",
      "$ kodel --root /a/b gate approve r_1",
      "- node dist/kodel.js --root=/a/b --json gate approve r_1",
      "> bunx kodel -v --root /a gate approve r_1",
    ]) {
      expect(withoutDecisionHints(`before\n${line}\nafter`), line).toBe("before\nafter");
    }
    expect(withoutDecisionHints("kodel status")).toBe("kodel status");
  });
});
