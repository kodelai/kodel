import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError, type ProcessSandbox, SANDBOX_CAPABILITIES } from "@kodel-ai/pipeline-core";
import { HIDDEN_PREFIX } from "@kodel-ai/pipeline-core/plugins";
import type { CallBinding } from "../src/plugins/process";
import type { RunBinding } from "../src/plugins/run-access";
import { RunBindings, runHostMethods, runReposOf, runWireOf } from "../src/plugins/run-host";

const top = realpathSync(mkdtempSync(join(tmpdir(), "papi6-host-")));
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

const dir = join(top, "repo");
mkdirSync(join(dir, "docs"), { recursive: true });
mkdirSync(join(dir, "src"), { recursive: true });
git(dir, "init", "-q", "-b", "main");
writeFileSync(join(dir, "docs", "a.md"), "one\n");
writeFileSync(join(dir, "src", "a.ts"), "a\n");
git(dir, "add", "-A");
git(dir, "commit", "-q", "-m", "base");
const base = git(dir, "rev-parse", "HEAD");

const disk: ProcessSandbox = {
  mode: "disk",
  capabilities: SANDBOX_CAPABILITIES.disk,
  wrap: (spec) => ({ argv: spec.argv, cwd: spec.cwd, env: spec.env }),
  endpoint: () => ({ listen: "127.0.0.1", connect: "127.0.0.1" }),
  release: async () => {},
};

const binding: RunBinding = {
  plugin: "lint",
  run: { id: "r-1", attempt: 2 },
  repos: [{ name: "app", dir, base }],
  permissions: { read: [{ path: "docs/**" }], write: [{ path: "docs/**" }] },
  sandbox: () => disk,
  live: () => true,
};

const callOf = (run?: { id: string; attempt: number }, plugin = "lint"): CallBinding => ({
  id: "c_1",
  plugin,
  project: "p",
  role: "tools",
  readOnly: false,
  ...(run === undefined ? {} : { run }),
  signal: new AbortController().signal,
});

const codeOf = async (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: unknown) => (e instanceof KodelError ? e.code : String(e)),
  );

describe("papi6 the runtime's host methods", () => {
  test("papi6_host_methods_answer_only_for_a_held_run_of_the_call", async () => {
    const bindings = new RunBindings();
    const methods = runHostMethods((call) => bindings.resolve(call));
    const read = methods["host.run.read"];
    if (read === undefined) throw new Error("no host.run.read");
    // A call with no run: no ctx.run.
    expect(await codeOf(read({ call: "c_1", args: ["docs/a.md"] }, callOf()))).toBe(
      "PLUGIN_NO_RUN",
    );
    // A run no one holds: none either.
    expect(await codeOf(read({ args: ["docs/a.md"] }, callOf({ id: "r-1", attempt: 2 })))).toBe(
      "PLUGIN_NO_RUN",
    );
    const release = bindings.hold("p", binding);
    expect(await read({ args: ["docs/a.md"] }, callOf({ id: "r-1", attempt: 2 }))).toBe("one\n");
    // Another attempt, another plugin: not this binding.
    expect(await codeOf(read({ args: ["docs/a.md"] }, callOf({ id: "r-1", attempt: 1 })))).toBe(
      "PLUGIN_NO_RUN",
    );
    expect(
      await codeOf(read({ args: ["docs/a.md"] }, callOf({ id: "r-1", attempt: 2 }, "other"))),
    ).toBe("PLUGIN_NO_RUN");
    // An argument cannot name another run.
    expect(
      await codeOf(
        read({ args: ["docs/a.md", { run: "r-9" }] }, callOf({ id: "r-1", attempt: 2 })),
      ),
    ).toBe("INVALID_ARGUMENTS");
    release();
    expect(await codeOf(read({ args: ["docs/a.md"] }, callOf({ id: "r-1", attempt: 2 })))).toBe(
      "PLUGIN_NO_RUN",
    );
  });

  test("papi6_host_methods_answer_in_the_shapes_of_ctx_run", async () => {
    const bindings = new RunBindings();
    const methods = runHostMethods((call) => bindings.resolve(call));
    const release = bindings.hold("p", binding);
    const call = callOf({ id: "r-1", attempt: 2 });
    writeFileSync(join(dir, "src", "a.ts"), "b\n");
    await expect(methods["host.run.write"]?.({ args: ["docs/a.md", "two\n"] }, call)).resolves.toBe(
      null,
    );
    const diff = (await methods["host.run.diff"]?.({ args: [] }, call)) as string;
    expect(diff.startsWith(`${HIDDEN_PREFIX}src/a.ts\n`)).toBe(true);
    expect(diff).toContain("+two");
    release();
  });

  test("papi6_run_wire_and_repos_of_a_run", async () => {
    expect(
      runWireOf({ id: "r-1", attempt: 1, repos: [{ name: "app", base, head: base }] }),
    ).toEqual({ id: "r-1", attempt: 1, repos: [{ name: "app", branch: "", base, head: base }] });
    const ctx = {
      runId: "r-1",
      cwd: join(dir, "src"),
      branch: "kodel/r-1",
      baseCommit: base,
      signal: new AbortController().signal,
    };
    expect(await runReposOf(ctx, "/work/my-app")).toEqual([
      { name: "my-app", dir, branch: "kodel/r-1", base },
    ]);
    const clones = await runReposOf(
      {
        ...ctx,
        repos: [{ name: "web", clone: "/ws/web", url: "u", mirror: "m", branch: "kodel/r-1" }],
      },
      "/work/my-app",
    );
    // The catalog's URL of the clone is its remote: the node's record, never the clone's configuration.
    expect(clones).toEqual([
      { name: "web", dir: "/ws/web", branch: "kodel/r-1", clone: true, remote: "u" },
    ]);
  });
});
