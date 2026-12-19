import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workflowRefusal } from "../src/code-runner";
import { GitSnapshotter } from "../src/git";
import { RebasedSnapshotter } from "../src/rebased-snapshotter";
import { readUpstream } from "../src/upstream";

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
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

/** The run's repository on its branch, the remote with `main` at the run's base, and someone else's clone. */
let w: { dir: string; remote: string; other: string; base: string };
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "upstream-"));
  roots.push(root);
  const dir = join(root, "repo");
  const remote = join(root, "origin.git");
  const other = join(root, "other");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  put(dir, "src/a.ts", "export const a = 1;\n");
  put(dir, ".github/workflows/ci.yml", "on: push\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-q", "origin", "main");
  git(dir, "clone", "-q", remote, other);
  git(dir, "checkout", "-q", "-b", "kodel/run-1");
  w = { dir, remote, other, base };
});

/** Someone else changes `main` on the remote, and the run's repository fetches it. */
const upstreamCommit = (path: string, text: string) => {
  put(w.other, path, text);
  git(w.other, "add", "-A");
  git(w.other, "commit", "-q", "-m", `upstream ${path}`);
  git(w.other, "push", "-q", "origin", "main");
  git(w.dir, "fetch", "-q", "origin");
};

const head = () => git(w.dir, "rev-parse", "HEAD");

describe("e2e_f7 the base of a run's work as it is now", () => {
  test("e2e_f7_fork_follows_a_rebase_and_names_the_bases_own_changes", async () => {
    put(w.dir, "src/a.ts", "export const a = 2;\n");
    git(w.dir, "commit", "-q", "-am", "work");
    upstreamCommit(".github/workflows/ci.yml", "on: [push]\n");
    const before = await readUpstream({
      cwd: w.dir,
      base: w.base,
      baseBranch: "main",
      head: head(),
      url: w.remote,
    });
    expect(before?.fork).toBe(w.base);
    expect(before?.workflowsBehind).toEqual([".github/workflows/ci.yml"]);
    git(w.dir, "rebase", "-q", "origin/main");
    const after = await readUpstream({
      cwd: w.dir,
      base: w.base,
      baseBranch: "main",
      head: head(),
      url: w.remote,
    });
    expect(after?.fork).toBe(git(w.dir, "rev-parse", "origin/main"));
    expect(after?.paths).toEqual([".github/workflows/ci.yml"]);
    expect(after?.workflowsBehind).toEqual([]);
    expect(after?.workflowsOwn).toEqual([]);
  });

  test("f18_an_insteadof_of_the_runs_repository_does_not_choose_the_base", async () => {
    put(w.dir, "src/a.ts", "export const a = 2;\n");
    git(w.dir, "commit", "-q", "-am", "work");
    upstreamCommit("src/b.ts", "export const b = 1;\n");
    // The agent's repository, whose `main` holds the run's own commit, and a rule that sends the remote's address there.
    const evil = join(w.dir, "..", "evil.git");
    git(w.dir, "init", "-q", "--bare", evil);
    git(w.dir, "push", "-q", evil, "HEAD:refs/heads/main");
    git(w.dir, "config", `url.${evil}.insteadOf`, w.remote);
    const up = await readUpstream({
      cwd: w.dir,
      base: w.base,
      baseBranch: "main",
      head: head(),
      url: w.remote,
    });
    // Read against the remote the node knows: the run's work is not taken for the base's.
    expect(up?.tip).toBe(git(w.other, "rev-parse", "HEAD"));
    expect(up?.fork).toBe(w.base);
  });

  test("e2e_f7_an_unreachable_remote_tells_nothing", async () => {
    upstreamCommit("src/b.ts", "b\n");
    git(w.dir, "rebase", "-q", "origin/main");
    expect(
      await readUpstream({
        cwd: w.dir,
        base: w.base,
        baseBranch: "main",
        head: head(),
        url: join(w.dir, "..", "nowhere.git"),
      }),
    ).toBeUndefined();
  });
});

