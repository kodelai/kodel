/**
 * TASK-PSJR: the run feed binds what a session says to the step it works, and keeps a person's words where they
 * were said. A person's message in the middle of a step and the agent's answer to it are lines of that step, in that
 * order; a message taken into a running turn is a line of its own; in a fork the step comes from the session's own
 * calls of kodel, and a worker's subagent is the card of the step it took; a refused call is a line of the step.
 * Built from fixture records: no run is started and no session is held.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type {
  JournalRecord,
  NodeSpec,
  PipelineSpec,
  RunState,
  SessionEvent,
} from "@kodel-ai/pipeline-core";
import {
  buildFeedView,
  EMPTY_FEED,
  type FeedEntry,
  type FeedView,
  feedActionsOfAnswer,
  feedReducer,
} from "@kodel-ai/run-feed";
import { buildRunFeed, type FeedRecord, namedStep, type RunFeedInput } from "../src/web/run-feed";

const RUN = "r_0mwwhh8jl_9psj";
const S = "s-0mwwhh8jl-0101";
const T0 = Date.UTC(2026, 11, 25, 10, 0, 0);

const node = (slug: string, kind: string, params: Record<string, unknown> = {}): NodeSpec => ({
  slug,
  kind,
  max_consecutive_failures: 3,
  max_attempts: 10,
  on_fail: "failed",
  checks: [],
  params,
});

const SPEC: PipelineSpec = {
  version: "1",
  name: "dev",
  description: "Implement, review in parallel, open a pull request.",
  entry: "impl",
  nodes: [
    node("impl", "agent", { prompt: "Implement it." }),
    node("review-code", "agent", { prompt: "Review the code." }),
    node("review-security", "agent", { prompt: "Review for secrets." }),
    node("pr", "github.pr", { prompt: "Open a pull request." }),
    node("ship", "human", { prompt: "Ship it?" }),
  ],
  edges: [
    { from: "impl", to: "review-code", when: "passed" },
    { from: "impl", to: "review-security", when: "passed" },
    { from: "review-code", to: "pr", when: "passed" },
    { from: "review-security", to: "pr", when: "passed" },
  ],
};

function journalOf(rows: [number, string, Record<string, unknown>][]): JournalRecord[] {
  return rows.map(([atMs, event, fields], i) => ({
    v: 3,
    id: randomUUID(),
    epoch: 1,
    seq: i + 1,
    ts: T0 + atMs,
    event,
    ...fields,
  }));
}

function sessionOf(rows: [number, Record<string, unknown>][]): SessionEvent[] {
  return rows.map(
    ([atMs, body], i) =>
      ({ v: 2, id: randomUUID(), seq: i + 1, ts: T0 + atMs, ...body }) as SessionEvent,
  );
}

const state = (rows: number): RunState =>
  ({
    v: 3,
    runId: RUN,
    epoch: 1,
    task: "Add --json",
    specHash: "h",
    status: "running",
    startedAt: T0,
    nodes: {},
    active: [],
    trail: [],
    pauses: [],
    nextVisitId: 1,
    seq: rows,
  }) as RunState;

const record: FeedRecord = { id: S, name: `kw-${RUN}`, started: T0 + 100, live: true };

function viewOf(
  journal: [number, string, Record<string, unknown>][],
  events: [number, Record<string, unknown>][],
): FeedView {
  const input: RunFeedInput = {
    runId: RUN,
    project: "demo",
    state: state(journal.length),
    journal: journalOf(journal),
    spec: SPEC,
    attachments: [],
    records: [{ record, events: sessionOf(events) }],
  };
  const { answer } = buildRunFeed(input);
  const feed = feedActionsOfAnswer(answer).reduce(feedReducer, EMPTY_FEED);
  return buildFeedView(feed, answer.turns);
}

const said = (entries: readonly FeedEntry[] | undefined): string[] =>
  (entries ?? []).map((e) => `${e.kind}:${e.text ?? e.tool_name}`);

const IMPL_OPEN: [number, string, Record<string, unknown>][] = [
  [0, "run_started", { run: RUN, task: "Add --json" }],
  [1_000, "node_entered", { node: "impl", attempt: 1 }],
];

describe("psjr: a person's words stay where they were said", () => {
  test("psjr_a_message_in_the_middle_of_a_step_and_the_answer_are_lines_of_the_step_in_order", () => {
    const view = viewOf(IMPL_OPEN, [
      [500, { type: "turn.started", turn: 1, origin: "start" }],
      [2_000, { type: "message.completed", turn: 1, text: "Editing status.ts." }],
      [3_000, { type: "turn.completed", turn: 1, status: "ok" }],
      [5_000, { type: "turn.started", turn: 2, origin: "person" }],
      [5_000, { type: "message.person", turn: 2, text: "Why parse the flag by hand?" }],
      [6_000, { type: "message.completed", turn: 2, text: "Moving it to the schema." }],
      [7_000, { type: "turn.completed", turn: 2, status: "ok" }],
    ]);
    const chunk = view.stepLogs[`${RUN}:impl`]?.[0];
    expect(said(chunk)).toEqual([
      "response:Editing status.ts.",
      "prompt:Why parse the flag by hand?",
      "response:Moving it to the schema.",
    ]);
    // Not in the main feed, and not taken for the step's instruction.
    expect(view.entries.map((e) => e.text)).not.toContain("Why parse the flag by hand?");
    expect(view.stepPrompts[`${RUN}:impl`] ?? []).not.toContain("Why parse the flag by hand?");
  });

  test("psjr_a_message_taken_into_a_running_turn_is_a_line_of_its_own_and_keeps_the_prompt", () => {
    const view = viewOf(IMPL_OPEN, [
      [500, { type: "turn.started", turn: 1, origin: "start" }],
      [500, { type: "message.person", turn: 1, text: "Kodel run is yours to drive." }],
      [2_000, { type: "message.completed", turn: 1, text: "Working on it." }],
      // steer: no turn of its own
      [3_000, { type: "message.person", turn: 1, text: "Also update the docs." }],
      [4_000, { type: "message.completed", turn: 1, text: "Docs too." }],
      [5_000, { type: "turn.completed", turn: 1, status: "ok" }],
    ]);
    expect(said(view.stepLogs[`${RUN}:impl`]?.[0])).toEqual([
      "response:Working on it.",
      "prompt:Also update the docs.",
      "response:Docs too.",
    ]);
  });

  test("psjr_a_message_between_steps_stays_in_the_main_feed", () => {
    const view = viewOf(
      [
        ...IMPL_OPEN,
        [2_000, "node_finished", { node: "impl", attempt: 1, status: "passed", outcome: "passed" }],
      ],
      [
        [5_000, { type: "turn.started", turn: 1, origin: "person" }],
        [5_000, { type: "message.person", turn: 1, text: "Thanks." }],
        [6_000, { type: "message.completed", turn: 1, text: "You are welcome." }],
        [7_000, { type: "turn.completed", turn: 1, status: "ok" }],
      ],
    );
    expect(said(view.entries.filter((e) => e.kind !== "pipeline_step"))).toEqual([
      "prompt:Thanks.",
      "response:You are welcome.",
    ]);
  });

  test("psjr_a_refused_call_is_a_line_of_the_step_marked_denied", () => {
    const view = viewOf(IMPL_OPEN, [
      [500, { type: "turn.started", turn: 1, origin: "start" }],
      [
        2_000,
        { type: "permission.denied", turn: 1, name: "Bash", by: "holder", detail: "rm -rf /" },
      ],
      [3_000, { type: "turn.completed", turn: 1, status: "ok" }],
    ]);
    const call = view.stepLogs[`${RUN}:impl`]?.[0]?.find((e) => e.kind === "tool_call");
    expect(call?.tool_name).toBe("Bash");
    expect(call?.permission?.status).toBe("denied");
  });

  test("psjr_the_conversation_at_a_gate_is_a_line_of_the_gate_under_its_card", () => {
    const view = viewOf(
      [
        [0, "run_started", { run: RUN, task: "Add --json" }],
        [1_000, "node_entered", { node: "ship", attempt: 1 }],
        [1_000, "gate_waiting", { node: "ship", attempt: 1 }],
      ],
      [
        [5_000, { type: "turn.started", turn: 1, origin: "person" }],
        [5_000, { type: "message.person", turn: 1, text: "Does it work with no runs?" }],
        [6_000, { type: "message.completed", turn: 1, text: "It prints []." }],
        [7_000, { type: "turn.completed", turn: 1, status: "ok" }],
      ],
    );
    expect(said(view.stepLogs[`${RUN}:ship`]?.[0])).toEqual([
      "prompt:Does it work with no runs?",
      "response:It prints [].",
    ]);
  });

  test("psjr_a_session_started_again_for_the_same_attempt_is_marked_in_the_step", () => {
    const journal = journalOf(IMPL_OPEN);
    const input: RunFeedInput = {
      runId: RUN,
      project: "demo",
      state: state(IMPL_OPEN.length),
      journal,
      spec: SPEC,
      attachments: [],
      records: [
        {
          record: { id: S, name: `kw-${RUN}`, started: T0 + 100, live: false },
          events: sessionOf([
            [500, { type: "turn.started", turn: 1, origin: "start" }],
            [2_000, { type: "message.completed", turn: 1, text: "Starting." }],
            [3_000, { type: "turn.completed", turn: 1, status: "error" }],
          ]),
        },
        {
          record: { id: `${S}-2`, name: `kw-${RUN}-d2`, started: T0 + 4_000, live: true },
          events: sessionOf([
            [5_000, { type: "turn.started", turn: 1, origin: "wake" }],
            [6_000, { type: "message.completed", turn: 1, text: "Back again." }],
            [7_000, { type: "turn.completed", turn: 1, status: "ok" }],
          ]),
        },
      ],
    };
    const { answer } = buildRunFeed(input);
    const view = buildFeedView(
      feedActionsOfAnswer(answer).reduce(feedReducer, EMPTY_FEED),
      answer.turns,
    );
    const lines = (view.stepLogs[`${RUN}:impl`] ?? []).flat();
    expect(lines.map((e) => `${e.kind}:${e.text ?? e.decision}`)).toEqual([
      "response:Starting.",
      "turn_failed:",
      `note:kw-${RUN}-d2`,
      "response:Back again.",
    ]);
    expect(lines.find((e) => e.kind === "note")?.decision).toBe("agent_restarted");
  });

  test("psjr_a_plugin_step_is_a_step_its_session_is_stamped_with", () => {
    const view = viewOf(
      [
        [0, "run_started", { run: RUN, task: "Add --json" }],
        [1_000, "node_entered", { node: "pr", attempt: 1 }],
      ],
      [
        [500, { type: "turn.started", turn: 1, origin: "start" }],
        [2_000, { type: "message.completed", turn: 1, text: "Opening the pull request." }],
        [3_000, { type: "turn.completed", turn: 1, status: "ok" }],
      ],
    );
    expect(said(view.stepLogs[`${RUN}:pr`]?.[0])).toEqual(["response:Opening the pull request."]);
  });
});

const FORK: [number, string, Record<string, unknown>][] = [
  [0, "run_started", { run: RUN, task: "Add --json" }],
  [1_000, "node_entered", { node: "impl", attempt: 1 }],
  [2_000, "node_finished", { node: "impl", attempt: 1, status: "passed", outcome: "passed" }],
  [2_100, "node_entered", { node: "review-code", attempt: 1, fork: { id: "f1", branch: 0 } }],
  [2_100, "node_entered", { node: "review-security", attempt: 1, fork: { id: "f1", branch: 1 } }],
];

describe("psjr: a fork, its steps and its workers", () => {
  test("psjr_in_a_fork_the_step_is_the_one_the_session_named_in_its_call_of_kodel", () => {
    const view = viewOf(FORK, [
      [2_200, { type: "turn.started", turn: 1, origin: "wake" }],
      [
        2_300,
        {
          type: "tool.started",
          turn: 1,
          tool: "k1",
          name: "mcp__kodel__pipeline_next_step",
          input: `{"run_id":"${RUN}"}`,
        },
      ],
      [
        2_400,
        {
          type: "tool.completed",
          turn: 1,
          tool: "k1",
          ok: true,
          output: `{"node":{"slug":"review-security","attempt":1,"prompt":"Review."}}`,
        },
      ],
      [3_000, { type: "message.completed", turn: 1, text: "Looking for secrets." }],
      [4_000, { type: "turn.completed", turn: 1, status: "ok" }],
    ]);
    expect(said(view.stepLogs[`${RUN}:review-security`]?.[0])).toContain(
      "response:Looking for secrets.",
    );
    expect(view.stepLogs[`${RUN}:review-code`]).toBeUndefined();
  });

  test("psjr_a_worker_subagent_is_the_card_of_the_step_it_took_with_its_own_log", () => {
    const view = viewOf(FORK, [
      [2_200, { type: "turn.started", turn: 1, origin: "wake" }],
      [2_250, { type: "message.completed", turn: 1, text: "Starting two workers." }],
      [
        2_300,
        {
          type: "subagent.started",
          turn: 1,
          subagent: "task1",
          title: "review-code",
          prompt: "Take it.",
        },
      ],
      [
        2_400,
        {
          type: "tool.started",
          turn: 1,
          tool: "k2",
          name: "mcp__kodel__pipeline_take_step",
          parent: "task1",
          input: `{"run_id":"${RUN}","node_slug":"review-code"}`,
        },
      ],
      [2_500, { type: "tool.completed", turn: 1, tool: "k2", ok: true, parent: "task1" }],
      [2_600, { type: "message.completed", turn: 1, text: "Reading the diff.", parent: "task1" }],
      [
        2_700,
        { type: "tool.started", turn: 1, tool: "t3", name: "Bash", parent: "task1", input: "{}" },
      ],
      [2_800, { type: "tool.completed", turn: 1, tool: "t3", ok: true, parent: "task1" }],
      [
        2_900,
        {
          type: "subagent.completed",
          turn: 1,
          subagent: "task1",
          status: "completed",
          result: "LGTM",
        },
      ],
      [3_000, { type: "turn.completed", turn: 1, status: "ok" }],
    ]);
    // Its start is stamped where it was started (the fork, no step yet): which step it took is read from its own
    // events as they come, so a live stream and a later read agree; the window puts it in that step's card.
    const sub = view.entries.find((e) => e.kind === "subagent");
    expect(sub).toBeDefined();
    const own = sub ? view.subagents[sub.id] : undefined;
    expect(own?.worker).toBe(true);
    expect(own?.node).toBe("review-code");
    expect(own?.prompt).toBe("Take it.");
    expect(own?.summary).toBe("LGTM");
    expect(said(own?.log)).toEqual([
      "tool_call:mcp__kodel__pipeline_take_step",
      "response:Reading the diff.",
      "tool_call:Bash",
    ]);
    // The coordinator's own words stay in the fork, not in a branch's card.
    expect(view.entries.map((e) => e.text)).toContain("Starting two workers.");
  });

  test("psjr_in_a_fork_the_step_is_read_from_codex_and_opencode_names_of_kodel_tools_too", () => {
    for (const name of ["kodel.pipeline_next_step", "kodel_pipeline_next_step"]) {
      const view = viewOf(FORK, [
        [2_200, { type: "turn.started", turn: 1, origin: "wake" }],
        [2_300, { type: "tool.started", turn: 1, tool: "k1", name, input: `{"run_id":"${RUN}"}` }],
        [
          2_400,
          {
            type: "tool.completed",
            turn: 1,
            tool: "k1",
            ok: true,
            output: `{"node":{"slug":"review-security","attempt":1}}`,
          },
        ],
        [3_000, { type: "message.completed", turn: 1, text: "Looking for secrets." }],
        [4_000, { type: "turn.completed", turn: 1, status: "ok" }],
      ]);
      expect(said(view.stepLogs[`${RUN}:review-security`]?.[0])).toContain(
        "response:Looking for secrets.",
      );
    }
  });

  test("psjr_a_steer_after_a_wake_turn_is_a_line_and_never_the_steps_instruction", () => {
    const view = viewOf(IMPL_OPEN, [
      // a wake turn writes no message of a person at its start
      [1_500, { type: "turn.started", turn: 1, origin: "wake" }],
      [2_000, { type: "message.completed", turn: 1, text: "Going on." }],
      [3_000, { type: "message.person", turn: 1, text: "Also update the docs." }],
      [4_000, { type: "turn.completed", turn: 1, status: "ok" }],
    ]);
    expect(said(view.stepLogs[`${RUN}:impl`]?.[0])).toEqual([
      "response:Going on.",
      "prompt:Also update the docs.",
    ]);
    expect(view.stepPrompts[`${RUN}:impl`] ?? []).not.toContain("Also update the docs.");
  });

  test("psjr_the_answer_to_a_steps_question_and_a_pause_are_lines_of_the_step", () => {
    const view = viewOf(
      [
        ...IMPL_OPEN,
        [
          2_500,
          "question_opened",
          {
            node: "impl",
            attempt: 1,
            question: "q1",
            from: "agent",
            questions: [
              {
                id: "db",
                question: "Which database?",
                options: [
                  { id: "pg", label: "Postgres" },
                  { id: "sq", label: "SQLite" },
                ],
                recommendation: "pg",
              },
              { id: "name", question: "Table name?", options: [], recommendation: "runs" },
            ],
          },
        ],
        [
          4_000,
          "question_answered",
          {
            node: "impl",
            attempt: 1,
            question: "q1",
            from: "agent",
            answers: [
              { question: "db", option: "sq", by: "person" },
              { question: "name", other: "jobs", by: "person" },
            ],
            reply: "Keep it small.",
          },
        ],
        [6_000, "run_paused", { reason: "consecutive", node: "impl" }],
        [7_000, "run_resumed", { reason: "consecutive", node: "impl" }],
      ],
      [
        [1_500, { type: "turn.started", turn: 1, origin: "start" }],
        [2_000, { type: "message.completed", turn: 1, text: "Asking." }],
        [3_000, { type: "turn.completed", turn: 1, status: "ok" }],
      ],
    );
    const notes = (view.stepLogs[`${RUN}:impl`]?.[0] ?? [])
      .filter((e) => e.kind === "note")
      .map((e) => [e.decision, e.text]);
    expect(notes).toEqual([
      ["question_answered", "Which database? — SQLite\nTable name? — jobs\nKeep it small."],
      ["run_paused", "consecutive"],
      ["run_resumed", ""],
    ]);
  });

  test("psjr_the_nodes_turn_on_a_step_left_open_is_a_mark_and_not_the_instruction", () => {
    const again = `Kodel run ${RUN}: step "impl" (attempt 1) is still open. Call pipeline_next_step with run_id ${RUN}.`;
    const view = viewOf(IMPL_OPEN, [
      [1_500, { type: "turn.started", turn: 1, origin: "start" }],
      [1_500, { type: "message.person", turn: 1, text: "Do the step." }],
      [2_000, { type: "message.completed", turn: 1, text: "Done, I think." }],
      [3_000, { type: "turn.completed", turn: 1, status: "ok" }],
      [4_000, { type: "turn.started", turn: 2, origin: "wake" }],
      [4_000, { type: "message.person", turn: 2, text: again }],
      [5_000, { type: "message.completed", turn: 2, text: "Handing it in." }],
      [6_000, { type: "turn.completed", turn: 2, status: "ok" }],
    ]);
    const log = view.stepLogs[`${RUN}:impl`]?.[0] ?? [];
    expect(
      log.map((e) => (e.kind === "note" ? `note:${e.decision}` : `${e.kind}:${e.text}`)),
    ).toEqual(["response:Done, I think.", "note:step_reminded", "response:Handing it in."]);
    expect(view.stepPrompts[`${RUN}:impl`] ?? []).not.toContain(again);
  });

  test("psjr_the_hosts_reminder_kept_as_kodels_words_is_a_mark_of_the_step", () => {
    const again = `Kodel run ${RUN}: step "impl" (attempt 1) is still open. Call pipeline_next_step.`;
    const view = viewOf(IMPL_OPEN, [
      [1_500, { type: "turn.started", turn: 1, origin: "start" }],
      [2_000, { type: "message.completed", turn: 1, text: "Stopping here." }],
      [3_000, { type: "turn.completed", turn: 1, status: "ok" }],
      [4_000, { type: "turn.started", turn: 2, origin: "wake" }],
      [4_000, { type: "message.kodel", turn: 2, text: again }],
      [5_000, { type: "message.completed", turn: 2, text: "Still waiting." }],
      [6_000, { type: "turn.completed", turn: 2, status: "ok" }],
    ]);
    const log = view.stepLogs[`${RUN}:impl`]?.[0] ?? [];
    expect(
      log.map((e) => (e.kind === "note" ? `note:${e.decision}` : `${e.kind}:${e.text}`)),
    ).toEqual(["response:Stopping here.", "note:step_reminded", "response:Still waiting."]);
  });

  test("psjr_named_step_reads_a_node_slug_or_the_node_an_answer_handed_out", () => {
    expect(namedStep(`{"run_id":"r","node_slug":"docs"}`)).toBe("docs");
    expect(namedStep(`{"node":{"slug":"review-code","attempt":2}}`)).toBe("review-code");
    expect(namedStep(`{"waiting":{"reason":"gate"}}`)).toBeUndefined();
    expect(namedStep(undefined)).toBeUndefined();
  });
});
