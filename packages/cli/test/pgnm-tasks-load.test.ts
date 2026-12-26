/**
 * TASK-PGNM: the tasks of the board are read with fewer waits. The screen's list and the Backlog's first page are asked
 * at once, and one build of a project opens one task service for its page, serve loop and inbox.
 */
import { describe, expect, test } from "bun:test";
import type { OpenedTasks, OpenTasksOptions } from "@kodel-ai/local";
import { sharedTaskService } from "../src/node/shared-tasks";
import { type Answer, loadTasks, type TasksSource } from "../src/tui/tasks-load";

const row = (key: string, state: "todo" | "progress" | "done") => ({
  key,
  title: key,
  status: state,
  state,
});

/** A source whose answers wait until every list asked so far is let go. */
function heldSource(answers: (input: { state: string[]; cursor?: string }) => Answer) {
  const asked: { state: string[]; cursor?: string }[] = [];
  const waiting: (() => void)[] = [];
  const source: TasksSource = {
    list: (input) =>
      new Promise((resolve) => {
        asked.push(input);
        waiting.push(() => resolve(answers(input)));
      }),
    get: async () => ({ ok: false }),
  };
  const release = () => {
    for (const go of waiting.splice(0)) go();
  };
  return { source, asked, release };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("pgnm the board's lists", () => {
  test("pgnm_screen_and_backlog_first_page_are_asked_at_once", async () => {
    const held = heldSource((input) => ({
      ok: true,
      tasks: input.state.length === 1 ? [row("A", "todo")] : [row("A", "todo"), row("B", "done")],
      truncated: false,
      problems: [],
    }));
    const loading = loadTasks({ status: "on", source: held.source } as never);
    await settle();
    // Both lists are under way before either has answered.
    expect(held.asked.map((a) => a.state)).toEqual([["todo", "progress", "done"], ["todo"]]);
    held.release();
    const got = await loading;
    expect(got.status).toBe("ready");
    if (got.status !== "ready") return;
    expect(got.rows.map((r) => r.key)).toEqual(["A", "B"]);
    expect(got.todo.map((r) => r.key)).toEqual(["A"]);
    expect(got.todoCut).toBe(false);
  });

  test("pgnm_backlog_later_pages_follow_the_cursor", async () => {
    const pages: Record<string, Answer> = {
      first: {
        ok: true,
        tasks: [row("A", "todo")],
        next: "c1",
        truncated: false,
        problems: [],
      } as Answer,
      c1: { ok: true, tasks: [row("B", "todo")], truncated: false, problems: [] } as Answer,
    };
    const asked: (string | undefined)[] = [];
    const source: TasksSource = {
      list: async (input) => {
        if (input.state.length > 1) return { ok: true, tasks: [], truncated: false, problems: [] };
        asked.push(input.cursor);
        return pages[input.cursor ?? "first"] as Answer;
      },
      get: async () => ({ ok: false }),
    };
    const got = await loadTasks({ status: "on", source } as never);
    expect(asked).toEqual([undefined, "c1"]);
    expect(got.status === "ready" && got.todo.map((r) => r.key)).toEqual(["A", "B"]);
  });

  test("pgnm_the_screens_failure_is_the_one_said", async () => {
    const source: TasksSource = {
      list: async (input) =>
        input.state.length > 1
          ? { ok: false, message: "the screen failed" }
          : await new Promise<Answer>((resolve) =>
              setTimeout(() => resolve({ ok: false, message: "the backlog failed" } as Answer), 0),
            ),
      get: async () => ({ ok: false }),
    };
    expect(await loadTasks({ status: "on", source } as never)).toEqual({
      status: "error",
      message: "the screen failed",
    });
  });
});

describe("pgnm one task service for a build of a project", () => {
  const options: OpenTasksOptions = {
    storeRoot: "/p/.kodel",
    root: "/p",
    env: { KODEL_STATE_DIR: "/state" },
  };

  test("pgnm_one_scope_shares_one_service", async () => {
    let opened = 0;
    const open = async () => {
      opened += 1;
      return { service: {} } as unknown as OpenedTasks;
    };
    const build = {};
    const page = sharedTaskService(build, options, open);
    // The serve loop and the inbox of the same build, with an environment that names the same state base.
    const runtime = sharedTaskService(
      build,
      { ...options, env: { KODEL_STATE_DIR: "/state", OTHER: "x" } },
      open,
    );
    expect(await runtime).toBe(await page);
    expect(opened).toBe(1);
    // The next build of the project (its config changed) opens its own.
    expect(await sharedTaskService({}, options, open)).not.toBe(await page);
    // Another state base is another place.
    await sharedTaskService(build, { ...options, env: { KODEL_STATE_DIR: "/other" } }, open);
    expect(opened).toBe(3);
  });

  test("pgnm_a_service_that_failed_to_open_is_tried_again", async () => {
    let calls = 0;
    const open = async () => {
      calls += 1;
      if (calls === 1) throw new Error("not yet");
      return { service: {} } as unknown as OpenedTasks;
    };
    const build = {};
    await expect(sharedTaskService(build, options, open)).rejects.toThrow("not yet");
    await settle();
    await sharedTaskService(build, options, open);
    expect(calls).toBe(2);
  });
});
