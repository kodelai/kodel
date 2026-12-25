/**
 * TASK-PSJR, the window's side of the run feed: a step's log folds its calls into series and opens a call to its
 * request and response with no token shown; an attempt that follows one of the same step goes on its span; steps that
 * ran at the same time stand as one fork; a step keeps its hue in every run, and two steps of a pipeline do not share
 * one.
 */
import { describe, expect, test } from "bun:test";
import { baseEntry, type FeedEntry, type RunStep } from "@kodel-ai/run-feed";
import { callText, logGroups, STEP_HUES, seriesText, stepHues } from "../../ui/src/feed-log-model";
import { type FeedItem, feedBlocks } from "../../ui/src/task-feed-model";

const entry = (id: string, kind: FeedEntry["kind"], over: Partial<FeedEntry> = {}): FeedEntry => ({
  ...baseEntry(id, kind, "2026-12-25T10:00:00.000Z"),
  ...over,
});

describe("psjr: a step's log", () => {
  test("psjr_calls_in_a_row_fold_into_one_series_and_a_single_call_stays_a_line", () => {
    const groups = logGroups([
      entry("1", "response", { text: "Reading." }),
      entry("2", "tool_call", { tool_name: "Read" }),
      entry("3", "tool_call", { tool_name: "Grep" }),
      entry("4", "reasoning"),
      entry("5", "tool_call", { tool_name: "Read" }),
      entry("6", "prompt", { text: "Why?" }),
      entry("7", "tool_call", { tool_name: "Edit" }),
    ]);
    expect(
      groups.map((g) => (g.kind === "calls" ? `calls:${g.entries.length}` : g.entry.id)),
    ).toEqual(["1", "calls:4", "6", "7"]);
  });

  test("psjr_a_series_names_its_tools_once_and_counts_the_failed", () => {
    const text = seriesText(
      [
        entry("1", "tool_call", { tool_name: "Read" }),
        entry("2", "tool_call", { tool_name: "Read" }),
        entry("3", "tool_call", { tool_name: "Bash", status: "error" }),
        entry("4", "tool_call", {
          tool_name: "Edit",
          permission: { status: "denied", via: "policy" },
        }),
      ],
      (t) => t,
    );
    expect(text).toBe("4 tool calls · Read, Bash, Edit · 2 failed");
  });

  test("psjr_a_call_is_laid_out_and_never_shows_a_token", () => {
    const shown = callText('{"run_id":"r_1","node_slug":"impl","claim_token":"c_abcdef"}');
    expect(shown).toContain('"node_slug": "impl"');
    expect(shown).toContain('"claim_token": "•••"');
    expect(shown).not.toContain("c_abcdef");
    expect(callText("plain output")).toBe("plain output");
  });
});

describe("psjr: step hues", () => {
  test("psjr_a_step_keeps_its_hue_and_steps_of_a_pipeline_do_not_share_one", () => {
    const a = stepHues(["plan", "impl", "review", "docs"]);
    const b = stepHues(["plan", "impl", "review", "docs"]);
    expect([...a.entries()]).toEqual([...b.entries()]);
    expect(new Set(a.values()).size).toBe(4);
    for (const hue of a.values()) expect(hue).toBeLessThan(STEP_HUES);
  });

  test("psjr_past_six_steps_hues_repeat_but_never_for_neighbours", () => {
    const slugs = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
    const hues = slugs.map((s) => stepHues(slugs).get(s));
    for (let i = 1; i < hues.length; i++) expect(hues[i]).not.toBe(hues[i - 1]);
  });
});

const step = (slug: string, attempt: number, over: Partial<RunStep> = {}): RunStep =>
  ({ slug, name: slug, attempt, status: "passed", holder: null, ...over }) as RunStep;

const card = (s: RunStep): FeedItem => ({
  kind: "card",
  card: { entry: entry(`run:r:${s.slug}:${s.attempt}`, "pipeline_step"), runId: "r", step: s },
  log: [],
});

const at = (min: number) => `2026-12-25T10:${String(min).padStart(2, "0")}:00.000Z`;

describe("psjr: blocks of the feed", () => {
  test("psjr_an_attempt_after_a_failed_check_goes_on_the_span_of_the_one_before", () => {
    const blocks = feedBlocks([
      card(
        step("impl", 1, {
          status: "failed",
          startedAt: at(0),
          endedAt: at(5),
          checks: [{ id: "c", label: "Tests", status: "failed" } as never],
        }),
      ),
      card(step("impl", 2, { startedAt: at(6), endedAt: at(9) })),
    ]);
    const places = blocks.map((b) => (b.kind === "item" ? b.place : undefined));
    // The plaque of the span says how its last attempt stands.
    expect(places[0]).toEqual({ latest: false, last: expect.objectContaining({ attempt: 2 }) });
    expect(places[1]).toEqual({ cont: "after failed check: Tests", latest: true });
  });

  test("psjr_a_grey_line_between_two_attempts_does_not_break_the_span", () => {
    const blocks = feedBlocks([
      card(step("impl", 1, { status: "failed", startedAt: at(0), endedAt: at(1) })),
      { kind: "system", line: { id: "sys:1", text: "approved, on to impl", at: at(1) } },
      card(step("impl", 2, { startedAt: at(2), status: "running" })),
    ]);
    const last = blocks.at(-1);
    expect(last?.kind === "item" ? last.place?.cont : undefined).toBe("after a failed attempt");
  });

  test("psjr_steps_that_ran_at_the_same_time_stand_as_one_fork", () => {
    const blocks = feedBlocks([
      card(step("impl", 1, { startedAt: at(0), endedAt: at(5) })),
      card(step("review-code", 1, { startedAt: at(6), endedAt: at(10) })),
      card(step("review-security", 1, { startedAt: at(6), endedAt: at(8) })),
      card(step("pr", 1, { startedAt: at(12), status: "running" })),
    ]);
    expect(blocks.map((b) => b.kind)).toEqual(["item", "fork", "item"]);
    if (blocks[1]?.kind === "fork") {
      expect(blocks[1].cards.map((c) => c.item.card.step.slug)).toEqual([
        "review-code",
        "review-security",
      ]);
    }
  });

  test("psjr_steps_one_after_another_are_not_a_fork", () => {
    const blocks = feedBlocks([
      card(step("plan", 1, { startedAt: at(0), endedAt: at(5) })),
      card(step("impl", 1, { startedAt: at(6), endedAt: at(9) })),
      card(step("gate", 1, { startedAt: at(10), holder: { kind: "human" } as never })),
    ]);
    expect(blocks.map((b) => b.kind)).toEqual(["item", "item", "item"]);
  });
});
