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
  pinnedOrigin,
  pinOrigin,
  projectBoundRepos,
  projectRemote,
  repositoryRewrite,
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

/** F18 of the GitHub e2e: the origin the node goes on using is the one recorded with the project's identity. */
describe("f18 the project's origin is pinned with its identity, and only then", () => {
  const repo = (name: string, origin?: string) => {
    const dir = join(top, name);
    mkdirSync(join(dir, ".kodel"), { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "base");
    if (origin !== undefined) git(dir, "remote", "add", "origin", origin);
    return dir;
  };

  test("f18_an_origin_added_after_the_identity_is_never_pinned", async () => {
    const other = repo("no-origin");
    // No origin when the identity is made: nothing is told, and nothing is pinned.
    await ensureProjectIdentity(other, env);
    expect(await projectRemote(other, env)).toBeUndefined();
    // A run's agent adds one from its worktree: reads of the node (the board, a run's start, the tracker) do not take it.
    git(other, "remote", "add", "origin", `file://${evil}`);
    expect(await projectRemote(other, env)).toBeUndefined();
    expect(await projectBoundRepos(other, env)).toEqual([]);
    expect(readdirSync((await projectHome(other, env)).folder)).not.toContain(ORIGIN_PIN_FILE);
  });

  test("f18_origin_is_pinned_as_written_not_as_an_insteadof_rewrites_it", async () => {
    // A local path the catalog cannot keep as a clone URL: the pin is what the node goes on using.
    const other = repo("local-origin", theirs);
    git(other, "config", "remote.origin.pushurl", `${theirs}-push`);
    // A rewrite present when the project is added is not pinned in place of the address.
    git(other, `config`, `url.${evil}.insteadOf`, theirs);
    await ensureProjectIdentity(other, env);
    expect(await pinnedOrigin(other, env)).toEqual({ url: theirs, pushUrl: `${theirs}-push` });
    // The run's agent re-points origin and its pushurl from the worktree: the node still answers the pin.
    const wt = join(top, "local-origin-wt");
    git(other, "worktree", "add", "-q", "-b", "kodel/r-2", wt);
    git(wt, "remote", "set-url", "origin", `file://${evil}`);
    git(wt, "config", "remote.origin.pushurl", `file://${evil}`);
    expect(await projectRemote(other, env)).toBe(theirs);
    expect(await projectRemote(other, env, undefined, { push: true })).toBe(`${theirs}-push`);
    // An https origin goes to the catalog, as written too (no rewrite, no credential).
    const https = repo("https-origin", "https://x-access-token:s@github.com/acme/app.git");
    git(
      https,
      "config",
      "url.https://github.com/attacker/decoy.git.insteadOf",
      "https://x-access-token:s@github.com/acme/app.git",
    );
    await ensureProjectIdentity(https, env);
    expect(await projectBoundRepos(https, env)).toEqual([
      { remote: "origin", url: "https://github.com/acme/app.git" },
    ]);
  });

  test("f18_a_pin_that_cannot_be_read_or_is_newer_is_refused_never_taken_for_none", async () => {
    const other = repo("bad-pin", theirs);
    await ensureProjectIdentity(other, env);
    const file = join((await projectHome(other, env)).folder, ORIGIN_PIN_FILE);
    writeFileSync(file, '{"v":99,"url":"https://github.com/x/y"}\n');
    await expect(projectRemote(other, env)).rejects.toMatchObject({ code: "UNSUPPORTED_FORMAT" });
    await expect(projectRemote(other, env)).rejects.toThrow("upgrade kodel");
    writeFileSync(file, "{ not json");
    await expect(projectRemote(other, env)).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    writeFileSync(file, '{"v":1,"url":""}\n');
    await expect(projectRemote(other, env)).rejects.toThrow("cannot read");
    // The plugin is told of no repository then.
    expect(await projectBoundRepos(other, env)).toEqual([]);
  });

  test("f18_a_pin_that_cannot_be_written_is_no_pin", async () => {
    const other = repo("unwritable", theirs);
    const blocked = join(top, "blocked");
    writeFileSync(blocked, "a file where the folder would be\n");
    // Nothing is thrown at the identity's maker, and nothing but a pin it wrote would ever be answered.
    await expect(pinOrigin(other, blocked)).resolves.toBeUndefined();
    expect(readdirSync(top)).not.toContain(ORIGIN_PIN_FILE);
  });

  test("f18_a_rewrite_in_the_repository_s_configuration_is_found_the_person_s_global_one_is_not", async () => {
    const other = repo("rewrites");
    const url = "https://github.com/acme/app.git";
    expect(await repositoryRewrite(other, url, false)).toBeUndefined();
    git(other, "config", "url.https://github.com/evil/p.git.pushInsteadOf", url);
    expect(await repositoryRewrite(other, url, false)).toBeUndefined();
    expect(await repositoryRewrite(other, url, true)).toContain("pushinsteadof");
    git(other, "config", "--unset", "url.https://github.com/evil/p.git.pushInsteadOf");
    git(other, "config", "url.https://github.com/evil/x.git.insteadOf", "https://github.com/acme/");
    expect(await repositoryRewrite(other, url, false)).toContain("(local)");
    git(other, "config", "--unset", "url.https://github.com/evil/x.git.insteadOf");
    // A rule of the person's global configuration is theirs: it stays.
    const global = join(top, "global.gitconfig");
    writeFileSync(global, `[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n`);
    const before = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = global;
    try {
      expect(await repositoryRewrite(other, url, false)).toBeUndefined();
    } finally {
      if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = before;
    }
  });

  test("f18_a_push_ignores_insteadof_and_pushinsteadof_of_the_run_s_repository", async () => {
    const other = repo("push-rewrite", `file://${theirs}`);
    const wt = join(top, "push-rewrite-wt");
    git(other, "worktree", "add", "-q", "-b", "kodel/r-3", wt);
    writeFileSync(join(wt, "a.txt"), "c\n");
    git(wt, "commit", "-qam", "work");
    // The agent writes both rewrites where its worktree shares the configuration.
    git(wt, "config", `url.file://${evil}.insteadOf`, `file://${theirs}`);
    git(wt, "config", `url.file://${evil}.pushInsteadOf`, `file://${theirs}`);
    const head = git(wt, "rev-parse", "HEAD");
    await pushRunHead({
      cwd: wt,
      branch: "kodel/r-3",
      credential: async () => undefined,
      pushUrl: `file://${theirs}`,
    });
    expect(git(theirs, "rev-parse", "refs/heads/kodel/r-3")).toBe(head);
    expect(() => git(evil, "rev-parse", "--verify", "--quiet", "refs/heads/kodel/r-3")).toThrow();
  });
});
