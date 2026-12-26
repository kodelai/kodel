/**
 * Decision V13 of the executor protocol: the host drives a background run one step at a time. The host reads the run
 * without serving it and gives the agent of the run its next step as a turn; the agent hands the step in and ends
 * its turn. These are the pure rules of that drive.
 */
import { describe, expect, test } from "bun:test";
import type { NextStep } from "../src";
import {
  FINISH_QUIET_MS,
  FINISH_WAIT_MAX_MS,
  HOST_TURNS_PER_ATTEMPT,
  hostTurnOver,
  planHostTurn,
  stepTurnText,
  turnKey,
} from "../src/serve";

const node = (slug: string, attempt = 1, extra: Record<string, unknown> = {}): NextStep =>
  ({ node: { slug, kind: "agent", attempt, prompt: `do ${slug}`, ...extra } }) as NextStep;
const live = { live: true, hostDriven: true };

describe("planHostTurn", () => {
  test("v13_the_host_gives_the_open_step_as_a_turn", () => {
    const action = planHostTurn({
      runId: "r_1",
      step: node("impl", 2),
      agent: live,
      given: () => 0,
    });
    expect(action).toEqual({
      kind: "turn",
      key: turnKey("r_1", "impl", 2),
      node: "impl",
      attempt: 2,
      text: stepTurnText("r_1", "impl", 2, false),
    });
    if (action.kind !== "turn") throw new Error("a turn");
    expect(action.text).toContain("node_slug impl");
    expect(action.text).toContain("end your turn");
  });

  test("v13_one_more_turn_for_an_attempt_left_open_and_no_more_after_that", () => {
    const again = planHostTurn({ runId: "r_1", step: node("impl"), agent: live, given: () => 1 });
    expect(again).toMatchObject({ kind: "turn", text: expect.stringContaining("still open") });
    const over = planHostTurn({
      runId: "r_1",
      step: node("impl"),
      agent: live,
      given: () => HOST_TURNS_PER_ATTEMPT,
    });
    expect(over).toEqual({ kind: "none", why: "given" });
  });

  test("v13_nothing_is_given_while_a_person_or_the_engine_has_the_run", () => {
    const waiting = { waiting: { reason: "gate", node_slug: "g" } } as unknown as NextStep;
    const running = {
      running: { active: [], completed_in_run: 1, hint: "" },
    } as unknown as NextStep;
    const stopped = { stopped: { standing: true } } as unknown as NextStep;
    for (const [step, why] of [
      [waiting, "waiting"],
      [running, "running"],
      [stopped, "stopped"],
    ] as const) {
      expect(planHostTurn({ runId: "r", step, agent: live, given: () => 0 })).toEqual({
        kind: "none",
        why,
      });
    }
  });

  test("v13_a_step_a_fork_worker_holds_is_given_to_nobody", () => {
    const held = node("a", 1, { taken_by: "w1" });
    expect(planHostTurn({ runId: "r", step: held, agent: live, given: () => 0 })).toEqual({
      kind: "none",
      why: "taken",
    });
  });

  test("psjr_no_turn_while_a_change_of_the_pipeline_waits_and_one_after_the_decision", () => {
    const change = {
      changes: [],
      redo: [],
      standing: "",
      apply: "kodel pipeline changes apply r_1",
      hash: "h",
    };
    const held = planHostTurn({
      runId: "r_1",
      step: node("impl", 1, { pipeline_change: change }),
      agent: live,
      given: () => 1,
    });
    expect(held).toEqual({ kind: "none", why: "changing" });
    // A change the engine refused holds nothing: the step is given as always.
    const refused = planHostTurn({
      runId: "r_1",
      step: node("impl", 1, { pipeline_change: { ...change, refused: "it breaks a gate" } }),
      agent: live,
      given: () => 1,
    });
    expect(refused).toMatchObject({ kind: "turn" });
    // Decided: the first turn was the only one spent, so the agent is told the step is still open.
    const after = planHostTurn({ runId: "r_1", step: node("impl"), agent: live, given: () => 1 });
    expect(after).toMatchObject({ kind: "turn", text: expect.stringContaining("still open") });
  });

  test("v13_the_host_lets_the_agent_of_a_run_that_is_over_go", () => {
    const done = { done: true, run_status: "completed" } as NextStep;
    expect(planHostTurn({ runId: "r", step: done, agent: live, given: () => 0 })).toEqual({
      kind: "finish",
    });
  });

  test("f14_the_agent_of_a_run_that_is_over_ends_its_turn_before_its_session", () => {
    // The engine closed the run while the agent was still in its turn: its session is ended once it went quiet, or
    // after the longest wait, never in the middle of what it says.
    const done = { done: true, run_status: "completed" } as NextStep;
    const plan = (quietMs: number | undefined, overForMs: number) =>
      planHostTurn({
        runId: "r",
        step: done,
        agent: { ...live, ...(quietMs === undefined ? {} : { quietMs }) },
        given: () => 0,
        overForMs,
      }).kind;
    expect(plan(1_000, 5_000)).toBe("none");
    expect(plan(FINISH_QUIET_MS, 5_000)).toBe("finish");
    expect(plan(1_000, FINISH_WAIT_MAX_MS)).toBe("finish");
    // A record that does not say when the agent last spoke: ended as before.
    expect(plan(undefined, 0)).toBe("finish");
  });

  test("v13_an_agent_the_host_does_not_drive_or_that_is_gone_is_left_alone", () => {
    const step = node("a");
    expect(
      planHostTurn({ runId: "r", step, agent: { live: true, hostDriven: false }, given: () => 0 }),
    ).toEqual({ kind: "none", why: "not_driven" });
    expect(
      planHostTurn({ runId: "r", step, agent: { live: false, hostDriven: true }, given: () => 0 }),
    ).toEqual({ kind: "none", why: "not_live" });
  });
});

describe("hostTurnOver", () => {
  test("v13_a_completion_ends_the_turn_unless_its_own_step_came_back", () => {
    expect(hostTurnOver(node("b"), "a")).toBe(true);
    expect(hostTurnOver(node("a", 2), "a")).toBe(false);
    expect(hostTurnOver({ running: {} } as unknown as NextStep, "a")).toBe(true);
    expect(hostTurnOver({ done: true, run_status: "completed" } as NextStep, "a")).toBe(false);
    expect(hostTurnOver({ waiting: {} } as unknown as NextStep, "a")).toBe(false);
  });
});
