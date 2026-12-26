/**
 * The run window after the second GitHub e2e: the pull request card says a conflict and how its review stands (counts
 * and names, never a comment's text), a run of a task is headed by the task's title (F22), the Task panel shows the
 * task its tab names however busy the runs' stream is (F23), and the run's window can stop its agent (F24).
 */
import { describe, expect, test } from "bun:test";
import type { PullRequestCard, Session } from "@kodel-ai/node-client";
import { cardTitle } from "../../ui/src/board-model";
import { ReadAgain } from "../../ui/src/read-again";
import { prChip, pullRequestRow, reviewLine } from "../../ui/src/run-views-model";
import { runTitleOf, workTitle } from "../../ui/src/workspace-model";

const card = (extra: Partial<PullRequestCard> = {}): PullRequestCard => ({
  repo: "acme/app",
  host: "github.com",
  number: 6,
  url: "https://github.com/acme/app/pull/6",
  title: "Add truncate(text, max)",
  state: "open",
  ci: { state: "passing", total: 1, failing: [], pending: 0 },
  live: true,
  ...extra,
});

const ui = (path: string) => Bun.file(new URL(`../../ui/src/${path}`, import.meta.url)).text();

describe("the pull request card's conflicts and review", () => {
  test("pr_card_an_open_pull_request_with_conflicts_says_so_in_its_row_and_chip", () => {
    const row = pullRequestRow(card({ mergeable: false }));
    expect(row.badges.map((b) => [b.word, b.tone])).toEqual([
      ["Open", "run"],
      ["Conflicts", "bad"],
      ["CI passing", "ok"],
    ]);
    expect(prChip(card({ mergeable: false })).title).toBe(
      "acme/app #6 · Open · Conflicts · CI passing",
    );
    expect(pullRequestRow(card({ state: "draft", mergeable: false })).badges[1]?.word).toBe(
      "Conflicts",
    );
    // Not worked out yet, merging cleanly, or merged: nothing is said.
    for (const c of [
      card({ mergeable: null }),
      card({ mergeable: true }),
      card(),
      card({ state: "merged", mergeable: false }),
    ]) {
      expect(pullRequestRow(c).badges.some((b) => b.word === "Conflicts")).toBe(false);
    }
  });

  test("pr_card_the_review_line_counts_threads_and_names_who_asks_for_changes", () => {
    const reviews = {
      unresolved: 2,
      threads: 5,
      changes_requested_by: ["ann", "bob"],
      url: "https://github.com/acme/app/pull/6/files",
    };
    expect(reviewLine(card({ reviews }))).toEqual({
      text: "2 review threads unresolved · changes requested by ann, bob",
      url: "https://github.com/acme/app/pull/6/files",
    });
    expect(reviewLine(card({ reviews: { unresolved: 1 } }))?.text).toBe(
      "1 review thread unresolved",
    );
    expect(reviewLine(card({ reviews: { unresolved: 0, threads: 3 } }))?.text).toBe(
      "3 review threads, all resolved",
    );
    expect(
      reviewLine(card({ reviews: { changes_requested_by: ["a", "b", "c", "d", "e"] } }))?.text,
    ).toBe("Changes requested by a, b, c and 2 more");
    expect(reviewLine(card({ reviews: { unresolved: 0, threads: 0 } }))).toBeUndefined();
    expect(reviewLine(card({ state: "merged", reviews }))).toBeUndefined();
    expect(reviewLine(card({ reviews: { unresolved: 1, url: "javascript:alert(1)" } }))).toEqual({
      text: "1 review thread unresolved",
    });
    expect(pullRequestRow(card({ reviews })).review?.text).toContain("unresolved");
  });

  test("pr_card_the_review_is_drawn_as_text_with_a_link_to_its_page", async () => {
    const src = await ui("run-views.tsx");
    const item = src.slice(src.indexOf("export function PullRequestItem("));
    expect(item).toContain('<p class="pv-review"');
    expect(item).toContain("{r.review.text}");
    expect(item).toContain("Open the review");
    expect(src).not.toContain("dangerouslySetInnerHTML");
  });
});

const run = (extra: Partial<Session> = {}): Session =>
  ({
    id: "r_1",
    title: "add-truncate-text-max-add-truncate-text",
    pipeline: "dev",
    status: "waiting",
    step: "review",
    since: 0,
    steps: [],
    log: [],
    ...extra,
  }) as Session;

