import { describe, expect, test } from "bun:test";
import {
  allowanceOf,
  CONNECTOR_ARGS_LIMIT,
  type ConnectorFacts,
  checkConnectorCall,
  connectorPlan,
  connectorsUnavailableError,
  cutConnectorText,
  describeAccess,
  evaluateToolAccess,
  KodelError,
  matchesMask,
  openAgentSteps,
  parseConnectorCall,
  parsePipeline,
  parseServedToolName,
  redactArgsByKey,
  servedToolName,
  servedToolNameProblem,
  toolListsOfPipeline,
} from "../src";

const doc = (...lines: string[]) => `${lines.join("\n")}\n`;

const PIPELINE = doc(
  "name: demo",
  "tools:",
  '  - "mcp.github.get_*"',
  '  - "mcp.github.list_*"',
  "  - { use: mcp.sentry.*, optional: true }",
  "nodes:",
  "  - slug: plan",
  "    kind: agent",
  "    prompt: plan {{task}}",
  "  - slug: impl",
  "    kind: agent",
  "    prompt: do it",
  '    tools: ["!*", "mcp.github.get_*", "mcp.github.create_pull_request"]',
  "  - slug: review",
  "    kind: agent",
  "    prompt: review",
  '    tools: ["!*", "mcp.github.create_pull_request_review"]',
  "  - slug: build",
  "    kind: command",
  "    command: make",
  "edges:",
  "  - { from: plan, to: impl }",
  "  - { from: impl, to: review }",
  "  - { from: review, to: build }",
  "  - { from: build, to: impl, when: failed }",
);

describe("yx58 masks", () => {
  test("yx58_mask_star_is_any_run_and_nothing_else_is_special", () => {
    expect(matchesMask("get_issue", "get_issue")).toBe(true);
    expect(matchesMask("get_*", "get_issue")).toBe(true);
    expect(matchesMask("get_*", "list_issues")).toBe(false);
    expect(matchesMask("*", "anything")).toBe(true);
    expect(matchesMask("*_issue", "get_issue")).toBe(true);
    expect(matchesMask("a*b*c", "a-x-b-y-c")).toBe(true);
    expect(matchesMask("a*b*c", "a-c")).toBe(false);
    expect(matchesMask("ab*ba", "aba")).toBe(false);
    expect(matchesMask("get.*", "get_x")).toBe(false);
    expect(matchesMask("Get_*", "get_x")).toBe(false);
  });

  test("papi5_served_name_limit_is_checked_not_cut_and_has_no_engine_prefix", () => {
    // mcp_github__ is 12 characters: 40 more make 52, the limit; the engine's own prefix is not counted.
    expect(servedToolNameProblem("mcp", "github", "get_issue")).toBeUndefined();
    expect(servedToolNameProblem("mcp", "github", "x".repeat(41))).toContain("at most 52");
    expect(servedToolNameProblem("mcp", "github", "x".repeat(40))).toBeUndefined();
    expect(servedToolNameProblem("plugin", "github", "x".repeat(44))).toBeUndefined();
    expect(servedToolNameProblem("mcp", "github", "get.issue")).toContain("characters");
  });
});

describe("yx58 access", () => {
  const facts: ConnectorFacts[] = [
    {
      id: "github",
      state: "ready",
      tools: ["get_issue", "list_issues", "create_pull_request", "delete_repo"],
      grant: ["get_*", "list_*", "create_pull_request"],
    },
    {
      id: "sentry",
      state: "needs_secret",
      tools: ["find_errors"],
      grant: "all",
      detail: "set SENTRY_TOKEN",
    },
    { id: "linear", state: "ready", tools: ["get_issue"], grant: undefined },
    { id: "empty", state: "ready", tools: ["a"], grant: ["b*"] },
  ];

  test("yx58_access_is_request_within_grant_within_approved", () => {
    const access = evaluateToolAccess(
      ["mcp.github.get_*", "mcp.github.delete_repo", "mcp.github.create_*"],
      facts,
    );
    // delete_repo was approved in the catalog but not granted: the pipeline cannot widen past the grant.
    expect(access).toEqual([
      {
        name: "github",
        kind: "mcp",
        required: true,
        status: "available",
        tools: ["get_issue", "create_pull_request"],
      },
    ]);
  });

  test("yx58_statuses_of_what_is_missing", () => {
    const access = evaluateToolAccess(
      [
        { use: "mcp.sentry.*", optional: true },
        "mcp.linear.*",
        "mcp.nowhere.*",
        "mcp.empty.*",
        "mcp.github.nothing_*",
      ],
      facts,
    );
    expect(access.map((a) => [a.name, a.status, a.required])).toEqual([
      ["sentry", "needs_secret", false],
      ["linear", "not_granted", true],
      ["nowhere", "not_configured", true],
      ["empty", "no_tools_match", true],
      ["github", "no_tools_match", true],
    ]);
    expect(access[0]?.detail).toBe("set SENTRY_TOKEN");
    const plan = connectorPlan(access);
    expect(plan.allowed.size).toBe(0);
    expect(plan.dropped.map((a) => a.name)).toEqual(["sentry"]);
    expect(plan.blocking.map((a) => a.name)).toEqual(["linear", "nowhere", "empty", "github"]);
    const error = connectorsUnavailableError(plan.blocking);
    expect(error.code).toBe("CONNECTOR_UNAVAILABLE");
    expect(error.message).toContain("linear is not granted to this project");
    expect(describeAccess(access[0] as never)).toBe(
      "sentry needs a secret that is not set (set SENTRY_TOKEN)",
    );
  });

  test("yx58_a_call_outside_the_step_is_refused_with_the_step", () => {
    const allowed = new Map([["github", ["get_issue"]]]);
    expect(() =>
      checkConnectorCall(allowed, { connector: "github", tool: "get_issue" }),
    ).not.toThrow();
    try {
      checkConnectorCall(allowed, { connector: "github", tool: "delete_repo", step: "plan" });
      throw new Error("not refused");
    } catch (e) {
      expect(e).toBeInstanceOf(KodelError);
      expect((e as KodelError).code).toBe("CONNECTOR_NOT_IN_STEP");
      expect((e as KodelError).message).toContain('step "plan"');
      expect((e as KodelError).message).toContain("get_issue");
    }
    expect(() => checkConnectorCall(allowed, { connector: "sentry", tool: "x" })).toThrow(
      "not available to this session",
    );
  });

  test("papi5_session_set_is_the_union_of_the_steps", () => {
    const spec = parsePipeline(PIPELINE);
    const all: ConnectorFacts[] = [
      {
        id: "github",
        state: "ready",
        tools: ["get_issue", "list_issues", "create_pull_request", "create_pull_request_review"],
        grant: "all",
      },
      { id: "sentry", state: "ready", tools: ["find_errors"], grant: "all" },
    ];
    const union = allowanceOf(toolListsOfPipeline(spec), all);
    expect(union.get("github")).toEqual([
      "get_issue",
      "list_issues",
      "create_pull_request",
      "create_pull_request_review",
    ]);
    expect(union.get("sentry")).toEqual(["find_errors"]);
  });
});

