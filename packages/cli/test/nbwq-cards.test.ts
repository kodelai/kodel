import { describe, expect, test } from "bun:test";
import type { TaskRow } from "@kodel-ai/node-client";
import { type Card, stopProblem } from "@kodel-ai/ui/board-model";
import { cardItems, keyAct, queueChangeOf } from "@kodel-ai/ui/queue-model";
import { limitInLog } from "../src/worker-factory";

type TaskCard = Extract<Card, { kind: "task" }>;

const task = (extra: Partial<TaskRow> = {}): TaskRow =>
  ({ key: "T-1", title: "One", status: "todo", state: "todo", ...extra }) as TaskRow;

const card = (
  column: TaskCard["column"],
  extra: Partial<TaskCard> = {},
  row?: Partial<TaskRow>,
): TaskCard => ({
  kind: "task",
  project: "p",
  task: task(row),
  column,
  ...extra,
});

const key = (k: string, mods: Partial<KeyboardEvent> = {}) =>
  ({
    key: k,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...mods,
  }) as KeyboardEvent;

describe("nbwq the actions of a task's card", () => {
  test("nbwq_a_backlog_card_offers_next_end_hold_start_and_a_session", () => {
    expect(cardItems(card("backlog")).map((i) => i.act)).toEqual([
      "next",
      "end",
      "hold",
      "start",
      "session",
    ]);
    // A held card offers to unhold it under the same key.
    const held = cardItems(card("backlog", { held: "held by you" }));
    expect(held.find((i) => i.act === "hold")?.label).toBe("Unhold");
    // A task that waits for its approval is not put in the Queue from its card.
    expect(cardItems(card("backlog", {}, { waitsForApproval: true })).map((i) => i.act)).toEqual([
      "start",
      "session",
    ]);
  });

  test("nbwq_a_queued_card_offers_pin_or_unpin_back_start_and_a_session", () => {
    expect(cardItems(card("queue")).map((i) => i.act)).toEqual([
      "next",
      "backlog",
      "start",
      "session",
    ]);
    expect(cardItems(card("queue", { pinned: true })).map((i) => i.act)).toEqual([
      "end",
      "backlog",
      "start",
      "session",
    ]);
    expect(cardItems(card("done"))).toEqual([]);
  });

  test("nbwq_each_action_asks_the_queue_the_change_of_its_column", () => {
    const keys = ["T-1"];
    // The Backlog: the top half of the Queue pins it next, the bottom half puts it last; H holds or lets go.
    expect(queueChangeOf(card("backlog"), "next")?.body).toEqual({ op: "pin_next", keys });
    expect(queueChangeOf(card("backlog"), "end")?.body).toEqual({ op: "add", keys });
    expect(queueChangeOf(card("backlog"), "queue")?.body).toEqual({ op: "add", keys });
    expect(queueChangeOf(card("backlog"), "hold")?.body).toEqual({ op: "hold", keys });
    expect(queueChangeOf(card("backlog", { held: "held by you" }), "hold")?.body).toEqual({
      op: "release",
      keys,
    });
    // The Queue: next pins, end unpins, back to the Backlog takes it out and holds it.
    expect(queueChangeOf(card("queue"), "next")?.body).toEqual({ op: "pin", keys });
    expect(queueChangeOf(card("queue", { pinned: true }), "end")?.body).toEqual({
      op: "unpin",
      keys,
    });
    expect(queueChangeOf(card("queue"), "backlog")?.body).toEqual({ op: "remove", keys });
    // What is already so, or not a change of the Queue, asks nothing.
    expect(queueChangeOf(card("queue", { pinned: true }), "next")).toBeUndefined();
    expect(queueChangeOf(card("backlog"), "backlog")).toBeUndefined();
    expect(queueChangeOf(card("backlog"), "start")).toBeUndefined();
    expect(queueChangeOf(card("backlog", {}, { waitsForApproval: true }), "next")).toBeUndefined();
  });

  test("nbwq_keys_over_a_card_are_its_actions_and_a_modifier_is_not", () => {
    expect(keyAct(key("q"))).toBe("queue");
    expect(keyAct(key("N"))).toBe("next");
    expect(keyAct(key("e"))).toBe("end");
    expect(keyAct(key("b"))).toBe("backlog");
    expect(keyAct(key("h"))).toBe("hold");
    expect(keyAct(key("s"))).toBe("start");
    expect(keyAct(key("."))).toBe("menu");
    expect(keyAct(key("ContextMenu"))).toBe("menu");
    expect(keyAct(key("F10", { shiftKey: true }))).toBe("menu");
    expect(keyAct(key("s", { metaKey: true }))).toBeUndefined();
    expect(keyAct(key("s", { ctrlKey: true }))).toBeUndefined();
    expect(keyAct(key("x"))).toBeUndefined();
  });
});

describe("nbwq why the starts stop, as the board says it", () => {
  test("nbwq_the_board_says_a_stop_short_and_in_full_with_what_to_do", () => {
    const base = { on: false, setting: true } as const;
    const limit = stopProblem({
      ...base,
      stop: { kind: "limit", until: new Date(2026, 11, 14, 15, 0).getTime(), line: "resets 3pm" },
    });
    expect(limit?.short).toBe("Engine limit until 15:00");
    expect(limit?.action).toBeUndefined();
    const launch = stopProblem({
      ...base,
      stop: {
        kind: "launch",
        line: "the agent's command was not started: claude is not signed in for the sandbox; run `kodel agent login claude` once on this machine",
      },
    });
    expect(launch?.short).toBe("Agent did not start");
    expect(launch?.action).toEqual({ kind: "command", command: "kodel agent login claude" });
    const dead = stopProblem({ ...base, stop: { kind: "dead", line: "3 workers in a row" } });
    expect(dead?.short).toBe("Paused: agents failed");
    expect(dead?.action).toEqual({ kind: "resume" });
    // The preflight's words: the engine named, the command given.
    const signIn = stopProblem({
      ...base,
      why: "claude is not signed in for the agents' sandbox: run `kodel agent login claude` on the node's machine; nothing is started",
    });
    expect(signIn?.short).toBe("claude is not signed in");
    expect(signIn?.action).toEqual({ kind: "command", command: "kodel agent login claude" });
    expect(stopProblem(base)).toBeUndefined();
  });
});

describe("nbwq an engine's limit in an agent's log", () => {
  test("nbwq_limit_in_log_reads_the_error_line_or_the_last_lines", () => {
    const at = new Date(2026, 11, 14, 13, 0).getTime();
    expect(
      limitInLog("[out] working\n[error] Claude AI usage limit reached|1797260400\n", at),
    ).toEqual({
      line: "Claude AI usage limit reached|1797260400",
      until: 1797260400_000,
    });
    expect(limitInLog("[out] step one\n[out] 5-hour limit reached ∙ resets 3pm\n", at)?.until).toBe(
      new Date(2026, 11, 14, 15, 0).getTime(),
    );
    expect(limitInLog("[error] ENOSPC: no space left on device\n", at)).toBeUndefined();
  });
});
