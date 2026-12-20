/**
 * The engine's checks of the code host on the node (plugin api 2, part 7): `pr_current` and `ci_green` read the run's
 * `HEAD` and worktree themselves and ask any code host through its contract; they never push. A fake code host stands
 * in for the plugin.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckRun, PullRequest } from "@kodel-ai/pipeline-core";
import {
  codeHostRunner,
  ensureProjectIdentity,
  type OpenedCodeHost,
  type RunHostContext,
} from "../src";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

async function worktree(): Promise<{
  root: string;
  head: string;
  env: Record<string, string | undefined>;
}> {
  const root = mkdtempSync(join(tmpdir(), "kodel-papi7-code-"));
  const state = mkdtempSync(join(tmpdir(), "kodel-papi7-state-"));
  dirs.push(root, state);
  const env = { ...process.env, KODEL_STATE_DIR: state };
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a.txt"), "a\n");
  git(root, "add", "a.txt");
  git(root, "commit", "-q", "-m", "first");
  git(root, "remote", "add", "origin", "https://github.com/acme/app.git");
  git(root, "checkout", "-q", "-b", "kodel/r1");
  // The node knows the project, as `project add` makes it: its origin is recorded then.
  await ensureProjectIdentity(root, env);
  return { root, head: git(root, "rev-parse", "HEAD"), env };
}

function fakeHost(
  pr: PullRequest | undefined,
  checks: CheckRun[][],
): OpenedCodeHost & { pushed: number } {
  let asked = 0;
  return {
    contract: 2,
    plugin: "fake",
    pushed: 0,
    resolveRepo: async () => ({ host: "github.com", owner: "acme", name: "app" }),
    defaultBranch: async () => "main",
    findPr: async () => pr,
    openPr: async () => {
      throw new Error("a check never opens a pull request");
    },
    getPr: async () => pr,
    updatePr: async () => {
      throw new Error("a check never changes a pull request");
    },
    checks: async () => ({
      checks: checks[Math.min(asked++, checks.length - 1)] ?? [],
      required_known: true,
    }),
    failedLogs: async () => [],
    rerunFailed: async () => {
      throw new Error("a check never reruns");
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

describe("papi7 the checks of the code host on the node", () => {
  test("papi7_pr_current_compares_the_pr_with_the_head_the_node_reads", async () => {
    const { root, head, env } = await worktree();
    const pr = (over: Partial<PullRequest> = {}): PullRequest => ({
      number: 3,
      url: "https://github.com/acme/app/pull/3",
      head_sha: head,
      head_ref: "kodel/r1",
      base_ref: "alpha",
      draft: false,
      state: "open",
      mergeable: true,
      ...over,
    });
    const run = (p: PullRequest | undefined) =>
      codeHostRunner({
        base: root,
        projectRoot: root,
        env,
        openHost: async () => fakeHost(p, []),
      });
    expect(await run(pr()).checkCode?.("pr_current", ctx(root), {}, "alpha")).toMatchObject({
      passed: true,
    });
    // the base the run goes back into, unless the check names its own; the default branch without either
    expect(await run(pr()).checkCode?.("pr_current", ctx(root), {}, undefined)).toMatchObject({
      passed: false,
      reason: expect.stringMatching(/not into main/),
    });
    expect(
      await run(pr()).checkCode?.("pr_current", ctx(root), { base: "alpha" }, undefined),
    ).toMatchObject({
      passed: true,
    });
    expect(
      await run(pr({ head_sha: "f".repeat(40) })).checkCode?.("pr_current", ctx(root), {}, "alpha"),
    ).toMatchObject({ passed: false, reason: expect.stringMatching(/push the run's HEAD/) });
    writeFileSync(join(root, "dirty.txt"), "x\n");
    expect(await run(pr()).checkCode?.("pr_current", ctx(root), {}, "alpha")).toMatchObject({
      passed: false,
      reason: expect.stringMatching(/uncommitted/),
    });
  });

  test("papi7_ci_green_waits_for_the_checks_of_the_pushed_head", async () => {
    const { root, head, env } = await worktree();
    const pr: PullRequest = {
      number: 3,
      url: "u",
      head_sha: head,
      head_ref: "kodel/r1",
      base_ref: "main",
      draft: false,
      state: "open",
      mergeable: true,
    };
    const going: CheckRun = { id: "1", name: "test", status: "in_progress", required: true };
    const red: CheckRun = { ...going, status: "completed", conclusion: "failure" };
    const green: CheckRun = { ...going, status: "completed", conclusion: "success" };
    const sleeps: number[] = [];
    let clock = 0;
    const make = (seq: CheckRun[][], p: PullRequest | null = pr) =>
      codeHostRunner({
        base: root,
        projectRoot: root,
        env,
        openHost: async () => fakeHost(p ?? undefined, seq),
        pollMs: 1_000,
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      });
    expect(
      await make([[going], [going], [green]]).checkCode?.("ci_green", ctx(root), {}, undefined),
    ).toMatchObject({
      passed: true,
    });
    expect(sleeps).toEqual([1_000, 1_000]);
    // a fast check is done before a slower one shows up: green only once the set of checks holds
    const slow: CheckRun = { id: "2", name: "e2e", status: "in_progress", required: false };
    const lone: CheckRun = { ...green, required: false };
    expect(
      await make([
        [lone],
        [lone, slow],
        [lone, { ...slow, status: "completed", conclusion: "failure" }],
      ]).checkCode?.("ci_green", ctx(root), {}, undefined),
    ).toMatchObject({ passed: false, reason: expect.stringMatching(/e2e \(failure\)/) });
    expect(await make([[red]]).checkCode?.("ci_green", ctx(root), {}, undefined)).toMatchObject({
      passed: false,
      reason: expect.stringMatching(/test \(failure\)/),
    });
    expect(
      await make([[going]]).checkCode?.("ci_green", ctx(root), { wait_s: 5 }, undefined),
    ).toMatchObject({
      passed: false,
      reason: expect.stringMatching(/did not finish within 5 s/),
    });
    // a head nobody pushed: its checks say nothing
    expect(
      await make([[green]], { ...pr, head_sha: "f".repeat(40) }).checkCode?.(
        "ci_green",
        ctx(root),
        {},
        undefined,
      ),
    ).toMatchObject({ passed: false, reason: expect.stringMatching(/push the run's HEAD/) });
    expect(
      await make([[green]], null).checkCode?.("ci_green", ctx(root), {}, undefined),
    ).toMatchObject({
      passed: false,
      reason: expect.stringMatching(/no open pull request/),
    });
  });
});