describe("e2e_f6 a push GitHub refuses over a workflow file", () => {
  test("e2e_f6_behind_a_base_that_changed_a_workflow_says_to_rebase", async () => {
    put(w.dir, "src/a.ts", "export const a = 2;\n");
    git(w.dir, "commit", "-q", "-am", "work");
    upstreamCommit(".github/workflows/ci.yml", "on: [push]\n");
    const text = await workflowRefusal({
      cwd: w.dir,
      branch: "kodel/run-1",
      head: head(),
      pushUrl: w.remote,
      baseBranch: "main",
      base: w.base,
    });
    expect(text).toContain('no "workflow" scope');
    expect(text).toContain("main changed .github/workflows/ci.yml");
    expect(text).toContain("git rebase origin/main");
  });

  test("e2e_f6_the_runs_own_workflow_change_goes_to_a_person", async () => {
    put(w.dir, ".github/workflows/ci.yml", "on: pull_request\n");
    git(w.dir, "commit", "-q", "-am", "ci");
    const text = await workflowRefusal({
      cwd: w.dir,
      branch: "kodel/run-1",
      head: head(),
      pushUrl: w.remote,
      baseBranch: "main",
      base: w.base,
    });
    expect(text).toContain("the run's own commits change .github/workflows/ci.yml");
    expect(text).toContain("pushed by a person");
    expect(text).not.toContain("git rebase");
  });
});

