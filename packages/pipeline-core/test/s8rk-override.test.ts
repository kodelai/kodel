/**
 * TASK-S8RK, step 4: a person overrides a check. At a pause the visit of the step whose check failed opens again in
 * its checks phase, the check is passed over and the others run, and the run goes by the outcome of the phase (D-18);
 * at a gate the override is recorded and the route is left as it is. An override is of one definition of the check
 * (D-20), and only a person's (AC-6).
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  decide,
  type Effect,
  type JournalRecord,
  outdatedResults,
  overrideReason,
  overrideTargetOf,
  type Pause,
  type PipelineSpec,
  parsePipeline,
  type RunEvent,
  type RunState,
  summarizePipeline,
  summarizeRun,
} from "../src";
import { decisionOf } from "../src/serve";

const yaml = (lines: string[]) => `${lines.join("\n")}\n`;
const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const TREE_A = "a".repeat(40);
const TREE_B = "b".repeat(40);

/** An agent step with three command checks, a gate, and a last step. */
function line(node = "    max_consecutive_failures: 2", test = "test"): PipelineSpec {
  return parsePipeline(
    yaml([
      "name: line",
      "nodes:",
      "  - slug: impl",
      "    kind: agent",
      "    prompt: do it",
      node,
      "    checks:",
      "      - { kind: command, command: lint }",
      `      - { kind: command, command: ${test} }`,
      "      - { kind: command, command: build }",
      "  - { slug: gate, kind: human, prompt: ok? }",
      "  - { slug: ship, kind: agent, prompt: ship it }",
      "edges:",
      "  - { from: impl, to: gate }",
      "  - { from: gate, to: ship }",
      "  - { from: gate, to: impl, when: rejected }",
    ]),
  );
}

const START: RunEvent = { type: "start", runId: "r_ov", task: "override it", specHash: "h" };
const override = (
  check: string,
  extra: Partial<Extract<RunEvent, { type: "override_check" }>> = {},
): RunEvent => ({ type: "override_check", check, reason: "flaky, I take it", ...extra });

/**
 * Agents complete at once (but `ship`, which waits), a check fails while its command is in `failing`. Every check runs
 * on `tree`.
 */
