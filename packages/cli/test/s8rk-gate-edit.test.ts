/**
 * TASK-S8RK, step 2: an edit at a gate on the person's request. The agent is told it may edit and must not decide; an
 * approval past outdated results needs the person's reason and records the list; a list that grew is refused; an
 * edit the approved commit does not hold is said; an agent never approves past outdated results.
 */
import { describe, expect, test } from "bun:test";
import type { GateFreshnessSeen, RunFreshness } from "@kodel-ai/local";
import type {
  Decision,
  PipelineSpec,
  RunState,
  SdkSubscription,
  SessionEvent,
} from "@kodel-ai/pipeline-core";
import { createAgentDecider } from "../src/agent-decisions";
import { AGENT_BUSY, AGENT_BUSY_SINCE, UNCOMMITTED_EDIT } from "../src/decide-text";
import { newDialogState } from "../src/elicit";
import {
  commitGateDecision,
  DecisionRefused,
  type DecisionRun,
  OUTDATED_GREW,
  OUTDATED_UNSEEN,
  prepareGateDecision,
} from "../src/gate-decision";
import { gateQuestionText } from "../src/gate-question";
import { openGateTurn } from "../src/gate-turn";
import { createDecisionTools } from "../src/tui/decide";

const TREE = "1".repeat(40);
const HEAD_TREE = "2".repeat(40);
const HEAD = "a".repeat(40);

const TESTS = {
  node: "impl",
  attempt: 2,
  index: 0,
  kind: "command",
  check_id: "tests",
  params_hash: "p1",
  bound: "tree" as const,
};
const LINT = { ...TESTS, index: 1, check_id: "lint", params_hash: "p2" };
const VERIFY = { node: "verify", attempt: 1, bound: "tree" as const };

const outdated = (...list: (typeof TESTS | typeof VERIFY)[]): RunFreshness => ({
  state: "outdated",
  tree: TREE,
  outdated: list,
  unknown: [],
});

interface Written {
  reason: string | undefined;
  fresh: GateFreshnessSeen | undefined;
  head: string | undefined;
}

/** A run waiting at the gate `g`; `fresh` says what its results stand on at each look, in turn. */
function gateRun(
  looks: (RunFreshness | undefined)[],
  over: Partial<DecisionRun> & { spec?: PipelineSpec; nodes?: Record<string, unknown> } = {},
) {
  const written: Written[] = [];
  let look = 0;
  const run: DecisionRun = {
    runId: "r_test",
    state: async () =>
      ({
        status: "running",
        specHash: "h",
        nodes: over.nodes ?? {},
        active: [{ node: "g", phase: "human", attempt: 1 }],
        pauses: [],
      }) as unknown as RunState,
    pendingChange: async () => undefined,
    changesSinceGate: async () => ({ kind: "changes", files: {} }),
    gateResults: async () => undefined,
    freshness: async () => {
      const found = looks[Math.min(look, looks.length - 1)];
      look++;
      if (found === undefined) throw new Error("no look");
      return found;
    },
    decideHuman: async (_node, _decision, reason, _by, _seen, _source, _comments, head, fresh) => {
      written.push({ reason, fresh, head });
      return { ok: true } as unknown as Decision;
    },
    resume: async () => ({ ok: true }) as unknown as Decision,
    ...(over.spec === undefined ? {} : { specFor: async () => over.spec as PipelineSpec }),
    ...over,
  };
  return { run, written };
}

describe("s8rk the agent may edit at a gate when the person asks", () => {
  test("s8rk_gate_question_allows_requested_edits", () => {
    const text = gateQuestionText("r_1", "review", "Fix the typo in the README");
    expect(text).toContain('this is the person\'s message at the gate "review"');
    expect(text).toContain("If they ask you to change a file or to run a command, do it now");
    expect(text).toContain(
      "If this run has already made commits on its branch, commit your change too",
    );
    expect(text).toContain("never push");
    expect(text).toContain("do not re-run the pipeline's checks yourself");
    expect(text).toContain("Do not call pipeline_complete_step, pipeline_report_result");
    expect(text).toContain("do not call pipeline_next_step");
    expect(text).toContain("say in a few lines what you changed");
    expect(text).not.toContain("Do not change any file");
    expect(text.endsWith("The person's question:\nFix the typo in the README")).toBe(true);
  });
});

