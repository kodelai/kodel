/**
 * The serve cycle reads a remote tracker at a pace of its own (`pacedServeTasks`): one read serves the cycles for
 * 30 s, a write through the node or through the cycle reads again at once, and the local tracker is read as before.
 */
import { describe, expect, test } from "bun:test";
import type { Task, TaskSummary } from "@kodel-ai/pipeline-core";
import { pacedServeTasks, SERVE_TASKS_FRESH_MS, type ServeTasksPort } from "../src/serve";

const summary = (key: string): TaskSummary => ({ key, title: key, state: "todo" }) as TaskSummary;

function fakePort() {
  const calls = { list: 0, priorities: 0, get: 0, comment: 0 };
  let fail = false;
  const port: ServeTasksPort = {
    capabilities: { runs: "full", priority: true, subtasks: false, provenance: true },
    autostart: () => ({}),
    async list(filter) {
      calls.list++;
      if (fail) throw new Error("tracker down");
      return filter.cursor === undefined
        ? { tasks: [summary(`A${calls.list}`)], next: "p2", truncated: false, problems: [] }
        : { tasks: [summary(`B${calls.list}`)], truncated: false, problems: [] };
    },
    async priorities() {
      calls.priorities++;
      return { names: ["high", "low"] };
    },
    async get(key) {
      calls.get++;
      return { key } as Task;
    },
    async comment() {
      calls.comment++;
    },
  };
  return { port, calls, failing: (on: boolean) => (fail = on) };
}

const filter = { state: ["todo" as const], limit: 50 };

describe("the serve cycle's reads of the tasks", () => {
  test("t44_cycle_reads_a_remote_tracker_once_per_window", async () => {
    let at = 0;
    const { port, calls } = fakePort();
    const paced = pacedServeTasks(port, { now: () => at, remote: () => true });
    // Six cycles of 5 s: one read of each page and of the priorities.
    for (let cycle = 0; cycle < 6; cycle++, at += 5_000) {
      const first = await paced.tasks.list(filter);
      await paced.tasks.list({ ...filter, cursor: first.next as string });
      await paced.tasks.priorities();
    }
    expect(calls).toEqual({ list: 2, priorities: 1, get: 0, comment: 0 });
    // The window is over: the next cycle reads the tracker again, every page from the same read.
    at = SERVE_TASKS_FRESH_MS;
    expect((await paced.tasks.list(filter)).tasks[0]?.key).toBe("A3");
    expect(calls.list).toBe(3);
  });

  test("t44_cycle_follows_a_cursor_within_the_read_that_gave_it", async () => {
    let at = 0;
    const { port, calls } = fakePort();
    const paced = pacedServeTasks(port, { now: () => at, remote: () => true });
    const first = await paced.tasks.list(filter);
    await paced.tasks.priorities();
    // The window ends between the first page and the next: the read goes on with the pages it began with.
    at = SERVE_TASKS_FRESH_MS + 1;
    await paced.tasks.list({ ...filter, cursor: first.next as string });
    await paced.tasks.priorities();
    expect(calls).toMatchObject({ list: 2, priorities: 1 });
    // The next read begins anew.
    await paced.tasks.list(filter);
    expect(calls.list).toBe(3);
  });

  test("t44_cycle_reads_the_tracker_again_after_a_write", async () => {
    const { port, calls } = fakePort();
    const paced = pacedServeTasks(port, { now: () => 0, remote: () => true });
    await paced.tasks.list(filter);
    // A task written through the node (its pages, its MCP).
    paced.drop();
    await paced.tasks.list(filter);
    expect(calls.list).toBe(2);
    // The cycle's own comment (a give-up).
    await paced.tasks.comment("A1", "gave up");
    await paced.tasks.list(filter);
    expect(calls).toMatchObject({ list: 3, comment: 1 });
  });

  test("t44_cycle_keeps_no_failed_read_and_no_task_card", async () => {
    const { port, calls, failing } = fakePort();
    const paced = pacedServeTasks(port, { now: () => 0, remote: () => true });
    failing(true);
    await expect(paced.tasks.list(filter)).rejects.toThrow("tracker down");
    failing(false);
    await paced.tasks.list(filter);
    expect(calls.list).toBe(2);
    // A start reads its task under the lock: always the tracker.
    await paced.tasks.get("A2");
    await paced.tasks.get("A2");
    expect(calls.get).toBe(2);
  });

  test("t44_cycle_reads_the_local_tracker_every_cycle", async () => {
    const { port, calls } = fakePort();
    const paced = pacedServeTasks(port, { now: () => 0, remote: () => false });
    await paced.tasks.list(filter);
    await paced.tasks.list(filter);
    await paced.tasks.priorities();
    await paced.tasks.priorities();
    expect(calls).toMatchObject({ list: 2, priorities: 2 });
  });
});
