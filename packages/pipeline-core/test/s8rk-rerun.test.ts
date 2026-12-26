/**
 * TASK-S8RK, step 3, the pure part: a re-run at a gate. What may run again is a trait of the check and of the node
 * (D-15, D-16); the re-run runs in the gate's visit and journals `rerun_started` / `rerun_finished`, never
 * `check_finished` (D-17); the route of the run does not change; a decision waits for it; a restart issues the first
 * unfinished item again; a passing re-run makes its result fresh and a failing one is listed with the outdated.
 */
import { describe, expect, test } from "bun:test";
import {
  decide,
  defaultRegistry,
  type Effect,
  type JournalRecord,
  outdatedResults,
  type PipelineSpec,
  parsePipeline,
  type RunEvent,
  type RunState,
  rerunnableCheck,
  rerunnableNode,
  withAttachmentKinds,
} from "../src";

const T1 = "1".repeat(40);
const T2 = "2".repeat(40);
const T3 = "3".repeat(40);

/** Like `dev.yaml` where it matters here: an agent step with checks, command steps, a review, a gate. */
const SPEC = parsePipeline(
  [
    "name: p",
    "nodes:",
    "  - slug: impl",
    "    kind: agent",
    "    prompt: write",
    "    checks:",
    "      - { kind: diff, since: run, paths: ['src/**'] }",
    "      - { kind: command, command: 'node -e 0' }",
    "  - { slug: verify, kind: command, command: 'bun run typecheck' }",
    "  - slug: review",
    "    kind: agent",
    "    prompt: review",
    "    checks:",
    "      - { kind: result, columns: { note: text } }",
    "  - { slug: build, kind: command, command: 'bun run build' }",
    "  - { slug: final-approval, kind: human, prompt: ok? }",
    "  - { slug: done, kind: command, command: 'true' }",
    "edges:",
    "  - { from: impl, to: verify }",
    "  - { from: verify, to: review }",
    "  - { from: review, to: build }",
    "  - { from: build, to: final-approval }",
    "  - { from: final-approval, to: done, when: approved }",
    "  - { from: final-approval, to: impl, when: rejected }",
    "  - { from: verify, to: impl, when: failed }",
    "  - { from: build, to: impl, when: failed }",
    "  - { from: done, to: impl, when: failed }",
    "",
  ].join("\n"),
);

function machine(spec: PipelineSpec) {
  const registry = withAttachmentKinds(defaultRegistry());
  let state: RunState | undefined;
  const journal: JournalRecord[] = [];
  let effects: Effect[] = [];
  let now = 10;
  const send = (event: RunEvent) => {
    const decision = decide(spec, state, event, now, { registry, workOwner: "p1" });
    if (!decision.ok) throw decision.error;
    state = decision.state;
    journal.push(...decision.journal);
    effects = decision.effects;
    return decision;
  };
  const tryOn = (event: RunEvent) => decide(spec, state, event, now, { registry });
  send({ type: "start", runId: "r1", task: "t", specHash: "h" });
  return {
    send,
    tryOn,
    journal,
    effects: () => effects,
    state: () => state as RunState,
    events: (e: string) => journal.filter((r) => r.event === e),
    later: (ms: number) => {
      now += ms;
    },
  };
}

/** Runs the pipeline up to the gate, every result on `T1`. */
function atGate() {
  const m = machine(SPEC);
  m.send({ type: "agent_completed", node: "impl", attempt: 1 });
  m.send({ type: "check_finished", node: "impl", attempt: 1, index: 0, passed: true, reason: "" });
  m.send({
    type: "check_finished",
    node: "impl",
    attempt: 1,
    index: 1,
    passed: true,
    reason: "",
    tree: T1,
    treeAfter: T1,
  });
  m.send({
    type: "work_finished",
    node: "verify",
    attempt: 1,
    passed: true,
    reason: "",
    tree: T1,
    treeAfter: T1,
  });
  m.send({ type: "agent_completed", node: "review", attempt: 1 });
  m.send({
    type: "check_finished",
    node: "review",
    attempt: 1,
    index: 0,
    passed: true,
    reason: "",
  });
  m.send({
    type: "work_finished",
    node: "build",
    attempt: 1,
    passed: true,
    reason: "",
    tree: T1,
    treeAfter: T1,
  });
  expect(m.state().active.map((v) => [v.node, v.phase])).toEqual([["final-approval", "human"]]);
  return m;
}

