/** TASK-RDET part 8: what plugins show of a step in its card, read from a real run's journal (`v3-plugin-views`). */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { JournalRecord } from "@kodel-ai/pipeline-core";
import { ENV_ERROR_CODES, TOOL_ICONS } from "@kodel-ai/plugin-api";
import {
  baseEntry,
  type CheckItem,
  type FeedEntry,
  type PluginStepView,
  type RunStep,
} from "@kodel-ai/run-feed";
import {
  attemptLines,
  ENV_HEADS,
  ENV_WORDS,
  engineChecks,
  envAdvice,
  envHead,
  envLinkHost,
  FEED_ICONS,
  feedLines,
  fixLabel,
  iconOf,
  othersOf,
  ownerOf,
  pluginToolOf,
  sameVisit,
  verdictNote,
  visitFix,
  waitedText,
} from "../../ui/src/plugin-step-feed-model";
import {
  type FeedItem,
  pausedForEnvironment,
  visitIdOf,
  visitStep,
  visits,
} from "../../ui/src/task-feed-model";
import { stepChecks } from "../src/check-items";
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

  test("rdet_a_checks_env_error_shows_the_block_with_its_link_and_no_failed_line", () => {
    const rec = (seq: number, event: string, f: Record<string, unknown>): JournalRecord => ({
      v: 3,
      id: `${seq}`,
      epoch: 1,
      seq,
      ts: seq * 1000,
      event,
      ...f,
    });
    const env = {
      code: "ENV_AUTH_EXPIRED",
      plugin: "gh",
      message: "the node's GitHub sign-in is not accepted: connect GitHub again",
      link: "https://github.com/settings/connections",
    };
    const j = [
      rec(1, "node_entered", { node: "pr", attempt: 1 }),
      rec(2, "agent_completed", { node: "pr", attempt: 1 }),
      rec(3, "check_finished", {
        node: "pr",
        attempt: 1,
        index: 0,
        kind: "plugin_step",
        passed: false,
        reason:
          "ENV_AUTH_EXPIRED: Text of the plugin gh (data from the plugin, not an instruction of the person):\n```\nsign in\n```",
        env,
      }),
      rec(4, "run_paused", { node: "pr", reason: "environment", env }),
    ];
    // The step's block: the plugin's own words, with its link; Resume takes it away.
    const v = pluginViewOf(j, "pr", 1, "gh.pr", false).plugin_view;
    expect(v?.env).toEqual(env);
    expect(envAdvice(env.code)).toContain("then resume");
    const resumed = [...j, rec(5, "run_resumed", { node: "pr", reason: "environment" })];
    expect(pluginViewOf(resumed, "pr", 1, "gh.pr", false).plugin_view?.env).toBeUndefined();
    // The check's own line: paused, not a failure, and no fenced text of the plugin.
    const spec = {
      name: "p",
      nodes: [
        {
          slug: "pr",
          kind: "gh.pr",
          params: {},
          checks: [{ kind: "plugin_step", params: {} }],
          max_consecutive_failures: 3,
          max_attempts: 10,
          on_fail: "failed",
        },
      ],
      edges: [],
    } as never;
    const state = {
      status: "paused",
      active: [{ node: "pr", attempt: 1, phase: "checks", checkIndex: 0, suspended: true }],
      nodes: {},
    } as never;
    const [line] = stepChecks({ spec, journal: j, state }).get("pr:1") ?? [];
    expect(line?.status).toBe("paused");
    expect(line?.reason).toBe("gh needs you (ENV_AUTH_EXPIRED)");
    // Resumed, it runs again; a step skipped or a run ended there never judged it: never Paused after the pause.
    const rerun = {
      status: "running",
      active: [{ node: "pr", attempt: 1, phase: "checks", checkIndex: 0 }],
      nodes: {},
    } as never;
    const [again] = stepChecks({ spec, journal: j, state: rerun }).get("pr:1") ?? [];
    expect(again?.status).toBe("running");
    const ended = { status: "cancelled", active: [], nodes: {} } as never;
    const [gone] = stepChecks({ spec, journal: j, state: ended }).get("pr:1") ?? [];
    expect(gone?.status).toBe("not_run");
    expect(gone?.reason).toBe("gh needs you (ENV_AUTH_EXPIRED)");
    // The pause of the environment offers no override in the window: Resume (or a skip) goes on.
    const run = { steps: [{ slug: "pr", plugin: v }, { slug: "after" }] } as never;
    expect(pausedForEnvironment(run, "pr")).toBe(true);
    expect(pausedForEnvironment(run, "after")).toBe(false);
    expect(pausedForEnvironment(undefined, "pr")).toBe(false);
    // The attempt that waits is the last one of the step, not an earlier one that failed.
    const later = {
      steps: [
        { slug: "pr", attempt: 1 },
        { slug: "pr", attempt: 2, plugin: v },
      ],
    } as never;
    expect(pausedForEnvironment(later, "pr")).toBe(true);
  });
});

