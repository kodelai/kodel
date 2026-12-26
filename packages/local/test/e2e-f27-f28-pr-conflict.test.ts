/**
 * A run's pull request that conflicts with its base (third GitHub e2e, F27 and F28). GitHub runs no `pull_request` CI
 * on such a pull request, and tells whether it merges only some time after a push: the checks of the code host must
 * name the conflict, not "no check ran" (F27). The agent's sandbox has no sign-in, so the node fetches the base for it
 * (`ctx.run.fetchBase`) into the run's objects, with its own sign-in and outside the run's git config (F28).
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatalogEntry,
  type CheckRun,
  KodelError,
  type PipelineSpec,
  type ProcessSandbox,
  type PullRequest,
  type RunStatus,
  SANDBOX_CAPABILITIES,
} from "@kodel-ai/pipeline-core";
import type { PluginPermissions } from "@kodel-ai/pipeline-core/plugins";
import {
  codeHostRunner,
  connectToolsPlugin,
  ensureProjectIdentity,
  inspectToolsPlugin,
  type OpenedCodeHost,
  type PluginProcessPool,
  pluginConfigHash,
  type RunHostContext,
} from "../src";
import type { PluginProcess, PluginProcessOptions } from "../src/plugins/process";
import { callRun, type RunBinding } from "../src/plugins/run-access";
import { localPluginRuns } from "../src/plugins/run-context";
import { RunBindings } from "../src/plugins/run-host";
import { fetchBaseInto } from "../src/upstream";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  }).trim();

const put = (dir: string, path: string, text: string) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
};

// ------------------------------------------------------------------------------------------------ F27

async function worktree(): Promise<{
  root: string;
  head: string;
  env: Record<string, string | undefined>;
}> {
  const root = mkdtempSync(join(tmpdir(), "kodel-f27-code-"));
  const state = mkdtempSync(join(tmpdir(), "kodel-f27-state-"));
  dirs.push(root, state);
  const env = { ...process.env, KODEL_STATE_DIR: state };
  git(root, "init", "-q", "-b", "main");
  put(root, "a.txt", "a\n");
  git(root, "add", "a.txt");
  git(root, "commit", "-q", "-m", "first");
  git(root, "remote", "add", "origin", "https://github.com/acme/app.git");
  git(root, "checkout", "-q", "-b", "kodel/r1");
  await ensureProjectIdentity(root, env);
  return { root, head: git(root, "rev-parse", "HEAD"), env };
}

/** A code host whose pull request answers `mergeable` in turn: GitHub computes it some time after a push. */
function host(
  pr: PullRequest,
  mergeable: (boolean | null)[],
  checks: CheckRun[] = [],
): OpenedCodeHost & { asked: { checks: number } } {
  let n = 0;
  const next = (): PullRequest => ({
    ...pr,
    mergeable: mergeable[Math.min(n++, mergeable.length - 1)] ?? null,
  });
  const asked = { checks: 0 };
  return {
    contract: 2,
    plugin: "fake",
    asked,
    resolveRepo: async () => ({ host: "github.com", owner: "acme", name: "app" }),
    defaultBranch: async () => "main",
    findPr: async () => next(),
    getPr: async () => next(),
    openPr: async () => {
      throw new Error("a check never opens a pull request");
    },
    updatePr: async () => {
      throw new Error("a check never changes a pull request");
    },
    checks: async () => {
      asked.checks += 1;
      return { checks, required_known: true };
    },
    failedLogs: async () => [],
    rerunFailed: async () => {
      throw new Error("no");
    },
    ready: async () => {
      throw new Error("no");
    },
    merge: async () => {
      throw new Error("no");
    },
    close: async () => {},
  };
}

const ctx = (root: string): RunHostContext => ({
  runId: "r",
  cwd: root,
  branch: "kodel/r1",
  signal: new AbortController().signal,
});

