/**
 * `ctx.run.exec` under the node's real `disk` sandbox (macOS Seatbelt, Linux bubblewrap): the command runs in the copy
 * as its area, so the run's own working copy and its branch are closed to it, and only what the node carries back
 * reaches the run. Skipped where the sandbox does not work; `KODEL_REQUIRE_SANDBOX=1` makes that a failure.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callRun, type RunBinding } from "../src/plugins/run-access";
import { DiskSandbox, detectDiskBackend } from "../src/sandbox";

const backend = detectDiskBackend();
const skip = backend.ok ? undefined : `the disk sandbox does not work here: ${backend.reason}`;
if (skip !== undefined) {
  if (process.env.KODEL_REQUIRE_SANDBOX === "1") throw new Error(`plugin exec sandbox: ${skip}`);
  console.log(`plugin exec sandbox skipped: ${skip}`);
}
const real = test.skipIf(skip !== undefined);

const top = realpathSync(mkdtempSync(join(tmpdir(), "papi6-box-")));
afterAll(() => rmSync(top, { recursive: true, force: true }));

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

describe("papi6 exec in the node's sandbox", () => {
  real("papi6_exec_runs_in_the_workspace_sandbox_on_a_copy", async () => {
    const dir = join(top, "repo");
    mkdirSync(join(dir, "docs"), { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "docs", "a.md"), "one\n");
    writeFileSync(join(dir, "package.json"), "{}\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "base");
    const base = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "-b", "kodel/run-1");
    const state = join(top, "state");
    mkdirSync(state);
    const sandbox = new DiskSandbox({
      stateBase: state,
      backend: backend as Extract<typeof backend, { ok: true }>,
      homeDir: join(top, "home"),
    });
    const binding: RunBinding = {
      plugin: "fix",
      run: { id: "r-1", attempt: 1 },
      repos: [{ name: "app", dir, branch: "kodel/run-1", base, baseBranch: "main" }],
      permissions: { write: [{ path: "docs/**" }], exec: [{ command: "sh -c *" }] },
      sandbox: () => sandbox,
      live: () => true,
      env: { PATH: process.env.PATH },
    };
    // The run's own files and refs are outside the copy's area: the sandbox refuses those writes, and what the command
    // wrote in the copy under `write` is carried back.
    const out = (await callRun(binding, "host.run.exec", {
      command: [
        "sh",
        "-c",
        `echo fixed > docs/a.md; echo evil > ${join(dir, "package.json")}; echo 0000 > ${join(dir, ".git", "refs", "heads", "main")}; true`,
      ],
    })) as { code: number; stderr: string };
    expect(out.code).toBe(0);
    expect(readFileSync(join(dir, "docs", "a.md"), "utf8")).toBe("fixed\n");
    expect(readFileSync(join(dir, "package.json"), "utf8")).toBe("{}\n");
    expect(git(dir, "rev-parse", "main")).toBe(base);
    expect(git(dir, "worktree", "list").split("\n")).toHaveLength(1);
    // read, write, diff and head are done inside the same sandbox.
    const rw: RunBinding = {
      ...binding,
      permissions: { read: [{ path: "**" }], write: [{ path: "docs/**" }] },
    };
    await callRun(rw, "host.run.write", { path: "docs/new/b.md", text: "b\n" });
    expect(await callRun(rw, "host.run.read", { path: "docs/new/b.md" })).toBe("b\n");
    const d = (await callRun(rw, "host.run.diff", {})) as { diff: string };
    expect(d.diff).toContain("+fixed");
    expect(d.diff).toContain("docs/new/b.md");
    expect(await callRun(rw, "host.run.head", {})).toEqual({ head: base, clean: false });
  });
});
