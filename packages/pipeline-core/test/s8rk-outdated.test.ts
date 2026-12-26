/**
 * TASK-S8RK, step 1, the pure part: the trees results carry, the end of a checks phase (`checks_settled`), the tree of
 * a gate decision, the binding of each check kind, and what is outdated against the tree as it is now.
 */
import { describe, expect, test } from "bun:test";
import {
  attachmentRef,
  boundToOf,
  decide,
  defaultRegistry,
  type Effect,
  type JournalRecord,
  outdatedResults,
  type PipelineSpec,
  parsePipeline,
  type RunEvent,
  type RunState,
  withAttachmentKinds,
} from "../src";

const T1 = "1".repeat(40);
const T2 = "2".repeat(40);
const T3 = "3".repeat(40);
const SHA1 = "a".repeat(64);
const SHA2 = "b".repeat(64);

const SPEC = parsePipeline(
  [
    "name: p",
    "nodes:",
    "  - slug: write",
    "    kind: agent",
    "    prompt: write",
    "    checks:",
    "      - { kind: command, command: 'node -e 0' }",
    "      - { kind: result, columns: { note: text } }",
    "      - { kind: command, command: 'node -e 0' }",
    "  - { slug: gate, kind: human, prompt: ok? }",
    "edges:",
    "  - { from: write, to: gate }",
    "  - { from: gate, to: write, when: rejected }",
    "",
  ].join("\n"),
);

/** Feeds events to the machine and keeps its journal and the effects of the last decision. */
function machine(spec: PipelineSpec, registry = withAttachmentKinds(defaultRegistry())) {
  let state: RunState | undefined;
  const journal: JournalRecord[] = [];
  let effects: Effect[] = [];
  const send = (event: RunEvent) => {
    const decision = decide(spec, state, event, 10, { registry });
    if (!decision.ok) throw decision.error;
    state = decision.state;
    journal.push(...decision.journal);
    effects = decision.effects;
    return decision;
  };
  send({ type: "start", runId: "r1", task: "t", specHash: "h" });
  return {
    send,
    journal,
    effects: () => effects,
    events: (e: string) => journal.filter((r) => r.event === e),
  };
}

const check = (index: number, over: Partial<Extract<RunEvent, { type: "check_finished" }>> = {}) =>
  ({
    type: "check_finished",
    node: "write",
    attempt: 1,
    index,
    passed: true,
    reason: "",
    ...over,
  }) as RunEvent;

describe("s8rk the binding of a check", () => {
  test("s8rk_every_builtin_check_kind_says_what_it_is_bound_to", () => {
    const registry = withAttachmentKinds(defaultRegistry());
    const bound = Object.fromEntries(registry.checkKinds().map((k) => [k, boundToOf(registry, k)]));
    expect(bound).toEqual({
      agent: "tree",
      attachment: "attachment",
      ci_green: "commit",
      command: "tree",
      diff: "tree",
      pr_current: "commit",
      result: "none",
    });
    // A kind the registry does not know is taken as bound to the tree: it may read any file.
    expect(boundToOf(registry, "unknown-kind")).toBe("tree");
  });
});

