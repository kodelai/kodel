import { describe, expect, test } from "bun:test";
import type { TaskRow } from "@kodel-ai/node-client";
import type { Card } from "@kodel-ai/ui/board-model";
import { cardItems, keyAct, queueChangeOf } from "@kodel-ai/ui/queue-model";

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
    // A held card offers to let it go under the same key.
    const held = cardItems(card("backlog", { held: "held by you" }));
    expect(held.find((i) => i.act === "hold")?.label).toBe("Let it go");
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
