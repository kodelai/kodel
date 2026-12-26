/**
 * What the run's journal keeps of a plugin tool's answer (part 13, review S3/C1 and S5): only the pull request of an
 * answer, only for a plugin whose view shows pull requests, redacted; an answer a record may not hold is left out and
 * the call is journaled all the same. The fake GitHub of kodel's tests is reached with the sign-in on the loopback only.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPipelineHost, type LocalRun } from "../src";
import { pullRequestOf } from "../src/connectors/plugin";
import { sameOrigin } from "../src/plugins/auth-service";

let dir: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-papi13j-")));
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  await writeFile(
    join(dir, ".kodel", "pipelines", "demo.yaml"),
    "name: demo\nnodes:\n  - slug: pr\n    kind: agent\n    prompt: open it\nedges: []\n",
  );
  await writeFile(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
  await writeFile(join(dir, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
});
const started: LocalRun[] = [];
afterEach(async () => {
  await Promise.all(started.splice(0).map((r) => r.settle().catch(() => undefined)));
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const journal = async (runId: string) =>
  (await readFile(join(dir, ".kodel", "runs", runId, "journal.jsonl"), "utf8"))
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>);

describe("papi13 a tool's answer in the journal", () => {
  test("papi13_an_answer_a_record_may_not_hold_is_left_out_and_the_call_kept", async () => {
    const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
    const { run: first } = await host.start({ pipeline: "demo", task: "t", restart: false });
    const run = (await host.open(first.runId)) as LocalRun;
    started.push(run);
    const effects = { methods: ["GET"], wrote: false, pushed: false };
    await run.notePluginToolCall({
      node: "pr",
      attempt: 1,
      plugin: "github",
      tool: "pr_get",
      ok: true,
      durationMs: 1,
      effects,
      result: { pull_request: { number: 7 }, next_token: "x" },
    });
    await run.notePluginToolCall({
      node: "pr",
      attempt: 1,
      plugin: "github",
      tool: "pr_get",
      ok: true,
      durationMs: 1,
      effects,
      result: { pull_request: { number: 8 } },
    });
    const calls = (await journal(first.runId)).filter((r) => r.event === "plugin_call");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.result).toBeUndefined();
    expect(calls[1]?.result).toEqual({ pull_request: { number: 8 } });
  });

  test("papi13_only_the_pull_request_of_an_answer_is_kept", () => {
    expect(
      pullRequestOf({
        pull_request: {
          number: 7,
          repo: "acme/app",
          body: "long text",
          token: "t",
          nested: { a: 1 },
        },
        logs: ["…"],
      }),
    ).toEqual({ pull_request: { number: 7, repo: "acme/app" } });
    expect(pullRequestOf({ logs: [] })).toBeUndefined();
    expect(pullRequestOf({ pull_request: null })).toBeUndefined();
  });

  test("papi13_the_fake_github_takes_the_sign_in_on_the_loopback_only", () => {
    expect(sameOrigin("http://127.0.0.1:5000/repos", "http://127.0.0.1:5000")).toBe(true);
    expect(sameOrigin("https://evil.example/repos", "https://evil.example")).toBe(false);
    expect(sameOrigin("http://127.0.0.1:5001/repos", "http://127.0.0.1:5000")).toBe(false);
  });
});