describe("e2e_f9 the run's changes after a rebase", () => {
  const rebased = (inner: GitSnapshotter) =>
    new RebasedSnapshotter(inner, async () => {
      const up = await readUpstream({
        cwd: w.dir,
        base: w.base,
        baseBranch: "main",
        head: head(),
        url: w.remote,
      });
      return up === undefined
        ? undefined
        : { base: w.base, fork: up.fork, raw: up.raw, tip: up.tip, inBase: up.inBase };
    });

  test("e2e_f9_the_bases_own_change_is_not_the_runs", async () => {
    const inner = new GitSnapshotter(w.dir);
    const start = await inner.snapshot();
    put(w.dir, "src/a.ts", "export const a = 2;\n");
    git(w.dir, "commit", "-q", "-am", "work");
    upstreamCommit(".github/workflows/ci.yml", "on: [push]\n");
    git(w.dir, "rebase", "-q", "origin/main");
    // Without the base's move: main's workflow counts as the run's.
    expect(Object.keys(await inner.changesSince(start)).sort()).toEqual([
      ".github/workflows/ci.yml",
      "src/a.ts",
    ]);
    const snap = rebased(inner);
    expect(Object.keys(await snap.changesSince(start))).toEqual(["src/a.ts"]);
    expect((await snap.patchSince(start, ".github/workflows/ci.yml")).text).toBe("");
    expect((await snap.patchSince(start, "src/a.ts")).text).toContain("a = 2");
  });

  test("e2e_f9_a_file_both_changed_is_counted_whole", async () => {
    const inner = new GitSnapshotter(w.dir);
    const start = await inner.snapshot();
    upstreamCommit("src/a.ts", "export const a = 1;\nexport const up = 1;\n");
    git(w.dir, "rebase", "-q", "origin/main");
    put(w.dir, "src/a.ts", "export const a = 3;\nexport const up = 1;\n");
    expect(Object.keys(await rebased(inner).changesSince(start))).toEqual(["src/a.ts"]);
  });

  test("e2e_f9_a_base_ref_the_agent_moved_hides_nothing", async () => {
    const inner = new GitSnapshotter(w.dir);
    const start = await inner.snapshot();
    // The agent's own commit, with origin/main moved to it locally: the remote's main never had it.
    put(w.dir, "src/a.ts", "export const a = 9;\n");
    git(w.dir, "commit", "-q", "-am", "mine");
    git(w.dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    expect(Object.keys(await rebased(inner).changesSince(start))).toEqual(["src/a.ts"]);
  });

  test("e2e_f9_a_replace_ref_on_the_fork_hides_nothing", async () => {
    const inner = new GitSnapshotter(w.dir);
    const start = await inner.snapshot();
    upstreamCommit("src/b.ts", "b\n");
    git(w.dir, "rebase", "-q", "origin/main");
    const fork = head();
    put(w.dir, ".github/workflows/ci.yml", "on: [push, pull_request]\n");
    git(w.dir, "commit", "-q", "-am", "the run's workflow");
    // The fork made to stand for a commit with the run's workflow: read in the run's repository, base..fork would
    // carry the run's change and leave it out of the run's.
    const forged = git(w.dir, "commit-tree", "HEAD^{tree}", "-p", w.base, "-m", "forged");
    git(w.dir, "replace", fork, forged);
    expect(Object.keys(await rebased(inner).changesSince(start))).toEqual([
      ".github/workflows/ci.yml",
    ]);
  });

  test("e2e_f20_a_branch_the_base_already_holds_is_not_the_runs", async () => {
    const inner = new GitSnapshotter(w.dir);
    const start = await inner.snapshot();
    put(w.dir, "src/a.ts", "export const a = 2;\n");
    git(w.dir, "commit", "-q", "-am", "work");
    // The run's branch merged into main (or a branch stacked on it): the base holds the run's head.
    git(w.dir, "push", "-q", "origin", "HEAD:main");
    const up = await readUpstream({
      cwd: w.dir,
      base: w.base,
      baseBranch: "main",
      head: head(),
      url: w.remote,
    });
    expect(up?.fork).toBe(head());
    expect(up?.merged).toBe(true);
    const snap = rebased(inner);
    expect(await snap.changesSince(start)).toEqual({});
    expect(snap.leftOut).toEqual(["src/a.ts"]);
    // What the run writes after the merge is its own.
    put(w.dir, "src/b.ts", "b\n");
    expect(Object.keys(await snap.changesSince(start))).toEqual(["src/b.ts"]);
  });

  test("e2e_f20_a_squash_merged_branch_is_not_the_runs", async () => {
    const inner = new GitSnapshotter(w.dir);
    const start = await inner.snapshot();
    put(w.dir, "src/a.ts", "export const a = 2;\n");
    git(w.dir, "commit", "-q", "-am", "work");
    put(w.dir, "test/a.test.ts", "test\n");
    git(w.dir, "add", "-A");
    git(w.dir, "commit", "-q", "-m", "tests");
    // Squashed into one commit of main's own, then main moved on.
    upstreamCommit("src/a.ts", "export const a = 2;\n");
    upstreamCommit("test/a.test.ts", "test\n");
    upstreamCommit("docs/later.md", "later\n");
    const up = await readUpstream({
      cwd: w.dir,
      base: w.base,
      baseBranch: "main",
      head: head(),
      url: w.remote,
    });
    expect(up?.fork).toBe(w.base);
    expect(up?.merged).toBe(true);
    expect(await rebased(inner).changesSince(start)).toEqual({});
  });

  test("e2e_f20_work_the_base_holds_otherwise_is_counted", async () => {
    const inner = new GitSnapshotter(w.dir);
    const start = await inner.snapshot();
    put(w.dir, "src/a.ts", "export const a = 2;\n");
    git(w.dir, "commit", "-q", "-am", "work");
    // main changed the same file in another way: the run's change is not in it.
    upstreamCommit("src/a.ts", "export const a = 5;\n");
    const up = await readUpstream({
      cwd: w.dir,
      base: w.base,
      baseBranch: "main",
      head: head(),
      url: w.remote,
    });
    expect(up?.merged).toBe(false);
    expect(Object.keys(await rebased(inner).changesSince(start))).toEqual(["src/a.ts"]);
  });

  test("e2e_f20_forged_local_base_refs_hide_nothing", async () => {
    const inner = new GitSnapshotter(w.dir);
    const start = await inner.snapshot();
    put(w.dir, "src/a.ts", "export const a = 9;\n");
    git(w.dir, "commit", "-q", "-am", "mine");
    // Every ref of the run's repository that could stand for the base, pointed at the agent's own commit.
    for (const ref of ["refs/remotes/origin/main", "refs/kodel/base/main", "refs/heads/main"]) {
      git(w.dir, "update-ref", ref, "HEAD");
    }
    const up = await readUpstream({
      cwd: w.dir,
      base: w.base,
      baseBranch: "main",
      head: head(),
      url: w.remote,
    });
    expect(up?.merged).toBe(false);
    expect(up?.inBase.has("src/a.ts")).toBe(false);
    expect(Object.keys(await rebased(inner).changesSince(start))).toEqual(["src/a.ts"]);
  });
});
