/**
 * Decision V13: the node drives a background run one step at a time, with no client attached. The drive reads each
 * run the host drives without serving it, gives the idle agent its next step as a turn, and lets the agent of a run
 * that is over go.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NextStep, RunState } from "@kodel-ai/pipeline-core";
import {
  createHostDriver,
  type DriveMemoryPort,
  type DriveWorkerView,
  fileDriveMemory,
} from "../src/serve/drive";

const node = (slug: string, attempt = 1): NextStep =>
  ({ node: { slug, kind: "agent", attempt, prompt: slug } }) as NextStep;

function rig(input: {
  status?: string;
  agent?: DriveWorkerView;
  now?: () => number;
  memory?: DriveMemoryPort;
}) {
  const run = { step: node("a"), status: input.status ?? "running" };
  let busy = false;
  const turns: { runId: string; node: string; attempt: number; text: string }[] = [];
  const finished: string[] = [];
  const lines: string[] = [];
  let agent: DriveWorkerView | undefined = input.agent ?? { state: "running", hostDriven: true };
  const driver = createHostDriver({
    host: {
      async runSummaries() {
        return [
          {
            meta: { runId: "r_1" } as never,
            state: { status: run.status } as RunState,
          },
        ];
      },
      async open() {
        return { inspect: async () => run.step };
      },
    },
    executor: {
      async statuses() {
        return new Map(agent === undefined ? [] : [["r_1", agent]]);
      },
      async turn(target) {
        if (busy) return false;
        turns.push(target);
        busy = true;
        return true;
      },
      async finish(runId) {
        finished.push(runId);
      },
    },
    log: (line) => lines.push(line),
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.memory === undefined ? {} : { memory: input.memory }),
  });
  return {
    driver,
    run,
    turns,
    finished,
    lines,
    idle: () => {
      busy = false;
    },
    setAgent: (next: DriveWorkerView | undefined) => {
      agent = next;
    },
  };
}

describe("the host's drive of a project's runs", () => {
  test("v13_the_run_goes_on_step_by_step_with_no_client_attached", async () => {
    const r = rig({});
    await r.driver.drive();
    expect(r.turns.map((t) => `${t.node}#${t.attempt}`)).toEqual(["a#1"]);
    // The agent is at work: the step is not given twice while its turn runs.
    await r.driver.drive();
    expect(r.turns).toHaveLength(1);
    // It handed `a` in and ended its turn; the host gives `b`.
    r.run.step = node("b");
    r.idle();
    await r.driver.drive();
    expect(r.turns.map((t) => t.node)).toEqual(["a", "b"]);
    expect(r.turns[1]?.text).toContain('your next step is "b"');
    // A gate: nothing is given until the person decides, then the next step is.
    r.idle();
    r.run.step = { waiting: { reason: "gate", node_slug: "g" } } as unknown as NextStep;
    await r.driver.drive();
    expect(r.turns).toHaveLength(2);
    r.run.step = node("c");
    await r.driver.drive();
    expect(r.turns.map((t) => t.node)).toEqual(["a", "b", "c"]);
  });

  test("v13_a_step_left_open_is_given_once_more_and_then_left_to_the_person", async () => {
    const r = rig({});
    for (let i = 0; i < 4; i++) {
      await r.driver.drive();
      r.idle();
    }
    expect(r.turns.map((t) => t.text.includes("still open"))).toEqual([false, true]);
  });

  test("v13_the_agent_of_a_run_that_is_over_is_let_go_once", async () => {
    const r = rig({ status: "completed" });
    r.run.step = { done: true, run_status: "completed" } as NextStep;
    await r.driver.drive();
    await r.driver.drive();
    expect(r.finished).toEqual(["r_1"]);
    expect(r.turns).toEqual([]);
  });

  test("f14_the_agent_of_a_run_that_is_over_is_let_go_once_its_turn_went_quiet", async () => {
    let clock = 100_000;
    const r = rig({
      status: "completed",
      agent: { state: "running", hostDriven: true, lastOutputAt: clock - 1_000 },
      now: () => clock,
    });
    r.run.step = { done: true, run_status: "completed" } as NextStep;
    // Still in the turn the engine's close came in: its session is not ended under it.
    await r.driver.drive();
    expect(r.finished).toEqual([]);
    // Its turn ended and it went quiet: let go.
    clock += 30_000;
    await r.driver.drive();
    expect(r.finished).toEqual(["r_1"]);
  });

  test("f14_an_agent_that_talks_on_after_its_run_is_over_is_let_go_after_the_longest_wait", async () => {
    let clock = 100_000;
    const agent: DriveWorkerView = { state: "running", hostDriven: true, lastOutputAt: clock };
    const r = rig({ status: "completed", agent, now: () => clock });
    r.run.step = { done: true, run_status: "completed" } as NextStep;
    for (let i = 0; i < 18; i++) {
      await r.driver.drive();
      expect(r.finished).toEqual([]);
      clock += 10_000;
      agent.lastOutputAt = clock;
    }
    clock += 10_000;
    agent.lastOutputAt = clock;
    await r.driver.drive();
    expect(r.finished).toEqual(["r_1"]);
  });

  test("v13_an_agent_that_drives_its_run_itself_is_never_given_a_turn", async () => {
    const r = rig({ agent: { state: "running" } });
    await r.driver.drive();
    r.setAgent(undefined);
    await r.driver.drive();
    expect(r.turns).toEqual([]);
    expect(r.finished).toEqual([]);
  });

  test("v13_a_run_that_cannot_be_driven_is_said_once", async () => {
    const r = rig({});
    r.run.step = undefined as unknown as NextStep;
    await r.driver.drive();
    await r.driver.drive();
    expect(r.lines.filter((l) => l.includes("cannot be driven"))).toHaveLength(1);
  });

  test("psjr_a_node_that_restarts_gives_no_turn_it_gave_before", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kodel-drive-"));
    try {
      const file = join(dir, "project", "drive.json");
      const before = rig({ memory: fileDriveMemory(file) });
      for (let i = 0; i < 3; i++) {
        await before.driver.drive();
        before.idle();
      }
      expect(before.turns).toHaveLength(2);
      // The node restarts: the agent still stands idle on the step it was given twice.
      const after = rig({ memory: fileDriveMemory(file) });
      await after.driver.drive();
      expect(after.turns).toEqual([]);
      // The next step is new to both: it is given.
      after.run.step = node("b");
      await after.driver.drive();
      expect(after.turns.map((t) => t.node)).toEqual(["b"]);
      // The run is over and its agent let go: its turns are forgotten, and the file keeps none.
      after.idle();
      after.run.step = { done: true, run_status: "completed" } as NextStep;
      after.setAgent({ state: "running", hostDriven: true });
      await after.driver.drive();
      expect(after.finished).toEqual(["r_1"]);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ v: 1, given: {} });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("psjr_a_memory_that_cannot_be_read_is_said_once_and_the_run_goes_on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kodel-drive-"));
    try {
      const file = join(dir, "drive.json");
      writeFileSync(file, '{"v": 9, "given": {}}');
      const r = rig({ memory: fileDriveMemory(file) });
      await r.driver.drive();
      r.idle();
      await r.driver.drive();
      expect(r.turns).toHaveLength(2);
      expect(r.lines.filter((l) => l.includes("upgrade kodel"))).toHaveLength(1);
      // A newer kodel's file is not written over.
      expect(readFileSync(file, "utf8")).toBe('{"v": 9, "given": {}}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
