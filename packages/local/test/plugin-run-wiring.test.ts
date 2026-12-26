/**
 * Plugin api 2, part 6: a plugin's tool called on a run's step gets that run (`ctx.run`). The gateway names the one open
 * step, the server's resolver turns it into the run's working copy and the step's `push`, and the plugin connection
 * holds the binding while the call goes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatalogEntry,
  type ConnectorCallOptions,
  type ConnectorChannel,
  type ConnectorInfo,
  type ConnectorSource,
  KodelError,
  type PipelineSpec,
  type ProcessSandbox,
  type RunStatus,
  SANDBOX_CAPABILITIES,
} from "@kodel-ai/pipeline-core";
import {
  ConnectorGateway,
  connectToolsPlugin,
  inspectToolsPlugin,
  type PluginProcessPool,
  pluginConfigHash,
} from "../src";
import type { CallBinding, PluginProcess, PluginProcessOptions } from "../src/plugins/process";
import { callRun, type RunBinding } from "../src/plugins/run-access";
import { localPluginRuns, type PluginRunSource } from "../src/plugins/run-context";
import { RunBindings, runHostMethods } from "../src/plugins/run-host";
import { noneSandbox } from "../src/sandbox";

const top = realpathSync(mkdtempSync(join(tmpdir(), "papi6-wire-")));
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
git(dir, "init", "-q", "-b", "kodel/r-1");
writeFileSync(join(dir, "docs", "a.md"), "one\n");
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

const codeOf = async (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: unknown) => (e instanceof KodelError ? e.code : String(e)),
  );

/** A run whose pinned pipeline lets `impl` push and not `plan`, and whose open steps the test sets. */
function fakeRun(state: { status: RunStatus; open: { slug: string; attempt: number }[] }): {
  run: PluginRunSource;
  open: () => Promise<{ slug: string; attempt: number }[]>;
} {
  const spec = {
    nodes: [{ slug: "plan" }, { slug: "impl", push: true }],
  } as unknown as PipelineSpec;
  return {
    run: {
      runId: "r-1",
      pinnedPipeline: async () => ({ spec }),
      state: async () => ({ status: state.status }),
      pluginRun: async () => ({
        cwd: dir,
        task: "TASK-1",
        repos: [{ name: "app", dir, branch: "kodel/r-1", base }],
      }),
    },
    open: async () => state.open,
  };
}

