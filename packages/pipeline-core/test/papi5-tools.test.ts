/**
 * Plugin API 2, part 5: the `tools` field of a pipeline and its agent steps instead of the `mcp` block, `explicit`
 * tools, the closed list of implicit grants, the served names, and `push: true` on a step.
 */
import { describe, expect, test } from "bun:test";
import {
  allowanceOf,
  type ConnectorFacts,
  connectorPlan,
  evaluateToolAccess,
  KodelError,
  parsePipeline,
  parseSnapshot,
  parseToolEntry,
  stepAllowsPush,
  stepToolList,
  toolsOfStep,
  validatePipeline,
} from "../src";

const doc = (...lines: string[]) => `${lines.join("\n")}\n`;

function messages(text: string): string[] {
  const result = validatePipeline(text);
  return result.ok ? [] : result.issues.map((i) => i.message);
}

const one = (...stepLines: string[]) =>
  doc("name: d", "nodes:", "  - slug: a", "    kind: agent", "    prompt: x", ...stepLines);

// A wiki plugin with an explicit `delete_page`, an analyzer plugin whose `findings` is explicit, an MCP connector.
const FACTS: ConnectorFacts[] = [
  {
    id: "wiki",
    kind: "plugin",
    state: "ready",
    tools: ["search", "read_page", "delete_page"],
    grant: "all",
    explicit: ["delete_page"],
  },
  {
    id: "analyzer",
    kind: "plugin",
    state: "ready",
    tools: ["findings"],
    grant: "all",
    explicit: ["findings"],
  },
  {
    id: "github",
    kind: "mcp",
    state: "ready",
    tools: ["get_issue", "list_issues", "create_pull_request"],
    grant: "all",
  },
];

const tools = (list: Parameters<typeof evaluateToolAccess>[0], facts = FACTS) =>
  Object.fromEntries(connectorPlan(evaluateToolAccess(list, facts)).allowed);

