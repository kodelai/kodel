import { describe, expect, test } from "bun:test";
import {
  applyHunks,
  checkGranted,
  classifyExecChanges,
  diffWithHidden,
  HIDDEN_PREFIX,
  isWorkflowPath,
  type PluginPermissions,
  parsePatch,
  parseRawDiff,
  parseRunParams,
  RUN_FEATURES,
  runParamsFromArgs,
  runPath,
  type TreeChange,
} from "../src/plugins";

const perms: PluginPermissions = {
  read: [{ path: "**" }, { path: ".env", ignored: true }],
  write: [{ path: "docs/**" }, { path: "index.html" }, { path: "web/**", repo: "web" }],
  exec: [{ command: "semgrep scan **" }],
  push: { workflows: false },
};

describe("papi6 parameters", () => {
  test("papi6_params_are_strict_and_never_name_the_run", () => {
    expect(parseRunParams("host.run.read", { path: "a.ts" })).toEqual({ params: { path: "a.ts" } });
    const withRun = parseRunParams("host.run.read", { path: "a.ts", run: "r-1" });
    expect("problem" in withRun && withRun.problem).toContain("run");
    expect("problem" in parseRunParams("host.run.exec", { command: [] })).toBe(true);
    expect("problem" in parseRunParams("host.run.exec", { command: "x", timeout_s: 601 })).toBe(
      true,
    );
    expect(parseRunParams("host.run.exec", { command: ["a", "b"], repo: "web" })).toEqual({
      params: { command: ["a", "b"], repo: "web" },
    });
  });

  test("papi6_features_name_every_method", () => {
    expect(RUN_FEATURES).toContain("run.exec");
    expect(RUN_FEATURES).toContain("run.push");
  });
});

describe("papi6 paths", () => {
  test("papi6_path_normalization_refuses_or_folds_each_form", () => {
    expect(runPath("./src//a.ts")).toEqual({ path: "src/a.ts" });
    expect("problem" in runPath("../x")).toBe(true);
    expect("problem" in runPath("src/../../x")).toBe(true);
    expect("problem" in runPath("/etc/passwd")).toBe(true);
    expect("problem" in runPath("C:/x")).toBe(true);
    expect("problem" in runPath("a\u0000b")).toBe(true);
    expect("problem" in runPath("a\\b")).toBe(true);
    // NFD and NFC of one letter are one path.
    expect(runPath("caf\u0065\u0301.md")).toEqual({ path: "caf\u00e9.md" });
  });

  test("papi6_names_a_file_system_reads_as_git_are_refused", () => {
    for (const p of [
      ".git./config",
      ".git /config",
      "a/GIT~1/x",
      ".g\u200cit/config",
      ".kodel../x",
    ]) {
      expect("problem" in runPath(p)).toBe(true);
    }
    expect(runPath("src/git~x")).toEqual({ path: "src/git~x" });
  });

  test("papi6_workflow_paths_are_found_in_any_case", () => {
    expect(isWorkflowPath(".github/workflows/ci.yml")).toBe(true);
    expect(isWorkflowPath(".GitHub/Workflows/ci.yml")).toBe(true);
    expect(isWorkflowPath(".github/dependabot.yml")).toBe(false);
  });
});

describe("papi6 narrowing", () => {
  test("papi6_narrowed_permission_behaves_as_undeclared", () => {
    expect(checkGranted(perms, undefined, { write: "docs/a.md" }).allowed).toBe(true);
    const cut = checkGranted(perms, { write: [] }, { write: "docs/a.md" });
    expect(cut.allowed).toBe(false);
    expect(cut.reason).toBe('write "docs/a.md": not granted by the person');
    expect(checkGranted(perms, { read: [{ path: "src/**" }] }, { read: "src/a.ts" }).allowed).toBe(
      true,
    );
    expect(checkGranted(perms, { read: [{ path: "src/**" }] }, { read: "lib/a.ts" }).allowed).toBe(
      false,
    );
    expect(checkGranted(perms, { push: false }, { push: true }).allowed).toBe(false);
    expect(
      checkGranted(perms, { exec: [] }, { exec: ["semgrep", "scan", "src"] }).reason,
    ).toContain("not granted by the person");
  });

  test("papi6_narrowing_never_widens", () => {
    const wide = checkGranted(perms, { write: [{ path: "**" }] }, { write: "src/a.ts" });
    expect(wide.allowed).toBe(false);
    expect(wide.reason).toContain("no rule matches");
  });
});