const finished = (
  item: number,
  over: Partial<Extract<RunEvent, { type: "rerun_finished" }>> = {},
) =>
  ({
    type: "rerun_finished",
    gate: "final-approval",
    attempt: 1,
    item,
    passed: true,
    tree: T2,
    treeAfter: T2,
    ...over,
  }) as RunEvent;

const rerunEffects = (m: ReturnType<typeof machine>) =>
  m.effects().filter((e) => (e.type === "run_check" || e.type === "run_command") && e.rerun);

describe("s8rk what may run again", () => {
  test("s8rk_rerunnable_is_a_trait_of_the_check_and_of_the_node", () => {
    const registry = withAttachmentKinds(defaultRegistry());
    const checks = Object.fromEntries(
      registry.checkKinds().map((k) => [k, rerunnableCheck(registry, k)]),
    );
    expect(checks).toEqual({
      agent: false,
      attachment: true,
      ci_green: false,
      command: true,
      diff: true,
      pr_current: false,
      result: false,
    });
    expect(rerunnableNode(registry, "command")).toBe(true);
    expect(rerunnableNode(registry, "agent")).toBe(false);
    expect(rerunnableNode(registry, "human")).toBe(false);
    expect(rerunnableCheck(registry, "unknown-kind")).toBe(false);
  });
});

