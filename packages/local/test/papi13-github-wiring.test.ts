/**
 * The bundled GitHub plugin's tools and step as the node serves them (plugin api 2, part 13): a connector of the
 * node's catalog from `builtin:github`, served only while the person's approval of it holds and the project is granted
 * it (part 4); its id, which kodel keeps for itself, is taken only by the folder kodel ships. The processes run on Node
 * 25 in the node's sandbox, as on a node.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bundledPluginsDir,
  type ConnectorPlace,
  connectorPlace,
  grantConnector,
  inspectToolsPlugin,
  pluginFolderOf,
  revokeConnector,
} from "../src";
import { loadPluginSteps } from "../src/plugins/steps";
import { describe25 } from "./helpers/node25";

let state: string;
let root: string;
let place: ConnectorPlace;
const env = () => ({ ...process.env, KODEL_STATE_DIR: state });
const o = () => ({ signal: AbortSignal.timeout(60_000) });

beforeAll(async () => {
  state = realpathSync(mkdtempSync(join(tmpdir(), "kodel-papi13-state-")));
  root = realpathSync(mkdtempSync(join(tmpdir(), "kodel-papi13-root-")));
  mkdirSync(join(root, ".kodel"), { recursive: true });
  place = await connectorPlace(root, env());
});
afterAll(() => {
  for (const d of [state, root]) rmSync(d, { recursive: true, force: true });
});

const approve = async (id: string) => {
  const entry = (await place.store.readCatalog()).connectors[id];
  if (entry === undefined) throw new Error("no entry");
  const tools = await place.source.probe(id, place.scope, o());
  await place.store.approve(
    id,
    { config: await place.store.configHash(id, entry), tools },
    { kind: "terminal" },
    new Date(),
  );
  return tools;
};

describe("papi13 the bundled GitHub plugin as a connector", () => {
  test("papi13_builtin_github_names_the_folder_kodel_ships", async () => {
    const t = { kind: "plugin" as const, from: "builtin:github" };
    expect(pluginFolderOf(t)).toBe(join(bundledPluginsDir(), "github"));
    const inspected = await inspectToolsPlugin("github", t, state);
    expect(inspected.manifest.id).toBe("github");
    expect(inspected.manifest.steps?.[0]?.name).toBe("pr");
    // A name that would leave the folder of the bundled plugins names nothing there.
    expect(pluginFolderOf({ kind: "plugin", from: "builtin:../../etc" })).toBe(
      join(bundledPluginsDir(), "etc"),
    );
  });

  test("papi13_a_copy_of_it_elsewhere_cannot_take_the_id", async () => {
    const copy = join(realpathSync(mkdtempSync(join(tmpdir(), "kodel-papi13-copy-"))), "github");
    try {
      cpSync(join(bundledPluginsDir(), "github"), copy, { recursive: true });
      await expect(
        inspectToolsPlugin("github", { kind: "plugin", from: copy }, state),
      ).rejects.toThrow(/taken by kodel/);
    } finally {
      rmSync(join(copy, ".."), { recursive: true, force: true });
    }
  });

  test("papi13_its_step_is_given_only_while_approved_and_granted", async () => {
    await place.store.put("github", { transport: { kind: "plugin", from: "builtin:github" } });
    // Known to the node, not given: its kinds are read (a run kept with them stays readable), its calls refuse.
    const added = await loadPluginSteps({ root, env: env() });
    expect(added?.manifest("github")).toBeUndefined();
    expect(added?.kinds?.map((m) => m.id)).toEqual(["github"]);
    expect(added?.withheld?.("github")).toContain("is not granted to this project");
    const tools = await approve("github");
    expect(tools.map((t) => t.name)).toEqual([
      "pr_get",
      "pr_open",
      "pr_update",
      "pr_push",
      "pr_sync_base",
      "ci_status",
      "ci_logs",
      "ci_rerun",
    ]);
    // Approved but not granted to the project: still not given.
    expect((await loadPluginSteps({ root, env: env() }))?.manifest("github")).toBeUndefined();
    await grantConnector(place, "github", {});
    const steps = await loadPluginSteps({ root, env: env() });
    expect(steps?.manifest("github")?.steps?.map((s) => s.name)).toEqual(["pr"]);
    expect(steps?.withheld?.("github")).toBeUndefined();
    await revokeConnector(place, "github");
    // F16: taken away, the step's kind is still known; a call says why it refuses, never "a newer kodel".
    const revoked = await loadPluginSteps({ root, env: env() });
    expect(revoked?.manifest("github")).toBeUndefined();
    expect(revoked?.kinds?.map((m) => m.id)).toEqual(["github"]);
    const refused = await revoked
      ?.call(
        "github",
        "steps.prompt",
        { name: "pr" },
        { timeoutMs: 1_000, signal: AbortSignal.timeout(5_000) },
      )
      .then(
        () => undefined,
        (e: unknown) => e as { code?: string; message?: string },
      );
    expect(refused?.code).toBe("PLUGIN_UNTRUSTED");
    expect(refused?.message).toContain("kodel connector grant github");
    // Granted again: the same host gives it from then on.
    await grantConnector(place, "github", {});
    await revoked?.refresh?.();
    expect(revoked?.manifest("github")?.steps?.map((s) => s.name)).toEqual(["pr"]);
    expect(revoked?.withheld?.("github")).toBeUndefined();
    // Changed in the catalog since the person approved it: withheld again, by the same host, until approved again.
    await place.store.put("github", {
      transport: {
        kind: "plugin",
        from: "builtin:github",
        options: { web_host: "github.example.com" },
      },
    });
    const changed = await revoked
      ?.call(
        "github",
        "steps.prompt",
        { name: "pr" },
        { timeoutMs: 1_000, signal: AbortSignal.timeout(5_000) },
      )
      .then(
        () => undefined,
        (e: unknown) => e as { code?: string; message?: string },
      );
    expect(changed?.code).toBe("PLUGIN_UNTRUSTED");
    expect(changed?.message).toContain("changed since the person approved it");
    expect(revoked?.manifest("github")).toBeUndefined();
    expect(revoked?.kinds?.map((m) => m.id)).toEqual(["github"]);
    const fresh = await loadPluginSteps({ root, env: env() });
    expect(fresh?.withheld?.("github")).toContain("changed since the person approved it");
    await approve("github");
    await revoked?.refresh?.();
    expect(revoked?.manifest("github")?.steps?.map((s) => s.name)).toEqual(["pr"]);
  }, 60_000);
});

/** The connector added, approved and granted, whatever ran before: each test of the processes stands alone. */
async function given(): Promise<void> {
  if ((await place.store.readCatalog()).connectors.github === undefined) {
    await place.store.put("github", { transport: { kind: "plugin", from: "builtin:github" } });
  }
  if ((await place.store.readApproval("github")) === undefined) await approve("github");
  await grantConnector(place, "github", {});
}