describe("s8rk the machine records trees", () => {
  test("s8rk_results_record_tree_and_the_phase_tree", () => {
    const m = machine(SPEC);
    m.send({ type: "agent_completed", node: "write", attempt: 1 });
    // A check bound to the tree is issued with `tree`; `after` when the next check takes no tree (the `result`
    // check could end the phase).
    expect(m.effects().find((e) => e.type === "run_check")).toMatchObject({
      index: 0,
      tree: { after: true },
    });
    m.send(check(0, { tree: T1, treeAfter: T1 }));
    // The `result` check is bound to nothing: no tree is asked for.
    const second = m.effects().find((e) => e.type === "run_check");
    expect(second && "tree" in second).toBe(false);
    m.send(check(1));
    expect(m.effects().find((e) => e.type === "run_check")).toMatchObject({
      index: 2,
      tree: { after: true },
    });
    m.send(check(2, { tree: T1, treeAfter: T2 }));
    const finished = m.events("check_finished");
    expect(finished.map((r) => [r.index, r.tree, r.tree_after])).toEqual([
      [0, T1, T1],
      [1, undefined, undefined],
      [2, T1, T2],
    ]);
    expect(m.events("checks_settled")).toMatchObject([
      { node: "write", attempt: 1, tree: T2, wrote_files: true },
    ]);
    // The phase ends before the node does.
    const order = m.journal.map((r) => r.event);
    expect(order.indexOf("checks_settled")).toBeLessThan(order.indexOf("node_finished"));
  });

  test("s8rk_the_tree_after_a_check_is_left_to_the_next_check", () => {
    const spec = parsePipeline(
      [
        "name: p",
        "nodes:",
        "  - slug: write",
        "    kind: agent",
        "    prompt: write",
        "    checks:",
        "      - { kind: command, command: 'node -e 0' }",
        "      - { kind: diff, paths: ['**'] }",
        "",
      ].join("\n"),
    );
    const m = machine(spec);
    m.send({ type: "agent_completed", node: "write", attempt: 1 });
    expect(m.effects().find((e) => e.type === "run_check")).toMatchObject({
      tree: { after: false },
    });
  });

  test("s8rk_a_check_that_writes_files_before_a_skipped_review_stays_fresh", () => {
    // A formatter, then a review in rounds that the author stops: the review is left out, so the formatter's own
    // tree after is the tree the phase ends on, and its result is not outdated by its own write.
    const spec = parsePipeline(
      [
        "name: p",
        "nodes:",
        "  - slug: write",
        "    kind: agent",
        "    prompt: write",
        "    max_attempts: 5",
        "    checks:",
        "      - { kind: command, command: 'node -e 0' }",
        "      - kind: agent",
        "        prompt: Review the change.",
        "        max_rounds: 4",
        "        columns: { severity: { enum: [blocker, minor] }, description: text }",
        "        fail_when: { severity: [blocker] }",
        "  - { slug: gate, kind: human, prompt: ok? }",
        "edges:",
        "  - { from: write, to: gate }",
        "  - { from: gate, to: write, when: rejected }",
        "",
      ].join("\n"),
    );
    const m = machine(spec);
    m.send({ type: "agent_completed", node: "write", attempt: 1 });
    // The review may be left out: the formatter takes the tree it leaves.
    expect(m.effects().find((e) => e.type === "run_check")).toMatchObject({
      index: 0,
      tree: { after: true },
    });
    m.send(check(0, { tree: T1, treeAfter: T1 }));
    m.send(check(1, { tree: T1, passed: false, reason: "1 blocking", findings: ["F-1"] }));
    m.send({
      type: "agent_completed",
      node: "write",
      attempt: 2,
      recheck: false,
      replies: [{ check: "write/agent#1", finding: "F-1", status: "fixed" }],
    } as RunEvent);
    m.send(check(0, { attempt: 2, tree: T2, treeAfter: T3 }));
    expect(m.journal.some((r) => r.event === "check_round" && r.stopped_by_author === true)).toBe(
      true,
    );
    expect(m.events("checks_settled").at(-1)).toMatchObject({
      attempt: 2,
      tree: T3,
      wrote_files: true,
    });
    const found = outdatedResults(m.journal, T3);
    expect(found.outdated).toEqual([]);
    expect(found.fresh.map((r) => r.attempt)).toContain(2);
  });

  test("s8rk_a_failed_check_settles_the_phase_with_what_it_left", () => {
    const m = machine(SPEC);
    m.send({ type: "agent_completed", node: "write", attempt: 1 });
    m.send(check(0, { tree: T1, treeAfter: T1, passed: false, reason: "red" }));
    expect(m.events("checks_settled")).toEqual([
      expect.objectContaining({ node: "write", attempt: 1, tree: T1 }),
    ]);
    expect(m.events("checks_settled")[0]?.wrote_files).toBeUndefined();
  });

  test("s8rk_a_tree_the_host_could_not_take_is_null", () => {
    const m = machine(SPEC);
    m.send({ type: "agent_completed", node: "write", attempt: 1 });
    m.send(check(0, { tree: null }));
    m.send(check(1));
    // Not a tree id: what came is not believed.
    m.send(check(2, { tree: "not-a-tree", treeAfter: null }));
    expect(m.events("check_finished").map((r) => r.tree)).toEqual([null, undefined, null]);
    expect(m.events("checks_settled")).toMatchObject([{ tree: null }]);
  });

  test("s8rk_no_tree_no_phase_record", () => {
    // A host that takes no trees (Kodel Server today, a fake executor) changes nothing in the journal.
    const m = machine(SPEC);
    m.send({ type: "agent_completed", node: "write", attempt: 1 });
    for (const i of [0, 1, 2]) m.send(check(i));
    expect(m.events("checks_settled")).toEqual([]);
    for (const r of m.events("check_finished")) expect("tree" in r).toBe(false);
  });

  test("s8rk_gate_decision_records_tree", () => {
    const m = machine(SPEC);
    m.send({ type: "agent_completed", node: "write", attempt: 1 });
    for (const i of [0, 1, 2]) m.send(check(i));
    m.send({ type: "human_decided", node: "gate", attempt: 1, decision: "approved", tree: T3 });
    expect(m.events("gate_decided")).toMatchObject([{ node: "gate", tree: T3 }]);
  });

  test("s8rk_attachment_check_records_version", () => {
    const spec = parsePipeline(
      [
        "name: p",
        "nodes:",
        "  - slug: write",
        "    kind: agent",
        "    prompt: write",
        "    checks:",
        "      - { kind: attachment, name: plan.md }",
        "",
      ].join("\n"),
      { registry: withAttachmentKinds(defaultRegistry()) },
    );
    const m = machine(spec);
    m.send({ type: "agent_completed", node: "write", attempt: 1 });
    expect(m.effects().find((e) => e.type === "run_check")).not.toHaveProperty("tree");
    m.send(check(0, { attachment: { name: "plan.md", version: 2, sha256: SHA1 } }));
    expect(m.events("check_finished")[0]?.attachment).toEqual({
      name: "plan.md",
      version: 2,
      sha256: SHA1,
    });
  });
});