describe("papi5 the tools field of a pipeline", () => {
  test("papi5_step_adds_to_the_pipelines_list_and_bang_star_starts_empty", () => {
    const spec = parsePipeline(
      doc(
        "name: d",
        'tools: ["wiki.*"]',
        "nodes:",
        "  - slug: plan",
        "    kind: agent",
        "    prompt: x",
        "  - slug: impl",
        "    kind: agent",
        "    prompt: x",
        '    tools: ["mcp.github.get_*", "!wiki.delete_*"]',
        "  - slug: review",
        "    kind: agent",
        "    prompt: x",
        '    tools: ["!*", { use: "mcp.playwright.*", optional: true }]',
        "  - slug: build",
        "    kind: command",
        "    command: make",
        "edges:",
        "  - { from: plan, to: impl }",
        "  - { from: impl, to: review }",
        "  - { from: review, to: build }",
        "  - { from: build, to: impl, when: failed }",
      ),
    );
    expect(spec.tools).toEqual(["wiki.*"]);
    expect(toolsOfStep(spec, "plan")).toEqual(["wiki.*"]);
    expect(toolsOfStep(spec, "impl")).toEqual(["wiki.*", "mcp.github.get_*", "!wiki.delete_*"]);
    expect(toolsOfStep(spec, "review")).toEqual([{ use: "mcp.playwright.*", optional: true }]);
    // A step no agent works through the tools gets nothing, whatever the pipeline lists.
    expect(toolsOfStep(spec, "build")).toEqual([]);
    expect(() => toolsOfStep(spec, "nope")).toThrow(KodelError);
  });

  test("papi5_an_agent_step_without_tools_anywhere_is_given_tools_implicitly", () => {
    const spec = parsePipeline(one());
    expect(spec.tools).toBeUndefined();
    expect(toolsOfStep(spec, "a")).toBeUndefined();
    expect(stepToolList(undefined, undefined)).toBeUndefined();
    expect(stepToolList([], undefined)).toEqual([]);
  });

  test("papi5_entries_are_checked_with_the_reason", () => {
    const all = (field: string) => messages(one(`    tools: ${field}`)).join("\n");
    expect(all('["wiki"]')).toContain("is not a tool");
    expect(all('["mcp.github"]')).toContain("mcp.<connector>.<tool>");
    expect(all('["Wiki.search"]')).toContain("is not an id of a plugin");
    expect(all('["kodel.pipeline_next_step"]')).toContain("always there");
    expect(all('["mcp.kodel.x"]')).toContain("always there");
    expect(all('["self.findings"]')).toContain("a word of kodel");
    expect(all('["wiki.a b"]')).toContain("a tool mask");
    expect(all('["wiki.search", "wiki.search"]')).toContain("listed twice");
    expect(all('["wiki.*", "!*"]')).toContain('"!*" comes first');
    expect(all('["!wiki.search"]')).toContain("removes nothing");
    expect(all('[{ use: "!wiki.search", optional: true }]')).toContain("optional does not apply");
    expect(all('[{ use: "*", optional: true }]')).toContain("optional does not apply");
    expect(all('[{ use: "wiki.*", url: x }]').length).toBeGreaterThan(0);
    expect(
      messages(
        doc("name: d", 'tools: ["!*"]', "nodes:", "  - { slug: a, kind: agent, prompt: x }"),
      ).join(),
    ).toContain("the pipeline's list starts empty");
    // A removal of what the pipeline gives is fine on a step.
    expect(
      messages(
        doc(
          "name: d",
          'tools: ["wiki.*"]',
          "nodes:",
          "  - slug: a",
          "    kind: agent",
          "    prompt: x",
          '    tools: ["!wiki.delete_*"]',
        ),
      ),
    ).toEqual([]);
  });

  test("papi5_tools_on_a_step_no_agent_works_is_refused", () => {
    const text = doc(
      "name: d",
      "nodes:",
      "  - slug: a",
      "    kind: command",
      "    command: make",
      '    tools: ["wiki.*"]',
    );
    expect(messages(text).join("\n")).toContain(
      "only a step an agent works through the tools takes tools",
    );
  });

  test("papi5_entry_grammar", () => {
    expect(parseToolEntry("weather.forecast")).toEqual({
      negate: false,
      optional: false,
      kind: "plugin",
      source: "weather",
      mask: "forecast",
    });
    expect(parseToolEntry({ use: "mcp.github.get_*", optional: true })).toEqual({
      negate: false,
      optional: true,
      kind: "mcp",
      source: "github",
      mask: "get_*",
    });
    expect(parseToolEntry("!wiki.delete_*")).toMatchObject({ negate: true, source: "wiki" });
    expect(parseToolEntry("!*")).toEqual({ negate: true, optional: false, all: true });
    // A tool of an MCP server may have dots in its name: only the connector's id ends at the first one.
    expect(parseToolEntry("mcp.files.read.text")).toMatchObject({
      source: "files",
      mask: "read.text",
    });
  });
});

describe("papi5 the mcp block is replaced", () => {
  test("papi5_new_text_with_mcp_is_an_error_with_a_hint", () => {
    const text = doc(
      "name: d",
      "mcp:",
      "  servers:",
      '    - { name: github, tools: ["get_*"] }',
      "    - { name: sentry, optional: true }",
      "nodes:",
      "  - slug: a",
      "    kind: agent",
      "    prompt: x",
      "    mcp: { inherit: false, servers: [{ name: playwright }] }",
    );
    const result = validatePipeline(text);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((i) => i.path.join("."))).toEqual(["mcp", "nodes.0.mcp"]);
    const [top, step] = result.issues.map((i) => i.message);
    expect(top).toContain("the mcp block is replaced by tools");
    expect(top).toContain('["mcp.github.get_*",{"use":"mcp.sentry.*","optional":true}]');
    expect(step).toContain('["!*","mcp.playwright.*"]');
    // One issue each: not an unknown key besides.
    expect(result.issues).toHaveLength(2);
    expect(result.issues[0]?.line).toBe(2);
  });

  test("papi5_step_mcp_with_replace_and_remove_reads_as_removals_first", () => {
    const step = messages(
      one(
        "    mcp:",
        "      servers: [{ name: github, tools: [create_*] }]",
        "      remove: [sentry]",
      ),
    )[0];
    expect(step).toContain('["!mcp.github.*","!mcp.sentry.*","mcp.github.create_*"]');
  });
});

