/**
 * TASK-NBWQ: the Queue of a project, its operations, Autostart's refill, the holds after runs and the plan that starts
 * only the Queue's members.
 */
import { describe, expect, test } from "bun:test";
import {
  addToQueue,
  applyQueueOp,
  DEFAULT_AUTOSTART_SETTINGS,
  decodeAutostartSettings,
  decodeQueueRecord,
  emptyQueueRecord,
  encodeQueueRecord,
  holdOf,
  holdTurnedDown,
  pruneQueue,
  type QueueRecord,
  setHoldNew,
} from "../src/queue";
import {
  admitStart,
  autostartCandidates,
  backlogPlaces,
  holdsAfterRuns,
  planServe,
  type QueueContext,
  queueMembers,
  refillByOrder,
  type ServeInput,
  type ServeRunView,
  type ServeStartRule,
  type ServeTaskView,
  type WhyNot,
  whyNot,
  whyNotWords,
} from "../src/serve";

const NOW = 10_000_000;
const person = { by: "person" as const, who: "laptop", at: 1_000 };

const task = (key: string, over: Partial<ServeTaskView> = {}): ServeTaskView => ({
  key,
  title: key,
  status: "todo",
  state: "todo",
  started_runs: 0,
  ...over,
});

const run = (runId: string, over: Partial<ServeRunView> = {}): ServeRunView => ({
  runId,
  status: "running",
  canNote: true,
  waitsForPerson: false,
  noted: [],
  ...over,
});

const RULES: ServeStartRule[] = [{ pipeline: "dev", match: { approval: "required" } }];

const ctx = (tasks: ServeTaskView[], runs: ServeRunView[] = []): QueueContext => ({
  tasks,
  runs,
  start: RULES,
});

const input = (over: Partial<ServeInput> = {}): ServeInput => ({
  now: NOW,
  rules: {
    start: RULES,
    stalled_after_s: 600,
    max_workers: 5,
    max_open: 5,
  } as ServeInput["rules"],
  runs: [],
  memory: { attempts: {}, mine: [], dead_in_a_row: 0, logged: [], unlaunched: [] },
  unreadable: [],
  quietFrom: 0,
  environment: { ok: true },
  ...over,
});

const listOf = (list: ServeTaskView[]) => ({
  list,
  complete: true,
  priorities: ["high", "normal", "low"],
});

const starts = (plan: ReturnType<typeof planServe>) =>
  plan.actions.flatMap((a) => (a.kind === "start" ? [a.taskKey] : []));

