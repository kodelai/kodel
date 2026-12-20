import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError, type ProcessSandbox, SANDBOX_CAPABILITIES } from "@kodel-ai/pipeline-core";
import type { PluginPermissions } from "@kodel-ai/pipeline-core/plugins";
import { callRun, type RunAction, type RunBinding, runInfoOf } from "../src/plugins/run-access";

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

/** A repository with a base commit and the run's branch checked out. */
function makeRepo(): { dir: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), "papi6-"));
  roots.push(root);
  const dir = join(root, "repo");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  put(dir, "src/a.ts", "export const a = 1;\n");
  put(dir, "docs/a.md", "one\ntwo\nthree\n");
  put(dir, "index.html", "<p>hi</p>\n");
  put(dir, "package.json", "{}\n");
  put(dir, "AGENTS.md", "rules\n");
  put(dir, ".github/workflows/ci.yml", "on: push\n");
  put(dir, ".gitignore", ".env\nnode_modules/\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "-b", "kodel/run-1");
  put(dir, ".env", "SECRET=1\n");
  put(dir, "node_modules/x/index.js", "module.exports = 1;\n");
  return { dir, base };
}

/** A sandbox of mode `disk` that starts the command as it is: the logic of the node, not Seatbelt, is under test. */
const fakeDisk: ProcessSandbox = {
  mode: "disk",
  capabilities: SANDBOX_CAPABILITIES.disk,
  wrap: (spec) => ({ argv: spec.argv, cwd: spec.cwd, env: spec.env }),
  endpoint: () => ({ listen: "127.0.0.1", connect: "127.0.0.1" }),
  release: async () => {},
};
const noneBox: ProcessSandbox = {
  ...fakeDisk,
  mode: "none",
  capabilities: SANDBOX_CAPABILITIES.none,
};

const PERMS: PluginPermissions = {
  read: [{ path: "**" }],
  write: [{ path: "docs/**" }, { path: "index.html" }],
  exec: [{ command: "sh -c *" }, { command: "true" }],
  push: { workflows: false },
};

let repo: { dir: string; base: string };
let actions: RunAction[];
let live: boolean;
const binding = (over: Partial<RunBinding> = {}): RunBinding => ({
  plugin: "lint",
  run: { id: "r-1", attempt: 1 },
  repos: [
    {
      name: "app",
      dir: repo.dir,
      branch: "kodel/run-1",
      base: repo.base,
      baseBranch: "main",
      // The remote as the node pinned it: a push goes there, never to the working copy's own origin.
      remote: join(repo.dir, "..", "origin.git"),
    },
  ],
  permissions: PERMS,
  sandbox: () => fakeDisk,
  live: () => live,
  onAction: (a) => {
    actions.push(a);
  },
  env: { PATH: process.env.PATH, SECRET_TOKEN: "s3cr3t" },
  ...over,
});

const refusal = async (p: Promise<unknown>): Promise<KodelError> => {
  try {
    await p;
  } catch (error) {
    return error as KodelError;
  }
  throw new Error("the call was not refused");
};

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "ok";
  } catch (error) {
    return error instanceof KodelError ? error.code : `thrown: ${(error as Error).message}`;
  }
};

beforeEach(() => {
  repo = makeRepo();
  actions = [];
  live = true;
});

describe("papi6 the run", () => {
  test("papi6_ctx_run_exists_only_inside_a_live_run", async () => {
    expect(await codeOf(callRun(undefined, "host.run.read", { path: "src/a.ts" }))).toBe(
      "PLUGIN_NO_RUN",
    );
    live = false;
    expect(await codeOf(callRun(binding(), "host.run.read", { path: "src/a.ts" }))).toBe(
      "PLUGIN_NO_RUN",
    );
  });

  test("papi6_the_run_is_never_taken_from_arguments", async () => {
    expect(
      await codeOf(callRun(binding(), "host.run.read", { path: "src/a.ts", run: "other" })),
    ).toBe("INVALID_ARGUMENTS");
  });

  test("papi6_run_info_lists_repos_with_heads", async () => {
    const info = await runInfoOf(binding());
    expect(info).toEqual({
      id: "r-1",
      attempt: 1,
      repos: [
        {
          name: "app",
          branch: "kodel/run-1",
          base: repo.base,
          head: repo.base,
          remote: join(repo.dir, "..", "origin.git"),
        },
      ],
    });
  });
});

