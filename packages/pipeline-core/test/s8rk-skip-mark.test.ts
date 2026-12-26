/**
 * TASK-S8RK, step 6: a person marks a step to be skipped in advance. When the run comes to it, the step does not
 * start, closes as `skipped` and the run goes on by its edge; the mark is used up, so a later entry runs the step. A
 * mark is lifted by the person or goes with its node when an accepted change removes it.
 */
import { describe, expect, test } from "bun:test";
import {
  decide,
  type Effect,
  type JournalRecord,
  type PipelineSpec,
  parsePipeline,
  type RunEvent,
  type RunState,
} from "../src";

const yaml = (lines: string[]) => `${lines.join("\n")}\n`;

/** An agent step, a command, a gate that may send the run back, and a last agent step. */
const LINE = parsePipeline(
  yaml([
    "name: line",
    "nodes:",
    "  - { slug: build, kind: agent, prompt: build it }",
    "  - { slug: test, kind: command, command: make test }",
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

/** LINE with a step of notes after the gate. */
const NOTES = parsePipeline(
  yaml([
    "name: line",
    "nodes:",
    "  - { slug: build, kind: agent, prompt: build it }",
    "  - { slug: test, kind: command, command: make test }",
    "  - { slug: gate, kind: human, prompt: ok? }",
    "  - { slug: notes, kind: agent, prompt: write notes }",
    "  - { slug: ship, kind: agent, prompt: ship it }",
    "edges:",
    "  - { from: build, to: test }",
    "  - { from: test, to: gate }",
    "  - { from: test, to: build, when: failed }",
    "  - { from: gate, to: notes }",
    "  - { from: gate, to: build, when: rejected }",
    "  - { from: notes, to: ship }",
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

const START: RunEvent = { type: "start", runId: "r_mark", task: "mark it", specHash: "h" };
const done = (node: string, attempt = 1): RunEvent => ({ type: "agent_completed", node, attempt });
const mark = (node: string, reason = "one-line fix"): RunEvent => ({
  type: "skip_mark",
  node,
  reason,
});
const clear = (node: string): RunEvent => ({ type: "skip_clear", node });
const gate = (decision: "approved" | "rejected"): RunEvent => ({
  type: "human_decided",
  node: "gate",
  attempt: 1,
  decision,
  ...(decision === "rejected" ? { reason: "again" } : {}),
});

/** Commands pass; agents and gates never answer by themselves. Every effect is kept. */
function drive(spec: PipelineSpec) {
  let state: RunState | undefined;
  const journal: JournalRecord[] = [];
  const effects: Effect[] = [];
  const send = (first: RunEvent) => {
    const queue = [first];
    let firstResult: ReturnType<typeof decide> | undefined;
    while (queue.length > 0) {
      const event = queue.shift() as RunEvent;
      const result = decide(spec, state, event, 1_000);
      firstResult ??= result;
      if (!result.ok) {
        if (event === first) return result;
        throw result.error;
      }
      state = result.state;
      journal.push(...result.journal);
      for (const effect of result.effects) {
        effects.push(effect);
        if (effect.type === "run_command") {
          queue.push({
            type: "work_finished",
            node: effect.node,
            attempt: effect.attempt,
            passed: true,
            reason: "",
          });
        }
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
    must,
    refused,
    journal,
    effects,
    get state() {
      return state as RunState;
    },
    set state(next: RunState) {
      state = next;
    },
  };
}

const events = (journal: JournalRecord[], name: string) => journal.filter((r) => r.event === name);
const entered = (journal: JournalRecord[], node: string) =>
  journal.filter((r) => r.event === "node_entered" && r.node === node).length;
const commands = (effects: Effect[], node: string) =>
  effects.filter((e) => e.type === "run_command" && e.node === node).length;

describe("s8rk: a skip in advance", () => {
  test("s8rk_skip_marked_in_advance", () => {
    const h = drive(LINE);
    h.must(mark("test", "  one-line fix  "));
    expect(h.state.skipMarks).toEqual([{ node: "test", reason: "one-line fix", at: 1_000 }]);
    expect(events(h.journal, "skip_marked")).toEqual([
      expect.objectContaining({
        node: "test",
        reason: "one-line fix",
        label: "passed",
        next: "gate",
      }),
    ]);
    // A mark again changes nothing.
    expect(h.must(mark("test", "other")).noop).toBe(true);

    // The run comes to the step: it does not start, closes as skipped and goes on by its edge.
    h.must(done("build"));
    expect(entered(h.journal, "test")).toBe(0);
    expect(commands(h.effects, "test")).toBe(0);
    expect(h.state.nodes.test).toMatchObject({ status: "skipped", outcome: "passed", attempt: 0 });
    expect(events(h.journal, "node_skipped")).toEqual([
      expect.objectContaining({
        node: "test",
        reason: "one-line fix",
        when: "marked",
        from: "build",
        label: "passed",
      }),
    ]);
    expect(events(h.journal, "node_skipped")[0]).not.toHaveProperty("attempt");
    expect(h.state.skipMarks).toBeUndefined();
    expect(h.state.active.map((v) => v.node)).toEqual(["gate"]);

    // The mark was once: back along the rework edge, the step runs as usual.
    h.must(gate("rejected"));
    h.must(done("build", 2));
    expect(entered(h.journal, "test")).toBe(1);
    expect(commands(h.effects, "test")).toBe(1);
    expect(h.state.nodes.test).toMatchObject({ status: "passed", attempt: 1 });
    expect(events(h.journal, "node_skipped")).toHaveLength(1);
    expect(h.state.active.map((v) => v.node)).toEqual(["gate"]);
  });

  test("s8rk_skip_marked_then_stop_after_it", () => {
    // Marked to skip and to stop after the step: the skip goes first, then the run stops after the skipped step.
    const h = drive(LINE);
    h.must(mark("test"));
    h.must({ type: "stop_after_step", reason: "hold" });
    h.must(done("build"));
    expect(h.state.nodes.test?.status).toBe("skipped");
    expect(entered(h.journal, "test")).toBe(0);
    expect(h.state.pauses).toEqual([
      expect.objectContaining({
        reason: "stop",
        node: "test",
        blocked: expect.objectContaining({ from: "test", to: "gate" }),
      }),
    ]);
    expect(entered(h.journal, "gate")).toBe(0);
  });

  test("s8rk_skip_mark_refused_where_not_allowed", () => {
    const h = drive(LINE);
    // A gate refuses by its kind; a step being worked refuses: a mark skips a step before it starts.
    expect(h.refused(mark("gate")).message).toContain("cannot be skipped");
    expect(h.refused(mark("build")).message).toContain("being worked now");
    expect(h.refused(mark("nope")).message).toContain('no step "nope"');
    expect(h.refused(mark("test", " ")).message).toContain("say why");
    expect(h.refused(mark("test", `token ghp_${"a".repeat(36)}`)).code).toBe("SECRET_IN_RECORD");
    expect(h.state.skipMarks).toBeUndefined();
    expect(events(h.journal, "skip_marked")).toHaveLength(0);

    const f = drive(FORK);
    f.must(done("plan"));
    // The branches run now; the join cannot be marked, and the step that opens the fork cannot either.
    expect(f.refused(mark("meet")).message).toContain("branches of a fork meet");
    const opened = drive(FORK);
    opened.state = { ...opened.state, active: [] };
    expect(opened.refused(mark("plan")).message).toContain("opens a fork");
  });

  test("s8rk_skip_marked_in_branch_settles_it", () => {
    // A head of a fork marked to be skipped: its branch arrives at the join without it.
    const f = drive(FORK);
    f.must(mark("b"));
    f.must(done("plan"));
    expect(f.state.nodes.b?.status).toBe("skipped");
    expect(entered(f.journal, "b")).toBe(0);
    expect(f.state.active.map((v) => v.node)).toEqual(["a"]);
    f.must(done("a"));
    expect(f.state.active.map((v) => v.node)).toEqual(["meet"]);
  });
});

describe("s8rk: a mark lifted", () => {
  test("s8rk_skip_mark_cleared", () => {
    const h = drive(LINE);
    h.must(mark("test"));
    h.must(clear("test"));
    expect(h.state.skipMarks).toBeUndefined();
    expect(events(h.journal, "skip_cleared")).toEqual([
      expect.objectContaining({ node: "test", why: "person" }),
    ]);
    // A step not marked: nothing to lift.
    expect(h.must(clear("test")).noop).toBe(true);
    h.must(done("build"));
    expect(entered(h.journal, "test")).toBe(1);
    expect(events(h.journal, "node_skipped")).toHaveLength(0);
  });

  test("s8rk_skip_mark_used_by_skip_at_pause", () => {
    // Skipped at a pause before the run came to it: that skip uses the mark up, so a later entry runs the step.
    const h = drive(LINE);
    h.must({ type: "stop_after_step", reason: "hold" });
    h.must(done("build"));
    h.must(mark("test"));
    h.must({ type: "skip", node: "test", reason: "skip it now" });
    expect(h.state.skipMarks).toBeUndefined();
    expect(events(h.journal, "skip_cleared")).toEqual([
      expect.objectContaining({ node: "test", why: "skipped_at_pause" }),
    ]);
    expect(events(h.journal, "node_skipped")).toEqual([
      expect.objectContaining({ node: "test", when: "pause" }),
    ]);
    // The stop holds after the skipped step too; resumed, the run goes on to the gate, which sends it back.
    h.must({ type: "resume" });
    expect(h.state.active.map((v) => v.node)).toEqual(["gate"]);
    h.must(gate("rejected"));
    h.must(done("build", 2));
    expect(entered(h.journal, "test")).toBe(1);
    expect(events(h.journal, "node_skipped")).toHaveLength(1);
  });

  test("s8rk_skip_mark_goes_when_step_cannot_be_skipped", () => {
    // An accepted change makes the marked step a gate: the mark goes when the run comes to it, and the step runs.
    const h = drive(LINE);
    h.must(mark("test"));
    const GATED = parsePipeline(
      yaml([
        "name: line",
        "nodes:",
        "  - { slug: build, kind: agent, prompt: build it }",
        "  - { slug: test, kind: human, prompt: tested? }",
        "  - { slug: gate, kind: human, prompt: ok? }",
        "  - { slug: ship, kind: agent, prompt: ship it }",
        "edges:",
        "  - { from: build, to: test }",
        "  - { from: test, to: gate }",
        "  - { from: test, to: build, when: rejected }",
        "  - { from: gate, to: ship }",
        "  - { from: gate, to: build, when: rejected }",
      ]),
    );
    const accepted = decide(
      GATED,
      h.state,
      { type: "pipeline_accepted", from: "h", to: "h2", source: "file", before: LINE },
      2_000,
    );
    if (!accepted.ok) throw accepted.error;
    expect(accepted.state.skipMarks?.map((m) => m.node)).toEqual(["test"]);
    const entry = decide(GATED, accepted.state, done("build"), 3_000);
    if (!entry.ok) throw entry.error;
    expect(entry.state.skipMarks).toBeUndefined();
    expect(entry.journal.filter((r) => r.event === "skip_cleared")).toEqual([
      expect.objectContaining({ node: "test", why: "not_skippable" }),
    ]);
    expect(entry.journal.filter((r) => r.event === "node_skipped")).toHaveLength(0);
    expect(entry.state.active.map((v) => v.node)).toEqual(["test"]);
  });

  test("s8rk_skip_mark_goes_with_removed_node", () => {
    const h = drive(NOTES);
    h.must(mark("notes"));
    h.must(mark("test"));
    // The last step has no edge to go on by: it cannot be marked.
    expect(h.refused(mark("ship")).message).toContain("no edge");
    const result = decide(
      LINE,
      h.state,
      { type: "pipeline_accepted", from: "h", to: "h2", source: "file", before: NOTES },
      2_000,
    );
    if (!result.ok) throw result.error;
    expect(result.state.skipMarks?.map((m) => m.node)).toEqual(["test"]);
    expect(result.journal.filter((r) => r.event === "skip_cleared")).toEqual([
      expect.objectContaining({ node: "notes", why: "node_removed" }),
    ]);
  });
});