describe("s8rk a re-run at a gate", () => {
  test("s8rk_rerun_at_gate_keeps_route", () => {
    const m = atGate();
    const checksBefore = m.events("check_finished").length;
    m.send({
      type: "rerun_requested",
      node: "final-approval",
      items: [
        { node: "impl", check_id: "impl/command#1" },
        { node: "impl", index: 0 },
      ],
      source: { via: "local" },
    });
    expect(m.events("rerun_started")).toEqual([
      expect.objectContaining({
        gate: "final-approval",
        attempt: 1,
        items: [
          expect.objectContaining({ node: "impl", index: 1, check_id: "impl/command#1" }),
          expect.objectContaining({ node: "impl", index: 0, check_id: "impl/diff#1" }),
        ],
        decided_via: "local",
      }),
    ]);
    // One item at a time, as the step's own check, tagged with the gate's re-run; the tree is taken before and after.
    const [first] = rerunEffects(m);
    expect(first).toMatchObject({
      type: "run_check",
      node: "impl",
      attempt: 1,
      index: 1,
      kind: "command",
      tree: { after: true },
      rerun: { gate: "final-approval", attempt: 1, item: 0, round: 1 },
    });
    m.send(finished(0, { tree: T2, treeAfter: T2, duration_ms: 120 }));
    // A `diff` is judged against the step's own baseline, as in its visit.
    const [second] = rerunEffects(m);
    expect(second).toMatchObject({ type: "run_check", index: 0, kind: "diff", baseline: "run" });
    m.send(finished(1, { tree: T2, treeAfter: T2 }));
    expect(rerunEffects(m)).toEqual([]);
    const results = m.events("rerun_finished");
    expect(results).toEqual([
      expect.objectContaining({
        gate: "final-approval",
        node: "impl",
        index: 1,
        kind: "command",
        check_id: "impl/command#1",
        passed: true,
        tree: T2,
        tree_after: T2,
        duration_ms: 120,
      }),
      expect.objectContaining({ node: "impl", index: 0, kind: "diff", passed: true }),
    ]);
    // Not a check of the attempt (D-17), and the run did not move.
    expect(m.events("check_finished").length).toBe(checksBefore);
    expect(m.state().active.map((v) => [v.node, v.phase, v.rerun])).toEqual([
      ["final-approval", "human", undefined],
    ]);
    expect(m.events("node_entered").filter((r) => r.node === "impl").length).toBe(1);
    // The gate is decided as before.
    m.send({ type: "human_decided", node: "final-approval", attempt: 1, decision: "approved" });
    expect(m.state().active.map((v) => v.node)).toEqual(["done"]);
  });

  test("s8rk_rerun_command_node_at_gate", () => {
    const m = atGate();
    m.send({
      type: "rerun_requested",
      node: "final-approval",
      items: [{ node: "verify" }, { node: "build" }],
    });
    const [verify] = rerunEffects(m);
    expect(verify).toMatchObject({
      type: "run_command",
      node: "verify",
      attempt: 1,
      command: "bun run typecheck",
      tree: { after: true },
      rerun: { item: 0 },
    });
    m.send(finished(0, { exit: 0, duration_ms: 900 }));
    const [build] = rerunEffects(m);
    expect(build).toMatchObject({ type: "run_command", node: "build", command: "bun run build" });
    m.send(finished(1, { passed: false, reason: "exited with 1", exit: 1 }));
    expect(m.events("rerun_finished").map((r) => [r.node, r.passed, r.exit, r.check_id])).toEqual([
      ["verify", true, 0, undefined],
      ["build", false, 1, undefined],
    ]);
    expect(m.events("command_finished").length).toBe(2);
    expect(m.state().active.map((v) => [v.node, v.phase])).toEqual([["final-approval", "human"]]);
  });

  test("s8rk_gate_waits_for_rerun", () => {
    const m = atGate();
    m.send({
      type: "rerun_requested",
      node: "final-approval",
      items: [{ node: "verify" }, { node: "build" }],
    });
    // A decision while it runs is refused, an agent's too, and so is a second re-run.
    for (const event of [
      { type: "human_decided", node: "final-approval", attempt: 1, decision: "approved" },
      {
        type: "human_decided",
        node: "final-approval",
        attempt: 1,
        decision: "approved",
        byAgent: { instruction: "ok" },
      },
      { type: "rerun_requested", node: "final-approval", items: [{ node: "verify" }] },
    ] as RunEvent[]) {
      const refused = m.tryOn(event);
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.error.code).toBe("GATE_RERUN_RUNNING");
    }
    m.send(finished(0));
    // The process that ran the second item died: a tick issues it again, the first is not run twice.
    m.send({ type: "heartbeat", node: "final-approval", attempt: 1, owner: "dead" });
    m.send({ type: "tick", deadOwners: ["dead"] });
    expect(rerunEffects(m)).toEqual([
      expect.objectContaining({
        node: "build",
        restart: true,
        rerun: expect.objectContaining({ item: 1 }),
      }),
    ]);
    // A late result of the first item changes nothing.
    expect(m.tryOn(finished(0))).toMatchObject({ ok: true, noop: true });
    // A silent process too, once the heartbeat is stale.
    m.later(10 * 60 * 1000);
    m.send({ type: "tick" });
    expect(rerunEffects(m)).toEqual([expect.objectContaining({ node: "build", restart: true })]);
    m.send(finished(1));
    expect(m.events("rerun_finished").map((r) => r.node)).toEqual(["verify", "build"]);
    m.send({ type: "human_decided", node: "final-approval", attempt: 1, decision: "approved" });
    expect(m.events("gate_decided").length).toBe(1);
  });

  test("s8rk_interrupted_rerun_is_ended_when_the_person_acts", () => {
    const m = atGate();
    m.send({
      type: "rerun_requested",
      node: "final-approval",
      items: [{ node: "verify" }, { node: "build" }],
    });
    m.send({ type: "heartbeat", node: "final-approval", attempt: 1, owner: "dead" });
    // A live owner is left alone: nothing is ended.
    m.send({ type: "tick", nodes: ["final-approval"], endReruns: ["final-approval"] });
    expect(m.state().active[0]?.rerun).toBeDefined();
    // Its owner is gone: the re-run ends, every unfinished item failed, and the gate is free again.
    m.send({
      type: "tick",
      deadOwners: ["dead"],
      nodes: ["final-approval"],
      endReruns: ["final-approval"],
    });
    expect(m.state().active[0]?.rerun).toBeUndefined();
    expect(m.events("rerun_finished").map((r) => [r.node, r.passed, r.reason])).toEqual([
      ["verify", false, "the re-run was interrupted before it finished; run it again"],
      ["build", false, "the re-run was interrupted before it finished; run it again"],
    ]);
    expect(rerunEffects(m)).toEqual([]);
    // Both failed results are what the gate is now decided on; a new re-run is taken.
    expect(outdatedResults(m.journal, T1).outdated.map((r) => [r.node, r.failed])).toEqual([
      ["verify", true],
      ["build", true],
    ]);
    m.send({ type: "rerun_requested", node: "final-approval", items: [{ node: "verify" }] });
    expect(m.state().active[0]?.rerun?.round).toBe(2);
  });

  test("s8rk_late_result_of_another_round_is_dropped", () => {
    const m = atGate();
    m.send({ type: "rerun_requested", node: "final-approval", items: [{ node: "verify" }] });
    m.send({ type: "heartbeat", node: "final-approval", attempt: 1, owner: "dead" });
    m.send({
      type: "tick",
      deadOwners: ["dead"],
      nodes: ["final-approval"],
      endReruns: ["final-approval"],
    });
    m.send({ type: "rerun_requested", node: "final-approval", items: [{ node: "verify" }] });
    // A straggler of round 1 is not round 2's result, nor one of another visit.
    expect(m.tryOn(finished(0, { round: 1, visitId: m.state().active[0]?.visitId }))).toMatchObject(
      { ok: true, noop: true },
    );
    expect(m.tryOn(finished(0, { round: 2, visitId: 999 }))).toMatchObject({
      ok: true,
      noop: true,
    });
    m.send(finished(0, { round: 2, visitId: m.state().active[0]?.visitId }));
    expect(m.state().active[0]?.rerun).toBeUndefined();
    const last = m.events("rerun_finished").at(-1);
    expect([last?.passed, last?.step_attempt]).toEqual([true, 1]);
  });

  test("s8rk_result_check_not_rerunnable", () => {
    const m = atGate();
    const refused = m.tryOn({
      type: "rerun_requested",
      node: "final-approval",
      items: [{ node: "review", check_id: "review/result#1" }],
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe("INVALID_ARGUMENTS");
      expect(refused.error.message).toContain("override it or send the step back");
    }
    // The work of an agent step is not a command either; a step that has not run, the gate itself, and a gate that
    // does not wait are refused too.
    for (const [items, node] of [
      [[{ node: "review" }], "final-approval"],
      [[{ node: "done" }], "final-approval"],
      [[{ node: "final-approval" }], "final-approval"],
      [[{ node: "impl", check_id: "impl/nope#1" }], "final-approval"],
      [[{ node: "verify" }], "build"],
      [[], "final-approval"],
    ] as const) {
      const r = m.tryOn({ type: "rerun_requested", node, items: [...items] });
      expect(r.ok).toBe(false);
    }
    expect(m.events("rerun_started")).toEqual([]);
  });
});

