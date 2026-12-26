/**
 * TASK-S8RK, step 5: a person skips a step at a pause. The step closes as `skipped` and the run goes on by its edge
 * without a condition; a gate, a fork, a join and a kind that refuses it cannot be skipped; a skip in a branch settles
 * the branch for its join; a skip is neither a failure nor a pass in the report and the stats.
 */
import { describe, expect, test } from "bun:test";
import {
  decide,
  defaultRegistry,
  type Effect,
  type EngineOptions,
  type JournalRecord,
  type PipelineSpec,
  parsePipeline,
  planSkip,
  type RunEvent,
  type RunState,
  skipDependents,
  skipReason,
  summarizePipeline,
  summarizeRun,
  withAttachmentKinds,
} from "../src";
import { decisionOf } from "../src/serve";

const yaml = (lines: string[]) => `${lines.join("\n")}\n`;

/** An agent step, a command that fails as told, a gate, and a last agent step. */
const LINE = parsePipeline(
  yaml([
    "name: line",
    "nodes:",
    "  - { slug: build, kind: agent, prompt: build it, max_attempts: 3 }",
    "  - { slug: test, kind: command, command: make test, max_consecutive_failures: 2 }",
    "  - { slug: gate, kind: human, prompt: ok? }",
    "  - { slug: ship, kind: agent, prompt: ship it }",
    "edges:",
    "  - { from: build, to: test }",
    "  - { from: test, to: gate }",
    "  - { from: test, to: build, when: failed }",
    "  - { from: gate, to: ship }",
    "  - { from: gate, to: build, when: rejected }",
  ]),
);

/** Two agent branches that meet at a join. */
const FORK = parsePipeline(
  yaml([
    "name: fork",
    "nodes:",
    "  - { slug: plan, kind: agent, prompt: plan }",
    "  - { slug: a, kind: agent, prompt: a }",
    "  - { slug: b, kind: agent, prompt: b }",
    "  - { slug: meet, kind: agent, prompt: meet, join: all }",
    "edges:",
    "  - { from: plan, to: a }",
    "  - { from: plan, to: b }",
    "  - { from: a, to: meet }",
    "  - { from: b, to: meet }",
  ]),
);

const START: RunEvent = { type: "start", runId: "r_skip", task: "skip it", specHash: "h" };
const MARK: RunEvent = { type: "stop_after_step", reason: "hold" };
const done = (node: string, attempt = 1): RunEvent => ({ type: "agent_completed", node, attempt });
const skip = (node: string, reason = "flaky, I take it"): RunEvent => ({
  type: "skip",
  node,
  reason,
});

/**
 * Commands fail while `failing` holds and never answer while `silent` holds; a check judged by an agent cannot
 * judge (`broken`); agents and gates never answer by themselves. `now` is the clock of the next event.
 */
function drive(spec: PipelineSpec, options: EngineOptions = {}) {
  let state: RunState | undefined;
  const journal: JournalRecord[] = [];
  const box = { failing: false, silent: false, now: 1_000 };
  const answer = (effect: Effect): RunEvent | undefined => {
    if (effect.type === "run_command") {
      return box.silent
        ? undefined
        : {
            type: "work_finished",
            node: effect.node,
            attempt: effect.attempt,
            passed: !box.failing,
            reason: box.failing ? "red" : "",
          };
    }
    if (effect.type === "run_check") {
      return {
        type: "check_finished",
        node: effect.node,
        attempt: effect.attempt,
        index: effect.index,
        passed: false,
        broken: true,
        reason: "no reviewer",
      };
    }
    return undefined;
  };
  const send = (first: RunEvent) => {
    const queue = [first];
    let firstResult: ReturnType<typeof decide> | undefined;
    while (queue.length > 0) {
      const event = queue.shift() as RunEvent;
      const result = decide(spec, state, event, box.now, options);
      firstResult ??= result;
      if (!result.ok) {
        if (event === first) return result;
        throw result.error;
      }
      state = result.state;
      journal.push(...result.journal);
      for (const effect of result.effects) {
        const next = answer(effect);
        if (next) queue.push(next);
      }
    }
    return firstResult as ReturnType<typeof decide>;
  };
  const must = (event: RunEvent) => {
    const result = send(event);
    if (!result.ok) throw result.error;
    return result;
  };
  const refused = (event: RunEvent) => {
    const result = send(event);
    if (result.ok) throw new Error(`${event.type} was taken`);
    return result.error;
  };
  must(START);
  return {
    box,
    must,
    refused,
    journal,
    get state() {
      return state as RunState;
    },
  };
}

