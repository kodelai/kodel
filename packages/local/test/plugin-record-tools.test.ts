/**
 * The tools and the steps of a plugin served from its one record (TASK-Y5R7, task 6, part 2), and what the node's
 * files say of its connectors for the migration. Records here are written by the tests: no reader writes one.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectorGrant, ConnectorScope } from "@kodel-ai/pipeline-core";
import { type PluginRecord, parseFrom } from "@kodel-ai/pipeline-core/plugins";
import {
  addPluginSource,
  type ConnectorPlace,
  connectorPlace,
  grantConnector,
  InstalledPlugins,
  inspectPlugin,
  LocalConnectorSource,
  migrateNodeInMemory,
  NodeSecrets,
  PluginStore,
  pluginPlace,
  recordConfigHash,
  seeNode,
  trustPluginSource,
} from "../src";
import { loadPluginSteps } from "../src/plugins/steps";
import { writePlugin } from "./helpers/plugins";

const FIXTURE = join(import.meta.dir, "fixtures", "connector", "tools-plugin");
const sha256 = (t: string) => createHash("sha256").update(t).digest("hex");
const o = () => ({ signal: AbortSignal.timeout(60_000) });

let dir: string;
let state: string;
let root: string;
let folder: string;
let place: ConnectorPlace;
const env = () => ({ ...process.env, KODEL_STATE_DIR: state });

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-y5r7t-")));
  state = join(dir, "state");
  root = join(dir, "root");
  folder = join(dir, "src", "mytools");
  mkdirSync(join(root, ".kodel"), { recursive: true });
  mkdirSync(state);
  cpSync(FIXTURE, folder, { recursive: true });
  place = await connectorPlace(root, env());
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The record of the fixture's plugin as the person trusts it now, its tools on in the project with `parts`. */
async function trustedRecord(
  parts: PluginRecord["projects"][string]["parts"] | undefined,
  options: Record<string, unknown> = { greeting: "Hi" },
): Promise<PluginRecord> {
  const inspected = await inspectPlugin(folder, "mytools");
  return {
    v: 1,
    plugin: "mytools",
    source: { from: folder },
    trust: {
      trusted_at: "2026-12-18T10:00:00.000Z",
      via: { kind: "terminal" },
      version: inspected.manifest.version,
      hashes: {
        tree: inspected.tree.hash,
        manifest: sha256(inspected.manifestText),
        config: recordConfigHash(parseFrom(folder), options, inspected.manifest),
      },
    },
    options,
    connector: { name: "mytools", title: "My tools" },
    projects:
      parts === undefined
        ? {}
        : {
            [place.project]: {
              parts,
              config: recordConfigHash(parseFrom(folder), options, inspected.manifest),
            },
          },
    migrated: { at: "2026-12-18T10:00:00.000Z", from: ["connector:mytools"] },
  };
}

const write = (record: PluginRecord) =>
  new InstalledPlugins(state).change(record.plugin, () => record);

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
};

