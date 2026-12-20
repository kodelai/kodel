import { describe, expect, test } from "bun:test";
import {
  type AutostartView,
  type Session,
  type TaskRow,
  waitsForPerson,
} from "@kodel-ai/node-client";
import {
  BOARD_COLUMN,
  boardOf,
  type Card,
  cardError,
  cardNote,
  cardNoteHint,
  cardTitle,
  cardTone,
  DONE_SHOWN,
  pauseLine,
  queueHead,
  taskOfCard,
  tasksAfterRead,
  tasksReader,
  tasksReadKey,
  whenText,
} from "@kodel-ai/ui/board-model";

/** The node starts what it holds. */
const ON: AutostartView = { on: true, setting: true };

const run = (id: string, status: Session["status"], since: number, taskKey?: string): Session => ({
  id,
  title: id,
  pipeline: "dev",
  status,
  step: "impl",
  since,
  steps: [],
  log: [],
  ...(taskKey === undefined ? {} : { taskKey }),
});

const task = (key: string, state: TaskRow["state"], extra: Partial<TaskRow> = {}): TaskRow => ({
  key,
  title: key,
  state,
  status: state,
  runCount: 0,
  ...extra,
});

const ids = (cards: Card[]) => cards.map((c) => (c.kind === "task" ? c.task.key : c.run.id));

