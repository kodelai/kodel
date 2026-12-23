import { describe, expect, test } from "bun:test";
import {
  checkExecPattern,
  checkPathPattern,
  checkPermission,
  isInternalHost,
  matchExec,
  matchPath,
  normalizePath,
  type PluginPermissions,
  parseHostPattern,
  parseManifest,
  splitCommand,
} from "../src/plugins";

const allowed = (
  p: PluginPermissions,
  request: Parameters<typeof checkPermission>[1],
  options?: Record<string, unknown>,
) => checkPermission(p, request, options ? { options } : {}).allowed;

describe("plugin api 2: the pattern grammar", () => {
  test("papi2_reserved_signs_are_a_manifest_error_in_paths_hosts_and_commands", () => {
    for (const sign of ["!", "?", "[", "]", "{", "}", "\\"]) {
      expect(checkPathPattern(`src/a${sign}b`)).toContain("is reserved");
      expect(parseHostPattern(`a${sign}.example.com`)).toMatchObject({
        problem: expect.stringContaining("is reserved"),
      });
      expect(checkExecPattern(`npm run a${sign}`)).toContain("is reserved");
    }
  });

  test("papi2_path_star_is_one_folder_and_double_star_any_depth", () => {
    expect(matchPath("src/*", "src/a.ts")).toBe(true);
    expect(matchPath("src/*", "src/lib/a.ts")).toBe(false);
    expect(matchPath("src/*.ts", "src/a.ts")).toBe(true);
    expect(matchPath("src/*.ts", "src/a.js")).toBe(false);
    expect(matchPath("docs/**", "docs/a/b/c.md")).toBe(true);
    expect(matchPath("**/*.md", "a/b/c.md")).toBe(true);
    expect(matchPath("**/*.md", "c.md")).toBe(true);
    expect(matchPath("**", "any/thing")).toBe(true);
    expect(matchPath("index.html", "index.html")).toBe(true);
    expect(matchPath("index.html", "a/index.html")).toBe(false);
    for (const bad of ["a**", "src/**x", "/abs", "a//b", "../x", "./x", ""]) {
      expect(checkPathPattern(bad)).toBeDefined();
    }
    expect(checkPathPattern("src/**/test/*.ts")).toBeUndefined();
  });

  test("papi2_host_star_is_any_subdomain_depth_never_the_apex", () => {
    expect(parseHostPattern("*.example.com")).toEqual({
      scheme: "https",
      host: "*.example.com",
      port: 443,
    });
    expect(parseHostPattern("files.example.com:8443")).toMatchObject({ port: 8443 });
    expect(parseHostPattern("http://api.example.com")).toMatchObject({ scheme: "http", port: 80 });
    for (const bad of [
      "a.*.com",
      "*.com",
      "**.example.com",
      "a**",
      "API.example.com",
      "a.com/path",
      "*foo.com",
    ]) {
      expect(parseHostPattern(bad)).toHaveProperty("problem");
    }
    const p: PluginPermissions = { network: [{ host: "*.example.com" }] };
    expect(allowed(p, { network: "https://a.example.com/x" })).toBe(true);
    expect(allowed(p, { network: "https://example.com/x" })).toBe(false);
    expect(allowed(p, { network: "https://a.b.example.com/x" })).toBe(true);
    expect(allowed(p, { network: "https://x.y.z.example.com/x" })).toBe(true);
    expect(allowed(p, { network: "https://badexample.com/x" })).toBe(false);
    expect(allowed(p, { network: "https://a.example.com.evil.org/x" })).toBe(false);
    expect(allowed(p, { network: "https://a..example.com/x" })).toBe(false);
  });

  test("papi2_exec_pattern_matches_the_table_of_section_7", () => {
    const rows: [string, string, boolean][] = [
      ["npm run lint", "npm run lint", true],
      ["npm run lint", "npm run lint --fix", false],
      ["semgrep scan *", "semgrep scan src", true],
      ["semgrep scan *", "semgrep scan --json src", false],
      ["semgrep scan **", "semgrep scan --json src", true],
      ["semgrep scan **", "semgrep", false],
      ["semgrep **", "semgrep --config https://x scan", true],
    ];
    for (const [pattern, command, ok] of rows) {
      expect(checkExecPattern(pattern)).toBeUndefined();
      expect(matchExec(pattern, splitCommand(command) as string[])).toBe(ok);
    }
    for (const bad of ["", "* run", "npm ** lint", "npm run-*", "npm 'run'"]) {
      expect(checkExecPattern(bad)).toBeDefined();
    }
  });

  test("papi2_a_command_line_is_split_like_a_shell_without_a_shell", () => {
    expect(splitCommand(`semgrep scan --json src`)).toEqual(["semgrep", "scan", "--json", "src"]);
    expect(splitCommand(`echo "a b" 'c d' e\\ f`)).toEqual(["echo", "a b", "c d", "e f"]);
    expect(splitCommand(`npm run lint; rm -rf / && $(x) | y`)).toEqual([
      "npm",
      "run",
      "lint;",
      "rm",
      "-rf",
      "/",
      "&&",
      "$(x)",
      "|",
      "y",
    ]);
    expect(splitCommand(`echo ""`)).toEqual(["echo", ""]);
    expect(splitCommand(`echo "open`)).toEqual({ problem: "a quote is not closed" });
    const p: PluginPermissions = { exec: [{ command: "npm run lint" }] };
    expect(allowed(p, { exec: "npm run lint; rm -rf /" })).toBe(false);
    expect(allowed(p, { exec: ["npm", "run", "lint"] })).toBe(true);
  });
});