describe("s8rk an approval past outdated results", () => {
  test("s8rk_gate_decision_records_outdated", async () => {
    const { run, written } = gateRun([outdated(TESTS, VERIFY)]);
    // No reason: refused in words, with what is outdated, so a screen asks for one.
    const refused = await prepareGateDecision(run, { decision: "approve" }).catch((e) => e);
    expect(refused).toBeInstanceOf(DecisionRefused);
    expect(refused.code).toBe("outdated_needs_reason");
    expect(refused.outdated).toEqual(["impl: tests", "verify (command)"]);
    // A note with the approval is not the reason: it says nothing about the outdated checks.
    await expect(
      prepareGateDecision(run, { decision: "approve", reason: "looks good" }),
    ).rejects.toThrow("needs a reason");

    const prepared = await prepareGateDecision(run, {
      decision: "approve",
      outdatedReason: " two-line rename, tested by hand ",
    });
    expect(prepared.questions[0]).toContain("Outdated since they ran");
    expect(prepared.questions[0]).toContain("They are recorded with your reason.");
    const done = await commitGateDecision(run, prepared, "looks good");
    expect(done.ok).toBe(true);
    expect(written).toEqual([
      {
        reason: "two-line rename, tested by hand\n\nlooks good",
        head: undefined,
        fresh: {
          tree: TREE,
          freshness: "known",
          outdated: [{ node: "impl", check_id: "tests", params_hash: "p1" }, { node: "verify" }],
        },
      },
    ]);
  });

  test("s8rk_gate_rejection_and_unknown_need_no_reason", async () => {
    const rejecting = gateRun([outdated(TESTS)]);
    const rejected = await prepareGateDecision(rejecting.run, {
      decision: "reject",
      reason: "redo it",
    });
    await commitGateDecision(rejecting.run, rejected, "redo it");
    expect(rejecting.written[0]?.reason).toBe("redo it");

    // "Could not be told" is said and needs no reason; it is recorded as unknown.
    const unknown: RunFreshness = {
      state: "unknown",
      reason: "git failed",
      outdated: [],
      unknown: [TESTS],
    };
    const { run, written } = gateRun([unknown]);
    const prepared = await prepareGateDecision(run, { decision: "approve" });
    expect(prepared.questions[0]).toContain("could not be told (git failed)");
    await commitGateDecision(run, prepared, undefined);
    expect(written[0]?.fresh).toEqual({ outdated: [], freshness: "unknown" });

    // Without a repository nothing is said and nothing is recorded about it.
    const none = gateRun([{ state: "no_repo" }]);
    const plain = await prepareGateDecision(none.run, { decision: "approve" });
    expect(plain.questions[0]).not.toContain("Outdated");
    await commitGateDecision(none.run, plain, undefined);
    expect(none.written[0]?.fresh).toEqual({ outdated: [] });
  });

  test("s8rk_gate_decision_refuses_grown_outdated", async () => {
    const { run, written } = gateRun([outdated(TESTS), outdated(TESTS, LINT)]);
    const prepared = await prepareGateDecision(run, {
      decision: "approve",
      outdatedReason: "tested by hand",
    });
    await expect(commitGateDecision(run, prepared, undefined)).rejects.toThrow(OUTDATED_GREW);
    expect(written).toEqual([]);

    // Fewer outdated than shown (a check ran again meanwhile) is no reason to look again.
    const fewer = gateRun([outdated(TESTS, LINT), outdated(LINT)]);
    const shown = await prepareGateDecision(fewer.run, {
      decision: "approve",
      outdatedReason: "tested by hand",
    });
    expect((await commitGateDecision(fewer.run, shown, undefined)).ok).toBe(true);
    expect(fewer.written[0]?.fresh?.outdated).toEqual([
      { node: "impl", check_id: "lint", params_hash: "p2" },
    ]);

    // Fresh when shown, outdated now: the person was shown nothing to approve past.
    const later = gateRun([
      { state: "fresh", tree: TREE, outdated: [], unknown: [] },
      outdated(TESTS),
    ]);
    const looked = await prepareGateDecision(later.run, { decision: "approve" });
    await expect(commitGateDecision(later.run, looked, undefined)).rejects.toThrow(OUTDATED_GREW);
  });

  test("s8rk_gate_warns_uncommitted_edit", async () => {
    const spec = {
      nodes: [
        { slug: "pr", kind: "pr", params: {} },
        { slug: "g", kind: "human", params: {} },
      ],
    } as unknown as PipelineSpec;
    const fresh: RunFreshness = { state: "fresh", tree: TREE, outdated: [], unknown: [] };
    const after = (headTree: string, nodes: Record<string, unknown>) =>
      gateRun([fresh], {
        spec,
        nodes,
        head: async () => HEAD,
        headTree: async () => headTree,
      });

    // After the run opened its pull request, the files differ from the commit approved: said on its own line.
    const edited = await prepareGateDecision(after(HEAD_TREE, { pr: { attempt: 1 } }).run, {
      decision: "approve",
    });
    expect(edited.uncommitted).toBe(true);
    expect(edited.questions[0]).toContain(UNCOMMITTED_EDIT);

    // Committed: nothing to say. No pull request yet: the approval is not of a commit.
    for (const [tree, nodes] of [
      [TREE, { pr: { attempt: 1 } }],
      [HEAD_TREE, { pr: { attempt: 0 } }],
    ] as const) {
      const prepared = await prepareGateDecision(after(tree, nodes).run, { decision: "approve" });
      expect(prepared.uncommitted).toBeUndefined();
      expect(prepared.questions[0]).not.toContain(UNCOMMITTED_EDIT);
    }
    // A rejection approves no commit.
    const rejected = await prepareGateDecision(after(HEAD_TREE, { pr: { attempt: 1 } }).run, {
      decision: "reject",
      reason: "no",
    });
    expect(rejected.questions[0]).not.toContain(UNCOMMITTED_EDIT);
  });

  test("s8rk_screen_check_asks_for_the_reason_with_the_list", async () => {
    const { run } = gateRun([outdated(TESTS, VERIFY)]);
    const tools = createDecisionTools({
      open: async () => ({ ...run, waitForRest: async () => {}, settle: async () => {} }) as never,
    });
    const ref = { kind: "gate" as const, node: "g", attempt: 1, prompt: "ok?", command: "" };
    const asked = await tools.check("r_test", { flow: 1, ref, decision: "approve" });
    expect(asked).toMatchObject({
      ok: false,
      needsReason: true,
      code: "GATE_OUTDATED",
      outdated: ["impl: tests", "verify (command)"],
    });
    const given = await tools.check("r_test", {
      flow: 2,
      ref,
      decision: "approve",
      outdatedReason: "tested by hand",
    });
    expect(given.ok).toBe(true);
    // The window showed the list with its own confirmation: the node does not ask about it again.
    if (given.ok) expect(given.warnings ?? []).toEqual([]);
  });
});