describe("board the columns of the home", () => {
  test("board_tasks_and_runs_land_in_their_columns", () => {
    const board = boardOf([
      {
        id: "etude",
        // The node's Queue holds T-4 (TASK-NBWQ: only what it says is queued).
        autostart: { ...ON, queue: ["T-4"] },
        sessions: [
          run("r-run", "running", 10, "T-1"),
          run("r-gate", "waiting", 20, "T-2"),
          run("r-fail", "failed", 5),
          run("r-done", "done", 30, "T-3"),
        ],
        tasks: [
          task("T-1", "progress"),
          task("T-2", "progress"),
          task("T-3", "progress"),
          task("T-4", "todo"),
          task("T-5", "todo", { waitsForApproval: true }),
          task("T-6", "todo", { blockedBy: ["T-4"] }),
          task("T-7", "done"),
        ],
      },
    ]);
    expect(ids(board.running)).toEqual(["r-run"]);
    // What waits the longest first.
    expect(ids(board.waiting)).toEqual(["r-fail", "r-gate"]);
    // T-7 is done with no run: a card of its own, after the run (its source said no time).
    expect(ids(board.done)).toEqual(["r-done", "T-7"]);
    // A task a run works on is its run's card; one whose run ended is open again.
    expect(ids(board.queue)).toEqual(["T-4"]);
    expect(ids(board.backlog)).toEqual(["T-3", "T-5", "T-6"]);
  });

  test("e2e_board_a_run_card_carries_its_tasks_title_and_a_canceled_task_is_one_card", () => {
    const board = boardOf([
      {
        id: "shop",
        sessions: [
          {
            ...run("r-gh", "running", 10, "GH-3"),
            title: "a-coupon-is-refused-on-its-last-valid-da",
          },
          run("r-cn1", "canceled", 5, "TASK-CNCC"),
          run("r-cn2", "canceled", 8, "TASK-CNCC"),
          run("r-old", "canceled", 3),
        ],
        tasks: [
          task("GH-3", "progress", { title: "A coupon is refused on its last valid day" }),
          task("TASK-CNCC", "todo", { waitsForApproval: true }),
        ],
      },
    ]);
    // The run of a tracker's task is headed by the task's title, not its branch's slug.
    const gh = board.running[0];
    expect(gh === undefined ? "" : cardTitle(gh)).toBe("A coupon is refused on its last valid day");
    // The task is open again after its canceled runs: one card, the task's; the canceled run is said by its hold on
    // hover, not in the card's words (TASK-NBWQ).
    expect(ids(board.done)).toEqual(["r-old"]);
    expect(ids(board.backlog)).toEqual(["TASK-CNCC"]);
    const cncc = board.backlog[0];
    expect(cncc === undefined ? "" : cardNote(cncc)).toBe("waits for your approval");
  });

  test("board_a_node_that_says_nothing_of_autostart_queues_nothing", () => {
    const board = boardOf([{ id: "p", sessions: [], tasks: [task("T-1", "todo")] }]);
    expect(ids(board.queue)).toEqual([]);
    expect(ids(board.backlog)).toEqual(["T-1"]);
  });

  test("board_tasks_off_shows_only_runs", () => {
    const board = boardOf([{ id: "p", autostart: ON, sessions: [run("r", "running", 1)] }]);
    expect(ids(board.running)).toEqual(["r"]);
    expect(board.backlog).toEqual([]);
  });

  test("e2e_ux_11_a_task_done_in_its_tracker_with_no_run_is_in_done_and_the_column_stays_bounded", () => {
    const sessions = [run("r-1", "done", 50, "T-RUN"), run("r-2", "done", 10)];
    const closed = Array.from({ length: DONE_SHOWN }, (_, i) =>
      task(`C-${i}`, "done", { status: "closed", changedAt: 100 + i }),
    );
    const board = boardOf([
      {
        id: "p",
        sessions,
        tasks: [
          // A run of it stands for it: one card, the run's.
          task("T-RUN", "done", { changedAt: 999 }),
          task("T-OLD", "done", { changedAt: 1 }),
          ...closed,
        ],
      },
    ]);
    expect(board.done).toHaveLength(DONE_SHOWN);
    // Newest first, tasks by when they last changed and runs by when they started: the oldest fall off.
    expect(ids(board.done).slice(0, 2)).toEqual([`C-${DONE_SHOWN - 1}`, `C-${DONE_SHOWN - 2}`]);
    expect(ids(board.done)).not.toContain("T-RUN");
    expect(ids(board.done)).not.toContain("T-OLD");
    expect(ids(board.done)).not.toContain("r-2");
    const one = board.done[0];
    expect(one === undefined ? "" : cardNote(one)).toBe("closed · no run");
    expect(one === undefined ? "" : cardTone(one)).toBe("done");
  });

  test("board_done_is_the_newest_few", () => {
    const sessions = Array.from({ length: DONE_SHOWN + 5 }, (_, i) => run(`r${i}`, "done", i));
    const done = boardOf([{ id: "p", sessions }]).done;
    expect(done).toHaveLength(DONE_SHOWN);
    expect(ids(done)[0]).toBe(`r${DONE_SHOWN + 4}`);
  });

  test("board_cards_name_their_task_and_where_they_stand", () => {
    const board = boardOf([
      {
        id: "p",
        autostart: { ...ON, queue: ["T-3"] },
        sessions: [
          {
            ...run("r", "waiting", 1, "T-1"),
            need: "approve",
            step: "approve",
            decisions: [{ kind: "gate", node: "review", prompt: "", command: "" }],
          },
        ],
        tasks: [task("T-2", "todo", { waitsForApproval: true }), task("T-3", "todo")],
      },
    ]);
    const [gate] = board.waiting;
    const [approval] = board.backlog;
    const [queued] = board.queue;
    if (!gate || !approval || !queued) throw new Error("missing cards");
    expect(taskOfCard(gate)).toBe("T-1");
    expect(cardNote(gate)).toBe("waiting for you · review");
    expect(cardNote(approval)).toBe("waits for your approval");
    // A queued card says nothing its column says already (TASK-NBWQ).
    expect(cardNote(queued)).toBe("");
  });

  test("e2e_left_8_a_task_that_waits_for_approval_says_it_in_the_windows_words_and_how", () => {
    const board = boardOf([
      {
        id: "p",
        sessions: [],
        tasks: [task("T-2", "todo", { waitsForApproval: true }), task("T-3", "todo")],
      },
    ]);
    const [approval, other] = board.backlog;
    if (!approval || !other) throw new Error("missing cards");
    expect(cardNote(approval)).not.toContain("task approve");
    expect(cardNoteHint(approval)).toContain("kodel task approve T-2");
    expect(cardNoteHint(approval)).toContain("Start runs it now");
    expect(cardNoteHint(other)).toBeUndefined();
  });

  test("run_feed_a_waiting_run_says_it_waits_for_you_at_its_step_not_the_need_twice", () => {
    const card = (over: Partial<Session>): Card => ({
      kind: "run",
      project: "p",
      run: { ...run("r", "waiting", 1), ...over },
      column: "waiting",
    });
    // The engine's word for a gate is the session's `step`; the gate's slug comes from what waits.
    const gate = card({
      need: "approve",
      step: "approve",
      headline: "Step «plan-approval» waits for your decision",
    });
    expect(cardNote(gate)).toBe("waiting for you · plan-approval");
    expect(cardNote(card({ need: "approve", step: "approve" }))).toBe("waiting for you");
    expect(
      cardNote(
        card({
          need: "paused",
          step: "paused",
          decisions: [{ kind: "pause", node: "impl", prompt: "", command: "" }],
        }),
      ),
    ).toBe("paused · impl");
    expect(cardNote(card({ need: "pipeline_edit", step: "pipeline edit" }))).toBe(
      "pipeline change",
    );
  });

  test("run_feed_green_is_only_for_a_run_that_passed", () => {
    const board = boardOf([
      {
        id: "p",
        sessions: [
          run("r-done", "done", 3),
          { ...run("r-cancel", "canceled", 2), step: "canceled" },
          run("r-fail", "failed", 1),
        ],
      },
    ]);
    const tone = (id: string) => {
      const c = [...board.done, ...board.waiting].find((x) => x.kind === "run" && x.run.id === id);
      if (!c) throw new Error(id);
      return cardTone(c);
    };
    expect([tone("r-done"), tone("r-cancel"), tone("r-fail")]).toEqual([
      "done",
      "canceled",
      "failed",
    ]);
  });

  test("task_zdxq_a_run_whose_agent_exited_waits_for_me_as_an_error", () => {
    const dead: Session = {
      ...run("r-dead", "running", 3, "T-1"),
      step: "plan",
      agentExited: {
        agent: "kw-r-dead",
        label: "exited (1)",
        code: 1,
        line: "claude said: error: unknown option '--permission-prompts'",
      },
    };
    const board = boardOf([
      {
        id: "p",
        autostart: ON,
        sessions: [dead, run("r-run", "running", 4, "T-2"), run("r-gate", "waiting", 5)],
        tasks: [task("T-1", "progress"), task("T-2", "progress")],
      },
    ]);
    expect(ids(board.running)).toEqual(["r-run"]);
    expect(ids(board.waiting)).toEqual(["r-dead", "r-gate"]);
    // Its task is its run's card, not open again in the backlog.
    expect(ids(board.backlog)).toEqual([]);
    const [card, gate] = board.waiting;
    if (!card || !gate) throw new Error("missing cards");
    expect(cardNote(card)).toBe(
      "agent exited (1): claude said: error: unknown option '--permission-prompts'",
    );
    expect(cardError(card)).toBe(true);
    expect(cardError(gate)).toBe(false);
    const lost: Card = {
      kind: "run",
      project: "p",
      column: "waiting",
      run: { ...dead, agentExited: { agent: "a", label: "lost" } },
    };
    expect(cardNote(lost)).toBe("agent lost");
    // A failed run is drawn as an error too; a run at work is not.
    const failed = boardOf([{ id: "p", autostart: ON, sessions: [run("r-f", "failed", 1)] }])
      .waiting[0];
    if (!failed) throw new Error("missing card");
    expect(cardError(failed)).toBe(true);
    // It counts as waiting for the person, as a gate does.
    expect(
      [dead, run("r-run", "running", 4), run("r-gate", "waiting", 5)]
        .filter(waitsForPerson)
        .map((s) => s.id),
    ).toEqual(["r-dead", "r-gate"]);
  });
});

