import { describe, expect, test } from "bun:test";
import type { Fetch } from "../src/client";
import { CONTRACT_CALLS, checkContract } from "../src/contract-check";

type Obj = Record<string, unknown>;

/**
 * The answers of a host that speaks the contract: one project with a task, two runs (one waits for an answer), its
 * Queue, a pipeline with stages and a proposal of it.
 */
function answers(): Record<string, unknown> {
  return {
    "/v1/node": {
      ok: true,
      node: { pid: 1, started: 1, build: "0.1.0+dev", url: "http://h", mcp: false, ask: false },
    },
    "/v1/projects": {
      ok: true,
      projects: [
        {
          id: "app",
          uuid: "u",
          state: "active",
          repositories: [{ name: "app", default_branch: "main", primary: true }],
          autostart: {
            on: false,
            setting: true,
            paused: { by: "device d", at: 1 },
            stop: { kind: "limit", until: 2, line: "claude: limit until 2", command: "kodel x" },
            members: [{ key: "APP-1", by: "dispatcher", pinned: false }],
            why_not: { "APP-2": "held" },
            holds: { "APP-2": "pr_closed" },
            places: { "APP-1": 0 },
            counts: { workers: 0, max_workers: 2, waiting: 0, max_open: 4 },
            autostart: { enabled: true, size: 3, min: 1, hold_new: false },
          },
          extra: "a host may say more",
        },
      ],
    },
    "/v1/inbox": {
      ok: true,
      entries: [
        {
          project: "app",
          kind: "gate",
          run_id: "r1",
          node_slug: "review",
          attempt: 1,
          stage: "build",
          roles: ["reviewer"],
        },
        { project: "app", kind: "proposal", proposal_id: "p-1", title: "feature" },
      ],
    },
    "/v1/managers": { ok: true, managers: [] },
    "/v1/projects/app/me": {
      ok: true,
      device: { id: "d", name: "laptop" },
      project: "app",
      source: "project",
      canDecide: true,
      canComment: true,
      canAsk: true,
      canCommentTask: true,
      canCreateTask: true,
      canCancel: true,
      canStartTask: true,
      canStopAgent: true,
      canChat: true,
    },
    "/v1/projects/app/tasks": {
      ok: true,
      tasks: {
        status: "ready",
        rows: [{ key: "APP-1", title: "Say hello", state: "todo", status: "Todo", runCount: 0 }],
        more: false,
        problems: 0,
        todo: [],
        todoCut: false,
      },
    },
    "/v1/projects/app/runs": {
      ok: true,
      proposals: 1,
      sessions: [
        { id: "r1", title: "t", pipeline: "feature", status: "running", step: "plan", since: 1 },
        {
          id: "r2",
          title: "t",
          pipeline: "feature",
          status: "waiting",
          need: "answer",
          step: "plan",
          since: 1,
          decisions: [
            {
              kind: "question",
              node: "plan",
              attempt: 1,
              prompt: "?",
              command: "kodel answer r2",
              question: "q1",
            },
          ],
          questions: [
            {
              id: "q1",
              node: "plan",
              attempt: 1,
              from: "agent",
              message: "Which way?",
              questions: [
                {
                  id: "Q-1",
                  question: "Which way?",
                  options: [{ id: "a", label: "A", personOnly: true }],
                  recommendation: "a",
                },
              ],
            },
          ],
          besides: [{ kind: "gate", node: "review", command: "kodel gate r2" }],
          lastWait: { seq: 3, ts: 1, kind: "gate", node: "review" },
          decision: {
            seq: 4,
            ts: 2,
            kind: "gate",
            node: "review",
            outcome: "approved",
            byAgent: true,
            viaManager: true,
          },
          moved: false,
          stopAfterStep: "marked",
          intervention: { node: "plan", attempt: 1, reason: "look", since: 1 },
        },
      ],
    },
    "/v1/projects/app/workers": {
      ok: true,
      workers: [
        {
          id: "kx-1",
          name: "kx-1",
          mode: "sdk",
          state: "running",
          capabilities: { setModel: true },
          wid: "w1",
          title: "t",
          branch: "kodel/w1",
          shared: false,
          started_at: 1,
          last_at: 1,
        },
      ],
    },
    "/v1/projects/app/queue": {
      ok: true,
      queue: {
        record: {
          v: 1,
          entries: [{ key: "APP-1", by: "person", who: "laptop", at: 1, place: 0 }],
          pins: [],
          hold: [{ key: "APP-2", why: "pr_closed", at: 1 }],
          released: [],
          hold_new: false,
        },
        autostart: { enabled: true, size: 3, min: 1, readable: true },
        dispatcher: {
          enabled: false,
          n: 3,
          reconsider: false,
          analyze: false,
          engine: "claude",
          budget_usd: 1,
          readable: true,
        },
        state: { failures: 0, stopped: false },
        calls: { day: 0, cost_usd: 0 },
        default_prompt: "Order the tasks.",
        members: [{ key: "APP-1", by: "person", pinned: false }],
        why_not: {},
        places: { "APP-1": 0 },
        version: "h1",
      },
    },
    "/v1/projects/app/pipelines": {
      ok: true,
      place: { store: "home", chosen: true, folder: "~/.kodel/projects/app/pipelines" },
      pipelines: [
        {
          name: "feature",
          file: "feature.yaml",
          steps: 2,
          gates: 1,
          forks: 0,
          strip: ["agent", "human"],
          going: 1,
          runs: 1,
          proposal: true,
        },
      ],
      problems: [],
      proposals: [
        { id: "p-1", name: "feature", kind: "change", summary: "Add a review", at: 1, hash: "h" },
      ],
    },
    "/v1/projects/app/pipelines/feature": {
      ok: true,
      pipeline: {
        name: "feature",
        file: "feature.yaml",
        hash: "h",
        yaml: "name: feature",
        spec: {
          name: "feature",
          version: "1",
          entry: "plan",
          nodes: [
            {
              slug: "plan",
              kind: "agent",
              params: {},
              checks: [],
              max_attempts: 3,
              max_consecutive_failures: 2,
              on_fail: "fail",
              emits: { success: ["done"], failure: ["failed"] },
              stage: "build",
              owner: ["dev"],
            },
          ],
          edges: [],
          owner: ["dev"],
          stages: [{ id: "build", owner: ["dev"] }],
          handoffs: [],
        },
        place: { store: "home", chosen: true, folder: "~" },
        versions: [{ n: 1, at: 1, by: "person" }],
        going: 1,
        stats: { runs: 0, completed: 0, median_s: 0, nodes: [] },
        proposal: true,
      },
    },
    "/v1/projects/app/proposals/feature": {
      ok: true,
      proposal: {
        id: "p-1",
        name: "feature",
        kind: "change",
        summary: "Add a review",
        at: 1,
        approval: { groups: [{ key: "work", roles: ["dev", "lead"] }], admin: false },
        yaml: "name: feature",
        base_yaml: "name: feature",
        hash: "h",
        commands: [{ where: "plan", command: "bun test", is_new: true }],
      },
    },
    "/v1/projects/app/runs/r1": {
      ok: true,
      detail: {
        kind: "gate",
        node: "review",
        attempt: 1,
        position: "gate 1 of 1",
        prompt: "Approve?",
        visits: [
          {
            slug: "review",
            kind: "human",
            human: true,
            state: "done",
            rework: false,
            attempt: {
              n: 1,
              outcome: "approved",
              checks: [],
              decision: { decision: "approved", by: "agent via manager" },
            },
          },
        ],
        checks: [{ node: "plan", label: "tests", passed: true }],
        changedAfterChecks: [],
        journal: [],
        freshness: "fresh",
      },
    },
    "/v1/projects/app/runs/r1/feed": {
      ok: true,
      run: {
        runId: "r1",
        pipelineName: "feature",
        status: "running",
        steps: [
          {
            slug: "plan",
            name: "Plan",
            status: "running",
            attempt: 1,
            holder: null,
            stage: "build",
            skipMark: { reason: "not needed" },
            noSkip: false,
          },
          {
            slug: "review",
            name: "Review",
            status: "approved",
            attempt: 1,
            holder: { kind: "human", roles: ["reviewer"], decidedBy: "person via web" },
            stage: "build",
          },
        ],
        stages: [{ id: "build", name: "Build", owner: ["reviewer"] }],
      },
      start: null,
      events: [
        {
          seq: 1,
          ts: "2026-12-08T00:00:00Z",
          type: "run_started",
          task_id: null,
          run_id: "r1",
          node_slug: null,
          payload: {},
        },
      ],
      turns: [],
      cursor: "c1",
    },
  };
}