describe("e2e F27 a conflicted pull request is named, not its missing CI", () => {
  const prOf = (head: string): PullRequest => ({
    number: 9,
    url: "https://github.com/acme/app/pull/9",
    head_sha: head,
    head_ref: "kodel/r1",
    base_ref: "main",
    draft: false,
    state: "open",
    mergeable: null,
  });
  let slept = 0;
  const runner = (h: OpenedCodeHost, root: string, env: Record<string, string | undefined>) => {
    let clock = 0;
    slept = 0;
    return codeHostRunner({
      base: root,
      projectRoot: root,
      env,
      openHost: async () => h,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        slept += ms;
      },
      pollMs: 1_000,
      mergeableWaitMs: 10_000,
      noChecksAfterMs: 5_000,
    });
  };

  test("e2e_f27_pr_current_waits_until_the_code_host_says_whether_it_merges", async () => {
    const { root, head, env } = await worktree();
    const h = host(prOf(head), [null, null, false]);
    const v = await runner(h, root, env).checkCode?.("pr_current", ctx(root), {}, "main");
    expect(v).toMatchObject({ passed: false, facts: { pr: { mergeable: false } } });
    expect(v?.reason).toMatch(/^pull request #9 does not merge into main: it conflicts with it/);
    expect(v?.reason).toContain("no CI");
  });

  test("e2e_f27_ci_green_on_a_conflicted_pull_request_names_the_conflict", async () => {
    const { root, head, env } = await worktree();
    const h = host(prOf(head), [false]);
    const v = await runner(h, root, env).checkCode?.("ci_green", ctx(root), {}, "main");
    expect(v).toMatchObject({ passed: false, facts: { pr: { mergeable: false } } });
    expect(v?.reason).toContain("does not merge into main");
    expect(v?.reason).not.toContain("no check ran");
    // Its CI is never waited for: there is none on a conflicted pull request.
    expect(h.asked.checks).toBe(0);
  });

  test("e2e_f27_a_conflict_found_while_waiting_for_a_first_check_is_named", async () => {
    const { root, head, env } = await worktree();
    // Unknown until the node has waited for a first check longer than for `mergeable`.
    const h = host(prOf(head), [...Array.from({ length: 12 }, () => null), false]);
    const v = await runner(h, root, env).checkCode?.("ci_green", ctx(root), {}, "main");
    expect(v).toMatchObject({ passed: false, facts: { pr: { mergeable: false } } });
    expect(v?.reason).not.toContain("no check ran");
  });

  test("e2e_f27_a_pull_request_that_merges_is_not_waited_for", async () => {
    const { root, head, env } = await worktree();
    // The list answers `null` (GitHub's never says), the pull request itself `true`: no sleep.
    const v = await runner(host(prOf(head), [null, true]), root, env).checkCode?.(
      "pr_current",
      ctx(root),
      {},
      "main",
    );
    expect(v).toMatchObject({ passed: true });
    expect(slept).toBe(0);
  });

  test("e2e_f27_no_ci_pass_does_not_pass_a_conflicted_pull_request", async () => {
    const { root, head, env } = await worktree();
    const h = host(prOf(head), [...Array.from({ length: 12 }, () => null), false]);
    const v = await runner(h, root, env).checkCode?.(
      "ci_green",
      ctx(root),
      { no_ci: "pass" },
      "main",
    );
    expect(v).toMatchObject({ passed: false, facts: { pr: { mergeable: false } } });
  });

  test("e2e_f27_a_pull_request_that_merges_still_needs_its_ci", async () => {
    const { root, head, env } = await worktree();
    const v = await runner(host(prOf(head), [null, true]), root, env).checkCode?.(
      "ci_green",
      ctx(root),
      {},
      "main",
    );
    expect(v).toMatchObject({ passed: false, reason: expect.stringMatching(/no check ran/) });
  });
});

// ------------------------------------------------------------------------------------------------ F28

let repo: { dir: string; base: string; remote: string; other: string };

/** The run's repository on its branch, its remote, and another clone that moves the base on. */
function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), "kodel-f28-"));
  dirs.push(root);
  const dir = join(root, "repo");
  const remote = join(root, "origin.git");
  const other = join(root, "other");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  put(dir, "docs/a.md", "one\ntwo\nthree\n");
  put(dir, "src/b.ts", "export const b = 1;\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-q", "origin", "main");
  git(dir, "checkout", "-q", "-b", "kodel/run-1");
  put(dir, "docs/a.md", "one\nthe run's two\nthree\n");
  git(dir, "commit", "-q", "-am", "the run's work");
  git(dir, "clone", "-q", remote, other);
  return { dir, base, remote, other };
}