describe("zdxq the queue says why it does not start", () => {
  const tasks = [task("T-1", "todo"), task("T-2", "todo")];

  test("zdxq_the_queue_is_the_node_s_and_a_ready_task_it_left_out_says_no_rule", () => {
    const board = boardOf([{ id: "p", autostart: { ...ON, queue: ["T-2"] }, sessions: [], tasks }]);
    expect(ids(board.queue)).toEqual(["T-2"]);
    const [left] = board.backlog;
    if (!left) throw new Error("no card");
    expect(cardNote(left)).toBe("no rule starts it");
  });

  test("nbwq_a_queued_card_says_only_its_own_why_never_the_queues_pause", () => {
    // The pause, Autostart off and a full place are said once, on the lane of Running (TASK-NBWQ): a card says only
    // why the node does not take that task.
    const pause = { by: "laptop", at: 1 };
    const note = (autostart: AutostartView) => {
      const [card] = boardOf([
        { id: "p", autostart: { ...autostart, queue: ["T-1"] }, sessions: [], tasks },
      ]).queue;
      return card === undefined ? undefined : cardNote(card);
    };
    expect(note({ on: false, setting: true, paused: pause, why: "paused" })).toBe("");
    expect(note({ on: false, setting: true, node_paused: pause, why: "paused" })).toBe("");
    expect(note({ on: false, setting: false, why: "off" })).toBe("");
    const member = { key: "T-1", by: "dispatcher" as const, pinned: false, why: "after T-2" };
    expect(note({ ...ON, members: [member] })).toBe("after T-2");
    // Who put it in is not said on the card, whoever it was.
    for (const by of ["person", "manager", "autostart", "dispatcher"] as const) {
      expect(note({ ...ON, members: [{ key: "T-1", by, pinned: false }] })).toBe("");
    }
  });

  test("zdxq_the_head_of_the_queue_says_who_paused_it_and_what_start_resumes", () => {
    const pause = { by: "laptop", at: 1 };
    const one = (autostart: AutostartView) =>
      queueHead([{ id: "p", autostart, sessions: [] }], false);
    // The project's own pause: Start resumes the project.
    expect(one({ on: false, setting: true, paused: pause, why: "x" })).toEqual({
      target: { scope: "project", project: "p" },
      paused: true,
      pause,
    });
    // The node's pause holds every project: Start resumes the node, on the board of one project too.
    expect(one({ on: false, setting: true, node_paused: pause, why: "x" })).toMatchObject({
      target: { scope: "node" },
      paused: true,
      pause,
    });
    // The setting is the node's file: no button, the line says where.
    expect(one({ on: false, setting: false, why: "x" })).toMatchObject({
      paused: true,
      line: "autostart is off in the node's settings",
    });
    expect(one({ on: false, setting: false, why: "x" }).target).toBeUndefined();
    // Dead workers: the switch lifts it as it lifts a pause; the lane says it short, the banner in full (TASK-NBWQ).
    const dead = "3 workers in a row ended outside a wait; the node starts nothing more";
    expect(one({ on: false, setting: true, why: dead })).toMatchObject({
      paused: true,
      line: "Paused: agents failed",
      problem: { action: { kind: "resume" } },
    });
    // The limits.
    expect(one({ ...ON, full: { workers: 2, max_workers: 2, waiting: 1, max_open: 3 } }).line).toBe(
      "limit reached: 2 of 2 agents at work",
    );
    // Every project: the node's button, and the projects that do not start, by name.
    const all = queueHead(
      [
        { id: "a", autostart: { on: false, setting: true, paused: pause, why: "x" }, sessions: [] },
        { id: "b", autostart: ON, sessions: [] },
      ],
      true,
    );
    expect(all).toMatchObject({
      target: { scope: "node" },
      paused: false,
      line: "a: paused",
    });
  });

  test("e2e_github_f3_every_project_s_board_says_why_one_project_cannot_start", () => {
    const why =
      "claude is not signed in for the agents' sandbox: run `kodel agent login claude` on the node's machine; nothing is started";
    const all = queueHead(
      [
        {
          id: "e2e-project",
          autostart: {
            on: false,
            setting: true,
            why,
            stop: { kind: "blocked", line: why, command: "kodel agent login claude" },
          },
          sessions: [],
        },
      ],
      true,
    );
    // The banner over the board: the whole reason, the command, and the Readiness page.
    expect(all).toMatchObject({
      line: "e2e-project: claude is not signed in",
      problem_project: "e2e-project",
      problem: {
        long: why,
        readiness: true,
        action: { kind: "command", command: "kodel agent login claude" },
      },
    });
    // A long reason the board cannot say in a few words is still given in full in the banner.
    const long = queueHead(
      [
        {
          id: "p",
          autostart: { on: false, setting: true, why: `the tracker ${"x".repeat(60)} cannot` },
          sessions: [],
        },
      ],
      true,
    );
    expect(long.line).toBe("p: Cannot start tasks");
    expect(long.problem?.long).toContain("the tracker");
    // Once the cause is gone, no reason and no banner.
    const on = queueHead([{ id: "p", autostart: { on: true, setting: true }, sessions: [] }], true);
    expect(on.line).toBeUndefined();
    expect(on.problem).toBeUndefined();
  });

  test("e2e_ux_20_a_pause_is_not_named_by_who_made_it", () => {
    const pause = { by: "e2e playwright", at: Date.UTC(2026, 11, 7, 20, 37) };
    const clock = (at: number) => new Date(at).toISOString().slice(11, 16);
    expect(pauseLine(false, pause, clock)).toBe("Paused · 20:37");
    expect(pauseLine(true, pause, clock)).toBe("Node paused · 20:37");
    // Every project's board: a paused project says only that.
    const all = queueHead(
      [
        { id: "a", autostart: { on: false, setting: true, paused: pause, why: "x" }, sessions: [] },
        {
          id: "b",
          autostart: { on: false, setting: true, why: "no pipeline loads" },
          sessions: [],
        },
      ],
      true,
    );
    expect(all.detail).toBe("a: paused\nb: no pipeline loads");
    expect(JSON.stringify(all)).not.toContain("e2e playwright");
  });

  test("e2e_board_every_project_lists_why_each_queue_waits_and_which_one_start_lifts", () => {
    const pause = { by: "laptop", at: 1 };
    const all = queueHead(
      [
        { id: "a", autostart: { on: false, setting: true, paused: pause, why: "x" }, sessions: [] },
        {
          id: "b",
          autostart: { on: false, setting: true, why: "no pipeline loads" },
          sessions: [],
        },
        { id: "c", autostart: ON, sessions: [] },
      ],
      true,
    );
    // The node's button pauses every project; the paused one is listed with its own Start.
    expect(all).toMatchObject({
      target: { scope: "node" },
      paused: false,
      line: "2 projects do not start",
      projects: [
        { id: "a", why: "paused", paused: true },
        { id: "b", why: "no pipeline loads", paused: false },
      ],
    });
  });
});