const skipped = (journal: JournalRecord[]) => journal.filter((r) => r.event === "node_skipped");

describe("s8rk: a skip at a pause", () => {
  test("s8rk_skip_node_at_pause", () => {
    // `consecutive`: the command failed twice in a row; skipping it takes its edge without a condition.
    const h = drive(LINE);
    h.box.failing = true;
    h.must(done("build"));
    h.must(done("build", 2));
    expect(h.state.pauses[0]).toMatchObject({ reason: "consecutive", node: "test" });
    expect(h.state.nodes.test?.consecutiveFailures).toBe(2);
    h.must(skip("test", "  flaky, I take it  "));
    expect(h.state.nodes.test).toMatchObject({
      status: "skipped",
      outcome: "passed",
      consecutiveFailures: 0,
    });
    expect(h.state.pauses).toEqual([]);
    expect(h.state.status).toBe("running");
    expect(h.state.active).toEqual([expect.objectContaining({ node: "gate", phase: "human" })]);
    expect(skipped(h.journal)).toEqual([
      expect.objectContaining({
        node: "test",
        attempt: 2,
        reason: "flaky, I take it",
        when: "pause",
        pause: "consecutive",
        label: "passed",
      }),
    ]);
    // No agent's mark: a skip is the person's.
    expect(skipped(h.journal)[0]?.decided_by).toBeUndefined();

    // Neither a failure nor a pass: its own counter in the report and in the stats.
    const report = summarizeRun(h.state, h.journal);
    expect(report.skips).toEqual([
      expect.objectContaining({
        node: "test",
        attempt: 2,
        reason: "flaky, I take it",
        pause: "consecutive",
      }),
    ]);
    const stats = summarizePipeline([{ runId: "r_skip", at: 1, report }], { scope: "all" });
    const row = stats.nodes.find((n) => n.node === "test");
    expect(row?.skipped).toBe(1);
    expect(row?.outcomes.passed ?? 0).toBe(0);
    expect(row?.outcomes.skipped ?? 0).toBe(0);

    // A background agent is woken by it as after a resume (TASK-S8RK, TC-34).
    expect(decisionOf(h.journal).decision).toMatchObject({
      kind: "pause",
      node: "test",
      outcome: "skipped",
      reason: "flaky, I take it",
      byAgent: false,
    });
  });

  test("s8rk_skip_at_total_pause_skips_the_step_whose_route_was_held", () => {
    // `total`: `test` sends the run back to `build`, which has no attempts left; the pause names `build`, the skip
    // closes `test`, whose route was held.
    const spec = parsePipeline(
      yaml([
        "name: total",
        "nodes:",
        "  - { slug: build, kind: agent, prompt: build it, max_attempts: 2, max_consecutive_failures: 2 }",
        "  - { slug: test, kind: command, command: make test, max_consecutive_failures: 5, max_attempts: 5 }",
        "  - { slug: gate, kind: human, prompt: ok? }",
        "edges:",
        "  - { from: build, to: test }",
        "  - { from: test, to: gate }",
        "  - { from: test, to: build, when: failed }",
        "  - { from: gate, to: build, when: rejected }",
      ]),
    );
    const h = drive(spec);
    h.box.failing = true;
    h.must(done("build"));
    h.must(done("build", 2));
    expect(h.state.pauses[0]).toMatchObject({
      reason: "total",
      node: "build",
      blocked: { from: "test", to: "build" },
    });
    expect(planSkip(h.state, spec, defaultRegistry(), "build")).toMatchObject({ ok: false });
    expect(h.refused(skip("build")).message).toContain('it can skip "test"');
    h.must(skip("test"));
    expect(h.state.nodes.test?.status).toBe("skipped");
    expect(h.state.nodes.build?.attempt).toBe(2);
    expect(h.state.active).toEqual([expect.objectContaining({ node: "gate" })]);
    expect(skipped(h.journal)[0]).toMatchObject({ node: "test", attempt: 2, pause: "total" });
  });

  test("s8rk_skip_at_stop_pause_skips_the_next_step_and_stops_after_it", () => {
    const h = drive(LINE);
    h.must(MARK);
    // The open agent step is set aside: the skip closes it.
    expect(h.state.pauses).toEqual([{ reason: "stop", node: "build" }]);
    h.must(skip("build"));
    expect(h.state.nodes.build?.status).toBe("skipped");
    // The mark stays: the run stops after the skipped step, before the command.
    expect(h.state.pauses).toEqual([
      expect.objectContaining({
        reason: "stop",
        node: "build",
        blocked: expect.objectContaining({ to: "test" }),
      }),
    ]);
    expect(h.state.nodes.test?.attempt).toBe(0);
    // The next step, never entered, is skipped with no attempt.
    h.must(skip("test"));
    expect(h.state.nodes.test).toMatchObject({ status: "skipped", attempt: 0 });
    expect(skipped(h.journal).at(-1)).not.toHaveProperty("attempt");
    expect(h.state.pauses[0]).toMatchObject({
      reason: "stop",
      node: "test",
      blocked: { to: "gate" },
    });
  });
});

