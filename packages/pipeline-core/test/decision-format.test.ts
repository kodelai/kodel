/**
 * The formats a host other than the node can live with (the Kodel Server spike): a gate decision names the attempt it
 * was made at, says who made it, how to decide comes from the host, the tools follow what the host offers, and the
 * state and the journal can be read by a host that keeps them as values.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  CAPABILITY_TOOLS,
  DECIDED_VIA,
  type DecisionAsk,
  decide,
  deciderWords,
  decodeRunState,
  type Effect,
  encodeRunState,
  JOURNAL_EVENTS,
  type JournalRecord,
  nextStep,
  type PipelineSpec,
  parsePipeline,
  type RunEvent,
  type RunState,
  readRunState,
  summarizeRun,
  withheldTools,
} from "../src";
import { serverInstructions, toolsFor } from "../src/mcp";

const feature = parsePipeline(
  readFileSync(new URL("../../../examples/pipelines/feature.yaml", import.meta.url), "utf8"),
);
const START: RunEvent = { type: "start", runId: "r1", task: "add a thing", specHash: "h" };

const passAll = (effect: Effect): RunEvent | undefined => {
  switch (effect.type) {
    case "need_agent":
      return { type: "agent_completed", node: effect.node, attempt: effect.attempt };
    case "run_command":
      return {
        type: "work_finished",
        node: effect.node,
        attempt: effect.attempt,
        passed: true,
        reason: "",
      };
    case "run_check":
      return {
        type: "check_finished",
        node: effect.node,
        attempt: effect.attempt,
        index: effect.index,
        passed: true,
        reason: "",
      };
    default:
      return undefined;
  }
};

function host(spec: PipelineSpec = feature) {
  let state: RunState | undefined;
  const journal: JournalRecord[] = [];
  /** The first event's answer: `ok`, whether it was a repeat, or the code it was refused with. */
  const send = (first: RunEvent): { ok: true; noop: boolean } | { ok: false; code: string } => {
    const queue = [first];
    let answer: { ok: true; noop: boolean } | { ok: false; code: string } | undefined;
    while (queue.length > 0) {
      const event = queue.shift() as RunEvent;
      const result = decide(spec, state, event, 0);
      if (!result.ok) {
        if (event === first) return { ok: false, code: result.error.code };
        throw result.error;
      }
      answer ??= { ok: true, noop: result.noop === true };
      state = result.state;
      journal.push(...result.journal);
      for (const effect of result.effects) {
        const next = passAll(effect);
        if (next) queue.push(next);
      }
    }
    return answer as { ok: true; noop: boolean };
  };
  return { send, journal, state: () => state as RunState };
}

const gate = (
  attempt: number,
  decision: "approved" | "rejected",
  more: Partial<Extract<RunEvent, { type: "human_decided" }>> = {},
): RunEvent => ({
  type: "human_decided",
  node: "plan-approval",
  attempt,
  decision,
  ...(decision === "rejected" ? { reason: "again" } : {}),
  ...more,
});

const decided = (journal: JournalRecord[]) => journal.filter((r) => r.event === "gate_decided");