describe("y5r7 tools from the record", () => {
  test("y5r7_record_tools_served_by_its_tools_part", async () => {
    await write(await trustedRecord({ tools: { on: true, allow: ["add", "greet"] } }));
    await place.projectSecrets.set("MYTOOLS_TOKEN", { value: "abcdefghij", by: "local", at: 1 });
    const [facts] = await place.source.facts(["mytools"], place.scope, o());
    // trusted with the plugin, no approval of its own; the part's masks are the grant
    expect(facts?.state).toBe("ready");
    expect(facts?.grant).toEqual(["add", "greet"]);
    expect(facts?.tools).toEqual(["add", "greet", "fail"]);
    expect((await place.source.tools("mytools", place.scope, o())).map((t) => t.name)).toEqual([
      "add",
      "greet",
    ]);
    const channel = await place.source.open("mytools", place.scope, o());
    try {
      expect((await channel.call("greet", { name: "Ann" }, o())).content).toEqual([
        { type: "text", text: "Hi, Ann (10)" },
      ]);
      await expect(channel.call("fail", {}, o())).rejects.toThrow("not served");
    } finally {
      await channel.close();
    }
  });

  test("y5r7_record_tools_off_or_changed_say_why", async () => {
    await write(
      await trustedRecord({ tools: { on: false, reason: "the plugin came from /old here" } }),
    );
    const [off] = await place.source.facts(["mytools"], place.scope, o());
    expect(off?.state).toBe("untrusted");
    expect(off?.grant).toBeUndefined();
    expect(off?.detail).toBe("the plugin came from /old here");
    await expect(place.source.open("mytools", place.scope, o())).rejects.toThrow(
      "not granted here",
    );
    // a project where the plugin is not turned on
    await write(await trustedRecord(undefined));
    const [absent] = await place.source.facts(["mytools"], place.scope, o());
    expect(absent?.detail).toBe("not turned on in this project (Plugins)");
    // code changed since the trust: not served until the person trusts it again
    await write(await trustedRecord({ tools: { on: true } }));
    writeFileSync(join(folder, "plugin.mjs"), "export default { setup() {} };\n");
    const [changed] = await place.source.facts(["mytools"], place.scope, o());
    expect(changed?.state).toBe("untrusted");
    expect(changed?.detail).toContain("changed since it was trusted (code)");
  });

  test("y5r7_record_hides_the_catalog_entry_of_its_name", async () => {
    // a catalog entry of the record's name (an old build wrote it back) is not what serves the name
    mkdirSync(join(state, "connectors"), { recursive: true });
    writeFileSync(
      join(state, "connectors", "catalog.yaml"),
      `version: 1\nconnectors:\n  mytools:\n    transport: { kind: plugin, from: ${JSON.stringify(folder)}, options: { greeting: "Old" } }\n`,
    );
    await write(await trustedRecord({ tools: { on: true } }));
    const listed = await place.source.list(place.scope, o());
    expect(listed.map((c) => [c.id, c.title])).toEqual([["mytools", "My tools"]]);
  });

  test("y5r7_manager_reads_record_by_connector_name_with_node_options", async () => {
    // the manager is granted the name; its process runs with the record's node options (the connector's before)
    await write(await trustedRecord(undefined, { greeting: "Hello from GHE" }));
    const nodeSecrets = new NodeSecrets(state);
    await nodeSecrets.set("MYTOOLS_TOKEN", { value: "abc", by: "local", at: 1 });
    const manager: ConnectorScope = { kind: "manager" };
    const source = new LocalConnectorSource({
      store: place.store,
      grants: async (scope): Promise<Record<string, ConnectorGrant>> =>
        scope.kind === "manager" ? { mytools: {} } : {},
      secrets: () => [nodeSecrets],
      env: env(),
    });
    const [facts] = await source.facts(["mytools"], manager, o());
    expect(facts?.state).toBe("ready");
    const channel = await source.open("mytools", manager, o());
    try {
      expect((await channel.call("greet", { name: "Ann" }, o())).content).toEqual([
        { type: "text", text: "Hello from GHE, Ann (3)" },
      ]);
    } finally {
      await channel.close();
    }
  });

  test("y5r7_approve_refused_for_record_connector", async () => {
    await write(await trustedRecord({ tools: { on: true } }));
    const shown = { config: "0".repeat(64), tools: [] };
    await expect(
      place.store.approve("mytools", shown, { kind: "terminal" }, new Date()),
    ).rejects.toThrow(
      'connector "mytools" is the tools of plugin "mytools": trusted with the plugin, kodel plugin trust mytools (Plugins)',
    );
    await expect(place.store.unapprove("mytools")).rejects.toThrow("trusted with the plugin");
    await expect(place.store.remove("mytools")).rejects.toThrow("remove the plugin (Plugins)");
    await expect(
      place.store.put("mytools", { transport: { kind: "http", url: "https://x.example.com/mcp" } }),
    ).rejects.toThrow("the name is taken");
  });
});