describe("papi6 read", () => {
  test("papi6_read_by_pattern_and_refused_outside", async () => {
    expect(await callRun(binding(), "host.run.read", { path: "src/a.ts" })).toBe(
      "export const a = 1;\n",
    );
    const narrow = binding({ permissions: { read: [{ path: "docs/**" }] } });
    const e = await refusal(callRun(narrow, "host.run.read", { path: "src/a.ts" }));
    expect(e.code).toBe("PLUGIN_PERMISSION_DENIED");
    expect(e.message).toContain('plugin "lint" may not read "src/a.ts"');
  });

  test("papi6_git_and_kodel_are_never_read_at_any_depth", async () => {
    for (const path of [".git/config", "src/.git/x", ".KODEL/config.yaml", ".git./config"]) {
      expect(await codeOf(callRun(binding(), "host.run.read", { path }))).toBe(
        "PLUGIN_PERMISSION_DENIED",
      );
    }
  });

  test("papi6_every_path_form_is_normalized_or_refused", async () => {
    expect(await callRun(binding(), "host.run.read", { path: "./src//a.ts" })).toBe(
      "export const a = 1;\n",
    );
    for (const path of ["../x", "/etc/passwd", "src/\u0000a", "src\\a.ts", "src/../../x"]) {
      expect(await codeOf(callRun(binding(), "host.run.read", { path }))).toBe(
        "PLUGIN_PERMISSION_DENIED",
      );
    }
    put(repo.dir, "docs/café.md", "x\n");
    expect(await callRun(binding(), "host.run.read", { path: "docs/café.md" })).toBe("x\n");
  });

  test("papi6_read_follows_no_symbolic_link_on_any_component", async () => {
    symlinkSync(join(repo.dir, ".git"), join(repo.dir, "link"));
    symlinkSync(join(repo.dir, ".git", "HEAD"), join(repo.dir, "head-link"));
    expect(await codeOf(callRun(binding(), "host.run.read", { path: "link/HEAD" }))).toBe(
      "PLUGIN_PERMISSION_DENIED",
    );
    expect(await codeOf(callRun(binding(), "host.run.read", { path: "head-link" }))).toBe(
      "PLUGIN_PERMISSION_DENIED",
    );
  });

  test("papi6_read_refuses_a_name_that_differs_in_case_on_disk", async () => {
    // Only a file system that ignores case finds SRC/a.ts at all.
    if (!existsSync(join(repo.dir, "SRC", "a.ts"))) return;
    const e = await refusal(callRun(binding(), "host.run.read", { path: "SRC/a.ts" }));
    expect(e.code).toBe("PLUGIN_PERMISSION_DENIED");
    expect(e.message).toContain("differs in case");
  });

  test("papi6_ignored_files_only_by_an_ignored_rule", async () => {
    expect(await codeOf(callRun(binding(), "host.run.read", { path: ".env" }))).toBe(
      "PLUGIN_PERMISSION_DENIED",
    );
    const withEnv = binding({
      permissions: { read: [{ path: "**" }, { path: ".env", ignored: true }] },
    });
    expect(await callRun(withEnv, "host.run.read", { path: ".env" })).toBe("SECRET=1\n");
  });

  test("papi6_files_lists_tracked_and_changed_but_not_ignored", async () => {
    put(repo.dir, "docs/new.md", "n\n");
    rmSync(join(repo.dir, "index.html"));
    const all = (await callRun(binding(), "host.run.files", { glob: "**" })) as string[];
    expect(all).toContain("docs/new.md");
    expect(all).toContain("src/a.ts");
    expect(all).not.toContain("index.html");
    expect(all).not.toContain(".env");
    expect(all.some((p) => p.startsWith("node_modules/"))).toBe(false);
    expect(await callRun(binding(), "host.run.files", { glob: "docs/*" })).toEqual([
      "docs/a.md",
      "docs/new.md",
    ]);
    const withEnv = binding({
      permissions: { read: [{ path: "**" }, { path: ".env", ignored: true }] },
    });
    expect(await callRun(withEnv, "host.run.files", { glob: "*", ignored: true })).toContain(
      ".env",
    );
  });

  test("papi6_diff_shows_permitted_files_and_names_the_hidden", async () => {
    put(repo.dir, "docs/a.md", "one\nTWO\nthree\n");
    put(repo.dir, "src/a.ts", "export const a = 2;\n");
    const narrow = binding({ permissions: { read: [{ path: "docs/**" }] } });
    const answer = (await callRun(narrow, "host.run.diff", {})) as {
      diff: string;
      hidden: string[];
    };
    expect(answer.diff).toContain("+TWO");
    expect(answer.diff).not.toContain("const a = 2");
    expect(answer.hidden).toEqual(["src/a.ts"]);
    expect(await codeOf(callRun(binding({ permissions: {} }), "host.run.diff", {}))).toBe(
      "PLUGIN_PERMISSION_DENIED",
    );
  });

  test("papi6_head_says_commit_and_cleanliness", async () => {
    // Ignored files (.env, node_modules) do not make it unclean; a change does.
    expect(await callRun(binding(), "host.run.head", {})).toEqual({ head: repo.base, clean: true });
    put(repo.dir, "docs/a.md", "changed\n");
    expect(await callRun(binding(), "host.run.head", {})).toEqual({
      head: repo.base,
      clean: false,
    });
  });
});