describe("s8rk what a re-run makes fresh", () => {
  test("s8rk_passing_rerun_is_fresh_and_failing_one_is_listed", () => {
    const m = atGate();
    // An edit at the gate: everything bound to the tree is outdated against T2.
    expect(outdatedResults(m.journal, T2).outdated.map((r) => r.node)).toEqual([
      "impl",
      "verify",
      "build",
    ]);
    m.send({
      type: "rerun_requested",
      node: "final-approval",
      items: [{ node: "impl", index: 1 }, { node: "verify" }, { node: "build" }],
    });
    m.send(finished(0, { tree: T2, treeAfter: T2 }));
    m.send(finished(1, { tree: T2, treeAfter: T3 }));
    m.send(
      finished(2, { passed: false, reason: "exited with 2", exit: 2, tree: T3, treeAfter: T3 }),
    );
    const found = outdatedResults(m.journal, T3);
    // The check left T2, the verify T3 (it wrote files): only the latter stands on the files now.
    expect(found.fresh.map((r) => [r.node, r.rerun])).toEqual([["verify", true]]);
    expect(found.outdated.map((r) => [r.node, r.index, r.failed])).toEqual([
      ["impl", 1, undefined],
      ["build", undefined, true],
    ]);
    // A failed re-run is listed whatever the tree.
    const atT2 = outdatedResults(m.journal, T2);
    expect(atT2.outdated.map((r) => [r.node, r.failed])).toEqual([
      ["verify", undefined],
      ["build", true],
    ]);
  });

  test("s8rk_rerun_result_keeps_the_step_attempt_and_an_unknown_tree", () => {
    // A passing re-run of a result bound to the tree whose tree was not taken stays, as one that cannot be judged; the
    // result stands for the step's attempt the record names, not the gate's.
    const m = atGate();
    m.send({ type: "rerun_requested", node: "final-approval", items: [{ node: "verify" }] });
    m.send(finished(0, { tree: undefined, treeAfter: undefined }));
    // A gate's attempt that differs from the step's: the record's own `step_attempt` is what counts.
    const journal = m.journal.map((r) =>
      r.event === "rerun_finished" ? { ...r, attempt: 7 } : r,
    ) as JournalRecord[];
    const found = outdatedResults(journal, T2);
    expect(found.unknown.map((r) => [r.node, r.attempt, r.rerun])).toEqual([["verify", 1, true]]);
    expect(found.fresh).toEqual([]);
  });

  test("s8rk_other_branches_wrote_during_the_rerun", () => {
    const fork = parsePipeline(
      [
        "name: f",
        "nodes:",
        "  - { slug: plan, kind: agent, prompt: plan }",
        "  - { slug: a, kind: agent, prompt: a }",
        "  - { slug: a-test, kind: command, command: 'true' }",
        "  - { slug: gate-a, kind: human, prompt: ok? }",
        "  - { slug: b, kind: agent, prompt: work }",
        "  - { slug: merge, kind: agent, prompt: merge, join: all }",
        "edges:",
        "  - { from: plan, to: a }",
        "  - { from: plan, to: b }",
        "  - { from: a, to: a-test }",
        "  - { from: a-test, to: gate-a }",
        "  - { from: a-test, to: a, when: failed }",
        "  - { from: gate-a, to: merge, when: approved }",
        "  - { from: gate-a, to: a, when: rejected }",
        "  - { from: b, to: merge }",
        "",
      ].join("\n"),
    );
    const m = machine(fork);
    m.send({ type: "agent_completed", node: "plan", attempt: 1 });
    m.send({ type: "agent_completed", node: "a", attempt: 1 });
    m.send({
      type: "work_finished",
      node: "a-test",
      attempt: 1,
      passed: true,
      reason: "",
      tree: T1,
    });
    expect(
      m
        .state()
        .active.map((v) => [v.node, v.phase])
        .sort(),
    ).toEqual([
      ["b", "agent"],
      ["gate-a", "human"],
    ]);
    m.send({ type: "rerun_requested", node: "gate-a", items: [{ node: "a-test" }] });
    m.send({
      type: "rerun_finished",
      gate: "gate-a",
      attempt: 1,
      item: 0,
      passed: true,
      tree: T1,
      treeAfter: T2,
    });
    expect(m.events("rerun_finished")).toEqual([
      expect.objectContaining({ node: "a-test", tree: T1, tree_after: T2, others_wrote: true }),
    ]);
    expect(outdatedResults(m.journal, T2).fresh).toEqual([
      expect.objectContaining({ node: "a-test", othersWrote: true }),
    ]);
  });
});
