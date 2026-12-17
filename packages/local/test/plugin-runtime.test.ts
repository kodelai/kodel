/**
 * The runtime of plugin api 2 (part 3) with a real Node 26 LTS under `--permission`: what the process cannot do, what
 * `host` and `ctx` give it, the form of its errors, the call ids the node issues, the limits, and the pool (one
 * process per plugin and project, a restart that loses no call).
 *
 * Node 26 is `KODEL_TEST_NODE26`, else `node` on PATH when it is 26 or later; without one these tests print why and
 * pass without running (`KODEL_REQUIRE_NODE26=1` makes that a failure).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { KodelError } from "@kodel-ai/pipeline-core";
import type { PluginPermissions } from "@kodel-ai/pipeline-core/plugins";
import { PluginProcessPool } from "../src/plugins/pool";
import {
  findNode,
  MIN_NODE_V2,
  type NodeInfo,
  PluginCallError,
  PluginProcess,
  type PluginProcessOptions,
} from "../src/plugins/process";
import { DiskSandbox, detectDiskBackend, noneSandbox } from "../src/sandbox";
import { HOST_SCRIPT } from "./helpers/plugins";

function node26(): NodeInfo | undefined {
  try {
    // Its absolute path, as kodel's own `process.execPath` is: the sandbox test opens the folder it is in.
    const [path = "", version = ""] = execFileSync(
      process.env.KODEL_TEST_NODE26 || "node",
      ["-p", "process.execPath + '\\n' + process.version"],
      { encoding: "utf8" },
    )
      .trim()
      .split("\n");
    return Number(/^v(\d+)/.exec(version)?.[1] ?? 0) >= 26 ? { path, version } : undefined;
  } catch {
    return undefined;
  }
}

const NODE = node26();
if (NODE === undefined) {
  const why = "no Node 26 LTS (set KODEL_TEST_NODE26): the api 2 runtime tests did not run";
  if (process.env.KODEL_REQUIRE_NODE26 === "1") throw new Error(why);
  console.log(`skipped: ${why}`);
}
const it = NODE === undefined ? test.skip : test;

const dirs: string[] = [];
const procs: PluginProcess[] = [];
let server: http.Server;
let port = 0;
afterEach(() => {
  for (const p of procs.splice(0)) p.kill("test over");
});
beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/big") {
      res.end(Buffer.alloc(5 * 1024 * 1024, 97));
      return;
    }
    if (req.url === "/echo") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => res.end(String(Buffer.concat(chunks).length)));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ hello: "from the server", url: req.url }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server?.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PLUGIN = `
import { PluginError, isPluginError } from "@kodel-ai/plugin-api";
let setupFetch = "not tried";
let late = "not yet";
let running = 0;
let most = 0;
let sawAbort = false;
const codeOf = (e) => (e && typeof e === "object" && "code" in e ? e.code : String(e));
export default {
  async setup(host) {
    try { await fetch("http://127.0.0.1:1/"); setupFetch = "reached"; } catch (e) { setupFetch = codeOf(e); }
    host.tools.handle("probe", async (_input, ctx) => {
      const out = {};
      const net = await import("node:net");
      out.net = await new Promise((r) => {
        try { const s = net.connect(443, "1.1.1.1"); s.on("error", (e) => r(e.code)); s.on("connect", () => r("open")); }
        catch (e) { r(e.code); }
      });
      const http = await import("node:http");
      out.http = await new Promise((r) => {
        try { http.get("http://1.1.1.1/", () => r("open")).on("error", (e) => r(e.code)); } catch (e) { r(e.code); }
      });
      const dns = await import("node:dns/promises");
      try { await dns.lookup("example.com"); out.dns = "open"; } catch (e) { out.dns = e.code; }
      const dgram = await import("node:dgram");
      out.dgram = await new Promise((r) => { try { const s = dgram.createSocket("udp4"); s.on("error", (e) => r(e.code)); s.send("x", 53, "1.1.1.1", (e) => { r(e ? e.code : "open"); s.close(); }); } catch (e) { r(e.code); } });
      const cp = await import("node:child_process");
      try { cp.spawnSync("/bin/echo", ["x"]); out.child = cp.spawnSync("/bin/echo").error?.code ?? "open"; } catch (e) { out.child = e.code; }
      const wt = await import("node:worker_threads");
      try { new wt.Worker("1", { eval: true }); out.worker = "open"; } catch (e) { out.worker = e.code; }
      const fs = await import("node:fs");
      try { fs.readFileSync("/etc/hosts"); out.read = "open"; } catch (e) { out.read = e.code; }
      try { fs.writeFileSync(host.storageDir + "/x.txt", "kept"); out.storage = "written"; } catch (e) { out.storage = e.code; }
      out.env = Object.keys(process.env).filter((k) => k.startsWith("KODEL_SECRET"));
      out.setupFetch = setupFetch;
      return out;
    });
    host.tools.handle("context", async (input, ctx) => ({
      options: ctx.options,
      project: ctx.project,
      signal: ctx.signal instanceof AbortSignal,
      run: ctx.run === undefined ? null : { id: ctx.run.id, attempt: ctx.run.attempt },
      frozen: Object.isFrozen(ctx.options),
      fetch: host.supports("fetch"),
      runExec: host.supports("run.exec"),
      calls: host.limits.concurrentCalls,
      pid: process.pid,
      input,
    }));
    host.tools.handle("stubs", async (_input, ctx) => {
      const out = {};
      try { await ctx.auth.status("account"); out.auth = "answered"; } catch (e) { out.auth = codeOf(e); out.authIs = isPluginError(e, "PLUGIN_UNSUPPORTED"); }
      if (ctx.run) { try { await ctx.run.read("README.md"); out.run = "answered"; } catch (e) { out.run = codeOf(e); } }
      out.check = await host.permissions.check({ network: "http://127.0.0.1:__PORT__/x" });
      return out;
    });
    host.tools.handle("fetch", async ({ url, body, init }, ctx) => {
      try {
        const res = await fetch(url, { ...(init ?? {}), ...(body === undefined ? {} : { method: "POST", body: "a".repeat(body) }), signal: ctx.signal });
        const text = await res.text();
        return { status: res.status, length: text.length, head: text.slice(0, 60), url: res.url, ct: res.headers.get("content-type") };
      } catch (e) {
        return { error: codeOf(e), type: e?.constructor?.name, message: String(e?.message ?? e).slice(0, 200) };
      }
    });
    host.tools.handle("fail", async ({ how }) => {
      if (how === "own") throw new PluginError("SPACE_NOT_FOUND", "Space ENG not found", { details: { space: "ENG" }, retryable: false });
      if (how === "claim") throw new PluginError("PLUGIN_MADE_UP", "not mine to claim");
      throw new Error("plain failure");
    });
    host.tools.handle("later", async () => {
      // A timer made in a call keeps the call's id; it fires after the call ended.
      setTimeout(() => { fetch("http://127.0.0.1:__PORT__/").then(() => { late = "reached"; }, (e) => { late = codeOf(e); }); }, 150);
      return "scheduled";
    });
    host.tools.handle("late", async () => late);
    host.tools.handle("wait", async ({ ms }, ctx) => {
      running += 1; most = Math.max(most, running);
      await new Promise((r) => { const t = setTimeout(r, ms); ctx.signal.addEventListener("abort", () => { sawAbort = true; clearTimeout(t); r(); }); });
      running -= 1;
      return { most, sawAbort, pid: process.pid };
    });
    host.tools.handle("result", async () => host.tools.result({ content: [{ type: "text", text: "raw mcp" }], isError: true }));
  },
};
`;

const TOOLS = ["probe", "context", "stubs", "fetch", "fail", "later", "late", "wait", "result"];

function pluginDir(source = PLUGIN): string {
  const d = mkdtempSync(join(tmpdir(), "kodel-papi3-"));
  dirs.push(d);
  const root = join(d, "plugin");
  mkdirSync(root);
  mkdirSync(join(d, "storage"));
  writeFileSync(join(root, "plugin.mjs"), source.replaceAll("__PORT__", String(port)));
  return d;
}

function make(o: Partial<PluginProcessOptions> & { dir?: string } = {}): PluginProcess {
  const dir = o.dir ?? pluginDir();
  const p = new PluginProcess({
    plugin: "weather",
    api: 2,
    hostScript: HOST_SCRIPT,
    root: join(dir, "plugin"),
    entry: join(dir, "plugin", "plugin.mjs"),
    storageDir: join(dir, "storage"),
    env: { KODEL_SECRET_X: "never" },
    options: { token: "t-123", nested: { a: 1 } },
    permissions: { network: [{ host: `http://127.0.0.1:${port}` }] },
    project: { id: "my-app", repos: [{ name: "main", remotes: ["git@github.com:o/r.git"] }] },
    surfaces: ["tools"],
    serve: ["tools"],
    tools: TOOLS,
    sandbox: noneSandbox,
    node: NODE as NodeInfo,
    ...o,
  });
  procs.push(p);
  return p;
}

const tool = async (
  p: PluginProcess,
  name: string,
  args: Record<string, unknown> = {},
  extra = {},
) => {
  const r = (await p.call("tools.call", { name, args }, { timeoutMs: 10_000, ...extra })) as {
    content: { text: string }[];
    isError?: boolean;
  };
  const text = r.content[0]?.text ?? "";
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

describe("plugin api 2: the runtime", () => {
  test("papi3_old_node_is_refused_with_what_to_install", () => {
    // the node on PATH: refused for api 2 with what to install when it is older than 26, taken when it is not
    let found: NodeInfo | undefined;
    let error: KodelError | undefined;
    try {
      found = findNode({ PATH: process.env.PATH ?? "" }, MIN_NODE_V2);
    } catch (e) {
      error = e as KodelError;
    }
    if (found !== undefined)
      expect(Number(/^v(\d+)/.exec(found.version)?.[1])).toBeGreaterThanOrEqual(26);
    else {
      expect(error?.code).toBe("PLUGIN_FAILED");
      expect(error?.message).toMatch(/install Node 26 LTS/);
    }
  });

  test("papi3_api_2_starts_only_on_node_26_and_in_a_sandbox", async () => {
    const dir = pluginDir();
    const p = new PluginProcess({
      plugin: "w",
      api: 2,
      hostScript: HOST_SCRIPT,
      root: join(dir, "plugin"),
      entry: join(dir, "plugin", "plugin.mjs"),
      storageDir: join(dir, "storage"),
      env: {},
      options: {},
      surfaces: ["tools"],
      node: { path: "node", version: "v22.22.3" },
      sandbox: noneSandbox,
    });
    const old = await p.start().catch((e: KodelError) => e);
    expect((old as KodelError).message).toContain("need Node 26 LTS or later");
    expect((old as KodelError).message).toContain("install Node 26 LTS");
    const bare = new PluginProcess({
      plugin: "w",
      api: 2,
      hostScript: HOST_SCRIPT,
      root: join(dir, "plugin"),
      entry: join(dir, "plugin", "plugin.mjs"),
      storageDir: join(dir, "storage"),
      env: {},
      options: {},
      surfaces: ["tools"],
      node: { path: "node", version: "v26.15.0" },
    });
    const unboxed = await bare.start().catch((e: KodelError) => e);
    expect((unboxed as KodelError).message).toContain("runs only in the node's sandbox");
  });

  it("papi3_node_26_closes_every_way_out_but_the_node", async () => {
    const p = make();
    await p.start();
    const out = await tool(p, "probe");
    expect(out.net).toBe("ERR_ACCESS_DENIED");
    expect(out.http).toBe("ERR_ACCESS_DENIED");
    expect(out.dns).toBe("ERR_ACCESS_DENIED");
    expect(out.dgram).toBe("ERR_ACCESS_DENIED");
    expect(out.child).toBe("ERR_ACCESS_DENIED");
    expect(out.worker).toBe("ERR_ACCESS_DENIED");
    expect(out.read).toBe("ERR_ACCESS_DENIED");
    expect(out.storage).toBe("written");
    // no variable of the node reaches the plugin; its secrets are options
    expect(out.env).toEqual([]);
    // fetch outside a call (in setup) has no call to act for
    expect(out.setupFetch).toBe("PLUGIN_NETWORK_DENIED");
  });

  it("papi3_fetch_goes_through_the_node_by_permissions_network", async () => {
    const p = make();
    await p.start();
    const ok = await tool(p, "fetch", { url: `http://127.0.0.1:${port}/v1/forecast` });
    expect(ok).toMatchObject({ status: 200, ct: "application/json" });
    expect(ok.head).toContain("from the server");
    const denied = await tool(p, "fetch", { url: "https://evil.example.com/" });
    expect(denied.error).toBe("PLUGIN_NETWORK_DENIED");
    expect(denied.type).toBe("PluginError");
    expect(denied.message).toContain("weather may not reach evil.example.com");
    const internal = await tool(p, "fetch", { url: "http://127.0.0.1:1/" });
    expect(internal.error).toBe("PLUGIN_NETWORK_DENIED");
    const refusedConn = await tool(p, "fetch", {
      url: `http://127.0.0.1:${port}/`,
    });
    expect(refusedConn.status).toBe(200);
  });

  it("papi3_bodies_over_one_line_go_in_parts", async () => {
    const p = make();
    await p.start();
    const big = await tool(p, "fetch", { url: `http://127.0.0.1:${port}/big` });
    expect(big.length).toBe(5 * 1024 * 1024);
    const up = await tool(p, "fetch", {
      url: `http://127.0.0.1:${port}/echo`,
      body: 3 * 1024 * 1024,
    });
    expect(up.head).toBe(String(3 * 1024 * 1024));
  });

  it("papi3_ctx_carries_options_project_signal_and_host_the_process", async () => {
    const p = make();
    await p.start();
    const ctx = await tool(p, "context", { city: "Berlin" });
    expect(ctx.options).toEqual({ token: "t-123", nested: { a: 1 } });
    expect(ctx.project).toEqual({
      id: "my-app",
      repos: [{ name: "main", remotes: ["git@github.com:o/r.git"] }],
    });
    expect(ctx.signal).toBe(true);
    expect(ctx.run).toBe(null);
    expect(ctx.frozen).toBe(true);
    expect(ctx.fetch).toBe(true);
    expect(ctx.runExec).toBe(false);
    expect(ctx.calls).toBe(8);
    expect(ctx.input).toEqual({ city: "Berlin" });
    const raw = (await p.call(
      "tools.call",
      { name: "result", args: {} },
      { timeoutMs: 5_000 },
    )) as {
      content: unknown[];
      isError?: boolean;
    };
    expect(raw).toEqual({ content: [{ type: "text", text: "raw mcp" }], isError: true });
  });

  it("papi3_ctx_auth_and_ctx_run_ask_the_node_which_does_not_offer_them_yet", async () => {
    const p = make();
    await p.start();
    const out = await tool(p, "stubs", {}, { ctx: { run: { id: "r1", attempt: 1, repos: [] } } });
    expect(out.auth).toBe("PLUGIN_UNSUPPORTED");
    expect(out.authIs).toBe(true);
    expect(out.run).toBe("PLUGIN_UNSUPPORTED");
    expect(out.check).toMatchObject({ allowed: true, rule: `http://127.0.0.1:${port}` });
    // a later part plugs a host method in, and the plugin's call reaches it with its binding
    const seen: string[] = [];
    const q = make({
      hostMethods: {
        "host.run.read": async (params, call) => {
          seen.push(`${call.project} ${call.run?.id} ${JSON.stringify(params.args)}`);
          return "file text";
        },
      },
    });
    await q.start();
    const served = await tool(
      q,
      "stubs",
      {},
      { ctx: { run: { id: "r9", attempt: 2, repos: [] } }, run: { id: "r9", attempt: 2 } },
    );
    expect(served.run).toBe("answered");
    expect(seen).toEqual(['my-app r9 ["README.md"]']);
  });

  it("papi3_errors_keep_one_form", async () => {
    const p = make();
    await p.start();
    const fail = (how: string) =>
      p.call("tools.call", { name: "fail", args: { how } }, { timeoutMs: 5_000 }).catch((e) => e);
    const own = (await fail("own")) as PluginCallError;
    expect(own).toBeInstanceOf(PluginCallError);
    expect([own.code, own.message, own.details, own.retryable]).toEqual([
      "SPACE_NOT_FOUND",
      "Space ENG not found",
      { space: "ENG" },
      false,
    ]);
    expect(((await fail("claim")) as PluginCallError).code).toBe("PLUGIN_FAILED");
    const plain = (await fail("plain")) as PluginCallError;
    expect([plain.code, plain.message]).toEqual(["PLUGIN_FAILED", "plain failure"]);
  });

  it("papi3_a_plugin_imports_only_its_files_and_the_plugin_api", async () => {
    const p = make({
      dir: pluginDir(`import _ from "lodash"; export default { setup() {} };`),
      tools: [],
    });
    const e = (await p.start().catch((x) => x)) as KodelError;
    expect(e.code).toBe("PLUGIN_INVALID");
    expect(e.message).toContain('imports the package "lodash"');
  });

  it("papi3_a_host_method_acts_only_for_a_call_that_is_going", async () => {
    const p = make();
    await p.start();
    expect(await tool(p, "later")).toBe("scheduled");
    await new Promise((r) => setTimeout(r, 600));
    expect(await tool(p, "late")).toBe("PLUGIN_CANCELLED");
  });

  it("papi3_at_most_eight_calls_at_once_and_a_late_call_is_cancelled", async () => {
    const p = make();
    await p.start();
    const all = await Promise.all(Array.from({ length: 12 }, () => tool(p, "wait", { ms: 200 })));
    expect(Math.max(...all.map((r) => r.most))).toBe(8);
    const late = (await p
      .call("tools.call", { name: "wait", args: { ms: 5_000 } }, { timeoutMs: 200 })
      .catch((e) => e)) as KodelError;
    expect(late.code).toBe("PLUGIN_TIMEOUT");
    // its signal fired, and the process lives on
    expect((await tool(p, "wait", { ms: 1 })).sawAbort).toBe(true);
    expect(p.alive).toBe(true);
  });

  it("papi3_one_process_per_plugin_and_project_restarted_without_losing_calls", async () => {
    const dir = pluginDir();
    const pool = new PluginProcessPool({ idleMs: 300 });
    const run = (
      project: string,
      fingerprint: string,
      args: Record<string, unknown>,
      name = "wait",
    ) =>
      pool.use(
        { plugin: "weather", project, fingerprint },
        () => make({ dir, project: { id: project, repos: [] } }),
        (p) => tool(p, name, args),
      );
    const a = await run("p1", "v1", { ms: 1 });
    const b = await run("p2", "v1", { ms: 1 });
    expect(a.pid).not.toBe(b.pid);
    expect((await run("p1", "v1", { ms: 1 })).pid).toBe(a.pid);
    // a slow call on the old options; the options change; both answer
    const slow = run("p1", "v1", { ms: 800 });
    await new Promise((r) => setTimeout(r, 100));
    const fresh = await run("p1", "v2", { ms: 1 });
    const old = await slow;
    expect(old.pid).toBe(a.pid);
    expect(fresh.pid).not.toBe(a.pid);
    // idle: stopped, started again at the next call
    await new Promise((r) => setTimeout(r, 700));
    expect(pool.size).toBe(0);
    const again = await run("p1", "v2", { ms: 1 });
    expect(again.pid).not.toBe(fresh.pid);
    await pool.close();
  });
});

const disk = detectDiskBackend();

describe("plugin api 2: in the node's sandbox", () => {
  const boxed = NODE !== undefined && disk.ok ? test : test.skip;
  if (!disk.ok) {
    const why = `the disk sandbox does not work here: ${disk.reason}`;
    // The `sandbox` job of CI runs these on the real backends: there a skip is a failure.
    if (process.env.KODEL_REQUIRE_SANDBOX === "1") throw new Error(why);
    console.log(`skipped: ${why}`);
  }
  boxed("papi3_the_process_runs_in_the_node_sandbox_in_an_area_of_its_own", async () => {
    const top = mkdtempSync(join(tmpdir(), "kodel-papi3-box-"));
    dirs.push(top);
    const state = join(top, "state");
    const home = join(top, "home");
    mkdirSync(state);
    mkdirSync(home);
    // the plugin's code lives in the state base (its verified copy), which the sandbox closes: the area gets a copy
    const dir = join(state, "verified");
    mkdirSync(join(dir, "plugin"), { recursive: true });
    mkdirSync(join(dir, "storage"));
    writeFileSync(join(state, "secret.txt"), "the node's");
    writeFileSync(
      join(dir, "plugin", "plugin.mjs"),
      `import fs from "node:fs";
       export default { setup(host) {
         host.tools.handle("look", async () => {
           const out = { storage: host.storageDir };
           try { fs.readFileSync(${JSON.stringify(join(state, "secret.txt"))}); out.state = "read"; } catch (e) { out.state = e.code; }
           try { const r = await fetch("http://127.0.0.1:${port}/"); out.fetch = r.status; } catch (e) { out.fetch = e.code; }
           return out;
         });
       } };`,
    );
    const sandbox = new DiskSandbox({
      stateBase: state,
      homeDir: home,
      backend: disk.ok ? disk : (undefined as never),
      readPaths: [dirname(dirname((NODE as NodeInfo).path))],
    });
    const p = make({ dir, sandbox, tools: ["look"] });
    await p.start();
    const out = await tool(p, "look");
    expect(out.state).toMatch(/EPERM|EACCES|ERR_ACCESS_DENIED/);
    expect(out.fetch).toBe(200);
    expect(out.storage).toContain("kodel-plugins");
    p.kill("test over");
  });
});

describe("plugin api 1 on Node 26: the fix of its network", () => {
  it("papi3_api_1_fetch_goes_through_the_node_on_node_26", async () => {
    const dir = pluginDir(`
      export default { setup(host) {
        host.tools.handle("get", async ({ url }) => {
          try { const r = await host.fetch(url); return { status: r.status, same: host.fetch === globalThis.fetch }; }
          catch (e) { return { error: e.code ?? String(e) }; }
        });
      } };`);
    const p = new PluginProcess({
      plugin: "github",
      hostScript: HOST_SCRIPT,
      root: join(dir, "plugin"),
      entry: join(dir, "plugin", "plugin.mjs"),
      storageDir: join(dir, "storage"),
      env: {},
      options: {},
      permissions: { network: [{ host: `http://127.0.0.1:${port}` }] } satisfies PluginPermissions,
      surfaces: ["tools"],
      tools: ["get"],
      node: NODE as NodeInfo,
    });
    procs.push(p);
    await p.start();
    const ask = async (url: string) => {
      const r = (await p.request("tools.call", { name: "get", args: { url } }, 10_000)) as {
        content: { text: string }[];
      };
      return JSON.parse(r.content[0]?.text ?? "null");
    };
    expect(await ask(`http://127.0.0.1:${port}/repos/o/r`)).toEqual({ status: 200, same: true });
    expect(await ask("https://evil.example.com/")).toEqual({ error: "PLUGIN_NETWORK_DENIED" });
  });
});