describe("papi6 write and apply", () => {
  test("papi6_write_by_pattern_and_marked_as_the_plugins", async () => {
    await callRun(binding(), "host.run.write", { path: "docs/out/report.md", text: "r\n" });
    expect(readFileSync(join(repo.dir, "docs/out/report.md"), "utf8")).toBe("r\n");
    expect(actions).toEqual([
      { plugin: "lint", kind: "write", repo: "app", paths: ["docs/out/report.md"] },
    ]);
    expect(
      await codeOf(callRun(binding(), "host.run.write", { path: "package.json", text: "" })),
    ).toBe("PLUGIN_PERMISSION_DENIED");
  });

  test("papi6_protected_paths_only_by_exact_name", async () => {
    const wide = binding({ permissions: { write: [{ path: "**" }] } });
    for (const path of [
      "AGENTS.md",
      ".github/workflows/ci.yml",
      ".mcp.json",
      ".claude/x",
      ".husky/pre-commit",
    ]) {
      expect(await codeOf(callRun(wide, "host.run.write", { path, text: "x" }))).toBe(
        "PLUGIN_PERMISSION_DENIED",
      );
    }
    const exact = binding({ permissions: { write: [{ path: ".github/workflows/ci.yml" }] } });
    await callRun(exact, "host.run.write", { path: ".github/workflows/ci.yml", text: "on: pr\n" });
    expect(readFileSync(join(repo.dir, ".github/workflows/ci.yml"), "utf8")).toBe("on: pr\n");
  });

  test("papi6_write_follows_no_link_and_replaces_none", async () => {
    symlinkSync(join(repo.dir, "src"), join(repo.dir, "docs", "src-link"));
    symlinkSync(join(repo.dir, "package.json"), join(repo.dir, "docs", "file-link"));
    expect(
      await codeOf(callRun(binding(), "host.run.write", { path: "docs/src-link/a.ts", text: "x" })),
    ).toBe("PLUGIN_PERMISSION_DENIED");
    expect(
      await codeOf(callRun(binding(), "host.run.write", { path: "docs/file-link", text: "x" })),
    ).toBe("PLUGIN_PERMISSION_DENIED");
    expect(readFileSync(join(repo.dir, "package.json"), "utf8")).toBe("{}\n");
  });

  test("papi6_without_the_node_sandbox_write_apply_and_exec_refuse", async () => {
    const bare = binding({ sandbox: () => noneBox });
    expect(await codeOf(callRun(bare, "host.run.write", { path: "docs/x.md", text: "x" }))).toBe(
      "PLUGIN_PERMISSION_DENIED",
    );
    expect(await codeOf(callRun(bare, "host.run.exec", { command: ["true"] }))).toBe(
      "PLUGIN_PERMISSION_DENIED",
    );
    expect(
      await codeOf(
        callRun(bare, "host.run.apply", {
          patch: "--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-one\n+ONE\n",
        }),
      ),
    ).toBe("PLUGIN_PERMISSION_DENIED");
    // Reading needs no sandbox.
    expect(await callRun(bare, "host.run.read", { path: "docs/a.md" })).toBe("one\ntwo\nthree\n");
  });

  test("papi6_apply_is_parsed_on_the_node_and_refused_whole", async () => {
    await callRun(binding(), "host.run.apply", {
      patch:
        "diff --git a/docs/a.md b/docs/a.md\n--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n" +
        "diff --git a/docs/b.md b/docs/b.md\nnew file mode 100644\n--- /dev/null\n+++ b/docs/b.md\n@@ -0,0 +1 @@\n+b\n",
    });
    expect(readFileSync(join(repo.dir, "docs/a.md"), "utf8")).toBe("one\nTWO\nthree\n");
    expect(readFileSync(join(repo.dir, "docs/b.md"), "utf8")).toBe("b\n");
    // One path outside write refuses the whole patch: docs/a.md stays as it is.
    expect(
      await codeOf(
        callRun(binding(), "host.run.apply", {
          patch:
            '--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-one\n+1\n--- a/package.json\n+++ b/package.json\n@@ -1 +1 @@\n-{}\n+{"x":1}\n',
        }),
      ),
    ).toBe("PLUGIN_PERMISSION_DENIED");
    expect(readFileSync(join(repo.dir, "docs/a.md"), "utf8")).toBe("one\nTWO\nthree\n");
    for (const patch of [
      "diff --git a/docs/l b/docs/l\nnew file mode 120000\n--- /dev/null\n+++ b/docs/l\n@@ -0,0 +1 @@\n+../.git\n",
      "diff --git a/docs/a.md b/docs/a.md\nold mode 100644\nnew mode 100755\n",
    ]) {
      expect(await codeOf(callRun(binding(), "host.run.apply", { patch }))).toBe(
        "PLUGIN_PERMISSION_DENIED",
      );
    }
  });
});

