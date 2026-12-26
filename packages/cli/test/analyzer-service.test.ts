/**
 * The node's analyzer (TASK-JVAR): it keeps the top `ahead` tasks of the Backlog analyzed, reads what a person asks
 * for, and stops by itself on a loop of edits, a cap of calls or a broken engine.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AnalyzerCallInput,
  type AnalyzerCallResult,
  readAnalysisRecord,
  readLedger,
  setAnalyzerSettings,
} from "@kodel-ai/local";
import { backlogRows } from "@kodel-ai/pipeline-core/analysis";
import {
  ANALYSIS_SOURCE,
  ANALYZER_COOLDOWN_MS,
  type AnalyzerProject,
  createAnalyzerService,
  NoSuchProject,
} from "../src/node/analyzer";

const FOLDER = "projects/p1";

interface FakeTask {
  key: string;
  title: string;
  body: string;
  changedAt: number;
}

function world(
  count: number,
  answer: (input: AnalyzerCallInput) => AnalyzerCallResult = () => done("text"),
) {
  const base = mkdtempSync(join(tmpdir(), "jvar-node-"));
  let now = Date.parse("2026-12-13T10:00:00.000Z");
  const tasks: FakeTask[] = Array.from({ length: count }, (_, i) => ({
    key: `T-${i + 1}`,
    title: `Task ${i + 1}`,
    body: "body",
    changedAt: now - 1000,
  }));
  const calls: string[] = [];
  const project: AnalyzerProject = {
    id: "p1",
    root: "/repo",
    folder: async () => FOLDER,
    backlog: async () => tasks.map((t) => ({ key: t.key, changedAt: t.changedAt })),
    task: async (key) => {
      const t = tasks.find((x) => x.key === key);
      return t === undefined
        ? undefined
        : {
            key: t.key,
            title: t.title,
            body: t.body,
            updatedAt: new Date(t.changedAt).toISOString(),
          };
    },
  };
  const service = createAnalyzerService({
    base,
    env: {},
    now: () => now,
    projects: () => [project],
    log: () => undefined,
    tickMs: 3_600_000,
    analyze: async (input) => {
      calls.push(input.task.key);
      return answer(input);
    },
  });
  const turnOn = (ahead: number) =>
    setAnalyzerSettings(base, FOLDER, { enabled: true, ahead }, "test", new Date(now));
  const settle = async () => {
    await service.tick();
    await service.idle();
  };
  return {
    base,
    tasks,
    calls,
    service,
    turnOn,
    settle,
    advance: (ms: number) => {
      now += ms;
    },
    edit: (key: string, body: string) => {
      const t = tasks.find((x) => x.key === key) as FakeTask;
      t.body = body;
      t.changedAt = now;
    },
  };
}

const done = (text: string): AnalyzerCallResult => ({
  outcome: "done",
  text,
  commit: "c".repeat(40),
  ms: 5,
});
const failed = (failure: "engine" | "task"): AnalyzerCallResult => ({
  outcome: "failed",
  failure,
  problem: `${failure} broke`,
  ms: 5,
});

describe("jvar the node's analyzer", () => {
  test("jvar_off_by_default_reads_nothing", async () => {
    const w = world(3);
    await w.settle();
    expect(w.calls).toEqual([]);
    await w.service.close();
  });

  test("jvar_keeps_top_ahead_tasks_of_backlog_fresh", async () => {
    const w = world(5);
    await w.turnOn(2);
    await w.settle();
    expect(w.calls).toEqual(["T-1", "T-2"]);
    const view = await w.service.view("p1");
    expect(view.ready).toBe(2);
    expect(view.not_analyzed).toBe(3);
    expect(view.marks.filter((m) => m.window).map((m) => m.status)).toEqual(["done", "done"]);
    // Nothing changed: nothing is read again.
    await w.settle();
    expect(w.calls).toEqual(["T-1", "T-2"]);
    await w.service.close();
  });

  test("jvar_task_leaving_backlog_pulls_next_one", async () => {
    const w = world(4);
    await w.turnOn(2);
    await w.settle();
    w.tasks.shift();
    await w.settle();
    expect(w.calls).toEqual(["T-1", "T-2", "T-3"]);
    await w.service.close();
  });

  test("jvar_edited_task_is_stale_then_read_again_after_the_cooldown", async () => {
    const w = world(2);
    await w.turnOn(2);
    await w.settle();
    w.edit("T-1", "a new body");
    await w.settle();
    // Read by itself within the hour: it waits, and the window says the text is stale.
    expect(w.calls).toEqual(["T-1", "T-2"]);
    expect((await w.service.view("p1")).marks[0]?.status).toBe("stale");
    w.advance(ANALYZER_COOLDOWN_MS + 1);
    await w.settle();
    expect(w.calls).toEqual(["T-1", "T-2", "T-1"]);
    expect((await w.service.view("p1")).marks[0]?.status).toBe("done");
    // An edit that leaves title and body as they were costs no call.
    w.advance(ANALYZER_COOLDOWN_MS + 1);
    w.edit("T-2", "body");
    await w.settle();
    expect(w.calls).toHaveLength(3);
    await w.service.close();
  });

  test("jvar_failed_task_does_not_shift_the_window", async () => {
    const w = world(3, (input) => (input.task.key === "T-1" ? failed("task") : done("ok")));
    await w.turnOn(2);
    await w.settle();
    expect(w.calls).toEqual(["T-1", "T-2"]);
    const view = await w.service.view("p1");
    expect(view.marks.map((m) => m.status)).toEqual(["failed", "done", "none"]);
    expect(view.ready).toBe(1);
    const record = await readAnalysisRecord(w.base, FOLDER, ANALYSIS_SOURCE, "T-1");
    expect(record?.last_failure?.problem).toBe("task broke");
    // Not tried again by itself within 24 hours.
    w.advance(ANALYZER_COOLDOWN_MS + 1);
    await w.settle();
    expect(w.calls).toEqual(["T-1", "T-2"]);
    await w.service.close();
  });

  test("jvar_engine_failure_does_not_hold_the_task", async () => {
    let broken = true;
    const w = world(1, () => (broken ? failed("engine") : done("ok")));
    await w.turnOn(1);
    await w.settle();
    broken = false;
    // No hour of rest after an engine failure: the next look reads it again.
    w.advance(60_000);
    await w.settle();
    expect(w.calls).toEqual(["T-1", "T-1"]);
    expect((await w.service.view("p1")).marks[0]?.status).toBe("done");
    await w.service.close();
  });

  test("jvar_three_engine_failures_stop_it_until_the_person_looks", async () => {
    const w = world(5, () => failed("engine"));
    await w.turnOn(5);
    await w.settle();
    expect(w.calls).toHaveLength(3);
    const view = await w.service.view("p1");
    expect(view.stopped?.kind).toBe("broken");
    // A change of the settings lifts it.
    await w.service.request("p1", { settings: { ahead: 5 } }, "test");
    await w.service.idle();
    expect(w.calls.length).toBeGreaterThan(3);
    await w.service.close();
  });

  test("jvar_rolling_cap_pauses_the_loop", async () => {
    const w = world(30);
    await w.turnOn(1);
    // Each task read leaves the Backlog, so a new one comes into the window every look.
    for (let i = 0; i < 12; i++) {
      await w.settle();
      w.tasks.shift();
    }
    expect(w.calls).toHaveLength(10);
    const view = await w.service.view("p1");
    expect(view.stopped?.kind).toBe("cap");
    expect(view.calls_24h).toBe(10);
    await w.service.close();
  });

  test("jvar_manual_analyze_ignores_target_and_cap", async () => {
    const w = world(4);
    await w.service.request("p1", { analyze: ["T-4", "T-3"] }, "test");
    await w.service.idle();
    expect(w.calls).toEqual(["T-4", "T-3"]);
    await w.service.request("p1", { analyze: "all" }, "test");
    await w.service.idle();
    // All: only the tasks with no fresh text.
    expect(w.calls).toEqual(["T-4", "T-3", "T-1", "T-2"]);
    const ledger = await readLedger(w.base, FOLDER);
    expect(ledger.every((l) => l.trigger === "manual")).toBe(true);
    await w.service.close();
  });

  test("jvar_analyze_all_reads_only_what_has_no_fresh_text", async () => {
    const w = world(3);
    await w.service.request("p1", { analyze: ["T-1"] }, "test");
    await w.service.idle();
    await w.service.request("p1", { analyze: ["T-2"] }, "test");
    await w.service.idle();
    w.edit("T-1", "edited");
    await w.service.request("p1", { analyze: "all" }, "test");
    await w.service.idle();
    // T-1 changed since it was read, T-3 was never read; T-2 is fresh and is not read again.
    expect(w.calls).toEqual(["T-1", "T-2", "T-1", "T-3"]);
    await w.service.close();
  });

  test("jvar_failed_rerun_keeps_the_text", async () => {
    let fail = false;
    const w = world(1, () => (fail ? failed("task") : done("first")));
    await w.service.request("p1", { analyze: ["T-1"] }, "test");
    await w.service.idle();
    fail = true;
    await w.service.request("p1", { analyze: ["T-1"] }, "test");
    await w.service.idle();
    const record = await readAnalysisRecord(w.base, FOLDER, ANALYSIS_SOURCE, "T-1");
    expect(record?.status).toBe("done");
    expect(record?.text).toBe("first");
    expect(record?.last_failure?.problem).toBe("task broke");
    await w.service.close();
  });

  test("jvar_stop_aborts_the_call_and_forgets_requests", async () => {
    let release: () => void = () => undefined;
    const w = world(3);
    const service = createAnalyzerService({
      base: w.base,
      env: {},
      now: Date.now,
      log: () => undefined,
      tickMs: 3_600_000,
      projects: () => [
        {
          id: "p1",
          root: "/repo",
          folder: async () => FOLDER,
          backlog: async () => w.tasks.map((t) => ({ key: t.key })),
          task: async (key) => ({ key, title: key }),
        },
      ],
      analyze: (input) =>
        new Promise((resolve) => {
          release = () => resolve({ outcome: "stopped", ms: 1 });
          // The stop may come before the call is made: an aborted signal fires no event.
          if (input.signal?.aborted) release();
          input.signal?.addEventListener("abort", () => resolve({ outcome: "stopped", ms: 1 }));
        }),
    });
    await service.request("p1", { analyze: ["T-1", "T-2"] }, "test");
    expect((await service.view("p1")).running).toBe("T-1");
    await service.stop("p1");
    const view = await service.view("p1");
    expect(view.running).toBe(undefined);
    expect(view.queued).toEqual([]);
    release();
    await service.close();
  });
});

describe("jvar the analyzer after review", () => {
  test("jvar_stop_holds_until_the_person_asks_again", async () => {
    const w = world(3);
    await w.turnOn(3);
    await w.service.stop("p1");
    await w.settle();
    expect(w.calls).toEqual([]);
    expect((await w.service.view("p1")).stopped?.kind).toBe("held");
    await w.service.request("p1", { analyze: ["T-1"] }, "test");
    await w.service.idle();
    await w.settle();
    expect(w.calls).toEqual(["T-1", "T-2", "T-3"]);
    await w.service.close();
  });

  test("jvar_cap_rolls_and_is_never_sticky", async () => {
    const w = world(30);
    await w.turnOn(1);
    for (let i = 0; i < 12; i++) {
      await w.settle();
      w.tasks.shift();
    }
    expect(w.calls).toHaveLength(10);
    expect((await w.service.view("p1")).stopped?.kind).toBe("cap");
    // A change of the settings does not lift the cap; raising ahead gives room.
    await w.service.request("p1", { settings: { ahead: 2 } }, "test");
    await w.service.idle();
    await w.settle();
    expect(w.calls.length).toBeGreaterThan(10);
    expect(w.calls.length).toBeLessThanOrEqual(20);
    await w.service.close();
  });

  test("jvar_due_task_analyzed_by_a_request_is_not_paid_twice", async () => {
    // Released before or after the first analysis has begun, whichever comes first under load.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const w = world(3, () => done("ok"));
    const calls: string[] = [];
    const service = createAnalyzerService({
      base: w.base,
      env: {},
      now: () => Date.parse("2026-12-13T10:00:00.000Z"),
      log: () => undefined,
      tickMs: 3_600_000,
      projects: () => [
        {
          id: "p1",
          root: "/repo",
          folder: async () => FOLDER,
          backlog: async () => w.tasks.map((t) => ({ key: t.key, changedAt: t.changedAt })),
          task: async (key) => ({ key, title: key, body: "b" }),
        },
      ],
      analyze: (input) => {
        calls.push(input.task.key);
        if (first) {
          first = false;
          return held.then(() => done("ok"));
        }
        return Promise.resolve(done("ok"));
      },
    });
    await setAnalyzerSettings(w.base, FOLDER, { enabled: true, ahead: 3 }, "t", new Date());
    await service.tick();
    // T-1 runs; T-2 and T-3 are due. A person asks for T-2: it is theirs, and read once.
    await service.request("p1", { analyze: ["T-2"] }, "test");
    release();
    await service.idle();
    expect(calls.sort()).toEqual(["T-1", "T-2", "T-3"]);
    await service.close();
  });

  test("jvar_task_failure_is_lifted_by_an_edit", async () => {
    let fail = true;
    const w = world(1, () => (fail ? failed("task") : done("ok")));
    await w.turnOn(1);
    await w.settle();
    fail = false;
    w.advance(ANALYZER_COOLDOWN_MS + 1);
    await w.settle();
    expect(w.calls).toEqual(["T-1"]);
    w.edit("T-1", "now it says more");
    await w.settle();
    expect(w.calls).toEqual(["T-1", "T-1"]);
    await w.service.close();
  });

  test("jvar_project_redaction_applies_before_write", async () => {
    const w = world(1, () => done("the key is hunter2"));
    const service = createAnalyzerService({
      base: w.base,
      env: {},
      now: Date.now,
      log: () => undefined,
      tickMs: 3_600_000,
      projects: () => [
        {
          id: "p1",
          root: "/repo",
          folder: async () => FOLDER,
          backlog: async () => [{ key: "T-1" }],
          task: async (key) => ({ key, title: key }),
          redact: (text) => text.replaceAll("hunter2", "[project secret]"),
        },
      ],
      analyze: async () => done("the key is hunter2"),
    });
    await service.request("p1", { analyze: ["T-1"] }, "test");
    await service.idle();
    const record = await readAnalysisRecord(w.base, FOLDER, ANALYSIS_SOURCE, "T-1");
    expect(record?.text).toBe("the key is [project secret]");
    await service.close();
  });

  test("jvar_unknown_project_is_no_such_project", async () => {
    const w = world(1);
    await expect(w.service.view("nope")).rejects.toBeInstanceOf(NoSuchProject);
    await w.service.close();
  });
});

describe("jvar the Backlog", () => {
  test("jvar_backlog_is_open_not_working_not_queued", () => {
    const rows = [
      { key: "A", state: "todo" as const },
      { key: "B", state: "todo" as const, waitsForApproval: true },
      { key: "C", state: "progress" as const },
      { key: "D", state: "done" as const },
      { key: "E", state: "todo" as const, blockedBy: ["X"] },
    ];
    // The node says its queue: only what is in it is queued.
    expect(backlogRows(rows, new Set(["C"]), { queue: ["A"] }).map((r) => r.key)).toEqual([
      "B",
      "E",
    ]);
    // It says none: nothing is queued (TASK-NBWQ: the Queue is the node's record, never guessed).
    expect(backlogRows(rows, new Set(), {}).map((r) => r.key)).toEqual(["A", "B", "C", "E"]);
    // It gives the Backlog's order: the rows follow it.
    expect(
      backlogRows(rows, new Set(), { queue: [], places: { E: 0, A: 1 } }).map((r) => r.key),
    ).toEqual(["E", "A", "B", "C"]);
    // It starts nothing by itself: nothing is queued.
    expect(backlogRows(rows, new Set(), undefined).map((r) => r.key)).toEqual(["A", "B", "C", "E"]);
  });
});