describe("the queue's reasons", () => {
  test("e2e_left_6_reason_lines_wrap_instead_of_being_cut", async () => {
    const css = await Bun.file(new URL("../../ui/src/app.css", import.meta.url)).text();
    for (const sel of [".ws-qhead > span", ".ws-qmore", ".ws-qlist li > span"]) {
      const at = css.indexOf(`${sel} {`);
      const rule = css.slice(at, css.indexOf("}", at));
      expect(at).toBeGreaterThan(-1);
      expect(rule).not.toContain("nowrap");
      expect(rule).not.toContain("ellipsis");
    }
  });
});

describe("runs of one task", () => {
  test("e2e_left_9_cards_of_runs_of_one_task_say_when_each_ran", () => {
    const t1 = new Date(2026, 11, 6, 9, 5).getTime();
    const t2 = new Date(2026, 11, 7, 21, 4).getTime();
    const board = boardOf([
      {
        id: "p",
        sessions: [
          run("a", "canceled", t1, "GH-2"),
          run("b", "canceled", t2, "GH-2"),
          run("c", "done", t2, "T-9"),
        ],
        tasks: [task("GH-2", "done"), task("T-9", "done")],
      },
    ]);
    const notes = board.done.map((c) => cardNote(c));
    expect(notes).toHaveLength(3);
    const [b, , a] = board.done.map((c) => cardNote(c));
    expect(a).toMatch(/^canceled · Dec 6, 09:05$/);
    expect(b).toMatch(/^canceled · (Dec 7, )?21:04$/);
    // A run alone on the board for its task says no time.
    expect(notes).toContain("done");
    expect(whenText(t2, t2 + 60_000)).toBe("21:04");
  });
});

