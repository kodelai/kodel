/**
 * Plugin api 2, part 8: dynamic tools. A plugin's `host.tools.dynamic(fn)` list as the node keeps it (asked at the
 * start of a process, after `host.tools.changed()`, again on a new process), as a connector serves it (beside the
 * manifest's tools, through the grant and the entry's masks), and as the gateway tells a server of a change.
 *
 * The process runs on the Node of this machine behind a wrapper that answers `--version` with 25: these tests are of
 * the protocol and the node's side, not of Node 25's permissions (`plugin-runtime.test.ts` has those).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectorGrant, ConnectorScope } from "@kodel-ai/pipeline-core";
import { ConnectorGateway } from "../src/connectors/gateway";
import { LocalConnectorSource } from "../src/connectors/source";
import { ConnectorStore } from "../src/connectors/store";
import { DynamicToolsKeeper } from "../src/plugins/dynamic-tools";
import { PluginProcessPool } from "../src/plugins/pool";
import { PluginProcess, type PluginProcessOptions } from "../src/plugins/process";
import { noneSandbox } from "../src/sandbox";
import { HOST_SCRIPT } from "./helpers/plugins";

let base: string;
let wrapper: string;
const dirs: string[] = [];
const procs: PluginProcess[] = [];

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "kodel-papi8-")));
  dirs.push(base);
  wrapper = join(base, "node25");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo v25.0.0; exit 0; fi\nexec "${process.env.KODEL_TEST_NODE ?? "node"}" "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
});
afterAll(() => {
  for (const p of procs.splice(0)) p.kill("test over");
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A plugin whose list depends on its options and on a counter `bump` raises (then it asks to be listed again). */
const DYNAMIC = `
let extra = 0;
export default {
  setup(host) {
    host.tools.handle("fixed", async () => "fixed answer");
    host.tools.dynamic(async (ctx) => {
      const tools = [
        { name: "getUserById", description: "A user by id.", read_only: true,
          input: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          call: async ({ id }, callCtx) => ({ user: id, project: callCtx.project.id, run: callCtx.run === undefined }) },
        { name: "bump", description: "Add a tool and ask kodel to list again.",
          input: { type: "object", properties: {} },
          call: async () => { extra += 1; host.tools.changed(); return { extra }; } },
        { name: "fixed", description: "Takes a manifest tool's name.", input: { type: "object", properties: {} }, call: () => 1 },
        { name: "twin", description: "One.", input: { type: "object", properties: {} }, call: () => 1 },
        { name: "Twin", description: "Two.", input: { type: "object", properties: {} }, call: () => 2 },
        { name: "nocall", description: "No call.", input: { type: "object", properties: {} } },
      ];
      if (ctx.options.admin === true)
        tools.push({ name: "purge_cache", description: "Purge.", input: { type: "object", properties: {} }, call: () => "purged" });
      for (let i = 0; i < extra; i++)
        tools.push({ name: "extra_" + i, description: "Extra " + i + ".", input: { type: "object", properties: {} }, call: () => "extra " + i });
      return tools;
    });
  },
};
`;

const MANIFEST = {
  id: "acme",
  version: "0.1.0",
  api: 1,
  entry: "plugin.mjs",
  options: {
    type: "object",
    properties: { admin: { type: "boolean", title: "Offer admin operations" } },
  },
  tools: [
    { name: "fixed", description: "A fixed tool.", input: { type: "object", properties: {} } },
  ],
  dynamic_tools: true,
};

function pluginFolder(source = DYNAMIC, manifest: Record<string, unknown> = MANIFEST): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "kodel-papi8-plugin-")));
  dirs.push(d);
  const root = join(d, String(manifest.id));
  mkdirSync(root);
  writeFileSync(join(root, "kodel-plugin.json"), JSON.stringify(manifest));
  writeFileSync(join(root, "plugin.mjs"), source);
  return root;
}

function processOf(root: string, o: Partial<PluginProcessOptions> = {}): PluginProcess {
  const storage = join(root, "..", "storage");
  mkdirSync(storage, { recursive: true });
  const p = new PluginProcess({
    plugin: "acme",
    api: 1,
    hostScript: HOST_SCRIPT,
    root,
    entry: join(root, "plugin.mjs"),
    storageDir: storage,
    env: {},
    options: {},
    project: { id: "app", repos: [] },
    surfaces: ["tools", "dynamic_tools"],
    serve: ["tools", "dynamic_tools"],
    tools: ["fixed"],
    sandbox: noneSandbox,
    node: { path: wrapper, version: "v25.0.0" },
    ...o,
  });
  procs.push(p);
  return p;
}