describe("s8rk: where a skip is refused", () => {
  test("s8rk_skip_refused_where_not_allowed", () => {
    const h = drive(LINE);
    h.must(MARK);
    h.must(skip("build"));
    h.must(skip("test"));
    // A gate: refused by its kind.
    const gate = h.refused(skip("gate"));
    expect(gate.code).toBe("INVALID_ARGUMENTS");
    expect(gate.message).toContain("kind human cannot be skipped");
    // A step no pause names.
    const elsewhere = h.refused(skip("ship"));
    expect(elsewhere.message).toContain('it can skip "gate"');
    // An ended run.
    h.must({ type: "cancel" });
    expect(h.refused(skip("gate")).code).toBe("NODE_NOT_RUNNING");

    // A pull request, CI and a merge refuse by their trait, like a gate.
    const registry = defaultRegistry();
    for (const kind of ["pr", "ci", "merge", "human"]) {
      expect(registry.node(kind)?.skippable).toBe(false);
    }
    for (const kind of ["agent", "command"]) expect(registry.node(kind)?.skippable).toBe(true);

    // The last step: no edge to go on by.
    const last = drive(LINE);
    last.must(done("build"));
    last.must({ type: "human_decided", node: "gate", attempt: 1, decision: "approved" });
    last.must(MARK);
    expect(last.refused(skip("ship")).message).toContain("no edge");

    // A step that opens a fork, and the join.
    const fork = drive(FORK);
    fork.must(MARK);
    expect(fork.refused(skip("plan")).message).toContain("opens a fork");
    const join = drive(FORK);
    join.must(done("plan"));
    join.must(done("a"));
    join.must(done("b"));
    join.must(MARK);
    expect(join.refused(skip("meet")).message).toContain("branches of a fork meet");
  });

  test("s8rk_skip_reason_is_trimmed_bounded_and_holds_no_secret", () => {
    expect(skipReason("  why  ")).toBe("why");
    expect(() => skipReason("   ")).toThrow("say why");
    expect(() => skipReason("x".repeat(2_001))).toThrow("at most 2000");
    const secret = (() => {
      try {
        skipReason(`the token is ghp_${"a".repeat(36)}`);
      } catch (error) {
        return error as { code?: string; message: string };
      }
      return undefined;
    })();
    expect(secret?.code).toBe("SECRET_IN_RECORD");
    const h = drive(LINE);
    h.must(MARK);
    expect(h.refused(skip("build", " ")).code).toBe("INVALID_ARGUMENTS");
    expect(h.state.nodes.build?.status).not.toBe("skipped");
  });
});