describe("the board beside the run's window", () => {
  const rule = (css: string, sel: string) => {
    const at = css.indexOf(`${sel} {`);
    return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
  };

  test("e2e_left_5_columns_narrow_with_the_room_and_nothing_paints_over_a_neighbour", async () => {
    const css = await Bun.file(new URL("../../ui/src/app.css", import.meta.url)).text();
    expect(BOARD_COLUMN).toBe("minmax(112px, 260px)");
    expect(rule(css, ".ws-board")).not.toContain("max-content");
    expect(rule(css, ".ws-board")).toContain("minmax(112px, 260px)");
    expect(rule(css, ".ws-col")).toContain("min-width: 0");
    expect(rule(css, ".ws-col > *")).toContain("max-width: 100%");
    expect(rule(css, ".ws-cacts")).toContain("flex-wrap: wrap");
    expect(rule(css, ".ws-cfoot")).toContain("flex-wrap: wrap");
  });
});

describe("nbwq the Queue on the board (TASK-NBWQ)", () => {
  test("nbwq_board_queue_is_members_in_order_with_pins_and_backlog_marks", () => {
    const tasks = [
      task("T-1", "todo"),
      task("T-2", "todo"),
      task("T-3", "todo"),
      task("T-4", "todo"),
    ];
    const board = boardOf([
      {
        id: "p",
        autostart: {
          ...ON,
          queue: ["T-3", "T-1"],
          members: [
            { key: "T-3", by: "person", pinned: true },
            {
              key: "T-1",
              by: "dispatcher",
              pinned: false,
              why: "T-1 waits after T-3 (dispatcher)",
            },
          ],
          why_not: { "T-2": "held by you", "T-4": "after T-9" },
          places: { "T-4": 0, "T-2": 1 },
        },
        sessions: [],
        tasks,
      },
    ]);
    expect(ids(board.queue)).toEqual(["T-3", "T-1"]);
    const [first, second] = board.queue;
    expect(first?.kind === "task" && first.pinned).toBe(true);
    expect(second?.kind === "task" && second.by).toBe("dispatcher");
    expect(second && cardNote(second)).toBe("T-1 waits after T-3 (dispatcher)");
    // The Backlog in the node's order, each card with why it is not taken; a held one says so.
    expect(ids(board.backlog)).toEqual(["T-4", "T-2"]);
    const [after, held] = board.backlog;
    expect(after && cardNote(after)).toBe("after T-9");
    expect(held?.kind === "task" && held.held).toBe("held by you");
  });
});