describe("a gate decision names its attempt", () => {
  test("gate_decision_journals_the_attempt_it_was_made_at", () => {
    const run = host();
    run.send(START);
    expect(run.send(gate(1, "rejected"))).toEqual({ ok: true, noop: false });
    expect(run.send(gate(2, "approved"))).toEqual({ ok: true, noop: false });
    expect(decided(run.journal).map((r) => [r.attempt, r.decision])).toEqual([
      [1, "rejected"],
      [2, "approved"],
    ]);
  });

  test("gate_decision_for_an_attempt_the_gate_is_not_at_is_refused", () => {
    const run = host();
    run.send(START);
    run.send(gate(1, "rejected"));
    // An approval read on the first round never lands on the second one.
    expect(run.send(gate(1, "approved"))).toEqual({ ok: false, code: "ATTEMPT_MISMATCH" });
    expect(run.send(gate(3, "approved"))).toEqual({ ok: false, code: "ATTEMPT_MISMATCH" });
    expect(decided(run.journal)).toHaveLength(1);
    expect(run.state().active.map((v) => [v.node, v.attempt])).toEqual([["plan-approval", 2]]);
  });

  test("gate_decision_for_a_step_that_is_not_a_gate_is_refused_not_repeated", () => {
    const run = host();
    run.send(START);
    // `plan` is an agent step that passed already: before, this was a silent repeat.
    expect(run.send(gate(1, "approved", { node: "plan" }))).toEqual({
      ok: false,
      code: "NOT_AT_GATE",
    });
    run.send(gate(1, "approved"));
    // `impl` is open now: an agent's step is never decided as a gate.
    expect(run.send(gate(1, "approved", { node: "impl" }))).toEqual({
      ok: false,
      code: "NOT_AT_GATE",
    });
  });

  test("gate_decision_delivered_twice_is_a_repeat_only_with_the_same_decision", () => {
    const run = host();
    run.send(START);
    run.send(gate(1, "approved"));
    const records = run.journal.length;
    expect(run.send(gate(1, "approved"))).toEqual({ ok: true, noop: true });
    expect(run.journal).toHaveLength(records);
    // The other decision for the attempt already decided is refused, never taken as a repeat.
    expect(run.send(gate(1, "rejected"))).toEqual({ ok: false, code: "NODE_NOT_RUNNING" });
  });

  test("gate_decision_names_an_attempt_from_one", () => {
    const run = host();
    run.send(START);
    expect(run.send(gate(0, "approved"))).toEqual({ ok: false, code: "INVALID_ARGUMENTS" });
  });
});

describe("who decided", () => {
  test("decider_keeps_the_way_and_the_hosts_id_on_the_record", () => {
    const run = host();
    run.send(START);
    run.send(gate(1, "rejected", { source: { via: "server", by: "user-7f3a" } }));
    run.send(gate(2, "approved", { source: { via: "web", by: "dev_1" } }));
    expect(decided(run.journal)).toMatchObject([
      { decided_via: "server", decider: "user-7f3a" },
      { decided_via: "web", decider: "dev_1" },
    ]);
    expect(DECIDED_VIA).toEqual(["cli", "tui", "web", "dialog", "local", "server"]);
  });

  test("decider_a_build_cannot_read_is_refused_and_nothing_is_written", () => {
    const run = host();
    run.send(START);
    const records = run.journal.length;
    const bad = [
      { via: "phone" },
      { via: "web", by: "two\nlines" },
      { via: "web", by: "x".repeat(201) },
      { via: "web", by: "" },
    ];
    for (const source of bad) {
      expect(run.send(gate(1, "approved", { source } as never))).toEqual({
        ok: false,
        code: "INVALID_ARGUMENTS",
      });
    }
    expect(run.journal).toHaveLength(records);
  });

  test("decider_marks_every_decision_of_a_person_not_only_a_gate", () => {
    const run = host();
    run.send(START);
    run.send({ type: "cancel", reason: "not needed", source: { via: "cli" } });
    expect(run.journal.find((r) => r.event === "run_finished")).toMatchObject({
      decided_via: "cli",
    });
  });

  test("decider_is_shown_where_the_history_shows_the_decision", () => {
    const run = host();
    run.send(START);
    run.send(gate(1, "rejected", { source: { via: "tui" } }));
    run.send(gate(2, "approved", { source: { via: "server", by: "user-7f3a" } }));
    const attempts = summarizeRun(run.state(), run.journal).nodes.find(
      (n) => n.node === "plan-approval",
    )?.attempts;
    expect(attempts?.map((a) => a.decision?.by)).toEqual([
      "person via tui",
      "person via server (user-7f3a)",
    ]);
    expect(deciderWords({ decided_by: "agent", decided_via: "manager" })).toBe("agent via manager");
    expect(deciderWords({})).toBe("person");
  });
});