describe("s8rk: a skip in a fork", () => {
  test("s8rk_skip_inside_fork_settles_branch", () => {
    const h = drive(FORK);
    h.must(done("plan"));
    h.must(MARK);
    expect(h.state.pauses.map((p) => p.node).sort()).toEqual(["a", "b"]);
    h.must(skip("a"));
    const fork = Object.values(h.state.forks ?? {})[0];
    expect(fork?.arrived.a).toMatchObject({ node: "a", label: "passed" });
    expect(fork?.arrived.a?.failure).toBeUndefined();
    expect(skipped(h.journal)[0]).toMatchObject({ node: "a", fork: fork?.id, branch: "a" });
    // The other branch is still paused; once it arrives, the join starts.
    expect(h.state.pauses.map((p) => p.node)).toEqual(["b"]);
    h.must({ type: "resume" });
    h.must(done("b"));
    expect(h.state.active).toEqual([expect.objectContaining({ node: "meet" })]);
  });
});

describe("s8rk: what stands on a skipped step", () => {
  test("s8rk_skip_dependents_names_attachment_readers", () => {
    const registry = withAttachmentKinds(defaultRegistry());
    const spec = parsePipeline(
      yaml([
        "name: plan",
        "nodes:",
        "  - slug: plan",
        "    kind: agent",
        "    prompt: write the plan",
        "    checks: [{ kind: attachment, name: plan.md }]",
        "  - { slug: build, kind: agent, prompt: build what plan.md says }",
        "  - slug: review",
        "    kind: agent",
        "    prompt: review the work",
        "    checks: [{ kind: command, command: grep -q done plan.md }]",
        "  - { slug: tidy, kind: agent, prompt: tidy up }",
        "edges:",
        "  - { from: plan, to: build }",
        "  - { from: build, to: review }",
        "  - { from: review, to: tidy }",
      ]),
      { registry },
    );
    expect(skipDependents(spec, registry, "plan")).toEqual({
      attachments: ["plan.md"],
      readers: [
        { node: "build", reads: ["plan.md"] },
        { node: "review", reads: ["plan.md"] },
      ],
    });
    // A step with no attachment of its own names nothing.
    expect(skipDependents(spec, registry, "build")).toEqual({ attachments: [], readers: [] });
  });
});