describe("nbwq the record of the Queue", () => {
  test("nbwq_queue_record_round_trips_and_refuses_newer_v", () => {
    let record = addToQueue(emptyQueueRecord(), ["T-1", "T-2"], person);
    record = applyQueueOp(record, "pin", ["T-2"], person);
    record = applyQueueOp(record, "hold", ["T-3"], person);
    const text = encodeQueueRecord(record);
    const read = decodeQueueRecord(JSON.parse(text));
    expect(read).toEqual({ ok: true, record });
    // An unknown optional field is dropped; a newer `v` says to upgrade.
    expect(decodeQueueRecord({ ...JSON.parse(text), later: 1 })).toEqual({ ok: true, record });
    const newer = decodeQueueRecord({ ...JSON.parse(text), v: 2 });
    expect(newer.ok === false && newer.why).toContain("upgrade kodel");
  });

  test("nbwq_queue_ops_add_is_idempotent_and_places_after", () => {
    let record = addToQueue(emptyQueueRecord(), ["T-1", "T-2"], person);
    record = addToQueue(record, ["T-2", "T-3"], { by: "autostart", at: 2_000 });
    expect(record.entries.map((e) => [e.key, e.place, e.by])).toEqual([
      ["T-1", 1, "person"],
      ["T-2", 2, "person"],
      ["T-3", 3, "autostart"],
    ]);
    expect(() => applyQueueOp(record, "pin", ["T-9"], person)).toThrow(/not in the queue/);
  });

  test("nbwq_a_task_pinned_now_goes_first_ahead_of_earlier_pins", () => {
    let record = addToQueue(emptyQueueRecord(), ["T-1", "T-2", "T-3"], person);
    record = applyQueueOp(record, "pin", ["T-2"], person);
    record = applyQueueOp(record, "pin_next", ["T-4"], person);
    expect(record.pins).toEqual(["T-4", "T-2"]);
    // Pinned again, an earlier pin moves to the front.
    record = applyQueueOp(record, "pin", ["T-2"], person);
    expect(record.pins).toEqual(["T-2", "T-4"]);
  });

  test("nbwq_pin_next_from_backlog_queues_and_pins", () => {
    const record = applyQueueOp(emptyQueueRecord(), "pin_next", ["T-1"], person);
    expect(record.entries.map((e) => e.key)).toEqual(["T-1"]);
    expect(record.pins).toEqual(["T-1"]);
  });

  test("nbwq_back_to_backlog_holds_by_hand", () => {
    let record = applyQueueOp(emptyQueueRecord(), "pin_next", ["T-1"], person);
    record = applyQueueOp(record, "remove", ["T-1"], person);
    expect(record.entries).toEqual([]);
    expect(record.pins).toEqual([]);
    expect(holdOf(record, "T-1")).toBe("person");
    // Queue → takes it off.
    record = applyQueueOp(record, "add", ["T-1"], person);
    expect(holdOf(record, "T-1")).toBeUndefined();
  });

  test("nbwq_hold_new_holds_every_task_and_off_keeps_explicit_holds", () => {
    let record = applyQueueOp(emptyQueueRecord(), "hold", ["T-H"], person);
    record = setHoldNew(record, true);
    expect(holdOf(record, "T-1")).toBe("auto");
    expect(holdOf(record, "T-H")).toBe("person");
    record = applyQueueOp(record, "release", ["T-1"], person);
    expect(holdOf(record, "T-1")).toBeUndefined();
    expect(record.released).toEqual(["T-1"]);
    // On again: every release is forgotten.
    record = setHoldNew(setHoldNew(record, false), true);
    expect(record.released).toEqual([]);
    expect(holdOf(record, "T-1")).toBe("auto");
    // Off: only the explicit hold stays.
    record = setHoldNew(record, false);
    expect(holdOf(record, "T-1")).toBeUndefined();
    expect(holdOf(record, "T-H")).toBe("person");
  });

  test("nbwq_partial_read_prunes_nothing_and_closed_tasks_go", () => {
    let record = addToQueue(emptyQueueRecord(), ["T-1", "T-2"], person);
    record = applyQueueOp(record, "hold", ["T-3"], person);
    // What the caller knows to be gone goes; what it did not list stays.
    const pruned = pruneQueue(record, { open: new Set(["T-1"]), gone: new Set(["T-3"]) }, () => []);
    expect(pruned.entries.map((e) => e.key)).toEqual(["T-1", "T-2"]);
    expect(pruned.hold).toEqual([]);
    // An entry whose task got a run after it was put in goes.
    const started = pruneQueue(record, { open: new Set(), gone: new Set() }, (key) =>
      key === "T-1" ? [{ startedAt: 5_000 }] : [],
    );
    expect(started.entries.map((e) => e.key)).toEqual(["T-2"]);
  });

  test("nbwq_autostart_settings_default_and_bounds", () => {
    expect(DEFAULT_AUTOSTART_SETTINGS).toMatchObject({ enabled: true, size: 10, min: 5 });
    expect(decodeAutostartSettings({ ...DEFAULT_AUTOSTART_SETTINGS, min: 11 }).ok).toBe(false);
    expect(decodeAutostartSettings({ ...DEFAULT_AUTOSTART_SETTINGS, size: 51 }).ok).toBe(false);
  });
});