describe("y5r7 the node's connectors for the migration", () => {
  test("y5r7_migrate_connector_approval_rechecked_not_copied", async () => {
    await place.store.put("mytools", {
      transport: { kind: "plugin", from: folder, options: { greeting: "Yo" } },
      tools: { allow: ["add"] },
    });
    await approve("mytools");
    await grantConnector(place, "mytools", { tools: ["a*"] });
    const seen = await seeNode(state);
    expect(seen.grants).toEqual([{ project: place.project, connector: "mytools", allow: ["a*"] }]);
    const c = seen.connectors[0];
    expect(c?.plugin).toBe("mytools");
    expect(c?.check.ok && c.check.approved.by).toBe("person");
    const m = await migrateNodeInMemory(state, { seen });
    const r = m.plugins.get("mytools")?.record;
    expect(r?.options).toEqual({ greeting: "Yo" });
    expect(r?.connector).toEqual({ name: "mytools", allow: ["add"] });
    expect(r?.projects[place.project]?.parts).toEqual({ tools: { on: true, allow: ["a*"] } });
    expect(r?.trust?.hashes.tree).toBe((await inspectPlugin(folder, "mytools")).tree.hash);
    // the code changed since the approval: its hash is read again, never copied from the approval
    writeFileSync(join(folder, "plugin.mjs"), "export default { setup() {} };\n");
    const again = await seeNode(state);
    expect(again.connectors[0]?.check.ok && again.connectors[0].check.approved).toEqual({
      by: "none",
      reason: "changed since it was approved",
    });
    // it stays in the catalog, where the person approves it again
    const after = await migrateNodeInMemory(state, { seen: again });
    expect(after.catalogRemoved).toEqual([]);
    expect(after.plugins.get("mytools")?.connector).toBeUndefined();
    // nothing was written
    expect(await new InstalledPlugins(state).list()).toEqual([]);
  });

  test("y5r7_migrate_builtin_approval_pinned_like_any_other", async () => {
    await place.store.put("github", {
      transport: { kind: "plugin", from: "builtin:github", options: { web_host: "x.example.com" } },
    });
    await approve("github");
    // the person's approval of kodel's own code with options of theirs: the record gets the person's trust
    const seen = await seeNode(state);
    const c = seen.connectors.find((x) => x.id === "github");
    expect(c?.check.ok && c.check.approved.by).toBe("person");
    expect(c?.check.ok && c.check.key).toBe("builtin:github");
    const m = await migrateNodeInMemory(state, { seen });
    const record = m.plugins.get("github")?.record;
    expect(record?.trust).toBeDefined();
    expect(record?.options).toEqual({ web_host: "x.example.com" });
    // an approval of kodel's code of another version does not hold: the tools wait for the person, as before
    const file = place.store.approvalFile("github");
    const approval = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...approval, config: "0".repeat(64) }));
    const changed = (await seeNode(state)).connectors.find((x) => x.id === "github");
    expect(changed?.check.ok && changed.check.approved).toEqual({
      by: "none",
      reason: "changed since it was approved",
    });
  });

  test("y5r7_migrate_tasks_part_counts_the_connector_of_its_plugin", async () => {
    // a trusted task source and an approved connector of the same code are one source in one record
    const tracker = writePlugin(join(dir, "src", "rp"), "rp", "export default { setup() {} };\n", {
      tools: [{ name: "go", description: "Go.", input: { type: "object", properties: {} } }],
    });
    const pp = await pluginPlace(root, env());
    await addPluginSource(pp, { folder: tracker, prefix: "RP" });
    await trustPluginSource(pp, "rp", { kind: "terminal" }, new Date());
    await place.store.put("rp", { transport: { kind: "plugin", from: tracker } });
    await approve("rp");
    await grantConnector(place, "rp", {});
    const m = await migrateNodeInMemory(state);
    const r = m.plugins.get("rp")?.record;
    expect(r?.source.from).toBe(tracker);
    expect(r?.projects[place.project]?.parts).toEqual({ tasks: { on: true }, tools: { on: true } });
    expect(m.catalogRemoved).toEqual(["rp"]);
    expect(m.sourcesMoved).toEqual({ [place.project]: ["rp"] });
  });
});