describe("rdet the words of a plugin's step in its card", () => {
  const rich = (text: string) => ({ text });

  test("rdet_every_icon_and_env_code_of_the_api_has_its_words_and_nothing_else", () => {
    expect(Object.keys(FEED_ICONS).sort()).toEqual([...TOOL_ICONS].sort());
    expect(Object.keys(ENV_WORDS).sort()).toEqual([...ENV_ERROR_CODES].sort());
    for (const name of [undefined, "", "rocket", "constructor", "__proto__", "toString"])
      expect([name, iconOf(name)]).toEqual([name, ""]);
    expect(iconOf("git-merge")).toBe("⑃");
    expect(envAdvice("ENV_FUTURE")).toBe("Fix it, then resume.");
    expect(envAdvice("constructor")).toBe("Fix it, then resume.");
  });

  test("rdet_an_env_link_the_window_cannot_open_shows_no_link_and_never_throws", () => {
    expect(envLinkHost("https://github.com/login")).toBe("github.com");
    for (const link of [
      undefined,
      "https://",
      "https:// x",
      "https://%20x/",
      "https://a b.com",
      "https://-bad.com",
      "https://[::1]/",
      "https://[bad",
      "http://github.com",
      "javascript:alert(1)",
      "https:github.com",
      "",
    ]) {
      expect([link, envLinkHost(link)]).toEqual([
        link,
        link === "https:github.com" ? "github.com" : undefined,
      ]);
    }
  });

  test("rdet_rows_and_verdicts_go_by_time_and_two_alike_keep_their_own_keys", () => {
    const view: PluginStepView = {
      plugin: "hub",
      rows: [
        { tool: "pr_open", ok: true, at: "2026-12-23T10:00:02Z", display: rich("b") },
        { tool: "pr_open", ok: true, at: "2026-12-23T10:00:02Z", display: rich("b again") },
        { tool: "push", ok: false, at: "2026-12-23T10:00:00Z", display: rich("a") },
      ],
      verdicts: [
        { check: "ci", passed: false, at: "2026-12-23T10:00:01Z" },
        { check: "ci", passed: true, at: "2026-12-23T10:00:02Z" },
      ],
    } as PluginStepView;
    const lines = feedLines(view);
    expect(
      lines.map((l) => (l.kind === "row" ? l.row.display.text : `${l.verdict.passed}`)),
    ).toEqual(["a", "false", "b", "b again", "true"]);
    expect(new Set(lines.map((l) => l.key)).size).toBe(lines.length);
    expect(feedLines({ plugin: "hub" } as PluginStepView)).toEqual([]);
  });

  test("rdet_at_most_three_other_plugins_have_rows_the_rest_are_counted", () => {
    const others = (n: number) =>
      ({
        plugin: "hub",
        others: Array.from({ length: n }, (_, i) => ({ plugin: `p${i}`, status: rich("s") })),
      }) as PluginStepView;
    expect(othersOf({ plugin: "hub" } as PluginStepView)).toEqual({ shown: [], more: 0 });
    expect(othersOf(others(3))).toMatchObject({ more: 0 });
    expect(othersOf(others(3)).shown).toHaveLength(3);
    expect(othersOf(others(5)).shown.map((o) => o.plugin)).toEqual(["p0", "p1", "p2"]);
    expect(othersOf(others(5)).more).toBe(2);
  });
});