describe("papi6 review fixes", () => {
  test("papi6_apply_reaches_an_ignored_file_only_by_an_ignored_rule", async () => {
    const wide = binding({ permissions: { read: [{ path: "**" }], write: [{ path: "**" }] } });
    const copy =
      "diff --git a/.env b/leak.txt\nsimilarity index 100%\ncopy from .env\ncopy to leak.txt\n";
    expect(await codeOf(callRun(wide, "host.run.apply", { patch: copy }))).toBe(
      "PLUGIN_PERMISSION_DENIED",
    );
    expect(existsSync(join(repo.dir, "leak.txt"))).toBe(false);
  });

  test("papi6_apply_changes_only_utf8_text", async () => {
    writeFileSync(join(repo.dir, "docs", "bin.md"), Buffer.from([0xff, 0xfe, 0x0a]));
    const rename =
      "diff --git a/docs/bin.md b/docs/bin2.md\nsimilarity index 100%\nrename from docs/bin.md\nrename to docs/bin2.md\n";
    expect(await codeOf(callRun(binding(), "host.run.apply", { patch: rename }))).toBe(
      "INVALID_ARGUMENTS",
    );
    expect(readFileSync(join(repo.dir, "docs", "bin.md"))).toEqual(Buffer.from([0xff, 0xfe, 0x0a]));
  });

  test("papi6_head_runs_nothing_a_submodule_config_names", async () => {
    const sub = join(repo.dir, "sub");
    mkdirSync(sub);
    git(sub, "init", "-q", "-b", "main");
    writeFileSync(join(sub, "f"), "x\n");
    git(sub, "add", "f");
    git(sub, "commit", "-q", "-m", "s");
    const marker = join(repo.dir, "..", "filter-ran");
    git(sub, "config", "filter.evil.clean", `touch ${marker}; cat`);
    writeFileSync(join(sub, ".gitattributes"), "* filter=evil\n");
    writeFileSync(join(sub, "f"), "changed\n");
    git(repo.dir, "add", "sub");
    await callRun(binding(), "host.run.head", {});
    expect(existsSync(marker)).toBe(false);
  });

  test("papi6_exec_leaves_no_worktree_of_its_copy", async () => {
    await callRun(binding(), "host.run.exec", {
      command: [
        "sh",
        "-c",
        'mkdir -p "$(git rev-parse --git-dir)/modules/x" && echo x > "$(git rev-parse --git-dir)/modules/x/f"',
      ],
    });
    expect(git(repo.dir, "worktree", "list").split("\n")).toHaveLength(1);
    expect(
      existsSync(join(repo.dir, ".git", "worktrees"))
        ? readdirSync(join(repo.dir, ".git", "worktrees"))
        : [],
    ).toEqual([]);
  });

  test("papi6_apply_journals_every_file_it_wrote", async () => {
    mkdirSync(join(repo.dir, "docs", "dir"));
    writeFileSync(join(repo.dir, "docs", "dir", "x"), "x\n");
    const patch =
      "--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-one\n+ONE\n" +
      "diff --git a/docs/dir/x b/docs/dir/x\ndeleted file mode 100644\n--- a/docs/dir/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n";
    await callRun(binding(), "host.run.apply", { patch });
    expect(actions.at(-1)).toMatchObject({ kind: "apply", paths: ["docs/a.md", "docs/dir/x"] });
  });
});