// ------------------------------------------------------------------------------------------- outdated

let seq = 0;
const rec = (event: string, fields: Record<string, unknown> = {}): JournalRecord => ({
  v: 3,
  id: `id-${++seq}`,
  epoch: 1,
  seq,
  ts: seq,
  event,
  ...fields,
});

const written = (version: number, sha256: string) =>
  rec("attachment_written", {
    node: "plan",
    attempt: 1,
    name: "plan.md",
    version,
    ref: attachmentRef(sha256, "plan.md"),
    type: "text",
    bytes: 10,
    sha256,
    scanned: true,
  });

/** A plan step with an attachment check, a write step with two checks, and a command step. */
const JOURNAL = (): JournalRecord[] => [
  rec("node_entered", { node: "plan", attempt: 1 }),
  written(1, SHA1),
  rec("check_finished", {
    node: "plan",
    attempt: 1,
    index: 0,
    kind: "attachment",
    check_id: "plan-kept",
    passed: true,
    attachment: { name: "plan.md", version: 1, sha256: SHA1 },
  }),
  rec("node_entered", { node: "write", attempt: 1 }),
  rec("check_finished", {
    node: "write",
    attempt: 1,
    index: 0,
    kind: "command",
    passed: true,
    tree: T1,
  }),
  rec("check_finished", { node: "write", attempt: 1, index: 1, kind: "result", passed: true }),
  rec("checks_settled", { node: "write", attempt: 1, tree: T2, wrote_files: true }),
  rec("node_entered", { node: "verify", attempt: 1 }),
  rec("command_finished", { node: "verify", attempt: 1, passed: true, tree: T2 }),
  rec("check_finished", {
    node: "verify",
    attempt: 1,
    index: 0,
    kind: "command",
    passed: true,
    tree: T2,
    tree_after: T2,
  }),
  rec("checks_settled", { node: "verify", attempt: 1, tree: T2 }),
];