describe("nbwq a held card says nothing in words", () => {
  test("nbwq_a_hold_of_any_kind_is_the_cards_pause_icon_with_no_words_and_no_run_id", () => {
    const note = (why: string) => {
      const [card] = boardOf([
        {
          id: "p",
          autostart: { ...ON, queue: [], why_not: { "T-1": why } },
          sessions: [],
          tasks: [task("T-1", "todo")],
        },
      ]).backlog;
      return card === undefined
        ? undefined
        : { note: cardNote(card), held: card.kind === "task" ? card.held : undefined };
    };
    for (const why of ["held by you", "held: new task", "held: last run cancelled"]) {
      expect(note(why)).toEqual({ note: "", held: why });
    }
    // What is no hold still says why.
    expect(note("after T-2")).toEqual({ note: "after T-2", held: undefined });
  });
});

describe("f25 a task whose pull request was closed unmerged", () => {
  const PR_CLOSED = "held: its pull request was closed unmerged";

  test("f25_the_board_matches_the_kind_of_the_hold_never_its_words", () => {
    const [card] = boardOf([
      {
        id: "p",
        autostart: { ...ON, queue: [], why_not: { "GH-7": PR_CLOSED } },
        sessions: [],
        tasks: [task("GH-7", "todo")],
      },
    ]).backlog;
    expect(card?.kind === "task" ? card.prClosed : true).toBeUndefined();
  });

  test("f25_the_reopened_task_is_in_the_backlog_held_and_its_card_says_why_with_start_in_sight", () => {
    const board = boardOf([
      {
        id: "p",
        autostart: {
          ...ON,
          queue: [],
          why_not: { "GH-7": PR_CLOSED },
          holds: { "GH-7": "pr_closed" },
        },
        sessions: [run("r-7", "done", 10, "GH-7")],
        tasks: [task("GH-7", "todo")],
      },
    ]);
    // The finished run stays in Done as history; the task, open again, is a card of its own in the Backlog.
    expect(ids(board.done)).toEqual(["r-7"]);
    expect(ids(board.backlog)).toEqual(["GH-7"]);
    const [card] = board.backlog;
    expect(card?.kind === "task" ? card.prClosed : undefined).toBe(true);
    expect(card?.kind === "task" ? card.held : undefined).toBe(PR_CLOSED);
    expect(card === undefined ? "" : cardNote(card)).toBe("PR closed unmerged");
    expect(card === undefined ? "" : (cardNoteHint(card) ?? "")).toContain("start it by hand");
  });
});

