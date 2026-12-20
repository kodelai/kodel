/**
 * The inbox at the speed a page asks it (TASK-PGNM): a remote tracker answers one ask in a while, a change
 * made through the node is seen at once, the records of the tracker are read side by side with the facts in
 * their order, and the process table is read without blocking the event loop.
 */
import { describe, expect, test } from "bun:test";
import type { RunTaskLink, Task, TaskSummary } from "@kodel-ai/pipeline-core";
import {
  approvalFacts,
  createEventSource,
  createManagerReads,
  type EventSourceDeps,
  type ManagerReadsOptions,
  monitorDeps,
  processesVisible,
  systemProcessRows,
  TASK_READS_AT_ONCE,
  TRACKER_ASK_FRESH_MS,
} from "../src";
import { type FakeRun, fakeClock, fakeHost, MIN, runAt, T0 } from "./helpers/fake-events";

const iso = (ms: number) => new Date(ms).toISOString();
const link: RunTaskLink = {
  mode: "ask",
  prepare: async (typed) => ({ key: typed, restarting: false }),
  begin: async () => ({}),
  resolve: async (typed) => typed,
  attach: async () => ({}),
  end: async () => ({ what: "hinted" }),
};
const summary = (key: string): TaskSummary => ({
  key,
  title: `the task ${key}`,
  status: "todo",
  state: "todo",
  needs_approval: true,
});
const task = (key: string, more: Partial<Task> = {}): Task => ({
  key,
  title: `the task ${key}`,
  status: "todo",
  state: "todo",
  runs: [],
  created_at: iso(T0),
  updated_at: iso(T0),
  created_by: "agent",
  ...more,
});

/** A tracker whose reads of a record take a turn of the timers, and which counts how many are read at once. */
function slowTracker() {
  const state = {
    waiting: [] as TaskSummary[],
    known: new Map<string, Task>(),
    lists: 0,
    gets: [] as string[],
    inFlight: 0,
    most: 0,
  };
  const port: NonNullable<EventSourceDeps["tasks"]> = {
    async list() {
      state.lists += 1;
      return { tasks: state.waiting, truncated: false, problems: [] };
    },
    async get(key) {
      state.gets.push(key);
      state.inFlight += 1;
      state.most = Math.max(state.most, state.inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      state.inFlight -= 1;
      return state.known.get(key);
    },
  };
  return Object.assign(state, { port });
}

describe("pgnm the inbox", () => {
  test("pgnm_inbox_reuses_a_remote_trackers_answer_and_sees_a_change_made_here_at_once", async () => {
    const clock = fakeClock();
    const tracker = slowTracker();
    tracker.waiting = [summary("KDL-A")];
    tracker.known.set("KDL-A", task("KDL-A"));
    const fake = fakeHost([{ id: runAt(T0 - MIN), status: "running" }], link);
    const reads = createManagerReads({
      host: {
        ...fake.host,
        historyRun: async () => undefined,
        historyRedact: (text: string) => text,
      } as unknown as ManagerReadsOptions["host"],
      tasks: tracker.port,
      source: async () =>
        createEventSource({
          project: "p",
          host: fake.host,
          tasks: tracker.port,
          trackerKind: "github",
          now: clock.now,
        }),
      clock: clock.now,
    });
    const inbox = async () => (await reads.inbox?.())?.items ?? [];

    const first = await inbox();
    expect(first.map((item) => item.kind)).toEqual(["task_approval"]);
    expect(tracker.lists).toBe(1);
    // A page that asks again within the time gets the same entries, with the same ids, and asks nothing.
    clock.move(TRACKER_ASK_FRESH_MS - 1);
    expect(await inbox()).toEqual(first);
    expect(tracker.lists).toBe(1);
    clock.move(1);
    expect(await inbox()).toEqual(first);
    expect(tracker.lists).toBe(2);

    // The person approves the task through the node: the next inbox asks again and it is gone.
    tracker.waiting = [];
    reads.tasksChanged();
    expect(await inbox()).toEqual([]);
    expect(tracker.lists).toBe(3);
    expect(await inbox()).toEqual([]);
    expect(tracker.lists).toBe(3);
  });

  test("pgnm_approval_records_are_read_side_by_side_in_the_order_of_the_list", async () => {
    const tracker = slowTracker();
    const keys = Array.from({ length: 20 }, (_, i) => `KDL-${String(i).padStart(2, "0")}`);
    tracker.waiting = keys.map(summary);
    for (const [i, key] of keys.entries()) {
      // Every third record is not there: its entry keeps its place among the others.
      if (i % 3 !== 0) tracker.known.set(key, task(key, { agent_edited_at: iso(T0 + i) }));
    }
    const answer = await approvalFacts(tracker.port, monitorDeps);
    expect(tracker.most).toBe(TASK_READS_AT_ONCE);
    expect(answer.facts.map((fact) => fact.key)).toEqual(keys);
    expect(answer.unread).toEqual([]);
  });

  test("pgnm_the_tasks_of_ended_runs_are_read_side_by_side_in_the_order_of_the_runs", async () => {
    const tracker = slowTracker();
    const runs: FakeRun[] = Array.from({ length: 12 }, (_, i) => ({
      id: runAt(T0 - (20 - i) * MIN, `f${String(i).padStart(3, "0")}`),
      status: "failed",
      taskKey: `KDL-${i}`,
      finishedAt: T0 - (19 - i) * MIN,
    }));
    for (const run of runs) tracker.known.set(String(run.taskKey), task(String(run.taskKey)));
    const source = createEventSource({
      project: "p",
      host: fakeHost(runs, link).host,
      tasks: tracker.port,
      trackerKind: "github",
      now: fakeClock().now,
    });
    const look = await source.look(undefined, { tracker: "ask" });
    expect(tracker.most).toBeGreaterThan(1);
    expect(tracker.most).toBeLessThanOrEqual(TASK_READS_AT_ONCE);
    expect(
      look.parts.tracker.facts.filter((fact) => fact.kind === "run_failed").map((f) => f.run_id),
    ).toEqual(runs.map((run) => run.id));
  });

  test("pgnm_the_process_table_is_read_without_blocking_the_event_loop", async () => {
    let turned = false;
    setImmediate(() => {
      turned = true;
    });
    const reading = systemProcessRows();
    expect(reading).toBeInstanceOf(Promise);
    const rows = await reading;
    // A table it could not read (a sandbox refuses the spawn) is `undefined`, never a throw; one it read
    // came from a child while the loop turned.
    if (rows !== undefined) {
      expect(turned).toBe(true);
      expect(rows.some((row) => row.pid === process.pid)).toBe(true);
    }
    expect(typeof (await processesVisible())).toBe("boolean");
    // A view a caller gives is asked as it is.
    expect(
      await processesVisible({ rows: () => [{ pid: 1, pgid: 1, state: "S", started: "x" }] }),
    ).toBe(true);
    expect(await processesVisible({ rows: () => undefined })).toBe(false);
  });
});