describe("plugin api 2: checkPermission", () => {
  const perms = parseManifest(
    JSON.stringify({
      id: "analyzer",
      version: "1.0.0",
      api: 1,
      entry: "plugin.ts",
      checks: [{ name: "clean" }],
      options: { type: "object", properties: { api_url: { type: "string", format: "url" } } },
      permissions: {
        network: ["api.analyzer.example.com", "*.cdn.example.com", { option: "api_url" }],
        read: ["**"],
        exec: ["semgrep scan **", "npm run lint"],
        write: ["index.html", "docs/**"],
      },
    }),
  ).permissions as PluginPermissions;

  test("papi2_the_examples_of_section_7_answer_as_written", () => {
    const exec = checkPermission(perms, { exec: "semgrep scan --json src" });
    expect(exec.allowed).toBe(true);
    expect(exec.reason).toBe('exec ["semgrep","scan","--json","src"] by rule "semgrep scan **"');
    expect(checkPermission(perms, { write: "package.json" }).reason).toBe(
      'write "package.json": no rule matches; write allows "index.html", "docs/**"',
    );
    expect(checkPermission(perms, { read: ".git/config" }).reason).toBe(
      'read ".git/config": .git/** is never readable by a plugin',
    );
    expect(checkPermission(perms, { network: "https://evil.example.com/x" }).reason).toBe(
      "network evil.example.com: not in network; network allows api.analyzer.example.com, *.cdn.example.com, { option: api_url }",
    );
    const both = checkPermission(perms, {
      read: ".git/config",
      network: "https://evil.example.com/x",
    });
    expect(both.allowed).toBe(false);
    expect(both.decisions).toHaveLength(2);
  });

  test("papi2_network_ports_schemes_and_option_hosts", () => {
    expect(allowed(perms, { network: "https://api.analyzer.example.com/v1/scan" })).toBe(true);
    expect(allowed(perms, { network: "api.analyzer.example.com" })).toBe(true);
    expect(allowed(perms, { network: "http://api.analyzer.example.com/" })).toBe(false);
    expect(allowed(perms, { network: "https://api.analyzer.example.com:8443/" })).toBe(false);
    expect(allowed(perms, { network: "ftp://api.analyzer.example.com/" })).toBe(false);
    const jira = { api_url: "https://jira.acme.example:8443/rest" };
    expect(allowed(perms, { network: "https://jira.acme.example:8443/rest/api" }, jira)).toBe(true);
    expect(allowed(perms, { network: "https://jira.acme.example/rest/api" }, jira)).toBe(false);
    expect(allowed(perms, { network: "https://jira.acme.example:8443/" })).toBe(false);
    const http: PluginPermissions = { network: [{ host: "http://api.example.com" }] };
    expect(allowed(http, { network: "http://api.example.com/x" })).toBe(true);
    expect(allowed(http, { network: "https://api.example.com/x" })).toBe(false);
  });

  test("papi2_any_public_host_never_reaches_an_internal_address", () => {
    const any: PluginPermissions = { network: [{ host: "**" }] };
    expect(allowed(any, { network: "https://example.org/a" })).toBe(true);
    for (const host of [
      "localhost",
      "a.localhost",
      "127.0.0.1",
      "127.1",
      "2130706433",
      "0177.0.0.1",
      "0x7f.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "100.64.0.1",
      "169.254.169.254",
      "0.0.0.0",
      "[::1]",
      "[::ffff:10.0.0.1]",
      "[::ffff:a00:1]",
      "[fc00::1]",
      "[fe80::1]",
    ]) {
      expect(isInternalHost(host)).toBe(true);
      const c = checkPermission(any, { network: `https://${host}/` });
      expect(c.allowed).toBe(false);
      expect(c.reason).toContain("an internal address is reached only by an entry that names it");
    }
    expect(isInternalHost("8.8.8.8")).toBe(false);
    expect(isInternalHost("172.32.0.1")).toBe(false);
    expect(isInternalHost("example.com")).toBe(false);
    const named: PluginPermissions = {
      network: [{ host: "localhost:8080" }, { host: "10.0.0.5" }],
    };
    expect(allowed(named, { network: "https://localhost:8080/x" })).toBe(true);
    expect(allowed(named, { network: "https://10.0.0.5/x" })).toBe(true);
    expect(allowed(named, { network: "https://10.0.0.6/x" })).toBe(false);
  });

  test("papi2_paths_are_normalized_before_the_check", () => {
    expect(normalizePath("a/./b//c")).toEqual({ path: "a/b/c" });
    expect(normalizePath("e\u0301.md")).toEqual({ path: "\u00e9.md" });
    for (const bad of ["../x", "a/../../x", "/etc/passwd", "C:/x", "a\u0000b", "a\\b", "", "."]) {
      expect(normalizePath(bad)).toHaveProperty("problem");
      expect(allowed(perms, { read: bad })).toBe(false);
    }
    expect(allowed(perms, { write: "docs/./a.md" })).toBe(true);
  });

  test("papi2_git_and_kodel_are_never_read_or_written_at_any_depth", () => {
    const all: PluginPermissions = {
      read: [{ path: "**" }, { path: ".git/config" }],
      write: [{ path: "**" }],
    };
    for (const path of [
      ".git/config",
      "sub/.git/HEAD",
      ".kodel/config.yaml",
      "a/.kodel/x",
      ".GIT/config",
    ]) {
      expect(allowed(all, { read: path })).toBe(false);
      expect(allowed(all, { write: path })).toBe(false);
    }
    expect(allowed(all, { read: ".gitignore" })).toBe(true);
  });

  test("papi2_ignored_files_need_a_rule_that_says_ignored", () => {
    expect(allowed(perms, { read: { path: ".env", ignored: true } })).toBe(false);
    expect(checkPermission(perms, { read: { path: ".env", ignored: true } }).reason).toContain(
      "only a rule with ignored: true",
    );
    const env: PluginPermissions = { read: [{ path: ".env", ignored: true }] };
    expect(allowed(env, { read: { path: ".env", ignored: true } })).toBe(true);
  });

  test("papi2_protected_files_are_written_only_by_an_exact_rule", () => {
    const wide: PluginPermissions = { write: [{ path: "**" }, { path: ".github/**" }] };
    for (const path of [
      "AGENTS.md",
      "pkg/AGENTS.md",
      "CLAUDE.md",
      ".mcp.json",
      ".claude/settings.json",
      ".github/workflows/ci.yml",
      ".gitlab-ci.yml",
      ".gitmodules",
      ".husky/pre-commit",
      "agents.md",
    ]) {
      expect(allowed(wide, { write: path })).toBe(false);
    }
    expect(checkPermission(wide, { write: "AGENTS.md" }).reason).toContain(
      "only a rule naming it exactly allows it",
    );
    expect(allowed(wide, { write: "src/a.ts" })).toBe(true);
    const exact: PluginPermissions = { write: [{ path: ".github/workflows/lint.yml" }] };
    expect(allowed(exact, { write: ".github/workflows/lint.yml" })).toBe(true);
    expect(allowed(exact, { write: ".github/workflows/ci.yml" })).toBe(false);
    // Reading is not protected: only writing steers the agents.
    expect(allowed({ read: [{ path: "**" }] }, { read: "AGENTS.md" })).toBe(true);
  });

  test("papi2_a_rule_with_a_repo_holds_only_in_that_repository", () => {
    const p: PluginPermissions = {
      write: [{ path: "docs/**", repo: "web" }, { path: "README.md" }],
      exec: [{ command: "npm test", repo: "api" }],
    };
    expect(allowed(p, { write: { path: "docs/a.md", repo: "web" } })).toBe(true);
    expect(allowed(p, { write: { path: "docs/a.md", repo: "api" } })).toBe(false);
    expect(allowed(p, { write: "docs/a.md" })).toBe(false);
    expect(allowed(p, { write: { path: "README.md", repo: "api" } })).toBe(true);
    expect(allowed(p, { exec: { command: "npm test", repo: "api" } })).toBe(true);
    expect(allowed(p, { exec: { command: "npm test", repo: "web" } })).toBe(false);
  });

  test("papi2_push_and_workflows", () => {
    expect(allowed({}, { push: true })).toBe(false);
    expect(allowed({ push: { workflows: false } }, { push: true })).toBe(true);
    expect(allowed({ push: { workflows: false } }, { push: { workflows: true } })).toBe(false);
    expect(allowed({ push: { workflows: true } }, { push: { workflows: true } })).toBe(true);
  });

  test("papi2_nothing_declared_is_nothing_allowed", () => {
    expect(checkPermission(undefined, { read: "a" }).reason).toBe(
      'read "a": the plugin declares no read',
    );
    expect(checkPermission({}, { network: "a.example.com" }).allowed).toBe(false);
    expect(checkPermission({}, { exec: "ls" }).allowed).toBe(false);
    expect(checkPermission(perms, {}).allowed).toBe(false);
    expect(allowed({ exec: [{ command: "ls **" }] }, { exec: ["ls", "a\u0000"] })).toBe(false);
  });
});