const PATCH = `diff --git a/docs/a.md b/docs/a.md
index 1111111..2222222 100644
--- a/docs/a.md
+++ b/docs/a.md
@@ -1,3 +1,3 @@
 one
-two
+TWO
 three
diff --git a/docs/new.md b/docs/new.md
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/docs/new.md
@@ -0,0 +1,2 @@
+hello
+world
diff --git a/docs/old.md b/docs/old.md
deleted file mode 100644
index 4444444..0000000
--- a/docs/old.md
+++ /dev/null
@@ -1 +0,0 @@
-bye
`;

describe("papi6 patches", () => {
  test("papi6_apply_parses_a_git_patch", () => {
    const parsed = parsePatch(PATCH);
    if ("problem" in parsed) throw new Error(parsed.problem);
    expect(parsed.files.map((f) => [f.op, f.oldPath, f.newPath])).toEqual([
      ["modify", "docs/a.md", "docs/a.md"],
      ["add", undefined, "docs/new.md"],
      ["delete", "docs/old.md", undefined],
    ]);
    const [modify, add] = parsed.files;
    expect(applyHunks("one\ntwo\nthree\n", modify?.hunks ?? [])).toEqual({
      text: "one\nTWO\nthree\n",
    });
    expect(applyHunks(undefined, add?.hunks ?? [])).toEqual({ text: "hello\nworld\n" });
  });

  test("papi6_apply_refuses_symlinks_modes_binaries_and_submodules", () => {
    const cases: [string, string][] = [
      [
        "diff --git a/l b/l\nnew file mode 120000\nindex 0000000..1\n--- /dev/null\n+++ b/l\n@@ -0,0 +1 @@\n+../.git\n\\ No newline at end of file\n",
        "symbolic link",
      ],
      ["diff --git a/x b/x\nold mode 100644\nnew mode 100755\n", "mode"],
      [
        "diff --git a/x b/x\nnew file mode 100755\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+#!/bin/sh\n",
        "executable",
      ],
      ["diff --git a/x b/x\nindex 1..2 100644\nGIT binary patch\nliteral 3\n", "binary"],
      ["diff --git a/x b/x\nindex 1..2 100644\nBinary files a/x and b/x differ\n", "binary"],
      [
        "diff --git a/m b/m\nindex 1..2 160000\n--- a/m\n+++ b/m\n@@ -1 +1 @@\n-Subproject commit 1\n+Subproject commit 2\n",
        "submodule",
      ],
      ["diff --git a/x b/y\n--- a/x\n+++ b/y\n@@ -1 +1 @@\n-a\n+b\n", "rename"],
      ["--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-a\n", "cut short"],
      ["just text\n", "changes no file"],
    ];
    for (const [patch, word] of cases) {
      const parsed = parsePatch(patch);
      expect("problem" in parsed ? parsed.problem : "parsed").toContain(word);
    }
  });

  test("papi6_apply_reads_quoted_paths_and_renames", () => {
    const parsed = parsePatch(
      'diff --git "a/docs/\\303\\244.md" "b/docs/\\303\\244.md"\n--- "a/docs/\\303\\244.md"\n+++ "b/docs/\\303\\244.md"\n@@ -1 +1 @@\n-a\n+b\n' +
        "diff --git a/docs/x.md b/docs/y.md\nsimilarity index 100%\nrename from docs/x.md\nrename to docs/y.md\n",
    );
    if ("problem" in parsed) throw new Error(parsed.problem);
    expect(parsed.files.map((f) => [f.op, f.oldPath, f.newPath])).toEqual([
      ["modify", "docs/ä.md", "docs/ä.md"],
      ["rename", "docs/x.md", "docs/y.md"],
    ]);
  });

  test("papi6_apply_hunks_find_their_place_or_refuse", () => {
    const parsed = parsePatch("--- a/f\n+++ b/f\n@@ -2,2 +2,2 @@\n c\n-d\n+D\n");
    if ("problem" in parsed) throw new Error(parsed.problem);
    const hunks = parsed.files[0]?.hunks ?? [];
    // Two lines more above: found further down.
    expect(applyHunks("x\ny\na\nc\nd\n", hunks)).toEqual({ text: "x\ny\na\nc\nD\n" });
    expect("problem" in applyHunks("a\nb\nc\n", hunks)).toBe(true);
    const noEol = parsePatch(
      "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n",
    );
    if ("problem" in noEol) throw new Error(noEol.problem);
    expect(applyHunks("a", noEol.files[0]?.hunks ?? [])).toEqual({ text: "b\n" });
    expect("problem" in applyHunks("a\n", noEol.files[0]?.hunks ?? [])).toBe(true);
  });
});