describe("s8rk the tree a decision records", () => {
  test("s8rk_decision_records_the_tree_the_person_was_shown", async () => {
    const shown = outdated(TESTS);
    const atWrite: RunFreshness = {
      state: "outdated",
      tree: "3".repeat(40),
      outdated: [TESTS],
      unknown: [],
    };
    const { run, written } = gateRun([shown, atWrite]);
    const prepared = await prepareGateDecision(run, {
      decision: "approve",
      outdatedReason: "rename only",
    });
    expect((await commitGateDecision(run, prepared, undefined)).ok).toBe(true);
    expect(written[0]?.fresh?.tree).toBe(TREE);
  });
});

describe("s8rk a look at the results that fails", () => {
  test("s8rk_failed_look_records_unknown_and_needs_a_reason", async () => {
    // The look throws: it is not taken for "nothing to say", it is "cannot be told", and approving needs a reason.
    const { run, written } = gateRun([undefined]);
    const refused = await prepareGateDecision(run, { decision: "approve" }).catch((e) => e);
    expect(refused).toBeInstanceOf(DecisionRefused);
    expect(refused.code).toBe("outdated_needs_reason");
    expect(refused.message).toContain("could not be looked at");
    const prepared = await prepareGateDecision(run, {
      decision: "approve",
      outdatedReason: "git is broken here, checked by hand",
    });
    expect((await commitGateDecision(run, prepared, undefined)).ok).toBe(true);
    expect(written[0]?.fresh).toEqual({ outdated: [], freshness: "unknown" });
    expect(written[0]?.reason).toBe("git is broken here, checked by hand");
  });

  test("s8rk_look_that_fails_only_at_the_write_is_refused", async () => {
    const fresh: RunFreshness = { state: "fresh", tree: TREE, outdated: [], unknown: [] };
    const { run, written } = gateRun([fresh, undefined]);
    const prepared = await prepareGateDecision(run, { decision: "approve" });
    await expect(commitGateDecision(run, prepared, undefined)).rejects.toThrow(OUTDATED_UNSEEN);
    expect(written).toEqual([]);
  });
});