/** The base moves on, on the remote only: the run's repository has not seen it. */
const baseMoves = (path: string, text: string): string => {
  put(repo.other, path, text);
  git(repo.other, "commit", "-q", "-am", "upstream");
  git(repo.other, "push", "-q", "origin", "main");
  return git(repo.other, "rev-parse", "HEAD");
};

/** A sandbox that starts the command as it is, and says what it was asked to start. */
let boxed: string[][] = [];
const box: ProcessSandbox = {
  mode: "disk",
  capabilities: SANDBOX_CAPABILITIES.disk,
  wrap: (spec) => {
    boxed.push(spec.argv);
    return { argv: spec.argv, cwd: spec.cwd, env: spec.env };
  },
  endpoint: () => ({ listen: "127.0.0.1", connect: "127.0.0.1" }),
  release: async () => {},
};

const PERMS: PluginPermissions = { read: [{ path: "**" }], push: { workflows: false } };

const binding = (over: Partial<RunBinding> = {}): RunBinding => ({
  plugin: "github",
  run: { id: "r-1", attempt: 1 },
  repos: [
    {
      name: "app",
      dir: repo.dir,
      branch: "kodel/run-1",
      base: repo.base,
      baseBranch: "main",
      remote: repo.remote,
    },
  ],
  permissions: PERMS,
  sandbox: () => box,
  live: () => true,
  ...over,
});

type Fetched = {
  branch: string;
  tip: string;
  merged: boolean;
  behind: number;
  conflicts?: string[];
};

const refusal = async (p: Promise<unknown>): Promise<KodelError> => {
  try {
    await p;
  } catch (error) {
    return error as KodelError;
  }
  throw new Error("the call was not refused");
};

