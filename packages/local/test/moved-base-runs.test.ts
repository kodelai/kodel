// A run whose base branch moved on (the agent rebased onto it), and a run that goes on with the work of an earlier run of
// its task: what counts as the run's changes.
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePipeline } from "@kodel-ai/pipeline-core";
import { LocalHost } from "../src/host";
import { writeRoots } from "../src/node-roots";
import { ensureProjectIdentity } from "../src/project-identity";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

const put = (dir: string, path: string, text: string) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
};

/** A project of the node: origin with `main`, the person's checkout, and someone else's clone that moves `main`. */
async function fixture(pipeline: string) {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "kodel-moved-")));
  dirs.push(top);
  const base = join(top, "state");
  const origin = join(top, "origin.git");
  const other = join(top, "other");
  const repo = join(top, "repo");
  mkdirSync(base, { recursive: true });
  git(top, "init", "-q", "--bare", "-b", "main", origin);
  git(top, "clone", "-q", origin, other);
  put(other, "src/a.ts", "export const a = 1;\n");
  put(other, ".github/workflows/ci.yml", "on: push\n");
  git(other, "add", ".");
  git(other, "commit", "-q", "-m", "one");
  git(other, "push", "-q", "origin", "HEAD:main");
  git(top, "clone", "-q", origin, repo);
  mkdirSync(join(base, "projects", "p-1"), { recursive: true });
  await writeRoots(base, [{ id: "p-1", path: repo }]);
  await ensureProjectIdentity(repo, { ...process.env, KODEL_STATE_DIR: base });
  const host = new LocalHost(parsePipeline(pipeline), {
    root: repo,
    storeRoot: join(base, "projects", "p-1"),
    heartbeatMs: 0,
    environment: { ...process.env, KODEL_STATE_DIR: base },
  });
  const upstream = (path: string, text: string) => {
    put(other, path, text);
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", `upstream ${path}`);
    git(other, "push", "-q", "origin", "HEAD:main");
  };
  return { host, upstream };
}

const WRITE = ["name: demo", "nodes:", "  - slug: write", "    kind: agent", "    prompt: go"].join(
  "\n",
);

const changedFiles = (report: { kind: string; files?: Record<string, number> }) =>
  report.kind === "changes" ? Object.keys(report.files ?? {}).sort() : report;

describe("e2e_f9 the changes of a run whose base moved", () => {
  test("e2e_f9_after_a_rebase_the_bases_workflow_is_not_in_the_runs_changes", async () => {
    const f = await fixture(WRITE);
    const { run, workdir } = await f.host.start("one", { worktree: { mode: "auto" } });
    const dir = workdir?.path as string;
    put(dir, "src/a.ts", "export const a = 2;\n");
    git(dir, "commit", "-q", "-am", "work");
    f.upstream(".github/workflows/ci.yml", "on: [push, pull_request]\n");
    git(dir, "fetch", "-q", "origin");
    git(dir, "rebase", "-q", "origin/main");
    expect(changedFiles(await run.changesSinceStart())).toEqual(["src/a.ts"]);
  });
});

describe("e2e_f11 a run that goes on with the work of an earlier run of its task", () => {
  const PIPELINE = [
    "name: demo",
    "nodes:",
    "  - slug: implement",
    "    kind: agent",
    "    prompt: go",
    "    checks:",
    "      - { kind: diff, paths: ['src/**'] }",
    "      - { kind: diff, since: run, paths: ['src/**'] }",
  ].join("\n");

  test("e2e_f11_the_earlier_work_is_said_and_counted_from_the_workspaces_base", async () => {
    const f = await fixture(PIPELINE);
    const first = await f.host.start("one", {
      worktree: { mode: "auto" },
      taskKey: "KDL-1",
    });
    const dir = first.workdir?.path as string;
    const began = git(dir, "rev-parse", "HEAD");
    put(dir, "src/a.ts", "export const a = 2;\n");
    git(dir, "commit", "-q", "-am", "the first run's work");
    await first.run.cancel();
    const second = await f.host.start("one again", {
      worktree: { mode: "auto" },
      taskKey: "KDL-1",
    });
    expect(second.workdir?.path).toBe(dir);
    expect(second.workdir?.base).toBe(began);
    expect(second.workdir?.note).toContain("goes on with the work of an earlier run of task KDL-1");
    expect(second.workdir?.note).toContain("1 commit");
    const journal = await f.host.store.readJournal(second.run.runId);
    const started = journal.find((r) => r.event === "run_started");
    expect(started?.earlier_work).toBe(true);
    expect(String(started?.workdir_note)).toContain("earlier run");
    // The work already done is the run's: neither the run's list nor the first step's `diff` says nothing changed.
    expect(changedFiles(await second.run.changesSinceStart())).toEqual(["src/a.ts"]);
    const next = await second.run.nextStep({});
    expect(next).toMatchObject({ node: { slug: "implement", attempt: 1 } });
    await second.run.completeStep("implement", 1, "already done");
    await second.run.settle();
    const after = await second.run.state();
    expect(after.nodes.implement?.lastFailure).toBeUndefined();
    expect(after.status).toBe("completed");
  });
});