describe("s8rk an approval while the agent works on the person's message", () => {
  test("s8rk_approval_while_agent_turn_runs_is_asked_again", async () => {
    const fresh: RunFreshness = { state: "fresh", tree: TREE, outdated: [], unknown: [] };
    const { run, written } = gateRun([fresh], { gateTurnBusy: async () => true });
    const prepared = await prepareGateDecision(run, { decision: "approve" });
    expect(prepared.busy).toBe(true);
    expect(prepared.questions[0]).toContain(AGENT_BUSY);
    expect(prepared.questions).toContain(
      "Approve while the agent is still working on your message?",
    );
    expect((await commitGateDecision(run, prepared, undefined)).ok).toBe(true);
    expect(written).toHaveLength(1);
    // A rejection is not held: it sends the step back, which the turn's edit does not get past.
    const rejecting = await prepareGateDecision(run, { decision: "reject", reason: "redo" });
    expect(rejecting.busy).toBeUndefined();
  });

  test("s8rk_agent_turn_begun_after_the_look_refuses_the_write", async () => {
    const fresh: RunFreshness = { state: "fresh", tree: TREE, outdated: [], unknown: [] };
    let busy = false;
    const { run, written } = gateRun([fresh], { gateTurnBusy: async () => busy });
    const prepared = await prepareGateDecision(run, { decision: "approve" });
    expect(prepared.busy).toBeUndefined();
    busy = true;
    await expect(commitGateDecision(run, prepared, undefined)).rejects.toThrow(AGENT_BUSY_SINCE);
    expect(written).toEqual([]);
  });
});

describe("s8rk an agent never approves past outdated results", () => {
  test("s8rk_agent_cannot_approve_outdated_gate", async () => {
    for (const found of [
      outdated(TESTS),
      { state: "unknown", outdated: [], unknown: [TESTS] } as RunFreshness,
    ]) {
      let decided = 0;
      const human = {
        state: async () =>
          ({
            status: "running",
            active: [{ node: "g", phase: "human", attempt: 1 }],
            pauses: [],
          }) as unknown as RunState,
        pendingChange: async () => undefined,
        changesSinceGate: async () => ({ kind: "changes", files: {} }),
        gateResults: async () => undefined,
        freshness: async () => found,
        decideHuman: async () => {
          decided++;
          return { ok: true } as unknown as Decision;
        },
      };
      const decider = createAgentDecider({ open: async () => human as never }, newDialogState());
      const input = {
        run_id: "r_test",
        node_slug: "g",
        attempt: 1,
        instruction: "approve it",
      };
      const approved = await decider.decideGate({} as never, { ...input, decision: "approved" });
      expect(approved).toMatchObject({ ok: false, code: "GATE_OUTDATED" });
      expect(decided).toBe(0);
      // A rejection sends the step back: nothing is approved past anything.
      const rejected = await decider.decideGate(
        { nextStep: async () => ({ ok: false }) } as never,
        {
          ...input,
          decision: "rejected",
          reason: "redo",
        },
      );
      expect(rejected.ok).toBe(true);
      expect(decided).toBe(1);
    }
  });
});