describe("f22 a run of a task is headed by the task's title", () => {
  test("f22_the_task_title_heads_a_run_whose_own_title_is_a_slug", () => {
    const tied = run({ taskKey: "GH-5", taskTitle: "Add truncate(text, max)" });
    expect(runTitleOf(tied)).toBe("Add truncate(text, max)");
    // The project's list says it as it is now; the run's own as it was given.
    expect(runTitleOf(tied, [{ key: "GH-5", title: "Add truncate(text, max) v2" }])).toBe(
      "Add truncate(text, max) v2",
    );
    expect(runTitleOf(run({ taskKey: "GH-5" }))).toBe("add-truncate-text-max-add-truncate-text");
    expect(runTitleOf(run({ title: "Fix the wait", taskKey: "GH-5", taskTitle: "x" }))).toBe(
      "Fix the wait",
    );
    expect(runTitleOf(run({ taskTitle: "x" }))).toBe("add-truncate-text-max-add-truncate-text");
  });

  test("f22_the_board_the_work_list_and_the_run_window_use_it", async () => {
    const tied = run({ taskKey: "GH-5", taskTitle: "Add truncate(text, max)" });
    expect(cardTitle({ kind: "run", project: "p", run: tied, column: "waiting" })).toBe(
      "Add truncate(text, max)",
    );
    expect(workTitle({ project: "p", run: tied } as never, new Map())).toBe(
      "Add truncate(text, max)",
    );
    const feed = await ui("task-feed.tsx");
    const tab = feed.slice(feed.indexOf("export function runWindowTitle("));
    expect(tab.slice(0, 300)).toContain("runTitleOf(session)");
    const head = feed.slice(feed.indexOf("export function TaskFeedScreen("));
    expect(head).toContain("runTitleOf(session)");
  });
});

describe("f23 the Task panel shows the task its tab names", () => {
  test("f23_a_read_is_never_dropped_for_a_newer_ask", async () => {
    const answers: string[] = [];
    const pending: ((v: string) => void)[] = [];
    let n = 0;
    const reader = new ReadAgain<string>(
      () =>
        new Promise((resolve) => {
          n += 1;
          pending.push(resolve);
        }),
      (v) => answers.push(v),
    );
    reader.ask();
    // The runs' stream changes many times while the code host answers: one more read, not twenty.
    for (let i = 0; i < 20; i++) reader.ask();
    expect(n).toBe(1);
    pending.shift()?.("GH-5 as it was");
    await Promise.resolve();
    await Promise.resolve();
    expect(answers).toEqual(["GH-5 as it was"]);
    expect(n).toBe(2);
    pending.shift()?.("GH-5 now");
    await Promise.resolve();
    await Promise.resolve();
    expect(answers).toEqual(["GH-5 as it was", "GH-5 now"]);
    reader.stop();
    reader.ask();
    expect(n).toBe(2);
  });

  test("f23_another_task_is_another_panel", async () => {
    const ws = await ui("workspace.tsx");
    const panel = ws.slice(ws.indexOf("function ProjectTaskPanel("));
    expect(panel).toMatch(/<TaskPanel\s+key=\{`\$\{project\}\\n\$\{props\.taskKey\}`\}/);
    const tp = await ui("task-panel.tsx");
    expect(tp).toContain("new ReadAgain<CardSlot>(");
  });
});

describe("f24 the run window stops its agent", () => {
  test("f24_stop_agent_sits_in_the_run_panels_actions_and_asks_first", async () => {
    const feed = await ui("task-feed.tsx");
    const panel = feed.slice(
      feed.indexOf("export function RunPanel("),
      feed.indexOf("export function runWindowTitle("),
    );
    const actions = panel.slice(panel.indexOf('id="tf-actions"'));
    expect(actions).toContain("<StopAgent");
    const stop = feed.slice(
      feed.indexOf("function StopAgent("),
      feed.indexOf("function StopAfterStep("),
    );
    // The node's own question first, then the person's yes with its flow: the route of the old screen.
    expect(stop).toContain("api.stopAgent(props.runId, undefined, props.project)");
    expect(stop).toContain("api.stopAgent(props.runId, flow, props.project)");
    expect(stop).toContain("The run stays open with its task; nothing is cancelled.");
  });
});
