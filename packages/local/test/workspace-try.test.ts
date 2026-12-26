// TASK-8K3T: the window's Try it makes a real workspace with the setup, marked trial, checked inside, swept after an hour.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWorkspaceRecord } from "../src/workspace-records";
import { makeTrialWorkspace, sweepTrialWorkspaces, TRIAL_MAX_AGE_MS } from "../src/workspace-try";

describe("TASK-8K3T Try it", () => {
  test("t8k3t_trial_workspace_made_checked_and_swept", async () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "t8k3t-try-")));
    const base = join(top, "state");
    const folder = join(base, "projects", "app-1");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(base, "projects.yaml"),
      "version: 3\nexecutor:\n  sandbox:\n    mode: none\nprojects: []\n",
    );
    const repo = join(top, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git("add", ".");
    git("commit", "-q", "-m", "one");
    const made = await makeTrialWorkspace({
      stateBase: base,
      root: repo,
      dataDir: folder,
      env: { PATH: process.env.PATH, KODEL_SANDBOX: "none" },
      setup: { version: 2, slug: "web", name: "Web", post_setup: ["echo ready > ready.txt"] },
    });
    expect(made.check.git).toBe(true);
    const record = readWorkspaceRecord(base, made.workspace);
    expect(record?.trial).toBe(true);
    expect(record?.status).toBe("ready");
    expect(existsSync(join(record?.path as string, "ready.txt"))).toBe(true);
    // Not swept while young; swept once older than an hour.
    expect(await sweepTrialWorkspaces(base)).toBe(0);
    expect(await sweepTrialWorkspaces(base, Date.now() + TRIAL_MAX_AGE_MS + 1_000)).toBe(1);
    expect(readWorkspaceRecord(base, made.workspace)?.status).toBe("deleted");
    expect(existsSync(record?.path as string)).toBe(false);
  });
});