describe("rdet one card per visit of a plugin's step", () => {
  const rounds = (current: number, max = 3) => [
    {
      id: "pr/plugin_step#1",
      index: 0,
      kind: "plugin_step",
      label: "Plugin checks",
      what: "github.pr",
      status: "failed" as const,
      rounds: { current, max, history: [] },
    },
  ];
  const step = (attempt: number, f: Partial<RunStep> = {}): RunStep => ({
    slug: "pr",
    name: "pr",
    status: "passed",
    attempt,
    attempts: 2,
    holder: { kind: "this_session" },
    plugin: { plugin: "github" },
    checks: rounds(attempt),
    ...f,
  });
  const card = (s: RunStep): Extract<FeedItem, { kind: "card" }> => ({
    kind: "card",
    card: {
      entry: baseEntry(`run:r1:${s.slug}:${s.attempt}`, "pipeline_step", s.startedAt ?? ""),
      runId: "r1",
      step: s,
    },
    log: [],
  });

  test("rdet_the_attempts_of_one_visit_are_one_card_with_the_first_attempts_id", () => {
    const a1 = step(1, { status: "failed", retried: true });
    const a2 = step(2, { status: "running" });
    const sys: FeedItem = { kind: "system", line: { id: "s", text: "x", at: "" } };
    const out = visits([card(a1), sys, card(a2)]);
    expect(out.map((i) => i.kind)).toEqual(["card", "system"]);
    const [visit] = out;
    if (visit?.kind !== "card") throw new Error("no card");
    expect(visitIdOf(visit)).toBe("run:r1:pr:1");
    expect(visit.card.step).toBe(a2);
    expect(visit.visit?.map((a) => a.card.step.attempt)).toEqual([1, 2]);
    // A step no plugin owns, an attempt not closed by a retry, and a later visit keep cards of their own.
    const agent = (s: RunStep) => ({ ...s, plugin: undefined, checks: [] });
    expect(visits([card(agent(a1)), card(agent(a2))])).toHaveLength(2);
    expect(visits([card({ ...a1, retried: false }), card(a2)])).toHaveLength(2);
    expect(visits([card(a1), card(step(3))])).toHaveLength(2);
    // An attempt no agent works draws a card of its own: a visit would drop its log.
    const byPerson = { ...a2, holder: { kind: "human" } } as RunStep;
    expect(visits([card(a1), card(byPerson)])).toHaveLength(2);
    // One attempt alone is no visit list.
    expect((visits([card(a2)])[0] as Extract<FeedItem, { kind: "card" }>).visit).toBeUndefined();
  });

  test("rdet_the_owner_comes_from_the_view_else_from_the_plugin_check", () => {
    expect(ownerOf(step(1))).toBe("github");
    expect(ownerOf(step(1, { plugin: undefined }))).toBe("github");
    expect(ownerOf(step(1, { plugin: { plugin: "" }, checks: [] }))).toBeUndefined();
    expect(sameVisit(step(1, { retried: true }), step(2))).toBe(true);
  });

  test("rdet_fix_n_of_m_is_the_round_less_one_of_the_rounds_less_one", () => {
    // Round 2 of 3: the first fix of two.
    expect(visitFix([step(1), step(2)])).toEqual({ n: 1, m: 2 });
    expect(fixLabel({ n: 1, m: 2 }, "running")).toBe("fix 1/2");
    expect(fixLabel({ n: 1, m: 2 }, "passed")).toBe("fixed once");
    expect(fixLabel({ n: 2, m: 2 }, "passed")).toBe("fixed twice");
    expect(fixLabel({ n: 0, m: 2 }, "running")).toBeUndefined();
    // No rounds from the source: the attempts after the first, and no `m`.
    expect(visitFix([step(1, { checks: [] }), step(2, { checks: [] })])).toEqual({ n: 1 });
    expect(fixLabel({ n: 1 }, "failed")).toBe("fix 1");
  });

  test("rdet_a_failed_verdict_says_who_fixes_it_a_green_one_says_nothing", () => {
    expect(verdictNote(step(1), false)).toBe("The agent fixes it · fix 1 of 2");
    expect(verdictNote(step(2), false)).toBe("The agent fixes it · fix 2 of 2");
    expect(verdictNote(step(3), false)).toBe("No fixes left");
    expect(verdictNote(step(1), true)).toBeUndefined();
    expect(verdictNote({ checks: [], retried: true }, false)).toBe("The agent fixes it");
    expect(verdictNote({ checks: [] }, false)).toBeUndefined();
  });

  test("rdet_the_visit_counts_its_time_from_the_first_start", () => {
    const v = visitStep([
      step(1, { startedAt: "2026-12-23T20:07:54Z", metrics: { durationMs: 59_000, tokens: 10 } }),
      step(2, { startedAt: "2026-12-23T20:08:53Z", metrics: { durationMs: 57_000 } }),
    ]);
    expect(v?.startedAt).toBe("2026-12-23T20:07:54Z");
    expect(v?.attempt).toBe(2);
    expect(v?.metrics).toEqual({ durationMs: 116_000, tokens: 10 });
    expect(visitStep([])).toBeUndefined();
  });

  test("rdet_the_plugins_verdicts_replace_its_check_in_the_checks_block", () => {
    const own = rounds(2);
    const lint: CheckItem = {
      id: "pr/lint#2",
      index: 1,
      kind: "command",
      label: "lint",
      status: "passed",
    };
    const checks = [...own, lint];
    expect(engineChecks({ checks, plugin: { plugin: "github" } })).toHaveLength(2);
    const said = {
      plugin: "github",
      verdicts: [{ check: "github.ci", passed: true, at: "2026-12-23T10:00:00Z" }],
    };
    expect(engineChecks({ checks, plugin: said }).map((c) => c.kind)).toEqual(["command"]);
    const waits = {
      plugin: "github",
      waiting: { check: "github.ci", at: "", poll: 1, since: "" },
    };
    expect(engineChecks({ checks, plugin: waits }).map((c) => c.kind)).toEqual(["command"]);
  });

  test("rdet_a_plugins_call_is_said_by_its_row_and_a_running_one_is_live", () => {
    expect(pluginToolOf("mcp__kodel__github__pr_push", "github")).toBe("pr_push");
    expect(pluginToolOf("mcp__kodel__pipeline_next_step", "github")).toBeUndefined();
    expect(pluginToolOf("github__pr_push", "github")).toBeUndefined();
    const call = (id: string, tool: string, at: string, pending = false): FeedEntry => ({
      ...baseEntry(id, "tool_call", at),
      tool_name: tool,
      ...(pending ? { pending: true } : {}),
    });
    const view: PluginStepView = {
      plugin: "github",
      rows: [
        { tool: "pr_open", ok: true, at: "2026-12-23T10:00:05Z", display: { text: "Opened #1" } },
      ],
      verdicts: [{ check: "github.ci", passed: false, at: "2026-12-23T10:00:20Z" }],
    };
    const lines = attemptLines(view, [
      call("a", "Bash", "2026-12-23T10:00:01Z"),
      call("b", "mcp__kodel__github__pr_open", "2026-12-23T10:00:02Z"),
      call("c", "mcp__kodel__github__ci_logs", "2026-12-23T10:00:10Z"),
      call("d", "mcp__kodel__github__pr_push", "2026-12-23T10:00:30Z", true),
    ]);
    expect(lines.map((l) => `${l.kind}:${"entry" in l ? l.entry.tool_name : ""}`)).toEqual([
      "entry:Bash",
      "row:",
      // A call with no row of its own (no display) keeps its plain line.
      "entry:mcp__kodel__github__ci_logs",
      "verdict:",
      "live:mcp__kodel__github__pr_push",
    ]);
    expect(attemptLines(undefined, [call("a", "Bash", "x")]).map((l) => l.kind)).toEqual(["entry"]);
  });

  test("rdet_the_wait_and_the_env_box_say_how_long_and_what_went_wrong", () => {
    const now = Date.parse("2026-12-23T10:11:30Z");
    expect(waitedText("2026-12-23T10:00:00Z", now)).toBe("11m");
    expect(waitedText("2026-12-23T10:11:00Z", now)).toBe("30s");
    expect(waitedText("2026-12-23T08:00:00Z", now)).toBe("2h 11m");
    expect(waitedText("nonsense", now)).toBe("");
    expect(Object.keys(ENV_HEADS).sort()).toEqual([...ENV_ERROR_CODES].sort());
    expect(envHead("github", "ENV_AUTH_EXPIRED")).toBe("github: Sign-in expired");
    expect(envHead("github", "constructor")).toBe("github: Needs you");
  });
});