describe("e2e F28 the node brings the base into a run's branch", () => {
  beforeEach(() => {
    repo = makeRepo();
    boxed = [];
  });

  test("e2e_f28_fetch_base_brings_the_tip_into_the_runs_objects_and_names_the_conflicts", async () => {
    const tip = baseMoves("docs/a.md", "one\nupstream two\nthree\n");
    const refs = git(repo.dir, "for-each-ref");
    const head = git(repo.dir, "rev-parse", "HEAD");
    const answer = (await callRun(binding(), "host.run.fetchBase", {})) as Fetched;
    expect(answer).toEqual({
      branch: "main",
      tip,
      merged: false,
      behind: 1,
      conflicts: ["docs/a.md"],
    });
    // Taken in by git in the run's sandbox, never written by the node itself (a link the agent planted in place of
    // `objects/pack` would lead the node anywhere).
    expect(boxed).toEqual([["git", "index-pack", "--stdin", "--fix-thin"]]);
    // The objects are the run's now; no ref, no file and not HEAD changed.
    expect(git(repo.dir, "cat-file", "-t", tip)).toBe("commit");
    expect(git(repo.dir, "for-each-ref")).toBe(refs);
    expect(git(repo.dir, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo.dir, "status", "--porcelain")).toBe("");
    // The agent merges it in its own working copy, without the remote.
    expect(() => git(repo.dir, "merge", "--no-edit", tip)).toThrow();
    expect(git(repo.dir, "diff", "--name-only", "--diff-filter=U")).toBe("docs/a.md");
  });

  test("e2e_f28_a_base_that_merges_cleanly_has_no_conflicts", async () => {
    const tip = baseMoves("src/b.ts", "export const b = 2;\n");
    const answer = (await callRun(binding(), "host.run.fetchBase", {})) as Fetched;
    expect(answer).toMatchObject({ tip, merged: false, behind: 1, conflicts: [] });
    git(repo.dir, "merge", "--no-edit", tip);
    expect(readFileSync(join(repo.dir, "src/b.ts"), "utf8")).toBe("export const b = 2;\n");
  });

  test("e2e_f28_a_branch_that_holds_the_base_has_nothing_to_merge", async () => {
    const answer = (await callRun(binding(), "host.run.fetchBase", {})) as Fetched;
    expect(answer).toMatchObject({ tip: repo.base, merged: true, behind: 0, conflicts: [] });
  });

  test("e2e_f28_a_step_that_ended_puts_nothing_into_the_runs_objects", async () => {
    const tip = baseMoves("docs/a.md", "ended\n");
    let live = true;
    const e = await refusal(
      callRun(
        binding({
          live: () => {
            // Live when the call is made, ended once the fetch is done.
            const was = live;
            live = false;
            return was;
          },
        }),
        "host.run.fetchBase",
        {},
      ),
    );
    expect(e.code).toBe("PLUGIN_NO_RUN");
    expect(boxed).toEqual([]);
    expect(() => git(repo.dir, "cat-file", "-t", tip)).toThrow();
  });

  test("e2e_f28_fetch_base_needs_the_push_permission", async () => {
    baseMoves("docs/a.md", "x\n");
    const e = await refusal(
      callRun(binding({ permissions: { read: [{ path: "**" }] } }), "host.run.fetchBase", {}),
    );
    expect(e).toBeInstanceOf(KodelError);
    expect(e.code).toBe("PLUGIN_PERMISSION_DENIED");
  });

  test("e2e_f28_the_runs_git_config_never_redirects_the_fetch", async () => {
    // The agent can write its repository's config: a fetch made there would go where `insteadOf` says, with the
    // node's sign-in. The node's fetch is made in a repository of its own and goes to the remote the node knows.
    const tip = baseMoves("src/b.ts", "export const b = 3;\n");
    const decoy = join(repo.dir, "..", "decoy.git");
    git(repo.dir, "init", "-q", "--bare", decoy);
    git(repo.dir, "config", `url.${decoy}.insteadOf`, repo.remote);
    git(repo.dir, "config", "core.hooksPath", join(repo.dir, "..", "hooks"));
    const answer = (await callRun(binding(), "host.run.fetchBase", {})) as Fetched;
    expect(answer.tip).toBe(tip);
  });

  test("e2e_f28_a_remote_that_cannot_be_read_names_no_address", async () => {
    const missing = join(repo.dir, "..", "gone.git");
    const e = await refusal(
      callRun(
        binding({
          repos: [{ ...(binding().repos[0] as RunBinding["repos"][number]), remote: missing }],
        }),
        "host.run.fetchBase",
        {},
      ),
    );
    expect(e.code).toBe("PLUGIN_FAILED");
    expect(e.message).toContain("main could not be fetched");
    expect(e.message).not.toContain(missing);
  });

  test("e2e_f28_fetch_base_into_passes_the_token_only_to_its_own_repository", async () => {
    const tip = baseMoves("src/b.ts", "export const b = 4;\n");
    const got = await fetchBaseInto({
      cwd: repo.dir,
      head: git(repo.dir, "rev-parse", "HEAD"),
      baseBranch: "main",
      url: repo.remote,
      token: "ghs_not_a_real_token",
    });
    expect(got.tip).toBe(tip);
    expect(got.pack?.length).toBeGreaterThan(0);
    // It writes nothing into the run's repository: the objects are not there until the pack is taken in.
    expect(() => git(repo.dir, "cat-file", "-t", tip)).toThrow();
    // Nothing of the token is left in the run's repository.
    expect(git(repo.dir, "config", "--list", "--local")).not.toContain("ghs_not_a_real_token");
  });
});

