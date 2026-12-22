/**
 * Part 11 of the plugin API: the tools of a plugin's author (section 14 of the guide): `kodel plugin new`, `types`,
 * `permissions`, `test` (safe by default) and `dev <folder>`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pluginTypesText } from "@kodel-ai/local";
import { parseManifest } from "@kodel-ai/pipeline-core/plugins";
import { describe25, NODE25, test25 } from "../../local/test/helpers/node25";
import { runCli } from "../src/cli";

let dir: string;
let state: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-papi11-"));
  state = await mkdtemp(join(tmpdir(), "kodel-papi11-state-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

async function cli(args: string[]) {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    interactive: false,
    environment: {
      KODEL_STATE_DIR: state,
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? "",
      ...(NODE25 === undefined ? {} : { KODEL_NODE: NODE25 }),
    },
    confirm: async () => true,
    select: async () => [],
  });
  return { code, out, err };
}

const write = async (folder: string, files: Record<string, string | object>) => {
  for (const [name, v] of Object.entries(files)) {
    await mkdir(join(folder, name, ".."), { recursive: true });
    await writeFile(join(folder, name), typeof v === "string" ? v : JSON.stringify(v, null, 2));
  }
};

describe("papi11 kodel plugin new and types", () => {
  test25("papi11_new_writes_a_plugin_that_tests_green", async () => {
    const made = await cli(["plugin", "new", "weather", "--tools"]);
    expect(made.code, made.err).toBe(0);
    const folder = join(dir, "weather");
    for (const f of [
      "kodel-plugin.json",
      "plugin.ts",
      "kodel-plugin.d.ts",
      "package.json",
      "tsconfig.json",
      "README.md",
      "CHANGELOG.md",
      "test/plugin.test.ts",
      "fixtures/hello.json",
    ])
      expect(existsSync(join(folder, f)), f).toBe(true);
    const text = await readFile(join(folder, "kodel-plugin.json"), "utf8");
    const m = parseManifest(text);
    expect(m.api).toBe(1);
    expect(m.permissions?.network).toEqual([{ host: "api.example.com" }]);
    expect(m.options?.properties.token).toMatchObject({ type: "string", secret: true });
    expect(await readFile(join(folder, "plugin.ts"), "utf8")).toContain("ctx.options.token");
    const pkg = JSON.parse(await readFile(join(folder, "package.json"), "utf8"));
    expect(Object.keys(pkg).sort()).toEqual([
      "devDependencies",
      "name",
      "private",
      "scripts",
      "type",
      "version",
    ]);
    expect(Object.keys(pkg.devDependencies)).toContain("@kodel-ai/plugin-api");
    expect(await readFile(join(folder, "kodel-plugin.d.ts"), "utf8")).toBe(pluginTypesText(text));
    expect(
      JSON.parse(await readFile(join(folder, "tsconfig.json"), "utf8")).compilerOptions,
    ).toMatchObject({
      erasableSyntaxOnly: true,
      allowImportingTsExtensions: true,
    });

    const tried = await cli([
      "plugin",
      "test",
      folder,
      "--tool",
      "hello",
      "--args",
      '{"name":"Ann"}',
      "--option",
      "token=test-123",
      "--mock-fetch",
      join(folder, "fixtures", "hello.json"),
    ]);
    expect(tried.code, tried.out + tried.err).toBe(0);
    expect(tried.out).toContain("tool weather.hello  ok");
    expect(tried.out).toContain('"greeting": "Hello, Ann!"');
    expect(tried.out).toContain("fetch GET https://api.example.com/v1/greeting?name=Ann  -> mock");
  });

  test("papi11_new_says_how_much_a_tool_name_is_too_long", async () => {
    const r = await cli(["plugin", "new", "weather", "--tools", "--tool", "a".repeat(45)]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("characters too long");
    expect(existsSync(join(dir, "weather"))).toBe(false);
  });

  test("papi11_types_file_of_the_fixture_is_what_types_writes", async () => {
    const fixture = join(import.meta.dir, "..", "..", "plugin-api", "test", "fixture-weather");
    const text = await readFile(join(fixture, "kodel-plugin.json"), "utf8");
    // The fixture's plugin.ts is type-checked by `bun run typecheck` against this file.
    expect(await readFile(join(fixture, "kodel-plugin.d.ts"), "utf8")).toBe(pluginTypesText(text));
    await write(dir, { "kodel-plugin.json": text });
    const r = await cli(["plugin", "types", "."]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("tools: forecast; options: token, units");
    expect(await readFile(join(dir, "kodel-plugin.d.ts"), "utf8")).toBe(pluginTypesText(text));
    await writeFile(join(dir, "kodel-plugin.json"), "{}");
    expect((await cli(["plugin", "types"])).code).not.toBe(0);
  });
});

describe("papi11 kodel plugin permissions", () => {
  test("papi11_permissions_answers_by_the_rules_of_the_manifest", async () => {
    await write(dir, {
      "kodel-plugin.json": {
        id: "analyzer",
        version: "1.0.0",
        api: 1,
        entry: "plugin.ts",
        permissions: {
          network: ["api.analyzer.example.com", "*.cdn.example.com"],
          exec: ["semgrep scan **"],
          write: ["index.html", "docs/**"],
          read: ["**"],
        },
        tools: [{ name: "x", description: "x", input: { type: "object", properties: {} } }],
      },
    });
    const ok = await cli(["plugin", "permissions", ".", "--exec", "semgrep scan --json src"]);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out).toContain(
      'allowed: exec ["semgrep","scan","--json","src"] by rule "semgrep scan **"',
    );
    const no = await cli([
      "plugin",
      "permissions",
      ".",
      "--write",
      "package.json",
      "--read",
      ".git/config",
      "--network",
      "https://evil.example.com/x",
      "--push",
    ]);
    expect(no.code).not.toBe(0);
    expect(no.out).toContain('denied: write "package.json"');
    expect(no.out).toContain(".git/** is never readable by a plugin");
    expect(no.out).toContain("denied: network evil.example.com");
    expect(no.out).toContain("denied: push");
    expect(no.err).toContain("4 of 4 not allowed");
    const none = await cli(["plugin", "permissions", "."]);
    expect(none.err).toContain("name an action");
    const missing = await cli(["plugin", "permissions", "--plugin", "nope", "--push"]);
    expect(missing.code).not.toBe(0);
  });
});

const analyzerManifest = {
  id: "analyzer",
  version: "1.0.0",
  api: 1,
  entry: "plugin.ts",
  permissions: { read: ["**"], write: ["docs/**"], exec: ["git status **", "git --version"] },
  checks: [
    {
      name: "clean",
      description: "No TODO in the changes.",
      params: { type: "object", properties: { word: { type: "string", default: "TODO" } } },
    },
  ],
  steps: [
    {
      name: "fix",
      base: "agent",
      settings: { type: "object", properties: { strict: { type: "boolean", default: false } } },
    },
  ],
  tools: [
    {
      name: "act",
      description: "Do things in the run.",
      input: { type: "object", properties: {} },
    },
  ],
};

const analyzerCode = `import { agentStep } from "@kodel-ai/plugin-api";
export default {
  setup(host) {
    host.tools.handle("act", async (_a, ctx) => {
      const r = ctx.run.workspace;
      const out = {};
      out.read = await r.read("src/a.ts");
      await r.write("docs/report.md", "written");
      out.written = await r.read("docs/report.md");
      out.denied = await r.write("src/a.ts", "x").then(() => "ok", (e) => e.code);
      out.exec = await r.exec(["git", "--version"]).then((x) => x.code, (e) => e.code);
      out.files = await r.files("src/**");
      out.head = (await r.head()).clean;
      return out;
    });
    host.checks.handle("clean", async ({ word }, ctx) => {
      const diff = await ctx.run.workspace.diff();
      return diff.includes(word) ? { passed: false, reason: "found " + word, facts: { word } } : { passed: true, reason: "clean" };
    });
    host.steps.define("fix", agentStep({
      prompt: (ctx) => "Fix " + (ctx.settings.strict ? "everything" : "errors") + "; see " + ctx.tool("act"),
      checks: () => [{ kind: "analyzer.clean", params: {} }],
      onFail: (ctx) => "Still: " + ctx.failures.map((f) => f.reason).join("; "),
    }));
  },
};
`;

async function gitRepo(at: string) {
  await write(at, { "src/a.ts": "export const a = 1;\n" });
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: at,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "base");
  await writeFile(join(at, "src/a.ts"), "export const a = 1; // TODO\n");
}

describe25("papi11 kodel plugin test", () => {
  test("papi11_test_runs_checks_steps_and_run_actions_on_a_temp_copy", async () => {
    const folder = join(dir, "analyzer");
    await write(folder, { "kodel-plugin.json": analyzerManifest, "plugin.ts": analyzerCode });
    const work = join(dir, "app");
    await gitRepo(work);
    await write(dir, {
      "run.json": {
        id: "r_test",
        task: "ENG-12",
        attempt: 1,
        round: 1,
        step: { slug: "lint", kind: "analyzer.fix", settings: { strict: true } },
        repos: [{ name: "app", branch: "kodel/eng-12", base: "main" }],
      },
    });

    const check = await cli([
      "plugin",
      "test",
      folder,
      "--check",
      "clean",
      "--run",
      "run.json",
      "--workdir",
      "app",
      "--trace-permissions",
    ]);
    expect(check.code, check.out + check.err).toBe(0);
    expect(check.out).toContain("check analyzer.clean  not passed");
    expect(check.out).toContain("reason: found TODO");
    expect(check.out).toContain("diff against main");
    expect(check.out).toContain("permission allowed: diff: by permissions.read");

    const step = await cli(["plugin", "test", folder, "--step", "fix", "--run", "run.json"]);
    expect(step.code, step.out + step.err).toBe(0);
    expect(step.out).toContain("prompt: Fix everything; see analyzer__act");
    expect(step.out).toContain('"kind": "analyzer.clean"');
    expect(step.out).toContain("onFail: Still: ");

    const act = await cli([
      "plugin",
      "test",
      folder,
      "--tool",
      "act",
      "--run",
      "run.json",
      "--workdir",
      "app",
      "--json",
    ]);
    expect(act.code, act.out + act.err).toBe(0);
    const value = JSON.parse(JSON.parse(act.out).result.content[0].text);
    expect(value).toEqual({
      read: "export const a = 1; // TODO\n",
      written: "written",
      denied: "PLUGIN_PERMISSION_DENIED",
      exec: "PLUGIN_PERMISSION_DENIED",
      files: ["src/a.ts"],
      head: false,
    });
    // The working copy given is never changed.
    expect(existsSync(join(work, "docs", "report.md"))).toBe(false);

    const allowed = await cli([
      "plugin",
      "test",
      folder,
      "--tool",
      "act",
      "--run",
      "run.json",
      "--workdir",
      "app",
      "--allow-exec",
      "--json",
    ]);
    expect(JSON.parse(JSON.parse(allowed.out).result.content[0].text).exec).toBe(0);
  });

  test("papi11_test_has_no_network_by_default_but_mock_and_loopback", async () => {
    const folder = join(dir, "net");
    await write(folder, {
      "kodel-plugin.json": {
        id: "net",
        version: "0.1.0",
        api: 1,
        entry: "plugin.ts",
        permissions: { network: ["api.example.com"] },
        options: { type: "object", properties: { url: { type: "string" } } },
        tools: [
          { name: "get", description: "Get a url.", input: { type: "object", properties: {} } },
        ],
      },
      "plugin.ts": `export default { setup(host) { host.tools.handle("get", async (_a, ctx) => (await fetch(ctx.options.url ?? "https://api.example.com/x")).text()); } };\n`,
    });
    const out = await cli(["plugin", "test", folder, "--tool", "get"]);
    expect(out.code).not.toBe(0);
    expect(out.err).toContain("PLUGIN_NETWORK_DENIED");
    expect(out.out).toContain("refused: no --mock-fetch matches and --allow-net is not given");
    const undeclared = await cli([
      "plugin",
      "test",
      folder,
      "--tool",
      "get",
      "--option",
      "url=https://evil.example.com/",
    ]);
    expect(undeclared.err).toContain("PLUGIN_NETWORK_DENIED");
    expect(undeclared.out).not.toContain("fetch GET https://evil");

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("from loopback"),
    });
    try {
      const loop = await cli([
        "plugin",
        "test",
        folder,
        "--tool",
        "get",
        "--option",
        `url=http://127.0.0.1:${server.port}/`,
      ]);
      expect(loop.code, loop.out + loop.err).toBe(0);
      expect(loop.out).toContain("from loopback");
      expect(loop.out).toContain("(loopback)");
    } finally {
      server.stop(true);
    }
  });

  test("papi11_test_process_cannot_reach_files_or_programs", async () => {
    const folder = join(dir, "escape");
    await write(folder, {
      "kodel-plugin.json": {
        id: "escape",
        version: "0.1.0",
        api: 1,
        entry: "plugin.ts",
        tools: [{ name: "go", description: "Try.", input: { type: "object", properties: {} } }],
      },
      "plugin.ts": `import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
export default { setup(host) { host.tools.handle("go", async () => {
  const out = {};
  try { readFileSync("/etc/hosts", "utf8"); out.fs = "read"; } catch (e) { out.fs = e.code; }
  try { execSync("true"); out.exec = "ran"; } catch (e) { out.exec = e.code; }
  return out;
}); } };
`,
    });
    const r = await cli(["plugin", "test", folder, "--tool", "go", "--json"]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(JSON.parse(JSON.parse(r.out).result.content[0].text)).toEqual({
      fs: "ERR_ACCESS_DENIED",
      exec: "ERR_ACCESS_DENIED",
    });
  });

  test("papi11_test_lists_tools_and_reads_a_tracker", async () => {
    const folder = join(dir, "yt");
    await write(folder, {
      "kodel-plugin.json": {
        id: "yt",
        version: "0.1.0",
        api: 1,
        entry: "plugin.ts",
        tasks: { capabilities: { subtasks: false } },
        dynamic_tools: true,
        tools: [
          {
            name: "find",
            description: "Find.",
            read_only: true,
            input: { type: "object", properties: {} },
          },
        ],
      },
      "plugin.ts": `const task = { key: "YT-1", title: "One", status: "Open", state: "todo", runs: [], created_at: "2026-01-01", updated_at: "2026-01-01" };
export default { setup(host) {
  host.tools.handle("find", () => []);
  host.tools.dynamic(() => [{ name: "getIssue", description: "An issue.", input: { type: "object", properties: {} }, call: () => 1 }]);
  host.tasks.provide({
    async resolveKey(input, ctx) { return ctx.prefix + "-" + input; },
    async schema() { return { statuses: [{ name: "Open", state: "todo" }], fields: [] }; },
    async create() { return task; },
    async get() { return task; },
    async list() { return { tasks: [task], truncated: false }; },
    async update() { return task; },
  });
} };
`,
    });
    const tools = await cli(["plugin", "test", folder, "--tools"]);
    expect(tools.code, tools.out + tools.err).toBe(0);
    expect(tools.out).toContain("yt.find  read_only  Find.");
    expect(tools.out).toContain("yt.get_issue  dynamic (given as getIssue)");
    const tasks = await cli(["plugin", "test", folder, "--tasks", "--prefix", "YT"]);
    expect(tasks.code, tasks.out + tasks.err).toBe(0);
    expect(tasks.out).toContain("verify  not provided");
    expect(tasks.out).toMatch(/list {2}ok/);
    expect(tasks.out).toContain('"YT-YT-1"');
  });

  test("papi11_test_ui_and_dev_say_what_is_not_there_yet", async () => {
    const made = await cli(["plugin", "new", "weather", "--tools"]);
    expect(made.code, made.err).toBe(0);
    const ui = await cli(["plugin", "test", "weather", "--ui", "x"]);
    expect(ui.err).toContain("--ui is not there yet");
    const two = await cli(["plugin", "test", "weather", "--tools", "--tool", "hello"]);
    expect(two.err).toContain("give one of");
    const dev = await cli([
      "plugin",
      "dev",
      "weather",
      "--project",
      "my-app",
      "--option",
      "token=t",
    ]);
    expect(dev.code).not.toBe(0);
    expect(dev.out).toContain("(dev) weather.hello");
    expect(dev.err).toContain("needs the plugin runtime on the node");
  });
});
