/** What a node keeps of the tasks between its windows: the trackers are read by the clock, not by the windows. */
import { describe, expect, test } from "bun:test";
import { createTasksCache, TASKS_FRESH_MS } from "../src/tui/tasks-cache";
import type { CardSlot, TasksLoad } from "../src/tui/tasks-load";

const ready = (n: number): TasksLoad => ({
  status: "ready",
  rows: [],
  more: false,
  problems: n,
  todo: [],
  todoCut: false,
});
const card = (n: number): CardSlot => ({ status: "ready", card: { title: String(n) } as never });

function gate<T>() {
  let open: (v: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    open = r;
  });
  return { promise, open };
}

function setup() {
  const clock = { t: 1_000 };
  const calls = { list: 0, card: 0 };
  let list: () => Promise<TasksLoad> = async () => ready(++calls.list);
  const cache = createTasksCache(
    {
      list: () => list(),
      card: async () => card(++calls.card),
    },
    () => clock.t,
  );
  return {
    clock,
    calls,
    cache,
    setList: (f: () => Promise<TasksLoad>) => {
      list = async () => {
        calls.list += 1;
        return await f();
      };
    },
  };
}

describe("the node's cache of tasks", () => {
  test("gh181_tasks_cache_many_windows_make_one_read", async () => {
    const s = setup();
    for (let i = 0; i < 10; i += 1) await s.cache.list();
    expect(s.calls.list).toBe(1);
  });

  test("gh181_tasks_cache_concurrent_reads_share_one_flight", async () => {
    const s = setup();
    const g = gate<TasksLoad>();
    s.setList(() => g.promise);
    const all = Array.from({ length: 10 }, () => s.cache.list());
    g.open(ready(0));
    await Promise.all(all);
    expect(s.calls.list).toBe(1);
  });

  test("gh181_tasks_cache_serves_stale_and_refreshes_in_background", async () => {
    const s = setup();
    await s.cache.list();
    s.clock.t += TASKS_FRESH_MS;
    const g = gate<TasksLoad>();
    s.setList(() => g.promise);
    const stale = await s.cache.list();
    expect(stale).toMatchObject({ status: "ready", refreshing: true });
    expect(await s.cache.list()).toMatchObject({ refreshing: true });
    expect(s.calls.list).toBe(2);
    g.open(ready(7));
    await new Promise((r) => setTimeout(r, 5));
    const fresh = await s.cache.list();
    expect(fresh).toMatchObject({ status: "ready", problems: 7 });
    expect("refreshing" in fresh).toBe(false);
    expect(s.calls.list).toBe(2);
  });

  test("gh181_tasks_cache_a_quick_renewal_is_answered_fresh_without_the_flag", async () => {
    const clock = { t: 1_000 };
    let n = 0;
    const cache = createTasksCache(
      { list: async () => ready(++n), card: async () => card(1) },
      () => clock.t,
    );
    await cache.list();
    clock.t += TASKS_FRESH_MS;
    const answer = await cache.list();
    expect(answer).toMatchObject({ status: "ready", problems: 2 });
    expect("refreshing" in answer).toBe(false);
  });

  test("gh181_tasks_cache_drops_what_a_write_changed", async () => {
    const s = setup();
    await s.cache.list();
    await s.cache.card("A-1");
    await s.cache.card("A-2");
    s.cache.drop("A-1");
    await s.cache.list();
    await s.cache.card("A-1");
    await s.cache.card("A-2");
    expect(s.calls.list).toBe(2);
    expect(s.calls.card).toBe(3);
    s.cache.drop();
    await s.cache.card("A-2");
    expect(s.calls.card).toBe(4);
  });

  test("gh181_tasks_cache_does_not_keep_failures", async () => {
    const s = setup();
    s.setList(async () => ({ status: "error", message: "down" }));
    expect(await s.cache.list()).toEqual({ status: "error", message: "down" });
    s.clock.t += TASKS_FRESH_MS;
    s.setList(async () => ready(1));
    expect(await s.cache.list()).toMatchObject({ status: "ready" });
    // A failed renewal leaves the kept list and is tried again at the next ask.
    s.clock.t += TASKS_FRESH_MS;
    s.setList(async () => ({ status: "error", message: "down" }));
    await s.cache.list();
    await new Promise((r) => setTimeout(r, 5));
    expect(await s.cache.list()).toMatchObject({ status: "ready", problems: 1 });
    expect(s.calls.list).toBe(3);
  });

  test("gh181_tasks_cache_a_refusing_tracker_is_not_asked_by_every_window", async () => {
    const s = setup();
    s.setList(async () => ({ status: "error", message: "rate limit" }));
    for (let i = 0; i < 10; i += 1) await s.cache.list();
    expect(s.calls.list).toBe(1);
    s.clock.t += TASKS_FRESH_MS;
    await s.cache.list();
    expect(s.calls.list).toBe(2);
    // With a list kept, a failed renewal is a read too: ten windows after it do not read again.
    s.setList(async () => ready(1));
    s.clock.t += TASKS_FRESH_MS;
    await s.cache.list();
    s.clock.t += TASKS_FRESH_MS;
    s.setList(async () => {
      throw new Error("403");
    });
    await s.cache.list();
    await new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 10; i += 1) expect(await s.cache.list()).toMatchObject({ status: "ready" });
    expect(s.calls.list).toBe(4);
  });

  test("gh181_tasks_cache_a_hung_tracker_does_not_freeze_the_list", async () => {
    const clock = { t: 1_000 };
    let hang = false;
    let calls = 0;
    const cache = createTasksCache(
      {
        list: () => {
          calls += 1;
          return hang ? new Promise<TasksLoad>(() => undefined) : Promise.resolve(ready(calls));
        },
        card: async () => card(1),
      },
      () => clock.t,
      TASKS_FRESH_MS,
      20,
      0,
    );
    await cache.list();
    clock.t += TASKS_FRESH_MS;
    hang = true;
    expect(await cache.list()).toMatchObject({ refreshing: true });
    await new Promise((r) => setTimeout(r, 60));
    // The hung read ended as a failure: the list is kept, no flag, and the next try comes after the pause.
    expect(await cache.list()).not.toHaveProperty("refreshing");
    clock.t += TASKS_FRESH_MS;
    hang = false;
    await cache.list();
    await new Promise((r) => setTimeout(r, 5));
    expect(await cache.list()).toMatchObject({ problems: 3 });
  });

  test("gh181_tasks_cache_a_hung_tracker_with_nothing_kept_answers_an_error_not_a_throw", async () => {
    const cache = createTasksCache(
      {
        list: () => new Promise<TasksLoad>(() => undefined),
        card: () => new Promise<CardSlot>(() => undefined),
      },
      () => 1_000,
      TASKS_FRESH_MS,
      20,
    );
    expect(await cache.list()).toMatchObject({ status: "error" });
    // The failure is the answer of the next 15 s too, not an exception.
    expect(await cache.list()).toMatchObject({ status: "error" });
    expect(await cache.card("A-1")).toMatchObject({ status: "failed" });
  });

  test("gh181_tasks_cache_a_drop_during_the_grace_never_answers_the_old_list", async () => {
    const clock = { t: 1_000 };
    let n = 0;
    let slow: Promise<void> | undefined;
    const cache = createTasksCache(
      {
        list: async () => {
          n += 1;
          const mine = n;
          if (slow) await slow;
          return ready(mine);
        },
        card: async () => card(1),
      },
      () => clock.t,
    );
    await cache.list();
    clock.t += TASKS_FRESH_MS;
    let open: () => void = () => undefined;
    slow = new Promise<void>((r) => {
      open = r;
    });
    const asked = cache.list();
    // Another window wrote while this answer waited for the renewal.
    cache.drop();
    slow = undefined;
    open();
    const answer = await asked;
    expect(answer).not.toMatchObject({ problems: 1 });
    expect(answer).toMatchObject({ status: "ready" });
  });

  test("gh181_tasks_cache_is_per_project", async () => {
    const a = setup();
    const b = setup();
    await a.cache.list();
    await b.cache.list();
    expect(a.calls.list).toBe(1);
    expect(b.calls.list).toBe(1);
  });

  test("gh181_task_card_cache_is_bounded", async () => {
    const s = setup();
    for (let i = 0; i < 200; i += 1) await s.cache.card(`A-${i}`);
    await s.cache.card("A-0");
    expect(s.calls.card).toBe(201);
  });

  test("gh181_task_card_cache_serves_stale_card", async () => {
    const clock = { t: 1_000 };
    let first = true;
    const cache = createTasksCache(
      {
        list: async () => ready(1),
        card: () => {
          if (first) {
            first = false;
            return Promise.resolve(card(1));
          }
          return new Promise<CardSlot>(() => undefined);
        },
      },
      () => clock.t,
      TASKS_FRESH_MS,
      60_000,
      0,
    );
    await cache.card("A-1");
    clock.t += TASKS_FRESH_MS;
    expect(await cache.card("A-1")).toMatchObject({ status: "ready", refreshing: true });
  });
});

