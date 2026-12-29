/** G-14: the run panel tells tokens nobody counted from a count of zero. */
import { expect, test } from "bun:test";
import type { RunStep, RunView } from "@kodel-ai/run-feed";
import { timeOf } from "../../ui/src/task-feed-model";

const runOf = (...metrics: RunStep["metrics"][]) =>
  ({
    status: "running",
    steps: metrics.map((m, i) => ({
      slug: `s${i}`,
      status: "passed",
      ...(m === undefined ? {} : { metrics: m }),
    })),
  }) as unknown as RunView;

test("g14_tokens_nobody_counted_are_unknown_and_not_zero", () => {
  expect(timeOf(runOf({ durationMs: 5 }, undefined), 0).tokens).toBeUndefined();
  expect(timeOf(runOf({ durationMs: 5 }, { tokens: 7 }, { tokens: 3 }), 0).tokens).toBe(10);
});