describe25("papi13 its processes on Node 25", () => {
  test("papi13_the_steps_process_answers_the_hooks_of_github_pr", async () => {
    await given();
    const steps = await loadPluginSteps({ root, env: env() });
    if (steps === undefined) throw new Error("the plugin is not given to the project");
    const call = { timeoutMs: 60_000, signal: AbortSignal.timeout(60_000) };
    const tools = { pr_get: "github__pr_get", pr_open: "github__pr_open" };
    const prompt = (await steps.call(
      "github",
      "steps.prompt",
      { name: "pr", settings: { base: "alpha", wait_ci: true } },
      {
        ...call,
        tools: {
          ...tools,
          pr_push: "github__pr_push",
          pr_update: "github__pr_update",
          ci_logs: "github__ci_logs",
          ci_rerun: "github__ci_rerun",
          ci_status: "github__ci_status",
          pr_sync_base: "github__pr_sync_base",
        },
      },
    )) as { value: string };
    expect(prompt.value).toContain("github__pr_open");
    const checks = (await steps.call(
      "github",
      "steps.checks",
      { name: "pr", settings: { base: "alpha" } },
      call,
    )) as { value: unknown };
    expect(checks.value).toEqual([
      { kind: "pr_current", params: { base: "alpha" } },
      { kind: "github.ci", params: { require: "required", no_ci: "fail" }, max_rounds: 4 },
    ]);
  }, 60_000);

  test("papi13_a_tool_called_outside_a_run_says_so", async () => {
    await given();
    const channel = await place.source.open("github", place.scope, o());
    try {
      const r = await channel.call("pr_get", {}, o());
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toContain("call it from a run");
    } finally {
      await channel.close();
    }
  }, 60_000);
});
