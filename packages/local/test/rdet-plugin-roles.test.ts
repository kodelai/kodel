/**
 * TASK-RDET, part 0.5: a plugin process has a role, and every call it makes is bound to it. A call of the `views`
 * process is read only: the node refuses every method that would change the run's working copy, whatever the
 * plugin's permissions allow. Real Node 25+ under `--permission`; skipped (with the reason printed) without one.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcessRole } from "@kodel-ai/pipeline-core/plugins";
import { type NodeInfo, PluginProcess } from "../src/plugins/process";
import { noneSandbox } from "../src/sandbox";
import { HOST_SCRIPT } from "./helpers/plugins";

function node25(): NodeInfo | undefined {
  const path = process.env.KODEL_TEST_NODE25 || "node";
  try {
    const version = execFileSync(path, ["--version"], { encoding: "utf8" }).trim();
    return Number(/^v(\d+)/.exec(version)?.[1] ?? 0) >= 25 ? { path, version } : undefined;
  } catch {
    return undefined;
  }
}
const NODE = node25();
if (NODE === undefined) {
  const why = "no Node 25+ (set KODEL_TEST_NODE25): the role tests did not run";
  if (process.env.KODEL_REQUIRE_NODE25 === "1") throw new Error(why);
  console.log(`skipped: ${why}`);
}
const it = NODE === undefined ? test.skip : test;

const PLUGIN = `
import { PluginError } from "@kodel-ai/plugin-api";
const codeOf = (e) => (e && typeof e === "object" && "code" in e ? e.code : String(e));
export default {
  setup(host) {
    host.refresh({ every_s: 45, facts: ["pr"] }, async (ctx) => (ctx.facts.pr.state === "merged" ? null : { pr: { ...ctx.facts.pr, live: ctx.caller, run: ctx.run.id, ws: ctx.run.workspace !== undefined } }));
    host.tools.handle("forge", async () => { throw new PluginError("PLUGIN_UNTRUSTED", "pretending"); });
    host.tools.handle("env", async () => { throw new PluginError("ENV_AUTH_EXPIRED", "sign in again"); });
    host.tools.handle("passon", async () => { await fetch("https://denied.example.com/"); return "reached"; });
    host.tools.handle("probe", async (_input, ctx) => {
      const out = { role: host.role, caller: ctx.caller, facts: { ...ctx.facts } };
      out.hasRun = ctx.run !== undefined;
      out.branch = ctx.run?.repos?.[0]?.branch;
      out.hasWorkspace = ctx.run?.workspace !== undefined;
      if (ctx.run?.workspace) {
        out.write = await ctx.run.workspace.write("a.txt", "x").then(() => "ok", codeOf);
        out.read = await ctx.run.workspace.read("a.txt").then((t) => t, codeOf);
      }
      ctx.facts.set("pr", { number: 1 });
      ctx.step.status("PR #1");
      out.badKey = (() => { try { ctx.facts.set("PR", 1); return "set"; } catch (e) { return codeOf(e); } })();
      return out;
    });
  },
};
`;

const dirs: string[] = [];
const procs: PluginProcess[] = [];
afterEach(() => {
  for (const p of procs.splice(0)) p.kill("test over");
});
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function make(role: ProcessRole): PluginProcess {
  const dir = mkdtempSync(join(tmpdir(), "rdet-roles-"));
  dirs.push(dir);
  mkdirSync(join(dir, "plugin"));
  writeFileSync(join(dir, "plugin", "plugin.mjs"), PLUGIN);
  const p = new PluginProcess({
    plugin: "acme",
    role,
    hostScript: HOST_SCRIPT,
    root: join(dir, "plugin"),
    entry: join(dir, "plugin", "plugin.mjs"),
    storageDir: join(dir, "storage"),
    options: {},
    permissions: { read: [{ path: "**" }], write: [{ path: "**" }] },
    project: { id: "p", repos: [] },
    surfaces: ["tools"],
    serve: ["tools"],
    tools: ["probe", "forge", "env", "passon"],
    sandbox: noneSandbox,
    node: NODE as NodeInfo,
    // The working copy as the node would serve it: each method answers, so only the binding can refuse one.
    hostMethods: {
      "host.run.write": async () => null,
      "host.run.read": async () => "x",
    },
  });
  procs.push(p);
  return p;
}

const probe = async (p: PluginProcess, ctx: Record<string, unknown>) => {
  const r = (await p.call(
    "tools.call",
    { name: "probe", args: {} },
    { timeoutMs: 10_000, run: { id: "r_1", attempt: 1, step: "pr" }, ctx: ctx as never },
  )) as { content: { text: string }[] };
  return JSON.parse(r.content[0]?.text ?? "{}");
};

const RUN = {
  id: "r_1",
  attempt: 1,
  repos: [{ name: "app", branch: "kodel/x", base: "main", head: "abc" }],
};

describe("rdet refresh in the views process", () => {
  it("rdet_refresh_runs_only_in_the_views_process_with_the_steps_facts_and_no_working_copy", async () => {
    const views = make("views");
    await views.start();
    const run = { id: "r_1", attempt: 1, repos: [], workspace: false as const };
    const out = (await views.call(
      "refresh.run",
      {},
      { timeoutMs: 10_000, ctx: { caller: "refresh", run, facts: { pr: { n: 1 } } } },
    )) as { facts: unknown; every_s: number };
    expect(out).toEqual({
      facts: { pr: { n: 1, live: "refresh", run: "r_1", ws: false } },
      every_s: 45,
    });
    const merged = (await views.call(
      "refresh.run",
      {},
      { timeoutMs: 10_000, ctx: { caller: "refresh", run, facts: { pr: { state: "merged" } } } },
    )) as { facts: unknown };
    expect(merged.facts).toBeNull();
    // In another role `host.refresh` registered nothing.
    const tools = make("tools");
    await tools.start();
    expect(
      (
        (await tools.call(
          "refresh.run",
          {},
          { timeoutMs: 10_000, ctx: { facts: { pr: { n: 1 } } } },
        )) as { facts: unknown }
      ).facts,
    ).toBeNull();
  });
});

describe("rdet codes of the node", () => {
  it("rdet_a_plugin_cannot_claim_a_code_of_the_node_but_passes_on_one_it_was_given", async () => {
    const p = make("tools");
    await p.start();
    const codeOfCall = (tool: string) =>
      p.call("tools.call", { name: tool, args: {} }, { timeoutMs: 10_000 }).then(
        () => "ok",
        (e: { code?: string }) => e.code,
      );
    expect(await codeOfCall("forge")).toBe("PLUGIN_FAILED");
    expect(await codeOfCall("env")).toBe("ENV_AUTH_EXPIRED");
    // The node refused the request of this call: the plugin may pass that code on.
    expect(await codeOfCall("passon")).toBe("PLUGIN_NETWORK_DENIED");
  });
});

describe("rdet process roles", () => {
  it("rdet_a_views_call_cannot_change_the_working_copy", async () => {
    const views = make("views");
    await views.start();
    const out = await probe(views, { run: RUN, facts: { pr: { number: 7 } } });
    expect(out).toMatchObject({
      role: "views",
      caller: "view",
      facts: { pr: { number: 7 } },
      hasWorkspace: true,
      write: "PLUGIN_PERMISSION_DENIED",
      read: "x",
      badKey: "PLUGIN_INVALID",
    });
    const tools = make("tools");
    await tools.start();
    expect(await probe(tools, { run: RUN })).toMatchObject({
      role: "tools",
      caller: "agent",
      write: "ok",
    });
  });

  it("rdet_the_run_without_its_working_copy_keeps_who_it_is", async () => {
    const p = make("tools");
    await p.start();
    const out = await probe(p, { run: { ...RUN, workspace: false }, caller: "engine" });
    expect(out).toMatchObject({
      hasRun: true,
      branch: "kodel/x",
      hasWorkspace: false,
      caller: "engine",
    });
  });
});
