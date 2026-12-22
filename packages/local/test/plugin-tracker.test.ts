import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KodelError, TaskAdapter } from "@kodel-ai/pipeline-core";
import { taskAdapterContract } from "../../testkit/src/task-adapter-contract";
import { MAX_CRASHES, PluginStore, pluginTracker } from "../src/plugins";
import { noneSandbox } from "../src/sandbox";
import { describe25 } from "./helpers/node25";
import { HOST_SCRIPT, writeMemoryTracker, writePlugin } from "./helpers/plugins";

const PROJECT = "projects/p1";
let base: string;
let store: PluginStore;
let source: string;

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), "kodel-tracker-"));
  store = new PluginStore(base);
  source = await writeMemoryTracker(store.localDir("mem-tracker"), "mem-tracker");
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const entry = (extra: Record<string, unknown> = {}) => ({
  kind: "plugin:mem-tracker",
  from: source,
  prefix: "MEM",
  create: "agent",
  transition: "agent",
  ...extra,
});

async function trusted(
  extra: Record<string, unknown> = {},
): Promise<TaskAdapter & { close?: () => Promise<void> }> {
  const e = entry(extra);
  await store.trust(PROJECT, "mem-tracker", e, { kind: "terminal" }, new Date());
  return (await pluginTracker({
    id: "mem-tracker",
    project: PROJECT,
    entry: e,
    store,
    hostScript: HOST_SCRIPT,
    sandbox: () => noneSandbox,
  })) as TaskAdapter & { close?: () => Promise<void> };
}

const o = () => ({ signal: new AbortController().signal });

describe25("the task contract through a plugin process", () => {
  for (const c of taskAdapterContract(async () => {
    const adapter = await trusted();
    return { adapter, dispose: () => adapter.close?.() };
  })) {
    test(`pc62_contract: ${c.name}`, () => c.run(), 20_000);
  }
});

async function failure(work: Promise<unknown>): Promise<KodelError> {
  try {
    await work;
  } catch (e) {
    return e as KodelError;
  }
  throw new Error("did not fail");
}

describe25("a plugin source", () => {
  test("pc62_untrusted_source_is_a_stand_in", async () => {
    const adapter = await pluginTracker({
      id: "mem-tracker",
      project: "projects/untrusted",
      entry: entry(),
      store,
      hostScript: HOST_SCRIPT,
      sandbox: () => noneSandbox,
    });
    expect(adapter.kind).toBe("plugin:mem-tracker");
    expect(adapter.capabilities.runs).toBe("full");
    expect(await adapter.resolveKey("KDL-1", o())).toBeUndefined();
    expect((await failure(adapter.resolveKey("MEM-1", o()))).code).toBe("PLUGIN_UNTRUSTED");
    expect((await failure(adapter.list({ state: ["todo"], limit: 10 }, o()))).code).toBe(
      "PLUGIN_UNTRUSTED",
    );
    expect((await adapter.verify?.(o()))?.[0]?.message).toContain("not trusted");
  });

  test("pc62_source_policy_checked_before_plugin_call", async () => {
    const adapter = await trusted({ create: "off", transition: "off" });
    const created = await failure(adapter.create({ title: "x" }, o()));
    expect(created.code).toBe("INVALID_TASK");
    expect(created.message).toContain("create: off");
    const moved = await failure(adapter.update("MEM-1", { status: "done" }, o()));
    expect(moved.code).toBe("TASK_TRANSITION_REFUSED");
    // Nothing reached the plugin: no process was started for these calls.
    expect(readLog()).not.toContain("tasks.create");
    await (adapter as { close?: () => Promise<void> }).close?.();
  });

  test("pc62_plugin_that_does_not_start_is_started_a_bounded_number_of_times", async () => {
    const id = "no-start";
    // Each start leaves a line in the plugin's storage, then the plugin refuses to start.
    const dir = writePlugin(
      store.localDir(id),
      id,
      `import { appendFileSync } from "node:fs";
       import { join } from "node:path";
       export default { setup() {
         appendFileSync(join(process.argv[process.argv.length - 1], "starts"), "x\\n");
         throw new Error("no start");
       } };`,
    );
    const e = { kind: `plugin:${id}`, from: dir, prefix: "NS" };
    await store.trust(PROJECT, id, e, { kind: "terminal" }, new Date());
    const adapter = (await pluginTracker({
      id,
      project: PROJECT,
      entry: e,
      store,
      hostScript: HOST_SCRIPT,
      sandbox: () => noneSandbox,
    })) as TaskAdapter & { close(): Promise<void> };
    for (let i = 0; i < 6; i++) {
      expect((await failure(adapter.list({ state: ["todo"], limit: 10 }, o()))).code).toBe(
        "PLUGIN_FAILED",
      );
    }
    const last = await failure(adapter.list({ state: ["todo"], limit: 10 }, o()));
    expect(last.message).toContain("is off until kodel starts again");
    expect(readFileSync(join(store.storageDir(id), "starts"), "utf8").split("\n").length - 1).toBe(
      MAX_CRASHES,
    );
    await adapter.close();
  });
});

function readLog(): string {
  try {
    return readFileSync(join(base, "plugins", "logs", "mem-tracker.log"), "utf8");
  } catch {
    return "";
  }
}