describe("f25 the board reads the tasks again when the node says something new of them", () => {
  test("f25_a_change_of_why_not_or_of_a_hold_changes_the_key_and_a_failed_read_keeps_the_rows", () => {
    const at = (why: Record<string, string>, holds?: Record<string, string>) =>
      tasksReadKey(
        [
          {
            id: "p",
            autostart: { ...ON, why_not: why, ...(holds === undefined ? {} : { holds }) },
          },
          { id: "other", autostart: { ...ON, why_not: { "X-1": "held by you" } } },
        ],
        ["p"],
      );
    const before = at(
      { "GH-7": "held: last run ended with the task open" },
      { "GH-7": "run_ended_open" },
    );
    const after = at(
      { "GH-7": "held: its pull request was closed unmerged" },
      { "GH-7": "pr_closed" },
    );
    expect(after).not.toBe(before);
    expect(at({}, {})).toBe(at({}, {}));
    // A project not shown does not make the board read again.
    expect(at({ a: "b" })).not.toContain("X-1");

    const rows = [task("GH-7", "todo")];
    const read = tasksAfterRead(new Map(), "p", rows);
    expect(read.get("p")).toEqual(rows);
    // A read that failed keeps what was shown; with nothing shown yet it says tasks are off.
    expect(tasksAfterRead(read, "p", undefined)).toBe(read);
    expect(tasksAfterRead(new Map(), "p", undefined).has("p")).toBe(true);
    const newer = [task("GH-7", "progress")];
    expect(tasksAfterRead(read, "p", newer).get("p")).toEqual(newer);
  });
});

describe("the board reads tasks that take longer than the runs take to change", () => {
  /** A read of the tasks that answers when the test says. */
  function slowReads() {
    const pending: {
      project: string;
      answer: (rows: string[] | undefined) => void;
      fail: () => void;
    }[] = [];
    const read = (project: string) =>
      new Promise<string[] | undefined>((resolve, reject) => {
        pending.push({ project, answer: resolve, fail: () => reject(new Error("down")) });
      });
    return { pending, read };
  }
  const settle = () => new Promise((r) => setTimeout(r, 0));

  test("quiet_board_keeps_a_slow_tasks_answer_while_runs_change", async () => {
    const { pending, read } = slowReads();
    const shown: [string, string[] | undefined][] = [];
    const ask = tasksReader(
      read,
      (p, rows) => shown.push([p, rows]),
      () => true,
    );
    ask("kodel");
    // the runs change three times while the read is on its way: no second read starts, and nothing is dropped
    ask("kodel");
    ask("kodel");
    ask("kodel");
    expect(pending.length).toBe(1);
    pending[0]?.answer(["TASK-1"]);
    await settle();
    expect(shown).toEqual([["kodel", ["TASK-1"]]]);
    // the reads asked meanwhile are one more read, after the first answered
    expect(pending.length).toBe(2);
    pending[1]?.answer(["TASK-1", "TASK-2"]);
    await settle();
    expect(shown.at(-1)).toEqual(["kodel", ["TASK-1", "TASK-2"]]);
    expect(pending.length).toBe(2);
  });

  test("quiet_board_drops_an_answer_only_for_a_project_no_longer_shown", async () => {
    const { pending, read } = slowReads();
    const shown: string[] = [];
    let wanted = new Set(["kodel", "app"]);
    const ask = tasksReader(
      read,
      (p) => shown.push(p),
      (p) => wanted.has(p),
    );
    ask("kodel");
    ask("app");
    wanted = new Set(["kodel"]);
    pending[1]?.answer(["A-1"]);
    pending[0]?.answer(["K-1"]);
    await settle();
    expect(shown).toEqual(["kodel"]);
  });

  test("quiet_board_a_failed_read_shows_nothing_and_the_next_one_is_made", async () => {
    const { pending, read } = slowReads();
    const shown: string[][] = [];
    const ask = tasksReader(
      read,
      (_p, rows) => shown.push(rows ?? []),
      () => true,
    );
    ask("kodel");
    pending[0]?.fail();
    await settle();
    expect(shown).toEqual([]);
    ask("kodel");
    expect(pending.length).toBe(2);
    pending[1]?.answer(["TASK-1"]);
    await settle();
    expect(shown).toEqual([["TASK-1"]]);
  });
});
