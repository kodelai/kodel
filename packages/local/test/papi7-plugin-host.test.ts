/**
 * The host script of a plugin of api 2 serves its steps and checks (part 7): `host.checks.handle`, `host.steps.define`
 * with `agentStep`, `checks.run` and `steps.prompt|checks|onFail` over protocol 2, and the refusals of a plugin that
 * does not handle what it declares. The script is spoken to directly, on stdin and stdout, without the node's sandbox.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { HOST_SCRIPT } from "./helpers/plugins";

const PLUGIN = `
import { agentStep, PluginError } from "@kodel-ai/plugin-api";
export default {
  setup(host) {
    host.tools.handle("findings", async () => []);
    host.checks.handle("clean", async ({ severity }, ctx) =>
      severity === "boom"
        ? (() => { throw new PluginError("ANALYZER_DOWN", "the analyzer is down"); })()
        : { passed: severity === "error", reason: "severity " + severity, tool: ctx.tool("findings"), run: ctx.run?.id });
    host.steps.define("fix", agentStep({
      prompt: (ctx) => "Fix at " + ctx.settings.severity + ". Call " + ctx.tool("findings"),
      checks: (ctx) => [{ kind: "analyzer.clean", params: { severity: ctx.settings.severity } }],
      onFail: (ctx) => ({ text: ctx.failures.map((f) => f.reason).join("; ") }),
    }));
    host.steps.define("bare", agentStep({}));
  },
};
`;

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function start(source: string) {
  const dir = mkdtempSync(join(tmpdir(), "kodel-papi7-"));
  dirs.push(dir);
  writeFileSync(join(dir, "plugin.mjs"), source);
  const child = spawn(
    process.env.KODEL_TEST_NODE ?? "node",
    [HOST_SCRIPT, join(dir, "plugin.mjs"), dir],
    {
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  children.push(child);
  const waiting = new Map<number, (m: Record<string, unknown>) => void>();
  createInterface({ input: child.stdout as NodeJS.ReadableStream }).on("line", (line) => {
    const m = JSON.parse(line) as Record<string, unknown>;
    if (typeof m.id === "number") waiting.get(m.id)?.(m);
  });
  let next = 1;
  const rpc = (method: string, params: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  return rpc;
}

const init = (extra: Record<string, unknown> = {}) => ({
  protocol: 2,
  api: 2,
  kodel: "0.0.0",
  features: [],
  limits: {},
  options: {},
  surfaces: ["tools", "checks", "steps"],
  serve: ["checks", "steps"],
  tools: ["findings"],
  checks: ["clean"],
  steps: ["fix", "bare"],
  project: { id: "p", repos: [] },
  ...extra,
});

const ctx = {
  tools: { findings: "mcp__kodel__analyzer__findings" },
  run: { id: "r1", attempt: 1, repos: [] },
};

describe("papi7 the host script serves steps and checks", () => {
  test("papi7_checks_run_answers_the_handlers_result_as_it_is", async () => {
    const rpc = start(PLUGIN);
    expect((await rpc("initialize", init())).result).toMatchObject({
      protocol: 2,
      provides: { checks: ["clean"], steps: ["fix", "bare"] },
    });
    const r = await rpc("checks.run", {
      call: "c_1",
      name: "clean",
      params: { severity: "warning" },
      ctx,
    });
    expect(r.result).toEqual({
      passed: false,
      reason: "severity warning",
      tool: "mcp__kodel__analyzer__findings",
      run: "r1",
    });
    const e = await rpc("checks.run", {
      call: "c_2",
      name: "clean",
      params: { severity: "boom" },
      ctx,
    });
    expect(e.error).toMatchObject({
      message: "the analyzer is down",
      data: { code: "ANALYZER_DOWN" },
    });
  }, 20_000);

  test("papi7_step_hooks_answer_value_or_none", async () => {
    const rpc = start(PLUGIN);
    await rpc("initialize", init());
    const settings = { severity: "warning" };
    expect((await rpc("steps.prompt", { call: "c", name: "fix", settings, ctx })).result).toEqual({
      value: "Fix at warning. Call mcp__kodel__analyzer__findings",
    });
    expect((await rpc("steps.checks", { call: "c", name: "fix", settings, ctx })).result).toEqual({
      value: [{ kind: "analyzer.clean", params: { severity: "warning" } }],
    });
    const failures = [{ kind: "analyzer.clean", reason: "2 findings" }];
    expect(
      (await rpc("steps.onFail", { call: "c", name: "fix", settings, failures, ctx })).result,
    ).toEqual({
      value: { text: "2 findings" },
    });
    expect((await rpc("steps.prompt", { call: "c", name: "bare", settings, ctx })).result).toEqual({
      none: true,
    });
    expect(
      (await rpc("steps.prompt", { call: "c", name: "nope", settings, ctx })).error,
    ).toBeDefined();
  }, 20_000);

  test("papi7_a_declared_step_or_check_without_code_refuses_the_start", async () => {
    const noStep = start(PLUGIN.replace('host.steps.define("bare", agentStep({}));', ""));
    expect((await noStep("initialize", init())).error).toMatchObject({
      message: expect.stringMatching(/does not define the steps bare/),
    });
    const notAStep = start(PLUGIN.replace("agentStep({})", "{ prompt: () => 'x' }"));
    expect((await notAStep("initialize", init())).error).toMatchObject({
      message: expect.stringMatching(/takes agentStep/),
    });
  }, 20_000);

  test("papi7_a_step_this_kodel_turned_off_need_not_be_defined_and_may_be", async () => {
    const without = start(PLUGIN.replace('host.steps.define("bare", agentStep({}));', ""));
    expect((await without("initialize", init({ steps_off: ["bare"] }))).result).toMatchObject({
      provides: { steps: ["fix"] },
    });
    const withIt = start(PLUGIN);
    expect((await withIt("initialize", init({ steps_off: ["bare"] }))).result).toBeDefined();
  }, 20_000);

  test("papi7_a_process_that_serves_tools_takes_the_setup_of_steps_as_it_is", async () => {
    const rpc = start(PLUGIN);
    const r = await rpc(
      "initialize",
      init({ serve: ["tools"], surfaces: ["tools"], checks: undefined, steps: undefined }),
    );
    expect(r.result).toMatchObject({ provides: { tools: ["findings"] } });
  }, 20_000);
});
