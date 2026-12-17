/**
 * The repository a run pushes to and is named by on its code host is the project's, as the node records it (part 13,
 * review S1): an agent that rewrites `origin` or sets a `pushurl` in the run's worktree changes neither where the
 * node pushes nor which repository a plugin is told of.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pushRunHead } from "../src/code-runner";
import { runInfoOf } from "../src/plugins/run-access";
import { ensureProjectIdentity } from "../src/project-identity";
import { projectRemote, withoutCredential } from "../src/project-remote";

const top = realpathSync(mkdtempSync(join(tmpdir(), "papi13-remote-")));
afterAll(() => rmSync(top, { recursive: true, force: true }));

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();

const state = join(top, "state");
const env = { ...process.env, KODEL_STATE_DIR: state };
const theirs = join(top, "theirs.git");
const evil = join(top, "evil.git");
const root = join(top, "project");
const worktree = join(top, "wt");

mkdirSync(state);
git(top, "init", "-q", "--bare", theirs);
git(top, "init", "-q", "--bare", evil);
mkdirSync(join(root, ".kodel"), { recursive: true });
git(root, "init", "-q", "-b", "main");
writeFileSync(join(root, ".kodel", "config.yaml"), "version: 1\n");
writeFileSync(join(root, "a.txt"), "a\n");
git(root, "add", "-A");
git(root, "commit", "-q", "-m", "base");
git(root, "remote", "add", "origin", `file://${theirs}`);
git(root, "worktree", "add", "-q", "-b", "kodel/r-1", worktree);
writeFileSync(join(worktree, "a.txt"), "b\n");
git(worktree, "commit", "-qam", "work");

describe("papi13 the run's remote is the project's", () => {
  test("papi13_a_rewritten_origin_or_pushurl_in_the_worktree_is_ignored", async () => {
    // The node registers the project: its catalog keeps the clone URL it had then.
    await ensureProjectIdentity(root, env);
    // The agent rewrites the remote in its worktree (the config is shared with the main checkout).
    git(worktree, "remote", "set-url", "origin", `file://${evil}`);
    git(worktree, "config", "remote.origin.pushurl", `file://${evil}`);
    const remote = await projectRemote(root, env);
    expect(remote).toBe(`file://${theirs}`);
    const head = git(worktree, "rev-parse", "HEAD");
    await pushRunHead({
      cwd: worktree,
      branch: "kodel/r-1",
      credential: async () => undefined,
      pushUrl: remote as string,
    });
    expect(git(theirs, "rev-parse", "refs/heads/kodel/r-1")).toBe(head);
    expect(() => git(evil, "rev-parse", "--verify", "--quiet", "refs/heads/kodel/r-1")).toThrow();
    // A plugin is told the node's remote, never the worktree's.
    const info = await runInfoOf({
      plugin: "github",
      run: { id: "r-1", attempt: 1 },
      repos: [{ name: "app", dir: worktree, branch: "kodel/r-1", remote: remote as string }],
      permissions: undefined,
      sandbox: () => {
        throw new Error("not used");
      },
      live: () => true,
    } as never);
    expect(info.repos[0]?.remote).toBe(`file://${theirs}`);
  });

  test("papi13_a_credential_in_a_remote_is_never_told", () => {
    expect(withoutCredential("https://x-access-token:ab/cd@github.com/acme/app.git")).toBe(
      "https://github.com/acme/app.git",
    );
    expect(withoutCredential("https://user@github.com/acme/app")).toBe(
      "https://github.com/acme/app",
    );
    expect(withoutCredential("git@github.com:acme/app.git")).toBe("git@github.com:acme/app.git");
  });
});
