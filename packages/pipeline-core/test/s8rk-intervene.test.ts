/**
 * TASK-S8RK, step 7: "Intervene". While a person intervenes in an agent step at work, the agent is handed the
 * intervention's instruction instead of the step's, the step is not handed in, and the host that drives the run gives
 * the intervention one turn and the step none; only a person starts or ends one (TC-31, TC-32).
 */
import { describe, expect, test } from "bun:test";
import {
  decide,
  type Effect,
  INTERVENTION_QUIET_MS,
  interventionQuietSince,
  interventionsOf,
  type JournalRecord,
  MAX_INTERVENTION_REASON,
  nextStep,
  type PipelineSpec,
  parsePipeline,
  type RunEvent,
  type RunState,
  summarizePipeline,
  summarizeRun,
} from "../src";
import { serverInstructions } from "../src/mcp";
import { decisionOf, HOST_TURNS_PER_ATTEMPT, planHostTurn, resumeVerdict } from "../src/serve";

const yaml = (lines: string[]) => `${lines.join("\n")}\n`;

const LINE = parsePipeline(
  yaml([
    "name: line",
    "nodes:",
    "  - { slug: plan, kind: agent, prompt: Write the plan only. Do not change any file of the project. }",
    "  - { slug: test, kind: command, command: make test }",
    "  - { slug: gate, kind: human, prompt: ok? }",
    "edges:",
    "  - { from: plan, to: test }",
    "  - { from: test, to: gate }",
    "  - { from: test, to: plan, when: failed }",
    "  - { from: gate, to: plan, when: rejected }",
  ]),
);

const FORK = parsePipeline(
  yaml([
    "name: fork",
    "nodes:",
    "  - { slug: start, kind: agent, prompt: start }",
    "  - { slug: a, kind: agent, prompt: a }",
    "  - { slug: b, kind: agent, prompt: b }",
    "  - { slug: merge, kind: agent, prompt: merge, join: all }",
    "edges:",
    "  - { from: start, to: a }",
    "  - { from: start, to: b }",
    "  - { from: a, to: merge }",
    "  - { from: b, to: merge }",
  ]),
);

const ASK = "Fix the typo in README.md now, although this step only plans.";