/** The node's MCP endpoint: `initialize` for the token `mcp-t`, a refusal of any other call; a session is closed. */
function mcpEndpoint(log: string[]) {
  return async (init: RequestInit | undefined, version: Record<string, string>) => {
    const headers = new Headers(init?.headers);
    log.push(
      `${init?.method} ${headers.get("authorization") ?? "-"} ${headers.get("mcp-session-id") ?? "-"}`,
    );
    if (headers.get("authorization") !== "Bearer mcp-t") {
      return Response.json(
        { jsonrpc: "2.0", error: { code: -32000, message: "A token is needed." }, id: null },
        { status: 401, headers: { ...version, "www-authenticate": 'Bearer realm="kodel"' } },
      );
    }
    if (init?.method === "DELETE") return new Response(null, { status: 200, headers: version });
    const result = {
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "kodel", version: "0.1.0" },
      },
    };
    return new Response(`event: message\ndata: ${JSON.stringify(result)}\n\n`, {
      headers: { ...version, "content-type": "text/event-stream", "mcp-session-id": "s-1" },
    });
  };
}

/**
 * A host over `fetch`: `answers` by path, the stream, the MCP endpoint, the refusal of another version; `headerless`
 * paths lack the version of the API.
 */
function host(body = answers(), headerless: string[] = [], mcpLog: string[] = []) {
  const mcp = mcpEndpoint(mcpLog);
  const seen: { path: string; auth: string | null }[] = [];
  const fetch: Fetch = async (input, init) => {
    const path = new URL(input).pathname;
    seen.push({ path, auth: new Headers(init?.headers).get("authorization") });
    const version: Record<string, string> = headerless.includes(path) ? {} : { "kodel-api": "1" };
    if (path === "/v1/events") {
      return new Response(new ReadableStream({ start() {} }), {
        headers: { ...version, "content-type": "text/event-stream" },
      });
    }
    if (path === "/v1/node/mcp") return mcp(init, version);
    if (path.startsWith("/v2/")) {
      return Response.json(
        { ok: false, code: "unknown_api_version", message: "v1 only" },
        { status: 404, headers: version },
      );
    }
    const answer = body[path];
    if (answer === undefined) {
      return Response.json({ ok: false, code: "not_found" }, { status: 404, headers: version });
    }
    return Response.json(answer, { headers: version });
  };
  return { fetch, seen };
}