const textOf = (r: unknown) => (r as { content: { text: string }[] }).content[0]?.text ?? "";

describe("papi8: the plugin process", () => {
  test("papi8_the_process_gives_its_list_and_calls_by_the_served_name", async () => {
    const p = processOf(pluginFolder());
    await p.start();
    const keeper = new DynamicToolsKeeper();
    const list = await keeper.ask({ plugin: "acme", project: "app" }, p, ["fixed"]);
    expect(list.tools.map((t) => [t.name, t.given ?? null])).toEqual([
      ["get_user_by_id", "getUserById"],
      ["bump", null],
    ]);
    expect(Object.fromEntries(list.refused.map((r) => [r.name, r.reason]))).toEqual({
      fixed: "fixed is a tool of the manifest",
      twin: "twin is given twice",
      Twin: "twin is given twice",
      nocall: "has no call",
    });
    const answer = await p.call(
      "tools.dynamic.call",
      { name: "get_user_by_id", args: { id: "u1" } },
      { timeoutMs: 10_000 },
    );
    expect(JSON.parse(textOf(answer))).toEqual({ user: "u1", project: "app", run: true });
    // The manifest's tool still answers by its own name.
    expect(
      textOf(await p.call("tools.call", { name: "fixed", args: {} }, { timeoutMs: 10_000 })),
    ).toBe("fixed answer");
  });

  test("papi8_a_declared_list_that_setup_never_gives_stops_the_plugin", async () => {
    const p = processOf(
      pluginFolder(`export default { setup(host) { host.tools.handle("fixed", () => 1); } };`),
    );
    await expect(p.start()).rejects.toThrow("does not call host.tools.dynamic");
  });

  test("papi8_a_plugin_that_does_not_declare_dynamic_tools_cannot_give_them", async () => {
    const p = processOf(
      pluginFolder(
        `export default { setup(host) { host.tools.handle("fixed", () => 1); host.tools.dynamic(() => []); } };`,
      ),
      { surfaces: ["tools"], serve: ["tools"] },
    );
    await expect(p.start()).rejects.toThrow("does not declare dynamic_tools");
  });

  test("papi8_changed_reaches_the_node_and_the_keeper_asks_again", async () => {
    let now = 0;
    const keeper = new DynamicToolsKeeper(() => now);
    const key = { plugin: "acme", project: "app" };
    const changes: string[] = [];
    keeper.onChange((k) => changes.push(k.project));
    let asked: Promise<unknown> = Promise.resolve();
    const p: PluginProcess = processOf(pluginFolder(), {
      onToolsChanged: () =>
        keeper.changed(key, () => {
          asked = keeper.ask(key, p, ["fixed"]);
          return asked;
        }),
    });
    await p.start();
    now = 1_000_000;
    await keeper.ask(key, p, ["fixed"]);
    expect(changes).toEqual(["app"]);
    now += 10_000;
    await p.call("tools.dynamic.call", { name: "bump", args: {} }, { timeoutMs: 10_000 });
    for (let i = 0; i < 100 && keeper.current(key)?.tools.length !== 3; i++)
      await new Promise((r) => setTimeout(r, 20));
    await asked;
    expect(keeper.current(key)?.tools.map((t) => t.name)).toContain("extra_0");
    expect(changes).toEqual(["app", "app"]);
  });

  test("papi8_changed_is_asked_at_most_once_in_5_seconds_by_the_newest_process", async () => {
    let now = 100_000;
    const keeper = new DynamicToolsKeeper(() => now);
    const key = { plugin: "acme", project: "app" };
    const fake = { call: async () => ({ tools: [] }) } as unknown as PluginProcess;
    await keeper.ask(key, fake, []);
    const asked: string[] = [];
    // 4.95 s after the last ask: the ask waits the last 50 ms.
    now += 4_950;
    keeper.changed(key, async () => {
      asked.push("old process");
    });
    keeper.changed(key, async () => {
      asked.push("new process");
    });
    expect(asked).toEqual([]);
    await new Promise((r) => setTimeout(r, 150));
    // The asks in that time are one, made the way of the process that asked last.
    expect(asked).toEqual(["new process"]);
    keeper.forget("acme");
    expect(keeper.current(key)).toBeUndefined();
  });

  test("papi8_an_ask_of_changed_does_not_join_one_begun_before", async () => {
    const keeper = new DynamicToolsKeeper();
    const key = { plugin: "acme", project: "app" };
    let n = 0;
    let release: () => void = () => undefined;
    const slow = {
      call: async () => {
        n += 1;
        if (n === 1)
          await new Promise<void>((r) => {
            release = r;
          });
        return {
          tools: [
            {
              name: `t${n}`,
              description: "T.",
              input: { type: "object", properties: {} },
              call: true,
            },
          ],
        };
      },
    } as unknown as PluginProcess;
    const first = keeper.ask(key, slow, []);
    const fresh = keeper.ask(key, slow, [], true);
    release();
    await first;
    expect((await fresh).tools.map((t) => t.name)).toEqual(["t2"]);
  });

  test("papi8_a_list_that_cannot_be_read_gives_no_tool", async () => {
    const keeper = new DynamicToolsKeeper();
    const key = { plugin: "acme", project: "app" };
    const good = {
      call: async () => ({
        tools: [
          { name: "a", description: "A.", input: { type: "object", properties: {} }, call: true },
        ],
      }),
    };
    const bad = {
      call: async () => {
        throw new Error("boom");
      },
    };
    const changes: string[] = [];
    keeper.onChange((k) => changes.push(k.plugin));
    await keeper.ask(key, good as unknown as PluginProcess, []);
    expect(keeper.current(key)?.tools.map((t) => t.name)).toEqual(["a"]);
    const failed = await keeper.ask(key, bad as unknown as PluginProcess, []);
    expect(failed.tools).toEqual([]);
    expect(failed.error).toBe("boom");
    expect(changes).toEqual(["acme", "acme"]);
    expect(keeper.listedBy(key, bad as unknown as PluginProcess)).toBe(true);
    expect(keeper.listedBy(key, good as unknown as PluginProcess)).toBe(false);
  });
});