// The binding of an agent's tool call is made by the server's resolver (`localPluginRuns`), not by the run's own
// plugin steps: the base branch must come through it too (F28 live, run r_0mxsp0eri_t93t).
describe("e2e F28 an agent's tool call on the step reaches the base", () => {
  beforeEach(() => {
    repo = makeRepo();
    boxed = [];
  });

  /** A plugin's connection (a stand-in for github, whose id is kodel's) on a run whose state is `state`, with the tool `sync` calling `method`. */
  async function connection(
    state: { status: RunStatus; baseBranch?: string },
    method: string,
    branch = "kodel/run-1",
  ) {
    const folder = mkdtempSync(join(tmpdir(), "kodel-f28-plugin-"));
    dirs.push(folder);
    writeFileSync(
      join(folder, "kodel-plugin.json"),
      JSON.stringify({
        id: "hub",
        version: "0.1.0",
        api: 1,
        entry: "plugin.mjs",
        permissions: { read: ["**"], push: { workflows: false } },
        tools: [{ name: "sync", description: "Sync.", input: { type: "object", properties: {} } }],
      }),
    );
    writeFileSync(join(folder, "plugin.mjs"), "export default {};\n");
    const stateBase = mkdtempSync(join(tmpdir(), "kodel-f28-state-"));
    dirs.push(stateBase);
    const entry: CatalogEntry = { transport: { kind: "plugin", from: folder, options: {} } };
    if (entry.transport.kind !== "plugin") throw new Error("not a plugin");
    const inspected = await inspectToolsPlugin("hub", entry.transport, stateBase);
    const answers: unknown[] = [];
    // The process is never started (api 2 needs Node 25): a stand-in answers the tool by calling the node's method as
    // the plugin's process would, with the call's binding.
    const pool = {
      use: async <T>(
        _key: unknown,
        make: () => PluginProcess,
        work: (proc: PluginProcess) => Promise<T>,
      ): Promise<T> => {
        const options = (make() as unknown as { o: PluginProcessOptions }).o;
        const host = options.hostMethods?.[method];
        const proc = {
          call: async (_m: string, _p: unknown, opts: Parameters<PluginProcess["call"]>[2]) => {
            if (opts.run !== undefined && host !== undefined) {
              answers.push(
                await host(
                  {},
                  {
                    id: "c_1",
                    plugin: "hub",
                    role: "tools",
                    readOnly: false,
                    project: "p",
                    run: opts.run,
                    signal: new AbortController().signal,
                  },
                ).catch((e: KodelError) => e),
              );
            }
            return { content: [{ type: "text", text: "done" }] };
          },
        } as unknown as PluginProcess;
        return work(proc);
      },
    } as unknown as PluginProcessPool;
    const spec = { nodes: [{ slug: "pr", push: true }] } as unknown as PipelineSpec;
    const runs = localPluginRuns({
      run: {
        runId: "r-1",
        pinnedPipeline: async () => ({ spec }),
        state: async () => state,
        pluginRun: async () => ({
          cwd: repo.dir,
          repos: [{ name: "app", dir: repo.dir, branch, base: repo.base, remote: repo.remote }],
        }),
      },
      open: async () => [{ slug: "pr", attempt: 1 }],
      base: stateBase,
      env: {},
      sandbox: () => box,
    });
    const plugin = await connectToolsPlugin({
      id: "hub",
      entry,
      base: stateBase,
      approved: pluginConfigHash(entry, inspected),
      project: "p",
      sandbox: () => box,
      pool,
      runBindings: new RunBindings(),
      runs,
    });
    await plugin.callTool(
      "sync",
      {},
      {
        signal: AbortSignal.timeout(30_000),
        timeoutMs: 30_000,
        run: { id: "r-1", attempt: 1, step: "pr" },
      },
    );
    await plugin.close();
    return answers;
  }

  test("e2e_f28_an_agents_tool_call_fetches_the_base_branch_of_the_runs_state", async () => {
    const tip = baseMoves("docs/a.md", "one\nupstream two\nthree\n");
    const answers = await connection(
      { status: "running", baseBranch: "main" },
      "host.run.fetchBase",
    );
    expect(answers).toEqual([
      { branch: "main", tip, merged: false, behind: 1, conflicts: ["docs/a.md"] },
    ]);
    expect(git(repo.dir, "cat-file", "-t", tip)).toBe("commit");
  });

  test("e2e_f28_a_run_whose_state_names_no_base_branch_is_still_refused", async () => {
    baseMoves("docs/a.md", "one\nupstream two\nthree\n");
    const [answer] = await connection({ status: "running" }, "host.run.fetchBase");
    expect(answer).toBeInstanceOf(KodelError);
    expect((answer as KodelError).code).toBe("PLUGIN_PERMISSION_DENIED");
    expect((answer as KodelError).message).toContain("knows no base branch");
    expect(boxed).toEqual([]);
  });

  test("e2e_f28_an_agents_push_to_the_base_branch_of_the_runs_state_is_refused", async () => {
    // A run whose branch is its base, on a remote with no HEAD: only the run's base branch makes the push forbidden.
    git(repo.dir, "remote", "set-head", "origin", "--delete");
    git(repo.dir, "checkout", "-q", "main");
    const before = git(repo.remote, "rev-parse", "main");
    git(repo.dir, "commit", "-q", "--allow-empty", "-m", "on the base");
    const [answer] = await connection(
      { status: "running", baseBranch: "main" },
      "host.run.push",
      "main",
    );
    expect(answer).toBeInstanceOf(KodelError);
    expect((answer as KodelError).code).toBe("PLUGIN_PERMISSION_DENIED");
    expect((answer as KodelError).message).toContain("the base of the run's work");
    expect(git(repo.remote, "rev-parse", "main")).toBe(before);
  });
});