describe("papi5 resolution", () => {
  test("papi5_explicit_is_never_given_implicitly", () => {
    // The implicit grant (a session with no pipeline, a manager, a step without tools): no explicit tool.
    expect(tools(undefined)).toEqual({
      wiki: ["search", "read_page"],
      github: ["get_issue", "list_issues", "create_pull_request"],
    });
    // The bare `*` names no plugin: the same.
    expect(tools(["*"])).toEqual(tools(undefined));
    // An implicit grant never blocks: a plugin with only explicit tools is dropped, not required.
    const plan = connectorPlan(evaluateToolAccess(undefined, FACTS));
    expect(plan.blocking).toEqual([]);
    expect(plan.dropped.map((a) => [a.name, a.status])).toEqual([["analyzer", "no_tools_match"]]);
  });

  test("papi5_explicit_is_given_by_exact_name_and_by_mask", () => {
    expect(tools(["analyzer.findings"])).toEqual({ analyzer: ["findings"] });
    expect(tools(["analyzer.*"])).toEqual({ analyzer: ["findings"] });
    expect(tools(["wiki.*"])).toEqual({ wiki: ["search", "read_page", "delete_page"] });
    expect(tools(["*", "analyzer.findings"])).toEqual({
      wiki: ["search", "read_page"],
      analyzer: ["findings"],
      github: ["get_issue", "list_issues", "create_pull_request"],
    });
  });

  test("papi5_entries_apply_in_order_and_bang_takes_out", () => {
    expect(tools(["wiki.*", "!wiki.delete_*"])).toEqual({ wiki: ["search", "read_page"] });
    expect(tools(["wiki.*", "!wiki.*", "wiki.search"])).toEqual({ wiki: ["search"] });
    expect(tools(["*", "!mcp.github.*"])).toEqual({ wiki: ["search", "read_page"] });
    expect(tools(["*", "!*", "mcp.github.get_*"])).toEqual({ github: ["get_issue"] });
    // Everything a named source matched, taken out again, is no reason to block.
    expect(connectorPlan(evaluateToolAccess(["wiki.*", "!wiki.*"], FACTS)).blocking).toEqual([]);
  });

  test("papi5_mcp_and_plugin_references_never_cross", () => {
    // `github.*` names a plugin; this node's github is an MCP server: not configured, and required.
    const access = evaluateToolAccess(["github.*", "mcp.wiki.*"], FACTS);
    expect(access.map((a) => [a.kind, a.name, a.status, a.required])).toEqual([
      ["plugin", "github", "not_configured", true],
      ["mcp", "wiki", "not_configured", true],
    ]);
  });

  test("papi5_optional_and_required", () => {
    const facts: ConnectorFacts[] = [
      ...FACTS,
      { id: "sentry", kind: "mcp", state: "needs_secret", tools: ["x"], grant: "all" },
    ];
    expect(
      connectorPlan(evaluateToolAccess([{ use: "mcp.sentry.*", optional: true }], facts)).dropped,
    ).toHaveLength(1);
    expect(
      connectorPlan(evaluateToolAccess(["mcp.sentry.*"], facts)).blocking.map((a) => a.status),
    ).toEqual(["needs_secret"]);
    // Named twice, once required: required.
    expect(
      evaluateToolAccess([{ use: "mcp.sentry.x", optional: true }, "mcp.sentry.*"], facts)[0]
        ?.required,
    ).toBe(true);
  });

  test("papi5_grant_bounds_what_a_list_reaches", () => {
    const facts: ConnectorFacts[] = [
      {
        id: "github",
        kind: "mcp",
        state: "ready",
        tools: ["get_issue", "delete_repo"],
        grant: ["get_*"],
      },
      { id: "linear", kind: "mcp", state: "ready", tools: ["get_issue"], grant: undefined },
    ];
    expect(tools(["mcp.github.*"], facts)).toEqual({ github: ["get_issue"] });
    // An ungranted source is never part of the implicit grant.
    expect(evaluateToolAccess(undefined, facts).map((a) => a.name)).toEqual(["github"]);
    expect(evaluateToolAccess(["mcp.linear.*"], facts)[0]?.status).toBe("not_granted");
  });

  test("papi5_allowance_is_per_list", () => {
    // One step's `!` never takes from another step.
    const allowed = allowanceOf([["wiki.search"], ["wiki.*", "!wiki.search"]], FACTS);
    expect(allowed.get("wiki")).toEqual(["search", "read_page", "delete_page"]);
  });
});