const target = (fetch: Fetch) => ({
  baseUrl: "http://host/",
  token: "cred",
  fetch,
  project: "app",
  run: "r1",
});

/** The first part of each problem, `<call> <path of the field>`. */
async function named(body: Record<string, unknown>): Promise<string[]> {
  return (await checkContract(target(host(body).fetch))).map(
    (p) => `${p.call} ${p.problem.split(":")[0]}`,
  );
}

const at = <T>(body: Record<string, unknown>, path: string) => body[path] as T;

/** A fetch that answers `answer` at the MCP endpoint and leaves every other path to `fetch`. */
const mcpAnswers =
  (fetch: Fetch, answer: () => Response): Fetch =>
  async (input, init) =>
    new URL(input).pathname === "/v1/node/mcp" ? answer() : fetch(input, init);

describe("the contract of /v1 as a check", () => {
  test("a host that speaks it has no problem, and every call is made with the credential", async () => {
    const { fetch, seen } = host();
    expect(await checkContract(target(fetch))).toEqual([]);
    // The device's credential goes everywhere but the MCP endpoint, which is called with no token here.
    expect(new Set(seen.filter((s) => s.path !== "/v1/node/mcp").map((s) => s.auth))).toEqual(
      new Set(["Bearer cred"]),
    );
    expect(seen.filter((s) => s.path === "/v1/node/mcp").map((s) => s.auth)).toEqual([null]);
    expect(CONTRACT_CALLS.length).toBe(17);
    for (const path of [
      "/v1/events",
      "/v1/projects/app/queue",
      "/v1/projects/app/pipelines",
      "/v1/projects/app/pipelines/feature",
      "/v1/projects/app/proposals/feature",
      "/v1/projects/app/runs/r1",
      "/v1/projects/app/runs/r1/feed",
      "/v1/node/mcp",
    ]) {
      expect(seen.map((s) => s.path)).toContain(path);
    }
  });

  test("a field of the wrong type, a value outside an enum and a missing field are named by their path", async () => {
    const body = answers();
    at<{ node: Obj }>(body, "/v1/node").node.build = 7;
    at<{ projects: Obj[] }>(body, "/v1/projects").projects[0]!.state = "sleeping";
    delete at<Obj>(body, "/v1/projects/app/me").canChat;
    expect(await named(body)).toEqual([
      "GET /v1/node node.build",
      "GET /v1/projects projects.0.state",
      "GET /v1/projects/{id}/me canChat",
    ]);
  });

  test("gh181_tasks_contract_accepts_answer_without_refreshing", async () => {
    // The list in `answers()` has no `refreshing`; one that says so is read as well, and a wrong type is named.
    expect(await named(answers())).toEqual([]);
    const body = answers();
    at<{ tasks: Obj }>(body, "/v1/projects/app/tasks").tasks.refreshing = true;
    expect(await named(body)).toEqual([]);
    at<{ tasks: Obj }>(body, "/v1/projects/app/tasks").tasks.refreshing = "yes";
    expect(await named(body)).toEqual(["GET /v1/projects/{id}/tasks tasks.refreshing"]);
  });

  test("an answer without the version of the API, and a refusal that is not ok, are problems", async () => {
    const body = answers();
    body["/v1/inbox"] = { ok: false, code: "nope", message: "no" };
    const problems = await checkContract(target(host(body, ["/v1/managers"]).fetch));
    expect(problems).toEqual([
      { call: "GET /v1/inbox", problem: 'answered 200: {"ok":false,"code":"nope","message":"no"}' },
      { call: "GET /v1/managers", problem: "kodel-api is missing, not 1" },
    ]);
  });

  test("a host that serves another version of the API as if it were this one fails the refusal", async () => {
    const { fetch } = host();
    const lenient: Fetch = (input, init) => fetch(input.replace("/v2/", "/v1/"), init);
    const problems = await checkContract(target(lenient));
    expect(problems).toEqual([
      { call: "GET /v2/projects", problem: "answered 200 undefined, not 404 unknown_api_version" },
    ]);
  });

  test("without a run its detail and feed are not read", async () => {
    const { fetch, seen } = host();
    expect(await checkContract({ ...target(fetch), run: undefined })).toEqual([]);
    expect(seen.some((s) => s.path.startsWith("/v1/projects/app/runs/"))).toBe(false);
  });

  test("without a pipeline or a proposal in the list, neither is read", async () => {
    const body = answers();
    const list = at<{ pipelines: unknown[]; proposals: unknown[] }>(
      body,
      "/v1/projects/app/pipelines",
    );
    list.pipelines = [];
    list.proposals = [];
    const { fetch, seen } = host(body);
    expect(await checkContract(target(fetch))).toEqual([]);
    expect(seen.some((s) => /\/(pipelines|proposals)\//.test(s.path))).toBe(false);
  });

  test("the fields of S8RK and F8Y4 on a run's card are held to their types", async () => {
    const body = answers();
    const card = at<{ sessions: Obj[] }>(body, "/v1/projects/app/runs").sessions[1]!;
    (card.decisions as Obj[])[0]!.kind = "vote";
    (card.questions as Obj[])[0]!.from = "person";
    card.stopAfterStep = "soon";
    delete (card.intervention as Obj).reason;
    expect(await named(body)).toEqual([
      "GET /v1/projects/{id}/runs sessions.1.decisions.0.kind",
      "GET /v1/projects/{id}/runs sessions.1.questions.0.from",
      "GET /v1/projects/{id}/runs sessions.1.stopAfterStep",
      "GET /v1/projects/{id}/runs sessions.1.intervention.reason",
    ]);
  });

  test("the fields of S8RK in a run's feed are held to their types", async () => {
    const body = answers();
    const steps = at<{ run: { steps: Obj[] } }>(body, "/v1/projects/app/runs/r1/feed").run.steps;
    steps[0]!.skipMark = "yes";
    steps[0]!.noSkip = "no";
    expect(await named(body)).toEqual([
      "GET /v1/projects/{id}/runs/{run}/feed run.steps.0.skipMark",
      "GET /v1/projects/{id}/runs/{run}/feed run.steps.0.noSkip",
    ]);
  });

  test("who decided (F1) is held on a card, in a run's detail and in the feed", async () => {
    const body = answers();
    const card = at<{ sessions: Obj[] }>(body, "/v1/projects/app/runs").sessions[1]!;
    delete (card.decision as Obj).byAgent;
    (card.decision as Obj).viaManager = "yes";
    const detail = at<{ detail: { visits: { attempt: Obj }[] } }>(body, "/v1/projects/app/runs/r1");
    (detail.detail.visits[0]!.attempt.decision as Obj).by = 3;
    const feed = at<{ run: { steps: Obj[] } }>(body, "/v1/projects/app/runs/r1/feed");
    (feed.run.steps[1]!.holder as Obj).decidedBy = false;
    expect(await named(body)).toEqual([
      "GET /v1/projects/{id}/runs sessions.1.decision.byAgent",
      "GET /v1/projects/{id}/runs sessions.1.decision.viaManager",
      "GET /v1/projects/{id}/runs/{run} detail.visits.0.attempt.decision.by",
      "GET /v1/projects/{id}/runs/{run}/feed run.steps.1.holder.decidedBy",
    ]);
  });

  test("a run's detail without where it stands, or with a freshness outside its enum, is named", async () => {
    const body = answers();
    const detail = at<{ detail: Obj }>(body, "/v1/projects/app/runs/r1").detail;
    delete detail.position;
    detail.freshness = "stale";
    expect((await named(body)).sort()).toEqual([
      "GET /v1/projects/{id}/runs/{run} detail.freshness",
      "GET /v1/projects/{id}/runs/{run} detail.position",
    ]);
  });

  test("the stages and owners of F2 are held in the inbox, the feed and a pipeline", async () => {
    const body = answers();
    const entries = at<{ entries: Obj[] }>(body, "/v1/inbox").entries;
    entries[0]!.roles = "reviewer";
    entries[1]!.proposal_id = "";
    const spec = at<{ pipeline: { spec: { nodes: Obj[]; stages: Obj[] } } }>(
      body,
      "/v1/projects/app/pipelines/feature",
    ).pipeline.spec;
    spec.nodes[0]!.owner = "dev";
    spec.stages[0]!.id = "";
    const feed = at<{ run: { steps: Obj[]; stages: Obj[] } }>(
      body,
      "/v1/projects/app/runs/r1/feed",
    );
    feed.run.steps[0]!.stage = 1;
    delete feed.run.stages[0]!.owner;
    expect(await named(body)).toEqual([
      "GET /v1/inbox entries.0.roles",
      "GET /v1/inbox entries.1.proposal_id",
      "GET /v1/projects/{id}/pipelines/{name} pipeline.spec.nodes.0.owner",
      "GET /v1/projects/{id}/pipelines/{name} pipeline.spec.stages.0.id",
      "GET /v1/projects/{id}/runs/{run}/feed run.steps.0.stage",
      "GET /v1/projects/{id}/runs/{run}/feed run.stages.0.owner",
    ]);
  });

  test("a proposal's id and its approvals group by group are held, and its id is the list's", async () => {
    const body = answers();
    delete at<{ proposals: Obj[] }>(body, "/v1/projects/app/pipelines").proposals[0]!.id;
    expect(await named(body)).toEqual(["GET /v1/projects/{id}/pipelines proposals.0.id"]);

    const groups = answers();
    const proposal = at<{ proposal: { approval: { groups: Obj[]; admin: unknown } } }>(
      groups,
      "/v1/projects/app/proposals/feature",
    ).proposal;
    proposal.approval.groups[0]!.roles = "dev";
    proposal.approval.admin = "no";
    expect(await named(groups)).toEqual([
      "GET /v1/projects/{id}/proposals/{name} proposal.approval.groups.0.roles",
      "GET /v1/projects/{id}/proposals/{name} proposal.approval.admin",
    ]);

    const other = answers();
    at<{ proposal: Obj }>(other, "/v1/projects/app/proposals/feature").proposal.id = "p-0";
    expect(await checkContract(target(host(other).fetch))).toEqual([
      {
        call: "GET /v1/projects/{id}/proposals/{name}",
        problem: 'proposal.id is "p-0", the list says "p-1"',
      },
    ]);
  });

  test("the Queue and Autostart of TASK-NBWQ are held in the project and in its Queue", async () => {
    const body = answers();
    const autostart = at<{ projects: { autostart: Obj }[] }>(body, "/v1/projects").projects[0]!
      .autostart;
    (autostart.stop as Obj).kind = "tired";
    (autostart.members as Obj[])[0]!.by = "robot";
    const queue = at<{ queue: { record: { hold: Obj[] }; dispatcher: Obj; state: Obj } }>(
      body,
      "/v1/projects/app/queue",
    ).queue;
    queue.record.hold[0]!.why = "bored";
    queue.dispatcher.engine = "gpt";
    delete queue.state.stopped;
    expect(await named(body)).toEqual([
      "GET /v1/projects projects.0.autostart.stop.kind",
      "GET /v1/projects projects.0.autostart.members.0.by",
      "GET /v1/projects/{id}/queue queue.record.hold.0.why",
      "GET /v1/projects/{id}/queue queue.dispatcher.engine",
      "GET /v1/projects/{id}/queue queue.state.stopped",
    ]);
  });

  test("with an MCP token the endpoint is initialized and its session closed, no tool called", async () => {
    const log: string[] = [];
    const { fetch } = host(answers(), [], log);
    expect(await checkContract({ ...target(fetch), mcpToken: "mcp-t" })).toEqual([]);
    expect(log).toEqual(["POST Bearer mcp-t -", "DELETE Bearer mcp-t s-1"]);
  });

  test("an MCP endpoint that refuses a good token, or answers what is not MCP, is a problem", async () => {
    const { fetch } = host();
    expect(await checkContract({ ...target(fetch), mcpToken: "wrong" })).toEqual([
      { call: "POST /v1/node/mcp", problem: "answered 401 to initialize" },
    ]);
    const notMcp = mcpAnswers(fetch, () =>
      Response.json({ ok: true }, { headers: { "kodel-api": "1", "mcp-session-id": "s" } }),
    );
    const problems = await checkContract({ ...target(notMcp), mcpToken: "mcp-t" });
    expect(problems.map((p) => `${p.call} ${p.problem.split(":")[0]}`)).toEqual([
      "POST /v1/node/mcp jsonrpc",
      "POST /v1/node/mcp id",
      "POST /v1/node/mcp result",
    ]);
  });

  test("without a token the MCP endpoint refuses as MCP does, or is not there", async () => {
    const { fetch } = host();
    const open = mcpAnswers(fetch, () =>
      Response.json({ ok: true }, { headers: { "kodel-api": "1" } }),
    );
    expect(await checkContract(target(open))).toEqual([
      {
        call: "POST /v1/node/mcp",
        problem: "answered 200 with no challenge to a call with no token, not 401 Bearer",
      },
    ]);
    const off = mcpAnswers(fetch, () =>
      Response.json(
        { ok: false, code: "not_found" },
        { status: 404, headers: { "kodel-api": "1" } },
      ),
    );
    expect(await checkContract(target(off))).toEqual([]);
    const headerless = mcpAnswers(fetch, () => Response.json({ ok: false }, { status: 404 }));
    expect(await checkContract(target(headerless))).toEqual([
      { call: "POST /v1/node/mcp", problem: "kodel-api is missing, not 1" },
    ]);
  });
});
