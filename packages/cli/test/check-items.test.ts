/**
 * The checks of a step as its card shows them (TASK-S8RK, step 0): the list built from the journal, where the run is
 * now and the pipeline (the checks ahead, the ones its kind adds), carried on the run's feed and on the gate page, and
 * the node's route that gives one check's whole output. Built from fixture records: no run is started.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  JournalRecord,
  NodeSpec,
  PipelineSpec,
  RunState,
  Visit,
} from "@kodel-ai/pipeline-core";
import type { CheckItem, RunStep, RunView } from "@kodel-ai/run-feed";
import { cardMeta, isAccepted, railOf } from "../../ui/src/task-feed-model";
import {
  checkIndexOf,
  lastReviewRounds,
  readCheckOutput,
  reviewKey,
  stepChecks,
} from "../src/check-items";
import { stripAnsi } from "../src/tui/ansi";
import { checkItemLines } from "../src/tui/check-lines";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebApi } from "../src/web/handler";
import { buildRunFeed } from "../src/web/run-feed";
import { at, sourceOf } from "./web-source";

const RUN = "r_0mwwhh8jl_s8rk";
const T0 = Date.UTC(2026, 11, 17, 12, 0, 0);
const HOST = "127.0.0.1:4317";
const SECRET = "sk-ant-abcdefghijklmnopqrstuvwxyz0123";

const node = (
  slug: string,
  kind: string,
  params: Record<string, unknown>,
  checks: NodeSpec["checks"] = [],
): NodeSpec => ({
  slug,
  kind,
  max_consecutive_failures: 3,
  max_attempts: 10,
  on_fail: "failed",
  checks,
  params,
});

/** `impl`: an agent with a diff, a command and a review judged in rounds; `build`: a command step. */
const SPEC: PipelineSpec = {
  version: "1",
  name: "dev",
  entry: "impl",
  nodes: [
    node("impl", "agent", { prompt: "Do it." }, [
      { kind: "diff", on_fail: "failed", params: { paths: ["packages/**"] } },
      { kind: "command", on_fail: "failed", params: { command: "bun test" } },
      { kind: "agent", on_fail: "failed", params: { prompt: "Review.", model: "opus" } },
    ]),
    node("build", "command", { command: "bun run build" }),
  ],
  edges: [{ from: "impl", to: "build", when: "passed" }],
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

const TEST_REF = "artifacts/impl-1-check-1.txt";
const BUILD_REF = "artifacts/build-1-command.txt";

/**
 * impl#1: the diff passed, the tests failed, the review did not run. impl#2: both passed, the review's first round
 * found two issues. impl#3: the diff and the tests passed, the review's second round runs.
 */
const ROWS: [number, string, Record<string, unknown>][] = [
  [0, "run_started", { run: RUN, task: "Retry on 502" }],
  [1_000, "node_entered", { node: "impl", attempt: 1 }],
  [60_000, "agent_completed", { node: "impl", attempt: 1, summary: "Done." }],
  [
    60_400,
    "check_finished",
    {
      node: "impl",
      attempt: 1,
      index: 0,
      kind: "diff",
      check_id: "impl/diff#1",
      passed: true,
      duration_ms: 400,
    },
  ],
  [
    101_400,
    "check_finished",
    {
      node: "impl",
      attempt: 1,
      index: 1,
      kind: "command",
      check_id: "impl/command#1",
      passed: false,
      exit: 1,
      duration_ms: 41_000,
      command: "bun test",
      output: { ref: TEST_REF, bytes: 52, truncated: false },
      reason: "1 failed: retries 3 times on 502",
    },
  ],
  [
    101_400,
    "node_finished",
    { node: "impl", attempt: 1, outcome: "failed", status: "failed", source: "check:command" },
  ],
  [102_000, "node_entered", { node: "impl", attempt: 2, rework: true }],
  [150_000, "agent_completed", { node: "impl", attempt: 2 }],
  [
    150_300,
    "check_finished",
    { node: "impl", attempt: 2, index: 0, kind: "diff", passed: true, duration_ms: 300 },
  ],
  [
    170_000,
    "check_finished",
    { node: "impl", attempt: 2, index: 1, kind: "command", passed: true, duration_ms: 19_700 },
  ],
  [
    250_000,
    "check_finished",
    {
      node: "impl",
      attempt: 2,
      index: 2,
      kind: "agent",
      check_id: "impl/agent#1",
      passed: false,
      duration_ms: 80_000,
      reason: "status.ts:88 prints the header",
      usage: { usd: 0.21, input: 9_000, output: 1_000 },
    },
  ],
  [
    250_000,
    "check_round",
    { node: "impl", attempt: 2, check_id: "impl/agent#1", round: 1, passed: false, findings: 2 },
  ],
  [
    250_000,
    "node_finished",
    { node: "impl", attempt: 2, outcome: "round_failed", status: "failed" },
  ],
  [251_000, "node_entered", { node: "impl", attempt: 3, rework: true }],
  [300_000, "agent_completed", { node: "impl", attempt: 3 }],
  [
    300_200,
    "check_finished",
    { node: "impl", attempt: 3, index: 0, kind: "diff", passed: true, duration_ms: 200 },
  ],
  [
    320_000,
    "check_finished",
    { node: "impl", attempt: 3, index: 1, kind: "command", passed: true, duration_ms: 19_800 },
  ],
];

const visit = (over: Partial<Visit>): Visit =>
  ({
    node: "impl",
    attempt: 3,
    visitId: 1,
    phase: "checks",
    checkIndex: 2,
    restarts: 0,
    startedAt: T0 + 251_000,
    ...over,
  }) as Visit;

const stateOf = (over: Partial<RunState> = {}): RunState =>
  ({
    v: 3,
    runId: RUN,
    epoch: 1,
    task: "Retry on 502",
    specHash: "h",
    status: "running",
    startedAt: T0,
    nodes: {},
    active: [visit({})],
    trail: [],
    pauses: [],
    nextVisitId: 2,
    seq: ROWS.length,
    ...over,
  }) as RunState;

const OUTPUTS = new Map([
  [TEST_REF, "  ✗ retries 3 times on 502\n    Expected: 3\n    Received: 4\n 1 fail"],
  [BUILD_REF, `built dist/kodel.js\ntoken ${SECRET}`],
]);

const pick = (items: CheckItem[] | undefined) =>
  (items ?? []).map((c) => ({ id: c.id, status: c.status }));

describe("s8rk the checks of a step", () => {
  test("s8rk_step_checks_from_journal", () => {
    const now = T0 + 380_000;
    const all = stepChecks({
      spec: SPEC,
      journal: journalOf(ROWS),
      state: stateOf(),
      outputs: OUTPUTS,
      now,
    });

    // The first attempt: the tests failed, the review never ran.
    const first = all.get("impl:1");
    expect(pick(first)).toEqual([
      { id: "impl/diff#1", status: "passed" },
      { id: "impl/command#1", status: "failed" },
      { id: "impl/agent#1", status: "not_run" },
    ]);
    const failed = first?.[1];
    expect(failed).toMatchObject({
      label: "Command",
      what: "bun test",
      exitCode: 1,
      durationMs: 41_000,
      reason: "1 failed: retries 3 times on 502",
      output: { bytes: 52, truncated: false },
    });
    expect(failed?.outputTail).toContain("Received: 4");
    expect(first?.[2]?.reason).toBe("A previous check failed");

    // The second: the review's first round failed, with what the reviewer used.
    const second = all.get("impl:2");
    expect(pick(second)).toEqual([
      { id: "impl/diff#1", status: "passed" },
      { id: "impl/command#1", status: "passed" },
      { id: "impl/agent#1", status: "failed" },
    ]);
    expect(second?.[2]).toMatchObject({
      label: "Review",
      what: "agent · opus",
      usage: { tokens: 10_000, costUsd: 0.21 },
      rounds: { current: 1, max: 3, history: [{ round: 1, passed: false, findings: 2 }] },
    });

    // The third runs the review's second round now: the rounds before it are its history.
    const third = all.get("impl:3");
    expect(pick(third)).toEqual([
      { id: "impl/diff#1", status: "passed" },
      { id: "impl/command#1", status: "passed" },
      { id: "impl/agent#1", status: "running" },
    ]);
    expect(third?.[2]).toMatchObject({
      durationMs: 60_000,
      startedAt: new Date(T0 + 320_000).toISOString(),
      rounds: { current: 2, max: 3, history: [{ round: 1, passed: false, findings: 2 }] },
    });
  });

  test("g31_a_failed_check_a_person_accepted_is_not_a_pass_and_keeps_its_reason", () => {
    const ask = (option: string, more: object = {}): typeof ROWS => [
      ...ROWS,
      [
        400_000,
        "check_finished",
        {
          node: "impl",
          attempt: 3,
          index: 2,
          kind: "agent",
          check_id: "impl/agent#1",
          passed: false,
          reason: "the pull request is not current",
        },
      ],
      [
        400_000,
        "question_opened",
        { node: "impl", attempt: 3, question: "q1", from: "engine", check_id: "impl/agent#1" },
      ],
      [
        410_000,
        "question_answered",
        {
          node: "impl",
          attempt: 3,
          question: "q1",
          from: "engine",
          answers: [{ question: "Q-1", option }],
          ...more,
        },
      ],
      [410_000, "node_finished", { node: "impl", attempt: 3, outcome: "passed", status: "passed" }],
    ];
    const last = (option: string, more: object = {}) =>
      stepChecks({
        spec: SPEC,
        journal: journalOf(ask(option, more)),
        state: stateOf({ status: "completed", active: [] }),
      }).get("impl:3") ?? [];
    expect(last("accept")[2]).toMatchObject({
      status: "overridden",
      reason: "Accepted by a person: the pull request is not current",
    });
    expect(last("accept", { decided_by: "agent" })[2]?.reason).toBe(
      "Accepted by an agent: the pull request is not current",
    );
    expect(last("round")[2]?.status).toBe("failed");

    const step = (checks: CheckItem[], over: Partial<RunStep> = {}) =>
      ({ slug: "impl", attempt: 3, status: "passed", checks, ...over }) as RunStep;
    const railMeta = (s: RunStep) =>
      railOf({ status: "completed", steps: [s] } as unknown as RunView, 0)[0]?.meta;
    const accepted = step(last("accept"));
    expect(isAccepted(accepted)).toBe(true);
    expect(cardMeta(accepted, 0)[0]?.text).toBe("Accepted");
    expect(railMeta(accepted)).toBe("Accepted");
    // A step that failed after all, and one whose checks passed, are what they were.
    expect(isAccepted(step(last("accept"), { status: "failed" }))).toBe(false);
    expect(isAccepted(step(last("accept").slice(0, 2)))).toBe(false);
    expect(railMeta(step(last("accept").slice(0, 2)))).not.toContain("Accepted");
  });

  test("s8rk_step_checks_ahead_accepted_and_command_step", () => {
    // impl#3 is back with the agent: every check is ahead of it.
    const working = stepChecks({
      spec: SPEC,
      journal: journalOf(ROWS.slice(0, 15)),
      state: stateOf({ active: [visit({ phase: "agent", checkIndex: 0 })] }),
    });
    expect(pick(working.get("impl:3")).map((c) => c.status)).toEqual(["next", "next", "next"]);

    // A person accepted the review when its rounds ran out; then the build ran and printed.
    const rows: typeof ROWS = [
      ...ROWS,
      [
        330_000,
        "check_round",
        { node: "impl", attempt: 3, check_id: "impl/agent#1", round: 3, accepted_by_person: true },
      ],
      [330_000, "node_finished", { node: "impl", attempt: 3, outcome: "passed", status: "passed" }],
      [331_000, "node_entered", { node: "build", attempt: 1 }],
      [
        362_000,
        "command_finished",
        {
          node: "build",
          attempt: 1,
          passed: true,
          exit: 0,
          duration_ms: 31_000,
          output: { ref: BUILD_REF, bytes: 40, truncated: false },
        },
      ],
      [
        362_000,
        "node_finished",
        { node: "build", attempt: 1, outcome: "passed", status: "passed" },
      ],
    ];
    const done = stepChecks({
      spec: SPEC,
      journal: journalOf(rows),
      state: stateOf({ status: "completed", active: [] }),
      outputs: OUTPUTS,
    });
    expect(done.get("impl:3")?.[2]?.status).toBe("overridden");
    const build = done.get("build:1");
    expect(build).toHaveLength(1);
    expect(build?.[0]).toMatchObject({
      id: "build/command",
      index: -1,
      kind: "step",
      what: "bun run build",
      status: "passed",
      exitCode: 0,
      durationMs: 31_000,
    });

    // A run stopped while the build ran: its command did not run to an end.
    const stopped = stepChecks({
      spec: SPEC,
      journal: journalOf(rows.slice(0, rows.length - 2)),
      state: stateOf({ status: "canceled", active: [] }),
    });
    expect(stopped.get("build:1")?.[0]?.status).toBe("not_run");
  });

  test("s8rk_step_checks_on_the_feed_and_as_text", () => {
    const { answer } = buildRunFeed({
      runId: RUN,
      project: "demo",
      state: stateOf(),
      journal: journalOf(ROWS),
      spec: SPEC,
      outputs: OUTPUTS,
      records: [],
      now: T0 + 380_000,
    });
    const steps = answer.run.steps.filter((s) => s.slug === "impl");
    expect(steps.map((s) => s.checks?.map((c) => c.status))).toEqual([
      ["passed", "failed", "not_run"],
      ["passed", "passed", "failed"],
      ["passed", "passed", "running"],
    ]);

    const text = checkItemLines(steps[0]?.checks ?? [], 80).map(stripAnsi);
    expect(text[0]).toContain("✓ Diff · packages/**");
    expect(text[0]).toContain("Passed");
    expect(text).toContain("  ✗ Command · bun test · 41 s Failed");
    expect(text.some((l) => l.includes("Received: 4"))).toBe(true);
    expect(text.at(-2)).toContain("Review");
    expect(text.at(-2)).toContain("Skipped");
    expect(text.at(-1)).toContain("A previous check failed");
  });
});

// ── the route of a check's output ───────────────────────────────────────────

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-check-output-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function paired(api: WebApi) {
  const devices = new DeviceStore(join(dir, "web"));
  const handler = createHandler({
    source: sourceOf([{ api }]),
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: () => undefined,
  });
  const { code } = await devices.createPairing();
  const answer = await handler.handle({
    method: "POST",
    path: "/v1/pair",
    query: new URLSearchParams(),
    headers: { host: HOST, origin: `http://${HOST}`, "content-type": "application/json" },
    body: JSON.stringify({ code, name: "phone" }),
    ip: "127.0.0.1",
  });
  const cookie = (answer.headers["set-cookie"] ?? "").split(";")[0] ?? "";
  return (path: string, who = cookie) =>
    handler.handle({
      method: "GET",
      path: at(api.project, path),
      query: new URLSearchParams(),
      headers: { host: HOST, ...(who === "" ? {} : { cookie: who }) },
      ip: "127.0.0.1",
    });
}

describe("s8rk e2e fixes of the check card", () => {
  test("s8rk_e2e_overridden_check_reads_overridden_not_failed", () => {
    // impl#1's tests failed; at the pause a person overrode them, and the attempt was checked again without them.
    const rows: typeof ROWS = [
      ...ROWS.slice(0, 5),
      [
        102_000,
        "check_overridden",
        {
          node: "impl",
          attempt: 1,
          index: 1,
          kind: "command",
          check_id: "impl/command#1",
          reason: "flaky on CI",
          at: "pause",
          pause: "consecutive",
        },
      ],
      [
        102_100,
        "check_passed_over",
        { node: "impl", attempt: 1, index: 1, check_id: "impl/command#1", overridden: true },
      ],
      [
        103_000,
        "check_finished",
        {
          node: "impl",
          attempt: 1,
          index: 2,
          kind: "agent",
          check_id: "impl/agent#1",
          passed: true,
        },
      ],
      [103_000, "node_finished", { node: "impl", attempt: 1, outcome: "passed", status: "passed" }],
    ];
    const items = stepChecks({
      spec: SPEC,
      journal: journalOf(rows),
      state: stateOf({ status: "completed", active: [] }),
    });
    const tests = items.get("impl:1")?.[1];
    expect(tests?.status).toBe("overridden");
    expect(tests?.reason).toBe("Overridden: flaky on CI");
    // What it printed when it failed stays on the card.
    expect(tests?.command).toBe("bun test");
    expect(pick(items.get("impl:1")).map((c) => c.status)).toEqual([
      "passed",
      "overridden",
      "passed",
    ]);
  });

  test("s8rk_e2e_review_card_carries_the_last_round_findings", () => {
    const journal = journalOf(ROWS);
    const rounds = lastReviewRounds(journal);
    expect(rounds).toEqual([{ node: "impl", attempt: 2, index: 2, round: 1 }]);
    const reviews = new Map([
      [
        reviewKey("impl", 2, 2, 1),
        [
          {
            id: "F1.1",
            severity: "major",
            location: "status.ts:88",
            description: "prints the header",
          },
          { id: "F1.2", severity: "info", description: "naming" },
          { id: "F1.3", severity: "minor" },
        ],
      ],
    ]);
    const items = stepChecks({ spec: SPEC, journal, state: stateOf(), reviews });
    expect(items.get("impl:2")?.[2]?.findings).toEqual([
      { id: "F1.1", severity: "major", location: "status.ts:88", description: "prints the header" },
      { id: "F1.2", severity: "info", description: "naming" },
    ]);
    // An attempt whose review did not run carries none.
    expect(items.get("impl:1")?.[2]?.findings).toBeUndefined();
  });
});

describe("s8rk the node's route of a check's output", () => {
  test("s8rk_check_output_route", async () => {
    const journal = journalOf([
      ...ROWS,
      [331_000, "node_entered", { node: "build", attempt: 1 }],
      [
        362_000,
        "command_finished",
        {
          node: "build",
          attempt: 1,
          passed: true,
          exit: 0,
          output: { ref: BUILD_REF, bytes: 40, truncated: false },
        },
      ],
    ]);
    const runs = new Map([
      [
        RUN,
        {
          journal: async () => journal,
          keptOutput: async (ref: string) => OUTPUTS.get(ref),
        },
      ],
    ]);
    const api: WebApi = {
      ...(await demoApi(Date.now())),
      source: "project",
      checkOutput: async (runId, node, attempt, index) => {
        const run = runs.get(runId);
        return run ? readCheckOutput(run, node, attempt, index) : undefined;
      },
    };
    const get = await paired(api);

    const check = await get(`/runs/${RUN}/checks/impl/1/1/output`);
    expect(check.status).toBe(200);
    expect(JSON.parse(String(check.body))).toEqual({
      ok: true,
      output: { text: OUTPUTS.get(TEST_REF), bytes: 52, truncated: false },
    });
    // A command step's own command, redacted like the rest of the run.
    const build = await get(`/runs/${RUN}/checks/build/1/command/output`);
    expect(build.status).toBe(200);
    expect(String(build.body)).not.toContain(SECRET);
    expect(String(build.body)).toContain("[REDACTED:api-key]");

    // A check that kept nothing, another attempt, another run: nothing to give.
    expect((await get(`/runs/${RUN}/checks/impl/1/0/output`)).status).toBe(404);
    expect((await get(`/runs/${RUN}/checks/impl/9/1/output`)).status).toBe(404);
    expect((await get("/runs/r_0mwwhh8jl_none/checks/impl/1/1/output")).status).toBe(404);
    // An index or an attempt that is none.
    expect((await get(`/runs/${RUN}/checks/impl/1/x/output`)).status).toBe(400);
    expect((await get(`/runs/${RUN}/checks/impl/1/-1/output`)).status).toBe(400);
    expect((await get(`/runs/${RUN}/checks/impl/0/1/output`)).status).toBe(400);
    // A caller that is not paired.
    expect((await get(`/runs/${RUN}/checks/impl/1/1/output`, "")).status).toBe(401);
    expect(checkIndexOf("command")).toBe("command");
    expect(checkIndexOf("01")).toBeUndefined();
  });
});