describe("nbwq Autostart", () => {
  test("nbwq_autostart_runs_below_min_and_fills_to_size", () => {
    const tasks = ["T-1", "T-2", "T-3", "T-4", "T-5"].map((k) => task(k));
    const settings = { ...DEFAULT_AUTOSTART_SETTINGS, size: 3, min: 2 };
    let record: QueueRecord = emptyQueueRecord();
    const places = backlogPlaces(tasks, ["high", "normal"]);
    const fill = (r: QueueRecord) =>
      refillByOrder(
        r,
        settings,
        queueMembers(r, tasks, []),
        autostartCandidates(r, ctx(tasks), places),
        ctx(tasks),
      );
    const first = fill(record);
    expect(first.add).toEqual(["T-1", "T-2", "T-3"]);
    record = addToQueue(record, first.add, { by: "autostart", at: 1 });
    // Three are active: at least min, nothing more.
    expect(fill(record)).toMatchObject({ add: [], why: "enough" });
    // One left: under min, filled up to size again.
    const one = { ...record, entries: record.entries.slice(2) };
    expect(fill(one).add).toEqual(["T-1", "T-2"]);
    // Off: nothing.
    expect(refillByOrder(record, { ...settings, enabled: false }, [], [], ctx(tasks)).why).toBe(
      "off",
    );
  });

  test("nbwq_autostart_candidates_skip_held_unapproved_ruleless_and_open_dependencies", () => {
    const tasks = [
      task("T-OK"),
      task("T-HELD"),
      task("T-AGENT", { needs_approval: true }),
      task("T-DEP", { depends_on: ["T-X"], dependencies: [{ key: "T-X", state: "open" }] }),
      task("T-ELSE", { state: "progress", status: "progress" }),
    ];
    const record = applyQueueOp(emptyQueueRecord(), "hold", ["T-HELD"], person);
    const context = ctx(tasks);
    expect(
      autostartCandidates(record, context, backlogPlaces(tasks, [])).map((t) => t.key),
    ).toEqual(["T-OK"]);
    expect(whyNot(tasks[1] as ServeTaskView, record, context)).toMatchObject({
      why: "held",
      kind: "person",
    });
    expect(whyNot(tasks[2] as ServeTaskView, record, context)).toEqual({ why: "needs_approval" });
    expect(whyNot(tasks[3] as ServeTaskView, record, context)).toEqual({
      why: "blocked",
      by: ["T-X"],
    });
    expect(whyNot(tasks[4] as ServeTaskView, record, context)).toEqual({
      why: "in_progress_elsewhere",
    });
    // No rule: said as such.
    expect(whyNot(task("T-N"), record, { ...context, start: [] })).toEqual({ why: "no_rule" });
  });

  test("nbwq_backlog_order_keeps_each_source_order_and_merges_by_priority", () => {
    const tasks = [
      task("L-1", { source: "local", priority: "normal" }),
      task("L-2", { source: "local", priority: "high" }),
      task("G-1", { source: "github", priority: "high" }),
      task("G-2", { source: "github" }),
    ];
    const places = backlogPlaces(tasks, ["high", "normal"]);
    const ordered = [...places.entries()].sort((a, b) => a[1] - b[1]).map(([k]) => k);
    // Each source keeps its own order (L-1 before L-2 although L-2 is high); the heads merge by priority.
    expect(ordered).toEqual(["G-1", "L-1", "L-2", "G-2"]);
  });

  test("nbwq_run_hold_is_set_once_per_run", () => {
    const open = new Set(["T-1"]);
    let record = holdsAfterRuns(emptyQueueRecord(), [run("r_1", { taskKey: "T-1" })], open, 1);
    expect(record.watch).toEqual([{ key: "T-1", run: "r_1" }]);
    record = holdsAfterRuns(record, [run("r_1", { taskKey: "T-1", status: "failed" })], open, 2);
    expect(record.watch).toEqual([]);
    expect(record.hold).toEqual([{ key: "T-1", why: "run_failed", run: "r_1", at: 2 }]);
    // Released: the same ended run does not hold it again.
    record = applyQueueOp(record, "release", ["T-1"], person);
    record = holdsAfterRuns(record, [run("r_1", { taskKey: "T-1", status: "failed" })], open, 3);
    expect(record.hold).toEqual([]);
    // A run that ended with its task closed holds nothing.
    let closed = holdsAfterRuns(emptyQueueRecord(), [run("r_2", { taskKey: "T-2" })], new Set(), 1);
    closed = holdsAfterRuns(
      closed,
      [run("r_2", { taskKey: "T-2", status: "completed" })],
      new Set(),
      2,
    );
    expect(closed.hold).toEqual([]);
  });
});

describe("nbwq the plan starts only the Queue's members", () => {
  test("nbwq_plan_starts_only_queued_tasks_in_queue_order", () => {
    const tasks = [task("T-1"), task("T-2"), task("T-3")];
    let record = addToQueue(emptyQueueRecord(), ["T-3", "T-1"], person);
    record = applyQueueOp(record, "pin", ["T-1"], person);
    const plan = planServe(input({ tasks: listOf(tasks), queue: { record } }));
    expect(starts(plan)).toEqual(["T-1", "T-3"]);
  });

  test("nbwq_plan_person_entry_ignores_source_policy", () => {
    const tasks = [task("G-1", { source: "github" })];
    const record = addToQueue(emptyQueueRecord(), ["G-1"], person);
    const plan = planServe(
      input({ tasks: listOf(tasks), queue: { record }, autostart: { github: "off" } }),
    );
    expect(starts(plan)).toEqual(["G-1"]);
  });

  test("nbwq_plan_pinned_task_starts_past_depends_on_with_a_mark", () => {
    const dep = { depends_on: ["T-X"], dependencies: [{ key: "T-X", state: "open" as const }] };
    const tasks = [task("T-1", dep), task("T-2", dep)];
    let record = addToQueue(emptyQueueRecord(), ["T-1", "T-2"], person);
    record = applyQueueOp(record, "pin", ["T-1"], person);
    const plan = planServe(input({ tasks: listOf(tasks), queue: { record } }));
    expect(plan.actions.filter((a) => a.kind === "start")).toEqual([
      { kind: "start", taskKey: "T-1", pipeline: "dev", member: { pinned: true }, past: ["T-X"] },
    ]);
  });

  test("nbwq_plan_requeued_task_starts_after_a_failed_run", () => {
    // Its run failed and left it in progress; a person put it back in the Queue after.
    const tasks = [task("T-1", { state: "progress", status: "progress", started_runs: 1 })];
    const runs = [run("r_1", { taskKey: "T-1", status: "failed", startedAt: 500 })];
    const record = addToQueue(emptyQueueRecord(), ["T-1"], person);
    const plan = planServe(input({ tasks: listOf(tasks), runs, queue: { record } }));
    expect(starts(plan)).toEqual(["T-1"]);
    // Without the Queue the old rule refuses it.
    expect(admitStart({ task: tasks[0] as ServeTaskView, runs }).ok).toBe(false);
  });

  test("nbwq_plan_unreadable_queue_starts_nothing", () => {
    const plan = planServe(
      input({ tasks: listOf([task("T-1")]), queue: { unreadable: "the queue cannot be read: x" } }),
    );
    expect(starts(plan)).toEqual([]);
    expect(plan.blocked).toBe("the queue cannot be read: x");
  });

  test("nbwq_queue_member_leaves_when_a_run_appears", () => {
    const record = addToQueue(emptyQueueRecord(), ["T-1"], person);
    const tasks = [task("T-1")];
    expect(queueMembers(record, tasks, []).map((m) => m.entry.key)).toEqual(["T-1"]);
    expect(queueMembers(record, tasks, [run("r_1", { taskKey: "T-1", startedAt: 2_000 })])).toEqual(
      [],
    );
  });
});

