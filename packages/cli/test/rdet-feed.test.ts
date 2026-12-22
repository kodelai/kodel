/** TASK-RDET part 8: what plugins show of a step in its card, read from a real run's journal (`v3-plugin-views`). */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { JournalRecord } from "@kodel-ai/pipeline-core";
import { pluginViewOf } from "../src/web/run-feed";

const RUN = "r_0mxzbmfga_bvnc";
const journal = readFileSync(
  new URL(`../../../fixtures/formats/v3-plugin-views/${RUN}/journal.jsonl`, import.meta.url),
  "utf8",
)
  .split("\n")
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l) as JournalRecord);

describe("rdet the feed of a plugin's step", () => {
  test("rdet_the_card_shows_the_owners_header_rows_and_verdicts_between_attempts", () => {
    const first = pluginViewOf(journal, "pr", 1, "hub.pr", true).plugin_view;
    expect(first?.plugin).toBe("hub");
    expect(first?.status?.text).toBe("#7 · CI 1 failed");
    expect(first?.rows?.map((r) => [r.tool, r.display.text, r.display.icon])).toEqual([
      ["pr_open", "Opened #7 into main", "git-pull-request"],
    ]);
    expect(first?.verdicts?.map((v) => [v.check, v.passed, v.summary?.text])).toEqual([
      ["hub.ci_green", false, "1 failed: lint"],
    ]);
    const second = pluginViewOf(journal, "pr", 2, "hub.pr", true).plugin_view;
    expect(second?.status?.text).toBe("#7 · CI green");
    expect(second?.verdicts?.[0]).toMatchObject({
      passed: true,
      summary: { text: "3 checks passed" },
    });
    // The run's status is not a step's header.
    expect(JSON.stringify(first)).not.toContain("PR #7 open");
  });

  test("rdet_only_the_owner_sets_the_header_others_get_their_own_row", () => {
    const rec = (seq: number, event: string, f: Record<string, unknown>): JournalRecord => ({
      v: 3,
      id: `${seq}`,
      epoch: 1,
      seq,
      ts: seq,
      event,
      ...f,
    });
    const j = [
      rec(1, "step_status", { node: "impl", attempt: 1, plugin: "browser", text: "on /login" }),
      rec(2, "step_status", { node: "impl", attempt: 1, plugin: "acme", text: "lint 2" }),
    ];
    // The built-in `agent` step has no owner: no header, the plugins' rows by id.
    const v = pluginViewOf(j, "impl", 1, "agent", false).plugin_view;
    expect(v?.status).toBeUndefined();
    expect(v?.others?.map((o) => o.plugin)).toEqual(["acme", "browser"]);
  });

  test("rdet_a_waiting_check_shows_its_line_and_an_env_error_its_block", () => {
    const rec = (seq: number, event: string, f: Record<string, unknown>): JournalRecord => ({
      v: 3,
      id: `${seq}`,
      epoch: 1,
      seq,
      ts: seq * 1000,
      event,
      ...f,
    });
    const j = [
      rec(1, "check_progress", {
        node: "pr",
        attempt: 1,
        plugin: "gh",
        check: "ci_green",
        poll: 3,
        started_at: "2026-12-22T10:00:00.000Z",
        waiting: { text: "CI 7/10" },
      }),
      rec(2, "run_paused", {
        node: "pr",
        reason: "environment",
        env: {
          code: "ENV_AUTH_EXPIRED",
          plugin: "gh",
          message: "sign in",
          link: "https://github.com/x",
        },
      }),
    ];
    const v = pluginViewOf(j, "pr", 1, "gh.pr", false).plugin_view;
    expect(v?.waiting).toMatchObject({ check: "ci_green", poll: 3, text: { text: "CI 7/10" } });
    expect(v?.env).toMatchObject({ code: "ENV_AUTH_EXPIRED", link: "https://github.com/x" });
    const resumed = [...j, rec(3, "run_resumed", { node: "pr", reason: "environment" })];
    expect(pluginViewOf(resumed, "pr", 1, "gh.pr", false).plugin_view?.env).toBeUndefined();
  });
});
