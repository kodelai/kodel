/** What the window says about a project's analyzer (TASK-JVAR). */
import { describe, expect, test } from "bun:test";
import type { AnalysisView } from "@kodel-ai/node-client";
import {
  analyzerHeadLine,
  analyzerValue,
  linksWithAddress,
  markState,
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
    // The top 20 (some ready, some not) and the tasks below it.
    const marks = (ready: number, failed: number, top: number, below: number) => [
      ...Array.from({ length: ready }, (_, i) => ({
        key: `R${i}`,
        status: "done" as const,
        window: true,
      })),
      ...Array.from({ length: failed }, (_, i) => ({
        key: `F${i}`,
        status: "failed" as const,
        window: true,
      })),
      ...Array.from({ length: top - ready - failed }, (_, i) => ({
        key: `S${i}`,
        status: "stale" as const,
        window: true,
      })),
      ...Array.from({ length: below }, (_, i) => ({
        key: `B${i}`,
        status: "none" as const,
        window: false,
      })),
    ];
    expect(analyzerHeadLine(view({ marks: marks(20, 0, 20, 18) }))).toBe(
      "20 of 20 ready for the prioritizer · 18 more not analyzed",
    );
    // Stale tasks of the top are not counted with those below it.
    expect(analyzerHeadLine(view({ ready: 10, marks: marks(10, 0, 20, 30) }))).toBe(
      "10 of 20 ready for the prioritizer · 30 more not analyzed",
    );
    expect(analyzerHeadLine(view({ ready: 19, marks: marks(19, 1, 20, 18) }))).toBe(
      "19 of 20 ready for the prioritizer · 1 failed · 18 more not analyzed",
    );
    expect(analyzerHeadLine(view({ backlog: 5, ready: 5, marks: marks(5, 0, 5, 0) }))).toBe(
      "5 of 5 ready for the prioritizer",
    );
    const off = view({
      settings: { v: 1, enabled: false, engine: "claude", ahead: 20 },
      ready: 0,
      marks: marks(0, 0, 20, 18),
    });
    expect(analyzerHeadLine(off)).toBe("38 not analyzed");
    expect(analyzerHeadLine(view({ tasks_unreadable: true }))).toBe("The tasks cannot be read now");
  });

  test("jvar_card_icon_by_state_and_the_stop", () => {
    const done = { key: "A", status: "done" as const, window: true, peek: "- `a.ts`" };
    expect(markState(done, "A", view()).state).toBe("done");
    expect(markState(done, "A", view()).tip).toContain("`a.ts`");
    expect(markState(undefined, "B", view())).toEqual({ state: "idle", tip: "Not analyzed" });
    expect(markState({ key: "C", status: "stale", window: true }, "C", view()).state).toBe("idle");
    expect(
      markState(
        {
          key: "D",
          status: "failed",
          window: true,
          last_failure: { at: "x", problem: "timed out" },
        },
        "D",
        view(),
      ).tip,
    ).toContain("timed out");
    // Being read, asked for or due by itself: the spinner or the ring, whatever the mark says.
    expect(markState(done, "A", view({ running: "A" }))).toEqual({
      state: "working",
      tip: "Being analyzed now",
    });
    expect(markState(undefined, "B", view({ queued: ["B"] }))).toEqual({
      state: "waiting",
      tip: "Waits to be analyzed: next",
    });
    expect(
      markState(undefined, "E", view({ running: "A", queued: ["B"], due: ["C", "E"] })),
    ).toEqual({
      state: "waiting",
      tip: "Waits to be analyzed: 3 before it",
    });
    expect(stoppedLine(view())).toBe(undefined);
    expect(
      stoppedLine(
        view({ stopped: { kind: "cap", why: "200 calls of its own in 24 hours", at: "x" } }),
      ),
    ).toContain("Raise Keep ready");
    expect(
      stoppedLine(view({ stopped: { kind: "held", why: "a person stopped it", at: "x" } })),
    ).toContain("You stopped the analyzer");
  });

  test("jvar_links_show_their_address", () => {
    expect(linksWithAddress("see [the fix](https://evil.example/x) now")).toBe(
      "see the fix (https://evil.example/x) now",
    );
    expect(linksWithAddress("[local](./a.ts)")).toBe("[local](./a.ts)");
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