describe("papi6 a plugin's tool on a run's step gets its run", () => {
  test("papi6_bindings_of_two_steps_of_one_attempt_do_not_mix", async () => {
    // Two steps of a fork go at once with attempt 1: a call on `plan` never finds `impl`'s binding (and its push).
    const bindings = new RunBindings();
    const of = (slug: string, push: boolean): RunBinding => ({
      plugin: "lint",
      run: { id: "r-1", attempt: 1 },
      repos: [{ name: "app", dir, branch: "kodel/r-1", base }],
      permissions: { read: [{ path: "docs/**" }], push: { workflows: false } },
      step: { slug, push },
      sandbox: () => disk,
      live: () => true,
    });
    const releaseImpl = bindings.hold("p", of("impl", true));
    const call = (step?: string): CallBinding => ({
      id: "c_1",
      plugin: "lint",
      role: "tools",
      readOnly: false,
      project: "p",
      run: { id: "r-1", attempt: 1, ...(step === undefined ? {} : { step }) },
      signal: new AbortController().signal,
    });
    expect(bindings.resolve(call("impl"))?.step?.push).toBe(true);
    expect(bindings.resolve(call("plan"))).toBeUndefined();
    expect(bindings.resolve(call())).toBeUndefined();
    const releasePlan = bindings.hold("p", of("plan", false));
    expect(bindings.resolve(call("plan"))?.step?.push).toBe(false);
    // A resolver that hands back another step's binding is refused by the method itself.
    const methods = runHostMethods(() => of("impl", true));
    const read = methods["host.run.read"];
    if (read === undefined) throw new Error("no host.run.read");
    expect(await codeOf(read({ args: ["docs/a.md"] }, call("plan")))).toBe("PLUGIN_NO_RUN");
    releaseImpl();
    releasePlan();
    expect(bindings.resolve(call("impl"))).toBeUndefined();
  });

  test("papi6_the_run_is_given_only_for_the_runs_open_step_and_attempt", async () => {
    const state = { status: "running" as RunStatus, open: [{ slug: "impl", attempt: 2 }] };
    const { run, open } = fakeRun(state);
    const runs = localPluginRuns({
      run,
      open,
      base: top,
      env: {},
      sandbox: () => disk,
      credential: async () => undefined,
    });
    expect(await runs({ id: "r-2", attempt: 2, step: "impl" })).toBeUndefined();
    expect(await runs({ id: "r-1", attempt: 1, step: "impl" })).toBeUndefined();
    expect(await runs({ id: "r-1", attempt: 2, step: "plan" })).toBeUndefined();
    const got = await runs({ id: "r-1", attempt: 2, step: "impl" });
    expect(got?.run).toEqual({ id: "r-1", attempt: 2, task: "TASK-1" });
    expect(got?.repos.map((r) => r.name)).toEqual(["app"]);
    expect(got?.sandbox()).toBe(disk);
    expect(await got?.live()).toBe(true);
    // The step closes (a gate, the next step): the call loses its run.
    state.open = [{ slug: "impl", attempt: 3 }];
    expect(await got?.live()).toBe(false);
    state.open = [{ slug: "impl", attempt: 2 }];
    state.status = "paused";
    expect(await got?.live()).toBe(false);
    expect(await runs({ id: "r-1", attempt: 2, step: "impl" })).toBeUndefined();
  });

  test("papi7_a_tool_call_on_the_step_is_told_with_its_step_and_attempt", async () => {
    const state = { status: "running" as RunStatus, open: [{ slug: "impl", attempt: 2 }] };
    const { run, open } = fakeRun(state);
    const told: unknown[] = [];
    const runs = localPluginRuns({
      run,
      open,
      base: top,
      env: {},
      sandbox: () => disk,
      credential: async () => undefined,
      onToolCall: async (ref, call) => {
        told.push({ ref, call });
      },
    });
    const got = await runs({ id: "r-1", attempt: 2, step: "impl" });
    const call = {
      plugin: "docs",
      tool: "fix",
      ok: true,
      durationMs: 3,
      effects: { methods: ["POST"], wrote: false, pushed: false },
      readOnly: true,
    };
    await got?.onToolCall?.(call);
    expect(told).toEqual([{ ref: { id: "r-1", attempt: 2, step: "impl" }, call }]);
  });

  test("papi6_push_of_a_call_comes_from_its_step_in_the_pinned_pipeline", async () => {
    const state = {
      status: "running" as RunStatus,
      open: [
        { slug: "impl", attempt: 1 },
        { slug: "plan", attempt: 1 },
      ],
    };
    const { run, open } = fakeRun(state);
    const told: unknown[] = [];
    const runs = localPluginRuns({
      run,
      open,
      base: top,
      env: {},
      sandbox: () => disk,
      onAction: (ref, action) => {
        told.push([ref.step, action.kind]);
      },
    });
    const impl = await runs({ id: "r-1", attempt: 1, step: "impl" });
    expect(impl?.step).toMatchObject({ slug: "impl", push: true, plugins: {} });
    // A change is told with the step of its call, for the run's journal.
    await impl?.onAction?.({ plugin: "lint", kind: "write", repo: "app", paths: ["docs/a.md"] });
    expect(told).toEqual([["impl", "write"]]);
    expect((await runs({ id: "r-1", attempt: 1, step: "plan" }))?.step).toMatchObject({
      slug: "plan",
      push: false,
      plugins: {},
    });
  });

  test("papi6_a_push_whose_step_closed_while_it_was_checked_pushes_nothing", async () => {
    let checks = 0;
    const pushed: string[] = [];
    const binding: RunBinding = {
      plugin: "lint",
      run: { id: "r-1", attempt: 1 },
      repos: [{ name: "app", dir, branch: "kodel/r-1", base }],
      permissions: { push: { workflows: false } },
      step: { slug: "impl", push: true },
      sandbox: () => disk,
      // Open when the call comes, closed by the time the push would start.
      live: () => {
        checks += 1;
        return checks === 1;
      },
      credential: async (name) => {
        pushed.push(name);
        return undefined;
      },
    };
    expect(await codeOf(callRun(binding, "host.run.push", {}, undefined))).toBe("PLUGIN_NO_RUN");
    expect(checks).toBe(2);
    expect(pushed).toEqual([]);
  });

  test("papi6_the_gateway_names_the_open_step_to_a_plugins_call_only", async () => {
    const seen: { connector: string; o: ConnectorCallOptions }[] = [];
    const facts = (id: string, kind: "plugin" | "mcp"): ConnectorInfo => ({
      id,
      transport: kind === "plugin" ? "plugin" : "stdio",
      source: "local",
      facts: { id, state: "ready", tools: ["go"], grant: "all", kind },
    });
    const source: ConnectorSource = {
      kind: "local",
      list: async () => [facts("lint", "plugin"), facts("echo", "mcp")],
      facts: async () => [],
      tools: async () => [{ name: "go", input_schema: { type: "object" } }],
      open: async (id): Promise<ConnectorChannel> => ({
        call: async (_tool, _args, o) => {
          seen.push({ connector: id, o });
          return { content: [] };
        },
        close: async () => {},
      }),
    };
    let open = [{ slug: "impl", attempt: 2 }];
    const gateway = new ConnectorGateway({
      source,
      scope: { kind: "project", project: "p" },
      run: {
        id: "r-1",
        steps: async () => [
          { slug: "impl", tools: undefined },
          { slug: "plan", tools: undefined },
        ],
        open: async () => open,
      },
    });
    await gateway.call("lint__go", { path: "x", run: { id: "r-9" } });
    await gateway.call("mcp_echo__go", {});
    open = [
      { slug: "impl", attempt: 2 },
      { slug: "plan", attempt: 1 },
    ];
    await gateway.call("lint__go", {});
    expect(seen.map((s) => [s.connector, s.o.run])).toEqual([
      ["lint", { id: "r-1", attempt: 2, step: "impl" }],
      ["echo", undefined],
      // Two steps at once: the gateway cannot tell which one calls, so the call has no run.
      ["lint", undefined],
    ]);
  });

  test("papi6_a_plugin_connection_holds_the_run_while_its_call_goes", async () => {
    const folder = join(top, "lint");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "kodel-plugin.json"),
      JSON.stringify({
        id: "lint",
        version: "0.1.0",
        api: 1,
        entry: "plugin.mjs",
        permissions: { read: ["docs/**"] },
        tools: [{ name: "go", description: "Go.", input: { type: "object", properties: {} } }],
      }),
    );
    writeFileSync(join(folder, "plugin.mjs"), "export default {};\n");
    const stateBase = join(top, "state");
    mkdirSync(stateBase, { recursive: true });
    const entry: CatalogEntry = { transport: { kind: "plugin", from: folder, options: {} } };
    if (entry.transport.kind !== "plugin") throw new Error("not a plugin");
    const inspected = await inspectToolsPlugin("lint", entry.transport, stateBase);
    const bindings = new RunBindings();
    const seen: { opts: Parameters<PluginProcess["call"]>[2]; read?: unknown }[] = [];
    // The pool's process is never started here (api 2 needs Node 25): a stand-in takes the call, and answers it by
    // calling the node's `host.run.read` as the process would, with the call's binding.
    const pool = {
      use: async <T>(
        _key: unknown,
        make: () => PluginProcess,
        work: (proc: PluginProcess) => Promise<T>,
      ): Promise<T> => {
        const options = (make() as unknown as { o: PluginProcessOptions }).o;
        expect(options.role).toBe("tools");
        const read = options.hostMethods?.["host.run.read"];
        const proc = {
          call: async (_m: string, _p: unknown, opts: Parameters<PluginProcess["call"]>[2]) => {
            const entry: (typeof seen)[number] = { opts };
            seen.push(entry);
            if (opts.run !== undefined && read !== undefined) {
              entry.read = await read(
                { args: ["docs/a.md"] },
                {
                  id: "c_1",
                  plugin: "lint",
                  role: "tools",
                  readOnly: false,
                  project: "p",
                  run: opts.run,
                  signal: new AbortController().signal,
                },
              ).catch((e: KodelError) => e.code);
            }
            return { content: [{ type: "text", text: "done" }] };
          },
        } as unknown as PluginProcess;
        return work(proc);
      },
    } as unknown as PluginProcessPool;
    const state = { status: "running" as RunStatus, open: [{ slug: "impl", attempt: 2 }] };
    const { run, open } = fakeRun(state);
    const connection = await connectToolsPlugin({
      id: "lint",
      entry,
      base: stateBase,
      approved: pluginConfigHash(entry, inspected),
      project: "p",
      sandbox: () => noneSandbox,
      pool,
      runBindings: bindings,
      runs: localPluginRuns({ run, open, base: stateBase, env: {}, sandbox: () => noneSandbox }),
    });
    const o = { signal: AbortSignal.timeout(30_000), timeoutMs: 30_000 };
    await connection.callTool("go", {}, { ...o, run: { id: "r-1", attempt: 2, step: "impl" } });
    await connection.callTool("go", {}, o);
    await connection.callTool("go", {}, { ...o, run: { id: "r-1", attempt: 1, step: "impl" } });
    const [onStep, noRun, closed] = seen;
    expect(onStep?.opts.run).toEqual({ id: "r-1", attempt: 2, step: "impl" });
    // `ctx.tool` of a call on the step: the names the run's agent sees (e2e F28 live).
    expect(onStep?.opts.ctx?.tools).toEqual({ go: "lint__go" });
    expect(onStep?.opts.ctx?.run).toMatchObject({
      id: "r-1",
      attempt: 2,
      task: "TASK-1",
      repos: [{ name: "app", branch: "kodel/r-1", base, head: base }],
    });
    expect(onStep?.read).toEqual("one\n");
    expect(noRun?.opts.run).toBeUndefined();
    // A call with no run is told only the names of the plugin's tools (`ctx.tool`), as the server serves them.
    expect(noRun?.opts.ctx).toEqual({ tools: { go: "lint__go" } });
    // An attempt that is not open now: no run is given.
    expect(closed?.opts.run).toBeUndefined();
    // Nothing is held once the calls are over.
    expect(
      bindings.resolve({
        id: "c_1",
        plugin: "lint",
        role: "tools",
        readOnly: false,
        project: "p",
        run: { id: "r-1", attempt: 2, step: "impl" },
        signal: new AbortController().signal,
      }),
    ).toBeUndefined();
    await connection.close();
  });
});