describe("papi6 exec", () => {
  test("papi6_exec_is_matched_by_the_grammar_without_a_shell", async () => {
    // `semgrep scan *` would not match two arguments; here `sh -c *` takes exactly one.
    expect(
      await codeOf(callRun(binding(), "host.run.exec", { command: ["sh", "-c", "true", "x"] })),
    ).toBe("PLUGIN_PERMISSION_DENIED");
    // A string is split like a shell, but `;` is only a character of an argument.
    const out = (await callRun(binding(), "host.run.exec", {
      command: "sh -c 'echo one; echo two'",
    })) as { code: number; stdout: string };
    expect(out).toMatchObject({ code: 0, stdout: "one\ntwo\n" });
    expect(await codeOf(callRun(binding(), "host.run.exec", { command: "true; rm -rf src" }))).toBe(
      "PLUGIN_PERMISSION_DENIED",
    );
  });

  test("papi6_exec_carries_back_only_files_under_write", async () => {
    const before = git(repo.dir, "rev-parse", "HEAD");
    const out = (await callRun(binding(), "host.run.exec", {
      command: ["sh", "-c", "printf 'fixed\\n' > docs/a.md && echo cache > node_modules/x/c"],
    })) as { code: number };
    expect(out.code).toBe(0);
    expect(readFileSync(join(repo.dir, "docs/a.md"), "utf8")).toBe("fixed\n");
    // An ignored file the command wrote stays in the copy.
    expect(existsSync(join(repo.dir, "node_modules/x/c"))).toBe(false);
    expect(git(repo.dir, "rev-parse", "HEAD")).toBe(before);
    expect(actions.map((a) => [a.kind, a.paths])).toEqual([["exec", ["docs/a.md"]]]);
    expect(git(repo.dir, "worktree", "list").split("\n")).toHaveLength(1);
  });

  test("papi6_exec_one_change_outside_write_carries_nothing", async () => {
    const e = await refusal(
      callRun(binding(), "host.run.exec", {
        command: ["sh", "-c", "echo x > docs/a.md && echo y > package.json"],
      }),
    );
    expect(e.code).toBe("PLUGIN_PERMISSION_DENIED");
    expect(e.message).toContain("package.json");
    expect(readFileSync(join(repo.dir, "docs/a.md"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(readFileSync(join(repo.dir, "package.json"), "utf8")).toBe("{}\n");
  });

  test("papi6_exec_cannot_move_head_refs_or_index_of_the_run", async () => {
    const head = git(repo.dir, "rev-parse", "HEAD");
    const refs = git(repo.dir, "for-each-ref");
    // In the copy: its own detached HEAD and index, never the run's.
    await callRun(binding(), "host.run.exec", {
      command: ["sh", "-c", "git add -A && git -c user.name=x -c user.email=x@x commit -q -m mine"],
    });
    expect(git(repo.dir, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo.dir, "for-each-ref")).toBe(refs);
    expect(git(repo.dir, "diff", "--cached", "--name-only")).toBe("");
    // The run's own branch moved while the command ran (the sandbox closes it; this one opens everything): the call
    // fails, nothing is carried back, and nothing is rewound: other refs are other runs' and the person's.
    const e = await refusal(
      callRun(binding(), "host.run.exec", {
        command: [
          "sh",
          "-c",
          "git -c user.name=x -c user.email=x@x commit -q --allow-empty -m evil && git update-ref refs/heads/kodel/run-1 HEAD && echo x > docs/a.md",
        ],
      }),
    );
    expect(e.code).toBe("PLUGIN_FAILED");
    expect(e.message).toContain("changed while the command ran");
    expect(readFileSync(join(repo.dir, "docs/a.md"), "utf8")).toBe("one\ntwo\nthree\n");
  });

  test("papi6_exec_sees_no_secret_of_the_plugin", async () => {
    const out = (await callRun(binding(), "host.run.exec", {
      command: ["sh", "-c", 'echo "[$SECRET_TOKEN]"'],
    })) as { stdout: string };
    expect(out.stdout).toBe("[]\n");
  });

  test("papi6_exec_kills_the_whole_group_on_timeout", async () => {
    const pidFile = join(repo.dir, "..", "pid");
    const e = await refusal(
      callRun(binding(), "host.run.exec", {
        command: ["sh", "-c", `sleep 30 & echo $! > ${pidFile}; wait`],
        timeout_s: 1,
      }),
    );
    expect(e.code).toBe("PLUGIN_TIMEOUT");
    const pid = Number(readFileSync(pidFile, "utf8"));
    await new Promise((r) => setTimeout(r, 200));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  test("papi6_exec_of_a_missing_program_says_so", async () => {
    const perms = { ...PERMS, exec: [{ command: "no-such-tool-papi6 **" }] };
    const e = await refusal(
      callRun(binding({ permissions: perms }), "host.run.exec", {
        command: ["no-such-tool-papi6"],
      }),
    );
    expect(e.code).toBe("PLUGIN_FAILED");
    expect(e.message).toContain("no such program");
  });

  test("papi6_exec_cancel_kills_the_command", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    expect(
      await codeOf(
        callRun(
          binding(),
          "host.run.exec",
          { command: ["sh", "-c", "sleep 30"] },
          controller.signal,
        ),
      ),
    ).toBe("PLUGIN_CANCELLED");
  });
});

describe("papi6 push", () => {
  const withOrigin = () => {
    const remote = join(repo.dir, "..", "origin.git");
    git(repo.dir, "init", "-q", "--bare", "-b", "main", remote);
    git(repo.dir, "remote", "add", "origin", remote);
    return remote;
  };

  test("papi6_push_only_on_a_step_with_push_true", async () => {
    withOrigin();
    expect(await codeOf(callRun(binding(), "host.run.push", {}))).toBe("PLUGIN_PERMISSION_DENIED");
    expect(
      await codeOf(
        callRun(
          binding({ step: { push: true }, permissions: { read: PERMS.read } }),
          "host.run.push",
          {},
        ),
      ),
    ).toBe("PLUGIN_PERMISSION_DENIED");
  });

  test("papi6_push_sends_the_runs_branch_without_force", async () => {
    const remote = withOrigin();
    put(repo.dir, "docs/a.md", "pushed\n");
    git(repo.dir, "commit", "-q", "-am", "work");
    const answer = (await callRun(binding({ step: { push: true } }), "host.run.push", {})) as {
      pushed: string;
    };
    expect(answer.pushed).toBe(git(repo.dir, "rev-parse", "HEAD"));
    expect(git(remote, "rev-parse", "refs/heads/kodel/run-1")).toBe(answer.pushed);
    expect(actions.at(-1)).toMatchObject({ kind: "push", detail: answer.pushed });
    // A rewritten history is not forced over the remote.
    git(repo.dir, "reset", "-q", "--hard", repo.base);
    put(repo.dir, "docs/a.md", "other\n");
    git(repo.dir, "commit", "-q", "-am", "other");
    expect(await codeOf(callRun(binding({ step: { push: true } }), "host.run.push", {}))).toBe(
      "PLUGIN_FAILED",
    );
  });

  test("papi6_push_refuses_the_base_branch", async () => {
    withOrigin();
    git(repo.dir, "checkout", "-q", "main");
    const onMain = binding({
      step: { push: true },
      repos: [
        {
          name: "app",
          dir: repo.dir,
          branch: "main",
          base: repo.base,
          baseBranch: "main",
          remote: join(repo.dir, "..", "origin.git"),
        },
      ],
    });
    expect(await codeOf(callRun(onMain, "host.run.push", {}))).toBe("PLUGIN_PERMISSION_DENIED");
  });

  test("papi6_push_of_workflows_needs_push_workflows", async () => {
    const remote = withOrigin();
    put(repo.dir, ".github/workflows/ci.yml", "on: pull_request\n");
    git(repo.dir, "commit", "-q", "-am", "ci");
    const e = await refusal(callRun(binding({ step: { push: true } }), "host.run.push", {}));
    expect(e.code).toBe("PLUGIN_PERMISSION_DENIED");
    expect(e.message).toContain("workflows");
    const allowed = binding({
      step: { push: true },
      permissions: { ...PERMS, push: { workflows: true } },
    });
    await callRun(allowed, "host.run.push", {});
    expect(git(remote, "rev-parse", "refs/heads/kodel/run-1")).toBe(
      git(repo.dir, "rev-parse", "HEAD"),
    );
  });

  /** `main` on the remote, then a commit of someone else's on it that changes `path`; the run's repo fetches it. */
  const baseMoves = (path: string, text: string): string => {
    const remote = withOrigin();
    git(repo.dir, "push", "-q", "origin", "main");
    const other = join(repo.dir, "..", "other");
    git(repo.dir, "clone", "-q", remote, other);
    put(other, path, text);
    git(other, "commit", "-q", "-am", "upstream");
    git(other, "push", "-q", "origin", "main");
    git(repo.dir, "fetch", "-q", "origin");
    return remote;
  };

  test("e2e_f7_push_after_a_rebase_onto_a_base_that_changed_a_workflow", async () => {
    const remote = baseMoves(".github/workflows/ci.yml", "on: [push, pull_request]\n");
    put(repo.dir, "docs/a.md", "the run's work\n");
    git(repo.dir, "commit", "-q", "-am", "work");
    git(repo.dir, "rebase", "-q", "origin/main");
    // The base's own workflow change came with the rebase: it is not the run's, so no push.workflows is needed.
    await callRun(binding({ step: { push: true } }), "host.run.push", {});
    expect(git(remote, "rev-parse", "refs/heads/kodel/run-1")).toBe(
      git(repo.dir, "rev-parse", "HEAD"),
    );
  });

  test("e2e_f7_the_runs_own_workflow_change_is_refused_after_a_rebase", async () => {
    baseMoves("docs/a.md", "upstream\n");
    git(repo.dir, "rebase", "-q", "origin/main");
    put(repo.dir, ".github/workflows/ci.yml", "on: pull_request\n");
    git(repo.dir, "commit", "-q", "-am", "ci of the run");
    const e = await refusal(callRun(binding({ step: { push: true } }), "host.run.push", {}));
    expect(e.code).toBe("PLUGIN_PERMISSION_DENIED");
    expect(e.message).toContain("workflows");
  });

  test("e2e_f20_a_head_the_base_already_holds_pushes_without_push_workflows", async () => {
    const remote = withOrigin();
    git(repo.dir, "push", "-q", "origin", "main");
    put(repo.dir, ".github/workflows/ci.yml", "on: pull_request\n");
    git(repo.dir, "commit", "-q", "-am", "ci");
    // The run's head is already on main (merged, or a branch stacked on it): its workflow is the base's now.
    git(repo.dir, "push", "-q", "origin", "HEAD:main");
    await callRun(binding({ step: { push: true } }), "host.run.push", {});
    expect(git(remote, "rev-parse", "refs/heads/kodel/run-1")).toBe(
      git(repo.dir, "rev-parse", "HEAD"),
    );
  });

  test("e2e_f7_a_base_ref_the_agent_moved_does_not_hide_its_workflow_change", async () => {
    baseMoves("docs/a.md", "upstream\n");
    // The agent's own commit, presented as the base's: origin/main moved to it locally, the branch on top of it.
    git(repo.dir, "checkout", "-q", "-b", "fake", "origin/main");
    put(repo.dir, ".github/workflows/ci.yml", "on: pull_request\n");
    git(repo.dir, "commit", "-q", "-am", "ci");
    git(repo.dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(repo.dir, "checkout", "-q", "kodel/run-1");
    git(repo.dir, "reset", "-q", "--hard", "fake");
    const e = await refusal(callRun(binding({ step: { push: true } }), "host.run.push", {}));
    expect(e.code).toBe("PLUGIN_PERMISSION_DENIED");
  });

  test("e2e_f7_a_replace_ref_on_the_fork_does_not_hide_the_runs_workflow_change", async () => {
    baseMoves("docs/a.md", "upstream\n");
    git(repo.dir, "rebase", "-q", "origin/main");
    const fork = git(repo.dir, "rev-parse", "HEAD");
    put(repo.dir, ".github/workflows/ci.yml", "on: pull_request\n");
    git(repo.dir, "commit", "-q", "-am", "ci of the run");
    // The agent makes the fork stand for a commit with its own workflow: diffed in its repository, the change would
    // look like the base's and the run's commits like none.
    const forged = git(repo.dir, "commit-tree", "HEAD^{tree}", "-p", repo.base, "-m", "forged");
    git(repo.dir, "replace", fork, forged);
    const e = await refusal(callRun(binding({ step: { push: true } }), "host.run.push", {}));
    expect(e.code).toBe("PLUGIN_PERMISSION_DENIED");
    expect(e.message).toContain("workflows");
  });

  test("e2e_f7_a_replace_ref_on_the_base_does_not_hide_the_runs_workflow_change", async () => {
    withOrigin();
    put(repo.dir, ".github/workflows/ci.yml", "on: pull_request\n");
    git(repo.dir, "commit", "-q", "-am", "ci of the run");
    // The base made to stand for the run's own head: base..head would be empty.
    git(repo.dir, "replace", repo.base, git(repo.dir, "rev-parse", "HEAD"));
    const e = await refusal(callRun(binding({ step: { push: true } }), "host.run.push", {}));
    expect(e.code).toBe("PLUGIN_PERMISSION_DENIED");
  });
});

describe("papi6 several repositories and the person's narrowing", () => {
  test("papi6_several_repos_need_a_repo_and_rules_scope_to_it", async () => {
    const other = makeRepo();
    const two = binding({
      repos: [
        { name: "app", dir: repo.dir, base: repo.base },
        { name: "web", dir: other.dir, base: other.base },
      ],
      permissions: { read: [{ path: "src/**", repo: "web" }, { path: "docs/**" }] },
    });
    expect(await codeOf(callRun(two, "host.run.read", { path: "docs/a.md" }))).toBe(
      "INVALID_ARGUMENTS",
    );
    expect(await callRun(two, "host.run.read", { path: "src/a.ts", repo: "web" })).toBe(
      "export const a = 1;\n",
    );
    expect(await codeOf(callRun(two, "host.run.read", { path: "src/a.ts", repo: "app" }))).toBe(
      "PLUGIN_PERMISSION_DENIED",
    );
    expect(await codeOf(callRun(two, "host.run.read", { path: "x", repo: "nope" }))).toBe(
      "INVALID_ARGUMENTS",
    );
    expect((await runInfoOf(two)).repos.map((r) => r.name)).toEqual(["app", "web"]);
  });

  test("papi6_the_persons_narrowing_behaves_as_undeclared", async () => {
    const cut = binding({ narrowed: { write: [], read: [{ path: "docs/**" }] } });
    const e = await refusal(callRun(cut, "host.run.write", { path: "docs/x.md", text: "x" }));
    expect(e.code).toBe("PLUGIN_PERMISSION_DENIED");
    expect(e.message).toContain("not granted by the person");
    expect(await codeOf(callRun(cut, "host.run.read", { path: "src/a.ts" }))).toBe(
      "PLUGIN_PERMISSION_DENIED",
    );
    expect(await callRun(cut, "host.run.read", { path: "docs/a.md" })).toBe("one\ntwo\nthree\n");
  });
});
