/**
 * The slice of plugin api part 10 the GitHub plugin needs (part 13), the pure part: which views of plugins a run's card
 * shows, the pull requests a plugin's tools answered as the journal keeps them (bounded, and only a tool's answer),
 * what CI says of a head, and the code host contract 2 (`updatePr`, a title and a review in a pull request).
 */
import { describe, expect, test } from "bun:test";
import {
  type CheckRun,
  CODE_CONTRACT,
  CODE_METHODS,
  decide,
  defaultRegistry,
  PLUGIN_RESULT_MAX,
  type PullRequest,
  parsePipeline,
  type RunState,
  readPullRequest,
  redactRunEvent,
} from "../src";
import {
  ciSummaryOf,
  journaledPullRequests,
  liveCard,
  parseManifest,
  runSectionViews,
  safeLink,
  withPluginKinds,
} from "../src/plugins";

const github = parseManifest(
  JSON.stringify({
    id: "github",
    version: "0.1.0",
    api: 1,
    entry: "plugin.ts",
    tools: [
      {
        name: "pr_open",
        explicit: true,
        description: "Open it.",
        input: { type: "object", properties: {} },
      },
    ],
    steps: [{ name: "pr", base: "agent", tools: ["self.pr_open"] }],
    ui: {
      kit: 1,
      views: [
        {
          id: "pr",
          placement: "run.section",
          title: "Pull requests",
          when: { step_kinds: ["github.pr"] },
          block: "pull_request",
        },
        { id: "later", placement: "step.card", block: "pull_request" },
        { id: "frame", placement: "run.section", title: "Frame", html: "ui/x.html" },
        { id: "odd", placement: "run.section", title: "Odd", block: "chart" },
      ],
    },
  }),
  { bundled: true },
);

const SHA = "a".repeat(40);
const pr = (extra: Partial<PullRequest> = {}): PullRequest => ({
  number: 7,
  url: "https://github.com/acme/app/pull/7",
  head_sha: SHA,
  head_ref: "kodel/r-1",
  base_ref: "main",
  draft: false,
  state: "open",
  mergeable: true,
  ...extra,
});
const check = (name: string, extra: Partial<CheckRun> = {}): CheckRun => ({
  id: name,
  name,
  status: "completed",
  conclusion: "success",
  required: false,
  ...extra,
});