describe("the readers a node gives its windows", () => {
  const handle = () => {
    const calls = { list: 0, get: 0 };
    const row = { key: "A-1", title: "one", state: "todo", status: "todo", run_count: 0 };
    const h = {
      status: "on" as const,
      source: {
        list: async () => {
          calls.list += 1;
          return { ok: true, tasks: [] };
        },
        get: async () => {
          calls.get += 1;
          return { ok: true, task: { ...row, comments: [], runs: [] }, subtasks: [] };
        },
      },
      comment: async () => undefined,
      create: async () => ({ key: "A-2" }),
      publish: {
        publish: async () => ({ key: "B-1", runs: [], left: [], problems: [] }),
        targets: () => [],
      },
      approve: async () => undefined,
    };
    return { calls, h };
  };

  test("gh181_tasks_cache_dropped_by_each_write", async () => {
    const { tuiTaskOptions } = await import("../src/tui/tasks-open");
    const writes: [string, (r: ReturnType<typeof tuiTaskOptions>) => Promise<unknown>][] = [
      ["comment", (r) => r.addTaskComment?.("A-1", "hi") as Promise<unknown>],
      ["create", (r) => r.createTask?.({ title: "t" }) as Promise<unknown>],
      ["publish", (r) => r.publishTask?.("A-1", "b") as Promise<unknown>],
      ["approve", (r) => r.approveTask?.("A-1", "v") as Promise<unknown>],
    ];
    for (const [name, write] of writes) {
      const { calls, h } = handle();
      const readers = tuiTaskOptions(h as never, 0, () => 1);
      await readers.loadTasks?.();
      await readers.loadTask?.("A-1");
      await readers.loadTask?.("A-2");
      const lists = calls.list;
      await write(readers);
      await readers.loadTasks?.();
      expect(calls.list, name).toBeGreaterThan(lists);
      await readers.loadTask?.("A-1");
      expect(calls.get, name).toBe(3);
    }
  });

  test("gh181_tasks_cache_dropped_by_a_start", async () => {
    const { tuiTaskOptions } = await import("../src/tui/tasks-open");
    const { calls, h } = handle();
    const readers = tuiTaskOptions(h as never, 0, () => 1);
    await readers.loadTasks?.();
    const before = calls.list;
    readers.dropTasks?.("A-1");
    await readers.loadTasks?.();
    expect(calls.list).toBeGreaterThan(before);
    expect(tuiTaskOptions(h as never, 0).dropTasks).toBeUndefined();
  });

  test("gh181_node_decisions_read_the_tracker_past_the_cache", async () => {
    const { tuiTaskOptions } = await import("../src/tui/tasks-open");
    const { calls, h } = handle();
    const readers = tuiTaskOptions(h as never, 0, () => 1);
    await readers.loadTask?.("A-1");
    await readers.loadTask?.("A-1");
    expect(calls.get).toBe(1);
    // The queue, a cancel and the analyzer ask the tracker each time, and leave the windows' cache as it was.
    await readers.loadTaskNow?.("A-1");
    await readers.loadTaskNow?.("A-1");
    expect(calls.get).toBe(3);
    const lists = calls.list;
    await readers.loadTasksNow?.();
    expect(calls.list).toBeGreaterThan(lists);
    await readers.loadTask?.("A-1");
    expect(calls.get).toBe(3);
    expect(tuiTaskOptions(h as never, 0).loadTaskNow).toBeUndefined();
  });

  test("gh181_the_terminal_reads_the_tracker_itself", async () => {
    const { tuiTaskOptions } = await import("../src/tui/tasks-open");
    const { calls, h } = handle();
    const readers = tuiTaskOptions(h as never, 0);
    await readers.loadTasks?.();
    const once = calls.list;
    await readers.loadTasks?.();
    expect(calls.list).toBe(once * 2);
  });

  test("gh181_tasks_cache_warms_on_project_open", async () => {
    const { tuiTaskOptions, warmTasks } = await import("../src/tui/tasks-open");
    const { calls, h } = handle();
    const readers = tuiTaskOptions(h as never, 0, () => 1);
    warmTasks(readers);
    await new Promise((r) => setTimeout(r, 5));
    const warmed = calls.list;
    expect(warmed).toBeGreaterThan(0);
    await readers.loadTasks?.();
    await readers.loadTasks?.();
    expect(calls.list).toBe(warmed);
    // A read that throws does not reach the caller, and a reader that waits does not hold it.
    const failing = { loadTasks: async () => Promise.reject(new Error("down")) };
    expect(() => warmTasks(failing)).not.toThrow();
    const never = { loadTasks: () => new Promise<never>(() => undefined) };
    expect(() => warmTasks(never)).not.toThrow();
  });
});