describe("s8rk the node follows the agent's turn at a gate", () => {
  /** A live session that has held five events; `emit` gives it more. */
  function session() {
    const listeners: ((e: SessionEvent) => void)[] = [];
    const enders: (() => void)[] = [];
    let closed = false;
    const sub: SdkSubscription = {
      welcome: { seq: 5 } as SdkSubscription["welcome"],
      onEvent: (l) => listeners.push(l),
      onEnd: (l) => enders.push(() => l()),
      close: () => {
        closed = true;
      },
    };
    return {
      sub,
      emit: (e: Record<string, unknown>) => {
        for (const l of listeners) l(e as unknown as SessionEvent);
      },
      end: () => {
        for (const e of enders) e();
      },
      closed: () => closed,
    };
  }
  const watched = () => {
    const recorded: Record<string, unknown>[] = [];
    const started: string[] = [];
    const run = {
      currentTree: async () => ({ kind: "tree" as const, tree: TREE }),
      branchesAtWork: async () => [{ node: "build", attempt: 1 }],
      startGateTurn: async (node: string, attempt: number) => {
        started.push(`${node}#${attempt}`);
        return { ok: true } as unknown as Decision;
      },
      recordGateTurn: async (input: Record<string, unknown>) => {
        recorded.push(input);
        return { ok: true } as unknown as Decision;
      },
    };
    return { run, recorded, started };
  };
  const settle = () => new Promise((r) => setTimeout(r, 10));

  test("s8rk_gate_turn_is_recorded_when_the_persons_turn_ends", async () => {
    const live = session();
    const { run, recorded } = watched();
    const watch = await openGateTurn(
      { subscribe: async () => live.sub, latest: async () => undefined },
      run,
      { runId: "r_1", node: "look", attempt: 1, sessionId: "kw-r_1" },
    );
    watch?.go();
    await settle();
    // What the session held before the message, and a turn that was not the person's, do not end the watch.
    live.emit({ seq: 4, type: "turn.completed", turn: 1, status: "ok" });
    live.emit({ seq: 6, type: "turn.started", turn: 2, origin: "wake" });
    live.emit({ seq: 7, type: "turn.completed", turn: 2, status: "ok" });
    live.emit({ seq: 8, type: "turn.started", turn: 3, origin: "person" });
    await settle();
    expect(recorded).toEqual([]);
    live.emit({
      seq: 9,
      type: "turn.completed",
      turn: 3,
      status: "ok",
      tokens: { input: 100, output: 20 },
      cost: { usd: 0.02 },
    });
    await settle();
    expect(recorded).toEqual([
      {
        node: "look",
        attempt: 1,
        treeBefore: TREE,
        usage: { input_tokens: 100, output_tokens: 20, usd: 0.02 },
        busyBefore: [{ node: "build", attempt: 1 }],
      },
    ]);
    expect(live.closed()).toBe(true);
  });

  test("s8rk_gate_turn_of_a_continued_session_and_one_not_sent", async () => {
    const live = session();
    const { run, recorded } = watched();
    const watch = await openGateTurn(
      { subscribe: async () => live.sub, latest: async () => "kw-r_1-d2" },
      run,
      { runId: "r_1", node: "look", attempt: 1 },
    );
    watch?.go();
    await settle();
    // A session continued for the message: its first turn is the message, whatever began it.
    live.emit({ seq: 1, type: "turn.started", turn: 1, origin: "start" });
    // It ended before the turn did: what it changed is recorded all the same.
    live.end();
    await settle();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).not.toHaveProperty("usage");

    const other = watched();
    const unsent = await openGateTurn(
      { subscribe: async () => live.sub, latest: async () => undefined },
      other.run,
      { runId: "r_1", node: "look", attempt: 1, sessionId: "kw-r_1" },
    );
    unsent?.cancel();
    await settle();
    // A message that did not go closes the start it recorded: the gate is not left "at work".
    expect(other.started).toEqual(["look#1"]);
    expect(other.recorded).toEqual([
      { node: "look", attempt: 1, treeBefore: TREE, busyBefore: [{ node: "build", attempt: 1 }] },
    ]);

    // Without a repository the turn is watched all the same, with no trees.
    const bare = watched();
    const none = await openGateTurn(
      { subscribe: async () => live.sub, latest: async () => undefined },
      { ...bare.run, currentTree: async () => ({ kind: "no_repo" as const }) },
      { runId: "r_1", node: "look", attempt: 1 },
    );
    none?.go();
    await settle();
    expect(bare.started).toEqual(["look#1"]);
    expect(bare.recorded[0]).toMatchObject({ treeBefore: null });

    // A start that could not be recorded watches nothing.
    const refused = await openGateTurn(
      { subscribe: async () => live.sub, latest: async () => undefined },
      { ...bare.run, startGateTurn: async () => ({ ok: false }) as unknown as Decision },
      { runId: "r_1", node: "look", attempt: 1 },
    );
    expect(refused).toBeUndefined();
  });

  test("s8rk_gate_turn_let_go_at_the_limit_closes_the_start", async () => {
    const live = session();
    const { run, recorded } = watched();
    let fire: (() => void) | undefined;
    const watch = await openGateTurn(
      {
        subscribe: async () => live.sub,
        latest: async () => undefined,
        timers: { setTimeout: (fn) => (fire = fn), clearTimeout: () => {} },
      },
      run,
      { runId: "r_1", node: "look", attempt: 1, sessionId: "kw-r_1" },
    );
    watch?.go();
    await settle();
    live.emit({ seq: 6, type: "turn.started", turn: 2, origin: "person" });
    fire?.();
    await settle();
    expect(recorded).toHaveLength(1);
    expect(live.closed()).toBe(true);
  });
});