describe("nbwq the Queue's tools by role", () => {
  test("nbwq_roleless_server_has_no_queue_change", async () => {
    const { resolveToolSet } = await import("../src/tool-roles");
    const available = ["manager_queue", "manager_queue_change", "manager_dispatcher_rules"].map(
      (name) => ({
        name,
        readOnly: name === "manager_queue",
      }),
    );
    const names = (input: Parameters<typeof resolveToolSet>[0]) => {
      const set = resolveToolSet(input);
      return "names" in set ? set.names : [];
    };
    // No role (a project's .mcp.json): the read only.
    expect(names({ available })).toEqual(["manager_queue"]);
    // The manager: all three; read-only drops the changes; the worker: none.
    expect([...names({ role: "manager", available })].sort()).toEqual([
      "manager_dispatcher_rules",
      "manager_queue",
      "manager_queue_change",
    ]);
    expect(names({ role: "manager", readOnly: true, available })).toEqual(["manager_queue"]);
    expect(names({ role: "worker", available })).toEqual([]);
  });
});

describe("nbwq the words of a hold", () => {
  test("nbwq_a_hold_after_a_run_names_what_happened_and_not_the_run", () => {
    expect(whyNotWords({ why: "held", kind: "run_cancelled", run: "r_1" } as WhyNot)).toBe(
      "held: last run cancelled",
    );
    expect(whyNotWords({ why: "held", kind: "run_failed", run: "r_1" } as WhyNot)).toBe(
      "held: last run failed",
    );
    expect(whyNotWords({ why: "held", kind: "run_ended_open", run: "r_1" } as WhyNot)).toBe(
      "held: last run ended with the task open",
    );
    // F25 of the GitHub e2e: the board matches these words to say it on the card.
    expect(whyNotWords({ why: "held", kind: "pr_closed", run: "r_1" } as WhyNot)).toBe(
      "held: its pull request was closed unmerged",
    );
  });
});

describe("f25 a task whose pull request was closed unmerged is held", () => {
  test("f25_the_hold_never_overrides_what_a_person_or_a_manager_said", () => {
    const hold = { run: "r_9", at: 5 };
    const fresh = holdTurnedDown(emptyQueueRecord(), "T-1", hold);
    expect(fresh.hold).toEqual([{ key: "T-1", why: "pr_closed", run: "r_9", at: 5 }]);
    // An autostart entry gives way to the hold.
    const auto = addToQueue(emptyQueueRecord(), ["T-1"], { by: "autostart", at: 1 });
    expect(holdTurnedDown(auto, "T-1", hold).entries).toEqual([]);
    // A person's entry, a pin, a person's or a manager's hold stay as they are.
    const added = applyQueueOp(emptyQueueRecord(), "add", ["T-1"], person);
    expect(holdTurnedDown(added, "T-1", hold)).toBe(added);
    const pinned = applyQueueOp(emptyQueueRecord(), "pin_next", ["T-1"], person);
    expect(holdTurnedDown(pinned, "T-1", hold)).toBe(pinned);
    const mine = applyQueueOp(emptyQueueRecord(), "hold", ["T-1"], person);
    expect(holdTurnedDown(mine, "T-1", hold)).toBe(mine);
    const managers = applyQueueOp(emptyQueueRecord(), "hold", ["T-1"], {
      ...person,
      by: "manager",
    });
    expect(holdTurnedDown(managers, "T-1", hold)).toBe(managers);
    // A hold after a run becomes this one; the same one again changes nothing.
    expect(holdTurnedDown(fresh, "T-1", hold)).toBe(fresh);
  });
});