const names = (refs: { node: string; index?: number }[]) =>
  refs.map((r) => `${r.node}${r.index === undefined ? "" : `#${r.index}`}`);

describe("s8rk what is outdated", () => {
  test("s8rk_outdated_results_by_tree", () => {
    // Against the tree the phases ended with, nothing is outdated, though a check wrote files (D-13).
    const now = outdatedResults(JOURNAL(), T2);
    expect(names(now.fresh)).toEqual(["plan#0", "write#0", "verify", "verify#0"]);
    expect(now.outdated).toEqual([]);
    // The `result` check stands on nothing that can change: it is not listed.
    expect(names([...now.fresh, ...now.outdated, ...now.unknown])).not.toContain("write#1");

    // Any change outdates every result bound to the tree (D-7), and says what it stood on.
    const after = outdatedResults(JOURNAL(), T3);
    expect(names(after.outdated)).toEqual(["write#0", "verify", "verify#0"]);
    expect(after.outdated[0]).toMatchObject({ bound: "tree", ranOn: T2, kind: "command" });

    // A phase that left no tree cannot be judged; a phase that has not ended is not a result yet.
    const journal = [
      ...JOURNAL(),
      rec("node_entered", { node: "lint", attempt: 1 }),
      rec("check_finished", { node: "lint", attempt: 1, index: 0, passed: true, tree: null }),
      rec("checks_settled", { node: "lint", attempt: 1, tree: null }),
      rec("node_entered", { node: "open", attempt: 1 }),
      rec("check_finished", { node: "open", attempt: 1, index: 0, passed: true, tree: T3 }),
    ];
    const found = outdatedResults(journal, T2);
    expect(names(found.unknown)).toEqual(["lint#0"]);
    expect(names([...found.fresh, ...found.outdated])).not.toContain("open#0");
  });

  test("s8rk_a_step_entered_again_leaves_its_earlier_results", () => {
    const journal = [
      ...JOURNAL(),
      rec("node_entered", { node: "write", attempt: 2 }),
      rec("check_finished", { node: "write", attempt: 2, index: 0, passed: true, tree: T3 }),
      rec("checks_settled", { node: "write", attempt: 2, tree: T3 }),
    ];
    const found = outdatedResults(journal, T3);
    expect(found.fresh.filter((r) => r.node === "write")).toEqual([
      expect.objectContaining({ attempt: 2, index: 0 }),
    ]);
    expect(names(found.outdated)).toEqual(["verify", "verify#0"]);
  });

  test("s8rk_a_null_phase_is_superseded_by_the_next_phase_of_the_step", () => {
    // The first phase of `lint` could not take its tree; its checks run again and settle with one. The check that
    // ran again replaces its result, and one left out the second time does not keep the step unknown.
    const journal = [
      ...JOURNAL(),
      rec("node_entered", { node: "lint", attempt: 1 }),
      rec("check_finished", { node: "lint", attempt: 1, index: 0, passed: true, tree: null }),
      rec("check_finished", { node: "lint", attempt: 1, index: 1, passed: true, tree: null }),
      rec("checks_settled", { node: "lint", attempt: 1, tree: null }),
      rec("checks_rerun", { node: "lint", attempt: 1 }),
      rec("check_finished", { node: "lint", attempt: 1, index: 0, passed: true, tree: T2 }),
      rec("checks_settled", { node: "lint", attempt: 1, tree: T2 }),
    ];
    const found = outdatedResults(journal, T2);
    expect(found.unknown).toEqual([]);
    expect(found.fresh.filter((r) => r.node === "lint")).toEqual([
      expect.objectContaining({ index: 0, ranOn: T2 }),
    ]);
    // A result of an earlier phase that had a tree is still judged against it.
    const kept = [
      ...JOURNAL(),
      rec("node_entered", { node: "lint", attempt: 1 }),
      rec("check_finished", { node: "lint", attempt: 1, index: 1, passed: true, tree: T1 }),
      rec("checks_settled", { node: "lint", attempt: 1, tree: T1 }),
      rec("checks_rerun", { node: "lint", attempt: 1 }),
      rec("check_finished", { node: "lint", attempt: 1, index: 0, passed: true, tree: T2 }),
      rec("checks_settled", { node: "lint", attempt: 1, tree: T2 }),
    ];
    expect(names(outdatedResults(kept, T2).outdated)).toEqual(["lint#1"]);
  });

  test("s8rk_attachment_and_tree_outdated_separately", () => {
    // A change of the code does not outdate the check of the attachment.
    const code = outdatedResults(JOURNAL(), T3);
    expect(names(code.fresh)).toEqual(["plan#0"]);
    // A new version of the attachment outdates its check, and not the checks of the code.
    const plan = outdatedResults([...JOURNAL(), written(2, SHA2)], T2);
    expect(names(plan.outdated)).toEqual(["plan#0"]);
    expect(plan.outdated[0]).toMatchObject({
      bound: "attachment",
      ranOn: "plan.md@1",
      check_id: "plan-kept",
    });
    expect(names(plan.fresh)).toEqual(["write#0", "verify", "verify#0"]);
  });
});
