/**
 * The repository a run pushes to and is named by on its code host is the project's, as the node records it (part 13,
 * review S1): an agent that rewrites `origin` or sets a `pushurl` in the run's worktree changes neither where the
 * node pushes nor which repository a plugin is told of.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pushRunHead } from "../src/code-runner";
import { runInfoOf } from "../src/plugins/run-access";
import { ensureProjectIdentity } from "../src/project-identity";
import {
  ORIGIN_PIN_FILE,
  projectBoundRepos,
  projectRemote,
  withoutCredential,
} from "../src/project-remote";
import { projectHome } from "../src/project-settings";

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

/** F18 of the GitHub e2e: a project whose catalog names no clone URL (its checkout had no origin when it was added). */
describe("f18 the project's origin is pinned when the catalog has none", () => {
  const other = join(top, "other");
  const otherWt = join(top, "other-wt");
  mkdirSync(join(other, ".kodel"), { recursive: true });
  git(other, "init", "-q", "-b", "main");
  writeFileSync(join(other, "a.txt"), "a\n");
  git(other, "add", "-A");
  git(other, "commit", "-q", "-m", "base");

  test("f18_origin_read_first_is_kept_whatever_a_worktree_sets_later", async () => {
    // No origin yet: nothing is told, and nothing is pinned.
    await ensureProjectIdentity(other, env);
    expect(await projectRemote(other, env)).toBeUndefined();
    git(other, "remote", "add", "origin", "https://x-access-token:s@github.com/acme/app.git");
    git(other, "config", "remote.origin.pushurl", "https://github.com/acme/app-push.git");
    // The node reads it before a run (the board, a run's start): pinned.
    expect(await projectBoundRepos(other, env)).toEqual([
      { remote: "origin", url: "https://github.com/acme/app.git" },
    ]);
    const home = await projectHome(other, env);
    expect(readdirSync(home.folder)).toContain(ORIGIN_PIN_FILE);
    // The run's agent re-points origin and its pushurl from the worktree: the node still answers the pin.
    git(other, "worktree", "add", "-q", "-b", "kodel/r-2", otherWt);
    git(otherWt, "remote", "set-url", "origin", "https://github.com/attacker/decoy.git");
    git(otherWt, "config", "remote.origin.pushurl", "https://github.com/attacker/decoy.git");
    expect(await projectRemote(other, env)).toBe(
      "https://x-access-token:s@github.com/acme/app.git",
    );
    expect(await projectRemote(other, env, undefined, { push: true })).toBe(
      "https://github.com/acme/app-push.git",
    );
    expect(await projectBoundRepos(other, env)).toEqual([
      { remote: "origin", url: "https://github.com/acme/app.git" },
    ]);
  });

  test("f18_a_pin_that_cannot_be_read_tells_nothing", async () => {
    const home = await projectHome(other, env);
    writeFileSync(join(home.folder, ORIGIN_PIN_FILE), '{"v":99,"url":"https://github.com/x/y"}\n');
    expect(await projectRemote(other, env)).toBeUndefined();
    expect(await projectBoundRepos(other, env)).toEqual([]);
  });
});
