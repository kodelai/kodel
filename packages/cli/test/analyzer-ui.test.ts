/** What the window says about a project's analyzer (TASK-JVAR). */
import { describe, expect, test } from "bun:test";
import type { AnalysisView } from "@kodel-ai/node-client";
import {
  analyzerHeadLine,
  analyzerValue,
  costHint,
  linksWithAddress,
  markWord,
  stoppedLine,
} from "../../ui/src/analyzer-model";

const view = (over: Partial<AnalysisView> = {}): AnalysisView => ({
  settings: { v: 1, enabled: true, engine: "claude", ahead: 20 },
  default_prompt: "p",
  sandbox: "disk",
  backlog: 38,
  ready: 20,
  not_analyzed: 18,
  marks: [],
  queued: [],
  calls_24h: 0,
  cap: 200,
  ...over,
});

describe("jvar the analyzer in the window", () => {
  test("jvar_head_line_counts_the_window_and_the_rest", () => {
    expect(analyzerHeadLine(view())).toBe(
      "20 of 20 ready for the prioritizer · 18 more not analyzed",
    );
    expect(analyzerHeadLine(view({ ready: 14, not_analyzed: 24 }))).toBe(
      "14 of 20 ready for the prioritizer · 18 more not analyzed",
    );
    const failed = view({
      ready: 19,
      not_analyzed: 18,
      marks: [{ key: "A", status: "failed", window: true }],
    });
    expect(analyzerHeadLine(failed)).toBe(
      "19 of 20 ready for the prioritizer · 1 failed · 18 more not analyzed",
    );
    expect(analyzerHeadLine(view({ backlog: 5, ready: 5, not_analyzed: 0 }))).toBe(
      "5 of 5 ready for the prioritizer",
    );
    const off = view({
      settings: { v: 1, enabled: false, engine: "claude", ahead: 20 },
      ready: 0,
      not_analyzed: 38,
    });
    expect(analyzerHeadLine(off)).toBe("38 not analyzed");
    expect(analyzerHeadLine(view({ tasks_unreadable: true }))).toBe("The tasks cannot be read now");
  });

  test("jvar_card_words_and_the_stop", () => {
    expect(markWord(undefined)).toBe(undefined);
    expect(markWord({ key: "A", status: "none", window: true })).toBe(undefined);
    expect(markWord({ key: "A", status: "stale", window: true })?.word).toBe("Stale");
    expect(markWord({ key: "A", status: "failed", window: true })?.tone).toBe("bad");
    expect(stoppedLine(view())).toBe(undefined);
    expect(
      stoppedLine(
        view({ stopped: { kind: "cap", why: "200 calls of its own in 24 hours", at: "x" } }),
      ),
    ).toContain("Change its settings");
  });

  test("jvar_links_show_their_address", () => {
    expect(linksWithAddress("see [the fix](https://evil.example/x) now")).toBe(
      "see the fix (https://evil.example/x) now",
    );
    expect(linksWithAddress("[local](./a.ts)")).toBe("[local](./a.ts)");
  });

  test("jvar_cost_hint", () => {
    expect(costHint(20, 0.065)).toBe(
      "≈ $1.30 to fill 20, then ≈ $0.07 for each task that leaves the Backlog or is edited (the mean of its last calls)",
    );
    expect(costHint(10, undefined)).toContain("an estimate");
  });

  test("jvar_lane_value_counts_ready_or_analyzed", () => {
    const marks = [
      { key: "A", status: "done" as const, window: true },
      { key: "B", status: "stale" as const, window: true },
      { key: "C", status: "none" as const, window: false },
    ];
    expect(
      analyzerValue(
        view({
          backlog: 3,
          ready: 1,
          marks,
          settings: { v: 1, enabled: true, engine: "claude", ahead: 2 },
        }),
      ),
    ).toEqual({
      done: 1,
      of: 2,
      word: "ready",
      rest: 2,
    });
    expect(
      analyzerValue(
        view({
          backlog: 3,
          ready: 1,
          marks,
          settings: { v: 1, enabled: false, engine: "claude", ahead: 2 },
        }),
      ),
    ).toEqual({
      done: 1,
      of: 3,
      word: "analyzed",
      rest: 2,
    });
  });
});