describe("yx58 the record of a call", () => {
  test("yx58_arguments_are_redacted_by_key_name", () => {
    expect(
      redactArgsByKey({
        query: "bug",
        api_key: "abc",
        nested: { Authorization: "Bearer x", deep: [{ password: "p", ok: 1 }] },
        headers: { a: "b" },
        tokens_used: 3,
      }),
    ).toEqual({
      query: "bug",
      api_key: "***",
      nested: { Authorization: "***", deep: [{ password: "***", ok: 1 }] },
      headers: "***",
      tokens_used: 3,
    });
    // Past the depth limit an object is dropped whole rather than kept unread.
    const deep = { a: { b: { c: { d: { e: { f: { secret_ish: 1 } } } } } } };
    expect(JSON.stringify(redactArgsByKey(deep))).toContain('"***"');
  });

  test("yx58_record_codec_reads_its_format_and_refuses_another", () => {
    const record = {
      v: 1,
      at: "2026-12-07T10:00:00.000Z",
      connector: "github",
      tool: "get_issue",
      run: "r_0mwq8k2x1_a7fd",
      node_slug: "plan",
      attempt: 1,
      status: "ok",
      duration_ms: 12,
      args: '{"number":1}',
      result: { bytes: 10, excerpt: "{}" },
    };
    expect(parseConnectorCall(record)).toEqual(record as never);
    expect(() => parseConnectorCall({ ...record, v: 2 })).toThrow("cannot read");
    expect(() => parseConnectorCall({ ...record, extra: 1 })).toThrow("malformed");
  });

  test("yx58_long_text_is_cut_with_a_marker", () => {
    const cut = cutConnectorText("x".repeat(CONNECTOR_ARGS_LIMIT + 5), CONNECTOR_ARGS_LIMIT);
    expect(cut.truncated).toBe(true);
    expect(cut.text.endsWith("…[truncated 5 chars]")).toBe(true);
    expect(cutConnectorText("short", 10)).toEqual({ text: "short", truncated: false });
  });
});

describe("yx58 serving through kodel's server", () => {
  test("papi5_served_names_split_back_by_kind", () => {
    expect(servedToolName("mcp", "github", "get__weird")).toBe("mcp_github__get__weird");
    expect(servedToolName("plugin", "weather", "forecast")).toBe("weather__forecast");
    expect(parseServedToolName("mcp_github__get__weird")).toEqual({
      kind: "mcp",
      source: "github",
      tool: "get__weird",
    });
    expect(parseServedToolName("weather__forecast")).toEqual({
      kind: "plugin",
      source: "weather",
      tool: "forecast",
    });
    expect(parseServedToolName("pipeline_next_step")).toBeUndefined();
    expect(parseServedToolName("Bad__x")).toBeUndefined();
  });

  test("yx58_open_steps_are_the_agent_steps_being_worked", () => {
    const spec = parsePipeline(PIPELINE);
    const nodes = {
      plan: { status: "passed" },
      impl: { status: "rework" },
      review: { status: "running" },
      build: { status: "running" },
    };
    expect(openAgentSteps(spec, nodes)).toEqual(["impl", "review"]);
    expect(openAgentSteps(spec, { plan: { status: "waiting" } })).toEqual([]);
  });

  test("yx58_allowance_never_lends_one_steps_masks_to_another", () => {
    const facts = [
      {
        id: "github",
        state: "ready" as const,
        tools: ["get_issue", "create_pull_request"],
        grant: "all" as const,
      },
    ];
    const allowed = allowanceOf([["mcp.github.get_*"], ["mcp.github.create_*"], []], facts);
    expect(allowed.get("github")).toEqual(["get_issue", "create_pull_request"]);
    expect(allowanceOf([["mcp.github.get_*"]], facts).get("github")).toEqual(["get_issue"]);
  });
});