function drive(first: PipelineSpec) {
  let spec = first;
  let state: RunState | undefined;
  const journal: JournalRecord[] = [];
  const effects: Effect[] = [];
  const box = { failing: new Set<string>(), held: new Set<string>(["ship"]), tree: TREE_A };
  const answer = (effect: Effect): RunEvent | undefined => {
    if (effect.type === "need_agent" && !box.held.has(effect.node))
      return { type: "agent_completed", node: effect.node, attempt: effect.attempt };
    if (effect.type === "run_check") {
      const command = String(effect.params.command);
      const failed = box.failing.has(command);
      return {
        type: "check_finished",
        node: effect.node,
        attempt: effect.attempt,
        index: effect.index,
        passed: !failed,
        reason: failed ? `${command} is red` : "",
        tree: box.tree,
      };
    }
    return undefined;
  };
  const send = (event: RunEvent) => {
    const queue = [event];
    let firstResult: ReturnType<typeof decide> | undefined;
    while (queue.length > 0) {
      const next = queue.shift() as RunEvent;
      const result = decide(spec, state, next, 1_000, { fingerprint });
      firstResult ??= result;
      if (!result.ok) {
        if (next === event) return result;
        throw result.error;
      }
      state = result.state;
      journal.push(...result.journal);
      for (const effect of result.effects) {
        effects.push(effect);
        const reply = answer(effect);
        if (reply) queue.push(reply);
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
  return {
    box,
    must,
    refused,
    journal,
    effects,
    change(to: PipelineSpec, hash: string) {
      const before = spec;
      const from = (state as RunState).specHash;
      spec = to;
      must({ type: "pipeline_accepted", from, to: hash, source: "file", before });
    },
    get spec() {
      return spec;
    },
    get state() {
      return state as RunState;
    },
  };
}

const events = (journal: JournalRecord[], name: string) => journal.filter((r) => r.event === name);
const checksRun = (effects: Effect[]) =>
  effects.flatMap((e) => (e.type === "run_check" ? [String(e.params.command)] : []));

describe("s8rk: an override at a pause", () => {
  test("s8rk_override_at_consecutive_pause", () => {
    const h = drive(line());
    h.box.failing.add("test");
    h.must(START);
    expect(h.state.pauses).toEqual([
      expect.objectContaining({ reason: "consecutive", node: "impl" }),
    ]);
    expect(h.state.nodes.impl).toMatchObject({ attempt: 2, consecutiveFailures: 2 });

    // The files are as the failed check's phase left them: the checks go on after it.
    h.effects.length = 0;
    h.must(override("impl/command#2", { tree: TREE_A, resumeAfter: true }));
    expect(checksRun(h.effects)).toEqual(["build"]);
    expect(h.state.pauses).toEqual([]);
    expect(h.state.nodes.impl).toMatchObject({ status: "passed", attempt: 2 });
    expect(h.state.active).toEqual([expect.objectContaining({ node: "gate", phase: "human" })]);
    const [record] = events(h.journal, "check_overridden");
    expect(record).toMatchObject({
      node: "impl",
      attempt: 2,
      index: 1,
      check_id: "impl/command#2",
      params_hash: fingerprint(JSON.stringify({ command: "test" })),
      reason: "flaky, I take it",
      tree: TREE_A,
      at: "pause",
      pause: "consecutive",
    });
    // A person's: no agent's mark.
    expect(record?.decided_by).toBeUndefined();
    expect(events(h.journal, "checks_rerun")).toEqual([
      expect.objectContaining({ node: "impl", attempt: 2, from: 2, overridden: "impl/command#2" }),
    ]);

    // The report counts it, the stats too, and a background agent is woken as after a resume (TC-33, TC-34).
    const report = summarizeRun(h.state, h.journal);
    expect(report.overrides).toEqual([
      expect.objectContaining({
        node: "impl",
        attempt: 2,
        check_id: "impl/command#2",
        reason: "flaky, I take it",
        at: "pause",
      }),
    ]);
    const stats = summarizePipeline([{ runId: "r_ov", at: 1, report }], { scope: "all" });
    expect(stats.nodes.find((n) => n.node === "impl")?.overridden).toBe(1);
    expect(decisionOf(h.journal).decision).toMatchObject({
      kind: "pause",
      node: "impl",
      outcome: "overridden",
      reason: "flaky, I take it",
    });
  });

  test("s8rk_override_from_the_first_check_when_the_files_changed", () => {
    const h = drive(line());
    h.box.failing.add("test");
    h.must(START);
    h.effects.length = 0;
    h.must(override("impl/command#2", { tree: TREE_B }));
    // From the first check; the overridden one is passed over, for a check of any kind.
    expect(checksRun(h.effects)).toEqual(["lint", "build"]);
    expect(events(h.journal, "check_passed_over")).toEqual([
      expect.objectContaining({ node: "impl", attempt: 2, index: 1, check_id: "impl/command#2" }),
    ]);
    expect(h.state.nodes.impl?.status).toBe("passed");
  });

  test("s8rk_override_routes_by_the_outcome_of_the_phase", () => {
    const h = drive(line());
    h.box.failing.add("test");
    h.box.failing.add("build");
    h.must(START);
    // One failure is taken back: the next failure of the same visit pauses again, on the check that failed now.
    h.must(override("impl/command#2", { resumeAfter: true }));
    expect(h.state.pauses).toEqual([
      expect.objectContaining({ reason: "consecutive", node: "impl" }),
    ]);
    expect(h.state.nodes.impl?.lastFailure?.check_id).toBe("impl/command#3");
    expect(h.state.nodes.impl?.consecutiveFailures).toBe(2);
    // The overridden check is not the one the pause names any more.
    expect(h.refused(override("impl/command#2")).message).toContain('"impl/command#3"');
  });

  test("s8rk_override_at_total_and_stop_pause", () => {
    // `total`: `verify` sends the run back to `build`, out of attempts; the pause names `build`, the override is of
    // the check of `verify`, whose route was held.
    const spec = parsePipeline(
      yaml([
        "name: total",
        "nodes:",
        "  - { slug: build, kind: agent, prompt: build it, max_attempts: 1, max_consecutive_failures: 1 }",
        "  - slug: verify",
        "    kind: agent",
        "    prompt: verify",
        "    checks: [{ kind: command, command: test }]",
        "  - { slug: gate, kind: human, prompt: ok? }",
        "edges:",
        "  - { from: build, to: verify }",
        "  - { from: verify, to: gate }",
        "  - { from: verify, to: build, when: failed }",
        "  - { from: gate, to: build, when: rejected }",
      ]),
    );
    const h = drive(spec);
    h.box.failing.add("test");
    h.must(START);
    expect(h.state.pauses).toEqual([expect.objectContaining({ reason: "total", node: "build" })]);
    const [pause] = h.state.pauses as [Pause];
    expect(overrideTargetOf(pause, h.state, spec)).toMatchObject({
      node: "verify",
      check_id: "verify/command#1",
    });
    h.must(override("verify/command#1", { resumeAfter: true }));
    expect(h.state.pauses).toEqual([]);
    expect(h.state.nodes.verify?.status).toBe("passed");
    expect(h.state.nodes.build?.attempt).toBe(1);
    expect(h.state.active).toEqual([expect.objectContaining({ node: "gate" })]);
  });

  test("s8rk_override_at_a_stop_pause_lifts_the_mark", () => {
    // The person set `run stop` to override before the limits ran out: the step stops after its failed check.
    const h = drive(line("    max_consecutive_failures: 5"));
    h.box.held.add("impl");
    h.box.failing.add("test");
    h.must(START);
    h.must({ type: "stop_after_step", reason: "hold" });
    h.box.held.delete("impl");
    h.must({ type: "agent_completed", node: "impl", attempt: 1 });
    expect(h.state.pauses).toEqual([
      expect.objectContaining({ reason: "stop", node: "impl", blocked: expect.anything() }),
    ]);
    h.must(override("impl/command#2", { resumeAfter: true }));
    // The mark goes with the override: the step goes on to the gate and does not stop again.
    expect(h.state.stopAfterStep).toBeUndefined();
    expect(h.state.pauses).toEqual([]);
    expect(h.state.active).toEqual([expect.objectContaining({ node: "gate", phase: "human" })]);
    expect(events(h.journal, "check_overridden")[0]).toMatchObject({ at: "pause", pause: "stop" });
  });

  test("s8rk_override_refused_where_no_check_failed", () => {
    // A stop after a step that passed: nothing to override.
    const h = drive(line());
    h.must(START);
    h.must({ type: "stop_after_step" });
    h.must({ type: "human_decided", node: "gate", attempt: 1, decision: "approved" });
    expect(h.state.pauses.map((p) => p.reason)).toEqual(["stop"]);
    expect(h.refused(override("impl/command#2")).code).toBe("INVALID_ARGUMENTS");
    // `restarts`: no check failed.
    const restarts: Pause = { reason: "restarts", node: "impl" };
    expect(overrideTargetOf(restarts, h.state, h.spec)).toBeUndefined();
    // No pause and no gate at all.
    const ended = drive(line());
    ended.must(START);
    ended.must({ type: "human_decided", node: "gate", attempt: 1, decision: "approved" });
    expect(ended.refused(override("impl/command#1")).message).toContain("no pause or gate");
  });

  test("s8rk_override_a_broken_check", () => {
    const spec = parsePipeline(
      yaml([
        "name: broken",
        "nodes:",
        "  - slug: impl",
        "    kind: agent",
        "    prompt: do it",
        "    checks:",
        "      - kind: agent",
        "        prompt: Review the change.",
        "        columns: { severity: { enum: [blocker, minor] }, description: text }",
        "        fail_when: { severity: [blocker] }",
        "      - { kind: command, command: build }",
        "  - { slug: gate, kind: human, prompt: ok? }",
        "edges:",
        "  - { from: impl, to: gate }",
        "  - { from: gate, to: impl, when: rejected }",
      ]),
    );
    let state: RunState | undefined;
    const journal: JournalRecord[] = [];
    const ran: string[] = [];
    const send = (first: RunEvent) => {
      const queue = [first];
      while (queue.length > 0) {
        const event = queue.shift() as RunEvent;
        const result = decide(spec, state, event, 1_000, { fingerprint });
        if (!result.ok) throw result.error;
        state = result.state;
        journal.push(...result.journal);
        for (const effect of result.effects) {
          if (effect.type === "need_agent")
            queue.push({ type: "agent_completed", node: effect.node, attempt: effect.attempt });
          if (effect.type === "run_check") {
            ran.push(effect.kind);
            queue.push({
              type: "check_finished",
              node: effect.node,
              attempt: effect.attempt,
              index: effect.index,
              ...(effect.kind === "agent"
                ? { passed: false, broken: true, reason: "no reviewer" }
                : { passed: true, reason: "" }),
            });
          }
        }
      }
    };
    send(START);
    expect(state?.pauses.map((p) => p.reason)).toEqual(["check_broken"]);
    send(override("impl/agent#1", { reason: "the reviewer is down; I read it myself" }));
    expect(ran).toEqual(["agent", "command"]);
    expect(state?.pauses).toEqual([]);
    expect(state?.nodes.impl?.status).toBe("passed");
    expect(events(journal, "check_overridden")[0]).toMatchObject({
      check_id: "impl/agent#1",
      at: "pause",
      pause: "check_broken",
    });
  });
});

describe("s8rk: an override at a gate", () => {
  test("s8rk_override_at_gate", () => {
    const h = drive(line());
    h.must(START);
    expect(h.state.active).toEqual([expect.objectContaining({ node: "gate", phase: "human" })]);
    const before = structuredClone(h.state);
    h.effects.length = 0;
    const result = h.must(override("impl/command#2", { tree: TREE_B }));
    // Recorded, and the route is the gate's: nothing else moves.
    expect(result.effects).toEqual([]);
    expect(h.state.active).toEqual(before.active);
    expect(h.state.nodes).toEqual(before.nodes);
    expect(events(h.journal, "check_overridden")).toEqual([
      expect.objectContaining({
        node: "impl",
        attempt: 1,
        check_id: "impl/command#2",
        at: "gate",
        gate: "gate",
        tree: TREE_B,
      }),
    ]);
    // The files changed since the checks: that result is no longer outdated, the others still are.
    const found = outdatedResults(h.journal, TREE_B);
    expect(found.outdated.map((r) => r.check_id)).toEqual(["impl/command#1", "impl/command#3"]);
    expect(found.overridden?.map((r) => r.check_id)).toEqual(["impl/command#2"]);
    // A check the pipeline does not have, or of a step that has not run, is refused.
    expect(h.refused(override("impl/command#9")).message).toContain("no check");
  });

  test("s8rk_override_is_of_what_the_person_saw", () => {
    const h = drive(line());
    h.must(START);
    const gate = h.state.active.find((v) => v.phase === "human");
    if (gate === undefined) throw new Error("no gate");
    const pin = { at: "gate" as const, attempt: 1, gate: "gate", gate_attempt: gate.attempt };
    // A pin of another attempt, of another visit of the gate, or of a pause: the run moved on; nothing is recorded.
    for (const stale of [
      { ...pin, attempt: 2 },
      { ...pin, gate_attempt: gate.attempt + 1 },
      { at: "pause" as const, attempt: 1, pause: "consecutive" },
    ]) {
      expect(h.refused(override("impl/command#2", { expect: stale })).code).toBe("OVERRIDE_STALE");
    }
    expect(events(h.journal, "check_overridden")).toEqual([]);
    h.must(override("impl/command#2", { expect: pin }));
    expect(events(h.journal, "check_overridden")).toHaveLength(1);

    // At a pause: a pin of an earlier attempt is refused.
    const p = drive(line("    max_consecutive_failures: 3"));
    p.box.failing.add("test");
    p.must(START);
    p.must({ type: "resume", node: "impl" });
    const shown = p.state.nodes.impl?.attempt ?? 0;
    expect(shown).toBeGreaterThan(3);
    const old = { at: "pause" as const, attempt: 3, pause: "consecutive" };
    expect(p.refused(override("impl/command#2", { expect: old })).message).toContain(
      "moved on since you looked",
    );
    expect(p.state.pauses.length).toBe(1);
    p.must(override("impl/command#2", { expect: { ...old, attempt: shown } }));
    expect(p.state.pauses).toEqual([]);
  });
});

describe("s8rk: an override in a branch of a fork", () => {
  const FORKED = parsePipeline(
    yaml([
      "name: forked",
      "nodes:",
      "  - { slug: plan, kind: agent, prompt: plan }",
      "  - slug: a",
      "    kind: agent",
      "    prompt: a",
      "    max_consecutive_failures: 1",
      "    checks: [{ kind: command, command: a-check }]",
      "  - { slug: b, kind: agent, prompt: b }",
      "  - { slug: merge, kind: agent, prompt: merge, join: all }",
      "edges:",
      "  - { from: plan, to: a }",
      "  - { from: plan, to: b }",
      "  - { from: a, to: merge }",
      "  - { from: b, to: merge }",
    ]),
  );

  test("s8rk_override_in_a_fork_branch", () => {
    const h = drive(FORKED);
    h.box.failing.add("a-check");
    h.box.held.add("merge");
    h.must(START);
    const fork = h.state.nodes.a?.fork;
    if (fork === undefined) throw new Error("a is not in a branch");
    expect(h.state.pauses).toEqual([
      expect.objectContaining({
        reason: "consecutive",
        node: "a",
        blocked: expect.objectContaining({ from: "a", fork }),
      }),
    ]);
    expect(overrideTargetOf(h.state.pauses[0] as Pause, h.state, h.spec)).toMatchObject({
      node: "a",
      check_id: "a/command#1",
    });
    expect(h.state.forks?.[fork.id]?.arrived.b).toBeDefined();
    expect(h.state.forks?.[fork.id]?.arrived.a).toBeUndefined();

    h.must(override("a/command#1", { resumeAfter: true }));
    // The branch's step passed over its check, the branch arrived, and the join was entered.
    expect(events(h.journal, "check_overridden")).toEqual([
      expect.objectContaining({ node: "a", check_id: "a/command#1", fork: fork.id }),
    ]);
    expect(h.state.pauses).toEqual([]);
    expect(h.state.nodes.a?.status).toBe("passed");
    expect(h.state.active).toEqual([expect.objectContaining({ node: "merge" })]);
  });

  test("s8rk_override_in_a_branch_drops_its_arrival", () => {
    // A branch that arrived by the failed attempt runs again: its arrival goes until it arrives anew, as with a
    // recheck (an arrival a held route left behind, written into the state here).
    const spec = parsePipeline(
      yaml([
        "name: forked",
        "nodes:",
        "  - { slug: plan, kind: agent, prompt: plan }",
        "  - slug: a",
        "    kind: agent",
        "    prompt: a",
        "    max_consecutive_failures: 1",
        "    checks: [{ kind: command, command: a-check }, { kind: command, command: a-more }]",
        "  - { slug: b, kind: agent, prompt: b }",
        "  - { slug: merge, kind: agent, prompt: merge, join: all }",
        "edges:",
        "  - { from: plan, to: a }",
        "  - { from: plan, to: b }",
        "  - { from: a, to: merge }",
        "  - { from: b, to: merge }",
      ]),
    );
    const h = drive(spec);
    h.box.failing.add("a-check");
    h.box.held.add("b");
    h.must(START);
    const fork = h.state.nodes.a?.fork;
    if (fork === undefined) throw new Error("a is not in a branch");
    const state = structuredClone(h.state);
    const forkState = state.forks?.[fork.id];
    if (forkState === undefined) throw new Error("no fork state");
    forkState.arrived[fork.branch] = { node: "a", label: "failed", seq: state.seq };
    // Only the event itself is decided: the check after the overridden one is asked for, not answered.
    const result = decide(spec, state, override("a/command#1"), 2_000, { fingerprint });
    if (!result.ok) throw result.error;
    expect(result.state.forks?.[fork.id]?.arrived[fork.branch]).toBeUndefined();
    expect(result.state.active).toEqual(
      expect.arrayContaining([expect.objectContaining({ node: "a", phase: "checks" })]),
    );
    expect(
      result.effects.flatMap((e) => (e.type === "run_check" ? [String(e.params.command)] : [])),
    ).toEqual(["a-more"]);
  });
});

describe("s8rk: accepted checks of the older shape", () => {
  test("s8rk_legacy_accepted_check_is_passed_over_at_a_hand_in", () => {
    // A state written before `acceptedChecks` held objects keeps bare check ids: they are read as accepted checks of
    // any definition, and the next hand-in passes that check over.
    const spec = line();
    const started = decide(spec, undefined, START, 1_000, { fingerprint });
    if (!started.ok) throw started.error;
    const state = structuredClone(started.state);
    const impl = state.nodes.impl;
    if (impl === undefined) throw new Error("impl has not started");
    (impl as unknown as { acceptedChecks: string[] }).acceptedChecks = ["impl/command#2"];
    let result = decide(spec, state, { type: "agent_completed", node: "impl", attempt: 1 }, 1_100, {
      fingerprint,
    });
    const ran: string[] = [];
    const journal: JournalRecord[] = [];
    for (let i = 0; i < 5 && result.ok; i++) {
      journal.push(...result.journal);
      const check = result.effects.find((e) => e.type === "run_check");
      if (check?.type !== "run_check") break;
      ran.push(String(check.params.command));
      result = decide(
        spec,
        result.state,
        {
          type: "check_finished",
          node: "impl",
          attempt: 1,
          index: check.index,
          passed: true,
          reason: "",
          tree: TREE_A,
        },
        1_200 + i,
        { fingerprint },
      );
    }
    if (!result.ok) throw result.error;
    journal.push(...result.journal);
    expect(ran).toEqual(["lint", "build"]);
    expect(result.state.nodes.impl?.status).toBe("passed");
    expect(
      journal.some(
        (r) =>
          r.check_id === "impl/command#2" &&
          (r.event === "check_passed_over" || r.event === "check_round"),
      ),
    ).toBe(true);
  });
});

describe("s8rk: only a person overrides", () => {
  test("s8rk_agent_cannot_override", () => {
    const h = drive(line());
    h.box.failing.add("test");
    h.must(START);
    const error = h.refused(
      override("impl/command#2", { byAgent: { instruction: "decisions.agent.gate" } }),
    );
    expect(error.message).toContain("only a person overrides a check");
    expect(h.state.pauses.length).toBe(1);
    expect(events(h.journal, "check_overridden")).toEqual([]);
  });

  test("s8rk_override_reason_rules", () => {
    expect(overrideReason("  flaky  ")).toBe("flaky");
    expect(() => overrideReason("   ")).toThrow("say why");
    expect(() => overrideReason("x".repeat(2_001))).toThrow("at most 2000");
    const secret = `use ghp_${"a".repeat(36)}`;
    expect(() => overrideReason(secret)).toThrow("nothing was written");
    const h = drive(line());
    h.box.failing.add("test");
    h.must(START);
    expect(h.refused(override("impl/command#2", { reason: secret })).code).toBe("SECRET_IN_RECORD");
  });
});

describe("s8rk: an override is of one definition of the check", () => {
  test("s8rk_override_void_after_check_changed", () => {
    // Overridden at a pause; the next check fails, and a change of the overridden check is accepted: the override is
    // void, and the check runs again.
    const h = drive(line("    max_consecutive_failures: 3"));
    h.box.failing.add("test");
    h.box.failing.add("build");
    h.must(START);
    h.must({ type: "resume", node: "impl" });
    expect(h.state.pauses.map((p) => p.reason)).toEqual(["consecutive"]);
    h.must(override("impl/command#2", { resumeAfter: true }));
    expect(h.state.nodes.impl?.acceptedChecks).toEqual([
      {
        check_id: "impl/command#2",
        params_hash: fingerprint(JSON.stringify({ command: "test" })),
        overridden: true,
      },
    ]);
    h.effects.length = 0;
    h.box.failing.delete("build");
    h.change(line("    max_consecutive_failures: 3", "test --all"), "h2");
    expect(events(h.journal, "override_void")).toEqual([
      expect.objectContaining({ node: "impl", check_id: "impl/command#2" }),
    ]);
    expect(checksRun(h.effects)).toEqual(["lint", "test --all", "build"]);
    expect(h.state.nodes.impl?.acceptedChecks).toBeUndefined();

    // At a gate: a result overridden, then its check changed, is outdated again.
    const g = drive(line());
    g.must(START);
    g.must(override("impl/command#2", { tree: TREE_A }));
    const now = (hash: string) => (node: string, checkId: string) =>
      node === "impl" && checkId === "impl/command#2" ? hash : undefined;
    const same = outdatedResults(
      g.journal,
      TREE_A,
      now(fingerprint(JSON.stringify({ command: "test" }))),
    );
    expect(same.overridden?.map((r) => r.check_id)).toEqual(["impl/command#2"]);
    const changed = outdatedResults(g.journal, TREE_A, now("another"));
    expect(changed.overridden).toBeUndefined();
    expect(changed.outdated.map((r) => r.check_id)).toEqual(["impl/command#2"]);
  });
});