describe("papi13 views of a run's card", () => {
  test("papi13_a_section_is_shown_for_a_run_with_the_plugins_step", () => {
    expect(runSectionViews([github], ["agent", "github.pr"]).map((v) => v.view.id)).toEqual(["pr"]);
    // A step card, an html frame (part 10) and a block this kodel does not draw are not shown.
    expect(runSectionViews([github], ["agent"])).toEqual([]);
  });

  test("papi13_journaled_pull_requests_are_of_the_plugin_and_its_tools_only", () => {
    const answer = (extra: Record<string, unknown> = {}) => ({
      pull_request: {
        repo: "acme/app",
        host: "github.com",
        number: 7,
        url: "https://github.com/acme/app/pull/7",
        state: "open",
        draft: true,
        ...extra,
      },
    });
    const cards = journaledPullRequests(
      [
        { event: "plugin_call", plugin: "github", call: "tool", ok: true, result: answer() },
        {
          event: "plugin_call",
          plugin: "other",
          call: "tool",
          ok: true,
          result: answer({ number: 8 }),
        },
        {
          event: "plugin_call",
          plugin: "github",
          call: "tool",
          ok: false,
          result: answer({ number: 9 }),
        },
        // not an https link, not owner/name: not a pull request the card shows
        {
          event: "plugin_call",
          plugin: "github",
          call: "tool",
          ok: true,
          result: answer({ number: 10, url: "javascript:alert(1)" }),
        },
        {
          event: "plugin_call",
          plugin: "github",
          call: "tool",
          ok: true,
          result: answer({ number: 11, repo: "../x" }),
        },
        {
          event: "plugin_call",
          plugin: "github",
          call: "tool",
          ok: true,
          result: answer({ title: "Add X", draft: false }),
        },
      ],
      "github",
    );
    expect(cards).toEqual([
      {
        repo: "acme/app",
        host: "github.com",
        number: 7,
        url: "https://github.com/acme/app/pull/7",
        title: "Add X",
        state: "open",
        ci: { state: "unknown", total: 0, failing: [], pending: 0 },
        live: false,
      },
    ]);
  });

  test("papi13_ci_summary_names_the_failing_checks", () => {
    expect(ciSummaryOf([]).state).toBe("none");
    expect(ciSummaryOf([check("a"), check("b", { conclusion: "skipped" })]).state).toBe("passing");
    expect(
      ciSummaryOf([check("a"), check("b", { status: "in_progress", conclusion: undefined })]),
    ).toMatchObject({
      state: "pending",
      pending: 1,
    });
    expect(
      ciSummaryOf([
        check("a", { status: "in_progress", conclusion: undefined }),
        check("test", { conclusion: "failure", required: true, url: "https://x/1" }),
      ]),
    ).toEqual({
      state: "failing",
      total: 2,
      failing: [{ name: "test", url: "https://x/1", required: true }],
      // Only the required checks count, as for ci_green: the one still going is not.
      pending: 0,
    });
  });

  test("papi13_a_live_card_takes_the_hosts_state_review_and_ci", () => {
    const [card] = journaledPullRequests(
      [
        {
          event: "plugin_call",
          plugin: "github",
          call: "tool",
          ok: true,
          result: {
            pull_request: {
              repo: "acme/app",
              host: "github.com",
              number: 7,
              url: "https://github.com/acme/app/pull/7",
              state: "open",
              draft: true,
            },
          },
        },
      ],
      "github",
    );
    if (card === undefined) throw new Error("no card");
    const merged = liveCard(card, pr({ state: "merged", title: "Add X", review: "approved" }), {
      checks: [check("a")],
      required_known: true,
    });
    expect(merged).toMatchObject({
      state: "merged",
      title: "Add X",
      review: "approved",
      live: true,
      ci: { state: "passing" },
    });
    expect(liveCard(card, pr({ draft: true }), undefined)).toMatchObject({
      state: "draft",
      ci: { state: "unknown" },
    });
  });
});

describe("papi13 review fixes of the card", () => {
  test("papi13_links_are_http_or_https_only", () => {
    const summary = ciSummaryOf([
      check("evil", { conclusion: "failure", url: "javascript:alert(1)" }),
      check("ok", { conclusion: "failure", url: "https://github.com/acme/app/runs/2" }),
    ]);
    expect(summary.failing.map((f) => f.url)).toEqual([
      undefined,
      "https://github.com/acme/app/runs/2",
    ]);
    expect(safeLink("data:text/html,x")).toBeUndefined();
    expect(safeLink("https://github.com/x")).toBe("https://github.com/x");
    const [card] = journaledPullRequests(
      [
        {
          event: "plugin_call",
          plugin: "github",
          call: "tool",
          ok: true,
          result: {
            pull_request: {
              repo: "acme/app",
              host: "github.com",
              number: 7,
              url: "https://github.com/acme/app/pull/7",
            },
          },
        },
      ],
      "github",
    );
    if (card === undefined) throw new Error("no card");
    expect(liveCard(card, pr({ url: "javascript:alert(1)" }), undefined).url).toBe(card.url);
  });

  test("papi13_a_later_answer_that_leaves_out_review_and_title_drops_them", () => {
    const answer = (extra: Record<string, unknown>) => ({
      event: "plugin_call",
      plugin: "github",
      call: "tool",
      ok: true,
      result: {
        pull_request: {
          repo: "acme/app",
          host: "github.com",
          number: 7,
          url: "https://github.com/acme/app/pull/7",
          ...extra,
        },
      },
    });
    const cards = journaledPullRequests(
      [answer({ title: "Old", review: "approved" }), answer({ state: "open" })],
      "github",
    );
    expect(cards[0]?.title).toBeUndefined();
    expect(cards[0]?.review).toBeUndefined();
  });

  test("papi13_ci_counts_the_required_checks_as_ci_green_does", () => {
    const optionalRed = ciSummaryOf([
      check("test", { required: true }),
      check("docs", { conclusion: "failure", required: false }),
    ]);
    expect(optionalRed.state).toBe("passing");
    expect(optionalRed.failing).toEqual([{ name: "docs", required: false }]);
    // A branch that requires nothing counts every check.
    expect(ciSummaryOf([check("docs", { conclusion: "failure" })]).state).toBe("failing");
    // A host that cannot say which are required: every check counts.
    expect(
      ciSummaryOf(
        [check("test", { required: true }), check("docs", { conclusion: "failure" })],
        false,
      ).state,
    ).toBe("failing");
  });

  test("papi13_a_tools_result_is_redacted_on_the_way_in", () => {
    const secret = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const out = redactRunEvent(
      {
        type: "plugin_call",
        plugin: "github",
        call: "tool",
        name: "pr_get",
        ok: true,
        duration_ms: 1,
        methods: [],
        wrote: false,
        pushed: false,
        action: false,
        result: { pull_request: { title: `key ${secret}` } },
      },
      [],
    ) as { result: { pull_request: { title: string } } };
    expect(out.result.pull_request.title).not.toContain(secret);
  });
});