describe("papi8: the pool", () => {
  test("papi8_running_never_starts_a_process_nor_one_of_another_start", async () => {
    const pool = new PluginProcessPool();
    const root = pluginFolder();
    const key = { plugin: "acme", project: "app", fingerprint: "one" };
    expect(pool.running(key)).toBeUndefined();
    expect(pool.size).toBe(0);
    const proc = await pool.use(
      key,
      () => processOf(root),
      async (p) => p,
    );
    expect(pool.running(key)).toBe(proc);
    // A timer of a process of other options finds nothing to ask: it brings no old process back.
    expect(pool.running({ ...key, fingerprint: "two" })).toBeUndefined();
    await pool.close();
    expect(pool.running(key)).toBeUndefined();
  });
});

describe("papi8: served as a connector", () => {
  const scope: ConnectorScope = { kind: "project", project: "app" };
  const o = () => ({ signal: AbortSignal.timeout(60_000) });

  async function setUp(grant: ConnectorGrant, options: Record<string, unknown> = {}) {
    const state = realpathSync(mkdtempSync(join(tmpdir(), "kodel-papi8-state-")));
    dirs.push(state);
    const store = new ConnectorStore(state);
    const folder = pluginFolder();
    await store.put("acme", { transport: { kind: "plugin", from: folder, options } });
    const keeper = new DynamicToolsKeeper();
    let grants: Record<string, ConnectorGrant> = { acme: grant };
    const source = new LocalConnectorSource({
      store,
      grants: async () => grants,
      secrets: () => [],
      sandbox: () => noneSandbox,
      env: { ...process.env, KODEL_NODE: wrapper },
      dynamic: keeper,
    });
    const approve = async () => {
      const entry = (await store.readCatalog()).connectors.acme;
      if (entry === undefined) throw new Error("no entry");
      const tools = await source.probe("acme", scope, o());
      await store.approve(
        "acme",
        { config: await store.configHash("acme", entry), tools },
        { kind: "terminal" },
        new Date(),
      );
      return tools;
    };
    const tools = await approve();
    return {
      store,
      source,
      keeper,
      approve,
      approved: tools.map((t) => t.name),
      setGrants: (g: Record<string, ConnectorGrant>) => {
        grants = g;
      },
    };
  }

  test("papi8_the_approval_names_only_the_manifest_tools_and_the_list_is_served_beside_them", async () => {
    const { source, approved, keeper } = await setUp({});
    expect(approved).toEqual(["fixed"]);
    // The facts read only what is kept: nothing is started for them.
    const [before] = await source.facts(["acme"], scope, o());
    expect(before?.dynamic).toBe(true);
    expect(before?.tools).toEqual(["fixed"]);
    const tools = await source.tools("acme", scope, o());
    expect(tools.map((t) => [t.name, t.dynamic === true])).toEqual([
      ["fixed", false],
      ["get_user_by_id", true],
      ["bump", true],
    ]);
    expect(keeper.current({ plugin: "acme", project: "app" })?.tools).toHaveLength(2);
    const [after] = await source.facts(["acme"], scope, o());
    expect(after?.tools).toEqual(["fixed", "get_user_by_id", "bump"]);
    const channel = await source.open("acme", scope, o());
    try {
      const r = await channel.call("get_user_by_id", { id: "u7" }, o());
      expect(JSON.parse(textOf(r)).user).toBe("u7");
      // The arguments are checked against the tool's input before the plugin gets them.
      const bad = await channel.call("get_user_by_id", { id: 5 }, o());
      expect(bad.isError).toBe(true);
      expect(textOf(bad)).toContain("INVALID_ARGUMENTS");
      // A tool the list does not have is not served.
      await expect(channel.call("purge_cache", {}, o())).rejects.toThrow("is not served");
    } finally {
      await channel.close();
    }
  });

  test("papi8_the_grant_narrows_dynamic_tools_like_the_others", async () => {
    const { source } = await setUp({ tools: ["get_*", "fixed"] });
    const tools = await source.tools("acme", scope, o());
    expect(tools.map((t) => t.name)).toEqual(["fixed", "get_user_by_id"]);
    const channel = await source.open("acme", scope, o());
    try {
      await expect(channel.call("bump", {}, o())).rejects.toThrow("is not served");
    } finally {
      await channel.close();
    }
  });

  test("papi8_options_change_the_list_and_a_new_process_is_listed_first", async () => {
    const { source, keeper, store, approve } = await setUp({}, { admin: false });
    expect((await source.tools("acme", scope, o())).map((t) => t.name)).not.toContain(
      "purge_cache",
    );
    const entry = (await store.readCatalog()).connectors.acme;
    if (entry === undefined || entry.transport.kind !== "plugin") throw new Error("no entry");
    // The person changes the options (and approves the connector as it now stands): a new process starts with them.
    await store.put("acme", {
      ...entry,
      transport: { ...entry.transport, options: { admin: true } },
    });
    await approve();
    const changes: string[] = [];
    keeper.onChange((k) => changes.push(k.plugin));
    const channel = await source.open("acme", scope, o());
    try {
      expect(
        keeper.current({ plugin: "acme", project: "app" })?.tools.map((t) => t.name),
      ).toContain("purge_cache");
      expect(changes).toEqual(["acme"]);
      expect(textOf(await channel.call("purge_cache", {}, o()))).toBe("purged");
    } finally {
      await channel.close();
    }
  });

  test("papi8_the_gateway_serves_the_list_and_is_told_of_a_change", async () => {
    const { source, keeper } = await setUp({});
    const gateway = new ConnectorGateway({ source, scope, dynamic: keeper });
    const told: number[] = [];
    const off = gateway.onToolsChanged(() => told.push(1));
    try {
      const first = await gateway.tools(AbortSignal.timeout(60_000));
      expect(first.map((t) => [t.name, t.dynamic === true])).toEqual([
        ["acme__fixed", false],
        ["acme__get_user_by_id", true],
        ["acme__bump", true],
      ]);
      expect(told).toEqual([1]);
      await gateway.call("acme__bump", {});
      for (let i = 0; i < 400 && told.length < 2; i++) await new Promise((r) => setTimeout(r, 25));
      expect(told.length).toBe(2);
      const next = await gateway.tools(AbortSignal.timeout(60_000));
      expect(next.map((t) => t.name)).toContain("acme__extra_0");
      expect(textOf(await gateway.call("acme__extra_0", {}))).toBe("extra 0");
      // A change of another project is not this server's.
      keeper.onChange(() => undefined);
      const other = new ConnectorGateway({
        source,
        scope: { kind: "project", project: "other" },
        dynamic: keeper,
      });
      const toldOther: number[] = [];
      const offOther = other.onToolsChanged(() => toldOther.push(1));
      await gateway.call("acme__bump", {});
      for (let i = 0; i < 400 && told.length < 3; i++) await new Promise((r) => setTimeout(r, 25));
      expect(told.length).toBe(3);
      expect(toldOther).toEqual([]);
      offOther();
    } finally {
      off();
      await gateway.close();
    }
  }, 30_000);
});