describe("s8rk: the other pauses", () => {
  test("s8rk_skip_at_restarts_pause_closes_the_suspended_step", () => {
    // The command's process went silent and was not restarted (`maxRestarts: 0`): a `restarts` pause.
    const h = drive(LINE, { staleMs: 100, maxRestarts: 0 });
    h.box.silent = true;
    h.must(done("build"));
    h.box.now += 1_000;
    h.must({ type: "tick" });
    expect(h.state.pauses).toEqual([expect.objectContaining({ reason: "restarts", node: "test" })]);
    h.must(skip("test"));
    expect(h.state.nodes.test?.status).toBe("skipped");
    expect(h.state.pauses).toEqual([]);
    // The suspended work is closed, not issued again.
    expect(h.state.active).toEqual([expect.objectContaining({ node: "gate", phase: "human" })]);
    expect(skipped(h.journal)[0]).toMatchObject({ node: "test", attempt: 1, pause: "restarts" });
  });

  test("s8rk_skip_at_check_broken_pause_closes_the_step", () => {
    // The reviewer of the step could not judge: a `check_broken` pause, with no round counted.
    const spec = parsePipeline(
      yaml([
        "name: broken",
        "nodes:",
        "  - slug: impl",
        "    kind: agent",
        "    prompt: do it",
        "    checks:",
        "      - kind: agent",
        "        prompt: review it",
        "        columns: { severity: { enum: [blocker, minor] }, description: text }",
        "        fail_when: { severity: [blocker] }",
        "  - { slug: gate, kind: human, prompt: ok? }",
        "edges:",
        "  - { from: impl, to: gate }",
        "  - { from: gate, to: impl, when: rejected }",
      ]),
    );
    const h = drive(spec);
    h.must(done("impl"));
    expect(h.state.pauses).toEqual([
      expect.objectContaining({ reason: "check_broken", node: "impl" }),
    ]);
    h.must(skip("impl"));
    expect(h.state.nodes.impl?.status).toBe("skipped");
    expect(h.state.active).toEqual([expect.objectContaining({ node: "gate", phase: "human" })]);
    expect(skipped(h.journal)[0]).toMatchObject({
      node: "impl",
      attempt: 1,
      pause: "check_broken",
    });
  });

  test("s8rk_skip_at_consecutive_pause_drops_the_held_back_fork", () => {
    // `test` failed once (its limit) and its failure route forks: the fork is held back by the pause. A skip
    // routes `test` by its success edge instead, and the fork never fires.
    const spec = parsePipeline(
      yaml([
        "name: heads",
        "nodes:",
        "  - { slug: build, kind: agent, prompt: build }",
        "  - { slug: test, kind: command, command: make test, max_consecutive_failures: 1 }",
        "  - { slug: fixa, kind: agent, prompt: a }",
        "  - { slug: fixb, kind: agent, prompt: b }",
        "  - { slug: meet, kind: agent, prompt: meet, join: all }",
        "  - { slug: gate, kind: human, prompt: ok? }",
        "edges:",
        "  - { from: build, to: test }",
        "  - { from: test, to: gate }",
        "  - { from: test, to: fixa, when: failed }",
        "  - { from: test, to: fixb, when: failed }",
        "  - { from: fixa, to: meet }",
        "  - { from: fixb, to: meet }",
        "  - { from: meet, to: test }",
        "  - { from: gate, to: build, when: rejected }",
      ]),
    );
    const h = drive(spec);
    h.box.failing = true;
    h.must(done("build"));
    expect(h.state.pauses).toEqual([
      expect.objectContaining({
        reason: "consecutive",
        node: "test",
        blocked: expect.objectContaining({ heads: ["fixa", "fixb"] }),
      }),
    ]);
    h.must(skip("test"));
    expect(h.state.pauses).toEqual([]);
    expect(Object.keys(h.state.forks ?? {})).toEqual([]);
    expect(h.state.active).toEqual([expect.objectContaining({ node: "gate" })]);
    expect(h.state.nodes.fixa?.attempt ?? 0).toBe(0);
  });

  test("s8rk_skip_of_a_step_with_an_open_engine_session_needs_the_host_to_clear_it", () => {
    const h = drive(LINE);
    h.box.failing = true;
    h.must(done("build"));
    h.must(done("build", 2));
    // As if `test` ran as an engine step whose outcome is unknown: its session record is still open.
    h.state.engineSession = { node: "test", attempt: 2, visitId: 3, name: "ke-r_skip-3-2" };
    const refused = h.refused(skip("test"));
    expect(refused.code).toBe("INVALID_ARGUMENTS");
    expect(refused.message).toContain("may still run");
    expect(h.state.nodes.test?.status).not.toBe("skipped");
    // The host looked it up and found it over: the record goes, and the journal names the session.
    h.must({ ...skip("test"), engineSession: "cleared" } as RunEvent);
    expect(h.state.engineSession).toBeUndefined();
    expect(h.state.nodes.test?.status).toBe("skipped");
    expect(skipped(h.journal)[0]).toMatchObject({ node: "test", session: "ke-r_skip-3-2" });
  });
});