describe("papi13 the journal keeps a tool's answer", () => {
  const PIPELINE = [
    "name: p",
    "nodes:",
    "  - slug: pr",
    "    kind: github.pr",
    "edges: []",
    "",
  ].join("\n");
  const registry = () => withPluginKinds(defaultRegistry(), [github]);
  const spec = parsePipeline(PIPELINE, { registry: registry() });
  const started = (): RunState => {
    const r = decide(spec, undefined, { type: "start", runId: "r", task: "t", specHash: "h" }, 0, {
      registry: registry(),
    });
    if (!r.ok) throw r.error;
    return r.state;
  };
  const call = {
    type: "plugin_call" as const,
    node: "pr",
    attempt: 1,
    plugin: "github",
    call: "tool" as const,
    name: "pr_open",
    ok: true,
    duration_ms: 3,
    methods: ["POST"],
    wrote: false,
    pushed: true,
    action: true,
  };

  test("papi13_a_tools_result_is_journaled_within_its_bound", () => {
    const state = started();
    const kept = decide(spec, state, { ...call, result: { pull_request: { number: 7 } } }, 0, {
      registry: registry(),
    });
    if (!kept.ok) throw kept.error;
    expect(kept.journal[0]).toMatchObject({
      event: "plugin_call",
      result: { pull_request: { number: 7 } },
    });
    const big = decide(spec, state, { ...call, result: { x: "y".repeat(PLUGIN_RESULT_MAX) } }, 0, {
      registry: registry(),
    });
    if (!big.ok) throw big.error;
    expect(big.journal[0]?.result).toBeUndefined();
    // Only a tool's answer: a check's or a hook's is not kept here.
    const hook = decide(spec, state, { ...call, call: "hook", result: { a: 1 } }, 0, {
      registry: registry(),
    });
    if (!hook.ok) throw hook.error;
    expect(hook.journal[0]?.result).toBeUndefined();
  });
});

describe("papi13 the code host contract 2", () => {
  test("papi13_update_pr_is_a_method_and_a_pull_request_may_carry_title_and_review", () => {
    expect(CODE_CONTRACT).toBe(2);
    expect(CODE_METHODS).toContain("updatePr");
    expect(readPullRequest({ ...pr(), title: "T", review: "changes_requested" })).toMatchObject({
      title: "T",
      review: "changes_requested",
    });
    expect(() => readPullRequest({ ...pr(), review: "lgtm" })).toThrow();
    expect(() => readPullRequest({ ...pr(), title: 3 })).toThrow();
  });
});
