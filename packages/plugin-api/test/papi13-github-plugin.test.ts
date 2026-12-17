/**
 * The bundled GitHub plugin on plugin api 2 (part 13): its manifest, the tools of a run's pull request, the step
 * `github.pr` and its code host, run in this process (`createTestHost`) against the fake GitHub. The node's GitHub
 * sign-in reaches GitHub's hosts only, and the plugin never holds the token.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { KodelError } from "@kodel-ai/pipeline-core";
import { parseManifest } from "@kodel-ai/pipeline-core/plugins";
import { createTestHost, type TestHost, type TestRun } from "@kodel-ai/plugin-api/testing";
import plugin from "../../../plugins/github/plugin";
import { type FakeGitHub, startFakeGitHub } from "../../local/test/helpers/fake-github";

const MANIFEST = readFileSync(
  new URL("../../../plugins/github/kodel-plugin.json", import.meta.url),
  "utf8",
);
const HEAD = "a".repeat(40);
const BRANCH = "kodel/run-1";

let fake: FakeGitHub;
let host: TestHost | undefined;

beforeEach(() => {
  fake = startFakeGitHub({ serve: false });
});
afterEach(() => {
  host?.close();
  host = undefined;
  fake.stop();
});

const runOf = (o: Partial<TestRun> = {}): TestRun => ({
  id: "r_1",
  repos: [
    {
      name: "app",
      branch: BRANCH,
      base: "b".repeat(40),
      head: HEAD,
      remote: "https://github.com/acme/app.git",
    },
  ],
  ...o,
});

async function open(o: { run?: TestRun; token?: string | undefined } = {}): Promise<TestHost> {
  host = await createTestHost(plugin, {
    manifest: MANIFEST,
    bundled: true,
    run: o.run ?? runOf(),
    auth: {
      github: {
        ...("token" in o
          ? o.token === undefined
            ? {}
            : { token: o.token }
          : { token: fake.token as string }),
      },
    },
    fetch: (req) => fake.handle(req),
  });
  return host;
}

const codeOf = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code;
  }
};

describe("papi13 manifest", () => {
  test("papi13_bundled_manifest_keeps_the_reserved_id", () => {
    const m = parseManifest(MANIFEST, { bundled: true });
    expect(m.api).toBe(2);
    expect(m.id).toBe("github");
    expect(m.steps?.map((s) => s.name)).toEqual(["pr"]);
    expect(m.steps?.[0]?.tools).toContain("github.pr_open");
    expect(m.tools?.every((t) => t.explicit === true)).toBe(true);
    expect(m.ui?.views).toEqual([
      {
        id: "pr",
        placement: "run.section",
        title: "Pull requests",
        when: { step_kinds: ["github.pr"] },
        block: "pull_request",
      },
    ]);
    expect(m.auth?.[0]).toMatchObject({ name: "github", provider: "github" });
  });

  test("papi13_an_authors_plugin_cannot_take_the_id", () => {
    expect(() => parseManifest(MANIFEST)).toThrow(/taken by kodel/);
  });
});

describe("papi13 tools of the run's pull request", () => {
  test("papi13_pr_get_without_a_pull_request", async () => {
    const h = await open();
    expect(await h.callTool("pr_get")).toEqual({
      pull_request: null,
      branch: BRANCH,
      head: HEAD,
      clean: true,
    });
  });

  test("papi13_pr_open_pushes_and_opens_a_draft_into_the_default_branch", async () => {
    const h = await open();
    const r = (await h.callTool("pr_open", { title: "Add X", body: "Why and how." })) as {
      pull_request: Record<string, unknown>;
      pushed: string;
    };
    expect(h.pushes).toEqual([BRANCH]);
    expect(r.pushed).toBe(HEAD);
    expect(r.pull_request).toMatchObject({
      repo: "acme/app",
      host: "github.com",
      title: "Add X",
      state: "open",
      draft: true,
      base: "main",
      branch: BRANCH,
    });
    expect(fake.state.pulls[0]?.draft).toBe(true);
    // A second open is refused: the agent is told which tools to use instead.
    await expect(h.callTool("pr_open", { title: "Again", body: "x" })).rejects.toMatchObject({
      code: "PR_EXISTS",
    });
  });

  test("papi13_pr_open_takes_the_base_and_draft_given", async () => {
    const h = await open();
    await h.callTool("pr_open", { title: "T", body: "B", base: "release", draft: false });
    expect(fake.state.pulls[0]).toMatchObject({ base: { ref: "release" }, draft: false });
  });

  test("papi13_pr_push_refuses_a_dirty_working_copy", async () => {
    const h = await open({
      run: runOf({ ops: { head: async () => ({ head: HEAD, clean: false }) } }),
    });
    expect(await codeOf(h.callTool("pr_push"))).toBe("DIRTY");
    expect(h.pushes).toEqual([]);
  });

  test("papi13_pr_update_changes_only_the_text", async () => {
    const h = await open();
    expect(await codeOf(h.callTool("pr_update", { title: "New" }))).toBe("NO_PR");
    await h.callTool("pr_open", { title: "Old", body: "B" });
    const r = (await h.callTool("pr_update", { title: "New" })) as {
      pull_request: Record<string, unknown>;
    };
    expect(r.pull_request.title).toBe("New");
    const patch = fake.state.requests.filter((x) => x.startsWith("PATCH"));
    expect(patch).toEqual(["PATCH /repos/acme/app/pulls/1"]);
    expect(await codeOf(h.callTool("pr_update", {}))).toBe("NOTHING_TO_CHANGE");
  });

  test("papi13_pr_get_says_whether_the_head_is_yours_and_the_review", async () => {
    const h = await open();
    await h.callTool("pr_open", { title: "T", body: "B" });
    const pr = fake.state.pulls[0];
    if (pr === undefined) throw new Error("no pull request");
    pr.head.sha = "c".repeat(40);
    fake.state.reviews[pr.number] = [
      { user: { login: "ann" }, state: "CHANGES_REQUESTED" },
      { user: { login: "ann" }, state: "APPROVED" },
    ];
    const r = (await h.callTool("pr_get")) as { pull_request: Record<string, unknown> };
    expect(r.pull_request).toMatchObject({ head_is_yours: false, review: "approved" });
  });

  test("papi13_ci_status_logs_and_reruns_of_head", async () => {
    const h = await open();
    fake.state.checkRuns[HEAD] = [
      {
        id: 1,
        name: "test",
        status: "completed",
        conclusion: "failure",
        html_url: "https://github.com/acme/app/runs/1",
        app: { slug: "github-actions" },
      },
      { id: 2, name: "lint", status: "completed", conclusion: "success" },
    ];
    fake.state.workflowRuns[HEAD] = [
      { id: 77, name: "ci", conclusion: "failure", status: "completed" },
    ];
    const status = (await h.callTool("ci_status")) as { checks: { name: string }[] };
    expect(status.checks.map((c) => c.name).sort()).toEqual(["lint", "test"]);
    const logs = (await h.callTool("ci_logs", { check: "nope" }).catch((e) => e)) as {
      code?: string;
    };
    expect(logs.code).toBe("NO_SUCH_CHECK");
    const first = (await h.callTool("ci_rerun")) as { rerun: number; left: number };
    expect(first.rerun).toBeGreaterThan(0);
    expect(first.left).toBe(1);
    await h.callTool("ci_rerun");
    expect(await codeOf(h.callTool("ci_rerun"))).toBe("RERUN_LIMIT");
  });

  test("papi13_a_tool_outside_a_run_is_refused", async () => {
    host = await createTestHost(plugin, {
      manifest: MANIFEST,
      bundled: true,
      auth: { github: { token: fake.token as string } },
      fetch: (req) => fake.handle(req),
    });
    expect(await codeOf(host.callTool("pr_get"))).toBe("NO_RUN");
  });

  test("papi13_a_remote_off_github_has_no_pull_request", async () => {
    const h = await open({
      run: runOf({
        repos: [
          {
            name: "app",
            branch: BRANCH,
            base: "b".repeat(40),
            head: HEAD,
            remote: "https://gitlab.com/acme/app.git",
          },
        ],
      }),
    });
    expect(await codeOf(h.callTool("pr_get"))).toBe("NO_REMOTE");
  });
});

describe("papi13 sign-in", () => {
  test("papi13_the_token_goes_to_github_only_and_never_to_the_plugin", async () => {
    const h = await open();
    await h.callTool("pr_get");
    expect(h.requests.length).toBeGreaterThan(0);
    for (const r of h.requests) {
      expect(new URL(r.url).host).toBe("api.github.com");
      expect(r.headers.get("authorization")).toBe(`Bearer ${fake.token}`);
    }
    // The plugin's own code sets no header: a node with no sign-in refuses the request.
    expect(h.log.join("\n")).not.toContain(fake.token as string);
  });

  test("papi13_signed_out_is_said_as_a_sign_in_to_make", async () => {
    const h = await open({ token: undefined });
    const e = (await h.callTool("pr_get").catch((x) => x)) as KodelError;
    expect(e.code).toBe("CODE_AUTH_FAILED");
    expect(e.message).toMatch(/connect GitHub on the node/);
  });
});

describe("papi13 step github.pr", () => {
  test("papi13_prompt_names_the_tools_as_the_agent_sees_them", async () => {
    const h = await open();
    const s = await h.callStep("pr", { settings: { base: "alpha", language: "ru" } });
    expect(s.ok).toBe(true);
    expect(s.prompt).toContain("github__pr_get");
    expect(s.prompt).toContain('base "alpha"');
    expect(s.prompt).toContain("in ru");
    expect(s.prompt).toContain("never git push");
    expect(s.checks).toEqual([
      { kind: "pr_current", params: { base: "alpha" } },
      { kind: "ci_green", params: { require: "required", no_ci: "pass" }, max_rounds: 3 },
    ]);
  });

  test("papi13_without_wait_ci_only_pr_current", async () => {
    const h = await open();
    const s = await h.callStep("pr", { settings: { wait_ci: false } });
    expect(s.checks).toEqual([{ kind: "pr_current", params: {} }]);
    expect(s.prompt).not.toContain("ci_logs");
  });

  test("papi13_on_fail_points_at_the_ci_logs", async () => {
    const h = await open();
    const s = await h.callStep("pr", {
      settings: {},
      failures: [{ kind: "ci_green", reason: "test failed on aaaa" }],
    });
    expect(s.onFail).toContain("ci_green: test failed on aaaa");
    expect(s.onFail).toContain("github__ci_logs");
  });
});

describe("papi13 code host", () => {
  test("papi13_update_pr_and_title_in_the_contract", async () => {
    const h = await open();
    await h.callTool("pr_open", { title: "T", body: "B" });
    const repo = { host: "github.com", owner: "acme", name: "app" };
    const pr = (await h.callCode("updatePr", repo, 1, { body: "new body" })) as {
      title?: string;
    };
    expect(pr.title).toBe("T");
    expect(fake.state.pulls[0]?.body).toBe("new body");
    expect(await codeOf(h.callCode("updatePr", repo, 1, {}))).toBe("PLUGIN_FAILED");
  });

  test("papi13_tracker_reads_the_prefix_and_remotes_of_the_call", async () => {
    host = await createTestHost(plugin, {
      manifest: MANIFEST,
      bundled: true,
      prefix: "ENG-",
      project: { repos: [{ name: "app", remotes: ["git@github.com:acme/app.git"] }] },
      auth: { github: { token: fake.token as string } },
      fetch: (req) => fake.handle(req),
    });
    expect(await host.callTasks("resolveKey", "#12")).toBe("ENG-12");
    expect(await host.callTasks("resolveKey", "https://github.com/acme/app/issues/3")).toBe(
      "ENG-3",
    );
  });
});