describe("papi5 push on a step", () => {
  test("papi5_push_true_is_kept_and_exposed", () => {
    const spec = parsePipeline(
      doc(
        "name: d",
        "nodes:",
        "  - slug: a",
        "    kind: agent",
        "    prompt: x",
        "    push: true",
        "  - slug: b",
        "    kind: command",
        "    command: make",
        "    push: false",
        "edges:",
        "  - { from: a, to: b }",
        "  - { from: b, to: a, when: failed }",
      ),
    );
    expect(spec.nodes[0]?.push).toBe(true);
    expect(spec.nodes[1]?.push).toBeUndefined();
    expect(spec.nodes[0]?.params).not.toHaveProperty("push");
    expect(stepAllowsPush(spec, "a")).toBe(true);
    expect(stepAllowsPush(spec, "b")).toBe(false);
    expect(stepAllowsPush(spec, "nope")).toBe(false);
  });

  test("papi5_push_must_be_a_boolean", () => {
    expect(messages(one("    push: yes please")).length).toBeGreaterThan(0);
  });
});

describe("papi5 a pipeline kept with a run", () => {
  test("papi5_kept_pipeline_with_mcp_cannot_be_read_and_says_so", () => {
    const kept = doc(
      "name: d",
      "mcp: { servers: [{ name: github }] }",
      "nodes:",
      "  - { slug: a, kind: agent, prompt: x }",
    );
    try {
      parseSnapshot(kept);
      throw new Error("read");
    } catch (e) {
      expect(e).toBeInstanceOf(KodelError);
      expect((e as KodelError).code).toBe("UNSUPPORTED_FORMAT");
      expect((e as KodelError).message).toContain("cannot read");
    }
    // Another problem of a kept pipeline stays what it is.
    const other = (() => {
      try {
        parseSnapshot(doc("name: d", "nodes:", "  - { slug: a, kind: nope }"));
      } catch (e) {
        return e as KodelError;
      }
    })();
    expect(other?.code).toBe("PIPELINE_INVALID");
  });

  test("papi5_kept_pipeline_with_tools_and_push_round_trips", () => {
    const text = doc(
      "name: d",
      'tools: ["wiki.*", { use: "mcp.github.get_*", optional: true }]',
      "nodes:",
      "  - slug: a",
      "    kind: agent",
      "    prompt: x",
      '    tools: ["!wiki.delete_*"]',
      "    push: true",
    );
    const spec = parseSnapshot(text);
    expect(spec).toEqual(parsePipeline(text));
    expect(spec.nodes[0]?.tools).toEqual(["!wiki.delete_*"]);
    expect(spec.nodes[0]?.push).toBe(true);
  });
});
