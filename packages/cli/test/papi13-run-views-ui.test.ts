/**
 * The words of the run card's pull requests (plugin api part 10, the `pull_request` block): a badge with a word and a
 * tone for the state, the review and CI, the failing checks by name, the plugin that draws it, and what an empty
 * section and a card that is not fresh say.
 */
import { describe, expect, test } from "bun:test";
import type { PullRequestCard, RunPluginView } from "@kodel-ai/node-client";
import { ciBadge, pullRequestRow, sectionOf } from "../../ui/src/run-views-model";

const card = (extra: Partial<PullRequestCard> = {}): PullRequestCard => ({
  repo: "acme/app",
  host: "github.com",
  number: 12,
  url: "https://github.com/acme/app/pull/12",
  title: "Add X",
  state: "open",
  ci: { state: "passing", total: 3, failing: [], pending: 0 },
  live: true,
  ...extra,
});

describe("papi13 the run card's pull requests", () => {
  test("papi13_a_row_says_state_review_and_ci_in_words", () => {
    const row = pullRequestRow(card({ review: "review_required" }));
    expect(row.label).toBe("acme/app #12");
    expect(row.badges).toEqual([
      { word: "Open", tone: "run" },
      { word: "Review requested", tone: "wait" },
      { word: "CI passing", tone: "ok" },
    ]);
    expect(pullRequestRow(card({ state: "draft" })).badges[0]).toEqual({
      word: "Draft",
      tone: "off",
    });
    // A merged pull request has no review to wait for.
    expect(
      pullRequestRow(card({ state: "merged", review: "approved" })).badges.map((b) => b.word),
    ).toEqual(["Merged", "CI passing"]);
    expect(pullRequestRow(card({ state: "closed" })).badges[0]).toEqual({
      word: "Closed",
      tone: "bad",
    });
  });

  test("papi13_failing_ci_names_its_checks", () => {
    const failing = card({
      ci: {
        state: "failing",
        total: 3,
        failing: [{ name: "test", url: "https://x/1", required: true }],
        pending: 1,
      },
    });
    expect(ciBadge(failing)).toEqual({ word: "CI failing: 1 check", tone: "bad" });
    expect(pullRequestRow(failing).failing).toEqual([
      { name: "test", url: "https://x/1", required: true },
    ]);
    expect(ciBadge(card({ ci: { state: "pending", total: 2, failing: [], pending: 2 } }))).toEqual({
      word: "CI running: 2 checks",
      tone: "wait",
    });
    expect(ciBadge(card({ ci: { state: "none", total: 0, failing: [], pending: 0 } })).word).toBe(
      "No CI",
    );
  });

  test("papi13_a_section_names_its_plugin_and_says_what_goes_in_it", () => {
    const view: RunPluginView = {
      plugin: "github",
      id: "pr",
      placement: "run.section",
      title: "Pull requests",
      block: "pull_request",
      data: { pull_requests: [] },
    };
    const s = sectionOf(view);
    expect(s.by).toBe("Plugin github");
    expect(s.rows).toEqual([]);
    expect(s.empty).toContain("No pull request yet");
    const stale = pullRequestRow(card({ live: false, problem: "GitHub cannot be reached" }));
    expect(stale.note).toBe(
      "As the run last saw it: the code host could not be asked now (GitHub cannot be reached).",
    );
  });

  test("papi13_links_are_http_or_https_and_optional_red_checks_are_not_counted", () => {
    const row = pullRequestRow(
      card({
        url: "javascript:alert(1)",
        ci: {
          state: "failing",
          total: 3,
          failing: [
            { name: "test", url: "https://x/1", required: true },
            { name: "docs", url: "javascript:alert(2)", required: false },
          ],
          pending: 0,
        },
      }),
    );
    expect(row.url).toBeUndefined();
    expect(row.failing).toEqual([
      { name: "test", url: "https://x/1", required: true },
      { name: "docs", required: false },
    ]);
    expect(row.badges.at(-1)).toEqual({ word: "CI failing: 1 check", tone: "bad" });
  });
});