function harness(spec: PipelineSpec, runId = "r_s8rk_iv") {
  let state: RunState | undefined;
  let now = 1_000;
  const journal: JournalRecord[] = [];
  const answer = (effect: Effect): RunEvent | undefined =>
    effect.type === "run_command"
      ? {
          type: "work_finished",
          node: effect.node,
          attempt: effect.attempt,
          passed: true,
          reason: "",
        }
      : undefined;
  const send = (first: RunEvent) => {
    const queue = [first];
    let firstResult: ReturnType<typeof decide> | undefined;
    while (queue.length > 0) {
      const event = queue.shift() as RunEvent;
      const result = decide(spec, state, event, now);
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
  must({ type: "start", runId, task: "intervene", specHash: "h" });
  return {
    send,
    must,
    journal,
    at(ms: number) {
      now = ms;
    },
    get state() {
      return state as RunState;
    },
    next: () => nextStep(spec, state as RunState, now),
  };
}

const errorOf = (result: ReturnType<typeof decide>) => (result.ok ? undefined : result.error);

describe("s8rk_ TC-31: the intervention swaps the instruction", () => {
  test("s8rk_intervention_swaps_instruction_and_refuses_the_hand_in", () => {
    const h = harness(LINE);
    const before = h.next();
    if (!("node" in before)) throw new Error("the plan step is open");
    expect(before.node.prompt).toContain("Write the plan only");

    h.must({ type: "intervene", reason: `  ${ASK}  `, source: { via: "local" } });
    expect(h.state.active[0]).toMatchObject({
      node: "plan",
      phase: "agent",
      intervention: { reason: ASK, at: 1_000 },
      interventions: 1,
    });
    const started = h.journal.find((r) => r.event === "intervention_started");
    expect(started).toMatchObject({ node: "plan", attempt: 1, reason: ASK, decided_via: "local" });

    const during = h.next();
    if (!("node" in during)) throw new Error("the step stays open");
    expect(during.node.slug).toBe("plan");
    expect(during.node.attempt).toBe(1);
    expect(during.node.intervention).toEqual({ reason: ASK });
    expect(during.node.prompt).not.toContain("Write the plan only");
    expect(during.node.prompt).toContain(ASK);
    expect(during.node.prompt).toContain("Do not call pipeline_complete_step");
    expect(during.node.prompt).toContain("kodel run intervene r_s8rk_iv --end");

    const refused = h.send({ type: "agent_completed", node: "plan", attempt: 1 });
    expect(errorOf(refused)?.code).toBe("INTERVENTION_OPEN");
    expect(h.state.active[0]?.phase).toBe("agent");

    h.at(5_000);
    h.must({ type: "intervention_end" });
    expect(h.state.active[0]?.intervention).toBeUndefined();
    const ended = h.journal.find((r) => r.event === "intervention_ended");
    expect(ended).toMatchObject({ node: "plan", attempt: 1, duration_ms: 4_000 });

    const after = h.next();
    if (!("node" in after)) throw new Error("the step is back");
    expect(after.node.prompt).toContain("Write the plan only");
    expect(after.node.intervention).toBeUndefined();
    expect(after.node.interventions).toBe(1);

    h.must({ type: "agent_completed", node: "plan", attempt: 1 });
    expect(h.state.active[0]?.node).toBe("gate");
    expect(interventionsOf(h.journal)).toEqual([
      {
        node: "plan",
        attempt: 1,
        reason: ASK,
        started: 1_000,
        ended: 5_000,
        seq: started?.seq ?? -1,
      },
    ]);
  });

  test("s8rk_intervention_only_in_the_work_phase_of_an_agent_step", () => {
    const h = harness(LINE);
    h.must({ type: "agent_completed", node: "plan", attempt: 1 });
    // The command ran and passed: the run stands at the gate, where the agent edits on request already.
    expect(h.state.active[0]?.phase).toBe("human");
    const atGate = h.send({ type: "intervene", reason: ASK });
    expect(errorOf(atGate)?.code).toBe("NODE_NOT_RUNNING");
    expect(errorOf(atGate)?.message).toContain("gate");
    expect(h.journal.some((r) => r.event === "intervention_started")).toBe(false);
  });

  test("s8rk_intervention_reason_rules", () => {
    const h = harness(LINE);
    expect(errorOf(h.send({ type: "intervene", reason: "   " }))?.code).toBe("INVALID_ARGUMENTS");
    const long = "x".repeat(MAX_INTERVENTION_REASON + 1);
    expect(errorOf(h.send({ type: "intervene", reason: long }))?.code).toBe("INVALID_ARGUMENTS");
    const secret = h.send({
      type: "intervene",
      reason: `use the token ${["ghp_", "abcdefghijklmnopqrstuvwxyz0123456789"].join("")}`,
    });
    expect(errorOf(secret)?.code).toBe("SECRET_IN_RECORD");
    expect(h.state.active[0]?.intervention).toBeUndefined();
    // The same request again is a repeat; another one while it is open is refused.
    h.must({ type: "intervene", reason: ASK });
    const again = h.send({ type: "intervene", reason: ASK });
    expect(again.ok && again.noop).toBe(true);
    expect(errorOf(h.send({ type: "intervene", reason: "something else" }))?.code).toBe(
      "INVALID_ARGUMENTS",
    );
    // Ending twice: the second is a refusal, nothing open.
    h.must({ type: "intervention_end" });
    expect(errorOf(h.send({ type: "intervention_end" }))?.code).toBe("NODE_NOT_RUNNING");
  });

  test("s8rk_intervention_needs_the_node_when_several_steps_are_active", () => {
    const h = harness(FORK);
    h.must({ type: "agent_completed", node: "start", attempt: 1 });
    expect(h.state.active.map((v) => v.node).sort()).toEqual(["a", "b"]);
    const unnamed = h.send({ type: "intervene", reason: ASK });
    expect(errorOf(unnamed)?.code).toBe("AMBIGUOUS_STEP");
    h.must({ type: "intervene", node: "b", reason: ASK });
    // The other branch goes on as usual; only "b" is held.
    h.must({ type: "agent_completed", node: "a", attempt: 1 });
    expect(errorOf(h.send({ type: "agent_completed", node: "b", attempt: 1 }))?.code).toBe(
      "INTERVENTION_OPEN",
    );
    // One open: the end needs no node.
    h.must({ type: "intervention_end" });
    h.must({ type: "agent_completed", node: "b", attempt: 1 });
    expect(h.state.active[0]?.node).toBe("merge");
  });

  test("s8rk_the_server_tells_the_agent_to_name_the_button", () => {
    const text = serverInstructions();
    expect(text).toContain('Press "Intervene" (or `kodel run intervene <run>`), and I will do it.');
    expect(text).toContain("Never start an intervention yourself");
  });
});

describe("s8rk_ TC-32: the intervention holds the drive", () => {
  const live = { live: true, hostDriven: true };

  test("s8rk_intervention_holds_drive", () => {
    const h = harness(LINE);
    const given = new Map<string, number>();
    const plan = () =>
      planHostTurn({
        runId: "r_s8rk_iv",
        step: h.next(),
        agent: live,
        given: (key) => given.get(key) ?? 0,
      });
    const take = () => {
      const action = plan();
      if (action.kind === "turn") given.set(action.key, (given.get(action.key) ?? 0) + 1);
      return action;
    };
    const first = take();
    expect(first.kind).toBe("turn");

    h.must({ type: "intervene", reason: ASK });
    const turn = take();
    expect(turn.kind).toBe("turn");
    if (turn.kind !== "turn") return;
    expect(turn.text).toContain('the person intervenes in step "plan"');
    expect(turn.text).toContain("without handing the step in");
    // Given once, and then the host waits for the person: it never gives the step itself meanwhile.
    expect(take()).toEqual({ kind: "none", why: "intervening" });
    expect(take()).toEqual({ kind: "none", why: "intervening" });

    // A long intervention: hours later no `restarts` pause has come, the visit stands at work.
    h.at(1_000 + 5 * 60 * 60_000);
    h.must({ type: "tick" });
    expect(h.state.pauses).toEqual([]);
    expect(h.state.status).toBe("running");
    expect(h.state.active[0]).toMatchObject({ phase: "agent", intervention: { reason: ASK } });

    h.must({ type: "intervention_end" });
    const back = take();
    expect(back.kind).toBe("turn");
    if (back.kind !== "turn") return;
    expect(back.text).toContain("ended the intervention");
    expect(back.key).not.toBe(turn.key);
    // The end gives back one turn; after it the attempt's own budget goes on where it was, never renewed.
    let more = 0;
    while (take().kind === "turn") more += 1;
    expect(more).toBe(HOST_TURNS_PER_ATTEMPT - 1);
    h.must({ type: "intervene", reason: "and the other typo" });
    expect(take().kind).toBe("turn");
    h.must({ type: "intervention_end" });
    expect(take().kind).toBe("turn");
    expect(take()).toEqual({ kind: "none", why: "given" });
  });

  test("s8rk_an_open_intervention_quiet_for_an_hour", () => {
    const h = harness(LINE);
    h.must({ type: "intervene", reason: ASK });
    const [open] = interventionsOf(h.journal);
    if (open === undefined) throw new Error("one is open");
    expect(open.ended).toBeUndefined();
    expect(interventionQuietSince(h.journal, open)).toBe(1_000);
    const later: JournalRecord = {
      v: 3,
      seq: (h.journal.at(-1)?.seq ?? 0) + 1,
      ts: 1_000 + INTERVENTION_QUIET_MS,
      event: "tool_calls_recorded",
      node: "plan",
      attempt: 1,
    } as unknown as JournalRecord;
    expect(interventionQuietSince([...h.journal, later], open)).toBe(1_000 + INTERVENTION_QUIET_MS);
  });
});

describe("s8rk_ TC-33: the report counts the interventions", () => {
  test("s8rk_report_counts_human_actions_interventions", () => {
    const h = harness(LINE);
    h.at(11_000);
    h.must({ type: "intervene", reason: ASK });
    h.at(71_000);
    h.must({ type: "intervention_end" });
    h.at(81_000);
    h.must({ type: "agent_completed", node: "plan", attempt: 1 });
    const report = summarizeRun(h.state, h.journal);
    expect(report.interventions).toEqual([{ node: "plan", attempt: 1, reason: ASK, seconds: 60 }]);
    // The step worked 10 s before and 10 s after: the minute of the intervention is not its work.
    const plan = report.nodes.find((n) => n.node === "plan");
    expect(plan?.attempts[0]?.seconds).toBe(20);
    const stats = summarizePipeline([{ runId: "r_s8rk_iv", at: 1_000, report }], { scope: "all" });
    expect(stats.interventions).toEqual({ total: 1, runs: 1, byNode: { plan: 1 }, seconds: 60 });
  });

  test("s8rk_report_an_open_intervention", () => {
    const h = harness(LINE);
    h.must({ type: "intervene", reason: ASK });
    h.at(31_000);
    h.must({ type: "tick" });
    const report = summarizeRun(h.state, h.journal);
    expect(report.interventions?.[0]).toMatchObject({ node: "plan", open: true });
  });
});

describe("s8rk_ review: the intervention as the other drivers and the engine see it", () => {
  test("s8rk_intervention_prompt_says_how_each_driver_hears_of_the_end", () => {
    const h = harness(LINE);
    h.must({ type: "intervene", reason: ASK });
    const prompt = (options: Parameters<typeof nextStep>[4]) => {
      const step = nextStep(LINE, h.state, 2_000, undefined, options);
      if (!("node" in step)) throw new Error("the step stays open");
      return step.node.prompt;
    };
    // A person's own agent watches its run with `kodel wait`, as at a gate.
    expect(prompt({})).toContain("start `kodel wait r_s8rk_iv` in the background");
    // A worker in a terminal is given its own wait command.
    expect(prompt({ waitCommand: "kw {run} --timeout 60" })).toContain(
      "start `kw r_s8rk_iv --timeout 60`",
    );
    // A background agent with no wait offer (print, sdk) is woken by kodel.
    const quiet = prompt({ waitHint: false });
    expect(quiet).not.toContain("kodel wait");
    expect(quiet).toContain("kodel hands you the step again");
  });

  test("s8rk_print_worker_resumed_after_intervention_end", () => {
    const h = harness(LINE);
    h.at(2_000);
    h.must({ type: "intervene", reason: ASK });
    // The print worker did what was asked and ended its turn: its process exited during the intervention.
    const worker = {
      id: "kw-r_s8rk_iv",
      name: "kw-r_s8rk_iv",
      state: "exited" as const,
      label: "exited",
      started: 1_000,
      since: 3_000,
      sessionId: "s-1",
      resumed: [],
      resumes: 0,
    };
    const view = (waitsForPerson: boolean) => ({
      runId: "r_s8rk_iv",
      status: h.state.status,
      waitsForPerson,
      marks: decisionOf(h.journal),
    });
    expect(decisionOf(h.journal).lastWait).toMatchObject({ kind: "intervention", node: "plan" });
    expect(resumeVerdict(view(true), worker, { refuseMoved: true })).toEqual({
      kind: "no",
      why: "waiting_person",
    });
    h.at(4_000);
    h.must({ type: "intervention_end" });
    const verdict = resumeVerdict(view(false), worker, { refuseMoved: true });
    expect(verdict).toMatchObject({
      kind: "resume",
      decision: { kind: "intervention", node: "plan", outcome: "ended" },
    });
  });

  test("s8rk_intervention_closed_when_its_visit_is_restarted_by_a_change", () => {
    const h = harness(LINE);
    h.must({ type: "intervene", reason: ASK });
    const changed = parsePipeline(
      yaml([
        "name: line",
        "nodes:",
        "  - { slug: plan, kind: agent, prompt: Write the plan and the design. }",
        "  - { slug: test, kind: command, command: make test }",
        "  - { slug: gate, kind: human, prompt: ok? }",
        "edges:",
        "  - { from: plan, to: test }",
        "  - { from: test, to: gate }",
        "  - { from: test, to: plan, when: failed }",
        "  - { from: gate, to: plan, when: rejected }",
      ]),
    );
    const result = decide(
      changed,
      h.state,
      { type: "pipeline_accepted", from: h.state.specHash, to: "h2", source: "file", before: LINE },
      2_000,
    );
    if (!result.ok) throw result.error;
    expect(result.state.active[0]).toMatchObject({ node: "plan", attempt: 2 });
    expect(result.state.active[0]?.intervention).toBeUndefined();
    const ended = result.journal.find((r) => r.event === "intervention_ended");
    expect(ended).toMatchObject({ node: "plan", attempt: 1, why: "superseded" });
    const all = [...h.journal, ...result.journal];
    expect(interventionsOf(all)[0]?.ended).toBe(2_000);
    // Closed by the engine, not ended by the person: no worker is resumed after it.
    expect(decisionOf(all).decision?.kind).not.toBe("intervention");
    expect(summarizeRun(result.state, all).interventions?.[0]?.open).toBeUndefined();
  });

  test("s8rk_intervention_closed_when_the_run_is_canceled", () => {
    const h = harness(LINE);
    h.must({ type: "intervene", reason: ASK });
    h.at(3_000);
    h.must({ type: "cancel" });
    const ended = h.journal.find((r) => r.event === "intervention_ended");
    expect(ended).toMatchObject({ node: "plan", attempt: 1, why: "canceled", duration_ms: 2_000 });
    expect(h.journal.findIndex((r) => r === ended)).toBeLessThan(
      h.journal.findIndex((r) => r.event === "run_finished"),
    );
    expect(interventionsOf(h.journal)[0]?.ended).toBe(3_000);
  });

  test("s8rk_no_question_while_intervening", () => {
    const h = harness(LINE);
    h.must({ type: "intervene", reason: ASK });
    const asked = h.send({
      type: "question_asked",
      node: "plan",
      attempt: 1,
      message: "One thing to settle.",
      questions: [
        {
          id: "q1",
          question: "Which README?",
          options: [
            { id: "root", label: "The root one" },
            { id: "docs", label: "The one in docs" },
          ],
          recommendation: "root",
        },
      ],
    } as unknown as RunEvent);
    expect(errorOf(asked)?.code).toBe("INTERVENTION_OPEN");
    expect(h.state.active[0]?.phase).toBe("agent");
    expect(h.journal.some((r) => r.event === "question_opened")).toBe(false);
  });

  test("s8rk_intervention_end_by_node_in_a_fork", () => {
    const h = harness(FORK);
    h.must({ type: "agent_completed", node: "start", attempt: 1 });
    h.must({ type: "intervene", node: "a", reason: ASK });
    h.must({ type: "intervene", node: "b", reason: "and the other one" });
    expect(errorOf(h.send({ type: "intervention_end" }))?.code).toBe("AMBIGUOUS_STEP");
    expect(errorOf(h.send({ type: "intervention_end", node: "merge" }))?.code).toBe(
      "NODE_NOT_RUNNING",
    );
    h.must({ type: "intervention_end", node: "b" });
    expect(h.state.active.find((v) => v.node === "a")?.intervention).toEqual({
      reason: ASK,
      at: 1_000,
    });
    expect(h.state.active.find((v) => v.node === "b")?.intervention).toBeUndefined();
    // One left: the end needs no node again.
    h.must({ type: "intervention_end" });
    expect(h.state.active.every((v) => v.intervention === undefined)).toBe(true);
  });
});
