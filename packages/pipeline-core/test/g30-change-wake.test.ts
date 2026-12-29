/**
 * G-30: after a person decides about a change of a run's pipeline, its agent goes on by itself. The agent stopped to
 * wait for that decision, often with the attempt's own turns used up, so the host gives the step back once more.
 */
import { describe, expect, test } from "bun:test";
import {
  decide,
  type JournalRecord,
  nextStep,
  type PipelineSpec,
  parsePipeline,
  type RunEvent,
  type RunState,
} from "../src";
import {
  AGENT_STOPPED_MS,
  agentStoppedAt,
  changeDecidedAt,
  HOST_TURNS_PER_ATTEMPT,
  planHostTurn,
  turnKey,
} from "../src/serve";

const TEXT = `name: p
nodes:
  - slug: pr
    kind: agent
    prompt: open it
  - slug: gate
    kind: human
    prompt: ok?
edges:
  - { from: pr, to: gate }
  - { from: gate, to: pr, when: rejected }
`;
const V1 = parsePipeline(TEXT);
const PUSH = parsePipeline(TEXT.replace("    kind: agent\n", "    kind: agent\n    push: true\n"));

function step(spec: PipelineSpec, state: RunState | undefined, event: RunEvent) {
  const result = decide(spec, state, event, 5_000, { fingerprint: (t) => `h${t.length}` });
  if (!result.ok) throw result.error;
  return result;
}
const start = () => step(V1, undefined, { type: "start", runId: "r_1", task: "t", specHash: "h1" });
const agent = { live: true, hostDriven: true };

describe("G-30: the agent goes on after a decision about the pipeline", () => {
  test("g30_an_accepted_change_gives_the_step_back_with_the_turns_used_up", () => {
    const state = start().state;
    const given = new Map([[turnKey("r_1", "pr", 1), HOST_TURNS_PER_ATTEMPT]]);
    const plan = (s: RunState, spec: PipelineSpec) =>
      planHostTurn({
        runId: "r_1",
        step: nextStep(spec, s, 6_000),
        agent,
        given: (key) => given.get(key) ?? 0,
      });
    expect(plan(state, V1)).toEqual({ kind: "none", why: "given" });

    // `push` alone starts nothing again: the same attempt stands, which is why nobody woke its agent.
    const after = step(PUSH, state, {
      type: "pipeline_accepted",
      from: "h1",
      to: "h2",
      source: "proposal",
      before: V1,
    }).state;
    expect(after.active[0]?.attempt).toBe(1);
    const turn = plan(after, PUSH);
    expect(turn).toMatchObject({ kind: "turn", node: "pr", attempt: 1 });
    if (turn.kind !== "turn") throw new Error("a turn");
    expect(turn.text).toContain("the change of the pipeline is decided");

    // Once for each decision: the agent never gets turns without end.
    given.set(turn.key, 1);
    expect(plan(after, PUSH)).toEqual({ kind: "none", why: "given" });

    // Nor again after an answered question: that turn has its own words.
    const asked = nextStep(PUSH, after, 6_000);
    if (!("node" in asked)) throw new Error("a node");
    const answered = planHostTurn({
      runId: "r_1",
      step: { node: { ...asked.node, answered_question: "q1" } },
      agent,
      given: (key) => given.get(key) ?? 0,
    });
    expect(answered).toMatchObject({ kind: "turn", key: turnKey("r_1", "pr", 1, "q1") });
  });

  test("g30_two_agents_cannot_renew_each_others_turns", () => {
    const accept = (state: RunState, to: string, more: object) =>
      step(PUSH, state, {
        type: "pipeline_accepted",
        from: state.specHash,
        to,
        source: "proposal",
        before: V1,
        ...more,
      }).state;
    const byAgent = { byAgent: { instruction: "accept it", viaManager: true } };
    const turns = (state: RunState) => state.active[0]?.changes_decided;
    const once = accept(start().state, "h2", byAgent);
    expect(turns(once)).toBe(1);
    const twice = accept(once, "h3", byAgent);
    expect(turns(twice)).toBe(1);
    expect(turns(accept(twice, "h4", {}))).toBe(2);
  });

  test("g30_a_dropped_proposal_wakes_the_agent_and_one_it_took_back_does_not", () => {
    const state = start().state;
    const dropped = { type: "change_proposed", hash: "", summary: "", withdrawn: true } as const;
    expect(step(V1, state, dropped).state.active[0]?.changes_decided).toBeUndefined();
    expect(step(V1, state, { ...dropped, byPerson: true }).state.active[0]?.changes_decided).toBe(
      1,
    );
  });

  test("g30_the_run_does_not_read_as_stopped_while_the_agent_is_being_woken", () => {
    const at = 1_000_000;
    const journal = [
      { event: "node_entered", ts: at - 600_000 },
      { event: "pipeline_accepted", ts: at },
    ] as unknown as JournalRecord[];
    expect(changeDecidedAt(journal)).toBe(at);
    const input = { live: true, idleSince: at - 60_000, enteredAt: at - 600_000 };
    const decidedAt = changeDecidedAt(journal);
    expect(agentStoppedAt({ ...input, decidedAt, now: at + 1_000 })).toBeUndefined();
    // Nobody woke it after all: the run waits for the person, and says so.
    expect(agentStoppedAt({ ...input, decidedAt, now: at + AGENT_STOPPED_MS })).toBe(at);
  });
});