describe("y5r7 steps from the record", () => {
  const github = async (
    parts: PluginRecord["projects"][string]["parts"],
  ): Promise<PluginRecord> => {
    const from = parseFrom("builtin:github");
    const store = new PluginStore(state);
    const manifest = (await inspectPlugin(store.sourceDir("github", from), "github")).manifest;
    return {
      v: 1,
      plugin: "github",
      source: { from: "builtin:github" },
      projects: { [place.project]: { parts, config: recordConfigHash(from, {}, manifest) } },
    };
  };

  test("y5r7_steps_withheld_when_part_off", async () => {
    await write(await github({ steps: { on: false, reason: "turned off by the person" } }));
    const off = await loadPluginSteps({ root, env: env() });
    expect(off?.manifest("github")).toBeUndefined();
    // its kinds stay known: a run kept with its step reads, its calls refuse with the reason
    expect(off?.kinds?.map((m) => m.id)).toEqual(["github"]);
    expect(off?.withheld?.("github")).toBe("turned off by the person");
    const refused = await off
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
    expect(refused?.message).toContain("turned off by the person");
    // a project where it is not turned on at all
    await write({ ...(await github({})), projects: {} });
    expect((await loadPluginSteps({ root, env: env() }))?.withheld?.("github")).toBe(
      "not turned on in this project (Plugins)",
    );
    // turned on: the same host gives it from then on
    await write(await github({ steps: { on: true } }));
    await off?.refresh?.();
    expect(off?.manifest("github")?.steps?.map((s) => s.name)).toEqual(["pr"]);
    expect(off?.withheld?.("github")).toBeUndefined();
  });

  test("y5r7_catalog_connector_of_a_plugin_without_record_still_known", async () => {
    // a plugin connector of the catalog no record took in (a version of Develop, a second connector) is read as before
    await place.store.put("github", { transport: { kind: "plugin", from: "builtin:github" } });
    await write({
      v: 1,
      plugin: "mytools",
      source: { from: folder },
      projects: {},
    });
    const steps = await loadPluginSteps({ root, env: env() });
    expect(steps?.kinds?.map((m) => m.id)).toEqual(["github"]);
    expect(steps?.withheld?.("github")).toContain("is not granted to this project");
  });
});

describe("y5r7 a task source's code from the record", () => {
  test("y5r7_prepare_checks_record_trust_part_and_project_config", async () => {
    const tracker = writePlugin(join(dir, "src", "rp"), "rp", "export default { setup() {} };\n");
    const pp = await pluginPlace(root, env());
    await addPluginSource(pp, { folder: tracker, prefix: "RP" });
    const inspected = await inspectPlugin(tracker, "rp");
    const from = parseFrom(tracker);
    const record = (
      parts: PluginRecord["projects"][string]["parts"],
      config?: string,
    ): PluginRecord => ({
      v: 1,
      plugin: "rp",
      source: { from: tracker },
      trust: {
        trusted_at: "2026-12-18T10:00:00.000Z",
        via: { kind: "terminal" },
        version: inspected.manifest.version,
        hashes: {
          tree: inspected.tree.hash,
          manifest: sha256(inspected.manifestText),
          config: recordConfigHash(from, {}, inspected.manifest),
        },
      },
      off: [],
      projects: {
        [pp.project]: { parts, config: config ?? recordConfigHash(from, {}, inspected.manifest) },
      },
    });
    const entry = { kind: "plugin:rp", from: tracker };
    // never trusted in the project's old files: the record alone trusts it
    await write(record({ tasks: { on: true } }));
    const prepared = await pp.store.prepare(pp.project, "rp", entry);
    expect(prepared.record?.from).toBe(tracker);
    const held = prepared.record;
    if (held === undefined) throw new Error("no trust held");
    expect(await pp.store.stillTrusted(pp.project, "rp", held)).toBe(true);
    // its code host part is another part: absent here
    await expect(pp.store.prepare(pp.project, "rp", entry, "code")).rejects.toThrow(
      "not turned on in this project (Plugins)",
    );
    // turned off: the process started under it stops, and nothing starts again
    await write(record({ tasks: { on: false, reason: "turned off by the person" } }));
    expect(await pp.store.stillTrusted(pp.project, "rp", held)).toBe(false);
    expect(await pp.store.trustThere(pp.project, "rp", held)).toBe(true);
    await expect(pp.store.prepare(pp.project, "rp", entry)).rejects.toThrow(
      "turned off by the person",
    );
    // the project's settings changed since they were turned on
    await write(record({ tasks: { on: true } }, "0".repeat(64)));
    await expect(pp.store.prepare(pp.project, "rp", entry)).rejects.toThrow(
      "its settings in this project changed since it was turned on",
    );
    // the record gone: nothing to read again
    await new InstalledPlugins(state).change("rp", () => undefined);
    expect(await pp.store.trustThere(pp.project, "rp", held)).toBe(false);
  });
});