describe("papi6 exec changes", () => {
  const change = (c: Partial<TreeChange> & { path: string }): TreeChange => ({
    status: "M",
    oldMode: "100644",
    newMode: "100644",
    oldSha: "a".repeat(40),
    newSha: "b".repeat(40),
    ...c,
  });
  const mayWrite = (path: string) =>
    checkGranted(perms, undefined, { write: path }).decisions[0] as NonNullable<
      ReturnType<typeof checkGranted>["decisions"][0]
    >;

  test("papi6_exec_carries_only_changes_under_write", () => {
    const ok = classifyExecChanges(
      [
        change({ path: "docs/a.md" }),
        change({ path: "index.html", status: "D", newMode: "000000" }),
      ],
      mayWrite,
    );
    expect(ok.refused).toEqual([]);
    expect(ok.carry).toEqual([
      { path: "docs/a.md", op: "write", sha: "b".repeat(40) },
      { path: "index.html", op: "delete" },
    ]);
  });

  test("papi6_exec_one_change_outside_write_carries_nothing", () => {
    const out = classifyExecChanges(
      [change({ path: "docs/a.md" }), change({ path: "package.json" })],
      mayWrite,
    );
    expect(out.carry).toEqual([]);
    expect(out.refused.join("\n")).toContain('write "package.json"');
  });

  test("papi6_exec_refuses_links_modes_and_protected_by_wildcard", () => {
    const write: PluginPermissions = { write: [{ path: "**" }] };
    const may = (path: string) =>
      checkGranted(write, undefined, { write: path }).decisions[0] as NonNullable<
        ReturnType<typeof checkGranted>["decisions"][0]
      >;
    const out = classifyExecChanges(
      [
        change({ path: "l", status: "A", oldMode: "000000", newMode: "120000" }),
        change({ path: "s.sh", newMode: "100755" }),
        change({ path: "n.sh", status: "A", oldMode: "000000", newMode: "100755" }),
        change({ path: ".github/workflows/ci.yml" }),
        change({ path: "AGENTS.md" }),
      ],
      may,
    );
    expect(out.carry).toEqual([]);
    expect(out.refused).toHaveLength(5);
  });

  test("papi6_raw_diff_is_parsed", () => {
    const raw = `:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} M\0docs/a b.md\0:000000 100644 ${"0".repeat(40)} ${"c".repeat(40)} A\0new\0`;
    const parsed = parseRawDiff(raw);
    if ("problem" in parsed) throw new Error(parsed.problem);
    expect(parsed.changes.map((c) => [c.status, c.path])).toEqual([
      ["M", "docs/a b.md"],
      ["A", "new"],
    ]);
    expect("problem" in parseRawDiff(":bad\0x\0")).toBe(true);
  });
});

describe("papi6 the wire", () => {
  test("papi6_positional_arguments_become_checked_parameters", () => {
    expect(runParamsFromArgs("host.run.read", ["a.ts", { repo: "web", signal: {} }])).toEqual({
      params: { path: "a.ts", repo: "web" },
    });
    expect(runParamsFromArgs("host.run.exec", [["x"], { timeout_s: 5 }])).toEqual({
      params: { command: ["x"], timeout_s: 5 },
    });
    expect(runParamsFromArgs("host.run.diff", [])).toEqual({ params: {} });
    expect("problem" in runParamsFromArgs("host.run.read", ["a", {}, "extra"])).toBe(true);
    expect("problem" in runParamsFromArgs("host.run.read", ["a", { run: "r-2" }])).toBe(true);
    expect("problem" in runParamsFromArgs("host.run.read", "a")).toBe(true);
  });

  test("papi6_diff_names_the_hidden_files_first", () => {
    expect(diffWithHidden("d\n", [])).toBe("d\n");
    expect(diffWithHidden("d\n", ["a", "b"])).toBe(`${HIDDEN_PREFIX}a, b\nd\n`);
  });
});