describe("how to decide comes from the host", () => {
  const atGate = () => {
    const run = host();
    run.send(START);
    return run.state();
  };

  test("how_to_decide_defaults_to_the_cli_and_names_the_attempt_shown", () => {
    const step = nextStep(feature, atGate(), 0);
    if (!("waiting" in step)) throw new Error("expected a waiting answer");
    expect(step.waiting.how_to_decide.cli).toBe(
      'kodel gate approve|reject r1 --attempt 1 --reason "..."',
    );
    expect(step.waiting.how_to_decide.text).toContain(step.waiting.how_to_decide.cli ?? "");
  });

  test("how_to_decide_of_a_host_replaces_every_command_in_the_answer", () => {
    const asked: DecisionAsk[] = [];
    const step = nextStep(feature, atGate(), 0, undefined, {
      waitHint: false,
      howToDecide: (ask) => {
        asked.push(ask);
        return {
          url: `https://team.example/runs/${ask.runId}/${ask.node}/${ask.attempt}`,
          text: "open the gate in Kodel Server",
        };
      },
    });
    if (!("waiting" in step)) throw new Error("expected a waiting answer");
    expect(asked).toEqual([
      { runId: "r1", reason: "gate", node: "plan-approval", several: false, attempt: 1 },
    ]);
    expect(step.waiting.how_to_decide).toEqual({
      url: "https://team.example/runs/r1/plan-approval/1",
      text: "open the gate in Kodel Server",
    });
    // Nothing of the answer names a command, a shell or a way to run one in the background.
    const said = JSON.stringify(step);
    for (const word of ["kodel", "Bash", "run_in_background"]) expect(said).not.toContain(word);
  });

  test("how_to_decide_of_a_host_names_no_command_at_a_pause", () => {
    let state: RunState | undefined;
    for (const event of [START] as RunEvent[]) {
      const result = decide(feature, state, event, 0);
      if (!result.ok) throw result.error;
      state = result.state;
    }
    const paused: RunState = {
      ...(state as RunState),
      status: "paused",
      pauses: [{ node: "plan", reason: "consecutive" }] as RunState["pauses"],
    };
    const step = nextStep(feature, paused, 0, undefined, {
      waitHint: false,
      howToDecide: () => ({ text: "resume it in Kodel Server" }),
    });
    if (!("waiting" in step)) throw new Error("expected a waiting answer");
    expect(step.waiting.reason).toBe("paused");
    expect(step.waiting.how_to_decide).toEqual({ text: "resume it in Kodel Server" });
    expect(JSON.stringify(step)).not.toContain("kodel");
  });
});

describe("the tools follow what the host offers", () => {
  test("host_capabilities_withhold_the_tools_the_host_would_refuse", () => {
    const capabilities = { workers: false, results: false, proposals: false, plan: false };
    const withheld = withheldTools(capabilities);
    expect(withheld.sort()).toEqual(Object.values(CAPABILITY_TOOLS).flat().sort());
    const names = toolsFor({ capabilities }).map((t) => t.name);
    for (const name of withheld) expect(names).not.toContain(name);
    expect(names).toContain("pipeline_complete_step");
    // Each is offered unless the host says `false`.
    expect(toolsFor({ capabilities: {} }).map((t) => t.name)).toEqual(
      toolsFor().map((t) => t.name),
    );
  });

  test("host_capabilities_leave_no_rule_about_a_tool_not_served", () => {
    const served = toolsFor({ capabilities: { workers: false, proposals: false } }).map(
      (t) => t.name,
    );
    const text = serverInstructions({ served });
    expect(text).not.toContain("pipeline_take_step");
    expect(text).not.toContain("pipeline_propose_change");
    expect(text).toContain("do them one by one");
  });
});

describe("the state and the journal for a host that keeps values", () => {
  test("decode_run_state_reads_a_parsed_state_as_read_run_state_reads_its_text", () => {
    const run = host();
    run.send(START);
    const stored = encodeRunState(run.state());
    expect(decodeRunState(stored, "r1")).toEqual(readRunState(JSON.stringify(stored), "r1"));
    expect(() => decodeRunState([], "r1")).toThrow("not a JSON object");
    expect(() => decodeRunState({}, "r1")).toThrow("no run-state format version");
  });

  test("journal_events_name_every_record_the_engine_writes", () => {
    const run = host();
    run.send(START);
    run.send(gate(1, "rejected"));
    run.send(gate(2, "approved"));
    run.send({ type: "cancel" });
    const known = new Set<string>(JOURNAL_EVENTS);
    expect(run.journal.length).toBeGreaterThan(5);
    for (const record of run.journal) expect(known.has(record.event)).toBe(true);
    expect(JOURNAL_EVENTS).toContain("gate_decided");
    expect(JOURNAL_EVENTS).not.toContain("human_decided");
  });
});
